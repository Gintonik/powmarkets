"use client";
// Cluster safety (docs/webapp.md §2.1, W4). The page asks the RPC proxy for the genesis hash and /api/config for
// the cluster and addresses; unless both match this build, no transaction is sent (runTx and the faucet refuse
// while api is null). Since 2026-12-04 the check runs in the background: the page renders at once, and a banner
// shows only when the check fails (it used to hold the whole page behind "Checking the test network…").
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { config } from "../generated/config.ts";
import { checkCluster } from "../lib/cluster.ts";
import { getApiConfig, rpc } from "../client/api.ts";
import { ClusterContext, type ClusterState } from "../client/data.ts";

export function ClusterGate({ children }: { children: ReactNode }) {
  const [state, setState] = useState<Pick<ClusterState, "status" | "api">>({ status: "checking", api: null });
  const [run, setRun] = useState(0);
  const retry = useCallback(() => setRun((n) => n + 1), []);

  useEffect(() => {
    let live = true;
    setState({ status: "checking", api: null });
    let api: ClusterState["api"] = null;
    void checkCluster(
      {
        genesisHash: config.genesisHash,
        programId: config.programId,
        usdcMint: config.usdcMint,
        cluster: config.cluster,
      },
      () => rpc<string>("getGenesisHash"),
      async () => {
        api = await getApiConfig();
        return api;
      },
    ).then((status) => live && setState({ status, api: status === "ok" ? api : null }));
    return () => {
      live = false;
    };
  }, [run]);

  const value: ClusterState = { ...state, retry };
  const failed = state.status !== "ok" && state.status !== "checking";
  return (
    <ClusterContext.Provider value={value}>
      {failed && (
      <div className="cluster-banner" role="alert">
        {state.status === "wrong_cluster" ? (
          <>
            <b>Wrong network. Nothing was sent.</b>
            <span>This app only works on the Solana test network (devnet). Check your connection and reload.</span>
            <button className="btn btn-snow" onClick={retry}>
              Check again
            </button>
          </>
        ) : state.status === "app_outdated" ? (
          <>
            <b>App out of date. Reload.</b>
            <span>A newer version of POW Markets is live. Reload the page to get it.</span>
            <button className="btn btn-snow" onClick={() => window.location.reload()}>
              Reload
            </button>
          </>
        ) : (
          <>
            <b>Can&apos;t reach the test network</b>
            <span>We couldn&apos;t get an answer after a few tries. Nothing was sent.</span>
            <button className="btn btn-snow" onClick={retry}>
              Try again
            </button>
          </>
        )}
      </div>
      )}
      {children}
    </ClusterContext.Provider>
  );
}
