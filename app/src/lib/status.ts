// Market phase and allowed actions (docs/webapp.md §3.2, SPEC §4, W9).
import type { Outcome } from "./trade.ts";

export type Phase =
  | "opening"
  | "open"
  | "paused"
  | "waiting"
  | "result_in"
  | "challenged"
  | "settled_yes"
  | "settled_no"
  | "called_off";

/** First matching row of the §3.2 table wins. `chainNow` is the chain clock, never the device clock. */
export function marketPhase(
  m: { status: string; outcome: Outcome | null; window_end: number },
  chainNow: number,
  paused: boolean,
): Phase {
  switch (m.status) {
    case "Finalized":
      if (m.outcome === "Yes") return "settled_yes";
      if (m.outcome === "No") return "settled_no";
      if (m.outcome === "Void") return "called_off";
      return "waiting";
    case "Disputed":
      return "challenged";
    case "Proposed":
      return "result_in";
    case "Created":
      return "opening";
    case "Trading":
      if (chainNow >= m.window_end) return "waiting";
      return paused ? "paused" : "open";
    default:
      return "waiting";
  }
}

export type Action =
  | "buy"
  | "sell"
  | "add_liquidity"
  | "remove_liquidity"
  | "merge"
  | "claim"
  | "challenge";

export function allowedActions(
  phase: Phase,
  rulesOk: boolean,
  chainNow: number,
  disputeDeadline: number | null,
): Set<Action> {
  const a = new Set<Action>();
  switch (phase) {
    case "opening":
      a.add("merge");
      break;
    case "open":
      for (const x of ["buy", "sell", "add_liquidity", "remove_liquidity", "merge"] as const)
        a.add(x);
      break;
    case "paused":
    case "waiting":
    case "challenged":
      a.add("merge");
      a.add("remove_liquidity");
      break;
    case "result_in":
      a.add("merge");
      a.add("remove_liquidity");
      if (disputeDeadline !== null && chainNow < disputeDeadline) a.add("challenge");
      break;
    case "settled_yes":
    case "settled_no":
    case "called_off":
      a.add("claim");
      break;
  }
  if (!rulesOk) {
    a.delete("buy");
    a.delete("add_liquidity");
  }
  return a;
}
