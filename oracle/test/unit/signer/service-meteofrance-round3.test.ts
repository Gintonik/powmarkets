// docs/oracle.md §20.22 (round 3, 2026-12-06) through the REAL checker service, fakes at its edges (mf-service-rig):
// a bad-clock slot is never pinned or put in the evidence (live, re-ingest and evidence agree); a restart does not
// ask again for a slot that has an attempt (the attempts are folded into lastSlot); a stop part-way through a round,
// a restart inside the slot asks only the hours never attempted, then pins; a stop is not a failed round; a replaced
// slot is a `lane_busy` gap; a station that answers only `early` in its final rounds on two days in a row is
// `station_silent`; a bad clock is recorded with the attempt. THROWAWAY data; no network (installOfflineFetch).
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { parserFor } from "../../../src/adapter.ts";
import {
  meteofranceObsRoundFor,
  meteofranceObsRoundInput,
} from "../../../src/meteofrance-round.ts";
import { writeEvidence } from "../../../src/signer/evidence.ts";
import { loadSources } from "../../../src/sources.ts";
import { lockFor, writeDepthSources } from "../../helpers/depth.ts";
import { freshChecker } from "../../helpers/depth-auto.ts";
import {
  HOUR,
  MF_AUTO_ID,
  MF_STATION,
  mfAutoEntry,
  mfBody,
  mfDoc,
  mfEntry,
  rawResponse,
  utc,
} from "../../helpers/meteofrance-obs.ts";
import { mfRig, mfSource, sec, type Answer } from "../../helpers/mf-service-rig.ts";
import { installOfflineFetch } from "../../helpers/readers.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

const A0 = utc(2026, 12, 10, 7); // 08:00 Paris
const WS = A0;
const WE = utc(2026, 12, 12, 7);
const S11 = utc(2026, 12, 10, 10);
const S13 = utc(2026, 12, 10, 12);
const YESTERDAY_S13 = utc(2026, 12, 9, 12);
const START = utc(2026, 12, 10, 9, 30);
const H = (k: number) => A0 + k * HOUR; // k = -2 ... 2
const M = (h: number): string => ["0.80", "0.82", "0.84", "0.86", "0.88"][(h - H(-2)) / HOUR]!;
const reading = (h: number): Answer => ({ kind: "reading", m: M(h) });
const src = mfSource();
const URLS_AT = (slot: number): string[] =>
  parserFor(src)!
    .requests(src, "", "", slot)
    .map((q) => q.url);
const urlFor = (h: number): string => URLS_AT(S11)[(h - H(-2)) / HOUR]!;
const pin = (c: ReturnType<typeof freshChecker>) => c.pins.getAnchor(MF_AUTO_ID, A0);
const alerts = (r: { logs: { msg: string; fields?: Record<string, unknown> }[] }, kind: string) =>
  r.logs.filter((l) => l.msg === "alert" && String(l.fields?.["kind"]) === kind);

/** Four good readings (hours -2 ... 1) archived as the 11:00 round of this checker (clock good, no parse yet). */
function seedGood11(c: ReturnType<typeof freshChecker>): void {
  for (const k of [-2, -1, 0, 1])
    c.archive.recordFetch({
      source_id: MF_AUTO_ID,
      response: rawResponse(mfBody(H(k), { sss: M(H(k)) }), urlFor(H(k)), S11 + 2000 + k * 10),
      slot_ms: S11,
      clock_ok: true,
    });
}

describe("review M1: evidence and pins agree on a slot whose clock check failed", () => {
  it("4 good 11:00 rows and a bad-clock 13:00 row: the round has no `first`, no pin, and no evidence snapshot", () => {
    const c = freshChecker("mf3-badclock-first");
    seedGood11(c);
    // the 13:00 slot of a checker whose clock was bad: the last hour answered a reading, archived with clock_ok false
    const bad = c.archive.recordFetch({
      source_id: MF_AUTO_ID,
      response: rawResponse(mfBody(H(2), { sss: M(H(2)) }), urlFor(H(2)), S13 + 3000),
      slot_ms: S13,
      clock_ok: false,
    });
    const urls = URLS_AT(S13);
    const members = meteofranceObsRoundFor(
      c.archive,
      MF_AUTO_ID,
      MF_STATION,
      "Europe/Paris",
      S13,
      urls,
    );
    assert.equal(members.members.length, 4, "the bad-clock row joined the round");
    // what the service wrote on that row before this fix: the parse of the four members, carried by the bad row
    const result = parserFor(src)!.parse(
      src,
      meteofranceObsRoundInput(
        members.members.map((m) => m.response),
        S13 + 3000,
      ),
    );
    assert.ok(result.ok);
    c.archive.setParse(bad, result, typeof result.stamp === "string" ? result.stamp : null);
    const round = meteofranceObsRoundFor(
      c.archive,
      MF_AUTO_ID,
      MF_STATION,
      "Europe/Paris",
      S13,
      urls,
    );
    assert.equal(round.first, undefined, "a bad-clock slot carries the round's parse");
    const re = c.pins.reingestDepth(src, c.archive, {});
    assert.equal(pin(c), undefined, "the re-ingest pinned a round whose slot had a bad clock");
    assert.ok(
      re.ingested.every((id) => id !== bad),
      "the bad-clock row was ingested",
    );
    const dir = writeEvidence({
      stateDir: c.stateDir,
      market: "Ev3BadClock1111111111111111111111111111111111",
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
    const files = existsSync(join(dir, "depth")) ? readdirSync(join(dir, "depth")) : [];
    assert.deepEqual(
      files.filter((f) => f.startsWith("20261210T12")),
      [],
      `the evidence holds a snapshot of the bad-clock slot: ${files.join()}`,
    );
  });
});

describe("review M2 / audit L3: the attempts are folded into the initial lastSlot", () => {
  it("an attempt-only row for 11:00 (every call failed), a restart at 11:05 local: zero fetches", async () => {
    const c = freshChecker("mf3-attempt-only");
    // an older round of yesterday, so the source has a lastSlot; today's 11:00 left only an attempt (no row)
    c.archive.recordFetch({
      source_id: MF_AUTO_ID,
      response: rawResponse(
        mfBody(H(-26), { sss: "0.50" }),
        URLS_AT(YESTERDAY_S13)[0]!,
        YESTERDAY_S13 + 4000,
      ),
      slot_ms: YESTERDAY_S13,
      clock_ok: true,
    });
    for (const u of URLS_AT(S11))
      assert.ok(c.archive.tryAttempt(MF_AUTO_ID, S11, S11 + 20_000, 3_600_000, 10, { url: u }));
    const r = mfRig({
      checker: c,
      start: utc(2026, 12, 10, 10, 5),
      sources: [src],
      window: { ws: WS, we: WE },
      random: () => 0,
      answer: reading,
    });
    await r.runTo(utc(2026, 12, 10, 10, 40));
    assert.equal(r.calls.length, 0, "a restart asked again for a slot that has attempts");
  });
});

describe("review L3 (split): a stop part-way through the 13:00 round, then a restart", () => {
  /** 11:00: the first three hours answered 429 (so only a+1 and a+2 are readings); 13:00: a stop after two calls. */
  async function stopped() {
    const c = freshChecker("mf3-stop");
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
    await a.runTo(utc(2026, 12, 10, 11, 59));
    assert.equal(pin(c), undefined, "pinned at 11:00 from two readings");
    await a.runTo(utc(2026, 12, 10, 12, 3));
    return { c, a, answer, at13: a.calls.filter((x) => x.at >= S13) };
  }
  it("a restart inside the slot (13:05 local) asks only the hour never attempted (no URL twice), then pins from five readings", async () => {
    const { c, a, answer, at13 } = await stopped();
    assert.equal(at13.length, 2, "a request was sent after the stop");
    assert.equal(
      pin(c),
      undefined,
      "a stopped round pinned live, before the restart could finish it",
    );
    const b = mfRig({
      checker: c,
      start: utc(2026, 12, 10, 12, 5),
      sources: [src],
      window: { ws: WS, we: WE },
      random: () => 0,
      answer,
    });
    await b.runTo(utc(2026, 12, 10, 12, 40));
    assert.equal(b.calls.length, 1, "the restart did not ask exactly the one hour never attempted");
    const urls13 = [...at13, ...b.calls].map((x) => x.url);
    assert.equal(new Set(urls13).size, urls13.length, "a URL was asked twice in the slot");
    const p = pin(c);
    assert.ok(p !== undefined, "the completed 13:00 round did not pin");
    assert.equal(p.n_valid, 5);
    assert.equal(p.slot_ms, S13);
    assert.deepEqual(
      c.archive
        .gaps(MF_AUTO_ID)
        .filter((g) => g.reason === "stopped" || g.reason === "fetch_failed"),
      [],
      "a restart that completed the slot left a gap",
    );
    assert.ok(a.calls.length > 0);
  });
  it("a restart after the slot window (13:20 local) asks nothing and pins from what it holds (4 readings), with a `stopped` gap and no fetch_failed gap", async () => {
    const { c, answer, at13 } = await stopped();
    const b = mfRig({
      checker: c,
      start: utc(2026, 12, 10, 12, 20),
      sources: [src],
      window: { ws: WS, we: WE },
      random: () => 0,
      answer,
    });
    await b.runTo(utc(2026, 12, 10, 12, 50));
    assert.equal(b.calls.length, 0, "a restart after the window asked again");
    const urls13 = [...at13, ...b.calls].map((x) => x.url);
    assert.equal(new Set(urls13).size, urls13.length);
    const p = pin(c);
    assert.ok(p !== undefined, "the interrupted round did not pin from the readings it held");
    assert.equal(p.n_valid, 4);
    const gaps = c.archive.gaps(MF_AUTO_ID);
    assert.ok(
      gaps.some((g) => g.reason === "stopped" && g.to_ms === S13),
      `no stopped gap: ${JSON.stringify(gaps)}`,
    );
    assert.deepEqual(
      gaps.filter((g) => g.reason === "fetch_failed" && g.to_ms === S13),
      [],
    );
  });
});

describe("review L1: a stop that interrupts a round is not a failed round", () => {
  it("11:00 fails (one failure counted); at 13:00 a stop at the first call is no fetch_failed gap and no second failure (no source_down)", async () => {
    let ctl: ReturnType<typeof mfRig> | null = null;
    const r = mfRig({
      start: START,
      sources: [src],
      window: { ws: WS, we: WE },
      random: () => 0,
      answer: () => ({ kind: "network" }),
      onMfCall: () => {
        if (ctl !== null && ctl.wall.now >= S13) ctl.svc.stop();
      },
    });
    ctl = r;
    await r.runTo(utc(2026, 12, 10, 13, 10));
    const g = r.c.archive.gaps(MF_AUTO_ID);
    assert.equal(
      g.filter((x) => x.reason === "fetch_failed" && x.to_ms === S11).length,
      1,
      `the 11:00 failure left no gap: ${JSON.stringify(g)}`,
    );
    assert.deepEqual(
      g.filter((x) => x.to_ms === S13),
      [],
      `a stopped round left a gap: ${JSON.stringify(g)}`,
    );
    assert.equal(alerts(r, "source_down").length, 0, "a stop counted as a second failed round");
  });
});

describe("review L2: a slot that never ran because its lane was busy is a `lane_busy` gap", () => {
  it("the replaced 11:00 round is a lane_busy gap, and the alert says so", async () => {
    const e2 = mfEntry({ id: 569, station: "74056406" });
    e2["key"] = "meteofrance-obs-example-569-auto";
    e2["settlement"] = "auto";
    e2["parser"] = structuredClone((mfAutoEntry() as Record<string, unknown>)["parser"]);
    e2["publish_lag_min"] = 180;
    const doc = mfDoc([e2, mfAutoEntry()]);
    const f = writeDepthSources(makeTmpDir("mf3-lane-busy"), doc, lockFor(doc));
    const all = loadSources(f.sources, f.lock);
    let release: () => void = () => undefined;
    const gate = new Promise<void>((res) => {
      release = res;
    });
    const r = mfRig({
      start: START,
      sources: [all.get(569)!, all.get(MF_AUTO_ID)!],
      window: { ws: WS, we: WE },
      random: () => 0.9,
      answer: reading,
      onMfCall: (url) => (url.includes("74056406") ? gate : undefined),
    });
    const flush = async (): Promise<void> => {
      for (let i = 0; i < 8; i++) await new Promise((res) => setImmediate(res));
    };
    await r.svc.tick();
    r.wall.now = S11 + 10_000;
    await r.svc.tick();
    await flush();
    r.wall.now = S11 + 70_000;
    await r.svc.tick();
    await flush();
    r.wall.now = S13 + 5 * 60_000;
    release();
    await r.svc.idle();
    await r.svc.tick();
    await r.svc.idle();
    const gaps = r.c.archive.gaps(MF_AUTO_ID);
    assert.ok(
      gaps.some((g) => g.to_ms === S11 && g.reason === "lane_busy"),
      `no lane_busy gap: ${JSON.stringify(gaps)}`,
    );
    assert.ok(
      !gaps.some((g) => g.to_ms === S11 && g.reason === "process_down"),
      "the replaced slot is still called process_down",
    );
    assert.ok(
      alerts(r, "archive_gap").some((a) =>
        String((a.fields as { subject?: string }).subject).includes("lane_busy"),
      ),
      "the alert does not say lane_busy",
    );
  });
});

describe("audit Low: station_silent (a station's final rounds answer only `early` on 2 days in a row)", () => {
  const silent = (): Answer => ({ kind: "other-time" });
  it("two days in a row of a final round whose every asked hour answered `early`: one station_silent alert, after the second day only", async () => {
    const r = mfRig({
      start: START,
      sources: [src],
      window: { ws: WS, we: WE },
      random: () => 0,
      answer: silent,
    });
    await r.runTo(utc(2026, 12, 10, 13, 30));
    assert.equal(alerts(r, "station_silent").length, 0, "alerted after one day");
    await r.runTo(utc(2026, 12, 11, 13, 30));
    assert.equal(alerts(r, "station_silent").length, 1, JSON.stringify(r.logs.slice(-5)));
  });
  it("a reading on the second day resets it: no alert", async () => {
    const r = mfRig({
      start: START,
      sources: [src],
      window: { ws: WS, we: WE },
      random: () => 0,
      answer: (h, at) => (at < utc(2026, 12, 11, 0) ? silent() : reading(h)),
    });
    await r.runTo(utc(2026, 12, 11, 13, 30));
    assert.equal(alerts(r, "station_silent").length, 0);
  });
  it("an `early` 11:00 round alone (the 13:00 round answers readings) is not silence", async () => {
    const r = mfRig({
      start: START,
      sources: [src],
      window: { ws: WS, we: WE },
      random: () => 0,
      answer: (h, at) => (at % (24 * HOUR) < 11 * HOUR ? silent() : reading(h)),
    });
    await r.runTo(utc(2026, 12, 11, 13, 30));
    assert.equal(alerts(r, "station_silent").length, 0);
  });
  it("two days with a gap day between (day 1 and day 3) are not consecutive", async () => {
    const r = mfRig({
      start: START,
      sources: [src],
      window: { ws: WS, we: WE },
      random: () => 0,
      answer: (h, at) =>
        at < utc(2026, 12, 11, 0) || at >= utc(2026, 12, 12, 0) ? silent() : reading(h),
    });
    await r.runTo(utc(2026, 12, 12, 13, 30));
    assert.equal(alerts(r, "station_silent").length, 0);
  });
});

describe("audit Info: a bad clock is recorded with the attempt, so the re-ingest cannot pin what the live checker refused", () => {
  it("13:00 with a bad chain clock, a stop right after the one call (it failed, no row): a restart with a good clock does not pin the round from the 11:00 readings", async () => {
    const c = freshChecker("mf3-clock-attempt");
    seedGood11(c);
    let ctl: ReturnType<typeof mfRig> | null = null;
    const a = mfRig({
      checker: c,
      start: utc(2026, 12, 10, 11, 58),
      sources: [src],
      window: { ws: WS, we: WE },
      random: () => 0,
      answer: () => ({ kind: "network" }),
      chainOffsetS: 600,
      onMfCall: () => {
        if (ctl !== null && ctl.wall.now >= S13) ctl.svc.stop();
      },
    });
    ctl = a;
    await a.runTo(utc(2026, 12, 10, 12, 10));
    assert.equal(a.calls.length, 1, "the one missing hour was not asked (or asked twice)");
    assert.equal(pin(c), undefined);
    assert.ok(c.archive.hasAttempt(MF_AUTO_ID, S13));
    assert.ok(
      c.archive.attemptClockBad(MF_AUTO_ID, S13),
      "the bad clock was not recorded with the attempt",
    );
    const b = mfRig({
      checker: c,
      start: utc(2026, 12, 10, 12, 12),
      sources: [src],
      window: { ws: WS, we: WE },
      random: () => 0,
      answer: reading,
    });
    await b.runTo(utc(2026, 12, 10, 12, 40));
    assert.equal(b.calls.length, 0, "the restart asked again for an attempted hour");
    assert.equal(
      pin(c),
      undefined,
      "the re-ingest pinned a round the live checker refused (bad clock)",
    );
  });
});
