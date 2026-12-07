// Throwaway keypairs, generated in-process and written only into test temp dirs
// (solana-keygen JSON format: an array of the 64 secret-key bytes).
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Keypair } from "@solana/web3.js";

export interface KeyFile {
  path: string;
  keypair: Keypair;
}

export function writeKeypair(
  dir: string,
  name: string,
  keypair: Keypair = Keypair.generate(),
  mode = 0o600,
): KeyFile {
  const path = join(dir, `${name}.json`);
  writeFileSync(path, JSON.stringify(Array.from(keypair.secretKey)), { mode });
  chmodSync(path, mode); // umask-proof
  return { path, keypair };
}

/** Deterministic keypair for golden tests (never used outside tests). */
export function seededKeypair(byte: number): Keypair {
  return Keypair.fromSeed(new Uint8Array(32).fill(byte));
}
