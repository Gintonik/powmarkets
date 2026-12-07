// docs/pricing.md A27 and docs/oracle.md §20.24: the opening-odds plan of the consent network lwd-bayern: host, key
// pattern, units, the one fixed round URL, the reader with the run time as capture, the shared request ledger and the
// rate_limited text. Saved bodies only: no request to the host.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { NETWORK_PLANS, planOf } from "../../../tools/opening-odds/networks.ts";
import { rateLimitedText, isRateLimitedText } from "../../../tools/opening-odds/derive.ts";
import { checkGate, sendWithLedger } from "../../../tools/opening-odds/nwac-ledger.ts";
import { roundUrls, roundNetwork, type RoundInput } from "../../../tools/opening-odds/station.ts";
import { DEPTH_ONLY_NETWORKS } from "../../../src/sources.ts";
import { HOST, urlOf, utc } from "../../helpers/lwd-bayern.ts";
import { installOfflineFetch } from "../../helpers/readers.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";

const calls = installOfflineFetch();
after(() => {
  assert.equal(calls(), 0, "globalThis.fetch was called");
});

const NOW = utc(2026, 12, 4, 19, 30);
const input = (over: Partial<RoundInput> = {}): RoundInput => ({
  network: "lwd-bayern",
  endpoint: urlOf(2),
  mscId: undefined,
  stationId: "2",
  units: "cm",
  day: { tz: "Europe/Berlin", ends_at: "08:00" },
  dataTz: null,
  nowMs: NOW,
  maxHsMm: 4000,
  ...over,
});

describe("A27 plan for lwd-bayern", () => {
  it("is in the table and the table equals the oracle depth-network list", () => {
    assert.deepEqual([...Object.keys(NETWORK_PLANS)].sort(), [...DEPTH_ONLY_NETWORKS].sort());
    const p = planOf("lwd-bayern")!;
    assert.equal(p.host, HOST);
    assert.deepEqual(p.units, ["cm"]);
    assert.equal(p.check, "round");
    for (const ok of ["1", "2", "14", "999"]) assert.ok(p.keyRe.test(ok), ok);
    for (const bad of ["0", "02", "1000", "a", "", "2 "]) assert.ok(!p.keyRe.test(bad), bad);
    assert.equal(roundNetwork("lwd-bayern"), "lwd-bayern");
  });
  it("every anchor asks for the one fixed URL; another endpoint or host is refused before any request", () => {
    const a = utc(2026, 12, 3, 7);
    assert.deepEqual(roundUrls(input(), a), [urlOf(2)]);
    assert.deepEqual(roundUrls(input(), a + 86_400_000), [urlOf(2)]);
    assert.throws(() => roundUrls(input({ endpoint: urlOf(8) }), a), /weatherWeb/);
    assert.throws(() => roundUrls(input({ endpoint: urlOf(2) + "?x=1" }), a));
  });
});

describe("§20.24 the shared request ledger", () => {
  it("accepts an lwd-bayern key: one request per station per 60 minutes, none in the 11:xx and 13:xx local hours", async () => {
    const ledger = join(makeTmpDir("lwd-ledger"), "nwac-requests.json");
    const key = "lwd-bayern:2";
    const tz = "Europe/Berlin";
    const t = utc(2026, 12, 4, 14); // 15:00 local
    assert.equal(checkGate(ledger, key, tz, t).limited, false);
    const r = await sendWithLedger(
      ledger,
      key,
      tz,
      () => t,
      () => Promise.resolve(),
      () => Promise.resolve("x"),
    );
    assert.equal(r.sent, true);
    const g = checkGate(ledger, key, tz, t + 10 * 60_000);
    assert.equal(g.limited, true);
    assert.equal(checkGate(ledger, key, tz, t + 61 * 60_000).limited, false);
    assert.equal(checkGate(ledger, "lwd-bayern:8", tz, t + 10 * 60_000).limited, false);
    assert.equal(checkGate(ledger, key, tz, utc(2026, 12, 5, 10, 30)).limited, true); // 11:30 local
  });
  it("rate_limited text carries the network label and re-validates with it", () => {
    const next = Math.floor(utc(2026, 12, 4, 15) / 1000);
    const text = rateLimitedText(next, "Europe/Berlin", "lwd-bayern");
    assert.ok(text.startsWith("lwd-bayern request limit:"), text);
    assert.equal(isRateLimitedText(text, "Europe/Berlin", next - 60, "lwd-bayern"), true);
    assert.equal(isRateLimitedText(text, "Europe/Berlin", next - 60), false);
    assert.equal(rateLimitedText(next, "Europe/Berlin").startsWith("nwac request limit:"), true);
  });
});
