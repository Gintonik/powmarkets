// docs/relay.md §3 step 10 (limits, design decision 9), the finality rule (§3, faucet S9/S11) and
// §6 persistence, invariant R5:
//  - per wallet RELAY_WALLET_TX_PER_DAY tx and RELAY_WALLET_ATA_PER_DAY relay-paid ATA creations;
//    per IP RELAY_IP_TX_PER_DAY and RELAY_IP_ATA_PER_DAY; global reserved + spent ≤
//    RELAY_DAILY_CAP_LAMPORTS → 429 wallet_limit / ip_limit, 503 daily_cap (+ retry_after_s);
//  - counted statuses: reserved, pending, landed, failed_onchain; never refused, failed, expired;
//  - 24 h sliding windows (`now_s − created_at < 86_400`), injected clock;
//  - a pending tx is not released before last_valid_block_height + 150;
//  - at start, reserved rows without a signature → failed.
import "../helpers/blocking-stdout.ts"; // first: see the helper (force-exit truncation)
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { Keypair } from "@solana/web3.js";
import { assertError, startTestRelay, TestClock, type TestRelay } from "../helpers/relay.ts";
import { startFakeChain } from "../helpers/fake-chain.ts";
import {
  MA,
  POOL_A,
  RELAY,
  RENT_165,
  allAtas,
  flow,
  ix,
  ataCreate,
  userSigned,
} from "../helpers/tx.ts";

let n = 0;
/** A fresh, unique buy (no ATA creation: all ATAs exist on the fake chain). */
function buyNoAta(t: TestRelay, user: Keypair) {
  const have = allAtas(user.publicKey);
  t.chain.addExistingAtas(have, user.publicKey);
  return userSigned(
    flow.buy(user.publicKey, MA, POOL_A, "yes", 20_000_000n + BigInt(n++), { existing: have }),
    user,
  );
}
/** A fresh buy whose side ATA is missing: the relay pays one ATA. */
function buyWithAta(user: Keypair) {
  return userSigned(flow.buy(user.publicKey, MA, POOL_A, "yes", 20_000_000n + BigInt(n++)), user);
}
/** The user pays the ATA rent themselves. */
function buyUserPaysAta(user: Keypair) {
  return userSigned(
    flow.buy(user.publicKey, MA, POOL_A, "yes", 20_000_000n + BigInt(n++), {
      payer: user.publicKey,
    }),
    user,
  );
}

const FEE = 10_000; // 2 signatures × 5_000, no priority fee (fake chain)

describe("per-wallet tx limit (custom 2) and its 24 h window", () => {
  it("2 pass, the 3rd → 429 wallet_limit with retry_after_s; 24 h − 1 s still refused; 24 h free", async () => {
    const t = await startTestRelay({ settings: { walletTxPerDay: 2 } });
    try {
      const u = Keypair.generate();
      assert.equal((await t.submit(buyNoAta(t, u))).status, 200);
      t.clock.advanceSeconds(100);
      assert.equal((await t.submit(buyNoAta(t, u))).status, 200);
      const r = await t.submit(buyNoAta(t, u));
      assertError(r, 429, "wallet_limit");
      assert.equal(r.body.retry_after_s, 86_400 - 100);
      t.clock.advanceSeconds(86_400 - 100 - 1);
      const edge = await t.submit(buyNoAta(t, u));
      assertError(edge, 429, "wallet_limit");
      assert.equal(edge.body.retry_after_s, 1);
      t.clock.advanceSeconds(1);
      assert.equal((await t.submit(buyNoAta(t, u))).status, 200);
      assert.equal(t.chain.sent.length, 3);
    } finally {
      await t.close();
    }
  });

  it("another wallet is not affected", async () => {
    const t = await startTestRelay({ settings: { walletTxPerDay: 1 } });
    try {
      const a = Keypair.generate();
      const b = Keypair.generate();
      assert.equal((await t.submit(buyNoAta(t, a))).status, 200);
      assertError(await t.submit(buyNoAta(t, a)), 429, "wallet_limit");
      assert.equal((await t.submit(buyNoAta(t, b))).status, 200);
    } finally {
      await t.close();
    }
  });

  it("10 parallel distinct txs for one wallet with limit 1 → exactly one sent (BEGIN IMMEDIATE)", async () => {
    const t = await startTestRelay({ settings: { walletTxPerDay: 1 } });
    try {
      const u = Keypair.generate();
      const txs = Array.from({ length: 10 }, () => buyNoAta(t, u));
      // one IP each: MEDIUM-N1 caps a single IP at 5 global slots per 10 s
      const rs = await Promise.all(txs.map((x, i) => t.submit(x, `198.51.104.${i + 1}`)));
      assert.equal(rs.filter((r) => r.status === 200).length, 1, rs.map((r) => r.text).join("\n"));
      for (const r of rs.filter((x) => x.status !== 200)) assertError(r, 429, "wallet_limit");
      assert.equal(t.chain.sent.length, 1);
    } finally {
      await t.close();
    }
  });
});

describe("per-wallet ATA limit", () => {
  it("default 10: the 10th relay-paid ATA passes, the 11th → 429 wallet_limit", async () => {
    const t = await startTestRelay();
    try {
      const u = Keypair.generate();
      // 2 s apart: one IP may use at most 5 global slots per 10 s (MEDIUM-N1)
      for (let i = 0; i < 10; i++) {
        t.clock.advanceSeconds(2);
        const r = await t.submit(buyWithAta(u));
        assert.equal(r.status, 200, `#${i + 1}: ${r.text}`);
      }
      t.clock.advanceSeconds(2);
      assertError(await t.submit(buyWithAta(u)), 429, "wallet_limit");
      // a tx that creates no ATA is still served (tx limit 300 not reached)
      t.clock.advanceSeconds(2);
      assert.equal((await t.submit(buyNoAta(t, u))).status, 200);
      // and so is a create the user pays for
      t.clock.advanceSeconds(2);
      assert.equal((await t.submit(buyUserPaysAta(u))).status, 200);
    } finally {
      await t.close();
    }
  });

  it("custom 2: a single tx creating 3 missing ATAs → wallet_limit (counts creations, not txs)", async () => {
    const t = await startTestRelay({ settings: { walletAtaPerDay: 2 } });
    try {
      const u = Keypair.generate();
      const tx = userSigned(flow.claim(u.publicKey, MA, POOL_A, { yes: 1n, no: 1n, lp: 0n }), u);
      assertError(await t.submit(tx), 429, "wallet_limit");
      assert.equal(t.chain.sent.length, 0);
    } finally {
      await t.close();
    }
  });

  it("custom 2: 2 single-ATA txs pass, the 3rd → wallet_limit", async () => {
    const t = await startTestRelay({ settings: { walletAtaPerDay: 2 } });
    try {
      const u = Keypair.generate();
      assert.equal((await t.submit(buyWithAta(u))).status, 200);
      assert.equal((await t.submit(buyWithAta(u))).status, 200);
      assertError(await t.submit(buyWithAta(u)), 429, "wallet_limit");
    } finally {
      await t.close();
    }
  });

  it("RELAY_WALLET_ATA_PER_DAY = 0: every relay-paid create refused, user-paid creates served", async () => {
    const t = await startTestRelay({ settings: { walletAtaPerDay: 0 } });
    try {
      const u = Keypair.generate();
      assertError(await t.submit(buyWithAta(u)), 429, "wallet_limit");
      assert.equal((await t.submit(buyUserPaysAta(u))).status, 200);
      assert.equal((await t.submit(buyNoAta(t, u))).status, 200);
    } finally {
      await t.close();
    }
  });

  it("ATA-rent drain loop: create, (user closes it off-relay), create again — stops at the cap", async () => {
    const t = await startTestRelay({ settings: { walletAtaPerDay: 3 } });
    try {
      const u = Keypair.generate();
      let served = 0;
      for (let i = 0; i < 6; i++) {
        // the ATA never exists on the fake chain, as if the user closed it after every cycle
        const tx = userSigned(
          [
            ataCreate(RELAY.publicKey, u.publicKey, MA.yesMint),
            ix.mergeSet(u.publicKey, MA, BigInt(1 + i)),
          ],
          u,
        );
        if ((await t.submit(tx)).status === 200) served++;
      }
      assert.equal(served, 3);
    } finally {
      await t.close();
    }
  });
});

describe("§13 ruling 15 (replaces 7): every relay-paid create counts, existing or not", () => {
  it("wallet ATA limit 1: a create of an existing ATA counts; the next relay-paid create → wallet_limit", async () => {
    const t = await startTestRelay({ settings: { walletAtaPerDay: 1 } });
    try {
      const u = Keypair.generate();
      t.chain.addAtas(u.publicKey, [MA.yesMint, MA.noMint]); // both side ATAs exist
      const r = await t.submit(buyWithAta(u));
      assert.equal(r.status, 200, r.text);
      assert.deepEqual(
        t.rows().map((x) => x.ata_creates),
        [1],
      );
      const noSide = () =>
        userSigned(flow.buy(u.publicKey, MA, POOL_A, "no", 20_000_000n + BigInt(n++)), u);
      assertError(await t.submit(noSide()), 429, "wallet_limit");
      assert.equal(t.chain.sent.length, 1);
    } finally {
      await t.close();
    }
  });
});

describe("per-IP limits", () => {
  it("IP tx limit custom 2 across different wallets: 3rd → 429 ip_limit; other IP fine", async () => {
    const t = await startTestRelay({ settings: { ipTxPerDay: 2 } });
    try {
      assert.equal((await t.submit(buyNoAta(t, Keypair.generate()), "198.51.100.7")).status, 200);
      assert.equal((await t.submit(buyNoAta(t, Keypair.generate()), "198.51.100.7")).status, 200);
      const r = await t.submit(buyNoAta(t, Keypair.generate()), "198.51.100.7");
      assertError(r, 429, "ip_limit");
      assert.equal(typeof r.body.retry_after_s, "number");
      assert.equal((await t.submit(buyNoAta(t, Keypair.generate()), "198.51.100.8")).status, 200);
    } finally {
      await t.close();
    }
  });

  it("IP ATA limit custom 2 across different wallets: 3rd relay-paid create → ip_limit", async () => {
    const t = await startTestRelay({ settings: { ipAtaPerDay: 2 } });
    try {
      assert.equal((await t.submit(buyWithAta(Keypair.generate()), "198.51.100.9")).status, 200);
      assert.equal((await t.submit(buyWithAta(Keypair.generate()), "198.51.100.9")).status, 200);
      assertError(await t.submit(buyWithAta(Keypair.generate()), "198.51.100.9"), 429, "ip_limit");
      assert.equal((await t.submit(buyNoAta(t, Keypair.generate()), "198.51.100.9")).status, 200);
    } finally {
      await t.close();
    }
  });
});

describe("global daily cap (reserved maximum cost)", () => {
  it("§13 ruling 6: existing + this ≤ cap — a cap one lamport short of two ATA txs refuses the second", async () => {
    const one = FEE + RENT_165;
    const t = await startTestRelay({ settings: { dailyCapLamports: 2 * one - 1 } });
    try {
      assert.equal((await t.submit(buyWithAta(Keypair.generate()), "198.51.100.40")).status, 200);
      assertError(
        await t.submit(buyWithAta(Keypair.generate()), "198.51.100.41"),
        503,
        "daily_cap",
      );
      // a fee-only tx still fits (one + FEE ≤ 2·one − 1)
      assert.equal((await t.submit(buyNoAta(t, Keypair.generate()), "198.51.100.42")).status, 200);
    } finally {
      await t.close();
    }
  });

  it("custom cap = 2 × (fee + rent): 2 ATA txs pass, the 3rd → 503 daily_cap with retry_after_s; free again after 24 h", async () => {
    const one = FEE + RENT_165;
    const t = await startTestRelay({ settings: { dailyCapLamports: 2 * one } });
    try {
      assert.equal((await t.submit(buyWithAta(Keypair.generate()), "198.51.100.20")).status, 200);
      t.clock.advanceSeconds(10);
      assert.equal((await t.submit(buyWithAta(Keypair.generate()), "198.51.100.21")).status, 200);
      const r = await t.submit(buyWithAta(Keypair.generate()), "198.51.100.22");
      assertError(r, 503, "daily_cap");
      assert.equal(typeof r.body.retry_after_s, "number");
      assert.ok((r.body.retry_after_s as number) > 0 && (r.body.retry_after_s as number) <= 86_400);
      t.clock.advanceSeconds(86_400 - 10);
      assert.equal((await t.submit(buyWithAta(Keypair.generate()), "198.51.100.23")).status, 200);
    } finally {
      await t.close();
    }
  });

  it("once landed, the actual cost (from getTransaction) replaces the reserved maximum", async () => {
    const one = FEE + RENT_165;
    const t = await startTestRelay({ settings: { dailyCapLamports: 2 * one } });
    try {
      assert.equal((await t.submit(buyWithAta(Keypair.generate()), "198.51.100.30")).status, 200);
      assert.equal((await t.submit(buyWithAta(Keypair.generate()), "198.51.100.31")).status, 200);
      assertError(
        await t.submit(buyWithAta(Keypair.generate()), "198.51.100.32"),
        503,
        "daily_cap",
      );
      // both landed, but the ATAs had been created meanwhile: only the fee was spent
      t.chain.landAll(null, FEE);
      await t.server.sweep();
      assert.deepEqual(
        t.rows().map((r) => r.status),
        ["landed", "landed"],
      );
      assert.deepEqual(
        t.rows().map((r) => r.actual_cost_lamports),
        [FEE, FEE],
      );
      assert.equal((await t.submit(buyWithAta(Keypair.generate()), "198.51.100.33")).status, 200);
    } finally {
      await t.close();
    }
  });
});

describe("finality rule: what counts and when a row is released", () => {
  async function oneTx(t: TestRelay, u: Keypair) {
    const r = await t.submit(buyNoAta(t, u));
    assert.equal(r.status, 200, r.text);
  }

  it("landed with err → failed_onchain, still counts", async () => {
    const t = await startTestRelay({ settings: { walletTxPerDay: 1 } });
    try {
      const u = Keypair.generate();
      await oneTx(t, u);
      t.chain.landAll({ InstructionError: [0, { Custom: 6005 }] });
      await t.server.sweep();
      assert.equal(t.rows()[0]!.status, "failed_onchain");
      assertError(await t.submit(buyNoAta(t, u)), 429, "wallet_limit");
    } finally {
      await t.close();
    }
  });

  it("landed ok → landed, counts", async () => {
    const t = await startTestRelay({ settings: { walletTxPerDay: 1 } });
    try {
      const u = Keypair.generate();
      await oneTx(t, u);
      t.chain.landAll();
      await t.server.sweep();
      assert.equal(t.rows()[0]!.status, "landed");
      assertError(await t.submit(buyNoAta(t, u)), 429, "wallet_limit");
    } finally {
      await t.close();
    }
  });

  // §13 ruling 24 (replaces 10): failed only when height > stored last_valid_block_height + 150
  it("not found at stored last_valid_block_height + 150 → stays pending and counts (R5)", async () => {
    const t = await startTestRelay({ settings: { walletTxPerDay: 1 } });
    try {
      const u = Keypair.generate();
      await oneTx(t, u);
      const L = t.rows()[0]!.last_valid_block_height!;
      assert.equal(typeof L, "number");
      t.chain.blockHeight = L + 150;
      await t.server.sweep();
      assert.equal(t.rows()[0]!.status, "pending");
      assertError(await t.submit(buyNoAta(t, u)), 429, "wallet_limit");
    } finally {
      await t.close();
    }
  });

  it("not found when height > stored last_valid_block_height + 150 → failed, released (ruling 24)", async () => {
    const t = await startTestRelay({ settings: { walletTxPerDay: 1 } });
    try {
      const u = Keypair.generate();
      await oneTx(t, u);
      t.chain.blockHeight = t.rows()[0]!.last_valid_block_height! + 151;
      await t.server.sweep();
      assert.equal(t.rows()[0]!.status, "failed");
      assert.equal((await t.submit(buyNoAta(t, u))).status, 200);
    } finally {
      await t.close();
    }
  });

  it("ruling 24 margin, accepted at height 5_000: pending at L + 150, failed at L + 151", async () => {
    const t = await startTestRelay({ settings: { walletTxPerDay: 1 } });
    try {
      const u = Keypair.generate();
      t.chain.blockHeight = 5_000;
      await oneTx(t, u);
      const L = t.rows()[0]!.last_valid_block_height!;
      assert.ok(L >= 5_000, `stored last_valid_block_height ${L}`);
      t.chain.blockHeight = L + 150;
      await t.server.sweep();
      assert.equal(t.rows()[0]!.status, "pending");
      t.chain.blockHeight = L + 151;
      await t.server.sweep();
      assert.equal(t.rows()[0]!.status, "failed");
    } finally {
      await t.close();
    }
  });

  it("an ambiguous send (202 pending) counts until resolved", async () => {
    const t = await startTestRelay({ settings: { walletTxPerDay: 1 } });
    try {
      const u = Keypair.generate();
      t.chain.send = "http_500";
      assert.equal((await t.submit(buyNoAta(t, u))).status, 202);
      t.chain.send = "ok";
      assertError(await t.submit(buyNoAta(t, u)), 429, "wallet_limit");
    } finally {
      await t.close();
    }
  });
});

describe("§6 persistence", () => {
  it("txs table has exactly the §6 columns", async () => {
    const t = await startTestRelay();
    try {
      await t.submit(buyNoAta(t, Keypair.generate()));
      const db = new DatabaseSync(t.dbPath);
      const cols = (db.prepare("PRAGMA table_info(txs)").all() as { name: string }[]).map(
        (c) => c.name,
      );
      const mode = (db.prepare("PRAGMA journal_mode").get() as { journal_mode: string })
        .journal_mode;
      db.close();
      assert.deepEqual(cols, [
        "id",
        "created_at",
        "wallet",
        "ip",
        "status",
        "signature",
        "last_valid_block_height",
        "ix_names",
        "ata_creates",
        "max_cost_lamports",
        "actual_cost_lamports",
        "error",
      ]);
      assert.equal(mode, "wal");
      const row = t.rows()[0]!;
      assert.equal(row.created_at, Math.floor(t.clock.now() / 1000));
    } finally {
      await t.close();
    }
  });

  it("at start, reserved rows without a signature become failed and stop counting", async () => {
    const clock = new TestClock();
    const chain = await startFakeChain();
    const first = await startTestRelay({ settings: { walletTxPerDay: 1 }, clock, chain });
    const dbPath = first.dbPath;
    await first.server.close();
    const u = Keypair.generate();
    const db = new DatabaseSync(dbPath);
    db.prepare(
      "INSERT INTO txs (created_at, wallet, ip, status, signature, ix_names, ata_creates, max_cost_lamports) VALUES (?, ?, ?, 'reserved', NULL, 'buy', 0, 10000)",
    ).run(Math.floor(clock.now() / 1000), u.publicKey.toBase58(), "203.0.113.10");
    db.close();
    const second = await startTestRelay({ settings: { walletTxPerDay: 1 }, clock, chain, dbPath });
    try {
      assert.equal(second.rows()[0]!.status, "failed");
      assert.equal((await second.submit(buyNoAta(second, u))).status, 200);
    } finally {
      await second.server.close();
      await chain.stub.close();
    }
  });
});
