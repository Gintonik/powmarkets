// docs/pricing.md A27.8: the geosphere-tawes plan (host, key pattern, units, check) and its round URL.
// Saved data only: no request is made.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { tawesRoundUrl, tawesUrl } from "../../../src/depth-snapshots.ts";
import { tawesEndpointFor, DEPTH_ONLY_NETWORKS } from "../../../src/sources.ts";
import { NETWORK_PLANS, TAWES_HOST } from "../../../tools/opening-odds/networks.ts";
import { roundNetwork, roundUrls } from "../../../tools/opening-odds/station.ts";

describe("A27.8: geosphere-tawes plan", () => {
  const plan = NETWORK_PLANS["geosphere-tawes"]!;
  it("is listed with the oracle's host, cm units and the generic round check", () => {
    assert.ok(DEPTH_ONLY_NETWORKS.includes("geosphere-tawes"));
    assert.equal(plan.host, TAWES_HOST);
    assert.equal(plan.host, new URL(tawesEndpointFor("8989044")).hostname);
    assert.deepEqual([...plan.units], ["cm"]);
    assert.equal(plan.check, "round");
    assert.equal(roundNetwork("geosphere-tawes"), "geosphere-tawes");
  });
  it("key pattern: 4 to 7 digits, no leading zero, anchored", () => {
    for (const ok of ["8989044", "11803", "1234"]) assert.ok(plan.keyRe.test(ok), ok);
    for (const bad of ["123", "12345678", "0123", "89890a4", "8989044\n", ""])
      assert.ok(!plan.keyRe.test(bad), JSON.stringify(bad));
  });
  it("round URL = the oracle's tawesRoundUrl at slot anchor + 180 min", () => {
    const endpoint = tawesEndpointFor("8989044");
    const anchor = Date.UTC(2026, 11, 3, 7);
    const urls = roundUrls(
      {
        network: "geosphere-tawes",
        endpoint,
        mscId: undefined,
      } as unknown as Parameters<typeof roundUrls>[0],
      anchor,
    );
    assert.deepEqual(urls, [tawesRoundUrl(endpoint, anchor + 180 * 60_000)]);
    assert.equal(urls[0], tawesUrl(8989044, anchor + 180 * 60_000));
    assert.equal(new URL(urls[0]).host, TAWES_HOST);
  });
});
