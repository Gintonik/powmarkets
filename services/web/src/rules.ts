// docs/webapp.md §3.3 (W9): rebuild the rules text with the oracle's own builder and compare its hash
// with the market's rules_hash.
import type { MarketAccount } from "../../common/src/types.ts";
import type { Metadata } from "./metadata.ts";
import { oracleRulesInput } from "./oracle.ts";

export type RulesStatus = "ok" | "mismatch" | "unknown_source" | "source_not_enabled";

const hex = (b: Uint8Array): string => Buffer.from(b).toString("hex");

export function rulesCheck(
  m: MarketAccount,
  md: Pick<Metadata, "sources">,
): { status: RulesStatus; text: string | null; hashHex: string } {
  const hashHex = hex(m.rules_hash);
  const s = md.sources.get(m.source_id);
  if (!s) return { status: "unknown_source", text: null, hashHex };
  if (s.status !== "enabled" && s.status !== "retired")
    return { status: "source_not_enabled", text: null, hashHex };
  // The signers' own match (oracle rules-input.ts, §4.6): the rules' {resort} from the source entry (depth / D21
  // station forms), v4 for DEPTH_GAIN, v2 or v3 with the named backup for new snow. "ok" here means exactly that the
  // checkers would accept the rules.
  const backupEntry = s.backup_id === undefined ? null : (md.sources.get(s.backup_id) ?? null);
  const hit = oracleRulesInput().matchRules(
    {
      market_id: m.market_id,
      threshold_mm: m.threshold_mm,
      window_start: m.window_start,
      window_end: m.window_end,
      dispute_window: m.dispute_window,
      dispute_bond: m.dispute_bond,
      rules_hash: m.rules_hash,
    },
    s as never,
    backupEntry as never,
  );
  return hit
    ? { status: "ok", text: hit.text, hashHex }
    : { status: "mismatch", text: null, hashHex };
}
