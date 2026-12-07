// Reading balances and sending transactions, all through /api/rpc or the relay (docs/webapp.md §5.3, §5.8, §13).
// We poll for confirmation; there is no websocket (the CSP has no Solana wss host).
import {
  PublicKey,
  TransactionMessage,
  VersionedTransaction,
  type TransactionInstruction,
} from "@solana/web3.js";
import { config } from "../generated/config.ts";
import { ata, TOKEN_PROGRAM } from "../lib/pda.ts";
import { DEFAULT_CAPS, feeNotice, signAsUser, type Caps } from "../lib/sign.ts";
import { createCoder, type PowCoder } from "../lib/coder.ts";
import {
  pollUntilKnown,
  relayFallbackAllowed,
  relayRefusalText,
  relayRetryWithFreshBlockhash,
  UNCONFIRMED_TEXT,
  type StatusPoll,
} from "../lib/send.ts";
import { APP_BUDGET, packClaims, withComputeBudget, type TxCtx } from "../lib/tx.ts";
import type { ApiConfig } from "../lib/api-types.ts";
import type { Session } from "./session.tsx";
import { ApiFail, apiPost, rpc, RpcError } from "./api.ts";
import { base58 } from "./fmt.ts";
import idl from "./idl.json";

export const coder: PowCoder = createCoder(idl);
export const programId = new PublicKey(config.programId);
export const usdcMint = new PublicKey(config.usdcMint);

export interface Balances {
  sol: bigint;
  /** mint (base58) -> amount held in the wallet's own associated token account */
  byMint: Map<string, bigint>;
  /** addresses of the associated token accounts that exist */
  atas: Set<string>;
}

interface TokenAccountsReply {
  value: {
    pubkey: string;
    account: { data: { parsed: { info: { mint: string; tokenAmount: { amount: string } } } } };
  }[];
}

export async function fetchBalances(owner: PublicKey): Promise<Balances> {
  const [sol, tokens] = await Promise.all([
    rpc<{ value: number }>("getBalance", [owner.toBase58(), { commitment: "confirmed" }]),
    rpc<TokenAccountsReply>("getTokenAccountsByOwner", [
      owner.toBase58(),
      { programId: TOKEN_PROGRAM.toBase58() },
      { encoding: "jsonParsed", commitment: "confirmed" },
    ]),
  ]);
  const byMint = new Map<string, bigint>();
  const atas = new Set<string>();
  for (const v of tokens.value) {
    const info = v.account.data.parsed.info;
    // Only associated token accounts count; tokens in other accounts are ignored.
    if (ata(owner, new PublicKey(info.mint)).toBase58() !== v.pubkey) continue;
    atas.add(v.pubkey);
    byMint.set(info.mint, BigInt(info.tokenAmount.amount));
  }
  return { sol: BigInt(sol.value), byMint, atas };
}

function toBase64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i] as number);
  return btoa(s);
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** A decoded on-chain error: the transaction landed and failed, nothing changed. */
export class TxFailed extends Error {
  err: unknown;
  constructor(err: unknown) {
    super("Transaction failed");
    this.name = "TxFailed";
    this.err = err;
  }
}
/** The transaction may or may not have landed (§13 ruling 1). Never says "nothing changed". */
export class UncertainSend extends Error {
  constructor() {
    super(UNCONFIRMED_TEXT);
    this.name = "UncertainSend";
  }
}
/** The relay refused and named a program error: shown in plain words, never answered with a user-paid send. */
export class RelayRefused extends Error {
  programError: string | null;
  constructor(text: string, programError: string | null) {
    super(text);
    this.name = "RelayRefused";
    this.programError = programError;
  }
}
export class NeedSol extends Error {
  constructor() {
    super("You need a little SOL for this.");
    this.name = "NeedSol";
  }
}

interface SigStatus {
  slot: number;
  err: unknown;
  confirmationStatus: "processed" | "confirmed" | "finalized" | null;
}

/** Poll a signature until it is known. Temporary RPC errors never end the wait; only block-height expiry does. */
export async function waitConfirmed(signature: string, lastValidBlockHeight: number): Promise<number> {
  let slot = 0;
  const r = await pollUntilKnown(
    {
      getStatus: async (): Promise<StatusPoll> => {
        const res = await rpc<{ value: (SigStatus | null)[] }>("getSignatureStatuses", [
          [signature],
          { searchTransactionHistory: false },
        ]);
        const st = res.value[0];
        if (st?.err) return { err: st.err };
        if (st && (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized")) {
          slot = st.slot;
          return "confirmed";
        }
        return "pending";
      },
      getBlockHeight: () => rpc<number>("getBlockHeight", [{ commitment: "confirmed" }]),
      sleep,
    },
    lastValidBlockHeight,
  );
  if (r.kind === "confirmed") return slot;
  if (r.kind === "failed") throw new TxFailed(r.err);
  throw new UncertainSend();
}

export interface Landed {
  signature: string;
  slot: number;
  /** Plain words to show next to the result (the wallet set a higher fee, so the user paid). */
  notice?: string;
}

/** Send signed bytes. Direct: our own signature is known up front, so an ambiguous send is polled, not guessed. */
async function sendDirect(signed: VersionedTransaction, lastValid: number): Promise<Landed> {
  const b64 = toBase64(signed.serialize());
  const own = signed.signatures[0];
  let signature = own ? base58(own) : "";
  try {
    signature = await rpc<string>("sendTransaction", [
      b64,
      { encoding: "base64", maxRetries: 3, preflightCommitment: "confirmed" },
    ]);
  } catch (e) {
    // A refusal that carries the decoded program error means it was never sent.
    const data = e instanceof RpcError ? (e.rpc.data as { err?: unknown } | undefined) : undefined;
    if (data?.err) throw new TxFailed(data.err);
    if (e instanceof RpcError && e.rpc.code !== -32029 && e.rpc.code !== -32000 && e.rpc.code !== -32005) throw e;
    if (!signature) throw new UncertainSend();
    // otherwise it may have been broadcast: fall through and watch for it
  }
  return { signature, slot: await waitConfirmed(signature, lastValid) };
}

/** The relay's compute-budget caps (its info, passed on by the API), else the defaults of docs/relay.md 13.3. */
function capsOf(api: ApiConfig | null): Caps {
  const p = api?.relay.max_cu_price_micro_lamports;
  return { maxPrice: typeof p === "number" && Number.isFinite(p) && p >= 0 ? p : DEFAULT_CAPS.maxPrice, maxLimit: DEFAULT_CAPS.maxLimit };
}

function relayKeyOf(api: ApiConfig | null): PublicKey | null {
  return api?.relay.enabled && api.relay.fee_payer && api.relay.fee_payer === config.relayFeePayer
    ? new PublicKey(api.relay.fee_payer)
    : null;
}

/**
 * Build, have the user sign, send and confirm one transaction. Fee payer = the relay when it is on, else the
 * user (who then needs a little SOL). The message the wallet returns must equal what we built (W7). The
 * user-paid fallback happens only when the relay itself answered that it did not send (§13 ruling 1).
 */
export async function runTx(
  session: Session,
  api: ApiConfig | null,
  build: (c: TxCtx) => TransactionInstruction[],
): Promise<Landed> {
  if (!session.address) throw new Error("Sign in first");
  // W4 (docs/webapp.md §2.1): the page no longer waits behind the network check (2026-12-04), so every transaction
  // does. api is null until the genesis hash and /api/config matched this build.
  if (!api) throw new Error("Still checking the test network. Nothing was sent. Try again in a moment.");
  const user = new PublicKey(session.address);
  const relayKey = relayKeyOf(api);
  const attempts: (PublicKey | null)[] = relayKey ? [relayKey, null] : [null];
  let refreshed = false;
  let notice: string | null = null;
  let priceRefused = false;
  const caps = capsOf(api);
  // Our own price never exceeds what the relay takes.
  const budget = { ...APP_BUDGET, cuPrice: Math.min(APP_BUDGET.cuPrice, caps.maxPrice ?? APP_BUDGET.cuPrice) };
  for (let i = 0; i < attempts.length; ) {
    const relay = attempts[i] as PublicKey | null;
    const bal = await fetchBalances(user);
    if (!relay && bal.sol < 1_000_000n) throw new NeedSol();
    const feePayer = relay ?? user;
    // Always our own SetComputeUnitLimit + SetComputeUnitPrice (small price), so a wallet has no reason to add its own.
    const ixs = withComputeBudget(budget, build({ programId, usdcMint, coder, feePayer, user, existingAtas: bal.atas, ...budget }));
    const bh = await rpc<{ value: { blockhash: string; lastValidBlockHeight: number } }>("getLatestBlockhash", [
      { commitment: "confirmed" },
    ]);
    const msg = new TransactionMessage({
      payerKey: feePayer,
      recentBlockhash: bh.value.blockhash,
      instructions: ixs,
    }).compileToV0Message();
    const signed = await signAsUser(
      { publicKey: user, signTransaction: (t) => session.signTransaction(t) },
      new VersionedTransaction(msg),
      caps,
    );
    if (!relay) {
      // Ruling 32: only when the relay named the compute price as its reason.
      notice = priceRefused ? feeNotice(signed) : null;
      const landed = await sendDirect(signed, bh.value.lastValidBlockHeight);
      return notice ? { ...landed, notice } : landed;
    }
    let signature: string;
    try {
      signature = (await apiPost<{ signature: string }>("/api/relay/submit", { tx: toBase64(signed.serialize()) })).signature;
    } catch (e) {
      if (e instanceof ApiFail) {
        const answer = { status: e.status, body: e.body };
        // Expired blockhash: rebuild, sign again and ask the relay once more (never a user-paid send).
        if (relayRetryWithFreshBlockhash(answer) && !refreshed) {
          refreshed = true;
          continue;
        }
        // The relay named a program error: show it in plain words, no user-paid fallback.
        const refusal = relayRefusalText(answer);
        if (refusal) throw new RelayRefused(refusal.text, refusal.name);
        if (relayFallbackAllowed(answer)) {
          const reason = (e.body as { reason?: unknown } | null)?.reason;
          priceRefused = typeof reason === "string" && /cu_price_too_high/.test(reason);
          i++;
          continue;
        }
        // The relay may have sent it, or it said no for a reason we show as is.
        if (e.body?.error) throw e;
      }
      throw new UncertainSend();
    }
    return { signature, slot: await waitConfirmed(signature, bh.value.lastValidBlockHeight) };
  }
  throw new UncertainSend();
}

export interface BatchResult {
  /** Index into the builders the caller passed. */
  index: number;
  landed: boolean;
  signature?: string;
  slot?: number;
}

/**
 * Claim-all: pack whole items into as few transactions as fit, then sign and send them one by one. Stops at the
 * first failure and says which items landed (§13 ruling 10).
 */
export async function runBatch(
  session: Session,
  api: ApiConfig | null,
  builders: ((c: TxCtx) => TransactionInstruction[])[],
): Promise<BatchResult[]> {
  if (!session.address) throw new Error("Sign in first");
  // W4 (docs/webapp.md §2.1): the page no longer waits behind the network check (2026-12-04), so every transaction
  // does. api is null until the genesis hash and /api/config matched this build.
  if (!api) throw new Error("Still checking the test network. Nothing was sent. Try again in a moment.");
  const user = new PublicKey(session.address);
  const relayKey = relayKeyOf(api);
  const bal = await fetchBalances(user);
  if (!relayKey && bal.sol < 1_000_000n) throw new NeedSol();
  const budget = { ...APP_BUDGET, cuPrice: Math.min(APP_BUDGET.cuPrice, capsOf(api).maxPrice ?? APP_BUDGET.cuPrice) };
  const ctx: TxCtx = { programId, usdcMint, coder, feePayer: relayKey ?? user, user, existingAtas: bal.atas, ...budget };
  const items = builders.map((b) => b(ctx));
  const bh = await rpc<{ value: { blockhash: string; lastValidBlockHeight: number } }>("getLatestBlockhash", [
    { commitment: "confirmed" },
  ]);
  const out: BatchResult[] = builders.map((_, index) => ({ index, landed: false }));
  let next = 0;
  for (const tx of packClaims(ctx, items, bh.value.blockhash)) {
    // Whole items, in order: count how many items this transaction holds.
    const ixCount = TransactionMessage.decompile(tx.message).instructions.length;
    const mine: number[] = [];
    for (let used = 0; used < ixCount && next < items.length; next++) {
      mine.push(next);
      used += (items[next] as TransactionInstruction[]).length;
    }
    try {
      const signed = await signAsUser({ publicKey: user, signTransaction: (t) => session.signTransaction(t) }, tx, capsOf(api));
      let landed: Landed;
      if (!relayKey) landed = await sendDirect(signed, bh.value.lastValidBlockHeight);
      else {
        const signature = (await apiPost<{ signature: string }>("/api/relay/submit", { tx: toBase64(signed.serialize()) })).signature;
        landed = { signature, slot: await waitConfirmed(signature, bh.value.lastValidBlockHeight) };
      }
      for (const i of mine) out[i] = { index: i, landed: true, signature: landed.signature, slot: landed.slot };
    } catch (e) {
      if (!out.some((r) => r.landed)) throw e;
      break;
    }
  }
  return out;
}
