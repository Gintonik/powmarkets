// docs/oracle.md §19.6 localnet rehearsal: the acceptance test for switching settlement from hand to automatic
// (D40/D41 cutover). A fresh solana-test-validator (services harness, `--account` preloads, throwaway keys, test powUSD
// mint, 3 oracle keys, threshold 2, dispute window 60 s) and REAL processes: three key holders (the real key holder
// code, `rehearsal/keyd-run.ts` entry), three checkers (`oracle/src/signer/main.ts`, fixture fetcher), and the real
// keeper (`services/keeper`, KEEPER_OBSERVATION_SOURCE=signers). No clock manipulation except the spec's
// ORACLE_TEST_NOW_OFFSET_MS (row 12). Localnet only; nothing touches config/devnet.json, keys/ or .env.
//
// Honest deviations from §19.6 as written (each is also marked "closest check" in the result table):
//  - rows 1b/1c: the `switch-keeper` preconditions and the `retire-hand-keys` logic of scripts/devnet-oracle-system.sh
//    are modelled here (from §19.5) and run on the temp key files; the installer script itself is not exercised.
//  - row 9: there is no `verify-evidence` tool; the evidence bundle is checked against the golden series and the chain.
//  - row 10: the checker refuses a NO report at `observation` (its own check 11) before the key holder is reached,
//    so the NO report comes from a fresh-state checker that sees other data (real path to `outcome_lock`).
//  - row 13: "only a key holder opened a key file" is proven with strace of every process (openat), when strace exists.
// Rows 14a-14e (docs/oracle.md §20.14.9, automatic DEPTH_GAIN): temp `nrcs-snotel` v4 sources 60-63, settlement auto,
// days ending at the minute of the M5 window end (Asia/Tokyo, data_tz Etc/GMT-9), one hourly SNWD CSV per signer
// covering window_start - 3 h to window_end + 3 h; 2-day windows that ended within the last 72 h (60/61 one day later
// than 62/63, whose +72 h falls inside the run with M5's), so the first fetch pins every anchor. 64 is the manual twin
// of 60 for the planDepth parity of 14a.
// Results: a PASS/FAIL table (and REHEARSE_RESULT_FILE as JSON when set).
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createHash, createPublicKey } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { parse as parseYaml } from "yaml";
import { loadSources } from "../../src/sources.ts";
import { buildRulesText } from "../../src/rules.ts";
import { rulesInputFor } from "../../src/rules-input.ts";
import { planSettlement } from "../../src/admin/settle-manual.ts";
import { parseSettleArgs } from "../../src/admin/shared.ts";
import { loadConfig } from "../../../services/common/src/config.ts";
import { autoEntry } from "../helpers/auto-sources.ts";
import type { Keypair } from "../../src/admin/solana.ts";
import { createCoder, loadIdl } from "../../../services/common/src/idl.ts";
import type { MarketAccount } from "../../../services/common/src/types.ts";
import { LAMPORTS_PER_SOL } from "../../../services/common/test/helpers/env.ts";
import {
  decodeTxInstructions,
  safely,
  send,
  tokenBalance,
} from "../../../services/common/test/helpers/misc.ts";
import { writeKeypair } from "../../../services/common/test/helpers/keys.ts";
import {
  ataOf,
  ixDispute,
  ixRedeem,
  pdas,
  sha256,
} from "../../../services/common/test/helpers/program.ts";
import { startRpcProxy, type RpcProxy } from "../../../services/common/test/helpers/rpc-proxy.ts";
import {
  nowSeconds,
  startValidator,
  type TestValidator,
} from "../../../services/common/test/helpers/validator.ts";
import { World, type MarketHandle } from "../../../services/common/test/fixtures/world.ts";
import { makeKeeper, resultsFor } from "../../../services/keeper/test/helpers/setup.ts";
import {
  ED25519_PROGRAM_ID,
  IDL_PATH,
  chainConfig,
  makeMarket,
  PROGRAM_ID,
  encodings,
  makeRoles,
  secretEncodings,
  writeAdminConfig,
  writeFileIn,
} from "../helpers/admin.ts";
import { depthDoc, lockFor, writeDepthSources, type Doc, type Obj } from "../helpers/depth.ts";
import {
  findLeaks,
  firstLine,
  makeToken,
  powobs,
  reportBytes,
  request,
  talk,
  verifyBytes,
  type TestKey,
} from "../helpers/signer.ts";
import { makeTmpDir } from "../helpers/tmp.ts";

const ORACLE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const KEYD_RUN = join(ORACLE_DIR, "test/rehearsal/keyd-run.ts");
const SIGNER_MAIN = join(ORACLE_DIR, "src/signer/main.ts");
const KEEPER_MAIN = join(ORACLE_DIR, "../services/keeper/src/main.ts");
const DAY = 86_400n;
const HOUR = 3_600n;
const MIN = 60n;
const BOND = 5_000_000n;
const SEED = 500_000_000n;
const LETTERS = ["a", "b", "c"] as const;
type Letter = (typeof LETTERS)[number];
const IDX: Record<Letter, 0 | 1 | 2> = { a: 0, b: 1, c: 2 };

// source ids of the temp sources.yaml
const MANUAL = 30; // Testberg, manual (the hand markets)
const S_MAIN = 50; // UTC series, fetch_at [T1, T2]
const S_V3 = 52; // v3 primary (rolling report page style), backup 53 (series)
const S_V3B = 53;
const S_DIS = 55; // three different values; its window ends so that +72 h falls inside the run
const S_NONE = 56; // never shows the window's day
const S_SKEW = 57; // row 12
const S_MISM = 58; // a and b agree, c differs
// §20.14.9: automatic DEPTH_GAIN (nrcs-snotel v4) sources, one per row
const S_D1 = 60; // 14a: identical CSVs
const S_D2 = 61; // 14b: c differs at one anchor
const S_D3 = 62; // 14c: three CSVs differing at one anchor each
const S_D4 = 63; // 14d: < 3 readings around a_1
const S_D1M = 64; // the manual twin of 60 (planDepth parity)
const DEPTH_SRC = [S_D1, S_D2, S_D3, S_D4] as const;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const dateOf = (t: bigint, tz = "UTC"): string => localOf(t, tz).slice(0, 10);
function localOf(t: bigint, tz = "UTC"): string {
  const p: Record<string, string> = {};
  for (const x of new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).formatToParts(Number(t) * 1000))
    p[x.type] = x.value;
  return `${p["year"]}-${p["month"]}-${p["day"]} ${p["hour"]}:${p["minute"]}`;
}
const hhmm = (t: bigint, tz = "UTC"): string => localOf(t, tz).slice(11, 16);
const hex = (b: Uint8Array): string => Buffer.from(b).toString("hex");

// ---------------------------------------------------------------- result table

type Result = "PASS" | "FAIL" | "NOT RUN";
interface Row {
  step: string;
  what: string;
  result: Result;
  detail: string;
  closest: boolean;
}
const STEPS: [string, string][] = [
  ["1", "manual phase: settle-manual M1, keeper finalizes after 60 s"],
  ["1b", "switch-keeper preconditions refuse (manual market Trading; hand key files present)"],
  ["1c", "retire-hand-keys logic: hand key files gone, preconditions pass"],
  ["2", "key holders, checkers and the keeper (signers) start; key_loaded from key holders only"],
  ["3", "manual markets: checkers never fetch the manual source; observe is null/manual"],
  ["4", "M2, three equal fixture sets: Proposed with exactly 2 signatures, golden series hash"],
  ["5", "settle-manual on an auto source refuses (O33); nothing sent"],
  [
    "5b",
    "v3 pair, primary confirmed after the backup deadline: incomplete, then backup report lands",
  ],
  [
    "5c",
    "restored older sign.sqlite: key holder a refuses state, checker a: keyd, M10 lands with b and c",
  ],
  ["6", "signer c stopped: M4 lands with a and b; signer_unreachable:c after 5 cycles"],
  ["7", "three different values: no proposal, signer_disagreement, void_market at +72 h (50/50)"],
  ["8", "a and b agree, c differs: lands; c raises proposal_mismatch"],
  ["9", "dispute M2: each signer writes evidence/<M2>/; series and hash reproduce"],
  ["10", "NO report for a market a signed YES: outcome_lock and sign_conflict"],
  ["11", "restart checker a between observe and sign (M8): same report signed, M8 lands"],
  ["12", "signer b with a +301 s wall clock: no pins, sign refused clock_skew; a and c settle"],
  [
    "13",
    "leak scan: no report, signature, token or secret key anywhere; only key holders opened keys",
  ],
  [
    "14a",
    "v4 V1, identical CSVs: Proposed with 2 signatures, golden POWOBS/3 hash, parity depth-anchors + planDepth",
  ],
  ["14b", "v4 V2, c's CSV differs at one anchor: lands with a and b; c raises proposal_mismatch"],
  [
    "14c",
    "v4 V3, three CSVs differing at one anchor each: no proposal, signer_disagreement, void_market at +72 h",
  ],
  [
    "14d",
    "v4 V4, < 3 readings around a_1: observe incomplete on all three, never NO, void_market at +72 h",
  ],
  ["14e", "key holder a: POWOBS/3 line != rise(start, end) -> series; continuity broken -> series"],
];
const rows = new Map<string, Row>(
  STEPS.map(([step, what]) => [
    step,
    { step, what, result: "NOT RUN", detail: "", closest: false },
  ]),
);
const firstError: { e: unknown } = { e: null };
async function step(
  id: string,
  fn: () => string | Promise<string>,
  closest = false,
): Promise<void> {
  const row = rows.get(id)!;
  row.closest = closest;
  const progress = (msg: string): void => {
    const f = process.env["REHEARSE_PROGRESS_FILE"];
    if (f)
      appendFileSync(
        f,
        `${new Date().toISOString()} step ${id} ${msg}
`,
      );
  };
  progress("start");
  try {
    row.detail = await fn();
    row.result = "PASS";
    progress(`PASS ${row.detail}`);
  } catch (e) {
    progress(`FAIL ${e instanceof Error ? e.message.split("\n")[0] : String(e)}`);
    row.result = "FAIL";
    row.detail = (e instanceof Error ? e.message : String(e)).split("\n")[0]!.slice(0, 220);
    firstError.e ??= e;
    throw e;
  }
}
function printTable(): string {
  const lines = ["", "STEP  RESULT   WHAT [DETAIL]"];
  for (const r of rows.values())
    lines.push(
      `${r.step.padEnd(5)} ${(r.result + (r.result === "PASS" && r.closest ? "*" : "")).padEnd(8)} ${r.what}${r.detail ? `  [${r.detail}]` : ""}`,
    );
  const ok = [...rows.values()].every((r) => r.result === "PASS");
  lines.push(
    "(* = closest honest check, see the test header)",
    `OVERALL: ${ok ? "PASS" : "FAIL"}`,
    "",
  );
  return lines.join("\n");
}

// ---------------------------------------------------------------- processes

const straceOk = ((): boolean => {
  const r = spawnSync(
    "strace",
    ["--seccomp-bpf", "-f", "-qq", "-e", "trace=openat", "-o", "/dev/null", "true"],
    { stdio: "ignore" },
  );
  return r.status === 0;
})();

class Proc {
  readonly name: string;
  child: ChildProcess;
  buf = "";
  code: number | null = null;
  exited = false;
  readonly logFile: string;
  readonly traceFile: string;
  constructor(
    name: string,
    argv: string[],
    env: Record<string, string>,
    logsDir: string,
    cwd: string,
  ) {
    this.name = name;
    this.logFile = join(logsDir, `${name}.log`);
    this.traceFile = join(logsDir, `${name}.trace`);
    const cmd = straceOk
      ? [
          "strace",
          "--seccomp-bpf",
          "-f",
          "-qq",
          "-e",
          "trace=openat,open,openat2",
          "-o",
          this.traceFile,
          process.execPath,
          ...argv,
        ]
      : [process.execPath, ...argv];
    this.child = spawn(cmd[0]!, cmd.slice(1), {
      cwd,
      env,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const on = (d: Buffer): void => {
      const s = d.toString();
      this.buf += s;
      appendFileSync(this.logFile, s);
    };
    this.child.stdout!.on("data", on);
    this.child.stderr!.on("data", on);
    this.child.on("exit", (code) => {
      this.code = code;
      this.exited = true;
    });
  }
  async stop(grace = 8000): Promise<void> {
    if (this.exited) return;
    const pid = this.child.pid;
    const kill = (sig: NodeJS.Signals): void => {
      try {
        if (pid !== undefined) process.kill(-pid, sig);
      } catch {
        // already gone
      }
    };
    kill("SIGTERM");
    const end = Date.now() + grace;
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- set asynchronously by the exit handler
    while (!this.exited && Date.now() < end) await sleep(100);
    kill("SIGKILL");
    const end2 = Date.now() + 3000;
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- set asynchronously by the exit handler
    while (!this.exited && Date.now() < end2) await sleep(50);
  }
  killNow(): void {
    try {
      if (this.child.pid !== undefined) process.kill(-this.child.pid, "SIGKILL");
    } catch {
      // gone
    }
  }
}

async function waitUntil<T>(
  what: string,
  fn: () => T | Promise<T>,
  timeoutMs: number,
  every = 1000,
): Promise<NonNullable<T>> {
  const end = Date.now() + timeoutMs;
  let last: unknown = null;
  for (;;) {
    try {
      const r = await fn();
      if (r !== null && r !== undefined && r !== false) return r;
    } catch (e) {
      last = e;
    }
    if (Date.now() > end)
      throw new Error(
        `timeout waiting for ${what}${last instanceof Error ? ` (last error: ${last.message})` : ""}`,
      );
    await sleep(every);
  }
}

// ---------------------------------------------------------------- the rehearsal

describe("localnet automatic-settlement rehearsal (19.6)", () => {
  const roles = makeRoles("rehearse-auto-keys");
  const dir = makeTmpDir("rehearse-auto");
  const work = join(dir, "work");
  const logs = join(dir, "logs");
  const creds = join(dir, "creds");
  const tokens = join(dir, "tokens");
  const socks = join(dir, "socks");
  for (const d of [work, logs, creds, tokens, socks]) mkdirSync(d, { recursive: true });
  for (const d of [creds, tokens]) chmodSync(d, 0o700);
  const rec = join(work, "records");
  const configPath = writeAdminConfig(work, roles);
  const wallet = (n: string): Keypair => writeKeypair(roles.dir, n).keypair;
  const disputer = wallet("disputer");
  const disputer2 = wallet("disputer2");
  const throwaway = [
    writeKeypair(roles.dir, "throwaway-1"),
    writeKeypair(roles.dir, "throwaway-2"),
  ];
  const coder = createCoder(loadIdl(IDL_PATH, PROGRAM_ID));
  const started = Date.now();
  const procs: Proc[] = [];
  // a killed test run must not leave processes behind (they run in their own process groups)
  const killAll = (): void => {
    for (const p of procs) p.killNow();
  };
  process.on("exit", killAll);
  for (const sig of ["SIGTERM", "SIGINT"] as const)
    process.on(sig, () => {
      killAll();
      process.exit(130);
    });
  let v: TestValidator;
  let proxy: RpcProxy;
  let world: World;
  let sourcesPath = "";
  let lockPath = "";

  // ---- time geometry (everything is relative to t0, the moment the accounts are built)
  let t0 = 0n;
  let BASE = 0n; // the latest measuring-day boundary of the UTC series sources
  let T1 = 0n; // fetch_at slots (unix s)
  let T2 = 0n;
  let D5 = 0n; // the v3 backup deadline
  let lock5 = 0n;
  let zone = "";
  let we5 = 0n; // window end of the disagreement market (+72 h falls inside the run)
  let label50: { a: string; b: string; c: string } = { a: "", b: "", c: "" };

  // ---- markets (handles by name)
  const M: Record<string, MarketHandle> = {};
  const rulesText = new Map<string, string>();
  let entries: ReturnType<typeof loadSources>;

  // ---- per-signer wiring
  const token: Record<Letter, ReturnType<typeof makeToken>> = {
    a: makeToken(),
    b: makeToken(),
    c: makeToken(),
  };
  const tokenPath = (l: Letter): string => join(tokens, `oracle-ipc-token-${l}`);
  const sockPath = (l: Letter): string => join(socks, `signer-${l}.sock`);
  const keydSock = (l: Letter): string => join(socks, `key-${l}.sock`);
  const stateDir = (l: Letter, tag = ""): string => join(dir, `state-${l}${tag}`);
  const keydState = (l: Letter): string => join(dir, `keyd-${l}`, "state");
  const keydHwm = (l: Letter): string => join(dir, `keyd-${l}`, "hwm");
  const credDir = (l: Letter): string => join(creds, l);
  const fixDir = (l: Letter, tag = ""): string => join(dir, `fixtures-${l}${tag}`);
  const keyOf = (l: Letter) => roles.oracle[IDX[l]]!;
  const pubB58 = (l: Letter): string => keyOf(l).keypair.publicKey.toBase58();
  const pubOf = (l: Letter): TestKey =>
    ({
      publicKey: createPublicKey({
        key: Buffer.concat([
          Buffer.from("302a300506032b6570032100", "hex"),
          Buffer.from(keyOf(l).keypair.publicKey.toBytes()),
        ]),
        format: "der",
        type: "spki",
      }),
    }) as unknown as TestKey;
  const keepers = { proc: null as Proc | null };
  const keyd: Partial<Record<Letter, Proc>> = {};
  const checker: Partial<Record<string, Proc>> = {}; // "a", "b", "c", "a2" (fresh state), "b2" (skewed)

  // ---- fixture content: what each signer's "web" shows, changed at T1 and T2 by the test
  type Rows = [string, number][];
  const fx: Record<string, { series: Map<number, Rows>; page: { mm: string; stamp: string } }> = {};
  const baseRow = (): [string, number] => [dateOf(BASE - 30n * DAY), 0];
  const fixtureKey = (l: string): string => l; // "a", "b", "c", "a2", "b2"
  function seriesBody(rowsIn: Rows): string {
    const all: Rows = [baseRow(), ...rowsIn].sort((x, y) => x[0].localeCompare(y[0]));
    return JSON.stringify({ rows: all.map(([d, mm]) => ({ d, mm: String(mm) })) });
  }
  // ---- §20.14.9 depth CSVs: anchor values (whole inches) per source and letter; null = that anchor has only 2 rows
  let depthWin: Record<number, [bigint, bigint]> = {};
  const DEPTH_VALUES: Record<number, Record<string, (number | null)[]>> = {
    [S_D1]: { a: [30, 34, 38], b: [30, 34, 38], c: [30, 34, 38] },
    [S_D2]: { a: [30, 34, 38], b: [30, 34, 38], c: [30, 35, 38] },
    [S_D3]: { a: [30, 34, 38], b: [30, 35, 38], c: [30, 36, 38] },
    [S_D4]: { a: [30, null, 31], b: [30, null, 31], c: [30, null, 31] },
  };
  const JST = 9n * HOUR;
  function depthCsv(l: string, id: number): string {
    const vals = DEPTH_VALUES[id]![l.slice(0, 1)] ?? DEPTH_VALUES[id]!["a"]!;
    const [ws, we] = depthWin[id]!;
    const anchors = [ws, ws + DAY, we];
    const station = String(id + 1000);
    const head = [
      "#------------------------------------------------- WARNING --------------------------------------------",
      "# Data for the following site(s) are contained in this file:",
      `#\tSNOTEL ${station}: Rehearsal ${station}, AK`,
      "# Element Name  Value Type  Function Type  Function Duration  Base Data  Measurement Units  Sensor Depth  Element Code  Description",
      "# Snow Depth    Value       None           Instantaneous      N/A        Inches             N/A           SNWD          Total snow depth",
      "#",
      "Date,Snow Depth (in)",
    ];
    const rowsOut: string[] = [];
    const start = ((ws - 3n * HOUR) / HOUR) * HOUR;
    for (let t = start; t <= we + 3n * HOUR; t += HOUR) {
      let i = anchors.findIndex((a) => (t > a ? t - a : a - t) <= 2n * HOUR);
      let cell: string;
      if (i >= 0) {
        const v = vals[i];
        // null: keep only the first 2 of the rows around that anchor (fewer than 3 valid readings)
        const r0 = ((anchors[i]! - 2n * HOUR + HOUR - 1n) / HOUR) * HOUR; // first hourly row in the window
        cell = v === null || v === undefined ? (t < r0 + 2n * HOUR ? "34" : "") : String(v);
      } else {
        i = anchors.filter((a) => a < t).length - 1;
        const v = vals[Math.max(0, i)];
        cell = v === null || v === undefined ? "34" : String(v);
      }
      const w = new Date(Number((t + JST) * 1000n)).toISOString();
      rowsOut.push(`${w.slice(0, 10)} ${w.slice(11, 16)},${cell}`);
    }
    return [...head, ...rowsOut].join("\n") + "\n";
  }
  function flush(l: string, dirOf: string): void {
    const f = fx[fixtureKey(l)]!;
    mkdirSync(dirOf, { recursive: true });
    const idx: Record<string, unknown> = {};
    const put = (srcId: number, name: string, body: string): void => {
      const e = entries.get(srcId)!;
      const tmp = join(dirOf, `${name}.tmp`);
      writeFileSync(tmp, body);
      renameSync(tmp, join(dirOf, name));
      idx[e.endpoint] = {
        status: 200,
        headers: { "content-type": "application/json" },
        file: name,
      };
    };
    for (const id of [S_MAIN, S_V3B, S_DIS, S_NONE, S_SKEW, S_MISM])
      put(id, `s${id}.json`, seriesBody(f.series.get(id) ?? []));
    put(S_V3, `s${S_V3}.json`, JSON.stringify({ mm: f.page.mm, updatedAt: f.page.stamp }));
    // §20.14.9: one SNWD CSV per depth source (text/plain like the NRCS Report Generator)
    for (const id of DEPTH_SRC) {
      const e = entries.get(id)!;
      const name = `d${id}.csv`;
      writeFileSync(join(dirOf, `${name}.tmp`), depthCsv(l, id));
      renameSync(join(dirOf, `${name}.tmp`), join(dirOf, name));
      idx[e.endpoint] = {
        status: 200,
        headers: { "content-type": "text/plain;charset=UTF-8" },
        file: name,
      };
    }
    writeFileSync(join(dirOf, "index.json"), JSON.stringify(idx));
  }
  const fixturesOf = (l: string): string =>
    l === "a2"
      ? fixDir("a", "-2")
      : l === "b2"
        ? fixDir("b", "-2")
        : l === "a3"
          ? fixDir("a", "-3")
          : l === "c3"
            ? fixDir("c", "-3")
            : fixDir(l as Letter);
  const flushAll = (ls: string[]): void => {
    for (const l of ls) flush(l, fixturesOf(l));
  };

  // ---- helpers
  async function market(address: { toBase58(): string }): Promise<MarketAccount> {
    const info = await v.connection.getAccountInfo(address as never, "confirmed");
    if (!info) throw new Error(`no account ${address.toBase58()}`);
    return coder.decodeMarket(info.data);
  }
  const bal = async (a: Parameters<typeof tokenBalance>[1]): Promise<bigint> =>
    (await tokenBalance(v.connection, a)) ?? 0n;
  const status = async (name: string): Promise<string> => (await market(M[name]!.address)).status;
  const keeperCycle = async () => {
    const k = makeKeeper({
      rpcUrl: proxy.url,
      configPath,
      payer: roles.keeper.keypair,
      dbPath: join(work, `keeper-none-${Date.now()}.sqlite`),
    });
    try {
      return await k.runCycle();
    } finally {
      k.close();
    }
  };

  /** Runs a real admin tool as a subprocess against the proxy in front of the validator. */
  function tool(name: string, argv: string[]): Promise<{ code: number; out: string }> {
    return new Promise((res, rej) => {
      const child = spawn(
        process.execPath,
        [join(ORACLE_DIR, "src/admin", `${name}.ts`), ...argv],
        {
          cwd: ORACLE_DIR,
          env: { PATH: process.env["PATH"] ?? "", HOME: dir, RPC_URL: proxy.url },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      let out = "";
      child.stdout.on("data", (d: Buffer) => (out += d.toString()));
      child.stderr.on("data", (d: Buffer) => (out += d.toString()));
      child.on("error", rej);
      child.on("exit", (code) => {
        appendFileSync(join(logs, `tool-${name}.log`), `$ ${name}\n${out}\n`);
        res({ code: code ?? -1, out });
      });
    });
  }
  const common = (): string[] => [
    "--config",
    configPath,
    "--idl",
    IDL_PATH,
    "--sources",
    sourcesPath,
    "--records-dir",
    rec,
  ];

  // ---- IPC client (the keeper's role, with a checker's token)
  async function ipc(
    l: string,
    op: "observe" | "sign" | "health",
    arg: string,
  ): Promise<Record<string, unknown>> {
    const letter = l.slice(0, 1) as Letter;
    // the skewed checker b2 judges request freshness by its own (+301 s) wall clock
    const ts = Date.now() + (l === "b2" ? 301_000 : 0);
    const t = await talk(
      sockPath(letter),
      request(token[letter].bytes, letter, op, arg, { ts }),
      15_000,
    );
    return firstLine(t.text);
  }
  type Obs = { outcome: number; value_mm: number; observed_until: string; raw_data_hash: string };
  async function observe(
    l: string,
    name: string,
  ): Promise<{ obs: Obs | null; reason: string | null }> {
    const r = await ipc(l, "observe", M[name]!.address.toBase58());
    assert.equal(r["ok"], true, JSON.stringify(r));
    const res = r["result"] as { observation: Obs | null; reason?: string };
    return { obs: res.observation, reason: res.reason ?? null };
  }
  async function reportFor(name: string, o: Obs, forceOutcome?: number): Promise<Buffer> {
    const m = await market(M[name]!.address);
    const now = await v.chainNow();
    return reportBytes({
      programId: Buffer.from(PROGRAM_ID.toBytes()),
      market: Buffer.from(M[name]!.address.toBytes()),
      marketId: M[name]!.id,
      sourceId: m.source_id,
      rulesHash: Buffer.from(m.rules_hash),
      outcome: forceOutcome ?? o.outcome,
      valueMm: o.value_mm,
      observedUntil: BigInt(o.observed_until),
      rawDataHash: Buffer.from(o.raw_data_hash, "hex"),
      nonce: now > m.last_report_nonce ? now : m.last_report_nonce + 1n,
    });
  }
  async function signVia(
    l: string,
    report: Buffer,
  ): Promise<{ signature: string } | { refused: string }> {
    const r = await ipc(l, "sign", report.toString("hex"));
    if (r["ok"] === true) return { signature: (r["result"] as { signature: string }).signature };
    return { refused: String(r["check"] ?? r["error"]) };
  }

  /** The signers whose ed25519 signatures are in the propose transaction for `name`. */
  function proposers(name: string): { pubkeys: string[]; report: Buffer; sigs: Buffer[] } | null {
    for (const s of proxy.sent) {
      let ixs: ReturnType<typeof decodeTxInstructions>;
      try {
        ixs = decodeTxInstructions(s.tx);
      } catch {
        continue;
      }
      const hits = ixs.some(
        (ix) =>
          ix.programId.equals(PROGRAM_ID) &&
          ix.accounts.some((a) => a.equals(M[name]!.address)) &&
          ix.data.length > 8,
      );
      const ed = ixs.find((ix) => ix.programId.equals(ED25519_PROGRAM_ID));
      if (!hits || !ed) continue;
      const d = ed.data;
      const n = d[0]!;
      const pubkeys: string[] = [];
      const sigs: Buffer[] = [];
      let report = Buffer.alloc(0);
      for (let i = 0; i < n; i++) {
        const o = 2 + i * 14;
        const sigOff = d.readUInt16LE(o);
        const pkOff = d.readUInt16LE(o + 4);
        const msgOff = d.readUInt16LE(o + 8);
        const msgSize = d.readUInt16LE(o + 10);
        sigs.push(Buffer.from(d.subarray(sigOff, sigOff + 64)));
        pubkeys.push(
          new (PROGRAM_ID.constructor as new (b: Uint8Array) => { toBase58(): string })(
            d.subarray(pkOff, pkOff + 32),
          ).toBase58(),
        );
        report = Buffer.from(d.subarray(msgOff, msgOff + msgSize));
      }
      return { pubkeys, report, sigs };
    }
    return null;
  }
  const who = (pubs: string[]): string =>
    pubs
      .map((p) => LETTERS.find((l) => pubB58(l) === p) ?? "?")
      .sort()
      .join("");

  // ---- process starters
  const baseEnv = (): Record<string, string> => ({
    PATH: process.env["PATH"] ?? "",
    HOME: dir,
    TMPDIR: dir,
  });
  function startKeyd(l: Letter): Proc {
    const p = new Proc(
      `keyd-${l}-${procs.length}`,
      [KEYD_RUN],
      {
        ...baseEnv(),
        KEYD_INDEX: String(IDX[l]),
        KEYD_PUBKEY_HEX: hex(keyOf(l).keypair.publicKey.toBytes()),
        KEYD_PROGRAM_ID_HEX: hex(PROGRAM_ID.toBytes()),
        KEYD_CLUSTER: "localnet",
        CREDENTIALS_DIRECTORY: credDir(l),
        REHEARSE_KEYD_SOCKET: keydSock(l),
        REHEARSE_KEYD_STATE: keydState(l),
        REHEARSE_KEYD_HWM: keydHwm(l),
      },
      logs,
      ORACLE_DIR,
    );
    procs.push(p);
    keyd[l] = p;
    return p;
  }
  function startChecker(
    tag: string,
    l: Letter,
    over: { state?: string; fixtures?: string; offsetMs?: number } = {},
  ): Proc {
    const p = new Proc(
      `checker-${tag}-${procs.length}`,
      [SIGNER_MAIN],
      {
        ...baseEnv(),
        RPC_URL: proxy.url,
        POW_CONFIG: configPath,
        POW_IDL: IDL_PATH,
        ORACLE_SIGNER_INDEX: String(IDX[l]),
        ORACLE_IPC_TOKEN: tokenPath(l),
        ORACLE_LISTEN: sockPath(l),
        ORACLE_KEYD_SOCKET: keydSock(l),
        ORACLE_STATE_DIR: over.state ?? stateDir(l),
        ORACLE_SOURCES: sourcesPath,
        ORACLE_SOURCES_LOCK: lockPath,
        ORACLE_FETCH_FIXTURES: over.fixtures ?? fixDir(l),
        ORACLE_MARKET_SCAN_S: "60",
        ORACLE_BUILD: "rehearsal",
        ...(over.offsetMs === undefined
          ? {}
          : { ORACLE_TEST_NOW_OFFSET_MS: String(over.offsetMs) }),
      },
      logs,
      ORACLE_DIR,
    );
    procs.push(p);
    checker[tag] = p;
    return p;
  }
  async function stopChecker(tag: string): Promise<void> {
    const p = checker[tag];
    if (p) await p.stop();
    Reflect.deleteProperty(checker, tag);
  }
  const started_ = (p: Proc, what: string, ms = 60_000) =>
    waitUntil(
      `${p.name} ${what}`,
      () => {
        if (p.exited) throw new Error(`${p.name} exited (${String(p.code)}): ${p.buf.slice(-300)}`);
        return p.buf.includes(what);
      },
      ms,
      300,
    );
  const keeperText = (): string => keepers.proc?.buf ?? "";
  const freshSock = (l: Letter): void => {
    rmSync(sockPath(l), { force: true });
  };

  // ---- hand-key retirement model (docs/oracle.md §19.5 `switch-keeper` and `retire-hand-keys`)
  const handKeyFiles = (): string[] => roles.oracle.map((o) => o.path);
  async function chainMarkets(): Promise<{ status: string; source_id: number }[]> {
    const out = [];
    for (const m of world.markets) {
      const a = await market(m.address);
      out.push({ status: a.status, source_id: a.source_id });
    }
    return out;
  }
  const manualIds = (): Set<number> =>
    new Set([...entries.values()].filter((e) => e.settlement === "manual").map((e) => e.id));
  async function manualStillOpen(): Promise<boolean> {
    const ids = manualIds();
    return (await chainMarkets()).some(
      (m) => ids.has(m.source_id) && (m.status === "Trading" || m.status === "Created"),
    );
  }
  const handKeysPresent = (): boolean => handKeyFiles().some((p) => existsSync(p));
  async function switchKeeperPreconditions(): Promise<string[]> {
    const out: string[] = [];
    if (await manualStillOpen()) out.push("a manual market is still Trading or Created");
    if (handKeysPresent()) out.push("hand key files still exist");
    for (const l of LETTERS)
      if (!existsSync(join(credDir(l), `oracle-signer-${l}-key`)))
        out.push(`credential for signer ${l} is missing`);
    return out;
  }
  async function retireHandKeys(): Promise<string[]> {
    const out: string[] = [];
    // the credentials must exist and their public keys must equal the config (matched by public key)
    for (const l of LETTERS) {
      const p = join(credDir(l), `oracle-signer-${l}-key`);
      if (!existsSync(p)) out.push(`credential ${l} missing`);
      else {
        const arr = JSON.parse(readFileSync(p, "utf8")) as number[];
        if (hex(Uint8Array.from(arr.slice(32))) !== hex(keyOf(l).keypair.publicKey.toBytes()))
          out.push(`credential ${l} is not the Config key`);
      }
    }
    if (await manualStillOpen()) out.push("a manual market is still Trading or Created");
    if (out.length > 0) return out;
    for (const p of handKeyFiles()) {
      const size = statSync(p).size;
      chmodSync(p, 0o600);
      writeFileSync(p, Buffer.alloc(size)); // overwrite, then unlink (shred -u in the real tool)
      rmSync(p);
    }
    return out;
  }

  // ---- fixtures for the markets: who sees what, and when (S0 = the checkers' first fetch, T1, T2)
  function initFixtures(): void {
    const mk = (): (typeof fx)[string] => ({ series: new Map(), page: { mm: "0", stamp: "" } });
    for (const l of ["a", "b", "c", "a2", "b2"]) fx[l] = mk();
    const labelV3 = dateOf(lock5, zone);
    const prevStamp = `${dateOf(lock5 - DAY, zone)} ${hhmm(lock5 + 20n * MIN, zone)}`;
    const dS55 = dateOf(we5 - DAY);
    for (const l of Object.keys(fx)) {
      const f = fx[l]!;
      // S0 state
      f.series.set(S_MAIN, [[label50.a, 120]]);
      f.series.set(S_DIS, [[dS55, l === "a" ? 110 : l === "b" ? 120 : 130]]);
      f.series.set(S_MISM, [[label50.a, l === "c" ? 110 : 120]]);
      f.series.set(S_V3B, [[labelV3, 40]]);
      f.page = { mm: "0", stamp: prevStamp };
    }
    // a sees the day of M7, M8 and M10 at S0, b and c at T2
    fx["a"]!.series.get(S_MAIN)!.push([label50.c, 40]);
    // the fresh-state checker a2 sees a LOWER value for that day (so its observation is NO)
    fx["a2"]!.series.get(S_MAIN)!.push([label50.c, 5]);
  }
  function phaseT1(): void {
    const stamp = `${dateOf(lock5, zone)} ${hhmm(lock5 + 20n * MIN, zone)}`;
    for (const l of ["a", "b", "c"]) {
      const f = fx[l]!;
      f.series.get(S_MAIN)!.push([label50.b, 150]);
      f.page = { mm: "7", stamp };
    }
    flushAll(["a", "b", "c"]);
  }
  function phaseT2(): void {
    // b and c now see the day of M7, M8 and M10 (a has seen it since S0)
    for (const l of ["b", "c"]) fx[l]!.series.get(S_MAIN)!.push([label50.c, 40]);
    flushAll(["b", "c"]);
  }
  /** Row 12: the fresh checkers (a3, b2, c3) show the data of M12 from their first fetch. */
  function freshTrio(): void {
    for (const [n, from] of [
      ["a3", "a"],
      ["b2", "b"],
      ["c3", "c"],
    ] as const) {
      fx[n] = {
        series: new Map(
          [...fx[from]!.series].map(([k, r]) => [k, r.map((x) => [...x] as [string, number])]),
        ),
        page: { ...fx[from]!.page },
      };
      fx[n].series.set(S_SKEW, [[label50.a, 130]]);
    }
    flushAll(["a3", "b2", "c3"]);
  }

  // ------------------------------------------------------------ before: accounts, sources, validator
  before(async () => {
    t0 = nowSeconds();
    BASE = ((t0 - 2n * HOUR) / MIN) * MIN;
    label50 = { a: dateOf(BASE - DAY), b: dateOf(BASE - 2n * DAY), c: dateOf(BASE - 3n * DAY) };
    T1 = ((t0 + 7n * MIN + 59n) / MIN) * MIN;
    T2 = T1 + 11n * MIN;
    D5 = T1 + 5n * MIN;
    lock5 = D5 - 12n * HOUR;
    we5 = ((t0 + 13n * MIN) / MIN) * MIN - 72n * HOUR;
    // a fixed-offset zone in which the v3 day end falls between 02:00 and 15:00 local
    const ZONES: [string, number][] = [
      ["Africa/Abidjan", 0],
      ["Africa/Lagos", 1],
      ["Africa/Johannesburg", 2],
      ["Africa/Nairobi", 3],
      ["Asia/Dubai", 4],
      ["Asia/Karachi", 5],
      ["Asia/Dhaka", 6],
      ["Asia/Bangkok", 7],
      ["Asia/Singapore", 8],
      ["Asia/Tokyo", 9],
      ["Pacific/Port_Moresby", 10],
      ["Pacific/Noumea", 11],
      ["Pacific/Honolulu", -10],
      ["America/Regina", -6],
      ["America/Panama", -5],
      ["America/Phoenix", -7],
    ];
    const utcHour = Number((lock5 % DAY) / HOUR);
    const z = ZONES.find(([, off]) => {
      const h = (utcHour + off + 48) % 24;
      return h >= 2 && h <= 15;
    });
    assert.ok(z, "no zone for the v3 day end");
    zone = z[0];
    const eV3 = hhmm(lock5, zone);
    const eV3End = `${String(Number(eV3.slice(0, 2)) + 4).padStart(2, "0")}${eV3.slice(2)}`;

    // ---- temp sources.yaml: the manual Testberg entry plus the series test sources
    const doc: Doc = depthDoc();
    const manual = doc.sources.find((e) => e["id"] === MANUAL)!;
    const base = parseYaml(
      readFileSync(join(ORACLE_DIR, "test/fixtures/sources/sources.yaml"), "utf8"),
    ) as { sources: Obj[] };
    const tmpl = base.sources.find((s) => s["id"] === 8)!;
    const series = (id: number, over: Obj, dayEnds: string, dayTz: string, label: string): Obj => {
      const e = structuredClone(tmpl);
      delete e["backup_id"];
      Object.assign(e, {
        id,
        key: `rehearse-series-${id}`,
        status: "enabled",
        settlement: "auto",
        resort: "Seriesberg",
        region: "Testland",
        name: `Series test source ${id}`,
        url: `https://example.org/s${id}`,
        endpoint: `https://example.org/s${id}.json`,
        allowed_hosts: ["example.org"],
        publish_lag_min: 0,
        units: "mm",
        tz: dayTz === "UTC" ? "Africa/Abidjan" : dayTz,
        day: { tz: dayTz, ends_at: dayEnds, label },
        markers: { zero: ["0"], trace: [], missing: [""], not_final: [] },
        fetch_at: [`${hhmm(T1)}Z`, `${hhmm(T2)}Z`],
        parser: {
          engine: "json-path@1",
          extract: {
            rows: "$.rows",
            day: { path: "@.d", format: "YYYY-MM-DD" },
            value: { path: "@.mm", type: "string" },
          },
        },
        ...over,
      });
      delete e["fixtures"];
      return e;
    };
    const E50 = hhmm(BASE);
    const mkUtc = (id: number): Obj => series(id, {}, E50, "UTC", "start");
    const primary = series(S_V3, { backup_id: S_V3B }, eV3, zone, "end");
    primary["report"] = { field: "value", stamp: "stamp", tz: zone, stamp_window: [eV3, eV3End] };
    primary["parser"] = {
      engine: "json-path@1",
      extract: {
        value: { path: "$.mm", type: "string" },
        stamp: { path: "$.updatedAt", format: "YYYY-MM-DD HH:mm" },
      },
    };
    // §20.14.9: auto nrcs-snotel v4 entries from the depth fixture 40, days ending at the M5 window-end minute (JST)
    const tmpl40 = doc.sources.find((e) => e["id"] === 40)!;
    const depthEntryFor = (id: number, settlement: "auto" | "manual"): Obj => {
      const e = structuredClone(tmpl40);
      Object.assign(e, {
        id,
        key: `rehearse-depth-${id}`,
        name: `Rehearsal SNOTEL ${id + 1000} (AK), hourly snow depth SNWD`,
        tz: "Asia/Tokyo",
        day: { tz: "Asia/Tokyo", ends_at: hhmm(we5, "Asia/Tokyo"), label: "end" },
      });
      const st = e["station"] as Obj;
      st["station_id"] = `${String((settlement === "manual" ? S_D1 : id) + 1000)}:AK:SNTL`;
      st["data_tz"] = "Etc/GMT-9";
      return settlement === "auto" ? autoEntry(e) : e;
    };
    doc.sources = [
      manual,
      ...DEPTH_SRC.map((id) => depthEntryFor(id, "auto")),
      depthEntryFor(S_D1M, "manual"),
      mkUtc(S_MAIN),
      primary,
      series(S_V3B, {}, eV3, zone, "end"),
      series(S_DIS, {}, hhmm(we5), "UTC", "start"),
      mkUtc(S_NONE),
      mkUtc(S_SKEW),
      mkUtc(S_MISM),
    ];
    const w = writeDepthSources(work, doc, lockFor(doc));
    sourcesPath = w.sources;
    lockPath = w.lock;
    entries = loadSources(sourcesPath, lockPath);

    const rulesFor = (id: bigint, srcId: number, thr: number, ws: bigint, we: bigint): string => {
      const entry = entries.get(srcId)!;
      const backup =
        entry.backup_id === undefined || entry.backup_id === null
          ? null
          : (entries.get(entry.backup_id) ?? null);
      return buildRulesText(
        rulesInputFor({
          marketId: id,
          entry,
          backup,
          thresholdMm: thr,
          windowStart: ws,
          windowEnd: we,
          disputeWindow: 60n,
          disputeBond: BOND,
        }),
      );
    };

    world = new World({
      t0,
      admin: roles.admin.keypair.publicKey,
      usdcMint: roles.usdcMint,
      usdcMintAuthority: roles.mintAuthority.keypair.publicKey,
      oracleSigners: roles.oracle.map((o) => o.keypair.publicKey),
      threshold: 2,
      disputeWindow: 60n,
      disputeBond: BOND,
    });
    world.addSystemAccount(roles.admin.keypair.publicKey, 10 * LAMPORTS_PER_SOL);
    world.addSystemAccount(roles.keeper.keypair.publicKey, 5 * LAMPORTS_PER_SOL);
    for (const wlt of [disputer, disputer2]) {
      world.addSystemAccount(wlt.publicKey, 2 * LAMPORTS_PER_SOL);
      world.addUsdcAta(wlt.publicKey, 100_000_000n);
    }
    world.addUsdcAta(roles.admin.keypair.publicKey, 2_000_000_000n);
    const add = (name: string, srcId: number, thr: number, ws: bigint, we: bigint): void => {
      const id = BigInt(world.markets.length);
      const text = rulesFor(id, srcId, thr, ws, we);
      rulesText.set(name, text);
      M[name] = world.addMarket({
        status: "Trading",
        windowStart: ws,
        windowEnd: we,
        resort: entries.get(srcId)!.resort,
        thresholdMm: thr,
        sourceId: srcId,
        openingPBps: 5000,
        seedAmount: SEED,
        rulesHash: sha256(text),
      });
    };
    const day00 = (t0 / DAY) * DAY; // today 00:00 UTC (the manual source's day boundary)
    // manual markets: M0 reaches window_end + 72 h about 2 minutes into the run, M1 is settled by hand
    add("M0", MANUAL, 300, t0 - 72n * HOUR + 2n * MIN - DAY, t0 - 72n * HOUR + 2n * MIN);
    add("M1", MANUAL, 300, day00 - DAY, day00);
    const dA: [bigint, bigint] = [BASE - DAY, BASE];
    const dB: [bigint, bigint] = [BASE - 2n * DAY, BASE - DAY];
    const dC: [bigint, bigint] = [BASE - 3n * DAY, BASE - 2n * DAY];
    add("M2", S_MAIN, 100, ...dA);
    add("M3", S_NONE, 100, ...dA);
    add("M4", S_MAIN, 100, ...dB);
    add("M5", S_DIS, 100, we5 - DAY, we5);
    add("M6", S_MISM, 100, ...dA);
    add("M7", S_MAIN, 20, ...dC);
    add("M8", S_MAIN, 22, ...dC);
    add("M10", S_MAIN, 24, ...dC);
    add("M9", S_V3, 30, lock5 - DAY, lock5);
    add("M12", S_SKEW, 100, ...dA);
    // §20.14.9: 2-day v4 windows on the depth boundary; V3/V4 end with M5 (their +72 h falls inside the run)
    const v12: [bigint, bigint] = [we5 - DAY, we5 + DAY];
    const v34: [bigint, bigint] = [we5 - 2n * DAY, we5];
    depthWin = { [S_D1]: v12, [S_D2]: v12, [S_D3]: v34, [S_D4]: v34 };
    add("V1", S_D1, 150, ...v12);
    add("V2", S_D2, 150, ...v12);
    add("V3", S_D3, 1000, ...v34);
    add("V4", S_D4, 1000, ...v34);
    initFixtures();
    flushAll(["a", "b", "c", "a2", "b2"]);

    // test credential dirs and tokens (never printed)
    for (const l of LETTERS) {
      mkdirSync(credDir(l), { recursive: true });
      chmodSync(credDir(l), 0o700);
      const p = join(credDir(l), `oracle-signer-${l}-key`);
      writeFileSync(p, JSON.stringify([...keyOf(l).keypair.secretKey]), { mode: 0o400 });
      chmodSync(p, 0o400);
      writeFileSync(tokenPath(l), token[l].fileText, { mode: 0o400 });
    }

    v = await startValidator({ accounts: await world.build(), t0, label: "rehearse-auto" });
    proxy = await startRpcProxy(v.rpcPort);
    assert.equal(new URL(v.rpcUrl).hostname, "127.0.0.1");
  });

  after(async () => {
    for (const p of procs) await p.stop(3000);
    for (const p of procs) p.killNow();
    console.log(printTable());
    const keep = process.env["REHEARSE_KEEP_LOGS"];
    if (keep) cpSync(logs, keep, { recursive: true });
    const file = process.env["REHEARSE_RESULT_FILE"];
    if (file)
      writeFileSync(
        file,
        JSON.stringify({
          seconds: Math.round((Date.now() - started) / 1000),
          rows: [...rows.values()].map((r) => ({
            step: r.step,
            what: r.what,
            result: r.result,
            detail: r.detail,
            closest: r.closest,
          })),
        }),
      );
    await safely(
      () => proxy.close(),
      () => v.stop(),
    );
  });

  it("the whole rehearsal, in timeline order", { timeout: 3_000_000 }, async () => {
    const signaturesSeen: Buffer[] = [];
    const reportsSeen: Buffer[] = [];
    let readyAt = 0;

    // ============================================================ phase manual (rows 1, 1b, 1c)
    await step("1", async () => {
      const d1 = dateOf(M["M1"]!.fields.windowStart);
      const days = [`${d1}=120mm`];
      const evid = writeFileIn(join(work, "saved"), "page-m1.html", "<p>saved page for M1</p>");
      const argv = (last: string[]): string[] => [
        ...common(),
        "--market",
        M["M1"]!.address.toBase58(),
        ...days.flatMap((d) => ["--day", d]),
        "--evidence",
        evid,
        "--oracle-key",
        roles.oracle[0]!.path,
        "--oracle-key",
        roles.oracle[1]!.path,
        "--fee-payer",
        roles.keeper.path,
        ...last,
      ];
      const dry = await tool("settle-manual", argv(["--dry-run"]));
      assert.equal(dry.code, 0, dry.out);
      const r = await tool("settle-manual", argv(["--yes"]));
      assert.equal(r.code, 0, r.out);
      let m = await market(M["M1"]!.address);
      assert.equal(m.status, "Proposed");
      const recFile = JSON.parse(
        readFileSync(join(rec, "settlements", `${M["M1"]!.id}.json`), "utf8"),
      ) as Record<string, unknown>;
      assert.equal(recFile["state"], "landed");
      await v.waitForChainTime(m.dispute_deadline + 1n, 120_000);
      await keeperCycle();
      m = await market(M["M1"]!.address);
      assert.equal(m.status, "Finalized");
      return "M1 Proposed (hand, 2 keys), no dispute, Finalized after 60 s; record landed";
    });

    await step(
      "1b",
      async () => {
        // (i) the manual-market condition alone: M0 is still Trading
        assert.equal(await status("M0"), "Trading");
        const r1 = await switchKeeperPreconditions();
        assert.ok(
          r1.some((x) => x.includes("manual market")),
          r1.join("; "),
        );
        // (ii) the key-file condition alone: the hand key files exist (checked without the market condition)
        assert.ok(handKeysPresent(), "hand key files are present");
        const retire = await retireHandKeys();
        assert.ok(
          retire.some((x) => x.includes("manual market")),
          "retire refused too",
        );
        assert.ok(handKeysPresent(), "nothing was shredded by the refused retire");
        return `refused: ${r1.join(" + ")}; retire-hand-keys refused with M0 Trading, key files untouched`;
      },
      true,
    );

    await step(
      "1c",
      async () => {
        await v.waitForChainTime(M["M0"]!.fields.windowEnd + 72n * HOUR + 1n, 240_000);
        const s = await keeperCycle();
        assert.equal(
          resultsFor(s, M["M0"]!.address).filter((x) => x.startsWith("void_market")).length,
          1,
        );
        assert.equal(await status("M0"), "Finalized");
        const refusedKeys = (await switchKeeperPreconditions()).filter((x) =>
          x.includes("key files"),
        );
        assert.equal(refusedKeys.length, 1, "with M0 voided the hand key files still refuse");
        const out = await retireHandKeys();
        assert.deepEqual(out, []);
        assert.equal(handKeysPresent(), false, "key files gone");
        assert.deepEqual(await switchKeeperPreconditions(), []);
        return "M0 voided, 3 credentials match the Config, hand key files shredded, preconditions pass";
      },
      true,
    );

    // ============================================================ start: key holders, checkers, keeper (row 2)
    const tStart = Date.now();
    assert.ok(
      Date.now() < Number(T1) * 1000 - 120_000,
      "the manual phase took too long: T1 is less than 2 minutes away",
    );
    await step("2", async () => {
      // the key holders were "installed days ago": prime the state with the real code, then give it an old epoch
      for (const l of LETTERS) {
        const p = startKeyd(l);
        await started_(p, '"msg":"listening"');
        await p.stop();
        const db = new DatabaseSync(join(keydState(l), "sign.sqlite"));
        const past = Math.floor(Date.now() / 1000) - 5 * 86_400;
        db.prepare("UPDATE meta SET state_created_at_s = ?, sign_epoch_s = ? WHERE id = 1").run(
          past,
          past,
        );
        db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
        db.close();
        const hp = join(keydHwm(l), "hwm.json");
        const h = JSON.parse(readFileSync(hp, "utf8")) as Record<string, unknown>;
        h["sign_epoch_s"] = past;
        writeFileSync(hp, JSON.stringify(h));
      }
      const kp = LETTERS.map((l) => startKeyd(l));
      for (const p of kp) await started_(p, '"msg":"listening"');
      const cp = LETTERS.map((l) => startChecker(l, l));
      for (const p of cp) await started_(p, '"msg":"signer_started"');
      // key_loaded lines come from the key holders only, and carry public keys only
      for (const [i, l] of LETTERS.entries()) {
        const line = kp[i]!.buf.split("\n").find((x) => x.includes("key_loaded"));
        assert.ok(line, `key holder ${l} logged key_loaded`);
        assert.ok(
          line.includes(hex(keyOf(l).keypair.publicKey.toBytes())),
          "public key in the line",
        );
        assert.ok(!cp[i]!.buf.includes("key_loaded"), "a checker logged key_loaded");
      }
      // health ok on every checker (after its first scan)
      for (const l of LETTERS)
        await waitUntil(
          `health of ${l}`,
          async () => {
            const r = await ipc(l, "health", "");
            return r["ok"] === true && (r["result"] as { ok: boolean }).ok;
          },
          60_000,
          1000,
        );
      // the keeper (real process, source signers)
      const env: Record<string, string> = {
        ...baseEnv(),
        RPC_URL: proxy.url,
        POW_CONFIG: configPath,
        POW_IDL: IDL_PATH,
        KEEPER_KEYPAIR: roles.keeper.path,
        KEEPER_DB: join(work, "keeper.sqlite"),
        KEEPER_INTERVAL_S: "60",
        KEEPER_OBSERVATION_SOURCE: "signers",
        KEEPER_SIGNERS: LETTERS.map((l) => `${l}=${sockPath(l)}`).join(","),
        KEEPER_SIGNER_TOKENS: LETTERS.map((l) => `${l}=${tokenPath(l)}`).join(","),
        LOG_LEVEL: "info",
      };
      keepers.proc = new Proc("keeper", [KEEPER_MAIN], env, logs, ORACLE_DIR);
      procs.push(keepers.proc);
      await waitUntil(
        "keeper running",
        () => {
          if (keepers.proc!.exited)
            throw new Error(
              `keeper exited (${String(keepers.proc!.code)}): ${keeperText().slice(-300)}`,
            );
          return keeperText().length > 0;
        },
        30_000,
        500,
      );
      readyAt = Date.now();
      return `3 key holders (key_loaded x3, public keys only), 3 checkers (health ok), keeper started ${Math.round((readyAt - tStart) / 1000)} s in`;
    });

    // timed fixture change: T1 (10 s before the slot); T2 shows the same page again (the confirming snapshot)
    for (const [fn, at] of [
      [phaseT1, T1],
      [phaseT2, T2],
    ] as const)
      setTimeout(fn, Number(at) * 1000 - 10_000 - Date.now()).unref();

    // ============================================================ row 3: manual markets
    await step("3", async () => {
      for (const l of LETTERS) {
        const r = await observe(l, "M1");
        assert.equal(r.obs, null);
        assert.equal(r.reason, "manual");
        const r0 = await observe(l, "M0");
        assert.equal(r0.reason, "manual");
      }
      // the archive of every checker holds fetches for the auto sources only
      const seen = new Set<number>();
      for (const l of LETTERS) {
        const db = new DatabaseSync(join(stateDir(l), "archive.sqlite"), { readOnly: true });
        for (const r of db.prepare("SELECT DISTINCT source_id AS s FROM fetches").all())
          seen.add(Number(r["s"]));
        db.close();
      }
      assert.ok(seen.size > 0, "the checkers fetched something");
      assert.ok(!seen.has(MANUAL), "a checker fetched the manual source");
      return `observe: null/manual for M0 and M1 on a, b, c; archives hold sources ${[...seen].sort().join(",")} only`;
    });

    // ============================================================ row 5: settle-manual on an auto source
    await step("5", async () => {
      const sentBefore = proxy.sent.length;
      const r = await tool("settle-manual", [
        ...common(),
        "--market",
        M["M3"]!.address.toBase58(),
        "--day",
        `${label50.a}=10mm`,
        "--evidence",
        writeFileIn(join(work, "saved"), "page-m3.html", "<p>no</p>"),
        "--oracle-key",
        throwaway[0]!.path,
        "--oracle-key",
        throwaway[1]!.path,
        "--fee-payer",
        roles.keeper.path,
        "--yes",
      ]);
      assert.equal(r.code, 2, r.out);
      assert.ok(/refused:.*(auto_source|automatic source)/.test(r.out), r.out);
      // the real keeper sends its own transactions meanwhile: only transactions that touch M3 count
      const touchesM3 = proxy.sent
        .slice(sentBefore)
        .filter((s) =>
          decodeTxInstructions(s.tx).some((ix) =>
            ix.accounts.some((a) => a.equals(M["M3"]!.address)),
          ),
        );
      assert.equal(touchesM3.length, 0, "a transaction touching M3 was sent");
      assert.equal(await status("M3"), "Trading");
      return "exit 2, refused: auto_source (O33, §19.7a item 3); nothing sent";
    });

    // ============================================================ row 4 (M2), 8 (M6), 7 first half (M5), then row 9 (dispute)
    let m2Hash = "";
    await step("4", async () => {
      await waitUntil(
        "M2 Proposed",
        async () => (await status("M2")) === "Proposed",
        240_000,
        1000,
      );
      const m = await market(M["M2"]!.address);
      const p = proposers("M2")!;
      assert.equal(p.pubkeys.length, 2, "exactly two signatures");
      reportsSeen.push(p.report);
      signaturesSeen.push(...p.sigs);
      const golden = powobs(1, S_MAIN, hex(m.rules_hash), [[label50.a, 120]]);
      m2Hash = createHash("sha256").update(golden).digest("hex");
      assert.equal(
        hex(m.report_raw_data_hash),
        m2Hash,
        "raw_data_hash = sha256 of the golden series",
      );
      assert.equal(m.report_value_mm, 120);
      assert.equal(m.report_observed_until, BASE);
      assert.equal(m.report_outcome, "Yes");
      // dispute at once (the 60 s dispute window is running): row 9's action
      await send(
        v.connection,
        [
          ixDispute(
            disputer.publicKey,
            M["M2"]!.address,
            roles.usdcMint,
            ataOf(disputer.publicKey, roles.usdcMint),
          ),
        ],
        [disputer],
      );
      assert.equal(await status("M2"), "Disputed");
      return `Proposed YES 120 mm by ${who(p.pubkeys)}; hash = golden POWOBS/1 sha256`;
    });

    // ============================================================ rows 14a, 14b, 14e (§20.14.9)
    const depthDay = (t: bigint): string => dateOf(t, "Asia/Tokyo");
    const v4Golden = (srcId: number, rulesHex: string, ws: bigint, mm: number[]): string => {
      const lines = [
        `${depthDay(ws + DAY)},${mm[1]! - mm[0]! >= 20 ? mm[1]! - mm[0]! : 0},${srcId},${mm[0]!},${mm[1]!}`,
        `${depthDay(ws + 2n * DAY)},${mm[2]! - mm[1]! >= 20 ? mm[2]! - mm[1]! : 0},${srcId},${mm[1]!},${mm[2]!}`,
      ];
      return `POWOBS/3\nsource_id=${srcId}\nrules_hash=${rulesHex}\n${lines.map((x) => `${x}\n`).join("")}`;
    };
    await step("14a", async () => {
      await waitUntil(
        "V1 Proposed",
        async () => (await status("V1")) === "Proposed",
        240_000,
        1000,
      );
      const m = await market(M["V1"]!.address);
      const p = proposers("V1")!;
      assert.equal(p.pubkeys.length, 2, "exactly two signatures");
      reportsSeen.push(p.report);
      signaturesSeen.push(...p.sigs);
      const [ws, we] = depthWin[S_D1]!;
      const golden = v4Golden(S_D1, hex(m.rules_hash), ws, [762, 863, 965]);
      assert.equal(hex(m.report_raw_data_hash), createHash("sha256").update(golden).digest("hex"));
      assert.equal(m.report_outcome, "Yes");
      assert.equal(m.report_value_mm, 203);
      assert.equal(m.report_observed_until, we);
      // parity: depth-anchors on the same CSV prints the same anchors ...
      const ev = writeFileIn(
        join(work, "depth-evidence"),
        `${new Date().toISOString().slice(0, 19).replace(/[-:]/g, "")}Z_snotel.csv`,
        depthCsv("a", S_D1),
      );
      const at = [ws, ws + DAY, we].map((t) => localOf(t, "Asia/Tokyo"));
      const da = await tool("depth-anchors", [
        "--sources",
        sourcesPath,
        "--source",
        String(S_D1),
        "--evidence",
        ev,
        ...at.flatMap((x) => ["--at", x]),
      ]);
      assert.equal(da.code, 0, da.out);
      const medians = [...da.out.matchAll(/lower median: (\d+) mm/g)].map((x) => Number(x[1]));
      assert.deepEqual(medians, [762, 863, 965], da.out);
      const flags = [...da.out.matchAll(/valid: yes -> --anchor "(.*?)"=(\S+)/g)].map(
        (x) => `${x[1]!}=${x[2]!}`,
      );
      // ... and planDepth on the manual twin (64) gives the same report fields and day lines
      const twinText = buildRulesText(
        rulesInputFor({
          marketId: 9_999n,
          entry: entries.get(S_D1M)!,
          backup: null,
          thresholdMm: 150,
          windowStart: ws,
          windowEnd: we,
          disputeWindow: 60n,
          disputeBond: BOND,
        }),
      );
      const twinAddr = pdas.market(9_999n)[0];
      const args = parseSettleArgs(
        [
          "--config",
          configPath,
          "--idl",
          IDL_PATH,
          "--sources",
          sourcesPath,
          "--records-dir",
          join(work, "twin-records"),
          "--market",
          twinAddr.toBase58(),
          ...flags.slice(0, 3).flatMap((f) => ["--anchor", f]),
          "--evidence",
          ev,
          "--oracle-key",
          roles.oracle[0]!.path,
          "--oracle-key",
          roles.oracle[1]!.path,
          "--fee-payer",
          roles.keeper.path,
          "--dry-run",
        ],
        { isTTY: false },
      );
      const plan = planSettlement(
        { args, config: loadConfig(configPath), sources: entries, localRecord: null },
        {
          now: we + 3_600n,
          config: chainConfig(roles),
          marketAddress: twinAddr,
          market: makeMarket({
            market_id: 9_999n,
            source_id: S_D1M,
            threshold_mm: 150,
            window_start: ws,
            window_end: we,
            dispute_window: 60n,
            dispute_bond: BOND,
            rules_hash: sha256(twinText),
            status: "Trading",
          }),
        },
      );
      assert.ok(
        "kind" in plan && plan.kind === "plan",
        JSON.stringify(plan, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v)),
      );
      assert.equal(plan.outcome, "YES");
      assert.equal(plan.valueMm, m.report_value_mm);
      assert.equal(plan.observedUntil, m.report_observed_until);
      const lines = (t: string) =>
        t
          .split("\n")
          .slice(3)
          .filter((x) => x !== "")
          .map((x) =>
            x
              .split(",")
              .filter((_, i) => i !== 2)
              .join(","),
          );
      assert.deepEqual(lines(plan.seriesText), lines(golden));
      return `V1 Proposed YES 203 mm by ${who(p.pubkeys)}; hash = golden POWOBS/3; depth-anchors 762/863/965 and planDepth agree`;
    });

    await step("14b", async () => {
      await waitUntil(
        "V2 Proposed",
        async () => (await status("V2")) === "Proposed",
        240_000,
        1000,
      );
      const p = proposers("V2")!;
      assert.equal(who(p.pubkeys), "ab", "a and b signed");
      reportsSeen.push(p.report);
      signaturesSeen.push(...p.sigs);
      const subject = `proposal_mismatch:${M["V2"]!.address.toBase58()}:c`;
      // as row 8: restart c at once to force a scan inside the 60 s dispute window (the scan interval is >= 60 s,
      // so waiting for c's own next scan can miss Proposed: the keeper finalizes after the window)
      if (!checker["c"]!.buf.includes(subject)) {
        await stopChecker("c");
        freshSock("c");
        const c = startChecker("c", "c");
        await started_(c, '"msg":"signer_started"');
        await waitUntil(
          "c's proposal_mismatch for V2 (after restart)",
          () => c.buf.includes(subject),
          60_000,
          500,
        ).catch(async (e: unknown) => {
          const st = await status("V2");
          const tail = c.buf
            .split("\n")
            .filter((l) => /proposal_|observe|V2|depth_/.test(l))
            .slice(-15)
            .join("\n");
          throw new Error(
            `${e instanceof Error ? e.message : String(e)}; V2 status ${st}; c log:\n${tail}`,
          );
        });
      }
      assert.ok(!checker["a"]!.buf.includes(`proposal_mismatch:${M["V2"]!.address.toBase58()}:a`));
      return "V2 lands with a and b; c (other a_1) raised proposal_mismatch";
    });

    await step("14e", async () => {
      const [ws] = depthWin[S_D4]!;
      const m = await market(M["V4"]!.address);
      const now = await v.chainNow();
      const ask = async (series: string): Promise<Record<string, unknown>> => {
        const sum = series
          .split("\n")
          .slice(3)
          .filter((x) => x !== "")
          .reduce((a, x) => a + Number(x.split(",")[1]), 0);
        const rep = reportBytes({
          programId: Buffer.from(PROGRAM_ID.toBytes()),
          market: Buffer.from(M["V4"]!.address.toBytes()),
          marketId: M["V4"]!.id,
          sourceId: S_D4,
          rulesHash: Buffer.from(m.rules_hash),
          outcome: 0,
          valueMm: sum,
          observedUntil: ws + 2n * DAY,
          rawDataHash: createHash("sha256").update(series).digest(),
          nonce: now,
        });
        const t = await talk(
          keydSock("a"),
          JSON.stringify({
            op: "sign",
            report_hex: rep.toString("hex"),
            series_text: series,
            window_start_s: Number(ws),
            chain_s: Number(now),
          }) + "\n",
          10_000,
        );
        return firstLine(t.text);
      };
      const rh = hex(m.rules_hash);
      const d1 = depthDay(ws + DAY);
      const d2 = depthDay(ws + 2n * DAY);
      const notRise = `POWOBS/3\nsource_id=${S_D4}\nrules_hash=${rh}\n${d1},500,${S_D4},762,863\n`;
      const broken = `POWOBS/3\nsource_id=${S_D4}\nrules_hash=${rh}\n${d1},101,${S_D4},762,863\n${d2},102,${S_D4},870,972\n`;
      const r1 = await ask(notRise);
      const r2 = await ask(broken);
      assert.deepEqual(r1, { refused: "series" });
      assert.deepEqual(r2, { refused: "series" });
      assert.equal(await status("V4"), "Trading");
      return "key holder a: line != rise -> series; continuity broken -> series; nothing signed";
    });

    await step("8", async () => {
      await waitUntil(
        "M6 Proposed",
        async () => (await status("M6")) === "Proposed",
        120_000,
        1000,
      );
      const p = proposers("M6")!;
      assert.equal(who(p.pubkeys), "ab", "a and b signed");
      reportsSeen.push(p.report);
      signaturesSeen.push(...p.sigs);
      const m = await market(M["M6"]!.address);
      assert.equal(m.report_value_mm, 120);
      // c's watcher raises proposal_mismatch at its next market scan. The localnet dispute window is 60 s and the
      // scan interval is at least 60 s, so a scan could miss the Proposed state altogether (the keeper finalizes
      // after the window). A restarted checker scans at once, from its own archive: restart c to force that scan.
      await stopChecker("c");
      freshSock("c");
      const c = startChecker("c", "c");
      await started_(c, '"msg":"signer_started"');
      await waitUntil(
        "proposal_mismatch on c",
        () => c.buf.includes("proposal_mismatch"),
        60_000,
        500,
      );
      assert.ok(!checker["a"]!.buf.includes("proposal_mismatch:a:"), "a did not alert");
      return "M6 lands by a and b (120 mm); c (110 mm) raised proposal_mismatch (c restarted to force a scan inside the 60 s window)";
    });

    await step(
      "9",
      async () => {
        // each signer writes evidence/<M2>/ on its next scan
        const M2A = M["M2"]!.address.toBase58();
        for (const l of LETTERS)
          await waitUntil(
            `evidence of ${l}`,
            () => existsSync(join(stateDir(l), "evidence", M2A, "series.txt")),
            150_000,
            1000,
          );
        const m = await market(M["M2"]!.address);
        const golden = powobs(1, S_MAIN, hex(m.rules_hash), [[label50.a, 120]]);
        for (const l of LETTERS) {
          const e = join(stateDir(l), "evidence", M2A);
          const series = readFileSync(join(e, "series.txt"), "utf8");
          assert.equal(series, golden, `series of ${l}`);
          assert.equal(createHash("sha256").update(series).digest("hex"), m2Hash, `hash of ${l}`);
          assert.equal(readFileSync(join(e, "series-hash.txt"), "utf8").trim(), m2Hash);
          assert.ok(existsSync(join(e, "snapshots.csv")), "snapshots.csv");
          assert.ok(existsSync(join(e, "onchain.json")), "onchain.json");
        }
        return "evidence/<M2>/ on a, b, c: series.txt = golden series, sha256 = on-chain hash (no verify-evidence tool exists yet)";
      },
      true,
    );

    // ---- row 7, first half: M5 never gets a proposal; signer_disagreement
    const m5Addr = M["M5"]!.address.toBase58();
    await waitUntil(
      "signer_disagreement for M5",
      () => keeperText().includes(`signer_disagreement:${m5Addr}`),
      150_000,
      1000,
    );
    assert.equal(await status("M5"), "Trading");

    // ============================================================ row 6 action: stop signer c
    await stopChecker("c");
    const cStoppedAt = Date.now();

    // ============================================================ a's key holder: snapshot (older state), then rows 10, 11
    // snapshot of a's sign.sqlite after it signed M2 and M6 (seq >= 2), copied while the key holder is stopped
    const snap = join(dir, "keyd-a-snapshot");
    await keyd["a"]!.stop();
    mkdirSync(snap, { recursive: true });
    for (const f of readdirSync(keydState("a")))
      copyFileSync(join(keydState("a"), f), join(snap, f));
    const snapSeq = Number(
      (() => {
        const db = new DatabaseSync(join(snap, "sign.sqlite"), { readOnly: true });
        const r = db.prepare("SELECT MAX(seq) AS s FROM signatures").get();
        db.close();
        return r?.["s"] ?? 0;
      })(),
    );
    assert.ok(snapSeq >= 1, "a signed at least once before the snapshot");
    {
      const p = startKeyd("a");
      await started_(p, '"msg":"listening"');
    }

    // ---- row 10: a signs YES for M7; then a fresh-state checker a2 (other data) sends a NO report
    await step("10", async () => {
      const o = await waitUntil(
        "a observes M7",
        async () => (await observe("a", "M7")).obs,
        60_000,
        1000,
      );
      assert.equal(o.outcome, 0);
      const yes = await reportFor("M7", o);
      const sig = await signVia("a", yes);
      assert.ok("signature" in sig, JSON.stringify(sig));
      assert.ok(
        verifyBytes(pubOf("a"), yes, Buffer.from(sig.signature, "hex")),
        "the signature verifies",
      );
      reportsSeen.push(yes);
      signaturesSeen.push(Buffer.from(sig.signature, "hex"));
      // b and c do not see that day yet: the keeper cannot land M7 (one observation is no quorum)
      assert.equal(await status("M7"), "Trading");
      // swap checker a for a2: fresh state, other data (its pin for that day is 5 mm: NO)
      await stopChecker("a");
      freshSock("a");
      const a2 = startChecker("a2", "a", {
        state: stateDir("a", "-2"),
        fixtures: fixDir("a", "-2"),
      });
      await started_(a2, '"msg":"signer_started"');
      const o2 = await waitUntil(
        "a2 observes M7",
        async () => (await observe("a2", "M7")).obs,
        60_000,
        1000,
      );
      assert.equal(o2.outcome, 1, "a2 sees NO");
      const no = await reportFor("M7", o2);
      const refused = await signVia("a2", no);
      assert.deepEqual(refused, { refused: "outcome_lock" });
      const subject = `sign_conflict:a:${M["M7"]!.address.toBase58()}`;
      await waitUntil("sign_conflict alert", () => a2.buf.includes(subject), 20_000, 500);
      const n = a2.buf.split("\n").filter((l) => l.includes("sign_conflict")).length;
      assert.equal(n, 1, "one sign_conflict");
      await stopChecker("a2");
      freshSock("a");
      return "a signed YES for M7; fresh-state checker a2 (sees 5 mm -> NO) sent NO: key holder said outcome_lock, one sign_conflict";
    });

    // ---- row 11: restart checker a between observe and sign of M8
    await step("11", async () => {
      const a = startChecker("a", "a");
      await started_(a, '"msg":"signer_started"');
      const o = await waitUntil(
        "a observes M8",
        async () => (await observe("a", "M8")).obs,
        60_000,
        1000,
      );
      const rep = await reportFor("M8", o);
      await stopChecker("a");
      freshSock("a");
      const a3 = startChecker("a", "a");
      await started_(a3, '"msg":"signer_started"');
      const o2 = await waitUntil(
        "a observes M8 after the restart",
        async () => (await observe("a", "M8")).obs,
        60_000,
        1000,
      );
      assert.deepEqual(o2, o, "the same observation after the restart");
      const sig = await signVia("a", rep);
      assert.ok("signature" in sig, JSON.stringify(sig));
      assert.ok(
        verifyBytes(pubOf("a"), rep, Buffer.from(sig.signature, "hex")),
        "same report, valid signature",
      );
      reportsSeen.push(rep);
      signaturesSeen.push(Buffer.from(sig.signature, "hex"));
      return "the same report (observed before the restart) was signed by a after it";
    });

    // ---- M4 (day visible to a and b at T1, c is down): lands with a and b
    await waitUntil("M4 Proposed", async () => (await status("M4")) === "Proposed", 420_000, 2000);
    const p4 = proposers("M4")!;
    reportsSeen.push(p4.report);
    signaturesSeen.push(...p4.sigs);

    // ---- row 5c: a signs YES for M10, then the OLDER sign.sqlite is copied back
    const newer = join(dir, "keyd-a-newer");
    let aKeydStoppedAt = Date.now();
    await step("5c", async () => {
      const o = await waitUntil(
        "a observes M10",
        async () => (await observe("a", "M10")).obs,
        60_000,
        1000,
      );
      const rep = await reportFor("M10", o);
      const sig = await signVia("a", rep);
      assert.ok("signature" in sig, JSON.stringify(sig));
      reportsSeen.push(rep);
      signaturesSeen.push(Buffer.from(sig.signature, "hex"));
      await keyd["a"]!.stop();
      aKeydStoppedAt = Date.now();
      mkdirSync(newer, { recursive: true });
      for (const f of readdirSync(keydState("a")))
        copyFileSync(join(keydState("a"), f), join(newer, f));
      for (const f of readdirSync(keydState("a"))) rmSync(join(keydState("a"), f));
      for (const f of readdirSync(snap)) copyFileSync(join(snap, f), join(keydState("a"), f));
      const p = startKeyd("a");
      await waitUntil("key holder a exits", () => p.exited, 30_000, 300);
      assert.equal(p.code, 2, p.buf);
      assert.ok(/keyd_refused.*"code":"state"/.test(p.buf), p.buf.slice(-300));
      const probe = await signVia("a", rep);
      assert.deepEqual(probe, { refused: "keyd" });
      return "key holder a refused to start (state, exit 2); checker a answered sign -> keyd";
    });

    // ============================================================ row 6: M4 with a and b; signer_unreachable for c
    await step("6", async () => {
      assert.equal(who(p4.pubkeys), "ab", "M4 landed with a and b");
      await waitUntil(
        "signer_unreachable for c",
        () => /signer_unreachable:(c|2):/.test(keeperText()),
        480_000,
        2000,
      );
      const secs = Math.round((Date.now() - cStoppedAt) / 1000);
      return `M4 landed with a and b (c down); signer_unreachable for c raised ${secs} s after c stopped`;
    });
    // c comes back (it runs the T1 slot late, within 15 min, from its own archive)
    {
      freshSock("c");
      const c = startChecker("c", "c");
      await started_(c, '"msg":"signer_started"');
    }

    // ---- row 14d, first half (before +72 h): observe is incomplete on all three, the market is still Trading
    const v4Seen: { l: string; reason: string | null; obs: unknown }[] = [];
    let v4SeenError: unknown = null;
    try {
      for (const l of LETTERS) {
        if (checker[l] === undefined) continue;
        const r = await observe(l, "V4");
        v4Seen.push({ l, reason: r.reason, obs: r.obs });
      }
    } catch (e) {
      v4SeenError = e;
    }

    // ============================================================ row 7 second half: void at the preloaded +72 h
    await step("7", async () => {
      await v.waitForChainTime(we5 + 72n * HOUR + 1n, 600_000);
      await waitUntil(
        "M5 voided by the keeper",
        async () => (await status("M5")) === "Finalized",
        150_000,
        2000,
      );
      const m = await market(M["M5"]!.address);
      assert.equal(m.outcome, "Void");
      assert.equal(proposers("M5"), null, "M5 never had a proposal");
      await waitUntil(
        "keeper logged void_market",
        () => keeperText().includes("void_market"),
        30_000,
        500,
      );
      const subjects = new Set(
        [...keeperText().matchAll(new RegExp(`signer_disagreement:${m5Addr}:[0-9a-f]+`, "g"))].map(
          (x) => x[0],
        ),
      );
      assert.ok(subjects.size >= 1);
      const h = M["M5"]!.holder;
      const before = await bal(ataOf(h.publicKey, roles.usdcMint));
      await send(
        v.connection,
        [
          ixRedeem(
            h.publicKey,
            M["M5"]!.address,
            {
              userYes: M["M5"]!.holderYes,
              userNo: M["M5"]!.holderNo,
              userUsdc: ataOf(h.publicKey, roles.usdcMint),
            },
            1_000_000n,
            0n,
          ),
        ],
        [h],
      );
      assert.equal(
        (await bal(ataOf(h.publicKey, roles.usdcMint))) - before,
        500_000n,
        "50 cents per share",
      );
      return `no proposal; ${subjects.size} distinct signer_disagreement subject(s); M5 VOID at +72 h; 1 YES share redeems 500000 (50 cents)`;
    });

    // ============================================================ rows 14c and 14d: v4 VOID at the preloaded +72 h
    const voided = async (name: string): Promise<void> => {
      await waitUntil(
        `${name} voided`,
        async () => (await status(name)) === "Finalized",
        150_000,
        2000,
      );
      const m = await market(M[name]!.address);
      assert.equal(m.outcome, "Void");
      assert.equal(proposers(name), null, `${name} never had a proposal`);
    };
    await step("14c", async () => {
      await voided("V3");
      const a = M["V3"]!.address.toBase58();
      const subjects = new Set(
        [...keeperText().matchAll(new RegExp(`signer_disagreement:${a}:[0-9a-f]+`, "g"))].map(
          (x) => x[0],
        ),
      );
      assert.ok(subjects.size >= 1, "signer_disagreement for V3");
      return `V3: no proposal; ${subjects.size} signer_disagreement subject(s); VOID at +72 h (50/50)`;
    });
    await step("14d", async () => {
      if (v4SeenError !== null)
        throw v4SeenError instanceof Error ? v4SeenError : new Error("observe failed for V4");
      assert.ok(v4Seen.length >= 2, `observed on ${v4Seen.map((x) => x.l).join(",")}`);
      for (const x of v4Seen) {
        assert.equal(x.obs, null, `${x.l} has an observation for V4`);
        assert.equal(x.reason, "incomplete", `${x.l}: ${String(x.reason)}`);
      }
      await voided("V4");
      for (const l of LETTERS)
        assert.ok(
          !(checker[l]?.buf ?? "").includes(
            `"market":"${M["V4"]!.address.toBase58()}","outcome":1`,
          ),
        );
      return `V4: observe incomplete on ${v4Seen.map((x) => x.l).join(", ")}; never NO; VOID at +72 h (50/50)`;
    });

    // ============================================================ row 5b: the v3 pair
    await step(
      "5b",
      async () => {
        // chain time is past the backup deadline D5 but the confirming slot T2 is not processed yet
        await v.waitForChainTime(D5 + 5n, 600_000);
        assert.ok(Date.now() < Number(T2) * 1000 - 20_000, "the test is late: T2 is too close");
        for (const l of LETTERS) {
          const r = await observe(l, "M9");
          assert.equal(r.obs, null, `${l} observes before T2`);
          assert.equal(r.reason, "incomplete", `${l}: ${String(r.reason)}`);
        }
        assert.equal(await status("M9"), "Trading");
        await waitUntil(
          "M9 Proposed",
          async () => (await status("M9")) === "Proposed",
          480_000,
          2000,
        );
        const m = await market(M["M9"]!.address);
        const L = dateOf(lock5, zone);
        const golden = powobs(2, S_V3, hex(m.rules_hash), [[L, 40, S_V3B]]);
        const pinRows = (): string => {
          const out: string[] = [];
          for (const l of LETTERS) {
            const db = new DatabaseSync(join(stateDir(l), "pins.sqlite"), { readOnly: true });
            for (const r of db.prepare("SELECT * FROM pins WHERE source_id IN (52, 53)").all())
              out.push(`${l}:${JSON.stringify(r)}`);
            db.close();
          }
          return out.join(" | ");
        };
        const got = `${m.report_outcome}/${m.report_value_mm}/${hex(m.report_raw_data_hash).slice(0, 8)}`;
        const want = `Yes/40/${createHash("sha256").update(golden).digest("hex").slice(0, 8)}`;
        if (got !== want) throw new Error(`M9 report ${got}, wanted ${want}; pins ${pinRows()}`);
        const p = proposers("M9")!;
        reportsSeen.push(p.report);
        signaturesSeen.push(...p.sigs);
        for (const l of LETTERS)
          assert.ok(!(checker[l]?.buf ?? "").includes("day_changed"), `${l} logged day_changed`);
        assert.ok(!keeperText().includes("day_changed"));
        return `incomplete on a, b, c until T2; then POWOBS/2 backup report (YES 40 mm, ${L},40,${S_V3B}) landed by ${who(p.pubkeys)}; no day_changed`;
      },
      true,
    );

    // ---- M7, M8, M10 land with b and c (a's key holder is down); then a's real state is put back
    for (const n of ["M7", "M8", "M10"]) {
      await waitUntil(`${n} Proposed`, async () => (await status(n)) === "Proposed", 480_000, 2000);
      const p = proposers(n)!;
      assert.equal(who(p.pubkeys), "bc", `${n} landed with b and c`);
      reportsSeen.push(p.report);
      signaturesSeen.push(...p.sigs);
    }
    rows.get("5c")!.detail += "; M10 lands with b and c";
    rows.get("11")!.detail += "; M8 lands (b, c)";
    rows.get("10")!.detail += "; M7 lands (b, c)";
    // put a's real state back: the gap rule (15 min without a sign of life) must not have started a new epoch
    assert.ok(
      Date.now() - aKeydStoppedAt < 14 * 60_000,
      "too slow: key holder a was down for over 14 minutes",
    );
    for (const f of readdirSync(keydState("a"))) rmSync(join(keydState("a"), f));
    for (const f of readdirSync(newer)) copyFileSync(join(newer, f), join(keydState("a"), f));
    {
      const p = startKeyd("a");
      await started_(p, '"msg":"listening"');
    }

    // ============================================================ row 12: a skewed checker b
    await step("12", async () => {
      // all three checkers restart with EMPTY state (they re-pin from their first fetch); b gets a +301 s wall clock.
      // The key holders are the same; a's key holder runs its real state again.
      for (const l of LETTERS) {
        await stopChecker(l);
        freshSock(l);
      }
      freshTrio();
      const a3 = startChecker("a3", "a", {
        state: stateDir("a", "-3"),
        fixtures: fixDir("a", "-3"),
      });
      const b2 = startChecker("b2", "b", {
        state: stateDir("b", "-2"),
        fixtures: fixDir("b", "-2"),
        offsetMs: 301_000,
      });
      const c3 = startChecker("c3", "c", {
        state: stateDir("c", "-3"),
        fixtures: fixDir("c", "-3"),
      });
      for (const p of [a3, b2, c3]) await started_(p, '"msg":"signer_started"');
      await sleep(5000);
      // b2: the fetch happened (its fixture shows M12's day) but the clock check failed, so nothing pinned
      const pdb = new DatabaseSync(join(stateDir("b", "-2"), "pins.sqlite"), { readOnly: true });
      const pins = Number(pdb.prepare("SELECT COUNT(*) AS n FROM pins").get()?.["n"]);
      pdb.close();
      assert.equal(pins, 0, "b2 pinned something");
      const adb = new DatabaseSync(join(stateDir("b", "-2"), "archive.sqlite"), { readOnly: true });
      const bad = Number(
        adb.prepare("SELECT COUNT(*) AS n FROM fetches WHERE clock_ok = 0").get()?.["n"],
      );
      adb.close();
      assert.ok(bad > 0, "b2's fetches carry clock_ok = 0");
      const r = await observe("b2", "M12");
      assert.equal(r.obs, null);
      assert.equal(r.reason, "clock_skew");
      // a valid M12 report (built from a3's observation) is refused by b2 with clock_skew
      const oa = await waitUntil(
        "a3 observes M12",
        async () => (await observe("a3", "M12")).obs,
        120_000,
        2000,
      );
      const rep = await reportFor("M12", oa);
      assert.deepEqual(await signVia("b2", rep), { refused: "clock_skew" });
      // M12 settles with a and c
      await waitUntil(
        "M12 Proposed",
        async () => (await status("M12")) === "Proposed",
        240_000,
        2000,
      );
      const p = proposers("M12")!;
      assert.equal(who(p.pubkeys), "ac", "M12 landed with a and c");
      return "b2 (+301 s): fetched, no pins, observe -> clock_skew, sign -> clock_skew; M12 landed with a and c";
    });

    // ============================================================ row 13: leak scan
    await step("13", async () => {
      for (const p of procs) p.child.stdout?.removeAllListeners("data");
      // every process down first: the strace files are complete only then
      for (const p of procs) await p.stop(3000);
      // collect the signatures and reports that were on chain
      for (const n of Object.keys(M)) {
        const p = proposers(n);
        if (p !== null) {
          reportsSeen.push(p.report);
          signaturesSeen.push(...p.sigs);
        }
      }
      const needles: string[] = [];
      for (const r of reportsSeen) needles.push(...encodings(r));
      for (const s of signaturesSeen) needles.push(...encodings(s));
      for (const l of LETTERS) {
        needles.push(token[l].hex, Buffer.from(token[l].bytes).toString("base64"));
        needles.push(...secretEncodings(keyOf(l).keypair));
      }
      assert.ok(
        reportsSeen.length >= 5 && signaturesSeen.length >= 5,
        "the scan has real material",
      );
      const scanDirs = [
        logs,
        work,
        socks,
        ...LETTERS.flatMap((l) => [stateDir(l), join(dir, `keyd-${l}`), fixDir(l)]),
        stateDir("a", "-2"),
        stateDir("b", "-2"),
      ].filter((d) => existsSync(d));
      const hits = findLeaks(scanDirs, needles);
      assert.deepEqual(hits, [], `leaks: ${hits.slice(0, 3).join(" | ")}`);
      // who opened a key file: strace of every process
      let detail = "";
      if (straceOk) {
        const keyPaths = LETTERS.map((l) => join(credDir(l), `oracle-signer-${l}-key`));
        const openers = new Map<string, Set<string>>();
        for (const p of procs) {
          if (!existsSync(p.traceFile)) continue;
          const t = readFileSync(p.traceFile, "utf8");
          for (const kp of keyPaths)
            if (t.includes(kp)) {
              const set = openers.get(p.name) ?? new Set<string>();
              set.add(kp);
              openers.set(p.name, set);
            }
        }
        for (const name of openers.keys())
          assert.ok(name.startsWith("keyd-"), `${name} opened a key file`);
        for (const l of LETTERS)
          assert.ok(
            [...openers.entries()].some(([n, s]) => n.startsWith(`keyd-${l}-`) && s.size === 1),
            `key holder ${l} opened exactly its own key`,
          );
        detail = `strace: only key holders opened the 3 key files (${[...openers.keys()].length} processes)`;
      } else detail = "strace missing: the key-file opener check was NOT done";
      return `${hits.length} leaks in ${scanDirs.length} dirs (${needles.length} needles: ${reportsSeen.length} reports, ${signaturesSeen.length} signatures, tokens, keys); ${detail}`;
    });
  });
});
