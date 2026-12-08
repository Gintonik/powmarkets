import http from "node:http";
import type { DatabaseSync } from "node:sqlite";
import { Connection, PublicKey, SystemProgram, Transaction, type Keypair } from "@solana/web3.js";
import {
  AccountLayout,
  MintLayout,
  TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountIdempotentInstruction,
  createMintToCheckedInstruction,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import bs58 from "bs58";
import { assertAllowedCluster } from "../../common/src/cluster.ts";
import { loadConfig, type Cluster, type PowConfig } from "../../common/src/config.ts";
import { openDb } from "../../common/src/db.ts";
import { loadIdl } from "../../common/src/idl.ts";
import { loadKeypairFile } from "../../common/src/keys.ts";
import { createLogger, parseLogLevel, silentLogger, type Logger } from "../../common/src/log.ts";
import { RefusalError } from "../../common/src/refusal.ts";
import { assertDistinctFromRoles } from "../../common/src/roles.ts";
import { isPreflightFailure } from "../../common/src/rpc-errors.ts";
import { clientIp } from "./ip.ts";
import { parseFaucetEnv } from "./settings.ts";

export const CLAIM_AMOUNT = 100_000_000n;
export const SOL_TOPUP_LAMPORTS = 50_000_000;
export const SOL_TOPUP_BELOW_LAMPORTS = 20_000_000;
export const MAX_WALLET_POWUSD = 500_000_000n;
export const MIN_FAUCET_LAMPORTS = 100_000_000;
export const GLOBAL_DAILY_CAP = 50;

const IP_DAILY_LIMIT = 3;
const DAY_S = 86_400;
const RATE_WINDOW_MS = 600_000;
const RATE_MAX = 20;
const HEALTH_RATE_MAX = 60;
/** E2: a never-landed claim is written off this many blocks after last_valid_block_height. */
const EXPIRY_GRACE_BLOCKS = 150;
const BALANCE_CACHE_MS = 60_000;
const MAX_BODY = 1024;
const COUNTED = "('reserved','pending','minted')";
const POLL_MS = 300;
const SYSTEM_PROGRAM = "11111111111111111111111111111111";

/** D9: program IDs and sysvars that are never a user wallet. */
const WELL_KNOWN_ADDRESSES = [
  SYSTEM_PROGRAM,
  "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
  "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb",
  "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL",
  "ComputeBudget111111111111111111111111111111",
  "Ed25519SigVerify111111111111111111111111111",
  "SysvarC1ock11111111111111111111111111111111",
  "SysvarRent111111111111111111111111111111111",
  "Sysvar1nstructions1111111111111111111111111",
  "SysvarEpochSchedu1e111111111111111111111111",
  "SysvarS1otHashes111111111111111111111111111",
  "SysvarStakeHistory1111111111111111111111111",
  "SysvarRecentB1ockHashes11111111111111111111",
  "SysvarS1otHistory11111111111111111111111111",
  "SysvarFees111111111111111111111111111111111",
  "SysvarRewards111111111111111111111111111111",
  "SysvarEpochRewards1111111111111111111111111",
  "SysvarLastRestartS1ot1111111111111111111111",
];

export interface FaucetDeps {
  connection: Connection;
  cluster: Cluster;
  config: PowConfig;
  mintAuthority: Keypair;
  faucetWallet: Keypair;
  dbPath: string;
  now?: () => number;
  trustProxy?: boolean;
  allowedOrigin?: string;
  /** Claims per rolling 24 h across everyone (FAUCET_DAILY_CAP); default GLOBAL_DAILY_CAP. */
  dailyCap?: number;
  logger?: Logger;
  confirmTimeoutMs?: number;
  sweepIntervalMs?: number;
}

export interface FaucetServer {
  readonly server: http.Server;
  listen(port: number, host?: string): Promise<number>;
  sweep(): Promise<void>;
  close(): Promise<void>;
}

class HttpError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryAfterS?: number;
  constructor(status: number, code: string, message: string, retryAfterS?: number) {
    super(message);
    this.status = status;
    this.code = code;
    if (retryAfterS !== undefined) this.retryAfterS = retryAfterS;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function errText(e: unknown): string {
  const m = e instanceof Error ? e.message : String(e);
  return m.replaceAll(/\s+/g, " ").slice(0, 300);
}

/** Whole seconds until `expiresAtS` (unix seconds), on the same whole-second clock as created_at. */
function retryAfter(expiresAtS: number, nowMs: number): number {
  return Math.max(1, expiresAtS - Math.floor(nowMs / 1000));
}

export function createServer(deps: FaucetDeps): FaucetServer {
  const { connection, config, mintAuthority, faucetWallet } = deps;
  const now = deps.now ?? Date.now;
  const logger = deps.logger ?? silentLogger;
  const trustProxy = deps.trustProxy ?? false;
  const dailyCap = deps.dailyCap ?? GLOBAL_DAILY_CAP;
  const confirmTimeoutMs = deps.confirmTimeoutMs ?? 30_000;
  const sweepIntervalMs = deps.sweepIntervalMs ?? 30_000;
  const mint = config.powusdMint;

  let db: DatabaseSync | null = null;
  let sweepTimer: NodeJS.Timeout | null = null;
  let closed = false;
  const inflight = new Set<Promise<unknown>>();

  const getDb = (): DatabaseSync => {
    if (!db) throw new Error("faucet is not listening yet");
    return db;
  };

  // ---- in-memory request rate (check 2): per client key, timestamps in ms.
  const hits = new Map<string, number[]>();
  const healthHits = new Map<string, number[]>(); // E3: /health has its own bucket
  let hitCalls = 0;
  function allowRequest(
    key: string,
    nowMs: number,
    bucket: Map<string, number[]> = hits,
    max: number = RATE_MAX,
  ): boolean {
    if (++hitCalls % 500 === 0) {
      for (const m of [hits, healthHits])
        for (const [k, v] of m) {
          if (v.every((t) => t <= nowMs - RATE_WINDOW_MS)) m.delete(k);
        }
    }
    const recent = (bucket.get(key) ?? []).filter((t) => t > nowMs - RATE_WINDOW_MS);
    if (recent.length >= max) {
      bucket.set(key, recent);
      return false;
    }
    recent.push(nowMs);
    bucket.set(key, recent);
    return true;
  }

  // ---- faucet wallet balance (check 4), cached for 60 s on the server clock.
  let balanceCache: { lamports: number; at: number } | null = null;
  let balanceInflight: Promise<number> | null = null;
  async function faucetLamports(nowMs: number): Promise<number> {
    if (balanceCache && nowMs - balanceCache.at < BALANCE_CACHE_MS && nowMs >= balanceCache.at)
      return balanceCache.lamports;
    // Concurrent callers share one RPC call (D7).
    balanceInflight ??= connection
      .getBalance(faucetWallet.publicKey, "confirmed")
      .then((lamports) => {
        balanceCache = { lamports, at: nowMs };
        return lamports;
      })
      .finally(() => {
        balanceInflight = null;
      });
    return balanceInflight;
  }

  function countedSince(nowMs: number): number {
    const r = getDb()
      .prepare(`SELECT COUNT(*) AS c FROM claims WHERE status IN ${COUNTED} AND created_at + ? > ?`)
      .get(DAY_S, Math.floor(nowMs / 1000)) as { c: number };
    return r.c;
  }

  /** created_at (seconds) of counted claims in the window, oldest first. */
  function windowClaims(column: "wallet" | "ip" | null, value: string, nowMs: number): number[] {
    const where = column ? `${column} = ? AND ` : "";
    const sql = `SELECT created_at FROM claims WHERE ${where}status IN ${COUNTED}
      AND created_at + ? > ? ORDER BY created_at ASC`;
    const nowS = Math.floor(nowMs / 1000);
    const args = column ? [value, DAY_S, nowS] : [DAY_S, nowS];
    const rows = getDb()
      .prepare(sql)
      .all(...args) as { created_at: number }[];
    return rows.map((r) => r.created_at);
  }

  /** Check 5, one BEGIN IMMEDIATE transaction. Returns the reserved row id. */
  function reserve(wallet: string, ip: string, nowMs: number): number {
    const d = getDb();
    d.exec("BEGIN IMMEDIATE");
    try {
      const inProgress = d
        .prepare("SELECT 1 AS x FROM claims WHERE wallet = ? AND status IN ('reserved','pending')")
        .get(wallet);
      if (inProgress)
        throw new HttpError(
          409,
          "claim_in_progress",
          "A claim for this wallet is already running.",
        );

      const byWallet = windowClaims("wallet", wallet, nowMs);
      if (byWallet.length > 0)
        throw new HttpError(
          429,
          "wallet_cooldown",
          "This wallet already claimed in the last 24 hours.",
          retryAfter((byWallet[byWallet.length - 1] as number) + DAY_S, nowMs),
        );

      const byIp = windowClaims("ip", ip, nowMs);
      if (byIp.length >= IP_DAILY_LIMIT)
        throw new HttpError(
          429,
          "ip_limit",
          "Too many claims from this connection today.",
          retryAfter((byIp[byIp.length - IP_DAILY_LIMIT] as number) + DAY_S, nowMs),
        );

      const all = windowClaims(null, "", nowMs);
      if (all.length >= dailyCap)
        throw new HttpError(
          503,
          "daily_cap",
          "The faucet reached its daily limit. Try again later.",
          retryAfter((all[all.length - dailyCap] as number) + DAY_S, nowMs),
        );

      const r = d
        .prepare("INSERT INTO claims(wallet, ip, created_at, status) VALUES (?, ?, ?, 'reserved')")
        .run(wallet, ip, Math.floor(nowMs / 1000));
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

  function setRow(id: number, status: string, error?: string): void {
    getDb()
      .prepare(
        "UPDATE claims SET status = ?, error = COALESCE(?, error) WHERE id = ? AND status IN ('reserved','pending')",
      )
      .run(status, error ?? null, id);
  }

  async function powusdBalance(owner: PublicKey): Promise<bigint> {
    const res = await connection.getTokenAccountsByOwner(owner, { mint }, "confirmed");
    let sum = 0n;
    for (const a of res.value) sum += AccountLayout.decode(a.account.data).amount;
    return sum;
  }

  const refusedAddresses = new Set<string>(
    [
      faucetWallet.publicKey.toBase58(),
      mintAuthority.publicKey.toBase58(),
      config.powusdMint.toBase58(),
      config.programId.toBase58(),
      config.admin.toBase58(),
      ...WELL_KNOWN_ADDRESSES,
    ].filter((x) => x !== ""),
  );

  function parseWallet(raw: string): PublicKey | null {
    let bytes: Uint8Array;
    try {
      bytes = bs58.decode(raw);
    } catch {
      return null;
    }
    if (bytes.length !== 32 || !PublicKey.isOnCurve(bytes)) return null;
    const pk = new PublicKey(bytes);
    if (refusedAddresses.has(pk.toBase58())) return null;
    return pk;
  }

  type Reply = { status: number; body: Record<string, unknown> };

  async function claim(wallet: PublicKey, ip: string, nowMs: number): Promise<Reply> {
    // Check 4
    let lamports: number;
    try {
      lamports = await faucetLamports(nowMs);
    } catch (e) {
      logger.error("rpc_failed", { step: "faucet_balance", error: errText(e) });
      throw new HttpError(503, "rpc_unavailable", "The network is not reachable right now.");
    }
    if (lamports < MIN_FAUCET_LAMPORTS)
      throw new HttpError(503, "faucet_unavailable", "The faucet is out of funds right now.");

    // Check 5
    const w = wallet.toBase58();
    const id = reserve(w, ip, nowMs);

    // Check 6a (wallet account type) and 6b (powUSD balance)
    let topUp = false;
    try {
      const info = await connection.getAccountInfo(wallet, "confirmed");
      if (
        info &&
        (!info.owner.equals(SystemProgram.programId) || info.executable || info.data.length > 0)
      ) {
        setRow(id, "refused", "wallet_not_plain_account");
        throw new HttpError(400, "invalid_wallet", "That is not a valid wallet address.");
      }
      const tokens = await powusdBalance(wallet);
      if (tokens > MAX_WALLET_POWUSD) {
        setRow(id, "refused", "balance_too_high");
        throw new HttpError(403, "balance_too_high", "This wallet already holds enough powUSD.");
      }
      topUp = (info?.lamports ?? 0) < SOL_TOPUP_BELOW_LAMPORTS;
    } catch (e) {
      if (e instanceof HttpError) throw e;
      setRow(id, "failed", `rpc: ${errText(e)}`);
      logger.error("rpc_failed", { step: "wallet_checks", error: errText(e) });
      throw new HttpError(503, "rpc_unavailable", "The network is not reachable right now.");
    }

    // Check 7: one atomic transaction.
    const ata = getAssociatedTokenAddressSync(mint, wallet);
    const tx = new Transaction();
    tx.add(
      createAssociatedTokenAccountIdempotentInstruction(faucetWallet.publicKey, ata, wallet, mint),
      createMintToCheckedInstruction(mint, ata, mintAuthority.publicKey, CLAIM_AMOUNT, 6),
    );
    if (topUp)
      tx.add(
        SystemProgram.transfer({
          fromPubkey: faucetWallet.publicKey,
          toPubkey: wallet,
          lamports: SOL_TOPUP_LAMPORTS,
        }),
      );
    let lastValid: number;
    try {
      const bh = await connection.getLatestBlockhash("confirmed");
      tx.recentBlockhash = bh.blockhash;
      lastValid = bh.lastValidBlockHeight;
    } catch (e) {
      setRow(id, "failed", `rpc: ${errText(e)}`);
      logger.error("rpc_failed", { step: "blockhash", error: errText(e) });
      throw new HttpError(503, "rpc_unavailable", "The network is not reachable right now.");
    }
    tx.feePayer = faucetWallet.publicKey;
    tx.sign(faucetWallet, mintAuthority);
    const signature = bs58.encode(tx.signature as Buffer);
    const solSent = topUp ? SOL_TOPUP_LAMPORTS : 0;
    const marked = getDb()
      .prepare(
        `UPDATE claims SET status = 'pending', signature = ?, last_valid_block_height = ?,
         sol_sent_lamports = ? WHERE id = ? AND status = 'reserved'`,
      )
      .run(signature, lastValid, solSent, id);
    if (Number(marked.changes) !== 1) {
      // I8: the reservation is gone (e.g. recovered as failed); never send without it.
      logger.error("reservation_lost", { wallet: w });
      throw new HttpError(503, "rpc_unavailable", "Please try again.");
    }

    const pending = (): Reply => ({ status: 202, body: { status: "pending", signature } });
    const minted = (): Reply => ({
      status: 200,
      body: {
        status: "minted",
        signature,
        token_account: ata.toBase58(),
        amount: CLAIM_AMOUNT.toString(),
        sol_sent_lamports: String(solSent),
      },
    });
    try {
      await connection.sendRawTransaction(tx.serialize(), { preflightCommitment: "confirmed" });
    } catch (e) {
      if (isPreflightFailure(e)) {
        // D3 (i): a transaction or program error at preflight; nothing was sent.
        setRow(id, "failed", `send: ${errText(e)}`);
        logger.error("mint_rejected", { wallet: w, error: errText(e) });
        throw new HttpError(502, "mint_failed", "The mint was rejected. Nothing was sent.");
      }
      // Any other send error: it may have reached the network. Stays pending; the sweeper decides.
      logger.warn("send_unknown", { wallet: w, signature, error: errText(e) });
      return pending();
    }

    const started = Date.now();
    for (;;) {
      try {
        const st = (await connection.getSignatureStatuses([signature])).value[0];
        if (st?.err) {
          setRow(id, "failed", `landed with error: ${JSON.stringify(st.err)}`);
          throw new HttpError(502, "mint_failed", "The mint failed on the network.");
        }
        if (
          st &&
          (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized")
        ) {
          markMinted(id);
          logger.info("claim_minted", { wallet: w, signature, sol_sent_lamports: solSent });
          return minted();
        }
        const verdict = await expiryVerdict(signature, lastValid);
        if (verdict === "minted") {
          markMinted(id);
          return minted();
        }
        if (verdict === "failed") {
          setRow(id, "failed", "blockhash expired, never landed");
          throw new HttpError(502, "mint_failed", "The mint did not go through. Nothing was sent.");
        }
      } catch (e) {
        if (e instanceof HttpError) throw e;
        logger.warn("confirm_poll_failed", { signature, error: errText(e) });
      }
      if (Date.now() - started >= confirmTimeoutMs) return pending();
      await sleep(POLL_MS);
    }
  }

  function markMinted(id: number): void {
    getDb()
      .prepare(
        "UPDATE claims SET status = 'minted' WHERE id = ? AND status IN ('reserved','pending')",
      )
      .run(id);
  }

  /**
   * D3 (ii)/E2: `failed` only once the block height is past last_valid_block_height + 150 AND a
   * history search finds nothing. The height is read first, so anything that landed before it expired is
   * visible to the search.
   */
  async function expiryVerdict(
    signature: string,
    lastValid: number | null,
  ): Promise<"minted" | "failed" | "wait"> {
    if (lastValid === null) return "wait";
    const height = await connection.getBlockHeight("confirmed");
    if (height <= lastValid) return "wait";
    const st = (
      await connection.getSignatureStatuses([signature], { searchTransactionHistory: true })
    ).value[0];
    if (st?.err) return "failed"; // landed and failed on chain: nothing was minted
    if (st && (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized"))
      return "minted";
    if (st) return "wait"; // seen (e.g. processed) without an error: it may still land
    return height > lastValid + EXPIRY_GRACE_BLOCKS ? "failed" : "wait";
  }

  async function sweep(): Promise<void> {
    if (closed || !db) return;
    const rows = getDb()
      .prepare(
        "SELECT id, signature, last_valid_block_height AS lv FROM claims WHERE status = 'pending' AND signature IS NOT NULL",
      )
      .all() as { id: number; signature: string; lv: number | null }[];
    for (const r of rows) {
      try {
        const st = (
          await connection.getSignatureStatuses([r.signature], { searchTransactionHistory: true })
        ).value[0];
        if (st?.err) {
          setRow(r.id, "failed", `landed with error: ${JSON.stringify(st.err)}`);
          logger.info("claim_resolved", { id: r.id, status: "failed" });
        } else if (
          st &&
          (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized")
        ) {
          markMinted(r.id);
          logger.info("claim_resolved", { id: r.id, status: "minted" });
        } else {
          const verdict = await expiryVerdict(r.signature, r.lv);
          if (verdict === "failed") {
            setRow(r.id, "failed", "blockhash expired, never landed");
            logger.info("claim_resolved", { id: r.id, status: "failed" });
          } else if (verdict === "minted") {
            markMinted(r.id);
            logger.info("claim_resolved", { id: r.id, status: "minted" });
          }
        }
      } catch (e) {
        logger.warn("sweep_failed", { id: r.id, error: errText(e) });
      }
    }
  }

  // ---- HTTP

  const corsHeaders = (req: http.IncomingMessage): Record<string, string> =>
    deps.allowedOrigin !== undefined && req.headers.origin === deps.allowedOrigin
      ? {
          "access-control-allow-origin": deps.allowedOrigin,
          vary: "Origin",
          "access-control-allow-methods": "GET, POST, OPTIONS",
          "access-control-allow-headers": "content-type",
        }
      : {};

  function send(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    status: number,
    body: Record<string, unknown>,
  ): void {
    const text = JSON.stringify(body);
    res.writeHead(status, {
      "content-type": "application/json",
      "content-length": Buffer.byteLength(text),
      "cache-control": "no-store",
      ...corsHeaders(req),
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

  async function health(): Promise<Reply> {
    let lamports: number;
    try {
      lamports = await faucetLamports(now());
    } catch {
      return { status: 503, body: { ok: false, reason: "rpc unavailable" } };
    }
    if (lamports < MIN_FAUCET_LAMPORTS)
      return { status: 503, body: { ok: false, reason: "faucet wallet below 0.1 SOL" } };
    return {
      status: 200,
      body: {
        ok: true,
        cluster: deps.cluster,
        mint: mint.toBase58(),
        mint_authority: mintAuthority.publicKey.toBase58(),
        faucet_wallet: faucetWallet.publicKey.toBase58(),
        faucet_wallet_lamports: lamports,
        claims_24h: countedSince(now()),
        daily_cap: dailyCap,
      },
    };
  }

  async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const path = new URL(req.url ?? "/", "http://localhost").pathname;
    const method = req.method ?? "GET";

    if (path !== "/faucet" && path !== "/health") {
      send(req, res, 404, { error: "not_found", message: "No such route." });
      return;
    }
    if (method === "OPTIONS" && Object.keys(corsHeaders(req)).length > 0) {
      res.writeHead(204, { ...corsHeaders(req), "access-control-max-age": "600" });
      res.end();
      return;
    }
    if (path === "/health") {
      if (method !== "GET") {
        send(req, res, 405, { error: "method_not_allowed", message: "Use GET." });
        return;
      }
      // D7: same request-rate limit as claims; the balance comes from the 60 s cache.
      if (!allowRequest(clientKey(req), now(), healthHits, HEALTH_RATE_MAX))
        throw new HttpError(429, "too_many_requests", "Too many requests. Slow down.");
      const r = await health();
      send(req, res, r.status, r.body);
      return;
    }
    if (method !== "POST") {
      send(req, res, 405, { error: "method_not_allowed", message: "Use POST." });
      return;
    }

    // Check 1
    const body = await readBody(req);
    const badRequest = (m: string): HttpError => new HttpError(400, "bad_request", m);
    const ctype = (req.headers["content-type"] ?? "").split(";")[0]?.trim().toLowerCase();
    if (ctype !== "application/json") throw badRequest("Content-Type must be application/json.");
    if (body.tooLarge) throw badRequest("Request body is too large.");
    let parsed: unknown;
    try {
      parsed = JSON.parse(body.text);
    } catch {
      throw badRequest("Body must be valid JSON.");
    }
    const walletRaw =
      typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
        ? (parsed as { wallet?: unknown }).wallet
        : undefined;
    if (typeof walletRaw !== "string") throw badRequest('Body must be {"wallet":"<address>"}.');

    // Check 2
    const nowMs = now();
    const ip = clientKey(req);
    if (!allowRequest(ip, nowMs))
      throw new HttpError(429, "too_many_requests", "Too many requests. Slow down.");

    // Check 3
    const wallet = parseWallet(walletRaw);
    if (!wallet) throw new HttpError(400, "invalid_wallet", "That is not a valid wallet address.");

    const r = await claim(wallet, ip, nowMs);
    send(req, res, r.status, r.body);
  }

  const server = http.createServer((req, res) => {
    const p = handle(req, res)
      .catch((e: unknown) => {
        if (res.headersSent) {
          res.destroy();
          return;
        }
        if (e instanceof HttpError) {
          send(req, res, e.status, {
            error: e.code,
            message: e.message,
            ...(e.retryAfterS !== undefined ? { retry_after_s: e.retryAfterS } : {}),
          });
          return;
        }
        logger.error("internal_error", { error: errText(e) });
        send(req, res, 500, { error: "internal_error", message: "Something went wrong." });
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
      db.exec(`CREATE TABLE IF NOT EXISTS claims (
        id INTEGER PRIMARY KEY,
        wallet TEXT NOT NULL,
        ip TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('reserved','pending','minted','refused','failed')),
        signature TEXT,
        last_valid_block_height INTEGER,
        sol_sent_lamports INTEGER NOT NULL DEFAULT 0,
        error TEXT
      );
      CREATE UNIQUE INDEX IF NOT EXISTS claims_one_open_per_wallet
        ON claims(wallet) WHERE status IN ('reserved','pending');
      CREATE INDEX IF NOT EXISTS claims_ip ON claims(ip, created_at);
      CREATE INDEX IF NOT EXISTS claims_wallet ON claims(wallet, created_at);`);
      db.exec(
        "UPDATE claims SET status = 'failed', error = 'crash before sending' WHERE status = 'reserved' AND signature IS NULL",
      );
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host, () => {
          server.off("error", reject);
          resolve();
        });
      });
      if (sweepIntervalMs > 0) {
        sweepTimer = setInterval(() => {
          void sweep();
        }, sweepIntervalMs);
      }
      const addr = server.address();
      return typeof addr === "object" && addr !== null ? addr.port : port;
    },
    sweep,
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      if (sweepTimer) clearInterval(sweepTimer);
      sweepTimer = null;
      if (server.listening) {
        await new Promise<void>((resolve) => {
          server.close(() => {
            resolve();
          });
          server.closeAllConnections();
        });
      }
      await Promise.allSettled([...inflight]);
      db?.close();
      db = null;
    },
  };
}

const MINT_REFUSAL = "mint check failed";

/** All start checks of docs/services.md §1 and §3.1, then listens on FAUCET_HOST:FAUCET_PORT. */
export async function startFaucet(
  env: Record<string, string | undefined>,
  overrides: {
    logger?: Logger;
    fetch?: typeof globalThis.fetch;
    now?: () => number;
    confirmTimeoutMs?: number;
    sweepIntervalMs?: number;
  } = {},
): Promise<FaucetServer & { port: number }> {
  const s = parseFaucetEnv(env);
  const logger = overrides.logger ?? createLogger({ level: parseLogLevel(s.logLevel) });
  const config = loadConfig(s.configPath);

  // Cluster guard: the first and only RPC use before the checks below pass.
  const cluster = await assertAllowedCluster({
    rpcUrl: s.rpcUrl,
    configCluster: config.cluster,
    fetch: overrides.fetch,
    logger,
  });

  // Key rules (§1.2, D14): exactly two keys, each distinct from every other role key.
  const mintAuthority = loadKeypairFile(s.mintAuthorityPath);
  const faucetWallet = loadKeypairFile(s.walletPath);
  if (mintAuthority.publicKey.equals(faucetWallet.publicKey))
    throw new RefusalError("key", "the mint-authority and faucet-wallet keys must differ");
  if (!mintAuthority.publicKey.equals(config.powusdMintAuthority))
    throw new RefusalError("key", "the mint-authority key is not config.powusdMintAuthority");
  if (config.faucetWallet && !faucetWallet.publicKey.equals(config.faucetWallet))
    throw new RefusalError("key", "the faucet-wallet key is not config.faucetWallet");
  const oracleRoles = config.oracleSigners.map((k): [string, PublicKey] => ["an oracle signer", k]);
  assertDistinctFromRoles("mint-authority", mintAuthority.publicKey, [
    ["admin", config.admin],
    ["the keeper", config.keeper],
    ...oracleRoles,
  ]);
  assertDistinctFromRoles("faucet-wallet", faucetWallet.publicKey, [
    ["admin", config.admin],
    ["the powUSD mint authority", config.powusdMintAuthority],
    ["the keeper", config.keeper],
    ...oracleRoles,
  ]);

  loadIdl(s.idlPath, config.programId);
  const connection = new Connection(s.rpcUrl as string, {
    commitment: "confirmed",
    fetch: overrides.fetch,
  });

  let program;
  try {
    program = await connection.getAccountInfo(config.programId, "confirmed");
  } catch {
    throw new RefusalError("program", "cannot read the program account");
  }
  if (!program?.executable) throw new RefusalError("program", "no executable account at programId");

  // Mint checks (§3.1).
  let info;
  try {
    info = await connection.getAccountInfo(config.powusdMint, "confirmed");
  } catch {
    throw new RefusalError("mint", `${MINT_REFUSAL}: cannot read the mint account`);
  }
  if (!info || !info.owner.equals(TOKEN_PROGRAM_ID) || info.data.length < MintLayout.span)
    throw new RefusalError("mint", `${MINT_REFUSAL}: no SPL token mint at powusdMint`);
  const m = MintLayout.decode(info.data.subarray(0, MintLayout.span));
  if (!m.isInitialized) throw new RefusalError("mint", `${MINT_REFUSAL}: mint not initialized`);
  if (m.decimals !== 6) throw new RefusalError("mint", `${MINT_REFUSAL}: decimals must be 6`);
  if (m.freezeAuthorityOption !== 0)
    throw new RefusalError("mint", `${MINT_REFUSAL}: mint has a freeze authority`);
  if (m.mintAuthorityOption !== 1 || !m.mintAuthority.equals(mintAuthority.publicKey))
    throw new RefusalError("mint", `${MINT_REFUSAL}: mint authority is not the loaded key`);

  const fs = createServer({
    connection,
    cluster,
    config,
    mintAuthority,
    faucetWallet,
    dbPath: s.dbPath,
    now: overrides.now,
    trustProxy: s.trustProxy,
    allowedOrigin: s.allowedOrigin,
    dailyCap: s.dailyCap,
    logger,
    confirmTimeoutMs: overrides.confirmTimeoutMs,
    sweepIntervalMs: overrides.sweepIntervalMs,
  });
  const port = await fs.listen(s.port, s.host);
  return Object.assign(fs, { port });
}
