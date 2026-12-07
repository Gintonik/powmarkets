// The one connected-wallet abstraction every screen uses (faucet, trade, claim, sell, Back the pool, challenge,
// nickname), whichever path connected: a wallet-adapter wallet or Privy. All signing is the adapter's
// signTransaction (partial sign: the relay is fee payer at index 0, the user signs as a non-fee-payer
// authority). Callers send the result through signAsUser (src/lib/sign.ts) so a changed message is refused.
import type { PublicKey, VersionedTransaction } from "@solana/web3.js";

export interface ConnectedWallet {
  /** Base58 address. */
  address: string;
  signTransaction(tx: VersionedTransaction): Promise<VersionedTransaction>;
  /** null when the wallet cannot sign messages (Ledger often): nicknames are skipped, everything else works. */
  signMessage: ((message: Uint8Array) => Promise<Uint8Array>) | null;
}

/** The slice of wallet-adapter's useWallet() we rely on. */
export interface AdapterLike {
  publicKey: PublicKey | null;
  signTransaction?: (<T extends VersionedTransaction>(tx: T) => Promise<T>) | undefined;
  signMessage?: ((message: Uint8Array) => Promise<Uint8Array>) | undefined;
}

/** A connected wallet from the adapter, or null when it is not connected or cannot sign transactions. */
export function fromAdapter(a: AdapterLike): ConnectedWallet | null {
  const { publicKey, signTransaction, signMessage } = a;
  if (!publicKey || !signTransaction) return null;
  return {
    address: publicKey.toBase58(),
    signTransaction: (tx) => signTransaction(tx),
    signMessage: signMessage ? (m) => signMessage(m) : null,
  };
}

/** A direct wallet connection wins over Privy when both exist; otherwise whichever is connected. */
export function pickActive<T extends ConnectedWallet>(direct: T | null, privy: T | null): T | null {
  return direct ?? privy;
}

/** The body for POST /api/faucet. */
export function faucetBody(w: Pick<ConnectedWallet, "address"> | null): { wallet: string } {
  if (!w) throw new Error("Sign in first");
  return { wallet: w.address };
}
