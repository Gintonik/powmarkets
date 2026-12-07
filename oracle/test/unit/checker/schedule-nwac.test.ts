// docs/oracle.md §20.18 "Request rate": for network `nwac` the checker schedule has exactly
// two slots per day, 11:00 and 13:00 in the entry's `tz`; no hourly rounds (and so no §20.14.2 15-min anchor
// bursts either: "two slots per day"). DST days included. Each round's URL: to = the slot floored to the hour
// (the 11:00 slot → 11:00 local in UTC), from = to − 32 h. Pure: nextSlot(src, ctx, afterMs) walked over a span,
// as test/unit/checker/schedule-depth.test.ts does. Source 560 (auto, station 27, America/Los_Angeles) of
// test/helpers/nwac.ts, loaded by the real loader. Written from the spec only.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { parserFor } from "../../../src/adapter.ts";
import { nextSlot, type ScheduleCtx } from "../../../src/schedule.ts";
import { loadSources, type SourceEntry } from "../../../src/sources.ts";
import { lockFor, writeDepthSources } from "../../helpers/depth.ts";
import { NWAC_AUTO_ID, nwacAutoEntry, nwacDoc, nwacUrlAt, utc } from "../../helpers/nwac.ts";
import { installOfflineFetch } from "../../helpers/readers.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

let cached: SourceEntry | null = null;
function src(): SourceEntry {
  if (cached === null) {
    const d = nwacDoc([nwacAutoEntry()]);
    const f = writeDepthSources(makeTmpDir("nwac-schedule"), d, lockFor(d));
    const e = loadSources(f.sources, f.lock).get(NWAC_AUTO_ID);
    assert.ok(e, "entry 560 loaded");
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

describe("§20.18 nwac schedule: 11:00 and 13:00 America/Los_Angeles, nothing else (winter, PST = UTC−8)", () => {
  // market 2026-12-09 08:00 → 2026-12-11 08:00 PST: anchors 16:00Z on 12-09, 12-10, 12-11
  const c = ctx([{ ws: utc(2026, 12, 9, 16), we: utc(2026, 12, 11, 16) }]);
  it("2026-12-08 00:00Z … 2026-12-13 00:00Z: 19:00Z and 21:00Z each day, 10 slots", () => {
    const got = walk(src(), c, utc(2026, 12, 8), utc(2026, 12, 13));
    const want: number[] = [];
    for (const d of [8, 9, 10, 11, 12]) want.push(utc(2026, 12, d, 19), utc(2026, 12, d, 21));
    assert.deepEqual(isos(got), isos(want));
  });
  it("no hourly slots and no 15-min anchor bursts (nothing at a + 120 min = 18:00Z, nor 18:15Z … 20:00Z)", () => {
    const got = new Set(walk(src(), c, utc(2026, 12, 9), utc(2026, 12, 12)));
    for (const d of [9, 10, 11]) {
      assert.ok(!got.has(utc(2026, 12, d, 18)), `18:00Z on ${String(d)}`);
      for (const m of [15, 30, 45]) assert.ok(!got.has(utc(2026, 12, d, 18, m)));
      assert.ok(!got.has(utc(2026, 12, d, 20)), `20:00Z on ${String(d)}`);
      assert.ok(!got.has(utc(2026, 12, d, 17)));
    }
  });
  it("without any market: still exactly the two daily slots", () => {
    const got = walk(src(), ctx([]), utc(2026, 12, 8), utc(2026, 12, 10));
    assert.deepEqual(
      isos(got),
      isos([
        utc(2026, 12, 8, 19),
        utc(2026, 12, 8, 21),
        utc(2026, 12, 9, 19),
        utc(2026, 12, 9, 21),
      ]),
    );
  });
  it("after 13:00 local the next slot is 11:00 local the next day (22 h later)", () => {
    const x = nextSlot(src(), c, utc(2026, 12, 10, 21));
    assert.equal(x && iso(x.at_ms), iso(utc(2026, 12, 11, 19)));
  });
  it("between the two slots the next is 13:00 local", () => {
    const x = nextSlot(src(), c, utc(2026, 12, 10, 19, 0, 1));
    assert.equal(x && iso(x.at_ms), iso(utc(2026, 12, 10, 21)));
  });
});

describe("§20.18 nwac schedule on DST days (America/Los_Angeles)", () => {
  it("spring forward 2027-03-14: 03-13 at 19Z/21Z (PST), 03-14 and 03-15 at 18Z/20Z (PDT)", () => {
    const c = ctx([{ ws: utc(2027, 3, 13, 16), we: utc(2027, 3, 16, 15) }]);
    const got = walk(src(), c, utc(2027, 3, 13), utc(2027, 3, 16));
    assert.deepEqual(
      isos(got),
      isos([
        utc(2027, 3, 13, 19),
        utc(2027, 3, 13, 21),
        utc(2027, 3, 14, 18),
        utc(2027, 3, 14, 20),
        utc(2027, 3, 15, 18),
        utc(2027, 3, 15, 20),
      ]),
    );
  });
  it("fall back 2026-11-01: 10-31 at 18Z/20Z (PDT), 11-01 and 11-02 at 19Z/21Z (PST)", () => {
    const c = ctx([{ ws: utc(2026, 10, 31, 15), we: utc(2026, 11, 3, 16) }]);
    const got = walk(src(), c, utc(2026, 10, 31), utc(2026, 11, 3));
    assert.deepEqual(
      isos(got),
      isos([
        utc(2026, 10, 31, 18),
        utc(2026, 10, 31, 20),
        utc(2026, 11, 1, 19),
        utc(2026, 11, 1, 21),
        utc(2026, 11, 2, 19),
        utc(2026, 11, 2, 21),
      ]),
    );
  });
});

describe("§20.18 the round URL at the slots: to = 11:00 (or 13:00) local in UTC, from = to − 32 h", () => {
  const reqs = (slot: number) => {
    const s = src();
    const p = parserFor(s);
    assert.ok(p);
    const d = (ms: number) => new Date(ms).toISOString().slice(0, 10);
    return p.requests(s, d(slot - 14 * 86_400_000), d(slot), slot).map((r) => r.url);
  };
  for (const [label, slot, to] of [
    ["11:00 PST on 2026-12-10", utc(2026, 12, 10, 19), "2026-12-10T19%3A00%3A00.000Z"],
    ["13:00 PST on 2026-12-10", utc(2026, 12, 10, 21), "2026-12-10T21%3A00%3A00.000Z"],
    ["11:00 PDT on 2027-03-14 (DST day)", utc(2027, 3, 14, 18), "2027-03-14T18%3A00%3A00.000Z"],
    ["11:00 PST on 2026-11-01 (DST day)", utc(2026, 11, 1, 19), "2026-11-01T19%3A00%3A00.000Z"],
  ] as const)
    it(`${label}: one request, to=${to}`, () => {
      const got = reqs(slot);
      assert.deepEqual(got, [nwacUrlAt(27, slot)]);
      assert.ok(got[0]!.includes(`&to=${to}&`), got[0]);
    });
  it("every slot the schedule gives over a week maps to exactly that one URL", () => {
    const c = ctx([{ ws: utc(2026, 12, 9, 16), we: utc(2026, 12, 11, 16) }]);
    for (const slot of walk(src(), c, utc(2026, 12, 8), utc(2026, 12, 15)))
      assert.deepEqual(reqs(slot), [nwacUrlAt(27, slot)], iso(slot));
  });
});
