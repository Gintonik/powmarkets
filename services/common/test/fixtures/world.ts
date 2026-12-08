// World builder: a Config, its fee vault, a test USDC mint and any number of markets in any
// status, all consistent with what the program checks (docs/services.md §7(b) table):
// - Config: IDL discriminator + Borsh, padded to 8 + INIT_SPACE, rent-exempt, canonical bumps,
//   next_market_id > every preloaded id.
// - Market: market_id = seed, all seven creation bumps canonical, bond_escrow_bump canonical when
//   Disputed, dispute_deadline = proposed_at + dispute_window, report fields per §5.2.
// - Mints/vault/pools/lp_locked: SPEC §8 invariants 1, 2, 9 (vault = YES supply = NO supply,
//   pool_yes = y, pool_no = n, LP supply = total_shares, lp_locked = MIN_LIQUIDITY), so a holder
//   can redeem / merge / remove liquidity after the keeper acts.
// - USDC supply = sum of every USDC balance written.
import { Keypair, PublicKey } from "@solana/web3.js";
import { MIN_LIQUIDITY, PROGRAM_ID, LAMPORTS_PER_SOL } from "../helpers/env.ts";
import { ataOf, pdas, seedReserves, sha256 } from "../helpers/program.ts";
import {
  encodeConfig,
  encodeMarket,
  mintAccount,
  programAccount,
  systemAccount,
  tokenAccount,
  type AccountFixture,
  type MarketFields,
  type OutcomeName,
  type Status,
} from "./builder.ts";

export interface WorldOptions {
  t0: bigint;
  admin?: PublicKey;
  /** Mint authority of the test USDC mint (the "test faucet key"). */
  usdcMintAuthority: PublicKey;
  usdcMint?: PublicKey;
  oracleSigners: PublicKey[];
  threshold?: number;
  disputeWindow?: bigint;
  disputeBond?: bigint;
  feeBps?: number;
  protocolFeeShareBps?: number;
  paused?: boolean;
}

export interface MarketSpec {
  status: Status;
  windowStart: bigint;
  windowEnd: bigint;
  resort?: string;
  thresholdMm?: number;
  sourceId?: number;
  rulesHash?: Uint8Array;
  openingPBps?: number;
  /** Seed size for markets past Created (default 100 USDC). */
  seedAmount?: bigint;
  /** Complete sets the holder minted on top of the seed (default 10 USDC). */
  extraSets?: bigint;
  /** Proposed / Disputed / Finalized-after-proposal: the report and the dispute deadline. */
  report?: {
    outcome: "Yes" | "No";
    valueMm: number;
    observedUntil: bigint;
    rawDataHash?: Uint8Array;
    nonce?: bigint;
  };
  disputeDeadline?: bigint;
  /**
   * Disputed: who and when; whether the disputer's ATA for the USDC mint exists. Only an overturning
   * admin_resolve pays into it; void_stale_dispute (v0.13) never touches it (bond → fee vault).
   */
  disputedAt?: bigint;
  disputer?: PublicKey;
  disputerAta?: "present" | "absent";
  /** Finalized only. */
  outcome?: OutcomeName;
  /**
   * Fault injection only: bond escrow balance other than dispute_bond (breaks SPEC §8 inv. 13 on
   * purpose, so void_stale_dispute fails in SPL Token with a non-program error).
   */
  bondEscrowAmount?: bigint;
}

export interface MarketHandle {
  id: bigint;
  address: PublicKey;
  yesMint: PublicKey;
  noMint: PublicKey;
  lpMint: PublicKey;
  vault: PublicKey;
  poolYes: PublicKey;
  poolNo: PublicKey;
  lpLocked: PublicKey;
  bondEscrow: PublicKey;
  holder: Keypair;
  holderUsdc: PublicKey;
  holderYes: PublicKey;
  holderNo: PublicKey;
  holderLp: PublicKey;
  disputer: PublicKey;
  disputerUsdc: PublicKey;
  /** Outstanding complete sets (vault balance = YES supply = NO supply). */
  sets: bigint;
  fields: MarketFields;
  spec: MarketSpec;
}

export class World {
  readonly t0: bigint;
  readonly admin: PublicKey;
  readonly usdcMint: PublicKey;
  readonly usdcMintAuthority: PublicKey;
  readonly oracleSigners: PublicKey[];
  readonly threshold: number;
  readonly disputeWindow: bigint;
  readonly disputeBond: bigint;
  readonly feeBps: number;
  readonly protocolFeeShareBps: number;
  readonly paused: boolean;
  readonly config: PublicKey;
  readonly feeVault: PublicKey;
  readonly markets: MarketHandle[] = [];
  private readonly extra: AccountFixture[] = [];
  private usdcSupply = 0n;

  constructor(o: WorldOptions) {
    this.t0 = o.t0;
    this.admin = o.admin ?? Keypair.generate().publicKey;
    this.usdcMint = o.usdcMint ?? Keypair.generate().publicKey;
    this.usdcMintAuthority = o.usdcMintAuthority;
    this.oracleSigners = o.oracleSigners;
    this.threshold = o.threshold ?? 2;
    this.disputeWindow = o.disputeWindow ?? 10n;
    this.disputeBond = o.disputeBond ?? 5_000_000n;
    this.feeBps = o.feeBps ?? 200;
    this.protocolFeeShareBps = o.protocolFeeShareBps ?? 2_500;
    this.paused = o.paused ?? false;
    this.config = pdas.config()[0];
    this.feeVault = pdas.feeVault()[0];
  }

  addSystemAccount(address: PublicKey, lamports: number): this {
    this.extra.push(systemAccount(address, lamports));
    return this;
  }

  addAccount(f: AccountFixture): this {
    this.extra.push(f);
    return this;
  }

  /** A USDC token account (any address); its balance is added to the mint supply. */
  addUsdcAccount(address: PublicKey, owner: PublicKey, amount: bigint): this {
    this.usdcSupply += amount;
    this.extra.push(tokenAccount(address, { mint: this.usdcMint, owner, amount }));
    return this;
  }

  addUsdcAta(owner: PublicKey, amount: bigint): PublicKey {
    const a = ataOf(owner, this.usdcMint);
    this.addUsdcAccount(a, owner, amount);
    return a;
  }

  addMarket(spec: MarketSpec): MarketHandle {
    const id = BigInt(this.markets.length);
    const [address, bump] = pdas.market(id);
    const [yesMint, yesBump] = pdas.yesMint(address);
    const [noMint, noBump] = pdas.noMint(address);
    const [lpMint, lpBump] = pdas.lpMint(address);
    const [vault, vaultBump] = pdas.vault(address);
    const [poolYes, poolYesBump] = pdas.poolYes(address);
    const [poolNo, poolNoBump] = pdas.poolNo(address);
    const [lpLocked] = pdas.lpLocked(address);
    const [bondEscrow, bondBump] = pdas.bond(address);
    const holder = Keypair.generate();
    const disputer = spec.disputer ?? Keypair.generate().publicKey;
    const openingPBps = spec.openingPBps ?? 6_000;
    const thresholdMm = spec.thresholdMm ?? 300;
    const sourceId = spec.sourceId ?? 7;
    const rulesHash = spec.rulesHash ?? sha256(`rules for market ${id}`);
    const seeded = spec.status !== "Created";
    const seedAmount = seeded ? (spec.seedAmount ?? 100_000_000n) : 0n;
    const extraSets = spec.extraSets ?? 10_000_000n;
    const { y, n } = seeded ? seedReserves(seedAmount, BigInt(openingPBps)) : { y: 0n, n: 0n };
    const sets = seedAmount + extraSets;
    const totalShares = seedAmount;

    if (spec.windowStart >= spec.windowEnd) throw new Error("fixture: window_start >= window_end");

    const hasReport =
      spec.status === "Proposed" ||
      spec.status === "Disputed" ||
      (spec.status === "Finalized" && spec.report !== undefined);
    let proposedAt = 0n;
    let disputeDeadline = 0n;
    if (hasReport) {
      if (spec.report === undefined || spec.disputeDeadline === undefined)
        throw new Error("fixture: Proposed/Disputed needs report and disputeDeadline");
      disputeDeadline = spec.disputeDeadline;
      proposedAt = disputeDeadline - this.disputeWindow;
      const r = spec.report;
      if (r.observedUntil > proposedAt) throw new Error("fixture: observed_until > proposed_at");
      if (r.outcome === "Yes" && !(r.valueMm >= thresholdMm && r.observedUntil > spec.windowStart))
        throw new Error("fixture: YES report violates SPEC §5.2");
      if (r.outcome === "No" && !(r.valueMm < thresholdMm && r.observedUntil >= spec.windowEnd))
        throw new Error("fixture: NO report violates SPEC §5.2");
    }
    let disputedAt = 0n;
    let disputerKey = PublicKey.default;
    let bondEscrowBump = 0;
    const disputed =
      spec.status === "Disputed" || (spec.status === "Finalized" && spec.disputedAt !== undefined);
    if (disputed) {
      if (spec.disputedAt === undefined) throw new Error("fixture: Disputed needs disputedAt");
      disputedAt = spec.disputedAt;
      if (!(disputedAt >= proposedAt && disputedAt < disputeDeadline))
        throw new Error("fixture: disputed_at outside [proposed_at, dispute_deadline)");
      disputerKey = disputer;
      bondEscrowBump = bondBump;
    }
    let outcome: OutcomeName | null = null;
    if (spec.status === "Finalized") outcome = spec.outcome ?? "Void";

    const fields: MarketFields = {
      marketId: id,
      resort: spec.resort ?? `Resort ${id}`,
      thresholdMm,
      windowStart: spec.windowStart,
      windowEnd: spec.windowEnd,
      sourceId,
      rulesHash,
      openingPBps,
      lowConfidence: false,
      feeBps: this.feeBps,
      protocolFeeShareBps: this.protocolFeeShareBps,
      disputeWindow: this.disputeWindow,
      disputeBond: this.disputeBond,
      status: spec.status,
      y,
      n,
      totalShares,
      outcome,
      reportOutcome: hasReport ? spec.report!.outcome : null,
      reportValueMm: hasReport ? spec.report!.valueMm : 0,
      reportObservedUntil: hasReport ? spec.report!.observedUntil : 0n,
      reportRawDataHash: hasReport
        ? (spec.report!.rawDataHash ?? sha256(`obs ${id}`))
        : new Uint8Array(32),
      lastReportNonce: hasReport ? (spec.report!.nonce ?? proposedAt) : 0n,
      proposedAt,
      disputeDeadline,
      disputer: disputerKey,
      disputedAt,
      bumps: {
        bump,
        yesMint: yesBump,
        noMint: noBump,
        lpMint: lpBump,
        vault: vaultBump,
        poolYes: poolYesBump,
        poolNo: poolNoBump,
        bondEscrow: bondEscrowBump,
      },
    };

    const holderUsdc = ataOf(holder.publicKey, this.usdcMint);
    const holderYes = ataOf(holder.publicKey, yesMint);
    const holderNo = ataOf(holder.publicKey, noMint);
    const holderLp = ataOf(holder.publicKey, lpMint);
    const disputerUsdc = ataOf(disputer, this.usdcMint);

    const h: MarketHandle = {
      id,
      address,
      yesMint,
      noMint,
      lpMint,
      vault,
      poolYes,
      poolNo,
      lpLocked,
      bondEscrow,
      holder,
      holderUsdc,
      holderYes,
      holderNo,
      holderLp,
      disputer,
      disputerUsdc,
      sets,
      fields,
      spec,
    };
    this.markets.push(h);

    // Token accounts of the market (balances satisfy SPEC §8 invariants 1, 2, 9).
    const m = address;
    this.extra.push(
      mintAccount(yesMint, { mintAuthority: m, supply: sets }),
      mintAccount(noMint, { mintAuthority: m, supply: sets }),
      mintAccount(lpMint, { mintAuthority: m, supply: totalShares }),
      tokenAccount(poolYes, { mint: yesMint, owner: m, amount: y }),
      tokenAccount(poolNo, { mint: noMint, owner: m, amount: n }),
    );
    this.addUsdcAccount(vault, m, sets);
    if (seeded)
      this.extra.push(tokenAccount(lpLocked, { mint: lpMint, owner: m, amount: MIN_LIQUIDITY }));
    if (disputed) {
      const inEscrow =
        spec.bondEscrowAmount ?? (spec.status === "Disputed" ? this.disputeBond : 0n);
      this.addUsdcAccount(bondEscrow, m, inEscrow);
    }
    if (spec.status === "Disputed" && (spec.disputerAta ?? "present") === "present") {
      this.addUsdcAccount(disputerUsdc, disputer, 0n);
    }

    // The holder owns every outcome token and LP share not held by the pool or lp_locked.
    this.extra.push(
      systemAccount(holder.publicKey, LAMPORTS_PER_SOL),
      tokenAccount(holderYes, { mint: yesMint, owner: holder.publicKey, amount: sets - y }),
      tokenAccount(holderNo, { mint: noMint, owner: holder.publicKey, amount: sets - n }),
    );
    if (seeded) {
      this.extra.push(
        tokenAccount(holderLp, {
          mint: lpMint,
          owner: holder.publicKey,
          amount: totalShares - MIN_LIQUIDITY,
        }),
      );
    }
    this.addUsdcAccount(holderUsdc, holder.publicKey, 0n);
    return h;
  }

  async build(): Promise<AccountFixture[]> {
    const [, configBump] = pdas.config();
    const [, feeVaultBump] = pdas.feeVault();
    const markets: AccountFixture[] = [];
    for (const h of this.markets) {
      markets.push(programAccount(h.address, await encodeMarket(h.fields)));
    }
    const config = programAccount(
      this.config,
      await encodeConfig({
        admin: this.admin,
        usdcMint: this.usdcMint,
        feeBps: this.feeBps,
        protocolFeeShareBps: this.protocolFeeShareBps,
        oracleSigners: this.oracleSigners,
        threshold: this.threshold,
        disputeWindow: this.disputeWindow,
        disputeBond: this.disputeBond,
        paused: this.paused,
        nextMarketId: BigInt(this.markets.length),
        bump: configBump,
        feeVaultBump,
      }),
    );
    const feeVault = tokenAccount(this.feeVault, {
      mint: this.usdcMint,
      owner: this.config,
      amount: 0n,
    });
    const mint = mintAccount(this.usdcMint, {
      mintAuthority: this.usdcMintAuthority,
      supply: this.usdcSupply,
      decimals: 6,
      freezeAuthority: null,
    });
    return [config, feeVault, mint, ...markets, ...this.extra];
  }

  get programId(): PublicKey {
    return PROGRAM_ID;
  }
}

/** The holder's accounts in the shape the test instruction builders take. */
export function holderAccounts(h: MarketHandle): {
  userYes: PublicKey;
  userNo: PublicKey;
  userUsdc: PublicKey;
  userLp: PublicKey;
} {
  return { userYes: h.holderYes, userNo: h.holderNo, userUsdc: h.holderUsdc, userLp: h.holderLp };
}
