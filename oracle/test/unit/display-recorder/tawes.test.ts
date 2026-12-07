// docs/oracle.md §20.20 with §13.3b: the display recorder's depth feed for a `geosphere-tawes` DEPTH_GAIN source.
//  - hourly, one request per station, the §20.20 URL with TO = its own slot floored to the hour, FROM = TO - 32 h;
//    allowed hosts exactly [dataset.api.hub.geosphere.at];
//  - readings by the same reader: depth_now = the latest valid reading of the real body;
//  - no consent gate: a TAWES source is fetched as is.
// Source 70 (manual, 8989044) and 71 (manual, 11311) of test/helpers/tawes.ts, loaded by the real loader; the fake
// web serves the real rows of the saved bodies inside the URL's window, published up to the request time.
// Written from the spec only.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { RawResponse } from "../../../src/adapter.ts";
import { createRecorder } from "../../../src/display-recorder.ts";
import { loadSources, type SourceEntry } from "../../../src/sources.ts";
import { fakeFetcher } from "../../helpers/display-recorder.ts";
import { lockFor, writeDepthSources, type Obj } from "../../helpers/depth.ts";
import { installOfflineFetch } from "../../helpers/readers.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";
import {
  HOST,
  HOUR,
  MIN,
  TAWES_ID,
  bodyForUrl,
  parseTawesUrl,
  rawResponse,
  tawesDoc,
  tawesEntry,
  utc,
} from "../../helpers/tawes.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

const ID_11311 = 71;
function entry11311(): Obj {
  const e = tawesEntry({ id: ID_11311, stationId: "11311" });
  Object.assign(e, {
    resort: "St Anton",
    name: "GeoSphere TAWES St. Anton/Arlberg",
    resort_lat: 47.1297,
    resort_lon: 10.2683,
    resort_base_m: 1304,
    resort_top_m: 2811,
  });
  Object.assign(e["station"] as Obj, {
    name: "St. Anton/Arlberg",
    lat: 47.131389,
    lon: 10.266667,
    elevation_m: 1304,
    distance_km: 0.22,
  });
  return e;
}
const doc = tawesDoc([tawesEntry(), entry11311()]);
const files = writeDepthSources(makeTmpDir("tawes-display-src"), doc, lockFor(doc));
const ALL = loadSources(files.sources, files.lock);
const src = (id: number): SourceEntry => {
  const e = ALL.get(id);
  assert.ok(e, `entry ${String(id)} loaded`);
  return e;
};

function rig(start: number, sources: Map<number, SourceEntry>, status?: (url: string) => number) {
  const clock = { now: start };
  const feedDir = join(makeTmpDir("tawes-display-out"), "feed");
  const fetcher = fakeFetcher(
    () => clock.now,
    (u): RawResponse =>
      status !== undefined && status(u) !== 200
        ? rawResponse(
            '{"message":"Too Many Requests"}',
            u,
            clock.now,
            status(u),
            "application/json",
          )
        : rawResponse(bodyForUrl(u, clock.now), u, clock.now),
  );
  const rec = createRecorder({
    stateDir: makeTmpDir("tawes-display-state"),
    feedDir,
    sources,
    parsers: new Map(),
    display: new Map(
      [...sources.values()].map((s) => [
        s.id,
        { name: s.resort, place: s.resort, region: s.region },
      ]),
    ),
    markets: () => [],
    fetcher,
    now: () => clock.now,
  });
  return {
    calls: fetcher.calls,
    async runTo(to: number) {
      for (; clock.now <= to; clock.now += MIN) await rec.tick();
    },
    feedText: (id: number) => readFileSync(join(feedDir, `${String(id)}.json`), "utf8"),
    close: () => {
      rec.close();
    },
  };
}

// The saved rows end 2026-12-04T11:00Z; run inside them.
const START = utc(2026, 12, 4, 8, 30);
const END = utc(2026, 12, 4, 11, 50);

describe("§20.20 display recorder: hourly, one request per station, the §20.20 URL of its own slot", () => {
  it("every request is the exact form, TO = the request's hour, FROM = TO - 32 h; allowed hosts [the API host]", async () => {
    const r = rig(START, new Map([[TAWES_ID, src(TAWES_ID)]]));
    await r.runTo(END);
    assert.ok(r.calls.length >= 3, `only ${String(r.calls.length)} requests in 3 h 20 min`);
    for (const c of r.calls) {
      const u = parseTawesUrl(c.url);
      assert.ok(u, `not the §20.20 form: ${c.url}`);
      assert.equal(u.id, "8989044");
      assert.equal(
        u.to,
        Math.floor(c.at / HOUR) * HOUR,
        `${c.url} at ${new Date(c.at).toISOString()}`,
      );
      assert.equal(u.from, u.to - 32 * HOUR);
      assert.deepEqual(c.allowedHosts, [HOST]);
    }
    r.close();
  });
  it("hourly: exactly one request per UTC hour per station, one in each full hour (9, 10, 11Z)", async () => {
    const r = rig(START, new Map([[TAWES_ID, src(TAWES_ID)]]));
    await r.runTo(END);
    const perHour = new Map<number, number>();
    for (const c of r.calls) {
      const h = Math.floor(c.at / HOUR) * HOUR;
      perHour.set(h, (perHour.get(h) ?? 0) + 1);
    }
    for (const [h, n] of perHour) assert.equal(n, 1, new Date(h).toISOString());
    for (const h of [9, 10, 11])
      assert.ok(perHour.has(utc(2026, 12, 4, h)), `no request in ${String(h)}Z`);
    r.close();
  });
  it("two stations: one request per station per hour, each for its own id", async () => {
    const r = rig(
      START,
      new Map([
        [TAWES_ID, src(TAWES_ID)],
        [ID_11311, src(ID_11311)],
      ]),
    );
    await r.runTo(END);
    const ids = r.calls.map((c) => parseTawesUrl(c.url)?.id);
    assert.equal(
      ids.filter((x) => x === "8989044").length,
      ids.filter((x) => x === "11311").length,
    );
    assert.ok(
      ids.every((x) => x === "8989044" || x === "11311"),
      ids.join(","),
    );
    r.close();
  });
  it("depth_now from the real body: 20.0 cm -> 200 mm at 2026-12-04T11:00:00Z", async () => {
    const r = rig(START, new Map([[TAWES_ID, src(TAWES_ID)]]));
    await r.runTo(END);
    const f = JSON.parse(r.feedText(TAWES_ID)) as Obj;
    assert.equal(f["metric"], "DEPTH_GAIN");
    assert.deepEqual(f["depth_now"], { mm: 200, at: "2026-12-04T11:00:00Z" });
    r.close();
  });
  it("11311: depth_now 2.0 cm -> 20 mm at 2026-12-04T11:00:00Z", async () => {
    const r = rig(START, new Map([[ID_11311, src(ID_11311)]]));
    await r.runTo(END);
    const f = JSON.parse(r.feedText(ID_11311)) as Obj;
    assert.deepEqual(f["depth_now"], { mm: 20, at: "2026-12-04T11:00:00Z" });
    r.close();
  });
  it("HTTP 429 in one hour: no extra request in that hour (never sends faster); next hour fetched as usual", async () => {
    const bad = utc(2026, 12, 4, 10);
    const r = rig(START, new Map([[TAWES_ID, src(TAWES_ID)]]), (u) =>
      parseTawesUrl(u)?.to === bad ? 429 : 200,
    );
    await r.runTo(END);
    const perHour = new Map<number, number>();
    for (const c of r.calls) {
      const h = Math.floor(c.at / HOUR) * HOUR;
      perHour.set(h, (perHour.get(h) ?? 0) + 1);
    }
    assert.equal(perHour.get(bad), 1, r.calls.map((c) => new Date(c.at).toISOString()).join(", "));
    assert.equal(perHour.get(utc(2026, 12, 4, 11)), 1);
    r.close();
  });
});
