// docs/pricing.md §11.14 A18 tests: the daily floor of rules v4.1 (docs/oracle.md §20.17). `price` writes the
// source entry's `depth_floor_mm` (absent = 20) as the top-level `floor_mm`, right after `source_id`; the pricing
// schema requires it (10 or 20); `attach` and `create-check` re-derive it from the source entry and carry it in
// their block; `learn` adds `floor_mm: 10` to a row from a 10 mm market (no key for 20 mm); the history schema
// accepts only an optional `floor_mm: 10`; `fit` ignores it. The 10 mm source is a temp copy of the fixture
// sources.yaml with `depth_floor_mm` added to entry 410 (the fixtures themselves are unchanged).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { canonical } from "../../../src/parser-id.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";
import {
  H,
  PRICING_FIXTURES,
  alyeska,
  assertRefused,
  fitModule,
  h8,
  isAscii,
  jsonText,
  makeEnv,
  marketRecord,
  norm,
  pricingFile,
  refFairOfFile,
  refFit,
  runCli,
  runPrice,
  sha256hex,
  writeSourcesText,
  wsMs,
  weMs,
  type Env,
  type Factors,
  type History,
  type PricingFile,
} from "../../helpers/pricing.ts";
import { CHAIN_FLAGS, FakeChain, mirrorChain, moveOnChain } from "../../helpers/pricing-chain.ts";

// ---------------------------------------------------------------- sources with a floor

type Floor = 10 | 20 | null;
/** The fixture sources.yaml with `depth_floor_mm: <floor>` on entry 410 (null = the key absent). */
function sourcesText(floor: Floor): string {
  const text = readFileSync(join(PRICING_FIXTURES, "sources.yaml"), "utf8");
  if (floor === null) return text;
  const anchor = "  - id: 410\n";
  const at = text.indexOf(anchor);
  assert.ok(at >= 0, "helper: entry 410 in the fixture");
  const metric = "    metric: DEPTH_GAIN\n";
  const m = text.indexOf(metric, at);
  assert.ok(m > at && m < text.indexOf("  - id:", at + anchor.length), "helper: 410's metric line");
  const out = `${text.slice(0, m + metric.length)}    depth_floor_mm: ${floor}\n${text.slice(m + metric.length)}`;
  return out;
}
/** Writes the sources (with the floor) into `<env>/<sub>/` with a matching lock; returns the yaml path. */
function sourcesAt(e: Env, sub: string, floor: Floor): string {
  return writeSourcesText(join(e.dir, sub), sourcesText(floor));
}
/** An env whose --sources is the fixture with the floor on entry 410 (replaces cfg/sources.yaml). */
function envWith(floor: Floor): Env {
  const e = makeEnv();
  const p = sourcesAt(e, "cfg", floor);
  assert.equal(p, e.sources, "helper: same sources path");
  return e;
}

// ---------------------------------------------------------------- genuine pricing and create inputs

interface Want {
  sourceId: number;
  windowStart: number;
  windowEnd: number;
  thresholdMm: number;
  openingPBps: number;
  nowMs: number;
}
interface Inp {
  pricingPath: string;
  recordsDir: string;
  sourcesPath?: string;
  tablePaths?: string[];
}
type CheckResult =
  | { ok: true; block: Record<string, unknown>; pricingSha256: string }
  | { ok: false; reason: string };
const check = async (inp: Inp, want: Want): Promise<CheckResult> =>
  await (
    (await import("../../../tools/opening-odds/create-check.ts")) as {
      checkPricingForCreate: (inp: Inp, want: Want) => CheckResult | Promise<CheckResult>;
    }
  ).checkPricingForCreate(inp, want);

interface Genuine {
  e: Env;
  path: string;
  text: string;
  file: PricingFile;
  inp: Inp;
  want: Want;
}
/** A genuine OPEN Alyeska pricing (tool `price`, --line-cm 20) with the floor on source 410. */
async function genuine(floor: Floor): Promise<Genuine> {
  const sc = alyeska();
  const e = envWith(floor);
  const r = await runPrice(e, sc, ["--line-cm", "20"]);
  assert.equal(r.code, 0, r.all);
  const p = pricingFile(e);
  // §11.14 A20.5: a new market opens at the fair line at 5000 bps
  const fair = refFairOfFile(p.json).fair_mm;
  return {
    e,
    path: p.path,
    text: p.text,
    file: p.json,
    inp: {
      pricingPath: p.path,
      recordsDir: e.records,
      sourcesPath: e.sources,
      tablePaths: [e.table],
    },
    want: {
      sourceId: 410,
      windowStart: wsMs(sc) / 1000,
      windowEnd: weMs(sc) / 1000,
      thresholdMm: fair,
      openingPBps: 5000,
      nowMs: Date.parse(p.json.run_at) + H,
    },
  };
}
/** Rewrites the pricing file in canonical form after an edit (so only the edit is at fault). */
function editFile(g: Genuine, edit: (p: Record<string, unknown>) => void): void {
  const j = JSON.parse(g.text) as Record<string, unknown>;
  edit(j);
  writeFileSync(g.path, jsonText(j));
}
/** Market record 7 for the genuine pricing's window; returns its path and text. */
function record7(g: Genuine): { path: string; text: string } {
  mkdirSync(join(g.e.records, "markets"), { recursive: true });
  const path = join(g.e.records, "markets", "7.json");
  const text = jsonText(
    marketRecord({
      id: 7,
      ws: g.want.windowStart * 1000,
      we: g.want.windowEnd * 1000,
      writtenAt: "2026-12-01T15:00:00.000Z",
      rulesHash: "cd".repeat(32),
    }),
  );
  writeFileSync(path, text);
  return { path, text };
}
async function attach(g: Genuine, sources = g.e.sources) {
  return await runCli(
    [
      "attach",
      "--market",
      "7",
      "--pricing",
      g.path,
      "--records",
      g.e.records,
      "--table",
      g.e.table,
      "--sources",
      sources,
    ],
    { nowMs: Date.parse(g.file.run_at) + 1800_000 },
  );
}
function notOk(res: CheckResult, frag: string | null, what: string): void {
  if (res.ok) assert.fail(`${what}: ok: true, want ok: false`);
  assert.ok(isAscii(res.reason) && res.reason.length <= 200, res.reason);
  if (frag !== null) assert.ok(res.reason.includes(frag), `"${frag}" not in: ${res.reason}`);
}
const REDERIVE_FLOOR = "pricing file does not re-derive: floor_mm";

// ---------------------------------------------------------------- A18.2 price

describe("A18.2: price writes floor_mm from the source entry", () => {
  const cases: [string, Floor, 10 | 20][] = [
    ["a 10 mm source (depth_floor_mm: 10) writes floor_mm: 10", 10, 10],
    ["a source without depth_floor_mm writes floor_mm: 20", null, 20],
    ["a source with depth_floor_mm: 20 writes floor_mm: 20", 20, 20],
  ];
  for (const [what, floor, want] of cases)
    it(what, async () => {
      const g = await genuine(floor);
      const j = g.file as unknown as Record<string, unknown>;
      assert.equal(j["floor_mm"], want, `floor_mm in ${JSON.stringify(Object.keys(j))}`);
      const keys = Object.keys(j);
      assert.equal(
        keys.indexOf("floor_mm"),
        keys.indexOf("source_id") + 1,
        "right after source_id",
      );
      assert.equal(keys.indexOf("source_id"), 2, "source_id still third (kind, run_at, source_id)");
      // nowhere else
      for (const k of keys) {
        const v = j[k];
        if (k !== "floor_mm" && v !== null && typeof v === "object")
          assert.ok(!Object.hasOwn(v, "floor_mm"), `floor_mm also under ${k}`);
      }
    });
});

// ---------------------------------------------------------------- A18.2 pricing schema

describe("A18.2: the pricing schema requires floor_mm (10 or 20)", () => {
  const bad: [string, (p: Record<string, unknown>) => void][] = [
    ["floor_mm missing", (p) => delete p["floor_mm"]],
    ["floor_mm 0", (p) => (p["floor_mm"] = 0)],
    ["floor_mm 15", (p) => (p["floor_mm"] = 15)],
    ["floor_mm 30", (p) => (p["floor_mm"] = 30)],
    ['floor_mm "20"', (p) => (p["floor_mm"] = "20")],
    ["floor_mm null", (p) => (p["floor_mm"] = null)],
    ["floor_mm 20.0001", (p) => (p["floor_mm"] = 20.0001)],
  ];
  for (const [what, edit] of bad) {
    it(`attach refuses a file with ${what}; record untouched`, async () => {
      const g = await genuine(null);
      editFile(g, edit);
      const rec = record7(g);
      const r = await attach(g);
      assert.equal(r.code, 2, `exit ${r.code}, want 2\n${r.all}`);
      assert.ok(r.all.includes("refused:"), r.all);
      assert.equal(readFileSync(rec.path, "utf8"), rec.text);
    });
    it(`create-check refuses a file with ${what}`, async () => {
      const g = await genuine(null);
      editFile(g, edit);
      notOk(await check(g.inp, g.want), null, what);
    });
  }
});

// ---------------------------------------------------------------- A18.3 attach / create-check re-derive

describe("A18.3: attach and create-check re-derive floor_mm from the source entry", () => {
  it("attach: a file priced at 10 mm, attached against the source without the key (20) → refused floor_mm", async () => {
    const g = await genuine(10);
    const rec = record7(g);
    const s20 = sourcesAt(g.e, "cfg20", null);
    assertRefused(await attach(g, s20), REDERIVE_FLOOR);
    assert.equal(readFileSync(rec.path, "utf8"), rec.text);
  });
  it("attach: a file priced at 20 mm, attached against a 10 mm source → refused floor_mm", async () => {
    const g = await genuine(null);
    const rec = record7(g);
    const s10 = sourcesAt(g.e, "cfg10", 10);
    assertRefused(await attach(g, s10), REDERIVE_FLOOR);
    assert.equal(readFileSync(rec.path, "utf8"), rec.text);
  });
  it("attach: floor_mm edited 20 → 10 in the file (canonical form kept) → refused floor_mm", async () => {
    const g = await genuine(null);
    editFile(g, (p) => (p["floor_mm"] = 10));
    const rec = record7(g);
    assertRefused(await attach(g), REDERIVE_FLOOR);
    assert.equal(readFileSync(rec.path, "utf8"), rec.text);
  });
  it("attach: floor_mm edited 10 → 20 in the file → refused floor_mm", async () => {
    const g = await genuine(10);
    editFile(g, (p) => (p["floor_mm"] = 20));
    record7(g);
    assertRefused(await attach(g), REDERIVE_FLOOR);
  });
  it("create-check: a 10 mm file against the 20 mm source, and a 20 mm file against a 10 mm source → ok: false (floor_mm)", async () => {
    const g = await genuine(10);
    notOk(
      await check({ ...g.inp, sourcesPath: sourcesAt(g.e, "cfg20", null) }, g.want),
      "floor_mm",
      "10 vs 20",
    );
    const h = await genuine(null);
    notOk(
      await check({ ...h.inp, sourcesPath: sourcesAt(h.e, "cfg10", 10) }, h.want),
      "floor_mm",
      "20 vs 10",
    );
  });
  it("create-check: floor_mm edited in the file → ok: false (floor_mm)", async () => {
    const g = await genuine(null);
    editFile(g, (p) => (p["floor_mm"] = 10));
    notOk(await check(g.inp, g.want), "floor_mm", "edited 20 -> 10");
    const h = await genuine(10);
    editFile(h, (p) => (p["floor_mm"] = 20));
    notOk(await check(h.inp, h.want), "floor_mm", "edited 10 -> 20");
  });
  for (const floor of [10, null] as const) {
    const want = floor ?? 20;
    it(`the attach block in the record carries floor_mm: ${want}`, async () => {
      const g = await genuine(floor);
      const rec = record7(g);
      const r = await attach(g);
      assert.equal(r.code, 0, r.all);
      const block = (
        JSON.parse(readFileSync(rec.path, "utf8")) as { pricing: Record<string, unknown> }
      ).pricing;
      assert.equal(block["floor_mm"], want, JSON.stringify(Object.keys(block)));
    });
    it(`the create-check block carries floor_mm: ${want}`, async () => {
      const g = await genuine(floor);
      const res = await check(g.inp, g.want);
      if (!res.ok) assert.fail(res.reason);
      assert.equal(res.block["floor_mm"], want, JSON.stringify(Object.keys(res.block)));
    });
  }
});

// ---------------------------------------------------------------- A18.4 learn

/** Attaches the genuine pricing to market 7, settles it (YES, 300 mm) and runs learn. */
async function learnFrom(g: Genuine): Promise<Record<string, unknown>[]> {
  const rec = record7(g);
  const ar = await attach(g);
  assert.equal(ar.code, 0, ar.all);
  // A19: the record points at the market's PDA on devnet (learn reads the result from the chain)
  const record = moveOnChain(rec.path);
  mkdirSync(join(g.e.records, "settlements"), { recursive: true });
  writeFileSync(
    join(g.e.records, "settlements", "7.json"),
    jsonText({
      kind: "pow.settle-manual/1",
      cluster: record["cluster"],
      program_id: record["program_id"],
      market: record["market"],
      market_id: "7",
      state: "landed",
      rules_version: "v4",
      rules_hash: "cd".repeat(32),
      outcome: "YES",
      threshold_mm: 200,
      value_mm: 300,
      observed_until: String(g.want.windowEnd),
      nonce: "1",
      days: [],
      series_text: "",
      raw_data_hash: "00".repeat(32),
      evidence: [],
      signers: ["SignerA", "SignerB"],
      fee_payer: "Keeper",
      tx: "SigSettle",
      dispute_deadline: String(Date.UTC(2026, 11, 20) / 1000),
      written_at: "2026-12-10T00:00:00.000Z",
    }),
  );
  const out = join(g.e.dir, "learned");
  mkdirSync(out);
  const r = await runCli(
    [
      "learn",
      "--records",
      g.e.records,
      "--history",
      g.e.history,
      "--table",
      g.e.table,
      "--sources",
      g.e.sources,
      "--out-dir",
      out,
      ...CHAIN_FLAGS,
    ],
    // A19: the chain mirrors the settle-manual record (settled by hand, the record agreeing)
    { nowMs: Date.UTC(2026, 11, 21), chain: await mirrorChain(g.e.records) },
  );
  assert.equal(r.code, 0, r.all);
  const h = JSON.parse(readFileSync(join(out, "history.json"), "utf8")) as {
    rows: Record<string, unknown>[];
  };
  // the research rows are unchanged: none gains a floor_mm key
  const before = (JSON.parse(g.e.historyBytes.toString("utf8")) as History).rows;
  const kept = h.rows.filter((x) => x["origin"] !== "market:7");
  assert.equal(kept.length, before.length);
  for (const x of kept) assert.ok(!Object.hasOwn(x, "floor_mm"), JSON.stringify(x));
  // factors.json stays fit(history.json)
  const factors = JSON.parse(readFileSync(join(out, "factors.json"), "utf8")) as Factors;
  assert.deepEqual(factors, norm(refFit(h as unknown as History)));
  return h.rows.filter((x) => x["origin"] === "market:7");
}

describe("A18.4: learn records the floor on market rows", () => {
  it("a row learned from a 10 mm market gets floor_mm: 10", async () => {
    const rows = await learnFrom(await genuine(10));
    assert.equal(rows.length, 1, "one market:7 row");
    assert.equal(rows[0]!["floor_mm"], 10, JSON.stringify(rows[0]));
  });
  it("a row learned from a 20 mm market (source without the key) has no floor_mm key", async () => {
    const rows = await learnFrom(await genuine(null));
    assert.equal(rows.length, 1, "one market:7 row");
    assert.ok(!Object.hasOwn(rows[0]!, "floor_mm"), JSON.stringify(rows[0]));
  });
  it("a row learned from a market priced with an explicit depth_floor_mm: 20 has no floor_mm key", async () => {
    const rows = await learnFrom(await genuine(20));
    assert.equal(rows.length, 1, "one market:7 row");
    assert.ok(!Object.hasOwn(rows[0]!, "floor_mm"), JSON.stringify(rows[0]));
  });
});

// ---------------------------------------------------------------- A18.4 history schema and fit

const withFloor = (h: History, v: unknown, i = 0): History => ({
  ...h,
  rows: h.rows.map((r, k) => (k === i ? { ...r, floor_mm: v } : r)),
});
function writeHist(d: string, h: unknown): string {
  const p = join(d, "history.json");
  writeFileSync(p, typeof h === "string" ? h : jsonText(h));
  return p;
}

describe("A18.4: the history schema allows only an optional floor_mm: 10", () => {
  const bad: [string, unknown][] = [
    ["floor_mm: 20", 20],
    ["floor_mm: 0", 0],
    ["floor_mm: 15", 15],
    ['floor_mm: "10"', "10"],
    ["floor_mm: null", null],
    ["floor_mm: 10.5", 10.5],
    ["floor_mm: true", true],
  ];
  for (const [what, v] of bad) {
    it(`fit refuses a history row with ${what} (the history is malformed)`, async () => {
      const d = makeTmpDir("a18-fit");
      const h = writeHist(d, withFloor(h8(), v));
      const out = join(d, "factors.json");
      assertRefused(
        await runCli(["fit", "--history", h, "--out", out]),
        "the history is malformed",
      );
      assert.equal(existsSync(out), false, "nothing written");
    });
  }
  it("learn refuses a history whose row has floor_mm: 20 (the history is malformed)", async () => {
    const e = makeEnv(withFloor(h8(), 20));
    const out = join(e.dir, "out");
    mkdirSync(out);
    // the table beside it is the reference fit of that history (fit ignores the key)
    const r = await runCli(
      [
        "learn",
        "--records",
        e.records,
        "--history",
        e.history,
        "--table",
        e.table,
        "--sources",
        e.sources,
        "--out-dir",
        out,
        ...CHAIN_FLAGS,
      ],
      { nowMs: Date.UTC(2026, 11, 21), chain: new FakeChain() },
    );
    assertRefused(r, "the history is malformed");
  });
  it("fit accepts floor_mm: 10 on a row (CLI, exit 0) and the table equals the one without it", async () => {
    const d = makeTmpDir("a18-fit");
    const h = withFloor(h8(), 10);
    const p = writeHist(d, h);
    const out = join(d, "factors.json");
    const r = await runCli(["fit", "--history", p, "--out", out]);
    assert.equal(r.code, 0, r.all);
    const f = JSON.parse(readFileSync(out, "utf8")) as Factors;
    const plain = norm(refFit(h8()));
    // only history_sha256 changes (the key is part of the hashed history)
    assert.deepEqual({ ...f, history_sha256: "" }, { ...plain, history_sha256: "" });
    assert.equal(f.history_sha256, sha256hex(canonical(h)));
  });
});

describe("A18.1/A18.4: fit ignores floor_mm", () => {
  it("fit (module) gives the same tables and stations with and without floor_mm: 10 on a row", async () => {
    const fm = await fitModule();
    const fit = (h: unknown): unknown => fm.fit(h);
    const plain = norm(fit(h8())) as Factors;
    for (const i of [0, 3, 10]) {
      const f = norm(fit(withFloor(h8(), 10, i))) as Factors;
      assert.deepEqual(f.tables, plain.tables, `row ${i}`);
      assert.deepEqual(f.stations, plain.stations, `row ${i}`);
      assert.deepEqual({ ...f, history_sha256: "" }, { ...plain, history_sha256: "" });
    }
    // every row marked
    const all = { ...h8(), rows: h8().rows.map((r) => ({ ...r, floor_mm: 10 })) };
    const f = norm(fit(all)) as Factors;
    assert.deepEqual({ ...f, history_sha256: "" }, { ...plain, history_sha256: "" });
  });
});
