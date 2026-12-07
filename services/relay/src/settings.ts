// docs/relay.md §7 (env) and §13 ruling 13. Every refusal is RefusalError("env") (exit 2).
import { homedir } from "node:os";
import { join } from "node:path";
import { checkLogLevel } from "../../common/src/log.ts";
import { repoRoot } from "../../common/src/paths.ts";
import { RefusalError } from "../../common/src/refusal.ts";

export interface RelaySettings {
  rpcUrl: string | undefined;
  configPath: string;
  idlPath: string;
  logLevel: string;
  keypairPath: string;
  dbPath: string;
  host: string;
  port: number;
  trustProxy: boolean;
  maxCuPrice: number;
  maxSlippageBps: number;
  minLamports: number;
  dailyCapLamports: number;
  walletTxPerDay: number;
  walletAtaPerDay: number;
  ipTxPerDay: number;
  ipAtaPerDay: number;
  ipRefusedPerDay: number;
  walletRefusedPerDay: number;
  globalSubmitsPer10s: number;
  lighthouseDeploySlot: number;
}

/** The numeric defaults of §7 (also used when a test passes only some settings). */
export const RELAY_DEFAULTS = {
  port: 8790,
  maxCuPrice: 100_000, // wallets set their own priority fee (Solflare, 2026-12-03)
  maxSlippageBps: 500,
  minLamports: 50_000_000,
  dailyCapLamports: 2_000_000_000,
  walletTxPerDay: 300,
  walletAtaPerDay: 10,
  ipTxPerDay: 1_000,
  ipAtaPerDay: 30,
  ipRefusedPerDay: 100,
  walletRefusedPerDay: 50,
  globalSubmitsPer10s: 20,
  /** §13 ruling 34: the reviewed Lighthouse build (devnet programdata deploy slot, 2026-12-01). */
  lighthouseDeploySlot: 331_168_540,
} as const;

/** §13 ruling 13: an empty value means unset. */
function nonEmpty(v: string | undefined): string | undefined {
  return v === undefined || v === "" ? undefined : v;
}

/** A decimal integer in [min, max] (inclusive); unset → the default. */
function intEnv(
  env: Record<string, string | undefined>,
  name: string,
  def: number,
  min: number,
  max: number = Number.MAX_SAFE_INTEGER,
): number {
  const raw = nonEmpty(env[name]);
  if (raw === undefined) return def;
  if (!/^[0-9]+$/.test(raw))
    throw new RefusalError(
      "env",
      `${name} must be a decimal integer ${String(min)}..${String(max)}`,
    );
  const v = Number(raw);
  if (!Number.isSafeInteger(v) || v < min || v > max)
    throw new RefusalError(
      "env",
      `${name} must be a decimal integer ${String(min)}..${String(max)}`,
    );
  return v;
}

export function parseRelayEnv(env: Record<string, string | undefined>): RelaySettings {
  const host = nonEmpty(env.RELAY_HOST) ?? "127.0.0.1";
  if (host !== "127.0.0.1")
    throw new RefusalError("env", "RELAY_HOST must be 127.0.0.1 (the relay binds loopback only)");

  const trust = nonEmpty(env.RELAY_TRUST_PROXY) ?? "0";
  if (trust !== "0" && trust !== "1")
    throw new RefusalError("env", "RELAY_TRUST_PROXY must be unset, 0 or 1");

  const d = RELAY_DEFAULTS;
  const port = intEnv(env, "RELAY_PORT", d.port, 1024, 65_535);
  const maxCuPrice = intEnv(env, "RELAY_MAX_CU_PRICE", d.maxCuPrice, 0, 100_000);
  const maxSlippageBps = intEnv(env, "RELAY_MAX_SLIPPAGE_BPS", d.maxSlippageBps, 50, 500);
  const minLamports = intEnv(env, "RELAY_MIN_LAMPORTS", d.minLamports, 0);
  const dailyCapLamports = intEnv(env, "RELAY_DAILY_CAP_LAMPORTS", d.dailyCapLamports, 100_000_000);
  const walletTxPerDay = intEnv(env, "RELAY_WALLET_TX_PER_DAY", d.walletTxPerDay, 1, 10_000);
  const walletAtaPerDay = intEnv(env, "RELAY_WALLET_ATA_PER_DAY", d.walletAtaPerDay, 0, 1_000);
  const ipTxPerDay = intEnv(env, "RELAY_IP_TX_PER_DAY", d.ipTxPerDay, 1, 100_000);
  const ipAtaPerDay = intEnv(env, "RELAY_IP_ATA_PER_DAY", d.ipAtaPerDay, 0, 10_000);
  // §13 ruling 16
  const ipRefusedPerDay = intEnv(env, "RELAY_IP_REFUSED_PER_DAY", d.ipRefusedPerDay, 1, 100_000);
  const walletRefusedPerDay = intEnv(
    env,
    "RELAY_WALLET_REFUSED_PER_DAY",
    d.walletRefusedPerDay,
    1,
    10_000,
  );
  const globalSubmitsPer10s = intEnv(
    env,
    "RELAY_GLOBAL_SUBMITS_PER_10S",
    d.globalSubmitsPer10s,
    1,
    10_000,
  );
  const lighthouseDeploySlot = intEnv(
    env,
    "RELAY_LIGHTHOUSE_DEPLOY_SLOT",
    d.lighthouseDeploySlot,
    1,
  );
  const logLevel = checkLogLevel(nonEmpty(env.LOG_LEVEL));

  const REPO_ROOT = repoRoot();
  return {
    rpcUrl: nonEmpty(env.RELAY_RPC_URL),
    configPath: nonEmpty(env.POW_CONFIG) ?? join(REPO_ROOT, "config/devnet.json"),
    idlPath: nonEmpty(env.POW_IDL) ?? join(REPO_ROOT, "target/idl/pow_markets.json"),
    logLevel,
    keypairPath: nonEmpty(env.RELAY_KEYPAIR) ?? join(REPO_ROOT, "keys/relay.json"),
    dbPath: nonEmpty(env.RELAY_DB) ?? join(homedir(), ".local/state/pow-markets/relay.sqlite"),
    host,
    port,
    trustProxy: trust === "1",
    maxCuPrice,
    maxSlippageBps,
    minLamports,
    dailyCapLamports,
    walletTxPerDay,
    walletAtaPerDay,
    ipTxPerDay,
    ipAtaPerDay,
    ipRefusedPerDay,
    walletRefusedPerDay,
    globalSubmitsPer10s,
    lighthouseDeploySlot,
  };
}
