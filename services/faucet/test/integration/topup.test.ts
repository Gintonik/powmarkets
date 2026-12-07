// docs/services.md §3.1, §3.3, §7(c) SOL top-up amendment, S5, S5b:
// - wallet at 20_000_000 − 1 lamports → 50_000_000 sent in the same transaction as the mint,
//   "sol_sent_lamports":"50000000"; at exactly 20_000_000 → none sent, "0";
// - sol_sent_lamports stored with the row;
// - a top-up claim counts once against the global cap (50th with top-up ok, 51st refused), and the
//   cap reopens at 24 h;
// - no SOL for any refused claim (cooldown, IP, cap, balance, invalid wallet) or failed mint;
// - SOL leaves the faucet wallet only in a claim transaction: fee + ATA rent + at most 50_000_000;
// - the mint authority's SOL balance never changes (it never pays fees, rent or SOL).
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
  preflightFailure,
  startRpcProxy,
  type RpcProxy,
} from "../../../common/test/helpers/rpc-proxy.ts";
import { makeTmpDir } from "../../../common/test/helpers/tmp.ts";
import { lamports, tokenBalance, safely } from "../../../common/test/helpers/misc.ts";
import { ataOf, pdas } from "../../../common/test/helpers/program.ts";
import { rentExempt } from "../../../common/test/fixtures/builder.ts";
import { World } from "../../../common/test/fixtures/world.ts";
import { claimFrom, health, TestClock, type Reply } from "../helpers/client.ts";
import {
  assertClaimTransaction,
  freshIp,
  rowsFor,
  startTestFaucet,
  writeFaucetConfig,
  type TestFaucet,
} from "../helpers/setup.ts";

const DAY = 86_400;
const TOPUP = 50_000_000;

describe("faucet SOL top-up and global cap", () => {
  let v: TestValidator;
  let proxy: RpcProxy;
  let world: World;
  let configPath: string;
  const dir = makeTmpDir("faucet-topup");
  const admin = Keypair.generate();
  const mintAuthority = Keypair.generate();
  const faucetWallet = Keypair.generate();
  const MA_LAMPORTS = 1_000_000;
  const justBelow = Keypair.generate(); // 20_000_000 − 1
  const exactly = Keypair.generate(); // 20_000_000
  const over500 = Keypair.generate(); // 0 SOL, 500.000001 powUSD
  let mint: PublicKey;
  const keys = () => ({
    faucetWallet: faucetWallet.publicKey,
    mintAuthority: mintAuthority.publicKey,
    mint,
  });
  const servers: TestFaucet[] = [];

  async function faucet(clock?: TestClock): Promise<TestFaucet> {
    const f = await startTestFaucet({
      rpcUrl: proxy.url,
      dir,
      configPath,
      mintAuthority,
      faucetWallet,
      clock,
    });
    servers.push(f);
    return f;
  }

  before(async () => {
    const t0 = nowSeconds();
    world = new World({
      t0,
      admin: admin.publicKey,
      usdcMintAuthority: mintAuthority.publicKey,
      oracleSigners: [Keypair.generate().publicKey],
      threshold: 1,
    });
    mint = world.usdcMint;
    world.addSystemAccount(faucetWallet.publicKey, 200 * LAMPORTS_PER_SOL);
    world.addSystemAccount(mintAuthority.publicKey, MA_LAMPORTS);
    world.addSystemAccount(justBelow.publicKey, 20_000_000 - 1);
    world.addSystemAccount(exactly.publicKey, 20_000_000);
    world.addUsdcAta(over500.publicKey, 500_000_001n);
    v = await startValidator({ accounts: await world.build(), t0, label: "faucet-topup" });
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

  async function txOf(r: Reply) {
    const sig = r.body.signature as string;
    const sent = proxy.sent.find((s) => s.signature === sig);
    assert.ok(sent, "transaction captured");
    const landed = await v.connection.getTransaction(sig, {
      commitment: "confirmed",
      maxSupportedTransactionVersion: 0,
    });
    assert.ok(landed?.meta && !landed.meta.err);
    return { sent, landed };
  }

  function faucetSpent(landed: NonNullable<Awaited<ReturnType<typeof txOf>>["landed"]>): number {
    const idx = landed.transaction.message.staticAccountKeys.findIndex((k) =>
      k.equals(faucetWallet.publicKey),
    );
    return landed.meta!.preBalances[idx]! - landed.meta!.postBalances[idx]!;
  }

  it("wallet at 20_000_000 − 1 lamports → 50_000_000 sent in the same transaction as the mint", async () => {
    const f = await faucet();
    const r = await claimFrom(f.port, justBelow.publicKey.toBase58(), freshIp());
    assert.equal(r.status, 200, r.text);
    assert.equal(r.body.sol_sent_lamports, "50000000");
    assert.equal(await lamports(v.connection, justBelow.publicKey), 20_000_000 - 1 + TOPUP);
    assert.equal(await tokenBalance(v.connection, ataOf(justBelow.publicKey, mint)), 100_000_000n);
    const { sent, landed } = await txOf(r);
    assert.equal(
      assertClaimTransaction(sent.tx, keys(), justBelow.publicKey),
      TOPUP,
      "transfer inside the claim transaction",
    );
    assert.equal(faucetSpent(landed), landed.meta!.fee + rentExempt(165) + TOPUP);
    assert.deepEqual(
      rowsFor(f.dbPath, justBelow.publicKey).map((x) => [x.status, x.sol_sent_lamports]),
      [["minted", TOPUP]],
    );
  });

  it('wallet at exactly 20_000_000 lamports → no SOL, "0", no transfer instruction', async () => {
    const f = await faucet();
    const r = await claimFrom(f.port, exactly.publicKey.toBase58(), freshIp());
    assert.equal(r.status, 200, r.text);
    assert.equal(r.body.sol_sent_lamports, "0");
    assert.equal(
      await lamports(v.connection, exactly.publicKey),
      20_000_000,
      "ATA rent paid by the faucet wallet",
    );
    const { sent, landed } = await txOf(r);
    assert.equal(assertClaimTransaction(sent.tx, keys(), exactly.publicKey), 0);
    assert.equal(faucetSpent(landed), landed.meta!.fee + rentExempt(165));
    assert.deepEqual(
      rowsFor(f.dbPath, exactly.publicKey).map((x) => [x.status, x.sol_sent_lamports]),
      [["minted", 0]],
    );
  });

  it("no SOL for refused claims: balance, invalid wallet, cooldown, IP limit", async () => {
    const clock = new TestClock();
    const f = await faucet(clock);
    const before = await lamports(v.connection, faucetWallet.publicKey);
    const sentBefore = proxy.sent.length;

    const rb = await claimFrom(f.port, over500.publicKey.toBase58(), freshIp());
    assert.equal(rb.status, 403);
    assert.equal(await lamports(v.connection, over500.publicKey), 0);
    assert.deepEqual(
      rowsFor(f.dbPath, over500.publicKey).map((x) => [x.status, x.sol_sent_lamports]),
      [["refused", 0]],
    );

    const pda = pdas.market(3n)[0];
    assert.equal((await claimFrom(f.port, pda.toBase58(), freshIp())).status, 400);
    assert.equal(await lamports(v.connection, pda), 0);

    const ip = freshIp();
    const ws = [0, 1, 2].map(() => Keypair.generate().publicKey);
    for (const w of ws) assert.equal((await claimFrom(f.port, w.toBase58(), ip)).status, 200);
    const fourth = Keypair.generate().publicKey;
    assert.equal((await claimFrom(f.port, fourth.toBase58(), ip)).status, 429);
    assert.equal(await lamports(v.connection, fourth), 0, "IP-limited wallet got no SOL");

    // Cooldown on a wallet that has spent its SOL down again is still refused and gets nothing.
    const cd = await claimFrom(f.port, ws[0]!.toBase58(), freshIp());
    assert.equal(cd.status, 429);
    assert.equal(cd.body.error, "wallet_cooldown");
    assert.equal(await lamports(v.connection, ws[0]!), TOPUP);

    // SOL that left the faucet wallet = exactly the three claim transactions.
    let spent = 0;
    for (const s of proxy.sent.slice(sentBefore)) {
      const t = await v.connection.getTransaction(s.signature, {
        commitment: "confirmed",
        maxSupportedTransactionVersion: 0,
      });
      spent += faucetSpent(t!);
      assert.equal(
        assertClaimTransaction(
          s.tx,
          keys(),
          ws.find((w) => s.tx.message.staticAccountKeys.some((k) => k.equals(w)))!,
        ),
        TOPUP,
      );
    }
    assert.equal(proxy.sent.length - sentBefore, 3);
    assert.equal(before - (await lamports(v.connection, faucetWallet.publicKey)), spent);
  });

  it("no SOL for a failed mint", async () => {
    const f = await faucet();
    const w = Keypair.generate().publicKey;
    proxy.once("sendTransaction", () => preflightFailure());
    const r = await claimFrom(f.port, w.toBase58(), freshIp());
    assert.equal(r.status, 502);
    assert.equal(await lamports(v.connection, w), 0);
    assert.ok(rowsFor(f.dbPath, w).every((x) => x.status === "failed"));
  });

  it("global cap: the 50th claim (with top-up) is ok, the 51st is refused with no SOL; reopens at 24 h", async () => {
    const clock = new TestClock();
    const f = await faucet(clock);
    const wallets = Array.from({ length: 51 }, () => Keypair.generate().publicKey);
    const ips = Array.from({ length: 17 }, () => freshIp());
    const replies: Reply[] = [];
    for (let batch = 0; batch < 5; batch++) {
      const part = wallets.slice(batch * 10, batch * 10 + 10);
      replies.push(
        ...(await Promise.all(
          part.map((w, i) =>
            claimFrom(f.port, w.toBase58(), ips[Math.floor((batch * 10 + i) / 3)]!),
          ),
        )),
      );
    }
    assert.equal(replies.length, 50);
    for (const r of replies) {
      assert.equal(r.status, 200, r.text);
      assert.equal(r.body.sol_sent_lamports, "50000000", "every fresh wallet holds 0 SOL → top-up");
    }
    assert.equal((await health(f.port)).body.claims_24h, 50);
    const last = wallets[50]!;
    const r51 = await claimFrom(f.port, last.toBase58(), ips[16]!);
    assert.equal(r51.status, 503, r51.text);
    assert.equal(r51.body.error, "daily_cap");
    assert.equal(typeof r51.body.retry_after_s, "number");
    assert.ok((r51.body.retry_after_s as number) > 0 && (r51.body.retry_after_s as number) <= DAY);
    assert.equal(await lamports(v.connection, last), 0, "no SOL for the refused 51st claim");
    assert.equal(await v.connection.getAccountInfo(ataOf(last, mint)), null);
    clock.advanceSeconds(DAY - 1);
    assert.equal((await claimFrom(f.port, last.toBase58(), freshIp())).status, 503);
    clock.advanceSeconds(1);
    const reopened = await claimFrom(f.port, last.toBase58(), freshIp());
    assert.equal(reopened.status, 200, reopened.text);
    assert.equal(reopened.body.sol_sent_lamports, "50000000");
  });

  it("the mint authority's SOL balance never changed and it was never writable in any claim", async () => {
    assert.ok(proxy.sent.length >= 50, "the cap run and the other claims happened");
    assert.equal(await lamports(v.connection, mintAuthority.publicKey), MA_LAMPORTS);
    for (const s of proxy.sent) {
      const idx = s.tx.message.staticAccountKeys.findIndex((k) =>
        k.equals(mintAuthority.publicKey),
      );
      assert.ok(idx > 0, "signs, but is never the fee payer");
      assert.equal(s.tx.message.isAccountWritable(idx), false);
    }
  });
});
