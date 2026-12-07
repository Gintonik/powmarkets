// docs/oracle.md §20.25 through the two depth engines (arpav-hs@1 settlement, depth-arpav@1 station setup): the real
// Monte Piana body read as a round; station binding by the request URL (a redirect is refused); the clock rule seen from
// the fetch time; entry units; content type; one body per round. Written from the spec only.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { parserFor } from "../../../src/adapter.ts";
import { depthSeries } from "../../../src/engines/station-depth/v1.ts";
import { loadSources } from "../../../src/sources.ts";
import { writeDepthSources } from "../../helpers/depth.ts";
import { installOfflineFetch } from "../../helpers/readers.ts";
import {
  ARPAV_AUTO_ID,
  ARPAV_ID,
  FILE_MP,
  MP,
  MP_FETCHED_AT,
  arpavAutoEntry,
  arpavDoc,
  arpavEntry,
  endpointOf,
  fixtureText,
  rawResponse,
  utc,
  ORN,
} from "../../helpers/arpav.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

const files = writeDepthSources(makeTmpDir("arpav-engine-src"), arpavDoc([arpavAutoEntry()]));
const sources = loadSources(files.sources, files.lock);
// one source per station (§20.25): the manual entry is loaded from a document of its own
const filesManual = writeDepthSources(makeTmpDir("arpav-engine-src-m"), arpavDoc([arpavEntry()]));
const MANUAL = loadSources(filesManual.sources, filesManual.lock).get(ARPAV_ID)!;
const AUTO = sources.get(ARPAV_AUTO_ID)!;
const body = fixtureText(FILE_MP);
const url = endpointOf(MP);
const good = rawResponse(body, url, MP_FETCHED_AT);
const parse = (r = good) => parserFor(AUTO)!.parse(AUTO, [r]);
const err = (p: ReturnType<typeof parse>): string => (p.ok ? "ok" : p.error);

describe("§20.25 the settlement engine arpav-hs@1", () => {
  it("one request: the entry endpoint itself, whatever the slot", () => {
    const parser = parserFor(AUTO)!;
    for (const slot of [utc(2026, 12, 4, 10), utc(2026, 12, 4, 12), utc(2027, 1, 20, 12)])
      assert.deepEqual(parser.requests(AUTO, "2026-12-01", "2026-12-04", slot), [{ url }]);
  });
  it("the real body gives a depth round: capture = the fetch time, readings in mm up to 20:00 local (19:00Z)", () => {
    const p = parse();
    assert.equal(p.ok, true, JSON.stringify(p).slice(0, 300));
    if (p.depth === undefined) return assert.fail("no depth round");
    assert.equal(p.depth.capture_ms, Math.floor(MP_FETCHED_AT / 1000) * 1000);
    assert.equal(p.depth.rows.length, 136);
    assert.deepEqual(p.depth.rows[0], [utc(2026, 12, 1, 23, 30), 270]);
    assert.deepEqual(p.depth.rows.at(-1), [utc(2026, 12, 4, 19), 260]);
    assert.deepEqual(p.days, []);
  });
  it("the clock rule is exactly fetch time + 10 min: aggiornamento 20:25 local = 19:25Z is accepted from 19:15:00Z, not from 19:14:59Z", () => {
    assert.equal(parse(rawResponse(body, url, utc(2026, 12, 4, 19, 15, 0))).ok, true);
    assert.equal(err(parse(rawResponse(body, url, utc(2026, 12, 4, 19, 14, 59)))), "schema");
  });
  it("a fetch time more than 10 min before the newest aggiornamento (20:25 local = 19:25Z) refuses the body (clock rule): schema", () => {
    const p = parse(rawResponse(body, url, utc(2026, 12, 4, 19, 10)));
    assert.equal(err(p), "schema");
  });
  it("final_url with another codseqst (a same-host redirect) -> schema; so is any final_url that differs", () => {
    for (const f of [endpointOf(ORN), `${url}&x=1`, url.replace("https:", "http:")])
      assert.equal(err(parse({ ...good, final_url: f })), "schema", f);
  });
  it("a request URL that is not this station's table URL -> schema", () => {
    assert.equal(err(parse(rawResponse(body, endpointOf(ORN), MP_FETCHED_AT))), "schema");
  });
  it("the body of another station behind this station's URL: not detectable by codice alone, but a body with mixed codice is refused", () => {
    const mixed = body.replace('"codice":394', '"codice":395');
    assert.equal(err(parse(rawResponse(mixed, url, MP_FETCHED_AT))), "schema");
  });
  it("content type text/html or a non-200 status is refused; text/plain is accepted as for the other JSON networks", () => {
    const html = { ...good, headers: { "content-type": "text/html" } };
    assert.equal(err(parse(html)), "schema");
    assert.equal(err(parse({ ...good, status: 404 })), "http");
    assert.equal(parse({ ...good, headers: { "content-type": "text/plain" } }).ok, true);
  });
  it("two bodies in one round are refused", () => {
    const p = parserFor(AUTO)!.parse(AUTO, [good, good]);
    assert.equal(p.ok, false);
  });
  it("entry units other than cm -> units", () => {
    const bad = { ...AUTO, units: "in" } as typeof AUTO;
    assert.equal(err(parserFor(bad)!.parse(bad, [good])), "units");
  });
  it("a body with a null-only snow series gives no reading but is not 0", () => {
    const nulls = body.replace(
      /("nome_sensore":"Altezza neve","dataora":"[^"]*","valore":)"[^"]*"/g,
      "$1null",
    );
    const p = parse(rawResponse(nulls, url, MP_FETCHED_AT));
    assert.equal(p.ok, true, JSON.stringify(p).slice(0, 200));
    assert.ok(p.depth);
    assert.equal(p.depth.rows.length, 0);
  });
});

describe("§20.25 the entry's arpav_codice binds the body to the station", () => {
  const orn = rawResponse(
    fixtureText("meteogrammi-tabella-300001960.json"),
    url,
    utc(2026, 12, 4, 19, 28, 53),
  );
  it("Ornella's real body behind the Monte Piana URL and entry is refused: schema, in both engines", () => {
    assert.equal(err(parse(orn)), "schema");
    const s = depthSeries("depth-arpav@1", MANUAL, [orn]);
    assert.ok("ok" in s);
    assert.equal(s.error, "schema");
  });
  it("an entry without arpav_codice cannot read (schema)", () => {
    const e = structuredClone(AUTO) as unknown as { station: Record<string, unknown> };
    delete e.station["arpav_codice"];
    assert.equal(
      err(parserFor(e as unknown as typeof AUTO)!.parse(e as unknown as typeof AUTO, [good])),
      "schema",
    );
  });
});

describe("§20.25 the station-setup engine depth-arpav@1", () => {
  it("control: final_url = url reads", () => {
    const s = depthSeries("depth-arpav@1", MANUAL, [good]);
    assert.ok(!("ok" in s), JSON.stringify(s).slice(0, 200));
    assert.equal(s.readings.length, 136);
    assert.equal(s.readings.at(-1)?.mm, 260);
  });
  it("a redirect (final_url differs) -> schema", () => {
    const s = depthSeries("depth-arpav@1", MANUAL, [{ ...good, final_url: endpointOf(ORN) }]);
    assert.ok("ok" in s);
    assert.equal(s.error, "schema");
  });
  it("units other than cm -> units", () => {
    const bad = { ...MANUAL, units: "in" } as typeof MANUAL;
    const s = depthSeries("depth-arpav@1", bad, [good]);
    assert.ok("ok" in s);
    assert.equal(s.error, "units");
  });
});
