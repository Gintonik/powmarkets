// Checks made right before anything is signed (docs/webapp.md §13 ruling 8, ruling 11).
import type { PublicKey } from "@solana/web3.js";
import { marketPda } from "./pda.ts";

export type PreSignAction =
  | "buy"
  | "add_liquidity"
  | "sell"
  | "remove_liquidity"
  | "merge"
  | "claim"
  | "challenge";

export type PreSign =
  | { ok: true }
  | { ok: false; reason: "wrong_address" | "stale" | "rules" | "paused"; text: string };

const ENTRY = new Set<PreSignAction>(["buy", "add_liquidity"]);
const PAUSABLE = new Set<PreSignAction>(["buy", "add_liquidity", "sell"]);

export function preSignCheck(a: {
  action: PreSignAction;
  programId: PublicKey;
  market: { address: string; market_id: string; rules_status: string };
  stale: boolean;
  paused: boolean;
}): PreSign {
  let want = "";
  try {
    want = marketPda(a.programId, BigInt(a.market.market_id)).toBase58();
  } catch {
    // malformed id: falls through to the mismatch below
  }
  if (want !== a.market.address)
    return { ok: false, reason: "wrong_address", text: "This market's address doesn't match. Nothing was sent." };
  if (ENTRY.has(a.action)) {
    if (a.stale)
      return { ok: false, reason: "stale", text: "Prices are out of date right now. Try again in a moment." };
    if (a.market.rules_status !== "ok")
      return { ok: false, reason: "rules", text: "Betting is closed on this market." };
  }
  if (a.paused && PAUSABLE.has(a.action))
    return { ok: false, reason: "paused", text: "Betting is paused right now." };
  return { ok: true };
}

/** A market read is fresh enough to sign against when it is at most 10 s old. */
export function marketReadFresh(readAtMs: number, nowMs: number): boolean {
  return nowMs - readAtMs <= 10_000;
}
