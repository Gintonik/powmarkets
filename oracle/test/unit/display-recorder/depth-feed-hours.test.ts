// docs/oracle.md §13.3b "hours" (2026-12-05, approved, for the site's measured-so-far line): per depth market
// the feed carries hours: [{at, mm}], the station's valid readings from the window start to min(now, window end),
// at most one per UTC hour (the latest of the hour, its own time), ascending, missing hours absent, display only.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { RawResponse } from "../../../src/adapter.ts";
import { createRecorder, type RecorderMarket } from "../../../src/display-recorder.ts";
import { hourlyReadings, type Snapshot } from "../../../src/depth-snapshots.ts";
import { loadSources, type SourceEntry } from "../../../src/sources.ts";
import { sec, utc } from "../../helpers/checker.ts";
import { fakeFetcher } from "../../helpers/display-recorder.ts";
import { writeDepthSources } from "../../helpers/depth.ts";
import { installOfflineFetch } from "../../helpers/readers.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

// ---------------------------------------------------------------- inputs (as depth-feed.test.ts)

const dir = makeTmpDir("depth-so-far");
const files = writeDepthSources(dir);
const DEPTH = loadSources(files.sources, files.lock);
const S40 = DEPTH.get(40)!; // SNOTEL-like, America/Anchorage (AKST UTC-9), days end 08:00, inches, max_hs 6000

const HEAD = [
  "#------------------------------------------------- WARNING --------------------------------------------",
  "#",
  "# Data for the following site(s) are contained in this file:",
  "#",
  "#\tSNOTEL 1103: Mt. Alyeska, AK",
  "#",
  "# Element Name  Value Type  Function Type  Function Duration  Base Data  Measurement Units  Sensor Depth  Element Code  Description       ",
  "# Snow Depth    Value       None           Instantaneous      N/A        Inches             N/A           SNWD          Total snow depth  ",
  "#",
  "# Mt. Alyeska (1103) ",
  "# Alaska  SNOTEL Site - 1500 ft",
  "#",
  "Date,Snow Depth (in)",
].join("\n");
/** Hourly SNOTEL rows (AKST local) `YYYY-MM-DD HH:00,<in>`. */
const snotelBody = (rows: [string, number][]) =>
  `${HEAD}\n${rows.map(([t, v]) => `${t},${v}`).join("\n")}\n`;
/** Rows 05:00..`last`:00 AKST of `date` at `inches`. */
const around = (date: string, inches: number, last = 10): [string, number][] =>
  Array.from({ length: last - 5 + 1 }, (_, i) => [
    `${date} ${String(5 + i).padStart(2, "0")}:00`,
    inches,
  ]);
function raw(body: string, url: string, status = 200): RawResponse {
  const b = Buffer.from(body, "utf8");
  return {
    url,
    final_url: url,
    status,
    headers: { "content-type": url.endsWith(".json") ? "application/json" : "text/csv" },
    body: b,
    body_sha256: createHash("sha256").update(b).digest("hex"),
    fetched_at_ms: 0,
  };
}

type SoFar = {
  start_mm: number;
  start_at: string;
  now_mm: number;
  now_at: string;
  open_day_mm: number;
  provisional_mm: number;
  provisional: true;
};
type MarketFeed = {
  market_id: string;
  days: Record<string, unknown>[];
  total_mm_reported: number;
  notes: string[];
  so_far?: SoFar | null;
};

function rig(o: { sources: Map<number, SourceEntry>; markets: RecorderMarket[]; start: number }) {
  const clock = { now: o.start };
  const serve: { fn: (url: string) => RawResponse | { error: "network" } } = {
    fn: () => ({ error: "network" }),
  };
  const fetcher = fakeFetcher(
    () => clock.now,
    (u) => serve.fn(u),
  );
  const feedDir = join(makeTmpDir("depth-so-far-out"), "feed");
  const rec = createRecorder({
    stateDir: makeTmpDir("depth-so-far-state"),
    feedDir,
    sources: o.sources,
    parsers: new Map(),
    display: new Map(
      [...o.sources.values()].map((s) => [
        s.id,
        { name: s.resort, place: s.resort, region: s.region },
      ]),
    ),
    markets: () => o.markets,
    fetcher,
    now: () => clock.now,
  });
  const feed = (id: number) =>
    JSON.parse(readFileSync(join(feedDir, `${id}.json`), "utf8")) as Record<string, unknown>;
  return {
    clock,
    serve,
    tick: () => rec.tick(),
    feed,
    market: (id: number, key = "MktD") =>
      (feed(id)["pins_by_market"] as Record<string, MarketFeed>)[key]!,
    close: () => {
      rec.close();
    },
  };
}
const mk = (source_id: number, ws: number, we: number, key = "MktD"): RecorderMarket => ({
  market: key,
  market_id: 41n,
  status: "Trading",
  window_start: sec(ws),
  window_end: sec(we),
  final_seen_at_ms: null,
  notes: [],
  source_id,
});
const akst = (y: number, mo: number, d: number, h: number, mi = 0) => utc(y, mo, d, h + 9, mi);

type Hour = { at: string; mm: number };
const hoursOf = (m: MarketFeed): Hour[] => {
  const h = (m as unknown as { hours?: Hour[] }).hours;
  assert.ok(Array.isArray(h), `no hours array: ${JSON.stringify(m)}`);
  for (const e of h) assert.deepEqual(Object.keys(e).sort(), ["at", "mm"], JSON.stringify(e));
  return h;
};
const pairs = (h: Hour[]) => h.map((e) => [Date.parse(e.at), e.mm]);

describe("§13.3b hours (SNOTEL, source 40): the station's readings over the window so far", () => {
  // Window 2026-12-10 08:00 → 2026-12-12 08:00 AKST.
  const M = mk(40, akst(2026, 12, 10, 8), akst(2026, 12, 12, 8));
  it("from the window start (inclusive) to now, ascending; rows before the window start left out", async () => {
    const r = rig({
      sources: new Map([[40, S40]]),
      markets: [M],
      start: akst(2026, 12, 10, 11, 7),
    });
    const body = snotelBody([...around("2026-12-10", 40), ["2026-12-10 11:00", 42]]);
    r.serve.fn = (u) => raw(body, u);
    await r.tick();
    assert.deepEqual(pairs(hoursOf(r.market(40))), [
      [akst(2026, 12, 10, 8), 1016],
      [akst(2026, 12, 10, 9), 1016],
      [akst(2026, 12, 10, 10), 1016],
      [akst(2026, 12, 10, 11), 1066],
    ]);
    r.close();
  });
  it("the last entry is the feed's depth_now; `at` is an ISO UTC second", async () => {
    const r = rig({
      sources: new Map([[40, S40]]),
      markets: [M],
      start: akst(2026, 12, 10, 11, 7),
    });
    const body = snotelBody([...around("2026-12-10", 40), ["2026-12-10 11:00", 42]]);
    r.serve.fn = (u) => raw(body, u);
    await r.tick();
    const h = hoursOf(r.market(40));
    const dn = r.feed(40)["depth_now"] as { mm: number; at: string };
    assert.deepEqual(h[h.length - 1], { at: dn.at, mm: dn.mm });
    for (const e of h) assert.match(e.at, /^\d{4}-\d\d-\d\dT\d\d:00:00Z$/);
    r.close();
  });
  it("invalid readings are left out (above max_hs_mm), -50..0 mm reads as 0, missing hours are absent (no nulls)", async () => {
    const r = rig({
      sources: new Map([[40, S40]]),
      markets: [M],
      start: akst(2026, 12, 10, 14, 7),
    });
    const body = snotelBody([
      ["2026-12-10 08:00", 40],
      ["2026-12-10 09:00", 300],
      ["2026-12-10 10:00", -1],
      ["2026-12-10 13:00", 41],
    ]);
    r.serve.fn = (u) => raw(body, u);
    await r.tick();
    assert.deepEqual(pairs(hoursOf(r.market(40))), [
      [akst(2026, 12, 10, 8), 1016],
      [akst(2026, 12, 10, 10), 0],
      [akst(2026, 12, 10, 13), 1041],
    ]);
    r.close();
  });
  it("after the window end: readings up to the window end only (end inclusive), kept while the market is listed", async () => {
    const r = rig({
      sources: new Map([[40, S40]]),
      markets: [M],
      start: akst(2026, 12, 12, 11, 7),
    });
    const body = snotelBody([
      ...around("2026-12-11", 41),
      ...around("2026-12-12", 43),
      ["2026-12-12 11:00", 44],
    ]);
    r.serve.fn = (u) => raw(body, u);
    await r.tick();
    const h = pairs(hoursOf(r.market(40)));
    assert.equal(h[h.length - 1]?.[0], akst(2026, 12, 12, 8), "last = the window end");
    assert.ok(h.every(([t]) => t! >= akst(2026, 12, 10, 8) && t! <= akst(2026, 12, 12, 8)));
    assert.equal(h.length, 6 + 4, "12-11 05..10 and 12-12 05..08");
    r.close();
  });
  it("no readings yet: an empty array, never null", async () => {
    const r = rig({
      sources: new Map([[40, S40]]),
      markets: [M],
      start: akst(2026, 12, 10, 11, 7),
    });
    r.serve.fn = () => ({ error: "network" });
    await r.tick();
    assert.deepEqual(hoursOf(r.market(40)), []);
    r.close();
  });
  it("names no station: only `at` and `mm` per entry", async () => {
    const r = rig({
      sources: new Map([[40, S40]]),
      markets: [M],
      start: akst(2026, 12, 10, 11, 7),
    });
    const body = snotelBody([...around("2026-12-10", 40), ["2026-12-10 11:00", 42]]);
    r.serve.fn = (u) => raw(body, u);
    await r.tick();
    const text = JSON.stringify(hoursOf(r.market(40)));
    assert.ok(!text.includes("1103") && !/alyeska/i.test(text), text);
    r.close();
  });
});

describe("§13.3b hours: hourlyReadings (pure)", () => {
  const snap = (captured: number, rows: [number, number][]): Snapshot => ({
    stamp: String(captured),
    captured,
    files: [],
    rows: new Map(rows.map(([t, mm]) => [t, { mm, from: "f" }])),
    times: new Set(rows.map(([t]) => t)),
    dropped: 0,
  });
  const H = 3_600_000;
  const T0 = utc(2026, 12, 10, 0);
  it("one per UTC hour: the latest reading of the hour, with its own time", () => {
    const sn = snap(T0 + 5 * H, [
      [T0, 100],
      [T0 + 10 * 60_000, 110],
      [T0 + 50 * 60_000, 120],
      [T0 + H + 30 * 60_000, 130],
    ]);
    assert.deepEqual(hourlyReadings([sn], T0, T0 + 5 * H, 6000, 100), [
      { at_ms: T0 + 50 * 60_000, mm: 120 },
      { at_ms: T0 + H + 30 * 60_000, mm: 130 },
    ]);
  });
  it("a row time in several snapshots takes the newest snapshot's value", () => {
    const a = snap(T0 + 2 * H, [[T0 + H, 100]]);
    const b = snap(T0 + 3 * H, [[T0 + H, 105]]);
    assert.deepEqual(hourlyReadings([a, b], T0, T0 + 5 * H, 6000, 100), [
      { at_ms: T0 + H, mm: 105 },
    ]);
  });
  it("bounds are inclusive; the limit keeps the newest entries; limit 0 gives none", () => {
    const sn = snap(
      T0 + 9 * H,
      [0, 1, 2, 3, 4].map((k) => [T0 + k * H, 100 + k] as [number, number]),
    );
    assert.deepEqual(
      hourlyReadings([sn], T0 + H, T0 + 3 * H, 6000, 100).map((r) => r.mm),
      [101, 102, 103],
    );
    assert.deepEqual(
      hourlyReadings([sn], T0, T0 + 4 * H, 6000, 2).map((r) => r.mm),
      [103, 104],
    );
    assert.deepEqual(hourlyReadings([sn], T0, T0 + 4 * H, 6000, 0), []);
  });
  it("validity: below -50 mm or above max_hs left out; -50..0 reads as 0", () => {
    const sn = snap(T0 + 9 * H, [
      [T0, -51],
      [T0 + H, -50],
      [T0 + 2 * H, 6001],
      [T0 + 3 * H, 6000],
    ]);
    assert.deepEqual(hourlyReadings([sn], T0, T0 + 9 * H, 6000, 100), [
      { at_ms: T0 + H, mm: 0 },
      { at_ms: T0 + 3 * H, mm: 6000 },
    ]);
  });
});

describe("§13.3b hours: bounds and the feed size cap", () => {
  it("a NaN row time is left out, never thrown; a merged map is accepted as input", () => {
    const T0 = utc(2026, 12, 10, 0);
    const m = new Map<number, number>([
      [Number.NaN, 100],
      [T0, 200],
    ]);
    assert.deepEqual(hourlyReadings(m, T0, T0 + 3_600_000, 6000, 10), [{ at_ms: T0, mm: 200 }]);
  });
  it("at most 24 x 14 + 1 entries per market, the newest kept (a 30-day window)", async () => {
    const M = mk(40, akst(2026, 11, 20, 8), akst(2026, 12, 20, 8));
    const r = rig({
      sources: new Map([[40, S40]]),
      markets: [M],
      start: akst(2026, 12, 14, 11, 7),
    });
    const rows: [string, number][] = [];
    for (let d = 20; d <= 44; d++) {
      const date = d <= 30 ? `2026-11-${d}` : `2026-12-${String(d - 30).padStart(2, "0")}`;
      for (let h = 0; h < 24; h++) {
        if (d === 44 && h > 11) break;
        rows.push([`${date} ${String(h).padStart(2, "0")}:00`, 40]);
      }
    }
    r.serve.fn = (u) => raw(snotelBody(rows), u);
    await r.tick();
    const h = pairs(hoursOf(r.market(40)));
    assert.equal(h.length, 24 * 14 + 1);
    assert.equal(h[h.length - 1]?.[0], akst(2026, 12, 14, 11), "the newest is kept");
    r.close();
  });
  it("many markets on one station: hours are trimmed so the feed fits; days, so_far and depth_now stay", async () => {
    const keys = Array.from({ length: 30 }, (_, i) => `Mkt${String(i).padStart(2, "0")}`);
    const markets = keys.map((k) => mk(40, akst(2026, 12, 1, 8), akst(2026, 12, 20, 8), k));
    const r = rig({ sources: new Map([[40, S40]]), markets, start: akst(2026, 12, 14, 11, 7) });
    const rows: [string, number][] = [];
    for (let d = 1; d <= 14; d++)
      for (let h = 0; h < 24; h++) {
        if (d === 14 && h > 11) break;
        rows.push([
          `2026-12-${String(d).padStart(2, "0")} ${String(h).padStart(2, "0")}:00`,
          40 + (d === 14 && h === 11 ? 2 : 0),
        ]);
      }
    r.serve.fn = (u) => raw(snotelBody(rows), u);
    await r.tick();
    const feed = r.feed(40);
    assert.ok(feed["depth_now"] !== null, "depth_now kept");
    for (const k of keys) {
      const m = r.market(40, k);
      const h = hoursOf(m);
      assert.ok(h.length < 24 * 13, `${k}: hours trimmed (${h.length})`);
      assert.ok(m.days.length > 0, `${k}: days kept`);
      assert.ok(m.so_far !== null && m.so_far !== undefined, `${k}: so_far kept`);
    }
    r.close();
  });
});
