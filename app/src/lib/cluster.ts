// Cluster safety (docs/webapp.md §2.1, W4): no transaction unless the build is devnet (or the test-only
// localnet) and the RPC genesis hash equals the built one.

export const DEVNET_GENESIS = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";

export type ClusterCheck = "ok" | "wrong_cluster" | "app_outdated" | "unreachable";

async function retry<T>(f: () => Promise<T>, attempts: number): Promise<T | undefined> {
  for (let i = 0; i < attempts; i++) {
    try {
      return await f();
    } catch {
      // try again
    }
  }
  return undefined;
}

export async function checkCluster(
  built: { genesisHash: string; programId: string; usdcMint: string; cluster: string },
  fetchGenesis: () => Promise<string>,
  fetchApiConfig: () => Promise<{ cluster: string; program_id: string; usdc_mint: string }>,
  attempts = 3,
): Promise<ClusterCheck> {
  if (built.cluster !== "devnet" && built.cluster !== "localnet") return "wrong_cluster";
  if (built.cluster === "devnet" && built.genesisHash !== DEVNET_GENESIS) return "wrong_cluster";
  const genesis = await retry(fetchGenesis, attempts);
  if (genesis === undefined) return "unreachable";
  if (genesis !== built.genesisHash) return "wrong_cluster";
  const api = await retry(fetchApiConfig, attempts);
  if (api === undefined || api === null) return "unreachable";
  if (
    api.cluster !== built.cluster ||
    api.program_id !== built.programId ||
    api.usdc_mint !== built.usdcMint
  )
    return "app_outdated";
  return "ok";
}
