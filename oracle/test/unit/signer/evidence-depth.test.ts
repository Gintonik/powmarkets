// docs/oracle.md §20.14.11 evidence for v4 markets (with §8 and §20.4 "Evidence"): the bundle gains `depth/` bodies
// named `<capture>_<name>` (the §20.14.2 file names: SNOTEL snotel.csv, JMA <YYYYMMDD_HH>.json, SWOB
// <YYYYMMDD>_<HH>.xml) and `anchors.csv` (anchor UTC and local, mm or reason, n_valid, readings used, pinning stamp,
// slots, fetch id, after_gap, revisions); `scripts/verify-evidence.ts` recomputes anchors with `resolveAnchor`, the
// days and the hash. Real round → ingest path; the bundle is checked byte for byte against the archive.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { observe } from "../../../src/settle.ts";
import { writeEvidence } from "../../../src/signer/evidence.ts";
import {
  AUTO_JMA,
  AUTO_SWOB,
  DAY,
  HOUR,
  burst,
  checkerRound,
  entry,
  freshChecker,
  isoMin,
  lookup,
  sec,
  steps,
  utc,
  v4Spec,
  type Checker,
  type Truth,
} from "../../helpers/depth-auto.ts";
import { ORACLE_ROOT } from "../../helpers/paths.ts";

const A = [0, 1, 2, 3].map((i) => utc(2026, 12, 9, 23) + i * DAY);
const WS = A[0]!;
const WE = A[3]!;
const WORKED: Truth = steps([
  [0, 82],
  [A[1]! - 3 * HOUR, 118],
  [A[2]! - 3 * HOUR, 112],
  [A[3]! - 3 * HOUR, 131],
]);
const MARKET = "EvDepth1111111111111111111111111111111111111";

function bundle(c: Checker, src = entry(AUTO_JMA), ws = WS, we = WE, threshold = 500): string {
  const r = observe(v4Spec(src, ws, we, threshold), lookup(c.pins), we + 6 * HOUR);
  const o = r.observation;
  return writeEvidence({
    stateDir: c.stateDir,
    market: MARKET,
    onchain: {
      market_id: "9",
      status: "Disputed",
      source_id: src.id,
      report_value_mm: o?.value_mm ?? null,
      report_observed_until: o === null ? null : o.observed_until.toString(),
      report_raw_data_hash: o?.raw_data_hash ?? null,
      dispute_deadline: "0",
    },
    rulesText: null,
    entry: src,
    backup: null,
    observation: o,
    verdict: "agree",
    archive: c.archive,
    pins: c.pins,
    sinceMs: ws - DAY,
    window: { start_s: sec(ws), end_s: sec(we) },
  });
}
const verify = (dir: string) =>
  spawnSync(process.execPath, [join(ORACLE_ROOT, "scripts", "verify-evidence.ts"), dir], {
    cwd: ORACLE_ROOT,
    encoding: "utf8",
    timeout: 60_000,
  });

describe("§20.14.11 evidence depth/ bodies and anchors.csv", () => {
  const c = freshChecker("evidence-depth");
  const rounds = A.map((a) => checkerRound(c, entry(AUTO_JMA), burst(a), { truth: WORKED }));
  const dir = bundle(c);
  it("depth/ holds every body of the pinning rounds as <capture stamp>_<file name>, byte for byte", () => {
    const names = readdirSync(join(dir, "depth")).sort();
    for (const r of rounds) {
      assert.ok(r.result.ok && r.result.depth !== undefined);
      const stamp = r.result.depth.stamp;
      assert.match(stamp, /^\d{8}T\d{6}Z$/);
      r.ids.forEach((id) => {
        const row = c.archive.getFetch(id)!;
        const block = /(\d{8}_\d{2})\.json$/.exec(row.url)![1]!;
        const name = `${stamp}_${block}.json`;
        assert.ok(names.includes(name), `${name} missing in ${names.join(" ")}`);
        assert.deepEqual(
          new Uint8Array(readFileSync(join(dir, "depth", name))),
          c.archive.readBody(row.body_sha256),
        );
      });
    }
  });
  it("anchors.csv: one row per anchor a_0 … a_N with UTC and local time, mm, n_valid, readings, stamp, fetch id", () => {
    const text = readFileSync(join(dir, "anchors.csv"), "utf8");
    const [head, ...rows] = text.trimEnd().split("\n");
    for (const k of ["n_valid", "after_gap"])
      assert.ok(head!.includes(k), `header lacks ${k}: ${head}`);
    assert.equal(rows.length, 4);
    const mms = [820, 1180, 1120, 1310];
    A.forEach((a, i) => {
      const row = rows[i]!;
      assert.ok(row.includes(isoMin(a)), `${isoMin(a)} in ${row}`);
      assert.ok(row.includes("08:00"), `local 08:00 in ${row}`);
      const cells = row.split(",");
      assert.ok(cells.includes(String(mms[i])), `${mms[i]} in ${row}`);
      assert.ok(cells.includes("5"), `n_valid 5 in ${row}`);
      const p = c.pins.getAnchor(AUTO_JMA, a)!;
      assert.ok(cells.includes(String(p.fetch_id)), `fetch id in ${row}`);
      const stamp = rounds[i]!.result.ok ? rounds[i]!.result.depth?.stamp : undefined;
      assert.ok(stamp !== undefined && row.includes(stamp), `pinning stamp in ${row}`);
    });
  });
  it("an anchor without a value shows a reason instead of mm", () => {
    const c2 = freshChecker("evidence-depth-hole");
    const hole: Truth = (t) => (Math.abs(t - A[2]!) <= 2 * HOUR ? null : WORKED(t));
    for (const a of A) checkerRound(c2, entry(AUTO_JMA), burst(a), { truth: hole });
    const d2 = bundle(c2);
    const rows = readFileSync(join(d2, "anchors.csv"), "utf8").trimEnd().split("\n").slice(1);
    const r2 = rows.find((r) => r.includes(isoMin(A[2]!)))!;
    assert.ok(!r2.split(",").includes("1120"));
    assert.match(r2, /few|none|no snapshot/i);
  });
  it("revisions are listed on their anchor's row", () => {
    const c3 = freshChecker("evidence-depth-rev");
    for (const a of A) checkerRound(c3, entry(AUTO_JMA), burst(a), { truth: WORKED });
    checkerRound(c3, entry(AUTO_JMA), burst(A[1]!, 2), { truth: () => 125 });
    const rows = readFileSync(join(bundle(c3), "anchors.csv"), "utf8")
      .trimEnd()
      .split("\n")
      .slice(1);
    assert.ok(rows.find((r) => r.includes(isoMin(A[1]!)))!.includes("1250"));
  });
});

describe("§20.14.11 scripts/verify-evidence.ts recomputes anchors, days and the hash", () => {
  it("an untouched JMA bundle: exit 0, no FAIL line", () => {
    const c = freshChecker("verify-depth");
    for (const a of A) checkerRound(c, entry(AUTO_JMA), burst(a), { truth: WORKED });
    const r = verify(bundle(c));
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.ok(!/^FAIL/m.test(r.stdout), r.stdout);
  });
  it("a SWOB bundle verifies too (hour files named <capture>_<YYYYMMDD>_<HH>.xml)", () => {
    const B = [0, 1].map((i) => utc(2026, 12, 10, 13) + i * DAY);
    const t: Truth = steps([
      [0, 30],
      [B[1]! - 3 * HOUR, 42.5],
    ]);
    const c = freshChecker("verify-depth-swob");
    for (const b of B) checkerRound(c, entry(AUTO_SWOB), burst(b), { truth: t });
    const d = bundle(c, entry(AUTO_SWOB), B[0], B[1], 100);
    assert.ok(
      readdirSync(join(d, "depth")).every((n) => /^\d{8}T\d{6}Z_\d{8}_\d{2}\.xml$/.test(n)),
    );
    const r = verify(d);
    assert.equal(r.status, 0, r.stdout + r.stderr);
  });
  it("one reading changed in a depth/ body: exit 1 with a FAIL line", () => {
    const c = freshChecker("verify-depth-tamper");
    for (const a of A) checkerRound(c, entry(AUTO_JMA), burst(a), { truth: WORKED });
    const d = bundle(c);
    // the 06 block of a_0's round holds 3 of its 5 readings, so +7 cm on each moves the lower median
    const name = readdirSync(join(d, "depth"))
      .sort()
      .find((n) => n.endsWith("_06.json"))!;
    const p = join(d, "depth", name);
    const text = readFileSync(p, "utf8");
    const changed = text.replace(
      /"snow":\[(\d+),0\]/g,
      (_m, v: string) => `"snow":[${String(Number(v) + 7)},0]`,
    );
    assert.notEqual(changed, text);
    writeFileSync(p, changed);
    const r = verify(d);
    assert.equal(r.status, 1, r.stdout);
    assert.match(r.stdout, /^FAIL/m);
  });
  it("series.txt edited (one day's start depth): exit 1", () => {
    const c = freshChecker("verify-depth-series");
    for (const a of A) checkerRound(c, entry(AUTO_JMA), burst(a), { truth: WORKED });
    const d = bundle(c);
    const p = join(d, "series.txt");
    writeFileSync(p, readFileSync(p, "utf8").replace(",820,1180", ",821,1180"));
    const r = verify(d);
    assert.equal(r.status, 1, r.stdout);
  });
});

// Review 2026-12-03: verify-evidence reports every problem as a FAIL line and exit 1, never a crash with a stack trace.
describe("review: verify-evidence prints FAIL (no stack trace) for broken bundles", () => {
  const fresh = (label: string): string => {
    const c = freshChecker(label);
    for (const a of A) checkerRound(c, entry(AUTO_JMA), burst(a), { truth: WORKED });
    return bundle(c);
  };
  const failsCleanly = (d: string): string => {
    const r = verify(d);
    const all = `${r.stdout}${r.stderr}`;
    assert.equal(r.status, 1, all);
    assert.match(r.stdout, /^FAIL /m, all);
    assert.doesNotMatch(all, /^\s+at .+\(.*:\d+:\d+\)$/m, `a stack trace:\n${all}`);
    assert.doesNotMatch(
      all,
      /^(TypeError|SyntaxError|RangeError|ReferenceError|Error)\b/m,
      `an uncaught error:\n${all}`,
    );
    return r.stdout;
  };
  it("a reader error in a depth/ body (broken JSON)", () => {
    const d = fresh("verify-reader");
    const name = readdirSync(join(d, "depth")).sort()[0]!;
    writeFileSync(join(d, "depth", name), "{broken");
    failsCleanly(d);
  });
  it("onchain.json without the report fields", () => {
    const d = fresh("verify-onchain");
    const o = JSON.parse(readFileSync(join(d, "onchain.json"), "utf8")) as Record<string, unknown>;
    delete o["report_value_mm"];
    delete o["report_raw_data_hash"];
    writeFileSync(join(d, "onchain.json"), JSON.stringify(o, null, 2));
    failsCleanly(d);
  });
  it("series header source_id differs from source.json's entry", () => {
    const d = fresh("verify-header");
    const j = JSON.parse(readFileSync(join(d, "source.json"), "utf8")) as {
      entry: Record<string, unknown>;
    };
    j.entry["id"] = 999;
    writeFileSync(join(d, "source.json"), JSON.stringify(j, null, 2));
    failsCleanly(d);
  });
  it("anchors.csv disagrees with the recomputed anchors (one mm edited)", () => {
    const d = fresh("verify-anchors");
    const p = join(d, "anchors.csv");
    const t = readFileSync(p, "utf8");
    const edited = t.replace(",1180,", ",1181,");
    assert.notEqual(edited, t, "fixture: anchors.csv holds 1180");
    writeFileSync(p, edited);
    failsCleanly(d);
  });
});
