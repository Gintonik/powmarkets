import { createHash } from "node:crypto";

/**
 * The client-IP rule is the faucet's (docs/webapp.md §1.3): one implementation, re-exported so the
 * two services can never drift apart. (Candidate for services/common.)
 */
export { clientIp } from "../../faucet/src/ip.ts";

/** Salted hash of a client key for logs (§3.1: never a full IP in a log line). */
export function ipHash(ip: string, salt: Uint8Array): string {
  return createHash("sha256").update(salt).update(ip).digest("hex").slice(0, 16);
}
