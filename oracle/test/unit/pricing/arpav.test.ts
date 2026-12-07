// docs/pricing.md §11.14 A27 (a plan for every depth network) for `arpav` (docs/oracle.md §20.25): the plan, the
// completeness against the oracle's depth-network list, and the generic round check on the real Monte Piana body
// (one request: the entry endpoint; the three newest mornings read with the oracle's reader and anchor rule); a
// refusal of the body, a failed request, and the host assertion. No network: a fake getter. Written from the spec only.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { DEPTH_ONLY_NETWORKS, arpavEndpointFor } from "../../../src/sources.ts";
import { anchorValue } from "../../../src/depth.ts";
import { NETWORK_PLANS, planGaps, planOf } from "../../../tools/opening-odds/networks.ts";
import {
  roundCheck,
  roundNetwork,
  roundUrls,
  type RoundInput,
} from "../../../tools/opening-odds/station.ts";
import { installOfflineFetch } from "../../helpers/readers.ts";
import {
  FILE_MP,
  MIN,
  MP,
  endpointOf,
  fixtureText,
  instantOf,
  snowRows,
  mmOf,
  utc,
} from "../../helpers/arpav.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

const NOW = utc(2026, 12, 4, 19, 30);
const input = (o: Partial<RoundInput> = {}): RoundInput => ({
  stationId: MP,
  units: "cm",
  day: { tz: "Europe/Rome", ends_at: "08:00" },
  dataTz: null,
  nowMs: NOW,
  maxHsMm: 4000,
  network: "arpav",
  endpoint: endpointOf(MP),
  mscId: undefined,
  arpavCodice: 394,
  ...o,
});
const body = fixtureText(FILE_MP);
const sleep = (): Promise<void> => Promise.resolve();

describe("A27 for arpav: the plan", () => {
  it("is in the table with its host, key pattern, units cm and the round check", () => {
    const p = planOf("arpav")!;
    assert.equal(p.host, "api.arpa.veneto.it");
    assert.equal(p.host, new URL(arpavEndpointFor(MP)).hostname);
    assert.deepEqual([...p.units], ["cm"]);
    assert.equal(p.check, "round");
    assert.match(MP, p.keyRe);
    for (const bad of ["WFJ2", "61690SF", "30000197", "3000019720", "300001972x"])
      assert.doesNotMatch(bad, p.keyRe);
    assert.equal(p.keyRe.flags, "");
    assert.ok(Object.isFrozen(p));
  });
  it("completeness: the plan table covers exactly the oracle's depth networks (arpav included)", () => {
    assert.deepEqual(Object.keys(NETWORK_PLANS).sort(), [...DEPTH_ONLY_NETWORKS].sort());
    assert.deepEqual(planGaps([...DEPTH_ONLY_NETWORKS]), []);
    assert.equal(roundNetwork("arpav"), "arpav");
  });
});

describe("A27 for arpav: the round check on the real body", () => {
  it("roundUrls: the entry endpoint for every anchor", () => {
    assert.deepEqual(roundUrls(input(), utc(2026, 12, 4, 7)), [endpointOf(MP)]);
    assert.throws(
      () => roundUrls(input({ endpoint: "https://example.org/x" }), utc(2026, 12, 4, 7)),
      /not https on host/,
    );
    assert.throws(
      () =>
        roundUrls(
          input({ endpoint: endpointOf(MP).replace("https:", "http:") }),
          utc(2026, 12, 4, 7),
        ),
      /not https on host/,
    );
  });
  it("one request in all; the three newest mornings (12-04, 12-03, 12-02, 08:00 Europe/Rome) are the lower medians of the real rows", async () => {
    const asked: string[] = [];
    const c = await roundCheck(
      (_n, url) => {
        asked.push(url);
        return Promise.resolve({ status: 200, text: body });
      },
      sleep,
      input(),
    );
    assert.deepEqual(asked, [endpointOf(MP)]);
    assert.equal(c.anchors.length, 3);
    const rows = snowRows(body).map((r) => ({
      at_ms: instantOf(r.dataora),
      mm: mmOf(r.valore ?? "0"),
    }));
    const want = [utc(2026, 12, 4, 7), utc(2026, 12, 3, 7), utc(2026, 12, 2, 7)].map((a) => {
      const r = anchorValue(rows, a, 4000);
      return "mm" in r ? r.mm : null;
    });
    assert.ok(
      want.every((v) => v !== null),
      JSON.stringify(want),
    );
    const got = c.anchors.map((a) => (a as unknown as { mm?: number | null }).mm ?? null);
    assert.deepEqual(got, want);
  });
  it("a failed request makes the anchors no_data; a rejected body (summer rows) likewise; neither throws", async () => {
    const down = await roundCheck(
      () => Promise.resolve({ status: 503, text: null }),
      sleep,
      input(),
    );
    assert.ok(
      down.anchors.every((a) => a.why === "no_data"),
      JSON.stringify(down.anchors),
    );
    const summer = body.replaceAll("2026-12-0", "2026-07-0");
    const bad = await roundCheck(
      () => Promise.resolve({ status: 200, text: summer }),
      sleep,
      input(),
    );
    assert.ok(
      bad.anchors.every((a) => a.why === "no_data"),
      JSON.stringify(bad.anchors),
    );
    assert.ok(bad.note !== null);
  });
  it("a run before 11:00 local reaches a fourth morning the 60 h body does not hold: that one is not a value (documented, spec §20.25)", async () => {
    const early = utc(2026, 12, 4, 8, 30); // 09:30 local: newest eligible mornings 12-03, 12-02, 12-01
    const c = await roundCheck(
      () => Promise.resolve({ status: 200, text: body }),
      sleep,
      input({ nowMs: early - 0 * MIN }),
    );
    // the real body was fetched at 19:28Z; with a run time of 08:30Z its aggiornamento is in the future: refused as a whole
    assert.ok(c.anchors.every((a) => a.why === "no_data"));
  });
});
