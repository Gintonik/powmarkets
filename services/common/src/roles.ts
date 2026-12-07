import type { PublicKey } from "@solana/web3.js";
import { RefusalError } from "./refusal.ts";

/** D14: a loaded key must differ from every other role key visible in the config. */
export function assertDistinctFromRoles(
  what: string,
  key: PublicKey,
  roles: [string, PublicKey | undefined][],
): void {
  for (const [role, other] of roles)
    if (other && key.equals(other))
      throw new RefusalError("key", `the ${what} key must not be ${role}`);
}
