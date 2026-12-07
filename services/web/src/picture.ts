// Profile pictures (2026-12-01): wallet-signed like nicknames, stored by pow-web as a re-encoded
// 256x256 WebP. The uploaded bytes are only ever handed to a short-lived worker process (picture-worker.ts)
// and are never stored or served. Files live under the state directory, named by a hash of the wallet.
import { spawn } from "node:child_process";
import { createHash, createPublicKey, verify } from "node:crypto";
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { PublicKey } from "@solana/web3.js";
import bs58 from "bs58";

export const PICTURE_MAX_BYTES = 2 * 1024 * 1024;
const MAX_OUT_BYTES = 64 * 1024;
const WORKER_TIMEOUT_MS = 10_000;
const PER_WALLET_PER_DAY = 5;
const FRESH_PAST_S = 600;
const FRESH_FUTURE_S = 60;
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

export type PictureError =
  | "invalid_wallet"
  | "stale_message"
  | "bad_signature"
  | "unknown_wallet"
  | "hidden_wallet"
  | "bad_image"
  | "too_many_uploads"
  | "storage_full"
  | "busy"
  | "check_failed";

/** The text the wallet signs: the exact upload (its SHA-256), the site and a fresh time. */
export function pictureMessage(a: {
  domain: string;
  cluster: string;
  wallet: string;
  sha256: string;
  issuedAt: number;
}): Uint8Array {
  return new TextEncoder().encode(
    "pow.markets picture v1\n" +
      `domain: ${a.domain}\n` +
      `cluster: ${a.cluster}\n` +
      `wallet: ${a.wallet}\n` +
      `sha256: ${a.sha256}\n` +
      `issued_at: ${a.issuedAt}\n`,
  );
}

export function sniffImage(b: Uint8Array): "png" | "jpeg" | "webp" | null {
  const u = Buffer.from(b.buffer, b.byteOffset, b.byteLength);
  if (
    u.length >= 8 &&
    u.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  )
    return "png";
  if (u.length >= 3 && u[0] === 0xff && u[1] === 0xd8 && u[2] === 0xff) return "jpeg";
  if (
    u.length >= 12 &&
    u.subarray(0, 4).toString("latin1") === "RIFF" &&
    u.subarray(8, 12).toString("latin1") === "WEBP"
  )
    return "webp";
  return null;
}

const decode58 = (s: string): Uint8Array | null => {
  try {
    return bs58.decode(s);
  } catch {
    return null;
  }
};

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

/** File name of a wallet's picture: a hash of the wallet, never the address itself. */
export const pictureFile = (wallet: string): string =>
  `${createHash("sha256").update(`pow-picture:${wallet}`).digest("hex").slice(0, 40)}.webp`;

/** Re-encode in a separate, short-lived process with a memory cap and a hard timeout. null = refused. */
export function reencodeInWorker(input: Buffer, workerPath: string): Promise<Buffer | null> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--max-old-space-size=96", workerPath], {
      stdio: ["pipe", "pipe", "ignore"],
      env: {},
    });
    const out: Buffer[] = [];
    let size = 0;
    let done = false;
    const finish = (v: Buffer | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (child.exitCode === null) child.kill("SIGKILL");
      resolve(v);
    };
    const timer = setTimeout(() => {
      finish(null);
    }, WORKER_TIMEOUT_MS);
    child.stdout.on("data", (d: Buffer) => {
      size += d.length;
      if (size > MAX_OUT_BYTES) {
        finish(null);
        return;
      }
      out.push(d);
    });
    child.on("error", () => {
      finish(null);
    });
    child.on("close", (code) => {
      const b = Buffer.concat(out);
      finish(code === 0 && sniffImage(b) === "webp" ? b : null);
    });
    child.stdin.on("error", () => {
      finish(null);
    });
    child.stdin.end(input);
  });
}

export function createPictureStore(
  db: DatabaseSync,
  opts: {
    dir: string;
    domain: string;
    cluster: string;
    roleKeys: PublicKey[];
    isHidden?: (wallet: string) => boolean;
    /** Only wallets that have used the site (seen trading or claiming by the indexer, or holding powUSD) may set a
     *  first picture; null = no check. May ask the chain; a throw means it couldn't be checked (check_failed). */
    isKnown?: ((wallet: string) => boolean | Promise<boolean>) | null;
    now?: () => number;
    maxTotalBytes?: number;
    reencode: (input: Buffer) => Promise<Buffer | null>;
  },
) {
  const now = opts.now ?? Date.now;
  const nowS = () => Math.floor(now() / 1000);
  const roles = new Set(opts.roleKeys.map((k) => k.toBase58()));
  const maxTotal = opts.maxTotalBytes ?? 64 * 1024 * 1024;
  mkdirSync(opts.dir, { recursive: true, mode: 0o700 });
  db.exec(`CREATE TABLE IF NOT EXISTS pictures (wallet TEXT PRIMARY KEY, file TEXT NOT NULL, bytes INTEGER NOT NULL,
    updated_at INTEGER NOT NULL, last_issued_at INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS picture_uploads (wallet TEXT NOT NULL, at INTEGER NOT NULL);
  CREATE INDEX IF NOT EXISTS picture_uploads_w ON picture_uploads(wallet, at);`);
  let busy = false;
  let isKnown = opts.isKnown ?? null;

  const row = (wallet: string) =>
    db
      .prepare("SELECT file, bytes, updated_at, last_issued_at FROM pictures WHERE wallet = ?")
      .get(wallet) as
      { file: string; bytes: number; updated_at: number; last_issued_at: number } | undefined;
  const totalBytes = (): number =>
    (db.prepare("SELECT COALESCE(SUM(bytes), 0) AS t FROM pictures").get() as { t: number }).t;

  return {
    /** The public URL path of a wallet's picture (versioned), or null. */
    url(wallet: string): string | null {
      const r = row(wallet);
      return r ? `/api/picture/${wallet}?v=${r.updated_at}` : null;
    },
    /** The stored WebP bytes, or null. */
    read(wallet: string): Buffer | null {
      const r = row(wallet);
      if (!r) return null;
      try {
        return readFileSync(join(opts.dir, r.file));
      } catch {
        return null;
      }
    },
    async set(req: {
      wallet: string;
      issuedAt: number;
      signature: string;
      bytes: Buffer;
    }): Promise<{ ok: true; url: string } | { ok: false; error: PictureError }> {
      const t = nowS();
      const wb = decode58(req.wallet);
      if (wb?.length !== 32 || !PublicKey.isOnCurve(wb) || roles.has(req.wallet))
        return { ok: false, error: "invalid_wallet" };
      if (new PublicKey(wb).toBase58() !== req.wallet)
        return { ok: false, error: "invalid_wallet" };
      if (
        !Number.isSafeInteger(req.issuedAt) ||
        req.issuedAt < t - FRESH_PAST_S ||
        req.issuedAt > t + FRESH_FUTURE_S
      )
        return { ok: false, error: "stale_message" };
      const prev = row(req.wallet);
      if (prev && req.issuedAt <= prev.last_issued_at) return { ok: false, error: "stale_message" };
      const sha256 = createHash("sha256").update(req.bytes).digest("hex");
      const msg = pictureMessage({
        domain: opts.domain,
        cluster: opts.cluster,
        wallet: req.wallet,
        sha256,
        issuedAt: req.issuedAt,
      });
      const sig = decode58(req.signature);
      if (sig?.length !== 64 || !verifyEd25519(sig, msg, wb))
        return { ok: false, error: "bad_signature" };
      if (opts.isHidden?.(req.wallet)) return { ok: false, error: "hidden_wallet" };
      const recent = (
        db
          .prepare("SELECT COUNT(*) AS n FROM picture_uploads WHERE wallet = ? AND at > ?")
          .get(req.wallet, t - 86_400) as { n: number }
      ).n;
      if (recent >= PER_WALLET_PER_DAY) return { ok: false, error: "too_many_uploads" };
      if (
        req.bytes.length === 0 ||
        req.bytes.length > PICTURE_MAX_BYTES ||
        sniffImage(req.bytes) === null
      )
        return { ok: false, error: "bad_image" };
      // last of the checks: it may ask the chain
      if (isKnown && !prev) {
        let known: boolean;
        try {
          known = await isKnown(req.wallet);
        } catch {
          return { ok: false, error: "check_failed" };
        }
        if (!known) return { ok: false, error: "unknown_wallet" };
      }
      if (busy) return { ok: false, error: "busy" };
      busy = true;
      let out: Buffer | null;
      try {
        db.prepare("INSERT INTO picture_uploads (wallet, at) VALUES (?, ?)").run(req.wallet, t);
        out = await opts.reencode(req.bytes);
      } finally {
        busy = false;
      }
      if (!out) return { ok: false, error: "bad_image" };
      // A replacement is always allowed; only a first picture can hit the cap.
      if (!prev && totalBytes() + out.length > maxTotal)
        return { ok: false, error: "storage_full" };
      const file = pictureFile(req.wallet);
      const tmp = join(opts.dir, `.${file}.${process.pid}.tmp`);
      writeFileSync(tmp, out, { mode: 0o600 });
      renameSync(tmp, join(opts.dir, file)); // replaces the old picture in place
      db.prepare(
        "INSERT INTO pictures (wallet, file, bytes, updated_at, last_issued_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(wallet) DO UPDATE SET file = excluded.file, bytes = excluded.bytes, updated_at = excluded.updated_at, last_issued_at = excluded.last_issued_at",
      ).run(req.wallet, file, out.length, t, req.issuedAt);
      db.prepare("DELETE FROM picture_uploads WHERE at <= ?").run(t - 86_400);
      return { ok: true, url: `/api/picture/${req.wallet}?v=${t}` };
    },
    /** Set the "has used the site" check once the indexer exists. */
    setKnown(f: ((wallet: string) => boolean | Promise<boolean>) | null): void {
      isKnown = f;
    },
    /** Remove a wallet's picture (moderation). */
    remove(wallet: string): void {
      const r = row(wallet);
      if (!r) return;
      rmSync(join(opts.dir, r.file), { force: true });
      db.prepare("DELETE FROM pictures WHERE wallet = ?").run(wallet);
    },
    /** Files on disk that no row points at (left by a crash between write and insert): removed at start. */
    sweep(): void {
      const known = new Set(
        (db.prepare("SELECT file FROM pictures").all() as { file: string }[]).map((r) => r.file),
      );
      for (const f of readdirSync(opts.dir))
        if (!known.has(f) && statSync(join(opts.dir, f)).isFile())
          rmSync(join(opts.dir, f), { force: true });
    },
  };
}
