// Milestone S, the key holder `oracle/src/keyd/` (docs/oracle.md §19.1a, §19.4 O25, O26, O29, O30, O35, O36;
// D43, D44, D45). Black-box: the key holder is started in-process on a temp unix socket and spoken to with the
// exact §19.1a line protocol; state lives in temp dirs; keys are throwaway node:crypto keys. Nothing under keys/.
//
// ASSUMED INTERFACE (the developer implements to this; §19.1a names the files, not the functions):
//
//   // oracle/src/keyd/main.ts
//   export interface KeydOptions {
//     env: Record<string, string | undefined>; // KEYD_INDEX ("0"|"1"|"2", a=0; §19.7a), KEYD_PUBKEY_HEX, KEYD_PROGRAM_ID_HEX,
//                                              // KEYD_CLUSTER ("devnet"|"localnet"), CREDENTIALS_DIRECTORY
//     stateDir: string;   // /var/lib/pow-oracle-key-<i>      (sign.sqlite)
//     hwmDir: string;     // /var/lib/pow-oracle-key-<i>-hwm  (hwm.json)
//     listen: { path: string } | { fd: number };            // production: { fd: 3 }
//     now?: () => number;                                    // wall clock, ms (default Date.now)
//     log?: (line: string) => void;                          // one JSON log line per call
//     credentialsDirPattern?: RegExp;                        // test seams, as LoadKeypairOpts (services.md §1.2)
//     credentialsDirOwner?: number;
//   }
//   export function startKeyd(o: KeydOptions): Promise<{ close(): Promise<void> }>;
//   // A start refusal rejects with an Error whose `code` is "env_key" | "key" | "state" | "env" (exit 2 in main).
//
//   The key file is `$CREDENTIALS_DIRECTORY/oracle-signer-<letter>-key`, letter = a|b|c for KEYD_INDEX 0|1|2.
//   hwm.json also holds `hwm_chain_s` (§19.7a item 5). Per-minute refusal `rate`, per-market `market_rate`.
//   Wire (one JSON line each way, ≤ 8 KiB): {"op":"hello"} → {"pubkey_hex","state","reason"};
//   {"op":"sign","report_hex","series_text","window_start_s":<integer>,"chain_s":<integer>}
//     → {"signature_hex"} | {"refused":"<check>"}.  window_start_s and chain_s are JSON integers (unix s).
import { afterEach, describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { watch, writeFileSync } from "node:fs";
import { makeTmpDir } from "../../helpers/tmp.ts";
import {
  bytes32,
  findLeaks,
  firstLine,
  load,
  makeKey,
  powobs,
  reportBytes,
  RULES_HASH,
  RULES_HEX,
  secretForms,
  sha256hex,
  talk,
  verifyBytes,
  writeKeyFile,
  type Day,
  type TestKey,
} from "../../helpers/signer.ts";

interface KeydHandle {
  close(): Promise<void>;
}
interface KeydMain {
  startKeyd: (o: Record<string, unknown>) => Promise<KeydHandle>;
}
const keydMain = (): Promise<KeydMain> =>
  load<KeydMain>(new URL("../../../src/keyd/main.ts", import.meta.url));

const PROGRAM_ID = bytes32(7);
const PROGRAM_HEX = PROGRAM_ID.toString("hex");
const S = (y: number, mo: number, d: number, h = 0, mi = 0): number =>
  Date.UTC(y, mo - 1, d, h, mi) / 1000;

/** New markets: window from 11 Dec 00:00Z (the key holder checks only window_start, never observed_until). */
const WS = S(2026, 12, 11);
/**
 * The key holder starts fresh at T0 (its sign epoch), 30 s before the markets' windows begin, so they are
 * signable. Signing happens at T1, one minute later: §19.7b item 16 starts a new epoch on any `sign` more than
 * 900 s after the last alive mark, so the tests never jump the fake clock across days without a signature.
 */
const T0 = WS - 30;
/** Old market: its window began before any fresh epoch (D44). */
const OLD_WS = S(2026, 12, 8);
const T1 = T0 + 60; // signing time (wall = chain unless a test says otherwise); after WS, so a first request
// made at T1 on a fresh key holder sets an epoch later than WS (fresh_state for these markets)

// ------------------------------------------------------------------------------------------------ harness

interface Rig {
  key: TestKey;
  creds: string;
  stateDir: string;
  hwmDir: string;
  sock: string;
  clock: { wallS: number };
  logs: string[];
  handle: KeydHandle | null;
  env: Record<string, string | undefined>;
}
const running: KeydHandle[] = [];
afterEach(async () => {
  for (const h of running.splice(0)) await h.close().catch(() => undefined);
});

function rig(over: { key?: TestKey; index?: string; fileIndex?: string } = {}): Rig {
  const root = makeTmpDir("pow-keyd");
  const key = over.key ?? makeKey();
  const creds = join(root, "creds");
  writeKeyFile(creds, `oracle-signer-${over.fileIndex ?? over.index ?? "a"}-key`, key, 0o400);
  const stateDir = join(root, "state");
  const hwmDir = join(root, "state-hwm");
  mkdirSync(stateDir, { mode: 0o700 });
  mkdirSync(hwmDir, { mode: 0o700 });
  return {
    key,
    creds,
    stateDir,
    hwmDir,
    sock: join(root, "key.sock"),
    clock: { wallS: T0 },
    logs: [],
    handle: null,
    env: {
      KEYD_INDEX: String("abc".indexOf(over.index ?? "a")),
      KEYD_PUBKEY_HEX: key.pubHex,
      KEYD_PROGRAM_ID_HEX: PROGRAM_HEX,
      KEYD_CLUSTER: "localnet",
      CREDENTIALS_DIRECTORY: creds,
    },
  };
}

async function start(
  r: Rig,
  envOver: Record<string, string | undefined> = {},
): Promise<KeydHandle> {
  const { startKeyd } = await keydMain();
  const h = await startKeyd({
    env: { ...r.env, ...envOver },
    stateDir: r.stateDir,
    hwmDir: r.hwmDir,
    listen: { path: r.sock },
    now: () => r.clock.wallS * 1000,
    log: (l: string) => r.logs.push(l),
    credentialsDirPattern: /^\/.+$/,
    credentialsDirOwner: process.getuid?.() ?? 0,
  });
  running.push(h);
  r.handle = h;
  return h;
}
async function stop(r: Rig): Promise<void> {
  const h = r.handle;
  if (h === null) return;
  await h.close();
  running.splice(running.indexOf(h), 1);
  r.handle = null;
}
async function refusedStart(
  r: Rig,
  code: string,
  envOver: Record<string, string | undefined> = {},
) {
  await assert.rejects(start(r, envOver), (e: unknown) => {
    assert.equal((e as { code?: unknown }).code, code, String(e));
    return true;
  });
}

async function call(r: Rig, obj: unknown): Promise<Record<string, unknown>> {
  const t = await talk(r.sock, JSON.stringify(obj) + "\n", 5_000);
  assert.equal(t.error, null, `socket error ${String(t.error)}`);
  return firstLine(t.text);
}

interface Mkt {
  addr: Buffer;
  id: bigint;
  ws: number;
}
let mid = 100n;
const market = (ws = WS): Mkt => {
  mid += 1n;
  return { addr: bytes32(Number(mid % 200n) + 20), id: mid, ws };
};

interface SignArgs {
  m: Mkt;
  outcome?: number;
  days?: Day[];
  format?: 1 | 2;
  sourceId?: number;
  valueMm?: number; // override the sum
  series?: string; // override the text
  rawHash?: Buffer; // override sha256(series)
  observedUntil?: number;
  chainS?: number; // default wall
  windowStartS?: number;
  reportHex?: string;
  programId?: Buffer;
  rulesHash?: Buffer;
}
function signReq(r: Rig, a: SignArgs): { req: Record<string, unknown>; report: Buffer } {
  const sourceId = a.sourceId ?? 200;
  const days = a.days ?? [
    ["2026-12-11", 120],
    ["2026-12-12", 140],
  ];
  const series = a.series ?? powobs(a.format ?? 1, sourceId, RULES_HEX, days);
  const sum = days.reduce((s, d) => s + d[1], 0);
  const chainS = a.chainS ?? r.clock.wallS;
  const report = reportBytes({
    programId: a.programId ?? PROGRAM_ID,
    market: a.m.addr,
    marketId: a.m.id,
    sourceId,
    rulesHash: a.rulesHash ?? RULES_HASH,
    outcome: a.outcome ?? 0,
    valueMm: a.valueMm ?? sum,
    observedUntil: BigInt(a.observedUntil ?? S(2026, 12, 13)),
    rawDataHash: a.rawHash ?? Buffer.from(sha256hex(series), "hex"),
    nonce: BigInt(chainS),
  });
  return {
    report,
    req: {
      op: "sign",
      report_hex: a.reportHex ?? report.toString("hex"),
      series_text: series,
      window_start_s: a.windowStartS ?? a.m.ws,
      chain_s: chainS,
    },
  };
}
async function sign(r: Rig, a: SignArgs): Promise<Record<string, unknown> & { report: Buffer }> {
  const { req, report } = signReq(r, a);
  return { ...(await call(r, req)), report };
}
async function signed(r: Rig, a: SignArgs): Promise<Buffer> {
  const res = await sign(r, a);
  assert.equal(res["refused"], undefined, `refused: ${String(res["refused"])}`);
  assert.match(String(res["signature_hex"]), /^[0-9a-f]{128}$/);
  const sig = Buffer.from(String(res["signature_hex"]), "hex");
  assert.ok(verifyBytes(r.key, res.report, sig), "signature does not verify over the exact report");
  return sig;
}
async function refused(r: Rig, a: SignArgs, check: string): Promise<void> {
  const res = await sign(r, a);
  assert.equal(res["signature_hex"], undefined, "a refused request carried a signature");
  assert.equal(res["refused"], check);
}

/** Fresh key holder whose sign epoch is T0 (set by a first, refused, request for an old market). */
async function primed(r: Rig = rig()): Promise<Rig> {
  await start(r);
  r.clock.wallS = T0;
  await refused(r, { m: market(OLD_WS) }, "fresh_state");
  r.clock.wallS = T1;
  return r;
}
const advance = (r: Rig, s: number): void => {
  r.clock.wallS += s;
};

// ------------------------------------------------------------------------------------------------ start

describe("keyd start (§19.1a Start, O29)", () => {
  it("hello answers the public key and state ok; key_loaded logs index and public key only", async () => {
    const r = rig();
    await start(r);
    const h = await call(r, { op: "hello" });
    assert.equal(h["pubkey_hex"], r.key.pubHex);
    assert.equal(h["state"], "ok");
    const loaded = r.logs.filter((l) => l.includes("key_loaded"));
    assert.equal(loaded.length, 1, r.logs.join("\n"));
    assert.ok(loaded[0]!.includes(r.key.pubHex), loaded[0]);
    assert.deepEqual(findLeaks([], secretForms(r.key), [...r.logs, JSON.stringify(h)]), []);
  });

  for (const [shape, value] of [
    ["a JSON array of 64 integers", () => makeKey().fileText],
    ["88 base58 characters", () => "4".repeat(44) + "Zq".repeat(22)],
    ["64 base58 characters", () => "3".repeat(64)],
    ["128 hex characters", () => "ab".repeat(64)],
  ] as const)
    it(`env key scan: any env value that is ${shape} → refused env_key`, async () => {
      const r = rig();
      await refusedStart(r, "env_key", { SOME_VAR: value() });
      assert.equal(existsSync(r.sock), false, "listened despite the refusal");
    });

  it("env key scan: a 127-hex or 63-integer value is not a key shape (start succeeds)", async () => {
    const r = rig();
    await start(r, {
      X_HEX: "a".repeat(127),
      X_ARR: JSON.stringify(Array.from({ length: 63 }, (_, i) => i)),
    });
    assert.equal((await call(r, { op: "hello" }))["state"], "ok");
  });

  it("key file reached through a symlink to a path outside the credentials dir → key", async () => {
    const r = rig({ fileIndex: "x" });
    const outside = writeKeyFile(makeTmpDir("pow-keyd-out"), "k.json", r.key, 0o400);
    symlinkSync(outside, join(r.creds, "oracle-signer-a-key"));
    await refusedStart(r, "key");
  });

  it("wrong index: only oracle-signer-b-key exists while KEYD_INDEX=0 (a) → key", async () => {
    const r = rig({ index: "a", fileIndex: "b" });
    await refusedStart(r, "key");
  });

  it("public key differs from KEYD_PUBKEY_HEX → key", async () => {
    const r = rig();
    await refusedStart(r, "key", { KEYD_PUBKEY_HEX: makeKey().pubHex });
  });

  it("key file mode 0644 → key (services.md §1.2 owner and mode rules)", async () => {
    const r = rig();
    const { chmodSync } = await import("node:fs");
    chmodSync(join(r.creds, "oracle-signer-a-key"), 0o644);
    await refusedStart(r, "key");
  });

  it("the refusal never contains key bytes", async () => {
    const r = rig();
    await assert.rejects(start(r, { KEYD_PUBKEY_HEX: makeKey().pubHex }), (e: unknown) => {
      assert.equal((e as { code?: unknown }).code, "key", String(e));
      assert.deepEqual(findLeaks([], secretForms(r.key), [String(e), ...r.logs]), []);
      return true;
    });
  });
});

// ------------------------------------------------------------------------------------------------ protocol

describe("keyd protocol (§19.1a: hello and sign only)", () => {
  it("any other op → unknown_op, no signature", async () => {
    const r = await primed();
    for (const op of ["export", "pubkey_secret", "reset", "sign_raw", "SIGN"]) {
      const t = await talk(r.sock, JSON.stringify({ op }) + "\n", 5_000);
      assert.ok(t.text.includes("unknown_op"), `${op}: ${t.text}`);
      assert.ok(!t.text.includes("signature_hex"), op);
    }
  });

  it("a request line over 8 KiB gets no signature", async () => {
    const r = await primed();
    const { req } = signReq(r, { m: market() });
    const line = JSON.stringify({ ...req, pad: "x".repeat(8192) }) + "\n";
    assert.ok(Buffer.byteLength(line) > 8192);
    const t = await talk(r.sock, line, 6_000);
    assert.ok(!t.text.includes("signature_hex"), t.text);
  });
});

// ------------------------------------------------------------------------------------------------ checks 1–2

describe("keyd check 1 `report`: only a valid 175-byte RPT1 report for this program (O26)", () => {
  it("baseline: a valid YES report is signed, and the signature verifies over the exact bytes", async () => {
    const r = await primed();
    await signed(r, { m: market() });
  });
  const bad: [string, (hex: string) => string][] = [
    ["348 hex (174 bytes)", (h) => h.slice(0, 348)],
    ["352 hex (176 bytes)", (h) => h + "00"],
    ["uppercase hex", (h) => h.toUpperCase()],
    ["non-hex characters", (h) => "zz" + h.slice(2)],
    ["tag POW_MARKETS_RPT2", (h) => Buffer.from("POW_MARKETS_RPT2").toString("hex") + h.slice(32)],
    ["empty", () => ""],
  ];
  for (const [name, f] of bad)
    it(`${name} → report`, async () => {
      const r = await primed();
      const m = market();
      const good = signReq(r, { m }).req["report_hex"] as string;
      await refused(r, { m, reportHex: f(good) }, "report");
    });
  it("another program id in bytes 16–47 → report", async () => {
    const r = await primed();
    await refused(r, { m: market(), programId: bytes32(8) }, "report");
  });
  it("outcome 2 (VOID) → report; never signed", async () => {
    const r = await primed();
    await refused(r, { m: market(), outcome: 2 }, "report");
  });
  it("outcome 1 (NO) is signable", async () => {
    const r = await primed();
    await signed(r, { m: market(), outcome: 1 });
  });
});

describe("keyd check 2 `series`: the text behind raw_data_hash (O11, O35)", () => {
  it("sha256(series_text) ≠ raw_data_hash → series", async () => {
    const r = await primed();
    await refused(r, { m: market(), rawHash: bytes32(9) }, "series");
  });
  it("day values that do not sum to value_mm → series (both directions)", async () => {
    const r = await primed();
    await refused(r, { m: market(), valueMm: 259 }, "series");
    await refused(r, { m: market(), valueMm: 261 }, "series");
  });
  it("rules_hash= or source_id= other than the report's → series", async () => {
    const r = await primed();
    await refused(r, { m: market(), rulesHash: bytes32(1) }, "series");
    const m = market();
    const s = powobs(1, 201, RULES_HEX, [["2026-12-11", 120]]);
    await refused(r, { m, series: s, days: [["2026-12-11", 120]] }, "series");
  });
  it("not the strict §4.3 grammar → series (CRLF, no final LF, bad header, leading zero, spaces)", async () => {
    const r = await primed();
    const ok = powobs(1, 200, RULES_HEX, [["2026-12-11", 120]]);
    const variants = [
      ok.replaceAll("\n", "\r\n"),
      ok.slice(0, -1),
      ok.replace("POWOBS/1", "POWOBS/3"),
      ok.replace("2026-12-11,120", "2026-12-11,0120"),
      ok.replace("2026-12-11,120", "2026-12-11, 120"),
      ok.replace(RULES_HEX, RULES_HEX.toUpperCase()),
    ];
    for (const s of variants)
      await refused(r, { m: market(), series: s, days: [["2026-12-11", 120]] }, "series");
  });
  it("POWOBS/2 with per-day source ids is accepted", async () => {
    const r = await primed();
    await signed(r, {
      m: market(),
      format: 2,
      days: [
        ["2026-12-11", 120, 200],
        ["2026-12-12", 140, 202],
      ],
    });
  });
  it("series_text over 4 KiB → series", async () => {
    const r = await primed();
    const days: Day[] = [];
    for (let i = 0; i < 400; i++) {
      const d = new Date(Date.UTC(2026, 11, 11) + i * 86_400_000).toISOString().slice(0, 10);
      days.push([d, 1]);
    }
    const s = powobs(1, 200, RULES_HEX, days);
    assert.ok(Buffer.byteLength(s) > 4096);
    await refused(r, { m: market(), series: s, days }, "series");
  });
});

// ------------------------------------------------------------------------------------------------ check 3

describe("keyd check 3 `clock_skew` (§19.1a, §19.1c, O32)", () => {
  it("|wall − chain| = 300 s signs; 301 s refuses (both directions)", async () => {
    const r = await primed();
    await signed(r, { m: market(), chainS: r.clock.wallS - 300 });
    await signed(r, { m: market(), chainS: r.clock.wallS + 300 });
    await refused(r, { m: market(), chainS: r.clock.wallS - 301 }, "clock_skew");
    await refused(r, { m: market(), chainS: r.clock.wallS + 301 }, "clock_skew");
  });
  it("chain_s 120 s below the highest chain time already used signs; 121 s below refuses", async () => {
    const r = await primed();
    const c = r.clock.wallS;
    await signed(r, { m: market(), chainS: c });
    await signed(r, { m: market(), chainS: c - 120 });
    await refused(r, { m: market(), chainS: c - 121 }, "clock_skew");
  });
});

// ------------------------------------------------------------------------------------------------ check 4

describe("keyd check 4 `fresh_state`: sign epoch = max(wall, chain) after the skew check (O30, D44)", () => {
  it("fresh state: a market whose window began before the first request is never signed", async () => {
    const r = rig();
    await start(r);
    r.clock.wallS = T1;
    await refused(r, { m: market(WS) }, "fresh_state");
    advance(r, 61);
    await refused(r, { m: market(WS) }, "fresh_state");
  });
  it("wall ahead by 299 s: epoch = wall; window_start = epoch − 1 refused, = epoch signed", async () => {
    const r = rig();
    await start(r);
    r.clock.wallS = T0;
    await refused(r, { m: market(T0 - 1), chainS: T0 - 299 }, "fresh_state");
    await signed(r, { m: market(T0), chainS: T0 - 299 });
  });
  it("chain ahead by 299 s: epoch = chain (never plain wall time)", async () => {
    const r = rig();
    await start(r);
    r.clock.wallS = T0;
    await refused(r, { m: market(T0 + 298), chainS: T0 + 299 }, "fresh_state");
    await signed(r, { m: market(T0 + 299), chainS: T0 + 299 });
  });
  it("skew 301 s on the first request: clock_skew and no epoch is set", async () => {
    const r = rig();
    await start(r);
    r.clock.wallS = T0;
    await refused(r, { m: market(T0 + 300), chainS: T0 - 301 }, "clock_skew");
    // Had the skewed request set the epoch (T0), this market (window T0 + 300) would be signable now.
    r.clock.wallS = T0 + 600;
    await refused(r, { m: market(T0 + 300) }, "fresh_state");
  });
});

// ------------------------------------------------------------------------------------------------ check 5

describe("keyd check 5: sign-once lock on YES/NO (O25, D43)", () => {
  it("YES then NO for the same market → outcome_lock, no signature", async () => {
    const r = await primed();
    const m = market();
    await signed(r, { m, outcome: 0 });
    advance(r, 61);
    await refused(
      r,
      {
        m,
        outcome: 1,
        days: [
          ["2026-12-11", 120],
          ["2026-12-12", 140],
        ],
      },
      "outcome_lock",
    );
  });
  it("NO then YES → outcome_lock", async () => {
    const r = await primed();
    const m = market();
    await signed(r, { m, outcome: 1 });
    advance(r, 61);
    await refused(r, { m, outcome: 0 }, "outcome_lock");
  });
  it("YES again with another nonce and an earlier cut-off (a prefix of the same days) is signed", async () => {
    const r = await primed();
    const m = market();
    await signed(r, { m, outcome: 0 });
    advance(r, 61);
    await signed(r, { m, outcome: 0, days: [["2026-12-11", 120]], observedUntil: S(2026, 12, 12) });
  });
  it("the lock survives a restart", async () => {
    const r = await primed();
    const m = market();
    await signed(r, { m, outcome: 0 });
    await stop(r);
    advance(r, 120);
    await start(r);
    await refused(r, { m, outcome: 1 }, "outcome_lock");
  });
  it("a refused request for one market does not lock another", async () => {
    const r = await primed();
    const a = market();
    const b = market();
    await signed(r, { m: a, outcome: 0 });
    await signed(r, { m: b, outcome: 1 });
  });
});

describe("keyd check 5: day-values lock (O35, §19.4 rev. 1 'Day lock')", () => {
  it("YES d1=120,d2=140; later d1=130 → day_changed; YES with prefix d1=120 → signed", async () => {
    const r = await primed();
    const m = market();
    await signed(r, {
      m,
      days: [
        ["2026-12-11", 120],
        ["2026-12-12", 140],
      ],
    });
    advance(r, 61);
    await refused(
      r,
      {
        m,
        days: [
          ["2026-12-11", 130],
          ["2026-12-12", 140],
        ],
      },
      "day_changed",
    );
    advance(r, 61);
    await signed(r, { m, days: [["2026-12-11", 120]], observedUntil: S(2026, 12, 12) });
  });
  it("POWOBS/2: the same mm from another source id → day_changed", async () => {
    const r = await primed();
    const m = market();
    await signed(r, {
      m,
      format: 2,
      days: [
        ["2026-12-11", 120, 200],
        ["2026-12-12", 140, 200],
      ],
    });
    advance(r, 61);
    await refused(
      r,
      {
        m,
        format: 2,
        days: [
          ["2026-12-11", 120, 202],
          ["2026-12-12", 140, 200],
        ],
      },
      "day_changed",
    );
  });
  it("a refused day_changed request writes nothing: its new days stay unused", async () => {
    const r = await primed();
    const m = market();
    await signed(r, { m, days: [["2026-12-11", 120]], observedUntil: S(2026, 12, 12) });
    advance(r, 61);
    await refused(
      r,
      {
        m,
        days: [
          ["2026-12-11", 130],
          ["2026-12-12", 140],
        ],
      },
      "day_changed",
    );
    advance(r, 61);
    // 2026-12-12 was never in a signed report (the refused transaction inserted nothing): 150 is allowed.
    await signed(r, {
      m,
      days: [
        ["2026-12-11", 120],
        ["2026-12-12", 150],
      ],
    });
  });
});

describe("keyd rates: one sign per market per 60 s (`market_rate`), 20 per minute overall", () => {
  it("same market again after 59 s → market_rate; after 60 s → signed", async () => {
    const r = await primed();
    const m = market();
    await signed(r, { m });
    advance(r, 59);
    await refused(r, { m }, "market_rate");
    advance(r, 1);
    await signed(r, { m });
  });
  it("20 signs in a minute on 20 markets are signed; the 21st → rate; a minute later it signs", async () => {
    const r = await primed();
    for (let i = 0; i < 20; i++) await signed(r, { m: market() });
    const m = market();
    await refused(r, { m }, "rate");
    advance(r, 61);
    await signed(r, { m });
  });
});

describe("§19.7a items 4, 5, 8: env exemption, hwm_chain_s across restarts, KEYD_INDEX", () => {
  it('KEYD_PUBKEY_HEX and KEYD_PROGRAM_ID_HEX with no "0" (also valid base58) are exempt from the scan', async () => {
    let key = makeKey();
    while (key.pubHex.includes("0")) key = makeKey();
    const r = rig({ key });
    await start(r, { KEYD_PROGRAM_ID_HEX: "a".repeat(64) });
    assert.equal((await call(r, { op: "hello" }))["pubkey_hex"], key.pubHex);
  });
  it("the same 64-hex value in any other variable → env_key", async () => {
    let key = makeKey();
    while (key.pubHex.includes("0")) key = makeKey();
    await refusedStart(rig({ key }), "env_key", { OTHER_HEX: key.pubHex });
  });
  it("KEYD_PUBKEY_HEX or KEYD_PROGRAM_ID_HEX not exactly 64 lowercase hex → refused, no listener", async () => {
    await start(rig()); // control: the same rig with the correct values starts
    for (const over of [
      { KEYD_PUBKEY_HEX: "AB".repeat(32) },
      { KEYD_PROGRAM_ID_HEX: "a".repeat(63) },
      { KEYD_PROGRAM_ID_HEX: "a".repeat(65) },
    ]) {
      const r = rig();
      await assert.rejects(start(r, over), JSON.stringify(over));
      assert.equal(existsSync(r.sock), false);
    }
  });
  it("KEYD_INDEX must be the integer 0, 1 or 2 (a letter is refused)", async () => {
    await start(rig()); // control: KEYD_INDEX "0" starts
    await assert.rejects(start(rig(), { KEYD_INDEX: "a" }));
    await assert.rejects(start(rig(), { KEYD_INDEX: "3" }));
  });
  it("hwm_chain_s survives a restart: 121 s below it → clock_skew, 120 s → signed", async () => {
    const r = await primed();
    const c = r.clock.wallS;
    await signed(r, { m: market(), chainS: c });
    await stop(r);
    advance(r, 30);
    await start(r);
    await refused(r, { m: market(), chainS: c - 121 }, "clock_skew");
    await signed(r, { m: market(), chainS: c - 120 });
  });
});

// ------------------------------------------------------------------------------------------------ restore

describe("keyd state and high-water mark (O30, §19.4 rev. 1 'Restore')", () => {
  const hwmOf = (dir: string): Record<string, unknown> =>
    JSON.parse(readFileSync(join(dir, "hwm.json"), "utf8")) as Record<string, unknown>;
  const restoreDir = (from: string, to: string): void => {
    rmSync(to, { recursive: true, force: true });
    cpSync(from, to, { recursive: true });
  };

  it("files exist after the first signature: sign.sqlite (0600) and hwm.json with the fields of §19.1a", async () => {
    const r = await primed();
    await signed(r, { m: market() });
    assert.ok(existsSync(join(r.stateDir, "sign.sqlite")));
    const st = (await import("node:fs")).statSync(join(r.stateDir, "sign.sqlite"));
    assert.equal(st.mode & 0o777, 0o600);
    const h = hwmOf(r.hwmDir);
    for (const k of [
      "seq",
      "last_alive_s",
      "sign_epoch_s",
      "pubkey_hex",
      "program_id_hex",
      "cluster",
      "hwm_chain_s",
    ])
      assert.ok(k in h, `hwm.json lacks ${k}`);
    assert.equal(
      Number(h["hwm_chain_s"]),
      r.clock.wallS,
      "hwm_chain_s = the largest chain_s signed",
    );
    assert.equal(h["pubkey_hex"], r.key.pubHex);
    assert.equal(h["program_id_hex"], PROGRAM_HEX);
    assert.equal(Number(h["sign_epoch_s"]), T0);
  });

  it("older sign.sqlite (taken before a YES) with the newer hwm.json → refuses to start with state", async () => {
    const r = await primed();
    await signed(r, { m: market() });
    await stop(r);
    const bak = makeTmpDir("pow-keyd-bak");
    cpSync(r.stateDir, join(bak, "state"), { recursive: true });
    advance(r, 120);
    await start(r);
    const m = market();
    await signed(r, { m, outcome: 0 });
    await stop(r);
    restoreDir(join(bak, "state"), r.stateDir);
    advance(r, 60);
    await refusedStart(r, "state");
  });

  it("both dirs restored, start 16 min after the copy's last_alive_s → new epoch; NO for M → fresh_state", async () => {
    const r = await primed();
    await signed(r, { m: market() });
    await stop(r);
    const bak = makeTmpDir("pow-keyd-bak");
    cpSync(r.stateDir, join(bak, "state"), { recursive: true });
    cpSync(r.hwmDir, join(bak, "hwm"), { recursive: true });
    advance(r, 120);
    await start(r);
    const m = market();
    await signed(r, { m, outcome: 0 });
    await stop(r);
    restoreDir(join(bak, "state"), r.stateDir);
    restoreDir(join(bak, "hwm"), r.hwmDir);
    r.clock.wallS = Number(hwmOf(r.hwmDir)["last_alive_s"]) + 16 * 60;
    await start(r);
    await refused(r, { m, outcome: 1 }, "fresh_state");
  });

  it("restart 14 min after last_alive_s keeps the epoch (a market with window ≥ the old epoch signs)", async () => {
    const r = await primed();
    await signed(r, { m: market() });
    await stop(r);
    r.clock.wallS = Number(hwmOf(r.hwmDir)["last_alive_s"]) + 14 * 60;
    await start(r);
    await signed(r, { m: market(WS) });
    assert.equal(Number(hwmOf(r.hwmDir)["sign_epoch_s"]), T0);
  });

  it("an overdue alive tick after a 16 min jump (RAM restore) does not hide the gap", async () => {
    mock.timers.enable({ apis: ["setInterval"] });
    try {
      const r = rig();
      await start(r);
      r.clock.wallS = T0;
      await signed(r, { m: market(T0) }); // epoch = T0
      r.clock.wallS += 16 * 60;
      mock.timers.tick(60_000); // libuv fires the overdue interval before the next socket read
      await refused(r, { m: market(T0) }, "fresh_state");
    } finally {
      mock.timers.reset();
    }
  });

  it("restart 16 min after last_alive_s (no restore) starts a new epoch too", async () => {
    const r = await primed();
    await signed(r, { m: market() });
    await stop(r);
    r.clock.wallS = Number(hwmOf(r.hwmDir)["last_alive_s"]) + 16 * 60;
    await start(r);
    await refused(r, { m: market(WS) }, "fresh_state");
  });

  it("only sign.sqlite present (hwm.json missing) → state", async () => {
    const r = await primed();
    await signed(r, { m: market() });
    await stop(r);
    rmSync(join(r.hwmDir, "hwm.json"));
    await refusedStart(r, "state");
  });

  it("only hwm.json present (sign.sqlite missing) → state", async () => {
    const r = await primed();
    await signed(r, { m: market() });
    await stop(r);
    for (const f of readdirSync(r.stateDir)) rmSync(join(r.stateDir, f), { force: true });
    await refusedStart(r, "state");
  });

  it("state of another key (meta and hwm pubkey differ from the env) → state", async () => {
    const r = await primed();
    await signed(r, { m: market() });
    await stop(r);
    const other = makeKey();
    writeKeyFile(r.creds, "oracle-signer-a-key.new", other, 0o400);
    rmSync(join(r.creds, "oracle-signer-a-key"));
    cpSync(join(r.creds, "oracle-signer-a-key.new"), join(r.creds, "oracle-signer-a-key"));
    (await import("node:fs")).chmodSync(join(r.creds, "oracle-signer-a-key"), 0o400);
    rmSync(join(r.creds, "oracle-signer-a-key.new"));
    await refusedStart(r, "state", { KEYD_PUBKEY_HEX: other.pubHex });
  });

  it("another program id or cluster than the state's → state", async () => {
    const r = await primed();
    await signed(r, { m: market() });
    await stop(r);
    await refusedStart(r, "state", { KEYD_PROGRAM_ID_HEX: bytes32(8).toString("hex") });
    await refusedStart(r, "state", { KEYD_CLUSTER: "devnet" });
  });
});

// ------------------------------------------------------------------------------------------------ leaks

describe("keyd never stores a signature or key bytes (§19.1 'No signature bytes are stored', O29)", () => {
  it("state dirs and logs hold no signature, no seed, no secret key", async () => {
    const r = await primed();
    const sigs: Buffer[] = [];
    sigs.push(await signed(r, { m: market() }));
    sigs.push(await signed(r, { m: market(), outcome: 1 }));
    await stop(r);
    const needles: (string | Buffer)[] = [...secretForms(r.key), r.key.seed];
    for (const s of sigs) needles.push(s, s.toString("hex"), s.toString("base64"));
    assert.deepEqual(findLeaks([r.stateDir, r.hwmDir], needles, r.logs), []);
  });
});

// ------------------------------------------------------------------------------------------------ crash

describe("keyd: killed between COMMIT and the reply (§19.1a 'A crash between 5 and 7 loses nothing', O25)", () => {
  it("SIGKILL as soon as the high-water mark is written: after a restart the lock holds and YES signs again", async () => {
    const r = rig();
    const nowS = Math.floor(Date.now() / 1000);
    r.clock.wallS = nowS;
    const m = market(nowS + 5); // window starts after the fresh epoch (= now)
    const child = join(makeTmpDir("pow-keyd-child"), "child.mjs");
    writeFileSync(
      child,
      [
        "const { startKeyd } = await import(process.argv[2]);",
        "const cfg = JSON.parse(process.argv[3]);",
        "await startKeyd({ ...cfg, credentialsDirPattern: /^\\/.+$/, credentialsDirOwner: process.getuid(),",
        "  log: (l) => process.stdout.write(l + '\\n') });",
        "process.stdout.write('READY\\n');",
        "",
      ].join("\n"),
    );
    const mainUrl = new URL("../../../src/keyd/main.ts", import.meta.url).href;
    const cfg = { env: r.env, stateDir: r.stateDir, hwmDir: r.hwmDir, listen: { path: r.sock } };
    const proc = spawn(process.execPath, [child, mainUrl, JSON.stringify(cfg)], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    proc.stdout.on("data", (d: Buffer) => (out += d.toString()));
    proc.stderr.on("data", (d: Buffer) => (out += d.toString()));
    const exited = new Promise<void>((res) =>
      proc.once("exit", () => {
        res();
      }),
    );
    await new Promise<void>((res, rej) => {
      const t = setTimeout(() => {
        rej(new Error(`child never became ready:\n${out}`));
      }, 10_000);
      proc.stdout.on("data", () => {
        if (out.includes("READY")) {
          clearTimeout(t);
          res();
        }
      });
      proc.once("exit", () => {
        clearTimeout(t);
        rej(new Error(`child exited:\n${out}`));
      });
    });
    const w = watch(r.hwmDir, () => {
      try {
        const h = JSON.parse(readFileSync(join(r.hwmDir, "hwm.json"), "utf8")) as { seq?: number };
        if ((h.seq ?? 0) >= 1) proc.kill("SIGKILL");
      } catch {
        // mid-write or not there yet
      }
    });
    const { req } = signReq(r, { m, outcome: 0 });
    await talk(r.sock, JSON.stringify(req) + "\n", 5_000); // the reply may or may not arrive
    await exited;
    w.close();
    assert.equal(proc.signalCode, "SIGKILL", `the key holder was not killed mid-request:\n${out}`);
    r.clock.wallS = nowS + 61;
    await start(r);
    await refused(r, { m, outcome: 1 }, "outcome_lock");
    await signed(r, { m, outcome: 0 });
  });
});

// ------------------------------------------------------------------------------------------------ §19.7b item 16

describe("§19.7b item 16: the gap rule also applies while running (no restart)", () => {
  it("wall clock +16 min after the last alive mark, same process → new epoch; an older window gets fresh_state", async () => {
    const r = await primed();
    await signed(r, { m: market() });
    advance(r, 16 * 60);
    await refused(r, { m: market(WS) }, "fresh_state");
  });
  it("control: +15 min (900 s, not more) keeps the epoch and signs", async () => {
    const r = await primed();
    await signed(r, { m: market() });
    advance(r, 15 * 60);
    await signed(r, { m: market(WS) });
  });
  it("the new epoch is persisted: hwm.json sign_epoch_s moves to the request's max(wall, chain)", async () => {
    const r = await primed();
    await signed(r, { m: market() });
    advance(r, 16 * 60);
    await refused(r, { m: market(WS) }, "fresh_state");
    const h = JSON.parse(readFileSync(join(r.hwmDir, "hwm.json"), "utf8")) as Record<
      string,
      unknown
    >;
    assert.equal(Number(h["sign_epoch_s"]), r.clock.wallS);
  });
});
