import { PublicKey, type Connection } from "@solana/web3.js";

export const CLOCK_SYSVAR = new PublicKey("SysvarC1ock11111111111111111111111111111111");

/** Clock sysvar: unix_timestamp is an i64 LE at offset 32. */
export function parseClockUnixTimestamp(data: Uint8Array): bigint {
  if (data.length < 40) throw new Error("clock sysvar data too short");
  return Buffer.from(data.buffer, data.byteOffset, data.byteLength).readBigInt64LE(32);
}

export async function readChainNow(connection: Connection): Promise<bigint> {
  const info = await connection.getAccountInfo(CLOCK_SYSVAR, "confirmed");
  if (!info) throw new Error("clock sysvar not found");
  return parseClockUnixTimestamp(info.data);
}
