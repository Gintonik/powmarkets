import { readFileSync } from "node:fs";
import { PublicKey } from "@solana/web3.js";
import { RefusalError } from "./refusal.ts";

export type Cluster = "devnet" | "localnet";

export interface PowConfig {
  cluster: Cluster;
  programId: PublicKey;
  powusdMint: PublicKey;
  powusdMintAuthority: PublicKey;
  admin: PublicKey;
  /** Optional public key of the faucet wallet (config.faucetWallet). */
  faucetWallet?: PublicKey;
  /** Optional public key of the keeper fee payer (config.keeper). */
  keeper?: PublicKey;
  /** Optional public key of the fee relay's fee payer (config.relay); pow-web shows the relay only for this key. */
  relay?: PublicKey;
  oracleSigners: PublicKey[];
  oracleThreshold: number;
  /** Optional further wallets kept off the leaderboard and public profiles (config.excludedWallets, comma-separated). */
  excludedWallets?: PublicKey[];
}

function pk(raw: Record<string, unknown>, key: string): PublicKey {
  const v = raw[key];
  if (typeof v !== "string" || v === "")
    throw new RefusalError("config", `config: "${key}" missing`);
  try {
    return new PublicKey(v);
  } catch {
    throw new RefusalError("config", `config: "${key}" is not a base58 public key`);
  }
}

export function loadConfig(path: string): PowConfig {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new RefusalError("config", `config file ${path} is missing or not JSON`);
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    throw new RefusalError("config", "config must be a JSON object");
  const r = raw as Record<string, unknown>;
  const cluster = r.cluster;
  if (cluster !== "devnet" && cluster !== "localnet")
    throw new RefusalError("config", 'config: "cluster" must be "devnet" or "localnet"');
  const programId = pk(r, "programId");
  const powusdMint = pk(r, "powusdMint");
  const powusdMintAuthority = pk(r, "powusdMintAuthority");
  const admin = pk(r, "admin");
  let faucetWallet: PublicKey | undefined;
  if (r.faucetWallet !== undefined) faucetWallet = pk(r, "faucetWallet");
  let keeper: PublicKey | undefined;
  if (r.keeper !== undefined) keeper = pk(r, "keeper");
  let relay: PublicKey | undefined;
  if (r.relay !== undefined) relay = pk(r, "relay");
  const signersRaw = r.oracleSigners;
  if (typeof signersRaw !== "string" || signersRaw === "")
    throw new RefusalError("config", 'config: "oracleSigners" missing or empty');
  const oracleSigners = signersRaw.split(",").map((s) => {
    try {
      return new PublicKey(s.trim());
    } catch {
      throw new RefusalError("config", 'config: "oracleSigners" has a malformed public key');
    }
  });
  if (new Set(oracleSigners.map((s) => s.toBase58())).size !== oracleSigners.length)
    throw new RefusalError("config", 'config: "oracleSigners" has duplicates');
  const t = r.oracleThreshold;
  if (typeof t !== "string" || !/^[0-9]+$/.test(t))
    throw new RefusalError("config", 'config: "oracleThreshold" must be a decimal integer string');
  const oracleThreshold = Number(t);
  if (oracleThreshold < 1 || oracleThreshold > oracleSigners.length)
    throw new RefusalError("config", 'config: "oracleThreshold" out of range');
  let excludedWallets: PublicKey[] | undefined;
  if (r.excludedWallets !== undefined) {
    const ex = r.excludedWallets;
    if (typeof ex !== "string")
      throw new RefusalError(
        "config",
        'config: "excludedWallets" must be a comma-separated string',
      );
    excludedWallets = ex
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s !== "")
      .map((s) => {
        try {
          return new PublicKey(s);
        } catch {
          throw new RefusalError("config", 'config: "excludedWallets" has a malformed public key');
        }
      });
  }
  const out: PowConfig = {
    cluster,
    programId,
    powusdMint,
    powusdMintAuthority,
    admin,
    oracleSigners,
    oracleThreshold,
  };
  if (faucetWallet) out.faucetWallet = faucetWallet;
  if (keeper) out.keeper = keeper;
  if (relay) out.relay = relay;
  if (excludedWallets && excludedWallets.length > 0) out.excludedWallets = excludedWallets;
  return out;
}
