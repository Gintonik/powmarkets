// The watcher (docs/oracle.md §8): on every scan, and every 10 min while any market is `Proposed`, recompute the
// own observation and compare it with the on-chain report. Equal -> `proposal_agrees` log; different or no data ->
// `proposal_mismatch` alert inside the dispute window. It never disputes by itself and never signs.
import type { MarketAccount } from "../../../services/common/src/types.ts";
import type { MarketSpec, Observation } from "../settle.ts";

export type Verdict = "agree" | "disagree" | "no data";

const hex = (b: Uint8Array): string => Buffer.from(b).toString("hex");

/**
 * Compares the on-chain proposal with the own observation. The own observation is computed with chain time, so
 * it cuts at the earliest day the threshold is reached, exactly as the proposer's observation did.
 */
export function judgeProposal(
  m: Pick<
    MarketAccount,
    | "report_outcome"
    | "report_value_mm"
    | "report_observed_until"
    | "report_raw_data_hash"
    | "dispute_deadline"
  >,
  own: Observation | null,
): Verdict {
  if (own === null) return "no data";
  const outcome = own.outcome === 0 ? "Yes" : "No";
  return m.report_outcome === outcome &&
    m.report_value_mm === own.value_mm &&
    m.report_observed_until === own.observed_until &&
    hex(m.report_raw_data_hash) === own.raw_data_hash
    ? "agree"
    : "disagree";
}

export function mismatchAlert(
  letter: string,
  market: string,
  m: Pick<MarketAccount, "report_value_mm" | "report_raw_data_hash" | "dispute_deadline">,
  own: Observation | null,
  verdict: Verdict,
): { kind: string; subject: string; text: string } {
  return {
    kind: "proposal_mismatch",
    subject: `proposal_mismatch:${market}:${letter}`,
    text:
      `Signer ${letter} ${verdict === "no data" ? "has no data for" : "disagrees with"} the proposal on market ` +
      `${market}: on chain ${String(m.report_value_mm)} mm (hash ${hex(m.report_raw_data_hash)}), ` +
      `own ${own === null ? "none" : `${String(own.value_mm)} mm (hash ${own.raw_data_hash})`}; ` +
      `dispute deadline ${String(m.dispute_deadline)}.`,
  };
}

export type { MarketSpec };
