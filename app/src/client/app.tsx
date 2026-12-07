"use client";
import { createContext, useContext } from "react";
import type { ApiConfig } from "../lib/api-types.ts";
import type { Balances } from "./chain.ts";
import type { Polled } from "./data.ts";
import type { Session } from "./session.tsx";

export interface AppCtx {
  session: Session;
  address: string | null;
  balances: Polled<Balances>;
  /** Spendable dollars in micro-USDC; null until the first read. */
  usdc: bigint | null;
  /** Lamports; null until the first read. */
  sol: bigint | null;
  reloadBalances: () => void;
  nickname: string | null;
  openSignIn: () => void;
  toast: (msg: string) => void;
  claimFaucet: () => Promise<void>;
  /** Seconds until the faucet refills for this wallet, or null when it can be used. */
  faucetLeft: number | null;
  faucetBusy: boolean;
  /** This wallet has a faucet claim on record. */
  faucetClaimed: boolean;
  api: ApiConfig | null;
  /** Wallet-changed and other failures, as plain words. */
  slippageBps: number;
  setSlippageBps: (bps: number) => void;
}

export const AppContext = createContext<AppCtx | null>(null);

export function useApp(): AppCtx {
  const v = useContext(AppContext);
  if (!v) throw new Error("AppContext missing");
  return v;
}
