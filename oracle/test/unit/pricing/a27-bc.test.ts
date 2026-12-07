// docs/pricing.md A27 for the two BC depth networks (docs/oracle.md §20.26, §20.27): a plan for each, the host of the
// oracle's own endpoint, the key pattern, and the generic round check on the real saved bodies.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  DEPTH_ONLY_NETWORKS,
  swobBcTranEndpointFor,
  BC_ASWS_ENDPOINT,
} from "../../../src/sources.ts";
import { NETWORK_PLANS, planGaps, planOf } from "../../../tools/opening-odds/networks.ts";
import { roundCheck, roundNetwork, roundUrls } from "../../../tools/opening-odds/station.ts";
import { installOfflineFetch } from "../../helpers/readers.ts";
import {
  TAIL,
  TAIL_FETCHED,
  aswsText,
  tranName,
  tranPublished,
  tranText,
  utc,
} from "../../helpers/bc.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

const day = { tz: "America/Vancouver", ends_at: "08:00" };

describe("A27 plans for bc-asws and swob-bc-tran", () => {
  it("every oracle depth network has a plan (no gap)", () => {
    assert.deepEqual(planGaps(DEPTH_ONLY_NETWORKS), []);
  });
  it("hosts equal the hosts of the oracle's own endpoints; units cm; round check", () => {
    assert.equal(planOf("bc-asws")?.host, new URL(BC_ASWS_ENDPOINT).host);
    assert.equal(planOf("swob-bc-tran")?.host, new URL(swobBcTranEndpointFor("31321")).host);
    for (const n of ["bc-asws", "swob-bc-tran"]) {
      assert.deepEqual([...NETWORK_PLANS[n]!.units], ["cm"]);
      assert.equal(NETWORK_PLANS[n]!.check, "round");
      assert.equal(roundNetwork(n), n);
    }
  });
  it("key patterns", () => {
    const re = (n: string): RegExp => NETWORK_PLANS[n]!.keyRe;
    for (const ok of ["3A20P", "1E03AP", "2C09Q"]) assert.ok(re("bc-asws").test(ok), ok);
    for (const bad of ["3a20p", "3A20", "CWIS", "31321", "3A20PP"])
      assert.ok(!re("bc-asws").test(bad), bad);
    for (const ok of ["31321", "37223"]) assert.ok(re("swob-bc-tran").test(ok), ok);
    for (const bad of ["3132", "313211", "CWIS", "3132A"])
      assert.ok(!re("swob-bc-tran").test(bad), bad);
  });
  it("bc-asws round URLs: the one endpoint for every anchor", () => {
    const c = {
      network: "bc-asws" as const,
      stationId: "3A20P",
      units: "cm" as const,
      day,
      dataTz: null,
      nowMs: TAIL_FETCHED,
      maxHsMm: 4000,
      endpoint: BC_ASWS_ENDPOINT,
      mscId: undefined,
    };
    assert.deepEqual(roundUrls(c, utc(2026, 12, 4, 16)), [BC_ASWS_ENDPOINT]);
  });
  it("round check on the real body: one request, the three newest mornings 12-02, 12-03, 12-04 = 90, 230, 220 mm", async () => {
    const seen: string[] = [];
    const out = await roundCheck(
      (_n, url) => {
        seen.push(url);
        return Promise.resolve({ status: 200, text: aswsText(TAIL) });
      },
      () => Promise.resolve(),
      {
        network: "bc-asws",
        stationId: "3A20P",
        units: "cm",
        day,
        dataTz: null,
        nowMs: utc(2026, 12, 4, 19, 45),
        maxHsMm: 4000,
        endpoint: BC_ASWS_ENDPOINT,
        mscId: undefined,
      },
    );
    assert.deepEqual(seen, [BC_ASWS_ENDPOINT]);
    // tz 2026e: British Columbia is UTC-7 all year from 2026, so 08:00 local is 15:00Z (16:00Z under tz 2025b)
    assert.deepEqual(
      out.anchors.map((a) => [a.local, Number(a.at) * 1000, a.mm]),
      [
        ["2026-12-04 08:00", utc(2026, 12, 4, 15), 220],
        ["2026-12-03 08:00", utc(2026, 12, 3, 15), 230],
        ["2026-12-02 08:00", utc(2026, 12, 2, 15), 90],
      ],
    );
  });
  it("bc-tran round check: 404 on the newest hour is left out, 12-04 anchor = 710 mm", async () => {
    const nowMs = utc(2026, 12, 4, 18, 7);
    const out = await roundCheck(
      (_n, url) => {
        const m = /\/(\d{4})-(\d\d)-(\d\d)-(\d\d)00-bc-tran-31321-AUTO-swob\.xml$/.exec(url)!;
        if (!tranPublished(utc(+m[1]!, +m[2]!, +m[3]!, +m[4]!), nowMs))
          return Promise.resolve({ status: 404, text: null });
        try {
          return Promise.resolve({
            status: 200,
            text: tranText(
              tranName("31321", Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])),
            ),
          });
        } catch {
          return Promise.resolve({ status: 404, text: null });
        }
      },
      () => Promise.resolve(),
      {
        network: "swob-bc-tran",
        stationId: "31321",
        units: "cm",
        day,
        dataTz: null,
        nowMs,
        maxHsMm: 4000,
        endpoint: swobBcTranEndpointFor("31321"),
        mscId: undefined,
      },
    );
    // 18Z is not published at 18:07Z (404, left out); the anchors need 13Z..17Z (12-04: 72,72,71,71,71; 12-03: 71,72,71,71,71 -> lower median 71 cm)
    assert.deepEqual(
      out.anchors.map((a) => [a.local, Number(a.at) * 1000, a.mm]),
      [
        ["2026-12-04 08:00", utc(2026, 12, 4, 15), 710],
        ["2026-12-03 08:00", utc(2026, 12, 3, 15), 710],
      ],
    );
  });
});
