// docs/oracle.md §20.24 "fast station setup (§21: oracle/station-formats/lwd-bayern.yaml, parser id
// depth-lwd-bayern@1)": the shipped format loads with the others; host exactly api-la-dok.bayern.de; station id
// ^[1-9][0-9]{0,2}$; the data_url expands to the station's exact endpoint whatever the round time and zone; the
// clock is the fixed zone Etc/GMT-1; the fast-setup fetch is refused without consent (fetch guard); the recorded
// fixture folder test/fixtures/formats/lwd-bayern (bookmark.json, expected.json, seasons.json) is consistent with the
// saved samples. Written from the spec only.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fixedOffsetSeconds } from "../../../src/engines/station-depth/v1.ts";
import { lwdBayernDepth } from "../../../src/depth-readers.ts";
import { expandUrls, loadFormats } from "../../../src/stations.ts";
import { FIXTURES, ORACLE_ROOT } from "../../helpers/paths.ts";
import { installOfflineFetch } from "../../helpers/readers.ts";
import {
  HOST,
  bodyAt,
  fixtureText,
  instantOf,
  fixtureRows,
  mmOf,
  urlOf,
  utc,
} from "../../helpers/lwd-bayern.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

const FORMATS_DIR = join(ORACLE_ROOT, "station-formats");
const FIX = join(FIXTURES, "formats", "lwd-bayern");
type Fmt = Record<string, unknown>;
function shipped(): Fmt {
  assert.ok(
    existsSync(join(FORMATS_DIR, "lwd-bayern.yaml")),
    "oracle/station-formats/lwd-bayern.yaml is missing",
  );
  const m = loadFormats(FORMATS_DIR) as unknown as Map<string, Fmt>;
  const f = [...m.values()].find((x) => x["name"] === "lwd-bayern");
  assert.ok(f, "lwd-bayern is not among the loaded formats");
  return f;
}
const expand = (now: number, tz = "Europe/Berlin", id = "2") => [
  ...expandUrls(String(shipped()["data_url"]), { id, tz, now_ms: now }),
];

describe("§20.24 the shipped station format lwd-bayern", () => {
  it("loads beside the other formats (nwac, suedtirol-meteo still load)", () => {
    const names = [...(loadFormats(FORMATS_DIR) as unknown as Map<string, Fmt>).values()].map(
      (x) => x["name"],
    );
    for (const n of ["eccc-swob", "nwac", "suedtirol-meteo", "lwd-bayern"])
      assert.ok(names.includes(n), names.join(", "));
  });
  it("parser id depth-lwd-bayern@1, measures depth, units cm, hosts exactly [api-la-dok.bayern.de]", () => {
    const f = shipped();
    assert.equal(f["engine"], "depth-lwd-bayern@1");
    assert.equal(f["measures"], "depth");
    assert.equal(f["units"], "cm");
    assert.deepEqual(f["hosts"], [HOST]);
    assert.deepEqual(f["page_hosts"], ["lawinenwarndienst.bayern.de"]);
  });
  it("the clock is the fixed zone Etc/GMT-1 (UTC+01:00 all year); anchor_tz names Europe/Berlin", () => {
    const f = shipped();
    assert.deepEqual(f["time"], { payload: "network_fixed", network_tz: "Etc/GMT-1" });
    assert.ok((f["anchor_tz"] as string[]).includes("Europe/Berlin"));
  });
  it("the format's network_tz offset equals the reader's fixed +3600 s (one TS string, one instant)", () => {
    const tz = (shipped()["time"] as { network_tz: string }).network_tz;
    assert.equal(fixedOffsetSeconds(tz), 3600);
    const row = '[{"ID":"2","TS":"2026-12-04 08:00:00","HS":41.2}]';
    const p = lwdBayernDepth(row, { stationId: "2", url: null, fetchedAtMs: null });
    assert.equal(p.stamps[0], utc(2026, 12, 4, 8) - (fixedOffsetSeconds(tz) ?? 0) * 1000);
  });
  it("data_url is the weatherWeb URL with {id}, no query", () => {
    assert.equal(String(shipped()["data_url"]), `https://${HOST}/public/weatherWeb/{id}`);
  });
  it("station_id: accepts 1, 2, 14, 20, 999; refuses 0, 02, 1000, a, empty, ' 2'", () => {
    const p = new RegExp((shipped()["station_id"] as { pattern: string }).pattern);
    for (const ok of ["1", "2", "14", "20", "999"]) assert.match(ok, p);
    for (const bad of ["0", "02", "1000", "a", "", " 2", "2 ", "-1"]) assert.doesNotMatch(bad, p);
  });
  it("the shipped yaml says it is consent-gated and names the credit", () => {
    const text = readFileSync(join(FORMATS_DIR, "lwd-bayern.yaml"), "utf8");
    assert.match(text, /CONSENT-GATED/);
    assert.match(text, /Data: Lawinenwarndienst Bayern \(lawinenwarndienst\.bayern\.de\)/);
  });
});

describe("§20.24 the format's expansion is the station's exact endpoint", () => {
  it("one URL, the same at every round time and for every zone passed", () => {
    for (const t of [utc(2026, 12, 4, 11, 7), utc(2026, 12, 3, 23, 7), utc(2027, 7, 1, 22, 7)])
      for (const tz of ["Europe/Berlin", "UTC", "America/Los_Angeles"])
        assert.deepEqual(expand(t, tz), [urlOf(2)]);
    assert.deepEqual(expand(utc(2026, 12, 4), "Europe/Berlin", "14"), [urlOf(14)]);
  });
});

describe("§21.1 fixture folder test/fixtures/formats/lwd-bayern", () => {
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
  it("bookmark.json: format lwd-bayern@<rev>, station 2, data_url = the shipped template with {id}", () => {
    const b = bookmark();
    assert.equal(b["format"], `lwd-bayern@${String(shipped()["rev"])}`);
    assert.equal(b["station_id"], "2");
    assert.equal(b["data_url"], String(shipped()["data_url"]).replaceAll("{id}", "2"));
    assert.ok((shipped()["networks"] as string[]).includes(String(b["network"])));
    assert.equal(b["anchor_tz"], "Europe/Berlin");
    assert.equal(b["data_tz"], null);
  });
  it("expected.json is the real station 2 body with its own request URL; the stamp and value are the newest saved row", () => {
    const e = expected();
    assert.equal(readFileSync(join(FIX, e.body), "utf8"), fixtureText("weatherWeb-2.json"));
    assert.equal(e.url, urlOf(2));
    assert.equal(e.content_type, "application/json");
    assert.equal(e.fetched_at, "2026-12-04T19:29:14Z");
    const r = e.result as { ok: boolean; stamp: string; days: { mm: number; stamp: string }[] };
    assert.equal(r.ok, true);
    assert.equal(r.stamp, "2026-12-04T19:10:00Z");
    assert.equal(r.days.at(-1)?.mm, 412);
  });
  it("seasons.json: >= 3 bodies, each the saved rows published 15 min before its fetch time; values from the saved rows", () => {
    const list = seasons();
    assert.ok(list.length >= 3, String(list.length));
    const rows = fixtureRows(2);
    for (const s of list) {
      assert.equal(s.url, urlOf(2));
      const at = Date.parse(s.fetched_at);
      assert.equal(readFileSync(join(FIX, s.body), "utf8"), bodyAt(2, at), s.body);
      const newest = rows.filter((r) => instantOf(r.ts) <= at - 15 * 60_000).at(-1)!;
      const r = s.result as { stamp: string; days: { mm: number }[] };
      assert.equal(
        r.stamp,
        `${new Date(instantOf(newest.ts)).toISOString().slice(0, 19)}Z`,
        s.body,
      );
      assert.equal(r.days.at(-1)?.mm, mmOf(newest.hs!), s.body);
    }
  });
});
