// What an open market says about where its number comes from: short, the station private until
// the market is Finalized; the method lives in the docs (Methodology), the full rules in the rules panel.

export function neutralSettle(kind: string | null | undefined): string {
  return kind === "resort_report" ? "Settled from the resort's snowfall report" : "Settled by an automatic snow station";
}

export const RULES_PRIVATE =
  "The full rules are published here when the market settles. Until then they are shared privately on request, for example in a challenge; the fingerprint below is locked on Solana.";

export const METHOD_HREF = "/docs/methodology/";
