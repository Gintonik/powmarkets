// docs/oracle.md §20.24 "Rate and schedule" (our promise: a few requests per hour per station): for network
// `lwd-bayern` the checker schedule has exactly two slots per day, 11:00 and 13:00 in the entry's `tz`
// (Europe/Berlin); no hourly rounds and no §20.14.2 15-minute anchor bursts. DST days included. The round URL is the
// station's fixed URL at every slot. Pure: nextSlot(src, ctx, afterMs) walked over a span, as schedule-nwac.test.ts.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { parserFor } from "../../../src/adapter.ts";
import { nextSlot, nwacLatestSlotToday, type ScheduleCtx } from "../../../src/schedule.ts";
import { loadSources, type SourceEntry } from "../../../src/sources.ts";
import { lockFor, writeDepthSources } from "../../helpers/depth.ts";
import { LWD_AUTO_ID, lwdAutoEntry, lwdDoc, urlOf, utc } from "../../helpers/lwd-bayern.ts";
import { installOfflineFetch } from "../../helpers/readers.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

let cached: SourceEntry | null = null;
function src(status: "enabled" | "recording" = "enabled"): SourceEntry {
  if (status === "recording") {
    const d = lwdDoc([lwdAutoEntry({ status: "recording" })]);
    const f = writeDepthSources(makeTmpDir("lwd-schedule-rec"), d, lockFor(d));
    return loadSources(f.sources, f.lock).get(LWD_AUTO_ID)!;
  }
  if (cached === null) {
    const d = lwdDoc([lwdAutoEntry()]);
    const f = writeDepthSources(makeTmpDir("lwd-schedule"), d, lockFor(d));
    const e = loadSources(f.sources, f.lock).get(LWD_AUTO_ID);
    assert.ok(e, "entry 580 loaded");
    cached = e;
  }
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

describe("§20.24 lwd-bayern schedule: 11:00 and 13:00 Europe/Berlin, nothing else (winter, CET = UTC+1)", () => {
  // market 2026-12-09 08:00 -> 2026-12-11 08:00 CET: anchors 07:00Z on 12-09, 12-10, 12-11
  const c = ctx([{ ws: utc(2026, 12, 9, 7), we: utc(2026, 12, 11, 7) }]);
  it("2026-12-08 00:00Z .. 2026-12-13 00:00Z: 10:00Z and 12:00Z each day, 10 slots", () => {
    const got = walk(src(), c, utc(2026, 12, 8), utc(2026, 12, 13));
    const want: number[] = [];
    for (const d of [8, 9, 10, 11, 12]) want.push(utc(2026, 12, d, 10), utc(2026, 12, d, 12));
    assert.deepEqual(isos(got), isos(want));
  });
  it("no hourly slots and no 15-min anchor bursts (nothing at a + 120 min = 09:00Z, nor 09:15Z .. 11:00Z)", () => {
    const got = new Set(walk(src(), c, utc(2026, 12, 9), utc(2026, 12, 12)));
    for (const d of [9, 10, 11]) {
      assert.ok(!got.has(utc(2026, 12, d, 9)), `09:00Z on ${String(d)}`);
      for (const m of [15, 30, 45]) assert.ok(!got.has(utc(2026, 12, d, 9, m)));
      assert.ok(!got.has(utc(2026, 12, d, 11)), `11:00Z on ${String(d)}`);
      assert.ok(!got.has(utc(2026, 12, d, 8)));
    }
  });
  it("without any market: still exactly the two daily slots", () => {
    const got = walk(src(), ctx([]), utc(2026, 12, 8), utc(2026, 12, 10));
    assert.deepEqual(
      isos(got),
      isos([
        utc(2026, 12, 8, 10),
        utc(2026, 12, 8, 12),
        utc(2026, 12, 9, 10),
        utc(2026, 12, 9, 12),
      ]),
    );
  });
  it("a recording source uses the same two slots", () => {
    const got = walk(src("recording"), ctx([]), utc(2026, 12, 8), utc(2026, 12, 9));
    assert.deepEqual(isos(got), isos([utc(2026, 12, 8, 10), utc(2026, 12, 8, 12)]));
  });
  it("after 13:00 local the next slot is 11:00 local the next day (22 h later); between the two it is 13:00", () => {
    assert.equal(iso(nextSlot(src(), c, utc(2026, 12, 10, 12))!.at_ms), iso(utc(2026, 12, 11, 10)));
    assert.equal(
      iso(nextSlot(src(), c, utc(2026, 12, 10, 10, 0, 1))!.at_ms),
      iso(utc(2026, 12, 10, 12)),
    );
  });
});

describe("§20.24 lwd-bayern schedule on DST days (Europe/Berlin): the slots follow the local clock", () => {
  it("spring forward 2027-03-28: 03-27 at 10Z/12Z (CET), 03-28 and 03-29 at 09Z/11Z (CEST)", () => {
    const got = walk(src(), ctx([]), utc(2027, 3, 27), utc(2027, 3, 30));
    assert.deepEqual(
      isos(got),
      isos([
        utc(2027, 3, 27, 10),
        utc(2027, 3, 27, 12),
        utc(2027, 3, 28, 9),
        utc(2027, 3, 28, 11),
        utc(2027, 3, 29, 9),
        utc(2027, 3, 29, 11),
      ]),
    );
  });
  it("fall back 2026-10-25: 10-24 at 09Z/11Z (CEST), 10-25 and 10-26 at 10Z/12Z (CET)", () => {
    const got = walk(src(), ctx([]), utc(2026, 10, 24), utc(2026, 10, 27));
    assert.deepEqual(
      isos(got),
      isos([
        utc(2026, 10, 24, 9),
        utc(2026, 10, 24, 11),
        utc(2026, 10, 25, 10),
        utc(2026, 10, 25, 12),
        utc(2026, 10, 26, 10),
        utc(2026, 10, 26, 12),
      ]),
    );
  });
});

describe("§20.24 the round URL at every slot is the station's fixed URL", () => {
  it("every slot the schedule gives over a week maps to exactly [urlOf(2)]", () => {
    const s = src();
    const p = parserFor(s);
    assert.ok(p);
    const d = (ms: number) => new Date(ms).toISOString().slice(0, 10);
    for (const slot of walk(s, ctx([]), utc(2026, 12, 8), utc(2026, 12, 15)))
      assert.deepEqual(
        p.requests(s, d(slot - 14 * 86_400_000), d(slot), slot).map((r) => r.url),
        [urlOf(2)],
        iso(slot),
      );
  });
});

describe("§20.24 restarts: the latest slot of the local day (catch-up), null before 11:00", () => {
  it("before 11:00 local none; 11:00-12:59 the 11:00 slot; from 13:00 the 13:00 slot", () => {
    const s = src();
    assert.equal(nwacLatestSlotToday(s, utc(2026, 12, 10, 9, 59)), null);
    assert.equal(nwacLatestSlotToday(s, utc(2026, 12, 10, 10)), utc(2026, 12, 10, 10));
    assert.equal(nwacLatestSlotToday(s, utc(2026, 12, 10, 11, 59)), utc(2026, 12, 10, 10));
    assert.equal(nwacLatestSlotToday(s, utc(2026, 12, 10, 12)), utc(2026, 12, 10, 12));
    assert.equal(nwacLatestSlotToday(s, utc(2026, 12, 10, 22)), utc(2026, 12, 10, 12));
  });
});
