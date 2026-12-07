// docs/oracle.md §20.19 "fast station setup (§21: oracle/station-formats/slf-imis.yaml, parser id depth-slf-imis@1)":
// the shipped format file loads with the other formats; host exactly measurement-api.slf.ch; units cm; times UTC;
// the station id is the IMIS code ^[A-Z]{3,4}[0-9]$; every URL it expands to is the exact §20.19 endpoint (one per
// round, independent of the time and zone); the recorder schedule is hourly. Written from the spec only.
// ASSUMED (as test/unit/stations/nwac.test.ts): loadFormats(dir) → Map of formats with the yaml keys;
// expandUrls(template, { id, tz, now_ms }) → string[].
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { expandUrls, loadFormats } from "../../../src/stations.ts";
import { ORACLE_ROOT } from "../../helpers/paths.ts";
import { installOfflineFetch } from "../../helpers/readers.ts";
import { FORMAT_ENGINE, HOST, slfUrl } from "../../helpers/slf-imis.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

const FORMATS_DIR = join(ORACLE_ROOT, "station-formats");
type Fmt = Record<string, unknown>;
function shipped(): Fmt {
  assert.ok(
    existsSync(join(FORMATS_DIR, "slf-imis.yaml")),
    "oracle/station-formats/slf-imis.yaml is missing",
  );
  const m = loadFormats(FORMATS_DIR) as unknown as Map<string, Fmt>;
  const f = [...m.values()].find((x) => x["name"] === "slf-imis");
  assert.ok(f, "slf-imis is not among the loaded formats");
  return f;
}

describe("§20.19 the shipped station format slf-imis", () => {
  it("loads beside the other formats (eccc-swob, nwac still load)", () => {
    shipped();
    const names = [...(loadFormats(FORMATS_DIR) as unknown as Map<string, Fmt>).values()].map(
      (x) => x["name"],
    );
    for (const n of ["eccc-swob", "nwac", "slf-imis"])
      assert.ok(names.includes(n), names.join(", "));
  });
  it("parser id depth-slf-imis@1, measures depth, units cm, hosts exactly [measurement-api.slf.ch], times UTC", () => {
    const f = shipped();
    assert.equal(f["engine"], FORMAT_ENGINE);
    assert.equal(f["measures"], "depth");
    assert.equal(f["units"], "cm");
    assert.deepEqual(f["hosts"], [HOST]);
    assert.equal((f["time"] as Fmt)["payload"], "utc");
  });
  it("the HS field (never HN_*): extract.field is HS", () => {
    assert.deepEqual(shipped()["extract"], { field: "HS" });
  });
  it("anchor_tz includes Europe/Zurich", () => {
    assert.ok((shipped()["anchor_tz"] as string[]).includes("Europe/Zurich"));
  });
  it("the recorder schedule is hourly (every_min 60)", () => {
    assert.deepEqual(shipped()["schedule"], { every_min: 60 });
  });
  it("station_id: accepts WFJ2, GOR2, DAV2, ABC1; refuses wfj2, WFJ, WFJ22, WF2, WFJJJ2, 1WFJ, WFJ-2, empty", () => {
    const p = new RegExp((shipped()["station_id"] as { pattern: string }).pattern);
    for (const ok of ["WFJ2", "GOR2", "DAV2", "ABC1"]) assert.match(ok, p);
    for (const bad of ["wfj2", "WFJ", "WFJ22", "WF2", "WFJJJ2", "1WFJ", "WFJ-2", ""])
      assert.doesNotMatch(bad, p);
  });
});

describe("§20.19 the format's expansions are the exact endpoint", () => {
  for (const [label, nowIso, tz] of [
    ["the research run (2026-12-04 11:45Z)", "2026-12-04T11:45:00Z", "Europe/Zurich"],
    ["exactly on the hour", "2026-12-10T07:00:00Z", "Europe/Zurich"],
    ["across a year", "2027-01-01T00:07:00Z", "Europe/Rome"],
    ["on a DST day", "2027-03-28T01:30:00Z", "Europe/Paris"],
  ] as const)
    it(`${label}: one URL, the §20.19 endpoint of WFJ2`, () => {
      const got = expandUrls(String(shipped()["data_url"]), {
        id: "WFJ2",
        tz,
        now_ms: Date.parse(nowIso),
      });
      assert.deepEqual([...got], [slfUrl("WFJ2")]);
    });
  it("GOR2 expands to its own endpoint", () => {
    const got = expandUrls(String(shipped()["data_url"]), {
      id: "GOR2",
      tz: "Europe/Zurich",
      now_ms: Date.parse("2026-12-04T11:45:00Z"),
    });
    assert.deepEqual([...got], [slfUrl("GOR2")]);
  });
});
