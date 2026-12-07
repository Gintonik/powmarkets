// docs/webapp.md §4.6 (W14): nicknames set by a signed message, checks 3–12 in order.
import { createPublicKey, verify } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { PublicKey } from "@solana/web3.js";
import bs58 from "bs58";

export const NICKNAME_RE = /^[A-Za-z0-9_]{3,20}$/;

const RESERVED_WORDS = [
  "admin",
  "pow",
  "powmarket",
  "powmarkets",
  "official",
  "support",
  "moderator",
  "mod",
  "team",
  "staff",
  "system",
  "keeper",
  "faucet",
  "relay",
  "oracle",
] as const;

const FRESH_PAST_S = 600;
const FRESH_FUTURE_S = 60;
const HOLD_S = 7 * 86_400;
const COOLDOWN_S = 86_400;
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

const SKELETON_MAP: Record<string, string> = {
  "0": "o",
  "1": "l",
  i: "l",
  "3": "e",
  "4": "a",
  "5": "s",
  "7": "t",
  _: "",
};

/** Lowercase; 0→o, 1→l, i→l, 3→e, 4→a, 5→s, 7→t; `_` removed; then rn→m. */
export function skeleton(nick: string): string {
  let out = "";
  for (const ch of nick.toLowerCase()) out += SKELETON_MAP[ch] ?? ch;
  return out.replaceAll("rn", "m");
}

export const RESERVED_SKELETON_PARTS: readonly string[] = RESERVED_WORDS.map(skeleton);
const LONG_RESERVED = RESERVED_SKELETON_PARTS.filter((w) => w.length >= 5);

/** §4.6 step 9 tokens: split only at `_` and at lower→upper case changes (digits have no case). */
export function nameTokens(nick: string): string[] {
  const tokens: string[] = [];
  let cur = "";
  let lastLower = false;
  for (const ch of nick) {
    if (ch === "_") {
      if (cur !== "") tokens.push(cur);
      cur = "";
      lastLower = false;
      continue;
    }
    const isUpper = ch >= "A" && ch <= "Z";
    const isLower = ch >= "a" && ch <= "z";
    if (isUpper && lastLower && cur !== "") {
      tokens.push(cur);
      cur = "";
    }
    cur += ch;
    if (isUpper) lastLower = false;
    else if (isLower) lastLower = true;
  }
  if (cur !== "") tokens.push(cur);
  return tokens;
}

/**
 * Each token, and each pair of adjacent tokens joined, is compared by its skeleton and by the
 * skeleton with trailing digits removed (`Mod3`, `Keeper1` reserved; `Steam3`, `Modern` allowed).
 */
function isReserved(nick: string): boolean {
  const t = nameTokens(nick);
  const units = [...t, ...t.slice(1).map((x, i) => `${t[i] ?? ""}${x}`)];
  if (
    units.some((u) =>
      [skeleton(u), skeleton(u.replace(/[0-9]+$/, ""))].some((c) =>
        RESERVED_SKELETON_PARTS.includes(c),
      ),
    )
  )
    return true;
  // §13 ruling 12: the whole-name skeleton (leading and trailing digits removed) may not start or
  // end with a reserved skeleton of ≥ 5 characters.
  const whole = skeleton(nick.replace(/^[0-9]+|[0-9]+$/g, ""));
  return LONG_RESERVED.some((w) => whole.startsWith(w) || whole.endsWith(w));
}

/** The exact v1 bytes (UTF-8, LF line ends, final LF). */
export function nicknameMessage(a: {
  domain: string;
  cluster: string;
  wallet: string;
  nickname: string;
  issuedAt: number;
}): Uint8Array {
  return Buffer.from(
    `pow.markets nickname v1\ndomain: ${a.domain}\ncluster: ${a.cluster}\nwallet: ${a.wallet}\n` +
      `nickname: ${a.nickname}\nissued_at: ${a.issuedAt}\n`,
    "utf8",
  );
}

export type NicknameError =
  | "bad_request"
  | "bad_origin"
  | "too_many_requests"
  | "invalid_wallet"
  | "invalid_nickname"
  | "stale_message"
  | "bad_signature"
  | "hidden_wallet"
  | "reserved_name"
  | "blocked_name"
  | "nickname_taken"
  | "change_cooldown";

export interface NicknameRequest {
  wallet: string;
  nickname: string;
  issued_at: number;
  signature: string;
}

export type NicknameResult =
  { ok: true; nickname: string } | { ok: false; error: NicknameError; retry_after_s?: number };

function decode58(s: string): Uint8Array | null {
  try {
    return bs58.decode(s);
  } catch {
    return null;
  }
}

function verifyEd25519(sig: Uint8Array, msg: Uint8Array, pubkey: Uint8Array): boolean {
  try {
    const key = createPublicKey({
      key: Buffer.concat([ED25519_SPKI_PREFIX, pubkey]),
      format: "der",
      type: "spki",
    });
    return verify(null, msg, key, sig);
  } catch {
    return false;
  }
}

export function createNicknameStore(
  db: DatabaseSync,
  opts: {
    now?: () => number;
    blockedWords: string[];
    roleKeys: PublicKey[];
    domain: string;
    cluster: string;
  },
) {
  const now = opts.now ?? Date.now;
  const nowS = (): number => Math.floor(now() / 1000);
  const roles = new Set(opts.roleKeys.map((k) => k.toBase58()));
  const blocked = opts.blockedWords.map(skeleton).filter((w) => w !== "");

  db.exec(`CREATE TABLE IF NOT EXISTS nicknames (
    wallet TEXT PRIMARY KEY,
    nickname TEXT NOT NULL,
    skeleton TEXT NOT NULL UNIQUE,
    issued_at INTEGER NOT NULL,
    message TEXT NOT NULL,
    signature TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS nickname_wallets (
    wallet TEXT PRIMARY KEY,
    last_issued_at INTEGER,
    hidden INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS nickname_history (
    id INTEGER PRIMARY KEY,
    wallet TEXT NOT NULL,
    nickname TEXT NOT NULL,
    skeleton TEXT NOT NULL,
    issued_at INTEGER NOT NULL,
    message TEXT NOT NULL,
    signature TEXT NOT NULL,
    released_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS nickname_history_skeleton ON nickname_history(skeleton, released_at);`);

  interface Row {
    wallet: string;
    nickname: string;
    skeleton: string;
    issued_at: number;
    message: string;
    signature: string;
    updated_at: number;
  }
  const q = {
    current: db.prepare("SELECT * FROM nicknames WHERE wallet = ?"),
    walletState: db.prepare("SELECT last_issued_at, hidden FROM nickname_wallets WHERE wallet = ?"),
    history: db.prepare(
      `INSERT INTO nickname_history (wallet, nickname, skeleton, issued_at, message, signature, released_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ),
    remove: db.prepare("DELETE FROM nicknames WHERE wallet = ?"),
    holder: db.prepare("SELECT wallet FROM nicknames WHERE skeleton = ?"),
    held: db.prepare(
      "SELECT 1 AS x FROM nickname_history WHERE skeleton = ? AND wallet <> ? AND released_at > ? LIMIT 1",
    ),
    upsert: db.prepare(
      `INSERT INTO nicknames (wallet, nickname, skeleton, issued_at, message, signature, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(wallet) DO UPDATE SET nickname = excluded.nickname, skeleton = excluded.skeleton,
         issued_at = excluded.issued_at, message = excluded.message,
         signature = excluded.signature, updated_at = excluded.updated_at`,
    ),
    lastIssued: db.prepare(
      `INSERT INTO nickname_wallets (wallet, last_issued_at, hidden) VALUES (?, ?, 0)
       ON CONFLICT(wallet) DO UPDATE SET last_issued_at = excluded.last_issued_at`,
    ),
    hide: db.prepare(
      `INSERT INTO nickname_wallets (wallet, last_issued_at, hidden) VALUES (?, NULL, 1)
       ON CONFLICT(wallet) DO UPDATE SET hidden = 1`,
    ),
    unhide: db.prepare("UPDATE nickname_wallets SET hidden = 0 WHERE wallet = ?"),
  };
  const current = (wallet: string): Row | undefined => q.current.get(wallet) as Row | undefined;
  const walletState = (
    wallet: string,
  ): { last_issued_at: number | null; hidden: number } | undefined =>
    q.walletState.get(wallet) as { last_issued_at: number | null; hidden: number } | undefined;

  function release(row: Row, at: number): void {
    q.history.run(
      row.wallet,
      row.nickname,
      row.skeleton,
      row.issued_at,
      row.message,
      row.signature,
      at,
    );
    q.remove.run(row.wallet);
  }

  function inTx<T>(f: () => T): T {
    db.exec("BEGIN IMMEDIATE");
    try {
      const r = f();
      db.exec("COMMIT");
      return r;
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  }

  return {
    /** Moderation: a hidden wallet shows no nickname and can't set a nickname or a picture. */
    isHidden(wallet: string): boolean {
      return walletState(wallet)?.hidden === 1;
    },
    set(req: NicknameRequest): NicknameResult {
      const t = nowS();
      // 3. wallet: base58, 32 bytes, on the ed25519 curve, not a role key.
      const walletBytes = decode58(req.wallet);
      if (walletBytes?.length !== 32 || !PublicKey.isOnCurve(walletBytes) || roles.has(req.wallet))
        return { ok: false, error: "invalid_wallet" };
      // 4. syntax.
      if (!NICKNAME_RE.test(req.nickname)) return { ok: false, error: "invalid_nickname" };
      // 5. freshness.
      if (
        !Number.isSafeInteger(req.issued_at) ||
        req.issued_at < t - FRESH_PAST_S ||
        req.issued_at > t + FRESH_FUTURE_S
      )
        return { ok: false, error: "stale_message" };
      // 6. replay.
      const state = walletState(req.wallet);
      if (state?.last_issued_at != null && req.issued_at <= state.last_issued_at)
        return { ok: false, error: "stale_message" };
      // 7. signature over the exact bytes.
      const message = nicknameMessage({
        domain: opts.domain,
        cluster: opts.cluster,
        wallet: req.wallet,
        nickname: req.nickname,
        issuedAt: req.issued_at,
      });
      const sig = decode58(req.signature);
      if (sig?.length !== 64 || !verifyEd25519(sig, message, walletBytes))
        return { ok: false, error: "bad_signature" };
      // 8. hidden.
      if (state?.hidden === 1) return { ok: false, error: "hidden_wallet" };
      // 9. reserved (whole tokens), then blocked (substrings of the whole-name skeleton).
      const skel = skeleton(req.nickname);
      if (isReserved(req.nickname)) return { ok: false, error: "reserved_name" };
      if (blocked.some((w) => skel.includes(w))) return { ok: false, error: "blocked_name" };

      return inTx((): NicknameResult => {
        // 10. held by another wallet, or released by another wallet < 7 days ago.
        const holder = q.holder.get(skel) as { wallet: string } | undefined;
        if (holder && holder.wallet !== req.wallet) return { ok: false, error: "nickname_taken" };
        const held = q.held.get(skel, req.wallet, t - HOLD_S);
        if (held) return { ok: false, error: "nickname_taken" };
        // 11. one change per 24 h (the first set is free).
        const cur = current(req.wallet);
        if (cur && t - cur.updated_at < COOLDOWN_S)
          return {
            ok: false,
            error: "change_cooldown",
            retry_after_s: cur.updated_at + COOLDOWN_S - t,
          };
        // 12. store; the old skeleton goes to the history.
        const text = Buffer.from(message).toString("utf8");
        if (cur && cur.skeleton !== skel) release(cur, t);
        q.upsert.run(req.wallet, req.nickname, skel, req.issued_at, text, req.signature, t);
        q.lastIssued.run(req.wallet, req.issued_at);
        return { ok: true, nickname: req.nickname };
      });
    },
    /** The visible nickname (null when none or hidden). */
    get(wallet: string): string | null {
      return current(wallet)?.nickname ?? null;
    },
    /** Project lead action: release the name and block setting one until unhide. */
    hide(wallet: string): void {
      inTx(() => {
        const cur = current(wallet);
        if (cur) release(cur, nowS());
        q.hide.run(wallet);
      });
    },
    unhide(wallet: string): void {
      q.unhide.run(wallet);
    },
  };
}

export type NicknameStore = ReturnType<typeof createNicknameStore>;
