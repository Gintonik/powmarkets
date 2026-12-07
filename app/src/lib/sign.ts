// Signing helper (docs/webapp.md section 2.3, W7; docs/relay.md section 13.3, ruling 31). The wallet may add its
// signature and a few harmless things of its own, nothing else. Accepted: the same fee payer, blockhash and signers;
// every instruction we built present, byte for byte and in order; extra instructions only if they are
// ComputeBudget (one limit within the cap, one price) or Lighthouse assert instructions that only read.
// Our own ComputeBudget instructions may be replaced or dropped by the wallet. The price is not checked here: the relay
// decides what it pays (cu_price_too_high, then the user-paid retry of ruling 32), and a user-paid send has no cap.
// The message bytes are captured before the wallet sees the transaction, so an in-place edit is caught too.
import { ComputeBudgetProgram, PublicKey, VersionedMessage, type VersionedTransaction } from "@solana/web3.js";
import { messagesEqual } from "./tx.ts";

export interface UserSigner {
  publicKey: PublicKey;
  signTransaction(tx: VersionedTransaction): Promise<VersionedTransaction>;
}

export class WalletChangedError extends Error {
  /** What changed, in a few words (shown in the error's Details line, never in the main text). */
  readonly reason: string;
  constructor(reason: string) {
    super("This wallet changed the transaction; nothing was sent.");
    this.name = "WalletChangedError";
    this.reason = reason;
  }
}

/** Ruling 30: the same numbers the relay uses. */
export const CB_LIMIT_MAX = 1_400_000;
export const CB_PRICE_MAX = 100_000; // RELAY_MAX_CU_PRICE default
export const MAX_LIGHTHOUSE_IXS = 8;
export const MAX_IXS_WITH_WALLET_EXTRAS = 20;
export const LIGHTHOUSE = new PublicKey("L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95");
/**
 * Lighthouse instruction discriminators (1-byte u8), verified in lighthouse-sdk 3.0.0 as listed in the header of
 * services/relay/test/fixtures/wallet-mods.json: 0 MemoryWrite, 1 MemoryClose, 2 AssertAccountData, 3 AssertAccountDataMulti,
 * 4 AssertAccountDelta, 5 AssertAccountInfo, 6 AssertAccountInfoMulti, 7 AssertMintAccount, 8 AssertMintAccountMulti,
 * 9 AssertTokenAccount, 10 AssertTokenAccountMulti, 11 AssertStakeAccount, 12 AssertStakeAccountMulti,
 * 13 AssertUpgradeableLoaderAccount, 14 AssertUpgradeableLoaderAccountMulti, 15 AssertSysvarClock,
 * 16 AssertMerkleTreeAccount, 17 AssertBubblegumTreeConfigAccount.
 * Ruling 30 allows 2 to 15 only. 0, 1, 16, 17 and anything else are refused.
 */
export const LIGHTHOUSE_ASSERT_DISCRIMINATORS: readonly number[] = [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15];

/**
 * The relay's compute-budget caps. Only maxLimit is enforced by the post-sign check; maxPrice keeps the app's own price
 * at or under what the relay pays (chain.ts) and is the relay's to enforce. null: no price cap (the user pays the fee).
 */
export interface Caps {
  maxPrice: number | null;
  maxLimit: number;
}
export const DEFAULT_CAPS: Caps = { maxPrice: CB_PRICE_MAX, maxLimit: CB_LIMIT_MAX };

const CB_SET_LIMIT = 2;

// Bytes from a wallet are plain Uint8Arrays and the browser's Buffer polyfill has no BigInt readers (Solflare,
// 2026-12-03: "n.readBigUInt64LE is not a function"): read little-endian numbers with a DataView.
const view = (d: Uint8Array) => new DataView(d.buffer, d.byteOffset, d.byteLength);
const u32le = (d: Uint8Array, off: number): number => view(d).getUint32(off, true);
const u64le = (d: Uint8Array, off: number): bigint => view(d).getBigUint64(off, true);
const CB_SET_PRICE = 3;

interface Resolved {
  program: string;
  keys: { key: string; signer: boolean; writable: boolean }[];
  data: Uint8Array;
}

/** Instructions with their accounts spelled out (so extra accounts added by a wallet do not shift anything). */
function resolve(msg: VersionedMessage): Resolved[] | null {
  if (msg.version !== 0 || msg.addressTableLookups.length > 0) return null;
  const keys = msg.staticAccountKeys;
  const out: Resolved[] = [];
  for (const ci of msg.compiledInstructions) {
    const program = keys[ci.programIdIndex];
    if (!program) return null;
    const metas: Resolved["keys"] = [];
    for (const i of ci.accountKeyIndexes) {
      const k = keys[i];
      if (!k) return null;
      metas.push({ key: k.toBase58(), signer: msg.isAccountSigner(i), writable: msg.isAccountWritable(i) });
    }
    out.push({ program: program.toBase58(), keys: metas, data: ci.data });
  }
  return out;
}

const same = (a: Resolved, b: Resolved): boolean =>
  a.program === b.program &&
  messagesEqual(a.data, b.data) &&
  a.keys.length === b.keys.length &&
  a.keys.every((k, i) => k.key === b.keys[i]?.key && k.signer === b.keys[i]?.signer && k.writable === b.keys[i]?.writable);

const CB = ComputeBudgetProgram.programId.toBase58();
const LH = LIGHTHOUSE.toBase58();

/** Throws WalletChangedError unless `after` is `before` plus the harmless additions above. */
export function assertOnlyBenignChanges(beforeBytes: Uint8Array, after: VersionedTransaction, caps: Caps = DEFAULT_CAPS): void {
  const afterBytes = after.message.serialize();
  if (messagesEqual(beforeBytes, afterBytes)) return;
  const bm = VersionedMessage.deserialize(beforeBytes);
  const am = after.message;
  const b = resolve(bm);
  const a = resolve(am);
  const changed = (reason: string) => new WalletChangedError(reason);
  if (!b || !a) throw changed(am.version !== 0 ? "message version" : "lookup tables or a bad index");
  const nSig = bm.header.numRequiredSignatures;
  if (am.header.numRequiredSignatures !== nSig) throw changed(`signer count ${nSig} -> ${am.header.numRequiredSignatures}`);
  if (am.recentBlockhash !== bm.recentBlockhash) throw changed("blockhash");
  if (am.staticAccountKeys.length < nSig || !am.staticAccountKeys.slice(0, nSig).every((k, i) => k.equals(bm.staticAccountKeys[i] as PublicKey)))
    throw changed("fee payer or signers");
  if (a.length > MAX_IXS_WITH_WALLET_EXTRAS) throw changed(`${a.length} instructions`);
  // An account that was already in the message keeps its signer and writable flags (fee payer and user included): a
  // wallet's extra instruction could otherwise make one of them writable. Flags are per account in a compiled message.
  const beforeFlags = new Map<string, string>();
  bm.staticAccountKeys.forEach((k, i) => beforeFlags.set(k.toBase58(), `${bm.isAccountSigner(i)}/${bm.isAccountWritable(i)}`));
  for (const [i, k] of am.staticAccountKeys.entries()) {
    const was = beforeFlags.get(k.toBase58());
    if (was !== undefined && was !== `${am.isAccountSigner(i)}/${am.isAccountWritable(i)}`) throw changed(`account flags ${short(k)}`);
  }

  // Accounts the transaction already had (fee payer, user, our accounts): their flags were set by us.
  const known = new Set(bm.staticAccountKeys.map((k) => k.toBase58()));
  let limits = 0;
  let prices = 0;
  let lighthouse = 0;
  const rest: Resolved[] = [];
  for (const [n, ix] of a.entries()) {
    if (ix.program === CB) {
      if (ix.keys.length !== 0) throw changed(`ix ${n}: compute budget with accounts`);
      const d = ix.data;
      if (d.length === 5 && d[0] === CB_SET_LIMIT) {
        if (++limits > 1) throw changed(`ix ${n}: second compute limit`);
        if (u32le(d, 1) > caps.maxLimit) throw changed(`ix ${n}: compute limit ${u32le(d, 1)} > ${caps.maxLimit}`);
      } else if (d.length === 9 && d[0] === CB_SET_PRICE) {
        if (++prices > 1) throw changed(`ix ${n}: second compute price`);
      } else throw changed(`ix ${n}: compute budget kind ${d[0] ?? "none"}`);
    } else if (ix.program === LH) {
      const disc = ix.data[0];
      if (++lighthouse > MAX_LIGHTHOUSE_IXS) throw changed(`ix ${n}: more than ${MAX_LIGHTHOUSE_IXS} Lighthouse`);
      if (disc === undefined || !LIGHTHOUSE_ASSERT_DISCRIMINATORS.includes(disc)) throw changed(`ix ${n}: Lighthouse kind ${disc ?? "none"}`);
      // Flags in a compiled message belong to the account, not to one instruction: accounts we already had keep
      // theirs. An account only the wallet's instruction names must be read-only and not a signer.
      for (const k of ix.keys)
        if (!known.has(k.key) && (k.signer || k.writable)) throw changed(`ix ${n}: Lighthouse names a writable or signer ${k.key.slice(0, 4)}`);
    } else rest.push(ix);
  }
  const mine = b.filter((ix) => ix.program !== CB);
  const extra = rest.find((ix) => !mine.some((m) => m.program === ix.program));
  if (extra) throw changed(`added program ${extra.program.slice(0, 4)}…`);
  if (rest.length !== mine.length) throw changed(`our instructions ${mine.length} -> ${rest.length}`);
  const diff = mine.findIndex((ix, i) => !same(ix, rest[i] as Resolved));
  if (diff >= 0) throw changed(`our instruction ${diff} differs`);
}

const short = (k: PublicKey) => `${k.toBase58().slice(0, 4)}…`;

/**
 * `caps` are the relay's compute-budget caps (from its info, else the defaults); only the limit cap applies here. A
 * wallet's higher price goes to the relay, which refuses it with cu_price_too_high, and runTx retries user-paid.
 */
export async function signAsUser(signer: UserSigner, tx: VersionedTransaction, caps: Caps = DEFAULT_CAPS): Promise<VersionedTransaction> {
  const before = Uint8Array.from(tx.message.serialize());
  const signed = await signer.signTransaction(tx);
  assertOnlyBenignChanges(before, signed, caps);
  return signed;
}

/** The compute-budget values in a transaction (limit and price), or null for each one that is missing. */
export function computeBudgetOf(tx: VersionedTransaction): { limit: number | null; price: number | null } {
  const r = resolve(tx.message);
  let limit: number | null = null;
  let price: number | null = null;
  for (const ix of r ?? []) {
    if (ix.program !== CB) continue;
    const d = ix.data;
    if (d.length === 5 && d[0] === CB_SET_LIMIT) limit = u32le(d, 1);
    if (d.length === 9 && d[0] === CB_SET_PRICE) price = Number(u64le(d, 1));
  }
  return { limit, price };
}

/**
 * Ruling 32 (with the review's change): the words for a user-paid send after the relay refused because of the compute
 * price. The amount is the priority fee plus the 5000-lamport base fee, computed from the transaction that will be sent.
 * In dollars only when the caller has a SOL price; otherwise a small amount in SOL.
 */
export function feeNotice(signed: VersionedTransaction, solUsd: number | null = null): string | null {
  const { limit, price } = computeBudgetOf(signed);
  if (price === null || price <= 0) return null;
  const lamports = Math.ceil(((limit ?? 200_000) * price) / 1_000_000) + 5_000;
  const lead = "Your wallet set a higher network fee, so you pay this one yourself";
  if (solUsd !== null && solUsd > 0) return `${lead} (about $${((lamports / 1e9) * solUsd).toFixed(4)}).`;
  const sol = (lamports / 1_000_000_000).toFixed(6).replace(/0+$/, "");
  return `${lead} (a small network fee, \u2248 ${sol} SOL).`;
}
