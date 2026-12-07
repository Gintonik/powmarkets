// docs/oracle.md §18.8a: the set-opening-price admin tool (one admin trade right after seeding to move
// the opening price outside 30–70 %). runSetOpeningPrice with an injected fake chain (FakeChain now
// applies `buy` with the program's quote_buy_split): untouched-pool check against the record's seed,
// side choice, the minimal amount_in from the program's integer math (test oracle in
// helpers/opening-price.ts, a port of programs/pow_markets/src/math.rs checked here against the Rust
// vectors), min_out = the computed output, funds/status/window refusals, dry run, typed yes, the
// record append and the exit-1 read-back. Expected values never come from the tool.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AdminIo } from "../../../src/admin/shared.ts";
import type { MarketAccount } from "../../../../services/common/src/types.ts";
import { ataOf, pdas } from "../../../../services/common/test/helpers/program.ts";
import { quoteBuySplit } from "../../../../services/relay/test/helpers/ref-amm.ts";
import {
  FakeChain,
  IDL_PATH,
  PROGRAM_ID,
  chainConfig,
  makeMarket,
  makeRoles,
  readJson,
  refusedLine,
  runTool,
  writeAdminConfig,
  type RunResult,
} from "../../helpers/admin.ts";
import {
  buy,
  inBand,
  closestAmount,
  seeded,
  sideFor,
  yesBps,
  type Pool,
} from "../../helpers/opening-price.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";

// The tool module is loaded at call time, so the oracle tests run even before it exists.
const tool = async (): Promise<(io: AdminIo) => Promise<number>> =>
  (
    (await import("../../../src/admin/set-opening-price.ts")) as {
      runSetOpeningPrice: (io: AdminIo) => Promise<number>;
    }
  ).runSetOpeningPrice;

const roles = makeRoles("admin-opening-keys");
const ADMIN = roles.admin.keypair.publicKey;
const ID = 123n;
const ADDR = pdas.market(ID)[0];
const FEE = 200n;
const SHARE = 2_500n;
const WS = BigInt(Date.UTC(2026, 11, 10, 17) / 1000);
const WE = WS + 3n * 86_400n;
const NOW = WS - 86_400n;
const ALYESKA = { seed: 500_000_000n, bps: 3_000n, pct: 15n };
const POOL_TRADED = "refused: the pool has trades already";

const pool = (seed: bigint, bps: bigint): Pool => {
  const s = seeded(seed, bps);
  return { y: s.y, n: s.n, feeBps: FEE, shareBps: SHARE };
};
function seededMarket(seed: bigint, bps: bigint, over: Partial<MarketAccount> = {}): MarketAccount {
  const s = seeded(seed, bps);
  return makeMarket({
    market_id: ID,
    resort: "Alyeska",
    source_id: 40,
    window_start: WS,
    window_end: WE,
    threshold_mm: 250,
    opening_p_bps: Number(bps),
    fee_bps: Number(FEE),
    protocol_fee_share_bps: Number(SHARE),
    status: "Trading",
    y: s.y,
    n: s.n,
    total_shares: s.lp,
    ...over,
  });
}
/** The create-market record (§18.6 shape) as left by a seeded run. */
function record(seed: bigint, bps: bigint): Record<string, unknown> {
  return {
    kind: "pow.create-market/1",
    cluster: "localnet",
    program_id: PROGRAM_ID.toBase58(),
    market: ADDR.toBase58(),
    market_id: String(ID),
    state: "seeded",
    inputs: {
      source_id: 40,
      backup_source_id: null,
      resort: "Alyeska",
      tz: "America/Anchorage",
      window_start_local: "2026-12-10 08:00",
      window_end_local: "2026-12-13 08:00",
      window_start: String(WS),
      window_end: String(WE),
      threshold_mm: 250,
      opening_p_bps: Number(bps),
      low_confidence: false,
      seed: String(seed),
    },
    config: { admin: ADMIN.toBase58(), dispute_window: "43200", dispute_bond: "5000000" },
    rules_version: "v4",
    rules_text: "pow.markets rules v4\n",
    rules_hash: "00".repeat(32),
    txs: { create_market: "FakeSigCreate", seed_liquidity: "FakeSigSeed" },
    written_at: "2026-12-01T12:00:00.000Z",
  };
}

interface Env {
  rec: string;
  recordPath: string;
  chain: FakeChain;
  usdcAta: string;
  argv: (extra?: string[], over?: Record<string, string>) => string[];
}
function env(
  o: {
    seed?: bigint;
    bps?: bigint;
    pct?: bigint;
    market?: MarketAccount;
    record?: Record<string, unknown> | null;
    usdc?: bigint | null;
    lamports?: bigint;
    now?: bigint;
  } = {},
): Env {
  const seed = o.seed ?? ALYESKA.seed;
  const bps = o.bps ?? ALYESKA.bps;
  const d = makeTmpDir("admin-opening-run");
  const cfg = writeAdminConfig(d, roles);
  const rec = join(d, "records");
  mkdirSync(join(rec, "markets"), { recursive: true });
  const recordPath = join(rec, "markets", `${ID}.json`);
  const r = o.record === undefined ? record(seed, bps) : o.record;
  if (r !== null) writeFileSync(recordPath, `${JSON.stringify(r, null, 2)}\n`);
  const c = new FakeChain(chainConfig(roles), o.now ?? NOW);
  c.putMarket(o.market ?? seededMarket(seed, bps), ADDR);
  const usdcAta = ataOf(ADMIN, roles.usdcMint).toBase58();
  if (o.usdc !== null) c.tokens.set(usdcAta, o.usdc ?? 1_000_000_000n);
  c.sol.set(ADMIN.toBase58(), o.lamports ?? 1_000_000_000n);
  const flags: Record<string, string> = {
    "--config": cfg,
    "--idl": IDL_PATH,
    "--records-dir": rec,
    "--admin-key": roles.admin.path,
    "--market": String(ID),
    "--yes-pct": String(o.pct ?? ALYESKA.pct),
  };
  return {
    rec,
    recordPath,
    chain: c,
    usdcAta,
    argv: (extra = [], over = {}) => [
      ...Object.entries({ ...flags, ...over }).flatMap(([k, v]) => [k, v]),
      ...extra,
    ],
  };
}
async function run(
  e: Env,
  extra: string[] = [],
  o: { answers?: (string | null)[]; over?: Record<string, string>; isTTY?: boolean } = {},
): Promise<RunResult> {
  return runTool(await tool(), e.argv(extra, o.over ?? {}), {
    chain: e.chain,
    answers: o.answers ?? [],
    isTTY: o.isTTY ?? true,
  });
}
/** Exit 2, one refused: line, nothing sent, the record untouched. */
function refusedRun(e: Env, r: RunResult, before: string | null, frag?: string): string {
  assert.equal(r.code, 2, r.all);
  const line = refusedLine(r);
  if (frag !== undefined) assert.ok(line.includes(frag), `"${frag}" not in: ${line}`);
  assert.equal(e.chain.sends.length, 0, "nothing sent");
  assert.equal(existsSync(e.recordPath) ? readFileSync(e.recordPath, "utf8") : null, before);
  return line;
}
const recordText = (e: Env) =>
  existsSync(e.recordPath) ? readFileSync(e.recordPath, "utf8") : null;
const big = (v: unknown) => BigInt(String(v));

// ---------------------------------------------------------------- the oracle itself

describe("test oracle: the program's integer math (§18.8a items 2 and 4)", () => {
  it("quote_buy_split reproduces the Rust golden vectors of math/tests.rs", () => {
    assert.deepEqual(quoteBuySplit(10_000_000n, 100_000_000n, 100_000_000n, 200n, 2_500n), {
      fee: 200_000n,
      lp_fee: 150_000n,
      protocol_fee: 50_000n,
      out: 18_726_512n,
      new_reserve_bought: 91_223_488n,
      new_reserve_other: 109_950_000n,
    });
    assert.deepEqual(quoteBuySplit(1000n, 4000n, 6000n, 200n, 2_500n), {
      fee: 20n,
      lp_fee: 15n,
      protocol_fee: 5n,
      out: 1542n,
      new_reserve_bought: 3453n,
      new_reserve_other: 6995n,
    });
    assert.deepEqual(quoteBuySplit(100n, 1000n, 1000n, 200n, 5_000n), {
      fee: 2n,
      lp_fee: 1n,
      protocol_fee: 1n,
      out: 187n,
      new_reserve_bought: 912n,
      new_reserve_other: 1099n,
    });
  });
  it("seed_reserves: Alyeska 500 powUSD at 3000 bps → y 500000000, n 214285714, LP 500000000", () => {
    assert.deepEqual(seeded(500_000_000n, 3_000n), {
      y: 500_000_000n,
      n: 214_285_714n,
      lp: 500_000_000n,
    });
    assert.deepEqual(seeded(100_000_000n, 7_000n), {
      y: 42_857_142n,
      n: 100_000_000n,
      lp: 100_000_000n,
    });
  });
  it("Alyeska (500 powUSD at 30 %, target 15 %): NO, amount_in 292017630, out 365333101, final 15.0000000483 %", () => {
    const m = closestAmount(pool(ALYESKA.seed, ALYESKA.bps), ALYESKA.pct);
    assert.equal(m.side, "no");
    assert.equal(m.amountIn, 292_017_630n);
    assert.equal(m.out, 365_333_101n);
    assert.equal(m.fee, 5_840_353n);
    assert.equal(m.y, 790_557_542n);
    assert.equal(m.n, 139_510_155n);
    assert.equal(yesBps(m.y, m.n), 1_500n);
    assert.ok(inBand(m.y, m.n, 15n));
  });
  it("Alyeska: 292017630 is closer to 15 % than its neighbours (…631 lands at 14.99 % but farther)", () => {
    // 100·n − 15·(y+n) for a = …629, …630, …631, …632: 60, 45, −55, −70 (same y+n to 1 part in 1e8).
    const p = pool(ALYESKA.seed, ALYESKA.bps);
    const gap = (a: bigint) => {
      const r = buy(p, "no", a)!;
      return 100n * r.n - 15n * (r.y + r.n);
    };
    assert.deepEqual([292_017_629n, 292_017_630n, 292_017_631n, 292_017_632n].map(gap), [
      60n,
      45n,
      -55n,
      -70n,
    ]);
  });
  it("closest: no amount within ±300 is closer, ties go to the smaller amount (6 pools)", () => {
    for (const [seed, bps, pct] of [
      [100_000_000n, 3_000n, 45n],
      [100_000_000n, 7_000n, 85n],
      [100_000_000n, 5_000n, 35n],
      [500_000_000n, 3_000n, 32n],
      [500_000_000n, 3_000n, 31n],
      [2_000_000_000n, 5_000n, 10n],
    ] as const) {
      const p = pool(seed, bps);
      const m = closestAmount(p, pct);
      const d = (a: bigint) => {
        const r = buy(p, m.side, a)!;
        const g = 100n * r.n - pct * (r.y + r.n);
        return { abs: g < 0n ? -g : g, den: r.y + r.n };
      };
      const best = d(m.amountIn);
      for (let a = m.amountIn - 300n; a <= m.amountIn + 300n; a++) {
        if (a === m.amountIn || a < 1n) continue;
        const x = d(a);
        const cmp = x.abs * best.den - best.abs * x.den;
        assert.ok(cmp > 0n || (cmp === 0n && a > m.amountIn), `${seed}/${bps}/${pct}: ${a}`);
      }
    }
  });
  it("side: lower target → NO, higher → YES, within ±1 pp → none", () => {
    const p = pool(500_000_000n, 3_000n);
    assert.equal(sideFor(p, 15n), "no");
    assert.equal(sideFor(p, 28n), "no");
    assert.equal(sideFor(p, 29n), null);
    assert.equal(sideFor(p, 30n), null);
    // n is floored by seed_reserves: 214285714 / 714285714 = 29.99999992 % < 30 %, so 31 % is a
    // hair outside the band and needs a (small) YES trade.
    assert.equal(sideFor(p, 31n), "yes");
    assert.equal(sideFor(p, 32n), "yes");
  });
});

// ---------------------------------------------------------------- the tool

describe("runSetOpeningPrice: the trade (§18.8a items 3, 4, 7)", () => {
  for (const [label, seed, bps, pct, side, amount] of [
    ["Alyeska: 500 powUSD at 30 % → 15 %", 500_000_000n, 3_000n, 15n, "no", 292_017_630n],
    ["100 powUSD at 30 % → 45 %", 100_000_000n, 3_000n, 45n, "yes", 16_688_935n],
    ["100 powUSD at 70 % → 85 %", 100_000_000n, 7_000n, 85n, "yes", 58_403_527n],
    ["100 powUSD at 50 % → 35 %", 100_000_000n, 5_000n, 35n, "no", 37_224_068n],
    ["500 powUSD at 30 % → 32 %", 500_000_000n, 3_000n, 32n, "yes", 10_427_853n],
    [
      "500 powUSD at 29.99999992 % → 31 % (a hair outside the band)",
      500_000_000n,
      3_000n,
      31n,
      "yes",
      5_197_948n,
    ],
    ["500 powUSD at 30 % → 1 %", 500_000_000n, 3_000n, 1n, "no", 3_305_564_027n],
    ["500 powUSD at 70 % → 99 %", 500_000_000n, 7_000n, 99n, "yes", 3_305_564_027n],
  ] as const) {
    it(`${label}: one buy(${side}, closest amount_in, min_out = exact output) after typed yes`, async () => {
      const m = closestAmount(pool(seed, bps), pct);
      assert.equal(m.side, side);
      assert.equal(m.amountIn, amount, "oracle vector");
      const e = env({ seed, bps, pct, usdc: 4_000_000_000n });
      const r = await run(e, [], { answers: ["yes"] });
      assert.equal(r.code, 0, r.all);
      assert.equal(r.prompts, 1);
      assert.equal(e.chain.sends.length, 1, "one transaction");
      const tx = e.chain.sends[0]!;
      assert.deepEqual(tx.names, ["buy"], "the only pow_markets instruction is buy");
      assert.deepEqual(tx.signers, [ADMIN.toBase58()], "the admin pays and signs");
      assert.equal(e.chain.buys.length, 1);
      const b = e.chain.buys[0]!;
      assert.equal(b.side, side);
      assert.equal(b.amountIn, m.amountIn, "amount_in lands closest to the target");
      assert.equal(b.minOut, m.out, "min_out is the exact computed output");
      assert.equal(b.out, m.out);
      assert.equal(b.user, ADMIN.toBase58());
      const after = e.chain.getMarket(ADDR);
      assert.ok(inBand(after.y, after.n, pct), "final price within ±1 pp");
      assert.equal(e.chain.tokens.get(e.usdcAta), 4_000_000_000n - m.amountIn);
    });
  }

  it("the record ends with opening_trade state landed {side, amount_in, shares_out, final_yes_bps, tx, at}; nothing else changes", async () => {
    const e = env();
    const before = readJson(e.recordPath);
    const r = await run(e, [], { answers: ["yes"] });
    assert.equal(r.code, 0, r.all);
    const after = readJson(e.recordPath);
    const { opening_trade: ot, ...rest } = after;
    assert.deepEqual(rest, before, "the create-market fields are kept as they were");
    const t = ot as Record<string, unknown>;
    assert.equal(typeof ot, "object", "opening_trade is an object");
    // Required on success; the pending-time keys (expected_out, last_valid_block_height) may stay.
    const required = ["amount_in", "at", "final_yes_bps", "shares_out", "side", "state", "tx"];
    const allowed = new Set([...required, "expected_out", "last_valid_block_height"]);
    for (const k of required) assert.ok(k in t, `opening_trade.${k} missing`);
    for (const k of Object.keys(t)) assert.ok(allowed.has(k), `unexpected opening_trade.${k}`);
    assert.equal(t["state"], "landed");
    const m = closestAmount(pool(ALYESKA.seed, ALYESKA.bps), ALYESKA.pct);
    if ("expected_out" in t) assert.equal(big(t["expected_out"]), m.out);
    assert.equal(String(t["side"]).toLowerCase(), "no");
    assert.equal(big(t["amount_in"]), m.amountIn);
    assert.equal(big(t["shares_out"]), m.out);
    const bpsNow = yesBps(m.y, m.n);
    const fb = big(t["final_yes_bps"]);
    assert.ok(fb >= bpsNow - 1n && fb <= bpsNow + 1n, `final_yes_bps ${fb} vs ${bpsNow}`);
    assert.equal(t["tx"], e.chain.sends[0]!.signature);
    assert.equal(typeof t["at"], "string");
    assert.ok(!Number.isNaN(Date.parse(t["at"] as string)));
  });

  it("before the send (onSigned) the record has a pending opening_trade {tx, side, amount_in, expected_out, last_valid_block_height}", async () => {
    const e = env();
    let atSend: Record<string, unknown> | null = null;
    e.chain.beforeSend = () => {
      atSend = readJson(e.recordPath);
    };
    const r = await run(e, [], { answers: ["yes"] });
    assert.equal(r.code, 0, r.all);
    const rec = atSend as Record<string, unknown> | null;
    assert.ok(rec, "record readable at send time");
    const t = rec["opening_trade"] as Record<string, unknown> | undefined;
    assert.ok(t, "opening_trade written before the send");
    const m = closestAmount(pool(ALYESKA.seed, ALYESKA.bps), ALYESKA.pct);
    assert.equal(t["state"], "pending");
    assert.equal(t["tx"], e.chain.sends[0]!.signature);
    assert.equal(String(t["side"]).toLowerCase(), "no");
    assert.equal(big(t["amount_in"]), m.amountIn);
    assert.equal(big(t["expected_out"]), m.out);
    assert.equal(big(t["last_valid_block_height"]), e.chain.lastValid);
    const rest = { ...rec };
    Reflect.deleteProperty(rest, "opening_trade");
    assert.deepEqual(rest, record(ALYESKA.seed, ALYESKA.bps), "other fields untouched");
  });
  it("a confirmation timeout leaves opening_trade pending with the signature; exit non-zero; nothing else sent", async () => {
    const e = env();
    e.chain.confirmFails = () => "lands-later";
    const r = await run(e, [], { answers: ["yes"] });
    assert.notEqual(r.code, 0, r.all);
    assert.equal(e.chain.sends.length, 1);
    const t = readJson(e.recordPath)["opening_trade"] as Record<string, unknown>;
    assert.equal(t["state"], "pending");
    assert.equal(t["tx"], e.chain.sends[0]!.signature);
    assert.equal(big(t["last_valid_block_height"]), e.chain.lastValid);
    assert.ok(!("final_yes_bps" in t), "no final price recorded for an unconfirmed trade");
  });
  it("a later run while the opening trade is pending is refused: an earlier opening trade is pending (transaction …)", async () => {
    const e = env();
    e.chain.confirmFails = () => "lands-later";
    assert.notEqual((await run(e, [], { answers: ["yes"] })).code, 0);
    const sig = e.chain.sends[0]!.signature;
    e.chain.confirmFails = null;
    const before = recordText(e);
    const again = await run(e, [], { answers: ["yes"] });
    assert.equal(again.code, 2, again.all);
    const line = refusedLine(again);
    assert.ok(
      line.includes(`an earlier opening trade is pending (transaction ${sig}`),
      `refusal should name the pending transaction: ${line}`,
    );
    assert.equal(e.chain.sends.length, 1, "no second trade");
    assert.equal(recordText(e), before, "record untouched");
  });
  it("a pending opening_trade in the record refuses even on an untouched pool (and in --dry-run)", async () => {
    const rec = {
      ...record(ALYESKA.seed, ALYESKA.bps),
      opening_trade: {
        tx: "FakeSigPending0001",
        side: "no",
        amount_in: "292017630",
        expected_out: "365333101",
        last_valid_block_height: "250",
        state: "pending",
      },
    };
    for (const extra of [[], ["--dry-run"]]) {
      const e = env({ record: rec });
      const before = recordText(e);
      const r = await run(e, extra, { answers: ["yes"], isTTY: extra.length === 0 });
      const line = refusedRun(e, r, before);
      assert.ok(
        line.includes("an earlier opening trade is pending (transaction FakeSigPending0001"),
        line,
      );
    }
  });

  it("a final price outside the band on read-back: loud warning, exit 1, nothing else sent", async () => {
    const e = env();
    const s = seeded(ALYESKA.seed, ALYESKA.bps);
    e.chain.afterSend = () => {
      Object.assign(e.chain.getMarket(ADDR), { y: s.y, n: s.n }); // e.g. someone traded it back
    };
    const r = await run(e, [], { answers: ["yes"] });
    assert.equal(r.code, 1, r.all);
    assert.equal(e.chain.sends.length, 1, "nothing else is sent");
    assert.ok(r.all.length > 0);
  });
  it("a final price just past the band edge (one unit) on read-back also exits 1", async () => {
    const e = env();
    e.chain.afterSend = () => {
      const m = e.chain.getMarket(ADDR);
      // Move to (pct+1)·(y+n) < 100·n: the band's upper edge plus a little.
      const y = 840_000_000n;
      const n = 160_000_001n; // 16.0000001 % > 16 %
      assert.ok(!inBand(y, n, 15n));
      Object.assign(m, { y, n });
    };
    const r = await run(e, [], { answers: ["yes"] });
    assert.equal(r.code, 1, r.all);
    assert.equal(e.chain.sends.length, 1);
  });
});

describe("runSetOpeningPrice: --dry-run and typed yes (§18.3, §18.8a items 6, 7)", () => {
  it("--dry-run prints the plan, sends nothing, never prompts, leaves the record as it was", async () => {
    const e = env();
    const before = recordText(e);
    const r = await run(e, ["--dry-run"], { isTTY: false });
    assert.equal(r.code, 0, r.all);
    assert.equal(e.chain.sends.length, 0);
    assert.equal(r.prompts, 0);
    assert.equal(recordText(e), before);
    assert.ok(!r.all.includes("refused:"), r.all);
    assert.match(r.all, /\bNO\b|\bno\b/i, "side printed");
    assert.match(r.all, /15\b/, "target printed");
    assert.match(r.all, /30\b/, "current price printed");
    assert.match(r.all, /292\.01763/, "amount_in in powUSD printed (292.017630)");
  });
  for (const answer of ["no", "y", "YES", "", null]) {
    it(`typed ${JSON.stringify(answer)} instead of yes: nothing sent, record unchanged, non-zero exit`, async () => {
      const e = env();
      const before = recordText(e);
      const r = await run(e, [], { answers: [answer] });
      assert.notEqual(r.code, 0, r.all);
      assert.equal(r.prompts, 1);
      assert.equal(e.chain.sends.length, 0);
      assert.equal(recordText(e), before);
    });
  }
  it("no terminal and no --yes: exit 2, nothing sent", async () => {
    const e = env();
    const r = await run(e, [], { isTTY: false });
    assert.equal(r.code, 2, r.all);
    refusedLine(r);
    assert.equal(e.chain.sends.length, 0);
  });
});

describe("runSetOpeningPrice refusals (§18.8a items 1, 2, 3, 5)", () => {
  // Item 2: the pool must be exactly as seed_liquidity left it.
  const s = seeded(ALYESKA.seed, ALYESKA.bps);
  for (const [label, over] of [
    ["y one more", { y: s.y + 1n }],
    ["y one less", { y: s.y - 1n }],
    ["n one more", { n: s.n + 1n }],
    ["n one less", { n: s.n - 1n }],
    ["LP supply one more", { total_shares: s.lp + 1n }],
    ["LP supply one less", { total_shares: s.lp - 1n }],
  ] as const) {
    it(`untouched pool: ${label} → "${POOL_TRADED}"`, async () => {
      const e = env({ market: seededMarket(ALYESKA.seed, ALYESKA.bps, over) });
      const before = recordText(e);
      refusedRun(e, await run(e), before, POOL_TRADED);
    });
  }
  it("untouched pool: a pool after the tool's own trade (second run) is refused", async () => {
    const p = pool(ALYESKA.seed, ALYESKA.bps);
    const m = closestAmount(p, ALYESKA.pct);
    const e = env({ market: seededMarket(ALYESKA.seed, ALYESKA.bps, { y: m.y, n: m.n }) });
    refusedRun(e, await run(e), recordText(e), POOL_TRADED);
  });
  it("untouched pool: the record's inputs.seed differs from the seeded pool → refused", async () => {
    const rec = record(ALYESKA.seed + 1_000_000n, ALYESKA.bps);
    const e = env({ record: rec });
    refusedRun(e, await run(e), recordText(e), POOL_TRADED);
  });
  it("untouched pool: the record's opening_p_bps differs from the seeded pool → refused", async () => {
    const e = env({ record: record(ALYESKA.seed, 3_100n) });
    refusedRun(e, await run(e), recordText(e), POOL_TRADED);
  });
  it("a missing market record is refused (the seed cannot be checked)", async () => {
    const e = env({ record: null });
    refusedRun(e, await run(e), null);
  });

  // Item 3: already within ±1 pp.
  for (const pct of [29n, 30n]) {
    it(`--yes-pct ${pct} on a 30 % pool (within ±1 pp) is refused`, async () => {
      const e = env({ pct });
      refusedRun(e, await run(e), recordText(e));
    });
  }
  for (const v of ["0", "100", "-5", "15.5", "abc", ""]) {
    it(`--yes-pct ${JSON.stringify(v)} (outside 1..99 or not an integer) is refused`, async () => {
      const e = env();
      const r = await run(e, [], { over: { "--yes-pct": v } });
      refusedRun(e, r, recordText(e));
    });
  }

  // Item 5: funds.
  const need = 292_017_630n;
  it("admin powUSD one unit short of amount_in → refused …mint first", async () => {
    const e = env({ usdc: need - 1n });
    refusedRun(e, await run(e), recordText(e), "mint first");
  });
  it("admin powUSD exactly amount_in is enough", async () => {
    const e = env({ usdc: need });
    const r = await run(e, [], { answers: ["yes"] });
    assert.equal(r.code, 0, r.all);
    assert.equal(e.chain.buys[0]!.amountIn, need);
  });
  it("no admin powUSD account at all → refused", async () => {
    const e = env({ usdc: null });
    refusedRun(e, await run(e), recordText(e));
  });
  it("admin SOL below 0.01 (9_999_999 lamports) → refused; exactly 0.01 SOL is enough", async () => {
    const e = env({ lamports: 9_999_999n });
    refusedRun(e, await run(e), recordText(e));
    const ok = env({ lamports: 10_000_000n });
    const r = await run(ok, [], { answers: ["yes"] });
    assert.equal(r.code, 0, r.all);
  });

  // Item 1: status and clock.
  for (const status of ["Created", "Proposed", "Disputed", "Finalized"] as const) {
    it(`status ${status} (not Trading) is refused`, async () => {
      const e = env({
        market: seededMarket(ALYESKA.seed, ALYESKA.bps, {
          status,
        }),
      });
      refusedRun(e, await run(e), recordText(e));
    });
  }
  it("now == window_end is refused; now == window_end − 1 is not", async () => {
    const e = env({ now: WE });
    refusedRun(e, await run(e), recordText(e));
    const ok = env({ now: WE - 1n });
    const r = await run(ok, ["--dry-run"], { isTTY: false });
    assert.equal(r.code, 0, r.all);
  });
  it("now after window_end is refused", async () => {
    const e = env({ now: WE + 3_600n });
    refusedRun(e, await run(e), recordText(e));
  });
  it("an unknown market id is refused", async () => {
    const e = env();
    refusedRun(e, await run(e, [], { over: { "--market": "124" } }), recordText(e));
  });
  it("--admin-key is required: without it the tool refuses (no default key)", async () => {
    const e = env();
    const argv = e
      .argv()
      .filter((a, i, all) => a !== "--admin-key" && all[i - 1] !== "--admin-key");
    assert.ok(!argv.includes("--admin-key"));
    const r = await runTool(await tool(), argv, { chain: e.chain, answers: [] });
    refusedRun(e, r, recordText(e));
  });
  it("--admin-key not equal to config.admin is refused", async () => {
    const e = env();
    const r = await run(e, [], { over: { "--admin-key": roles.stranger.path } });
    refusedRun(e, r, recordText(e));
  });
});
