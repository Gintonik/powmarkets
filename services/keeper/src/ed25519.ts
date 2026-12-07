import { PublicKey, TransactionInstruction } from "@solana/web3.js";
import { REPORT_LEN } from "./report.ts";

const ED25519_PROGRAM_ID = new PublicKey("Ed25519SigVerify111111111111111111111111111");

/** One ed25519 instruction with N entries over one shared message (docs/services.md §2.5). */
export function buildEd25519Instruction(
  entries: { publicKey: PublicKey; signature: Uint8Array }[],
  message: Uint8Array,
): TransactionInstruction {
  if (entries.length < 1 || entries.length > 255) throw new Error("ed25519: need 1..255 entries");
  if (message.length !== REPORT_LEN) throw new Error("ed25519: message must be 175 bytes");
  if (new Set(entries.map((e) => e.publicKey.toBase58())).size !== entries.length)
    throw new Error("ed25519: duplicate public keys");
  for (const e of entries)
    if (e.signature.length !== 64) throw new Error("ed25519: signature must be 64 bytes");

  const n = entries.length;
  const headerLen = 2 + 14 * n;
  const msgOffset = headerLen + 96 * n;
  const data = Buffer.alloc(msgOffset + REPORT_LEN);
  data.writeUInt8(n, 0);
  data.writeUInt8(0, 1);
  entries.forEach((e, i) => {
    const pkOff = headerLen + 96 * i;
    const sigOff = pkOff + 32;
    const r = 2 + 14 * i;
    data.writeUInt16LE(sigOff, r);
    data.writeUInt16LE(0xffff, r + 2);
    data.writeUInt16LE(pkOff, r + 4);
    data.writeUInt16LE(0xffff, r + 6);
    data.writeUInt16LE(msgOffset, r + 8);
    data.writeUInt16LE(REPORT_LEN, r + 10);
    data.writeUInt16LE(0xffff, r + 12);
    e.publicKey.toBuffer().copy(data, pkOff);
    Buffer.from(e.signature).copy(data, sigOff);
  });
  Buffer.from(message).copy(data, msgOffset);
  return new TransactionInstruction({ keys: [], programId: ED25519_PROGRAM_ID, data });
}
