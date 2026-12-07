// docs/services.md §3, §7(c), S5: the faucet against a local validator (through the RPC proxy).
// New and existing ATA; every limit at its edge with the injected server clock (24 h − 1 s / 24 h;
// 3rd vs 4th IP claim; exactly 500 vs 500.000001 powUSD); XFF trusted only from loopback with the
// flag; 10 parallel requests → one mint (one server, and two servers sharing one DB); a failed
// mint does not consume the claim; a pending claim counts until resolved; sweeper; start-up
// recovery of reserved rows; check 4 (faucet wallet ≥ 0.1 SOL, cached ≤ 60 s); /health.
// The global cap (50/51) and the SOL top-up rules are in topup.test.ts.
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { Keypair, PublicKey } from "@solana/web3.js";
import { ATA_PROGRAM_ID, LAMPORTS_PER_SOL } from "../../../common/test/helpers/env.ts";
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
import { lamports, tokenBalance, waitFor, safely } from "../../../common/test/helpers/misc.ts";
import { ataOf, pdas } from "../../../common/test/helpers/program.ts";
import { World } from "../../../common/test/fixtures/world.ts";
import { claimFrom, health, http, TestClock, type Reply } from "../helpers/client.ts";
import {
  assertClaimTransaction,
  claimRows,
  freshIp,
  rowsFor,
  startTestFaucet,
  writeFaucetConfig,
  type TestFaucet,
} from "../helpers/setup.ts";

const DAY = 86_400;

function expectError(r: Reply, status: number, code: string): void {
  assert.equal(r.status, status, `${code}: ${r.text}`);
  assert.equal(r.body.error, code, r.text);
  assert.equal(typeof r.body.message, "string");
}

function expectMinted(r: Reply, wallet: PublicKey, mint: PublicKey): void {
  assert.equal(r.status, 200, r.text);
  assert.equal(r.body.status, "minted");
  assert.equal(r.body.amount, "100000000");
  assert.equal(r.body.token_account, ataOf(wallet, mint).toBase58());
  assert.equal(typeof r.body.signature, "string");
  assert.ok(r.body.sol_sent_lamports === "0" || r.body.sol_sent_lamports === "50000000");
}

describe("faucet claims", () => {
  let v: TestValidator;
  let proxy: RpcProxy;
  let world: World;
  let configPath: string;
  const dir = makeTmpDir("faucet-claims");
  const admin = Keypair.generate();
  const mintAuthority = Keypair.generate();
  const faucetWallet = Keypair.generate();
  const poorWallet = Keypair.generate(); // 0.1 SOL − 1 lamport
  const exactWallet = Keypair.generate(); // exactly 0.1 SOL
  const at500 = Keypair.generate(); // 300 in its ATA + 200 elsewhere = exactly 500 powUSD
  const over500 = Keypair.generate(); // 300 + 200.000001 = 500.000001 powUSD
  const rich = Keypair.generate(); // 1 SOL, no tokens
  let mint: PublicKey;
  const keys = () => ({
    faucetWallet: faucetWallet.publicKey,
    mintAuthority: mintAuthority.publicKey,
    mint,
  });
  const servers: TestFaucet[] = [];

  async function faucet(
    o: {
      trustProxy?: boolean;
      clock?: TestClock;
      dbPath?: string;
      wallet?: Keypair;
      confirmTimeoutMs?: number;
    } = {},
  ) {
    const f = await startTestFaucet({
      rpcUrl: proxy.url,
      dir,
      configPath,
      mintAuthority,
      faucetWallet: o.wallet ?? faucetWallet,
      trustProxy: o.trustProxy ?? true,
      clock: o.clock,
      dbPath: o.dbPath,
      confirmTimeoutMs: o.confirmTimeoutMs,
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
    world.addSystemAccount(faucetWallet.publicKey, 100 * LAMPORTS_PER_SOL);
    world.addSystemAccount(mintAuthority.publicKey, 1_000_000);
    world.addSystemAccount(poorWallet.publicKey, 100_000_000 - 1);
    world.addSystemAccount(exactWallet.publicKey, 100_000_000);
    world.addSystemAccount(rich.publicKey, LAMPORTS_PER_SOL);
    world.addSystemAccount(at500.publicKey, LAMPORTS_PER_SOL);
    world.addUsdcAta(at500.publicKey, 300_000_000n);
    world.addUsdcAccount(Keypair.generate().publicKey, at500.publicKey, 200_000_000n);
    world.addUsdcAta(over500.publicKey, 300_000_000n);
    world.addUsdcAccount(Keypair.generate().publicKey, over500.publicKey, 200_000_001n);
    v = await startValidator({ accounts: await world.build(), t0, label: "faucet-claims" });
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

  it("new ATA: a fresh wallet gets 100 powUSD in its new ATA; the row is minted with the signature", async () => {
    const f = await faucet();
    const w = Keypair.generate().publicKey;
    const r = await claimFrom(f.port, w.toBase58(), freshIp());
    expectMinted(r, w, mint);
    assert.equal(await tokenBalance(v.connection, ataOf(w, mint)), 100_000_000n);
    const rows = rowsFor(f.dbPath, w);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.status, "minted");
    assert.equal(rows[0]!.signature, r.body.signature);
    assert.equal(rows[0]!.created_at, Math.floor(f.clock.ms / 1000), "created_at in unix seconds");
    const sent = proxy.sent.find((s) => s.signature === r.body.signature);
    assert.ok(sent, "the response signature is the transaction that was sent");
    assertClaimTransaction(sent.tx, keys(), w);
  });

  it("existing ATA and exactly 500 powUSD across two token accounts → minted into the existing ATA", async () => {
    const f = await faucet();
    const r = await claimFrom(f.port, at500.publicKey.toBase58(), freshIp());
    expectMinted(r, at500.publicKey, mint);
    assert.equal(await tokenBalance(v.connection, ataOf(at500.publicKey, mint)), 400_000_000n);
    assert.equal(r.body.sol_sent_lamports, "0");
  });

  it("500.000001 powUSD across two token accounts → 403 balance_too_high, row refused, nothing sent", async () => {
    const f = await faucet();
    const ip = freshIp();
    const r = await claimFrom(f.port, over500.publicKey.toBase58(), ip);
    expectError(r, 403, "balance_too_high");
    assert.deepEqual(
      rowsFor(f.dbPath, over500.publicKey).map((x) => x.status),
      ["refused"],
    );
    assert.equal(await tokenBalance(v.connection, ataOf(over500.publicKey, mint)), 300_000_000n);
    assert.equal(await lamports(v.connection, over500.publicKey), 0, "no SOL for a refused claim");

    // A refused claim is not counted: the same IP still gets three claims, the fourth is refused.
    for (let i = 0; i < 3; i++) {
      const w = Keypair.generate().publicKey;
      expectMinted(await claimFrom(f.port, w.toBase58(), ip), w, mint);
    }
    expectError(
      await claimFrom(f.port, Keypair.generate().publicKey.toBase58(), ip),
      429,
      "ip_limit",
    );
  });

  it("IP limit: 3rd claim ok, 4th refused; 24 h − 1 s still refused (retry_after_s 1), 24 h ok", async () => {
    const clock = new TestClock();
    const f = await faucet({ clock });
    const ip = freshIp();
    for (let i = 0; i < 3; i++) {
      const w = Keypair.generate().publicKey;
      expectMinted(await claimFrom(f.port, w.toBase58(), ip), w, mint);
    }
    const fourth = Keypair.generate().publicKey;
    const r4 = await claimFrom(f.port, fourth.toBase58(), ip);
    expectError(r4, 429, "ip_limit");
    assert.equal(r4.body.retry_after_s, DAY);
    assert.equal(await lamports(v.connection, fourth), 0, "no SOL for a refused claim");
    const h = await health(f.port);
    assert.equal(h.body.claims_24h, 3);
    clock.advanceSeconds(DAY - 1);
    const r5 = await claimFrom(f.port, fourth.toBase58(), ip);
    expectError(r5, 429, "ip_limit");
    assert.equal(r5.body.retry_after_s, 1);
    clock.advanceSeconds(1);
    expectMinted(await claimFrom(f.port, fourth.toBase58(), ip), fourth, mint);
  });

  it("IP limit is a sliding window: each claim frees its slot exactly 24 h after it was made", async () => {
    const clock = new TestClock();
    const f = await faucet({ clock });
    const ip = freshIp();
    for (const offset of [0, 3_600, 7_200]) {
      clock.ms = 1_800_000_000_000 + offset * 1000;
      const w = Keypair.generate().publicKey;
      expectMinted(await claimFrom(f.port, w.toBase58(), ip), w, mint);
    }
    clock.ms = 1_800_000_000_000 + (DAY - 1) * 1000;
    const r1 = await claimFrom(f.port, Keypair.generate().publicKey.toBase58(), ip);
    expectError(r1, 429, "ip_limit");
    assert.equal(r1.body.retry_after_s, 1);
    clock.ms = 1_800_000_000_000 + DAY * 1000;
    const w4 = Keypair.generate().publicKey;
    expectMinted(await claimFrom(f.port, w4.toBase58(), ip), w4, mint);
    const r2 = await claimFrom(f.port, Keypair.generate().publicKey.toBase58(), ip);
    expectError(r2, 429, "ip_limit");
    assert.equal(
      r2.body.retry_after_s,
      3_600,
      "the next slot frees when the t + 1 h claim turns 24 h old",
    );
  });

  it("refusals at checks 1–4 and 5a/5b never count toward the 3-per-IP limit", async () => {
    const f = await faucet();
    const ip = freshIp();
    const headers = { "content-type": "application/json", "x-forwarded-for": ip };
    // check 1, check 3
    for (let i = 0; i < 3; i++) {
      expectError(await http(f.port, "POST", "/faucet", "{bad", headers), 400, "bad_request");
      expectError(await claimFrom(f.port, "not-a-wallet", ip), 400, "invalid_wallet");
    }
    // 5b: a wallet already served today, asked again from this IP
    const served = Keypair.generate().publicKey;
    expectMinted(await claimFrom(f.port, served.toBase58(), freshIp()), served, mint);
    expectError(await claimFrom(f.port, served.toBase58(), ip), 429, "wallet_cooldown");
    // check 6 refusal (not counted either)
    expectError(await claimFrom(f.port, over500.publicKey.toBase58(), ip), 403, "balance_too_high");
    for (let i = 0; i < 3; i++) {
      const w = Keypair.generate().publicKey;
      expectMinted(await claimFrom(f.port, w.toBase58(), ip), w, mint);
    }
    expectError(
      await claimFrom(f.port, Keypair.generate().publicKey.toBase58(), ip),
      429,
      "ip_limit",
    );
  });

  it("an RPC failure in check 6 (balance reads) → 503 rpc_unavailable, row failed, claim not consumed", async () => {
    const f = await faucet();
    // Warm the faucet-wallet balance cache (check 4) with one normal claim.
    const warm = Keypair.generate().publicKey;
    expectMinted(await claimFrom(f.port, warm.toBase58(), freshIp()), warm, mint);
    const w = Keypair.generate().publicKey;
    const ip = freshIp();
    const removers = [
      "getTokenAccountsByOwner",
      "getProgramAccounts",
      "getBalance",
      "getMultipleAccounts",
      "getAccountInfo",
    ].map((m) =>
      proxy.on(m, (req) =>
        JSON.stringify(req.params ?? []).includes(w.toBase58())
          ? { action: "http_error", status: 500 }
          : { action: "forward" },
      ),
    );
    const r = await claimFrom(f.port, w.toBase58(), ip);
    for (const rm of removers) rm();
    expectError(r, 503, "rpc_unavailable");
    assert.deepEqual(
      rowsFor(f.dbPath, w).map((x) => x.status),
      ["failed"],
    );
    assert.equal(await lamports(v.connection, w), 0);
    expectMinted(await claimFrom(f.port, w.toBase58(), ip), w, mint);
    for (let i = 0; i < 2; i++) {
      const x = Keypair.generate().publicKey;
      expectMinted(await claimFrom(f.port, x.toBase58(), ip), x, mint);
    }
    expectError(
      await claimFrom(f.port, Keypair.generate().publicKey.toBase58(), ip),
      429,
      "ip_limit",
    );
  });

  it("wallet cooldown: same wallet at 24 h − 1 s → 429 wallet_cooldown (retry_after_s 1); at 24 h → minted", async () => {
    const clock = new TestClock();
    const f = await faucet({ clock });
    const w = Keypair.generate().publicKey;
    expectMinted(await claimFrom(f.port, w.toBase58(), freshIp()), w, mint);
    clock.advanceSeconds(DAY - 1);
    const balBefore = await lamports(v.connection, w);
    const r = await claimFrom(f.port, w.toBase58(), freshIp());
    expectError(r, 429, "wallet_cooldown");
    assert.equal(r.body.retry_after_s, 1);
    assert.equal(await lamports(v.connection, w), balBefore, "no SOL for a refused claim");
    clock.advanceSeconds(1);
    const ok = await claimFrom(f.port, w.toBase58(), freshIp());
    expectMinted(ok, w, mint);
    assert.equal(
      ok.body.sol_sent_lamports,
      "0",
      "the wallet already holds 0.05 SOL from the first claim",
    );
    assert.equal(await tokenBalance(v.connection, ataOf(w, mint)), 200_000_000n);
  });

  it("XFF is ignored without FAUCET_TRUST_PROXY (all requests count as 127.0.0.1)", async () => {
    const f = await faucet({ trustProxy: false });
    for (let i = 0; i < 3; i++) {
      const w = Keypair.generate().publicKey;
      expectMinted(await claimFrom(f.port, w.toBase58(), freshIp()), w, mint);
    }
    expectError(
      await claimFrom(f.port, Keypair.generate().publicKey.toBase58(), freshIp()),
      429,
      "ip_limit",
    );
  });

  it("with FAUCET_TRUST_PROXY=1 from loopback: the rightmost XFF entry is the client", async () => {
    const f = await faucet({ trustProxy: true });
    const client = freshIp();
    for (let i = 0; i < 3; i++) {
      const w = Keypair.generate().publicKey;
      expectMinted(await claimFrom(f.port, w.toBase58(), `${freshIp()}, ${client}`), w, mint);
    }
    expectError(
      await claimFrom(f.port, Keypair.generate().publicKey.toBase58(), `198.51.100.250, ${client}`),
      429,
      "ip_limit",
    );
    const w = Keypair.generate().publicKey;
    expectMinted(await claimFrom(f.port, w.toBase58(), `${client}, ${freshIp()}`), w, mint);
  });

  it("10 parallel requests for one wallet → exactly one mint", async () => {
    const f = await faucet();
    const w = Keypair.generate().publicKey;
    const sentBefore = proxy.sent.length;
    const replies = await Promise.all(
      Array.from({ length: 10 }, () => claimFrom(f.port, w.toBase58(), freshIp())),
    );
    const minted = replies.filter((r) => r.status === 200);
    assert.equal(minted.length, 1, replies.map((r) => r.text).join("\n"));
    for (const r of replies.filter((x) => x.status !== 200)) {
      assert.ok(
        (r.status === 409 && r.body.error === "claim_in_progress") ||
          (r.status === 429 && r.body.error === "wallet_cooldown"),
        r.text,
      );
    }
    assert.equal(await tokenBalance(v.connection, ataOf(w, mint)), 100_000_000n);
    assert.equal(await lamports(v.connection, w), 50_000_000, "one top-up only");
    const mints = proxy.sent
      .slice(sentBefore)
      .filter((s) => s.tx.message.staticAccountKeys.some((k) => k.equals(w)));
    assert.equal(mints.length, 1);
  });

  it("10 parallel requests for one wallet across two servers sharing one DB → exactly one mint", async () => {
    const shared = `${dir}/shared.sqlite`;
    const a = await faucet({ dbPath: shared });
    const b = await faucet({ dbPath: shared });
    const w = Keypair.generate().publicKey;
    const replies = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        claimFrom(i % 2 === 0 ? a.port : b.port, w.toBase58(), freshIp()),
      ),
    );
    assert.equal(
      replies.filter((r) => r.status === 200).length,
      1,
      replies.map((r) => r.text).join("\n"),
    );
    assert.equal(await tokenBalance(v.connection, ataOf(w, mint)), 100_000_000n);
    assert.equal(
      rowsFor(shared, w).filter((r) => ["reserved", "pending", "minted"].includes(r.status)).length,
      1,
    );
  });

  it("a failed mint (preflight rejected) → 502 mint_failed, row failed, nothing received, claim not consumed", async () => {
    const f = await faucet();
    const w = Keypair.generate().publicKey;
    const ip = freshIp();
    proxy.once("sendTransaction", () => preflightFailure());
    expectError(await claimFrom(f.port, w.toBase58(), ip), 502, "mint_failed");
    assert.deepEqual(
      rowsFor(f.dbPath, w).map((r) => r.status),
      ["failed"],
    );
    assert.equal(await tokenBalance(v.connection, ataOf(w, mint)), null);
    assert.equal(await lamports(v.connection, w), 0, "no SOL for a failed mint");
    // Not consumed: neither the wallet's daily claim nor one of the IP's three.
    expectMinted(await claimFrom(f.port, w.toBase58(), ip), w, mint);
    for (let i = 0; i < 2; i++) {
      const x = Keypair.generate().publicKey;
      expectMinted(await claimFrom(f.port, x.toBase58(), ip), x, mint);
    }
    expectError(
      await claimFrom(f.port, Keypair.generate().publicKey.toBase58(), ip),
      429,
      "ip_limit",
    );
  });

  it("an RPC error before sending → 503 rpc_unavailable, claim not consumed", async () => {
    const f = await faucet();
    const w = Keypair.generate().publicKey;
    proxy.once("getLatestBlockhash", () => ({ action: "http_error", status: 500 }));
    expectError(await claimFrom(f.port, w.toBase58(), freshIp()), 503, "rpc_unavailable");
    assert.ok(rowsFor(f.dbPath, w).every((r) => r.status === "failed"));
    assert.equal(await lamports(v.connection, w), 0);
    expectMinted(await claimFrom(f.port, w.toBase58(), freshIp()), w, mint);
  });

  it("sent but not confirmed in time → 202 pending; it counts until the sweeper resolves it (landed → minted)", async () => {
    const f = await faucet({ confirmTimeoutMs: 3_000 });
    const w = Keypair.generate().publicKey;
    const ip = freshIp();
    const removeHold = proxy.on("sendTransaction", () => ({ action: "hold" }));
    const r = await claimFrom(f.port, w.toBase58(), ip);
    removeHold();
    assert.equal(r.status, 202, r.text);
    assert.equal(r.body.status, "pending");
    assert.equal(typeof r.body.signature, "string");
    const row = rowsFor(f.dbPath, w)[0]!;
    assert.equal(row.status, "pending");
    assert.equal(row.signature, r.body.signature, "signature stored before sending");
    assert.ok(row.last_valid_block_height !== null && row.last_valid_block_height > 0);
    // Counted: the same wallet cannot start a second mint, and it uses one of the IP's three.
    expectError(await claimFrom(f.port, w.toBase58(), freshIp()), 409, "claim_in_progress");
    for (let i = 0; i < 2; i++) {
      const x = Keypair.generate().publicKey;
      expectMinted(await claimFrom(f.port, x.toBase58(), ip), x, mint);
    }
    expectError(
      await claimFrom(f.port, Keypair.generate().publicKey.toBase58(), ip),
      429,
      "ip_limit",
    );
    // Now it lands; the sweeper marks it minted.
    await proxy.releaseHeld();
    await waitFor(
      "held claim landed",
      async () => (await tokenBalance(v.connection, ataOf(w, mint))) === 100_000_000n,
    );
    await waitFor("sweeper marks it minted", async () => {
      await f.server.sweep();
      return rowsFor(f.dbPath, w)[0]!.status === "minted";
    });
  });

  it("sent, never landed, block height past last_valid_block_height → failed; claim not consumed", async () => {
    const f = await faucet({ confirmTimeoutMs: 3_000 });
    const w = Keypair.generate().publicKey;
    // Make the stored last_valid_block_height come quickly (the blockhash itself stays real).
    const removeBh = proxy.on("getLatestBlockhash", async () => {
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
    const removeHold = proxy.on("sendTransaction", () => ({ action: "hold" }));
    const r = await claimFrom(f.port, w.toBase58(), freshIp());
    removeHold();
    removeBh();
    proxy.discardHeld();
    assert.ok(r.status === 202 || r.status === 502, r.text);
    const lastValid = rowsFor(f.dbPath, w)[0]!.last_valid_block_height!;
    await waitFor(
      "block height past last_valid_block_height",
      async () => (await v.connection.getBlockHeight("confirmed")) > lastValid,
      60_000,
    );
    // E2: written off only once block height > last_valid_block_height + 150 (~60 s more here).
    await waitFor(
      "sweeper marks it failed",
      async () => {
        await f.server.sweep();
        return rowsFor(f.dbPath, w)[0]!.status === "failed";
      },
      240_000,
      1_000,
    );
    assert.equal(await tokenBalance(v.connection, ataOf(w, mint)), null);
    assert.equal(await lamports(v.connection, w), 0);
    expectMinted(await claimFrom(f.port, w.toBase58(), freshIp()), w, mint);
  });

  it("at start, reserved rows without a signature become failed (crash before sending)", async () => {
    const dbPath = `${dir}/restart.sqlite`;
    const first = await faucet({ dbPath });
    await first.server.close();
    servers.splice(servers.indexOf(first), 1);
    const w = Keypair.generate().publicKey;
    const db = new DatabaseSync(dbPath);
    db.prepare(
      "INSERT INTO claims(wallet, ip, created_at, status) VALUES (?, ?, ?, 'reserved')",
    ).run(w.toBase58(), "203.0.113.250", nowSecondsNumber());
    db.close();
    const second = await faucet({ dbPath });
    assert.deepEqual(
      rowsFor(dbPath, w).map((r) => r.status),
      ["failed"],
    );
    expectMinted(await claimFrom(second.port, w.toBase58(), freshIp()), w, mint);
  });

  it("check 4: faucet wallet below 0.1 SOL → 503 faucet_unavailable, no row; checks 1–3 still come first", async () => {
    const f = await faucet({ wallet: poorWallet });
    const w = Keypair.generate().publicKey;
    expectError(await claimFrom(f.port, w.toBase58(), freshIp()), 503, "faucet_unavailable");
    expectError(await claimFrom(f.port, "not-a-wallet", freshIp()), 400, "invalid_wallet");
    assert.deepEqual(claimRows(f.dbPath), []);
    assert.equal(await lamports(v.connection, poorWallet.publicKey), 100_000_000 - 1);
    const h = await health(f.port);
    assert.equal(h.status, 503);
    assert.equal(h.body.ok, false);
  });

  it("check 4: exactly 0.1 SOL passes; after spending, the cached balance is refreshed within 60 s", async () => {
    const clock = new TestClock();
    const f = await faucet({ wallet: exactWallet, clock });
    expectMinted(
      await claimFrom(f.port, rich.publicKey.toBase58(), freshIp()),
      rich.publicKey,
      mint,
    );
    assert.ok((await lamports(v.connection, exactWallet.publicKey)) < 100_000_000);
    clock.advanceSeconds(61);
    expectError(
      await claimFrom(f.port, Keypair.generate().publicKey.toBase58(), freshIp()),
      503,
      "faucet_unavailable",
    );
  });

  it("/health → 200 with the spec fields", async () => {
    const f = await faucet();
    const h = await health(f.port);
    assert.equal(h.status, 200, h.text);
    assert.equal(h.body.ok, true);
    assert.equal(h.body.cluster, "localnet");
    assert.equal(h.body.mint, mint.toBase58());
    assert.equal(h.body.mint_authority, mintAuthority.publicKey.toBase58());
    assert.equal(h.body.faucet_wallet, faucetWallet.publicKey.toBase58());
    assert.equal(
      Number(h.body.faucet_wallet_lamports),
      await lamports(v.connection, faucetWallet.publicKey),
    );
    assert.equal(h.body.claims_24h, 0);
    assert.equal(h.body.daily_cap, 50);
  });

  it("an off-curve PDA is refused and gets no ATA", async () => {
    const f = await faucet();
    const pda = pdas.market(77n)[0];
    expectError(await claimFrom(f.port, pda.toBase58(), freshIp()), 400, "invalid_wallet");
    assert.equal(await v.connection.getAccountInfo(ataOf(pda, mint)), null);
  });

  it("the mint authority's SOL never changed", async () => {
    assert.ok(proxy.sent.length > 10, "claims were made in this file");
    assert.equal(await lamports(v.connection, mintAuthority.publicKey), 1_000_000);
  });

  it("every claim transaction sent had the spec shape (S5b)", () => {
    assert.ok(proxy.sent.length > 10);
    for (const s of proxy.sent) {
      const keysOf = s.tx.message.staticAccountKeys;
      const ata = s.tx.message.compiledInstructions.find((c) =>
        keysOf[c.programIdIndex]!.equals(ATA_PROGRAM_ID),
      );
      assert.ok(ata, "every faucet transaction creates the ATA idempotently");
      const owner = keysOf[ata.accountKeyIndexes[2]!]!;
      const payer = keysOf[0]!;
      assert.ok(
        payer.equals(faucetWallet.publicKey) || payer.equals(exactWallet.publicKey),
        "fee payer is a faucet wallet",
      );
      assertClaimTransaction(
        s.tx,
        { faucetWallet: payer, mintAuthority: mintAuthority.publicKey, mint },
        owner,
      );
    }
  });
});

function nowSecondsNumber(): number {
  return Math.floor(Date.now() / 1000);
}
