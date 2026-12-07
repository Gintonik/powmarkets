// oracle.md §20.2: a depth-gain market (Kurodake, source 411) carries rules v4 built by the admin's create-market
// from the source entry (rulesInputFor: the resort in its station form, depth.dayBoundary = day.ends_at). The
// on-chain resort is only the short display name. pow-web must confirm these rules with the oracle's own
// matchRules, and then pass the station through. Uses the repository's real sources.yaml and lock.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { loadSources } from "../../../../oracle/src/sources.ts";
import { rulesInputFor } from "../../../../oracle/src/rules-input.ts";
import { buildRulesText, rulesHash } from "../../../../oracle/src/rules.ts";
import { rulesCheck } from "../../src/rules.ts";
import { forecastPointOf, resortPointOf, sourceBlockOf } from "../../src/metadata.ts";
import { marketAccount, metadata } from "../helpers/web.ts";

const ORACLE = fileURLToPath(new URL("../../../../oracle/", import.meta.url));
const all = loadSources(ORACLE + "sources.yaml", ORACLE + "sources.lock.json");
// Kurodake: Dec 3 08:00 to Dec 5 08:00 JST
const START = BigInt(Date.UTC(2026, 11, 2, 23) / 1000);
const END = BigInt(Date.UTC(2026, 11, 4, 23) / 1000);

async function kurodake(resortOnChain: string) {
  const entry = all.get(411);
  assert.ok(entry, "source 411 is in sources.yaml");
  const text = buildRulesText(
    rulesInputFor({
      marketId: 41n,
      entry,
      backup: null,
      thresholdMm: 100,
      windowStart: START,
      windowEnd: END,
      disputeWindow: 43_200n,
      disputeBond: 5_000_000n,
    }),
  );
  assert.match(text, /^pow\.markets rules v4\n/);
  const m = await marketAccount(41n, {
    sourceId: 411,
    resort: resortOnChain,
    thresholdMm: 100,
    windowStart: START,
    windowEnd: END,
    disputeWindow: 43_200n,
    disputeBond: 5_000_000n,
    rulesHash: rulesHash(text),
  });
  return { m, entry };
}

describe("depth-gain market rules (v4)", () => {
  it("confirmed with the oracle's matchRules even though the on-chain resort is the short name", async () => {
    const { m } = await kurodake("Kurodake");
    const md = metadata(all as never, new Map());
    const r = rulesCheck(m, md);
    assert.equal(r.status, "ok");
    assert.match(r.text ?? "", /counted as the total of the daily rises in snow depth/);
  });
  it("then the source block carries the depth metric and the station", async () => {
    const { m } = await kurodake("Kurodake");
    const b = sourceBlockOf(m, metadata(all as never, new Map()));
    assert.ok(b);
    assert.equal(b.metric, "DEPTH_GAIN");
    assert.ok(b.station);
    assert.equal(b.station.network, "jma-amedas");
    assert.equal(b.station.elevation_m, 540);
    assert.equal(typeof b.station.lat, "number");
    assert.equal(typeof b.station.lon, "number");
  });
  it("region from sources.yaml when display.yaml has no entry", async () => {
    const { m } = await kurodake("Kurodake");
    const b = sourceBlockOf(m, metadata(all as never, new Map()));
    assert.equal(b?.region, "Japan");
  });
  it("the forecast is taken at the station (depth gain)", async () => {
    const { m, entry } = await kurodake("Kurodake");
    assert.deepEqual(forecastPointOf(m, metadata(all as never, new Map())), {
      lat: entry.station?.lat,
      lon: entry.station?.lon,
      elevation_m: 540,
    });
  });
  it("the map pin is the resort's own point from sources.yaml, not the station", async () => {
    const { m, entry } = await kurodake("Kurodake");
    const p = resortPointOf(m, metadata(all as never, new Map()));
    assert.deepEqual(p, { lat: entry.resort_lat, lon: entry.resort_lon });
    assert.notDeepEqual(p, { lat: entry.station?.lat, lon: entry.station?.lon });
  });
  it("a different threshold is a mismatch", async () => {
    const { m } = await kurodake("Kurodake");
    const other = await marketAccount(41n, {
      sourceId: 411,
      resort: "Kurodake",
      thresholdMm: 200,
      windowStart: START,
      windowEnd: END,
      disputeWindow: 43_200n,
      disputeBond: 5_000_000n,
      rulesHash: m.rules_hash,
    });
    assert.equal(rulesCheck(other, metadata(all as never, new Map())).status, "mismatch");
  });
});
