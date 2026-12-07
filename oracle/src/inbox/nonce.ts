// Form nonce (docs/oracle.md §13): an HMAC-signed random value with its issue time, valid for 2 h,
// accepted once. Used nonces are persisted in the store, so a use survives a restart.
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { InboxStore } from "./store.ts";

export const NONCE_TTL_MS = 2 * 3_600_000;

const RANDOM_BYTES = 16;
const TIME_BYTES = 8;
const MAC_BYTES = 32;

function mac(key: Uint8Array, payload: Buffer): Buffer {
  return createHmac("sha256", key).update("pow-inbox-nonce-v1\0").update(payload).digest();
}

/** base64url of random(16) | issued ms (u64 BE) | HMAC-SHA256(key, random | issued). */
export function issueNonce(key: Uint8Array, now: number): string {
  const payload = Buffer.alloc(RANDOM_BYTES + TIME_BYTES);
  randomBytes(RANDOM_BYTES).copy(payload, 0);
  payload.writeBigUInt64BE(BigInt(now), RANDOM_BYTES);
  return Buffer.concat([payload, mac(key, payload)]).toString("base64url");
}

/** True once for a genuine, unexpired, unused nonce; the nonce is consumed by this call. */
export function consumeNonce(
  key: Uint8Array,
  store: InboxStore,
  nonce: string,
  now: number,
): boolean {
  if (!/^[A-Za-z0-9_-]+$/.test(nonce)) return false;
  const raw = Buffer.from(nonce, "base64url");
  if (raw.length !== RANDOM_BYTES + TIME_BYTES + MAC_BYTES) return false;
  if (raw.toString("base64url") !== nonce) return false;
  const payload = raw.subarray(0, RANDOM_BYTES + TIME_BYTES);
  const given = raw.subarray(RANDOM_BYTES + TIME_BYTES);
  if (!timingSafeEqual(given, mac(key, payload))) return false;
  const issued = Number(payload.readBigUInt64BE(RANDOM_BYTES));
  if (!Number.isSafeInteger(issued) || issued > now || now - issued > NONCE_TTL_MS) return false;
  return store.consumeNonce(payload.subarray(0, RANDOM_BYTES).toString("hex"), issued, now);
}
