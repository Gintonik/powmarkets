// Builder check (docs/services.md §7(b)): own validator without market preloads, program loaded
// with `--upgradeable-program … <test authority>` so init_config check 1 passes. The program's
// own instructions create the accounts live; the fixture builder (World) must produce the same
// bytes, owner and lamports for the same arguments, in every status the keeper scenarios use:
// Created (create_market), Trading (seed_liquidity), Proposed (propose_resolution) and Disputed
// (dispute). Uses no service code.
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { Keypair, PublicKey, type AccountInfo } from "@solana/web3.js";
import { createAssociatedTokenAccountIdempotentInstruction } from "@solana/spl-token";
import { LAMPORTS_PER_SOL, PROGRAM_ID } from "../helpers/env.ts";
import { seededKeypair } from "../helpers/keys.ts";
import { nowSeconds, startValidator, type TestValidator } from "../helpers/validator.ts";
import {
  ataOf,
  ixCreateMarket,
  ixDispute,
  ixInitConfig,
  ixProposeResolution,
  ixSeedLiquidity,
  pdas,
  refEd25519Ix,
  refReportBytes,
  sha256,
  signDetached,
  testCoder,
} from "../helpers/program.ts";
import { send } from "../helpers/misc.ts";
import {
  CONFIG_ACCOUNT_LEN,
  MARKET_ACCOUNT_LEN,
  mintAccount,
  systemAccount,
  tokenAccount,
  type AccountFixture,
} from "../fixtures/builder.ts";
import { World, type MarketSpec } from "../fixtures/world.ts";

function assertSameAccount(
  label: string,
  live: AccountInfo<Buffer> | null,
  f: AccountFixture | undefined,
): void {
  assert.ok(live, `${label}: live account missing`);
  assert.ok(f, `${label}: builder produced no account`);
  assert.equal(live.owner.toBase58(), f.owner.toBase58(), `${label}: owner`);
  assert.equal(live.data.length, f.data.length, `${label}: data length`);
  const diff: number[] = [];
  for (let i = 0; i < live.data.length; i++) if (live.data[i] !== f.data[i]) diff.push(i);
  assert.deepEqual(
    diff,
    [],
    `${label}: data differs at byte offsets ${diff.slice(0, 20).join(",")}`,
  );
  assert.equal(live.lamports, f.lamports, `${label}: lamports`);
  assert.equal(live.executable, false, `${label}: executable`);
}

describe("golden builder check against live init_config / create_market / seed / propose / dispute", () => {
  let v: TestValidator;
  const admin = Keypair.generate();
  const disputer = Keypair.generate();
  const usdcMint = Keypair.generate().publicKey;
  const oracle = [seededKeypair(11), seededKeypair(12), seededKeypair(13)];
  const adminUsdc = ataOf(admin.publicKey, usdcMint);
  const disputerUsdc = ataOf(disputer.publicKey, usdcMint);
  const ADMIN_USDC = 1_000_000_000n;
  const DISPUTER_USDC = 50_000_000n;
  const DISPUTE_WINDOW = 600n;
  const BOND = 5_000_000n;
  const SEED = 100_000_000n;
  let windowStart: bigint;
  let windowEnd: bigint;
  const [market] = pdas.market(0n);

  function world(): World {
    return new World({
      t0: 0n,
      admin: admin.publicKey,
      usdcMint,
      usdcMintAuthority: admin.publicKey,
      oracleSigners: oracle.map((k) => k.publicKey),
      threshold: 2,
      disputeWindow: DISPUTE_WINDOW,
      disputeBond: BOND,
      feeBps: 200,
      protocolFeeShareBps: 2_500,
      paused: false,
    });
  }

  async function built(spec: MarketSpec | null): Promise<Map<string, AccountFixture>> {
    const w = world();
    if (spec) w.addMarket(spec);
    const all = await w.build();
    return new Map(all.map((f) => [f.address.toBase58(), f]));
  }

  async function live(address: PublicKey): Promise<AccountInfo<Buffer> | null> {
    return v.connection.getAccountInfo(address, "confirmed");
  }

  before(async () => {
    const t0 = nowSeconds();
    windowStart = t0 - 3_600n;
    windowEnd = t0 + 86_400n;
    v = await startValidator({
      upgradeAuthority: admin.publicKey,
      t0,
      label: "golden",
      accounts: [
        systemAccount(admin.publicKey, 100 * LAMPORTS_PER_SOL),
        systemAccount(disputer.publicKey, LAMPORTS_PER_SOL),
        mintAccount(usdcMint, {
          mintAuthority: admin.publicKey,
          supply: ADMIN_USDC + DISPUTER_USDC,
          freezeAuthority: null,
        }),
        tokenAccount(adminUsdc, { mint: usdcMint, owner: admin.publicKey, amount: ADMIN_USDC }),
        tokenAccount(disputerUsdc, {
          mint: usdcMint,
          owner: disputer.publicKey,
          amount: DISPUTER_USDC,
        }),
      ],
    });
  });

  after(async () => {
    await v.stop();
  });

  it("Config and fee vault after init_config", async () => {
    await send(
      v.connection,
      [
        ixInitConfig(admin.publicKey, usdcMint, {
          feeBps: 200,
          protocolFeeShareBps: 2_500,
          oracleSigners: oracle.map((k) => k.publicKey),
          threshold: 2,
          disputeWindow: DISPUTE_WINDOW,
          disputeBond: BOND,
        }),
      ],
      [admin],
    );
    const b = await built(null);
    const cfg = await live(pdas.config()[0]);
    assert.equal(cfg?.data.length, CONFIG_ACCOUNT_LEN, "8 + Config::INIT_SPACE");
    assertSameAccount("config", cfg, b.get(pdas.config()[0].toBase58()));
    assertSameAccount(
      "fee_vault",
      await live(pdas.feeVault()[0]),
      b.get(pdas.feeVault()[0].toBase58()),
    );
  });

  const created = (): MarketSpec => ({
    status: "Created",
    windowStart,
    windowEnd,
    resort: "Golden Peak",
    thresholdMm: 300,
    sourceId: 7,
    rulesHash: sha256("rules for market 0"),
    openingPBps: 6_000,
    extraSets: 0n,
  });

  it("Market + mints + vault + pools after create_market (Created)", async () => {
    await send(
      v.connection,
      [
        ixCreateMarket(admin.publicKey, usdcMint, {
          marketId: 0n,
          resort: "Golden Peak",
          thresholdMm: 300,
          windowStart,
          windowEnd,
          sourceId: 7,
          rulesHash: sha256("rules for market 0"),
          openingPBps: 6_000,
          lowConfidence: false,
        }),
      ],
      [admin],
    );
    const b = await built(created());
    const mk = await live(market);
    assert.equal(mk?.data.length, MARKET_ACCOUNT_LEN, "8 + Market::INIT_SPACE");
    assertSameAccount("market (Created)", mk, b.get(market.toBase58()));
    for (const [label, [addr]] of [
      ["yes_mint", pdas.yesMint(market)],
      ["no_mint", pdas.noMint(market)],
      ["lp_mint", pdas.lpMint(market)],
      ["vault", pdas.vault(market)],
      ["pool_yes", pdas.poolYes(market)],
      ["pool_no", pdas.poolNo(market)],
    ] as const) {
      assertSameAccount(label, await live(addr), b.get(addr.toBase58()));
    }
    const cfg = testCoder.accounts.decode<{ next_market_id: { toString(): string } }>(
      "Config",
      (await live(pdas.config()[0]))!.data,
    );
    assert.equal(cfg.next_market_id.toString(), "1");
  });

  it("Market + pools + lp_locked + supplies after seed_liquidity (Trading)", async () => {
    const yes = ataOf(admin.publicKey, pdas.yesMint(market)[0]);
    const no = ataOf(admin.publicKey, pdas.noMint(market)[0]);
    const lp = ataOf(admin.publicKey, pdas.lpMint(market)[0]);
    await send(
      v.connection,
      [
        createAssociatedTokenAccountIdempotentInstruction(
          admin.publicKey,
          yes,
          admin.publicKey,
          pdas.yesMint(market)[0],
        ),
        createAssociatedTokenAccountIdempotentInstruction(
          admin.publicKey,
          no,
          admin.publicKey,
          pdas.noMint(market)[0],
        ),
        createAssociatedTokenAccountIdempotentInstruction(
          admin.publicKey,
          lp,
          admin.publicKey,
          pdas.lpMint(market)[0],
        ),
        ixSeedLiquidity(
          admin.publicKey,
          market,
          { adminUsdc, adminYes: yes, adminNo: no, adminLp: lp },
          SEED,
        ),
      ],
      [admin],
    );
    const b = await built({ ...created(), status: "Trading", seedAmount: SEED });
    assertSameAccount("market (Trading)", await live(market), b.get(market.toBase58()));
    for (const [label, [addr]] of [
      ["yes_mint", pdas.yesMint(market)],
      ["no_mint", pdas.noMint(market)],
      ["lp_mint", pdas.lpMint(market)],
      ["vault", pdas.vault(market)],
      ["pool_yes", pdas.poolYes(market)],
      ["pool_no", pdas.poolNo(market)],
      ["lp_locked", pdas.lpLocked(market)],
    ] as const) {
      assertSameAccount(label, await live(addr), b.get(addr.toBase58()));
    }
  });

  let report: { outcome: "Yes"; valueMm: number; observedUntil: bigint; nonce: bigint };
  let disputeDeadline: bigint;

  it("Market after propose_resolution with a 2-signature ed25519 instruction (Proposed)", async () => {
    const now = await v.chainNow();
    report = { outcome: "Yes", valueMm: 300, observedUntil: now - 5n, nonce: now };
    const bytes = refReportBytes({
      market,
      marketId: 0n,
      sourceId: 7,
      rulesHash: sha256("rules for market 0"),
      outcome: 0,
      valueMm: 300,
      observedUntil: report.observedUntil,
      rawDataHash: sha256("obs 0"),
      nonce: report.nonce,
    });
    const entries = [oracle[0]!, oracle[2]!].map((k) => ({
      publicKey: k.publicKey,
      signature: signDetached(bytes, k),
    }));
    await send(
      v.connection,
      [refEd25519Ix(entries, bytes), ixProposeResolution(admin.publicKey, market, bytes)],
      [admin],
    );
    const d = testCoder.accounts.decode<{
      dispute_deadline: { toString(): string };
      proposed_at: { toString(): string };
    }>("Market", (await live(market))!.data);
    disputeDeadline = BigInt(d.dispute_deadline.toString());
    assert.equal(disputeDeadline - BigInt(d.proposed_at.toString()), DISPUTE_WINDOW);
    const b = await built({
      ...created(),
      status: "Proposed",
      seedAmount: SEED,
      report,
      disputeDeadline,
    });
    assertSameAccount("market (Proposed)", await live(market), b.get(market.toBase58()));
  });

  it("Market + bond escrow after dispute (Disputed)", async () => {
    await send(
      v.connection,
      [ixDispute(disputer.publicKey, market, usdcMint, disputerUsdc)],
      [disputer],
    );
    const d = testCoder.accounts.decode<{ disputed_at: { toString(): string } }>(
      "Market",
      (await live(market))!.data,
    );
    const disputedAt = BigInt(d.disputed_at.toString());
    const b = await built({
      ...created(),
      status: "Disputed",
      seedAmount: SEED,
      report,
      disputeDeadline,
      disputedAt,
      disputer: disputer.publicKey,
      disputerAta: "absent",
    });
    assertSameAccount("market (Disputed)", await live(market), b.get(market.toBase58()));
    const [bond] = pdas.bond(market);
    assertSameAccount("bond_escrow", await live(bond), b.get(bond.toBase58()));
  });

  it("the program account is the upgradeable deployment at the program ID", async () => {
    const info = await live(PROGRAM_ID);
    assert.ok(info?.executable);
  });
});
