// docs/oracle.md §20.30 through the station-setup engine depth-avalanche-canada@1: the same reader as the settlement engine;
// the request window comes from the slot; station binding by the request URL (a redirect is refused); content type
// application/json only; entry units cm. Written from the spec only.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  AVALANCHE_CANADA_ENGINE,
  STATION_DEPTH_ENGINES,
  depthSeries,
} from "../../../src/engines/station-depth/v1.ts";
import { parserFor } from "../../../src/adapter.ts";
import { loadSources } from "../../../src/sources.ts";
import { writeDepthSources } from "../../helpers/depth.ts";
import { installOfflineFetch } from "../../helpers/readers.ts";
import {
  AV_AUTO_ID,
  DEFAULT_FETCHED_AT,
  avAutoEntry,
  avDoc,
  rawResponse,
  roundUrlOf,
  serveBody,
  utc,
} from "../../helpers/avalanche-canada.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

const files = writeDepthSources(makeTmpDir("avcan-station-engine"), avDoc([avAutoEntry()]));
const AUTO = loadSources(files.sources, files.lock).get(AV_AUTO_ID)!;
const NOW = utc(2026, 12, 5, 19, 7);
const url = roundUrlOf(20, NOW);
const body = serveBody(url, NOW);
const good = rawResponse(body, url, NOW);
const series = (r = good) => depthSeries(AVALANCHE_CANADA_ENGINE, AUTO, [r]);
const failed = (s: ReturnType<typeof series>): string => ("ok" in s ? s.error : "ok");

describe("§20.30 the station-setup engine depth-avalanche-canada@1", () => {
  it("is registered, and its extract must be exactly { field: snowHeight }", () => {
    const def = STATION_DEPTH_ENGINES.get(AVALANCHE_CANADA_ENGINE);
    assert.ok(def);
    assert.ok(def.create({ field: "snowHeight" }));
    for (const bad of [{}, { field: "snow_height" }, { field: "snowHeight", x: 1 }])
      assert.throws(() => def.create(bad), /bad extract/);
  });
  it("requests: the slot decides the window (TO = slot floored to the hour, FROM = TO - 36 h); no slot throws", () => {
    const p = STATION_DEPTH_ENGINES.get(AVALANCHE_CANADA_ENGINE)!.create({ field: "snowHeight" });
    assert.deepEqual(p.requests(AUTO, "2026-12-01", "2026-12-05", NOW), [{ url }]);
    assert.notDeepEqual(p.requests(AUTO, "2026-12-01", "2026-12-05", NOW + 3_600_000), [{ url }]);
    assert.throws(() => p.requests(AUTO, "2026-12-01", "2026-12-05"), /slot/);
  });
  it("the real rows give a depth series in mm, ascending, capture = the fetch time", () => {
    const s = series();
    assert.ok(!("ok" in s), failed(s));
    assert.ok(s.readings.length > 20);
    for (let i = 1; i < s.readings.length; i++)
      assert.ok(s.readings[i]!.at_ms > s.readings[i - 1]!.at_ms);
    assert.ok(s.readings.every((r) => Number.isSafeInteger(r.mm)));
  });
  it("a redirect (final_url differs), a wrong content type and a non-200 status are refused", () => {
    assert.notEqual(failed(series({ ...good, final_url: roundUrlOf(21, NOW) })), "ok");
    assert.notEqual(failed(series({ ...good, headers: { "content-type": "text/plain" } })), "ok");
    assert.notEqual(failed(series({ ...good, status: 500 })), "ok");
  });
  it("another station's rows under this station's URL are refused", () => {
    assert.notEqual(
      failed(series(rawResponse(body.replace(/"stationId":20/g, '"stationId":21'), url, NOW))),
      "ok",
    );
  });
  it("the saved real fetch time is accepted too (control)", () => {
    const u = roundUrlOf(20, DEFAULT_FETCHED_AT);
    assert.ok(
      !("ok" in series(rawResponse(serveBody(u, DEFAULT_FETCHED_AT), u, DEFAULT_FETCHED_AT))),
    );
  });
  it("rows without a snowHeight key travel with the round (keyless), settlement and station engine alike", () => {
    const rows = JSON.parse(body) as Record<string, unknown>[];
    const last = rows[0];
    assert.ok(last);
    Reflect.deleteProperty(last, "snowHeight");
    const text = JSON.stringify(rows);
    const s = series(rawResponse(text, url, NOW));
    assert.ok(!("ok" in s), failed(s));
    assert.deepEqual(s.keyless, [Date.parse(String(last["measurementDateTime"]))]);
    const p = parserFor(AUTO)!.parse(AUTO, [rawResponse(text, url, NOW)]);
    assert.ok(p.ok && p.depth !== undefined);
    assert.deepEqual(p.depth.keyless, s.keyless);
    const clean = parserFor(AUTO)!.parse(AUTO, [good]);
    assert.ok(clean.ok && clean.depth !== undefined);
    assert.equal(clean.depth.keyless, undefined);
  });
});
