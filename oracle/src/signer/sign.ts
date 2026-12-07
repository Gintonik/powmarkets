// The checker's `sign` path (docs/oracle.md §19.1 "sign checks" steps 3-11 and 13, O26, O31, O34). The checker
// holds no key: after every check here has passed it hands the report, the observation's series text, the
// market's window start and its chain time to its key holder (keyd-client.ts), which repeats what it can check
// without a network, takes the sign-once lock and signs. The checker verifies the returned signature itself.
// Nothing here builds or sends a transaction.
import { createHash } from "node:crypto";
import { parseReport } from "../../../services/common/src/report.ts";
import { PublicKey } from "../../../services/common/src/solana.ts";
import type { ConfigAccount, MarketAccount } from "../../../services/common/src/types.ts";
import { matchRules } from "../rules-input.ts";
import { observe, type MarketSpec, type ObserveResult, type PinLookup } from "../settle.ts";
import { NO_DATA_TIMEOUT_MS } from "../schedule.ts";
import type { SourceEntry } from "../sources.ts";
import type { ChainClock, ChainReader } from "./chain.ts";
import type { KeydClient } from "./keyd-client.ts";

export type PreflightCheck =
  "report" | "market" | "not_trading" | "too_late" | "nonce" | "not_configured";

const HEX_REPORT = /^[0-9a-f]{350}$/;
const TIMEOUT_S = BigInt(NO_DATA_TIMEOUT_MS / 1000);

const bytesEqual = (a: Uint8Array, b: Uint8Array): boolean => Buffer.from(a).equals(Buffer.from(b));

/** Steps 3, 5 (market and status), 7, 8 and 9, in the §19.1 order; null = they all pass. Pure. */
export function preflight(
  reportHex: string,
  ctx: {
    programId: PublicKey;
    ownPubkey: PublicKey;
    chainNowS: bigint;
    config: { oracle_signers: PublicKey[]; oracle_signer_count: number };
    market: {
      address: PublicKey;
      market_id: bigint;
      source_id: number;
      rules_hash: Uint8Array;
      status: string;
      window_end: bigint;
      last_report_nonce: bigint;
    } | null;
  },
): PreflightCheck | null {
  // 3: the report
  if (!HEX_REPORT.test(reportHex)) return "report";
  let r: ReturnType<typeof parseReport>;
  try {
    r = parseReport(Uint8Array.from(Buffer.from(reportHex, "hex")));
  } catch {
    return "report";
  }
  if (!r.programId.equals(ctx.programId)) return "report";
  // 5: the market at the report's address
  const m = ctx.market;
  if (m === null) return "market";
  const idLe = Buffer.alloc(8);
  idLe.writeBigUInt64LE(m.market_id);
  const [pda] = PublicKey.findProgramAddressSync([Buffer.from("market"), idLe], ctx.programId);
  if (
    !pda.equals(m.address) ||
    !r.market.equals(m.address) ||
    r.market_id !== m.market_id ||
    r.source_id !== m.source_id ||
    !bytesEqual(r.rules_hash, m.rules_hash)
  )
    return "market";
  if (m.status !== "Trading") return "not_trading";
  // 7: not past window_end + 72 h
  if (ctx.chainNowS >= m.window_end + TIMEOUT_S) return "too_late";
  // 8: observed_until and the nonce against chain time
  if (r.observed_until > ctx.chainNowS) return "nonce";
  if (r.nonce <= m.last_report_nonce || r.nonce > ctx.chainNowS + 60n) return "nonce";
  if (r.nonce < ctx.chainNowS - 3600n) return "nonce";
  // 9: this signer is in the Config's signer set
  const set = ctx.config.oracle_signers.slice(0, ctx.config.oracle_signer_count);
  if (!set.some((k) => k.equals(ctx.ownPubkey))) return "not_configured";
  return null;
}

export type SpecResult =
  { spec: MarketSpec } | { reason: "unknown_source" | "rules_mismatch" | "manual" };

/**
 * The MarketSpec of an on-chain market (§19.1 loop step 4, sign step 6): the source must be an `auto` entry
 * (enabled, or retired while markets on it are open) and exactly one rules text (v2, v3 with the entry's named
 * backup, or v4 for a depth-gain entry, never with a backup) must hash to the market's rules_hash.
 */
export function marketSpecFor(
  address: PublicKey,
  m: MarketAccount,
  sources: ReadonlyMap<number, SourceEntry>,
): SpecResult {
  const entry = sources.get(m.source_id);
  if (entry === undefined) return { reason: "unknown_source" };
  if (entry.settlement === "manual") return { reason: "manual" };
  if (entry.status !== "enabled" && entry.status !== "retired") return { reason: "unknown_source" };
  const backup =
    entry.backup_id === undefined || entry.backup_id === null
      ? null
      : (sources.get(entry.backup_id) ?? null);
  if (backup !== null && backup.settlement === "manual") return { reason: "manual" };
  const match = matchRules(m, entry, backup);
  if (match === null) return { reason: "rules_mismatch" };
  return {
    spec: {
      market: address.toBase58(),
      primary: entry,
      backup: match.backup,
      rulesHash: m.rules_hash,
      rules: match.version,
      thresholdMm: m.threshold_mm,
      windowStart: m.window_start,
      windowEnd: m.window_end,
    },
  };
}

export interface SignDeps {
  /** The signer's letter, for alert subjects (`<kind>:<i>:...`). */
  letter: string;
  chain: ChainReader;
  clock: ChainClock;
  programId: PublicKey;
  ownPubkey: PublicKey;
  keyd: KeydClient;
  sources: ReadonlyMap<number, SourceEntry>;
  lookup: PinLookup;
  /** Stores the series row that leads a signable hash back to its bodies (O11). */
  putSeries(r: {
    raw_data_hash: string;
    market: string;
    series_text: string;
    fetch_ids: number[];
  }): void;
  /** The sign_log row (never a signature). */
  logSign(r: {
    market: string;
    nonce: bigint;
    report_sha256: string;
    outcome: number;
    value_mm: number;
    raw_data_hash: string;
    answer: string;
  }): void;
  alert(kind: string, subject: string): void;
  log(msg: string, fields?: Record<string, unknown>): void;
}

export type SignOutcome = { signature: string } | { refused: string };

/** Steps 3-11 and 13. A refusal names the check; a chain or key-holder failure never throws. */
export async function handleSign(d: SignDeps, reportHex: string): Promise<SignOutcome> {
  if (!HEX_REPORT.test(reportHex)) return { refused: "report" };
  let rep: ReturnType<typeof parseReport>;
  try {
    rep = parseReport(Uint8Array.from(Buffer.from(reportHex, "hex")));
  } catch {
    return { refused: "report" };
  }
  const reportSha = createHash("sha256").update(Buffer.from(reportHex, "hex")).digest("hex");
  const rawHash = Buffer.from(rep.raw_data_hash).toString("hex");
  const answer = (a: SignOutcome, why: string): SignOutcome => {
    try {
      d.logSign({
        market: rep.market.toBase58(),
        nonce: rep.nonce,
        report_sha256: reportSha,
        outcome: rep.outcome,
        value_mm: rep.value_mm,
        raw_data_hash: rawHash,
        answer: why,
      });
    } catch {
      // the log must never decide the answer
    }
    return a;
  };
  const refuse = (check: string): SignOutcome => answer({ refused: check }, check);

  // 4: fresh chain reads at `confirmed`, the chain-time guard and the skew check (§19.1c)
  let chainNowS: bigint;
  let config: ConfigAccount;
  let market: MarketAccount | null;
  try {
    chainNowS = await d.chain.readClock();
    config = await d.chain.readConfig();
    market = await d.chain.readMarket(rep.market);
  } catch {
    return refuse("chain");
  }
  if (d.clock.record(Number(chainNowS)) === "rpc_stale") return refuse("rpc_stale");
  if (!d.clock.clockOk()) return refuse("clock_skew");

  // 3, 5, 7, 8, 9
  const pre = preflight(reportHex, {
    programId: d.programId,
    ownPubkey: d.ownPubkey,
    chainNowS,
    config,
    market:
      market === null
        ? null
        : {
            address: rep.market,
            market_id: market.market_id,
            source_id: market.source_id,
            rules_hash: market.rules_hash,
            status: market.status,
            window_end: market.window_end,
            last_report_nonce: market.last_report_nonce,
          },
  });
  if (pre !== null || market === null) return refuse(pre ?? "market");

  // 6: an enabled auto source and the §4.6 rules check
  const resolved = marketSpecFor(rep.market, market, d.sources);
  if ("reason" in resolved) {
    if (resolved.reason === "rules_mismatch")
      d.alert("rules_mismatch", `rules_mismatch:${d.letter}:${rep.market.toBase58()}`);
    return refuse(resolved.reason === "rules_mismatch" ? "rules_mismatch" : "unknown_source");
  }

  // 10, 11: the own observation, recomputed now with chain time (not the cache)
  const nowMs = Number(chainNowS) * 1000;
  const o: ObserveResult = observe(resolved.spec, d.lookup, nowMs, (msg, f) => {
    d.log(msg, f);
  });
  if (o.observation === null) return refuse("observation");
  const ob = o.observation;
  if (
    ob.outcome !== rep.outcome ||
    ob.value_mm !== rep.value_mm ||
    ob.observed_until !== rep.observed_until ||
    ob.raw_data_hash !== rawHash
  )
    return refuse("observation");
  d.putSeries({
    raw_data_hash: ob.raw_data_hash,
    market: rep.market.toBase58(),
    series_text: ob.series_text,
    fetch_ids: ob.fetch_ids,
  });

  // 12-13: the key holder repeats what it can check offline, takes the lock and signs; we verify the signature.
  const k = await d.keyd.sign({
    report: Uint8Array.from(Buffer.from(reportHex, "hex")),
    series_text: ob.series_text,
    window_start_s: market.window_start,
    chain_s: chainNowS,
  });
  if ("refused" in k) {
    if (k.refused === "outcome_lock")
      d.alert("sign_conflict", `sign_conflict:${d.letter}:${rep.market.toBase58()}`);
    if (k.refused === "keyd")
      d.alert("keyd_down", `keyd_down:${d.letter}:${new Date().toISOString().slice(0, 10)}`);
    return refuse(k.refused);
  }
  return answer({ signature: Buffer.from(k.signature).toString("hex") }, "signed");
}
