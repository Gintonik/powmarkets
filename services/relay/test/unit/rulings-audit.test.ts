// Regression tests for docs/relay.md §13.1 and §13.2 (rulings 15–28 after the security audit and
// code review). Rulings 20 and 21 (start checks) are in start.test.ts, 28 in server-http.test.ts;
// the superseded tests of rulings 7, 10 and 14 were updated in place.
import "../helpers/blocking-stdout.ts"; // first: see the helper (force-exit truncation)
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { Keypair, TransactionInstruction } from "@solana/web3.js";
import bs58 from "bs58";
import { REPO_ROOT } from "../../../common/test/helpers/env.ts";
import { errorCode } from "../../../common/test/helpers/program.ts";
import { assertError, startTestRelay, type TestRelay } from "../helpers/relay.ts";
import {
  EXTERNAL,
  MA,
  MB,
  POOL_A,
  POOL_B,
  RENT_165,
  RELAY,
  USDC_MINT,
  allAtas,
  ata,
  ataCreate,
  bound,
  checkContext,
  flow,
  ix,
  isRefusal,
  quoteBuy,
  quoteSell,
  userSigned,
  type Pool,
  type Side,
  OTHER_BLOCKHASH,
} from "../helpers/tx.ts";
import * as check from "../../src/check.ts";
import * as amm from "../../src/amm.ts";
import * as ip from "../../src/ip.ts";
import * as faucetIp from "../../../faucet/src/ip.ts";
import * as settings from "../../src/settings.ts";

const FEE = 10_000; // 2 signatures × 5_000 on the fake chain
const COUNTED = ["reserved", "pending", "landed", "failed_onchain"];
let n = 0;

/** A unique buy whose side ATA the relay pays to create (missing on the fake chain). */
const buyWithAta = (u: Keypair) =>
  userSigned(flow.buy(u.publicKey, MA, POOL_A, "yes", 20_000_000n + BigInt(n++)), u);
/** A unique buy with every ATA present (no create). */
function buyNoAta(t: TestRelay, u: Keypair) {
  const have = allAtas(u.publicKey);
  t.chain.addExistingAtas(have, u.publicKey);
  return userSigned(
    flow.buy(u.publicKey, MA, POOL_A, "yes", 20_000_000n + BigInt(n++), { existing: have }),
    u,
  );
}
const counted = (t: TestRelay) => t.rows().filter((r) => COUNTED.includes(r.status)).length;
const slippage = { InstructionError: [0, { Custom: errorCode("SlippageExceeded") }] };

// ================================================================ 15
describe("ruling 15: every relay-paid create counts, existing ATA or not", () => {
  it("RELAY_WALLET_ATA_PER_DAY = 0 refuses a relay-paid create even of an existing ATA", async () => {
    const t = await startTestRelay({ settings: { walletAtaPerDay: 0 } });
    try {
      const u = Keypair.generate();
      t.chain.addAtas(u.publicKey, [MA.yesMint]);
      assertError(await t.submit(buyWithAta(u)), 429, "wallet_limit");
      assert.equal(t.chain.sent.length, 0);
    } finally {
      await t.close();
    }
  });

  it("close-then-recreate race: the ATA exists when read, is closed before simulation → never under-counted", async () => {
    const t = await startTestRelay({ settings: { walletAtaPerDay: 1 } });
    try {
      const u = Keypair.generate();
      t.chain.addAtas(u.publicKey, [MA.yesMint]);
      const yesAta = ata(u.publicKey, MA.yesMint).toBase58();
      t.chain.before.set("simulateTransaction", () => t.chain.accounts.delete(yesAta));
      await t.submit(buyWithAta(u));
      const rows = t.rows().filter((r) => COUNTED.includes(r.status));
      if (t.chain.sent.length > 0) {
        assert.equal(rows.length, 1);
        assert.equal(rows[0]!.ata_creates, 1);
        assert.equal(rows[0]!.max_cost_lamports, FEE + RENT_165);
      } else assert.equal(rows.length, 0);
      // either way, a second relay-paid create the same day is over the limit of 1 only if counted
      if (t.chain.sent.length > 0) {
        t.chain.addAtas(u.publicKey, [MA.yesMint]);
        assertError(await t.submit(buyWithAta(u)), 429, "wallet_limit");
      }
    } finally {
      await t.close();
    }
  });

  it("the existing ATA's rent is refunded in the actual cost after landing", async () => {
    const t = await startTestRelay();
    try {
      const u = Keypair.generate();
      t.chain.addAtas(u.publicKey, [MA.yesMint]);
      assert.equal((await t.submit(buyWithAta(u))).status, 200);
      assert.equal(t.rows()[0]!.ata_creates, 1);
      assert.equal(t.rows()[0]!.max_cost_lamports, FEE + RENT_165);
      t.chain.landAll(null, FEE);
      await t.server.sweep();
      assert.equal(t.rows()[0]!.actual_cost_lamports, FEE);
    } finally {
      await t.close();
    }
  });
});

// ================================================================ 16
describe("ruling 16: refused submissions are rate-limited; global submit rate", () => {
  it("defaults and env: RELAY_IP_REFUSED_PER_DAY 100, RELAY_WALLET_REFUSED_PER_DAY 50, RELAY_GLOBAL_SUBMITS_PER_10S 20", () => {
    const d = settings.parseRelayEnv({}) as unknown as Record<string, number>;
    assert.equal(d.ipRefusedPerDay, 100);
    assert.equal(d.walletRefusedPerDay, 50);
    assert.equal(d.globalSubmitsPer10s, 20);
    const s = settings.parseRelayEnv({
      RELAY_IP_REFUSED_PER_DAY: "7",
      RELAY_WALLET_REFUSED_PER_DAY: "3",
      RELAY_GLOBAL_SUBMITS_PER_10S: "11",
    }) as unknown as Record<string, number>;
    assert.equal(s.ipRefusedPerDay, 7);
    assert.equal(s.walletRefusedPerDay, 3);
    assert.equal(s.globalSubmitsPer10s, 11);
  });

  it("per wallet (2): two simulation refusals, then even a good tx → 429 refused_limit, never sent", async () => {
    const t = await startTestRelay({ settings: { walletRefusedPerDay: 2 } });
    try {
      const u = Keypair.generate();
      t.chain.sim = { kind: "err", err: slippage };
      assertError(await t.submit(buyNoAta(t, u), "198.51.100.60"), 400, "simulation_failed");
      assertError(await t.submit(buyNoAta(t, u), "198.51.100.61"), 400, "simulation_failed");
      t.chain.sim = { kind: "ok" };
      assertError(await t.submit(buyNoAta(t, u), "198.51.100.62"), 429, "refused_limit");
      assert.equal(t.chain.sent.length, 0);
      // another wallet is not affected
      assert.equal((await t.submit(buyNoAta(t, Keypair.generate()), "198.51.100.63")).status, 200);
    } finally {
      await t.close();
    }
  });

  it("per IP (2): refusals by different wallets from one IP, then → 429 refused_limit; another IP fine", async () => {
    const t = await startTestRelay({ settings: { ipRefusedPerDay: 2 } });
    try {
      t.chain.sim = { kind: "err", err: slippage };
      assertError(
        await t.submit(buyNoAta(t, Keypair.generate()), "198.51.100.70"),
        400,
        "simulation_failed",
      );
      assertError(
        await t.submit(buyNoAta(t, Keypair.generate()), "198.51.100.70"),
        400,
        "simulation_failed",
      );
      t.chain.sim = { kind: "ok" };
      assertError(
        await t.submit(buyNoAta(t, Keypair.generate()), "198.51.100.70"),
        429,
        "refused_limit",
      );
      assert.equal((await t.submit(buyNoAta(t, Keypair.generate()), "198.51.100.71")).status, 200);
    } finally {
      await t.close();
    }
  });

  it("send rejections count as refusals too (wallet limit 2)", async () => {
    const t = await startTestRelay({ settings: { walletRefusedPerDay: 2 } });
    try {
      const u = Keypair.generate();
      t.chain.send = "preflight_reject";
      assertError(await t.submit(buyNoAta(t, u), "198.51.100.80"), 422, "send_rejected");
      assertError(await t.submit(buyNoAta(t, u), "198.51.100.81"), 422, "send_rejected");
      t.chain.send = "ok";
      assertError(await t.submit(buyNoAta(t, u), "198.51.100.82"), 429, "refused_limit");
    } finally {
      await t.close();
    }
  });

  // MEDIUM-N1 moved the slot after the RPC-backed checks, so "before any RPC call" became
  // "before simulation and sending".
  it("global submits (3 per 10 s): the 4th → 503 busy, never simulated or sent; free again after 10 s", async () => {
    const t = await startTestRelay({ settings: { globalSubmitsPer10s: 3 } });
    try {
      for (let i = 0; i < 3; i++) {
        const r = await t.submit(buyNoAta(t, Keypair.generate()), `198.51.100.${90 + i}`);
        assert.equal(r.status, 200, r.text);
      }
      const sims = t.chain.count("simulateTransaction");
      assertError(await t.submit(buyNoAta(t, Keypair.generate()), "198.51.100.95"), 503, "busy");
      assert.equal(t.chain.count("simulateTransaction"), sims, "a busy refusal is never simulated");
      assert.equal(t.chain.sent.length, 3);
      t.clock.advanceSeconds(10);
      assert.equal((await t.submit(buyNoAta(t, Keypair.generate()), "198.51.100.96")).status, 200);
    } finally {
      await t.close();
    }
  });
});

// ================================================================ 17
describe("ruling 17: IPv6 client keys use the /48 prefix (IPv4 unchanged)", () => {
  const key = (addr: string) => ip.clientIp("127.0.0.1", addr, true);
  it("clientIp: same /48 → same key; other /48 → different; IPv4 addresses distinct", () => {
    assert.equal(key("2001:db8:5:1::1"), key("2001:db8:5:ff00::9"));
    assert.equal(key("2001:db8:5::1"), key("2001:db8:5:ffff:ffff:ffff:ffff:ffff"));
    assert.notEqual(key("2001:db8:5:1::1"), key("2001:db8:6:1::1"));
    assert.notEqual(key("198.51.100.1"), key("198.51.100.2"));
  });
  it("step 2 rate: 30 requests across one /48 (different /56s), the 31st → 429; another /48 fine", async () => {
    const t = await startTestRelay();
    const garbage = Buffer.from("not a transaction").toString("base64");
    try {
      for (let i = 0; i < 30; i++)
        assertError(
          await t.submit(garbage, `2001:db8:5:${(i * 256).toString(16)}::1`),
          400,
          "invalid_transaction",
        );
      assertError(await t.submit(garbage, "2001:db8:5:ff00::1"), 429, "too_many_requests");
      assertError(await t.submit(garbage, "2001:db8:6::1"), 400, "invalid_transaction");
    } finally {
      await t.close();
    }
  });
});

// ================================================================ 19
describe("ruling 19: guards on chained reserves (same market, in order)", () => {
  const UP = EXTERNAL.publicKey;
  /** Reserves after a buy of `side` (SPEC §3.4: bought → y2, other → n1). */
  function afterBuy(p: Pool, side: Side, a: bigint): Pool {
    const q = quoteBuy(p, side, a)!;
    return side === "yes"
      ? { ...p, y: q.new_reserve_bought, n: q.new_reserve_other }
      : { ...p, n: q.new_reserve_bought, y: q.new_reserve_other };
  }
  async function verdict(ixs: ReturnType<typeof ix.buy>[]) {
    return check.checkStatic(userSigned(ixs, EXTERNAL), await checkContext());
  }
  const big = 300_000_000n;
  const first = () =>
    ix.buy(UP, MA, "yes", big, bound.buyMinOut(quoteBuy(POOL_A, "yes", big)!.out, 500));
  const chained = afterBuy(POOL_A, "yes", big);

  it("[buy YES large, buy NO] with ix 1's guard on the pre-tx reserves (>5 % loose on the chained ones) → not_allowed", async () => {
    const a = 20_000_000n;
    const pre = bound.buyMinOut(quoteBuy(POOL_A, "no", a)!.out, 500);
    const chain = bound.buyMinOut(quoteBuy(chained, "no", a)!.out, 500);
    assert.ok(pre < chain, `precondition: pre ${pre} < chained ${chain}`);
    const r = await verdict([first(), ix.buy(UP, MA, "no", a, pre)]);
    assert.ok(isRefusal(r), "expected not_allowed");
    assert.equal(r.error, "not_allowed");
    assert.match(r.reason ?? "", /(^|\D)1(\D|$)/);
  });

  it("[buy YES large, buy NO] with ix 1's guard at the chained bound → passes; one unit looser → not_allowed", async () => {
    const a = 20_000_000n;
    const chain = bound.buyMinOut(quoteBuy(chained, "no", a)!.out, 500);
    assert.ok(!isRefusal(await verdict([first(), ix.buy(UP, MA, "no", a, chain)])));
    assert.ok(isRefusal(await verdict([first(), ix.buy(UP, MA, "no", a, chain - 1n)])));
  });

  it("[buy YES large, sell YES] with max_in on the pre-tx reserves → not_allowed", async () => {
    const r0 = 10_000_000n;
    const pre = bound.sell(POOL_A, "yes", r0, 500)!;
    const chain = bound.sell(chained, "yes", r0, 500)!;
    assert.ok(pre > chain, `precondition: pre ${pre} looser than chained ${chain}`);
    const r = await verdict([first(), ix.sell(UP, MA, "yes", r0, pre)]);
    assert.ok(isRefusal(r), "expected not_allowed");
    assert.equal(r.error, "not_allowed");
    assert.ok(!isRefusal(await verdict([first(), ix.sell(UP, MA, "yes", r0, chain)])));
  });

  it("another market is not chained: [buy YES large on A, buy NO on B at B's own bound] passes", async () => {
    const a = 20_000_000n;
    const b = bound.buyMinOut(quoteBuy(POOL_B, "no", a)!.out, 500);
    assert.ok(!isRefusal(await verdict([first(), ix.buy(UP, MB, "no", a, b)])));
    assert.ok(quoteSell(POOL_B, "no", 1n));
  });
});

// ================================================================ duplicate creates
describe("two CreateIdempotent of the same ATA in one transaction → not_allowed at step 6", () => {
  const UP = EXTERNAL.publicKey;
  const buy = () =>
    ix.buy(
      UP,
      MA,
      "yes",
      20_000_000n,
      bound.buyMinOut(quoteBuy(POOL_A, "yes", 20_000_000n)!.out, 500),
    );
  async function dup(ixs: ReturnType<typeof buy>[], second: number) {
    const r = check.checkStatic(userSigned(ixs, EXTERNAL), await checkContext());
    assert.ok(isRefusal(r), "expected not_allowed, got a pass");
    assert.equal(r.status, 400);
    assert.equal(r.error, "not_allowed", JSON.stringify(r));
    assert.match(
      r.reason ?? "",
      new RegExp(`(^|\\D)${second}(\\D|$)`),
      `reason names index ${second}: ${r.reason}`,
    );
  }
  it("both relay-paid", async () => {
    await dup(
      [ataCreate(RELAY.publicKey, UP, USDC_MINT), ataCreate(RELAY.publicKey, UP, USDC_MINT), buy()],
      1,
    );
  });
  it("both user-paid", async () => {
    await dup([ataCreate(UP, UP, MA.yesMint), buy(), ataCreate(UP, UP, MA.yesMint)], 2);
  });
  it("one relay-paid, one user-paid", async () => {
    await dup(
      [ataCreate(UP, UP, MA.yesMint), ataCreate(RELAY.publicKey, UP, MA.yesMint), buy()],
      1,
    );
  });
  it("two creates of different ATAs still pass", async () => {
    const r = check.checkStatic(
      userSigned(
        [
          ataCreate(RELAY.publicKey, UP, USDC_MINT),
          ataCreate(RELAY.publicKey, UP, MA.yesMint),
          buy(),
        ],
        EXTERNAL,
      ),
      await checkContext(),
    );
    assert.ok(!isRefusal(r), JSON.stringify(r));
  });
  it("through HTTP: refused, never simulated or sent", async () => {
    const t = await startTestRelay();
    try {
      const tx = userSigned(
        [
          ataCreate(RELAY.publicKey, UP, USDC_MINT),
          ataCreate(RELAY.publicKey, UP, USDC_MINT),
          buy(),
        ],
        EXTERNAL,
      );
      assertError(await t.submit(tx), 400, "not_allowed");
      assert.equal(t.chain.count("simulateTransaction"), 0);
      assert.equal(t.chain.sent.length, 0);
    } finally {
      await t.close();
    }
  });
});

// ================================================================ follow-up audit
describe("MEDIUM-N1: junk never uses a global-rate slot; one IP ≤ 25 % of the window", () => {
  /** Well-formed and user-signed, but with a foreign program appended (fails checkStatic). */
  function foreign(u: Keypair) {
    const t = new TransactionInstruction({
      programId: Keypair.generate().publicKey,
      keys: [{ pubkey: u.publicKey, isSigner: true, isWritable: false }],
      data: Buffer.from([1]),
    });
    return userSigned(
      [...flow.buy(u.publicKey, MA, POOL_A, "yes", 20_000_000n + BigInt(n++)), t],
      u,
    );
  }
  /** A valid buy on a stale blockhash (refused at step 8). */
  const stale = (u: Keypair) =>
    userSigned(flow.buy(u.publicKey, MA, POOL_A, "yes", 20_000_000n + BigInt(n++)), u, {
      blockhash: OTHER_BLOCKHASH,
    });

  it(
    "4 IPs send junk at their full per-IP rate (30 each); an honest submit from a 5th IP is still served",
    { timeout: 180_000 },
    async () => {
      const t = await startTestRelay({ settings: { globalSubmitsPer10s: 20 } });
      try {
        for (let k = 0; k < 4; k++)
          for (let i = 0; i < 30; i++) {
            const u = Keypair.generate();
            // 25 foreign-program + 5 stale-blockhash per IP (each stale one waits 1 s, ruling 22)
            const r = await t.submit(i % 6 === 5 ? stale(u) : foreign(u), `198.51.101.${k + 1}`);
            assert.equal(r.status, 400, `junk #${i} from IP ${k + 1}: ${r.text}`);
            assert.ok(
              ["not_allowed", "blockhash_expired"].includes(r.body.error as string),
              r.text,
            );
          }
        const ok = await t.submit(buyNoAta(t, Keypair.generate()), "198.51.101.5");
        assert.equal(ok.status, 200, ok.text);
      } finally {
        await t.close();
      }
    },
  );

  it("one IP gets at most 5 of 20 slots per 10 s: its 6th → 429 too_many_requests; other IPs still pass", async () => {
    const t = await startTestRelay({ settings: { globalSubmitsPer10s: 20 } });
    try {
      for (let i = 0; i < 5; i++) {
        const r = await t.submit(buyNoAta(t, Keypair.generate()), "198.51.102.1");
        assert.equal(r.status, 200, `#${i + 1}: ${r.text}`);
      }
      assertError(
        await t.submit(buyNoAta(t, Keypair.generate()), "198.51.102.1"),
        429,
        "too_many_requests",
      );
      for (let k = 2; k <= 4; k++)
        assert.equal(
          (await t.submit(buyNoAta(t, Keypair.generate()), `198.51.102.${k}`)).status,
          200,
        );
      t.clock.advanceSeconds(10);
      assert.equal((await t.submit(buyNoAta(t, Keypair.generate()), "198.51.102.1")).status, 200);
    } finally {
      await t.close();
    }
  });
});

describe("LOW-N1: BlockhashNotFound refusals count as refusals; duplicates get the same answer", () => {
  it("BlockhashNotFound at simulation counts toward the per-IP refused limit (2)", async () => {
    const t = await startTestRelay({ settings: { ipRefusedPerDay: 2 } });
    try {
      t.chain.sim = { kind: "err", err: "BlockhashNotFound" };
      for (let i = 0; i < 2; i++)
        assertError(
          await t.submit(buyNoAta(t, Keypair.generate()), "198.51.103.1"),
          400,
          "blockhash_expired",
        );
      t.chain.sim = { kind: "ok" };
      assertError(
        await t.submit(buyNoAta(t, Keypair.generate()), "198.51.103.1"),
        429,
        "refused_limit",
      );
      assert.equal((await t.submit(buyNoAta(t, Keypair.generate()), "198.51.103.2")).status, 200);
    } finally {
      await t.close();
    }
  });

  it("BlockhashNotFound at preflight counts toward the per-IP refused limit (2)", async () => {
    const t = await startTestRelay({ settings: { ipRefusedPerDay: 2 } });
    try {
      t.chain.send = "preflight_blockhash";
      for (let i = 0; i < 2; i++)
        assertError(
          await t.submit(buyNoAta(t, Keypair.generate()), "198.51.103.3"),
          400,
          "blockhash_expired",
        );
      t.chain.send = "ok";
      assertError(
        await t.submit(buyNoAta(t, Keypair.generate()), "198.51.103.3"),
        429,
        "refused_limit",
      );
    } finally {
      await t.close();
    }
  });

  it("the same bytes after a preflight BlockhashNotFound → the same 400 blockhash_expired (not 503), no second send", async () => {
    const t = await startTestRelay();
    try {
      const tx = buyNoAta(t, Keypair.generate());
      t.chain.send = "preflight_blockhash";
      assertError(await t.submit(tx), 400, "blockhash_expired");
      assertError(await t.submit(tx), 400, "blockhash_expired");
      assert.equal(t.chain.count("sendTransaction"), 1);
    } finally {
      await t.close();
    }
  });
});

// ================================================================ 22
describe("ruling 22: blockhash lag and BlockhashNotFound", () => {
  it("isBlockhashValid false, then true 1 s later → accepted (2 checks, ≥ ~1 s apart)", async () => {
    const t = await startTestRelay();
    try {
      t.chain.blockhashAnswers = [false];
      const t0 = Date.now();
      const r = await t.submit(buyNoAta(t, Keypair.generate()));
      assert.equal(r.status, 200, r.text);
      assert.equal(t.chain.count("isBlockhashValid"), 2);
      assert.ok(Date.now() - t0 >= 900, `waited ${Date.now() - t0} ms`);
    } finally {
      await t.close();
    }
  });
  it("false twice → 400 blockhash_expired after exactly 2 checks", async () => {
    const t = await startTestRelay();
    try {
      t.chain.blockhashAnswers = [false, false];
      assertError(await t.submit(buyNoAta(t, Keypair.generate())), 400, "blockhash_expired");
      assert.equal(t.chain.count("isBlockhashValid"), 2);
      assert.equal(t.chain.sent.length, 0);
    } finally {
      await t.close();
    }
  });
  it("BlockhashNotFound from simulation → 400 blockhash_expired (not simulation_failed)", async () => {
    const t = await startTestRelay();
    try {
      t.chain.sim = { kind: "err", err: "BlockhashNotFound" };
      assertError(await t.submit(buyNoAta(t, Keypair.generate())), 400, "blockhash_expired");
      assert.equal(t.chain.sent.length, 0);
    } finally {
      await t.close();
    }
  });
  it("BlockhashNotFound at preflight → 400 blockhash_expired (not 422)", async () => {
    const t = await startTestRelay();
    try {
      t.chain.send = "preflight_blockhash";
      assertError(await t.submit(buyNoAta(t, Keypair.generate())), 400, "blockhash_expired");
    } finally {
      await t.close();
    }
  });
});

// ================================================================ 23
describe("ruling 23: re-simulate once when only the lamport bound fails", () => {
  it("bound fails once, then holds → accepted after exactly 2 simulations", async () => {
    const t = await startTestRelay();
    try {
      t.chain.simQueue = [{ kind: "ok", extraDrain: 1 }];
      const r = await t.submit(buyNoAta(t, Keypair.generate()));
      assert.equal(r.status, 200, r.text);
      assert.equal(t.chain.count("simulateTransaction"), 2);
      assert.equal(t.chain.sent.length, 1);
    } finally {
      await t.close();
    }
  });
  it("bound fails twice → 400 simulation_failed after exactly 2 simulations", async () => {
    const t = await startTestRelay();
    try {
      t.chain.sim = { kind: "ok", extraDrain: 1 };
      assertError(await t.submit(buyNoAta(t, Keypair.generate())), 400, "simulation_failed");
      assert.equal(t.chain.count("simulateTransaction"), 2);
      assert.equal(t.chain.sent.length, 0);
    } finally {
      await t.close();
    }
  });
  it("a program error is not re-simulated (1 simulation)", async () => {
    const t = await startTestRelay();
    try {
      t.chain.sim = { kind: "err", err: slippage };
      assertError(await t.submit(buyNoAta(t, Keypair.generate())), 400, "simulation_failed");
      assert.equal(t.chain.count("simulateTransaction"), 1);
    } finally {
      await t.close();
    }
  });
  it("units above the CU limit are not re-simulated (1 simulation)", async () => {
    const t = await startTestRelay();
    try {
      t.chain.sim = { kind: "ok", units: 10_000_000 };
      assertError(await t.submit(buyNoAta(t, Keypair.generate())), 400, "simulation_failed");
      assert.equal(t.chain.count("simulateTransaction"), 1);
    } finally {
      await t.close();
    }
  });
});

// ================================================================ 24
describe("ruling 24: sweeper batching and no overlap", () => {
  function insertPending(t: TestRelay, count: number, lvbh: number): void {
    const db = new DatabaseSync(t.dbPath);
    try {
      const st = db.prepare(
        "INSERT INTO txs (created_at, wallet, ip, status, signature, last_valid_block_height, ix_names, ata_creates, max_cost_lamports) VALUES (?, ?, '203.0.113.10', 'pending', ?, ?, 'buy', 0, 10000)",
      );
      for (let i = 0; i < count; i++)
        st.run(
          Math.floor(t.clock.now() / 1000),
          Keypair.generate().publicKey.toBase58(),
          bs58.encode(Keypair.generate().secretKey),
          lvbh,
        );
    } finally {
      db.close();
    }
  }

  it("300 pending rows: one getBlockHeight per sweep, getSignatureStatuses in batches of ≤ 256", async () => {
    const t = await startTestRelay();
    try {
      insertPending(t, 300, 100_000);
      const before = t.chain.stub.calls.length;
      await t.server.sweep();
      const calls = t.chain.stub.calls.slice(before);
      assert.equal(calls.filter((c) => c.method === "getBlockHeight").length, 1);
      const batches = calls.filter((c) => c.method === "getSignatureStatuses");
      assert.ok(batches.length >= 2, `batches: ${batches.length}`);
      for (const b of batches) assert.ok((b.params[0] as string[]).length <= 256);
      const asked = new Set(batches.flatMap((b) => b.params[0] as string[]));
      assert.equal(asked.size, 300);
    } finally {
      await t.close();
    }
  });

  it("two sweeps started together never overlap (one getSignatureStatuses in flight at a time)", async () => {
    const t = await startTestRelay();
    try {
      insertPending(t, 1, 100_000);
      t.chain.delayMs.set("getSignatureStatuses", 300);
      await Promise.all([t.server.sweep(), t.server.sweep(), t.server.sweep()]);
      assert.equal(t.chain.maxInFlight.get("getSignatureStatuses") ?? 0, 1);
    } finally {
      await t.close();
    }
  });
});

// ================================================================ 25
describe("ruling 25: drift tests", () => {
  interface Vector {
    fn: string;
    args: string[];
    result: Record<string, string> | null;
  }
  const VECTORS = JSON.parse(
    readFileSync(`${REPO_ROOT}/app/test/fixtures/amm-vectors.json`, "utf8"),
  ) as Vector[];
  const FNS: Record<string, string> = {
    quote_buy: "quoteBuy",
    quote_sell: "quoteSell",
    split_fee: "splitFee",
    quote_buy_split: "quoteBuySplit",
    quote_sell_split: "quoteSellSplit",
    quote_add_liquidity: "quoteAddLiquidity",
    quote_remove_liquidity: "quoteRemoveLiquidity",
  };
  for (const [fn, name] of Object.entries(FNS)) {
    it(`relay/src/amm.ts ${name} ≡ math.rs ${fn} on every golden vector`, () => {
      const f = (amm as unknown as Record<string, (...a: bigint[]) => unknown>)[name];
      assert.equal(typeof f, "function", `amm.ts must export ${name}`);
      let k = 0;
      for (const [i, v] of VECTORS.entries()) {
        if (v.fn !== fn) continue;
        const out = f!(...v.args.map(BigInt));
        let got: Record<string, string> | null = null;
        if (out !== null) {
          const keys = v.result ? Object.keys(v.result) : [];
          got = Array.isArray(out)
            ? { lp_fee: String(out[0]), protocol_fee: String(out[1]) }
            : Object.fromEntries(keys.map((x) => [x, String((out as Record<string, bigint>)[x])]));
        }
        assert.deepEqual(got, v.result, `#${i} ${fn}(${v.args.join(", ")})`);
        k++;
      }
      assert.ok(k > 0);
    });
  }

  it("relay clientIp behaves exactly as faucet clientIp (both /48 since main 04cd58e)", () => {
    // Behaviour, not text (design decision): every peer × X-Forwarded-For × trust combination.
    const peers = [
      "127.0.0.1",
      "::1",
      "::ffff:127.0.0.1",
      "198.51.100.7",
      "10.0.0.1",
      "::ffff:198.51.100.9",
      "2001:db8:1:2::5",
      "2001:db8:1:2ff:abcd::5",
    ];
    const xffs: (string | undefined)[] = [
      undefined,
      "",
      "203.0.113.5",
      " 203.0.113.5 ",
      "203.0.113.5, 198.51.100.1",
      "198.51.100.1,203.0.113.5",
      "::ffff:203.0.113.77",
      "2001:db8:aa:bb::1",
      "2001:db8:aa:bbff::1, 203.0.113.9",
      "203.0.113.9, 2001:db8:aa:bbff::1",
      "2001:0db8:0000:0042:0000:8a2e:0370:7334",
      "2001:db8::1",
      "fe80::1%eth0",
      "[2001:db8::1]",
      "garbage",
      "1.2.3.4, garbage",
      ",,",
      "999.1.1.1",
      "2001:db8:::1",
    ];
    /** An IPv6 key in the shared format "h0:h1:h2::/48". */
    const isV6Key = (k: string) => /^[0-9a-f]{1,4}:[0-9a-f]{1,4}:[0-9a-f]{1,4}::\/48$/.test(k);
    let v6 = 0;
    let cases = 0;
    for (const peer of peers)
      for (const xff of xffs)
        for (const trust of [false, true]) {
          const f = faucetIp.clientIp(peer, xff, trust);
          const r = ip.clientIp(peer, xff, trust);
          assert.equal(r, f, `peer ${peer}, xff ${JSON.stringify(xff)}, trust ${trust}`);
          if (isV6Key(r)) v6++;
          cases++;
        }
    assert.ok(v6 > 10, `precondition: the corpus yields IPv6 keys (${v6} of ${cases})`);
  });
});

// ================================================================ 26
describe("ruling 26: an HTTP 500 from the RPC before signing → 503 rpc_unavailable", () => {
  const steps: [string, string[]][] = [
    ["market/Config read", ["getMultipleAccounts", "getAccountInfo"]],
    ["blockhash check", ["isBlockhashValid"]],
    ["balance", ["getBalance", "getAccountInfo"]],
    ["fee lookup", ["getFeeForMessage"]],
    ["simulation", ["simulateTransaction"]],
  ];
  for (const [label, methods] of steps) {
    it(label, async () => {
      const t = await startTestRelay();
      try {
        for (const m of methods) t.chain.fail.set(m, "http");
        assertError(await t.submit(buyWithAta(Keypair.generate())), 503, "rpc_unavailable");
        assert.equal(t.chain.sent.length, 0);
        assert.equal(counted(t), 0);
      } finally {
        await t.close();
      }
    });
  }
});

// ================================================================ 27
describe("ruling 27: persistence", () => {
  it("a SQLite error other than UNIQUE (database locked) is not answered as a duplicate; the tx can be retried", async () => {
    const t = await startTestRelay();
    const lock = new DatabaseSync(t.dbPath);
    try {
      const tx = buyNoAta(t, Keypair.generate());
      lock.exec("BEGIN EXCLUSIVE");
      const r = await t.submit(tx);
      lock.exec("ROLLBACK");
      assert.ok(r.status >= 500, `expected a server error, got ${r.status} ${r.text}`);
      assert.equal(t.chain.sent.length, 0);
      const again = await t.submit(tx);
      assert.equal(again.status, 200, again.text);
      assert.equal(t.chain.sent.length, 1);
    } finally {
      lock.close();
      await t.close();
    }
  });

  it("an exception after reserving sets the row failed and clears the duplicate entry (same bytes then go through)", async () => {
    const t = await startTestRelay();
    try {
      const tx = buyNoAta(t, Keypair.generate());
      t.chain.sim = { kind: "malformed" };
      const r = await t.submit(tx);
      assert.ok(r.status >= 500, r.text);
      assert.ok(
        t.rows().every((x) => !COUNTED.includes(x.status)),
        JSON.stringify(t.rows()),
      );
      t.chain.sim = { kind: "ok" };
      const again = await t.submit(tx);
      assert.equal(again.status, 200, again.text);
      assert.equal(t.chain.sent.length, 1);
      assert.equal(counted(t), 1);
    } finally {
      await t.close();
    }
  });

  it("a simulation result without the fee-payer account → 503 rpc_unavailable, nothing sent", async () => {
    const t = await startTestRelay();
    try {
      t.chain.sim = { kind: "no_account" };
      assertError(await t.submit(buyNoAta(t, Keypair.generate())), 503, "rpc_unavailable");
      assert.equal(t.chain.sent.length, 0);
      assert.equal(counted(t), 0);
    } finally {
      await t.close();
    }
  });

  it("a second server on the same DB answers a duplicate with the first result, without sending", async () => {
    const a = await startTestRelay();
    try {
      const tx = buyNoAta(a, Keypair.generate());
      const first = await a.submit(tx);
      assert.equal(first.status, 200, first.text);
      const b = await startTestRelay({ chain: a.chain, dbPath: a.dbPath, clock: a.clock });
      try {
        const dup = await b.submit(tx);
        assert.equal(dup.status, 200, dup.text);
        assert.equal(dup.body.signature, first.body.signature);
        assert.equal(dup.body.status, "pending");
        assert.equal(a.chain.sent.length, 1);
      } finally {
        await b.server.close();
      }
    } finally {
      await a.close();
    }
  });
});
