// docs/pricing.md §11.14 A16 regression tests: the refined gap rule (a missing anchor in the last 3
// mornings blocks; 4–14 mornings back only warns, still OPEN), `small` for 1-day windows, the new
// create-check.ts (`checkPricingForCreate`) for `create-market --pricing`, and the static import closure of
// create-check.ts under the admin rules (oracle/test/unit/admin/static.test.ts). create-check.ts is loaded
// at call time. Pricing files come from the tool's `price`; expected values from the spec and the helpers.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { ORACLE_ROOT, REPO_ROOT } from "../../helpers/paths.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";
import {
  H,
  TOOL_DIR,
  alyeska,
  assertPricing,
  defaultDet,
  detSeries,
  isAscii,
  jsonText,
  makeEnv,
  lineFromFile,
  pricingFile,
  refFairOfFile,
  refPricing,
  runPrice,
  sha256hex,
  wsMs,
  weMs,
  type Env,
  type PricingFile,
  type Scenario,
} from "../../helpers/pricing.ts";

// ---------------------------------------------------------------- A16.1 gap rule

/** 08:00 AKST anchor `k` mornings back from the newest (2026-11-30) at ALYESKA_NOW. */
const anchorAt = (k: number) => Date.UTC(2026, 10, 30, 17) - k * 24 * H;
/** Default SNOTEL values, with every reading around the given anchors missing (→ `few`). */
const missingAt =
  (...ks: number[]) =>
  (at: number): string =>
    ks.some((k) => Math.abs(at - anchorAt(k)) <= 2 * H)
      ? ""
      : String(30 + (Math.floor(at / H) % 3));

async function priced(sc: Scenario) {
  const e = makeEnv();
  const ref = await refPricing(sc, e.tableBytes);
  const r = await runPrice(e, sc);
  assert.equal(r.code, ref.exit, r.all);
  const j = pricingFile(e).json;
  assertPricing(j, ref.file);
  return { r, j, ref };
}

describe("A16.1: gap rule", () => {
  for (const k of [0, 1, 2])
    it(`a gap ${k + 1} morning(s) back (in the last 3) blocks: station_gap, DO NOT OPEN`, async () => {
      const { r, j } = await priced(alyeska({ snotel: missingAt(k) }));
      assert.equal(r.code, 3);
      assert.deepEqual(
        j.blocks.map((b) => b.code),
        ["station_gap"],
      );
      assert.equal(j.decision, "do_not_open");
      assert.ok(!j.warnings.some((w) => w.startsWith("station_gap_old")));
    });
  // §11.14 A16.1 changes earlier behaviour: these gaps blocked before
  for (const ks of [[3], [7], [13], [3, 8, 13]])
    it(`gaps only ${ks.map((k) => k + 1).join(", ")} mornings back → warning station_gap_old, still OPEN`, async () => {
      const { r, j } = await priced(alyeska({ snotel: missingAt(...ks) }));
      assert.equal(r.code, 0, r.all);
      assert.equal(j.decision, "open");
      assert.deepEqual(j.blocks, []);
      const w = j.warnings.filter((x) => x.startsWith("station_gap_old: "));
      assert.equal(w.length, 1, JSON.stringify(j.warnings));
      assert.ok(
        w[0]!.startsWith(`station_gap_old: ${ks.length} of the 4-14 day mornings had no depth (`),
        w[0],
      );
      for (const k of ks)
        assert.ok(w[0]!.includes(new Date(anchorAt(k)).toISOString().slice(0, 10)), w[0]);
      assert.ok(isAscii(w[0]!) && w[0]!.length <= 200, w[0]);
      assert.ok(r.out[0] === "OPEN", r.out[0]);
    });
  it("a gap in the last 3 and an older one: one block (station_gap) and one warning", async () => {
    const { j } = await priced(alyeska({ snotel: missingAt(1, 9) }));
    assert.deepEqual(
      j.blocks.map((b) => b.code),
      ["station_gap"],
    );
    assert.equal(j.warnings.filter((x) => x.startsWith("station_gap_old: 1 of ")).length, 1);
  });
  it("the warning stays ASCII and ≤ 200 characters with all 11 older mornings missing", async () => {
    const { j } = await priced(alyeska({ snotel: missingAt(3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13) }));
    const w = j.warnings.find((x) => x.startsWith("station_gap_old: 11 of the 4-14 day mornings"));
    assert.ok(w !== undefined, JSON.stringify(j.warnings));
    assert.ok(isAscii(w) && w.length <= 200, w);
    assert.equal(j.decision, "open");
  });
  it("a 1-day window under 10 cm is blocked `small`", async () => {
    const s = (cm: number) => detSeries(cm, 1, -3);
    const { r, j } = await priced(
      alyeska({
        wsLocal: "2026-12-02 08:00",
        weLocal: "2026-12-03 08:00",
        det: {
          ecmwf_ifs025: s(0.41),
          gfs_seamless: s(0.41),
          icon_seamless: s(0.41),
          gem_seamless: s(0.41),
        },
      }), // 24 × 0.41 cm = 98.4 mm
    );
    assert.equal(r.code, 3);
    assert.equal(j.window.n_days, 1);
    // §11.14 A25.3: on the mean P (all four models equal) its fair line is 5 in (114 mm): only `small` blocks
    assert.deepEqual(
      j.blocks.map((b) => b.code),
      ["small"],
    );
    assert.deepEqual(j.blocks[0], { code: "small", text: "forecast 9.8 cm is under 10 cm" });
  });
});

// ---------------------------------------------------------------- A16.3 create-check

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
const createCheck = async (): Promise<
  (inp: Inp, want: Want) => CheckResult | Promise<CheckResult>
> =>
  (
    (await import("../../../tools/opening-odds/create-check.ts")) as {
      checkPricingForCreate: (inp: Inp, want: Want) => CheckResult | Promise<CheckResult>;
    }
  ).checkPricingForCreate;

interface Genuine {
  e: Env;
  sc: Scenario;
  path: string;
  text: string;
  file: PricingFile;
  inp: Inp;
  want: Want;
}
/**
 * A genuine OPEN Alyeska pricing (tool `price`, --line-cm 20) and the matching create inputs: since §11.14
 * A20.5 the fair line at 5000 bps (the fair line from the reference, not from the file's tags).
 */
async function genuine(
  sc: Scenario = alyeska(),
  edit?: (p: PricingFile) => void,
): Promise<Genuine> {
  const e = makeEnv();
  const r = await runPrice(e, sc, ["--line-cm", "20"]);
  assert.ok(r.code === 0 || r.code === 3, r.all);
  const p = pricingFile(e);
  if (edit !== undefined) {
    edit(p.json);
    writeFileSync(p.path, jsonText(p.json));
  }
  const text = readFileSync(p.path, "utf8");
  const fair = refFairOfFile(p.json).fair_mm;
  return {
    e,
    sc,
    path: p.path,
    text,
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
async function check(inp: Inp, want: Want): Promise<CheckResult> {
  const f = await createCheck();
  return await f(inp, want);
}
function notOk(res: CheckResult, what: string): void {
  if (res.ok) assert.fail(`${what}: ${JSON.stringify(res).slice(0, 300)}`);
  assert.equal(typeof res.reason, "string");
  assert.ok(res.reason.length > 0 && res.reason.length <= 200, res.reason);
  assert.ok(isAscii(res.reason), res.reason);
}
const warmDet = {
  ecmwf_ifs025: detSeries(0.5, 1, 1),
  gfs_seamless: detSeries(0.5, 1, 1),
  icon_seamless: detSeries(0.5, 1, 1),
  gem_seamless: detSeries(0.5, 1, 1),
};

describe("A16.3: checkPricingForCreate", () => {
  it("a genuine OPEN file passes and returns the block with the six fields", async () => {
    const g = await genuine();
    assert.equal(g.file.decision, "open");
    const res = await check(g.inp, g.want);
    if (!res.ok) assert.fail(JSON.stringify(res));
    assert.equal(res.pricingSha256, sha256hex(g.text));
    const b = res.block;
    assert.equal(b["kind"], "pow.opening-odds-attach/1");
    assert.equal(b["pricing_sha256"], sha256hex(g.text));
    assert.equal(b["table_sha256"], g.file.table.sha256);
    assert.equal(typeof b["run_utc"], "string");
    assert.ok(String(b["run_utc"]).startsWith(g.file.run_at.slice(0, 16)), String(b["run_utc"]));
    assert.equal(b["line_mm"], g.want.thresholdMm);
    assert.equal(b["opening_p_bps"], 5000);
    assert.equal(b["opening_rule"], "fair_50"); // §11.14 A20.5
    assert.equal(b["decision"], "open");
    assert.equal((b["at_threshold"] as { line_mm: number }).line_mm, g.want.thresholdMm);
    assert.equal(b["F_mm"], g.file.forecast.F_mm);
  });
  it("now − run_at = 24 h exactly passes; run_at = now passes", async () => {
    const g = await genuine();
    const runAt = Date.parse(g.file.run_at);
    assert.equal((await check(g.inp, { ...g.want, nowMs: runAt + 24 * H })).ok, true);
    assert.equal((await check(g.inp, { ...g.want, nowMs: runAt })).ok, true);
  });
  it("wrong source, window start or end → ok: false", async () => {
    const g = await genuine();
    notOk(await check(g.inp, { ...g.want, sourceId: 411 }), "source");
    notOk(await check(g.inp, { ...g.want, windowStart: g.want.windowStart + 86_400 }), "start");
    notOk(await check(g.inp, { ...g.want, windowEnd: g.want.windowEnd + 86_400 }), "end");
  });
  // §11.14 A20.5 replaces "threshold in requested_mm": only the fair or a fair-up line can open
  it("a threshold that is not the fair line or a fair-up line (even a priced requested/nearest_50/point line) → ok: false", async () => {
    const g = await genuine();
    notOk(await check(g.inp, { ...g.want, thresholdMm: 250 }), "250");
    const f = refFairOfFile(g.file);
    const others = g.file.lines.filter(
      (l) => l.line_mm !== f.fair_mm && !f.fair_up_mm.includes(l.line_mm),
    );
    assert.ok(others.length > 0, "helper: a line that is not fair or fair-up");
    for (const other of others) {
      notOk(
        await check(g.inp, {
          ...g.want,
          thresholdMm: other.line_mm,
          openingPBps: other.opening_bps,
        }),
        `line ${other.line_mm}`,
      );
      notOk(
        await check(g.inp, { ...g.want, thresholdMm: other.line_mm, openingPBps: 5000 }),
        `line ${other.line_mm} at 5000`,
      );
    }
  });
  it("opening ≠ the line's opening (5000 at the fair line, A20.5) ±1, or the model value → ok: false", async () => {
    // §11.14 A25 (fixture change): the default Alyeska mean P at its fair line is exactly 5000, so the model-value
    // case uses a wetter GFS (0.75 cm/h, 0 °C): fair line 215 mm with a mean P of 5333
    const det = defaultDet();
    det.gfs_seamless = detSeries(0.75, 1, 0);
    const g = await genuine(alyeska({ det }));
    assert.equal(g.file.decision, "open", "fixture");
    const model = lineFromFile(g.file, g.want.thresholdMm).opening_bps;
    assert.notEqual(model, 5000, "fixture: the model value at the fair line is not 5000");
    notOk(await check(g.inp, { ...g.want, openingPBps: model }), "model value at the fair line");
    notOk(await check(g.inp, { ...g.want, openingPBps: g.want.openingPBps + 1 }), "+1");
    notOk(await check(g.inp, { ...g.want, openingPBps: g.want.openingPBps - 1 }), "-1");
  });
  it("decision DO NOT OPEN → ok: false", async () => {
    const g = await genuine(alyeska({ det: warmDet }));
    assert.equal(g.file.decision, "do_not_open");
    notOk(await check(g.inp, g.want), "do_not_open");
  });
  it("stale (now − run_at > 24 h) or future run_at → ok: false", async () => {
    const g = await genuine();
    const runAt = Date.parse(g.file.run_at);
    notOk(await check(g.inp, { ...g.want, nowMs: runAt + 24 * H + 1000 }), "stale");
    notOk(await check(g.inp, { ...g.want, nowMs: runAt - 1000 }), "future");
  });
  const edits: [string, (p: PricingFile) => void][] = [
    [
      "blocks emptied on a warm file",
      (p) => {
        p.blocks = [];
        p.decision = "open";
      },
    ],
    ["an edited log_f", (p) => (p.factor.log_f += 0.01)],
    ["an edited line why", (p) => (p.lines[0]!.why = ["requested"])],
    ["an edited station name", (p) => (p.station.name = "elsewhere")],
    ["requested_mm removed", (p) => delete (p as Partial<PricingFile>).requested_mm],
    ["an edited anchor", (p) => (p.station_check.anchors[0]!.mm = 1)],
  ];
  for (const [what, edit] of edits)
    it(`an edited file (${what}) → ok: false`, async () => {
      const sc = what.startsWith("blocks") ? alyeska({ det: warmDet }) : alyeska();
      const g = await genuine(sc, edit);
      notOk(await check(g.inp, g.want), what);
    });
  it("a missing raw body or a table not given → ok: false", async () => {
    const g = await genuine();
    const raw = join(g.e.records, "pricing", "raw", g.file.responses[0]!.sha256);
    writeFileSync(raw, "changed");
    notOk(await check(g.inp, g.want), "raw body");
    const h = await genuine();
    notOk(await check({ ...h.inp, tablePaths: [join(h.e.dir, "nope.json")] }, h.want), "table");
  });
  it("a pricing file outside <records>/pricing → ok: false", async () => {
    const g = await genuine();
    const outside = join(g.e.records, "copy.json");
    writeFileSync(outside, g.text);
    notOk(await check({ ...g.inp, pricingPath: outside }, g.want), "outside");
  });
  it("never throws on garbage input", async () => {
    const g = await genuine();
    const garbage: [unknown, unknown][] = [
      [{}, {}],
      [null, null],
      [{ pricingPath: 42, recordsDir: [] }, g.want],
      [{ ...g.inp, pricingPath: join(g.e.dir, "missing.json") }, g.want],
      [{ ...g.inp, pricingPath: g.e.records }, g.want],
      [{ ...g.inp, recordsDir: "/nonexistent-dir" }, g.want],
      [g.inp, { ...g.want, nowMs: Number.NaN }],
      [g.inp, { ...g.want, thresholdMm: "200" }],
      [g.inp, { ...g.want, windowStart: -1 }],
      [g.inp, { ...g.want, openingPBps: 1e300 }],
    ];
    const f = await createCheck();
    for (const [inp, want] of garbage) {
      let res: CheckResult;
      try {
        res = await f(inp as Inp, want as Want);
      } catch (err) {
        assert.fail(`threw on ${JSON.stringify([inp, want]).slice(0, 200)}: ${String(err)}`);
      }
      notOk(res, JSON.stringify([inp, want]).slice(0, 120));
    }
    writeFileSync(g.path, "{ not json");
    notOk(await f(g.inp, g.want), "garbage file");
  });
});

// ---------------------------------------------------------------- A16.3 static closure

/** Source text without comments (block and line), strings kept (as admin/static.test.ts). */
const code = (path: string): string =>
  readFileSync(path, "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1");
/** Import specifiers (as admin/static.test.ts). */
function imports(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/(?:import|export)\s[^;]*?from\s*["']([^"']+)["']/g))
    out.push(m[1]!);
  for (const m of text.matchAll(/import\s*["']([^"']+)["']/g)) out.push(m[1]!);
  for (const m of text.matchAll(/import\s*\(\s*["']([^"']+)["']\s*\)/g)) out.push(m[1]!);
  return out;
}
const under = (p: string, root: string) => p === root || p.startsWith(root + sep);
/** Every violation of the admin import rules in the transitive closure of `entry`. */
export function closureViolations(entry: string): string[] {
  const bad: string[] = [];
  const seen = new Set<string>();
  const queue = [entry];
  const services = join(REPO_ROOT, "services");
  while (queue.length > 0) {
    const f = queue.shift()!;
    if (seen.has(f)) continue;
    seen.add(f);
    const where = relative(REPO_ROOT, f);
    const t = code(f);
    if (/(^|[^.\w])fetch\s*\(/.test(t)) bad.push(`${where} calls fetch(`);
    if (/globalThis\s*\.\s*fetch\s*\(/.test(t)) bad.push(`${where} calls globalThis.fetch(`);
    for (const spec of imports(t)) {
      const w = `${where} imports ${spec}`;
      if (/(^|\/)(fetch|archive|adapter|snapshot|snapshots|pins|settle)(\.ts)?$/.test(spec))
        bad.push(w);
      if (/\/parsers?\//.test(spec)) bad.push(w);
      if (/(^|\/)(signer|keyd|inbox|keys)(\/|$)|(^|\/)keys?\.ts$/.test(spec)) bad.push(w);
      if (/^(node:)?(http|https|net|tls|dgram|http2)$/.test(spec)) bad.push(w);
      if (/^(undici|node-fetch|axios|got)$/.test(spec)) bad.push(w);
      if (/^@solana\//.test(spec)) bad.push(w);
      if (/display(\.ts)?$/.test(spec)) bad.push(w);
      if (!spec.startsWith(".")) continue;
      const target = resolve(dirname(f), spec);
      if (under(target, services)) bad.push(`${w} (services/**)`);
      else if (under(target, join(ORACLE_ROOT, "src", "admin")))
        bad.push(`${w} (oracle/src/admin)`);
      else if (!existsSync(target)) bad.push(`${w} (missing)`);
      else queue.push(target);
    }
  }
  return bad;
}

describe("A16.3: the import closure of create-check.ts obeys the admin static rules", () => {
  it("helper self-check: the closure checker flags planted violations two hops away", () => {
    const d = makeTmpDir("a16-closure");
    const w = (n: string, t: string) => {
      writeFileSync(join(d, n), t);
    };
    const nl = String.fromCharCode(10);
    const lines = (...ls: string[]) => ls.join(nl) + nl;
    w("entry.ts", lines('import { a } from "./mid.ts";', "export const x = a;"));
    w(
      "mid.ts",
      lines(
        'import { b } from "./fetch.ts";',
        'import { Connection } from "@solana/web3.js";',
        'import got from "got";',
        "export const a = b;",
        'const r = await fetch("https://x");',
      ),
    );
    w("fetch.ts", lines("export const b = 1;", "// fetch( in a comment is ignored"));
    const v = closureViolations(join(d, "entry.ts")).join(nl);
    for (const want of [
      "imports ./fetch.ts",
      "imports @solana/web3.js",
      "imports got",
      "mid.ts calls fetch(",
    ])
      assert.ok(v.includes(want), `${want} not flagged: ${v}`);
    assert.ok(!v.includes("fetch.ts calls fetch("), v);
    assert.deepEqual(closureViolations(join(d, "fetch.ts")), []);
  });
  it("create-check.ts exists and its transitive closure is network-free and keyless", () => {
    const entry = join(TOOL_DIR, "create-check.ts");
    assert.ok(existsSync(entry), "tools/opening-odds/create-check.ts is missing");
    assert.deepEqual(closureViolations(entry), []);
  });
});
