// docs/oracle.md §20.20 "fast station setup (§21: oracle/station-formats/geosphere-tawes.yaml, parser id
// depth-geosphere-tawes@1)": the shipped format file loads with the other formats; host exactly
// dataset.api.hub.geosphere.at; the station id is the TAWES id (^[1-9][0-9]{3,6}$); every URL it expands to is the
// exact §20.20 request (TO = the round's time floored to the hour, FROM = TO - 32 h), and stations.ts's own copy of
// the window equals depth-snapshots.ts's (tawesUrl) at every instant tried. Written from the spec only.
// ASSUMED (as test/unit/stations/nwac.test.ts): loadFormats(dir) -> Map of formats with the yaml keys;
// expandUrls(template, { id, tz, now_ms }) -> string[].
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expandUrls, loadFormats } from "../../../src/stations.ts";
import { ORACLE_ROOT } from "../../helpers/paths.ts";
import { installOfflineFetch } from "../../helpers/readers.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";
import { HOST, HOUR, MIN, tawesUrlAt } from "../../helpers/tawes.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

const FORMATS_DIR = join(ORACLE_ROOT, "station-formats");
type Fmt = Record<string, unknown>;
function shipped(): Fmt {
  assert.ok(
    existsSync(join(FORMATS_DIR, "geosphere-tawes.yaml")),
    "oracle/station-formats/geosphere-tawes.yaml is missing",
  );
  const m = loadFormats(FORMATS_DIR) as unknown as Map<string, Fmt>;
  const f = [...m.values()].find((x) => x["name"] === "geosphere-tawes");
  assert.ok(f, "geosphere-tawes is not among the loaded formats");
  return f;
}
const expand = (id: string, nowMs: number, tz = "Europe/Vienna") => [
  ...expandUrls(String(shipped()["data_url"]), { id, tz, now_ms: nowMs }),
];

describe("§20.20 the shipped station format geosphere-tawes", () => {
  it("loads beside the other formats (eccc-swob, nwac still load)", () => {
    shipped();
    const names = [...(loadFormats(FORMATS_DIR) as unknown as Map<string, Fmt>).values()].map(
      (x) => x["name"],
    );
    for (const n of ["eccc-swob", "nwac", "geosphere-tawes"])
      assert.ok(names.includes(n), names.join(", "));
  });
  it("parser id depth-geosphere-tawes@1, measures depth, units cm, hosts exactly [the API host], UTC payload", () => {
    const f = shipped();
    assert.equal(f["engine"], "depth-geosphere-tawes@1");
    assert.equal(f["measures"], "depth");
    assert.equal(f["units"], "cm");
    assert.deepEqual(f["hosts"], [HOST]);
    assert.equal((f["time"] as Fmt)["payload"], "utc");
  });
  it("anchor_tz includes Europe/Vienna", () => {
    assert.ok((shipped()["anchor_tz"] as string[]).includes("Europe/Vienna"));
  });
  it("data_url is the §20.20 template on the API host with {id}", () => {
    const u = String(shipped()["data_url"]);
    assert.ok(
      u.startsWith(
        `https://${HOST}/v1/station/historical/tawes-v1-10min?parameters=SCHNEE&station_ids={id}&start=`,
      ),
      u,
    );
    assert.ok(u.endsWith("&output_format=csv"), u);
  });
  it("station_id: accepts 1000, 11311, 8989044, 9999999; refuses 999, 10000000, 011311, 0, empty, 11311a", () => {
    const p = new RegExp((shipped()["station_id"] as { pattern: string }).pattern);
    for (const ok of ["1000", "11311", "8989044", "9999999"]) assert.match(ok, p);
    for (const bad of ["999", "10000000", "011311", "0", "", "11311a", " 11311"])
      assert.doesNotMatch(bad, p);
  });
});

describe("§20.20 the format's expansions are the exact §20.20 request", () => {
  for (const [label, nowIso] of [
    ["the research run 2026-12-04 11:44:19Z", "2026-12-04T11:44:19Z"],
    ["the recorder slot :07 (2026-12-04 10:07Z)", "2026-12-04T10:07:00Z"],
    ["exactly on the hour", "2026-12-10T09:00:00Z"],
    ["one ms before the hour", "2026-12-10T08:59:59.999Z"],
    ["across a year", "2027-01-01T03:07:00Z"],
    ["on the Vienna DST day (2027-03-28 01:30Z)", "2027-03-28T01:30:00Z"],
  ] as const)
    it(`${label}: one URL, station 8989044, TO = floored hour, FROM = TO - 32 h`, () => {
      const now = Date.parse(nowIso);
      assert.deepEqual(expand("8989044", now), [tawesUrlAt("8989044", now)]);
    });
  it("the zone passed does not change the URL (UTC times)", () => {
    const now = Date.parse("2026-12-04T11:44:19Z");
    assert.deepEqual(expand("11311", now, "Europe/Vienna"), expand("11311", now, "America/Denver"));
  });
  it("stations.ts's window equals depth-snapshots.ts tawesUrl at every 7 minutes over 3 days (incl. DST end 2027-10-31)", async () => {
    const m = (await import("../../../src/depth-snapshots.ts")) as unknown as Record<
      string,
      unknown
    >;
    const tawesUrl = m["tawesUrl"] as (id: string, slot: number) => string;
    assert.equal(typeof tawesUrl, "function", "depth-snapshots.ts exports tawesUrl");
    const tpl = String(shipped()["data_url"]);
    for (const start of [Date.parse("2026-12-03T00:00:00Z"), Date.parse("2027-10-30T00:00:00Z")])
      for (let t = start; t < start + 72 * HOUR; t += 7 * MIN) {
        const got = [...expandUrls(tpl, { id: "11311", tz: "Europe/Vienna", now_ms: t })];
        assert.deepEqual(got, [tawesUrl("11311", t)], new Date(t).toISOString());
      }
  });
});

describe("§20.20 a data_url cannot mix {nwac_*} and {tawes_*} placeholders", () => {
  it("a format with {nwac_from} and {tawes_to} is refused", () => {
    const text = readFileSync(join(FORMATS_DIR, "geosphere-tawes.yaml"), "utf8")
      .replace("start={tawes_from}", "start={nwac_from}")
      .replace("end={tawes_to}", "end={nwac_to}&x={tawes_to}");
    assert.ok(text.includes("{nwac_from}") && text.includes("{tawes_to}"), "fixture edit");
    const dir = makeTmpDir("tawes-mix");
    writeFileSync(join(dir, "geosphere-tawes.yaml"), text);
    assert.throws(() => loadFormats(dir), /cannot be mixed|mixed/);
  });
});
