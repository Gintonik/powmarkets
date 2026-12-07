// Derived facts about a market for display and trading.
import { PublicKey } from "@solana/web3.js";
import type { MarketSummary } from "../lib/api-types.ts";
import { marketPdas } from "../lib/pda.ts";
import { priceYesBps } from "../lib/amm.ts";
import { applyExpected, expectHolding, pruneExpected, type Expectation } from "../lib/expected.ts";
import type { PoolState } from "../lib/trade.ts";
import type { UnitsHint } from "../lib/units.ts";
import type { Balances } from "./chain.ts";
import { programId } from "./chain.ts";
import { safeTz } from "./time.ts";
import { lpWorth } from "../lib/value.ts";
import { displayResort, stationFull, stationShort } from "../lib/station.ts";
import { viewerUnits } from "./units.ts";

export function poolOf(m: MarketSummary): PoolState {
  return {
    y: BigInt(m.y),
    n: BigInt(m.n),
    total_shares: BigInt(m.total_shares),
    fee_bps: m.fee_bps,
    protocol_fee_share_bps: m.protocol_fee_share_bps,
  };
}

export interface Names {
  name: string;
  place: string | null;
  region: string | null;
  tz: string;
  hint: UnitsHint | null;
  rulesOk: boolean;
  sourceName: string;
  sourceUrl: string | null;
  /** Depth-gain market: the number is the summed daily depth rises at a station. */
  depth: boolean;
  /** "Sounkyo (JMA AMeDAS, 540 m)" when the source is a station. */
  station: string | null;
  /** The full name with network and ID (the tooltip): "JMA AMeDAS Sounkyo 12471 (JMA AMeDAS)". */
  stationFull: string | null;
  /** The station line for the (i) and "Settles from". */
  stationNote: string | null;
}

/** Names, zone and unit hint. Without confirmed rules: UTC, no source link, no unit hint. */
export function namesOf(m: MarketSummary): Names {
  const rulesOk = m.rules_status === "ok";
  const s = rulesOk ? m.source : null;
  return {
    // The market's own name is the on-chain resort. The source's display name is only for "Settles from".
    name: rulesOk ? displayResort(m.resort) : m.resort,
    place: s?.place ?? null,
    region: s?.region ?? null,
    tz: rulesOk ? safeTz(s?.tz) : "UTC",
    // The viewer's cm / in choice (display only), not the source's hint.
    hint: viewerUnits(),
    rulesOk,
    sourceName: s?.name ?? m.snow_so_far.source_name ?? "",
    sourceUrl: s?.url ?? null,
    depth: s?.metric === "DEPTH_GAIN",
    station: s?.station ? stationShort(s.station, viewerUnits()) : null,
    stationFull: s?.station ? stationFull(s.station) : null,
    stationNote: s?.station_note ?? null,
  };
}

export interface Holdings {
  yes: bigint;
  no: bigint;
  lp: bigint;
}

const mintsCache = new Map<string, { yes: string; no: string; lp: string }>();
export function mintsOf(m: MarketSummary): { yes: string; no: string; lp: string } {
  let v = mintsCache.get(m.address);
  if (!v) {
    const p = marketPdas(programId, new PublicKey(m.address));
    v = { yes: p.yesMint.toBase58(), no: p.noMint.toBase58(), lp: p.lpMint.toBase58() };
    mintsCache.set(m.address, v);
  }
  return v;
}

/** Trades that just landed, shown at once until the balance read catches up (docs/relay.md 13.3, ruling 33). */
const expectedHoldings = new Map<string, Expectation[]>();
const EXPECT_MS = 90_000;
let holdingsOwner = "";
/** Call with the connected address; a different address starts from nothing. */
export function setHoldingsOwner(address: string | null): void {
  const a = address ?? "";
  if (a !== holdingsOwner) {
    expectedHoldings.clear();
    holdingsOwner = a;
  }
}
const expectKey = (m: MarketSummary) => `${holdingsOwner}:${m.address}`;
export function expectTrade(m: MarketSummary, side: "yes" | "no", amount: bigint, kind: "min" | "max"): void {
  pruneExpected(expectedHoldings, Date.now());
  expectHolding(expectedHoldings, expectKey(m), { side, amount, kind, until: Date.now() + EXPECT_MS });
}

export function holdingsOf(m: MarketSummary, b: Balances | null): Holdings {
  if (!b) return { yes: 0n, no: 0n, lp: 0n };
  const k = mintsOf(m);
  return applyExpected(
    expectedHoldings,
    expectKey(m),
    {
      yes: b.byMint.get(k.yes) ?? 0n,
      no: b.byMint.get(k.no) ?? 0n,
      lp: b.byMint.get(k.lp) ?? 0n,
    },
    Date.now(),
  );
}

/** Another wallet's shares as they are on chain (no expected-trade overlay, which is the viewer's own). */
export function rawHoldingsOf(m: MarketSummary, b: Balances): Holdings {
  const k = mintsOf(m);
  return { yes: b.byMint.get(k.yes) ?? 0n, no: b.byMint.get(k.no) ?? 0n, lp: b.byMint.get(k.lp) ?? 0n };
}

/** worthMicro plus a pool share, valued through its share of the reserves at the current price (display only). */
export function worthWithLp(m: MarketSummary, h: Holdings): bigint {
  return worthMicro(m, h) + lpWorth(h.lp, BigInt(m.y), BigInt(m.n), BigInt(m.total_shares), BigInt(priceOf(m)));
}

export function priceOf(m: MarketSummary): number {
  return m.price_yes_bps ?? priceYesBps(BigInt(m.y), BigInt(m.n)) ?? 5000;
}

/** Value of a holding at the current price, floored to a micro-dollar. */
export function worthMicro(m: MarketSummary, h: Holdings): bigint {
  const py = BigInt(priceOf(m));
  return (h.yes * py + h.no * (10_000n - py)) / 10_000n;
}
