"use client";
// Privy provider (docs/webapp.md §2.3): email and Google only. Loaded only when a real App ID is configured, and
// always INSIDE the wallet-adapter WalletProvider (it never wraps or replaces it). Devnet only:
// no mainnet entry in config.solana.rpcs, and the RPC is our own /api/rpc proxy (never a provider host).
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  PrivyProvider,
  useLoginWithEmail,
  useLoginWithOAuth,
  usePrivy,
} from "@privy-io/react-auth";
import {
  useCreateWallet,
  useSignMessage,
  useSignTransaction,
  useWallets,
} from "@privy-io/react-auth/solana";
import { createSolanaRpc, createSolanaRpcSubscriptions } from "@solana/kit";
import { VersionedTransaction } from "@solana/web3.js";
import { PrivySessionContext, type PrivySession } from "./session.tsx";
import { embeddedSolanaAddresses, embeddedWalletOf, type LinkedAccountLike } from "../lib/privy-wallet.ts";

const CHAIN = "solana:devnet" as const;
const NO_POPUP = { uiOptions: { showWalletUIs: false } };
const WALLET_WAIT_MS = 15_000;

function Bridge({ children }: { children: ReactNode }) {
  const { ready, authenticated, logout, user } = usePrivy();
  const { wallets, ready: walletsReady } = useWallets();
  const { signTransaction } = useSignTransaction();
  const { signMessage } = useSignMessage();
  const email = useLoginWithEmail();
  const oauth = useLoginWithOAuth();
  const { createWallet } = useCreateWallet();
  // the user's embedded wallet only, never simply the first one listed (an external wallet linked to the same Privy
  // account must not become the signer or the shown address; audit 2026-12-07)
  const linked = user?.linkedAccounts as readonly LinkedAccountLike[] | undefined;
  const wallet = embeddedWalletOf(wallets, linked);
  // Privy completes the Google return inside useLoginWithOAuth and keeps any failure in oauth.state: show it.
  const oauthError =
    oauth.state.status === "error" ? `Google sign-in didn't finish: ${oauth.state.error?.message ?? "try again"}.` : null;
  // Signed in but no Privy EMBEDDED Solana wallet yet: make one, once. Only the embedded wallet counts: a Google user
  // whose Privy account also links an external wallet (e.g. Solflare from an earlier wallet login) has no wallet we
  // can sign with here, and Privy's createOnLogin "users-without-wallets" skips them (live bug 2026-12-03).
  const hasSolanaWallet = embeddedSolanaAddresses(linked).size > 0;
  const creating = useRef(false);
  const [walletError, setWalletError] = useState<string | null>(null);
  useEffect(() => {
    if (ready && authenticated && walletsReady && !wallet && !hasSolanaWallet && !creating.current) {
      creating.current = true;
      createWallet().catch((e: unknown) =>
        setWalletError(`Couldn't set up your wallet: ${e instanceof Error ? e.message : "try again"}.`),
      );
    }
  }, [ready, authenticated, walletsReady, wallet, hasSolanaWallet, createWallet]);
  // signed out: the next sign-in (another user, same page) may need its own wallet made, and starts with no error
  useEffect(() => {
    if (ready && !authenticated) {
      creating.current = false;
      setWalletError(null);
    }
  }, [ready, authenticated]);
  // the account has an embedded wallet but Privy hasn't listed it: never "loading" for ever (review, 2026-12-07)
  useEffect(() => {
    if (!(ready && authenticated && walletsReady && !wallet && hasSolanaWallet)) return;
    const t = setTimeout(() => {
      setWalletError("We couldn't find your wallet. Sign out and sign in again.");
    }, WALLET_WAIT_MS);
    return () => {
      clearTimeout(t);
    };
  }, [ready, authenticated, walletsReady, wallet, hasSolanaWallet]);

  const session = useMemo<PrivySession>(() => {
    const mode =
      !ready || (authenticated && !walletsReady) || (authenticated && !wallet && !walletError)
        ? "loading"
        : authenticated && wallet
          ? "signed_in"
          : "signed_out";
    return {
      mode,
      ready,
      address: mode === "signed_in" && wallet ? wallet.address : null,
      method: user?.google ? "Google" : user?.email ? "Email" : null,
      error: oauthError ?? walletError,
      emailSendCode: async (addr) => {
        await email.sendCode({ email: addr });
      },
      emailVerify: async (code) => {
        await email.loginWithCode({ code });
      },
      loginGoogle: async () => {
        await oauth.initOAuth({ provider: "google" });
      },
      logout: async () => {
        await logout();
      },
      signTransaction: async (tx) => {
        if (!wallet) throw new Error("No wallet");
        const out = await signTransaction({
          transaction: tx.serialize(),
          wallet,
          chain: CHAIN,
          options: NO_POPUP,
        });
        return VersionedTransaction.deserialize(out.signedTransaction);
      },
      signMessage: async (message) => {
        if (!wallet) throw new Error("No wallet");
        const out = await signMessage({ message, wallet, options: NO_POPUP });
        return out.signature;
      },
    };
  }, [ready, authenticated, walletsReady, wallet, email, oauth, logout, user, oauthError, walletError, signTransaction, signMessage]);

  return <PrivySessionContext.Provider value={session}>{children}</PrivySessionContext.Provider>;
}

export default function PrivyRoot({ appId, children }: { appId: string; children: ReactNode }) {
  const origin = typeof window === "undefined" ? "" : window.location.origin;
  const solana = useMemo(
    () => ({
      rpcs: {
        [CHAIN]: {
          rpc: createSolanaRpc(`${origin}/api/rpc`),
          // Never used by our code (it polls). Same-origin, so no outside host is ever contacted.
          rpcSubscriptions: createSolanaRpcSubscriptions(`${origin.replace(/^http/, "ws")}/api/rpc`),
        },
      },
    }),
    [origin],
  );
  return (
    <PrivyProvider
      appId={appId}
      config={{
        appearance: {
          walletChainType: "solana-only",
          theme: "dark",
          accentColor: "#3FA9F5", // Glacier (POW brand kit)
          logo: "/pow-logo.svg",
          landingHeader: "Sign in to POW Markets",
          loginMessage: "Trade the storm.",
          showWalletLoginFirst: false,
        },
        loginMethods: ["email", "google"],
        embeddedWallets: {
          showWalletUIs: false,
          solana: { createOnLogin: "users-without-wallets" },
        },
        solana,
      }}
    >
      <Bridge>{children}</Bridge>
    </PrivyProvider>
  );
}
