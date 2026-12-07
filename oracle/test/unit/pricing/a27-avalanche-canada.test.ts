// docs/pricing.md A27 and docs/oracle.md §20.30: the opening-odds plan of the consent network avalanche-canada: host, key
// pattern, units, ONE window URL for the newest three mornings, the reader with the run time as capture, the shared
// request ledger. Saved bodies only: no request to the host.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { NETWORK_PLANS, planOf } from "../../../tools/opening-odds/networks.ts";
import { checkGate, sendWithLedger } from "../../../tools/opening-odds/nwac-ledger.ts";
import {
  roundCheck,
  roundNetwork,
  roundUrls,
  type RoundInput,
} from "../../../tools/opening-odds/station.ts";
import { DEPTH_ONLY_NETWORKS } from "../../../src/sources.ts";
import {
  HOST,
  REAL_ANCHORS_DEFAULT,
  endpointOf,
  serveBody,
  urlOf,
  utc,
} from "../../helpers/avalanche-canada.ts";
import { installOfflineFetch } from "../../helpers/readers.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";

const calls = installOfflineFetch();
after(() => {
  assert.equal(calls(), 0, "globalThis.fetch was called");
});

// tz 2026e: British Columbia is UTC-7 all year (MST), so 08:00 America/Vancouver = 15:00Z and the anchor window 06:00-10:00
// local = 13:00Z..17:00Z (REAL_ANCHORS_DEFAULT: lower medians of the saved default sample, by hand).
const NOW = utc(2026, 12, 5, 11, 30);
const input = (over: Partial<RoundInput> = {}): RoundInput => ({
  network: "avalanche-canada",
  endpoint: endpointOf(20),
  mscId: undefined,
  stationId: "20",
  units: "cm",
  day: { tz: "America/Vancouver", ends_at: "08:00" },
  dataTz: null,
  nowMs: NOW,
  maxHsMm: 4000,
  ...over,
});
// the newest three eligible mornings at NOW: 12-04, 12-03, 12-02 (08:00 MST = 15:00Z); window 12-02 13:00Z .. 12-05 11:00Z
const WIN = urlOf(20, utc(2026, 12, 2, 13), utc(2026, 12, 5, 11));

describe("A27 plan for avalanche-canada", () => {
  it("is in the table and the table equals the oracle depth-network list", () => {
    assert.deepEqual([...Object.keys(NETWORK_PLANS)].sort(), [...DEPTH_ONLY_NETWORKS].sort());
    const p = planOf("avalanche-canada")!;
    assert.equal(p.host, HOST);
    assert.deepEqual(p.units, ["cm"]);
    assert.equal(p.check, "round");
    assert.equal(p.consent, true);
    for (const ok of ["1", "20", "159", "9999"]) assert.ok(p.keyRe.test(ok), ok);
    for (const bad of ["0", "020", "10000", "a", "", "20 ", "-1", "2.0"])
      assert.ok(!p.keyRe.test(bad), bad);
    assert.equal(roundNetwork("avalanche-canada"), "avalanche-canada");
  });
  it("all three anchors ask for the one window URL (one request per run), floored to the hour", () => {
    for (const k of [0, 1, 2]) {
      const a = utc(2026, 12, 4 - k, 15);
      assert.deepEqual(roundUrls(input(), a), [WIN], String(k));
    }
    assert.deepEqual(roundUrls(input({ nowMs: NOW + 25 * 60_000 }), utc(2026, 12, 4, 15)), [WIN]);
    assert.notDeepEqual(roundUrls(input({ nowMs: NOW + 31 * 60_000 }), utc(2026, 12, 4, 15)), [
      WIN,
    ]);
  });
  it("another endpoint, station or host is refused before any request", () => {
    const a = utc(2026, 12, 4, 15);
    assert.throws(() => roundUrls(input({ endpoint: endpointOf(21) }), a), /template/);
    assert.throws(() => roundUrls(input({ endpoint: endpointOf(20) + "&x=1" }), a));
    assert.throws(() => roundUrls(input({ endpoint: WIN }), a));
    assert.throws(() =>
      roundUrls(input({ endpoint: endpointOf(20).replace(HOST, "example.org") }), a),
    );
  });
});

describe("§20.30 the round check reads the real anchors from one saved window", () => {
  it("one request, three anchors: 12-04 570, 12-03 590, 12-02 600 (hand-computed lower medians of 13Z..17Z)", async () => {
    const urls: string[] = [];
    const get = (_n: string, u: string) => {
      urls.push(u);
      return Promise.resolve({ status: 200, text: serveBody(u, NOW) });
    };
    const r = await roundCheck(get, () => Promise.resolve(), input());
    assert.deepEqual(urls, [WIN]);
    assert.deepEqual(
      r.anchors.map((x) => x.mm),
      [
        REAL_ANCHORS_DEFAULT["2026-12-04"],
        REAL_ANCHORS_DEFAULT["2026-12-03"],
        REAL_ANCHORS_DEFAULT["2026-12-02"],
      ],
    );
    assert.equal(r.latest_mm, 570);
    assert.equal(r.note, null);
  });
  it("a failed request or a refused body is no_data for every anchor, never 0", async () => {
    for (const get of [
      () => Promise.resolve({ status: 429, text: "x" }),
      () => Promise.resolve({ status: null, text: null }),
      () => Promise.resolve({ status: 200, text: "[]" + "x" }),
      () =>
        Promise.resolve({
          status: 200,
          text: serveBody(WIN, NOW).replace(/"stationId":20/g, '"stationId":21'),
        }),
    ]) {
      const r = await roundCheck(get, () => Promise.resolve(), input());
      assert.deepEqual(
        r.anchors.map((x) => x.mm),
        [null, null, null],
      );
      assert.equal(r.latest_mm, null);
    }
  });
  it("an empty window is no value (too few readings), not 0", async () => {
    const r = await roundCheck(
      () => Promise.resolve({ status: 200, text: "[]" }),
      () => Promise.resolve(),
      input(),
    );
    assert.deepEqual(
      r.anchors.map((x) => x.mm),
      [null, null, null],
    );
    assert.ok(r.anchors.every((x) => x.why !== null));
  });
});

describe("§20.30 the shared request ledger", () => {
  it("accepts an avalanche-canada key: one request per station per 60 minutes, none in the 11:xx and 13:xx local hours", async () => {
    const ledger = join(makeTmpDir("avcan-ledger"), "nwac-requests.json");
    const key = "avalanche-canada:20";
    const tz = "America/Vancouver";
    const open = utc(2026, 12, 5, 22); // 15:00 local (MST, UTC-7)
    assert.equal(checkGate(ledger, key, tz, open).limited, false);
    const r = await sendWithLedger(
      ledger,
      key,
      tz,
      () => open,
      () => Promise.resolve(),
      () => Promise.resolve("x"),
    );
    assert.equal(r.sent, true);
    assert.equal(checkGate(ledger, key, tz, open + 10 * 60_000).limited, true);
    assert.equal(checkGate(ledger, key, tz, open + 61 * 60_000).limited, false);
    assert.equal(checkGate(ledger, "avalanche-canada:21", tz, open + 10 * 60_000).limited, false);
    const fresh = join(makeTmpDir("avcan-ledger-hours"), "nwac-requests.json");
    assert.equal(checkGate(fresh, key, tz, utc(2026, 12, 5, 18, 30)).limited, true); // 11:30 local
    assert.equal(checkGate(fresh, key, tz, utc(2026, 12, 5, 20, 30)).limited, true); // 13:30 local
    assert.equal(checkGate(fresh, key, tz, utc(2026, 12, 5, 19, 30)).limited, false); // 12:30 local
  });
});
