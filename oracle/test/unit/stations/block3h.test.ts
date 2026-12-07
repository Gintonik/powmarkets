// docs/oracle.md §21.12a item 12 (binding): template placeholders {id}, {id_lower}, {id_upper} and {block3h} = the
// format's local 3-hour block stamp YYYYMMDD_HH (HH = floor(hour/3)*3, in the format's time zone); a template with
// {block3h} is fetched for the current AND the previous block each round. Written from the spec only.
//
// ASSUMED INTERFACE: expandUrls(template: string, { id: string; tz: string; now_ms: number }): string[]
//   (oracle/src/stations.ts, pure). Order of the two URLs is not fixed by the spec, so they are compared as a set.
//   The zone for {block3h} is the format's time.network_tz (Asia/Tokyo for jma-amedas): assumed.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { expandUrls } from "../../../src/stations.ts";
import { JMA_DATA_URL } from "../../helpers/stations.ts";

const P = "https://www.jma.go.jp/bosai/amedas/data/point/12471/";
const run = (now: string, tz = "Asia/Tokyo", tpl = JMA_DATA_URL, id = "12471") =>
  [...expandUrls(tpl, { id, tz, now_ms: Date.parse(now) })].sort();
const pair = (a: string, b: string) => [`${P}${a}.json`, `${P}${b}.json`].sort();

describe("{block3h}: the current and the previous 3-hour block", () => {
  it("22:40 JST → blocks 21 and 18 of the same day (the recorded JMA fixture's round)", () => {
    assert.deepEqual(run("2026-12-01T13:40:30Z"), pair("20261201_21", "20261201_18"));
  });
  it("exactly on a block start (03:00 JST) → 03 and 00", () => {
    assert.deepEqual(run("2026-11-30T18:00:00Z"), pair("20261201_03", "20261201_00"));
  });
  it("one second before (02:59:59 JST) → 00 and the previous day's 21", () => {
    assert.deepEqual(run("2026-11-30T17:59:59Z"), pair("20261201_00", "20261130_21"));
  });
  it("midnight rollover: 00:30 JST on Dec 1 → 20261201_00 and 20261130_21", () => {
    assert.deepEqual(run("2026-11-30T15:30:00Z"), pair("20261201_00", "20261130_21"));
  });
  it("month rollover: 01:00 JST on Mar 1 2028 (leap year) → 20280301_00 and 20280229_21", () => {
    assert.deepEqual(run("2028-02-29T16:00:00Z"), pair("20280301_00", "20280229_21"));
  });
  it("year rollover: 00:05 JST on Jan 1 2027 → 20270101_00 and 20261231_21", () => {
    assert.deepEqual(run("2026-12-31T15:05:00Z"), pair("20270101_00", "20261231_21"));
  });
  it("23:59 JST → 21 and 18", () => {
    assert.deepEqual(run("2026-12-01T14:59:00Z"), pair("20261201_21", "20261201_18"));
  });
  it("the block is taken in the given zone, not UTC: the same instant in UTC → 12 and 09", () => {
    assert.deepEqual(run("2026-12-01T13:40:30Z", "UTC"), pair("20261201_12", "20261201_09"));
  });
  it("exactly two URLs, both on the template's host", () => {
    const u = run("2026-12-01T13:40:30Z");
    assert.equal(u.length, 2);
    for (const x of u) assert.equal(new URL(x).hostname, "www.jma.go.jp");
  });
});

describe("templates without {block3h}: one URL", () => {
  it("{id} only", () => {
    assert.deepEqual(
      expandUrls("https://measurement-api.slf.ch/public/api/imis/station/{id}/measurements", {
        id: "ZER2",
        tz: "UTC",
        now_ms: 0,
      }),
      ["https://measurement-api.slf.ch/public/api/imis/station/ZER2/measurements"],
    );
  });
  it("{id_lower} and {id_upper}", () => {
    assert.deepEqual(
      expandUrls(
        "https://data.geo.admin.ch/ch.meteoschweiz.ogd-nime/{id_lower}/ogd-nime_{id_lower}_d_recent.csv",
        { id: "ZER", tz: "UTC", now_ms: 0 },
      ),
      ["https://data.geo.admin.ch/ch.meteoschweiz.ogd-nime/zer/ogd-nime_zer_d_recent.csv"],
    );
    assert.deepEqual(
      expandUrls("https://measurement-api.slf.ch/public/api/imis/station/{id_upper}/measurements", {
        id: "zer2",
        tz: "UTC",
        now_ms: 0,
      }),
      ["https://measurement-api.slf.ch/public/api/imis/station/ZER2/measurements"],
    );
  });
  it("does not depend on the clock", () => {
    const t =
      "https://wcc.sc.egov.usda.gov/reportGenerator/view_csv/customSingleStationReport/hourly/start_of_period/{id}%7Cid=%22%22%7Cname/-48,0/SNWD::value";
    assert.deepEqual(
      expandUrls(t, { id: "766:UT:SNTL", tz: "Etc/GMT+7", now_ms: 0 }),
      expandUrls(t, {
        id: "766:UT:SNTL",
        tz: "Etc/GMT+7",
        now_ms: Date.parse("2026-12-01T13:40:30Z"),
      }),
    );
  });
});
