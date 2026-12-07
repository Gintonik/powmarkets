// The checker's environment (docs/oracle.md §14.2, §19.1 start order steps 2, 3, 5, 8, 9; §19.3 test seams).
// Every refusal is a RefusalError (exit 2). Error texts name a variable, never a value.
import { isAbsolute, join } from "node:path";
import { loadIpcTokenFile } from "../../../services/common/src/keys.ts";
import { repoRoot } from "../../../services/common/src/paths.ts";
import { RefusalError } from "../../../services/common/src/refusal.ts";

export interface SignerSettings {
  index: 0 | 1 | 2;
  letter: "a" | "b" | "c";
  rpcUrl: string;
  configPath: string;
  idlPath: string;
  sourcesPath: string;
  lockPath: string;
  marketScanS: number;
  httpTimeoutMs: number;
  listen: { kind: "systemd" } | { kind: "path"; path: string };
  fetchFixtures: string | null;
  testNowOffsetMs: number | null;
  keydSocket: string;
  tokenPath: string;
  stateDir: string;
  build: string;
  quotaBytes: number | null;
}

const BASE58_KEY = /^[1-9A-HJ-NP-Za-km-z]{64,88}$/;
const HEX_KEY = /^[0-9a-fA-F]{128}$/;

const envErr = (msg: string): RefusalError => new RefusalError("env", msg);

/** §19.1 step 2: no environment value is a key (64 integers, 64-88 base58 characters, 128 hex characters). */
export function assertNoKeyInEnv(env: Record<string, string | undefined>): void {
  for (const [name, v] of Object.entries(env)) {
    if (v === undefined) continue;
    let bad = BASE58_KEY.test(v) || HEX_KEY.test(v);
    if (!bad && v.trimStart().startsWith("[")) {
      try {
        const a: unknown = JSON.parse(v);
        bad = Array.isArray(a) && a.length === 64 && a.every((n) => Number.isInteger(n));
      } catch {
        bad = false;
      }
    }
    // Only the variable's name is ever printed.
    if (bad)
      throw new RefusalError("env_key", `environment variable ${name} looks like a key; refused`);
  }
}

function intIn(
  env: Record<string, string | undefined>,
  name: string,
  lo: number,
  hi: number,
  d: number,
) {
  const v = env[name];
  if (v === undefined || v === "") return d;
  if (!/^[0-9]{1,9}$/.test(v) || Number(v) < lo || Number(v) > hi)
    throw envErr(`${name} must be an integer ${String(lo)}..${String(hi)}`);
  return Number(v);
}

function absPath(env: Record<string, string | undefined>, name: string): string {
  const v = env[name];
  if (v === undefined || v === "") throw envErr(`${name} is required`);
  if (!isAbsolute(v)) throw envErr(`${name} must be an absolute path`);
  return v;
}

export function parseSignerEnv(env: Record<string, string | undefined>): SignerSettings {
  // The checker holds no key (§19.1 step 5): the old variable of the single-process design is a refusal.
  if (env["ORACLE_SIGNER_KEYPAIR"] !== undefined)
    throw new RefusalError(
      "key",
      "ORACLE_SIGNER_KEYPAIR must not be set: the checker loads no key",
    );
  const rpcUrl = env["RPC_URL"];
  if (rpcUrl === undefined || rpcUrl === "") throw envErr("RPC_URL is required");
  const idx = env["ORACLE_SIGNER_INDEX"];
  if (idx !== "0" && idx !== "1" && idx !== "2")
    throw envErr("ORACLE_SIGNER_INDEX must be 0, 1 or 2");
  const index = Number(idx) as 0 | 1 | 2;
  const letter = (["a", "b", "c"] as const)[index];

  const listenRaw = env["ORACLE_LISTEN"];
  let listen: SignerSettings["listen"];
  if (listenRaw === "systemd") listen = { kind: "systemd" };
  else if (listenRaw !== undefined && listenRaw !== "")
    listen = { kind: "path", path: absPath(env, "ORACLE_LISTEN") };
  else throw envErr("ORACLE_LISTEN is required (systemd or an absolute path)");

  const fixtures = env["ORACLE_FETCH_FIXTURES"];
  const offset = env["ORACLE_TEST_NOW_OFFSET_MS"];
  if (offset !== undefined && !/^-?[0-9]{1,12}$/.test(offset))
    throw envErr("ORACLE_TEST_NOW_OFFSET_MS must be an integer");
  const quota = env["ORACLE_ARCHIVE_QUOTA_BYTES"];
  if (quota !== undefined && (!/^[0-9]{1,15}$/.test(quota) || Number(quota) < 1))
    throw envErr("ORACLE_ARCHIVE_QUOTA_BYTES must be a positive integer");

  const root = (): string => repoRoot();
  const oracleDir = (): string => join(root(), "oracle");
  const sourcesPath = env["ORACLE_SOURCES"] ?? join(oracleDir(), "sources.yaml");
  return {
    index,
    letter,
    rpcUrl,
    configPath: env["POW_CONFIG"] ?? join(root(), "config/devnet.json"),
    idlPath: env["POW_IDL"] ?? join(root(), "target/idl/pow_markets.json"),
    sourcesPath,
    lockPath: env["ORACLE_SOURCES_LOCK"] ?? join(oracleDir(), "sources.lock.json"),
    marketScanS: intIn(env, "ORACLE_MARKET_SCAN_S", 60, 3600, 600),
    httpTimeoutMs: intIn(env, "ORACLE_HTTP_TIMEOUT_MS", 5000, 60_000, 30_000),
    listen,
    fetchFixtures: fixtures === undefined || fixtures === "" ? null : fixtures,
    testNowOffsetMs: offset === undefined ? null : Number(offset),
    keydSocket: absPath(env, "ORACLE_KEYD_SOCKET"),
    tokenPath: absPath(env, "ORACLE_IPC_TOKEN"),
    stateDir: absPath(env, "ORACLE_STATE_DIR"),
    build: env["ORACLE_BUILD"] ?? "dev",
    quotaBytes: quota === undefined ? null : Number(quota),
  };
}

/** §19.3 "Test seams": fixtures, a path listener and a clock offset exist on localnet only. */
export function assertTestSeamsAllowed(s: SignerSettings, cluster: "devnet" | "localnet"): void {
  if (cluster !== "devnet") return;
  if (s.fetchFixtures !== null) throw envErr("ORACLE_FETCH_FIXTURES is refused on devnet");
  if (s.listen.kind === "path") throw envErr("ORACLE_LISTEN=<path> is refused on devnet");
  if (s.testNowOffsetMs !== null) throw envErr("ORACLE_TEST_NOW_OFFSET_MS is refused on devnet");
}

/** The IPC token credential: 64 lowercase hex plus an optional final LF, the same file rules as a key. */
export function loadIpcToken(path: string): Uint8Array {
  return loadIpcTokenFile(path);
}
