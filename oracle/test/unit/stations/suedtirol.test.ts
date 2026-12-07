// docs/oracle.md §20.21 "fast station setup (§21: oracle/station-formats/suedtirol-meteo.yaml, parser id
// depth-suedtirol-meteo@1)": the shipped format loads with the others; host exactly geoservices.buergernetz.bz.it;
// station id ^[0-9]{5}[A-Z]{2}$; every URL it expands to is the exact §20.21 request of that round time (Europe/Rome
// dates whatever zone is passed), and equals depth-snapshots.ts suedtirolUrl (stations.ts keeps its own copy of the
// window rule, O42; the two must never drift); the recorded fixture folder test/fixtures/formats/suedtirol-meteo
// (bookmark.json, expected.json, seasons.json) is consistent with the saved samples. Written from the spec only.
// INTERFACE (as test/unit/stations/nwac.test.ts): loadFormats(dir), expandUrls(template, { id, tz, now_ms }).
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expandUrls, loadFormats } from "../../../src/stations.ts";
import { FIXTURES, ORACLE_ROOT } from "../../helpers/paths.ts";
import { installOfflineFetch } from "../../helpers/readers.ts";
import {
  FILE_61690SF,
  HOST,
  HOUR,
  MIN,
  bodyForUrl,
  fixtureText,
  fixtureValues,
  mmOf,
  parseUrl,
  suedtirolUrlBuilder,
  urlAt,
  utc,
} from "../../helpers/suedtirol.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

const FORMATS_DIR = join(ORACLE_ROOT, "station-formats");
const FIX = join(FIXTURES, "formats", "suedtirol-meteo");
type Fmt = Record<string, unknown>;
function shipped(): Fmt {
  assert.ok(
    existsSync(join(FORMATS_DIR, "suedtirol-meteo.yaml")),
    "oracle/station-formats/suedtirol-meteo.yaml is missing",
  );
  const m = loadFormats(FORMATS_DIR) as unknown as Map<string, Fmt>;
  const f = [...m.values()].find((x) => x["name"] === "suedtirol-meteo");
  assert.ok(f, "suedtirol-meteo is not among the loaded formats");
  return f;
}
const expand = (now: number, tz = "Europe/Rome", id = "61690SF") => [
  ...expandUrls(String(shipped()["data_url"]), { id, tz, now_ms: now }),
];

describe("§20.21 the shipped station format suedtirol-meteo", () => {
  it("loads beside the other formats (nwac, eccc-swob still load)", () => {
    const names = [...(loadFormats(FORMATS_DIR) as unknown as Map<string, Fmt>).values()].map(
      (x) => x["name"],
    );
    for (const n of ["eccc-swob", "nwac", "suedtirol-meteo"])
      assert.ok(names.includes(n), names.join(", "));
  });
  it("parser id depth-suedtirol-meteo@1, measures depth, units cm, hosts exactly [geoservices.buergernetz.bz.it]", () => {
    const f = shipped();
    assert.equal(f["engine"], "depth-suedtirol-meteo@1");
    assert.equal(f["measures"], "depth");
    assert.equal(f["units"], "cm");
    assert.deepEqual(f["hosts"], [HOST]);
  });
  it("anchor_tz names Europe/Rome", () => {
    assert.ok((shipped()["anchor_tz"] as string[]).includes("Europe/Rome"));
  });
  it("data_url is an https template on the timeseries path with {id}", () => {
    const u = String(shipped()["data_url"]);
    assert.ok(u.startsWith(`https://${HOST}/services/meteo/v1/timeseries?station_code=`), u);
    assert.ok(u.includes("{id}"), u);
  });
  it("station_id: accepts 61690SF, 74200MS, 00700WS; refuses 6169SF, 616900SF, 61690sf, 61690S, 61690SFX, empty", () => {
    const p = new RegExp((shipped()["station_id"] as { pattern: string }).pattern);
    for (const ok of ["61690SF", "74200MS", "00700WS"]) assert.match(ok, p);
    for (const bad of ["6169SF", "616900SF", "61690sf", "61690S", "61690SFX", "", " 61690SF"])
      assert.doesNotMatch(bad, p);
  });
});

describe("§20.21 the format's expansions are the exact §20.21 request", () => {
  for (const [label, nowIso, want] of [
    [
      "2026-12-04 11:07Z",
      "2026-12-04T11:07:00Z",
      "https://geoservices.buergernetz.bz.it/services/meteo/v1/timeseries?station_code=61690SF&sensor_code=HS&date_from=20261203&date_to=20261205",
    ],
    [
      "2026-12-04 03:07Z (slot − 32 h on 12-02)",
      "2026-12-04T03:07:00Z",
      "https://geoservices.buergernetz.bz.it/services/meteo/v1/timeseries?station_code=61690SF&sensor_code=HS&date_from=20261202&date_to=20261205",
    ],
    [
      "2026-12-03 23:07Z (00:07 CET on 12-04: TO is 12-05, not 12-04)",
      "2026-12-03T23:07:00Z",
      "https://geoservices.buergernetz.bz.it/services/meteo/v1/timeseries?station_code=61690SF&sensor_code=HS&date_from=20261202&date_to=20261205",
    ],
    [
      "2027-07-01 22:07Z (00:07 CEST on 07-02)",
      "2027-07-01T22:07:00Z",
      "https://geoservices.buergernetz.bz.it/services/meteo/v1/timeseries?station_code=61690SF&sensor_code=HS&date_from=20270630&date_to=20270703",
    ],
  ] as const)
    it(`${label}: one URL`, () => {
      assert.deepEqual(expand(Date.parse(nowIso)), [want]);
    });
  it("the zone passed does not change the URL (the window is in Europe/Rome by rule)", () => {
    const now = Date.parse("2026-12-03T23:07:00Z");
    assert.deepEqual(expand(now, "UTC"), expand(now, "Europe/Rome"));
    assert.deepEqual(expand(now, "America/Los_Angeles"), expand(now, "Europe/Rome"));
  });
  it("stations.ts's window copy equals depth-snapshots suedtirolUrl and the independent rule, every 10 min over a winter week and both DST weeks", async () => {
    const f = await suedtirolUrlBuilder();
    for (const start of [utc(2026, 12, 1), utc(2026, 10, 22), utc(2027, 3, 25)])
      for (let t = start; t < start + 7 * 24 * HOUR; t += 10 * MIN) {
        const got = expand(t, "Europe/Rome", "74200MS");
        assert.deepEqual(got, [f("74200MS", t)], new Date(t).toISOString());
        assert.deepEqual(got, [urlAt("74200MS", t)], new Date(t).toISOString());
      }
  });
});

// ---------------------------------------------------------------- the fixture folder

describe("§21.1 fixture folder test/fixtures/formats/suedtirol-meteo", () => {
  type Rec = {
    body: string;
    content_type: string;
    fetched_at: string;
    url?: string;
    result: unknown;
  };
  const bookmark = () =>
    JSON.parse(readFileSync(join(FIX, "bookmark.json"), "utf8")) as Record<string, unknown>;
  const expected = () => JSON.parse(readFileSync(join(FIX, "expected.json"), "utf8")) as Rec;
  const seasons = () => JSON.parse(readFileSync(join(FIX, "seasons.json"), "utf8")) as Rec[];
  it("bookmark.json: format suedtirol-meteo@<rev>, station 61690SF, data_url = the shipped template with {id}", () => {
    const b = bookmark();
    assert.equal(b["format"], `suedtirol-meteo@${String(shipped()["rev"])}`);
    assert.equal(b["station_id"], "61690SF");
    assert.equal(b["data_url"], String(shipped()["data_url"]).replaceAll("{id}", "61690SF"));
    assert.ok((shipped()["networks"] as string[]).includes(String(b["network"])));
    assert.equal(b["anchor_tz"], "Europe/Rome");
    assert.equal(b["data_tz"], null);
  });
  it("expected.json is the real 61690SF body with its own request URL; the stamp and value are the newest saved row", () => {
    const e = expected();
    assert.equal(readFileSync(join(FIX, e.body), "utf8"), fixtureText(FILE_61690SF));
    assert.equal(
      e.url,
      "https://geoservices.buergernetz.bz.it/services/meteo/v1/timeseries?station_code=61690SF&sensor_code=HS&date_from=20261202&date_to=20261205",
    );
    assert.equal(e.content_type, "application/json");
    const r = e.result as { ok: boolean; stamp: string; days: { mm: number; stamp: string }[] };
    assert.equal(r.ok, true);
    assert.equal(r.stamp, "2026-12-04T11:30:00Z");
    assert.equal(r.days.at(-1)?.mm, 268);
  });
  it("seasons.json: ≥ 3 bodies, each the saved rows of its request window up to its fetch time; values from the saved rows", () => {
    const list = seasons();
    assert.ok(list.length >= 3, String(list.length));
    const vals = fixtureValues(FILE_61690SF);
    for (const s of list) {
      const url = s.url!;
      const u = parseUrl(url);
      assert.ok(u && u.scode === "61690SF", url);
      const at = Date.parse(s.fetched_at);
      assert.equal(
        readFileSync(join(FIX, s.body), "utf8"),
        bodyForUrl(url, at, FILE_61690SF),
        s.body,
      );
      const newest = Math.min(Math.floor(at / (10 * MIN)) * 10 * MIN, utc(2026, 12, 4, 11, 30));
      const r = s.result as { stamp: string; days: { mm: number }[] };
      assert.equal(r.stamp, `${new Date(newest).toISOString().slice(0, 19)}Z`, s.body);
      assert.equal(r.days.at(-1)?.mm, mmOf(vals.get(newest)!), s.body);
    }
  });
});
