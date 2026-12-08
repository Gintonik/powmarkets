// docs/oracle.md §20.22 round 6 (2026-12-07) through the REAL checker service (mf-service-rig): an unwritable attempt log
// ingests only when the slot already has an attempt on file, so the live round, the re-ingest and the evidence bundle
// agree (a checker never publishes a pin its evidence cannot back); a slot whose clock mark cannot be written raises
// an alert and a gap. THROWAWAY data; no network.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { writeEvidence } from "../../../src/signer/evidence.ts";
import { freshChecker } from "../../helpers/depth-auto.ts";
import { HOUR, MF_AUTO_ID, mfBody, rawResponse, utc } from "../../helpers/meteofrance-obs.ts";
import { mfRig, mfSource, sec, type Answer } from "../../helpers/mf-service-rig.ts";
import { parserFor } from "../../../src/adapter.ts";
import { installOfflineFetch } from "../../helpers/readers.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

const A0 = utc(2026, 12, 10, 7);
const WS = A0;
const WE = utc(2026, 12, 12, 7);
const S11 = utc(2026, 12, 10, 10);
const S13 = utc(2026, 12, 10, 12);
const H = (k: number) => A0 + k * HOUR;
const M = (h: number): string => ["0.80", "0.82", "0.84", "0.86", "0.88"][(h - H(-2)) / HOUR]!;
const reading = (h: number): Answer => ({ kind: "reading", m: M(h) });
const src = mfSource();
const URLS_AT = (slot: number): string[] =>
  parserFor(src)!
    .requests(src, "", "", slot)
    .map((q) => q.url);
type Checker = ReturnType<typeof freshChecker>;
const pin = (c: Checker) => c.pins.getAnchor(MF_AUTO_ID, A0);
const alerts = (r: { logs: { msg: string; fields?: Record<string, unknown> }[] }, kind: string) =>
  r.logs.filter((l) => l.msg === "alert" && String(l.fields?.["kind"]) === kind);

/** The first `held` readings (hours -2, -1, 0) archived as the 11:00 round (the rest of the day's hours are asked at 13:00). */
function seed(c: Checker, held: number): void {
  for (const k of [-2, -1, 0].slice(0, held))
    c.archive.recordFetch({
      source_id: MF_AUTO_ID,
      response: rawResponse(
        mfBody(H(k), { sss: M(H(k)) }),
        URLS_AT(S11)[k + 2]!,
        S11 + 2000 + k * 10,
      ),
      slot_ms: S11,
      clock_ok: true,
    });
}

/** The 13:00 round from two held readings; `throwOn` makes that attempt (1-based) throw. */
async function final13(name: string, throwOn: number | null, held = 2) {
  const c = freshChecker(name);
  seed(c, held);
  const orig = c.archive.tryAttempt.bind(c.archive);
  let n = 0;
  (c.archive as { tryAttempt: unknown }).tryAttempt = (...a: Parameters<typeof orig>) => {
    n += 1;
    if (n === throwOn) throw new Error("disk full");
    return orig(...a);
  };
  const r = mfRig({
    checker: c,
    start: utc(2026, 12, 10, 11, 58),
    sources: [src],
    window: { ws: WS, we: WE },
    random: () => 0,
    answer: reading,
  });
  await r.runTo(utc(2026, 12, 10, 12, 10));
  return { c, r };
}
const evidenceDepth = (c: Checker): string => {
  const dir = writeEvidence({
    stateDir: c.stateDir,
    market: "Ev6Unwritable111111111111111111111111111111",
    onchain: { market_id: "9", status: "Disputed", source_id: src.id },
    rulesText: null,
    entry: src,
    backup: null,
    observation: null,
    verdict: "no data",
    archive: c.archive,
    pins: c.pins,
    sinceMs: WS - 86_400_000,
    window: { start_s: sec(WS), end_s: sec(WE) },
  });
  return join(dir, "depth");
};
describe("round 6 (2): an unwritable attempt log ingests only when the slot has an attempt on file", () => {
  it("(a) the FIRST attempt of the 13:00 slot throws with readings held from 11:00: no pin, an unwritable gap, the alert, no fetch_failed gap", async () => {
    const { c, r } = await final13("mf6-first", 1, 3);
    assert.equal(r.calls.length, 0);
    assert.equal(pin(c), undefined, "a pin without an attempt on file for its slot");
    assert.ok(alerts(r, "archive_unwritable").length >= 1);
    const gaps = c.archive.gaps(MF_AUTO_ID);
    assert.ok(
      gaps.some((g) => g.reason === "unwritable" && g.to_ms === S13),
      JSON.stringify(gaps),
    );
    assert.deepEqual(
      gaps.filter((g) => g.reason === "fetch_failed"),
      [],
    );
    assert.equal(alerts(r, "source_down").length, 0);
  });
  it("(b) the throw comes on a LATER call (the third): the round is ingested, it pins, and the evidence bundle holds a snapshot of that slot and capture", async () => {
    const { c, r } = await final13("mf6-third", 3);
    assert.equal(r.calls.length, 2, "calls before the throw");
    assert.ok(alerts(r, "archive_unwritable").length >= 1);
    const p = pin(c);
    assert.ok(p !== undefined, "no pin from the held readings and the two new ones");
    assert.equal(p.slot_ms, S13);
    assert.ok(
      c.archive.hasAttempt(MF_AUTO_ID, S13),
      "the earlier attempts of the slot are on file",
    );
    const dir = evidenceDepth(c);
    const stamp = `${new Date(p.capture_ms).toISOString().slice(0, 19).replace(/[-:]/g, "")}Z`;
    const files = existsSync(dir) ? readdirSync(dir) : [];
    assert.ok(
      files.some((f) => f.startsWith(stamp)),
      `no evidence snapshot at the pin's capture ${stamp}: ${files.join()}`,
    );
    assert.ok(
      c.archive.gaps(MF_AUTO_ID).some((g) => g.reason === "unwritable" && g.to_ms === S13),
      "the best-effort gap is written after the ingest",
    );
  });
  it("(c) against a healthy twin the failed checker never pins a different value", async () => {
    const bad = await final13("mf6-twin-bad", 3);
    const good = await final13("mf6-twin-good", null);
    const pb = pin(bad.c);
    const pg = pin(good.c);
    assert.ok(pg !== undefined, "the healthy twin did not pin (the test's premise)");
    if (pb !== undefined) {
      // fewer readings may move a median, but every reading it used is the one the healthy twin used at that hour
      assert.equal(pb.slot_ms, pg.slot_ms);
      assert.ok(pb.used.length >= 3);
      for (const [at, mm] of pb.used) {
        const twin: [number, number] | undefined = pg.used.find(([t]) => t === at);
        assert.ok(twin !== undefined, `the failed checker used an hour the twin did not: ${at}`);
        assert.equal(mm, twin[1]);
      }
    }
    // and the failed checker's own re-ingest (a restart) agrees with what it pinned
    const again = mfRig({
      checker: bad.c,
      start: utc(2026, 12, 10, 12, 20),
      sources: [src],
      window: { ws: WS, we: WE },
      random: () => 0,
      answer: reading,
    });
    await again.runTo(utc(2026, 12, 10, 12, 40));
    const pa = pin(bad.c);
    assert.equal(pa?.mm, pb?.mm);
    assert.equal(pa?.capture_ms, pb?.capture_ms);
  });
});

describe("round 6 (3): a slot that cannot be marked bad raises an alert and a gap", () => {
  it("markSlotClockBad throws: clock_mark_failed alert, a clock_bad gap, no pin", async () => {
    const c = freshChecker("mf6-markfail");
    let ctl: ReturnType<typeof mfRig> | null = null;
    let rows = 0;
    const orig = c.archive.recordFetch.bind(c.archive);
    c.archive.recordFetch = (...a: Parameters<typeof orig>) => {
      const id = orig(...a);
      rows += 1;
      if (rows === 5) ctl!.clock.clockOk = () => false;
      return id;
    };
    c.archive.markSlotClockBad = () => {
      throw new Error("disk full");
    };
    const r = mfRig({
      checker: c,
      start: utc(2026, 12, 10, 9, 30),
      sources: [src],
      window: { ws: WS, we: WE },
      random: () => 0,
      answer: reading,
    });
    ctl = r;
    await r.runTo(utc(2026, 12, 10, 10, 3));
    assert.ok(alerts(r, "clock_mark_failed").length >= 1, "no clock_mark_failed alert");
    assert.ok(
      c.archive.gaps(MF_AUTO_ID).some((g) => g.reason === "clock_bad" && g.to_ms === S11),
      JSON.stringify(c.archive.gaps(MF_AUTO_ID)),
    );
    assert.equal(pin(c), undefined, "a pin from a round whose clock went bad");
  });
});
