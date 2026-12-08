// `create-market` (docs/oracle.md §18.4, D38): opens one devnet/localnet market, seeded with the
// admin's own test powUSD. Run by the operator only. Order of checks: flags, config, cluster
// guard, sources, then everything else; no key file is opened before the guard passes, the admin
// key is opened only at step 8, and nothing is sent without the typed yes.
import { readdirSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig, type PowConfig } from "../../../services/common/src/config.ts";
import { assertAllowedCluster } from "../../../services/common/src/cluster.ts";
import { createCoder, loadIdl, type PowCoder } from "../../../services/common/src/idl.ts";
import { loadKeypairFile } from "../../../services/common/src/keys.ts";
import { assertDistinctFromRoles } from "../../../services/common/src/roles.ts";
import type { ConfigAccount, MarketAccount } from "../../../services/common/src/types.ts";
import { checkPricingForCreate } from "../../tools/opening-odds/create-check.ts";
import { windowDays } from "../days.ts";
import { loadRegions, type Region } from "../inbox/regions.ts";
import { checkBuildStamp } from "./build-stamp.ts";
import { buildRulesText, rulesHash } from "../rules.ts";
import { loadSources, type SourceEntry } from "../sources.ts";
import {
  checkLimits,
  loadDisplayPoints,
  resortPoint,
  type OpenMarketInfo,
  type Point,
} from "./limits.ts";
import {
  AdminRefusal,
  AdminTxError,
  adminUsdcAta,
  buildCreateMarketIxs,
  buildSeedIxs,
  cliMain,
  findRepoRoot,
  repoRoot,
  createAdminChain,
  describeIxs,
  LocalRecordError,
  readRecordFile,
  formatPowusd,
  instantToLocal,
  localToInstant,
  acquireConfigLock,
  readConfigDisputeWindow,
  lockPathFor,
  marketPda,
  parseCreateArgs,
  priorityIxs,
  refusal,
  rpcHost,
  DISPUTE_RULES,
  rulesInputFor,
  stormRegionCode,
  utcStamp,
  writeJsonAtomic,
  type AdminChain,
  type AdminIo,
  type CreateArgs,
  type Refusal,
} from "./shared.ts";
import type { Keypair, PublicKey } from "./solana.ts";
import {
  describeLabelTx,
  feeLines,
  labelTxIxs,
  labelsFor,
  recordLabel,
  retryCommand,
  sendMarketLabels,
  writeMarketJsons,
} from "./token-labels.ts";

const MAX_WINDOW_S = 604_800n;
/** §20.12a: the guideline for trading time (window_end - now); a warning only. */
const MAX_TRADING_S = 432_000n;
const MIN_ADMIN_LAMPORTS = 100_000_000n;
const MIN_SEED = 1_000n; // MIN_LIQUIDITY: the seed must be larger
const MAX_SEED = 2_000_000_000n;
const U32_MAX = 4_294_967_295;

/** The selection-limit flags of §18.4 (SPEC §6.5), from the parsed arguments. */
export interface SelectionFlags {
  stormId: string;
  ownerException: string | null;
}

/** The ids of the markets that are not Finalized (Created, Trading, Proposed, Disputed), ascending. */
export function openMarketIds(markets: { account: MarketAccount }[]): bigint[] {
  return markets
    .filter((m) => m.account.status !== "Finalized")
    .map((m) => m.account.market_id)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * The market ids (as written in the record) of every admin record with this storm id. Only a missing
 * `markets/` folder means "no records"; any other read error, a record whose `inputs` is not an object, or a
 * `storm_id` that exists but is not a string refuses (LocalRecordError). A record with no `storm_id` key at
 * all predates the rule and never matches.
 */
export function recordedStormMarkets(recordsDir: string, stormId: string): string[] {
  const dir = join(recordsDir, "markets");
  let names: string[];
  try {
    names = readdirSync(dir)
      .filter((n) => n.endsWith(".json") && !n.startsWith("."))
      .sort();
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new LocalRecordError(dir);
  }
  const found: string[] = [];
  for (const n of names) {
    const path = join(dir, n);
    const rec = readRecordFile(path);
    if (rec === null) continue;
    const inputs = rec["inputs"];
    if (typeof inputs !== "object" || inputs === null || Array.isArray(inputs))
      throw new LocalRecordError(path);
    if (!Object.hasOwn(inputs, "storm_id")) continue;
    const storm = (inputs as { storm_id?: unknown }).storm_id;
    if (typeof storm !== "string") throw new LocalRecordError(path);
    if (storm === stormId) {
      const id = rec["market_id"];
      found.push(typeof id === "string" ? id : n.replace(/\.json$/, ""));
    }
  }
  return found;
}

export interface CreateInputs {
  args: CreateArgs;
  config: PowConfig;
  coder: PowCoder;
  sources: Map<number, SourceEntry>;
  regions: Region[];
  adminPubkey: PublicKey;
}
export interface CreateChainState {
  programExecutable: boolean;
  now: bigint;
  config: ConfigAccount;
  markets: { address: PublicKey; account: MarketAccount }[];
  adminPowusd: bigint | null;
  adminLamports: bigint;
}
export interface CreatePlan {
  kind: "plan";
  action: "create" | "resume-seed";
  marketId: bigint;
  market: PublicKey;
  windowStart: bigint;
  windowEnd: bigint;
  days: { date: string; start: bigint; end: bigint }[];
  settlement: "manual" | "auto";
  rulesVersion: "v2" | "v3" | "v4";
  rulesText: string;
  rulesHash: Uint8Array;
  warnings: string[];
  /** The dispute terms the rules text states: the market's own on a resume, else Config's. */
  disputeWindow: bigint;
  disputeBond: bigint;
}

const hex = (b: Uint8Array): string => Buffer.from(b).toString("hex");
const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

const durationProblem = (s: bigint): string =>
  `market would trade for more than 5 days (window_end - now = ${s.toString()} s > 432000)`;

/** Steps 4-7 of §18.4: the source, the region season, the window and the parameters. */
export function checkCreateInputs(
  i: Omit<CreateInputs, "adminPubkey" | "coder">,
): { kind: "ok"; windowStart: bigint; windowEnd: bigint; warnings: string[] } | Refusal {
  const a = i.args;
  // 4: the source entry
  const entry = i.sources.get(a.source);
  if (entry === undefined)
    return refusal("source", `source ${a.source.toString()} is not in sources.yaml`);
  if (entry.status !== "enabled")
    return refusal("source", `source ${a.source.toString()} is ${entry.status}, not enabled`);
  if (a.backup !== null && entry.metric === "DEPTH_GAIN")
    return refusal(
      "source",
      "--backup is not allowed for a DEPTH_GAIN source (rules v4 has no backup yet)",
    );
  if (a.backup !== null && (entry.backup_id === undefined || entry.backup_id !== a.backup))
    return refusal(
      "source",
      `--backup ${a.backup.toString()} is not the backup_id of source ${a.source.toString()}`,
    );

  // the local times must convert in the entry's tz (a gap or fold is a window problem)
  let ws: bigint;
  let we: bigint;
  try {
    ws = localToInstant(a.windowStart, entry.tz);
    we = localToInstant(a.windowEnd, entry.tz);
  } catch (e) {
    return refusal("window", `${message(e)} (time zone ${entry.tz})`);
  }

  // 4b (§20.12): a placement waiver on the entry needs the owner's --waiver-ok with its exact reason
  if (entry.placement_waiver !== undefined && a.waiverOk !== entry.placement_waiver.reason)
    return refusal(
      "source",
      `source ${a.source.toString()} carries an owner placement waiver (rules ${entry.placement_waiver.rules.join(", ")}: ${JSON.stringify(entry.placement_waiver.reason)}); pass --waiver-ok "<that reason>" after the owner's yes`,
    );

  // 4c (§20.12, re-check ruling): a backup source never carries a placement waiver (it could settle unconfirmed)
  if (a.backup !== null && i.sources.get(a.backup)?.placement_waiver !== undefined)
    return refusal(
      "source",
      `--backup ${a.backup.toString()} carries a placement waiver; a backup source may not be waived`,
    );

  // 5 (§20.12, was D31): an out-of-season window is a warning; an unknown region is an open label
  const seasonWarnings: string[] = [];
  const region = i.regions.find((r) => r.name === entry.region);
  if (region?.season !== undefined) {
    const md = new Date(Number(ws) * 1000).toISOString().slice(5, 10);
    const { from, to } = region.season;
    const inSeason = from <= to ? md >= from && md <= to : md >= from || md <= to;
    if (!inSeason)
      seasonWarnings.push(
        `warning: region ${region.name} is outside its usual season (${from}–${to})`,
      );
  }

  // 6: the window
  if (ws >= we) return refusal("window", "window_start must be before window_end");
  if (we - ws > MAX_WINDOW_S)
    return refusal("window", "the window is longer than 7 days (604800 s)");
  let days: ReturnType<typeof windowDays>;
  try {
    days = windowDays(entry.day, ws, we);
  } catch (e) {
    return refusal("window", message(e));
  }
  if (days === null)
    return refusal(
      "window",
      `the window does not start and end on measuring-day boundaries of source ${a.source.toString()}`,
    );

  // 7: threshold, opening price, resort name, seed
  if (!Number.isInteger(a.thresholdMm) || a.thresholdMm < 1 || a.thresholdMm > U32_MAX)
    return refusal("params", "threshold_mm must be 1..4294967295");
  if (a.openingPBps < 3_000 || a.openingPBps > 7_000)
    return refusal("params", "opening price must be 3000..7000 basis points (30-70 %)");
  const bytes = Buffer.byteLength(a.resort, "utf8");
  if (bytes < 1 || bytes > 32 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(a.resort))
    return refusal(
      "params",
      "--resort must be 1-32 UTF-8 bytes without control or format characters",
    );
  if (a.seed <= MIN_SEED || a.seed > MAX_SEED)
    return refusal("params", "--seed must be more than 1000 and at most 2000000000 base units");
  return { kind: "ok", windowStart: ws, windowEnd: we, warnings: seasonWarnings };
}

/**
 * Whether `acc` is this very creation (a resume): every parameter the market stores equals the
 * inputs and its rules hash is the one these inputs give with the market's own dispute terms.
 */
function isSameCreation(
  a: CreateArgs,
  entry: SourceEntry,
  backup: SourceEntry | null,
  ws: bigint,
  we: bigint,
  acc: MarketAccount,
): boolean {
  if (a.marketId !== "next" && a.marketId !== acc.market_id) return false;
  if (
    acc.source_id !== a.source ||
    acc.resort !== a.resort ||
    acc.window_start !== ws ||
    acc.window_end !== we ||
    acc.threshold_mm !== a.thresholdMm ||
    acc.opening_p_bps !== a.openingPBps ||
    acc.low_confidence !== a.lowConfidence
  )
    return false;
  // either `disputes` line (v0.13): a market created before it carries the older one
  return DISPUTE_RULES.some((disputeRule) => {
    try {
      const text = buildRulesText(
        rulesInputFor({
          marketId: acc.market_id,
          entry,
          backup,
          thresholdMm: a.thresholdMm,
          windowStart: ws,
          windowEnd: we,
          disputeWindow: acc.dispute_window,
          disputeBond: acc.dispute_bond,
          disputeRule,
        }),
      );
      return hex(rulesHash(text)) === hex(acc.rules_hash);
    } catch {
      return false;
    }
  });
}

/** The market in `markets` that is this very creation (same source, overlapping window, same parameters). */
function sameCreationIn(
  markets: readonly { address: PublicKey; account: MarketAccount }[],
  a: CreateArgs,
  entry: SourceEntry,
  backup: SourceEntry | null,
  ws: bigint,
  we: bigint,
): { address: PublicKey; account: MarketAccount } | null {
  for (const m of markets) {
    if (m.account.source_id !== a.source) continue;
    if (!(m.account.window_start < we && ws < m.account.window_end)) continue;
    if (isSameCreation(a, entry, backup, ws, we, m.account)) return m;
  }
  return null;
}

/** The market on chain that is this same creation, if any (resume or already done). */
export function findSameCreation(
  i: CreateInputs,
  c: Pick<CreateChainState, "markets">,
): { address: PublicKey; account: MarketAccount } | null {
  const first = checkCreateInputs(i);
  if (first.kind === "refused") return null;
  const entry = i.sources.get(i.args.source);
  if (entry === undefined) return null;
  const backup = i.args.backup === null ? null : (i.sources.get(i.args.backup) ?? null);
  return sameCreationIn(c.markets, i.args, entry, backup, first.windowStart, first.windowEnd);
}

/** Steps 4-13 of §18.4: pure, on values already read. The first failing step wins. */
export function planCreateMarket(i: CreateInputs, c: CreateChainState): CreatePlan | Refusal {
  const first = checkCreateInputs(i);
  if (first.kind === "refused") return first;
  const a = i.args;
  const { windowStart: ws, windowEnd: we } = first;
  const entry = i.sources.get(a.source);
  if (entry === undefined) return refusal("source", "source vanished");
  const backup = a.backup === null ? null : (i.sources.get(a.backup) ?? null);

  // 8: the admin key
  if (!i.adminPubkey.equals(i.config.admin))
    return refusal("admin-key", "the admin key is not config.admin");
  // 9: the program
  if (!c.programExecutable) return refusal("program", "the program account is not executable");
  // 10: chain state
  if (!c.config.admin.equals(i.adminPubkey))
    return refusal("chain", "Config.admin is not the admin key");
  if (c.config.paused) return refusal("chain", "the program is paused");
  if (!c.config.usdc_mint.equals(i.config.powusdMint))
    return refusal("chain", "Config.usdc_mint is not config.powusdMint");
  if (ws <= c.now) return refusal("chain", "window_start is not in the future");
  const warnings: string[] = [...first.warnings];
  // §20.12a: 5 days of trading is a guideline only: a warning, never a refusal; a resume is not re-checked
  if (we - c.now > MAX_TRADING_S && sameCreationIn(c.markets, a, entry, backup, ws, we) === null)
    warnings.push(`warning: ${durationProblem(we - c.now)}; guideline only`);

  // §20.15a: a NEW market's on-chain resort is the resort's name only (a resume of an existing market is not re-checked)
  if (sameCreationIn(c.markets, a, entry, backup, ws, we) === null) {
    // whole tokens: NFKC, lower case, every run of non-letters/digits is one space (so "ZER" is not in "Zermatt")
    const fold = (t: string): string =>
      ` ${t
        .normalize("NFKC")
        .toLowerCase()
        .replace(/[^\p{L}\p{N}]+/gu, " ")
        .trim()} `;
    const given = fold(a.resort);
    const resortFold = fold(entry.resort);
    const station = entry.station;
    // the station id always counts; the station name only when it is not itself part of the resort's name
    const leaks = (t: string, ownName: boolean): boolean => {
      const f = fold(t);
      return f.trim() !== "" && given.includes(f) && !(ownName && resortFold.includes(f));
    };
    if (station !== undefined && (leaks(station.station_id, false) || leaks(station.name, true)))
      return refusal(
        "params",
        "--resort must be the resort's name only; the station stays in the rules text",
      );
    if (!entry.resort.startsWith(a.resort))
      warnings.push(
        `warning: --resort ${JSON.stringify(a.resort)} is not a prefix of the source's resort ${JSON.stringify(entry.resort)}`,
      );
  }

  // 11: market id and idempotency
  const sameCreation = (m: { account: MarketAccount }): boolean =>
    isSameCreation(a, entry, backup, ws, we, m.account);
  let resume: { address: PublicKey; account: MarketAccount } | null = null;
  for (const m of c.markets) {
    if (m.account.source_id !== a.source) continue;
    if (!(m.account.window_start < we && ws < m.account.window_end)) continue;
    if (!sameCreation(m))
      return refusal(
        "market-id",
        `market ${m.address.toBase58()} (id ${m.account.market_id.toString()}) of source ${a.source.toString()} already covers part of this window`,
      );
    resume = m;
  }
  if (resume !== null && resume.account.status !== "Created")
    return refusal(
      "market-id",
      `already done (market ${resume.address.toBase58()}, status ${resume.account.status})`,
    );
  let marketId: bigint;
  let market: PublicKey;
  if (resume !== null) {
    marketId = resume.account.market_id;
    market = resume.address;
  } else {
    marketId = c.config.next_market_id;
    if (a.marketId !== "next" && a.marketId !== marketId)
      return refusal(
        "market-id",
        `--market-id ${a.marketId.toString()} is not Config.next_market_id (${marketId.toString()})`,
      );
    market = marketPda(i.coder.programId, marketId);
  }

  // 12: the rules text, with the values the market copied from Config (its own on a resume)
  const disputeWindow = resume?.account.dispute_window ?? c.config.dispute_window;
  const disputeBond = resume?.account.dispute_bond ?? c.config.dispute_bond;
  let rulesText: string;
  try {
    // a new market states the v0.13 `disputes` line; a resume keeps the line its own rules_hash carries
    const texts = (resume === null ? (["stands"] as const) : DISPUTE_RULES).map((disputeRule) =>
      buildRulesText(
        rulesInputFor({
          marketId,
          entry,
          backup,
          thresholdMm: a.thresholdMm,
          windowStart: ws,
          windowEnd: we,
          disputeWindow,
          disputeBond,
          disputeRule,
        }),
      ),
    );
    const own =
      resume === null
        ? undefined
        : texts.find((t) => hex(rulesHash(t)) === hex(resume.account.rules_hash));
    const first = texts[0];
    if (first === undefined) throw new Error("no rules text");
    rulesText = own ?? first;
  } catch (e) {
    return refusal("rules", `rules: ${message(e)}`);
  }

  // 13: funds
  if (c.adminPowusd === null || c.adminPowusd < a.seed)
    return refusal(
      "funds",
      `the admin holds ${formatPowusd(c.adminPowusd ?? 0n)} powUSD, needs ${formatPowusd(a.seed)}; mint first (runbook step 3)`,
    );
  if (c.adminLamports < MIN_ADMIN_LAMPORTS)
    return refusal("funds", "the admin holds less than 0.1 SOL");

  let days: ReturnType<typeof windowDays>;
  try {
    days = windowDays(entry.day, ws, we);
  } catch {
    days = null;
  }
  return {
    kind: "plan",
    action: resume === null ? "create" : "resume-seed",
    marketId,
    market,
    windowStart: ws,
    windowEnd: we,
    days: days ?? [],
    settlement: entry.settlement,
    rulesVersion: entry.metric === "DEPTH_GAIN" ? "v4" : backup === null ? "v2" : "v3",
    rulesText,
    rulesHash: rulesHash(rulesText),
    warnings,
    disputeWindow,
    disputeBond,
  };
}

function summaryLines(
  i: CreateInputs,
  entry: SourceEntry,
  backup: SourceEntry | null,
  p: CreatePlan,
  c: CreateChainState,
): string[] {
  const a = i.args;
  const cm = `${Math.floor(a.thresholdMm / 10).toString()}.${(a.thresholdMm % 10).toString()}`;
  return [
    `action: ${p.action === "create" ? "create the market, then seed it" : "resume: seed only (the market already exists)"}`,
    `resort (display name on chain): ${a.resort}`,
    `source ${entry.id.toString()}: ${entry.name} (${entry.url}); settlement: ${entry.settlement}`,
    `backup: ${backup === null ? `none (rules ${entry.metric === "DEPTH_GAIN" ? "v4" : "v2"})` : `${backup.name} (source ${backup.id.toString()}; rules v3)`}`,
    ...(entry.metric === "DEPTH_GAIN" ? ["metric: daily depth rise (v4)"] : []),
    `window local (${entry.tz}): ${instantToLocal(p.windowStart, entry.tz)} to ${instantToLocal(p.windowEnd, entry.tz)}`,
    `window UTC: ${utcStamp(p.windowStart)} to ${utcStamp(p.windowEnd)}; measuring days: ${p.days.length.toString()}`,
    `threshold: ${cm} cm (${a.thresholdMm.toString()} mm)`,
    `opening price: ${(a.openingPBps / 100).toString()} % YES; low confidence: ${a.lowConfidence ? "yes" : "no"}`,
    `seed: ${formatPowusd(a.seed)} powUSD (admin holds ${formatPowusd(c.adminPowusd ?? 0n)})`,
    `market id: ${p.marketId.toString()}; market address: ${p.market.toBase58()}`,
    `dispute window: ${p.disputeWindow.toString()} s; dispute bond: ${p.disputeBond.toString()} base units`,
    ...(entry.placement_waiver === undefined
      ? []
      : [
          `placement_waiver: by ${entry.placement_waiver.by} on ${entry.placement_waiver.date}: ${JSON.stringify(entry.placement_waiver.reason)}`,
        ]),
  ];
}

/**
 * The one factor table a pricing may be checked against (docs/pricing.md A16.3, A17.1, A23.1): the source
 * tree's own, `<repo root>/oracle/tools/opening-odds/data/factors.json`, the same path from oracle/src and from
 * oracle/dist (nothing is copied into dist); never a flag, an environment variable or the working directory.
 */
export const PRICING_TABLE = join(
  repoRoot(),
  "oracle",
  "tools",
  "opening-odds",
  "data",
  "factors.json",
);

interface CreateRecord {
  kind: "pow.create-market/1";
  cluster: string;
  program_id: string;
  market: string;
  market_id: string;
  state: "created" | "seeded";
  inputs: Record<string, unknown>;
  config: Record<string, unknown>;
  rules_version: "v2" | "v3" | "v4";
  rules_text: string;
  rules_hash: string;
  txs: { create_market: string | null; seed_liquidity: string | null };
  /** SPEC §7.6: the follow-up token-label transaction; its failure never undoes the market. */
  token_labels?: Record<string, unknown>;
  owner_exception?: { reason: string; overrode: string[] };
  /** §20.12: the owner's --waiver-ok, recorded with the creation. */
  waiver_ok?: { reason: string; rules: string[] };
  /** §18.4 --pricing: the block checkPricingForCreate returned, stored verbatim. */
  pricing?: Record<string, unknown>;
  written_at: string;
}

/** The market's own dispute terms against the values its rules text was built with (names that differ). */
function termsMismatch(
  m: MarketAccount,
  p: { disputeWindow: bigint; disputeBond: bigint },
): string[] {
  const bad: string[] = [];
  if (m.dispute_window !== p.disputeWindow) bad.push("dispute_window");
  if (m.dispute_bond !== p.disputeBond) bad.push("dispute_bond");
  return bad;
}

/**
 * docs/pricing.md A23.4. Null when this file is under <repo root>/oracle/src/ (no check) or when the stamp of
 * the build it runs from (three levels above its oracle/src/admin/ directory: oracle/dist, or a copy of it)
 * is fresh; otherwise the reason the build is stale.
 */
function builtStaleReason(): string | null {
  const here = dirname(fileURLToPath(import.meta.url));
  const root = findRepoRoot(here);
  if (here.startsWith(join(root, "oracle", "src") + sep)) return null;
  const buildDir = resolve(here, "..", "..", "..");
  const c = checkBuildStamp(root, buildDir, { mustList: ["oracle/src/admin/create-market.ts"] });
  return c.ok ? null : c.reason;
}

/** Runs the tool; resolves to the exit code (0 done or dry run, 1 cancelled or failed, 2 refused). */
export async function runCreateMarket(io: AdminIo): Promise<0 | 1 | 2> {
  // docs/pricing.md A23.4: the first thing: a built create-market checks its build is not older than its sources.
  const stale = builtStaleReason();
  if (stale !== null) {
    io.stderr(`refused: oracle/dist is out of date (${stale}); run: cd oracle && npm run build`);
    return 2;
  }
  // SPEC §7.7 race: a real run holds the lock it shares with set-dispute-window from after the
  // cluster guard to the end (a dry run sends nothing and takes none).
  const held: { release: (() => void) | null } = { release: null };
  try {
    return await runCreateMarketLocked(io, held);
  } finally {
    held.release?.();
  }
}

async function runCreateMarketLocked(
  io: AdminIo,
  held: { release: (() => void) | null },
): Promise<0 | 1 | 2> {
  const out = (l: string): void => {
    io.stdout(l);
  };
  const refuseLine = (m: string): 2 => {
    io.stderr(m);
    return 2;
  };
  let args: CreateArgs;
  let selection: SelectionFlags;
  try {
    args = parseCreateArgs(io.argv, io.prompt);
    selection = { stormId: args.stormId ?? "", ownerException: args.ownerException ?? null };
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

  // the lock shared with set-dispute-window (a dry run sends nothing: no lock)
  if (!args.dryRun) {
    const lock = acquireConfigLock(config.programId, "create-market", io.lockDir);
    if ("refused" in lock) return refuseLine(`refused: ${lock.refused}`);
    held.release = () => {
      lock.release();
    };
  }

  // 3: sources, lock, regions
  let sources: Map<number, SourceEntry>;
  let regions: Region[];
  try {
    sources = loadSources(args.sources, lockPathFor(args.sources));
    regions = loadRegions(args.regions);
  } catch (e) {
    return refuseLine(`refused: ${message(e)}`);
  }
  // display points feed only the §18.4 limits, which a resume skips: a load error refuses a new creation only
  let display = new Map<number, Point>();
  let displayError: string | null = null;
  try {
    display = loadDisplayPoints(args.display ?? "oracle/display.yaml", new Set(sources.keys()));
  } catch (e) {
    displayError = `refused: ${message(e)}`;
  }

  // 4-7: pure checks, before any key is opened
  const early = checkCreateInputs({ args, config, sources, regions });
  if (early.kind === "refused") return refuseLine(early.message);

  // 8: the admin key
  let admin: Keypair;
  try {
    admin = loadKeypairFile(args.adminKey);
    assertDistinctFromRoles("admin", admin.publicKey, [
      ["the powUSD mint authority", config.powusdMintAuthority],
      ["the faucet wallet", config.faucetWallet],
      ["the keeper", config.keeper],
      ...config.oracleSigners.map((k, n): [string, PublicKey] => [
        `oracle signer ${(n + 1).toString()}`,
        k,
      ]),
    ]);
  } catch (e) {
    return refuseLine(`refused: ${message(e)}`);
  }
  if (!admin.publicKey.equals(config.admin))
    return refuseLine("refused: the admin key is not config.admin");

  // 9: IDL and program; then the chain reads
  let coder: PowCoder;
  try {
    coder = createCoder(loadIdl(args.idl, config.programId));
  } catch (e) {
    return refuseLine(`refused: ${message(e)}`);
  }
  const chain: AdminChain = (io.chain ?? createAdminChain)(rpcUrl, coder);
  let state: CreateChainState;
  try {
    const executable = await chain.programExecutable();
    if (!executable) return refuseLine("refused: the program account is not executable");
    const now = await chain.clock();
    const cfg = await chain.config();
    let markets: Awaited<ReturnType<AdminChain["markets"]>>;
    try {
      markets = await chain.markets();
    } catch (e) {
      // an unreadable Market account makes the open count unreliable: refuse, do not guess
      if (/^undecodable Market account/.test(message(e)))
        return refuseLine(`refused: ${message(e)}; the open-market count cannot be trusted`);
      throw e;
    }
    const adminPowusd = await chain.tokenBalance(adminUsdcAta(admin.publicKey, config.powusdMint));
    const adminLamports = await chain.lamports(admin.publicKey);
    state = {
      programExecutable: executable,
      now,
      config: cfg,
      markets,
      adminPowusd,
      adminLamports,
    };
  } catch (e) {
    io.stderr(`error: could not read the chain: ${message(e).split(rpcUrl).join("the RPC")}`);
    return 1;
  }

  const planInputs: CreateInputs = {
    args,
    config,
    coder,
    sources,
    regions,
    adminPubkey: admin.publicKey,
  };
  const recordFor = (id: bigint): string =>
    join(args.recordsDir, "markets", `${id.toString()}.json`);
  // R9/R10: an existing local record is read first (unreadable refuses); on a resume or "already
  // done" it is refreshed from the chain (never in a dry run).
  let previous: Partial<CreateRecord> | null = null;
  const same = findSameCreation(planInputs, state);
  try {
    if (same !== null) {
      previous = readRecordFile(recordFor(same.account.market_id));
      if (previous !== null && !args.dryRun) {
        previous = {
          ...previous,
          state: same.account.status === "Created" ? "created" : "seeded",
        };
        writeJsonAtomic(recordFor(same.account.market_id), previous);
      }
    }
  } catch (e) {
    if (e instanceof LocalRecordError) return refuseLine(e.message);
    throw e;
  }

  const plan = planCreateMarket(planInputs, state);
  if (plan.kind === "refused") return refuseLine(plan.message);
  const recordPath = recordFor(plan.marketId);

  // the owner's approved dispute window (config file `disputeWindow`) against the chain: a new creation only
  if (plan.action === "create") {
    let approved: bigint | null;
    try {
      approved = readConfigDisputeWindow(args.config);
    } catch (e) {
      return refuseLine(`refused: ${message(e)}`);
    }
    const onChain = state.config.dispute_window;
    const record = `scripts/devnet-set-dispute-window.sh --seconds ${onChain.toString()}`;
    if (approved === null && config.cluster === "devnet")
      return refuseLine(
        `refused: the config file has no "disputeWindow" (the dispute window the owner approved). On chain it is ${onChain.toString()} s. If that is right, record it with: ${record} (it changes nothing on chain when the value is the same), then run this again`,
      );
    if (approved !== null && approved !== onChain) {
      const ok = args.disputeWindowOk ?? null;
      if (ok === null)
        return refuseLine(
          `refused: Config.dispute_window on chain is ${onChain.toString()} s but the config file says disputeWindow ${approved.toString()} s. If ${onChain.toString()} s is what the project wants, add --dispute-window-ok ${onChain.toString()} (or record it with ${record}); otherwise find out who changed it`,
        );
      if (ok !== onChain)
        return refuseLine(
          `refused: --dispute-window-ok ${ok.toString()} is not the on-chain Config.dispute_window (${onChain.toString()} s)`,
        );
      out(
        `note: Config.dispute_window is ${onChain.toString()} s, the config file says ${approved.toString()} s; continuing because of --dispute-window-ok ${ok.toString()}`,
      );
    }
  }

  // selection limits (§18.4, SPEC §6.5): a new creation only; a resume skips them
  const entryForStorm = sources.get(args.source) as SourceEntry;
  // §20.15: no hybrid (hand_fallback) markets on mainnet; a resume of an existing market is not re-checked
  if (
    plan.action === "create" &&
    entryForStorm.hand_fallback === true &&
    !["devnet", "localnet"].includes(config.cluster)
  )
    return refuseLine(
      `refused: source ${args.source.toString()} has hand_fallback; hybrid sources are for devnet or localnet only, not mainnet-beta (§20.15)`,
    );
  const stormRegion = regions.find((r) => r.name === entryForStorm.region);
  const stormCode = stormRegionCode(selection.stormId);
  if (stormRegion !== undefined && stormCode !== stormRegion.code)
    plan.warnings.push(
      `warning: storm_id code ${stormCode ?? "?"} differs from region ${stormRegion.name} code ${stormRegion.code}`,
    );
  // a resume does not count its own market among the open ones
  const openIds = openMarketIds(state.markets).filter(
    (id) => plan.action !== "resume-seed" || id !== plan.marketId,
  );
  // §18.4 --pricing: a given pricing must pass checkPricingForCreate (never overridable); a resume skips it
  let pricingBlock: Record<string, unknown> | null = null;
  let pricingLine: string | null = null;
  if (plan.action === "create" && args.pricing !== null && args.pricing !== undefined) {
    const pc = await checkPricingForCreate(
      {
        pricingPath: args.pricing,
        recordsDir: args.recordsDir,
        sourcesPath: args.sources,
        tablePaths: [PRICING_TABLE],
      },
      {
        sourceId: args.source,
        windowStart: Number(plan.windowStart),
        windowEnd: Number(plan.windowEnd),
        thresholdMm: args.thresholdMm,
        openingPBps: args.openingPBps,
        nowMs: Number(state.now) * 1000,
      },
    );
    if (!pc.ok) return refuseLine(`refused: pricing: ${pc.reason}`);
    pricingBlock = pc.block;
    const b = pc.block;
    // the check required line_mm = --threshold-mm and opening_p_bps = --opening-p-bps
    pricingLine =
      `pricing: OPEN at ${(args.thresholdMm / 10).toFixed(1)} cm, opening ${(args.openingPBps / 100).toString()} % ` +
      `(file ${String(b["pricing_file"])}, run ${String(b["run_utc"])}, sha256 ${pc.pricingSha256.slice(0, 12)})`;
  } else if (plan.action === "resume-seed" && args.pricing !== null && args.pricing !== undefined)
    pricingLine = "pricing: resume, --pricing ignored (the record keeps its pricing)";
  const overrode: string[] = [];
  let nearestLine = "nearest open market: (resume: limits not re-checked)";
  let withinLine = "open markets within 150 km: (resume: limits not re-checked)";
  let stormLine = "open markets for this storm: (resume: limits not re-checked)";
  if (plan.action === "create") {
    // every check runs on a new creation only; fail closed on bad data
    if (displayError !== null) return refuseLine(displayError);
    let stormIds: string[];
    try {
      stormIds = recordedStormMarkets(args.recordsDir, selection.stormId);
    } catch (e) {
      if (e instanceof LocalRecordError) return refuseLine(e.message);
      throw e;
    }
    const pointOf = (id: number): ReturnType<typeof resortPoint> =>
      resortPoint(sources.get(id), display.get(id));
    const fresh = pointOf(args.source);
    if (fresh === null)
      return refuseLine(
        `refused: source ${args.source.toString()} has no resort point (resort_lat/resort_lon in sources.yaml or lat/lon in display.yaml)`,
      );
    const open: OpenMarketInfo[] = [];
    for (const m of state.markets) {
      if (m.account.status === "Finalized") continue;
      const src = sources.get(m.account.source_id);
      if (src === undefined)
        return refuseLine(
          `refused: open market ${m.account.market_id.toString()} settles on source ${m.account.source_id.toString()}, which is not in sources.yaml; the limits cannot be trusted`,
        );
      const pt = pointOf(m.account.source_id);
      if (pt === null)
        return refuseLine(
          `refused: open market ${m.account.market_id.toString()} (source ${m.account.source_id.toString()}) has no resort point; the limits cannot be trusted`,
        );
      open.push({
        id: m.account.market_id,
        resort: m.account.resort,
        sourceId: m.account.source_id,
        stationId: src.station?.station_id ?? null,
        point: pt,
        sameStorm: stormIds.includes(m.account.market_id.toString()),
        trading: m.account.status === "Trading" && state.now < m.account.window_end,
      });
    }
    open.sort((x, y) => (x.id < y.id ? -1 : x.id > y.id ? 1 : 0));
    const res = checkLimits(
      {
        stormId: selection.stormId,
        sourceId: args.source,
        stationId: entryForStorm.station?.station_id ?? null,
        point: fresh,
      },
      open,
    );
    withinLine = `open markets within 150 km: ${res.withinArea.length.toString()}${res.withinArea.length > 0 ? ` (${res.withinArea.map((w) => `${w.id.toString()} ${w.km.toFixed(1)} km`).join(", ")})` : ""}`;
    stormLine = `open markets for this storm: ${res.stormCount.toString()}`;
    nearestLine =
      res.nearest === null
        ? "nearest open market: none"
        : `nearest open market: ${res.nearest.id.toString()} (${res.nearest.resort}) ${res.nearest.km.toFixed(1)} km`;
    const failures: { check: string; message: string }[] = [...res.failures];
    // rule (§20.14, §20.15): a new market must be settleable by the checkers
    if (entryForStorm.settlement !== "auto")
      failures.push({
        check: "manual_source",
        message: `refused: source ${args.source.toString()} is settled by hand only; new markets must be settleable by the checkers`,
      });
    // §18.4 --pricing: a new market opens at the opening-odds tool's line and price (docs/pricing.md A16.2)
    if ((args.pricing === null || args.pricing === undefined) && config.cluster === "localnet")
      plan.warnings.push(
        "warning: no --pricing (localnet only: a throwaway chain is not priced; devnet and mainnet refuse)",
      );
    else if (args.pricing === null || args.pricing === undefined)
      failures.push({
        check: "pricing",
        message:
          "refused: pricing: no --pricing file; a new market opens at the opening-odds tool's line and price (docs/pricing.md A16.2)",
      });
    if (failures.length > 0) {
      if (selection.ownerException === null)
        return refuseLine(
          [
            ...failures.map((f) => f.message),
            'the owner may approve an exception with --owner-exception "<reason>"',
          ].join("\n"),
        );
      for (const f of failures) {
        out(`owner exception: overriding: ${f.message.replace(/^refused: /, "")}`);
        if (!overrode.includes(f.check)) overrode.push(f.check);
      }
    }
  }

  if (same === null) {
    try {
      previous = readRecordFile(recordPath);
    } catch (e) {
      if (e instanceof LocalRecordError) return refuseLine(e.message);
      throw e;
    }
  }

  // a resume keeps what the record says: another --storm-id refuses, an earlier owner_exception stays
  const prevInputs = previous?.inputs;
  if (
    plan.action === "resume-seed" &&
    typeof prevInputs?.storm_id === "string" &&
    prevInputs.storm_id !== selection.stormId
  )
    return refuseLine(
      `refused: --storm-id ${selection.stormId} differs from the storm ${prevInputs.storm_id} of the record of market ${plan.marketId.toString()}`,
    );
  const earlierException = previous?.owner_exception;
  const exception: { reason: string; overrode: string[] } | null =
    plan.action === "resume-seed" && earlierException !== undefined
      ? earlierException
      : selection.ownerException === null
        ? null
        : { reason: selection.ownerException, overrode };

  // 14: print the rules text, its hash and the summary
  const entry = sources.get(args.source) as SourceEntry;
  const backup = args.backup === null ? null : (sources.get(args.backup) ?? null);
  out("--- rules text (its SHA-256 is the rules_hash) ---");
  for (const line of plan.rulesText.trimEnd().split("\n")) out(line);
  out("--- end of rules text ---");
  out(`rules_sha256: ${hex(plan.rulesHash)}`);
  for (const l of summaryLines(
    { args, config, coder, sources, regions, adminPubkey: admin.publicKey },
    entry,
    backup,
    plan,
    state,
  ))
    out(l);
  out(`storm: ${selection.stormId}`);
  out(
    `open markets: ${openIds.length.toString()}${openIds.length > 0 ? ` (ids ${openIds.map((n) => n.toString()).join(", ")})` : ""}`,
  );
  out(withinLine);
  out(stormLine);
  out(nearestLine);
  if (pricingLine !== null) out(pricingLine);
  if (exception !== null)
    out(
      `owner exception: ${JSON.stringify(exception.reason)}; overrode: ${exception.overrode.length > 0 ? exception.overrode.join(", ") : "nothing"}`,
    );
  for (const w of plan.warnings) out(w);
  const createIxs = buildCreateMarketIxs(coder, {
    admin: admin.publicKey,
    usdcMint: config.powusdMint,
    marketId: plan.marketId,
    resort: args.resort,
    thresholdMm: args.thresholdMm,
    windowStart: plan.windowStart,
    windowEnd: plan.windowEnd,
    sourceId: args.source,
    rulesHash: plan.rulesHash,
    openingPBps: args.openingPBps,
    lowConfidence: args.lowConfidence,
  });
  const seedIxs = buildSeedIxs(coder, {
    admin: admin.publicKey,
    usdcMint: config.powusdMint,
    market: plan.market,
    amount: args.seed,
  });
  out("instructions (names and accounts only):");
  if (plan.action === "create") {
    out(" transaction 1 (create_market), signed by the admin:");
    for (const l of describeIxs(coder, [...priorityIxs(args.cuPrice), ...createIxs])) out(l);
  }
  out(
    ` transaction ${plan.action === "create" ? "2" : "1"} (seed_liquidity), signed by the admin:`,
  );
  for (const l of describeIxs(coder, [...priorityIxs(args.cuPrice), ...seedIxs])) out(l);
  // SPEC §7.6: the label transaction follows the seed (see step 19); shown here with its texts
  const labelPlan =
    args.tokensDir === undefined
      ? null
      : labelsFor(
          coder.programId,
          {
            marketId: plan.marketId,
            resort: args.resort,
            thresholdMm: args.thresholdMm,
            windowStart: plan.windowStart,
            windowEnd: plan.windowEnd,
          },
          entry.tz,
        );
  if (labelPlan === null) {
    out(
      ` transaction ${plan.action === "create" ? "3" : "2"} (labels): skipped, no --tokens-dir (run ${retryCommand([plan.marketId], config.cluster)} afterwards)`,
    );
  } else {
    out(
      ` transaction ${plan.action === "create" ? "3" : "2"} (labels), signed by the admin, sent after the seed:`,
    );
    for (const l of describeLabelTx(
      coder,
      labelTxIxs(coder, {
        admin: admin.publicKey,
        marketId: plan.marketId,
        labels: labelPlan.labels,
        cuPrice: args.cuPrice,
      }),
      labelPlan.labels,
    ))
      out(l);
    for (const l of feeLines(args.cuPrice, 1)) out(`   ${l}`);
  }
  if (args.dryRun) {
    out("dry run: nothing was sent and nothing was written");
    return 0;
  }

  // 15: the typed yes
  if (!args.yes) {
    out("Type yes to send, anything else cancels:");
    const answer = await io.prompt.readLine();
    if (answer !== "yes") {
      out("cancelled, nothing sent");
      return 1;
    }
  }

  const written = (): string => new Date(io.wallNowMs?.() ?? Date.now()).toISOString();
  const record: CreateRecord = {
    kind: "pow.create-market/1",
    cluster: config.cluster,
    program_id: config.programId.toBase58(),
    market: plan.market.toBase58(),
    market_id: plan.marketId.toString(),
    state: "created",
    inputs: {
      source_id: args.source,
      backup_source_id: args.backup,
      resort: args.resort,
      tz: entry.tz,
      window_start_local: args.windowStart,
      window_end_local: args.windowEnd,
      window_start: plan.windowStart.toString(),
      window_end: plan.windowEnd.toString(),
      threshold_mm: args.thresholdMm,
      opening_p_bps: args.openingPBps,
      low_confidence: args.lowConfidence,
      seed: args.seed.toString(),
      storm_id: selection.stormId,
    },
    config: {
      admin: admin.publicKey.toBase58(),
      dispute_window: plan.disputeWindow.toString(),
      dispute_bond: plan.disputeBond.toString(),
    },
    rules_version: plan.rulesVersion,
    rules_text: plan.rulesText,
    rules_hash: hex(plan.rulesHash),
    txs: { create_market: previous?.txs?.create_market ?? null, seed_liquidity: null },
    ...(exception === null ? {} : { owner_exception: exception }),
    ...(entry.placement_waiver === undefined
      ? {}
      : {
          waiver_ok: {
            reason: entry.placement_waiver.reason,
            rules: entry.placement_waiver.rules,
          },
        }),
    ...(pricingBlock !== null
      ? { pricing: pricingBlock }
      : plan.action === "resume-seed" && previous?.pricing !== undefined
        ? { pricing: previous.pricing }
        : {}),
    written_at: written(),
  };

  // SPEC §7.7: the rules text states Config.dispute_window and the market copies it at create_market;
  // if it changed since step 12 the text and the market would disagree (unsignable): refuse.
  if (plan.action === "create") {
    try {
      const latest = (await chain.config()).dispute_window;
      if (latest !== plan.disputeWindow)
        return refuseLine(
          `refused: Config.dispute_window changed from ${plan.disputeWindow.toString()} s to ${latest.toString()} s while this run was open; the rules text no longer matches. Nothing was sent; start again`,
        );
    } catch (e) {
      io.stderr(`error: could not re-read Config: ${message(e).split(rpcUrl).join("the RPC")}`);
      return 1;
    }
  }

  try {
    // 16: create_market (skipped on a resume)
    if (plan.action === "create") {
      const sig = await chain.send([...priorityIxs(args.cuPrice), ...createIxs], [admin]);
      record.txs.create_market = sig;
      writeJsonAtomic(recordPath, record);
      out(`create_market sent: ${sig}`);
      // L1: read the new market back BEFORE seeding; its own window and bond must be the ones the rules
      // text states, else the signers would refuse it for ever. No seed then.
      const created = await chain.market(plan.market);
      const bad =
        created === null ? ["the market account is missing"] : termsMismatch(created, plan);
      if (bad.length > 0) {
        io.stderr(
          `MISMATCH: the market on chain differs from what its rules text states (${bad.join(", ")}). It cannot be settled. Do not announce this market. seed_liquidity was NOT sent`,
        );
        return 1;
      }
    }
    // 17: seed (a resume with no local record first writes the created record)
    if (plan.action === "resume-seed" && previous === null) writeJsonAtomic(recordPath, record);
    const seedSig = await chain.send([...priorityIxs(args.cuPrice), ...seedIxs], [admin]);
    record.txs.seed_liquidity = seedSig;
    record.state = "seeded";
    record.written_at = written();
    writeJsonAtomic(recordPath, record);
    out(`seed_liquidity sent: ${seedSig}`);
  } catch (e) {
    if (e instanceof AdminTxError) {
      io.stderr(`transaction failed: ${e.idlName ?? e.message}`);
      return 1;
    }
    io.stderr(`error: ${message(e).split(rpcUrl).join("the RPC")}`);
    return 1;
  }

  // 18: read the market back and compare with the inputs
  let m: MarketAccount | null;
  try {
    m = await chain.market(plan.market);
  } catch (e) {
    io.stderr(`error: could not read the market back: ${message(e).split(rpcUrl).join("the RPC")}`);
    return 1;
  }
  const wrong: string[] = [];
  if (m === null) wrong.push("the market account is missing");
  else {
    if (m.status !== "Trading") wrong.push(`status ${m.status}`);
    if (hex(m.rules_hash) !== hex(plan.rulesHash)) wrong.push("rules_hash");
    if (m.market_id !== plan.marketId) wrong.push("market_id");
    if (m.resort !== args.resort) wrong.push("resort");
    if (m.threshold_mm !== args.thresholdMm) wrong.push("threshold_mm");
    if (m.window_start !== plan.windowStart || m.window_end !== plan.windowEnd)
      wrong.push("window");
    if (m.source_id !== args.source) wrong.push("source_id");
    if (m.opening_p_bps !== args.openingPBps) wrong.push("opening_p_bps");
    if (m.low_confidence !== args.lowConfidence) wrong.push("low_confidence");
    wrong.push(...termsMismatch(m, plan));
  }
  if (wrong.length > 0) {
    io.stderr(
      `MISMATCH: the market on chain differs from the inputs (${wrong.join(", ")}). Do not announce it.`,
    );
    return 1;
  }
  out(`market ${plan.market.toBase58()} is open (status Trading); record: ${recordPath}`);

  // 19: token labels (SPEC §7.6), a follow-up transaction. They go after the seed, not in the create
  // transaction: that one already carries the three ATA creations and the seeding, so the three label
  // instructions (about 1 kB with their texts) would not fit in one transaction. A failure here
  // leaves the market standing.
  if (labelPlan !== null && args.tokensDir !== undefined) {
    const { labels, market } = labelPlan;
    const r = await sendMarketLabels(coder, chain, admin, plan.marketId, labels, args.cuPrice);
    // the JSON files are written only after the label transaction succeeded
    let filesWritten = false;
    if (r.ok) {
      try {
        for (const path of writeMarketJsons(args.tokensDir, labels, market, entry.tz))
          out(`wrote ${path}`);
        filesWritten = true;
      } catch (e) {
        io.stderr(`could not write the token JSON files: ${message(e)}`);
      }
    }
    record.token_labels = {
      state: r.ok ? "sent" : "failed",
      ...(r.ok ? { tx: r.detail } : { error: r.detail }),
      json_files_written: filesWritten,
      labels: labels.map(recordLabel),
    };
    record.written_at = written();
    writeJsonAtomic(recordPath, record);
    const retry = retryCommand([plan.marketId], config.cluster);
    if (r.ok) out(`token labels sent: ${r.detail}`);
    else {
      io.stderr(`token labels failed (the market itself is open and fine): ${r.detail}`);
      io.stderr(`retry with: ${retry}`);
      return 1;
    }
    if (!filesWritten) {
      io.stderr(`write the JSON files with: ${retry} (add --json-only)`);
      return 1;
    }
  } else {
    out(
      `token labels skipped (no --tokens-dir); to label the tokens run: ${retryCommand([plan.marketId], config.cluster)}`,
    );
  }
  return 0;
}

if (import.meta.main) await cliMain(runCreateMarket);
