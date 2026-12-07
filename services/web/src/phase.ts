import type { MarketAccount } from "../../common/src/types.ts";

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

/** docs/webapp.md §3.2 phase table; the first matching row wins. */
export function phaseOf(
  m: Pick<MarketAccount, "status" | "outcome" | "window_end">,
  chainNow: bigint,
  paused: boolean,
): Phase {
  switch (m.status) {
    case "Finalized":
      return m.outcome === "Yes" ? "settled_yes" : m.outcome === "No" ? "settled_no" : "called_off";
    case "Disputed":
      return "challenged";
    case "Proposed":
      return "result_in";
    case "Created":
      return "opening";
    case "Trading":
      if (chainNow >= m.window_end) return "waiting";
      return paused ? "paused" : "open";
  }
}
