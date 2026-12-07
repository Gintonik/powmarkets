// docs/oracle.md §13.3b (2026-12-01; display only): the display recorder's depth feed for hand-settled
// DEPTH_GAIN markets. Enabled DEPTH_GAIN + manual sources are covered without a display-parsers entry; fetches
// at :07 and :37 UTC (SNOTEL: the entry's endpoint; JMA: the current and previous 3-hour JST blocks); all files
// of one round form one snapshot; anchors by the shared depth-snapshots rule (first qualifying snapshot, rows
// after capture dropped, incomplete → no day); per-market days[] {day = end date, mm after the 20 mm floor,
// start_mm, end_mm, status "reported"} with > 1000 mm shown as no value, total_mm_reported; source-level
// metric "DEPTH_GAIN" and depth_now; `latest` in the SignerLatest shape (period "day"); the HN_SUM feed
// unchanged; O24. Real samples from test/fixtures/depth; synthetic bodies keep the real SNOTEL header.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import type { RawResponse } from "../../../src/adapter.ts";
import { loadDisplayParsers } from "../../../src/display-parsers.ts";
import { createRecorder, type RecorderMarket } from "../../../src/display-recorder.ts";
import { loadSources, type SourceEntry } from "../../../src/sources.ts";
import { sec, snowbirdSnapshot, utc } from "../../helpers/checker.ts";
import {
  fakeFetcher,
  manualSources,
  parsersYaml,
  writeParsers,
} from "../../helpers/display-recorder.ts";
import { writeDepthSources } from "../../helpers/depth.ts";
import { FIXTURES, ORACLE_SRC, REPO_ROOT } from "../../helpers/paths.ts";
import { installOfflineFetch } from "../../helpers/readers.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

// ---------------------------------------------------------------- inputs

const files = writeDepthSources(makeTmpDir("depth-feed-sources"));
const DEPTH = loadSources(files.sources, files.lock); // admin fixture + 40 (SNOTEL-like) + 42 (JMA-like)
const S40 = DEPTH.get(40)!;
const S42 = DEPTH.get(42)!;
const SNOTEL_URL = S40.endpoint;
const JMA_TEMPLATE = S42.endpoint; // …/YYYYMMDD_HH.json
const jmaUrl = (block: string) => JMA_TEMPLATE.replace("YYYYMMDD_HH", block);

const REAL = {
  snotel1: readFileSync(join(FIXTURES, "depth", "snotel-1103", "20261201T124912Z.body")),
};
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
/** Rows 05:00–11:00 AKST of `date` at `inches` (the ±120 min window of an 08:00 anchor, plus margin). */
const around = (date: string, inches: number, last = 11): [string, number][] =>
  Array.from({ length: last - 5 + 1 }, (_, i) => [
    `${date} ${String(5 + i).padStart(2, "0")}:00`,
    inches,
  ]);
/** JMA point JSON (station 12471 = pref 12, obs 471) with hourly `snow` at the given JST hours. */
const jmaBody = (date: string, hours: [number, number][]) =>
  JSON.stringify(
    Object.fromEntries(
      hours.map(([h, cm]) => [
        `${date}${String(h).padStart(2, "0")}0000`,
        { prefNumber: 12, observationNumber: 471, snow: [cm, 0], temp: [-3.1, 0] },
      ]),
    ),
  );

function raw(body: string | Uint8Array, url: string): RawResponse {
  const b = typeof body === "string" ? Buffer.from(body, "utf8") : Buffer.from(body);
  return {
    url,
    final_url: url,
    status: 200,
    headers: { "content-type": url.endsWith(".json") ? "application/json" : "text/csv" },
    body: b,
    body_sha256: createHash("sha256").update(b).digest("hex"),
    fetched_at_ms: 0,
  };
}

interface Rig {
  clock: { now: number };
  calls: { url: string; allowedHosts: string[]; at: number }[];
  serve: { fn: (url: string) => RawResponse | { error: "network" } };
  tick: () => Promise<unknown>;
  feed: (id: number) => Record<string, unknown>;
  market: (
    id: number,
    key?: string,
  ) => {
    market_id: string;
    days: Record<string, unknown>[];
    total_mm_reported: number;
    notes: string[];
  };
  feedDir: string;
  close: () => void;
}
function rig(o: {
  sources?: Map<number, SourceEntry>;
  markets?: RecorderMarket[];
  start: number;
  parsers?: ReturnType<typeof loadDisplayParsers>;
}): Rig {
  const sources = o.sources ?? new Map(DEPTH);
  const clock = { now: o.start };
  const serve: Rig["serve"] = { fn: () => ({ error: "network" }) };
  const fetcher = fakeFetcher(
    () => clock.now,
    (u) => serve.fn(u),
  );
  const stateDir = makeTmpDir("depth-feed-state");
  const feedDir = join(makeTmpDir("depth-feed-out"), "feed");
  const display = new Map(
    [...sources.values()].map((s) => [s.id, { name: s.resort, place: s.resort, region: s.region }]),
  );
  const rec = createRecorder({
    stateDir,
    feedDir,
    sources,
    parsers: o.parsers ?? new Map(),
    display,
    markets: () => o.markets ?? [],
    fetcher,
    now: () => clock.now,
  });
  const r: Rig = {
    clock,
    calls: fetcher.calls,
    serve,
    tick: () => rec.tick(),
    feed: (id) =>
      JSON.parse(readFileSync(join(feedDir, `${id}.json`), "utf8")) as Record<string, unknown>,
    market: (id, key = "MktD") =>
      (r.feed(id).pins_by_market as Record<string, ReturnType<Rig["market"]>>)[key]!,
    feedDir,
    close: () => {
      rec.close();
    },
  };
  return r;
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
const DAY_KEYS = new Set(["day", "mm", "start_mm", "end_mm", "status", "agreeing_checkers"]);
function dayOk(
  d: Record<string, unknown>,
  want: { day: string; mm: number | null; start_mm: number; end_mm: number },
) {
  for (const k of Object.keys(d)) assert.ok(DAY_KEYS.has(k), `unexpected day key ${k}`);
  assert.equal(d["day"], want.day);
  assert.equal(d["mm"], want.mm);
  assert.equal(d["start_mm"], want.start_mm);
  assert.equal(d["end_mm"], want.end_mm);
  if (want.mm !== null) assert.equal(d["status"], "reported");
}
const akst = (y: number, mo: number, d: number, h: number, mi = 0) => utc(y, mo, d, h + 9, mi);

// ---------------------------------------------------------------- selection and schedule

describe("§13.3b which sources the depth feed covers", () => {
  it("enabled DEPTH_GAIN manual sources (40, 42) are fetched without a display-parsers entry; HN_SUM ones without a parser entry are not", async () => {
    const r = rig({ start: utc(2026, 12, 1, 13, 7) });
    r.serve.fn = () => ({ error: "network" });
    await r.tick();
    const urls = r.calls.map((c) => c.url);
    assert.ok(urls.includes(SNOTEL_URL), urls.join("\n"));
    assert.ok(
      urls.some((u) => u.startsWith(JMA_TEMPLATE.slice(0, JMA_TEMPLATE.indexOf("YYYYMMDD")))),
      urls.join("\n"),
    );
    for (const [id, s] of DEPTH) {
      if (id === 40 || id === 42) continue;
      assert.ok(!urls.includes(s.endpoint), `HN_SUM source ${id} fetched`);
    }
    assert.ok(existsSync(join(r.feedDir, "40.json")) && existsSync(join(r.feedDir, "42.json")));
    for (const id of [1, 7, 8, 30, 31, 32])
      assert.ok(!existsSync(join(r.feedDir, `${id}.json`)), `feed for ${id}`);
    r.close();
  });
  // docs/oracle.md §20.14.11 (R8, 2026-12-03): the depth-source filter also takes `auto` DEPTH_GAIN entries (else "snow
  // so far" goes blank again for automatic markets); their market note says the market settles automatically.
  // (Supersedes the §13.3b "settlement auto is not covered" rule.)
  const autoS40 = (): SourceEntry => ({
    ...structuredClone(S40),
    settlement: "auto",
    publish_lag_min: 150,
    parser: { engine: "snotel-hourly-depth@1", extract: { field: "SNWD" } },
  });
  it("R8: a DEPTH_GAIN source with settlement auto IS covered (its endpoint fetched, its feed file written)", async () => {
    const s = new Map<number, SourceEntry>([[40, autoS40()]]);
    const r = rig({ sources: s, start: utc(2026, 12, 1, 13, 7) });
    r.serve.fn = (u) => raw(REAL.snotel1, u);
    await r.tick();
    assert.ok(
      r.calls.some((c) => c.url === SNOTEL_URL),
      JSON.stringify(r.calls),
    );
    assert.ok(existsSync(join(r.feedDir, "40.json")));
    r.close();
  });
  it("R8: an auto depth market's note is 'display only; this market settles automatically' (never 'by hand')", async () => {
    const s = new Map<number, SourceEntry>([[40, autoS40()]]);
    const M = mk(40, akst(2026, 11, 29, 8), akst(2026, 11, 30, 8));
    const r = rig({ sources: s, markets: [M], start: utc(2026, 12, 1, 13, 7) });
    r.serve.fn = (u) => raw(REAL.snotel1, u);
    await r.tick();
    const m = r.market(40);
    assert.equal(m.notes[0], "display only; this market settles automatically");
    assert.ok(!m.notes.some((n) => n.includes("by hand")), JSON.stringify(m.notes));
    // the same numbers as the hand-settled twin (one display rule for both)
    assert.equal(m.days.length, 1);
    dayOk(m.days[0]!, { day: "2026-11-30", mm: 0, start_mm: 635, end_mm: 609 });
    r.close();
  });
  it("a DEPTH_GAIN source that is not enabled (retired, recording) is not covered", async () => {
    for (const status of ["retired", "recording"] as const) {
      const s = new Map<number, SourceEntry>([[40, { ...structuredClone(S40), status }]]);
      const r = rig({ sources: s, start: utc(2026, 12, 1, 13, 7) });
      await r.tick();
      assert.deepEqual(r.calls, [], status);
      r.close();
    }
  });
  it("SNOTEL: the entry's endpoint, its allowed_hosts", async () => {
    const r = rig({ sources: new Map([[40, S40]]), start: utc(2026, 12, 1, 13, 7) });
    await r.tick();
    assert.deepEqual(r.calls, [
      { url: SNOTEL_URL, allowedHosts: [...S40.allowed_hosts], at: utc(2026, 12, 1, 13, 7) },
    ]);
    r.close();
  });
});

describe("§13.3b fetch schedule: every 30 min at :07 and :37 UTC", () => {
  it("fetches at :07 and :37; ticks in between fetch nothing", async () => {
    const r = rig({ sources: new Map([[40, S40]]), start: utc(2026, 12, 1, 13, 7) });
    const at = async (h: number, m: number) => {
      r.clock.now = utc(2026, 12, 1, h, m);
      const before = r.calls.length;
      await r.tick();
      return r.calls.length - before;
    };
    r.clock.now = utc(2026, 12, 1, 13, 7);
    await r.tick();
    assert.equal(r.calls.length, 1);
    assert.equal(await at(13, 8), 0);
    assert.equal(await at(13, 20), 0);
    assert.equal(await at(13, 36), 0);
    assert.equal(await at(13, 37), 1);
    assert.equal(await at(13, 50), 0);
    assert.equal(await at(14, 0), 0);
    assert.equal(await at(14, 7), 1);
    assert.deepEqual(
      r.calls.map((c) => new Date(c.at).toISOString().slice(11, 16)),
      ["13:07", "13:37", "14:07"],
    );
    r.close();
  });
});

describe("§13.3b JMA: the current and previous 3-hour JST blocks", () => {
  for (const [label, at, blocks] of [
    ["22:07 JST (13:07Z)", utc(2026, 12, 1, 13, 7), ["20261201_21", "20261201_18"]],
    [
      "00:07 JST, across midnight (15:07Z the day before)",
      utc(2026, 12, 1, 15, 7),
      ["20261202_00", "20261201_21"],
    ],
    [
      "00:37 JST on the 1st, a month change",
      utc(2026, 11, 30, 15, 37),
      ["20261201_00", "20261130_21"],
    ],
    ["00:07 JST on 1 Jan, a year change", utc(2026, 12, 31, 15, 7), ["20270101_00", "20261231_21"]],
    [
      "02:37 JST (block 00 and 21 the day before)",
      utc(2026, 12, 1, 17, 37),
      ["20261202_00", "20261201_21"],
    ],
    ["03:07 JST (block 03 and 00)", utc(2026, 12, 1, 18, 7), ["20261202_03", "20261202_00"]],
    ["08:37 JST (block 06 and 03)", utc(2026, 12, 1, 23, 37), ["20261202_06", "20261202_03"]],
  ] as const) {
    it(`${label}: ${blocks.join(" + ")}`, async () => {
      const r = rig({ sources: new Map([[42, S42]]), start: at });
      r.serve.fn = (u) => raw("{}", u); // an answer: a network failure would end the round at its first file
      await r.tick();
      assert.deepEqual(r.calls.map((c) => c.url).sort(), blocks.map(jmaUrl).sort());
      for (const c of r.calls) assert.deepEqual(c.allowedHosts, [...S42.allowed_hosts]);
      r.close();
    });
  }
});

// ---------------------------------------------------------------- real samples

describe("§13.3b on the real Mt. Alyeska sample (source 40, AKST, inches)", () => {
  // Window 2026-11-29 08:00 → 2026-11-30 08:00 AKST: anchors 635 (25 in) → 609 (24 in): one day, rise 0.
  const M = mk(40, akst(2026, 11, 29, 8), akst(2026, 11, 30, 8));
  it("one day {day 2026-11-30, mm 0, start_mm 635, end_mm 609, reported}; total 0; the display note", async () => {
    const r = rig({ sources: new Map([[40, S40]]), markets: [M], start: utc(2026, 12, 1, 13, 7) });
    r.serve.fn = (u) => raw(REAL.snotel1, u);
    await r.tick();
    const m = r.market(40);
    assert.equal(m.days.length, 1);
    dayOk(m.days[0]!, { day: "2026-11-30", mm: 0, start_mm: 635, end_mm: 609 });
    assert.equal(m.total_mm_reported, 0);
    assert.equal(m.notes[0], "display only; this market settles by hand");
    r.close();
  });
  it("source level: metric DEPTH_GAIN and depth_now = the latest valid reading (635 mm at 2026-12-01T12:00:00Z)", async () => {
    const r = rig({ sources: new Map([[40, S40]]), markets: [M], start: utc(2026, 12, 1, 13, 7) });
    r.serve.fn = (u) => raw(REAL.snotel1, u);
    await r.tick();
    const f = r.feed(40);
    assert.equal(f["metric"], "DEPTH_GAIN");
    assert.deepEqual(f["depth_now"], { mm: 635, at: "2026-12-01T12:00:00Z" });
    assert.equal(f["display_only"], true);
    r.close();
  });
  it("latest: the last day with a value in the SignerLatest shape (period day, end anchor stamp, parse_ok)", async () => {
    const r = rig({ sources: new Map([[40, S40]]), markets: [M], start: utc(2026, 12, 1, 13, 7) });
    r.serve.fn = (u) => raw(REAL.snotel1, u);
    await r.tick();
    const l = r.feed(40)["latest"] as Record<string, unknown>;
    assert.equal(l["day"], "2026-11-30");
    assert.equal(l["mm"], 0);
    assert.equal(l["period"], "day");
    assert.equal(l["stamp_utc"], "2026-11-30T17:00:00Z");
    assert.equal(l["parse_ok"], true);
    assert.equal(l["checkers_agreeing"], 0);
    assert.doesNotMatch(String(l["value_text"]), /\bin\b/, "mm, never inches");
    r.close();
  });
  it("before any fetch: depth_now null, latest null, no days", async () => {
    const r = rig({ sources: new Map([[40, S40]]), markets: [M], start: utc(2026, 12, 1, 13, 7) });
    r.serve.fn = () => ({ error: "network" });
    await r.tick();
    const f = r.feed(40);
    assert.equal(f["depth_now"], null);
    assert.equal(f["latest"], null);
    assert.deepEqual(r.market(40).days, []);
    r.close();
  });
});

// ---------------------------------------------------------------- rises, floor, cap, snapshots

describe("§13.3b days[]: rises after the 20 mm floor, > 1000 mm without a value, total", () => {
  // Window 2026-12-10 08:00 → 2026-12-12 08:00 AKST: days 2026-12-11, 2026-12-12.
  const M = mk(40, akst(2026, 12, 10, 8), akst(2026, 12, 12, 8));
  const FETCH = utc(2026, 12, 12, 20, 7); // 11:07 AKST, after every row
  it("40 → 40.5 → 41.5 in (1016 → 1028 → 1054 mm): day 1 rise 12 → 0, day 2 rise 26; total 26; latest day 2", async () => {
    const r = rig({ sources: new Map([[40, S40]]), markets: [M], start: FETCH });
    const body = snotelBody([
      ...around("2026-12-10", 40),
      ...around("2026-12-11", 40.5),
      ...around("2026-12-12", 41.5),
    ]);
    r.serve.fn = (u) => raw(body, u);
    await r.tick();
    const m = r.market(40);
    assert.equal(m.days.length, 2);
    dayOk(m.days[0]!, { day: "2026-12-11", mm: 0, start_mm: 1016, end_mm: 1028 });
    dayOk(m.days[1]!, { day: "2026-12-12", mm: 26, start_mm: 1028, end_mm: 1054 });
    assert.equal(m.total_mm_reported, 26);
    const l = r.feed(40)["latest"] as Record<string, unknown>;
    assert.equal(l["day"], "2026-12-12");
    assert.equal(l["mm"], 26);
    assert.equal(l["stamp_utc"], "2026-12-12T17:00:00Z");
    r.close();
  });
  it("a rise over 1000 mm (10 → 60 in: 254 → 1524) is left out of days[], not counted, and noted as broken", async () => {
    // Ruling 2026-12-01 (§13.3b): pow-web's schema never sees a null mm; the market gets a note instead.
    const r = rig({ sources: new Map([[40, S40]]), markets: [M], start: FETCH });
    const body = snotelBody([
      ...around("2026-12-10", 10),
      ...around("2026-12-11", 60),
      ...around("2026-12-12", 61),
    ]);
    r.serve.fn = (u) => raw(body, u);
    await r.tick();
    const m = r.market(40);
    assert.deepEqual(
      m.days.map((d) => d["day"]),
      ["2026-12-12"],
      "the broken day is absent",
    );
    for (const d of m.days) assert.notEqual(d["mm"], null, "no null mm in days[]");
    dayOk(m.days[0]!, { day: "2026-12-12", mm: 25, start_mm: 1524, end_mm: 1549 });
    assert.equal(m.total_mm_reported, 25, "the broken day is not counted");
    assert.ok(
      m.notes.includes("2026-12-11: depth data looks broken"),
      `note missing: ${JSON.stringify(m.notes)}`,
    );
    assert.equal(m.notes[0], "display only; this market settles by hand");
    r.close();
  });
  it("a normal market carries no 'depth data looks broken' note", async () => {
    const r = rig({ sources: new Map([[40, S40]]), markets: [M], start: FETCH });
    const body = snotelBody([
      ...around("2026-12-10", 40),
      ...around("2026-12-11", 41),
      ...around("2026-12-12", 42),
    ]);
    r.serve.fn = (u) => raw(body, u);
    await r.tick();
    assert.ok(
      !r.market(40).notes.some((n) => n.includes("looks broken")),
      JSON.stringify(r.market(40).notes),
    );
    r.close();
  });
  it("a day whose end anchor is incomplete is absent; it appears once a later snapshot reaches a + 120 min", async () => {
    const r = rig({ sources: new Map([[40, S40]]), markets: [M], start: utc(2026, 12, 12, 18, 7) });
    // 09:07 AKST: rows only up to 09:00 on 12-12 → the 12-12 08:00 anchor is incomplete.
    const partial = snotelBody([
      ...around("2026-12-10", 40),
      ...around("2026-12-11", 41),
      ...around("2026-12-12", 42, 9),
    ]);
    r.serve.fn = (u) => raw(partial, u);
    await r.tick();
    let m = r.market(40);
    assert.deepEqual(
      m.days.map((d) => d["day"]),
      ["2026-12-11"],
      "only the complete day",
    );
    assert.equal(m.total_mm_reported, 25);
    r.clock.now = utc(2026, 12, 12, 19, 7); // 10:07 AKST: rows to 10:00
    const full = snotelBody([
      ...around("2026-12-10", 40),
      ...around("2026-12-11", 41),
      ...around("2026-12-12", 42, 10),
    ]);
    r.serve.fn = (u) => raw(full, u);
    await r.tick();
    m = r.market(40);
    assert.deepEqual(
      m.days.map((d) => d["day"]),
      ["2026-12-11", "2026-12-12"],
    );
    dayOk(m.days[1]!, { day: "2026-12-12", mm: 25, start_mm: 1041, end_mm: 1066 });
    r.close();
  });
  it("rows dated after the capture are dropped: a body reaching 11:00 AKST fetched at 09:07 AKST leaves the anchor incomplete", async () => {
    const r = rig({ sources: new Map([[40, S40]]), markets: [M], start: utc(2026, 12, 12, 18, 7) });
    const future = snotelBody([
      ...around("2026-12-10", 40),
      ...around("2026-12-11", 41),
      ...around("2026-12-12", 42, 11),
    ]);
    r.serve.fn = (u) => raw(future, u);
    await r.tick();
    assert.deepEqual(
      r.market(40).days.map((d) => d["day"]),
      ["2026-12-11"],
    );
    r.close();
  });
  it("the first qualifying snapshot wins: a later round with another value does not change the day", async () => {
    const r = rig({ sources: new Map([[40, S40]]), markets: [M], start: utc(2026, 12, 12, 19, 7) });
    const first = snotelBody([
      ...around("2026-12-10", 40),
      ...around("2026-12-11", 41),
      ...around("2026-12-12", 42, 10),
    ]);
    r.serve.fn = (u) => raw(first, u);
    await r.tick();
    r.clock.now = utc(2026, 12, 12, 19, 37);
    const revised = snotelBody([
      ...around("2026-12-10", 40),
      ...around("2026-12-11", 41),
      ...around("2026-12-12", 45, 10),
    ]);
    r.serve.fn = (u) => raw(revised, u);
    await r.tick();
    const m = r.market(40);
    dayOk(
      m.days.find((d) => d["day"] === "2026-12-12")!,
      { day: "2026-12-12", mm: 25, start_mm: 1041, end_mm: 1066 },
    );
    r.close();
  });
  it("days are listed per market; a second market on the same source gets its own days", async () => {
    const M2 = mk(40, akst(2026, 12, 11, 8), akst(2026, 12, 12, 8), "MktE");
    const r = rig({ sources: new Map([[40, S40]]), markets: [M, M2], start: FETCH });
    const body = snotelBody([
      ...around("2026-12-10", 40),
      ...around("2026-12-11", 41),
      ...around("2026-12-12", 42),
    ]);
    r.serve.fn = (u) => raw(body, u);
    await r.tick();
    assert.equal(r.market(40, "MktD").days.length, 2);
    assert.deepEqual(
      r.market(40, "MktE").days.map((d) => d["day"]),
      ["2026-12-12"],
    );
    assert.equal(r.market(40, "MktE").total_mm_reported, 25);
    r.close();
  });
});

describe("§13.3b JMA: the files of one round form one snapshot", () => {
  // Window 2026-12-01 08:00 → 2026-12-02 08:00 JST; anchors at 2026-11-30T23:00Z and 2026-12-01T23:00Z.
  const M = mk(42, utc(2026, 11, 30, 23), utc(2026, 12, 1, 23));
  /** Serve the two blocks of a round: block 06 (06:00–08:00) and block 09 (09:00–10:00). */
  const serveDay = (date: string, cm: number) => (u: string) => {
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
          [10, cm],
        ]),
        u,
      );
    return { error: "network" as const };
  };
  it("blocks _06 and _09 fetched in one round give valid anchors only together: day 2026-12-02 = 250 mm", async () => {
    const r = rig({ sources: new Map([[42, S42]]), markets: [M], start: utc(2026, 12, 1, 1, 7) }); // 10:07 JST 12-01
    r.serve.fn = serveDay("20261201", 120);
    await r.tick();
    r.clock.now = utc(2026, 12, 2, 1, 7); // 10:07 JST 12-02
    r.serve.fn = serveDay("20261202", 145);
    await r.tick();
    const m = r.market(42);
    assert.equal(m.days.length, 1);
    dayOk(m.days[0]!, { day: "2026-12-02", mm: 250, start_mm: 1200, end_mm: 1450 });
    assert.equal(m.total_mm_reported, 250);
    assert.equal(r.feed(42)["metric"], "DEPTH_GAIN");
    assert.deepEqual(r.feed(42)["depth_now"], { mm: 1450, at: "2026-12-02T01:00:00Z" });
    r.close();
  });
  // §20.17 v4.1: the recorder's day values and so-far total use the entry's floor (depth_floor_mm: 10)
  it("§20.17: floor 10: a 1 cm rise (120 → 121 cm) is a 10 mm day and 10 mm so far; floor 20 shows 0", async () => {
    for (const [floor, want] of [
      [10, 10],
      [20, 0],
    ] as const) {
      const src: SourceEntry = { ...structuredClone(S42), depth_floor_mm: floor };
      const r = rig({ sources: new Map([[42, src]]), markets: [M], start: utc(2026, 12, 1, 1, 7) });
      r.serve.fn = serveDay("20261201", 120);
      await r.tick();
      r.clock.now = utc(2026, 12, 2, 1, 7);
      r.serve.fn = serveDay("20261202", 121);
      await r.tick();
      const m = r.market(42);
      assert.equal(m.days.length, 1, `floor ${floor}`);
      dayOk(m.days[0]!, { day: "2026-12-02", mm: want, start_mm: 1200, end_mm: 1210 });
      assert.equal(m.total_mm_reported, want, `floor ${floor}`);
      r.close();
    }
  });
  it("if one block of the round fails, the anchor is not valid from that round (no day)", async () => {
    const r = rig({ sources: new Map([[42, S42]]), markets: [M], start: utc(2026, 12, 1, 1, 7) });
    r.serve.fn = serveDay("20261201", 120);
    await r.tick();
    r.clock.now = utc(2026, 12, 2, 1, 7);
    const ok = serveDay("20261202", 145);
    r.serve.fn = (u) => (u.endsWith("_09.json") ? { error: "network" } : ok(u));
    await r.tick();
    assert.deepEqual(r.market(42).days, []);
    r.close();
  });
});

// ---------------------------------------------------------------- HN_SUM unchanged

describe("§13.3b additive only: the HN_SUM feed is byte-identical", () => {
  it("Snowbird (101) feed bytes are the same with and without depth sources beside it", async () => {
    const run = async (withDepth: boolean) => {
      const hn = manualSources();
      const sources = new Map<number, SourceEntry>(hn);
      if (withDepth) {
        sources.set(40, S40);
        sources.set(42, S42);
      }
      const over = Object.fromEntries(["100", "117", "200"].map((k) => [k, null]));
      const parsers = loadDisplayParsers(writeParsers(parsersYaml(over)), { sources: hn });
      const M = {
        ...mk(101, utc(2026, 11, 30, 12, 30), utc(2026, 12, 2, 12, 30), "MktA"),
        market_id: 7n,
      };
      const r = rig({ sources, parsers, markets: [M], start: utc(2026, 12, 1, 12, 45) });
      r.serve.fn = (u) =>
        u === SNOTEL_URL || u.includes("jma.go.jp")
          ? { error: "network" }
          : snowbirdSnapshot("2026-12-01 05:30:00", "3", 0);
      await r.tick();
      const bytes = readFileSync(join(r.feedDir, "101.json"));
      r.close();
      return bytes;
    };
    const a = await run(false);
    const b = await run(true);
    assert.ok(a.equals(b), `${a.toString()}\n!==\n${b.toString()}`);
    const f = JSON.parse(a.toString()) as Record<string, unknown>;
    assert.ok(!("metric" in f), "no metric key on an HN_SUM feed");
    assert.ok(!("depth_now" in f), "no depth_now on an HN_SUM feed");
  });
});

// ---------------------------------------------------------------- O24 and the shared module

function specifiers(file: string): string[] {
  const text = readFileSync(file, "utf8");
  const re =
    /(?:import|export)\s[^;]*?from\s*["']([^"']+)["']|import\s*\(\s*["']([^"']+)["']\s*\)|import\s*["']([^"']+)["']/gs;
  return [...text.matchAll(re)].map((m) => (m[1] ?? m[2] ?? m[3])!);
}
function closure(file: string): Set<string> {
  const seen = new Set<string>();
  const stack = [file];
  while (stack.length) {
    const f = stack.pop()!;
    if (seen.has(f)) continue;
    seen.add(f);
    for (const s of specifiers(f)) {
      if (!s.startsWith(".")) continue;
      const t = resolve(dirname(f), s);
      if (existsSync(t)) stack.push(t);
    }
  }
  return seen;
}
const rel = (f: string): string => relative(REPO_ROOT, f).split("\\").join("/");
const FORBIDDEN = (n: string): boolean =>
  n.startsWith("oracle/src/admin/") ||
  n === "oracle/src/pins.ts" ||
  n === "oracle/src/settle.ts" ||
  n.startsWith("oracle/src/signer/") ||
  n.startsWith("oracle/src/keyd/") ||
  n.startsWith("services/keeper/");

describe("§13.3b O24: the recorder imports nothing from admin/, pins, settle or signer code", () => {
  for (const m of ["display-recorder.ts", "display-recorder-main.ts", "depth-snapshots.ts"])
    it(`${m}'s import closure stays clear`, () => {
      const f = join(ORACLE_SRC, m);
      assert.ok(existsSync(f), `${m} is missing`);
      assert.deepEqual([...closure(f)].map(rel).filter(FORBIDDEN), []);
    });
  it("the recorder reaches the shared depth-snapshots and depth-readers modules", () => {
    const c = [...closure(join(ORACLE_SRC, "display-recorder.ts"))].map(rel);
    assert.ok(c.includes("oracle/src/depth-snapshots.ts"), c.join("\n"));
    assert.ok(c.includes("oracle/src/depth-readers.ts"), c.join("\n"));
  });
  it("the depth-anchors tool uses the same shared module", () => {
    const c = [...closure(join(ORACLE_SRC, "admin", "depth-anchors.ts"))].map(rel);
    assert.ok(c.includes("oracle/src/depth-snapshots.ts"), c.join("\n"));
  });
  it("depth-snapshots.ts is pure: no node: built-ins, no clock, env or network", () => {
    const raw = readFileSync(join(ORACLE_SRC, "depth-snapshots.ts"), "utf8");
    const src = raw.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/(^|[^:"'`\\])\/\/[^\n]*/g, "$1");
    for (const s of specifiers(join(ORACLE_SRC, "depth-snapshots.ts")))
      assert.ok(!s.startsWith("node:"), `imports ${s}`);
    assert.doesNotMatch(src, /\bprocess\b|\bDate\.now\b|new\s+Date\s*\(\s*\)|\bfetch\s*\(/);
  });
  it("pins, settle and signer code never reach depth-snapshots (none back)", () => {
    const roots = [join(ORACLE_SRC, "pins.ts"), join(ORACLE_SRC, "settle.ts")];
    const walk = (d: string): string[] =>
      existsSync(d)
        ? readdirSync(d).flatMap((n) => {
            const p = join(d, n);
            return statSync(p).isDirectory() ? walk(p) : p.endsWith(".ts") ? [p] : [];
          })
        : [];
    roots.push(...walk(join(ORACLE_SRC, "signer")));
    for (const r0 of roots) {
      const bad = [...closure(r0)].map(rel).filter((n) => n === "oracle/src/display-recorder.ts");
      assert.deepEqual(bad, [], rel(r0));
    }
  });
});

// ---------------------------------------------------------------- review regressions (depth-feed review)

describe("review: depth_now uses only valid readings (§20.3 item 1)", () => {
  const AT = utc(2026, 12, 12, 20, 7); // 11:07 AKST
  it("a latest row of −0.5 in (−13 mm after flooring) reads as 0", async () => {
    const r = rig({ sources: new Map([[40, S40]]), start: AT });
    const body = snotelBody([
      ["2026-12-12 09:00", 1],
      ["2026-12-12 10:00", 0.5],
      ["2026-12-12 11:00", -0.5],
    ]);
    r.serve.fn = (u) => raw(body, u);
    await r.tick();
    assert.deepEqual(r.feed(40)["depth_now"], { mm: 0, at: "2026-12-12T20:00:00Z" });
    r.close();
  });
  it("a latest row above max_hs_mm (300 in = 7620 > 6000) is skipped: the previous valid reading is shown", async () => {
    const r = rig({ sources: new Map([[40, S40]]), start: AT });
    const body = snotelBody([
      ["2026-12-12 09:00", 40],
      ["2026-12-12 10:00", 41],
      ["2026-12-12 11:00", 300],
    ]);
    r.serve.fn = (u) => raw(body, u);
    await r.tick();
    assert.deepEqual(r.feed(40)["depth_now"], { mm: 1041, at: "2026-12-12T19:00:00Z" });
    r.close();
  });
  it("a latest row below −50 mm (−3 in = −76 mm) is skipped too", async () => {
    const r = rig({ sources: new Map([[40, S40]]), start: AT });
    const body = snotelBody([
      ["2026-12-12 10:00", 41],
      ["2026-12-12 11:00", -3],
    ]);
    r.serve.fn = (u) => raw(body, u);
    await r.tick();
    assert.deepEqual(r.feed(40)["depth_now"], { mm: 1041, at: "2026-12-12T19:00:00Z" });
    r.close();
  });
});

describe("review: a JMA round counts only when every block was fetched and parsed", () => {
  const M = mk(42, utc(2026, 11, 30, 23), utc(2026, 12, 1, 23));
  const serveDay = (date: string, cm: number) => (u: string) => {
    if (u === jmaUrl(`${date}_06`))
      return raw(
        jmaBody(date, [
          [6, cm],
          [7, cm],
          [8, cm],
        ]),
        u,
      );
    // _09 every 10 minutes (09:00–10:00): alone it holds 7 readings reaching a + 120 min, so a round that
    // kept _09 without _06 would give a (partial) anchor; only the whole-round rule keeps it out.
    if (u === jmaUrl(`${date}_09`))
      return raw(
        JSON.stringify(
          Object.fromEntries(
            ["0900", "0910", "0920", "0930", "0940", "0950", "1000"].map((t) => [
              `${date}${t}00`,
              { prefNumber: 12, observationNumber: 471, snow: [cm, 0] },
            ]),
          ),
        ),
        u,
      );
    return { error: "network" as const };
  };
  it("the previous block (_06) failing leaves the day absent; the next complete round (10:37 JST) adds it", async () => {
    const r = rig({ sources: new Map([[42, S42]]), markets: [M], start: utc(2026, 12, 1, 1, 7) });
    r.serve.fn = serveDay("20261201", 120);
    await r.tick();
    r.clock.now = utc(2026, 12, 2, 1, 7); // 10:07 JST: current _09 ok, previous _06 fails
    const ok = serveDay("20261202", 145);
    r.serve.fn = (u) => (u.endsWith("20261202_06.json") ? { error: "network" } : ok(u));
    await r.tick();
    assert.deepEqual(r.market(42).days, [], "no day from an incomplete round");
    r.clock.now = utc(2026, 12, 2, 1, 37); // 10:37 JST: both blocks
    r.serve.fn = ok;
    await r.tick();
    const m = r.market(42);
    assert.equal(m.days.length, 1);
    dayOk(m.days[0]!, { day: "2026-12-02", mm: 250, start_mm: 1200, end_mm: 1450 });
    r.close();
  });
  it("a block answered with HTTP 404 also leaves the round out", async () => {
    const r = rig({ sources: new Map([[42, S42]]), markets: [M], start: utc(2026, 12, 1, 1, 7) });
    r.serve.fn = serveDay("20261201", 120);
    await r.tick();
    r.clock.now = utc(2026, 12, 2, 1, 7);
    const ok = serveDay("20261202", 145);
    r.serve.fn = (u) => (u.endsWith("20261202_06.json") ? { ...raw("{}", u), status: 404 } : ok(u));
    await r.tick();
    assert.deepEqual(r.market(42).days, []);
    r.close();
  });
  it("a block that does not parse (another station's file) also leaves the round out", async () => {
    const r = rig({ sources: new Map([[42, S42]]), markets: [M], start: utc(2026, 12, 1, 1, 7) });
    r.serve.fn = serveDay("20261201", 120);
    await r.tick();
    r.clock.now = utc(2026, 12, 2, 1, 7);
    const ok = serveDay("20261202", 145);
    r.serve.fn = (u) => {
      const x = ok(u);
      if (!u.endsWith("20261202_06.json") || "error" in x) return x;
      const text = Buffer.from(x.body)
        .toString("utf8")
        .replaceAll('"observationNumber":471', '"observationNumber":472');
      return raw(text, u);
    };
    await r.tick();
    assert.deepEqual(r.market(42).days, []);
    r.close();
  });
});
