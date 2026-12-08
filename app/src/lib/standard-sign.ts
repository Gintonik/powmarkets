// Signing with a Wallet Standard wallet, always naming the network (2026-12-06). The wallet adapter's
// StandardWalletAdapter calls solana:signTransaction with no `chain`, and some wallets (Otta) take a missing chain
// as mainnet: "This site is requesting a Mainnet transaction, but your wallet is set to Devnet", and Approve stays
// off. So for every standard wallet the app calls the wallet's own features with chain = solana:<cluster>. Wallets
// that are not Wallet Standard (Ledger) keep the adapter's path. The app never uses signIn (sign-in is a plain
// connect), and signAndSendTransaction only on /approve-update/ (standardSender): everything else is sent by the relay
// or /api/rpc.
// Plain structural types: no adapter import, so it runs in node tests with a mock wallet.
import { VersionedTransaction } from "@solana/web3.js";
import type { ConnectedWallet } from "./connected.ts";

export type SolanaChain = `solana:${string}`;

export const chainOf = (cluster: string): SolanaChain => `solana:${cluster}`;

export interface StdAccount {
  readonly address: string;
  readonly chains: readonly string[];
  readonly features: readonly string[];
}

export interface StdWallet {
  readonly name?: string;
  readonly accounts: readonly StdAccount[];
  readonly features: Readonly<Record<string, unknown>>;
}

const SIGN_TX = "solana:signTransaction";
const SIGN_MSG = "solana:signMessage";
const SIGN_AND_SEND = "solana:signAndSendTransaction";

type SignTxFeature = {
  signTransaction(...inputs: { account: StdAccount; transaction: Uint8Array; chain: string }[]): Promise<
    readonly { signedTransaction: Uint8Array }[]
  >;
};
type SignMsgFeature = {
  signMessage(...inputs: { account: StdAccount; message: Uint8Array }[]): Promise<
    readonly { signedMessage?: Uint8Array; signature: Uint8Array }[]
  >;
};

type SendFeature = {
  signAndSendTransaction(
    ...inputs: { account: StdAccount; transaction: Uint8Array; chain: string; options?: { preflightCommitment?: string } }[]
  ): Promise<readonly { signature: Uint8Array }[]>;
};

/** An error with the wallet adapter's class names, so walletErrorText words it the same way. */
export class StdWalletError extends Error {
  readonly error: unknown;
  constructor(name: string, message: string, cause?: unknown) {
    super(message);
    this.name = name;
    this.error = cause;
  }
}

const hasFn = (o: unknown, fn: string): boolean =>
  typeof o === "object" && o !== null && typeof (o as Record<string, unknown>)[fn] === "function";

/** A Wallet Standard wallet that can sign transactions (the adapter's `wallet` for standard wallets). */
export function isStdWallet(w: unknown): w is StdWallet {
  if (typeof w !== "object" || w === null) return false;
  const o = w as { accounts?: unknown; features?: unknown };
  return Array.isArray(o.accounts) && typeof o.features === "object" && o.features !== null && hasFn((o.features as Record<string, unknown>)[SIGN_TX], "signTransaction");
}

const toBytes = (v: unknown): Uint8Array | null => {
  if (v instanceof Uint8Array) return Uint8Array.from(v); // a copy: the wallet keeps no handle on it
  // some wallets hand back a plain array (or a Buffer-like {data: [...]}) across their messaging bridge
  const arr = Array.isArray(v) ? v : typeof v === "object" && v !== null && Array.isArray((v as { data?: unknown }).data) ? (v as { data: unknown[] }).data : null;
  if (arr && arr.every((x) => Number.isInteger(x) && (x as number) >= 0 && (x as number) <= 255)) return Uint8Array.from(arr as number[]);
  return null;
};

const sameBytes = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * Signers for the connected account of a standard wallet, with the chain always given. The account is looked up
 * at each call (a wallet can switch accounts). Nothing is refused up front over the chain (some wallets list only
 * mainnet yet sign Devnet); a refusal about the network becomes a WalletChainError (chainRefusal).
 */
export function standardSigner(
  wallet: StdWallet,
  address: string,
  chain: SolanaChain,
): {
  signTransaction(tx: Uint8Array): Promise<Uint8Array>;
  signMessage: ((message: Uint8Array) => Promise<Uint8Array>) | null;
} {
  const account = (feature: string): StdAccount => {
    const a = wallet.accounts.find((x) => x.address === address);
    if (!a) throw new StdWalletError("WalletNotConnectedError", "The wallet's account changed.");
    if (!a.features.includes(feature)) throw new StdWalletError("WalletAccountError", `The account can't ${feature}.`);
    return a;
  };
  const msgFeature = wallet.features[SIGN_MSG];
  // as the adapter did: no message signing when the connected account doesn't offer it (a hardware account inside
  // a software wallet), so nicknames are skipped and the picture screen says so
  const msgOk = hasFn(msgFeature, "signMessage") && (wallet.accounts.find((x) => x.address === address)?.features.includes(SIGN_MSG) ?? false);
  return {
    async signTransaction(tx) {
      const a = account(SIGN_TX);
      // never refused up front (bug hunt 2026-12-07): some wallets list only mainnet yet sign Devnet fine. The chain is
      // named and the wallet decides; the "switch to Devnet" words show only when it refuses over the network.
      let out: readonly { signedTransaction: unknown }[];
      try {
        out = await (wallet.features[SIGN_TX] as SignTxFeature).signTransaction({ account: a, transaction: tx, chain });
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        throw new StdWalletError(chainRefusal(msg, a.chains, chain) ? "WalletChainError" : "WalletSignTransactionError", msg, e);
      }
      const signed = Array.isArray(out) ? toBytes(out[0]?.signedTransaction) : null;
      if (!signed) throw new StdWalletError("WalletSignTransactionError", "The wallet returned no signed transaction.");
      return signed;
    },
    signMessage: msgOk
      ? async (message) => {
          const a = account(SIGN_MSG);
          let out: readonly { signedMessage?: unknown; signature: unknown }[];
          try {
            out = await (msgFeature as SignMsgFeature).signMessage({ account: a, message });
          } catch (e) {
            throw new StdWalletError("WalletSignMessageError", e instanceof Error ? e.message : String(e), e);
          }
          const first = Array.isArray(out) ? out[0] : undefined;
          const sig = toBytes(first?.signature);
          if (!sig || sig.length !== 64) throw new StdWalletError("WalletSignMessageError", "The wallet returned no signature.");
          // a wallet that signed something else (a prefixed message) made a signature the server will refuse
          const signedMessage = first?.signedMessage === undefined ? message : toBytes(first.signedMessage);
          if (!signedMessage || !sameBytes(signedMessage, message))
            throw new StdWalletError("WalletSignMessageError", "The wallet signed a different message.");
          return sig;
        }
      : null,
  };
}

/**
 * A wallet's refusal that is about the network: its words name one ("…requesting a Mainnet transaction, but your wallet
 * is set to Devnet"), or the account doesn't list the chain and the refusal wasn't the player's own cancel.
 */
export function chainRefusal(message: string, chains: readonly string[], chain: string): boolean {
  // the player's own cancel first: "User rejected the Devnet transaction" is a cancel, not a network problem
  if (/reject|cancel|denied|declin|closed/i.test(message)) return false;
  if (/main[- ]?net|dev[- ]?net|test[- ]?net|cluster|(wrong|different|unsupported) (network|chain)/i.test(message)) return true;
  return chains.length > 0 && !chains.includes(chain);
}

/** Rejects with a WalletTimeoutError when the wallet hasn't answered in `ms` (a wallet window left behind). */
export function withWalletTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new StdWalletError("WalletTimeoutError", "The wallet didn't answer."));
    }, ms);
  });
  return Promise.race([p, late]).finally(() => {
    clearTimeout(timer);
  });
}

/**
 * Sign and send through the wallet itself, with the chain named; resolves to the 64-byte signature. Only
 * /approve-update/ uses it (2026-12-07): /api/rpc relays transactions for this site's own program only, and the
 * loader's Upgrade instruction is not one. null when the wallet or the connected account can't.
 */
export function standardSender(
  wallet: StdWallet,
  address: string,
  chain: SolanaChain,
): ((tx: Uint8Array) => Promise<Uint8Array>) | null {
  const feature = wallet.features[SIGN_AND_SEND];
  if (!hasFn(feature, "signAndSendTransaction")) return null;
  if (!(wallet.accounts.find((x) => x.address === address)?.features.includes(SIGN_AND_SEND) ?? false)) return null;
  return async (tx) => {
    const a = wallet.accounts.find((x) => x.address === address);
    if (!a) throw new StdWalletError("WalletNotConnectedError", "The wallet's account changed.");
    let out: readonly { signature: unknown }[];
    try {
      out = await (feature as SendFeature).signAndSendTransaction({
        account: a,
        transaction: tx,
        chain,
        options: { preflightCommitment: "confirmed" },
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      throw new StdWalletError(chainRefusal(msg, a.chains, chain) ? "WalletChainError" : "WalletSendTransactionError", msg, e);
    }
    const sig = Array.isArray(out) ? toBytes(out[0]?.signature) : null;
    if (!sig || sig.length !== 64) throw new StdWalletError("WalletSendTransactionError", "The wallet returned no signature.");
    return sig;
  };
}

/** The connected wallet for a standard wallet: the app's ConnectedWallet, signing with the chain named. */
export function fromStandard(wallet: StdWallet, address: string, chain: SolanaChain): ConnectedWallet {
  const s = standardSigner(wallet, address, chain);
  return {
    address,
    signTransaction: async (tx) => VersionedTransaction.deserialize(await s.signTransaction(tx.serialize())),
    signMessage: s.signMessage,
  };
}
