// Who may set a first profile picture (security review M2): a wallet that has used the site. That is a wallet the
// indexer has seen trade or claim, or one holding powUSD on chain. The free powUSD from the faucet is a plain mint,
// never a market flow, so a player who has only claimed it is known by the second check (2026-12-06).
import type { Connection, PublicKey } from "@solana/web3.js";
import { PublicKey as Pk } from "@solana/web3.js";

const SPL = new Set(["spl-token", "spl-token-2022"]);

/** The wallet's powUSD across its token accounts (base units). Throws when the RPC fails. */
export async function powusdHeld(
  connection: Connection,
  mint: PublicKey,
  wallet: string,
): Promise<bigint> {
  const r = await connection.getParsedTokenAccountsByOwner(new Pk(wallet), { mint }, "confirmed");
  const want = mint.toBase58();
  let sum = 0n;
  for (const a of r.value) {
    // the RPC filters by mint; checked again here in case it misbehaves
    const d = a.account.data as {
      program?: unknown;
      parsed?: { info?: { mint?: unknown; tokenAmount?: { amount?: unknown } } };
    };
    if (typeof d.program !== "string" || !SPL.has(d.program) || d.parsed?.info?.mint !== want)
      continue;
    const amt = d.parsed.info.tokenAmount?.amount;
    if (typeof amt === "string" && /^\d+$/.test(amt)) sum += BigInt(amt);
  }
  return sum;
}

/**
 * known(wallet): seen by the indexer, or holds powUSD. A yes is remembered for the life of the process (a wallet
 * that has used the site always has); a no is asked again next time. Throws when the chain can't be asked within
 * timeoutMs (an upload slot is held meanwhile).
 */
export function knownWallet(deps: {
  joinedAt: (wallet: string) => number | null;
  powusd: (wallet: string) => Promise<bigint>;
  timeoutMs?: number;
}): (wallet: string) => Promise<boolean> {
  const yes = new Set<string>();
  const timeoutMs = deps.timeoutMs ?? 5000;
  const held = (wallet: string): Promise<bigint> => {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error("powusd check timed out"));
      }, timeoutMs);
    });
    return Promise.race([deps.powusd(wallet), late]).finally(() => {
      clearTimeout(timer);
    });
  };
  return async (wallet) => {
    if (yes.has(wallet)) return true;
    const ok = deps.joinedAt(wallet) !== null || (await held(wallet)) > 0n;
    if (ok) yes.add(wallet);
    return ok;
  };
}
