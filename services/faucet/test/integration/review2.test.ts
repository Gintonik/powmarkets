// Review round 2 faucet regressions (services/REVIEW-2-DECISIONS.md E2): expiry verdict.
// - history search finds a status with err: null at any commitment (even `processed`) → wait, never failed;
// - a status with an err → failed (landed and failed on chain, nothing minted), claim not consumed;
// - written off (failed) only when getBlockHeight > last_valid_block_height + 150 AND the history
//   search finds nothing: at last_valid + 150 → still pending, at + 151 → failed.
// The proxy rewrites getBlockHeight and the claim's entry in getSignatureStatuses, so the exact
// heights are reached without waiting on the chain.
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { Keypair, PublicKey } from "@solana/web3.js";
import { LAMPORTS_PER_SOL } from "../../../common/test/helpers/env.ts";
import {
  nowSeconds,
  startValidator,
  type TestValidator,
} from "../../../common/test/helpers/validator.ts";
import {
  sendTouches,
  startRpcProxy,
  type JsonRpcRequest,
  type RpcProxy,
} from "../../../common/test/helpers/rpc-proxy.ts";
import { makeTmpDir } from "../../../common/test/helpers/tmp.ts";
import { lamports, safely, tokenBalance } from "../../../common/test/helpers/misc.ts";
import { ataOf } from "../../../common/test/helpers/program.ts";
import { World } from "../../../common/test/fixtures/world.ts";
import { claimFrom } from "../helpers/client.ts";
import {
  freshIp,
  rowsFor,
  startTestFaucet,
  writeFaucetConfig,
  type TestFaucet,
} from "../helpers/setup.ts";

describe("review-2 faucet regressions (E2 expiry verdict)", () => {
  let v: TestValidator;
  let proxy: RpcProxy;
  let configPath: string;
  let mint: PublicKey;
  const dir = makeTmpDir("faucet-r2");
  const admin = Keypair.generate();
  const mintAuthority = Keypair.generate();
  const faucetWallet = Keypair.generate();
  const servers: TestFaucet[] = [];

  before(async () => {
    const t0 = nowSeconds();
    const world = new World({
      t0,
      admin: admin.publicKey,
      usdcMintAuthority: mintAuthority.publicKey,
      oracleSigners: [Keypair.generate().publicKey],
      threshold: 1,
    });
    mint = world.usdcMint;
    world.addSystemAccount(faucetWallet.publicKey, 100 * LAMPORTS_PER_SOL);
    v = await startValidator({ accounts: await world.build(), t0, label: "faucet-r2" });
    proxy = await startRpcProxy(v.rpcPort);
    configPath = writeFaucetConfig(dir, { admin, mintAuthority, faucetWallet, mint });
  });

  after(() =>
    safely(
      ...servers.map((s) => () => s.server.close()),
      () => proxy.close(),
      () => v.stop(),
    ),
  );

  /** A claim whose send failed (HTTP 500, nothing forwarded): 202 pending, never on chain. */
  async function pendingClaim(): Promise<{
    f: TestFaucet;
    w: PublicKey;
    sig: string;
    lastValid: number;
  }> {
    const f = await startTestFaucet({
      rpcUrl: proxy.url,
      dir,
      configPath,
      mintAuthority,
      faucetWallet,
      confirmTimeoutMs: 2_000,
    });
    servers.push(f);
    const w = Keypair.generate().publicKey;
    const rm = proxy.on("sendTransaction", (req) =>
      sendTouches(req, w.toBase58())
        ? { action: "http_error", status: 500 }
        : { action: "forward" },
    );
    const r = await claimFrom(f.port, w.toBase58(), freshIp());
    rm();
    assert.equal(r.status, 202, r.text);
    const row = rowsFor(f.dbPath, w)[0]!;
    assert.equal(row.status, "pending");
    return { f, w, sig: row.signature!, lastValid: row.last_valid_block_height! };
  }

  /** Answer getBlockHeight with a fixed height. */
  function fakeHeight(h: number): () => void {
    return proxy.on("getBlockHeight", () => ({ action: "respond", result: h }));
  }

  /** Forward getSignatureStatuses, then replace the claim's entry with `status` (null = not found). */
  function fakeStatus(sig: string, status: Record<string, unknown> | null): () => void {
    return proxy.on("getSignatureStatuses", async (req: JsonRpcRequest) => {
      const sigs = ((req.params ?? [])[0] ?? []) as string[];
      if (!sigs.includes(sig)) return { action: "forward" };
      const res = await fetch(v.rpcUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(req),
      });
      const body = (await res.json()) as { result: { context: unknown; value: unknown[] } };
      const value = sigs.map((s, i) => (s === sig ? status : (body.result.value[i] ?? null)));
      return { action: "respond", result: { context: body.result.context, value } };
    });
  }

  async function sweepTimes(f: TestFaucet, n: number): Promise<void> {
    for (let i = 0; i < n; i++) await f.server.sweep();
  }

  it("E2: a `processed` status with err: null after expiry → stays pending, and a second claim is refused", async () => {
    const { f, w, sig, lastValid } = await pendingClaim();
    const hooks = [
      fakeHeight(lastValid + 1_000),
      fakeStatus(sig, {
        slot: 1,
        confirmations: 0,
        err: null,
        confirmationStatus: "processed",
        status: { Ok: null },
      }),
    ];
    try {
      await sweepTimes(f, 3);
      assert.equal(
        rowsFor(f.dbPath, w)[0]!.status,
        "pending",
        "a seen transaction is never written off",
      );
      const again = await claimFrom(f.port, w.toBase58(), freshIp());
      assert.equal(again.status, 409, again.text);
      assert.equal(again.body.error, "claim_in_progress");
    } finally {
      for (const rm of hooks) rm();
    }
  });

  it("E2: a status with an err (landed and failed on chain) → failed, claim not consumed", async () => {
    const { f, w, sig, lastValid } = await pendingClaim();
    const err = { InstructionError: [1, { Custom: 1 }] };
    const hooks = [
      fakeHeight(lastValid + 1),
      fakeStatus(sig, {
        slot: 1,
        confirmations: null,
        err,
        confirmationStatus: "confirmed",
        status: { Err: err },
      }),
    ];
    try {
      await sweepTimes(f, 2);
      assert.equal(rowsFor(f.dbPath, w)[0]!.status, "failed");
    } finally {
      for (const rm of hooks) rm();
    }
    assert.equal(await tokenBalance(v.connection, ataOf(w, mint)), null);
    const ok = await claimFrom(f.port, w.toBase58(), freshIp());
    assert.equal(ok.status, 200, ok.text);
  });

  it("E2: no status at height last_valid + 150 → not yet failed; at last_valid + 151 → failed, claim not consumed", async () => {
    const { f, w, sig, lastValid } = await pendingClaim();
    const status = fakeStatus(sig, null);
    try {
      let height = fakeHeight(lastValid + 150);
      await sweepTimes(f, 2);
      assert.equal(
        rowsFor(f.dbPath, w)[0]!.status,
        "pending",
        "at last_valid + 150 the claim is not written off",
      );
      height();
      height = fakeHeight(lastValid + 151);
      await sweepTimes(f, 1);
      height();
      assert.equal(
        rowsFor(f.dbPath, w)[0]!.status,
        "failed",
        "at last_valid + 151 with no status → failed",
      );
    } finally {
      status();
    }
    assert.equal(await lamports(v.connection, w), 0);
    const ok = await claimFrom(f.port, w.toBase58(), freshIp());
    assert.equal(ok.status, 200, ok.text);
  });
});
