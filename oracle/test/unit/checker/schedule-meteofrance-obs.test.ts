// docs/oracle.md §20.22 "Slots (checkers)": for network `meteofrance-obs` the checker schedule has two slots per
// day, 11:00 and 13:00 in the entry's tz (Europe/Paris), as `nwac` (§20.18); no other checker requests (no hourly
// rounds, no §20.14.2 15-min anchor bursts). DST days included. Each 11:00 round asks for the five URLs of that
// local day's anchor (a − 120 min … a + 120 min, whole hours, in UTC). Pure: nextSlot(src, ctx, afterMs) walked over
// a span, as schedule-nwac.test.ts does. Source 570 (auto, station 74056405) of test/helpers/meteofrance-obs.ts,
// loaded by the real loader. Written from the spec only.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { parserFor } from "../../../src/adapter.ts";
import { nextSlot, type ScheduleCtx } from "../../../src/schedule.ts";
import { loadSources, type SourceEntry } from "../../../src/sources.ts";
import { lockFor, writeDepthSources } from "../../helpers/depth.ts";
import { MF_AUTO_ID, anchorUrls, mfAutoEntry, mfDoc, utc } from "../../helpers/meteofrance-obs.ts";
import { installOfflineFetch } from "../../helpers/readers.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

let cached: SourceEntry | null = null;
function src(): SourceEntry {
  if (cached === null) {
    const d = mfDoc([mfAutoEntry()]);
    const f = writeDepthSources(makeTmpDir("mf-schedule"), d, lockFor(d));
    const e = loadSources(f.sources, f.lock).get(MF_AUTO_ID);
    assert.ok(e, "entry 570 loaded");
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

describe("§20.22 schedule: 11:00 and 13:00 Europe/Paris, nothing else (winter, CET = UTC+1)", () => {
  // market 2026-12-09 08:00 → 2026-12-11 08:00 CET: anchors 07:00Z on 12-09, 12-10, 12-11
  const c = ctx([{ ws: utc(2026, 12, 9, 7), we: utc(2026, 12, 11, 7) }]);
  it("2026-12-08 00:00Z … 2026-12-13 00:00Z: 10:00Z and 12:00Z each day, 10 slots", () => {
    const got = walk(src(), c, utc(2026, 12, 8), utc(2026, 12, 13));
    const want: number[] = [];
    for (const d of [8, 9, 10, 11, 12]) want.push(utc(2026, 12, d, 10), utc(2026, 12, d, 12));
    assert.deepEqual(isos(got), isos(want));
  });
  it("no hourly slots and no anchor bursts (nothing at a + 120 min = 09:00Z, 09:15Z … 11:00Z)", () => {
    const got = new Set(walk(src(), c, utc(2026, 12, 9), utc(2026, 12, 12)));
    for (const d of [9, 10, 11]) {
      for (const h of [7, 8, 9, 11, 13])
        assert.ok(!got.has(utc(2026, 12, d, h)), `${String(h)}:00Z on ${String(d)}`);
      for (const m of [15, 30, 45]) assert.ok(!got.has(utc(2026, 12, d, 9, m)));
    }
  });
  it("without any market: still exactly the two daily slots", () => {
    assert.deepEqual(
      isos(walk(src(), ctx([]), utc(2026, 12, 8), utc(2026, 12, 10))),
      isos([
        utc(2026, 12, 8, 10),
        utc(2026, 12, 8, 12),
        utc(2026, 12, 9, 10),
        utc(2026, 12, 9, 12),
      ]),
    );
  });
  it("after 13:00 local the next slot is 11:00 local the next day; between them it is 13:00", () => {
    assert.equal(iso(nextSlot(src(), c, utc(2026, 12, 10, 12))!.at_ms), iso(utc(2026, 12, 11, 10)));
    assert.equal(
      iso(nextSlot(src(), c, utc(2026, 12, 10, 10, 0, 1))!.at_ms),
      iso(utc(2026, 12, 10, 12)),
    );
  });
  it("at most 2 slots in any local day (≤ 10 calls per checker per station per day, §20.22 budget)", () => {
    const got = walk(src(), c, utc(2026, 12, 1), utc(2026, 12, 31));
    const perDay = new Map<string, number>();
    for (const t of got) {
      const k = iso(t + 3_600_000).slice(0, 10); // CET local date
      perDay.set(k, (perDay.get(k) ?? 0) + 1);
    }
    for (const [d, n] of perDay) assert.ok(n <= 2, `${d}: ${String(n)} slots`);
  });
});

describe("§20.22 schedule on DST days (Europe/Paris)", () => {
  it("spring forward 2027-03-28: 03-27 at 10Z/12Z (CET), 03-28 and 03-29 at 09Z/11Z (CEST)", () => {
    const c = ctx([{ ws: utc(2027, 3, 27, 7), we: utc(2027, 3, 30, 6) }]);
    assert.deepEqual(
      isos(walk(src(), c, utc(2027, 3, 27), utc(2027, 3, 30))),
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
    const c = ctx([{ ws: utc(2026, 10, 24, 6), we: utc(2026, 10, 27, 7) }]);
    assert.deepEqual(
      isos(walk(src(), c, utc(2026, 10, 24), utc(2026, 10, 27))),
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

describe("§20.22 the 11:00 round's requests: the five URLs of that local day's anchor", () => {
  const reqs = (slot: number) => {
    const s = src();
    const p = parserFor(s);
    assert.ok(p);
    const d = (ms: number) => new Date(ms).toISOString().slice(0, 10);
    return p.requests(s, d(slot - 14 * 86_400_000), d(slot), slot).map((r) => r.url);
  };
  for (const [label, slot, anchor] of [
    ["11:00 CET on 2026-12-10", utc(2026, 12, 10, 10), utc(2026, 12, 10, 7)],
    ["11:00 CEST on 2027-03-28 (DST day)", utc(2027, 3, 28, 9), utc(2027, 3, 28, 6)],
    ["11:00 CET on 2026-10-25 (DST day)", utc(2026, 10, 25, 10), utc(2026, 10, 25, 7)],
    ["11:00 CET on 2027-01-01", utc(2027, 1, 1, 10), utc(2027, 1, 1, 7)],
  ] as const)
    it(`${label}: five requests, 06:00–10:00 local in UTC, oldest first`, () => {
      assert.deepEqual(reqs(slot), anchorUrls(anchor));
    });
  it("every 11:00 slot over a week maps to exactly its day's five URLs", () => {
    const c = ctx([{ ws: utc(2026, 12, 9, 7), we: utc(2026, 12, 11, 7) }]);
    for (const slot of walk(src(), c, utc(2026, 12, 8), utc(2026, 12, 15)))
      if (new Date(slot).getUTCHours() === 10) {
        const day = Date.UTC(
          new Date(slot).getUTCFullYear(),
          new Date(slot).getUTCMonth(),
          new Date(slot).getUTCDate(),
          7,
        );
        assert.deepEqual(reqs(slot), anchorUrls(day), iso(slot));
      }
  });
  it("ends_at 08:00 (the latest allowed): the 11:00 round asks for 06:00–10:00 local (05Z … 09Z)", () => {
    // ends_at 08:00 (the latest allowed): anchor 07:00Z in winter, last hour 09:00Z = 10:00 local, published by the 11:00 slot.
    const s9 = (() => {
      const e = mfAutoEntry();
      e["day"] = { tz: "Europe/Paris", ends_at: "08:00", label: "end" };
      const d = mfDoc([e]);
      const f = writeDepthSources(makeTmpDir("mf-schedule-9"), d, lockFor(d));
      return loadSources(f.sources, f.lock).get(MF_AUTO_ID)!;
    })();
    const p = parserFor(s9)!;
    const urls = p
      .requests(s9, "2026-11-26", "2026-12-10", utc(2026, 12, 10, 10))
      .map((r) => r.url);
    assert.deepEqual(urls, anchorUrls(utc(2026, 12, 10, 7)));
  });
});
