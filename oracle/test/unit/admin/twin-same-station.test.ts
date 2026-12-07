// Hybrid twins (2026-12-04): 416 (Alyeska SNOTEL 1103) and 417 (Kurodake JMA 12471) carry the same station as the
// manual sources 410 and 411, so create-market must refuse a twin market while a market on the original is open
// (rule "never the same station"; checkLimits compares station ids, not source ids).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadSources } from "../../../src/sources.ts";
import { checkLimits } from "../../../src/admin/limits.ts";

const ORACLE = fileURLToPath(new URL("../../../", import.meta.url));
const sources = loadSources(join(ORACLE, "sources.yaml"), join(ORACLE, "sources.lock.json"));

function refusesTwin(original: number, twin: number, point: { lat: number; lon: number }): void {
  const o = sources.get(original);
  const t = sources.get(twin);
  assert.ok(o && t, `sources ${String(original)} and ${String(twin)} exist`);
  assert.equal(
    t.station?.station_id,
    o.station?.station_id,
    "the twin reads the same physical station",
  );
  assert.notEqual(t.settlement, o.settlement, "one is manual, the twin auto");
  const res = checkLimits(
    { stormId: "TEST-20261210-x", sourceId: twin, stationId: t.station?.station_id ?? null, point },
    [
      {
        id: 1n,
        resort: o.resort,
        sourceId: original,
        stationId: o.station?.station_id ?? null,
        point,
        sameStorm: false,
        trading: false,
      },
    ],
  );
  assert.ok(
    res.failures.some((f) => f.check === "same_station"),
    `a ${String(twin)} market is refused while a ${String(original)} market is open: ${JSON.stringify(res.failures)}`,
  );
}

describe("hybrid twins never open beside a market on the same station", () => {
  it("416 (Alyeska twin) is refused while a market on 410 is open", () => {
    refusesTwin(410, 416, { lat: 60.9705, lon: -149.098 });
  });
  it("417 (Kurodake twin) is refused while a market on 411 is open", () => {
    refusesTwin(411, 417, { lat: 43.7533, lon: 142.93 });
  });
  for (const [manual, twin] of [
    [304, 462],
    [305, 464],
  ] as const) {
    const at = (id: number) => ({
      lat: sources.get(id)!.resort_lat!,
      lon: sources.get(id)!.resort_lon!,
    });
    it(`${String(twin)} (auto twin) is refused while a market on ${String(manual)} is open, and back`, () => {
      refusesTwin(manual, twin, at(manual));
      refusesTwin(twin, manual, at(twin));
    });
  }
});

describe("two auto entries on one station (461 Myoko Kogen, 465 Madarao Kogen on JMA 48061)", () => {
  const myoko = sources.get(461)!;
  const madarao = sources.get(465)!;
  const pt = (e: typeof myoko) => ({ lat: e.resort_lat!, lon: e.resort_lon! });
  for (const [label, trading] of [
    ["open", true],
    ["closed, not yet Finalized", false],
  ] as const) {
    it(`a Madarao market is refused (same_station and spacing) while a Myoko market is ${label}, and back`, () => {
      assert.equal(madarao.station?.station_id, myoko.station?.station_id);
      for (const [a, b] of [
        [madarao, myoko],
        [myoko, madarao],
      ] as const) {
        const res = checkLimits(
          {
            stormId: "TEST-20261210-x",
            sourceId: a.id,
            stationId: a.station?.station_id ?? null,
            point: pt(a),
          },
          [
            {
              id: 1n,
              resort: b.resort,
              sourceId: b.id,
              stationId: b.station?.station_id ?? null,
              point: pt(b),
              sameStorm: false,
              trading,
            },
          ],
        );
        const checks = res.failures.map((f) => f.check);
        assert.ok(checks.includes("same_station"), JSON.stringify(res.failures));
        assert.ok(checks.includes("spacing"), JSON.stringify(res.failures));
      }
    });
  }
});

describe("two auto entries on one station (480 Sapporo Kokusai, 484 Sapporo Teine on JMA 14191)", () => {
  const kokusai = sources.get(480)!;
  const teine = sources.get(484)!;
  const pt = (e: typeof kokusai) => ({ lat: e.resort_lat!, lon: e.resort_lon! });
  for (const [label, trading] of [
    ["open", true],
    ["closed, not yet Finalized", false],
  ] as const) {
    it(`a Teine market is refused (same_station and spacing) while a Kokusai market is ${label}, and back`, () => {
      assert.equal(teine.station?.station_id, kokusai.station?.station_id);
      for (const [a, b] of [
        [teine, kokusai],
        [kokusai, teine],
      ] as const) {
        const res = checkLimits(
          {
            stormId: "TEST-20261210-x",
            sourceId: a.id,
            stationId: a.station?.station_id ?? null,
            point: pt(a),
          },
          [
            {
              id: 1n,
              resort: b.resort,
              sourceId: b.id,
              stationId: b.station?.station_id ?? null,
              point: pt(b),
              sameStorm: false,
              trading,
            },
          ],
        );
        const checks = res.failures.map((f) => f.check);
        assert.ok(checks.includes("same_station"), JSON.stringify(res.failures));
        assert.ok(checks.includes("spacing"), JSON.stringify(res.failures));
      }
    });
  }
});
