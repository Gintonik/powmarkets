import { readFileSync } from "node:fs";
import anchor, { type Idl } from "@anchor-lang/core";
import { PublicKey } from "@solana/web3.js";
import { RefusalError } from "./refusal.ts";
import type { ConfigAccount, MarketAccount, MarketStatus, OutcomeName } from "./types.ts";

export type { Idl };

export function loadIdl(path: string, programId: PublicKey): Idl {
  let idl: unknown;
  try {
    idl = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new RefusalError("idl", `IDL ${path} is missing or not JSON`);
  }
  const address = (idl as { address?: unknown } | null)?.address;
  if (typeof address !== "string" || address !== programId.toBase58())
    throw new RefusalError("idl", "IDL address does not match programId");
  return idl as Idl;
}

export interface PowCoder {
  /** The program the IDL describes (IDL `address`). */
  readonly programId: PublicKey;
  instructionDiscriminator(name: string): Uint8Array;
  accountDiscriminator(name: "Config" | "Market"): Uint8Array;
  encodeInstruction(name: string, args: Record<string, unknown>): Uint8Array;
  decodeConfig(data: Uint8Array): ConfigAccount;
  decodeMarket(data: Uint8Array): MarketAccount;
  errorName(code: number): string | null;
}

type Raw = Record<string, unknown>;

function big(v: unknown): bigint {
  return BigInt((v as { toString(): string }).toString());
}

function variant(v: unknown): string {
  const keys = Object.keys(v as object);
  if (keys.length !== 1) throw new Error("unexpected enum shape");
  return keys[0] as string;
}

function optOutcome(v: unknown): OutcomeName | null {
  return v === null || v === undefined ? null : (variant(v) as OutcomeName);
}

export function createCoder(idl: Idl): PowCoder {
  const borsh = new anchor.BorshCoder(idl);
  const raw = idl as unknown as {
    instructions: { name: string; discriminator: number[] }[];
    accounts: { name: string; discriminator: number[] }[];
    errors?: { code: number; name: string }[];
  };
  const errors = new Map((raw.errors ?? []).map((e) => [e.code, e.name]));

  const accountDisc = (name: string): Uint8Array => {
    const a = raw.accounts.find((x) => x.name === name);
    if (!a) throw new Error(`IDL has no account ${name}`);
    return Uint8Array.from(a.discriminator);
  };
  const checkDisc = (name: string, data: Uint8Array): void => {
    const d = accountDisc(name);
    if (data.length < 8 || !d.every((b, i) => data[i] === b))
      throw new Error(`account data is not a ${name} (discriminator mismatch)`);
  };

  return {
    programId: new PublicKey((idl as unknown as { address: string }).address),
    instructionDiscriminator(name) {
      const i = raw.instructions.find((x) => x.name === name);
      if (!i) throw new Error(`IDL has no instruction ${name}`);
      return Uint8Array.from(i.discriminator);
    },
    accountDiscriminator: accountDisc,
    encodeInstruction(name, args) {
      return Uint8Array.from(borsh.instruction.encode(name, args));
    },
    decodeConfig(data) {
      checkDisc("Config", data);
      const d = borsh.accounts.decode<Raw>("Config", Buffer.from(data));
      return {
        admin: d.admin as PublicKey,
        usdc_mint: d.usdc_mint as PublicKey,
        fee_bps: d.fee_bps as number,
        protocol_fee_share_bps: d.protocol_fee_share_bps as number,
        oracle_signers: d.oracle_signers as PublicKey[],
        oracle_signer_count: d.oracle_signer_count as number,
        threshold: d.threshold as number,
        dispute_window: big(d.dispute_window),
        dispute_bond: big(d.dispute_bond),
        paused: d.paused as boolean,
        next_market_id: big(d.next_market_id),
        bump: d.bump as number,
        fee_vault_bump: d.fee_vault_bump as number,
      };
    },
    decodeMarket(data) {
      checkDisc("Market", data);
      const d = borsh.accounts.decode<Raw>("Market", Buffer.from(data));
      return {
        market_id: big(d.market_id),
        resort: d.resort as string,
        threshold_mm: d.threshold_mm as number,
        window_start: big(d.window_start),
        window_end: big(d.window_end),
        source_id: d.source_id as number,
        rules_hash: Uint8Array.from(d.rules_hash as number[]),
        metric: variant(d.metric) as "HnSum",
        opening_p_bps: d.opening_p_bps as number,
        low_confidence: d.low_confidence as boolean,
        fee_bps: d.fee_bps as number,
        protocol_fee_share_bps: d.protocol_fee_share_bps as number,
        dispute_window: big(d.dispute_window),
        dispute_bond: big(d.dispute_bond),
        status: variant(d.status) as MarketStatus,
        y: big(d.y),
        n: big(d.n),
        total_shares: big(d.total_shares),
        outcome: optOutcome(d.outcome),
        report_outcome: optOutcome(d.report_outcome),
        report_value_mm: d.report_value_mm as number,
        report_observed_until: big(d.report_observed_until),
        report_raw_data_hash: Uint8Array.from(d.report_raw_data_hash as number[]),
        last_report_nonce: big(d.last_report_nonce),
        proposed_at: big(d.proposed_at),
        dispute_deadline: big(d.dispute_deadline),
        disputer: d.disputer as PublicKey,
        disputed_at: big(d.disputed_at),
        bump: d.bump as number,
        yes_mint_bump: d.yes_mint_bump as number,
        no_mint_bump: d.no_mint_bump as number,
        lp_mint_bump: d.lp_mint_bump as number,
        vault_bump: d.vault_bump as number,
        pool_yes_bump: d.pool_yes_bump as number,
        pool_no_bump: d.pool_no_bump as number,
        bond_escrow_bump: d.bond_escrow_bump as number,
      };
    },
    errorName(code) {
      return errors.get(code) ?? null;
    },
  };
}
