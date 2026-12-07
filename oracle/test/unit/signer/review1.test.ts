// Milestone S review 1 regressions (docs/oracle.md §19.7b items 9, 11, 12, 13 and the runtime half of 15).
//   9  a pending day (deadline passed, primary not closed) blocks the observation and `sign` (`observation`);
//   11 a retired source still signs; any other status or an unknown id → `unknown_source`;
//   12 a bad sources.yaml or lock, or an archive open failure → one `signer_refused` line, exit 2;
//   13 a key holder that is down at start raises `keyd_down:<i>:<UTC date>`;
//   15 plain Node 24 (default type stripping, no flags, no build) loads the key holder's module graph.
// The sign path is driven through `handleSign` (oracle/src/signer/sign.ts) with fake chain reads and a fake key
// holder that records every call; the start tests run the real `oracle/src/signer/main.ts` against a JSON-RPC stub
// on 127.0.0.1 (localnet), with fixture fetches only (no network).
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { buildRulesText, rulesHash } from "../../../src/rules.ts";
import { rulesInputFor } from "../../../src/rules-input.ts";
import type { Pin } from "../../../src/pins.ts";
import { observe, type MarketSpec, type PinLookup } from "../../../src/settle.ts";
import type { SourceEntry } from "../../../src/sources.ts";
import { pdas } from "../../../../services/common/test/helpers/program.ts";
import { IDL_PATH, PROGRAM_ID } from "../../../../services/common/test/helpers/env.ts";
import { writeConfigFile } from "../../../../services/common/test/helpers/misc.ts";
import {
  RpcFailure,
  startStubRpc,
  type StubRpc,
} from "../../../../services/common/test/helpers/rpc-stub.ts";
import { makeMarket } from "../../../../services/keeper/test/helpers/market.ts";
import { MINUTE, HOUR, sec, utc, zer, zerBackup } from "../../helpers/checker.ts";
import { ORACLE_ROOT, ORACLE_SRC, REPO_ROOT } from "../../helpers/paths.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";
import { load, makeKey, makeToken, reportBytes, sha256hex } from "../../helpers/signer.ts";

type PublicKey = typeof PROGRAM_ID;
const PublicKey = PROGRAM_ID.constructor as new (b: Uint8Array) => PublicKey;

interface SignModule {
  handleSign: (
    d: Record<string, unknown>,
    reportHex: string,
  ) => Promise<{ signature?: string; refused?: string }>;
}
const signMod = (): Promise<SignModule> =>
  load<SignModule>(new URL("../../../src/signer/sign.ts", import.meta.url));

// ------------------------------------------------------------------------------------------------ fixtures
// ZER (200) with its named backup DAV (202). Day D = [D 06:00Z, D+1 06:00Z); lock = end + 150 min;
// backup deadline = lock + 12 h. Window 17–19 Nov 2026, threshold 150 mm.
const END = (d: number): number => utc(2026, 11, d + 1, 6);
const WS = sec(utc(2026, 11, 17, 6));
const WE = sec(END(19));
const NOW_MS = END(19) + 150 * MINUTE + HOUR; // 20 Nov 09:30Z: day 17's deadline (18 Nov 20:30Z) long passed
const NOW_S = BigInt(NOW_MS / 1000);
const MARKET_ID = 55n;
const [ADDR] = pdas.market(MARKET_ID);

const pin = (source_id: number, day: string, mm: number, slot: number): Pin => ({
  source_id,
  day,
  mm,
  fetch_id: 10 + Number(day.slice(-2)),
  body_sha256: "ab".repeat(32),
  parser_id: "meteoswiss-nime@1#000000000000",
  pinned_at_ms: slot,
  after_gap: false,
  slot_ms: slot,
  confirmed_slot_ms: slot,
  bodies: ["ab".repeat(32)],
});
/** Days 18 and 19 pinned on time (100 mm each); day 17 has no value anywhere. */
const PINS = [
  pin(200, "2026-11-18", 100, END(18) + 150 * MINUTE),
  pin(200, "2026-11-19", 100, END(19) + 150 * MINUTE),
];
/** `day17Closed`: the scheduler's primary_closed(200, 2026-11-17); every other day is closed. */
const lookup = (day17Closed: boolean): PinLookup => ({
  get: (s, d) => PINS.find((p) => p.source_id === s && p.day === d),
  primaryClosed: (s, d) => (s === 200 && d === "2026-11-17" ? day17Closed : true),
});

const primary = (over: Partial<SourceEntry> = {}): SourceEntry =>
  zer({ backup_id: 202, settlement: "auto", status: "enabled", ...over });
const backup = (): SourceEntry => zerBackup({ settlement: "auto", status: "enabled" });

const spec = (): MarketSpec => ({
  market: ADDR.toBase58(),
  primary: primary(),
  backup: backup(),
  rulesHash: new Uint8Array(32),
  rules: "v3",
  thresholdMm: 150,
  windowStart: WS,
  windowEnd: WE,
});

/** The report a keeper would ask for if day 17 were skipped: YES on days 18–19 (POWOBS/2). */
function skipReport(rules: Uint8Array): { hex: string; series: string } {
  const series =
    "POWOBS/2\nsource_id=200\nrules_hash=" +
    Buffer.from(rules).toString("hex") +
    "\n2026-11-18,100,200\n2026-11-19,100,200\n";
  const hex = reportBytes({
    programId: PROGRAM_ID.toBuffer(),
    market: ADDR.toBuffer(),
    marketId: MARKET_ID,
    sourceId: 200,
    rulesHash: Buffer.from(rules),
    outcome: 0,
    valueMm: 200,
    observedUntil: WE,
    rawDataHash: Buffer.from(sha256hex(series), "hex"),
    nonce: NOW_S,
  }).toString("hex");
  return { hex, series };
}

function v3Hash(entry: SourceEntry): Uint8Array {
  return rulesHash(
    buildRulesText(
      rulesInputFor({
        marketId: MARKET_ID,
        entry,
        backup: backup(),
        thresholdMm: 150,
        windowStart: WS,
        windowEnd: WE,
        disputeWindow: 43_200n,
        disputeBond: 5_000_000n,
      }),
    ),
  );
}

interface Harness {
  deps: Record<string, unknown>;
  keydCalls: number;
  alerts: string[];
}
function harness(o: {
  status?: SourceEntry["status"];
  sourceId?: number;
  day17Closed: boolean;
}): Harness & {
  report: string;
} {
  const own = new PublicKey(makeKey().pub);
  const entry = primary({ status: o.status ?? "enabled" });
  const rules = v3Hash(primary());
  const market = makeMarket({
    market_id: MARKET_ID,
    source_id: o.sourceId ?? 200,
    threshold_mm: 150,
    window_start: WS,
    window_end: WE,
    rules_hash: rules,
    dispute_window: 43_200n,
    dispute_bond: 5_000_000n,
    status: "Trading",
    last_report_nonce: 0n,
  });
  const h: Harness = { deps: {}, keydCalls: 0, alerts: [] };
  h.deps = {
    letter: "a",
    chain: {
      readClock: () => Promise.resolve(NOW_S),
      readConfig: () =>
        Promise.resolve({
          oracle_signers: [own, new PublicKey(makeKey().pub), new PublicKey(makeKey().pub)],
          oracle_signer_count: 3,
          threshold: 2,
        }),
      readMarket: () => Promise.resolve(market),
      scanMarkets: () => Promise.resolve([]),
    },
    clock: {
      record: () => "ok",
      clockOk: () => true,
      estimateS: () => Number(NOW_S),
      skewS: () => 0,
    },
    programId: PROGRAM_ID,
    ownPubkey: own,
    keyd: {
      hello: () => Promise.resolve({ pubkey_hex: "", state: "ok", reason: null }),
      sign: () => {
        h.keydCalls++;
        return Promise.resolve({ refused: "test_keyd_reached" });
      },
    },
    sources: new Map<number, SourceEntry>([
      [200, entry],
      [202, backup()],
    ]),
    lookup: lookup(o.day17Closed),
    putSeries: () => undefined,
    logSign: () => undefined,
    alert: (k: string, s: string) => h.alerts.push(`${k}|${s}`),
    log: () => undefined,
  };
  return Object.assign(h, { report: skipReport(rules).hex });
}

// ------------------------------------------------------------------------------------------------ item 9

describe("§19.7b item 9: a pending day blocks the observation and the signature", () => {
  it("observe: day 17 past its deadline but primary not closed → incomplete, never a YES from days 18–19", () => {
    const r = observe(spec(), lookup(false), NOW_MS);
    assert.equal(r.observation, null, "a YES was built around a pending day");
    assert.equal(r.reason, "incomplete");
  });
  it("control: once day 17 is closed (no value anywhere) the YES on days 18–19 stands", () => {
    const o = observe(spec(), lookup(true), NOW_MS).observation;
    assert.ok(o, "no observation");
    assert.equal(o.outcome, 0);
    assert.equal(o.value_mm, 200);
  });
  it("handleSign: the day-skipping YES report → refused observation; the key holder is never asked", async () => {
    const { handleSign } = await signMod();
    const h = harness({ day17Closed: false });
    const res = await handleSign(h.deps, h.report);
    assert.deepEqual(res, { refused: "observation" });
    assert.equal(h.keydCalls, 0);
  });
  it("control: the same report with day 17 closed reaches the key holder", async () => {
    const { handleSign } = await signMod();
    const h = harness({ day17Closed: true });
    assert.deepEqual(await handleSign(h.deps, h.report), { refused: "test_keyd_reached" });
    assert.equal(h.keydCalls, 1);
  });
});

// ------------------------------------------------------------------------------------------------ item 11

describe("§19.7b item 11: enabled or retired sources sign; anything else is unknown_source", () => {
  it("a retired source still reaches the key holder", async () => {
    const { handleSign } = await signMod();
    const h = harness({ status: "retired", day17Closed: true });
    assert.deepEqual(await handleSign(h.deps, h.report), { refused: "test_keyd_reached" });
  });
  it("a recording source → unknown_source, the key holder is never asked", async () => {
    const { handleSign } = await signMod();
    const h = harness({ status: "recording", day17Closed: true });
    assert.deepEqual(await handleSign(h.deps, h.report), { refused: "unknown_source" });
    assert.equal(h.keydCalls, 0);
  });
  it("observe on the same spec with a retired primary still observes", () => {
    const r = observe({ ...spec(), primary: primary({ status: "retired" }) }, lookup(true), NOW_MS);
    assert.equal(r.observation?.value_mm, 200);
  });
});

// ------------------------------------------------------------------------------------------------ items 12, 13

const MAIN = join(ORACLE_SRC, "signer", "main.ts");
const stubs: StubRpc[] = [];
after(async () => {
  for (const s of stubs.splice(0)) await s.close();
});

async function rpc(): Promise<StubRpc> {
  const s = await startStubRpc((method) => {
    if (method === "getGenesisHash") return "LocalnetGenesis1111111111111111111111111111";
    if (method === "getVersion") return { "solana-core": "3.1.10", "feature-set": 0 };
    if (method === "getHealth") return "ok";
    if (method === "getAccountInfo")
      return {
        context: { slot: 1 },
        value: {
          data: ["", "base64"],
          executable: true,
          lamports: 1,
          owner: "BPFLoaderUpgradeab1e11111111111111111111111",
          rentEpoch: 0,
          space: 0,
        },
      };
    return new RpcFailure(-32601, `stub: ${method}`);
  });
  stubs.push(s);
  return s;
}

async function startEnv(over: Record<string, string> = {}): Promise<Record<string, string>> {
  const root = makeTmpDir("pow-s-start");
  const key = (): PublicKey => new PublicKey(makeKey().pub);
  const config = writeConfigFile(root, {
    cluster: "localnet",
    admin: key(),
    oracleSigners: [key(), key(), key()],
    oracleThreshold: 2,
    powusdMint: key(),
    powusdMintAuthority: key(),
  });
  const token = join(root, "oracle-ipc-token-a");
  writeFileSync(token, makeToken().fileText);
  chmodSync(token, 0o400);
  const fixtures = join(root, "fixtures");
  mkdirSync(fixtures);
  writeFileSync(join(fixtures, "index.json"), "{}");
  const stub = await rpc();
  return {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    RPC_URL: stub.url,
    POW_CONFIG: config,
    POW_IDL: IDL_PATH,
    ORACLE_SIGNER_INDEX: "0",
    ORACLE_IPC_TOKEN: token,
    ORACLE_LISTEN: join(root, "signer-a.sock"),
    ORACLE_KEYD_SOCKET: join(root, "no-keyd", "key.sock"),
    ORACLE_STATE_DIR: join(root, "state"),
    ORACLE_SOURCES: join(ORACLE_ROOT, "sources.yaml"),
    ORACLE_SOURCES_LOCK: join(ORACLE_ROOT, "sources.lock.json"),
    ORACLE_FETCH_FIXTURES: fixtures,
    ...over,
  };
}
const refusedOnce = (out: string): string[] =>
  out.split("\n").filter((l) => l.includes("signer_refused"));

async function runToExit(
  env: Record<string, string>,
): Promise<{ status: number | null; out: string }> {
  // async spawn: the RPC stub lives in this process and must keep answering
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [MAIN], { env, cwd: REPO_ROOT });
    let out = "";
    p.stdout.on("data", (d: Buffer) => (out += d.toString()));
    p.stderr.on("data", (d: Buffer) => (out += d.toString()));
    const t = setTimeout(() => p.kill("SIGKILL"), 20_000);
    p.on("exit", (code) => {
      clearTimeout(t);
      resolve({ status: code, out });
    });
  });
}

describe("§19.7b item 12: sources, lock and archive failures are start refusals (exit 2)", () => {
  it("a sources.yaml that does not load → one signer_refused, exit 2", async () => {
    const dir = makeTmpDir("pow-s-bad");
    writeFileSync(join(dir, "sources.yaml"), "version: 1\nsources: [ {id: oops\n");
    const r = await runToExit(await startEnv({ ORACLE_SOURCES: join(dir, "sources.yaml") }));
    assert.equal(r.status, 2, r.out);
    assert.equal(refusedOnce(r.out).length, 1, r.out);
  });
  it("a lock that does not match sources.yaml → one signer_refused, exit 2", async () => {
    const dir = makeTmpDir("pow-s-bad");
    writeFileSync(join(dir, "sources.lock.json"), JSON.stringify({ version: 1, entries: {} }));
    const r = await runToExit(
      await startEnv({ ORACLE_SOURCES_LOCK: join(dir, "sources.lock.json") }),
    );
    assert.equal(r.status, 2, r.out);
    assert.equal(refusedOnce(r.out).length, 1, r.out);
  });
  it("the archive cannot be opened (the state dir is a regular file) → one signer_refused, exit 2", async () => {
    const f = join(makeTmpDir("pow-s-bad"), "state");
    writeFileSync(f, "not a directory\n");
    const r = await runToExit(await startEnv({ ORACLE_STATE_DIR: f }));
    assert.equal(r.status, 2, r.out);
    assert.equal(refusedOnce(r.out).length, 1, r.out);
  });
});

describe("§19.7b item 13: a key holder that is down at start raises keyd_down:<i>:<UTC date>", () => {
  it("no key-holder socket: the checker keeps running and alerts keyd_down:a:<today>", async () => {
    const env = await startEnv();
    const today = new Date().toISOString().slice(0, 10);
    const out = await new Promise<string>((resolve) => {
      const p = spawn(process.execPath, [MAIN], { env, cwd: REPO_ROOT });
      let text = "";
      const done = (): void => {
        clearTimeout(t);
        p.kill("SIGTERM");
        resolve(text);
      };
      const t = setTimeout(done, 15_000);
      const onData = (d: Buffer): void => {
        text += d.toString();
        if (text.includes(`keyd_down:a:${today}`)) done();
      };
      p.stdout.on("data", onData);
      p.stderr.on("data", onData);
      p.on("exit", () => {
        clearTimeout(t);
        resolve(text);
      });
    });
    assert.ok(out.includes(`keyd_down:a:${today}`), out);
    assert.equal(refusedOnce(out).length, 0, "a key holder that is down is not a start refusal");
  });
});

// ------------------------------------------------------------------------------------------------ item 15

describe("§19.7b item 15: the key holder loads from source with plain Node 24", () => {
  it("node <entry.ts> importing keyd/main.ts and keyd/lock.ts: no flags, no build, exit 0", () => {
    const dir = makeTmpDir("pow-keyd-src");
    const entry = join(dir, "entry.ts");
    const url = (f: string): string => pathToFileURL(join(ORACLE_SRC, "keyd", f)).href;
    writeFileSync(
      entry,
      [
        `import * as main from ${JSON.stringify(url("main.ts"))};`,
        `import * as lock from ${JSON.stringify(url("lock.ts"))};`,
        "const n: number = Object.keys(main).length + Object.keys(lock).length;",
        "process.stdout.write(`loaded ${String(n)}\\n`);",
        "",
      ].join("\n"),
    );
    const r = spawnSync(process.execPath, [entry], {
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
      encoding: "utf8",
      timeout: 20_000,
    });
    const out = `${r.stdout}\n${r.stderr}`;
    assert.ok(
      !/ERR_MODULE_NOT_FOUND|ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX|SyntaxError|ERR_UNKNOWN_FILE_EXTENSION/.test(
        out,
      ),
      out,
    );
    assert.equal(r.status, 0, out);
    assert.match(r.stdout, /^loaded \d+$/m);
  });
});

describe("§19.7b item 9 (review 1 re-check): no backup, no primary pin is pending until deadline and closed", () => {
  const noBackup = (): MarketSpec => ({
    ...spec(),
    primary: primary({ backup_id: null }),
    backup: null,
    rules: "v2",
  });
  const BEFORE_DEADLINE = END(17) + 150 * MINUTE + HOUR; // day 17's lock + 1 h, deadline = lock + 12 h
  it("before the deadline an unpinned day 17 → incomplete, even when the primary reports closed", () => {
    const r = observe(noBackup(), lookup(true), BEFORE_DEADLINE);
    assert.equal(r.observation, null);
    assert.equal(r.reason, "incomplete");
  });
  it("after the deadline with the primary not closed → incomplete", () => {
    assert.equal(observe(noBackup(), lookup(false), NOW_MS).reason, "incomplete");
  });
  it("after the deadline with the primary closed → day 17 is skipped as before", () => {
    const o = observe(noBackup(), lookup(true), NOW_MS).observation;
    assert.ok(o, "no observation");
    assert.equal(o.value_mm, 200);
  });
});
