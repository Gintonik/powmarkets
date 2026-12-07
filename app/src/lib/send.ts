// Uncertain sends (docs/webapp.md §13 ruling 1, §5.8). Once a transaction has a signature, only a decoded
// on-chain error may say "nothing changed". Everything else (RPC 429/502/503, timeouts, poll failures) keeps
// polling until the blockhash expires and then says we could not confirm it.
import { friendlyError } from "./errors.ts";
import type { PowCoder } from "./coder.ts";

export const UNCONFIRMED_TEXT = "We couldn't confirm it yet. Check My bets before trying again.";

export type StatusPoll = "pending" | "confirmed" | { err: unknown };

export interface PollDeps {
  getStatus(): Promise<StatusPoll>;
  getBlockHeight(): Promise<number>;
  sleep(ms: number): Promise<void>;
}

export type Known = { kind: "confirmed" } | { kind: "failed"; err: unknown } | { kind: "unknown" };

/** Poll until the signature is confirmed, fails on chain, or the blockhash has expired (then "unknown"). */
export async function pollUntilKnown(
  deps: PollDeps,
  lastValidBlockHeight: number,
  maxPolls = 600,
  intervalMs = 1500,
): Promise<Known> {
  for (let i = 0; i < maxPolls; i++) {
    try {
      const st = await deps.getStatus();
      if (st === "confirmed") return { kind: "confirmed" };
      if (st !== "pending") return { kind: "failed", err: st.err };
    } catch {
      // 429 / 502 / 503 / timeout: just ask again
    }
    try {
      if ((await deps.getBlockHeight()) > lastValidBlockHeight) return { kind: "unknown" };
    } catch {
      // a failed height read is not an expiry
    }
    await deps.sleep(intervalMs);
  }
  return { kind: "unknown" };
}

function isOnChainErr(e: unknown, depth = 0): boolean {
  if (e === null || typeof e !== "object" || depth > 3) return false;
  const o = e as Record<string, unknown>;
  if ("InstructionError" in o) return true;
  return isOnChainErr(o.err, depth + 1) || isOnChainErr(o.data, depth + 1);
}

export function sendErrorText(
  err: unknown,
  signed: boolean,
  coder: PowCoder,
): { name: string | null; text: string } {
  const f = friendlyError(err, coder);
  if (!signed || f.name !== null || isOnChainErr(err)) return f;
  return { name: null, text: UNCONFIRMED_TEXT };
}

export type RelayAnswer = { status: number; body: unknown } | { error: unknown };

/** The user-paid fallback is allowed only when the relay itself answered that it did not send. */
export function relayFallbackAllowed(a: RelayAnswer): boolean {
  if (!("status" in a)) return false;
  const body = a.body;
  if (body === null || typeof body !== "object") return false;
  const code = (body as { error?: unknown }).error;
  if (typeof code !== "string" || code === "") return false;
  if (a.status === 422 && code === "send_rejected") return false;
  // A refusal that names a program error is a real answer about the bet; paying the fee ourselves would not help.
  if (typeof (body as { program_error?: unknown }).program_error === "string") return false;
  // Expired blockhash: rebuild and ask the relay again instead.
  if (a.status === 400 && code === "blockhash_expired") return false;
  return (a.status >= 400 && a.status < 500) || a.status === 503;
}

/** Only a 400 blockhash_expired: rebuild with a fresh blockhash, re-sign, submit to the relay once more. */
export function relayRetryWithFreshBlockhash(a: RelayAnswer): boolean {
  if (!("status" in a) || a.status !== 400) return false;
  const body = a.body;
  return body !== null && typeof body === "object" && (body as { error?: unknown }).error === "blockhash_expired";
}

const PROGRAM_TEXTS: Record<string, string> = {
  SlippageExceeded: "The price moved before your bet went through. Nothing happened; try again.",
  Paused: "Betting is paused right now.",
  InvalidState: "This market just closed.",
  DisputeWindowClosed: "The challenge window just closed.",
};

/** The relay named a program error: show its plain words. Otherwise null (the caller decides). */
export function relayRefusalText(a: RelayAnswer): { name: string | null; text: string } | null {
  if (!("status" in a)) return null;
  const body = a.body;
  if (body === null || typeof body !== "object") return null;
  const pe = (body as { program_error?: unknown }).program_error;
  if (typeof pe !== "string" || pe === "") return null;
  return { name: pe, text: PROGRAM_TEXTS[pe] ?? "That didn't go through. Nothing changed." };
}
