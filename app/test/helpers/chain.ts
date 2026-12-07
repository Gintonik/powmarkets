// Independent expectations for the transaction-builder tests: IDL, a PowCoder built straight from the
// IDL with @anchor-lang/core (same interface as services/common/src/idl.ts), the public devnet
// addresses, and PDAs/ATAs derived by hand from SPEC §7 seeds (not through src/lib/pda.ts).
import { readFileSync } from "node:fs";
import anchor from "@anchor-lang/core";
import { PublicKey, Keypair, type TransactionInstruction } from "@solana/web3.js";

export const REPO = new URL("../../../", import.meta.url);
/** Copy of target/idl/pow_markets.json (target/ is a build artifact, absent from git worktrees).
 *  idl-fixture.test.ts fails if it drifts from a built IDL. */
export const IDL_FIXTURE = new URL("../fixtures/pow_markets.idl.json", import.meta.url);
export const IDL_BUILT = new URL("target/idl/pow_markets.json", REPO);
export const IDL: {
  address: string;
  instructions: {
    name: string;
    discriminator: number[];
    accounts: { name: string; writable?: boolean; signer?: boolean }[];
    args: { name: string }[];
  }[];
  accounts: { name: string; discriminator: number[] }[];
  errors: { code: number; name: string }[];
} = JSON.parse(readFileSync(IDL_FIXTURE, "utf8"));

export const DEVNET: Record<string, string> = JSON.parse(
  readFileSync(new URL("config/devnet.json", REPO), "utf8"),
);

export const PROGRAM_ID = new PublicKey(DEVNET.programId as string);
export const USDC_MINT = new PublicKey(DEVNET.powusdMint as string);
export const TOKEN_PROGRAM = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
export const ATA_PROGRAM = new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
export const SYSTEM_PROGRAM = new PublicKey("11111111111111111111111111111111");
export const COMPUTE_BUDGET = new PublicKey("ComputeBudget111111111111111111111111111111");
export const DEVNET_GENESIS = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
export const MAINNET_GENESIS = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
export const TESTNET_GENESIS = "4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY";

export const USER = Keypair.fromSeed(new Uint8Array(32).fill(7));
export const RELAY = Keypair.fromSeed(new Uint8Array(32).fill(9));

const pda = (seeds: (Buffer | Uint8Array)[], program = PROGRAM_ID): PublicKey =>
  PublicKey.findProgramAddressSync(seeds, program)[0];

export function u64le(x: bigint): Buffer {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(x);
  return b;
}

export const expConfig = (): PublicKey => pda([Buffer.from("config")]);
export const expFeeVault = (): PublicKey => pda([Buffer.from("fees")]);
export const expMarket = (id: bigint): PublicKey => pda([Buffer.from("market"), u64le(id)]);
export function expMarketPdas(market: PublicKey) {
  const s = (name: string) => pda([Buffer.from(name), market.toBuffer()]);
  return {
    yesMint: s("yes"),
    noMint: s("no"),
    lpMint: s("lp"),
    vault: s("vault"),
    poolYes: s("pool_yes"),
    poolNo: s("pool_no"),
    lpLocked: s("lp_locked"),
    bondEscrow: s("bond"),
  };
}
export const expAta = (owner: PublicKey, mint: PublicKey): PublicKey =>
  pda([owner.toBuffer(), TOKEN_PROGRAM.toBuffer(), mint.toBuffer()], ATA_PROGRAM);

/** PowCoder (services/common/src/idl.ts interface) for the tests. */
export function testCoder() {
  const borsh = new anchor.BorshCoder(IDL as never);
  const errors = new Map(IDL.errors.map((e) => [e.code, e.name]));
  return {
    programId: new PublicKey(IDL.address),
    instructionDiscriminator(name: string): Uint8Array {
      const i = IDL.instructions.find((x) => x.name === name);
      if (!i) throw new Error(`IDL has no instruction ${name}`);
      return Uint8Array.from(i.discriminator);
    },
    accountDiscriminator(name: string): Uint8Array {
      const a = IDL.accounts.find((x) => x.name === name);
      if (!a) throw new Error(`IDL has no account ${name}`);
      return Uint8Array.from(a.discriminator);
    },
    encodeInstruction(name: string, args: Record<string, unknown>): Uint8Array {
      return Uint8Array.from(borsh.instruction.encode(name, args));
    },
    decodeConfig(): never {
      throw new Error("decodeConfig is not used by these tests");
    },
    decodeMarket(): never {
      throw new Error("decodeMarket is not used by these tests");
    },
    errorName(code: number): string | null {
      return errors.get(code) ?? null;
    },
  };
}

const decoder = new anchor.BorshCoder(IDL as never);

/** Decode a pow_markets instruction back through the IDL coder: name and args (u64 → bigint, enums → lowercase variant). */
export function decodeIx(ix: TransactionInstruction): {
  name: string;
  args: Record<string, unknown>;
} {
  const d = decoder.instruction.decode(Buffer.from(ix.data)) as {
    name: string;
    data: Record<string, unknown>;
  } | null;
  if (!d) throw new Error("instruction data does not decode with the IDL");
  const args: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(d.data)) args[k] = norm(v);
  return { name: d.name, args };
}

function norm(v: unknown): unknown {
  if (v !== null && typeof v === "object") {
    const o = v as Record<string, unknown>;
    if (typeof (o as { toArrayLike?: unknown }).toArrayLike === "function")
      return BigInt(String(o));
    const keys = Object.keys(o);
    if (keys.length === 1 && typeof o[keys[0] as string] === "object")
      return (keys[0] as string).toLowerCase();
  }
  return v;
}
