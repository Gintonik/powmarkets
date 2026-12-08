// Shared parts of the two manual-settlement admin tools (docs/oracle.md §18.2, D38): flag parsing,
// units and local times, the series text, record writes, the two instruction builders and the chain
// reads. Run only by the operator, only against devnet or localnet. No program change.
import {
  closeSync,
  existsSync,
  fsyncSync,
  linkSync,
  writeFileSync,
  mkdirSync,
  readFileSync,
  openSync,
  renameSync,
  statSync,
  rmSync,
  writeSync,
  constants as fsConstants,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";
import type { PowCoder } from "../../../services/common/src/idl.ts";
import { isPreflightFailure } from "../../../services/common/src/rpc-errors.ts";
import type { ConfigAccount, MarketAccount } from "../../../services/common/src/types.ts";
import { readChainNow } from "../../../services/keeper/src/clock.ts";
import { resolveLocal } from "../days.ts";
import { STORM_ID_RE } from "../inbox/regions.ts";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  ComputeBudgetProgram,
  Connection,
  PublicKey,
  SendTransactionError,
  SystemProgram,
  TOKEN_PROGRAM_ID,
  Transaction,
  TransactionInstruction,
  bn,
  createAssociatedTokenAccountIdempotentInstruction,
  getAssociatedTokenAddressSync,
  type Keypair,
} from "./solana.ts";

export type Unit = "mm" | "cm" | "m" | "in";
export type CreateCheck =
  | "flags"
  | "cluster"
  | "sources"
  | "source"
  | "region"
  | "window"
  | "params"
  | "admin-key"
  | "program"
  | "chain"
  | "market-id"
  | "rules"
  | "funds";
export type SettleCheck =
  | "flags"
  | "cluster"
  | "sources"
  | "program"
  | "market"
  | "status"
  | "deadline"
  | "rules"
  | "auto_source"
  | "days"
  | "outcome"
  | "evidence"
  | "keys"
  | "recheck";

export class AdminRefusal extends Error {
  readonly check: CreateCheck | SettleCheck;
  readonly exitCode = 2 as const;
  constructor(check: CreateCheck | SettleCheck, message: string) {
    super(message.startsWith("refused: ") ? message : `refused: ${message}`);
    this.name = "AdminRefusal";
    this.check = check;
  }
}

export interface Refusal {
  kind: "refused";
  check: CreateCheck | SettleCheck;
  message: string;
}

export function refusal(check: CreateCheck | SettleCheck, message: string): Refusal {
  return { kind: "refused", check, message: `refused: ${message}` };
}

export interface CommonArgs {
  config: string;
  idl: string;
  sources: string;
  recordsDir: string;
  cuPrice: number;
  dryRun: boolean;
  yes: boolean;
}
export interface CreateArgs extends CommonArgs {
  adminKey: string;
  source: number;
  backup: number | null;
  resort: string;
  windowStart: string;
  windowEnd: string;
  thresholdMm: number;
  marketId: bigint | "next";
  openingPBps: number;
  lowConfidence: boolean;
  seed: bigint;
  regions: string;
  /** `--display <path>` (default oracle/display.yaml): fallback resort points for the §18.4 limits. */
  display?: string;
  /** §18.4 selection limits: the storm this market is for (A.3 storm_id), required. */
  stormId?: string;
  /** `--owner-exception "<reason>"`: the project lead approved going past the limits; null when absent. */
  ownerException?: string | null;
  /** `--waiver-ok "<reason>"` (§20.12): must equal the source entry's placement_waiver reason; null when absent. */
  waiverOk?: string | null;
  /** `--pricing <file>` (§18.4, docs/pricing.md A16.3): the opening-odds tool's pricing file; null when absent. */
  pricing?: string | null;
  /**
   * SPEC §7.6: where the three token-label JSON files go (`app/public/brand/tokens`). Absent = the
   * label step after the seed is skipped (the tool then prints the command that does it).
   */
  tokensDir?: string;
  /** `--dispute-window-ok <seconds>`: the owner's explicit OK for a Config.dispute_window that differs from the config file's; null when absent. */
  disputeWindowOk?: bigint | null;
}
export interface SetPriceArgs extends CommonArgs {
  adminKey: string;
  market: bigint;
  yesPct: number;
}
export interface SetDisputeWindowArgs extends CommonArgs {
  adminKey: string;
  /** The new `Config.dispute_window` in seconds, 1..MAX_DISPUTE_WINDOW. */
  seconds: bigint;
}
export interface SetDisputeBondArgs extends CommonArgs {
  adminKey: string;
  /** The new `Config.dispute_bond` in USDC base units (6 decimals), 1..2^64-1. */
  amount: bigint;
}
export interface DayArg {
  date: string;
  typed: string;
  value: string;
  unit: Unit;
  sourceId: number | null;
}
/** `--anchor "YYYY-MM-DD HH:MM"=<value><unit>` of a depth market (docs/oracle.md §20.10 phase 2). */
export interface AnchorArg {
  local: string;
  typed: string;
  value: string;
  unit: Unit;
}
export interface SettleArgs extends CommonArgs {
  market: string;
  days: DayArg[];
  anchors?: AnchorArg[];
  /** `--fallback "<approval>"` (§20.15): required for a hand_fallback source; null when absent. */
  fallback?: string | null;
  evidence: string[];
  oracleKeys: [string, string];
  feePayer: string;
}

// ---------------------------------------------------------------- flags (§18.3)

const U64_MAX = 2n ** 64n - 1n;

interface FlagSpec {
  single: readonly string[];
  multi: readonly string[];
  bare: readonly string[];
}
const COMMON_SINGLE = ["--config", "--idl", "--sources", "--records-dir", "--cu-price"] as const;
const COMMON_BARE = ["--dry-run", "--yes"] as const;
const CREATE_SPEC: FlagSpec = {
  single: [
    ...COMMON_SINGLE,
    "--admin-key",
    "--source",
    "--backup",
    "--resort",
    "--window-start",
    "--window-end",
    "--threshold-mm",
    "--market-id",
    "--opening-p-bps",
    "--low-confidence",
    "--seed",
    "--regions",
    "--display",
    "--storm-id",
    "--owner-exception",
    "--waiver-ok",
    "--tokens-dir",
    "--pricing",
    "--dispute-window-ok",
  ],
  multi: [],
  bare: COMMON_BARE,
};
const SET_PRICE_SPEC: FlagSpec = {
  single: [...COMMON_SINGLE, "--admin-key", "--market", "--yes-pct"],
  multi: [],
  bare: COMMON_BARE,
};
const SET_DISPUTE_WINDOW_SPEC: FlagSpec = {
  single: [...COMMON_SINGLE, "--admin-key", "--seconds"],
  multi: [],
  bare: COMMON_BARE,
};
const SET_DISPUTE_BOND_SPEC: FlagSpec = {
  single: [...COMMON_SINGLE, "--admin-key", "--amount"],
  multi: [],
  bare: COMMON_BARE,
};
const SETTLE_SPEC: FlagSpec = {
  single: [...COMMON_SINGLE, "--market", "--fee-payer", "--fallback"],
  multi: ["--day", "--anchor", "--evidence", "--oracle-key"],
  bare: COMMON_BARE,
};

function flagRefusal(message: string): AdminRefusal {
  return new AdminRefusal("flags", message);
}

function tokenize(argv: readonly string[], spec: FlagSpec): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (let i = 0; i < argv.length; i++) {
    const name = argv[i] ?? "";
    if (!name.startsWith("--")) throw flagRefusal(`unexpected argument ${JSON.stringify(name)}`);
    const isBare = spec.bare.includes(name);
    const isSingle = spec.single.includes(name);
    const isMulti = spec.multi.includes(name);
    if (!isBare && !isSingle && !isMulti) throw flagRefusal(`unknown flag ${name}`);
    if (isBare) {
      if (out.has(name)) throw flagRefusal(`${name} was given twice`);
      out.set(name, [""]);
      continue;
    }
    const value = argv[i + 1];
    if (value === undefined) throw flagRefusal(`${name} needs a value`);
    i += 1;
    const prev = out.get(name);
    if (prev !== undefined) {
      if (isSingle) throw flagRefusal(`${name} was given twice`);
      prev.push(value);
    } else out.set(name, [value]);
  }
  return out;
}

function one(m: Map<string, string[]>, name: string): string {
  const v = m.get(name)?.[0];
  if (v === undefined) throw flagRefusal(`missing required flag ${name}`);
  return v;
}

function uintText(name: string, text: string): bigint {
  if (!/^\d+$/.test(text)) throw flagRefusal(`${name} must be a non-negative whole number`);
  return BigInt(text);
}
function safeInt(name: string, text: string): number {
  const v = uintText(name, text);
  if (v > BigInt(Number.MAX_SAFE_INTEGER)) throw flagRefusal(`${name} is too large`);
  return Number(v);
}
function sourceId(name: string, text: string): number {
  const v = uintText(name, text);
  if (v > 65_535n) throw flagRefusal(`${name} must be a source id (0..65535)`);
  return Number(v);
}

function common(m: Map<string, string[]>, io: { isTTY: boolean }): CommonArgs {
  const cuText = m.get("--cu-price")?.[0];
  let cuPrice = 0;
  if (cuText !== undefined) {
    const v = uintText("--cu-price", cuText);
    if (v > 1_000_000n) throw flagRefusal("--cu-price must be 0..1000000");
    cuPrice = Number(v);
  }
  const dryRun = m.has("--dry-run");
  const yes = m.has("--yes");
  if (dryRun && yes) throw flagRefusal("--yes together with --dry-run is not allowed");
  if (!dryRun && !yes && !io.isTTY)
    throw flagRefusal("no terminal: a send needs the typed yes (or --yes where allowed)");
  return {
    config: one(m, "--config"),
    idl: one(m, "--idl"),
    sources: m.get("--sources")?.[0] ?? "oracle/sources.yaml",
    recordsDir: one(m, "--records-dir"),
    cuPrice,
    dryRun,
    yes,
  };
}

/** `REGIONCODE-YYYYMMDD-short` with a real date (A.3 storm_id); the region code is returned. */
export function stormRegionCode(stormId: string): string | null {
  const m = STORM_ID_RE.exec(stormId);
  if (m === null) return null;
  const y = Number(m[2]);
  const mo = Number(m[3]);
  const d = Number(m[4]);
  return y >= 1970 && realDate(y, mo, d) ? (m[1] ?? null) : null;
}

export function parseCreateArgs(argv: string[], io: { isTTY: boolean }): CreateArgs {
  const m = tokenize(argv, CREATE_SPEC);
  const base = common(m, io);
  const marketText = one(m, "--market-id");
  let marketId: bigint | "next";
  if (marketText === "next") marketId = "next";
  else {
    marketId = uintText("--market-id", marketText);
    if (marketId > U64_MAX) throw flagRefusal("--market-id does not fit in 64 bits");
  }
  const seed = uintText("--seed", one(m, "--seed"));
  if (seed > U64_MAX) throw flagRefusal("--seed does not fit in 64 bits");
  const low = one(m, "--low-confidence");
  if (low !== "true" && low !== "false")
    throw flagRefusal("--low-confidence must be true or false");
  const backupText = m.get("--backup")?.[0];
  const stormId = one(m, "--storm-id");
  if (stormRegionCode(stormId) === null)
    throw flagRefusal(
      "--storm-id is not REGIONCODE-YYYYMMDD-short (A.3 storm_id) with a real date",
    );
  const reasonFlag = (name: string): string | null => {
    const v = m.get(name)?.[0] ?? null;
    if (
      v !== null &&
      (v.trim() === "" || Array.from(v).length > 200 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(v))
    )
      throw flagRefusal(
        `${name} must be 1-200 characters (not blank) with no control or format characters`,
      );
    return v;
  };
  const exception = reasonFlag("--owner-exception");
  const waiverOk = reasonFlag("--waiver-ok");
  const pricing = m.get("--pricing")?.[0] ?? null;
  if (pricing !== null && pricing.trim() === "") throw flagRefusal("--pricing must be a path");
  const dwOkText = m.get("--dispute-window-ok")?.[0];
  const disputeWindowOk = dwOkText === undefined ? null : uintText("--dispute-window-ok", dwOkText);
  if (disputeWindowOk !== null && (disputeWindowOk < 1n || disputeWindowOk > 604_800n))
    throw flagRefusal("--dispute-window-ok must be a whole number 1..604800");
  return {
    ...base,
    disputeWindowOk,
    stormId,
    ownerException: exception,
    waiverOk,
    pricing,
    adminKey: one(m, "--admin-key"),
    source: sourceId("--source", one(m, "--source")),
    backup: backupText === undefined ? null : sourceId("--backup", backupText),
    resort: one(m, "--resort"),
    windowStart: one(m, "--window-start"),
    windowEnd: one(m, "--window-end"),
    thresholdMm: safeInt("--threshold-mm", one(m, "--threshold-mm")),
    marketId,
    openingPBps: safeInt("--opening-p-bps", one(m, "--opening-p-bps")),
    lowConfidence: low === "true",
    seed,
    regions: m.get("--regions")?.[0] ?? "config/regions.yaml",
    ...(m.has("--tokens-dir") ? { tokensDir: one(m, "--tokens-dir") } : {}),
    display: m.get("--display")?.[0] ?? "oracle/display.yaml",
  };
}

/** `set-opening-price` flags (§18.8a): --market <id> --yes-pct <1..99> --admin-key <path>. */
export function parseSetPriceArgs(argv: string[], io: { isTTY: boolean }): SetPriceArgs {
  const m = tokenize(argv, SET_PRICE_SPEC);
  const base = common(m, io);
  const market = uintText("--market", one(m, "--market"));
  if (market > U64_MAX) throw flagRefusal("--market does not fit in 64 bits");
  const pctText = one(m, "--yes-pct");
  if (!/^\d{1,2}$/.test(pctText)) throw flagRefusal("--yes-pct must be a whole number 1..99");
  const yesPct = Number(pctText);
  if (yesPct < 1 || yesPct > 99) throw flagRefusal("--yes-pct must be a whole number 1..99");
  return { ...base, adminKey: one(m, "--admin-key"), market, yesPct };
}

/** SPEC §7.1 `MAX_DISPUTE_WINDOW`: 7 days in seconds. */
export const MAX_DISPUTE_WINDOW = 604_800n;

/** `set-dispute-window` flags (SPEC §7.7): --seconds <1..604800> --admin-key <path>. */
export function parseSetDisputeWindowArgs(
  argv: string[],
  io: { isTTY: boolean },
): SetDisputeWindowArgs {
  const m = tokenize(argv, SET_DISPUTE_WINDOW_SPEC);
  const base = common(m, io);
  const text = one(m, "--seconds");
  if (!/^\d{1,7}$/.test(text))
    throw flagRefusal(`--seconds must be a whole number 1..${MAX_DISPUTE_WINDOW.toString()}`);
  const seconds = BigInt(text);
  if (seconds < 1n || seconds > MAX_DISPUTE_WINDOW)
    throw flagRefusal(`--seconds must be a whole number 1..${MAX_DISPUTE_WINDOW.toString()}`);
  return { ...base, adminKey: one(m, "--admin-key"), seconds };
}

/** `set-dispute-bond` flags: --amount <1..2^64-1 base units> --admin-key <path>. */
export function parseSetDisputeBondArgs(
  argv: string[],
  io: { isTTY: boolean },
): SetDisputeBondArgs {
  const m = tokenize(argv, SET_DISPUTE_BOND_SPEC);
  const base = common(m, io);
  const text = one(m, "--amount");
  const bad = (): never => {
    throw flagRefusal("--amount must be a whole number of base units, 1..18446744073709551615");
  };
  if (!/^\d{1,20}$/.test(text)) bad();
  const amount = BigInt(text);
  if (amount < 1n || amount > 18_446_744_073_709_551_615n) bad();
  return { ...base, adminKey: one(m, "--admin-key"), amount };
}

const DAY_RE = /^(\d{4})-(\d{2})-(\d{2})=(\d{1,6}(?:\.\d{1,3})?)(mm|cm|m|in)(?:@(\d+))?$/;

function realDate(y: number, mo: number, d: number): boolean {
  if (mo < 1 || mo > 12 || d < 1) return false;
  const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
  const dim = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][mo - 1] ?? 0;
  return d <= dim;
}

function parseDay(text: string): DayArg {
  const m = DAY_RE.exec(text);
  if (m === null)
    throw flagRefusal(`--day ${JSON.stringify(text)} is not YYYY-MM-DD=<value><unit>[@source_id]`);
  const [, ys, ms, ds, value, unit, id] = m;
  if (!realDate(Number(ys), Number(ms), Number(ds)))
    throw flagRefusal(`--day ${JSON.stringify(text)} is not a real date`);
  return {
    date: `${ys ?? ""}-${ms ?? ""}-${ds ?? ""}`,
    typed: `${value ?? ""}${unit ?? ""}`,
    value: value ?? "",
    unit: unit as Unit,
    sourceId: id === undefined ? null : sourceId("--day", id),
  };
}

const ANCHOR_RE = /^(\d{4}-\d{2}-\d{2} \d{2}:\d{2})=(\d{1,6}(?:\.\d{1,3})?)(mm|cm|m|in)$/;

function parseAnchor(text: string): AnchorArg {
  const m = ANCHOR_RE.exec(text);
  if (m === null)
    throw flagRefusal(`--anchor ${JSON.stringify(text)} is not "YYYY-MM-DD HH:MM"=<value><unit>`);
  const [, local = "", value = "", unit = ""] = m;
  return { local, typed: `${value}${unit}`, value, unit: unit as Unit };
}

export function parseSettleArgs(argv: string[], io: { isTTY: boolean }): SettleArgs {
  const m = tokenize(argv, SETTLE_SPEC);
  const base = common(m, io);
  const market = one(m, "--market");
  try {
    new PublicKey(market);
  } catch {
    throw flagRefusal("--market is not a valid address");
  }
  const dayTexts = m.get("--day") ?? [];
  const anchorTexts = m.get("--anchor") ?? [];
  if (dayTexts.length > 0 && anchorTexts.length > 0)
    throw flagRefusal("--day and --anchor cannot be given together");
  if (dayTexts.length === 0 && anchorTexts.length === 0)
    throw flagRefusal("missing required flag --day");
  const evidence = m.get("--evidence") ?? [];
  if (evidence.length === 0) throw flagRefusal("missing required flag --evidence");
  const keys = m.get("--oracle-key") ?? [];
  const [k1, k2] = keys;
  if (keys.length !== 2 || k1 === undefined || k2 === undefined)
    throw flagRefusal("--oracle-key must be given exactly twice");
  const fallback = m.get("--fallback")?.[0] ?? null;
  if (
    fallback !== null &&
    (fallback.trim() === "" ||
      Array.from(fallback).length > 200 ||
      /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(fallback))
  )
    throw flagRefusal(
      "--fallback must be 1-200 characters (not blank) with no control or format characters",
    );
  return {
    ...base,
    market,
    fallback,
    days: dayTexts.map(parseDay),
    anchors: anchorTexts.map(parseAnchor),
    evidence,
    oracleKeys: [k1, k2],
    feePayer: one(m, "--fee-payer"),
  };
}

// ---------------------------------------------------------------- units and local time

const UNIT_NUM: Record<Unit, bigint> = { mm: 1n, cm: 10n, m: 1000n, in: 254n };
const UNIT_DEN: Record<Unit, bigint> = { mm: 1n, cm: 1n, m: 1n, in: 10n };

/** §3.7: the typed number in `unit` as whole millimetres, rounded down once. Integer math only. */
export function toWholeMm(text: string, unit: Unit): number {
  const m = /^(\d{1,6})(?:\.(\d{1,3}))?$/.exec(text);
  if (m === null)
    throw new Error(`not a number with a decimal point and at most 3 decimals: ${text}`);
  const milli = BigInt(`${m[1] ?? "0"}${(m[2] ?? "").padEnd(3, "0")}`);
  const num = UNIT_NUM[unit] as bigint | undefined;
  const den = UNIT_DEN[unit] as bigint | undefined;
  if (num === undefined || den === undefined) throw new Error(`unknown unit ${unit}`);
  return Number((milli * num) / (1000n * den));
}

/** `YYYY-MM-DD HH:MM` wall time in `tz` as a unix instant; a gap or a fold is refused. */
export function localToInstant(text: string, tz: string): bigint {
  const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})$/.exec(text);
  if (m === null) throw new Error(`not YYYY-MM-DD HH:MM: ${JSON.stringify(text)}`);
  const [y, mo, d, h, mi] = m.slice(1).map(Number) as [number, number, number, number, number];
  if (!realDate(y, mo, d) || h > 23 || mi > 59) throw new Error(`not a real time: ${text}`);
  const dayNum = Math.floor(Date.UTC(y, mo - 1, d) / 86_400_000);
  const t = resolveLocal(tz, dayNum, h * 3600 + mi * 60);
  if (t === null) throw new Error(`${text} does not exist or occurs twice in ${tz}`);
  return BigInt(t);
}

/** `YYYY-MM-DD HH:MM` of a unix instant in `tz` (display only). */
export function instantToLocal(sec: bigint, tz: string): string {
  const f = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    calendar: "gregory",
    numberingSystem: "latn",
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
  const p: Record<string, string> = {};
  for (const part of f.formatToParts(Number(sec) * 1000)) p[part.type] = part.value;
  return `${p["year"] ?? ""}-${p["month"] ?? ""}-${p["day"] ?? ""} ${p["hour"] ?? ""}:${p["minute"] ?? ""}`;
}

export function utcStamp(sec: bigint): string {
  return `${new Date(Number(sec) * 1000).toISOString().slice(0, 19)}Z`;
}

export { seriesText } from "../series.ts";

// The rules-text builders live in ../rules-input.ts (the signers' checkers use them too).
export { DISPUTE_RULES, rulesInputFor, rulesResort } from "../rules-input.ts";

/** Powusd base units (6 decimals) as plain text, e.g. 100000000 -> "100". */
export function formatPowusd(base: bigint): string {
  const whole = base / 1_000_000n;
  const frac = (base % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "");
  return frac === "" ? whole.toString() : `${whole.toString()}.${frac}`;
}

export function lockPathFor(sourcesPath: string): string {
  return join(dirname(sourcesPath), "sources.lock.json");
}

// ---------------------------------------------------------------- the config-writer lock

function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/**
 * The first directory at or above startDir that holds services/package.json and config/ (docs/pricing.md A23.1); throws
 * if there is none. The one repo-root rule, whether the caller runs from oracle/src or oracle/dist.
 */
export function findRepoRoot(startDir: string): string {
  let dir = startDir;
  for (;;) {
    if (existsSync(join(dir, "services", "package.json")) && isDir(join(dir, "config"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) throw new Error(`the repo root was not found above ${startDir}`);
    dir = parent;
  }
}

/** The repo root above this file (src/ or dist/). */
export function repoRoot(): string {
  return findRepoRoot(dirname(fileURLToPath(import.meta.url)));
}

/** `<repo root>/admin-records/.locks`: independent of the working directory and of --records-dir. */
export function defaultLockDir(): string {
  return join(repoRoot(), "admin-records", ".locks");
}

/** One lock per program, shared by `create-market` and `set-dispute-window` (SPEC §7.7 race). */
export function configLockPath(programId: PublicKey | string, lockDir?: string): string {
  const id = typeof programId === "string" ? programId : programId.toBase58();
  return join(lockDir ?? defaultLockDir(), `config-writer-${id}.lock`);
}

interface LockInfo {
  tool: string;
  pid: number;
  host: string;
  started: string;
  token: string;
}

function parseLock(raw: string): LockInfo | null {
  try {
    const j = JSON.parse(raw) as Partial<LockInfo>;
    if (
      typeof j.tool === "string" &&
      typeof j.pid === "number" &&
      Number.isInteger(j.pid) &&
      j.pid > 0 &&
      typeof j.host === "string" &&
      typeof j.started === "string" &&
      typeof j.token === "string"
    )
      return j as LockInfo;
  } catch {
    // unreadable
  }
  return null;
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

function heldText(path: string, info: LockInfo | null): string {
  const who =
    info === null
      ? "another run (its lock file cannot be read)"
      : `${info.tool} (process ${info.pid.toString()} on ${info.host}, started ${info.started})`;
  return (
    `${who} holds the lock ${path}. Wait until it has finished. If you are sure nothing is running ` +
    `(for example after a crash or a reboot), delete that one file and run this again`
  );
}

/**
 * Takes the lock shared by `create-market` and `set-dispute-window` for one program (SPEC §7.7 race:
 * the rules text of a new market is built from Config.dispute_window, so the two must never overlap).
 * The lock file is written complete to a private temp name and hard-linked into place (atomic, fails if
 * it exists). A leftover lock of a dead process on this host is taken over by renaming it aside,
 * re-checking what was renamed, and only then retrying the create; a lock path is never unlinked after
 * a bare check. Never throws: a problem comes back as `refused`. `hooks.afterStaleCheck` is a test seam.
 */
export function acquireConfigLock(
  programId: PublicKey | string,
  tool: string,
  lockDir?: string,
  hooks?: { afterStaleCheck?(path: string): void },
): { release(): void } | { refused: string } {
  const path = configLockPath(programId, lockDir);
  const me: LockInfo = {
    tool,
    pid: process.pid,
    host: hostname(),
    started: new Date(Date.now() - process.uptime() * 1000).toISOString(),
    token: randomUUID(),
  };
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  } catch (e) {
    return { refused: `cannot create the lock folder ${dirname(path)}: ${errText(e)}` };
  }
  const unique = (kind: string): string => `${path}.${kind}-${process.pid.toString()}-${me.token}`;
  const create = (): { kind: "ok" | "exists" } | { kind: "error"; text: string } => {
    const tmp = unique("tmp");
    try {
      writeFileSync(tmp, `${JSON.stringify(me)}\n`, { flag: "wx", mode: 0o600 });
      linkSync(tmp, path);
      return { kind: "ok" };
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === "EEXIST"
        ? { kind: "exists" }
        : { kind: "error", text: `cannot create the lock ${path}: ${errText(e)}` };
    } finally {
      rmSync(tmp, { force: true });
    }
  };
  for (let attempt = 0; attempt < 3; attempt++) {
    const made = create();
    if (made.kind === "ok")
      return {
        release: () => {
          // ours only: same token. (Our process is alive, so nobody may treat our lock as stale.)
          try {
            if (parseLock(readFileSync(path, "utf8"))?.token === me.token) rmSync(path);
          } catch {
            // already gone
          }
        },
      };
    if (made.kind === "error") return { refused: made.text };
    let raw: string;
    try {
      raw = readFileSync(path, "utf8");
    } catch {
      continue; // released in between: try again
    }
    const info = parseLock(raw);
    if (info === null || info.host !== me.host || processAlive(info.pid))
      return { refused: heldText(path, info) };
    // dead holder on this host: take over without a check-then-unlink race
    hooks?.afterStaleCheck?.(path);
    const aside = unique("stale");
    try {
      renameSync(path, aside);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") continue; // someone else cleaned it
      return { refused: `cannot clear the stale lock ${path}: ${errText(e)}` };
    }
    let moved = "";
    try {
      moved = readFileSync(aside, "utf8");
    } catch {
      // unreadable: treated as not the dead holder's file
    }
    if (moved === raw) {
      rmSync(aside, { force: true });
      continue;
    }
    // what we moved is not the dead holder's file: put it back and refuse
    try {
      linkSync(aside, path);
    } catch {
      // another run already took the path; nothing more to restore
    }
    rmSync(aside, { force: true });
    return { refused: heldText(path, parseLock(moved)) };
  }
  return { refused: `could not take the lock ${path}` };
}

// ---------------------------------------------------------------- config file: disputeWindow

/** `disputeWindow` in the config file (seconds, a decimal string like the other values); null when absent. */
export function readConfigDisputeWindow(configPath: string): bigint | null {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(configPath, "utf8"));
  } catch {
    throw new Error(`config file ${configPath} is missing or not JSON`);
  }
  const v = (raw as Record<string, unknown> | null)?.["disputeWindow"];
  if (v === undefined) return null;
  if (typeof v === "string" && /^\d{1,9}$/.test(v) && BigInt(v) > 0n) return BigInt(v);
  throw new Error('config: "disputeWindow" must be a positive whole number of seconds (a string)');
}

/** Sets `disputeWindow` in the config file: sorted keys, 2-space indent, trailing newline (lib.sh cfg_set). */
export function writeConfigDisputeWindow(configPath: string, seconds: bigint): void {
  const raw = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;
  raw["disputeWindow"] = seconds.toString();
  const sorted = Object.fromEntries(
    Object.entries(raw).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  );
  writeFileAtomic(configPath, `${JSON.stringify(sorted, null, 2)}\n`);
}

// ---------------------------------------------------------------- records

/** JSON, 2-space indent, written to a temp file in the same directory, fsynced, then renamed. */
export function writeJsonAtomic(path: string, value: unknown): void {
  writeFileAtomic(path, `${JSON.stringify(value, null, 2)}\n`);
}

/** Creates `dir` and any missing parents with mode 0700 (record directories are private). */
export function ensureDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
}

/** A local record that exists but cannot be read or parsed (never overwritten silently). */
export class LocalRecordError extends Error {
  constructor(path: string) {
    super(`refused: local record unreadable (${path})`);
    this.name = "LocalRecordError";
  }
}

/** The JSON object in `path`, null when the file does not exist; unreadable or corrupt throws. */
export function readRecordFile(path: string): Record<string, unknown> | null {
  if (!existsSync(path)) return null;
  try {
    const j: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (typeof j !== "object" || j === null || Array.isArray(j)) throw new Error("not an object");
    return j as Record<string, unknown>;
  } catch {
    throw new LocalRecordError(path);
  }
}

/**
 * Temp file `<dir>/.<name>.tmp-<pid>` opened O_EXCL|O_NOFOLLOW (mode 0600): anything already there,
 * a planted symlink included, makes the write fail and its target is never touched.
 */
export function writeFileAtomic(path: string, data: string | Uint8Array): void {
  const dir = dirname(path);
  ensureDir(dir);
  const tmp = join(dir, `.${basename(path)}.tmp-${process.pid.toString()}`);
  const fd = openSync(
    tmp,
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW,
    0o600,
  );
  try {
    writeSync(fd, typeof data === "string" ? Buffer.from(data, "utf8") : data);
    fsyncSync(fd);
  } catch (e) {
    closeSync(fd);
    rmSync(tmp, { force: true });
    throw e;
  }
  closeSync(fd);
  renameSync(tmp, path);
}

// ---------------------------------------------------------------- instruction builders (§7.1, §7.3)

function pda(seeds: Uint8Array[], programId: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync(seeds, programId)[0];
}
const seed = (s: string): Uint8Array => Buffer.from(s, "ascii");
function u64le(v: bigint): Uint8Array {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(v);
  return b;
}

export function marketPda(programId: PublicKey, marketId: bigint): PublicKey {
  return pda([seed("market"), u64le(marketId)], programId);
}

export function adminUsdcAta(owner: PublicKey, mint: PublicKey): PublicKey {
  return getAssociatedTokenAddressSync(mint, owner, true);
}

/** [ComputeBudget setComputeUnitPrice] when the operator asked for a priority fee, else nothing. */
export function priorityIxs(cuPrice: number): TransactionInstruction[] {
  return cuPrice > 0 ? [ComputeBudgetProgram.setComputeUnitPrice({ microLamports: cuPrice })] : [];
}

export function buildCreateMarketIxs(
  coder: PowCoder,
  a: {
    admin: PublicKey;
    usdcMint: PublicKey;
    marketId: bigint;
    resort: string;
    thresholdMm: number;
    windowStart: bigint;
    windowEnd: bigint;
    sourceId: number;
    rulesHash: Uint8Array;
    openingPBps: number;
    lowConfidence: boolean;
  },
): TransactionInstruction[] {
  const programId = coder.programId;
  const market = marketPda(programId, a.marketId);
  const of = (name: string): PublicKey => pda([seed(name), market.toBytes()], programId);
  const data = coder.encodeInstruction("create_market", {
    args: {
      market_id: bn(a.marketId),
      resort: a.resort,
      threshold_mm: a.thresholdMm,
      window_start: bn(a.windowStart),
      window_end: bn(a.windowEnd),
      source_id: a.sourceId,
      rules_hash: Array.from(a.rulesHash),
      metric: { HnSum: {} },
      opening_p_bps: a.openingPBps,
      low_confidence: a.lowConfidence,
    },
  });
  const meta = (pubkey: PublicKey, isSigner: boolean, isWritable: boolean) => ({
    pubkey,
    isSigner,
    isWritable,
  });
  return [
    new TransactionInstruction({
      programId,
      keys: [
        meta(a.admin, true, true),
        meta(pda([seed("config")], programId), false, true),
        meta(market, false, true),
        meta(of("yes"), false, true),
        meta(of("no"), false, true),
        meta(of("lp"), false, true),
        meta(of("vault"), false, true),
        meta(of("pool_yes"), false, true),
        meta(of("pool_no"), false, true),
        meta(a.usdcMint, false, false),
        meta(TOKEN_PROGRAM_ID, false, false),
        meta(SystemProgram.programId, false, false),
      ],
      data: Buffer.from(data),
    }),
  ];
}

export function buildSeedIxs(
  coder: PowCoder,
  a: { admin: PublicKey; usdcMint: PublicKey; market: PublicKey; amount: bigint },
): TransactionInstruction[] {
  const programId = coder.programId;
  const of = (name: string): PublicKey => pda([seed(name), a.market.toBytes()], programId);
  const yes = of("yes");
  const no = of("no");
  const lp = of("lp");
  const ata = (mint: PublicKey): PublicKey => adminUsdcAta(a.admin, mint);
  const meta = (pubkey: PublicKey, isSigner: boolean, isWritable: boolean) => ({
    pubkey,
    isSigner,
    isWritable,
  });
  return [
    ...[yes, no, lp].map((mint) =>
      createAssociatedTokenAccountIdempotentInstruction(a.admin, ata(mint), a.admin, mint),
    ),
    new TransactionInstruction({
      programId,
      keys: [
        meta(a.admin, true, true),
        meta(pda([seed("config")], programId), false, false),
        meta(a.market, false, true),
        meta(yes, false, true),
        meta(no, false, true),
        meta(lp, false, true),
        meta(of("vault"), false, true),
        meta(of("pool_yes"), false, true),
        meta(of("pool_no"), false, true),
        meta(of("lp_locked"), false, true),
        meta(ata(a.usdcMint), false, true),
        meta(ata(yes), false, true),
        meta(ata(no), false, true),
        meta(ata(lp), false, true),
        meta(TOKEN_PROGRAM_ID, false, false),
        meta(SystemProgram.programId, false, false),
      ],
      data: Buffer.from(coder.encodeInstruction("seed_liquidity", { amount: bn(a.amount) })),
    }),
  ];
}

/** Plain lines for a dry run: each instruction's name and its account addresses (no data). */
export function describeIxs(coder: PowCoder, ixs: TransactionInstruction[]): string[] {
  const names = new Map<string, string>();
  for (const n of ["create_market", "seed_liquidity", "propose_resolution"])
    names.set(Buffer.from(coder.instructionDiscriminator(n)).toString("hex"), n);
  const lines: string[] = [];
  ixs.forEach((ix, i) => {
    let name: string;
    if (ix.programId.equals(coder.programId))
      name =
        names.get(Buffer.from(ix.data.subarray(0, 8)).toString("hex")) ?? "program instruction";
    else if (ix.programId.toBase58() === "ComputeBudget111111111111111111111111111111")
      name =
        ix.data[0] === 2 ? "compute budget (compute unit limit)" : "compute budget (priority fee)";
    else if (ix.programId.toBase58().startsWith("Ed25519")) name = "ed25519 (signature check)";
    else if (ix.programId.equals(ASSOCIATED_TOKEN_PROGRAM_ID))
      name = "associated token account (CreateIdempotent)";
    else name = `program ${ix.programId.toBase58()}`;
    lines.push(`  ${(i + 1).toString()}. ${name}`);
    for (const k of ix.keys)
      lines.push(
        `       ${k.pubkey.toBase58()}${k.isSigner ? " signer" : ""}${k.isWritable ? " writable" : ""}`,
      );
  });
  return lines;
}

// ---------------------------------------------------------------- chain reads and the one send

export class AdminTxError extends Error {
  readonly idlName: string | null;
  constructor(message: string, idlName: string | null) {
    super(message);
    this.name = "AdminTxError";
    this.idlName = idlName;
  }
}

/** How a failed send ended, from the error text of `createAdminChain().send` (the texts are fixed there). */
export type TxFailureKind = "rejected" | "failed" | "expired" | "unknown";

export function txFailureKind(e: AdminTxError): TxFailureKind {
  if (/rejected before sending/.test(e.message)) return "rejected";
  if (/^transaction (?:\S+ )?failed:/.test(e.message)) return "failed";
  if (/^transaction \S+ expired before it was confirmed/.test(e.message)) return "expired";
  return "unknown";
}

/**
 * Whether a failed send is DEFINITE: rejected before transmission, failed on chain (no state change), or the
 * blockhash expired AND the signature is not on chain. Anything else (a timeout, an RPC error while
 * confirming, an expired signature that did land, an unreadable status) is an unknown outcome: the record
 * stays pending and the signature is shown. With no signature (nothing was signed) the failure is definite.
 */
export async function sendFailureIsDefinite(
  e: AdminTxError,
  chain: Pick<AdminChain, "signatureStatus">,
  signature: string | null,
): Promise<boolean> {
  if (signature === null) return true;
  const kind = txFailureKind(e);
  if (kind === "rejected" || kind === "failed") return true;
  if (kind !== "expired") return false;
  try {
    return (await chain.signatureStatus(signature)) !== "landed";
  } catch {
    return false;
  }
}

/**
 * Whether the transaction of a `pending` record can never land: its blockhash has expired (the chain is past
 * `last_valid_block_height`) AND its signature is not on chain as landed. An unreadable chain says no.
 */
export async function pendingTxIsDead(
  chain: Pick<AdminChain, "blockHeight" | "signatureStatus">,
  rec: { tx?: unknown; last_valid_block_height?: unknown },
): Promise<boolean> {
  if (typeof rec.tx !== "string" || typeof rec.last_valid_block_height !== "string") return false;
  if (!/^\d{1,20}$/.test(rec.last_valid_block_height)) return false;
  try {
    if ((await chain.blockHeight()) <= BigInt(rec.last_valid_block_height)) return false;
    return (await chain.signatureStatus(rec.tx)) !== "landed";
  } catch {
    return false;
  }
}

export interface AdminChain {
  programExecutable(): Promise<boolean>;
  clock(): Promise<bigint>;
  config(): Promise<ConfigAccount>;
  market(address: PublicKey): Promise<MarketAccount | null>;
  markets(): Promise<{ address: PublicKey; account: MarketAccount }[]>;
  tokenBalance(account: PublicKey): Promise<bigint | null>;
  lamports(account: PublicKey): Promise<bigint>;
  /** `hooks.onSigned` runs after the fee payer signed and before the transaction is transmitted. */
  send(
    ixs: TransactionInstruction[],
    signers: Keypair[],
    hooks?: { onSigned?(p: { signature: string; lastValidBlockHeight: bigint }): void },
  ): Promise<string>;
  /** The program log lines of a confirmed transaction, or null when unavailable. Optional. */
  txLogs?(signature: string): Promise<string[] | null>;
  /** The confirmed block height. */
  blockHeight(): Promise<bigint>;
  /** "unknown" = no such signature on chain; "landed" = included without error; "failed". */
  signatureStatus(signature: string): Promise<"unknown" | "landed" | "failed">;
}

export type SettlementRecord = Record<string, unknown> & {
  state: "pending" | "landed";
  raw_data_hash: string;
};

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function base58(bytes: Uint8Array): string {
  let n = 0n;
  for (const b of bytes) n = n * 256n + BigInt(b);
  let s = "";
  while (n > 0n) {
    s = `${B58[Number(n % 58n)] ?? ""}${s}`;
    n /= 58n;
  }
  for (const b of bytes) {
    if (b !== 0) break;
    s = `1${s}`;
  }
  return s;
}

const POLL_MS = 400;
const CONFIRM_TIMEOUT_MS = 90_000;
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function customCode(err: unknown): number | null {
  const parts: string[] = [];
  if (err instanceof Error) parts.push(err.message);
  if (err instanceof SendTransactionError) {
    try {
      parts.push((err.logs ?? []).join("\n"));
    } catch {
      // logs not available
    }
  }
  const text = parts.join("\n");
  const hex = /custom program error: 0x([0-9a-fA-F]+)/.exec(text);
  if (hex?.[1] !== undefined) return parseInt(hex[1], 16);
  const json = /"Custom"\s*:\s*(\d+)/.exec(text);
  if (json?.[1] !== undefined) return Number(json[1]);
  return null;
}

export function createAdminChain(rpcUrl: string, coder: PowCoder): AdminChain {
  const connection = new Connection(rpcUrl, "confirmed");
  const programId = coder.programId;
  const configPda = pda([seed("config")], programId);
  const scrub = (e: unknown): string =>
    (e instanceof Error ? e.message : String(e)).split(rpcUrl).join("the RPC");
  return {
    async programExecutable() {
      const info = await connection.getAccountInfo(programId, "confirmed");
      return info?.executable === true;
    },
    clock: () => readChainNow(connection),
    async config() {
      const info = await connection.getAccountInfo(configPda, "confirmed");
      if (info === null) throw new Error("the Config account does not exist");
      return coder.decodeConfig(info.data);
    },
    async market(address) {
      const info = await connection.getAccountInfo(address, "confirmed");
      if (info === null || !info.owner.equals(programId)) return null;
      try {
        return coder.decodeMarket(info.data);
      } catch {
        return null;
      }
    },
    async markets() {
      const accounts = await connection.getProgramAccounts(programId, {
        commitment: "confirmed",
        filters: [{ memcmp: { offset: 0, bytes: base58(coder.accountDiscriminator("Market")) } }],
      });
      const out: { address: PublicKey; account: MarketAccount }[] = [];
      for (const a of accounts) {
        try {
          out.push({ address: a.pubkey, account: coder.decodeMarket(a.account.data) });
        } catch {
          // the open-market cap counts these accounts: one that cannot be read fails the scan closed
          throw new Error(`undecodable Market account ${a.pubkey.toBase58()}`);
        }
      }
      return out;
    },
    async tokenBalance(account) {
      const info = await connection.getAccountInfo(account, "confirmed");
      if (info === null || !info.owner.equals(TOKEN_PROGRAM_ID) || info.data.length < 72)
        return null;
      return Buffer.from(info.data).readBigUInt64LE(64);
    },
    async lamports(account) {
      return BigInt(await connection.getBalance(account, "confirmed"));
    },
    async blockHeight() {
      return BigInt(await connection.getBlockHeight("confirmed"));
    },
    async txLogs(signature) {
      const tx = await connection.getTransaction(signature, {
        commitment: "confirmed",
        maxSupportedTransactionVersion: 0,
      });
      return tx?.meta?.logMessages ?? null;
    },
    async signatureStatus(signature) {
      const st = (
        await connection.getSignatureStatuses([signature], { searchTransactionHistory: true })
      ).value[0];
      if (st === null || st === undefined) return "unknown";
      return st.err ? "failed" : "landed";
    },
    async send(ixs, signers, hooks) {
      const payer = signers[0];
      if (payer === undefined) throw new Error("send: no signer");
      let signature: string;
      let lastValid: number;
      let raw: Buffer;
      try {
        const { blockhash, lastValidBlockHeight } =
          await connection.getLatestBlockhash("confirmed");
        lastValid = lastValidBlockHeight;
        const tx = new Transaction();
        tx.add(...ixs);
        tx.feePayer = payer.publicKey;
        tx.recentBlockhash = blockhash;
        tx.sign(...signers);
        if (tx.signature === null) throw new Error("the transaction was not signed");
        signature = base58(tx.signature);
        raw = tx.serialize();
      } catch (e) {
        throw new AdminTxError(`RPC failure: ${scrub(e)}`, null);
      }
      // The caller records the signature and the last valid height before anything is transmitted;
      // if that fails the error propagates and nothing is sent.
      hooks?.onSigned?.({ signature, lastValidBlockHeight: BigInt(lastValid) });
      try {
        signature = await connection.sendRawTransaction(raw, {
          preflightCommitment: "confirmed",
          maxRetries: 0,
        });
      } catch (e) {
        const code = customCode(e);
        const name = code === null ? null : coder.errorName(code);
        if (e instanceof SendTransactionError && isPreflightFailure(e))
          throw new AdminTxError(`transaction rejected before sending: ${name ?? scrub(e)}`, name);
        throw new AdminTxError(`RPC failure: ${scrub(e)}`, null);
      }
      const started = Date.now();
      for (;;) {
        let st;
        try {
          st = (await connection.getSignatureStatuses([signature])).value[0];
        } catch (e) {
          throw new AdminTxError(`RPC failure while confirming ${signature}: ${scrub(e)}`, null);
        }
        if (st?.err) {
          const code = customCode({ message: JSON.stringify(st.err) });
          const name = code === null ? null : coder.errorName(code);
          throw new AdminTxError(
            `transaction ${signature} failed: ${name ?? JSON.stringify(st.err)}`,
            name,
          );
        }
        if (st && (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized"))
          return signature;
        if ((await connection.getBlockHeight("confirmed")) > lastValid)
          throw new AdminTxError(`transaction ${signature} expired before it was confirmed`, null);
        if (Date.now() - started > CONFIRM_TIMEOUT_MS)
          throw new AdminTxError(`transaction ${signature} was not confirmed in time`, null);
        await sleep(POLL_MS);
      }
    },
  };
}

// ---------------------------------------------------------------- tool I/O

export interface AdminIo {
  argv: string[];
  env: { RPC_URL?: string };
  stdout(line: string): void;
  stderr(line: string): void;
  prompt: { isTTY: boolean; readLine(): Promise<string | null> };
  fetch?: typeof globalThis.fetch;
  chain?: (rpcUrl: string, coder: PowCoder) => AdminChain;
  wallNowMs?: () => number;
  /** Test seam: the folder of the config-writer lock (default: <repo root>/admin-records/.locks). */
  lockDir?: string;
}

/** The host name of the RPC URL, the only part of it that is ever printed. */
export function rpcHost(url: string | undefined): string {
  try {
    return url === undefined ? "(none)" : new URL(url).hostname;
  } catch {
    return "(invalid)";
  }
}

/** Reads one line from standard input; null at end of input. */
export function stdinPrompt(): AdminIo["prompt"] {
  return {
    isTTY: process.stdin.isTTY,
    readLine: () =>
      new Promise<string | null>((resolve) => {
        const rl = createInterface({ input: process.stdin });
        let got = false;
        rl.once("line", (line) => {
          got = true;
          rl.close();
          resolve(line);
        });
        rl.once("close", () => {
          if (!got) resolve(null);
        });
      }),
  };
}

/** The real process I/O for the CLI entry of a tool. */
export async function cliMain(run: (io: AdminIo) => Promise<number>): Promise<void> {
  const rpc = process.env.RPC_URL;
  const io: AdminIo = {
    argv: process.argv.slice(2),
    env: rpc === undefined ? {} : { RPC_URL: rpc },
    stdout: (l) => process.stdout.write(`${l}\n`),
    stderr: (l) => process.stderr.write(`${l}\n`),
    prompt: stdinPrompt(),
  };
  process.exitCode = await run(io);
}
