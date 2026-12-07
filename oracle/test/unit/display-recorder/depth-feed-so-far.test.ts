// docs/oracle.md §13.3b "Provisional so far" (2026-12-03, owner bug: depth markets showed "0 cm so far" until a
// day closed). Per open depth market the feed carries `so_far: {start_mm, start_at, now_mm, now_at, open_day_mm,
// provisional_mm, provisional: true} | null`: the start anchor of the open measuring day (window start for day 1,
// else the end anchor of the last completed day) computed exactly like depth-anchors (§20.10 snapshot rule, §20.3
// lower median); now = the latest valid reading newer than start_at; open_day_mm = max(0, now − start) with the
// 20 mm floor (§20.3) and null so_far above 1000 mm; provisional_mm = total_mm_reported + open_day_mm. Null before
// start_at + 120 min, with an incomplete anchor, after the window end, or with no reading newer than start_at.
// PARITY: so_far.start_mm equals the depth-anchors value for the same snapshots.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { RawResponse } from "../../../src/adapter.ts";
import type { AdminIo } from "../../../src/admin/shared.ts";
import { createRecorder, type RecorderMarket } from "../../../src/display-recorder.ts";
import { loadSources, type SourceEntry } from "../../../src/sources.ts";
import { runTool } from "../../helpers/admin.ts";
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
const S42 = DEPTH.get(42)!; // JMA-like, Asia/Tokyo, days end 08:00, cm
const JMA_TEMPLATE = S42.endpoint;
const jmaUrl = (block: string) => JMA_TEMPLATE.replace("YYYYMMDD_HH", block);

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
/** JMA point JSON (station 12471) with hourly `snow` (cm) at the given JST hours. */
const jmaBody = (date: string, hours: [number, number][]) =>
  JSON.stringify(
    Object.fromEntries(
      hours.map(([h, cm]) => [
        `${date}${String(h).padStart(2, "0")}0000`,
        { prefNumber: 12, observationNumber: 471, snow: [cm, 0], temp: [-3.1, 0] },
      ]),
    ),
  );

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

const SO_FAR_KEYS = [
  "now_at",
  "now_mm",
  "open_day_mm",
  "provisional",
  "provisional_mm",
  "start_at",
  "start_mm",
].sort();
/** so_far is present (not undefined), non-null, has exactly the spec's keys and the wanted values. */
function soFarOk(
  m: MarketFeed,
  want: {
    start_mm: number;
    start_at: number;
    now_mm: number;
    now_at: number;
    open_day_mm: number;
    provisional_mm: number;
  },
) {
  assert.ok("so_far" in m, `no so_far key: ${JSON.stringify(m)}`);
  const s = m.so_far;
  assert.ok(s !== null && s !== undefined, `so_far is null: ${JSON.stringify(m)}`);
  assert.deepEqual(Object.keys(s).sort(), SO_FAR_KEYS, JSON.stringify(s));
  assert.equal(s.provisional, true);
  assert.equal(s.start_mm, want.start_mm, "start_mm");
  assert.equal(typeof s.start_at, "string");
  assert.equal(Date.parse(s.start_at), want.start_at, `start_at ${s.start_at}`);
  assert.equal(s.now_mm, want.now_mm, "now_mm");
  assert.equal(typeof s.now_at, "string");
  assert.equal(Date.parse(s.now_at), want.now_at, `now_at ${s.now_at}`);
  assert.equal(s.open_day_mm, want.open_day_mm, "open_day_mm");
  assert.equal(s.provisional_mm, want.provisional_mm, "provisional_mm");
  assert.equal(
    s.provisional_mm,
    m.total_mm_reported + s.open_day_mm,
    "provisional = total + open day",
  );
}
/** so_far is present as an explicit null (the spec's `| null`). */
function soFarNull(m: MarketFeed, why: string) {
  assert.ok("so_far" in m, `${why}: no so_far key: ${JSON.stringify(m)}`);
  assert.equal(m.so_far, null, `${why}: ${JSON.stringify(m.so_far)}`);
}

// ---------------------------------------------------------------- SNOTEL

describe("§13.3b so_far (SNOTEL, source 40): day 1 starts at the window start", () => {
  // Window 2026-12-10 08:00 → 2026-12-12 08:00 AKST (17:00Z): days 2026-12-11, 2026-12-12.
  const M = mk(40, akst(2026, 12, 10, 8), akst(2026, 12, 12, 8));
  it("11:07 AKST on day 1: start = window-start anchor 1016 (40 in), now 1066 (42 in at 11:00), open day 50, provisional 50", async () => {
    const r = rig({
      sources: new Map([[40, S40]]),
      markets: [M],
      start: akst(2026, 12, 10, 11, 7),
    });
    const body = snotelBody([...around("2026-12-10", 40), ["2026-12-10 11:00", 42]]);
    r.serve.fn = (u) => raw(body, u);
    await r.tick();
    const m = r.market(40);
    assert.deepEqual(m.days, [], "no completed day yet");
    assert.equal(m.total_mm_reported, 0);
    soFarOk(m, {
      start_mm: 1016,
      start_at: akst(2026, 12, 10, 8),
      now_mm: 1066,
      now_at: akst(2026, 12, 10, 11),
      open_day_mm: 50,
      provisional_mm: 50,
    });
    r.close();
  });
  it("now = the feed's depth_now (the latest valid reading)", async () => {
    const r = rig({
      sources: new Map([[40, S40]]),
      markets: [M],
      start: akst(2026, 12, 10, 11, 7),
    });
    const body = snotelBody([...around("2026-12-10", 40), ["2026-12-10 11:00", 42]]);
    r.serve.fn = (u) => raw(body, u);
    await r.tick();
    const s = r.market(40).so_far!;
    const dn = r.feed(40)["depth_now"] as { mm: number; at: string };
    assert.equal(s.now_mm, dn.mm);
    assert.equal(Date.parse(s.now_at), Date.parse(dn.at));
    r.close();
  });
  it("null before start_at + 120 min: at 09:37 AKST (rows to 09:00) the start anchor is not known", async () => {
    const r = rig({
      sources: new Map([[40, S40]]),
      markets: [M],
      start: akst(2026, 12, 10, 9, 37),
    });
    const body = snotelBody(around("2026-12-10", 42, 9));
    r.serve.fn = (u) => raw(body, u);
    await r.tick();
    soFarNull(r.market(40), "before a + 120 min");
    r.close();
  });
  it("null with an incomplete anchor: only one valid reading in 06:00–10:00 (few), even with a later reading", async () => {
    const r = rig({
      sources: new Map([[40, S40]]),
      markets: [M],
      start: akst(2026, 12, 10, 11, 7),
    });
    const body = snotelBody([
      ["2026-12-10 05:00", 40],
      ["2026-12-10 10:00", 40],
      ["2026-12-10 11:00", 42],
    ]);
    r.serve.fn = (u) => raw(body, u);
    await r.tick();
    soFarNull(r.market(40), "incomplete anchor");
    r.close();
  });
  it("null with an incomplete anchor: values too spread (no half within 100 mm of the lower median)", async () => {
    const r = rig({
      sources: new Map([[40, S40]]),
      markets: [M],
      start: akst(2026, 12, 10, 11, 7),
    });
    // 06..10: 10, 20, 30, 40, 50 in = 254, 508, 762, 1016, 1270: lower median 762, only itself within 100 mm.
    const body = snotelBody([
      ["2026-12-10 06:00", 10],
      ["2026-12-10 07:00", 20],
      ["2026-12-10 08:00", 30],
      ["2026-12-10 09:00", 40],
      ["2026-12-10 10:00", 50],
      ["2026-12-10 11:00", 51],
    ]);
    r.serve.fn = (u) => raw(body, u);
    await r.tick();
    soFarNull(r.market(40), "spread anchor");
    r.close();
  });
  it("null when no valid reading is newer than start_at (rows after 08:00 above max_hs_mm)", async () => {
    const r = rig({
      sources: new Map([[40, S40]]),
      markets: [M],
      start: akst(2026, 12, 10, 11, 7),
    });
    // 06, 07, 08 valid at 40 in → anchor 1016 (n = 3); 09–11 at 300 in = 7620 mm > 6000: invalid but present,
    // so the snapshot reaches a + 120 min; the latest valid reading is the 08:00 one = start_at itself.
    const body = snotelBody([
      ["2026-12-10 06:00", 40],
      ["2026-12-10 07:00", 40],
      ["2026-12-10 08:00", 40],
      ["2026-12-10 09:00", 300],
      ["2026-12-10 10:00", 300],
      ["2026-12-10 11:00", 300],
    ]);
    r.serve.fn = (u) => raw(body, u);
    await r.tick();
    soFarNull(r.market(40), "no reading newer than start_at");
    r.close();
  });
});

describe("§13.3b so_far (SNOTEL): after a completed day the start is that day's end anchor", () => {
  const M = mk(40, akst(2026, 12, 10, 8), akst(2026, 12, 12, 8));
  it("day 1 = 25 (1016 → 1041); open day from 1041 to 1092 (43 in at 11:00) = 51; provisional 76", async () => {
    const r = rig({
      sources: new Map([[40, S40]]),
      markets: [M],
      start: akst(2026, 12, 11, 11, 7),
    });
    const body = snotelBody([
      ...around("2026-12-10", 40),
      ["2026-12-10 11:00", 40],
      ...around("2026-12-11", 41),
      ["2026-12-11 11:00", 43],
    ]);
    r.serve.fn = (u) => raw(body, u);
    await r.tick();
    const m = r.market(40);
    assert.deepEqual(
      m.days.map((d) => [d["day"], d["mm"], d["end_mm"]]),
      [["2026-12-11", 25, 1041]],
    );
    assert.equal(m.total_mm_reported, 25);
    soFarOk(m, {
      start_mm: 1041,
      start_at: akst(2026, 12, 11, 8),
      now_mm: 1092,
      now_at: akst(2026, 12, 11, 11),
      open_day_mm: 51,
      provisional_mm: 76,
    });
    assert.equal(
      m.so_far!.start_mm,
      m.days[0]!["end_mm"],
      "start = the completed day's end anchor",
    );
    r.close();
  });
  it("the start anchor follows the first-snapshot rule: a later round with other values does not move it", async () => {
    const r = rig({
      sources: new Map([[40, S40]]),
      markets: [M],
      start: akst(2026, 12, 10, 10, 7),
    });
    r.serve.fn = (u) => raw(snotelBody(around("2026-12-10", 40)), u);
    await r.tick(); // 10:07 AKST: the start anchor 1016 qualifies first here
    r.clock.now = akst(2026, 12, 10, 11, 7);
    const revised = snotelBody([...around("2026-12-10", 45), ["2026-12-10 11:00", 44]]);
    r.serve.fn = (u) => raw(revised, u);
    await r.tick();
    soFarOk(r.market(40), {
      start_mm: 1016,
      start_at: akst(2026, 12, 10, 8),
      now_mm: 1117, // 44 in = 1117.6 → 1117
      now_at: akst(2026, 12, 10, 11),
      open_day_mm: 101,
      provisional_mm: 101,
    });
    r.close();
  });
  it("amended: 09:37 AKST on 12-11, day 1's end anchor not resolved → day 1 is still the open day (from 1016)", async () => {
    const r = rig({
      sources: new Map([[40, S40]]),
      markets: [M],
      start: akst(2026, 12, 11, 9, 37),
    });
    const body = snotelBody([
      ...around("2026-12-10", 40),
      ["2026-12-10 11:00", 40],
      ...around("2026-12-11", 42, 9),
    ]);
    r.serve.fn = (u) => raw(body, u);
    await r.tick();
    const m = r.market(40);
    assert.deepEqual(m.days, []);
    soFarOk(m, {
      start_mm: 1016,
      start_at: akst(2026, 12, 10, 8),
      now_mm: 1066,
      now_at: akst(2026, 12, 11, 9),
      open_day_mm: 50,
      provisional_mm: 50,
    });
    r.close();
  });
});

describe("§13.3b amended: no gap after a day boundary (the open day = first day whose END anchor is unresolved)", () => {
  const M = mk(40, akst(2026, 12, 10, 8), akst(2026, 12, 12, 8));
  it("SNOTEL 11:07 day 1 → 08:37 day 2 (gap) → 10:07 day 2: never null, the provisional total never drops", async () => {
    const r = rig({
      sources: new Map([[40, S40]]),
      markets: [M],
      start: akst(2026, 12, 10, 11, 7),
    });
    const d1 = [...around("2026-12-10", 40), ["2026-12-10 11:00", 42]] as [string, number][];
    r.serve.fn = (u) => raw(snotelBody(d1), u);
    await r.tick();
    soFarOk(r.market(40), {
      start_mm: 1016,
      start_at: akst(2026, 12, 10, 8),
      now_mm: 1066,
      now_at: akst(2026, 12, 10, 11),
      open_day_mm: 50,
      provisional_mm: 50,
    });
    // 08:37 AKST on 12-11: rows to 08:00, the 12-11 08:00 end anchor needs rows to 10:00.
    r.clock.now = akst(2026, 12, 11, 8, 37);
    const gap = [...d1, ...around("2026-12-11", 43, 8)] as [string, number][];
    r.serve.fn = (u) => raw(snotelBody(gap), u);
    await r.tick();
    let m = r.market(40);
    assert.deepEqual(m.days, [], "day 1 is not yet completed");
    soFarOk(m, {
      start_mm: 1016,
      start_at: akst(2026, 12, 10, 8),
      now_mm: 1092,
      now_at: akst(2026, 12, 11, 8),
      open_day_mm: 76,
      provisional_mm: 76,
    });
    // 10:07 AKST: day 1 resolves (1016 → 1092 = 76); day 2 opens from 1092 with no rise yet.
    r.clock.now = akst(2026, 12, 11, 10, 7);
    r.serve.fn = (u) => raw(snotelBody([...d1, ...around("2026-12-11", 43)]), u);
    await r.tick();
    m = r.market(40);
    assert.deepEqual(
      m.days.map((d) => [d["day"], d["mm"]]),
      [["2026-12-11", 76]],
    );
    soFarOk(m, {
      start_mm: 1092,
      start_at: akst(2026, 12, 11, 8),
      now_mm: 1092,
      now_at: akst(2026, 12, 11, 10),
      open_day_mm: 0,
      provisional_mm: 76,
    });
    r.close();
  });
});

describe("§13.3b so_far (SNOTEL): open-day floor, negative change and the 1000 mm cap", () => {
  const M = mk(40, akst(2026, 12, 10, 8), akst(2026, 12, 12, 8));
  const at = akst(2026, 12, 10, 11, 7);
  async function openDay(startIn: number, nowIn: number): Promise<MarketFeed> {
    const r = rig({ sources: new Map([[40, S40]]), markets: [M], start: at });
    const body = snotelBody([...around("2026-12-10", startIn), ["2026-12-10 11:00", nowIn]]);
    r.serve.fn = (u) => raw(body, u);
    await r.tick();
    const m = r.market(40);
    r.close();
    return m;
  }
  const want = (start_mm: number, now_mm: number, open: number) => ({
    start_mm,
    start_at: akst(2026, 12, 10, 8),
    now_mm,
    now_at: akst(2026, 12, 10, 11),
    open_day_mm: open,
    provisional_mm: open,
  });
  it("a 15 mm rise (1016 → 1031) counts as 0", async () => {
    soFarOk(await openDay(40, 40.6), want(1016, 1031, 0));
  });
  it("19 mm (1016 → 1035) counts as 0; exactly 20 mm (1016 → 1036) counts as 20", async () => {
    soFarOk(await openDay(40, 40.75), want(1016, 1035, 0));
    soFarOk(await openDay(40, 40.8), want(1016, 1036, 20));
  });
  it("no change counts as 0", async () => {
    soFarOk(await openDay(40, 40), want(1016, 1016, 0));
  });
  it("a negative change (1016 → 990) counts as 0, never negative", async () => {
    soFarOk(await openDay(40, 39), want(1016, 990, 0));
  });
  it("a drop to 0 (1016 → 0) counts as 0", async () => {
    soFarOk(await openDay(40, 0), want(1016, 0, 0));
  });
  it("exactly 1000 mm (0 → 1000) is shown", async () => {
    soFarOk(await openDay(0, 39.4), want(0, 1000, 1000));
  });
  it("a rise over 1000 mm (0 → 1002) makes so_far null", async () => {
    soFarNull(await openDay(0, 39.45), "rise 1002 > 1000");
  });
  it("a rise over 1000 mm (254 → 1524) makes so_far null", async () => {
    soFarNull(await openDay(10, 60), "rise 1270 > 1000");
  });
  it("after a completed day the floor applies to the open day only: total 25 + open 15 → provisional 25", async () => {
    const r = rig({
      sources: new Map([[40, S40]]),
      markets: [M],
      start: akst(2026, 12, 11, 11, 7),
    });
    const body = snotelBody([
      ...around("2026-12-10", 40),
      ...around("2026-12-11", 41),
      ["2026-12-11 11:00", 41.6], // 1056.64 → 1056: 15 over 1041
    ]);
    r.serve.fn = (u) => raw(body, u);
    await r.tick();
    soFarOk(r.market(40), {
      start_mm: 1041,
      start_at: akst(2026, 12, 11, 8),
      now_mm: 1056,
      now_at: akst(2026, 12, 11, 11),
      open_day_mm: 0,
      provisional_mm: 25,
    });
    r.close();
  });
});

describe("§13.3b so_far (SNOTEL): after the window end, shown until the last day's end anchor resolves", () => {
  const M = mk(40, akst(2026, 12, 10, 8), akst(2026, 12, 12, 8));
  it("12-12 11:07 AKST (every anchor known, a later rise): so_far null, the completed days carry the total", async () => {
    const r = rig({
      sources: new Map([[40, S40]]),
      markets: [M],
      start: akst(2026, 12, 12, 11, 7),
    });
    const body = snotelBody([
      ...around("2026-12-10", 40),
      ...around("2026-12-11", 41),
      ...around("2026-12-12", 42),
      ["2026-12-12 11:00", 50],
    ]);
    r.serve.fn = (u) => raw(body, u);
    await r.tick();
    const m = r.market(40);
    assert.equal(m.days.length, 2);
    assert.equal(m.total_mm_reported, 50);
    soFarNull(m, "after window end");
    r.close();
  });
  it("amended: 12-12 09:37 AKST (after the window end, last end anchor unresolved): so_far stays; 10:07 → null", async () => {
    const r = rig({
      sources: new Map([[40, S40]]),
      markets: [M],
      start: akst(2026, 12, 12, 9, 37),
    });
    const base = [...around("2026-12-10", 40), ...around("2026-12-11", 41)] as [string, number][];
    r.serve.fn = (u) => raw(snotelBody([...base, ...around("2026-12-12", 43, 9)]), u);
    await r.tick();
    let m = r.market(40);
    assert.deepEqual(
      m.days.map((d) => d["day"]),
      ["2026-12-11"],
    );
    soFarOk(m, {
      start_mm: 1041,
      start_at: akst(2026, 12, 11, 8),
      now_mm: 1092,
      now_at: akst(2026, 12, 12, 9),
      open_day_mm: 51,
      provisional_mm: 76,
    });
    r.clock.now = akst(2026, 12, 12, 10, 7);
    r.serve.fn = (u) => raw(snotelBody([...base, ...around("2026-12-12", 43)]), u);
    await r.tick();
    m = r.market(40);
    assert.deepEqual(
      m.days.map((d) => [d["day"], d["mm"]]),
      [
        ["2026-12-11", 25],
        ["2026-12-12", 51],
      ],
    );
    assert.equal(m.total_mm_reported, 76, "the days carry the whole total");
    soFarNull(m, "every window day complete");
    r.close();
  });
  it("amended: long after the window end (12-12 23:07 AKST), the last end anchor has too few readings: so_far stays on day 2", async () => {
    const r = rig({
      sources: new Map([[40, S40]]),
      markets: [M],
      start: akst(2026, 12, 12, 23, 7),
    });
    const body = snotelBody([
      ...around("2026-12-10", 40),
      ...around("2026-12-11", 41),
      ["2026-12-12 10:00", 43],
      ["2026-12-12 23:00", 43],
    ]);
    r.serve.fn = (u) => raw(body, u);
    await r.tick();
    const m = r.market(40);
    assert.equal(m.total_mm_reported, 25);
    soFarOk(m, {
      start_mm: 1041,
      start_at: akst(2026, 12, 11, 8),
      now_mm: 1092,
      now_at: akst(2026, 12, 12, 23),
      open_day_mm: 51,
      provisional_mm: 76,
    });
    r.close();
  });
  it("one tick before the window end (07:37 AKST on 12-12) so_far is still shown", async () => {
    const r = rig({
      sources: new Map([[40, S40]]),
      markets: [M],
      start: akst(2026, 12, 12, 7, 37),
    });
    const body = snotelBody([
      ...around("2026-12-10", 40),
      ...around("2026-12-11", 41),
      ["2026-12-11 11:00", 41],
      ["2026-12-12 07:00", 43],
    ]);
    r.serve.fn = (u) => raw(body, u);
    await r.tick();
    soFarOk(r.market(40), {
      start_mm: 1041,
      start_at: akst(2026, 12, 11, 8),
      now_mm: 1092,
      now_at: akst(2026, 12, 12, 7),
      open_day_mm: 51,
      provisional_mm: 76,
    });
    r.close();
  });
});

// ---------------------------------------------------------------- JMA

describe("§13.3b so_far (JMA, source 42): the files of one round", () => {
  // Window 2026-12-01 08:00 → 2026-12-03 08:00 JST; anchors 2026-11-30T23:00Z, 2026-12-01T23:00Z, 2026-12-02T23:00Z.
  const M = mk(42, utc(2026, 11, 30, 23), utc(2026, 12, 2, 23));
  /** Round at 10:07/10:37 JST: block _06 (06–08 at cm) and block _09 (09 at cm, 10 at nowCm). */
  const serveDay = (date: string, cm: number, nowCm: number) => (u: string) => {
    if (u === jmaUrl(`${date}_06`))
      return raw(
        jmaBody(date, [
          [6, cm],
          [7, cm],
          [8, cm],
        ]),
        u,
      );
    if (u === jmaUrl(`${date}_09`))
      return raw(
        jmaBody(date, [
          [9, cm],
          [10, nowCm],
        ]),
        u,
      );
    return { error: "network" as const };
  };
  it("day 1: start 1200 at the window start, now 1250 (10:00 JST), open day 50, provisional 50", async () => {
    const r = rig({ sources: new Map([[42, S42]]), markets: [M], start: utc(2026, 12, 1, 1, 7) });
    r.serve.fn = serveDay("20261201", 120, 125);
    await r.tick();
    const m = r.market(42);
    assert.deepEqual(m.days, []);
    soFarOk(m, {
      start_mm: 1200,
      start_at: utc(2026, 11, 30, 23),
      now_mm: 1250,
      now_at: utc(2026, 12, 1, 1),
      open_day_mm: 50,
      provisional_mm: 50,
    });
    r.close();
  });
  it("day 2: day 2026-12-02 = 250 (1200 → 1450); start 1450, now 1500, open 50, provisional 300", async () => {
    const r = rig({ sources: new Map([[42, S42]]), markets: [M], start: utc(2026, 12, 1, 1, 7) });
    r.serve.fn = serveDay("20261201", 120, 120);
    await r.tick();
    r.clock.now = utc(2026, 12, 2, 1, 37); // 10:37 JST
    r.serve.fn = serveDay("20261202", 145, 150);
    await r.tick();
    const m = r.market(42);
    assert.deepEqual(
      m.days.map((d) => [d["day"], d["mm"], d["start_mm"], d["end_mm"]]),
      [["2026-12-02", 250, 1200, 1450]],
    );
    soFarOk(m, {
      start_mm: 1450,
      start_at: utc(2026, 12, 1, 23),
      now_mm: 1500,
      now_at: utc(2026, 12, 2, 1),
      open_day_mm: 50,
      provisional_mm: 300,
    });
    r.close();
  });
  it("a 10 mm rise (120 → 121 cm: 1200 → 1210) counts as 0 (JMA reports whole cm)", async () => {
    const r = rig({ sources: new Map([[42, S42]]), markets: [M], start: utc(2026, 12, 1, 1, 7) });
    r.serve.fn = serveDay("20261201", 120, 121);
    await r.tick();
    soFarOk(r.market(42), {
      start_mm: 1200,
      start_at: utc(2026, 11, 30, 23),
      now_mm: 1210,
      now_at: utc(2026, 12, 1, 1),
      open_day_mm: 0,
      provisional_mm: 0,
    });
    r.close();
  });
  it("a negative change (1200 → 1100) counts as 0", async () => {
    const r = rig({ sources: new Map([[42, S42]]), markets: [M], start: utc(2026, 12, 1, 1, 7) });
    r.serve.fn = serveDay("20261201", 120, 110);
    await r.tick();
    const s = r.market(42).so_far;
    assert.ok(s, "so_far present");
    assert.equal(s.open_day_mm, 0);
    assert.equal(s.provisional_mm, 0);
    r.close();
  });
  it("a rise over 1000 mm (1200 → 2250) makes so_far null", async () => {
    const r = rig({ sources: new Map([[42, S42]]), markets: [M], start: utc(2026, 12, 1, 1, 7) });
    r.serve.fn = serveDay("20261201", 120, 225);
    await r.tick();
    soFarNull(r.market(42), "rise 1050 > 1000");
    r.close();
  });
  it("null with an incomplete anchor: the previous block (_06) of the round fails", async () => {
    const r = rig({ sources: new Map([[42, S42]]), markets: [M], start: utc(2026, 12, 1, 1, 7) });
    const ok = serveDay("20261201", 120, 125);
    r.serve.fn = (u) => (u.endsWith("20261201_06.json") ? { error: "network" } : ok(u));
    await r.tick();
    soFarNull(r.market(42), "JMA round incomplete");
    r.close();
  });
  it("amended: an incomplete round for day 1's end anchor: day absent, day 1 stays open from the window start", async () => {
    const r = rig({ sources: new Map([[42, S42]]), markets: [M], start: utc(2026, 12, 1, 1, 7) });
    r.serve.fn = serveDay("20261201", 120, 120);
    await r.tick();
    r.clock.now = utc(2026, 12, 2, 1, 37);
    const ok = serveDay("20261202", 145, 150);
    r.serve.fn = (u) => (u.endsWith("20261202_06.json") ? { error: "network" } : ok(u));
    await r.tick();
    const m = r.market(42);
    assert.deepEqual(m.days, []);
    const s = m.so_far;
    assert.ok(s, `so_far null: ${JSON.stringify(m)}`);
    assert.equal(s.start_mm, 1200);
    assert.equal(Date.parse(s.start_at), utc(2026, 11, 30, 23));
    const dn = r.feed(42)["depth_now"] as { mm: number; at: string };
    assert.equal(s.now_mm, dn.mm, "now = depth_now");
    const rise = s.now_mm - s.start_mm;
    assert.equal(s.open_day_mm, rise < 20 ? 0 : rise);
    assert.equal(s.provisional_mm, s.open_day_mm);
    r.close();
  });
  it("amended: 07:37 → 08:37 JST on day 2 (gap before the 12-02 end anchor) → 10:07: never null, never drops", async () => {
    const r = rig({ sources: new Map([[42, S42]]), markets: [M], start: utc(2026, 12, 1, 1, 7) });
    r.serve.fn = serveDay("20261201", 120, 125);
    await r.tick(); // provisional 50
    /** Blocks _03 (03–05) and _06 (06..lastH) of 12-02 at cm. */
    const early = (cm: number, lastH: number) => (u: string) => {
      if (u === jmaUrl("20261202_03"))
        return raw(
          jmaBody("20261202", [
            [3, cm],
            [4, cm],
            [5, cm],
          ]),
          u,
        );
      if (u === jmaUrl("20261202_06"))
        return raw(
          jmaBody(
            "20261202",
            Array.from({ length: lastH - 6 + 1 }, (_, i) => [6 + i, cm] as [number, number]),
          ),
          u,
        );
      return { error: "network" as const };
    };
    const want = (now_mm: number, nowH: number) => ({
      start_mm: 1200,
      start_at: utc(2026, 11, 30, 23),
      now_mm,
      now_at: utc(2026, 12, 1, nowH + 15), // JST hour h on 12-02 = (h − 9) UTC on 12-02 = h + 15 on 12-01
      open_day_mm: now_mm - 1200,
      provisional_mm: now_mm - 1200,
    });
    r.clock.now = utc(2026, 12, 1, 22, 37); // 07:37 JST 12-02
    r.serve.fn = early(135, 7);
    await r.tick();
    assert.deepEqual(r.market(42).days, []);
    soFarOk(r.market(42), want(1350, 7));
    r.clock.now = utc(2026, 12, 1, 23, 37); // 08:37 JST 12-02: the boundary has passed, end anchor unresolved
    r.serve.fn = early(140, 8);
    await r.tick();
    assert.deepEqual(r.market(42).days, [], "day 1 not yet completed");
    soFarOk(r.market(42), want(1400, 8));
    r.clock.now = utc(2026, 12, 2, 1, 7); // 10:07 JST: blocks _09 + _06 complete the anchor (1400)
    r.serve.fn = serveDay("20261202", 140, 140);
    await r.tick();
    const m = r.market(42);
    assert.deepEqual(
      m.days.map((d) => [d["day"], d["mm"]]),
      [["2026-12-02", 200]],
    );
    soFarOk(m, {
      start_mm: 1400,
      start_at: utc(2026, 12, 1, 23),
      now_mm: 1400,
      now_at: utc(2026, 12, 2, 1),
      open_day_mm: 0,
      provisional_mm: 200,
    });
    r.close();
  });
  it("null before start_at + 120 min: 09:37 JST on day 1 (blocks _09 and _06, readings to 09:00)", async () => {
    const r = rig({ sources: new Map([[42, S42]]), markets: [M], start: utc(2026, 12, 1, 0, 37) });
    r.serve.fn = (u) => {
      if (u === jmaUrl("20261201_06"))
        return raw(
          jmaBody("20261201", [
            [6, 120],
            [7, 120],
            [8, 120],
          ]),
          u,
        );
      if (u === jmaUrl("20261201_09")) return raw(jmaBody("20261201", [[9, 125]]), u);
      return { error: "network" };
    };
    await r.tick();
    soFarNull(r.market(42), "before a + 120 min");
    r.close();
  });
});

// ---------------------------------------------------------------- PARITY with depth-anchors

const runDepthAnchors = async (): Promise<(io: AdminIo) => Promise<number>> =>
  (
    (await import("../../../src/admin/depth-anchors.ts")) as unknown as {
      runDepthAnchors: (io: AdminIo) => Promise<number>;
    }
  ).runDepthAnchors;

/** depth-anchors' printed lower median for `atLocal` on the given evidence files (exit 0, valid: yes). */
async function toolAnchor(source: number, evidence: string[], atLocal: string): Promise<number> {
  const r = await runTool(
    await runDepthAnchors(),
    [
      "--sources",
      files.sources,
      "--source",
      String(source),
      ...evidence.flatMap((e) => ["--evidence", e]),
      "--at",
      atLocal,
    ],
    { chain: null, isTTY: false },
  );
  assert.equal(r.code, 0, r.all);
  assert.match(r.all, /valid: yes/i, r.all);
  const m = r.all
    .split("\n")
    .filter((l) => /median/i.test(l))
    .map((l) => /\b(-?\d+) mm\b/.exec(l))
    .find((x) => x !== null);
  assert.ok(m, r.all);
  return Number(m[1]);
}
function evidenceDir(label: string): string {
  const d = join(dir, `ev-${label}`);
  mkdirSync(d, { recursive: true });
  return d;
}

describe("§13.3b PARITY: so_far.start_mm equals depth-anchors on the same snapshots", () => {
  const M = mk(40, akst(2026, 12, 10, 8), akst(2026, 12, 12, 8));
  // 06..10 AKST: 40, 41, 300 (invalid > max_hs), 40.5, 42 in = 1016, 1041, —, 1028, 1066: four valid readings,
  // lower median v[floor(3/2)] = v[1] = 1028 (the upper median would be 1041, the mean 1037).
  const spreadDay = (date: string): [string, number][] => [
    [`${date} 05:00`, 39],
    [`${date} 06:00`, 40],
    [`${date} 07:00`, 41],
    [`${date} 08:00`, 300],
    [`${date} 09:00`, 40.5],
    [`${date} 10:00`, 42],
  ];
  it("SNOTEL day 1: the window-start anchor (lower median of four) = depth-anchors = 1028", async () => {
    const capture = akst(2026, 12, 10, 11, 7);
    const body = snotelBody([...spreadDay("2026-12-10"), ["2026-12-10 11:00", 44]]);
    const r = rig({ sources: new Map([[40, S40]]), markets: [M], start: capture });
    r.serve.fn = (u) => raw(body, u);
    await r.tick();
    const s = r.market(40).so_far;
    r.close();
    assert.ok(s, "so_far present");
    const ev = join(evidenceDir("snotel-d1"), "20261210T200700Z.body");
    writeFileSync(ev, body);
    const tool = await toolAnchor(40, [ev], "2026-12-10 08:00");
    assert.equal(s.start_mm, tool);
    assert.equal(tool, 1028, "§20.3 lower median");
  });
  it("SNOTEL day 2: the open day's start (the 12-11 end anchor) = depth-anchors for 2026-12-11 08:00", async () => {
    const capture = akst(2026, 12, 11, 11, 7);
    const body = snotelBody([
      ...around("2026-12-10", 38),
      ...spreadDay("2026-12-11"),
      ["2026-12-11 11:00", 44],
    ]);
    const r = rig({ sources: new Map([[40, S40]]), markets: [M], start: capture });
    r.serve.fn = (u) => raw(body, u);
    await r.tick();
    const m = r.market(40);
    r.close();
    assert.ok(m.so_far, "so_far present");
    const ev = join(evidenceDir("snotel-d2"), "20261211T200700Z.body");
    writeFileSync(ev, body);
    const tool = await toolAnchor(40, [ev], "2026-12-11 08:00");
    assert.equal(m.so_far.start_mm, tool);
    assert.equal(m.days[0]!["end_mm"], tool);
    assert.equal(Date.parse(m.so_far.start_at), akst(2026, 12, 11, 8));
  });
  it("SNOTEL, two rounds: the first qualifying snapshot pins the start for both the feed and depth-anchors", async () => {
    const first = snotelBody(spreadDay("2026-12-10"));
    const second = snotelBody([...around("2026-12-10", 45), ["2026-12-10 11:00", 46]]);
    const r = rig({
      sources: new Map([[40, S40]]),
      markets: [M],
      start: akst(2026, 12, 10, 10, 7),
    });
    r.serve.fn = (u) => raw(first, u);
    await r.tick();
    r.clock.now = akst(2026, 12, 10, 11, 7);
    r.serve.fn = (u) => raw(second, u);
    await r.tick();
    const s = r.market(40).so_far;
    r.close();
    assert.ok(s, "so_far present");
    const d = evidenceDir("snotel-two");
    const e1 = join(d, "20261210T190700Z.body");
    const e2 = join(d, "20261210T200700Z.body");
    writeFileSync(e1, first);
    writeFileSync(e2, second);
    const tool = await toolAnchor(40, [e1, e2], "2026-12-10 08:00");
    assert.equal(s.start_mm, tool);
    assert.equal(tool, 1028);
  });
  it("JMA day 1: the window-start anchor = depth-anchors on the round's two block files", async () => {
    const M42 = mk(42, utc(2026, 11, 30, 23), utc(2026, 12, 2, 23));
    // 06..10 JST: 120, 124, 121, 130, 135 cm → 1200, 1240, 1210, 1300, 1350; lower median 1240.
    const b06 = jmaBody("20261201", [
      [6, 120],
      [7, 124],
      [8, 121],
    ]);
    const b09 = jmaBody("20261201", [
      [9, 130],
      [10, 135],
    ]);
    const r = rig({ sources: new Map([[42, S42]]), markets: [M42], start: utc(2026, 12, 1, 1, 7) });
    r.serve.fn = (u) =>
      u === jmaUrl("20261201_06")
        ? raw(b06, u)
        : u === jmaUrl("20261201_09")
          ? raw(b09, u)
          : { error: "network" };
    await r.tick();
    const s = r.market(42).so_far;
    r.close();
    assert.ok(s, "so_far present");
    const d = evidenceDir("jma-d1");
    const e06 = join(d, "20261201T010700Z_20261201_06.body");
    const e09 = join(d, "20261201T010700Z_20261201_09.body");
    writeFileSync(e06, b06);
    writeFileSync(e09, b09);
    const tool = await toolAnchor(42, [e06, e09], "2026-12-01 08:00");
    assert.equal(s.start_mm, tool);
    assert.equal(tool, 1240, "§20.3 lower median");
  });
});
