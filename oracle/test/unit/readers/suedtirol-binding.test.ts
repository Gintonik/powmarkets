// docs/oracle.md §20.21 station binding (audit M1, M2): the body has no station field, so the request URL (and the
// file name of a saved body) is the only binding to the station.
//  - a response whose final_url differs from its request URL (a same-host redirect to another station code) is refused
//    (schema) by both depth engines (suedtirol-hs@1 and depth-suedtirol-meteo@1);
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { parserFor } from "../../../src/adapter.ts";
import { depthSeries } from "../../../src/engines/station-depth/v1.ts";
import { loadSources } from "../../../src/sources.ts";
import { writeDepthSources } from "../../helpers/depth.ts";
import { installOfflineFetch } from "../../helpers/readers.ts";
import {
  FILE_61690SF,
  SUED_AUTO_ID,
  SUED_ID,
  fixtureText,
  rawResponse,
  suedtirolAutoEntry,
  suedtirolDoc,
  suedtirolEntry,
  urlAt,
  utc,
} from "../../helpers/suedtirol.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

const files = writeDepthSources(
  makeTmpDir("sued-binding-src"),
  suedtirolDoc([suedtirolEntry(), suedtirolAutoEntry()]),
);
const sources = loadSources(files.sources, files.lock);
const MANUAL = sources.get(SUED_ID)!;
const AUTO = sources.get(SUED_AUTO_ID)!;

const at = utc(2026, 12, 4, 3);
const url = urlAt("61690SF", at);
const other = url.replace("station_code=61690SF", "station_code=74200MS");
const fetchedAt = utc(2026, 12, 4, 11, 40);
const body = fixtureText(FILE_61690SF);

describe("§20.21 a same-host redirect to another station code is refused", () => {
  it("control: final_url = url reads in both engines", () => {
    const r = rawResponse(body, url, fetchedAt);
    const p = parserFor(AUTO)!.parse(AUTO, [r]);
    assert.equal(p.ok, true, JSON.stringify(p).slice(0, 200));
    const s = depthSeries("depth-suedtirol-meteo@1", MANUAL, [r]);
    assert.ok(!("ok" in s), JSON.stringify(s).slice(0, 200));
  });
  it("suedtirol-hs@1: final_url with another station code -> schema", () => {
    const r = { ...rawResponse(body, url, fetchedAt), final_url: other };
    const p = parserFor(AUTO)!.parse(AUTO, [r]);
    assert.equal(p.ok, false);
    assert.equal((p as { error: string }).error, "schema");
  });
  it("depth-suedtirol-meteo@1: final_url with another station code -> schema", () => {
    const r = { ...rawResponse(body, url, fetchedAt), final_url: other };
    const s = depthSeries("depth-suedtirol-meteo@1", MANUAL, [r]);
    assert.ok("ok" in s);
    assert.equal(s.error, "schema");
  });
});
