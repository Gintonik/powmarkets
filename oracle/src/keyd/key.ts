// The one oracle key of this key holder (docs/oracle.md §19.1a, O26, O29). Only lock.ts imports this module.
// The key comes from the systemd credentials directory and nowhere else: no environment value, no argument,
// no socket. It is held as a non-exportable KeyObject; the file bytes are zeroed after use. Nothing here logs
// or throws key bytes.
import {
  createPrivateKey,
  createPublicKey,
  sign as edSign,
  verify as edVerify,
  type KeyObject,
} from "node:crypto";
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
import { isAbsolute, join, relative } from "node:path";
import { KeydRefusal } from "./errors.ts";

export interface KeyLoadOpts {
  credentialsDirectory: string | undefined;
  letter: "a" | "b" | "c";
  pubkeyHex: string;
  /** Test seams (services.md §1.2): production passes neither. */
  credentialsDirPattern?: RegExp;
  credentialsDirOwner?: number;
}
export interface SigningKey {
  readonly pubkeyHex: string;
  /** Signs exactly the given bytes; the caller (lock.ts) has already decided that it may. */
  signBytes(message: Uint8Array): Uint8Array;
}

const DEFAULT_CREDS_PATTERN = /^\/run\/credentials\/[^/]+$/;
// PKCS#8 prefix for an Ed25519 private key; the 32-byte seed follows.
const PKCS8_ED25519_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

const refuse = (msg: string): KeydRefusal => new KeydRefusal("key", msg);

/** `[n, n, ...]` with exactly 64 integers 0..255, read from the bytes (no key text ever becomes a string). */
function parseByteArray(buf: Buffer): Buffer | null {
  const out: number[] = [];
  let i = 0;
  const ws = (): void => {
    while (i < buf.length && [0x20, 0x09, 0x0a, 0x0d].includes(buf[i] as number)) i++;
  };
  ws();
  if (buf[i++] !== 0x5b) return null;
  for (;;) {
    ws();
    let n = -1;
    while (i < buf.length && (buf[i] as number) >= 0x30 && (buf[i] as number) <= 0x39) {
      n = (n < 0 ? 0 : n) * 10 + ((buf[i] as number) - 0x30);
      i++;
      if (n > 255) return null;
    }
    if (n < 0) return null;
    out.push(n);
    ws();
    const c = buf[i++];
    if (c === 0x5d) break;
    if (c !== 0x2c) return null;
  }
  ws();
  if (i !== buf.length || out.length !== 64) return null;
  const b = Buffer.from(out);
  out.fill(0);
  return b;
}

function isInside(realFile: string, realDir: string): boolean {
  const rel = relative(realDir, realFile);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

export function loadSigningKey(o: KeyLoadOpts): SigningKey {
  const dir = o.credentialsDirectory;
  if (dir === undefined || dir === "") throw refuse("CREDENTIALS_DIRECTORY is not set");
  const pattern = o.credentialsDirPattern ?? DEFAULT_CREDS_PATTERN;
  const owner = o.credentialsDirOwner ?? 0;
  let dirOk = false;
  try {
    if (isAbsolute(dir) && pattern.test(dir) && realpathSync(dir) === dir) {
      const st = statSync(dir);
      dirOk = st.isDirectory() && st.uid === owner && (st.mode & 0o022) === 0;
    }
  } catch {
    dirOk = false;
  }
  if (!dirOk) throw refuse("CREDENTIALS_DIRECTORY is not a systemd credentials directory");

  const name = `oracle-signer-${o.letter}-key`;
  const path = join(dir, name);
  let buf: Buffer;
  let fd: number | undefined;
  try {
    // Open once (a FIFO must not block), then check what was actually opened.
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
    const st = fstatSync(fd);
    if (!st.isFile()) throw refuse(`${name} is not a regular file`);
    const real = readlinkSync(`/proc/self/fd/${String(fd)}`);
    if (!isInside(real, dir)) throw refuse(`${name} is outside CREDENTIALS_DIRECTORY`);
    const mode = st.mode & 0o777;
    if (mode !== 0o600 && mode !== 0o400 && mode !== 0o440)
      throw refuse(`${name} has mode ${mode.toString(8)}; refused`);
    const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
    // Owned by the service user, or a root-owned 0440 system credential (readable through an ACL).
    if (uid !== undefined && st.uid !== uid && !(st.uid === 0 && mode === 0o440))
      throw refuse(`${name} is not owned by the service user`);
    buf = readFileSync(fd);
  } catch (e) {
    if (e instanceof KeydRefusal) throw e;
    throw refuse(`${name} is missing or unreadable`);
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // already closed
      }
    }
  }

  let seed: Buffer | undefined;
  try {
    const bytes = parseByteArray(buf);
    if (bytes === null) throw refuse(`${name} is not a 64-byte key array`);
    seed = Buffer.from(bytes.subarray(0, 32));
    const filePub = Buffer.from(bytes.subarray(32));
    bytes.fill(0);
    let priv: KeyObject;
    const der = Buffer.concat([PKCS8_ED25519_PREFIX, seed]);
    try {
      priv = createPrivateKey({ key: der, format: "der", type: "pkcs8" });
    } catch {
      throw refuse(`${name} is not an ed25519 seed`);
    } finally {
      der.fill(0);
    }
    const pub = createPublicKey(priv);
    const x = pub.export({ format: "jwk" }).x;
    const derived = Buffer.from(typeof x === "string" ? x : "", "base64url");
    if (derived.length !== 32 || !derived.equals(filePub))
      throw refuse(`${name} has a public half that does not match`);
    if (derived.toString("hex") !== o.pubkeyHex)
      throw refuse("the key's public half differs from KEYD_PUBKEY_HEX");
    return {
      pubkeyHex: o.pubkeyHex,
      signBytes(message: Uint8Array): Uint8Array {
        const sig = edSign(null, message, priv);
        // Own verification before anything leaves this process.
        if (!edVerify(null, message, pub, sig)) throw new Error("self-check of a signature failed");
        return Uint8Array.from(sig);
      },
    };
  } finally {
    buf.fill(0);
    seed?.fill(0);
  }
}
