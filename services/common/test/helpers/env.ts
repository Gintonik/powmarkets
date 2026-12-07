// Paths and well-known addresses shared by every test. Read-only use of the built program and IDL.
import { fileURLToPath } from "node:url";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { PublicKey } from "@solana/web3.js";

const here = dirname(fileURLToPath(import.meta.url));

export const SERVICES_ROOT = resolve(here, "../../..");
export const REPO_ROOT = resolve(SERVICES_ROOT, "..");
export const PROGRAM_SO = resolve(REPO_ROOT, "target/deploy/pow_markets.so");
export const IDL_PATH = resolve(REPO_ROOT, "target/idl/pow_markets.json");
export const RUST_CONSTANTS = resolve(REPO_ROOT, "programs/pow_markets/src/constants.rs");
// The program is built as SBPFv3 (scripts/build-program.sh); the default 3.1.10 validator cannot load it, so the
// pinned Agave 4.4.2 release (scripts/install-agave-cli.sh) is used when installed.
const AGAVE_BIN = resolve(
  process.env.HOME ?? "",
  ".local/share/solana/agave-v4.4.2/solana-release/bin",
);
export const SOLANA_BIN = existsSync(join(AGAVE_BIN, "solana-test-validator"))
  ? AGAVE_BIN
  : resolve(process.env.HOME ?? "", ".local/share/solana/install/active_release/bin");

export const PROGRAM_ID = new PublicKey("2uGhhkcaqa6wDZnk6TcQQzx396LJm9QoRVutte8TAjzb");
export const TOKEN_PROGRAM_ID = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
export const ATA_PROGRAM_ID = new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
export const ED25519_PROGRAM_ID = new PublicKey("Ed25519SigVerify111111111111111111111111111");
export const COMPUTE_BUDGET_PROGRAM_ID = new PublicKey(
  "ComputeBudget111111111111111111111111111111",
);
export const SYSTEM_PROGRAM_ID = new PublicKey("11111111111111111111111111111111");
export const INSTRUCTIONS_SYSVAR_ID = new PublicKey("Sysvar1nstructions1111111111111111111111111");
export const CLOCK_SYSVAR_ID = new PublicKey("SysvarC1ock11111111111111111111111111111111");
export const BPF_UPGRADEABLE_LOADER_ID = new PublicKey(
  "BPFLoaderUpgradeab1e11111111111111111111111",
);

/** Genesis hashes of docs/services.md §1.1. */
export const GENESIS = {
  devnet: "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG",
  testnet: "4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY",
  mainnetBeta: "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d",
} as const;

/** SPEC §7.4 / §7.5 and docs/services.md §2.3, as literals (the IDL exports no constants). */
export const NO_DATA_TIMEOUT = 259_200n;
export const RULING_TIMEOUT = 604_800n;
export const DISPUTE_DAY5 = 432_000n;
export const MIN_LIQUIDITY = 1_000n;

export const LAMPORTS_PER_SOL = 1_000_000_000;
