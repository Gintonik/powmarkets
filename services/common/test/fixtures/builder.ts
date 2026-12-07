// Fixture builder (docs/services.md §7(b)): writes `--account` JSON files for solana-test-validator
// that are consistent with what the program validates (layouts from
// programs/pow_markets/src/state.rs, read-only; seeds from SPEC §7). Encoding goes through the
// Anchor IDL coder (@anchor-lang/core), never through service code.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import anchor from "@anchor-lang/core";
import { PublicKey } from "@solana/web3.js";
import {
  ACCOUNT_SIZE,
  AccountLayout,
  AccountState,
  MINT_SIZE,
  MintLayout,
} from "@solana/spl-token";
import { PROGRAM_ID, SYSTEM_PROGRAM_ID, TOKEN_PROGRAM_ID } from "../helpers/env.ts";
import { testCoder } from "../helpers/program.ts";

/** `8 + Config::INIT_SPACE` and `8 + Market::INIT_SPACE` (checked by the golden builder test). */
export const CONFIG_ACCOUNT_LEN = 8 + 257;
export const MARKET_ACCOUNT_LEN = 8 + 267;
export const TOKEN_ACCOUNT_LEN = ACCOUNT_SIZE; // 165
export const MINT_ACCOUNT_LEN = MINT_SIZE; // 82

export interface AccountFixture {
  address: PublicKey;
  lamports: number;
  owner: PublicKey;
  data: Buffer;
  executable?: boolean;
}

/** Classic rent-exempt minimum: (128 + len) × 3480 × 2 (checked live by the harness test). */
export function rentExempt(len: number): number {
  return (128 + len) * 6960;
}

export function systemAccount(address: PublicKey, lamports: number): AccountFixture {
  return { address, lamports, owner: SYSTEM_PROGRAM_ID, data: Buffer.alloc(0) };
}

export interface MintParams {
  mintAuthority: PublicKey | null;
  supply: bigint;
  decimals?: number;
  freezeAuthority?: PublicKey | null;
}

export function mintAccount(address: PublicKey, p: MintParams): AccountFixture {
  const data = Buffer.alloc(MINT_SIZE);
  MintLayout.encode(
    {
      mintAuthorityOption: p.mintAuthority ? 1 : 0,
      mintAuthority: p.mintAuthority ?? PublicKey.default,
      supply: p.supply,
      decimals: p.decimals ?? 6,
      isInitialized: true,
      freezeAuthorityOption: p.freezeAuthority ? 1 : 0,
      freezeAuthority: p.freezeAuthority ?? PublicKey.default,
    },
    data,
  );
  return { address, lamports: rentExempt(MINT_SIZE), owner: TOKEN_PROGRAM_ID, data };
}

export interface TokenAccountParams {
  mint: PublicKey;
  owner: PublicKey;
  amount: bigint;
}

export function tokenAccount(address: PublicKey, p: TokenAccountParams): AccountFixture {
  const data = Buffer.alloc(ACCOUNT_SIZE);
  AccountLayout.encode(
    {
      mint: p.mint,
      owner: p.owner,
      amount: p.amount,
      delegateOption: 0,
      delegate: PublicKey.default,
      state: AccountState.Initialized,
      isNativeOption: 0,
      isNative: 0n,
      delegatedAmount: 0n,
      closeAuthorityOption: 0,
      closeAuthority: PublicKey.default,
    },
    data,
  );
  return { address, lamports: rentExempt(ACCOUNT_SIZE), owner: TOKEN_PROGRAM_ID, data };
}

function bn(v: bigint | number): InstanceType<typeof anchor.BN> {
  return new anchor.BN(v.toString());
}

function pad(data: Buffer, len: number): Buffer {
  if (data.length > len) throw new Error(`encoded ${data.length} bytes > account size ${len}`);
  const out = Buffer.alloc(len);
  data.copy(out);
  return out;
}

export interface ConfigFields {
  admin: PublicKey;
  usdcMint: PublicKey;
  feeBps: number;
  protocolFeeShareBps: number;
  oracleSigners: PublicKey[];
  threshold: number;
  disputeWindow: bigint;
  disputeBond: bigint;
  paused: boolean;
  nextMarketId: bigint;
  bump: number;
  feeVaultBump: number;
}

export async function encodeConfig(f: ConfigFields): Promise<Buffer> {
  const signers = [...f.oracleSigners];
  while (signers.length < 5) signers.push(PublicKey.default);
  const raw = await testCoder.accounts.encode("Config", {
    admin: f.admin,
    usdc_mint: f.usdcMint,
    fee_bps: f.feeBps,
    protocol_fee_share_bps: f.protocolFeeShareBps,
    oracle_signers: signers,
    oracle_signer_count: f.oracleSigners.length,
    threshold: f.threshold,
    dispute_window: bn(f.disputeWindow),
    dispute_bond: bn(f.disputeBond),
    paused: f.paused,
    next_market_id: bn(f.nextMarketId),
    bump: f.bump,
    fee_vault_bump: f.feeVaultBump,
  });
  return pad(raw, CONFIG_ACCOUNT_LEN);
}

export type Status = "Created" | "Trading" | "Proposed" | "Disputed" | "Finalized";
export type OutcomeName = "Yes" | "No" | "Void";

export interface MarketFields {
  marketId: bigint;
  resort: string;
  thresholdMm: number;
  windowStart: bigint;
  windowEnd: bigint;
  sourceId: number;
  rulesHash: Uint8Array;
  openingPBps: number;
  lowConfidence: boolean;
  feeBps: number;
  protocolFeeShareBps: number;
  disputeWindow: bigint;
  disputeBond: bigint;
  status: Status;
  y: bigint;
  n: bigint;
  totalShares: bigint;
  outcome: OutcomeName | null;
  reportOutcome: OutcomeName | null;
  reportValueMm: number;
  reportObservedUntil: bigint;
  reportRawDataHash: Uint8Array;
  lastReportNonce: bigint;
  proposedAt: bigint;
  disputeDeadline: bigint;
  disputer: PublicKey;
  disputedAt: bigint;
  bumps: {
    bump: number;
    yesMint: number;
    noMint: number;
    lpMint: number;
    vault: number;
    poolYes: number;
    poolNo: number;
    bondEscrow: number;
  };
}

function opt(o: OutcomeName | null): Record<string, Record<string, never>> | null {
  return o === null ? null : { [o]: {} };
}

export async function encodeMarket(f: MarketFields): Promise<Buffer> {
  const raw = await testCoder.accounts.encode("Market", {
    market_id: bn(f.marketId),
    resort: f.resort,
    threshold_mm: f.thresholdMm,
    window_start: bn(f.windowStart),
    window_end: bn(f.windowEnd),
    source_id: f.sourceId,
    rules_hash: Array.from(f.rulesHash),
    metric: { HnSum: {} },
    opening_p_bps: f.openingPBps,
    low_confidence: f.lowConfidence,
    fee_bps: f.feeBps,
    protocol_fee_share_bps: f.protocolFeeShareBps,
    dispute_window: bn(f.disputeWindow),
    dispute_bond: bn(f.disputeBond),
    status: { [f.status]: {} },
    y: bn(f.y),
    n: bn(f.n),
    total_shares: bn(f.totalShares),
    outcome: opt(f.outcome),
    report_outcome: opt(f.reportOutcome),
    report_value_mm: f.reportValueMm,
    report_observed_until: bn(f.reportObservedUntil),
    report_raw_data_hash: Array.from(f.reportRawDataHash),
    last_report_nonce: bn(f.lastReportNonce),
    proposed_at: bn(f.proposedAt),
    dispute_deadline: bn(f.disputeDeadline),
    disputer: f.disputer,
    disputed_at: bn(f.disputedAt),
    bump: f.bumps.bump,
    yes_mint_bump: f.bumps.yesMint,
    no_mint_bump: f.bumps.noMint,
    lp_mint_bump: f.bumps.lpMint,
    vault_bump: f.bumps.vault,
    pool_yes_bump: f.bumps.poolYes,
    pool_no_bump: f.bumps.poolNo,
    bond_escrow_bump: f.bumps.bondEscrow,
  });
  return pad(raw, MARKET_ACCOUNT_LEN);
}

export function programAccount(address: PublicKey, data: Buffer): AccountFixture {
  return { address, lamports: rentExempt(data.length), owner: PROGRAM_ID, data };
}

// ---------------------------------------------------------------- JSON files

/** `solana account --output json` format, as `--account <addr> <file>` expects. */
export function accountJson(f: AccountFixture): string {
  return JSON.stringify(
    {
      pubkey: f.address.toBase58(),
      account: {
        lamports: f.lamports,
        data: [f.data.toString("base64"), "base64"],
        owner: f.owner.toBase58(),
        executable: f.executable ?? false,
        rentEpoch: 0,
        space: f.data.length,
      },
    },
    null,
    2,
  );
}

export function writeAccountFiles(
  dir: string,
  fixtures: AccountFixture[],
): { address: string; path: string }[] {
  const seen = new Set<string>();
  return fixtures.map((f, i) => {
    const address = f.address.toBase58();
    if (seen.has(address)) throw new Error(`duplicate fixture account ${address}`);
    seen.add(address);
    const path = join(dir, `acct-${String(i).padStart(4, "0")}-${address}.json`);
    writeFileSync(path, accountJson(f));
    return { address, path };
  });
}
