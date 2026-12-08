// The rules text a market must carry, rebuilt from a source entry (docs/oracle.md §4.6): used by the admin tools
// (shared.ts re-exports these) and by the signers' checkers. Pure; no clock, files or network.
import { buildRulesText, d21Resort, depthResort, rulesHash, type RulesInput } from "./rules.ts";
import type { SourceEntry } from "./sources.ts";

/** The `{resort}` of the rules text (§4.6): the entry's resort, or the D21 station form. */
export function rulesResort(entry: SourceEntry): string {
  if (entry.metric === "DEPTH_GAIN" && entry.station !== undefined)
    return depthResort(entry.resort, entry.station.name, entry.station.elevation_m);
  if (entry.named_by_resort === false && entry.station !== undefined)
    return d21Resort(entry.resort, entry.station.name);
  return entry.resort;
}

/**
 * The two `disputes` lines a market's rules text may carry (SPEC §6.2, v0.13): "stands" for markets created
 * from v0.13 on, "void" for older ones. Matching tries both, new first; creation uses "stands".
 */
export const DISPUTE_RULES = ["stands", "void"] as const;
export type DisputeRule = (typeof DISPUTE_RULES)[number];

/** The RulesInput of a market of `entry` (and `backup`) with the values the market copied. */
export function rulesInputFor(o: {
  marketId: bigint;
  entry: SourceEntry;
  backup: SourceEntry | null;
  thresholdMm: number;
  windowStart: bigint;
  windowEnd: bigint;
  disputeWindow: bigint;
  disputeBond: bigint;
  /** Absent = "stands" (a new market); "void" rebuilds the text of a market created before v0.13. */
  disputeRule?: DisputeRule;
}): RulesInput {
  const input: RulesInput = {
    marketId: o.marketId,
    resort: rulesResort(o.entry),
    thresholdMm: o.thresholdMm,
    windowStart: o.windowStart,
    windowEnd: o.windowEnd,
    tz: o.entry.tz,
    sourceId: o.entry.id,
    sourceName: o.entry.name,
    sourceUrl: o.entry.url,
    disputeWindowS: o.disputeWindow,
    disputeBond: o.disputeBond,
  };
  if ((o.disputeRule ?? "stands") === "stands") input.disputeRule = "stands";
  if (o.entry.metric === "DEPTH_GAIN") {
    input.depth = { dayBoundary: o.entry.day.ends_at };
    // §20.17: only a 10 mm floor changes the text; absent or 20 is v4 byte for byte
    if (o.entry.depth_floor_mm === 10) input.floorMm = 10;
  }
  if (o.backup !== null)
    input.backup = {
      sourceId: o.backup.id,
      sourceName: o.backup.name,
      sourceUrl: o.backup.url,
    };
  return input;
}

export interface RulesMatch {
  version: "v2" | "v3" | "v4";
  text: string;
  backup: SourceEntry | null;
}

/**
 * Exactly one of the v2 text (no backup) and the v3 text (the entry's named backup) must hash to the market's
 * `rules_hash` (§4.6), each with either `disputes` line (DISPUTE_RULES, v0.13). null = rules mismatch.
 */
export function matchRules(
  market: {
    market_id: bigint;
    threshold_mm: number;
    window_start: bigint;
    window_end: bigint;
    dispute_window: bigint;
    dispute_bond: bigint;
    rules_hash: Uint8Array;
  },
  entry: SourceEntry,
  backup: SourceEntry | null,
): RulesMatch | null {
  // a DEPTH_GAIN entry has exactly one candidate, rules v4 without a backup (the loader refuses backup_id; §20.14.4),
  // never a "v3" label (O40); an HN_SUM entry offers v2 and, with a backup, v3
  const candidates: { version: "v2" | "v3" | "v4"; backup: SourceEntry | null }[] =
    entry.metric === "DEPTH_GAIN"
      ? [{ version: "v4", backup: null }]
      : [{ version: "v2", backup: null }];
  if (entry.metric !== "DEPTH_GAIN" && backup !== null) candidates.push({ version: "v3", backup });
  const want = Buffer.from(market.rules_hash).toString("hex");
  for (const c of candidates) {
    for (const disputeRule of DISPUTE_RULES) {
      try {
        const text = buildRulesText(
          rulesInputFor({
            marketId: market.market_id,
            entry,
            backup: c.backup,
            thresholdMm: market.threshold_mm,
            windowStart: market.window_start,
            windowEnd: market.window_end,
            disputeWindow: market.dispute_window,
            disputeBond: market.dispute_bond,
            disputeRule,
          }),
        );
        if (Buffer.from(rulesHash(text)).toString("hex") === want)
          return { version: c.version, text, backup: c.backup };
      } catch {
        // this candidate cannot be built: it does not match
      }
    }
  }
  return null;
}
