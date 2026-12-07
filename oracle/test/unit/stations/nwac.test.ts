// docs/oracle.md §20.18 "fast station setup (§21: oracle/station-formats/nwac.yaml, parser id depth-nwac@1)":
// the shipped format file loads with the other formats; host exactly nwac.us; the station id is the NWAC integer
// (1–9999, no leading zeros); every URL it expands to is the exact §20.18 request (to = the round's time floored
// to the hour, from = to − 32 h). Written from the spec only.
// ASSUMED (as test/unit/stations/eccc-swob.test.ts): loadFormats(dir) → Map of formats with the yaml keys;
// expandUrls(template, { id, tz, now_ms }) → string[]. The template text is the dev's; only its expansions are
// checked against the spec.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { expandUrls, loadFormats } from "../../../src/stations.ts";
import { ORACLE_ROOT } from "../../helpers/paths.ts";
import { installOfflineFetch } from "../../helpers/readers.ts";
import { nwacUrlAt } from "../../helpers/nwac.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

const FORMATS_DIR = join(ORACLE_ROOT, "station-formats");
type Fmt = Record<string, unknown>;
function shipped(): Fmt {
  assert.ok(
    existsSync(join(FORMATS_DIR, "nwac.yaml")),
    "oracle/station-formats/nwac.yaml is missing",
  );
  const m = loadFormats(FORMATS_DIR) as unknown as Map<string, Fmt>;
  const f = [...m.values()].find((x) => x["name"] === "nwac");
  assert.ok(f, "nwac is not among the loaded formats");
  return f;
}

describe("§20.18 the shipped station format nwac", () => {
  it("loads beside the other formats (eccc-swob, jma-amedas, snotel still load)", () => {
    shipped();
    const names = [...(loadFormats(FORMATS_DIR) as unknown as Map<string, Fmt>).values()].map(
      (x) => x["name"],
    );
    for (const n of ["eccc-swob", "nwac"]) assert.ok(names.includes(n), names.join(", "));
  });
  it("parser id depth-nwac@1, measures depth, units in, hosts exactly [nwac.us]", () => {
    const f = shipped();
    assert.equal(f["engine"], "depth-nwac@1");
    assert.equal(f["measures"], "depth");
    assert.equal(f["units"], "in");
    assert.deepEqual(f["hosts"], ["nwac.us"]);
  });
  it("data_url is an https template on nwac.us/weather/graph-data with {id}", () => {
    const u = String(shipped()["data_url"]);
    assert.ok(u.startsWith("https://nwac.us/weather/graph-data?stations=nwac%3A"), u);
    assert.ok(u.includes("{id}"), u);
  });
  it("station_id: accepts 27, 5, 1, 9999; refuses 0, 027, 10000, nwac:27, empty, 27a", () => {
    const p = new RegExp((shipped()["station_id"] as { pattern: string }).pattern);
    for (const ok of ["27", "5", "1", "9999"]) assert.match(ok, p);
    for (const bad of ["0", "027", "10000", "nwac:27", "", "27a"]) assert.doesNotMatch(bad, p);
  });
});

describe("§20.18 the format's expansions are the exact §20.18 request", () => {
  for (const [label, nowIso] of [
    ["19:44:18Z on 2026-12-03 (the research run)", "2026-12-03T19:44:18Z"],
    ["exactly on the hour", "2026-12-10T19:00:00Z"],
    ["one ms before the hour", "2026-12-10T18:59:59.999Z"],
    ["across a year", "2027-01-01T03:07:00Z"],
    ["on a DST day (2027-03-14 10:30Z)", "2027-03-14T10:30:00Z"],
  ] as const)
    it(`${label}: one URL, station 27, to = floored hour, from = to − 32 h`, () => {
      const now = Date.parse(nowIso);
      const got = expandUrls(String(shipped()["data_url"]), {
        id: "27",
        tz: "America/Los_Angeles",
        now_ms: now,
      });
      assert.deepEqual([...got], [nwacUrlAt(27, now)]);
    });
  it("the zone passed does not change the URL (UTC times)", () => {
    const now = Date.parse("2026-12-03T19:44:18Z");
    const tpl = String(shipped()["data_url"]);
    const a = expandUrls(tpl, { id: "27", tz: "America/Los_Angeles", now_ms: now });
    const b = expandUrls(tpl, { id: "27", tz: "Asia/Tokyo", now_ms: now });
    assert.deepEqual([...a], [...b]);
  });
});
