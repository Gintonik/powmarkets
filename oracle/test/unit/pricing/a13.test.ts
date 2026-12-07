// docs/pricing.md §11.14 A13 regression tests: the line set (lines, their order and `why` labels, and
// line_scan) is re-derived by attach and learn; the pricing file records `requested_mm`; learn identifies
// a station by key, position, elevation and tz (not its name) and accepts --sources. Pricing files are
// made by the tool's `price`, records by its `attach`; expected values come from the spec and the
// reference helpers (lineFromFile, refAttachBlock).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  H,
  S1,
  alyeska,
  assertRefused,
  fakeNet,
  history,
  instantMs,
  isoSec,
  jsonText,
  lineFromFile,
  localText,
  makeEnv,
  marketRecord,
  priceArgv,
  pricingFile,
  pricingName,
  refAttachBlock,
  row,
  runCli,
  runPrice,
  sha256hex,
  writeSourcesText,
  wsMs,
  weMs,
  type Env,
  type History,
  type HistoryRow,
  type Line,
  type PricingFile,
  type RunResult,
} from "../../helpers/pricing.ts";
import { CHAIN_FLAGS, chainRecord, mirrorChain } from "../../helpers/pricing-chain.ts";

const NOW = Date.UTC(2026, 11, 1, 15, 2, 11);

// ---------------------------------------------------------------- requested_mm in the pricing file

describe("A13.1: the pricing file records requested_mm", () => {
  it("no --line-cm → []", async () => {
    const e = makeEnv();
    assert.equal((await runPrice(e, alyeska())).code, 0);
    const j = pricingFile(e).json as unknown as Record<string, unknown>;
    assert.ok("requested_mm" in j, "requested_mm present");
    assert.deepEqual(j["requested_mm"], []);
  });
  it("--line-cm 25 --line-cm 15 → [250, 150] (× 10, in the order given, not sorted)", async () => {
    const e = makeEnv();
    assert.equal((await runPrice(e, alyeska(), ["--line-cm", "25", "--line-cm", "15"])).code, 0);
    const j = pricingFile(e).json;
    assert.deepEqual(j.requested_mm, [250, 150]);
    assert.deepEqual(
      j.lines.filter((l) => l.why.includes("requested")).map((l) => l.line_mm),
      [150, 250],
    );
  });
  it("a requested line equal to nearest_50 or the point line is listed once in requested_mm", async () => {
    const e0 = makeEnv();
    assert.equal((await runPrice(e0, alyeska())).code, 0);
    const n50 = pricingFile(e0).json.line_scan[0]!.nearest_50_mm;
    const e = makeEnv();
    const r = await runPrice(e, alyeska(), ["--line-cm", String(n50 / 10), "--line-cm", "30"]);
    assert.equal(r.code, 0, r.all);
    assert.deepEqual(pricingFile(e).json.requested_mm, [n50, 300]);
  });
});

// ---------------------------------------------------------------- attach

interface Priced {
  e: Env;
  path: string;
  file: PricingFile;
  recordPath: string;
}
async function priced(edit?: (p: PricingFile) => void, extra: string[] = []): Promise<Priced> {
  const sc = alyeska();
  const e = makeEnv();
  const pr = await runPrice(e, sc, extra);
  assert.equal(pr.code, 0, pr.all);
  const p = pricingFile(e);
  const file = p.json;
  if (edit !== undefined) {
    edit(file);
    writeFileSync(p.path, jsonText(file));
  }
  mkdirSync(join(e.records, "markets"), { recursive: true });
  const recordPath = join(e.records, "markets", "2.json");
  writeFileSync(
    recordPath,
    jsonText(
      marketRecord({ id: 2, ws: wsMs(sc), we: weMs(sc), writtenAt: "2026-12-01T15:00:00.000Z" }),
    ),
  );
  return { e, path: p.path, file, recordPath };
}
const attach = (s: Priced): Promise<RunResult> =>
  runCli(
    [
      "attach",
      "--market",
      "2",
      "--pricing",
      s.path,
      "--records",
      s.e.records,
      "--table",
      s.e.table,
    ],
    { nowMs: NOW },
  );

/** The A13 edits of the line set, each with the field attach names. */
const lineEdits: [string, (p: PricingFile) => void, string][] = [
  [
    "a relabelled why (nearest_50 → requested)",
    (p) => {
      const l = p.lines.find((x) => x.why.includes("nearest_50"))!;
      l.why = l.why.map((w) => (w === "nearest_50" ? "requested" : w));
    },
    "lines",
  ],
  [
    "a dropped nearest_50 line",
    (p) => {
      p.lines = p.lines.filter((x) => !x.why.includes("nearest_50"));
    },
    "lines",
  ],
  [
    "an added line with correct numbers",
    (p) => {
      const taken = new Set(p.lines.map((l) => l.line_mm));
      let L = 200;
      while (taken.has(L)) L += 10;
      const added: Line = { line_mm: L, why: ["requested"], ...lineFromFile(p, L) };
      p.lines = [...p.lines, added].sort((a, b) => a.line_mm - b.line_mm);
    },
    "lines",
  ],
  [
    "an edited line_scan",
    (p) => {
      p.line_scan[3]!.nearest_50_mm += 10;
    },
    "line_scan",
  ],
];

describe("A13.1: attach re-derives the line set", () => {
  it("an untouched file still attaches (with and without --line-cm)", async () => {
    assert.equal((await attach(await priced())).code, 0);
    assert.equal((await attach(await priced(undefined, ["--line-cm", "25"]))).code, 0);
  });
  for (const [what, edit, field] of lineEdits)
    it(`${what} → refused \`pricing file does not re-derive: ${field}\``, async () => {
      const s = await priced(edit);
      const before = readFileSync(s.recordPath, "utf8");
      assertRefused(await attach(s), `pricing file does not re-derive: ${field}`);
      assert.equal(readFileSync(s.recordPath, "utf8"), before);
    });
  it("a file without requested_mm → refused `pricing file does not re-derive: requested_mm`", async () => {
    const s = await priced((p) => {
      delete (p as Partial<PricingFile>).requested_mm;
    });
    assertRefused(await attach(s), "pricing file does not re-derive: requested_mm");
  });
  const bad: [string, number[]][] = [
    ["a duplicate", [250, 250]],
    ["a value that is not a whole cm", [255]],
    ["0", [0]],
    ["3010 (over 300 cm)", [3010]],
    ["11 values", [10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 110]],
  ];
  for (const [what, value] of bad)
    it(`requested_mm with ${what} → refused`, async () => {
      const s = await priced(
        (p) => {
          p.requested_mm = value;
        },
        ["--line-cm", "25"],
      );
      assertRefused(await attach(s), "");
    });
  it("requested_mm changed without the matching line → refused", async () => {
    const s = await priced(
      (p) => {
        p.requested_mm = [];
      },
      ["--line-cm", "25"],
    );
    assertRefused(await attach(s), "pricing file does not re-derive: ");
  });
});

// ---------------------------------------------------------------- learn

const DAY = 86_400_000;
const TZ = "America/Anchorage";
const LEARN_NOW = Date.UTC(2026, 11, 20, 12);
const RULES = "cd".repeat(32);
/**
 * §11.14 A25 (fixture change): the 20 Bulk rows are x = +ln 1.5 (obs 440 / fc 290) and x = −ln 1.5 (obs 190 /
 * fc 290), ten each, and the S1 row x = 0: log_f 0 and residuals {−ln 1.5 ×10, 0, +ln 1.5 ×10}. With all-zero
 * residuals the four-model mean P is a 0/1 step (fair line 12 mm, fair_line_off + fair_line_under_10cm, DO NOT
 * OPEN); with this spread the fair line is 7 in (165 mm) at 52.38% and the run opens.
 */
function flat(): History {
  const rows: HistoryRow[] = [];
  for (let d = 1; d <= 20; d++)
    rows.push(
      row({
        key: "nrcs-snotel:518:CA:SNTL",
        region: "Bulk",
        start: `2024-01-${String(d).padStart(2, "0")}`,
        n_days: 3,
        fc_mean_mm: 290,
        obs_mm: d % 2 === 0 ? 440 : 190,
      }),
    );
  rows.push(row({ key: S1, region: "Coast", start: "2024-02-01", n_days: 3 }));
  return history(rows);
}
interface Learnt {
  e: Env;
  recordPath: string;
  pricingPath: string;
  record: Record<string, unknown>;
}
/** One eligible market (3001, YES 300) priced and attached by the tool, then settled. */
async function oneMarket(): Promise<Learnt> {
  const e = makeEnv(flat());
  for (const d of ["markets", "settlements"]) mkdirSync(join(e.records, d), { recursive: true });
  const ws = instantMs("2026-11-10 08:00", TZ);
  const we = ws + 3 * DAY;
  const now = ws - 26 * H;
  const sc = alyeska({ wsLocal: localText(ws, TZ), weLocal: localText(we, TZ), nowMs: now });
  const pr = await runCli(priceArgv(e, sc), { net: fakeNet(sc), nowMs: now });
  assert.equal(pr.code, 0, pr.all);
  const pricingPath = join(
    e.records,
    "pricing",
    pricingName(410, ws, we, Math.floor(now / 1000) * 1000),
  );
  // A19: the record points at the market's PDA on devnet (learn reads the result from the chain)
  const record = chainRecord(
    marketRecord({
      id: 3001,
      ws,
      we,
      wsLocal: localText(ws, TZ),
      weLocal: localText(we, TZ),
      writtenAt: isoSec(now + 600_000).replace("Z", ".000Z"),
      rulesHash: RULES,
    }),
  );
  const recordPath = join(e.records, "markets", "3001.json");
  writeFileSync(recordPath, jsonText(record));
  const ar = await runCli(
    [
      "attach",
      "--market",
      "3001",
      "--pricing",
      pricingPath,
      "--records",
      e.records,
      "--table",
      e.table,
      "--sources",
      e.sources,
    ],
    { nowMs: now + 700_000 },
  );
  assert.equal(ar.code, 0, ar.all);
  writeFileSync(
    join(e.records, "settlements", "3001.json"),
    jsonText({
      kind: "pow.settle-manual/1",
      cluster: record["cluster"],
      program_id: record["program_id"],
      market: record["market"],
      market_id: "3001",
      state: "landed",
      rules_version: "v4",
      rules_hash: RULES,
      outcome: "YES",
      threshold_mm: 200,
      value_mm: 300,
      observed_until: String(we / 1000),
      nonce: "1",
      days: [],
      series_text: "",
      raw_data_hash: "00".repeat(32),
      evidence: [],
      signers: ["SignerA", "SignerB"],
      fee_payer: "Keeper",
      tx: "SigSettle",
      dispute_deadline: String(LEARN_NOW / 1000 - 3600),
      written_at: "2026-12-10T00:00:00.000Z",
    }),
  );
  return { e, recordPath, pricingPath, record };
}
/** A19: the chain mirrors the settle-manual record (a market settled by hand, the record agreeing). */
const learn = async (m: Learnt, sources: string | null, out: string): Promise<RunResult> =>
  runCli(
    [
      "learn",
      "--records",
      m.e.records,
      "--history",
      m.e.history,
      "--table",
      m.e.table,
      "--out-dir",
      out,
      ...(sources === null ? [] : ["--sources", sources]),
      ...CHAIN_FLAGS,
    ],
    { nowMs: LEARN_NOW, chain: await mirrorChain(m.e.records) },
  );
const fresh = (m: Learnt, name: string): string => {
  const d = join(m.e.dir, name);
  mkdirSync(d);
  return d;
};
const learned = (out: string): string[] =>
  (JSON.parse(readFileSync(join(out, "history.json"), "utf8")) as History).rows
    .filter((r) => r.origin.startsWith("market:"))
    .map((r) => r.origin);
/** Rewrites the pricing file, and the record's block and pricing_sha256 to match it. */
function rewrite(m: Learnt, edit: (p: PricingFile) => void): void {
  const p = JSON.parse(readFileSync(m.pricingPath, "utf8")) as PricingFile;
  edit(p);
  const text = jsonText(p);
  writeFileSync(m.pricingPath, text);
  const rec = JSON.parse(readFileSync(m.recordPath, "utf8")) as Record<string, unknown>;
  const old = rec["pricing"] as { pricing_file: string; attached_at: string };
  rec["pricing"] = refAttachBlock(p, text, old.pricing_file, m.record, old.attached_at);
  writeFileSync(m.recordPath, jsonText(rec));
}
/** The test sources.yaml with source 410's station edited. */
function sourcesWith(m: Learnt, name: string, ...edits: [string, string][]): string {
  let text = readFileSync(m.e.sources, "utf8");
  for (const [from, to] of edits) {
    assert.ok(text.includes(from), from);
    text = text.replace(from, to);
  }
  return writeSourcesText(join(m.e.dir, name), text);
}

describe("A13.1: learn re-derives the line set (file, block and sha edited together → skipped)", () => {
  it("helper self-check: the untouched market is learned", async () => {
    const m = await oneMarket();
    const out = fresh(m, "o");
    const r = await learn(m, m.e.sources, out);
    assert.equal(r.code, 0, r.all);
    assert.deepEqual(learned(out), ["market:3001"]);
    assert.equal(sha256hex(readFileSync(m.pricingPath)).length, 64);
  });
  for (const [what, edit] of lineEdits)
    it(`${what} → skipped`, async () => {
      const m = await oneMarket();
      rewrite(m, edit);
      const out = fresh(m, "o");
      const r = await learn(m, m.e.sources, out);
      assert.equal(r.code, 0, r.all);
      assert.deepEqual(learned(out), []);
      assert.ok(
        r.all.split("\n").some((l) => l.includes("3001")),
        r.all,
      );
    });
});

describe("A13.2: learn identifies the station by key, position, elevation and tz", () => {
  const NAME = 'name: "Mt. Alyeska SNOTEL 1103"';
  const LAT = "lat: 60.95842";
  it("a sources.yaml where only the station name differs → learned", async () => {
    const m = await oneMarket();
    const renamed = sourcesWith(m, "renamed", [NAME, 'name: "Alyeska Mid-Mountain SNOTEL 1103"']);
    const out = fresh(m, "o");
    const r = await learn(m, renamed, out);
    assert.equal(r.code, 0, r.all);
    assert.deepEqual(learned(out), ["market:3001"]);
  });
  it("a moved station (lat) → skipped with the reason; learned again with --sources <old>", async () => {
    const m = await oneMarket();
    const moved = sourcesWith(
      m,
      "moved",
      [LAT, "lat: 60.95942"],
      ["distance_km: 1.44", "distance_km: 1.333"],
    );
    const out = fresh(m, "o");
    const r = await learn(m, moved, out);
    assert.equal(r.code, 0, r.all);
    assert.deepEqual(learned(out), []);
    assert.ok(
      r.all.includes("station changed since pricing (pass --sources <old sources.yaml>)"),
      r.all,
    );
    const out2 = fresh(m, "o2");
    const r2 = await learn(m, m.e.sources, out2);
    assert.equal(r2.code, 0, r2.all);
    assert.deepEqual(learned(out2), ["market:3001"]);
  });
  it("attach (within 24 h of price) still compares the station name", async () => {
    const m = await oneMarket();
    const renamed = sourcesWith(m, "renamed", [NAME, 'name: "Alyeska Mid-Mountain SNOTEL 1103"']);
    // a second market on the same pricing file, attached with the renamed sources
    const rec = { ...m.record, market_id: "3002" };
    const recordPath = join(m.e.records, "markets", "3002.json");
    writeFileSync(recordPath, jsonText(rec));
    const r = await runCli(
      [
        "attach",
        "--market",
        "3002",
        "--pricing",
        m.pricingPath,
        "--records",
        m.e.records,
        "--table",
        m.e.table,
        "--sources",
        renamed,
      ],
      { nowMs: instantMs("2026-11-10 08:00", TZ) - 25 * H },
    );
    assertRefused(r, "pricing file does not re-derive: ");
  });
});
