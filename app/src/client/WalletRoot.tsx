"use client";
// Wallet sign-in through the standard Solana wallet adapter. Phantom, Solflare, Backpack and Jupiter register
// themselves through Wallet Standard; Ledger is added explicitly. Privy (when configured) is mounted INSIDE this
// and only adds email / Google; it never wraps or replaces the WalletProvider. No RPC connection is made here
// (the app reads and sends through its own /api/rpc proxy), so there is no ConnectionProvider.
import { useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { WalletReadyState, type WalletError, type WalletName } from "@solana/wallet-adapter-base";
import { WalletProvider, useWallet } from "@solana/wallet-adapter-react";
import { WalletModalProvider, useWalletModal } from "@solana/wallet-adapter-react-ui";
import type { Adapter } from "@solana/wallet-adapter-base";
import { config } from "../generated/config.ts";
import { fromAdapter, pickActive, type ConnectedWallet } from "../lib/connected.ts";
import { chainOf, fromStandard, isStdWallet, standardSender } from "../lib/standard-sign.ts";
import { base58 } from "./fmt.ts";
import { NAMED_WALLETS } from "../lib/wallets.ts";
import { WALLET_LOGOS } from "../lib/wallet-logos.ts";
import { PrivySessionContext, SessionContext, type Session } from "./session.tsx";
import { reportWalletError } from "./wallet-errors.ts";

/** The wallet-adapter provider and modal. Wallet Standard wallets are found by the adapter itself. */
export function WalletRoot({ children }: { children: ReactNode }) {
  // Ledger is added explicitly, in the browser only: its Ledger libraries are ES modules that cannot load while
  // Next prerenders the pages in Node. Everything else registers itself through Wallet Standard.
  const [wallets, setWallets] = useState<Adapter[]>([]);
  useEffect(() => {
    let live = true;
    void import("@solana/wallet-adapter-ledger").then(({ LedgerWalletAdapter }) => {
      if (live) setWallets([new LedgerWalletAdapter()]);
    });
    return () => {
      live = false;
    };
  }, []);
  const onError = useCallback((e: WalletError, adapter?: { name?: string }) => reportWalletError(e, adapter?.name ?? null), []);
  return (
    <WalletProvider wallets={wallets} autoConnect onError={onError}>
      <WalletModalProvider>
        <GetWalletLinks />
        {children}
      </WalletModalProvider>
    </WalletProvider>
  );
}

/** "Get Phantom" style links with the real logos, shown over the wallet modal for people with no wallet yet. */
function GetWalletLinks() {
  const { visible } = useWalletModal();
  if (!visible) return null;
  return (
    <div className="get-wallets">
      <span className="fine">No wallet yet?</span>
      {NAMED_WALLETS.map((w) => (
        <a key={w.name} href={w.url} target="_blank" rel="noopener noreferrer">
          {WALLET_LOGOS[w.name] && <img src={WALLET_LOGOS[w.name]} alt="" width={20} height={20} />}
          Get {w.name}
        </a>
      ))}
    </div>
  );
}

/** The network every standard-wallet signature names (solana:devnet): see lib/standard-sign.ts. */
const CHAIN = chainOf(config.cluster);

/** How long sign-in may show "Loading…" before the buttons work anyway. */
const SIGNIN_WAIT_MS = 8_000;

/**
 * Builds the Session screens use: the wallet when one is connected (wins), else Privy when it is signed in.
 * `privy` says whether Privy is not used, still loading, or mounted (then PrivySessionContext has its half).
 */
export function SessionComposer({ privy, children }: { privy: "none" | "pending" | "ready"; children: ReactNode }) {
  const adapter = useWallet();
  const { setVisible } = useWalletModal();
  const priv = useContext(PrivySessionContext);
  const { publicKey, signTransaction, signMessage, connecting, disconnecting, disconnect, select, wallet, wallets } = adapter;
  // The sign-in card lists these with their own icons; "Detected" = installed in this browser.
  const walletList = useMemo(
    () => wallets.map((w) => ({ name: w.adapter.name, icon: w.adapter.icon ?? null, detected: w.readyState === WalletReadyState.Installed })),
    [wallets],
  );
  const connectWallet = useCallback((name: string) => select(name as WalletName), [select]);

  // A Wallet Standard wallet (the adapter's `wallet`) signs through its own features with the chain named; the
  // adapter leaves the chain out, which some wallets read as mainnet (Otta, 2026-12-06). Others (Ledger): the adapter.
  const std: unknown = (wallet?.adapter as { wallet?: unknown } | undefined)?.wallet;
  const direct = useMemo(
    () =>
      publicKey && signTransaction && isStdWallet(std)
        ? fromStandard(std, publicKey.toBase58(), CHAIN)
        : fromAdapter({ publicKey, signTransaction, signMessage }),
    [publicKey, signTransaction, signMessage, std],
  );
  // /approve-update/ only: the wallet sends the loader's Upgrade itself (lib/standard-sign.ts standardSender)
  const sender = useMemo(
    () => (publicKey && isStdWallet(std) ? standardSender(std, publicKey.toBase58(), CHAIN) : null),
    [publicKey, std],
  );
  const privyWallet = useMemo<ConnectedWallet | null>(
    () =>
      priv && priv.mode === "signed_in" && priv.address
        ? { address: priv.address, signTransaction: priv.signTransaction, signMessage: priv.signMessage }
        : null,
    [priv],
  );
  const active = pickActive(direct, privyWallet);
  const walletName = direct ? (wallet?.adapter.name ?? null) : null;

  const [ready, setReady] = useState(false);
  useEffect(() => setReady(true), []);

  // Never greyed out for good: if Privy (or a remembered wallet reconnecting) is still not ready after 8 s, the
  // buttons work anyway. A blocker (ad blocker, Brave Shields, privacy extension) can stop Privy from ever loading.
  const waiting = !active && (connecting || privy === "pending" || priv?.mode === "loading");
  const [stuck, setStuck] = useState(false);
  useEffect(() => {
    if (!waiting) {
      setStuck(false);
      return;
    }
    const t = setTimeout(() => setStuck(true), SIGNIN_WAIT_MS);
    return () => clearTimeout(t);
  }, [waiting]);

  // Disconnect AND forget: autoConnect reconnects to the wallet remembered in localStorage ("walletName") on
  // every visit, so the remembered name is cleared even if the wallet's own disconnect fails.
  const forgetWallet = useCallback(async () => {
    try {
      if (wallet) await disconnect();
    } finally {
      select(null);
    }
  }, [wallet, disconnect, select]);

  const session = useMemo<Session>(() => {
    let mode: Session["mode"];
    if (active) mode = "signed_in";
    else if (!ready || disconnecting || (waiting && !stuck)) mode = "loading";
    else mode = "signed_out";
    return {
      mode,
      address: active?.address ?? null,
      source: active === null ? null : active === direct ? "wallet" : "privy",
      walletName,
      signInLabel: direct ? walletName : priv?.method ?? null,
      signInError: priv?.error ?? null,
      canSignMessages: active !== null && active.signMessage !== null,
      hasPrivy: privy === "ready" && priv !== null && priv.ready,
      privyBlocked: stuck && privy !== "none" && (privy === "pending" || priv?.ready === false),
      openWallets: () => setVisible(true),
      wallets: walletList,
      connectWallet,
      emailSendCode: (e) => (priv ? priv.emailSendCode(e) : Promise.reject(new Error("Sign-in is not available"))),
      emailVerify: (c) => (priv ? priv.emailVerify(c) : Promise.reject(new Error("Sign-in is not available"))),
      loginGoogle: () => (priv ? priv.loginGoogle() : Promise.reject(new Error("Sign-in is not available"))),
      logout: async () => {
        await forgetWallet();
        if (priv && priv.mode === "signed_in") await priv.logout();
      },
      switchWallet: async () => {
        await forgetWallet();
        setVisible(true);
      },
      signTransaction: (tx) => (active ? active.signTransaction(tx) : Promise.reject(new Error("Sign in first"))),
      signMessage: (m) =>
        active && active.signMessage ? active.signMessage(m) : Promise.reject(new Error("This wallet can't sign messages.")),
      signAndSend: active !== null && active === direct && sender ? async (tx) => base58(await sender(tx.serialize())) : null,
    };
  }, [active, direct, sender, walletName, ready, waiting, stuck, disconnecting, privy, priv, setVisible, forgetWallet, walletList, connectWallet]);

  return (
    <SessionContext.Provider value={session}>{children}</SessionContext.Provider>
  );
}

