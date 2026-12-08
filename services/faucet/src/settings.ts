import { homedir } from "node:os";
import { join } from "node:path";
import { checkLogLevel } from "../../common/src/log.ts";
import { repoRoot } from "../../common/src/paths.ts";
import { RefusalError } from "../../common/src/refusal.ts";

export interface FaucetSettings {
  rpcUrl: string | undefined;
  configPath: string;
  idlPath: string;
  logLevel: string;
  mintAuthorityPath: string;
  walletPath: string;
  dbPath: string;
  host: string;
  port: number;
  trustProxy: boolean;
  allowedOrigin?: string;
  /** FAUCET_DAILY_CAP: claims per rolling 24 h across everyone (2026-12-07: raised to 200 for the launch). */
  dailyCap?: number;
}

function nonEmpty(v: string | undefined): string | undefined {
  return v === undefined || v === "" ? undefined : v;
}

export function parseFaucetEnv(env: Record<string, string | undefined>): FaucetSettings {
  const REPO_ROOT = repoRoot();
  const host = nonEmpty(env.FAUCET_HOST) ?? "127.0.0.1";
  if (host !== "127.0.0.1")
    throw new RefusalError("env", "FAUCET_HOST must be 127.0.0.1 (the faucet binds loopback only)");

  const portRaw = nonEmpty(env.FAUCET_PORT) ?? "8787";
  if (!/^[0-9]+$/.test(portRaw) || Number(portRaw) > 65_535)
    throw new RefusalError("env", "FAUCET_PORT must be an integer 0..65535");

  const trust = nonEmpty(env.FAUCET_TRUST_PROXY) ?? "0";
  if (trust !== "0" && trust !== "1")
    throw new RefusalError("env", "FAUCET_TRUST_PROXY must be unset, 0 or 1");

  const out: FaucetSettings = {
    rpcUrl: env.RPC_URL,
    configPath: nonEmpty(env.POW_CONFIG) ?? join(REPO_ROOT, "config/devnet.json"),
    idlPath: nonEmpty(env.POW_IDL) ?? join(REPO_ROOT, "target/idl/pow_markets.json"),
    logLevel: checkLogLevel(env.LOG_LEVEL),
    mintAuthorityPath:
      nonEmpty(env.FAUCET_MINT_AUTHORITY_KEYPAIR) ??
      join(REPO_ROOT, "keys/powusd-mint-authority.json"),
    walletPath: nonEmpty(env.FAUCET_WALLET_KEYPAIR) ?? join(REPO_ROOT, "keys/faucet-wallet.json"),
    dbPath: nonEmpty(env.FAUCET_DB) ?? join(homedir(), ".local/state/pow-markets/faucet.sqlite"),
    host,
    port: Number(portRaw),
    trustProxy: trust === "1",
  };
  const cap = nonEmpty(env.FAUCET_DAILY_CAP);
  if (cap !== undefined) {
    if (!/^[0-9]+$/.test(cap) || Number(cap) < 1 || Number(cap) > 10_000)
      throw new RefusalError("env", "FAUCET_DAILY_CAP must be an integer 1..10000");
    out.dailyCap = Number(cap);
  }
  const origin = nonEmpty(env.FAUCET_ALLOWED_ORIGIN);
  if (origin !== undefined) out.allowedOrigin = origin;
  return out;
}
