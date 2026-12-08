// docs/oracle.md §20.22 "fast station setup (§21: oracle/station-formats/meteofrance-obs.yaml, parser
// depth-meteofrance-obs@1)": the shipped format file loads with the other formats; host exactly
// public-api.meteofrance.fr; station id ^[0-9]{8}$ (leading zeros kept); the display recorder's call is the endpoint
// WITHOUT `date` (the newest reading), so the format expands to exactly that URL. Written from the spec only.
// ASSUMED (as stations/nwac.test.ts): loadFormats(dir) → Map of formats with the yaml keys;
// expandUrls(template, { id, tz, now_ms }) → string[].
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { expandUrls, loadFormats } from "../../../src/stations.ts";
import { ORACLE_ROOT } from "../../helpers/paths.ts";
import { installOfflineFetch } from "../../helpers/readers.ts";
import { MF_FORMAT_ENGINE, MF_HOST, mfLatestUrl } from "../../helpers/meteofrance-obs.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

const FORMATS_DIR = join(ORACLE_ROOT, "station-formats");
type Fmt = Record<string, unknown>;
function shipped(): Fmt {
  assert.ok(
    existsSync(join(FORMATS_DIR, "meteofrance-obs.yaml")),
    "oracle/station-formats/meteofrance-obs.yaml is missing",
  );
  const m = loadFormats(FORMATS_DIR) as unknown as Map<string, Fmt>;
  const f = [...m.values()].find((x) => x["name"] === "meteofrance-obs");
  assert.ok(f, "meteofrance-obs is not among the loaded formats");
  return f;
}

describe("§20.22 the shipped station format meteofrance-obs", () => {
  it("loads beside the other formats (eccc-swob and nwac still load)", () => {
    shipped();
    const names = [...(loadFormats(FORMATS_DIR) as unknown as Map<string, Fmt>).values()].map(
      (x) => x["name"],
    );
    for (const n of ["eccc-swob", "nwac", "meteofrance-obs"])
      assert.ok(names.includes(n), names.join(", "));
  });
  it("parser depth-meteofrance-obs@1, measures depth, hosts exactly [public-api.meteofrance.fr]", () => {
    const f = shipped();
    assert.equal(f["engine"], MF_FORMAT_ENGINE);
    assert.equal(f["measures"], "depth");
    assert.deepEqual(f["hosts"], [MF_HOST]);
  });
  it("station_id: accepts 74056405, 73296406, 05046401; refuses 7405640, 740564050, 7405640A, empty", () => {
    const p = new RegExp((shipped()["station_id"] as { pattern: string }).pattern);
    for (const ok of ["74056405", "73296406", "05046401"]) assert.match(ok, p);
    for (const bad of ["7405640", "740564050", "7405640A", "", "74056405 "])
      assert.doesNotMatch(bad, p);
  });
  it("data_url never carries an apikey", () => {
    assert.doesNotMatch(String(shipped()["data_url"]), /apikey/i);
  });
  for (const nowIso of ["2026-12-04T12:07:00Z", "2027-03-28T09:07:00Z", "2027-01-01T00:07:00Z"])
    it(`expands at ${nowIso} to exactly the no-date URL of the station`, () => {
      const got = expandUrls(String(shipped()["data_url"]), {
        id: "74056405",
        tz: "Europe/Paris",
        now_ms: Date.parse(nowIso),
      });
      assert.deepEqual([...got], [mfLatestUrl("74056405")]);
    });
  it("leading zeros kept in the expansion (05046401)", () => {
    const got = expandUrls(String(shipped()["data_url"]), {
      id: "05046401",
      tz: "Europe/Paris",
      now_ms: 0,
    });
    assert.deepEqual([...got], [mfLatestUrl("05046401")]);
  });
});
