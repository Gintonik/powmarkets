// docs/oracle.md §20.23 "Request rate": for network lwd-smet the checker schedule has exactly two slots per day,
// 11:00 and 13:00 in the entry's tz (Europe/Vienna here), no hourly rounds and no 15-minute bursts, DST days
// included; each slot asks for the one endpoint. Written from the spec only.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { parserFor } from "../../../src/adapter.ts";
import { nextSlot, type ScheduleCtx } from "../../../src/schedule.ts";
import { loadSources, type SourceEntry } from "../../../src/sources.ts";
import { lockFor, writeDepthSources } from "../../helpers/depth.ts";
import { TIROL_AUTO_ID, lwdAutoEntry, lwdDoc, utc } from "../../helpers/lwd-smet.ts";
import { installOfflineFetch } from "../../helpers/readers.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

let cached: SourceEntry | null = null;
function src(): SourceEntry {
  if (cached === null) {
    const d = lwdDoc([lwdAutoEntry()]);
    const f = writeDepthSources(makeTmpDir("lwd-schedule"), d, lockFor(d));
    cached = loadSources(f.sources, f.lock).get(TIROL_AUTO_ID)!;
  }
  return cached;
}
const sec = (ms: number): bigint => BigInt(Math.floor(ms / 1000));
const ctx = (markets: { ws: number; we: number }[]): ScheduleCtx => ({
  learned: null,
  markets: markets.map((m) => ({ window_start: sec(m.ws), window_end: sec(m.we), final: false })),
  first_fetch_ms: null,
  hasDay: () => false,
});
function walk(c: ScheduleCtx, from: number, to: number): string[] {
  const out: string[] = [];
  let t = from;
  for (let guard = 0; guard < 5000; guard++) {
    const x = nextSlot(src(), c, t);
    if (x === null || x.at_ms > to) break;
    assert.ok(x.at_ms > t);
    out.push(new Date(x.at_ms).toISOString());
    t = x.at_ms;
  }
  return out;
}
const iso = (xs: number[]) => xs.map((x) => new Date(x).toISOString());

describe("§20.23 lwd-smet schedule: 11:00 and 13:00 Europe/Vienna, nothing else", () => {
  const c = ctx([{ ws: utc(2026, 12, 9, 7), we: utc(2026, 12, 11, 7) }]);
  it("winter (CET = UTC+1): 10:00Z and 12:00Z each day, with or without a market", () => {
    const want: number[] = [];
    for (const d of [8, 9, 10, 11]) want.push(utc(2026, 12, d, 10), utc(2026, 12, d, 12));
    assert.deepEqual(walk(c, utc(2026, 12, 8), utc(2026, 12, 12)), iso(want));
    assert.deepEqual(walk(ctx([]), utc(2026, 12, 8), utc(2026, 12, 12)), iso(want));
  });
  it("no hourly slot and no anchor burst (nothing at 09:00Z = a + 120 min, nor 09:15Z, 09:30Z, 11:00Z)", () => {
    const got = new Set(walk(c, utc(2026, 12, 9), utc(2026, 12, 12)));
    for (const d of [9, 10, 11])
      for (const [h, m] of [
        [9, 0],
        [9, 15],
        [9, 30],
        [11, 0],
        [8, 0],
      ] as const)
        assert.ok(!got.has(new Date(utc(2026, 12, d, h, m)).toISOString()));
  });
  it("DST: spring forward 2027-03-28 (Vienna): 03-27 at 10Z/12Z, 03-28 at 09Z/11Z", () => {
    const got = walk(ctx([]), utc(2027, 3, 27), utc(2027, 3, 29));
    assert.deepEqual(
      got,
      iso([utc(2027, 3, 27, 10), utc(2027, 3, 27, 12), utc(2027, 3, 28, 9), utc(2027, 3, 28, 11)]),
    );
  });
  it("DST: fall back 2026-10-25: 10-24 at 09Z/11Z, 10-25 at 10Z/12Z", () => {
    const got = walk(ctx([]), utc(2026, 10, 24), utc(2026, 10, 26));
    assert.deepEqual(
      got,
      iso([
        utc(2026, 10, 24, 9),
        utc(2026, 10, 24, 11),
        utc(2026, 10, 25, 10),
        utc(2026, 10, 25, 12),
      ]),
    );
  });
});

describe("§20.23 lwd-smet round: one request, the entry endpoint", () => {
  it("every slot maps to exactly [endpoint]", () => {
    const s = src();
    const p = parserFor(s);
    assert.ok(p);
    for (const slot of [utc(2026, 12, 10, 10), utc(2026, 12, 10, 12), utc(2027, 3, 28, 9)])
      assert.deepEqual(p.requests(s, "2026-12-01", "2026-12-10", slot), [{ url: s.endpoint }]);
  });
});
