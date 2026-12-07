// docs/relay.md §1–§3, §5–§7 and §13: the fee-payer relay HTTP service. Order of checks for
// POST /submit is §3's; nothing is signed before a successful simulation (R1), and signing goes
// only through signAsFeePayer (sign.ts).
import http from "node:http";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { Connection, PublicKey, type Keypair, type VersionedTransaction } from "@solana/web3.js";
import bs58 from "bs58";
import { assertAllowedCluster } from "../../common/src/cluster.ts";
import { loadConfig, type Cluster, type PowConfig } from "../../common/src/config.ts";
import { openDb } from "../../common/src/db.ts";
import { createCoder, loadIdl, type PowCoder } from "../../common/src/idl.ts";
import { loadKeypairFile } from "../../common/src/keys.ts";
import { createLogger, parseLogLevel, silentLogger, type Logger } from "../../common/src/log.ts";
import { RefusalError } from "../../common/src/refusal.ts";
import { assertDistinctFromRoles } from "../../common/src/roles.ts";
import { isPreflightFailure } from "../../common/src/rpc-errors.ts";
import type { ConfigAccount, MarketAccount } from "../../common/src/types.ts";
import {
  MAX_CU_LIMIT,
  checkSigners,
  checkStatic,
  decodeSubmitted,
  hasLighthouse,
  LIGHTHOUSE_PROGRAMDATA,
  LIGHTHOUSE_PROGRAM_ID,
  lighthouseMismatch,
  isBase64,
  isRefusal,
  marketsReferenced,
  maxCostLamports,
  simulationOk,
  verifyIdlLayout,
  type CheckContext,
  type CheckedTx,
  type RelayRefusal,
} from "./check.ts";
import { clientIp } from "./ip.ts";
import { RELAY_DEFAULTS, parseRelayEnv, type RelaySettings } from "./settings.ts";
import { signAsFeePayer } from "./sign.ts";

const DAY_S = 86_400;
const MAX_BODY = 4096;
const RATE_SHORT_MS = 60_000;
const RATE_SHORT_MAX = 30;
const RATE_DAY_MS = 86_400_000;
const RATE_DAY_MAX = 600;
const HEALTH_WINDOW_MS = 600_000;
const HEALTH_MAX = 60;
const BALANCE_CACHE_MS = 30_000;
const CONFIG_CACHE_MS = 60_000;
const LOW_SOL_LAMPORTS = 500_000_000;
const TOKEN_ACCOUNT_SIZE = 165;
/** §13 ruling 10: stored last_valid_block_height = block height at acceptance + 150. */
const EXPIRY_BLOCKS = 150;
/** §13 ruling 24: a pending row is failed only when the height is > stored + 150. */
const EXPIRY_GRACE_BLOCKS = 150;
/** §13 ruling 24: getSignatureStatuses batch size. */
const STATUS_BATCH = 256;
/** §13 ruling 16: global submit window. */
const GLOBAL_WINDOW_MS = 10_000;
/** §13 ruling 22: wait before the second blockhash check. */
const BLOCKHASH_RECHECK_MS = 1_000;
const COUNTED = "('reserved','pending','landed','failed_onchain')";
/** Blockhash refusals count toward the per-IP refused limit only (audit follow-up). */
const BLOCKHASH_NOT_WALLET = `AND COALESCE(error, '') NOT LIKE '%"note":"blockhash"%'`;
const RPC_TIMEOUT_MS = 15_000;
const SEEN_MAX = 50_000;

/** The optional public `relay` field of the config file (docs/relay.md §1). */
export type RelayPowConfig = PowConfig & { relay?: PublicKey };

export interface RelayDeps {
  connection: Connection;
  cluster: Cluster;
  config: RelayPowConfig;
  coder: PowCoder;
  relay: Keypair;
  dbPath: string;
  now?: () => number;
  trustProxy?: boolean;
  logger?: Logger;
  sweepIntervalMs?: number;
  settings?: Partial<RelaySettings>;
}

export interface RelayServer {
  readonly server: http.Server;
  listen(port: number, host?: string): Promise<number>;
  sweep(): Promise<void>;
  close(): Promise<void>;
}

type Reply = { status: number; body: Record<string, unknown> };

const MESSAGES: Record<string, string> = {
  bad_request: "The request is not valid.",
  too_many_requests: "Too many requests. Slow down.",
  invalid_transaction: "The transaction is not valid for the relay.",
  not_allowed: "The relay does not pay for this transaction.",
  unknown_market: "The transaction names a market that does not exist.",
  blockhash_expired: "The transaction is too old. Build it again.",
  relay_unavailable: "The relay is out of funds right now.",
  wallet_limit: "This wallet reached its daily relay limit.",
  ip_limit: "This connection reached its daily relay limit.",
  daily_cap: "The relay reached its daily spending limit. Try again later.",
  simulation_failed: "The transaction would fail. Nothing was sent.",
  rpc_unavailable: "The network is not reachable right now.",
  send_rejected: "The network rejected the transaction. Nothing was sent.",
  refused_limit: "Too many refused transactions today. Try again later.",
  busy: "The relay is busy. Try again in a few seconds.",
};

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function isBlockhashNotFound(err: unknown): boolean {
  return err === "BlockhashNotFound";
}

/** A preflight rejection whose cause is an unknown or expired blockhash (§13 ruling 22). */
function preflightBlockhashNotFound(e: unknown): boolean {
  const msg = e instanceof Error ? e.message : String(e);
  return /Blockhash not found|BlockhashNotFound/i.test(msg);
}

/** SQLite UNIQUE constraint violation (SQLITE_CONSTRAINT_UNIQUE = 2067). */
function isUniqueViolation(e: unknown): boolean {
  const code = (e as { errcode?: unknown } | null)?.errcode;
  if (code === 2067) return true;
  return e instanceof Error && /UNIQUE constraint failed/.test(e.message);
}

function refusalReply(r: RelayRefusal & { program_error?: string | null }): Reply {
  const body: Record<string, unknown> = {
    error: r.error,
    message: MESSAGES[r.error] ?? "Refused.",
  };
  if (r.reason !== undefined) body.reason = r.reason;
  if (r.retry_after_s !== undefined) body.retry_after_s = r.retry_after_s;
  if (r.program_error) body.program_error = r.program_error;
  return { status: r.status, body };
}

function errorReply(status: number, error: string, extra: Record<string, unknown> = {}): Reply {
  return { status, body: { error, message: MESSAGES[error] ?? "Refused.", ...extra } };
}

const rpcUnavailable = (): Reply => errorReply(503, "rpc_unavailable");

/** Every textual form of the RPC URL's path, query and credentials is removed from `s`. */
export function makeRedactor(endpoint: string): (s: string) => string {
  const secrets = new Set<string>([endpoint]);
  try {
    const u = new URL(endpoint);
    if (u.pathname.length > 1) {
      secrets.add(u.pathname);
      for (const part of u.pathname.split("/")) if (part.length >= 4) secrets.add(part);
    }
    if (u.search) {
      secrets.add(u.search);
      secrets.add(u.search.slice(1));
      for (const [, v] of u.searchParams)
        if (v.length >= 4) {
          secrets.add(v);
          secrets.add(encodeURIComponent(v));
        }
    }
    if (u.username) secrets.add(u.username);
    if (u.password) secrets.add(u.password);
    // §13 ruling 21: a provider host often carries the key in its first label
    const host = u.hostname.toLowerCase();
    const isIp = /^[0-9.]+$/.test(host) || host.includes(":") || host.startsWith("[");
    const label = host.split(".")[0] ?? "";
    // (a key-like label: has a digit or is long; plain words such as "rpc" are left alone)
    const keyLike = /\d/.test(label) || label.length >= 16;
    if (!isIp && host !== "localhost" && !host.endsWith(".solana.com") && keyLike)
      secrets.add(label);
  } catch {
    // not a URL: only the full string is removed
  }
  const list = [...secrets].filter((x) => x !== "").sort((a, b) => b.length - a.length);
  return (s: string): string => {
    let out = s;
    for (const x of list) out = out.split(x).join("<redacted>");
    return out.replaceAll(/\s+/g, " ").slice(0, 300);
  };
}

/** A logger whose messages and string fields pass through `redact` (§13 ruling 21). */
export function redactingLogger(inner: Logger, redact: (s: string) => string): Logger {
  const clean = (v: unknown): unknown => {
    if (typeof v === "string") return redact(v);
    if (Array.isArray(v)) return v.map(clean);
    if (v !== null && typeof v === "object" && !(v instanceof PublicKey))
      return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clean(x)]));
    return v;
  };
  const wrap =
    (level: "debug" | "info" | "warn" | "error"): Logger["info"] =>
    (msg, fields) => {
      inner[level](redact(msg), fields ? (clean(fields) as Record<string, unknown>) : undefined);
    };
  return { debug: wrap("debug"), info: wrap("info"), warn: wrap("warn"), error: wrap("error") };
}

function retryAfter(
  rows: { created_at: number; w: number }[],
  total: number,
  self: number,
  limit: number,
  nowS: number,
): number {
  if (self > limit) return DAY_S;
  let removed = 0;
  for (const r of rows) {
    removed += r.w;
    if (total - removed + self <= limit) return Math.max(1, r.created_at + DAY_S - nowS);
  }
  return DAY_S;
}

/** The IDL error name of a program error in an instruction of our program, if known. */
function programErrorName(
  err: unknown,
  tx: VersionedTransaction,
  programId: PublicKey,
  coder: PowCoder,
): string | null {
  if (typeof err !== "object" || err === null) return null;
  const ie = (err as { InstructionError?: unknown }).InstructionError;
  if (!Array.isArray(ie) || ie.length !== 2) return null;
  const [idx, detail] = ie as [unknown, unknown];
  if (typeof idx !== "number") return null;
  const ci = tx.message.compiledInstructions[idx];
  if (!ci || !tx.message.staticAccountKeys[ci.programIdIndex]?.equals(programId)) return null;
  const code = (detail as { Custom?: unknown } | null)?.Custom;
  return typeof code === "number" ? coder.errorName(code) : null;
}

/** The IDL error name from a preflight rejection (message "custom program error: 0x…" or logs). */
function preflightErrorName(
  e: unknown,
  tx: VersionedTransaction,
  programId: PublicKey,
  coder: PowCoder,
): string | null {
  // Anchor error logs: of the allowed programs only pow_markets is an Anchor program.
  let logs: unknown;
  try {
    logs = (e as { logs?: unknown }).logs;
  } catch {
    logs = undefined;
  }
  if (Array.isArray(logs))
    for (const l of logs) {
      const n = typeof l === "string" ? /AnchorError.*Error Number: (\d+)/.exec(l) : null;
      if (n?.[1] !== undefined) return coder.errorName(Number(n[1]));
    }
  const msg = e instanceof Error ? e.message : String(e);
  const m = /Error processing Instruction (\d+): custom program error: 0x([0-9a-fA-F]+)/.exec(msg);
  if (m?.[1] !== undefined && m[2] !== undefined)
    return programErrorName(
      { InstructionError: [Number(m[1]), { Custom: parseInt(m[2], 16) }] },
      tx,
      programId,
      coder,
    );
  return null;
}

export function createRelayServer(deps: RelayDeps): RelayServer {
  const { connection, config, coder } = deps;
  const relayKey = deps.relay.publicKey;
  const programId = config.programId;
  const now = deps.now ?? Date.now;
  const logger = deps.logger ?? silentLogger;
  const trustProxy = deps.trustProxy ?? false;
  const sweepIntervalMs = deps.sweepIntervalMs ?? 30_000;
  const s = { ...RELAY_DEFAULTS, ...deps.settings };
  const redact = makeRedactor(connection.rpcEndpoint);
  const errText = (e: unknown): string => redact(e instanceof Error ? e.message : String(e));
  const configPda = PublicKey.findProgramAddressSync([Buffer.from("config")], programId)[0];
  const feeVault = PublicKey.findProgramAddressSync([Buffer.from("fees")], programId)[0];
  const roleKeys: PublicKey[] = [
    config.admin,
    config.powusdMintAuthority,
    ...(config.faucetWallet ? [config.faucetWallet] : []),
    ...(config.keeper ? [config.keeper] : []),
    ...config.oracleSigners,
    ...(config.relay ? [config.relay] : []),
  ];

  let db: DatabaseSync | null = null;
  let sweepTimer: NodeJS.Timeout | null = null;
  let closed = false;
  const inflight = new Set<Promise<unknown>>();

  const getDb = (): DatabaseSync => {
    if (!db) throw new Error("relay is not listening yet");
    return db;
  };

  // ---- step 2: in-memory request rate per client key (timestamps in ms)
  const hits = new Map<string, number[]>();
  const healthHits = new Map<string, number[]>();
  let hitCalls = 0;
  function prune(nowMs: number): void {
    if (++hitCalls % 500 !== 0) return;
    for (const [k, v] of hits) if (v.every((t) => t <= nowMs - RATE_DAY_MS)) hits.delete(k);
    for (const [k, v] of healthHits)
      if (v.every((t) => t <= nowMs - HEALTH_WINDOW_MS)) healthHits.delete(k);
  }
  function allowSubmit(key: string, nowMs: number): boolean {
    prune(nowMs);
    const day = (hits.get(key) ?? []).filter((t) => t > nowMs - RATE_DAY_MS);
    const short = day.filter((t) => t > nowMs - RATE_SHORT_MS).length;
    if (short >= RATE_SHORT_MAX || day.length >= RATE_DAY_MAX) {
      hits.set(key, day);
      return false;
    }
    day.push(nowMs);
    hits.set(key, day);
    return true;
  }
  function allowHealth(key: string, nowMs: number): boolean {
    prune(nowMs);
    const recent = (healthHits.get(key) ?? []).filter((t) => t > nowMs - HEALTH_WINDOW_MS);
    if (recent.length >= HEALTH_MAX) {
      healthHits.set(key, recent);
      return false;
    }
    recent.push(nowMs);
    healthHits.set(key, recent);
    return true;
  }

  // ---- step 9: fee payer balance, cached ≤ 30 s; low_sol alert once a day
  let balanceCache: { lamports: number; at: number } | null = null;
  let balanceInflight: Promise<number> | null = null;
  let lowSolDay = "";
  function relayLamports(nowMs: number): Promise<number> {
    if (balanceCache && nowMs >= balanceCache.at && nowMs - balanceCache.at < BALANCE_CACHE_MS)
      return Promise.resolve(balanceCache.lamports);
    balanceInflight ??= connection
      .getBalance(relayKey, "confirmed")
      .then((lamports) => {
        balanceCache = { lamports, at: nowMs };
        const day = new Date(nowMs).toISOString().slice(0, 10);
        if (lamports < LOW_SOL_LAMPORTS && lowSolDay !== day) {
          lowSolDay = day;
          logger.warn("low_sol", { fee_payer: relayKey.toBase58(), lamports });
        }
        return lamports;
      })
      .finally(() => {
        balanceInflight = null;
      });
    return balanceInflight;
  }

  // ---- rent-exempt minimum of a token account (constant per cluster)
  let rentCache: number | null = null;
  async function rent165(): Promise<number> {
    rentCache ??= await connection.getMinimumBalanceForRentExemption(
      TOKEN_ACCOUNT_SIZE,
      "confirmed",
    );
    return rentCache;
  }

  // ---- step 6 reads: Config (cached 60 s) and the named markets, one getMultipleAccounts
  let configCache: { value: ConfigAccount; at: number } | null = null;
  // §13 ruling 34: one lighthouse_upgraded alert per observed change
  let lighthouseAlerted: string | null = null;
  function lighthouseVerdict(
    program: { owner: PublicKey; data: Uint8Array } | null | undefined,
    programData: { owner: PublicKey; data: Uint8Array } | null | undefined,
  ): Reply | null {
    const mismatch = lighthouseMismatch(program, programData, s.lighthouseDeploySlot);
    if (mismatch === null) {
      lighthouseAlerted = null;
      return null;
    }
    if (lighthouseAlerted !== mismatch) {
      lighthouseAlerted = mismatch;
      logger.warn("lighthouse_upgraded", {
        alert: true,
        program: LIGHTHOUSE_PROGRAM_ID.toBase58(),
        expected_deploy_slot: s.lighthouseDeploySlot,
        found: mismatch,
      });
    }
    return errorReply(400, "not_allowed", { reason: "lighthouse_changed" });
  }

  async function readChain(
    markets: PublicKey[],
    nowMs: number,
    withLighthouse: boolean,
  ): Promise<
    { config: ConfigAccount; markets: Map<string, MarketAccount>; lighthouse: Reply | null } | Reply
  > {
    const fresh =
      configCache && nowMs >= configCache.at && nowMs - configCache.at < CONFIG_CACHE_MS
        ? configCache.value
        : null;
    // One getMultipleAccounts: [Config?], markets…, [Lighthouse program, its programdata]
    const lh = withLighthouse ? [LIGHTHOUSE_PROGRAM_ID, LIGHTHOUSE_PROGRAMDATA] : [];
    const keys = [...(fresh ? [] : [configPda]), ...markets, ...lh];
    const infos =
      keys.length > 0 ? await connection.getMultipleAccountsInfo(keys, "confirmed") : [];
    const lighthouse = withLighthouse
      ? lighthouseVerdict(infos[keys.length - 2], infos[keys.length - 1])
      : null;
    let cfg = fresh;
    if (!cfg) {
      const info = infos[0];
      try {
        if (!info?.owner.equals(programId)) throw new Error("not a Config account");
        cfg = coder.decodeConfig(info.data);
      } catch {
        logger.error("config_unreadable", { config: configPda.toBase58() });
        return errorReply(400, "unknown_market", { reason: "config" });
      }
      configCache = { value: cfg, at: nowMs };
    }
    const out = new Map<string, MarketAccount>();
    const offset = fresh ? 0 : 1;
    for (const [k, key] of markets.entries()) {
      const info = infos[k + offset];
      if (!info?.owner.equals(programId)) continue;
      try {
        out.set(key.toBase58(), coder.decodeMarket(info.data));
      } catch {
        // not a Market: absent from the map, so checkStatic answers unknown_market
      }
    }
    return { config: cfg, markets: out, lighthouse };
  }

  // ---- step 10: limits and the reservation, one BEGIN IMMEDIATE transaction
  function windowRows(
    column: "wallet" | "ip" | null,
    value: string,
    nowS: number,
  ): { created_at: number; atas: number; cost: number }[] {
    const where = column ? `${column} = ? AND ` : "";
    const sql = `SELECT created_at, COALESCE(ata_creates, 0) AS atas,
      COALESCE(actual_cost_lamports, max_cost_lamports, 0) AS cost
      FROM txs WHERE ${where}status IN ${COUNTED} AND created_at > ? ORDER BY created_at ASC`;
    const args = column ? [value, nowS - DAY_S] : [nowS - DAY_S];
    return getDb()
      .prepare(sql)
      .all(...args) as { created_at: number; atas: number; cost: number }[];
  }

  function reserve(
    wallet: string,
    ip: string,
    nowMs: number,
    c: CheckedTx,
    creates: number,
    maxCost: number,
  ): number | RelayRefusal {
    const d = getDb();
    const nowS = Math.floor(nowMs / 1000);
    d.exec("BEGIN IMMEDIATE");
    try {
      const limit = (
        rows: { created_at: number; w: number }[],
        self: number,
        max: number,
        status: 429 | 503,
        error: string,
      ): RelayRefusal | null => {
        const total = rows.reduce((a, r) => a + r.w, 0);
        if (total + self <= max) return null;
        return { status, error, retry_after_s: retryAfter(rows, total, self, max, nowS) };
      };
      const byWallet = windowRows("wallet", wallet, nowS);
      const byIp = windowRows("ip", ip, nowS);
      const all = windowRows(null, "", nowS);
      const refusal =
        limit(
          byWallet.map((r) => ({ created_at: r.created_at, w: 1 })),
          1,
          s.walletTxPerDay,
          429,
          "wallet_limit",
        ) ??
        (creates > 0
          ? limit(
              byWallet.map((r) => ({ created_at: r.created_at, w: r.atas })),
              creates,
              s.walletAtaPerDay,
              429,
              "wallet_limit",
            )
          : null) ??
        limit(
          byIp.map((r) => ({ created_at: r.created_at, w: 1 })),
          1,
          s.ipTxPerDay,
          429,
          "ip_limit",
        ) ??
        (creates > 0
          ? limit(
              byIp.map((r) => ({ created_at: r.created_at, w: r.atas })),
              creates,
              s.ipAtaPerDay,
              429,
              "ip_limit",
            )
          : null) ??
        limit(
          all.map((r) => ({ created_at: r.created_at, w: r.cost })),
          maxCost,
          s.dailyCapLamports,
          503,
          "daily_cap",
        );
      if (refusal) {
        d.exec("ROLLBACK");
        return refusal;
      }
      const r = d
        .prepare(
          `INSERT INTO txs(created_at, wallet, ip, status, ix_names, ata_creates, max_cost_lamports)
           VALUES (?, ?, ?, 'reserved', ?, ?, ?)`,
        )
        .run(nowS, wallet, ip, c.ixNames.join(","), creates, maxCost);
      d.exec("COMMIT");
      return Number(r.lastInsertRowid);
    } catch (e) {
      try {
        d.exec("ROLLBACK");
      } catch {
        // already rolled back
      }
      throw e;
    }
  }

  function setRow(id: number, status: string, from: string[], error?: string): void {
    const placeholders = from.map(() => "?").join(",");
    getDb()
      .prepare(
        `UPDATE txs SET status = ?, error = COALESCE(?, error) WHERE id = ? AND status IN (${placeholders})`,
      )
      .run(status, error ?? null, id, ...from);
  }

  // ---- §13 ruling 5: duplicates (same message = same transaction signature)
  interface Seen {
    rowId: number;
    refusal?: Reply;
  }
  const seen = new Map<string, Seen>();
  const inflightByMsg = new Map<string, Promise<Reply>>();
  function remember(hash: string, v: Seen): void {
    seen.delete(hash);
    seen.set(hash, v);
    if (seen.size > SEEN_MAX) {
      const oldest = seen.keys().next();
      if (!oldest.done) seen.delete(oldest.value);
    }
  }
  function rowAnswer(rowId: number): Reply | null {
    const row = getDb().prepare("SELECT status, signature FROM txs WHERE id = ?").get(rowId) as
      { status: string; signature: string | null } | undefined;
    if (!row) return null;
    if (["pending", "landed", "failed_onchain"].includes(row.status) && row.signature)
      return { status: 200, body: { status: row.status, signature: row.signature } };
    if (row.status === "reserved")
      // another process holds it (this process tracks its own in flight): ask to retry
      return errorReply(503, "rpc_unavailable", { retry_after_s: 1 });
    if (row.status === "refused") return storedRefusal(rowId);
    return null;
  }
  /** The original refusal of a refused row, from its stored JSON (e.g. after a restart). */
  function storedRefusal(rowId: number): Reply | null {
    const row = getDb().prepare("SELECT error FROM txs WHERE id = ?").get(rowId) as
      { error: string | null } | undefined;
    try {
      const v = JSON.parse(row?.error ?? "null") as Record<string, unknown> | null;
      const status = v?.http_status;
      if (!v || typeof status !== "number" || typeof v.error !== "string") return null;
      const body = Object.fromEntries(
        Object.entries(v).filter(([k]) => k !== "http_status" && k !== "note"),
      );
      return { status, body };
    } catch {
      return null;
    }
  }
  function priorAnswer(hash: string): Reply | null {
    const v = seen.get(hash);
    if (!v) return null;
    if (v.refusal) return v.refusal;
    const a = rowAnswer(v.rowId);
    if (!a) seen.delete(hash);
    return a;
  }

  // ---- §13 ruling 16: refused submissions per wallet / IP, and the global submit rate
  function refusedRows(column: "wallet" | "ip", value: string, nowS: number): number[] {
    const rows = getDb()
      .prepare(
        `SELECT created_at FROM txs WHERE ${column} = ? AND status = 'refused' AND created_at > ?
         ${column === "wallet" ? BLOCKHASH_NOT_WALLET : ""} ORDER BY created_at ASC`,
      )
      .all(value, nowS - DAY_S) as { created_at: number }[];
    return rows.map((r) => r.created_at);
  }
  function refusedLimit(wallet: string, ip: string, nowMs: number): Reply | null {
    const nowS = Math.floor(nowMs / 1000);
    for (const [column, value, max] of [
      ["wallet", wallet, s.walletRefusedPerDay],
      ["ip", ip, s.ipRefusedPerDay],
    ] as const) {
      const rows = refusedRows(column, value, nowS);
      if (rows.length >= max) {
        const oldest = rows[rows.length - max] ?? nowS;
        return errorReply(429, "refused_limit", {
          retry_after_s: Math.max(1, oldest + DAY_S - nowS),
        });
      }
    }
    return null;
  }
  // The global submit window; one IP key may hold at most a quarter of it (audit follow-up).
  const globalSubmits: { t: number; ip: string }[] = [];
  function allowGlobal(nowMs: number, ip: string): Reply | null {
    while (globalSubmits.length > 0 && (globalSubmits[0]?.t ?? 0) <= nowMs - GLOBAL_WINDOW_MS)
      globalSubmits.shift();
    const perIp = Math.max(1, Math.floor(s.globalSubmitsPer10s / 4));
    if (globalSubmits.filter((x) => x.ip === ip).length >= perIp)
      return errorReply(429, "too_many_requests");
    if (globalSubmits.length >= s.globalSubmitsPer10s) return errorReply(503, "busy");
    globalSubmits.push({ t: nowMs, ip });
    return null;
  }

  // ---- POST /submit, steps 3–12
  async function submit(txB64: string, ip: string, nowMs: number): Promise<Reply> {
    const decoded = decodeSubmitted(txB64);
    if (isRefusal(decoded)) return refusalReply(decoded);
    const tx = decoded;
    const signer = checkSigners(tx, { relay: relayKey, roleKeys });
    if (isRefusal(signer)) return refusalReply(signer);
    const hash = createHash("sha256").update(tx.message.serialize()).digest("hex");
    const running = inflightByMsg.get(hash);
    if (running) return running;
    const prior = priorAnswer(hash);
    if (prior) return prior;
    // §13 ruling 16, before any RPC call
    const limited = refusedLimit(signer.toBase58(), ip, nowMs);
    if (limited) return limited;
    const p = processTx(tx, ip, nowMs, hash).finally(() => {
      inflightByMsg.delete(hash);
    });
    inflightByMsg.set(hash, p);
    return p;
  }

  /** §13 ruling 22: one more check 1 s later before answering blockhash_expired. */
  async function blockhashValid(blockhash: string): Promise<boolean> {
    for (let attempt = 0; ; attempt++) {
      const r = await connection.isBlockhashValid(blockhash, { commitment: "confirmed" });
      if (r.value) return true;
      if (attempt >= 1) return false;
      await sleep(BLOCKHASH_RECHECK_MS);
    }
  }

  async function processTx(
    tx: VersionedTransaction,
    ip: string,
    nowMs: number,
    hash: string,
  ): Promise<Reply> {
    // Step 6 reads, then steps 4–7
    let chain: Awaited<ReturnType<typeof readChain>>;
    try {
      chain = await readChain(
        marketsReferenced(tx, { programId, coder }),
        nowMs,
        hasLighthouse(tx),
      );
    } catch (e) {
      logger.error("rpc_failed", { step: "accounts", error: errText(e) });
      return rpcUnavailable();
    }
    if ("status" in chain) return chain;
    const ctx: CheckContext = {
      relay: relayKey,
      programId,
      usdcMint: chain.config.usdc_mint,
      feeVault,
      roleKeys,
      coder,
      markets: chain.markets,
      maxCuPrice: s.maxCuPrice,
      maxSlippageBps: s.maxSlippageBps,
    };
    const c = checkStatic(tx, ctx);
    if (isRefusal(c)) {
      logger.info("refused", { error: c.error, reason: c.reason });
      return refusalReply(c);
    }
    // §13 ruling 34: Lighthouse instructions only while Lighthouse is the reviewed build
    if (chain.lighthouse) return chain.lighthouse;
    const wallet = c.user.toBase58();

    // Step 8 (§13 ruling 22: re-checked once after 1 s)
    try {
      if (!(await blockhashValid(tx.message.recentBlockhash)))
        return errorReply(400, "blockhash_expired");
    } catch (e) {
      logger.error("rpc_failed", { step: "blockhash", error: errText(e) });
      return rpcUnavailable();
    }

    // §13 ruling 16 global submit rate: a slot is taken only by a transaction that passed
    // checkStatic and the blockhash check (audit follow-up), so junk cannot exhaust it.
    const gate = allowGlobal(nowMs, ip);
    if (gate) return gate;

    // Step 9
    try {
      if ((await relayLamports(nowMs)) < s.minLamports) {
        logger.warn("relay_unavailable", { reason: "fee payer below RELAY_MIN_LAMPORTS" });
        return errorReply(503, "relay_unavailable");
      }
    } catch (e) {
      logger.error("rpc_failed", { step: "balance", error: errText(e) });
      return rpcUnavailable();
    }

    // Inputs of steps 10–11: fee, rent, which relay-paid ATAs are missing, relay lamports before
    const creates = c.ataCreatesByRelay.length;
    let fee: number;
    let rent: number;
    let missing: number;
    let before: number;
    try {
      const f = await connection.getFeeForMessage(tx.message, "confirmed");
      if (f.value === null) return errorReply(400, "blockhash_expired");
      fee = f.value;
      rent = await rent165();
      const infos = await connection.getMultipleAccountsInfo(
        [relayKey, ...c.ataCreatesByRelay.map((a) => a.ata)],
        "confirmed",
      );
      before = infos[0]?.lamports ?? 0;
      missing = infos.slice(1).filter((x) => x === null).length;
    } catch (e) {
      logger.error("rpc_failed", { step: "fee", error: errText(e) });
      return rpcUnavailable();
    }
    // §13 ruling 15: every relay-paid create counts and is reserved at full rent
    const maxCost = maxCostLamports(c, fee, rent, missing);

    // Step 10
    const reserved = reserve(wallet, ip, nowMs, c, creates, maxCost);
    if (isRefusal(reserved)) {
      logger.info("refused", { error: reserved.error, wallet });
      return refusalReply(reserved);
    }
    const id = reserved;
    remember(hash, { rowId: id });
    // §13 ruling 27 / review L3: any exception after reserving fails the row and forgets it.
    try {
      return await afterReserve(tx, c, id, hash, wallet, fee, rent, missing, before, maxCost);
    } catch (e) {
      try {
        setRow(id, "failed", ["reserved"], "exception after reserving");
      } catch {
        // the database itself failed; the row is recovered as failed at the next start
      }
      seen.delete(hash);
      throw e;
    }
  }

  async function afterReserve(
    tx: VersionedTransaction,
    c: CheckedTx,
    id: number,
    hash: string,
    wallet: string,
    fee: number,
    rent: number,
    missing: number,
    firstBefore: number,
    maxCost: number,
  ): Promise<Reply> {
    const fail = (step: string, e: unknown): Reply => {
      setRow(id, "failed", ["reserved"], `rpc: ${step}`);
      seen.delete(hash);
      logger.error("rpc_failed", { step, error: errText(e) });
      return rpcUnavailable();
    };
    const refuse = (r: Reply, note: string): Reply => {
      setRow(
        id,
        "refused",
        ["reserved", "pending"],
        JSON.stringify({ http_status: r.status, ...r.body, note }),
      );
      remember(hash, { rowId: id, refusal: r });
      return r;
    };
    /** Nothing sent and not the user's doing (the blockhash): not counted, not remembered. */
    /**
     * BlockhashNotFound at simulation or preflight: refused (counts toward the per-IP refused
     * limit, not the wallet's), and a resubmission of the same bytes gets the same answer.
     */
    const expired = (): Reply => refuse(errorReply(400, "blockhash_expired"), "blockhash");

    // Step 11: simulate exactly what will be sent (relay slot still empty). §13 ruling 23: when
    // only the lamport bound fails, re-read `before` and simulate once more.
    let before = firstBefore;
    for (let attempt = 0; ; attempt++) {
      let sim;
      try {
        sim = await connection.simulateTransaction(tx, {
          sigVerify: false,
          replaceRecentBlockhash: false,
          commitment: "confirmed",
          accounts: { addresses: [relayKey.toBase58()], encoding: "base64" },
        });
      } catch (e) {
        return fail("simulation", e);
      }
      const v = sim.value;
      if (isBlockhashNotFound(v.err)) return expired();
      const acct = v.accounts?.[0];
      // §13 ruling 27: no fee-payer state in the result → the RPC answer is unusable
      if (!acct) return fail("simulation", new Error("simulation result without the fee payer"));
      const after = acct.lamports;
      const units = typeof v.unitsConsumed === "number" ? { unitsConsumed: v.unitsConsumed } : {};
      const sim0 = { err: v.err, ...units, relayLamportsBefore: before, relayLamportsAfter: after };
      if (simulationOk(sim0, c, fee, rent, missing)) break;
      // the same verdict with an unlimited lamport bound: only the bound failed
      const onlyBound = simulationOk(
        { ...sim0, relayLamportsBefore: after },
        c,
        fee,
        rent,
        missing,
      );
      if (onlyBound && attempt === 0) {
        let again: number | undefined;
        try {
          again = (await connection.getMultipleAccountsInfo([relayKey], "confirmed"))[0]?.lamports;
        } catch (e) {
          return fail("balance", e);
        }
        if (again === undefined) return fail("balance", new Error("fee payer account missing"));
        before = again;
        continue;
      }
      const name = programErrorName(v.err, tx, programId, coder);
      logger.info("simulation_failed", { wallet, program_error: name, units: v.unitsConsumed });
      return refuse(
        refusalReply({ status: 400, error: "simulation_failed", program_error: name }),
        "simulation",
      );
    }

    // Step 12: expiry height, sign, store pending, send
    let height: number;
    try {
      height = await connection.getBlockHeight("confirmed");
    } catch (e) {
      return fail("block_height", e);
    }
    const signed = signAsFeePayer(tx, deps.relay);
    const sig0 = signed.signatures[0];
    if (!sig0) return fail("sign", new Error("no signature"));
    const signature = bs58.encode(sig0);
    let changes: number;
    try {
      changes = Number(
        getDb()
          .prepare(
            `UPDATE txs SET status = 'pending', signature = ?, last_valid_block_height = ?
             WHERE id = ? AND status = 'reserved'`,
          )
          .run(signature, height + EXPIRY_BLOCKS, id).changes,
      );
    } catch (e) {
      // §13 ruling 27: only a UNIQUE violation on signature is a duplicate (e.g. another
      // process or a run before a restart already accepted the same transaction)
      if (!isUniqueViolation(e)) throw e;
      setRow(id, "failed", ["reserved"], "duplicate");
      const existing = getDb().prepare("SELECT id FROM txs WHERE signature = ?").get(signature) as
        { id: number } | undefined;
      const a = existing ? rowAnswer(existing.id) : null;
      if (existing && a) remember(hash, { rowId: existing.id });
      else seen.delete(hash);
      return a ?? rpcUnavailable();
    }
    if (changes !== 1) {
      seen.delete(hash);
      logger.error("reservation_lost", { wallet });
      return rpcUnavailable();
    }
    try {
      await connection.sendRawTransaction(signed.serialize(), {
        skipPreflight: false,
        maxRetries: 3,
        preflightCommitment: "confirmed",
      });
    } catch (e) {
      if (isPreflightFailure(e)) {
        if (preflightBlockhashNotFound(e)) {
          logger.warn("send_blockhash_expired", { wallet, signature });
          return expired();
        }
        const name = preflightErrorName(e, tx, programId, coder);
        logger.warn("send_rejected", { wallet, signature, program_error: name });
        return refuse(
          errorReply(422, "send_rejected", name ? { program_error: name } : {}),
          "preflight",
        );
      }
      logger.warn("send_unknown", { wallet, signature, error: errText(e) });
      return { status: 202, body: { status: "pending", signature } };
    }
    logger.info("relayed", {
      wallet,
      signature,
      ix_names: c.ixNames.join(","),
      ata_creates: c.ataCreatesByRelay.length,
      missing_atas: missing,
      max_cost_lamports: maxCost,
    });
    return { status: 200, body: { signature } };
  }

  // ---- sweeper: the faucet's finality rule (§3, §13 ruling 24)
  async function actualCost(signature: string): Promise<number | null> {
    const t = await connection.getTransaction(signature, {
      commitment: "confirmed",
      maxSupportedTransactionVersion: 0,
    });
    const pre = t?.meta?.preBalances[0];
    const post = t?.meta?.postBalances[0];
    return pre !== undefined && post !== undefined ? pre - post : null;
  }

  /** Read through a call, so it is re-evaluated after every await. */
  const stopped = (): boolean => closed || db === null;

  async function sweepOnce(): Promise<void> {
    if (closed || !db) return;
    const rows = getDb()
      .prepare(
        "SELECT id, signature, last_valid_block_height AS lv FROM txs WHERE status = 'pending' AND signature IS NOT NULL ORDER BY id",
      )
      .all() as { id: number; signature: string; lv: number | null }[];
    if (rows.length > 0) {
      // one height per sweep, read before the statuses so anything that landed before it is seen
      const height = await connection.getBlockHeight("confirmed");
      for (let k = 0; k < rows.length; k += STATUS_BATCH) {
        const batch = rows.slice(k, k + STATUS_BATCH);
        let statuses;
        try {
          statuses = (
            await connection.getSignatureStatuses(
              batch.map((r) => r.signature),
              { searchTransactionHistory: true },
            )
          ).value;
        } catch (e) {
          logger.warn("sweep_failed", { step: "statuses", error: errText(e) });
          continue;
        }
        for (const [j, r] of batch.entries()) {
          if (stopped()) return;
          const st = statuses[j] ?? null;
          let status: string | null = null;
          if (st?.err) status = "failed_onchain";
          else if (st?.confirmationStatus === "confirmed" || st?.confirmationStatus === "finalized")
            status = "landed";
          else if (!st && r.lv !== null && height > r.lv + EXPIRY_GRACE_BLOCKS) status = "failed";
          if (status === null) continue;
          let cost: number | null = null;
          if (status !== "failed")
            try {
              cost = await actualCost(r.signature);
            } catch (e) {
              logger.warn("sweep_cost_failed", { id: r.id, error: errText(e) });
            }
          getDb()
            .prepare(
              `UPDATE txs SET status = ?, actual_cost_lamports = COALESCE(?, actual_cost_lamports),
               error = COALESCE(?, error) WHERE id = ? AND status = 'pending'`,
            )
            .run(status, cost, st?.err ? JSON.stringify(st.err) : null, r.id);
          logger.info("tx_resolved", { id: r.id, signature: r.signature, status });
        }
      }
    }
    // landed rows whose actual cost could not be read yet (counted with their maximum meanwhile)
    if (stopped()) return;
    const nowS = Math.floor(now() / 1000);
    const open = getDb()
      .prepare(
        `SELECT id, signature FROM txs WHERE status IN ('landed','failed_onchain')
         AND actual_cost_lamports IS NULL AND signature IS NOT NULL AND created_at > ?`,
      )
      .all(nowS - DAY_S) as { id: number; signature: string }[];
    for (const r of open) {
      try {
        const cost = await actualCost(r.signature);
        if (cost !== null && !stopped())
          getDb()
            .prepare(
              "UPDATE txs SET actual_cost_lamports = ? WHERE id = ? AND actual_cost_lamports IS NULL",
            )
            .run(cost, r.id);
      } catch (e) {
        logger.warn("sweep_failed", { id: r.id, error: errText(e) });
      }
    }
  }

  /** §13 ruling 24: sweeps never overlap; a caller during a sweep waits for the running one. */
  let sweepRunning: Promise<void> | null = null;
  function sweep(): Promise<void> {
    sweepRunning ??= sweepOnce()
      .catch((e: unknown) => {
        logger.warn("sweep_failed", { error: errText(e) });
      })
      .finally(() => {
        sweepRunning = null;
      });
    return sweepRunning;
  }

  // ---- HTTP

  function send(res: http.ServerResponse, r: Reply): void {
    const text = JSON.stringify(r.body);
    res.writeHead(r.status, {
      "content-type": "application/json",
      "content-length": Buffer.byteLength(text),
      "cache-control": "no-store",
    });
    res.end(text);
  }

  function readBody(req: http.IncomingMessage): Promise<{ text: string; tooLarge: boolean }> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let size = 0;
      let tooLarge = false;
      req.on("data", (c: Buffer) => {
        size += c.length;
        if (size > MAX_BODY) tooLarge = true;
        else chunks.push(c);
        if (size > 64 * 1024) req.destroy();
      });
      req.on("end", () => {
        resolve({ text: Buffer.concat(chunks).toString("utf8"), tooLarge });
      });
      req.on("error", reject);
      req.on("aborted", () => {
        reject(new Error("aborted"));
      });
    });
  }

  function clientKey(req: http.IncomingMessage): string {
    const xff = req.headers["x-forwarded-for"];
    return clientIp(
      req.socket.remoteAddress ?? "unknown",
      Array.isArray(xff) ? xff.join(",") : xff,
      trustProxy,
    );
  }

  function spent24h(nowMs: number): number {
    const r = getDb()
      .prepare(
        `SELECT COALESCE(SUM(COALESCE(actual_cost_lamports, max_cost_lamports, 0)), 0) AS s
         FROM txs WHERE status IN ${COUNTED} AND created_at > ?`,
      )
      .get(Math.floor(nowMs / 1000) - DAY_S) as { s: number };
    return r.s;
  }

  async function health(nowMs: number): Promise<Reply> {
    let lamports: number;
    try {
      lamports = await relayLamports(nowMs);
    } catch (e) {
      logger.warn("rpc_failed", { step: "health", error: errText(e) });
      return { status: 503, body: { ok: false, reason: "rpc unavailable" } };
    }
    if (lamports < s.minLamports)
      return { status: 503, body: { ok: false, reason: "fee payer below RELAY_MIN_LAMPORTS" } };
    return {
      status: 200,
      body: {
        ok: true,
        fee_payer_lamports: lamports,
        spent_24h_lamports: spent24h(nowMs),
        daily_cap_lamports: s.dailyCapLamports,
      },
    };
  }

  function info(): Reply {
    return {
      status: 200,
      body: {
        fee_payer: relayKey.toBase58(),
        cluster: deps.cluster,
        program_id: programId.toBase58(),
        max_cu_limit: MAX_CU_LIMIT,
        max_cu_price_micro_lamports: s.maxCuPrice,
        max_slippage_bps: s.maxSlippageBps,
        limits: {
          wallet_tx_per_day: s.walletTxPerDay,
          wallet_ata_per_day: s.walletAtaPerDay,
          ip_tx_per_day: s.ipTxPerDay,
          ip_ata_per_day: s.ipAtaPerDay,
          daily_cap_lamports: s.dailyCapLamports,
        },
      },
    };
  }

  async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const path = new URL(req.url ?? "/", "http://localhost").pathname;
    const method = req.method ?? "GET";
    if (path !== "/submit" && path !== "/info" && path !== "/health") {
      send(res, { status: 404, body: { error: "not_found", message: "No such route." } });
      return;
    }
    const wantMethod = path === "/submit" ? "POST" : "GET";
    if (method !== wantMethod) {
      send(res, {
        status: 405,
        body: { error: "method_not_allowed", message: `Use ${wantMethod}.` },
      });
      return;
    }
    if (path === "/info") {
      send(res, info());
      return;
    }
    if (path === "/health") {
      const nowMs = now();
      if (!allowHealth(clientKey(req), nowMs)) {
        send(res, errorReply(429, "too_many_requests"));
        return;
      }
      send(res, await health(nowMs));
      return;
    }

    // Step 1
    const body = await readBody(req);
    const bad = (): void => {
      send(res, errorReply(400, "bad_request"));
    };
    const ctype = (req.headers["content-type"] ?? "").split(";")[0]?.trim().toLowerCase();
    if (ctype !== "application/json" || body.tooLarge) {
      bad();
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(body.text);
    } catch {
      bad();
      return;
    }
    const txRaw =
      typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
        ? (parsed as { tx?: unknown }).tx
        : undefined;
    if (typeof txRaw !== "string" || !isBase64(txRaw)) {
      bad();
      return;
    }

    // Step 2
    const nowMs = now();
    const ip = clientKey(req);
    if (!allowSubmit(ip, nowMs)) {
      send(res, errorReply(429, "too_many_requests"));
      return;
    }

    send(res, await submit(txRaw, ip, nowMs));
  }

  const server = http.createServer((req, res) => {
    const p = handle(req, res)
      .catch((e: unknown) => {
        if (res.headersSent) {
          res.destroy();
          return;
        }
        logger.error("internal_error", { error: errText(e) });
        send(res, {
          status: 500,
          body: { error: "internal_error", message: "Something went wrong." },
        });
      })
      .finally(() => {
        inflight.delete(p);
      });
    inflight.add(p);
  });
  server.requestTimeout = 60_000;
  server.headersTimeout = 15_000;

  return {
    server,
    async listen(port: number, host = "127.0.0.1"): Promise<number> {
      db = openDb(deps.dbPath);
      db.exec(`CREATE TABLE IF NOT EXISTS txs (
        id INTEGER PRIMARY KEY,
        created_at INTEGER NOT NULL,
        wallet TEXT NOT NULL,
        ip TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN
          ('reserved','pending','landed','failed_onchain','refused','failed')),
        signature TEXT UNIQUE,
        last_valid_block_height INTEGER,
        ix_names TEXT,
        ata_creates INTEGER,
        max_cost_lamports INTEGER,
        actual_cost_lamports INTEGER,
        error TEXT
      );
      CREATE INDEX IF NOT EXISTS txs_wallet ON txs(wallet, created_at);
      CREATE INDEX IF NOT EXISTS txs_ip ON txs(ip, created_at);
      CREATE INDEX IF NOT EXISTS txs_status ON txs(status, created_at);
      CREATE INDEX IF NOT EXISTS txs_created ON txs(created_at);`);
      db.exec(
        "UPDATE txs SET status = 'failed', error = 'crash before sending' WHERE status = 'reserved' AND signature IS NULL",
      );
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host, () => {
          server.off("error", reject);
          resolve();
        });
      });
      if (sweepIntervalMs > 0)
        sweepTimer = setInterval(() => {
          void sweep();
        }, sweepIntervalMs);
      const addr = server.address();
      return typeof addr === "object" && addr !== null ? addr.port : port;
    },
    sweep,
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      if (sweepTimer) clearInterval(sweepTimer);
      sweepTimer = null;
      if (server.listening)
        await new Promise<void>((resolve) => {
          server.close(() => {
            resolve();
          });
          server.closeAllConnections();
        });
      await Promise.allSettled([...inflight]);
      db?.close();
      db = null;
    },
  };
}

/**
 * The optional public `relay` field of the config file. Read here because common's loadConfig does
 * not know it yet (docs/relay.md §1); malformed → refuse.
 */
export function readConfigRelay(path: string): PublicKey | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new RefusalError("config", `config file ${path} is missing or not JSON`);
  }
  const v = (raw as { relay?: unknown } | null)?.relay;
  if (v === undefined) return undefined;
  if (typeof v !== "string" || v === "")
    throw new RefusalError("config", 'config: "relay" is not a base58 public key');
  try {
    return new PublicKey(v);
  } catch {
    throw new RefusalError("config", 'config: "relay" is not a base58 public key');
  }
}

/** A fetch with a timeout, so a hanging RPC cannot hold a request forever. */
function timedFetch(f: typeof globalThis.fetch): typeof globalThis.fetch {
  return (input, init) => f(input, { ...init, signal: AbortSignal.timeout(RPC_TIMEOUT_MS) });
}

function isLoopbackHost(hostname: string): boolean {
  const h = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return h === "localhost" || h === "::1" || /^127\.\d+\.\d+\.\d+$/.test(h);
}

/** §13 ruling 21: https unless the host is loopback; checked before any RPC call. */
function assertRpcScheme(rpcUrl: string | undefined): void {
  if (rpcUrl === undefined) return; // the cluster guard refuses a missing URL
  let u: URL;
  try {
    u = new URL(rpcUrl);
  } catch {
    return; // the cluster guard refuses a malformed URL
  }
  if (u.protocol === "http:" && !isLoopbackHost(u.hostname))
    throw new RefusalError("env", "RELAY_RPC_URL must use https unless the host is loopback");
}

/**
 * docs/relay.md §1 start order: env → config → cluster guard → key → IDL → program check →
 * Config account read → DB → listen. Every refusal is a RefusalError (exit 2). Every log line
 * and any other error passes through the RPC URL redactor (§13 ruling 21).
 */
export async function startRelay(
  env: Record<string, string | undefined>,
  overrides: { logger?: Logger; fetch?: typeof globalThis.fetch; now?: () => number } = {},
): Promise<RelayServer & { port: number }> {
  const s = parseRelayEnv(env);
  const redact = makeRedactor(s.rpcUrl ?? "");
  const logger = redactingLogger(
    overrides.logger ?? createLogger({ level: parseLogLevel(s.logLevel) }),
    redact,
  );
  try {
    return await start(s, logger, overrides);
  } catch (e) {
    if (e instanceof RefusalError) throw e;
    throw new Error(redact(e instanceof Error ? e.message : String(e)));
  }
}

async function start(
  s: RelaySettings,
  logger: Logger,
  overrides: { fetch?: typeof globalThis.fetch; now?: () => number },
): Promise<RelayServer & { port: number }> {
  assertRpcScheme(s.rpcUrl);
  const config: RelayPowConfig = loadConfig(s.configPath);
  const configRelay = readConfigRelay(s.configPath);
  if (configRelay) config.relay = configRelay;

  // The cluster guard runs before any key is read; it is the only RPC use until it passes.
  const cluster = await assertAllowedCluster({
    rpcUrl: s.rpcUrl,
    configCluster: config.cluster,
    fetch: overrides.fetch,
    logger,
  });

  // The relay loads exactly one key (§1, §5): its own.
  const relay = loadKeypairFile(s.keypairPath);
  assertDistinctFromRoles("relay", relay.publicKey, [
    ["admin", config.admin],
    ["the powUSD mint authority", config.powusdMintAuthority],
    ["the faucet wallet", config.faucetWallet],
    ["the keeper", config.keeper],
    ...config.oracleSigners.map((k): [string, PublicKey] => ["an oracle signer", k]),
  ]);
  if (configRelay && !relay.publicKey.equals(configRelay))
    throw new RefusalError("key", "the relay key is not config.relay");

  const idl = loadIdl(s.idlPath, config.programId);
  const layoutProblem = verifyIdlLayout(idl);
  if (layoutProblem) throw new RefusalError("idl", layoutProblem);
  const coder = createCoder(idl);

  const connection = new Connection(s.rpcUrl as string, {
    commitment: "confirmed",
    fetch: timedFetch(overrides.fetch ?? globalThis.fetch),
  });

  let program;
  try {
    program = await connection.getAccountInfo(config.programId, "confirmed");
  } catch {
    throw new RefusalError("program", "cannot read the program account");
  }
  if (!program?.executable) throw new RefusalError("program", "no executable account at programId");

  const configPda = PublicKey.findProgramAddressSync([Buffer.from("config")], config.programId)[0];
  let cfgInfo;
  try {
    cfgInfo = await connection.getAccountInfo(configPda, "confirmed");
  } catch {
    throw new RefusalError("config", "cannot read the on-chain Config account");
  }
  try {
    if (!cfgInfo?.owner.equals(config.programId)) throw new Error("not owned by the program");
    coder.decodeConfig(cfgInfo.data);
  } catch {
    throw new RefusalError("config", "the on-chain Config account is missing or not a Config");
  }

  // §13 ruling 34: at start a changed Lighthouse only warns (plain transactions are unaffected).
  try {
    const [lhProgram, lhData] = await connection.getMultipleAccountsInfo(
      [LIGHTHOUSE_PROGRAM_ID, LIGHTHOUSE_PROGRAMDATA],
      "confirmed",
    );
    const mismatch = lighthouseMismatch(lhProgram, lhData, s.lighthouseDeploySlot);
    if (mismatch !== null)
      logger.warn("lighthouse_upgraded", {
        alert: true,
        at_start: true,
        program: LIGHTHOUSE_PROGRAM_ID.toBase58(),
        expected_deploy_slot: s.lighthouseDeploySlot,
        found: mismatch,
      });
  } catch {
    logger.warn("lighthouse_unreadable", { at_start: true });
  }

  const rs = createRelayServer({
    connection,
    cluster,
    config,
    coder,
    relay,
    dbPath: s.dbPath,
    trustProxy: s.trustProxy,
    logger,
    settings: s,
    ...(overrides.now ? { now: overrides.now } : {}),
  });
  const port = await rs.listen(s.port, s.host);
  logger.info("relay_started", {
    cluster,
    fee_payer: relay.publicKey.toBase58(),
    port,
  });
  return Object.assign(rs, { port });
}
