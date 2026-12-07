// Review round 1 faucet regressions that need a validator (REVIEW-1-DECISIONS.md, docs/services.md
// §3.2–3.3, §7(d)):
// D3  — failed-mint finality: after the transaction is signed and its signature stored, a claim is
//       `failed` only when (i) preflight returned a transaction/program error, or (ii) block height >
//       last_valid_block_height AND getSignatureStatuses(searchTransactionHistory: true) finds
//       nothing. Any other send/RPC error leaves it `pending` (202) for the sweeper.
// D9  — check 6a: an existing wallet account must be System-owned, not executable, data length 0;
//       else 400 invalid_wallet, row `refused`, counted toward no limit.
// D14 — key cross-checks against every role key in the config (keeper, oracle signers).
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { Keypair, PublicKey } from "@solana/web3.js";
import { startFaucet } from "../../src/server.ts";
import { RefusalError } from "../../../common/src/refusal.ts";
import { createLogger } from "../../../common/src/log.ts";
import { IDL_PATH, LAMPORTS_PER_SOL, SYSTEM_PROGRAM_ID } from "../../../common/test/helpers/env.ts";
import {
  nowSeconds,
  startValidator,
  type TestValidator,
} from "../../../common/test/helpers/validator.ts";
import {
  sendTouches,
  startRpcProxy,
  type RpcProxy,
} from "../../../common/test/helpers/rpc-proxy.ts";
import { makeTmpDir } from "../../../common/test/helpers/tmp.ts";
import { writeKeypair } from "../../../common/test/helpers/keys.ts";
import {
  lamports,
  safely,
  tokenBalance,
  waitFor,
  writeConfigFile,
} from "../../../common/test/helpers/misc.ts";
import { ataOf } from "../../../common/test/helpers/program.ts";
import { mintAccount, rentExempt } from "../../../common/test/fixtures/builder.ts";
import { World } from "../../../common/test/fixtures/world.ts";
import { claimFrom, type Reply } from "../helpers/client.ts";
import {
  freshIp,
  rowsFor,
  startTestFaucet,
  writeFaucetConfig,
  type TestFaucet,
} from "../helpers/setup.ts";

const EXECUTABLE_CANDIDATES = [
  "Vote111111111111111111111111111111111111111",
  "Stake11111111111111111111111111111111111111",
  "Config1111111111111111111111111111111111111",
  "BPFLoaderUpgradeab1e11111111111111111111111",
  "BPFLoader2111111111111111111111111111111111",
  "BPFLoader1111111111111111111111111111111111",
  "AddressLookupTab1e1111111111111111111111111",
  "Secp256k1SigVerify1111111111111111111111111",
  "NativeLoader1111111111111111111111111111111",
];

describe("review-1 faucet regressions (D3, D9, D14)", () => {
  let v: TestValidator;
  let proxy: RpcProxy;
  let world: World;
  let configPath: string;
  const dir = makeTmpDir("faucet-r1");
  const admin = writeKeypair(dir, "admin");
  const mintAuthority = writeKeypair(dir, "mint-authority");
  const faucetWallet = writeKeypair(dir, "faucet-wallet");
  const oracle = writeKeypair(dir, "oracle");
  const keeperKey = writeKeypair(dir, "keeper");
  const otherMint = Keypair.generate().publicKey; // a mint that is not powusdMint
  const tokenAcct = Keypair.generate().publicKey; // a plain (non-ATA) token account address
  const dataAcct = Keypair.generate().publicKey; // System-owned, but holding data
  let mint: PublicKey;
  const servers: TestFaucet[] = [];

  async function faucet(confirmTimeoutMs = 3_000): Promise<TestFaucet> {
    const f = await startTestFaucet({
      rpcUrl: proxy.url,
      dir,
      configPath,
      mintAuthority: mintAuthority.keypair,
      faucetWallet: faucetWallet.keypair,
      confirmTimeoutMs,
    });
    servers.push(f);
    return f;
  }

  before(async () => {
    const t0 = nowSeconds();
    world = new World({
      t0,
      admin: admin.keypair.publicKey,
      usdcMintAuthority: mintAuthority.keypair.publicKey,
      oracleSigners: [oracle.keypair.publicKey],
      threshold: 1,
    });
    mint = world.usdcMint;
    world.addSystemAccount(faucetWallet.keypair.publicKey, 100 * LAMPORTS_PER_SOL);
    world.addAccount(
      mintAccount(otherMint, { mintAuthority: Keypair.generate().publicKey, supply: 0n }),
    );
    world.addUsdcAccount(tokenAcct, Keypair.generate().publicKey, 0n);
    world.addAccount({
      address: dataAcct,
      lamports: rentExempt(80),
      owner: SYSTEM_PROGRAM_ID,
      data: Buffer.alloc(80, 1),
    });
    v = await startValidator({ accounts: await world.build(), t0, label: "faucet-r1" });
    proxy = await startRpcProxy(v.rpcPort);
    configPath = writeFaucetConfig(dir, {
      admin: admin.keypair,
      mintAuthority: mintAuthority.keypair,
      faucetWallet: faucetWallet.keypair,
      mint,
    });
  });

  after(() =>
    safely(
      ...servers.map((s) => () => s.server.close()),
      () => proxy.close(),
      () => v.stop(),
    ),
  );

  function expectPending(r: Reply): string {
    assert.equal(r.status, 202, `expected 202 pending, got ${r.status}: ${r.text}`);
    assert.equal(r.body.status, "pending");
    assert.equal(typeof r.body.signature, "string");
    return r.body.signature as string;
  }

  /** getLatestBlockhash answered with the real blockhash but last_valid_block_height = now + 3. */
  function shortLastValid(): () => void {
    return proxy.on("getLatestBlockhash", async () => {
      const real = await v.connection.getLatestBlockhash("confirmed");
      const height = await v.connection.getBlockHeight("confirmed");
      const slot = await v.connection.getSlot("confirmed");
      return {
        action: "respond",
        result: {
          context: { slot },
          value: { blockhash: real.blockhash, lastValidBlockHeight: height + 3 },
        },
      };
    });
  }

  async function sweepUntil(
    f: TestFaucet,
    w: PublicKey,
    status: string,
    timeoutMs = 60_000,
  ): Promise<void> {
    await waitFor(
      `row ${status}`,
      async () => {
        await f.server.sweep();
        return rowsFor(f.dbPath, w)[0]?.status === status;
      },
      timeoutMs,
      500,
    );
  }

  // ---------------------------------------------------------------- D3

  it("D3: send answered with JSON-RPC -32603 although the tx executed → 202 pending; second claim refused; sweeper → minted once", async () => {
    const f = await faucet();
    const w = Keypair.generate().publicKey;
    const rm = proxy.on("sendTransaction", (req) =>
      sendTouches(req, w.toBase58())
        ? { action: "forward_then_error", code: -32603, message: "Internal error" }
        : { action: "forward" },
    );
    const r = await claimFrom(f.port, w.toBase58(), freshIp());
    rm();
    const sig = expectPending(r);
    const row = rowsFor(f.dbPath, w)[0]!;
    assert.ok(row.status === "pending" || row.status === "minted", `row ${row.status}`);
    assert.equal(row.signature, sig);
    const again = await claimFrom(f.port, w.toBase58(), freshIp());
    assert.ok(
      (again.status === 409 && again.body.error === "claim_in_progress") ||
        (again.status === 429 && again.body.error === "wallet_cooldown"),
      `second claim must be refused: ${again.text}`,
    );
    await sweepUntil(f, w, "minted");
    assert.equal(
      await tokenBalance(v.connection, ataOf(w, mint)),
      100_000_000n,
      "minted exactly once",
    );
    assert.equal(await lamports(v.connection, w), 50_000_000, "one top-up");
  });

  it("D3: send answered with HTTP 502 after the tx executed → 202 pending, then minted", async () => {
    const f = await faucet();
    const w = Keypair.generate().publicKey;
    const rm = proxy.on("sendTransaction", (req) =>
      sendTouches(req, w.toBase58())
        ? { action: "forward_then_http_error", status: 502 }
        : { action: "forward" },
    );
    const r = await claimFrom(f.port, w.toBase58(), freshIp());
    rm();
    expectPending(r);
    await sweepUntil(f, w, "minted");
    assert.equal(await tokenBalance(v.connection, ataOf(w, mint)), 100_000_000n);
  });

  it("D3: send fails with HTTP 500 and nothing landed, blockhash still valid → 202 pending; a sweep keeps it pending", async () => {
    const f = await faucet();
    const w = Keypair.generate().publicKey;
    const rm = proxy.on("sendTransaction", (req) =>
      sendTouches(req, w.toBase58())
        ? { action: "http_error", status: 500 }
        : { action: "forward" },
    );
    const r = await claimFrom(f.port, w.toBase58(), freshIp());
    rm();
    expectPending(r);
    assert.equal(rowsFor(f.dbPath, w)[0]!.status, "pending");
    await f.server.sweep();
    assert.equal(
      rowsFor(f.dbPath, w)[0]!.status,
      "pending",
      "not failed while the blockhash is still valid",
    );
    const again = await claimFrom(f.port, w.toBase58(), freshIp());
    assert.equal(again.status, 409, again.text);
  });

  it("D3: never landed and block height past last_valid → failed only after a history search finds nothing; claim not consumed", async () => {
    const f = await faucet();
    const w = Keypair.generate().publicKey;
    const rmBh = shortLastValid();
    const rm = proxy.on("sendTransaction", (req) =>
      sendTouches(req, w.toBase58())
        ? { action: "http_error", status: 500 }
        : { action: "forward" },
    );
    const r = await claimFrom(f.port, w.toBase58(), freshIp());
    rm();
    rmBh();
    assert.ok(r.status === 202 || r.status === 502, r.text);
    const sig = rowsFor(f.dbPath, w)[0]!.signature!;
    await sweepUntil(f, w, "failed", 240_000);
    const historyLookups = proxy.calls.filter((c) => {
      if (c.method !== "getSignatureStatuses") return false;
      const [sigs, opts] = (c.params ?? []) as [
        string[],
        { searchTransactionHistory?: boolean } | undefined,
      ];
      return sigs.includes(sig) && opts?.searchTransactionHistory === true;
    });
    assert.ok(
      historyLookups.length >= 1,
      "getSignatureStatuses(..., {searchTransactionHistory: true}) before failing",
    );
    assert.equal(await tokenBalance(v.connection, ataOf(w, mint)), null);
    assert.equal(await lamports(v.connection, w), 0);
    const ok = await claimFrom(f.port, w.toBase58(), freshIp());
    assert.equal(ok.status, 200, ok.text);
  });

  it("D3: landed but last_valid passed (send error hid it) → minted, never failed", async () => {
    const f = await faucet();
    const w = Keypair.generate().publicKey;
    const rmBh = shortLastValid();
    const rm = proxy.on("sendTransaction", (req) =>
      sendTouches(req, w.toBase58())
        ? { action: "forward_then_error", code: -32603, message: "Internal error" }
        : { action: "forward" },
    );
    const r = await claimFrom(f.port, w.toBase58(), freshIp());
    rm();
    rmBh();
    assert.ok(
      r.status === 202 || r.status === 200,
      `no failure for a landed transaction: ${r.text}`,
    );
    const lastValid = rowsFor(f.dbPath, w)[0]!.last_valid_block_height!;
    await waitFor(
      "block height past last_valid",
      async () => (await v.connection.getBlockHeight("confirmed")) > lastValid,
    );
    await sweepUntil(f, w, "minted");
    assert.equal(await tokenBalance(v.connection, ataOf(w, mint)), 100_000_000n);
  });

  it("D3: getSignatureStatuses failing while the request waits → never 502/503; ends minted", async () => {
    const f = await faucet();
    const w = Keypair.generate().publicKey;
    const rm = proxy.on("getSignatureStatuses", (req) => {
      const sig = proxy.sent.find((s) =>
        s.tx.message.staticAccountKeys.some((k) => k.equals(w)),
      )?.signature;
      return sig && JSON.stringify(req.params ?? []).includes(sig)
        ? { action: "http_error", status: 500 }
        : { action: "forward" };
    });
    const r = await claimFrom(f.port, w.toBase58(), freshIp());
    rm();
    assert.ok(
      r.status === 200 || r.status === 202,
      `confirm-path RPC error must not fail the claim: ${r.text}`,
    );
    await sweepUntil(f, w, "minted");
  });

  // ---------------------------------------------------------------- D9 (check 6a)

  async function refused6a(f: TestFaucet, wallet: PublicKey, ip: string): Promise<void> {
    assert.ok(
      PublicKey.isOnCurve(wallet.toBytes()),
      "precondition: on-curve, so check 3 cannot be what refuses it",
    );
    const sentBefore = proxy.sent.length;
    const r = await claimFrom(f.port, wallet.toBase58(), ip);
    assert.equal(r.status, 400, r.text);
    assert.equal(r.body.error, "invalid_wallet");
    assert.deepEqual(
      rowsFor(f.dbPath, wallet).map((x) => x.status),
      ["refused"],
      "check 6a marks the row refused",
    );
    assert.equal(proxy.sent.length, sentBefore, "no transaction (no mint, no SOL)");
  }

  it("D9: a mint account (not powusdMint) as wallet → 400 invalid_wallet, row refused", async () => {
    await refused6a(await faucet(), otherMint, freshIp());
  });

  it("D9: a token account as wallet → 400 invalid_wallet, row refused", async () => {
    await refused6a(await faucet(), tokenAcct, freshIp());
  });

  it("D9: a System-owned account holding data → 400 invalid_wallet, row refused", async () => {
    await refused6a(await faucet(), dataAcct, freshIp());
  });

  it("D9: an executable program account (not on the check-3 list) → 400 invalid_wallet, row refused", async () => {
    const f = await faucet();
    const candidates: PublicKey[] = [];
    for (const c of EXECUTABLE_CANDIDATES) {
      const k = new PublicKey(c);
      if (!PublicKey.isOnCurve(k.toBytes())) continue;
      const info = await v.connection.getAccountInfo(k);
      if (info?.executable) candidates.push(k);
    }
    assert.ok(candidates.length > 0, "no on-curve executable program found on the test validator");
    for (const k of candidates) await refused6a(f, k, freshIp());
  });

  it("D9: the powusd mint itself is refused at check 3 (no row)", async () => {
    const f = await faucet();
    const r = await claimFrom(f.port, mint.toBase58(), freshIp());
    assert.equal(r.status, 400, r.text);
    assert.equal(r.body.error, "invalid_wallet");
    assert.deepEqual(rowsFor(f.dbPath, mint), []);
  });

  it("D9: check-6a refusals count toward no limit (the same IP still gets 3 claims)", async () => {
    const f = await faucet();
    const ip = freshIp();
    for (const w of [otherMint, tokenAcct, dataAcct]) {
      const r = await claimFrom(f.port, w.toBase58(), ip);
      assert.equal(r.status, 400, r.text);
    }
    for (let i = 0; i < 3; i++) {
      const w = Keypair.generate().publicKey;
      const r = await claimFrom(f.port, w.toBase58(), ip);
      assert.equal(r.status, 200, r.text);
    }
    const fourth = await claimFrom(f.port, Keypair.generate().publicKey.toBase58(), ip);
    assert.equal(fourth.body.error, "ip_limit", fourth.text);
  });

  // ---------------------------------------------------------------- D14

  function startEnv(
    cfg: { keeper?: PublicKey },
    over: Record<string, string> = {},
  ): Record<string, string | undefined> {
    const c = writeConfigFile(makeTmpDir("faucet-r1-cfg"), {
      cluster: "localnet",
      powusdMint: mint,
      powusdMintAuthority: mintAuthority.keypair.publicKey,
      admin: admin.keypair.publicKey,
      oracleSigners: [oracle.keypair.publicKey],
      oracleThreshold: 1,
      ...cfg,
    });
    return {
      RPC_URL: v.rpcUrl,
      POW_CONFIG: c,
      POW_IDL: IDL_PATH,
      FAUCET_MINT_AUTHORITY_KEYPAIR: mintAuthority.path,
      FAUCET_WALLET_KEYPAIR: faucetWallet.path,
      FAUCET_DB: join(dir, `s-${Math.random().toString(36).slice(2)}.sqlite`),
      FAUCET_HOST: "127.0.0.1",
      FAUCET_PORT: "0",
      ...over,
    };
  }

  async function refusedKey(env: Record<string, string | undefined>): Promise<void> {
    await assert.rejects(
      startFaucet(env, { logger: createLogger({ write: () => undefined }), sweepIntervalMs: 0 }),
      (e: unknown) => {
        assert.ok(e instanceof RefusalError, String(e));
        assert.equal(e.code, "key", e.message);
        return true;
      },
    );
  }

  it("D14: faucet wallet key equal to config.keeper → refuse (key)", async () => {
    await refusedKey(startEnv({ keeper: faucetWallet.keypair.publicKey }));
  });

  it("D14: mint-authority key equal to config.keeper → refuse (key)", async () => {
    await refusedKey(startEnv({ keeper: mintAuthority.keypair.publicKey }));
  });

  it("D14: faucet wallet key equal to an oracle signer → refuse (key)", async () => {
    await refusedKey(startEnv({}, { FAUCET_WALLET_KEYPAIR: oracle.path }));
  });

  it("D14: control — a distinct config.keeper starts fine", async () => {
    const f = await startFaucet(startEnv({ keeper: keeperKey.keypair.publicKey }), {
      logger: createLogger({ write: () => undefined }),
      sweepIntervalMs: 0,
    });
    await f.close();
  });
});
