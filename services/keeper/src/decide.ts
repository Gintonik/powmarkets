import type { MarketAccount } from "../../common/src/types.ts";

export const NO_DATA_TIMEOUT = 259_200n;
export const RULING_TIMEOUT = 604_800n;
export const DISPUTE_DAY5_AFTER = 432_000n;

export type Action = "finalize" | "void_market" | "void_stale_dispute" | "try_propose";
export type AlertKind =
  | "dispute_new"
  | "dispute_day5"
  | "low_sol"
  | "keeper_error"
  // docs/oracle.md §19.3 (signers source); subjects: kind:<index or market>:<date or hash>
  | "signer_disagreement"
  | "sign_refused"
  | "signer_unreachable"
  | "signer_version"
  | "observation_inconsistent"
  | "no_data_48h"
  | "no_data_70h";

export interface Observation {
  value_mm: number;
  observed_until: bigint;
  raw_data_hash: Uint8Array;
}

/** docs/services.md §2.3, first matching row wins. Pure. */
export function decide(
  market: Pick<
    MarketAccount,
    "status" | "window_start" | "window_end" | "dispute_deadline" | "disputed_at"
  >,
  now: bigint,
): Action | null {
  switch (market.status) {
    case "Finalized":
      return null;
    case "Created":
      return now >= market.window_end + NO_DATA_TIMEOUT ? "void_market" : null;
    case "Trading":
      if (now >= market.window_end + NO_DATA_TIMEOUT) return "void_market";
      return now > market.window_start ? "try_propose" : null;
    case "Proposed":
      return now >= market.dispute_deadline ? "finalize" : null;
    case "Disputed":
      return now > market.disputed_at + RULING_TIMEOUT ? "void_stale_dispute" : null;
    default:
      return null;
  }
}

/** Only after `try_propose`. VOID is never proposed. */
export function proposalFor(
  market: Pick<MarketAccount, "threshold_mm" | "window_start" | "window_end">,
  now: bigint,
  obs: Observation | null,
): { outcome: 0 | 1 } | null {
  if (obs === null || obs.observed_until > now) return null;
  if (obs.value_mm >= market.threshold_mm) {
    return obs.observed_until > market.window_start ? { outcome: 0 } : null;
  }
  return obs.observed_until >= market.window_end ? { outcome: 1 } : null;
}

export function alertsDue(
  market: Pick<MarketAccount, "status" | "disputed_at">,
  now: bigint,
): AlertKind[] {
  if (market.status !== "Disputed") return [];
  const out: AlertKind[] = ["dispute_new"];
  if (now >= market.disputed_at + DISPUTE_DAY5_AFTER) out.push("dispute_day5");
  return out;
}

/** §19.3: `no_data_48h` / `no_data_70h` fire while a market stays Trading without a proposal. */
export function noDataAlertsDue(
  market: Pick<MarketAccount, "status" | "window_end">,
  now: bigint,
): ("no_data_48h" | "no_data_70h")[] {
  if (market.status !== "Trading") return [];
  const out: ("no_data_48h" | "no_data_70h")[] = [];
  if (now >= market.window_end + 172_800n) out.push("no_data_48h");
  if (now >= market.window_end + 252_000n) out.push("no_data_70h");
  return out;
}
