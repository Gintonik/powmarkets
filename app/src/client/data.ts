"use client";
// Polling hooks for the screens. Chain facts (prices, phases, chain_now) come from pow-web; balances come
// from the RPC proxy. Countdowns use chain_now plus local elapsed time, never the device clock alone.
import { playable } from "../lib/playable.ts";
import { useCallback, useContext, useEffect, useMemo, useRef, useState, createContext } from "react";
import { PublicKey } from "@solana/web3.js";
import type {
  ApiConfig,
  ForecastResponse,
  LeaderboardResponse,
  MarketDetail,
  MarketsResponse,
  RegionInfo,
  WalletResponse,
} from "../lib/api-types.ts";
import type { ClusterCheck } from "../lib/cluster.ts";
import { apiGet } from "./api.ts";
import { fetchBalances, type Balances } from "./chain.ts";

export interface Polled<T> {
  data: T | null;
  error: Error | null;
  loading: boolean;
  /** Local time (ms) of the last good answer. */
  at: number | null;
  reload: () => void;
}

export function usePoll<T>(fetcher: (() => Promise<T>) | null, key: string, ms: number): Polled<T> {
  const [state, setState] = useState<{ data: T | null; error: Error | null; at: number | null }>({
    data: null,
    error: null,
    at: null,
  });
  const [tick, setTick] = useState(0);
  const fRef = useRef(fetcher);
  fRef.current = fetcher;
  useEffect(() => {
    setState({ data: null, error: null, at: null });
  }, [key]);
  useEffect(() => {
    if (!fRef.current) return;
    let live = true;
    const hidden = () => typeof document !== "undefined" && document.hidden;
    const run = () => {
      const f = fRef.current;
      if (!f) return;
      // No polling from a hidden tab; it catches up the moment it is shown again.
      if (hidden()) return;
      f().then(
        (data) => live && setState({ data, error: null, at: Date.now() }),
        (error: unknown) =>
          live && setState((s) => ({ ...s, error: error instanceof Error ? error : new Error(String(error)) })),
      );
    };
    run();
    const id = setInterval(run, ms);
    const onShow = () => {
      if (!hidden()) run();
    };
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", onShow);
    return () => {
      live = false;
      clearInterval(id);
      if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onShow);
    };
  }, [key, ms, tick, fetcher === null]);
  const reload = useCallback(() => setTick((t) => t + 1), []);
  return { ...state, loading: state.data === null && state.error === null, reload };
}

/** Seconds since the epoch on the chain clock, ticking each second between polls. */
export function useChainNow(chainNow: number | null, fetchedAtMs: number | null): number | null {
  const [, setT] = useState(0);
  useEffect(() => {
    const id = setInterval(() => setT((t) => t + 1), 1000);
    return () => clearInterval(id);
  }, []);
  if (chainNow === null || fetchedAtMs === null) return null;
  return chainNow + Math.max(0, Math.floor((Date.now() - fetchedAtMs) / 1000));
}

/** Seconds for showing a countdown only: chain time when we have it, else this device's clock. Never use it to gate anything. */
export function useDisplayNow(chainNow: number | null, fetchedAtMs: number | null): number {
  return useChainNow(chainNow, fetchedAtMs) ?? Math.floor(Date.now() / 1000);
}

/** The listed markets (the landing page). Hidden markets (services/web/data/hidden-markets.txt) and markets whose
 *  rules don't check are left out (the server leaves them out too). */
export function useMarkets(): Polled<MarketsResponse> {
  return usePoll(
    () => apiGet<MarketsResponse>("/api/markets").then((r) => ({ ...r, markets: r.markets.filter(playable) })),
    "markets",
    10_000,
  );
}

/** Every market, hidden ones too: My bets and profiles, so holders can still see and claim them (2026-12-04). */
export function useAllMarkets(): Polled<MarketsResponse> {
  return usePoll(() => apiGet<MarketsResponse>("/api/markets?all=1"), "markets-all", 10_000);
}

const allMarkets = () => apiGet<MarketsResponse>("/api/markets?all=1");
/** The same list for the "Collect" banner: only while someone is signed in, and less often. */
export function useAllMarketsWhen(on: boolean): Polled<MarketsResponse> {
  return usePoll(on ? allMarkets : null, "markets-all-collect", 30_000);
}

export function useMarket(id: string | null): Polled<MarketDetail & MarketsResponse> {
  const f = useMemo(
    () => (id === null ? null : () => apiGet<MarketDetail & MarketsResponse>(`/api/markets/${id}`)),
    [id],
  );
  return usePoll(f, `market:${id}`, 10_000);
}

export function useRegions(): Polled<RegionInfo[]> {
  return usePoll(() => apiGet<RegionInfo[]>("/api/regions"), "regions", 60_000);
}

const forecastCache = new Map<string, { at: number; p: Promise<ForecastResponse> }>();
export function loadForecast(id: string): Promise<ForecastResponse> {
  const hit = forecastCache.get(id);
  if (hit && Date.now() - hit.at < 300_000) return hit.p;
  const p = apiGet<ForecastResponse>(`/api/markets/${id}/forecast`);
  forecastCache.set(id, { at: Date.now(), p });
  p.catch(() => forecastCache.delete(id));
  return p;
}

/** `null` while loading; a response with status "unavailable" when it could not be read. */
export function useForecast(id: string | null): ForecastResponse | null {
  const [f, setF] = useState<ForecastResponse | null>(null);
  useEffect(() => {
    setF(null);
    if (id === null) return;
    let live = true;
    loadForecast(id).then(
      (r) => live && setF(r),
      () => live && setF({ status: "unavailable", fetched_at: null }),
    );
    return () => {
      live = false;
    };
  }, [id]);
  return f;
}

export function useBalances(address: string | null, ms = 10_000): Polled<Balances> {
  const f = useMemo(() => (address === null ? null : () => fetchBalances(new PublicKey(address))), [address]);
  return usePoll(f, `bal:${address}`, ms);
}

export function useWalletStats(address: string | null): Polled<WalletResponse> {
  const f = useMemo(
    () => (address === null ? null : () => apiGet<WalletResponse>(`/api/wallets/${address}`)),
    [address],
  );
  return usePoll(f, `wallet:${address}`, 30_000);
}

export function useLeaderboard(board: "profit" | "powder", season: string | null): Polled<LeaderboardResponse> {
  const q = `board=${board}${season ? `&season=${encodeURIComponent(season)}` : ""}`;
  return usePoll(() => apiGet<LeaderboardResponse>(`/api/leaderboard?${q}`), `lb:${q}`, 30_000);
}

export function useNickname(address: string | null): Polled<{ wallet: string; nickname: string | null; picture?: string | null }> {
  const f = useMemo(
    () =>
      address === null
        ? null
        : () => apiGet<{ wallet: string; nickname: string | null; picture?: string | null }>(`/api/nickname/${address}`),
    [address],
  );
  return usePoll(f, `nick:${address}`, 60_000);
}

export interface ClusterState {
  status: "checking" | ClusterCheck;
  api: ApiConfig | null;
  retry: () => void;
}
export const ClusterContext = createContext<ClusterState>({ status: "checking", api: null, retry: () => undefined });
export const useCluster = (): ClusterState => useContext(ClusterContext);
