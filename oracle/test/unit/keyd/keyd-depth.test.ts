// docs/oracle.md §20.14.5 the key holder and POWOBS/3 (with §20.3 item 8, D46, O35, O37, O39, O41, R10):
//  - parseSeries accepts format 3, line DAY,MM,SRC,START,END (no sign, no leading zeros), START/END ≤ 20000;
//  - refused (`series`) unless for every line: SRC == header source_id; g = max(0, END − START) ≤ 1000 and
//    MM == (g ≥ 20 ? g : 0); days strictly ascending; consecutive calendar dates share the boundary depth;
//  - existing checks unchanged (≤ 4 KiB, LF only, hash, sum, rules_hash/source_id equal the report's);
//  - used_days gains start_mm/end_mm: a format-3 day must match the stored row in mm, source_id, start_mm AND
//    end_mm (a stored NULL never matches a number) → else day_changed (O35/O41); outcome lock unchanged.
// Black-box like keyd.test.ts: the real key holder in-process on a temp socket, throwaway keys, temp state.
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parseSeries } from "../../../src/keyd/series.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";
import {
  bytes32,
  firstLine,
  load,
  makeKey,
  powobs,
  reportBytes,
  RULES_HASH,
  RULES_HEX,
  sha256hex,
  talk,
  verifyBytes,
  writeKeyFile,
  type TestKey,
} from "../../helpers/signer.ts";
import { powobs3 } from "../../helpers/depth-auto.ts";

type L3 = [day: string, mm: number, src: number, start: number, end: number];
const SRC = 511;
const P3 = (days: L3[], src = SRC, rules = RULES_HEX) => powobs3(src, rules, days);
const GOOD: L3[] = [
  ["2026-12-11", 360, SRC, 820, 1180],
  ["2026-12-12", 0, SRC, 1180, 1120],
  ["2026-12-13", 190, SRC, 1120, 1310],
];

// ------------------------------------------------------------------------------------------------ parseSeries

describe("§20.14.5 parseSeries POWOBS/3", () => {
  it("the worked example parses: format 3, days with start and end depths, sum 550", () => {
    const v = parseSeries(P3(GOOD)) as unknown as {
      format: number;
      sourceId: number;
      sumMm: number;
      days: {
        day: string;
        mm: number;
        sourceId: number;
        startMm: number | null;
        endMm: number | null;
      }[];
    } | null;
    assert.ok(v, "parsed");
    assert.equal(v.format, 3);
    assert.equal(v.sourceId, SRC);
    assert.equal(v.sumMm, 550);
    assert.deepEqual(
      v.days.map((d) => [d.day, d.mm, d.sourceId, d.startMm, d.endMm]),
      GOOD,
    );
  });
  it("POWOBS/1 and /2 still parse, with startMm/endMm null", () => {
    const v1 = parseSeries(powobs(1, 200, RULES_HEX, [["2026-12-11", 120]])) as unknown as {
      days: { startMm: unknown; endMm: unknown }[];
    } | null;
    assert.ok(v1);
    assert.equal(v1.days[0]!.startMm ?? null, null);
    assert.equal(v1.days[0]!.endMm ?? null, null);
  });
  const okCases: [string, L3[]][] = [
    ["rise 20 → 20 (D46 floor edge)", [["2026-12-11", 20, SRC, 100, 120]]],
    ["rise 19 → 0", [["2026-12-11", 0, SRC, 100, 119]]],
    ["fall → 0", [["2026-12-11", 0, SRC, 500, 100]]],
    ["rise 1000 → 1000", [["2026-12-11", 1000, SRC, 0, 1000]]],
    ["depths 20000", [["2026-12-11", 0, SRC, 20000, 20000]]],
    [
      "a gap between dates: the boundary depths need not match",
      [
        ["2026-12-11", 0, SRC, 100, 100],
        ["2026-12-13", 0, SRC, 300, 300],
      ],
    ],
    ["only day 3 (R6: earlier days missing)", [["2026-12-13", 190, SRC, 1120, 1310]]],
  ];
  for (const [label, days] of okCases)
    it(`accepted: ${label}`, () => {
      assert.ok(parseSeries(P3(days)), label);
    });
  const badCases: [string, string][] = [
    ["line value ≠ rise (361 for 820→1180)", P3([["2026-12-11", 361, SRC, 820, 1180]])],
    ["rise 19 counted as 19", P3([["2026-12-11", 19, SRC, 100, 119]])],
    ["rise 20 counted as 0", P3([["2026-12-11", 0, SRC, 100, 120]])],
    ["fall counted as negative-free but nonzero", P3([["2026-12-11", 10, SRC, 500, 490]])],
    ["rise 1001 (over the cap)", P3([["2026-12-11", 1001, SRC, 0, 1001]])],
    ["rise 1001 written as 0", P3([["2026-12-11", 0, SRC, 0, 1001]])],
    ["START over 20000", P3([["2026-12-11", 0, SRC, 20001, 20001]])],
    ["END over 20000", P3([["2026-12-11", 0, SRC, 20000, 20001]])],
    ["line source ≠ header (R10)", P3([["2026-12-11", 360, 512, 820, 1180]])],
    [
      "continuity broken: day 2 starts at 1170, day 1 ended at 1180 (O39)",
      P3([
        ["2026-12-11", 360, SRC, 820, 1180],
        ["2026-12-12", 0, SRC, 1170, 1120],
      ]),
    ],
    [
      "days not ascending",
      P3([
        ["2026-12-12", 0, SRC, 1180, 1120],
        ["2026-12-11", 360, SRC, 820, 1180],
      ]),
    ],
    [
      "the same day twice",
      P3([
        ["2026-12-11", 360, SRC, 820, 1180],
        ["2026-12-11", 360, SRC, 820, 1180],
      ]),
    ],
    [
      "leading zero in START",
      `POWOBS/3\nsource_id=${SRC}\nrules_hash=${RULES_HEX}\n2026-12-11,360,${SRC},0820,1180\n`,
    ],
    [
      "sign on END",
      `POWOBS/3\nsource_id=${SRC}\nrules_hash=${RULES_HEX}\n2026-12-11,360,${SRC},820,+1180\n`,
    ],
    [
      "negative START",
      `POWOBS/3\nsource_id=${SRC}\nrules_hash=${RULES_HEX}\n2026-12-11,0,${SRC},-10,0\n`,
    ],
    [
      "a 4-field line (POWOBS/2 + START) under /3",
      `POWOBS/3\nsource_id=${SRC}\nrules_hash=${RULES_HEX}\n2026-12-11,360,${SRC},820\n`,
    ],
    [
      "a 3-field line under /3",
      `POWOBS/3\nsource_id=${SRC}\nrules_hash=${RULES_HEX}\n2026-12-11,360,${SRC}\n`,
    ],
    [
      "a 5-field line under /2",
      `POWOBS/2\nsource_id=${SRC}\nrules_hash=${RULES_HEX}\n2026-12-11,360,${SRC},820,1180\n`,
    ],
    ["CRLF", P3(GOOD).replaceAll("\n", "\r\n")],
    ["no final LF", P3(GOOD).slice(0, -1)],
    [
      "space after a comma",
      `POWOBS/3\nsource_id=${SRC}\nrules_hash=${RULES_HEX}\n2026-12-11,360,${SRC}, 820,1180\n`,
    ],
    ["header only", `POWOBS/3\nsource_id=${SRC}\nrules_hash=${RULES_HEX}\n`],
    ["POWOBS/4", P3(GOOD).replace("POWOBS/3", "POWOBS/4")],
  ];
  for (const [label, text] of badCases)
    it(`refused: ${label}`, () => {
      assert.equal(parseSeries(text), null, label);
    });
  it("over 4 KiB refused", () => {
    const days: L3[] = [];
    let d = Date.UTC(2026, 0, 1);
    while (P3(days).length <= 4096) {
      days.push([new Date(d).toISOString().slice(0, 10), 0, SRC, 100, 100]);
      d += 86_400_000;
    }
    assert.equal(parseSeries(P3(days)), null);
  });
});

// ------------------------------------------------------------------------------------------------ the key holder

interface KeydHandle {
  close(): Promise<void>;
}
const keydMain = (): Promise<{ startKeyd: (o: Record<string, unknown>) => Promise<KeydHandle> }> =>
  load(new URL("../../../src/keyd/main.ts", import.meta.url));
const PROGRAM_ID = bytes32(7);
const S = (y: number, mo: number, d: number, h = 0): number => Date.UTC(y, mo - 1, d, h) / 1000;
const WS = S(2026, 12, 10, 23);
const T0 = WS - 30;
const OLD_WS = S(2026, 12, 8);
interface Rig {
  key: TestKey;
  stateDir: string;
  hwmDir: string;
  sock: string;
  clock: { wallS: number };
  env: Record<string, string>;
}
const running: KeydHandle[] = [];
afterEach(async () => {
  for (const h of running.splice(0)) await h.close().catch(() => undefined);
});
async function primed(): Promise<Rig> {
  const root = makeTmpDir("pow-keyd-depth");
  const key = makeKey();
  const creds = join(root, "creds");
  writeKeyFile(creds, "oracle-signer-a-key", key, 0o400);
  const r: Rig = {
    key,
    stateDir: join(root, "state"),
    hwmDir: join(root, "state-hwm"),
    sock: join(root, "key.sock"),
    clock: { wallS: T0 },
    env: {
      KEYD_INDEX: "0",
      KEYD_PUBKEY_HEX: key.pubHex,
      KEYD_PROGRAM_ID_HEX: PROGRAM_ID.toString("hex"),
      KEYD_CLUSTER: "localnet",
      CREDENTIALS_DIRECTORY: creds,
    },
  };
  mkdirSync(r.stateDir, { mode: 0o700 });
  mkdirSync(r.hwmDir, { mode: 0o700 });
  const { startKeyd } = await keydMain();
  running.push(
    await startKeyd({
      env: r.env,
      stateDir: r.stateDir,
      hwmDir: r.hwmDir,
      listen: { path: r.sock },
      now: () => r.clock.wallS * 1000,
      log: () => undefined,
      credentialsDirPattern: /^\/.+$/,
      credentialsDirOwner: process.getuid?.() ?? 0,
    }),
  );
  // fresh epoch at T0 (a first, refused, request for an old market), then sign one minute later
  await call(r, req(r, { m: mkt(OLD_WS), series: P3(GOOD) }).req);
  r.clock.wallS = T0 + 60;
  return r;
}
async function call(r: Rig, obj: unknown): Promise<Record<string, unknown>> {
  const t = await talk(r.sock, JSON.stringify(obj) + "\n", 5_000);
  assert.equal(t.error, null, `socket error ${String(t.error)}`);
  return firstLine(t.text);
}
let mid = 500n;
const mkt = (ws = WS) => {
  mid += 1n;
  return { addr: bytes32(Number(mid % 200n) + 20), id: mid, ws };
};
function req(
  r: Rig,
  a: {
    m: ReturnType<typeof mkt>;
    series: string;
    outcome?: number;
    valueMm?: number;
    observedUntil?: number;
    sourceId?: number;
    rawHash?: Buffer;
  },
) {
  const v = parseSeries(a.series) as { sumMm: number } | null;
  const report = reportBytes({
    programId: PROGRAM_ID,
    market: a.m.addr,
    marketId: a.m.id,
    sourceId: a.sourceId ?? SRC,
    rulesHash: RULES_HASH,
    outcome: a.outcome ?? 0,
    valueMm: a.valueMm ?? v?.sumMm ?? 0,
    observedUntil: BigInt(a.observedUntil ?? S(2026, 12, 13, 23)),
    rawDataHash: a.rawHash ?? Buffer.from(sha256hex(a.series), "hex"),
    nonce: BigInt(r.clock.wallS),
  });
  return {
    report,
    req: {
      op: "sign",
      report_hex: report.toString("hex"),
      series_text: a.series,
      window_start_s: a.m.ws,
      chain_s: r.clock.wallS,
    },
  };
}
async function signed(r: Rig, a: Parameters<typeof req>[1]): Promise<void> {
  const { req: q, report } = req(r, a);
  const res = await call(r, q);
  assert.equal(res["refused"], undefined, `refused: ${String(res["refused"])}`);
  assert.ok(verifyBytes(r.key, report, Buffer.from(String(res["signature_hex"]), "hex")));
}
async function refused(r: Rig, a: Parameters<typeof req>[1], check: string): Promise<void> {
  const res = await call(r, req(r, a).req);
  assert.equal(res["signature_hex"], undefined, "a refused request carried a signature");
  assert.equal(res["refused"], check);
}
const advance = (r: Rig, s = 61): void => {
  r.clock.wallS += s;
};

describe("§20.14.5 key holder signs POWOBS/3 and refuses bad series (`series`)", () => {
  it("the worked example YES (550 ≥ line) is signed", async () => {
    const r = await primed();
    await signed(r, { m: mkt(), series: P3(GOOD) });
  });
  it("a line ≠ rise(start, end) → series (§20.14.9 14e, first half)", async () => {
    const r = await primed();
    const bad = P3([["2026-12-11", 361, SRC, 820, 1180]]);
    await refused(r, { m: mkt(), series: bad, observedUntil: S(2026, 12, 11, 23) }, "series");
  });
  it("continuity broken between consecutive days → series (§20.14.9 14e, second half)", async () => {
    const r = await primed();
    const bad = P3([
      ["2026-12-11", 360, SRC, 820, 1180],
      ["2026-12-12", 0, SRC, 1170, 1120],
    ]);
    await refused(r, { m: mkt(), series: bad, observedUntil: S(2026, 12, 12, 23) }, "series");
  });
  it("header source_id ≠ the report's source_id → series", async () => {
    const r = await primed();
    await refused(r, { m: mkt(), series: P3(GOOD), sourceId: 512 }, "series");
  });
  it("value_mm ≠ the sum of the lines → series", async () => {
    const r = await primed();
    await refused(r, { m: mkt(), series: P3(GOOD), valueMm: 551 }, "series");
  });
  it("raw_data_hash ≠ sha256(series) → series", async () => {
    const r = await primed();
    await refused(r, { m: mkt(), series: P3(GOOD), rawHash: Buffer.alloc(32, 1) }, "series");
  });
});

describe("§20.14.5 used_days start_mm/end_mm: day lock extended to the boundary depths (O35, O41)", () => {
  it("used_days has nullable start_mm and end_mm after the first signature", async () => {
    const r = await primed();
    await signed(r, { m: mkt(), series: P3(GOOD) });
    const db = new DatabaseSync(join(r.stateDir, "sign.sqlite"), { readOnly: true });
    const cols = (
      db.prepare("PRAGMA table_info(used_days)").all() as { name: string; notnull: number }[]
    ).filter((c) => c.name === "start_mm" || c.name === "end_mm");
    db.close();
    assert.deepEqual(cols.map((c) => [c.name, c.notnull]).sort(), [
      ["end_mm", 0],
      ["start_mm", 0],
    ]);
  });
  it("same market, later report changing a signed day's START depth (same mm) → day_changed", async () => {
    const r = await primed();
    const m = mkt();
    await signed(r, { m, series: P3(GOOD) });
    advance(r);
    const moved: L3[] = [
      ["2026-12-11", 360, SRC, 830, 1190],
      ["2026-12-12", 0, SRC, 1190, 1120],
      ["2026-12-13", 190, SRC, 1120, 1310],
    ];
    await refused(r, { m, series: P3(moved) }, "day_changed");
  });
  it("…changing only a signed day's END depth (mm 0 both times) → day_changed", async () => {
    const r = await primed();
    const m = mkt();
    await signed(r, { m, series: P3(GOOD) });
    advance(r);
    const moved: L3[] = [
      ["2026-12-11", 360, SRC, 820, 1180],
      ["2026-12-12", 0, SRC, 1180, 1100],
      ["2026-12-13", 210, SRC, 1100, 1310],
    ];
    await refused(r, { m, series: P3(moved) }, "day_changed");
  });
  it("the same days again (identical depths) are accepted: YES prefix re-signed", async () => {
    const r = await primed();
    const m = mkt();
    await signed(r, { m, series: P3(GOOD) });
    advance(r);
    await signed(r, { m, series: P3(GOOD.slice(0, 1)), observedUntil: S(2026, 12, 11, 23) });
  });
  it("a day first signed in POWOBS/2 (stored NULL depths) never matches a POWOBS/3 line → day_changed", async () => {
    const r = await primed();
    const m = mkt();
    await signed(r, {
      m,
      series: powobs(2, SRC, RULES_HEX, [["2026-12-11", 360, SRC]]),
      observedUntil: S(2026, 12, 11, 23),
    });
    advance(r);
    await refused(
      r,
      { m, series: P3([["2026-12-11", 360, SRC, 820, 1180]]), observedUntil: S(2026, 12, 11, 23) },
      "day_changed",
    );
  });
  it("outcome lock unchanged: YES signed, then NO for the same market → outcome_lock", async () => {
    const r = await primed();
    const m = mkt();
    await signed(r, { m, series: P3(GOOD) });
    advance(r);
    await refused(
      r,
      { m, series: P3(GOOD), outcome: 1, observedUntil: S(2026, 12, 13, 23) },
      "outcome_lock",
    );
  });
});
