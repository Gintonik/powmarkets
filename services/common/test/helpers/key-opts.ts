// Review round 3 F17 test seam: loadKeypairFile(path, opts) with opts for a temporary
// CREDENTIALS_DIRECTORY (tests only; no file under services/<pkg>/src passes a second argument).
import { readdirSync, realpathSync, statSync } from "node:fs";
import type { Keypair } from "@solana/web3.js";
import { loadKeypairFile } from "../../src/keys.ts";

export interface KeyLoadOpts {
  credentialsDirPattern?: RegExp;
  credentialsDirOwner?: number;
  getuid?: () => number;
}

/** loadKeypairFile with the F17 opts, typed through a plain variable so it compiles before and after F17. */
const loader: (path: string, opts?: KeyLoadOpts) => Keypair = loadKeypairFile;
export const loadKeypairWithOpts = loader;

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");

/** Opts that accept exactly `dir` (a temp dir owned by the test user) as CREDENTIALS_DIRECTORY. */
export function credOpts(dir: string, extra: KeyLoadOpts = {}): KeyLoadOpts {
  return {
    credentialsDirPattern: new RegExp(`^${escapeRe(dir)}$`),
    credentialsDirOwner: process.getuid?.() ?? 0,
    ...extra,
  };
}

/** Runs fn with CREDENTIALS_DIRECTORY set to dir (undefined: unset), restoring it afterwards. */
export function withCredsDir<T>(dir: string | undefined, fn: () => T): T {
  const saved = process.env.CREDENTIALS_DIRECTORY;
  if (dir === undefined) delete process.env.CREDENTIALS_DIRECTORY;
  else process.env.CREDENTIALS_DIRECTORY = dir;
  try {
    return fn();
  } finally {
    if (saved === undefined) delete process.env.CREDENTIALS_DIRECTORY;
    else process.env.CREDENTIALS_DIRECTORY = saved;
  }
}

/**
 * A real systemd credentials directory on this host (/run/credentials/<unit>, root-owned, not
 * group/other-writable), used read-only (stat only) so a service-level test can reach the E8
 * "outside CREDENTIALS_DIRECTORY" refusal. Our own pow-* units are skipped. undefined: none here.
 */
export function hostCredentialsDir(): string | undefined {
  try {
    for (const name of readdirSync("/run/credentials").sort()) {
      if (name.startsWith("pow-")) continue;
      const dir = `/run/credentials/${name}`;
      if (!/^\/run\/credentials\/[^/]+$/.test(dir)) continue;
      const st = statSync(dir);
      if (st.isDirectory() && st.uid === 0 && (st.mode & 0o022) === 0 && realpathSync(dir) === dir)
        return dir;
    }
  } catch {
    return undefined;
  }
  return undefined;
}
