// docs/oracle.md §20.11 "Where it is used": a fast-station format `eccc-swob` (template with {id} and a new
// placeholder {hour_utc} expanding to the last 6 hours: the current UTC hour back to −5 h; round rule as §13.3b:
// a 404 for the current hour is allowed, any other failure drops the round), plus its recorded fixture folder
// (test/fixtures/formats/eccc-swob: bookmark.json, expected.json, seasons.json, real CWIS bodies). The station
// recorder reads SWOB files with the same reader as settlement (§21.12a item 12 pattern: swobDepth). Written from
// the spec only.
//
// ASSUMED INTERFACE (as test/unit/stations/block3h.test.ts): expandUrls(template, { id, tz, now_ms }): string[];
//   {hour_utc} ignores `tz` (it is UTC by name). The exact template text of the shipped format is the dev's (the
//   spec gives the URL, not the template), so the tests take data_url from oracle/station-formats/eccc-swob.yaml
//   and check its expansions against the §20.11 URLs.
// The recorder harness drives display-recorder-main.ts startDisplayRecorder as recorder-stations.test.ts does.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startDisplayRecorder, type RecorderMainDeps } from "../../../src/display-recorder-main.ts";
import { checkBookmark, expandUrls, loadFormats } from "../../../src/stations.ts";
import { parsersYaml } from "../../helpers/display-recorder.ts";
import { FIXTURES, ORACLE_ROOT, REGIONS_YAML } from "../../helpers/paths.ts";
import { installOfflineFetch, publicLookup } from "../../helpers/readers.ts";
import {
  bytesOf,
  filesOf,
  haversineKm,
  makeTmpDir,
  pointCurrent,
  round2,
  sha256,
  writeGeneration,
  type Obj,
} from "../../helpers/stations.ts";
import { hourOfUrl, realSwob, roundUrls, swobXml } from "../../helpers/swob.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

const FORMATS_DIR = join(ORACLE_ROOT, "station-formats");
const FIX = join(FIXTURES, "formats", "eccc-swob");
type Fmt = Record<string, unknown>;
function shippedFormat(): Fmt {
  assert.ok(
    existsSync(join(FORMATS_DIR, "eccc-swob.yaml")),
    "oracle/station-formats/eccc-swob.yaml is missing",
  );
  const m = loadFormats(FORMATS_DIR) as unknown as Map<string, Fmt>;
  const f = [...m.values()].find((x) => x["name"] === "eccc-swob");
  assert.ok(f, "eccc-swob is not among the loaded formats");
  return f;
}
const fixtureBookmark = (): Obj =>
  JSON.parse(readFileSync(join(FIX, "bookmark.json"), "utf8")) as Obj;
/** The fixture bookmark with data_url = the shipped template with {id} = CWIS (the template is the dev's). */
const bookmarkFor = (fmt: Fmt): Obj => ({
  ...fixtureBookmark(),
  format: `eccc-swob@${String(fmt["rev"])}`,
  data_url: String(fmt["data_url"]).replaceAll("{id}", "CWIS"),
});
const expand = (tpl: string, nowIso: string, tz = "UTC") =>
  [...expandUrls(tpl, { id: "CWIS", tz, now_ms: Date.parse(nowIso) })].sort();

// ---------------------------------------------------------------- the format

describe("§20.11 the shipped format eccc-swob", () => {
  it("loads: measures depth, cm, hosts exactly dd.weather.gc.ca, a SWOB engine, display only", () => {
    const f = shippedFormat();
    assert.equal(f["measures"], "depth");
    assert.equal(f["units"], "cm");
    assert.deepEqual(f["hosts"], ["dd.weather.gc.ca"]);
    assert.match(String(f["engine"]), /swob/i);
    assert.equal(f["settle_ok"], false);
  });
  it("data_url is an https template on dd.weather.gc.ca with {id} and {hour_utc}", () => {
    const u = String(shippedFormat()["data_url"]);
    assert.ok(u.startsWith("https://dd.weather.gc.ca/"), u);
    assert.ok(u.includes("{id}") || u.includes("{id_upper}"), u);
    assert.ok(u.includes("{hour_utc}"), u);
  });
  it("station_id accepts the ICAO-style CWIS and refuses the 3-letter tc_id WIS", () => {
    const p = (shippedFormat()["station_id"] as { pattern: string }).pattern;
    assert.match("CWIS", new RegExp(p));
    assert.doesNotMatch("WIS", new RegExp(p));
  });
});

describe("§20.11 {hour_utc}: the last 6 hours (current UTC hour back to −5 h)", () => {
  const tpl = () => String(shippedFormat()["data_url"]);
  for (const [label, now] of [
    ["10:07Z", "2026-12-02T10:07:00Z"],
    ["exactly on the hour (10:00:00Z)", "2026-12-02T10:00:00Z"],
    ["one second before (09:59:59Z)", "2026-12-02T09:59:59Z"],
    ["midnight rollover (00:30Z: 00Z and 19..23Z of the day before)", "2026-12-02T00:30:00Z"],
    ["02:37Z (02, 01, 00 and 23, 22, 21 of the day before)", "2026-12-02T02:37:00Z"],
    ["month rollover (01:00Z on 1 Dec → 30 Nov 20..23Z)", "2026-12-01T01:00:00Z"],
    ["year rollover (00:05Z on 1 Jan 2027 → 31 Dec 2026 19..23Z)", "2027-01-01T00:05:00Z"],
    ["leap day (02:00Z on 1 Mar 2028 → 29 Feb 2028 21..23Z)", "2028-03-01T02:00:00Z"],
  ] as const)
    it(`${label}: exactly the six §20.11 URLs`, () => {
      assert.deepEqual(expand(tpl(), now), roundUrls(Date.parse(now)).sort());
    });
  it("UTC whatever zone is passed (Asia/Tokyo, America/Toronto give the same URLs)", () => {
    const now = "2026-12-02T02:37:00Z";
    const want = roundUrls(Date.parse(now)).sort();
    assert.deepEqual(expand(tpl(), now, "Asia/Tokyo"), want);
    assert.deepEqual(expand(tpl(), now, "America/Toronto"), want);
  });
  it("a spot check of one expansion across midnight", () => {
    assert.ok(
      expand(tpl(), "2026-12-02T00:30:00Z").includes(
        "https://dd.weather.gc.ca/today/observations/swob-ml/20261201/CWIS/2026-12-01-2300-CWIS-AUTO-swob.xml",
      ),
    );
  });
  it("{block3h} templates keep their two URLs (unchanged by {hour_utc})", () => {
    const u = expand(
      "https://www.jma.go.jp/bosai/amedas/data/point/{id}/{block3h}.json",
      "2026-12-01T13:40:30Z",
      "Asia/Tokyo",
    );
    assert.equal(u.length, 2);
  });
});

// ---------------------------------------------------------------- the fixture folder

describe("§21.1 fixture folder test/fixtures/formats/eccc-swob", () => {
  it("bookmark.json (as saved) is accepted by checkBookmark against the shipped formats", () => {
    const text = readFileSync(join(FIX, "bookmark.json"), "utf8");
    const v = checkBookmark(bytesOf(text), {
      file: "900401.json",
      formats: loadFormats(FORMATS_DIR),
      sourceIds: new Set<number>(),
      retired: new Set<number>(),
      accepted: [],
      settleHashes: new Map(),
    }) as unknown as { ok: boolean; reason?: string; detail?: string; sha256?: string };
    assert.ok(v.ok, `refused: ${String(v.reason)}: ${String(v.detail)}`);
    assert.equal(v.sha256, sha256(text));
  });
  it("its distance_km is the §3.9 haversine of its own coordinates (1.21 km)", () => {
    const b = fixtureBookmark();
    assert.equal(
      b["distance_km"],
      round2(
        haversineKm(
          Number(b["lat"]),
          Number(b["lon"]),
          Number(b["resort_lat"]),
          Number(b["resort_lon"]),
        ),
      ),
    );
  });
  it("the bodies are the real CWIS files (byte-identical to test/fixtures/depth/swob-cwis)", () => {
    for (const h of ["03", "05", "08", "10"])
      assert.equal(
        readFileSync(join(FIX, `body-2026-12-02-${h}00.xml`), "utf8"),
        realSwob(Number(h)),
      );
  });
});

// ---------------------------------------------------------------- the station recorder round

interface H {
  env: Record<string, string | undefined>;
  deps: RecorderMainDeps;
  clock: { now: number };
  requests: string[];
  feed: string;
  /** what dd.weather.gc.ca answers for an hour: a body, a status, or null (a network error) */
  answer: (hourMs: number) => string | number | null;
}
function harness(): H {
  const root = makeTmpDir("pow-rec-swob");
  const parsers = join(root, "display-parsers.yaml");
  writeFileSync(parsers, parsersYaml({ "100": null, "117": null, "200": null }));
  const records = join(root, "records");
  mkdirSync(join(records, "markets"), { recursive: true });
  const stations = join(root, "stations");
  mkdirSync(stations);
  const fmt = shippedFormat();
  writeGeneration(stations, "gen-20261202T103000Z-1", filesOf([bookmarkFor(fmt)]));
  pointCurrent(stations, "gen-20261202T103000Z-1");
  const h: H = {
    env: {
      PATH: process.env.PATH,
      RECORDER_STATE_DIR: join(root, "state"),
      RECORDER_FEED_DIR: join(root, "feed"),
      RECORDER_SOURCES: join(ORACLE_ROOT, "sources.yaml"),
      RECORDER_SOURCES_LOCK: join(ORACLE_ROOT, "sources.lock.json"),
      RECORDER_DISPLAY_PARSERS: parsers,
      RECORDER_RECORDS_DIR: records,
      RECORDER_TICK_MS: "60000",
      RECORDER_STATIONS_DIR: stations,
      RECORDER_FORMATS_DIR: FORMATS_DIR,
      RECORDER_REGIONS: REGIONS_YAML,
    },
    deps: {},
    clock: { now: Date.parse("2026-12-02T10:37:00Z") },
    requests: [],
    feed: join(root, "feed"),
    answer: (ms) => {
      for (let k = 3; k <= 10; k++) if (ms === Date.UTC(2026, 11, 2, k)) return realSwob(k);
      return 404;
    },
  };
  h.deps = {
    fetchFn: (url: string) => {
      const u = new URL(url);
      if (u.hostname !== "dd.weather.gc.ca")
        return Promise.resolve(new Response("not here", { status: 404 }));
      h.requests.push(url);
      if (u.pathname === "/robots.txt")
        return Promise.resolve(new Response("Not Found", { status: 404 })); // as the real host answers
      const hour = hourOfUrl(url);
      const a = hour === null ? 404 : h.answer(hour);
      if (a === null) return Promise.reject(new TypeError("fetch failed"));
      if (typeof a === "number") return Promise.resolve(new Response("x", { status: a }));
      return Promise.resolve(
        new Response(a, { status: 200, headers: { "content-type": "application/xml" } }),
      );
    },
    lookup: publicLookup,
    now: () => h.clock.now,
    execArgv: [],
    setInterval: () => ({}),
    clearInterval: () => undefined,
    onSignal: () => undefined,
    log: () => undefined,
  };
  return h;
}
async function oneRound(h: H): Promise<Obj> {
  const r = await startDisplayRecorder(h.env, h.deps);
  await r.tickOnce();
  await r.stop();
  return JSON.parse(readFileSync(join(h.feed, "stations", "900401.json"), "utf8")) as Obj;
}
// only this station's files: the real registry's other dd.weather.gc.ca sources (bc-tran, source 482) fetch too
const dataRequests = (h: H) =>
  h.requests.filter((u) => !u.endsWith("/robots.txt") && u.includes("/CWIS/"));

describe("§20.11 the station recorder: one round = the six hourly files", () => {
  it("requests exactly the six URLs (10:37Z: 05..10Z) and reads 150 mm at 10:00Z (the file's date_tm)", async () => {
    const h = harness();
    const f = await oneRound(h);
    assert.deepEqual([...new Set(dataRequests(h))].sort(), roundUrls(h.clock.now).sort());
    const d = f["depth"] as Obj | null;
    assert.ok(d !== null, "no reading from a complete round");
    assert.equal(d["mm"], 150);
    assert.equal(d["at_utc"], "2026-12-02T10:00:00Z");
  });
  it("a 404 for the current hour (10Z) is allowed: the reading is the 09:00Z file", async () => {
    const h = harness();
    const base = h.answer;
    h.answer = (ms) => (ms === Date.UTC(2026, 11, 2, 10) ? 404 : base(ms));
    const d = (await oneRound(h))["depth"] as Obj | null;
    assert.ok(d !== null, "the round was dropped for a current-hour 404");
    assert.equal(d["at_utc"], "2026-12-02T09:00:00Z");
  });
  for (const [label, hour, ans] of [
    ["a 404 for an earlier hour (07Z)", 7, 404],
    ["HTTP 503 for 08Z", 8, 503],
    ["HTTP 503 for the current hour", 10, 503],
    ["a network error for 06Z", 6, null],
  ] as const)
    it(`${label} drops the round: no reading`, async () => {
      const h = harness();
      const base = h.answer;
      h.answer = (ms) => (ms === Date.UTC(2026, 11, 2, hour) ? ans : base(ms));
      const f = await oneRound(h);
      assert.equal(f["depth"], null);
    });
  // A bookmark carries no msc_id (§21.2 keys), so only the ICAO id can be checked on this path: tc_id WIS ↔ CWIS.
  it("another station's file (tc_id WIT for bookmark CWIS) at 09Z drops the round", async () => {
    const h = harness();
    const base = h.answer;
    h.answer = (ms) => (ms === Date.UTC(2026, 11, 2, 9) ? swobXml(ms, { tcId: "WIT" }) : base(ms));
    assert.equal((await oneRound(h))["depth"], null);
  });
  it("a hostile file (DOCTYPE with an entity) at 09Z drops the round", async () => {
    const h = harness();
    const base = h.answer;
    h.answer = (ms) =>
      ms === Date.UTC(2026, 11, 2, 9)
        ? realSwob(9).replace("?>", '?><!DOCTYPE x [<!ENTITY a "9">]>')
        : base(ms);
    assert.equal((await oneRound(h))["depth"], null);
  });
  it("only dd.weather.gc.ca is contacted for this bookmark (O43)", async () => {
    const h = harness();
    await oneRound(h);
    for (const u of h.requests) assert.equal(new URL(u).hostname, "dd.weather.gc.ca");
  });
});

// ---------------------------------------------------------------- review / audit regressions

describe("review: station_id is ^[A-Z]{4}$ everywhere (format pattern and bookmarks)", () => {
  const BAD = ["cwis", "CWI5", "CW1S", "WIS", "CWISX", "C-IS"];
  it("the shipped format's station_id pattern accepts CWIS and refuses every bad id", () => {
    const p = new RegExp((shippedFormat()["station_id"] as { pattern: string }).pattern);
    assert.match("CWIS", p);
    for (const id of BAD) assert.doesNotMatch(id, p, id);
  });
  for (const id of BAD)
    it(`a bookmark with station_id ${JSON.stringify(id)} (data_url to match) is refused`, () => {
      const fmt = shippedFormat();
      const b = {
        ...bookmarkFor(fmt),
        station_id: id,
        data_url: String(fmt["data_url"]).replaceAll("{id}", id),
      };
      const v = checkBookmark(bytesOf(JSON.stringify(b, null, 2) + "\n"), {
        file: "900401.json",
        formats: loadFormats(FORMATS_DIR),
        sourceIds: new Set<number>(),
        retired: new Set<number>(),
        accepted: [],
        settleHashes: new Map(),
      }) as unknown as { ok: boolean };
      assert.equal(v.ok, false, `accepted ${id}`);
    });
  it("control: the same bookmark with CWIS is accepted", () => {
    const fmt = shippedFormat();
    const v = checkBookmark(bytesOf(JSON.stringify(bookmarkFor(fmt), null, 2) + "\n"), {
      file: "900401.json",
      formats: loadFormats(FORMATS_DIR),
      sourceIds: new Set<number>(),
      retired: new Set<number>(),
      accepted: [],
      settleHashes: new Map(),
    }) as unknown as { ok: boolean; reason?: string; detail?: string };
    assert.ok(v.ok, `${String(v.reason)}: ${String(v.detail)}`);
  });
});
