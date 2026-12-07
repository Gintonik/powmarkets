// src/lib/cluster.ts — docs/webapp.md §2.1, W4: no transaction unless the build is devnet (or test-only
// localnet) and the RPC genesis equals it; API config must match the build; three failures → unreachable.
import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import * as X from "../helpers/chain.ts";

type Cl = typeof import("../../src/lib/cluster.ts");
let cl: Cl;
before(async () => {
  cl = await import("../../src/lib/cluster.ts");
});

const built = {
  genesisHash: X.DEVNET_GENESIS,
  programId: X.PROGRAM_ID.toBase58(),
  usdcMint: X.USDC_MINT.toBase58(),
  cluster: "devnet",
};
const api = { cluster: "devnet", program_id: built.programId, usdc_mint: built.usdcMint };

function counter<T>(impl: (call: number) => Promise<T>) {
  const f = async () => impl(++f.calls);
  f.calls = 0;
  return f;
}
const okG = (g = X.DEVNET_GENESIS) => counter(async () => g);
const okA = (a = api) => counter(async () => a);
const fail = () =>
  counter<never>(async () => {
    throw new Error("network down");
  });

describe("checkCluster", () => {
  it("DEVNET_GENESIS constant", () => assert.equal(cl.DEVNET_GENESIS, X.DEVNET_GENESIS));
  it("devnet build, devnet RPC, matching API → ok", async () => {
    assert.equal(await cl.checkCluster(built, okG(), okA()), "ok");
  });
  it("mainnet or testnet genesis → wrong_cluster", async () => {
    assert.equal(await cl.checkCluster(built, okG(X.MAINNET_GENESIS), okA()), "wrong_cluster");
    assert.equal(await cl.checkCluster(built, okG(X.TESTNET_GENESIS), okA()), "wrong_cluster");
    assert.equal(await cl.checkCluster(built, okG(""), okA()), "wrong_cluster");
  });
  it("API config differs from the build → app_outdated", async () => {
    assert.equal(
      await cl.checkCluster(built, okG(), okA({ ...api, cluster: "mainnet-beta" })),
      "app_outdated",
    );
    assert.equal(
      await cl.checkCluster(built, okG(), okA({ ...api, program_id: X.ATA_PROGRAM.toBase58() })),
      "app_outdated",
    );
    assert.equal(
      await cl.checkCluster(built, okG(), okA({ ...api, usdc_mint: X.TOKEN_PROGRAM.toBase58() })),
      "app_outdated",
    );
  });
  it("a build that is not devnet/localnet is refused even if everything matches it (W4)", async () => {
    const main = { ...built, cluster: "mainnet-beta", genesisHash: X.MAINNET_GENESIS };
    assert.equal(
      await cl.checkCluster(main, okG(X.MAINNET_GENESIS), okA({ ...api, cluster: "mainnet-beta" })),
      "wrong_cluster",
    );
  });
  it("a devnet build carrying a non-devnet genesis hash is refused (W4)", async () => {
    const bad = { ...built, genesisHash: X.MAINNET_GENESIS };
    assert.equal(await cl.checkCluster(bad, okG(X.MAINNET_GENESIS), okA()), "wrong_cluster");
  });
  it("test-only localnet build with its own genesis → ok", async () => {
    const lg = "Fg6PaFpoGXkYsidMpWTK6W2BeZ7FEfcYkg476zPFsLnS";
    const loc = { ...built, cluster: "localnet", genesisHash: lg };
    assert.equal(await cl.checkCluster(loc, okG(lg), okA({ ...api, cluster: "localnet" })), "ok");
    assert.equal(
      await cl.checkCluster(loc, okG(X.DEVNET_GENESIS), okA({ ...api, cluster: "localnet" })),
      "wrong_cluster",
    );
  });
  it("genesis fails three times → unreachable (exactly `attempts` calls, default 3)", async () => {
    const g = fail();
    assert.equal(await cl.checkCluster(built, g, okA()), "unreachable");
    assert.equal(g.calls, 3);
  });
  it("API config fails three times → unreachable", async () => {
    const a = fail();
    assert.equal(await cl.checkCluster(built, okG(), a), "unreachable");
    assert.equal(a.calls, 3);
  });
  it("two failures then success → ok (retries)", async () => {
    const g = counter(async (n) => {
      if (n < 3) throw new Error("blip");
      return X.DEVNET_GENESIS;
    });
    const a = counter(async (n) => {
      if (n < 3) throw new Error("blip");
      return api;
    });
    assert.equal(await cl.checkCluster(built, g, a), "ok");
  });
  it("attempts parameter is honoured", async () => {
    const g = fail();
    assert.equal(await cl.checkCluster(built, g, okA(), 1), "unreachable");
    assert.equal(g.calls, 1);
    const g5 = fail();
    assert.equal(await cl.checkCluster(built, g5, okA(), 5), "unreachable");
    assert.equal(g5.calls, 5);
  });
});
