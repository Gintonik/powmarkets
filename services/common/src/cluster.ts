import { silentLogger, type Logger } from "./log.ts";
import { RefusalError } from "./refusal.ts";
import type { Cluster } from "./config.ts";

export const GENESIS_HASHES = {
  devnet: "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG",
  testnet: "4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY",
  mainnetBeta: "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d",
} as const;
export const GENESIS_TIMEOUT_MS = 10_000 as const;

/** Rules 3-5 of docs/services.md §1.1. null = refuse. */
export function detectCluster(hostname: string, genesisHash: string): Cluster | null {
  if (genesisHash === GENESIS_HASHES.devnet) return "devnet";
  const known = Object.values(GENESIS_HASHES) as string[];
  if ((hostname === "127.0.0.1" || hostname === "localhost") && !known.includes(genesisHash))
    return "localnet";
  return null;
}

export async function assertAllowedCluster(opts: {
  rpcUrl: string | undefined;
  configCluster: string;
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
  logger?: Logger;
}): Promise<Cluster> {
  const logger = opts.logger ?? silentLogger;
  const refuse = (reason: string, hostname: string | null, genesis: string | null): never => {
    logger.error("cluster_guard_refused", { reason, hostname, genesis });
    throw new RefusalError("cluster_guard", `cluster guard refused: ${reason}`);
  };

  let url: URL | null = null;
  try {
    if (opts.rpcUrl) url = new URL(opts.rpcUrl);
  } catch {
    url = null;
  }
  if (!url || (url.protocol !== "http:" && url.protocol !== "https:"))
    return refuse("RPC_URL missing or not an http(s) URL", url?.hostname ?? null, null);
  const hostname = url.hostname;

  let genesis: unknown;
  try {
    const f = opts.fetch ?? globalThis.fetch;
    const res = await f(opts.rpcUrl as string, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getGenesisHash" }),
      signal: AbortSignal.timeout(opts.timeoutMs ?? GENESIS_TIMEOUT_MS),
    });
    if (!res.ok) return refuse(`getGenesisHash HTTP ${res.status}`, hostname, null);
    const body = (await res.json()) as { result?: unknown; error?: unknown };
    if (body.error !== undefined) return refuse("getGenesisHash returned an error", hostname, null);
    genesis = body.result;
  } catch {
    return refuse("getGenesisHash failed or timed out", hostname, null);
  }
  if (typeof genesis !== "string")
    return refuse("getGenesisHash result is not a string", hostname, null);

  const cluster = detectCluster(hostname, genesis);
  if (cluster === null)
    return refuse("cluster is not devnet or a local test chain", hostname, genesis);
  if (cluster !== opts.configCluster)
    return refuse(`config cluster does not match detected cluster ${cluster}`, hostname, genesis);
  return cluster;
}
