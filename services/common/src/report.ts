import { PublicKey } from "@solana/web3.js";

// The SPEC §5.1 report codec (175 bytes). Moved here from services/keeper/src/report.ts for milestone S
// (docs/oracle.md §19.1): the keeper, the admin tools and the signers' checkers share it; the keeper path
// re-exports it. oracle/src/keyd/report.ts is the one allowed second reader of the layout (golden-tested).
export const REPORT_LEN = 175 as const;
export const REPORT_DOMAIN_TAG: Uint8Array = Uint8Array.from(
  Buffer.from("POW_MARKETS_RPT1", "ascii"),
);

const U64_MAX = 2n ** 64n - 1n;
const I64_MAX = 2n ** 63n - 1n;
const I64_MIN = -(2n ** 63n);

export interface ReportFields {
  programId: PublicKey;
  market: PublicKey;
  market_id: bigint;
  source_id: number;
  rules_hash: Uint8Array;
  outcome: 0 | 1;
  value_mm: number;
  observed_until: bigint;
  raw_data_hash: Uint8Array;
  nonce: bigint;
}

function uint(v: number, max: number, name: string): number {
  if (!Number.isInteger(v) || v < 0 || v > max) throw new Error(`report: ${name} out of range`);
  return v;
}

/** SPEC §5.1 layout, 175 bytes. */
export function buildReport(f: ReportFields): Uint8Array {
  const outcome: number = f.outcome;
  if (outcome !== 0 && outcome !== 1)
    throw new Error("report: outcome must be 0 (YES) or 1 (NO); VOID is never proposed");
  if (f.rules_hash.length !== 32 || f.raw_data_hash.length !== 32)
    throw new Error("report: hashes must be 32 bytes");
  if (f.market_id < 0n || f.market_id > U64_MAX) throw new Error("report: market_id out of range");
  if (f.nonce < 0n || f.nonce > U64_MAX) throw new Error("report: nonce out of range");
  if (f.observed_until < I64_MIN || f.observed_until > I64_MAX)
    throw new Error("report: observed_until out of range");
  uint(f.source_id, 0xffff, "source_id");
  uint(f.value_mm, 0xffff_ffff, "value_mm");

  const idLe = Buffer.alloc(8);
  idLe.writeBigUInt64LE(f.market_id);
  const [pda] = PublicKey.findProgramAddressSync([Buffer.from("market"), idLe], f.programId);
  if (!pda.equals(f.market)) throw new Error("report: market is not PDA [market, market_id]");

  const b = Buffer.alloc(REPORT_LEN);
  Buffer.from(REPORT_DOMAIN_TAG).copy(b, 0);
  f.programId.toBuffer().copy(b, 16);
  f.market.toBuffer().copy(b, 48);
  b.writeBigUInt64LE(f.market_id, 80);
  b.writeUInt16LE(f.source_id, 88);
  Buffer.from(f.rules_hash).copy(b, 90);
  b.writeUInt8(f.outcome, 122);
  b.writeUInt32LE(f.value_mm, 123);
  b.writeBigInt64LE(f.observed_until, 127);
  Buffer.from(f.raw_data_hash).copy(b, 135);
  b.writeBigUInt64LE(f.nonce, 167);
  return Uint8Array.from(b);
}

/**
 * The inverse of buildReport for a checker (docs/oracle.md §19.1 step 3): exactly 175 bytes, the tag, outcome 0
 * or 1 (never 2). Throws on anything else. It does not check the program id or the market PDA: the caller
 * compares `programId` with its configuration and derives the PDA itself.
 */
export function parseReport(bytes: Uint8Array): ReportFields {
  if (bytes.length !== REPORT_LEN) throw new Error("report: not 175 bytes");
  const b = Buffer.from(bytes);
  if (!b.subarray(0, 16).equals(Buffer.from(REPORT_DOMAIN_TAG))) throw new Error("report: bad tag");
  const outcome = b.readUInt8(122);
  if (outcome !== 0 && outcome !== 1) throw new Error("report: outcome must be 0 or 1");
  return {
    programId: new PublicKey(b.subarray(16, 48)),
    market: new PublicKey(b.subarray(48, 80)),
    market_id: b.readBigUInt64LE(80),
    source_id: b.readUInt16LE(88),
    rules_hash: Uint8Array.from(b.subarray(90, 122)),
    outcome,
    value_mm: b.readUInt32LE(123),
    observed_until: b.readBigInt64LE(127),
    raw_data_hash: Uint8Array.from(b.subarray(135, 167)),
    nonce: b.readBigUInt64LE(167),
  };
}

/** max(now, last + 1) as u64; throws when no u64 nonce is left. */
export function reportNonce(now: bigint, lastReportNonce: bigint): bigint {
  const next = lastReportNonce + 1n;
  if (next > U64_MAX) throw new Error("report: no nonce left");
  return now > next ? now : next;
}
