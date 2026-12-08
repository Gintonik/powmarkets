// docs/oracle.md §20.22 (audit and review, round 2, 2026-12-06) through the REAL checker service, fakes at its edges:
// rows whose clock check failed never pin; a stop between two calls; a later-hour record at 11:00; the depth_stale
// reference; an all-early round is no failed round; a replaced pending slot is a gap of its own; a final pin carries
// the 13:00 slot. THROWAWAY data; no network (installOfflineFetch).
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { parserFor } from "../../../src/adapter.ts";
import {
  meteofranceObsRoundFor,
  meteofranceObsRoundInput,
} from "../../../src/meteofrance-round.ts";
import { freshChecker } from "../../helpers/depth-auto.ts";
import {
  HOUR,
  MF_AUTO_ID,
  MF_STATION,
  mfBody,
  rawResponse,
  utc,
} from "../../helpers/meteofrance-obs.ts";
import { mfRig, mfSource, type Answer } from "../../helpers/mf-service-rig.ts";
import { installOfflineFetch } from "../../helpers/readers.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

const A0 = utc(2026, 12, 10, 7); // 08:00 Paris
const WS = A0;
const WE = utc(2026, 12, 12, 7);
const S11 = utc(2026, 12, 10, 10);
const S13 = utc(2026, 12, 10, 12);
const START = utc(2026, 12, 10, 9, 30);
const H = (k: number) => A0 + k * HOUR; // k = -2 ... 2
const M = (h: number): string => ["0.80", "0.82", "0.84", "0.86", "0.88"][(h - H(-2)) / HOUR]!;
const reading = (h: number): Answer => ({ kind: "reading", m: M(h) });
const src = mfSource();
function urlFor(h: number): string {
  const p = parserFor(src)!;
  return p.requests(src, "", "", S11)[(h - H(-2)) / HOUR]!.url;
}
const pin = (c: ReturnType<typeof freshChecker>) => c.pins.getAnchor(MF_AUTO_ID, A0);

describe("audit M1: a row whose clock check failed never pins (live, re-ingest, evidence and the pin store agree)", () => {
  function seedBadClock(c: ReturnType<typeof freshChecker>): void {
    // the 11:00 slot of a checker whose clock was bad: four good readings, archived with clock_ok false
    for (const k of [-2, -1, 0, 1]) {
      const u = urlFor(H(k));
      c.archive.recordFetch({
        source_id: MF_AUTO_ID,
        response: rawResponse(mfBody(H(k), { sss: M(H(k)) }), u, S11 + 2000 + k * 10),
        slot_ms: S11,
        clock_ok: false,
      });
    }
  }
  it("the bad-clock rows are not members of the 13:00 round: all five hours are asked again, and the anchor pins from the five fresh readings", async () => {
    const c = freshChecker("mf-badclock");
    seedBadClock(c);
    const r = mfRig({
      checker: c,
      start: S13 + 30_000,
      sources: [src],
      window: { ws: WS, we: WE },
      random: () => 0,
      answer: reading,
    });
    await r.runTo(utc(2026, 12, 10, 13, 40));
    assert.equal(r.calls.length, 5, "the bad-clock readings were taken as answers");
    const p = pin(c);
    assert.ok(p !== undefined, "no anchor");
    assert.equal(p.n_valid, 5);
    const round = meteofranceObsRoundFor(
      c.archive,
      MF_AUTO_ID,
      MF_STATION,
      "Europe/Paris",
      S13,
      parserFor(src)!
        .requests(src, "", "", S13)
        .map((q) => q.url),
    );
    assert.ok(
      round.members.every((m) => m.row.clock_ok !== false),
      "a member row has clock_ok false",
    );
    assert.equal(round.members.length, 5);
  });
  it("a round whose hours are only bad-clock rows has no member: nothing to pin from, no pin", () => {
    const c = freshChecker("mf-badclock2");
    seedBadClock(c);
    const round = meteofranceObsRoundFor(
      c.archive,
      MF_AUTO_ID,
      MF_STATION,
      "Europe/Paris",
      S13,
      parserFor(src)!
        .requests(src, "", "", S13)
        .map((q) => q.url),
    );
    assert.equal(round.members.length, 0);
    assert.equal(pin(c), undefined);
  });
  it("pins.ingest refuses a round when ANY `with` row has clock_ok false, even if the row that carries the parse is good", () => {
    const c = freshChecker("mf-badclock3");
    const ids: number[] = [];
    const responses = [-2, -1, 0, 1].map((k) =>
      rawResponse(mfBody(H(k), { sss: M(H(k)) }), urlFor(H(k)), S13 + 5000 + k * 10),
    );
    responses.forEach((resp, i) => {
      ids.push(
        c.archive.recordFetch({
          source_id: MF_AUTO_ID,
          response: resp,
          slot_ms: S13,
          clock_ok: i !== 2, // the third row's clock failed
        }),
      );
    });
    const result = parserFor(src)!.parse(src, meteofranceObsRoundInput(responses, S13 + 6000));
    assert.ok(result.ok);
    c.archive.setParse(ids[0]!, result, typeof result.stamp === "string" ? result.stamp : null);
    const res = c.pins.ingest(src, c.archive, ids[0]!, { with: ids.slice(1) });
    assert.equal(res.skipped, "clock_skew");
    assert.equal(pin(c), undefined, "pinned from a round with a bad-clock member");
  });
});

describe("audit L2: at the 11:00 slot a record for a LATER hour is not an answer (like an earlier one)", () => {
  it("11:00: the a+2 call answered with the a+3 record: nothing pins; 13:00 (final): the same answer is an accepted empty, the four readings pin (820)", async () => {
    const r = mfRig({
      start: START,
      sources: [src],
      window: { ws: WS, we: WE },
      answer: (h) => (h === H(2) ? { kind: "later" } : reading(h)),
    });
    await r.runTo(utc(2026, 12, 10, 11, 59));
    assert.equal(pin(r.c), undefined, "pinned at 11:00 from a later-hour record");
    await r.runTo(utc(2026, 12, 10, 13, 30));
    const p = pin(r.c);
    assert.ok(p !== undefined, "no anchor at 13:00");
    assert.equal(p.n_valid, 4);
    assert.equal(p.mm, 820);
  });
});

describe("review L2-L5: depth_stale, an all-early round, a replaced pending slot, a final pin's slot", () => {
  it("depth_stale is measured from a+2h: readings up to a-1 (3 h before a+2h) are not stale at 11:00 or 13:00", async () => {
    const r = mfRig({
      start: START,
      sources: [src],
      window: { ws: WS, we: WE },
      answer: (h) => (h <= H(-1) ? reading(h) : { kind: "empty" }),
    });
    await r.runTo(utc(2026, 12, 10, 13, 30));
    const stale = r.logs.filter(
      (l) => l.msg === "alert" && String(l.fields?.["kind"]) === "depth_stale",
    );
    assert.equal(stale.length, 0, JSON.stringify(stale));
    // control: one hour older is stale
    const r2 = mfRig({
      start: START,
      sources: [src],
      window: { ws: WS, we: WE },
      answer: (h) => (h <= H(-2) ? reading(h) : { kind: "empty" }),
    });
    await r2.runTo(utc(2026, 12, 10, 13, 30));
    assert.ok(
      r2.logs.some((l) => l.msg === "alert" && String(l.fields?.["kind"]) === "depth_stale"),
      "no depth_stale for a newest reading 4 h before a+2h",
    );
  });
  it("a round where every asked hour answered `early` is not a fetch_failed gap and not a failed round", async () => {
    const r = mfRig({
      start: START,
      sources: [src],
      window: { ws: WS, we: WE },
      answer: () => ({ kind: "other-time" }),
    });
    await r.runTo(utc(2026, 12, 10, 13, 30));
    assert.ok(r.calls.length >= 5, "the API was not asked");
    assert.deepEqual(
      r.c.archive.gaps(MF_AUTO_ID).filter((g) => g.reason === "fetch_failed"),
      [],
    );
    assert.ok(
      !r.logs.some((l) => l.msg === "alert" && String(l.fields?.["kind"]) === "source_down"),
    );
  });
  it("a final 13:00 pin of readings fetched at 11:00 carries the 13:00 slot, and the 11:00 row keeps its own parse", async () => {
    const r = mfRig({
      start: START,
      sources: [src],
      window: { ws: WS, we: WE },
      answer: (h, at) =>
        h === H(2) ? (at < S13 ? { kind: "429" } : { kind: "network" }) : reading(h),
    });
    await r.runTo(utc(2026, 12, 10, 11, 59));
    const parsedBefore = new Map(
      r.c.archive
        .listFetches(MF_AUTO_ID)
        .filter((x) => x.slot_ms === S11 && x.parse !== null)
        .map((x) => [x.id, JSON.stringify(x.parse)] as const),
    );
    assert.ok(parsedBefore.size >= 1, "the 11:00 round parsed nothing");
    await r.runTo(utc(2026, 12, 10, 13, 30));
    const p = pin(r.c);
    assert.ok(p !== undefined);
    assert.equal(p.slot_ms, S13, "the pin carries the slot of its fetch row, not of the round");
    assert.equal(p.confirmed_slot_ms, S13);
    for (const x of r.c.archive.listFetches(MF_AUTO_ID))
      if (parsedBefore.has(x.id))
        assert.equal(
          JSON.stringify(x.parse),
          parsedBefore.get(x.id),
          `the parse of the 11:00 row ${String(x.id)} was overwritten by the final round`,
        );
  });
});
