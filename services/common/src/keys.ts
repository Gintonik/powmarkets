import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  statSync,
} from "node:fs";
import { isAbsolute, relative } from "node:path";
import { Keypair } from "@solana/web3.js";
import { RefusalError } from "./refusal.ts";

/** Test seam only (F17): no file under services/<pkg>/src passes a second argument. */
export interface LoadKeypairOpts {
  /** Pattern a CREDENTIALS_DIRECTORY must match (default: /run/credentials/<unit>). */
  credentialsDirPattern?: RegExp;
  /** Required owner of the credentials directory (default: root). */
  credentialsDirOwner?: number;
  /** Replaces process.getuid() for the owner check. */
  getuid?: () => number;
}

const DEFAULT_CREDS_PATTERN = /^\/run\/credentials\/[^/]+$/;
const NOT_CREDS = "CREDENTIALS_DIRECTORY is not a systemd credentials directory";

function isInside(realFile: string, realDir: string): boolean {
  const rel = relative(realDir, realFile);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

/** F17 step 1: CREDENTIALS_DIRECTORY (if set) must be a real, root-owned, non-writable dir. */
function credentialsDir(opts: LoadKeypairOpts): string | undefined {
  const dir = process.env.CREDENTIALS_DIRECTORY;
  if (dir === undefined || dir === "") return undefined;
  const pattern = opts.credentialsDirPattern ?? DEFAULT_CREDS_PATTERN;
  const owner = opts.credentialsDirOwner ?? 0;
  let ok = false;
  try {
    if (isAbsolute(dir) && pattern.test(dir) && realpathSync(dir) === dir) {
      const st = statSync(dir);
      ok = st.isDirectory() && st.uid === owner && (st.mode & 0o022) === 0;
    }
  } catch {
    ok = false;
  }
  if (!ok) throw new RefusalError("key", NOT_CREDS);
  return dir;
}

/**
 * Owner check. A key must be owned by the service user, except a systemd SYSTEM credential:
 * those are root-owned, mode 0440, and systemd grants the service read access with an ACL. They
 * are only accepted inside CREDENTIALS_DIRECTORY, which is private to the unit.
 */
export function ownershipOk(fileUid: number, mode: number, inCreds: boolean, uid: number): boolean {
  if (fileUid === uid) return true;
  return inCreds && fileUid === 0 && mode === 0o440;
}

/** The text of a secret file under the services.md §1.2 rules (credentials dir, single fd, mode, owner). */
function readSecretText(path: string, opts: LoadKeypairOpts, what: string): string {
  const credDir = credentialsDir(opts);
  let text: string;
  let fd: number | undefined;
  try {
    // Open once (a FIFO must not block), then check what was actually opened.
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
    const st = fstatSync(fd);
    if (!st.isFile()) throw new RefusalError("key", `${what} ${path} is not a regular file`);
    const real = readlinkSync(`/proc/self/fd/${String(fd)}`);
    const inCreds = credDir !== undefined && isInside(real, credDir);
    // E8: under systemd every key must come from the credentials directory.
    if (credDir !== undefined && !inCreds)
      throw new RefusalError("key", `${what} ${path} is outside CREDENTIALS_DIRECTORY`);
    const mode = st.mode & 0o777;
    // 0600/0400 anywhere; 0440 (systemd LoadCredential=) only inside CREDENTIALS_DIRECTORY (E4).
    if (mode !== 0o600 && mode !== 0o400 && !(mode === 0o440 && inCreds))
      throw new RefusalError("key", `${what} ${path} has mode ${mode.toString(8)}; refused`);
    const uid =
      opts.getuid?.() ?? (typeof process.getuid === "function" ? process.getuid() : undefined);
    if (uid !== undefined && !ownershipOk(st.uid, mode, inCreds, uid))
      throw new RefusalError("key", `${what} ${path} is not owned by the service user`);
    text = readFileSync(fd, "utf8");
  } catch (e) {
    if (e instanceof RefusalError) throw e;
    throw new RefusalError("key", `${what} ${path} is missing or unreadable`);
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // already closed
      }
    }
  }
  return text;
}

/** Loads a solana-keygen JSON key. Never puts key bytes into an error message. */
export function loadKeypairFile(path: string, opts: LoadKeypairOpts = {}): Keypair {
  const text = readSecretText(path, opts, "key file");
  let arr: unknown;
  try {
    arr = JSON.parse(text);
  } catch {
    throw new RefusalError("key", `key file ${path} is not valid JSON`);
  }
  if (
    !Array.isArray(arr) ||
    arr.length !== 64 ||
    !arr.every((n) => Number.isInteger(n) && (n as number) >= 0 && (n as number) <= 255)
  )
    throw new RefusalError("key", `key file ${path} is not a 64-byte key array`);
  try {
    return Keypair.fromSecretKey(Uint8Array.from(arr as number[]));
  } catch {
    throw new RefusalError("key", `key file ${path} has a public half that does not match`);
  }
}

/**
 * An IPC token credential (docs/oracle.md §19.1, §19.3): exactly 64 lowercase hex characters and an optional
 * final LF, in a file with the same owner and mode rules as a key. Returns the 32 token bytes. The error
 * never contains the token.
 */
export function loadIpcTokenFile(path: string, opts: LoadKeypairOpts = {}): Uint8Array {
  const text = readSecretText(path, opts, "token file");
  if (!/^[0-9a-f]{64}\n?$/.test(text))
    throw new RefusalError("key", `token file ${path} is not 64 lowercase hex characters`);
  return Uint8Array.from(Buffer.from(text.slice(0, 64), "hex"));
}
