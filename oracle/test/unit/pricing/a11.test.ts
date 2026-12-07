// docs/pricing.md §11.14 A11 (round 2) regression tests: attach re-derives blocks, station_check, station,
// tz, window local text and every response URL; price keeps the station bodies under raw/; strings copied
// into records are printable ASCII with known block codes; learn re-derives each pricing file with a table
// found among its repeatable --table files; learn and fit never overwrite an output created between the
// check and the write. Pricing files are made by the tool's `price` (as in attach.test.ts); expected
// values come from the spec and the reference helpers.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs, { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join, resolve } from "node:path";
import {
  H,
  HOSTS,
  S1,
  alyeska,
  assertRefused,
  detSeries,
  fakeNet,
  history,
  isoSec,
  jmaUrl,
  jsonText,
  localText,
  makeEnv,
  marketRecord,
  priceArgv,
  pricingFile,
  pricingName,
  refFit,
  row,
  runCli,
  runPrice,
  sha256hex,
  sounkyo,
  instantMs,
  urlParts,
  wsMs,
  weMs,
  SRC,
  type Env,
  type History,
  type HistoryRow,
  type PricingFile,
  type RunResult,
  type Scenario,
} from "../../helpers/pricing.ts";
import { CHAIN_FLAGS, FakeChain, chainRecord, mirrorChain } from "../../helpers/pricing-chain.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";

const REDERIVE = "pricing file does not re-derive: ";
const NOW = Date.UTC(2026, 11, 1, 15, 2, 11);
const warmDet = {
  ecmwf_ifs025: detSeries(0.5, 1, 1),
  gfs_seamless: detSeries(0.5, 1, 1),
  icon_seamless: detSeries(0.5, 1, 1),
  gem_seamless: detSeries(0.5, 1, 1),
};

// ---------------------------------------------------------------- attach

interface Priced {
  e: Env;
  path: string;
  file: PricingFile;
  recordPath: string;
}
/** `price` (tool) for a scenario, then a market-2 record for its window; `edit` rewrites the file. */
async function priced(sc: Scenario, edit?: (p: PricingFile) => void): Promise<Priced> {
  const e = makeEnv();
  const pr = await runPrice(e, sc);
  assert.ok(pr.code === 0 || pr.code === 3, pr.all);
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
async function refusedEdit(
  sc: Scenario,
  edit: (p: PricingFile) => void,
  frag = REDERIVE,
): Promise<string> {
  const s = await priced(sc, edit);
  const before = readFileSync(s.recordPath, "utf8");
  const line = assertRefused(await attach(s), frag);
  assert.equal(readFileSync(s.recordPath, "utf8"), before, "record untouched");
  return line;
}

describe("A11.1: attach re-derives blocks, station_check, station, tz, window text and URLs", () => {
  it("helper self-check: the unedited warm fixture attaches (exit 0)", async () => {
    const s = await priced(alyeska({ det: warmDet }));
    assert.equal(s.file.decision, "do_not_open");
    assert.equal((await attach(s)).code, 0);
  });
  it('the warm fixture edited to `blocks: []` and `decision: "open"` → refused', async () => {
    await refusedEdit(alyeska({ det: warmDet }), (p) => {
      p.blocks = [];
      p.decision = "open";
    });
  });
  it("a deleted block (one of two) → refused", async () => {
    const small = {
      ecmwf_ifs025: detSeries(0.1, 1, 1),
      gfs_seamless: detSeries(0.1, 1, 1),
      icon_seamless: detSeries(0.1, 1, 1),
      gem_seamless: detSeries(0.1, 1, 1),
    };
    await refusedEdit(alyeska({ det: small }), (p) => {
      p.blocks = p.blocks.filter((b) => b.code !== "small");
    });
  });
  it("deleted station_check.anchors → refused", async () => {
    await refusedEdit(alyeska(), (p) => {
      p.station_check.anchors = [];
    });
  });
  it("an edited anchor depth → refused (station_check re-parsed from the raw station body)", async () => {
    await refusedEdit(alyeska(), (p) => {
      const a = p.station_check.anchors[0]!;
      a.mm = (a.mm ?? 0) + 1;
      p.station_check.latest_mm = a.mm;
    });
  });
  it("a station_gap block planted on a clean run → refused", async () => {
    await refusedEdit(alyeska(), (p) => {
      p.blocks = [{ code: "station_gap", text: "the station site holds only 2 mornings" }];
      p.decision = "do_not_open";
    });
  });
  it("responses[0].url with another latitude → refused", async () => {
    await refusedEdit(alyeska(), (p) => {
      const u = new URL(p.responses[0]!.url);
      u.searchParams.set("latitude", "61.2");
      p.responses[0]!.url = u.toString();
    });
  });
  it("the station response URL for another station → refused", async () => {
    await refusedEdit(alyeska(), (p) => {
      const r = p.responses[p.responses.length - 1]!;
      r.url = r.url.replace("1103", "1104");
    });
  });
  const edits: [string, (p: PricingFile) => void][] = [
    ["station.name", (p) => (p.station.name = "Somewhere else")],
    ["station.lat", (p) => (p.station.lat = 61.2)],
    ["tz", (p) => (p.tz = "America/Juneau")],
    ["window.start_local", (p) => (p.window.start_local = "2026-12-02 08:01")],
    ["window.end_local", (p) => (p.window.end_local = "2026-12-05 08:01")],
  ];
  for (const [what, edit] of edits)
    it(`an edited ${what} → refused`, async () => {
      await refusedEdit(alyeska(), edit);
    });
});

describe("A11.3: strings copied into a record are printable ASCII, ≤ 200 chars, known codes", () => {
  const warm = () => alyeska({ det: warmDet });
  it("`<script>` in blocks[].text → refused", async () => {
    await refusedEdit(warm(), (p) => {
      p.blocks[0]!.text = "<script>alert(1)</script>";
    });
  });
  it("a control character in blocks[].text → refused", async () => {
    await refusedEdit(warm(), (p) => {
      p.blocks[0]!.text = `${p.blocks[0]!.text}\u0007`;
    });
  });
  it("a control character or `<script>` in warnings[] → refused", async () => {
    await refusedEdit(alyeska(), (p) => {
      p.warnings = ["lead 64 h\u001b[2J"];
    });
    await refusedEdit(alyeska(), (p) => {
      p.warnings = ["<script>alert(1)</script>"];
    });
  });
  it("an unknown block code → refused", async () => {
    await refusedEdit(warm(), (p) => {
      p.blocks[0]!.code = "hot";
    });
  });
  it("a 201-character block text → refused", async () => {
    await refusedEdit(warm(), (p) => {
      p.blocks[0]!.text = "w".repeat(201);
    });
  });
});

// ---------------------------------------------------------------- price stores station bodies

describe("A11.1: price stores every station response under raw/<sha256>, with its URL", () => {
  it("SNOTEL: the station response is listed with its URL and its body is in raw/", async () => {
    const e = makeEnv();
    const r = await runPrice(e, alyeska());
    assert.equal(r.code, 0, r.all);
    const j = pricingFile(e).json;
    const st = r.net.reqs.filter((q) => new URL(q.url).hostname === HOSTS.snotel);
    assert.equal(st.length, 1);
    const listed = j.responses.filter((x) => new URL(x.url).hostname === HOSTS.snotel);
    assert.equal(listed.length, 1);
    assert.deepEqual(urlParts(listed[0]!.url), urlParts(st[0]!.url));
    assert.equal(listed[0]!.sha256, sha256hex(st[0]!.body!));
    const raw = join(e.records, "pricing", "raw", listed[0]!.sha256);
    assert.deepEqual(new Uint8Array(readFileSync(raw)), st[0]!.body);
  });
  it("JMA: all 16 block responses listed in order with their URLs; every body in raw/", async () => {
    const e = makeEnv();
    const sc = sounkyo();
    const r = await runPrice(e, sc);
    assert.equal(r.code, 0, r.all);
    const j = pricingFile(e).json;
    const listed = j.responses.filter((x) => new URL(x.url).hostname === HOSTS.jma);
    assert.equal(listed.length, 16);
    const want: string[] = [];
    for (let d = 0; d < 8; d++) {
      const t = Date.UTC(2026, 10, 30, 23) - d * 24 * H + 9 * H;
      const date = new Date(t).toISOString().slice(0, 10).replace(/-/g, "");
      want.push(jmaUrl(SRC[411]!, date, "09"), jmaUrl(SRC[411]!, date, "06"));
    }
    assert.deepEqual(
      listed.map((x) => urlParts(x.url)),
      want.map(urlParts),
    );
    for (const x of listed) {
      const raw = join(e.records, "pricing", "raw", x.sha256);
      assert.ok(existsSync(raw), x.url);
      assert.equal(sha256hex(readFileSync(raw)), x.sha256);
    }
  });
  it("a 404 JMA response is listed and kept too", async () => {
    const e = makeEnv();
    const r = await runPrice(e, sounkyo({ jmaHeldAfter: "20261127" }));
    assert.equal(r.code, 0, r.all);
    const j = pricingFile(e).json;
    const notFound = j.responses.filter((x) => x.status === 404);
    assert.equal(notFound.length, 1);
    assert.ok(existsSync(join(e.records, "pricing", "raw", notFound[0]!.sha256)));
  });
});

// ---------------------------------------------------------------- learn

const DAY = 86_400_000;
const TZ = "America/Anchorage";
const LEARN_NOW = Date.UTC(2026, 11, 20, 12);
const RULES = "cd".repeat(32);
/** 20 `Bulk` rows and one `Coast` row for S1 (3-day). */
function flat(bump = 0): History {
  const rows: HistoryRow[] = [];
  for (let d = 1; d <= 20; d++)
    rows.push(
      row({
        key: "nrcs-snotel:518:CA:SNTL",
        region: "Bulk",
        start: `2024-01-${String(d).padStart(2, "0")}`,
        n_days: 3,
        obs_mm: d === 1 ? 90 + bump : 90,
      }),
    );
  rows.push(row({ key: S1, region: "Coast", start: "2024-02-01", n_days: 3 }));
  return history(rows);
}
interface Learnt {
  e: Env;
  recordPath: string;
  pricingPath: string;
  id: number;
  start: string;
}
/** One eligible market (id 3001, YES 300) priced, recorded and attached by the tool, then settled. */
async function oneMarket(): Promise<Learnt> {
  const e = makeEnv(flat());
  for (const d of ["markets", "settlements"]) mkdirSync(join(e.records, d), { recursive: true });
  const ws = instantMs("2026-11-10 08:00", TZ);
  const we = ws + 3 * DAY;
  const now = ws - 26 * H;
  const sc = alyeska({ wsLocal: localText(ws, TZ), weLocal: localText(we, TZ), nowMs: now });
  const pr = await runCli(priceArgv(e, sc), { net: fakeNet(sc), nowMs: now });
  assert.ok(pr.code === 0 || pr.code === 3, pr.all);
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
  return { e, recordPath, pricingPath, id: 3001, start: localText(ws, TZ).slice(0, 10) };
}
/** A19: the chain mirrors the settle-manual record (a market settled by hand, the record agreeing). */
const learn = async (m: Learnt, hist: string, tables: string[], out: string): Promise<RunResult> =>
  runCli(
    [
      "learn",
      "--records",
      m.e.records,
      "--history",
      hist,
      ...tables.flatMap((t) => ["--table", t]),
      "--out-dir",
      out,
      ...CHAIN_FLAGS,
    ],
    { nowMs: LEARN_NOW, chain: await mirrorChain(m.e.records) },
  );
const fresh = (m: Learnt, name: string): string => {
  const d = join(m.e.dir, name);
  mkdirSync(d);
  return d;
};
const marketRows = (out: string): HistoryRow[] =>
  (JSON.parse(readFileSync(join(out, "history.json"), "utf8")) as History).rows.filter((r) =>
    r.origin.startsWith("market:"),
  );

describe("A11.2: learn re-derives each pricing file (repeatable --table)", () => {
  it("helper self-check: the unedited market becomes a row", async () => {
    const m = await oneMarket();
    const out = fresh(m, "o");
    const r = await learn(m, m.e.history, [m.e.table], out);
    assert.equal(r.code, 0, r.all);
    assert.deepEqual(
      marketRows(out).map((x) => x.origin),
      ["market:3001"],
    );
  });
  it("pricing file + block + pricing_sha256 edited together → skipped", async () => {
    const m = await oneMarket();
    const p = JSON.parse(readFileSync(m.pricingPath, "utf8")) as PricingFile;
    p.forecast.F_mm = 400;
    const text = jsonText(p);
    writeFileSync(m.pricingPath, text);
    const rec = JSON.parse(readFileSync(m.recordPath, "utf8")) as Record<
      string,
      Record<string, unknown>
    >;
    rec["pricing"]!["F_mm"] = 400;
    rec["pricing"]!["pricing_sha256"] = sha256hex(text);
    writeFileSync(m.recordPath, jsonText(rec));
    const out = fresh(m, "o");
    const r = await learn(m, m.e.history, [m.e.table], out);
    assert.equal(r.code, 0, r.all);
    assert.deepEqual(marketRows(out), []);
    assert.ok(
      r.all.split("\n").some((l) => l.includes("3001")),
      r.all,
    );
  });
  it("a block whose warnings were edited (file, block and sha together) → skipped", async () => {
    const m = await oneMarket();
    const p = JSON.parse(readFileSync(m.pricingPath, "utf8")) as PricingFile;
    p.blocks = [{ code: "small", text: "<script>alert(1)</script>" }];
    p.decision = "do_not_open";
    const text = jsonText(p);
    writeFileSync(m.pricingPath, text);
    const rec = JSON.parse(readFileSync(m.recordPath, "utf8")) as Record<
      string,
      Record<string, unknown>
    >;
    rec["pricing"]!["blocks"] = p.blocks;
    rec["pricing"]!["decision"] = "do_not_open";
    rec["pricing"]!["pricing_sha256"] = sha256hex(text);
    writeFileSync(m.recordPath, jsonText(rec));
    const out = fresh(m, "o");
    const r = await learn(m, m.e.history, [m.e.table], out);
    assert.equal(r.code, 0, r.all);
    assert.deepEqual(marketRows(out), []);
  });
  it("the pricing's table not among the --table files (nor data/) → skipped `table <sha> not available`", async () => {
    const m = await oneMarket();
    const other = makeEnv(flat(5)); // another history: its fit has another sha
    const out = fresh(m, "o");
    const r = await learn(m, other.history, [other.table], out);
    assert.equal(r.code, 0, r.all);
    assert.ok(r.all.includes(`table ${sha256hex(m.e.tableBytes)} not available`), r.all);
    assert.deepEqual(marketRows(out), []);
  });
  it("…and learned when the old table is given as a second --table", async () => {
    const m = await oneMarket();
    const other = makeEnv(flat(5));
    const out = fresh(m, "o");
    const r = await learn(m, other.history, [other.table, m.e.table], out);
    assert.equal(r.code, 0, r.all);
    assert.deepEqual(
      marketRows(out).map((x) => x.origin),
      ["market:3001"],
    );
    const f: unknown = JSON.parse(readFileSync(join(out, "factors.json"), "utf8"));
    const h = JSON.parse(readFileSync(join(out, "history.json"), "utf8")) as History;
    assert.deepEqual(f, JSON.parse(jsonText(refFit(h))));
  });
  it("<records>/pricing as a symlink → refused", async () => {
    const m = await oneMarket();
    const real = join(m.e.dir, "real-pricing");
    fs.renameSync(join(m.e.records, "pricing"), real);
    fs.symlinkSync(real, join(m.e.records, "pricing"));
    const out = fresh(m, "o");
    const r = await learn(m, m.e.history, [m.e.table], out);
    assertRefused(r, "");
    assert.deepEqual(fs.readdirSync(out), []);
  });
});

// ---------------------------------------------------------------- exclusive writes (race)

/**
 * Simulates another writer: the first time the tool opens, links, renames or writes anything inside
 * `dir`, the given output names are created there first (content "planted").
 */
function plantOnFirstWrite(
  dir: string,
  names: string[],
): { planted: () => boolean; restore(): void } {
  const target = resolve(dir);
  let done = false;
  const f = fs as unknown as Record<string, unknown>;
  const p = fs.promises as unknown as Record<string, unknown>;
  const origWrite = fs.writeFileSync;
  const plant = (args: unknown[]) => {
    if (done) return;
    const paths = args.slice(0, 2).filter((a): a is string => typeof a === "string");
    if (!paths.some((a) => resolve(dirname(a)) === target || resolve(a) === target)) return;
    done = true;
    for (const n of names)
      if (!existsSync(join(target, n))) origWrite(join(target, n), "planted\n");
  };
  const saved: [Record<string, unknown>, string, unknown][] = [];
  const wrap = (obj: Record<string, unknown>, name: string) => {
    const orig = obj[name];
    if (typeof orig !== "function") return;
    saved.push([obj, name, orig]);
    obj[name] = function (this: unknown, ...args: unknown[]) {
      plant(args);
      return (orig as (...x: unknown[]) => unknown).apply(this, args);
    };
  };
  for (const n of [
    "openSync",
    "linkSync",
    "renameSync",
    "writeFileSync",
    "copyFileSync",
    "mkdtempSync",
  ])
    wrap(f, n);
  for (const n of ["open", "link", "rename", "writeFile", "copyFile"]) wrap(p, n);
  syncBuiltinESMExports();
  return {
    planted: () => done,
    restore() {
      for (const [obj, name, orig] of saved.reverse()) obj[name] = orig;
      syncBuiltinESMExports();
    },
  };
}

describe("A11.2: learn and fit never overwrite an output created between the check and the write", () => {
  it("fit: --out created just before the write is not overwritten", async () => {
    const d = makeTmpDir("a11-fit");
    const hist = join(d, "history.json");
    writeFileSync(hist, jsonText(flat()));
    const outDir = join(d, "out");
    mkdirSync(outDir);
    const spy = plantOnFirstWrite(outDir, ["factors.json"]);
    let r: RunResult;
    try {
      r = await runCli(["fit", "--history", hist, "--out", join(outDir, "factors.json")]);
    } finally {
      spy.restore();
    }
    assert.ok(spy.planted(), "the tool wrote into the output directory");
    assert.notEqual(r.code, 0, r.all);
    assert.equal(readFileSync(join(outDir, "factors.json"), "utf8"), "planted\n");
  });
  it("learn: history.json / factors.json created just before the write are not overwritten", async () => {
    const e = makeEnv(flat());
    const out = join(e.dir, "out");
    mkdirSync(out);
    const spy = plantOnFirstWrite(out, ["history.json", "factors.json"]);
    let r: RunResult;
    try {
      r = await runCli(
        [
          "learn",
          "--records",
          e.records,
          "--history",
          e.history,
          "--table",
          e.table,
          "--out-dir",
          out,
          ...CHAIN_FLAGS,
        ],
        { nowMs: LEARN_NOW, chain: new FakeChain() },
      );
    } finally {
      spy.restore();
    }
    assert.ok(spy.planted(), "the tool wrote into the output directory");
    assert.notEqual(r.code, 0, r.all);
    for (const n of ["history.json", "factors.json"])
      assert.equal(readFileSync(join(out, n), "utf8"), "planted\n", n);
  });
});
