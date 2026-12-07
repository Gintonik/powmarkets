// Review / audit regressions for automatic DEPTH_GAIN (docs/oracle.md §20.11 rounds, §20.14.2, §20.14.3 R13), each run
// through the checker path AND, where a hand path exists, `depth-anchors` on the same bodies:
//  - a SNOTEL CSV with the same hour twice (different values) is a refused round: no snapshot, no anchor pin;
//  - valid rows up to a − 1 h, then blank rows to a + 2 h: no pin;
//  - a partial round (fewer rows than the slot's requests) and a re-run of the same slot after a crash never form a
//    snapshot (a round with a missing body or the same hour twice is dropped whole, never used partially).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parserFor } from "../../../src/adapter.ts";
import { runDepthAnchors } from "../../../src/admin/depth-anchors.ts";
import { captureStampOf } from "../../../src/depth-snapshots.ts";
import type { SourceEntry } from "../../../src/sources.ts";
import { runTool } from "../../helpers/admin.ts";
import {
  AUTO_JMA,
  AUTO_SNOTEL,
  HOUR,
  REAL_SNOTEL,
  burst,
  checkerRound,
  entry,
  freshChecker,
  loadAuto,
  respond,
  roundUrls,
  sha,
  snotelBody,
  steps,
  utc,
  type Checker,
  type Truth,
} from "../../helpers/depth-auto.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";

const PATHS = loadAuto().paths;
const A = utc(2026, 12, 10, 17); // 08:00 AKST
const AKST = (t: number): string =>
  new Date(t - 9 * HOUR).toISOString().slice(0, 16).replace("T", " ");

/** depth-anchors on the manual twin 410 with one SNOTEL body as evidence: the lower median at A, or null. */
async function handAnchor(
  body: string,
  capture: number,
): Promise<{ code: number; mm: number | null; out: string }> {
  const d = makeTmpDir("review-depth-ev");
  mkdirSync(d, { recursive: true });
  const p = join(d, `${captureStampOf(capture)}_snotel.csv`);
  writeFileSync(p, body);
  const r = await runTool(
    runDepthAnchors as never,
    ["--sources", PATHS.sources, "--source", String(REAL_SNOTEL), "--evidence", p, "--at", AKST(A)],
    { chain: null, isTTY: false },
  );
  const m = /lower median: (\d+) mm/.exec(r.all);
  return { code: r.code, mm: m === null ? null : Number(m[1]), out: r.all };
}
function snotelRound(c: Checker, body: string, slot: number) {
  const src = entry(AUTO_SNOTEL);
  return checkerRound(c, src, slot, {
    web: (u, at) => {
      const b = new Uint8Array(Buffer.from(body, "utf8"));
      return {
        url: u,
        final_url: u,
        status: 200,
        headers: { "content-type": "text/plain" },
        body: b,
        body_sha256: sha(b),
        fetched_at_ms: at,
      };
    },
  });
}

describe("review: a SNOTEL CSV with the same hour twice (different values)", () => {
  const good = snotelBody(() => 30, burst(A) + 5_000);
  const hour = `${AKST(A)},30`;
  assert.ok(good.includes(`\n${hour}\n`), "fixture: the anchor hour is a row");
  const twice = good.replace(`\n${hour}\n`, `\n${hour}\n${AKST(A)},45\n`);
  it("checker: the round is refused (ok:false), no snapshot, no anchor pin", () => {
    const c = freshChecker("review-dup");
    const r = snotelRound(c, twice, burst(A));
    assert.equal(r.result.ok, false, JSON.stringify(r.result));
    assert.equal(c.pins.listAnchors(AUTO_SNOTEL).length, 0);
  });
  it("depth-anchors: no value from that body (refused or no lower median)", async () => {
    const h = await handAnchor(twice, burst(A) + 5_000);
    assert.ok(h.code === 2 || h.mm === null, h.out);
    assert.notEqual(h.mm, 30 * 25);
  });
  it("control: the same body without the duplicate pins 762 on both sides", async () => {
    const c = freshChecker("review-dup-ctl");
    snotelRound(c, good, burst(A));
    assert.equal(c.pins.getAnchor(AUTO_SNOTEL, A)?.mm, 762);
    assert.equal((await handAnchor(good, burst(A) + 5_000)).mm, 762);
  });
});

describe("review: valid rows up to a − 1 h, blank rows to a + 2 h", () => {
  const t: Truth = (x) => (x <= A - HOUR ? 30 : x <= A + 2 * HOUR ? null : undefined);
  const body = snotelBody(t, burst(A) + 5_000);
  it("checker: no anchor pin", () => {
    const c = freshChecker("review-blank");
    snotelRound(c, body, burst(A));
    assert.equal(c.pins.getAnchor(AUTO_SNOTEL, A), undefined);
  });
  it("depth-anchors: no lower median", async () => {
    const h = await handAnchor(body, burst(A) + 5_000);
    assert.equal(h.mm, null, h.out);
  });
  it("a later round with the hours filled in pins (first qualifying snapshot that yields a depth)", () => {
    const c = freshChecker("review-blank-later");
    snotelRound(c, body, burst(A));
    snotelRound(
      c,
      snotelBody(() => 30, burst(A, 2) + 5_000),
      burst(A, 2),
    );
    assert.equal(c.pins.getAnchor(AUTO_SNOTEL, A)?.mm, 762);
  });
});

describe("review: partial rounds and a re-run of the same slot never form a snapshot", () => {
  const J = utc(2026, 12, 9, 23); // 08:00 JST
  const JMA = (): SourceEntry => entry(AUTO_JMA);
  const truth = steps([[0, 50]]);
  /** Archive rows for `urls` of a slot (with or without a stored parse), never ingested: a crash. */
  function crashed(
    c: Checker,
    slot: number,
    urls: string[],
    withParse: boolean,
    lag = 5_000,
    tr: Truth = truth,
  ): number[] {
    const src = JMA();
    const raws = urls.map((u, i) => respond(src, tr, u, slot + lag + i * 1000));
    const ids = raws.map((r) =>
      c.archive.recordFetch({ source_id: src.id, response: r, slot_ms: slot, clock_ok: true }),
    );
    if (withParse) c.archive.setParse(ids[0]!, parserFor(src)!.parse(src, raws), null);
    return ids;
  }
  it("a partial round (2 of 3 JMA blocks archived, the 2 that hold the anchor): re-ingest makes no pin", () => {
    const c = freshChecker("review-partial");
    const urls = roundUrls(JMA(), burst(J));
    crashed(c, burst(J), urls.slice(1), false); // 06 and 09 blocks only: enough readings, but not the whole round
    const out = c.pins.reingestDepth(JMA(), c.archive);
    assert.equal(c.pins.getAnchor(AUTO_JMA, J), undefined, JSON.stringify(out));
  });
  it("a crashed partial attempt plus a full re-run of the same slot, neither ingested: no snapshot mixes them", () => {
    const c = freshChecker("review-rerun");
    const urls = roundUrls(JMA(), burst(J));
    crashed(c, burst(J), urls.slice(1), false, 5_000, () => 52); // the crashed attempt saw other values
    const rerun = crashed(c, burst(J), urls, false, 60_000); // the re-run of the slot: every block again
    c.pins.reingestDepth(JMA(), c.archive);
    const p = c.pins.getAnchor(AUTO_JMA, J);
    // the re-run is its own complete round: it pins, from its own bodies only
    assert.ok(p !== undefined, "the complete re-run pins");
    assert.equal(p.fetch_id, rerun[0]);
    const rerunBodies = new Set(rerun.map((id) => c.archive.getFetch(id)!.body_sha256));
    assert.ok(
      p.bodies.every((b) => rerunBodies.has(b)),
      "no body of the crashed partial attempt",
    );
    assert.equal(p.mm, 500);
  });
  it("a crash part-way through archiving (a prefix of the round) plus a full re-run: the re-run pins alone", () => {
    const c = freshChecker("review-rerun-prefix");
    const urls = roundUrls(JMA(), burst(J));
    const partial = crashed(c, burst(J), urls.slice(0, 2), false, 5_000, () => 52); // runSlot archives in order
    const rerun = crashed(c, burst(J), urls, false, 60_000);
    const out = c.pins.reingestDepth(JMA(), c.archive);
    const p = c.pins.getAnchor(AUTO_JMA, J);
    assert.ok(p !== undefined, JSON.stringify(out));
    assert.equal(p.fetch_id, rerun[0]);
    assert.ok(!partial.includes(p.fetch_id));
    assert.equal(p.bodies.length, 3);
    assert.equal(p.mm, 500);
    assert.ok(
      out.skipped.some((x) => x.why === "partial round"),
      JSON.stringify(out),
    );
  });
  it("the re-run ingested normally after a crashed partial attempt pins from the re-run only", () => {
    const c = freshChecker("review-rerun-live");
    const urls = roundUrls(JMA(), burst(J));
    const partial = crashed(c, burst(J), urls.slice(1), false);
    const r = checkerRound(c, JMA(), burst(J), { truth, lagMs: 60_000 });
    c.pins.reingestDepth(JMA(), c.archive);
    const p = c.pins.getAnchor(AUTO_JMA, J);
    assert.equal(p?.fetch_id, r.ids[0]);
    assert.ok(!partial.includes(p!.fetch_id));
    assert.equal(p!.bodies.length, 3);
  });
});
