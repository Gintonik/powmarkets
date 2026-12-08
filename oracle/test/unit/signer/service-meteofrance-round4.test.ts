// docs/oracle.md §20.22 (round 4, 2026-12-07) through the REAL checker service, fakes at its edges (mf-service-rig):
// a stop that cancels a queued call drops its attempt and the restart asks that URL again; the open-slot decision is
// made once per source at startup (a restart at slot + 14:59.9 still pins the slot); the clock check is re-read during
// a round; an interrupted slot gets its `stopped` gap whatever day the restart is; an unwritable attempt log is not a
// provider failure; a station that runs late is not `station_silent`. THROWAWAY data; no network.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { parserFor } from "../../../src/adapter.ts";
import { freshChecker } from "../../helpers/depth-auto.ts";
import { HOUR, MF_AUTO_ID, utc } from "../../helpers/meteofrance-obs.ts";
import { mfRig, mfSource, type Answer } from "../../helpers/mf-service-rig.ts";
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
const START = utc(2026, 12, 10, 9, 30);
const H = (k: number) => A0 + k * HOUR;
const M = (h: number): string => ["0.80", "0.82", "0.84", "0.86", "0.88"][(h - H(-2)) / HOUR]!;
const reading = (h: number): Answer => ({ kind: "reading", m: M(h) });
const src = mfSource();
const URLS_AT = (slot: number): string[] =>
  parserFor(src)!
    .requests(src, "", "", slot)
    .map((q) => q.url);
const pin = (c: ReturnType<typeof freshChecker>) => c.pins.getAnchor(MF_AUTO_ID, A0);
const alerts = (r: { logs: { msg: string; fields?: Record<string, unknown> }[] }, kind: string) =>
  r.logs.filter((l) => l.msg === "alert" && String(l.fields?.["kind"]) === kind);

/** The 13:00 slot of a checker whose first three hours failed at 11:00 and that is stopped after two calls at 13:00. */
async function stopped13() {
  const c = freshChecker("mf4-stop13");
  let n = 0;
  let ctl: ReturnType<typeof mfRig> | null = null;
  const answer = (h: number, at: number): Answer =>
    at < S13 && (h === H(-2) || h === H(-1) || h === H(0)) ? { kind: "429" } : reading(h);
  const a = mfRig({
    checker: c,
    start: START,
    sources: [src],
    window: { ws: WS, we: WE },
    random: () => 0,
    answer,
    onMfCall: () => {
      if (ctl !== null && ctl.wall.now >= S13) {
        n += 1;
        if (n === 2) ctl.svc.stop();
      }
    },
  });
  ctl = a;
  await a.runTo(utc(2026, 12, 10, 12, 3));
  return { c, answer };
}

describe("H3: a stop that cancels a queued call (service level)", () => {
  it("the cancelled call's attempt is dropped (not attempted), no gap, and a restart inside the slot asks that URL again", async () => {
    const c = freshChecker("mf4-cancel");
    let ctl: ReturnType<typeof mfRig> | null = null;
    const a = mfRig({
      checker: c,
      start: START,
      sources: [src],
      window: { ws: WS, we: WE },
      random: () => 0,
      answer: reading,
      cancelCall: (n) => {
        if (n === 3) {
          ctl!.svc.stop();
          return true;
        }
        return false;
      },
    });
    ctl = a;
    await a.runTo(utc(2026, 12, 10, 10, 3));
    const urls = URLS_AT(S11);
    assert.equal(a.calls.length, 2);
    assert.deepEqual(a.cancelled, [urls[2]]);
    const att = c.archive.attemptedUrls(MF_AUTO_ID, S11);
    assert.deepEqual(att.urls, [urls[0], urls[1]], "the cancelled call stayed attempted");
    assert.deepEqual(c.archive.gaps(MF_AUTO_ID), [], "a cancelled call left a gap");
    const b = mfRig({
      checker: c,
      start: utc(2026, 12, 10, 10, 5),
      sources: [src],
      window: { ws: WS, we: WE },
      random: () => 0,
      answer: reading,
    });
    await b.runTo(utc(2026, 12, 10, 10, 40));
    assert.deepEqual(
      b.calls.map((x) => x.url),
      [urls[2], urls[3], urls[4]],
      "the restart did not ask exactly the three hours never sent",
    );
    assert.ok(pin(c) !== undefined, "the completed round did not pin");
  });
});

describe("H4: the open-slot decision is made once per source at startup", () => {
  it("a restart at slot + 14:59 whose clock crosses slot + 15 min between the re-ingest and the resume still ends with the slot pinned", async () => {
    const { c, answer } = await stopped13();
    const b = mfRig({
      checker: c,
      start: S13 + 899_000,
      sources: [src],
      window: { ws: WS, we: WE },
      random: () => 0,
      answer,
    });
    const orig = c.pins.reingestDepth.bind(c.pins);
    c.pins.reingestDepth = (...args: Parameters<typeof orig>) => {
      const r = orig(...args);
      b.wall.now = S13 + 901_000; // the second reading of the clock is past the 15 minutes
      return r;
    };
    await b.runTo(utc(2026, 12, 10, 12, 40));
    assert.equal(b.calls.length, 1, "the open slot was not completed");
    const p = pin(c);
    assert.ok(
      p !== undefined,
      "the slot ended up unpinned (open for the re-ingest, late for the restart)",
    );
    assert.equal(p.n_valid, 5);
  });
});

describe("M5: the clock check is re-read during a round", () => {
  it("the clock goes bad between call 2 and call 3: those rows are clock_ok = 0 and nothing pins", async () => {
    const c = freshChecker("mf4-clock");
    let ctl: ReturnType<typeof mfRig> | null = null;
    let n = 0;
    const r = mfRig({
      checker: c,
      start: START,
      sources: [src],
      window: { ws: WS, we: WE },
      random: () => 0,
      answer: reading,
      onMfCall: () => {
        n += 1;
        if (n === 3) ctl!.clock.clockOk = () => false;
      },
    });
    ctl = r;
    await r.runTo(utc(2026, 12, 10, 10, 3));
    assert.equal(r.calls.length, 5);
    const rows = c.archive.listFetches(MF_AUTO_ID).filter((x) => x.slot_ms === S11);
    assert.deepEqual(
      rows.map((x) => x.clock_ok),
      [true, true, false, false, false],
    );
    assert.equal(pin(c), undefined, "pinned from a round whose clock went bad");
  });
});

describe("M6: an interrupted slot gets its `stopped` gap whatever day the restart is", () => {
  it("the 13:00 round stopped on Dec 10, the restart on Dec 11 at 10:00 local: a stopped gap for the 13:00 slot", async () => {
    const { c, answer } = await stopped13();
    const b = mfRig({
      checker: c,
      start: utc(2026, 12, 11, 9, 0),
      sources: [src],
      window: { ws: WS, we: WE },
      random: () => 0,
      answer,
    });
    await b.runTo(utc(2026, 12, 11, 9, 30));
    assert.ok(
      c.archive.gaps(MF_AUTO_ID).some((g) => g.reason === "stopped" && g.to_ms === S13),
      JSON.stringify(c.archive.gaps(MF_AUTO_ID)),
    );
  });
  it("the 11:00 round stopped, the restart after the 13:00 slot: a stopped gap for the 11:00 slot", async () => {
    const c = freshChecker("mf4-stop11");
    let ctl: ReturnType<typeof mfRig> | null = null;
    let n = 0;
    const a = mfRig({
      checker: c,
      start: START,
      sources: [src],
      window: { ws: WS, we: WE },
      random: () => 0,
      answer: reading,
      onMfCall: () => {
        n += 1;
        if (n === 2) ctl!.svc.stop();
      },
    });
    ctl = a;
    await a.runTo(utc(2026, 12, 10, 10, 3));
    const b = mfRig({
      checker: c,
      start: utc(2026, 12, 10, 12, 30),
      sources: [src],
      window: { ws: WS, we: WE },
      random: () => 0,
      answer: reading,
    });
    await b.runTo(utc(2026, 12, 10, 12, 50));
    assert.ok(
      c.archive.gaps(MF_AUTO_ID).some((g) => g.reason === "stopped" && g.to_ms === S11),
      JSON.stringify(c.archive.gaps(MF_AUTO_ID)),
    );
  });
});

describe("audit L7: an attempt that cannot be written is not a provider failure", () => {
  it("tryAttempt throws at 11:00 and 13:00: nothing is sent, an archive_unwritable alert, no fetch_failed gap, no source_down", async () => {
    const c = freshChecker("mf4-unwritable");
    (c.archive as { tryAttempt: unknown }).tryAttempt = () => {
      throw new Error("disk full");
    };
    const r = mfRig({
      checker: c,
      start: START,
      sources: [src],
      window: { ws: WS, we: WE },
      random: () => 0,
      answer: reading,
    });
    await r.runTo(utc(2026, 12, 10, 13, 30));
    assert.equal(r.calls.length, 0);
    assert.ok(alerts(r, "archive_unwritable").length >= 1, "no archive_unwritable alert");
    assert.deepEqual(
      c.archive.gaps(MF_AUTO_ID).filter((g) => g.reason === "fetch_failed"),
      [],
    );
    assert.equal(alerts(r, "source_down").length, 0);
  });
});

describe("audit L8: station_silent needs a day with no reading at all", () => {
  it("a station whose early hours are readings but whose later hours are never published by 13:00: no alert on two days", async () => {
    const DAY = 86_400_000;
    const r = mfRig({
      start: START,
      sources: [src],
      window: { ws: WS, we: WE },
      random: () => 0,
      answer: (h) =>
        h % DAY <= 6 * HOUR ? { kind: "reading", m: "0.80" } : { kind: "other-time" },
    });
    await r.runTo(utc(2026, 12, 11, 13, 30));
    assert.equal(alerts(r, "station_silent").length, 0, "a late station was called silent");
  });
});
