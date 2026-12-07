// docs/webapp.md §4.5 (W12, W13): residual value at the outcome, settled profit per owner from flows and
// holdings at the same slot, "held YES" (≥ 1 full share incl. redeemed YES), powder =
// max(report_value_mm, threshold_mm) only for YES markets, the season boundaries (design decision of
// 2026-11-30), the wallet tag, and ranking.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  closedResults,
  marketResults,
  parseSeasonId,
  rankRows,
  residualValue,
  seasonOf,
  walletTag,
} from "../../src/indexer/ledger.ts";

type Flow = {
  signature: string;
  slot: number;
  ixIndex: number;
  marketId: bigint;
  owner: string;
  kind: "paid" | "received" | "yes_redeemed" | "volume";
  amount: bigint;
  ix: string;
};
let sigN = 0;
function flow(owner: string, kind: Flow["kind"], amount: bigint, slot = 100, marketId = 7n): Flow {
  return { signature: `sig${sigN++}`, slot, ixIndex: 0, marketId, owner, kind, amount, ix: "buy" };
}
const H = (owner: string, yes = 0n, no = 0n, lp = 0n) => ({ owner, yes, no, lp });

function market(
  outcome: "Yes" | "No" | "Void",
  over: Partial<Parameters<typeof residualValue>[1]> = {},
) {
  return {
    marketId: 7n,
    outcome,
    y: 4_000n,
    n: 6_000n,
    totalShares: 5_000n,
    reportValueMm: 250,
    thresholdMm: 300,
    windowEnd: Date.UTC(2027, 0, 15) / 1000,
    ...over,
  };
}

describe("closedResults (finished bets on a market that has not settled: sold off in full)", () => {
  it("only owners with no YES, NO or pool share left at the snapshot; profit = received − paid (flows ≤ slot)", () => {
    const flows = [
      flow("alice", "paid", 10_000_000n, 100),
      flow("alice", "received", 12_500_000n, 150),
      flow("bob", "paid", 5_000_000n, 100),
      flow("carol", "paid", 4_000_000n, 100),
      flow("carol", "received", 1_000_000n, 120),
      flow("dave", "paid", 3_000_000n, 100),
      flow("dave", "received", 1_000_000n, 160),
      flow("erin", "paid", 2_000_000n, 100),
      flow("erin", "received", 2_500_000n, 300), // after the snapshot: not counted yet
      flow("alice", "volume", 99n, 100),
      flow("house", "paid", 1_000_000n, 100),
      flow("alice", "paid", 7n, 100, 8n), // another market
    ];
    const holdings = [H("bob", 6_000_000n), H("carol", 0n, 3_000_000n), H("erin", 2_000_000n)];
    const r = closedResults(flows, holdings, 200, 7n, new Set(["house"]));
    const t = Object.fromEntries(r.map((x) => [x.owner, x.profit]));
    assert.deepEqual(t, { alice: 2_500_000n, dave: -2_000_000n });
    for (const x of r) {
      assert.equal(x.residual, 0n);
      assert.equal(x.powderMm, 0);
      assert.equal(x.heldYes, false);
    }
    const a = r.find((x) => x.owner === "alice")!;
    assert.equal(a.paid, 10_000_000n);
    assert.equal(a.received, 12_500_000n);
  });
  it("a pool share alone keeps the position open", () => {
    const flows = [flow("lp", "paid", 5_000_000n, 100)];
    assert.deepEqual(closedResults(flows, [H("lp", 0n, 0n, 1_000n)], 200, 7n, new Set()), []);
  });
});

describe("residualValue", () => {
  it("YES → yes; NO → no", () => {
    assert.equal(residualValue(H("a", 7n, 9n), market("Yes")), 7n);
    assert.equal(residualValue(H("a", 7n, 9n), market("No")), 9n);
  });
  it("VOID → floor(yes/2) + floor(no/2) (odd amounts)", () => {
    assert.equal(residualValue(H("a", 3n, 5n), market("Void")), 3n);
    assert.equal(residualValue(H("a", 1n, 1n), market("Void")), 0n);
  });
  it("LP shares via quote_remove_liquidity at the final reserves (s=1000 of T=5000, y=4000, n=6000 → 800 YES, 1200 NO)", () => {
    assert.equal(residualValue(H("a", 0n, 0n, 1_000n), market("Yes")), 800n);
    assert.equal(residualValue(H("a", 0n, 0n, 1_000n), market("No")), 1_200n);
    assert.equal(residualValue(H("a", 0n, 0n, 1_000n), market("Void")), 1_000n);
    assert.equal(residualValue(H("a", 10n, 20n, 1_000n), market("Yes")), 810n);
  });
  it("LP quote None (s > T − MIN_LIQUIDITY) → 0", () => {
    assert.equal(residualValue(H("a", 0n, 0n, 4_001n), market("Yes")), 0n);
    assert.equal(residualValue(H("a", 5n, 0n, 4_001n), market("Yes")), 5n);
  });
  it("LP with zero reserves → 0", () => {
    assert.equal(residualValue(H("a", 0n, 0n, 10n), market("Yes", { y: 0n, n: 0n })), 0n);
  });
  it("u64-sized holdings do not lose precision", () => {
    const max = 18_446_744_073_709_551_615n;
    assert.equal(residualValue(H("a", max, 0n), market("Yes")), max);
  });
});

describe("marketResults (W12, W13)", () => {
  const S = 200;
  const flows = [
    flow("A", "paid", 10_000_000n),
    flow("A", "received", 2_000_000n, 150),
    flow("A", "volume", 10_000_000n),
    flow("B", "paid", 5_000_000n),
    flow("C", "paid", 3_000_000n),
    flow("C2", "paid", 1_000_000n),
    flow("C2", "yes_redeemed", 500_000n, 190),
    flow("C2", "received", 500_000n, 190),
    flow("D", "paid", 1_000_000n, S + 1), // after the snapshot: ignored
    flow("E", "paid", 9_000_000n), // excluded role wallet
    flow("A", "paid", 1n, 100, 8n), // another market: ignored
  ];
  const holdings = [
    H("A", 12_000_000n),
    H("B", 0n, 8_000_000n),
    H("C", 999_999n),
    H("C2", 500_000n),
    H("E", 9_000_000n),
    H("F", 3_000_000n), // received by a plain transfer, never paid
  ];
  const rows = marketResults(flows, holdings, S, market("Yes"), new Set(["E"]));
  const row = (o: string) => rows.find((r) => r.owner === o);

  it("profit = received + residual − paid per owner", () => {
    assert.deepEqual(
      {
        paid: row("A")!.paid,
        received: row("A")!.received,
        residual: row("A")!.residual,
        profit: row("A")!.profit,
      },
      { paid: 10_000_000n, received: 2_000_000n, residual: 12_000_000n, profit: 4_000_000n },
    );
    assert.equal(row("B")!.profit, -5_000_000n);
    assert.equal(row("C")!.profit, -2_000_001n);
    assert.equal(row("C2")!.profit, 0n);
    assert.equal(row("F")!.profit, 3_000_000n);
  });
  it("volume flows are not money paid or received", () => {
    assert.equal(row("A")!.paid, 10_000_000n);
  });
  it("flows after the snapshot slot are ignored; an owner with only such flows is absent", () => {
    assert.equal(row("D"), undefined);
  });
  it("excluded wallets are absent", () => {
    assert.equal(row("E"), undefined);
  });
  it("held YES: ≥ 1_000_000 incl. redeemed YES; 999_999 is not", () => {
    assert.equal(row("A")!.heldYes, true);
    assert.equal(row("B")!.heldYes, false);
    assert.equal(row("C")!.heldYes, false);
    assert.equal(row("C2")!.heldYes, true);
  });
  it("powder = max(report_value_mm, threshold_mm) for holders of a YES market, else 0", () => {
    assert.equal(row("A")!.powderMm, 300);
    assert.equal(row("C")!.powderMm, 0);
    const high = marketResults(
      flows,
      holdings,
      S,
      market("Yes", { reportValueMm: 412 }),
      new Set(),
    );
    assert.equal(high.find((r) => r.owner === "A")!.powderMm, 412);
  });
  it("NO and VOID markets give no powder even to YES holders", () => {
    for (const o of ["No", "Void"] as const) {
      const r = marketResults(flows, holdings, S, market(o), new Set());
      assert.equal(r.find((x) => x.owner === "A")!.powderMm, 0, o);
    }
  });
  it("a redeem before the snapshot does not change profit or heldYes", () => {
    const redeemed = marketResults(
      [
        ...flows,
        flow("A", "yes_redeemed", 12_000_000n, 180),
        flow("A", "received", 12_000_000n, 180),
      ],
      holdings.map((h) => (h.owner === "A" ? H("A", 0n) : h)),
      S,
      market("Yes"),
      new Set(["E"]),
    );
    const a = redeemed.find((r) => r.owner === "A")!;
    assert.equal(a.profit, row("A")!.profit);
    assert.equal(a.heldYes, true);
  });
  it("a lost dispute bond is a loss; a refunded one cancels out", () => {
    const lost = marketResults([flow("G", "paid", 5_000_000n)], [], S, market("Yes"), new Set());
    assert.equal(lost.find((r) => r.owner === "G")!.profit, -5_000_000n);
    const refunded = marketResults(
      [flow("G", "paid", 5_000_000n), flow("G", "received", 5_000_000n, 160)],
      [],
      S,
      market("Yes"),
      new Set(),
    );
    assert.equal(refunded.find((r) => r.owner === "G")!.profit, 0n);
  });
});

// docs/webapp.md §4.5 seasons (design decision 6): north "Winter YYYY/YY" = [YYYY-11-01, YYYY+1-05-01),
// south "Winter YYYY South" = [YYYY-05-01, YYYY-11-01), 00:00:00Z; ids "north-YYYY" / "south-YYYY";
// a market belongs to the season containing its window_end (W19: exactly one).
describe("seasonOf / parseSeasonId", () => {
  const u = (y: number, m: number, d = 1) => Date.UTC(y, m - 1, d) / 1000;
  it("Winter 2026/27 = north-2026, [2026-11-01, 2027-05-01)", () => {
    assert.deepEqual(seasonOf(u(2026, 12, 25)), {
      id: "north-2026",
      label: "Winter 2026/27",
      startsAt: u(2026, 11),
      endsAt: u(2027, 5),
    });
  });
  it("Winter 2027 South = south-2027, [2027-05-01, 2027-11-01)", () => {
    assert.deepEqual(seasonOf(u(2027, 7, 4)), {
      id: "south-2027",
      label: "Winter 2027 South",
      startsAt: u(2027, 5),
      endsAt: u(2027, 11),
    });
  });
  it("11-01T00:00:00Z − 1 s / +0", () => {
    assert.equal(seasonOf(u(2026, 11) - 1).id, "south-2026");
    assert.equal(seasonOf(u(2026, 11)).id, "north-2026");
  });
  it("05-01T00:00:00Z − 1 s / +0", () => {
    assert.equal(seasonOf(u(2027, 5) - 1).id, "north-2026");
    assert.equal(seasonOf(u(2027, 5)).id, "south-2027");
  });
  it("January belongs to the winter that started the previous November", () => {
    assert.equal(seasonOf(u(2027, 1, 15)).label, "Winter 2026/27");
  });
  it("W19: every instant in exactly one season (start ≤ t < end, contiguous)", () => {
    for (let t = u(2025, 1); t < u(2029, 1); t += 7 * 86_400 + 3_601) {
      const s = seasonOf(t);
      assert.ok(s.startsAt <= t && t < s.endsAt, `${t} ${s.id}`);
      assert.deepEqual(seasonOf(s.endsAt - 1), s);
      assert.notEqual(seasonOf(s.endsAt).id, s.id);
      assert.equal(seasonOf(s.endsAt).startsAt, s.endsAt);
    }
  });
  it("century label: Winter 2099/00", () => {
    assert.equal(seasonOf(u(2099, 12)).label, "Winter 2099/00");
  });
  it("parseSeasonId round-trips and refuses junk", () => {
    assert.deepEqual(parseSeasonId("north-2026"), seasonOf(u(2026, 12)));
    assert.deepEqual(parseSeasonId("south-2027"), seasonOf(u(2027, 6)));
    for (const bad of [
      "",
      "2026",
      "north-26",
      "west-2026",
      "north-2026 ",
      "North-2026",
      "north-02026",
    ])
      assert.equal(parseSeasonId(bad), null, bad);
  });
});

describe("walletTag", () => {
  it("first 4 + U+2026 + last 4 base58 characters", () => {
    assert.equal(walletTag("8GvFdXxAp1e867m63mLf3jdSpKXF2vLMRFoYDVeV4oNH"), "8GvF…4oNH");
  });
});

describe("rankRows", () => {
  it("descending by key; ties share a rank, ordered by displayName (case-insensitive) then wallet", () => {
    const rows = [
      { displayName: "zed", wallet: "W1", p: 5n },
      { displayName: "Bob", wallet: "W2", p: 10n },
      { displayName: "alice", wallet: "W3", p: 10n },
      { displayName: "ALICE", wallet: "W0", p: 10n },
      { displayName: "Carl", wallet: "W4", p: -3n },
    ];
    const r = rankRows(rows, (x) => x.p);
    assert.deepEqual(
      r.map((x) => x.wallet),
      ["W0", "W3", "W2", "W1", "W4"],
    );
    assert.deepEqual(
      r.slice(0, 3).map((x) => x.rank),
      [1, 1, 1],
    );
    assert.ok(r[3]!.rank > 1);
    assert.ok(r[4]!.rank > r[3]!.rank);
  });
  it("empty input", () => {
    assert.deepEqual(
      rankRows([], () => 0n),
      [],
    );
  });
});
