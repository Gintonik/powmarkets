import { createPrivateKey, sign, type KeyObject } from "node:crypto";
import type { Keypair, PublicKey } from "@solana/web3.js";
import { loadKeypairFile } from "../../common/src/keys.ts";
import type { ConfigAccount } from "../../common/src/types.ts";
import { REPORT_LEN } from "./report.ts";

export interface ReportSigner {
  publicKey: PublicKey;
  sign(report: Uint8Array): Promise<Uint8Array>;
}

// PKCS#8 prefix for an Ed25519 private key; the 32-byte seed follows.
const PKCS8_ED25519_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

export class LocalKeypairSigner implements ReportSigner {
  readonly publicKey: PublicKey;
  readonly #key: KeyObject;
  constructor(keypair: Keypair) {
    this.publicKey = keypair.publicKey;
    this.#key = createPrivateKey({
      key: Buffer.concat([PKCS8_ED25519_PREFIX, Buffer.from(keypair.secretKey.subarray(0, 32))]),
      format: "der",
      type: "pkcs8",
    });
  }
  sign(report: Uint8Array): Promise<Uint8Array> {
    if (report.length !== REPORT_LEN)
      return Promise.reject(new Error("signer: not a 175-byte report"));
    return Promise.resolve(Uint8Array.from(sign(null, report, this.#key)));
  }
}

export function loadLocalSigners(pathsCsv: string): LocalKeypairSigner[] {
  return pathsCsv
    .split(",")
    .map((p) => p.trim())
    .filter((p) => p !== "")
    .map((p) => new LocalKeypairSigner(loadKeypairFile(p)));
}

/** Exactly `threshold` distinct configured signers, in Config order; null when too few. */
export function selectSigners(
  config: Pick<ConfigAccount, "oracle_signers" | "oracle_signer_count" | "threshold">,
  available: ReportSigner[],
): ReportSigner[] | null {
  const out: ReportSigner[] = [];
  for (const key of config.oracle_signers.slice(0, config.oracle_signer_count)) {
    if (out.length === config.threshold) break;
    const s = available.find((a) => a.publicKey.equals(key));
    if (s) out.push(s);
  }
  return out.length === config.threshold ? out : null;
}
