"use client";
// The sign-in session the screens see. One abstraction for every way of connecting: a wallet through the
// wallet adapter (Phantom, Solflare, Backpack, Jupiter, Ledger, ...) or Privy (email / Google). Screens only
// know "loading", "signed_out" or "signed_in" and can ask for signatures. The value is built by
// SessionComposer (WalletRoot.tsx); PrivyRoot only supplies the Privy half (PrivySessionContext).
import { createContext, useContext } from "react";
import type { VersionedTransaction } from "@solana/web3.js";
import type { SignInWallet } from "../lib/signin.ts";

export type SessionMode = "loading" | "signed_out" | "signed_in";

/** The Privy half, provided by PrivyRoot when (and only when) Privy is mounted. */
export interface PrivySession {
  mode: SessionMode;
  /** Privy itself has loaded (false while it starts, or forever when a blocker stops it). */
  ready: boolean;
  address: string | null;
  /** How the Privy user signed in, for the profile card. */
  method: "Email" | "Google" | null;
  /** A sign-in that did not finish (the Google return, or the wallet set-up), in plain words. */
  error: string | null;
  emailSendCode(email: string): Promise<void>;
  emailVerify(code: string): Promise<void>;
  loginGoogle(): Promise<void>;
  logout(): Promise<void>;
  signTransaction(tx: VersionedTransaction): Promise<VersionedTransaction>;
  signMessage(message: Uint8Array): Promise<Uint8Array>;
}

export interface Session {
  mode: SessionMode;
  /** Base58 wallet address when signed in. */
  address: string | null;
  /** How the user is connected right now. */
  source: "wallet" | "privy" | null;
  /** Name of the connected wallet ("Phantom"), when connected with a wallet. */
  walletName: string | null;
  /** How you are signed in, for the profile card: the wallet's name, or "Email" / "Google". */
  signInLabel: string | null;
  /** Why an email / Google sign-in did not finish; shown once as a toast. */
  signInError: string | null;
  /** False for wallets without signMessage (Ledger often): nicknames are skipped, everything else works. */
  canSignMessages: boolean;
  /** True when Privy is mounted and ready: the sign-in sheet then also offers email and Google. */
  hasPrivy: boolean;
  /** Privy never got ready (an ad blocker, Brave Shields, a privacy extension, a dead network): wallets only. */
  privyBlocked: boolean;
  /** Opens the wallet-adapter modal. */
  openWallets(): void;
  /** The sign-in card's wallets: the adapter's list, installed ones with their own icon (2026-12-05). */
  wallets: readonly SignInWallet[];
  /** Picks a wallet; the adapter connects to it (autoConnect). Failures arrive as the usual wallet-error toast. */
  connectWallet(name: string): void;
  emailSendCode(email: string): Promise<void>;
  emailVerify(code: string): Promise<void>;
  loginGoogle(): Promise<void>;
  /** Disconnects the wallet and forgets it (no reconnect on the next visit), and signs out of Privy. */
  logout(): Promise<void>;
  /** Forgets the connected wallet, then opens the wallet chooser. */
  switchWallet(): Promise<void>;
  /** Adds only the user's signature; the caller checks the message did not change (signAsUser). */
  signTransaction(tx: VersionedTransaction): Promise<VersionedTransaction>;
  signMessage(message: Uint8Array): Promise<Uint8Array>;
  /**
   * The wallet signs AND sends (Wallet Standard, chain named: lib/standard-sign.ts standardSender); resolves to the
   * signature. Only /approve-update/ uses it. null unless a standard wallet that can is connected directly (never Privy).
   */
  signAndSend: ((tx: VersionedTransaction) => Promise<string>) | null;
}

const none = async (): Promise<never> => {
  throw new Error("Sign-in is not available");
};

export function idleSession(mode: SessionMode): Session {
  return {
    mode,
    address: null,
    source: null,
    walletName: null,
    signInLabel: null,
    signInError: null,
    canSignMessages: false,
    hasPrivy: false,
    privyBlocked: false,
    openWallets: () => undefined,
    wallets: [],
    connectWallet: () => undefined,
    emailSendCode: none,
    emailVerify: none,
    loginGoogle: none,
    logout: async () => undefined,
    switchWallet: async () => undefined,
    signTransaction: none,
    signMessage: none,
    signAndSend: null,
  };
}

export const SessionContext = createContext<Session>(idleSession("loading"));
export const PrivySessionContext = createContext<PrivySession | null>(null);

export function useSession(): Session {
  return useContext(SessionContext);
}
