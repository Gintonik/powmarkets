// `settle-manual` (docs/oracle.md §18.5, D38): a person reads the resort's page, types the daily
// values, and this tool builds the same report the automatic readers would, signs it with two oracle
// keys held by that one person, and proposes it. Every on-chain check stays in force. The report
// bytes and the signatures live in memory only: they are never printed, logged or written.
import { createHash, createPublicKey, verify } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, join, sep } from "node:path";
import { loadConfig, type PowConfig } from "../../../services/common/src/config.ts";
import { assertAllowedCluster } from "../../../services/common/src/cluster.ts";
import { createCoder, loadIdl, type PowCoder } from "../../../services/common/src/idl.ts";
import { loadKeypairFile } from "../../../services/common/src/keys.ts";
import { assertDistinctFromRoles } from "../../../services/common/src/roles.ts";
import type { ConfigAccount, MarketAccount } from "../../../services/common/src/types.ts";
import { buildEd25519Instruction } from "../../../services/keeper/src/ed25519.ts";
import { buildReport, reportNonce } from "../../../services/keeper/src/report.ts";
import { LocalKeypairSigner, selectSigners } from "../../../services/keeper/src/signers.ts";
import { buildProposeIxs } from "../../../services/keeper/src/tx.ts";
import { windowDays } from "../days.ts";
import { dayRise } from "../depth.ts";
import { buildRulesText, rulesHash } from "../rules.ts";
import { loadSources, type SourceEntry } from "../sources.ts";
import {
  AdminRefusal,
  AdminTxError,
  cliMain,
  createAdminChain,
  describeIxs,
  ensureDir,
  LocalRecordError,
  readRecordFile,
  instantToLocal,
  localToInstant,
  lockPathFor,
  marketPda,
  parseSettleArgs,
  refusal,
  rpcHost,
  DISPUTE_RULES,
  rulesInputFor,
  seriesText,
  toWholeMm,
  utcStamp,
  writeFileAtomic,
  writeJsonAtomic,
  type AdminChain,
  type AdminIo,
  type DayArg,
  type Refusal,
  type SettleArgs,
  type SettlementRecord,
} from "./shared.ts";
import { PublicKey, type Keypair } from "./solana.ts";

const GRACE_S = 259_200n; // 72 h after window_end: only void_market works then
const MAX_EVIDENCE_BYTES = 20 * 1024 * 1024;
const MIN_FEE_PAYER_LAMPORTS = 10_000_000n;
const U32_MAX = 4_294_967_295;

export interface SettleInputs {
  args: SettleArgs;
  config: PowConfig;
  sources: Map<number, SourceEntry>;
  localRecord: SettlementRecord | null;
}
export interface SettleChainState {
  now: bigint;
  config: ConfigAccount;
  marketAddress: PublicKey;
  market: MarketAccount | null;
}
export interface SettlePlan {
  kind: "plan";
  marketId: bigint;
  market: PublicKey;
  sourceId: number;
  rulesVersion: "v2" | "v3" | "v4";
  rulesText: string;
  rulesHash: Uint8Array;
  outcome: "YES" | "NO";
  valueMm: number;
  observedUntil: bigint;
  days: {
    day: string;
    typed: string;
    mm: number;
    sourceId: number;
    startMm?: number;
    endMm?: number;
  }[];
  seriesText: string;
  rawDataHash: Uint8Array;
}

const hex = (b: Uint8Array): string => Buffer.from(b).toString("hex");
const sha256 = (b: string | Uint8Array): Uint8Array =>
  Uint8Array.from(createHash("sha256").update(b).digest());
const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** Steps 5-11 of §18.5, pure, on values already read. The first failing step wins. */
export function planSettlement(i: SettleInputs, c: SettleChainState): SettlePlan | Refusal {
  const m = c.market;
  // 5: the market account
  if (m === null) return refusal("market", `no Market account at ${c.marketAddress.toBase58()}`);
  if (!marketPda(i.config.programId, m.market_id).equals(c.marketAddress))
    return refusal("market", "the market_id does not derive this address");

  // 6: status and idempotency
  if (m.status === "Created") return refusal("status", "not seeded");
  if (m.status !== "Trading") {
    if (i.localRecord !== null && i.localRecord.raw_data_hash === hex(m.report_raw_data_hash))
      return refusal("status", "already settled");
    return refusal("status", "market already has another proposal");
  }

  // 7: the 72 h limit
  if (c.now >= m.window_end + GRACE_S)
    return refusal("deadline", "past the 72 h limit; only void_market works (the keeper does it)");

  // 8: rebuild the rules text (§4.6); exactly one of v2 / v3 must hash to Market.rules_hash
  const entry = i.sources.get(m.source_id);
  if (entry === undefined || (entry.status !== "enabled" && entry.status !== "retired"))
    return refusal("rules", `source ${m.source_id.toString()} is not an enabled or retired source`);
  // O33 (§19.3, §19.7a item 3): a market on a pure-auto source is settled by the checkers, never by hand.
  // §20.15: a hand_fallback (hybrid) source may be proposed by hand on devnet, with the owner's --fallback text;
  // the status check above (Trading only) is what makes "one settlement only" hold.
  const hybrid = entry.settlement === "auto" && entry.hand_fallback === true;
  if (
    (entry.settlement === "auto" && !hybrid) ||
    i.sources.get(entry.backup_id ?? -1)?.settlement === "auto"
  )
    return refusal("auto_source", "auto_source: settled by the checkers (settlement: auto)");
  if (hybrid) {
    // the loader does not know the cluster: only devnet and localnet may use a hybrid source
    const cluster: string = i.config.cluster;
    if (cluster !== "devnet" && cluster !== "localnet")
      return refusal(
        "rules",
        "source has hand_fallback; hybrid sources are for devnet only, only devnet or localnet (§20.15)",
      );
    const reason = i.args.fallback ?? null;
    if (reason === null || reason.trim() === "" || Array.from(reason).length > 200)
      return refusal(
        "rules",
        'source has hand_fallback: pass --fallback "<approval text>" (1-200 characters, not blank)',
      );
  } else if ((i.args.fallback ?? null) !== null)
    return refusal("rules", "--fallback is only for a source with hand_fallback");
  const backup =
    entry.backup_id === undefined || entry.backup_id === null
      ? null
      : (i.sources.get(entry.backup_id) ?? null);
  const depth = entry.metric === "DEPTH_GAIN";
  // a DEPTH_GAIN entry has exactly one candidate, rules v4 (never a "v3" label, O40)
  const candidates: { version: "v2" | "v3" | "v4"; backup: SourceEntry | null }[] = depth
    ? [{ version: "v4", backup }]
    : [{ version: "v2", backup: null }];
  if (!depth && backup !== null) candidates.push({ version: "v3", backup });
  let matched: { version: "v2" | "v3" | "v4"; text: string } | null = null;
  // either `disputes` line (v0.13): markets created before it carry the older one
  for (const cand of candidates) {
    for (const disputeRule of DISPUTE_RULES) {
      try {
        const text = buildRulesText(
          rulesInputFor({
            marketId: m.market_id,
            entry,
            backup: cand.backup,
            thresholdMm: m.threshold_mm,
            windowStart: m.window_start,
            windowEnd: m.window_end,
            disputeWindow: m.dispute_window,
            disputeBond: m.dispute_bond,
            disputeRule,
          }),
        );
        if (hex(rulesHash(text)) === hex(m.rules_hash)) {
          matched = { version: cand.version, text };
          break;
        }
      } catch {
        // this candidate cannot be built: it does not match
      }
    }
    if (matched !== null) break;
  }
  if (matched === null) return refusal("rules", "rules mismatch");
  const v3 = matched.version === "v3";

  if (depth) {
    if (i.args.days.length > 0)
      return refusal(
        "days",
        "--day is not for a depth market; give --anchor values (depth-anchors)",
      );
    return planDepth(i, c, m, entry, matched);
  }
  if ((i.args.anchors ?? []).length > 0)
    return refusal("days", "--anchor is only for a depth market; give --day values");

  // 9: the days
  let window: ReturnType<typeof windowDays>;
  try {
    window = windowDays(entry.day, m.window_start, m.window_end);
  } catch (e) {
    return refusal("days", message(e));
  }
  if (window === null || window.length === 0)
    return refusal("days", "the market window does not map onto the source's measuring days");
  const byDate = new Map(window.map((d) => [d.date, d]));
  const given = new Map<string, { arg: DayArg; sourceId: number; mm: number }>();
  for (const arg of i.args.days) {
    if (!byDate.has(arg.date))
      return refusal("days", `day ${arg.date} is not a measuring day of this window`);
    if (given.has(arg.date)) return refusal("days", `day ${arg.date} is given twice`);
    let sid = entry.id;
    let from = entry;
    if (arg.sourceId !== null) {
      if (!v3)
        return refusal("days", `day ${arg.date}: @source_id is only for markets with a backup`);
      if (arg.sourceId !== entry.id && arg.sourceId !== backup?.id)
        return refusal(
          "days",
          `day ${arg.date}: source ${arg.sourceId.toString()} is not this market's source or backup`,
        );
      if (arg.sourceId !== entry.id && backup !== null) {
        sid = backup.id;
        from = backup;
      }
    }
    if (arg.unit !== from.units)
      return refusal(
        "days",
        `day ${arg.date}: source ${sid.toString()} publishes in ${from.units}, not ${arg.unit}`,
      );
    let mm: number;
    try {
      mm = toWholeMm(arg.value, arg.unit);
    } catch (e) {
      return refusal("days", `day ${arg.date}: ${message(e)}`);
    }
    if (mm > from.max_daily_mm)
      return refusal(
        "days",
        `day ${arg.date}: ${mm.toString()} mm is above max_daily_mm ${from.max_daily_mm.toString()}`,
      );
    given.set(arg.date, { arg, sourceId: sid, mm });
  }

  // 10: the outcome (SPEC §6.1, §4.2): YES = the earliest prefix reaching the threshold
  const sorted = [...given.entries()].sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0));
  let sum = 0;
  let reachedAt = -1;
  for (const [idx, [, d]] of sorted.entries()) {
    sum += d.mm;
    if (sum >= m.threshold_mm) {
      reachedAt = idx;
      break;
    }
  }
  let outcome: "YES" | "NO";
  let valueMm: number;
  let observedUntil: bigint;
  let lastDay: string;
  if (reachedAt >= 0) {
    outcome = "YES";
    const prefix = sorted.slice(0, reachedAt + 1);
    const dk = prefix[prefix.length - 1]?.[0] ?? "";
    const exact =
      sorted.length === prefix.length && prefix.every(([date], idx) => window[idx]?.date === date);
    if (!exact) {
      const idxK = window.findIndex((d) => d.date === dk);
      const missing = window
        .slice(0, idxK + 1)
        .filter((d) => !given.has(d.date))
        .map((d) => d.date);
      if (missing.length > 0)
        return refusal(
          "outcome",
          `YES is reached on ${dk}, but ${missing.join(", ")} ${missing.length === 1 ? "is" : "are"} missing; give exactly d_1..d_k`,
        );
      return refusal("outcome", `YES is reached on ${dk}; give exactly d_1..d_k`);
    }
    valueMm = prefix.reduce((s, [, d]) => s + d.mm, 0);
    observedUntil = window[reachedAt]?.end ?? 0n;
    lastDay = dk;
  } else {
    outcome = "NO";
    const missing = window.filter((d) => !given.has(d.date)).map((d) => d.date);
    if (missing.length > 0)
      return refusal("outcome", `NO needs every day; missing ${missing.join(", ")}`);
    valueMm = sorted.reduce((s, [, d]) => s + d.mm, 0);
    observedUntil = m.window_end;
    lastDay = window[window.length - 1]?.date ?? "";
  }
  if (observedUntil > c.now) return refusal("outcome", `${lastDay} has not ended yet`);
  if (valueMm > U32_MAX) return refusal("outcome", "value_mm does not fit in 32 bits");

  // 11: the observation series and its hash (SPEC §6.3)
  const days = sorted.map(([date, d]) => ({
    day: date,
    typed: d.arg.typed,
    mm: d.mm,
    sourceId: d.sourceId,
  }));
  const rules = rulesHash(matched.text);
  const series = seriesText({
    format: v3 ? "POWOBS/2" : "POWOBS/1",
    sourceId: m.source_id,
    rulesHash: rules,
    days,
  });
  return {
    kind: "plan",
    marketId: m.market_id,
    market: c.marketAddress,
    sourceId: m.source_id,
    rulesVersion: matched.version,
    rulesText: matched.text,
    rulesHash: rules,
    outcome,
    valueMm,
    observedUntil,
    days,
    seriesText: series,
    rawDataHash: sha256(series),
  };
}

/**
 * Steps 9-11 of §18.5 for a rules-v4 depth-gain market (docs/oracle.md §20.3, §20.10 phase 2): the given
 * anchors a_0 .. a_N (local time = a window day boundary) give each day's rise (20 mm floor, > 1000 mm
 * refused); YES needs exactly a_0 .. a_k for the smallest k whose running sum reaches the threshold, NO
 * needs every anchor; the series is POWOBS/3.
 */
export function planDepth(
  i: SettleInputs,
  c: SettleChainState,
  m: MarketAccount,
  entry: SourceEntry,
  matched: { version: "v2" | "v3" | "v4"; text: string },
): SettlePlan | Refusal {
  let window: ReturnType<typeof windowDays>;
  try {
    window = windowDays(entry.day, m.window_start, m.window_end);
  } catch (e) {
    return refusal("days", message(e));
  }
  if (window === null || window.length === 0)
    return refusal("days", "the market window does not map onto the source's measuring days");
  // anchors a_0 .. a_N
  const anchorTimes: bigint[] = [window[0]?.start ?? 0n, ...window.map((d) => d.end)];
  const anchorLocal = anchorTimes.map((t) => instantToLocal(t, entry.tz));
  const maxHs = entry.max_hs_mm ?? 0;
  const given = new Map<number, { typed: string; mm: number }>();
  for (const arg of i.args.anchors ?? []) {
    let t: bigint;
    try {
      t = localToInstant(arg.local, entry.tz);
    } catch (e) {
      return refusal("days", `anchor ${arg.local}: ${message(e)}`);
    }
    const idx = anchorTimes.findIndex((x) => x === t);
    if (idx < 0) return refusal("days", `anchor ${arg.local} is not a day boundary of this window`);
    if (given.has(idx)) return refusal("days", `anchor ${arg.local} is given twice`);
    let mm: number;
    try {
      mm = toWholeMm(arg.value, arg.unit);
    } catch (e) {
      return refusal("days", `anchor ${arg.local}: ${message(e)}`);
    }
    if (mm > maxHs)
      return refusal(
        "days",
        `anchor ${arg.local}: ${mm.toString()} mm is above max_hs_mm ${maxHs.toString()}`,
      );
    given.set(idx, { typed: arg.typed, mm });
  }

  // each day's rise from two consecutive anchors; the first day without both anchors ends the prefix
  const rises: { idx: number; rise: number; start: number; end: number }[] = [];
  for (let k = 1; k < anchorTimes.length; k++) {
    const a = given.get(k - 1);
    const b = given.get(k);
    if (a === undefined || b === undefined) continue;
    const rise = dayRise(a.mm, b.mm, entry.depth_floor_mm ?? 20);
    if (rise === null)
      return refusal(
        "days",
        `day ${window[k - 1]?.date ?? ""}: the depth rose by more than 1000 mm (${a.mm.toString()} to ${b.mm.toString()} mm): broken data, no value`,
      );
    rises.push({ idx: k, rise, start: a.mm, end: b.mm });
  }
  // the contiguous days d_1 .. from the first anchor
  const prefix: typeof rises = [];
  for (const r of rises) {
    if (r.idx !== prefix.length + 1) break;
    prefix.push(r);
  }
  let sum = 0;
  let reachedAt = -1;
  for (const [idx, r] of prefix.entries()) {
    sum += r.rise;
    if (sum >= m.threshold_mm) {
      reachedAt = idx;
      break;
    }
  }
  let outcome: "YES" | "NO";
  let counted: typeof rises;
  let observedUntil: bigint;
  let lastDay: string;
  if (reachedAt >= 0) {
    outcome = "YES";
    counted = prefix.slice(0, reachedAt + 1);
    const k = counted.length; // anchors a_0 .. a_k
    const dk = window[k - 1]?.date ?? "";
    const exact = given.size === k + 1 && [...given.keys()].every((x) => x <= k);
    if (!exact) {
      const missing = anchorLocal.slice(0, k + 1).filter((_, x) => !given.has(x));
      if (missing.length > 0)
        return refusal(
          "outcome",
          `YES is reached on ${dk}, but the anchors ${missing.join(", ")} are missing; give exactly a_0..a_k`,
        );
      return refusal("outcome", `YES is reached on ${dk}; give exactly the anchors a_0..a_k`);
    }
    observedUntil = window[k - 1]?.end ?? 0n;
    lastDay = dk;
  } else {
    outcome = "NO";
    const missing = anchorLocal.filter((_, x) => !given.has(x));
    if (missing.length > 0)
      return refusal("outcome", `NO needs every anchor; missing ${missing.join(", ")}`);
    counted = prefix;
    observedUntil = m.window_end;
    lastDay = window[window.length - 1]?.date ?? "";
  }
  const valueMm = counted.reduce((s, r) => s + r.rise, 0);
  if (observedUntil > c.now) return refusal("outcome", `${lastDay} has not ended yet`);
  if (valueMm > U32_MAX) return refusal("outcome", "value_mm does not fit in 32 bits");

  const days = counted.map((r) => ({
    day: window[r.idx - 1]?.date ?? "",
    typed: `${r.start.toString()} mm to ${r.end.toString()} mm`,
    mm: r.rise,
    sourceId: entry.id,
    startMm: r.start,
    endMm: r.end,
  }));
  const rules = rulesHash(matched.text);
  const series = seriesText({
    format: "POWOBS/3",
    sourceId: m.source_id,
    rulesHash: rules,
    ...(entry.depth_floor_mm === 10 ? { floorMm: 10 as const } : {}),
    days,
  });
  return {
    kind: "plan",
    marketId: m.market_id,
    market: c.marketAddress,
    sourceId: m.source_id,
    rulesVersion: matched.version,
    rulesText: matched.text,
    rulesHash: rules,
    outcome,
    valueMm,
    observedUntil,
    days,
    seriesText: series,
    rawDataHash: sha256(series),
  };
}

/** The 175-byte report of SPEC §5.1 for a plan (services' buildReport, never a copy). */
export function settlementReport(
  plan: SettlePlan,
  programId: PublicKey,
  nonce: bigint,
): Uint8Array {
  return buildReport({
    programId,
    market: plan.market,
    market_id: plan.marketId,
    source_id: plan.sourceId,
    rules_hash: plan.rulesHash,
    outcome: plan.outcome === "YES" ? 0 : 1,
    value_mm: plan.valueMm,
    observed_until: plan.observedUntil,
    raw_data_hash: plan.rawDataHash,
    nonce,
  });
}

interface EvidenceFile {
  name: string;
  path: string;
  sha256: string;
  bytes: number;
  data: Uint8Array;
}

/** Why `p` must not be archived as evidence: key material or a key location, else null. */
function keyMaterialProblem(p: string, data: Uint8Array, keyReals: Set<string>): string | null {
  let real: string;
  try {
    real = realpathSync(p);
  } catch {
    return null;
  }
  if (real.split(sep).includes("keys")) return "is under a keys directory";
  if (keyReals.has(real)) return "is a key file";
  try {
    const j: unknown = JSON.parse(Buffer.from(data).toString("utf8"));
    if (Array.isArray(j) && j.length === 64 && j.every((n) => Number.isInteger(n)))
      return "looks like a key file (a JSON array of 64 integers)";
  } catch {
    // not JSON: fine
  }
  return null;
}

function readEvidence(paths: string[], keyPaths: string[]): EvidenceFile[] | Refusal {
  const keyReals = new Set<string>();
  for (const k of keyPaths) {
    try {
      keyReals.add(realpathSync(k));
    } catch {
      // a missing key file is refused later, when it is loaded
    }
  }
  const out: EvidenceFile[] = [];
  const seen = new Set<string>();
  for (const p of paths) {
    let data: Uint8Array;
    try {
      const st = statSync(p);
      if (!st.isFile()) return refusal("evidence", `evidence ${p} is not a regular file`);
      if (st.size > MAX_EVIDENCE_BYTES)
        return refusal("evidence", `evidence ${p} is larger than 20 MiB`);
      data = readFileSync(p);
    } catch {
      return refusal("evidence", `evidence ${p} is missing or unreadable`);
    }
    if (data.length > MAX_EVIDENCE_BYTES)
      return refusal("evidence", `evidence ${p} is larger than 20 MiB`);
    const bad = keyMaterialProblem(p, data, keyReals);
    if (bad !== null)
      return refusal("evidence", `evidence ${p} ${bad}; never archive key material`);
    const h = hex(sha256(data));
    if (seen.has(h))
      return refusal("evidence", `evidence ${p} has the same content as another evidence file`);
    seen.add(h);
    out.push({ name: basename(p), path: p, sha256: h, bytes: data.length, data });
  }
  return out;
}

/** Verifies an Ed25519 signature locally (the signature itself is never printed). */
function verifyLocal(report: Uint8Array, signature: Uint8Array, key: PublicKey): boolean {
  const spki = Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), key.toBuffer()]);
  return verify(
    null,
    report,
    createPublicKey({ key: spki, format: "der", type: "spki" }),
    signature,
  );
}

/** The settlement record of a market; an existing one that cannot be used refuses the run. */
function readLocalRecord(path: string): SettlementRecord | null {
  const j = readRecordFile(path);
  if (j === null) return null;
  if (
    (j["state"] === "pending" || j["state"] === "landed") &&
    typeof j["raw_data_hash"] === "string"
  )
    return j as SettlementRecord;
  throw new LocalRecordError(path);
}

/** Runs the tool; resolves to the exit code (0 done or dry run, 1 cancelled or failed, 2 refused). */
export async function runSettleManual(io: AdminIo): Promise<0 | 1 | 2> {
  const out = (l: string): void => {
    io.stdout(l);
  };
  const refuseLine = (m: string): 2 => {
    io.stderr(m);
    return 2;
  };
  let args: SettleArgs;
  try {
    args = parseSettleArgs(io.argv, io.prompt);
  } catch (e) {
    if (e instanceof AdminRefusal) return refuseLine(e.message);
    throw e;
  }

  // 2: config, then the cluster guard (before any key file)
  let config: PowConfig;
  try {
    config = loadConfig(args.config);
    if (config.cluster === "devnet" && args.yes)
      return refuseLine("refused: --yes is not allowed on devnet; type yes at the prompt");
    await assertAllowedCluster({
      rpcUrl: io.env.RPC_URL,
      configCluster: config.cluster,
      ...(io.fetch === undefined ? {} : { fetch: io.fetch }),
    });
  } catch (e) {
    return refuseLine(`refused: ${message(e)}`);
  }
  const rpcUrl = io.env.RPC_URL ?? "";
  out(`cluster: ${config.cluster} (RPC host ${rpcHost(rpcUrl)})`);

  // 3: sources and lock
  let sources: Map<number, SourceEntry>;
  try {
    sources = loadSources(args.sources, lockPathFor(args.sources));
  } catch (e) {
    return refuseLine(`refused: ${message(e)}`);
  }

  // 4: IDL, program
  let coder: PowCoder;
  try {
    coder = createCoder(loadIdl(args.idl, config.programId));
  } catch (e) {
    return refuseLine(`refused: ${message(e)}`);
  }
  const chain: AdminChain = (io.chain ?? createAdminChain)(rpcUrl, coder);
  const scrub = (e: unknown): string => message(e).split(rpcUrl).join("the RPC");

  // 5: chain reads
  const marketAddress = new PublicKey(args.market);
  let now: bigint;
  let chainConfig: ConfigAccount;
  let market: MarketAccount | null;
  try {
    if (!(await chain.programExecutable()))
      return refuseLine("refused: the program account is not executable");
    now = await chain.clock();
    chainConfig = await chain.config();
    market = await chain.market(marketAddress);
  } catch (e) {
    io.stderr(`error: could not read the chain: ${scrub(e)}`);
    return 1;
  }
  const settlementPath = join(
    args.recordsDir,
    "settlements",
    `${market?.market_id.toString() ?? "unknown"}.json`,
  );
  let localRecord: SettlementRecord | null;
  try {
    localRecord = market === null ? null : readLocalRecord(settlementPath);
  } catch (e) {
    if (e instanceof LocalRecordError) return refuseLine(e.message);
    throw e;
  }

  // R1: an earlier proposal may still land. While a pending record exists and the market is
  // still Trading, a re-run is allowed only when the current block height is above the stored
  // last_valid_block_height and the stored signature is not on chain: that send can never land.
  if (market?.status === "Trading" && localRecord?.state === "pending") {
    const tx = localRecord["tx"];
    const lastValid = localRecord["last_valid_block_height"];
    let blocked: string | null = null;
    if (typeof tx !== "string" || typeof lastValid !== "string" || !/^\d+$/.test(lastValid)) {
      blocked = "a pending record has no transaction signature or last valid block height";
    } else {
      try {
        const height = await chain.blockHeight();
        if (height <= BigInt(lastValid))
          blocked = `an earlier proposal (transaction ${tx}) may still land (its blockhash is valid until block ${lastValid}, now ${height.toString()}); wait, then re-run`;
        else {
          const st = await chain.signatureStatus(tx);
          if (st !== "unknown")
            blocked = `an earlier proposal (transaction ${tx}) is ${st}; check the market and the record before anything else`;
        }
      } catch (e) {
        io.stderr(`error: could not read the chain: ${scrub(e)}`);
        return 1;
      }
    }
    if (blocked !== null) return refuseLine(`refused: ${blocked}`);
  }

  const plan = planSettlement(
    { args, config, sources, localRecord },
    { now, config: chainConfig, marketAddress, market },
  );
  if (plan.kind === "refused") {
    if (
      plan.check === "status" &&
      plan.message === "refused: already settled" &&
      localRecord !== null &&
      localRecord.state === "pending" &&
      market !== null &&
      !args.dryRun
    ) {
      writeJsonAtomic(settlementPath, {
        ...localRecord,
        state: "landed",
        dispute_deadline: market.dispute_deadline.toString(),
      });
      out("the local settlement record was pending; it is now marked landed");
    }
    return refuseLine(plan.message);
  }
  const entry = sources.get(plan.sourceId) as SourceEntry;
  const m = market as MarketAccount;

  // 12: evidence (checked before any key is opened)
  const evidence = readEvidence(args.evidence, [...args.oracleKeys, args.feePayer]);
  if (!Array.isArray(evidence)) return refuseLine(evidence.message);

  // 13: keys
  let oracleKeys: Keypair[];
  let feePayer: Keypair;
  try {
    oracleKeys = args.oracleKeys.map((p) => loadKeypairFile(p));
    const [k1, k2] = oracleKeys;
    if (k1 === undefined || k2 === undefined) throw new Error("two oracle keys are needed");
    if (k1.publicKey.equals(k2.publicKey)) throw new Error("the two oracle keys are the same key");
    const onChain = chainConfig.oracle_signers.slice(0, chainConfig.oracle_signer_count);
    for (const k of oracleKeys) {
      const label = k.publicKey.toBase58();
      if (!config.oracleSigners.some((s) => s.equals(k.publicKey)))
        throw new Error(`oracle key ${label} is not in config.oracleSigners`);
      if (!onChain.some((s) => s.equals(k.publicKey)))
        throw new Error(`oracle key ${label} is not an oracle signer in the on-chain Config`);
      assertDistinctFromRoles("oracle", k.publicKey, [
        ["the admin", config.admin],
        ["the powUSD mint authority", config.powusdMintAuthority],
        ["the faucet wallet", config.faucetWallet],
        ["the keeper", config.keeper],
      ]);
    }
    if (chainConfig.threshold !== 2) throw new Error("Config.threshold is not 2");
    feePayer = loadKeypairFile(args.feePayer);
    const isKeeper = config.keeper?.equals(feePayer.publicKey) === true;
    if (!isKeeper && !config.admin.equals(feePayer.publicKey))
      throw new Error("the fee payer is neither config.keeper nor config.admin");
    assertDistinctFromRoles("fee payer", feePayer.publicKey, [
      ["the powUSD mint authority", config.powusdMintAuthority],
      ["the faucet wallet", config.faucetWallet],
      ...config.oracleSigners.map((s, n): [string, PublicKey] => [
        `oracle signer ${(n + 1).toString()}`,
        s,
      ]),
    ]);
  } catch (e) {
    return refuseLine(`refused: ${message(e)}`);
  }
  try {
    if ((await chain.lamports(feePayer.publicKey)) < MIN_FEE_PAYER_LAMPORTS)
      return refuseLine("refused: the fee payer holds less than 0.01 SOL");
  } catch (e) {
    io.stderr(`error: could not read the chain: ${scrub(e)}`);
    return 1;
  }

  // 14: a first report, only to check the market PDA and the field ranges; never shown
  let preview: Uint8Array;
  try {
    preview = settlementReport(plan, config.programId, reportNonce(now, m.last_report_nonce));
  } catch (e) {
    return refuseLine(`refused: ${message(e)}`);
  }

  // 15: the plain summary
  const cm = (mm: number): string => `${Math.floor(mm / 10).toString()}.${(mm % 10).toString()}`;
  out(`market ${plan.marketId.toString()} (${m.resort}) at ${plan.market.toBase58()}`);
  out(
    `source ${entry.id.toString()}: ${entry.name}; rules ${plan.rulesVersion}; settlement ${entry.settlement}`,
  );
  for (const d of plan.days)
    out(`  ${d.day}: typed ${d.typed} = ${d.mm.toString()} mm (source ${d.sourceId.toString()})`);
  out(
    `sum ${plan.valueMm.toString()} mm (${cm(plan.valueMm)} cm) vs threshold ${m.threshold_mm.toString()} mm (${cm(m.threshold_mm)} cm)`,
  );
  out(`outcome: ${plan.outcome}; value_mm: ${plan.valueMm.toString()}`);
  out(
    `observed_until: ${utcStamp(plan.observedUntil)} UTC (${instantToLocal(plan.observedUntil, entry.tz)} ${entry.tz})`,
  );
  out(`raw_data_hash: ${hex(plan.rawDataHash)}`);
  for (const f of evidence)
    out(`evidence ${f.name}: sha256 ${f.sha256} (${f.bytes.toString()} bytes)`);
  out(`oracle signers: ${oracleKeys.map((k) => k.publicKey.toBase58()).join(", ")}`);
  out(`fee payer: ${feePayer.publicKey.toBase58()}`);
  out(
    `the dispute window would end about ${utcStamp(now + m.dispute_window)} UTC (${m.dispute_window.toString()} s after the proposal)`,
  );
  out("instruction list (names and accounts only; signatures are made after the typed yes):");
  const placeholder = new Uint8Array(64);
  const previewIxs = buildProposeIxs(
    { coder, payer: feePayer.publicKey, cuPriceMicroLamports: args.cuPrice },
    {
      market: plan.market,
      report: preview,
      signatures: oracleKeys.map((k) => ({ publicKey: k.publicKey, signature: placeholder })),
    },
  );
  for (const l of describeIxs(coder, previewIxs)) out(l);
  if (args.dryRun) {
    out("dry run: nothing was signed, sent or written");
    return 0;
  }

  // 16: the typed yes
  if (!args.yes) {
    out("Type yes to sign and send, anything else cancels:");
    const answer = await io.prompt.readLine();
    if (answer !== "yes") {
      out("cancelled, nothing sent");
      return 1;
    }
  }

  // 17: re-read the clock and the market; the nonce comes from the fresh values
  let now2: bigint;
  let m2: MarketAccount | null;
  try {
    now2 = await chain.clock();
    m2 = await chain.market(marketAddress);
  } catch (e) {
    io.stderr(`error: could not read the chain: ${scrub(e)}`);
    return 1;
  }
  if (m2 === null || m2.status !== "Trading")
    return refuseLine("refused: the market is no longer Trading; nothing was signed");
  if (m2.last_report_nonce !== m.last_report_nonce)
    return refuseLine("refused: last_report_nonce changed since the summary; nothing was signed");
  if (now2 >= m2.window_end + GRACE_S)
    return refuseLine("refused: past the 72 h limit; only void_market works (the keeper does it)");
  if (plan.observedUntil > now2)
    return refuseLine("refused: the last day has not ended yet; nothing was signed");
  const nonce = reportNonce(now2, m2.last_report_nonce);
  const report = settlementReport(plan, config.programId, nonce);

  // 18: evidence directory and the pending record first, then sign
  const written = (): string => new Date(io.wallNowMs?.() ?? Date.now()).toISOString();
  const rawHex = hex(plan.rawDataHash);
  const evDir = join(args.recordsDir, "evidence", rawHex);
  ensureDir(join(evDir, "files"));
  writeFileAtomic(join(evDir, "series.txt"), plan.seriesText);
  writeFileAtomic(join(evDir, "rules.txt"), plan.rulesText);
  for (const f of evidence) {
    // R5: the bytes that were hashed, never a re-read of the source; an existing copy is re-hashed
    const dest = join(evDir, "files", f.sha256);
    let good = false;
    if (existsSync(dest)) {
      try {
        good = hex(sha256(readFileSync(dest))) === f.sha256;
      } catch {
        good = false;
      }
    }
    if (!good) writeFileAtomic(dest, f.data);
  }
  const files = evidence.map((f) => ({ name: f.name, sha256: f.sha256, bytes: f.bytes }));
  writeJsonAtomic(join(evDir, "manifest.json"), { files });

  const signers = selectSigners(
    chainConfig,
    oracleKeys.map((k) => new LocalKeypairSigner(k)),
  );
  if (signers === null) return refuseLine("refused: the two oracle keys do not make a quorum");
  const record: Record<string, unknown> = {
    kind: "pow.settle-manual/1",
    cluster: config.cluster,
    program_id: config.programId.toBase58(),
    market: plan.market.toBase58(),
    market_id: plan.marketId.toString(),
    state: "pending",
    ...(entry.hand_fallback === true ? { fallback: { reason: args.fallback ?? "" } } : {}),
    rules_version: plan.rulesVersion,
    rules_hash: hex(plan.rulesHash),
    outcome: plan.outcome,
    threshold_mm: m.threshold_mm,
    value_mm: plan.valueMm,
    observed_until: plan.observedUntil.toString(),
    nonce: nonce.toString(),
    days: plan.days.map((d) => ({
      day: d.day,
      typed: d.typed,
      mm: d.mm,
      source_id: d.sourceId,
      ...(d.startMm === undefined ? {} : { start_mm: d.startMm, end_mm: d.endMm }),
    })),
    series_text: plan.seriesText,
    raw_data_hash: rawHex,
    evidence: files,
    signers: signers.map((s) => s.publicKey.toBase58()),
    fee_payer: feePayer.publicKey.toBase58(),
    tx: null,
    dispute_deadline: null,
    written_at: written(),
  };

  const signatures: { publicKey: PublicKey; signature: Uint8Array }[] = [];
  for (const s of signers) {
    const signature = await s.sign(report);
    if (!verifyLocal(report, signature, s.publicKey))
      return refuseLine("refused: a signature did not verify locally; nothing was sent");
    signatures.push({ publicKey: s.publicKey, signature });
  }

  // 19: one transaction [ComputeBudget?] [ed25519] [propose_resolution], paid by the fee payer
  const ixs = buildProposeIxs(
    { coder, payer: feePayer.publicKey, cuPriceMicroLamports: args.cuPrice },
    { market: plan.market, report, signatures },
  );
  const edIx = buildEd25519Instruction(signatures, report);
  const built = ixs.find((ix) => ix.programId.equals(edIx.programId));
  if (built === undefined || !Buffer.from(built.data).equals(Buffer.from(edIx.data)))
    return refuseLine("refused: the ed25519 instruction is not the expected one; nothing was sent");
  let txSignature: string;
  try {
    txSignature = await chain.send(ixs, [feePayer], {
      onSigned: ({ signature, lastValidBlockHeight }) => {
        writeJsonAtomic(settlementPath, {
          ...record,
          tx: signature,
          last_valid_block_height: lastValidBlockHeight.toString(),
        });
      },
    });
  } catch (e) {
    if (e instanceof AdminTxError) {
      io.stderr(`transaction failed: ${e.idlName ?? e.message}`);
      return 1;
    }
    io.stderr(`error: ${scrub(e)}`);
    return 1;
  }

  // 20: read back; the record becomes landed
  let after: MarketAccount | null;
  try {
    after = await chain.market(marketAddress);
  } catch (e) {
    io.stderr(`error: could not read the market back: ${scrub(e)}`);
    return 1;
  }
  const wrong: string[] = [];
  if (after === null || after.status !== "Proposed") wrong.push("status");
  else {
    if (after.report_outcome !== (plan.outcome === "YES" ? "Yes" : "No")) wrong.push("outcome");
    if (after.report_value_mm !== plan.valueMm) wrong.push("value_mm");
    if (after.report_observed_until !== plan.observedUntil) wrong.push("observed_until");
    if (hex(after.report_raw_data_hash) !== rawHex) wrong.push("raw_data_hash");
  }
  if (wrong.length > 0 || after === null) {
    io.stderr(
      `MISMATCH: the market on chain differs from the proposal (${wrong.join(", ")}). Transaction ${txSignature}.`,
    );
    return 1;
  }
  writeJsonAtomic(settlementPath, {
    ...record,
    state: "landed",
    tx: txSignature,
    dispute_deadline: after.dispute_deadline.toString(),
    written_at: written(),
  });
  out(`proposed: transaction ${txSignature}`);
  out(
    `dispute deadline: ${after.dispute_deadline.toString()} (${utcStamp(after.dispute_deadline)} UTC)`,
  );
  return 0;
}

if (import.meta.main) await cliMain(runSettleManual);
