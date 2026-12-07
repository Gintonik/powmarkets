// docs/oracle.md §20.30 "Rate and schedule" (our promise: a few requests per hour): for network `avalanche-canada` the
// checker schedule has exactly two slots per day, 11:00 and 13:00 in the entry's `tz` (America/Vancouver, and
// America/Edmonton for an Edmonton-zone entry; tz 2026e: BC fixed UTC-7, Edmonton UTC-6 in winter); no hourly rounds and no §20.14.2 15-minute anchor bursts. DST days
// included. The round URL at a slot is the station's window ending at the slot's hour. Pure: nextSlot(src, ctx, afterMs)
// walked over a span, as schedule-nwac.test.ts.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { parserFor } from "../../../src/adapter.ts";
import { nextSlot, nwacLatestSlotToday, type ScheduleCtx } from "../../../src/schedule.ts";
import { loadSources, type SourceEntry } from "../../../src/sources.ts";
import { lockFor, writeDepthSources, type Obj } from "../../helpers/depth.ts";
import { AV_AUTO_ID, avAutoEntry, avDoc, roundUrlOf, utc } from "../../helpers/avalanche-canada.ts";
import { installOfflineFetch } from "../../helpers/readers.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

let cached: SourceEntry | null = null;
function src(status: "enabled" | "recording" = "enabled", tz = "America/Vancouver"): SourceEntry {
  const make = (e: Obj): SourceEntry => {
    e["tz"] = tz;
    e["day"] = { tz, ends_at: "08:00", label: "end" };
    const d = avDoc([e]);
    const f = writeDepthSources(makeTmpDir("avcan-schedule"), d, lockFor(d));
    const out = loadSources(f.sources, f.lock).get(AV_AUTO_ID);
    assert.ok(out, "entry 590 loaded");
    return out;
  };
  if (status === "recording") return make(avAutoEntry({ status: "recording" }));
  if (tz !== "America/Vancouver") return make(avAutoEntry());
  cached ??= make(avAutoEntry());
  return cached;
}
const sec = (ms: number): bigint => BigInt(Math.floor(ms / 1000));
const ctx = (markets: { ws: number; we: number; final?: boolean }[]): ScheduleCtx => ({
  learned: null,
  markets: markets.map((m) => ({
    window_start: sec(m.ws),
    window_end: sec(m.we),
    final: m.final ?? false,
  })),
  first_fetch_ms: null,
  hasDay: () => false,
});
function walk(s: SourceEntry, c: ScheduleCtx, from: number, to: number): number[] {
  const out: number[] = [];
  let t = from;
  for (let guard = 0; guard < 5000; guard++) {
    const x = nextSlot(s, c, t);
    if (x === null || x.at_ms > to) break;
    assert.ok(x.at_ms > t, `slot ${String(x.at_ms)} not after ${String(t)}`);
    out.push(x.at_ms);
    t = x.at_ms;
  }
  return out;
}
const iso = (ms: number) => new Date(ms).toISOString();
const isos = (xs: number[]) => xs.map(iso);

describe("§20.30 avalanche-canada schedule: 11:00 and 13:00 America/Vancouver, nothing else (winter 2026, tz 2026e: British Columbia is UTC-7 all year, abbreviation MST)", () => {
  // market 2026-12-09 08:00 -> 2026-12-11 08:00 MST (UTC-7): anchors 15:00Z on 12-09, 12-10, 12-11
  const c = ctx([{ ws: utc(2026, 12, 9, 15), we: utc(2026, 12, 11, 15) }]);
  it("2026-12-08 00:00Z .. 2026-12-13 00:00Z: 18:00Z and 20:00Z each day, 10 slots", () => {
    const got = walk(src(), c, utc(2026, 12, 8), utc(2026, 12, 13));
    const want: number[] = [];
    for (const d of [8, 9, 10, 11, 12]) want.push(utc(2026, 12, d, 18), utc(2026, 12, d, 20));
    assert.deepEqual(isos(got), isos(want));
  });
  it("no hourly slots and no 15-min anchor bursts (nothing at a + 120 min = 17:00Z, nor 17:15Z .. 18:00Z)", () => {
    const got = new Set(walk(src(), c, utc(2026, 12, 9), utc(2026, 12, 12)));
    for (const d of [9, 10, 11]) {
      assert.ok(!got.has(utc(2026, 12, d, 17)), `17:00Z on ${String(d)}`);
      for (const m of [15, 30, 45]) assert.ok(!got.has(utc(2026, 12, d, 17, m)));
      assert.ok(!got.has(utc(2026, 12, d, 19)), `19:00Z on ${String(d)}`);
      assert.ok(!got.has(utc(2026, 12, d, 16)));
    }
  });
  it("without any market: still exactly the two daily slots", () => {
    const got = walk(src(), ctx([]), utc(2026, 12, 8), utc(2026, 12, 10));
    assert.deepEqual(
      isos(got),
      isos([
        utc(2026, 12, 8, 18),
        utc(2026, 12, 8, 20),
        utc(2026, 12, 9, 18),
        utc(2026, 12, 9, 20),
      ]),
    );
  });
  it("a recording source uses the same two slots", () => {
    const got = walk(src("recording"), ctx([]), utc(2026, 12, 8), utc(2026, 12, 9));
    assert.deepEqual(isos(got), isos([utc(2026, 12, 8, 18), utc(2026, 12, 8, 20)]));
  });
  it("after 13:00 local the next slot is 11:00 local the next day (22 h later); between the two it is 13:00", () => {
    assert.equal(iso(nextSlot(src(), c, utc(2026, 12, 10, 20))!.at_ms), iso(utc(2026, 12, 11, 18)));
    assert.equal(
      iso(nextSlot(src(), c, utc(2026, 12, 10, 18, 0, 1))!.at_ms),
      iso(utc(2026, 12, 10, 20)),
    );
  });
  it("an America/Edmonton entry (MST, UTC-6 under tz 2026e): 17:00Z and 19:00Z", () => {
    const got = walk(
      src("enabled", "America/Edmonton"),
      ctx([]),
      utc(2026, 12, 8),
      utc(2026, 12, 9),
    );
    assert.deepEqual(isos(got), isos([utc(2026, 12, 8, 17), utc(2026, 12, 8, 19)]));
  });
});

describe("§20.30 avalanche-canada schedule on DST days (America/Vancouver, historical 2025 dates: tz 2026e has no DST in BC from 2026): the slots follow the local clock", () => {
  it("spring forward 2025-03-09: 03-08 at 19Z/21Z (PST), 03-09 and 03-10 at 18Z/20Z (PDT)", () => {
    const got = walk(src(), ctx([]), utc(2025, 3, 8), utc(2025, 3, 11));
    assert.deepEqual(
      isos(got),
      isos([
        utc(2025, 3, 8, 19),
        utc(2025, 3, 8, 21),
        utc(2025, 3, 9, 18),
        utc(2025, 3, 9, 20),
        utc(2025, 3, 10, 18),
        utc(2025, 3, 10, 20),
      ]),
    );
  });
  it("fall back 2025-11-02: 11-01 at 18Z/20Z (PDT), 11-02 and 11-03 at 19Z/21Z (PST)", () => {
    const got = walk(src(), ctx([]), utc(2025, 11, 1), utc(2025, 11, 4));
    assert.deepEqual(
      isos(got),
      isos([
        utc(2025, 11, 1, 18),
        utc(2025, 11, 1, 20),
        utc(2025, 11, 2, 19),
        utc(2025, 11, 2, 21),
        utc(2025, 11, 3, 19),
        utc(2025, 11, 3, 21),
      ]),
    );
  });
  it("2026e: no transition for Vancouver across 2026-11-01 and 2027-03-14, always 18Z/20Z (MST, UTC-7)", () => {
    const got = walk(src(), ctx([]), utc(2026, 10, 31), utc(2026, 11, 3));
    assert.deepEqual(
      isos(got),
      isos([
        utc(2026, 10, 31, 18),
        utc(2026, 10, 31, 20),
        utc(2026, 11, 1, 18),
        utc(2026, 11, 1, 20),
        utc(2026, 11, 2, 18),
        utc(2026, 11, 2, 20),
      ]),
    );
    const spring = walk(src(), ctx([]), utc(2027, 3, 13), utc(2027, 3, 16));
    assert.deepEqual(
      isos(spring),
      isos([13, 14, 15].flatMap((d) => [utc(2027, 3, d, 18), utc(2027, 3, d, 20)])),
    );
  });
});

describe("§20.30 the round URL at every slot is the station's window ending at the slot's hour", () => {
  it("every slot the schedule gives over a week maps to exactly [roundUrlOf(20, slot)] (one request per round)", () => {
    const s = src();
    const p = parserFor(s);
    assert.ok(p);
    const d = (ms: number) => new Date(ms).toISOString().slice(0, 10);
    for (const slot of walk(s, ctx([]), utc(2026, 12, 8), utc(2026, 12, 15)))
      assert.deepEqual(
        p.requests(s, d(slot - 14 * 86_400_000), d(slot), slot).map((r) => r.url),
        [roundUrlOf(20, slot)],
        iso(slot),
      );
  });
  it("the same slot always gives the same URL; a slot a few seconds late gives it too (deterministic window)", () => {
    const s = src();
    const p = parserFor(s)!;
    const slot = utc(2026, 12, 10, 18);
    const a = p.requests(s, "x", "y", slot).map((r) => r.url);
    assert.deepEqual(
      a,
      p.requests(s, "x", "y", slot + 7_000).map((r) => r.url),
    );
    assert.deepEqual(
      a,
      p.requests(s, "x", "y", slot).map((r) => r.url),
    );
  });
});

describe("§20.30 restarts: the latest slot of the local day (catch-up), null before 11:00", () => {
  it("before 11:00 local none; 11:00-12:59 the 11:00 slot; from 13:00 the 13:00 slot", () => {
    const s = src();
    assert.equal(nwacLatestSlotToday(s, utc(2026, 12, 10, 17, 59)), null);
    assert.equal(nwacLatestSlotToday(s, utc(2026, 12, 10, 18)), utc(2026, 12, 10, 18));
    assert.equal(nwacLatestSlotToday(s, utc(2026, 12, 10, 19, 59)), utc(2026, 12, 10, 18));
    assert.equal(nwacLatestSlotToday(s, utc(2026, 12, 10, 20)), utc(2026, 12, 10, 20));
    assert.equal(nwacLatestSlotToday(s, utc(2026, 12, 10, 23)), utc(2026, 12, 10, 20));
  });
});
