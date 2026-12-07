// Constructed `getParsedTransaction` (jsonParsed) results for extractFlows. Same shape as web3.js
// 1.98 `ParsedTransactionWithMeta`: PublicKey objects, top-level program instructions as
// PartiallyDecodedInstruction (base58 data), SPL Token inner instructions as ParsedInstruction, and
// pre/post token balances that map token accounts to (mint, owner).
// NOTE: constructed, not recorded; docs/webapp.md §9(c) asks for recorded fixtures from a local
// validator as well (test:fixtures, not runnable here without the recording script).
import BN from "bn.js";
import bs58 from "bs58";
import { Keypair, PublicKey } from "@solana/web3.js";
import { PROGRAM_ID, TOKEN_PROGRAM_ID } from "../../../common/test/helpers/env.ts";
import { pdas, testCoder } from "../../../common/test/helpers/program.ts";
import { USDC_MINT } from "./web.ts";

export const OTHER_MINT = Keypair.generate().publicKey;
export const OTHER_PROGRAM = Keypair.generate().publicKey;

export interface Party {
  owner: PublicKey;
  usdc: PublicKey;
  yes: PublicKey;
  no: PublicKey;
  lp: PublicKey;
}
export function party(): Party {
  return {
    owner: Keypair.generate().publicKey,
    usdc: Keypair.generate().publicKey,
    yes: Keypair.generate().publicKey,
    no: Keypair.generate().publicKey,
    lp: Keypair.generate().publicKey,
  };
}

export interface MarketKeys {
  id: bigint;
  market: PublicKey;
  yesMint: PublicKey;
  noMint: PublicKey;
  lpMint: PublicKey;
  vault: PublicKey;
  poolYes: PublicKey;
  poolNo: PublicKey;
  bond: PublicKey;
}
export function marketKeys(id: bigint): MarketKeys {
  const market = pdas.market(id)[0];
  return {
    id,
    market,
    yesMint: pdas.yesMint(market)[0],
    noMint: pdas.noMint(market)[0],
    lpMint: pdas.lpMint(market)[0],
    vault: pdas.vault(market)[0],
    poolYes: pdas.poolYes(market)[0],
    poolNo: pdas.poolNo(market)[0],
    bond: pdas.bond(market)[0],
  };
}
export const FEE_VAULT = pdas.feeVault()[0];
export const CONFIG = pdas.config()[0];

type Inner =
  | {
      kind: "transfer";
      source: PublicKey;
      destination: PublicKey;
      authority: PublicKey;
      amount: bigint;
    }
  | {
      kind: "transferChecked";
      source: PublicKey;
      destination: PublicKey;
      authority: PublicKey;
      mint: PublicKey;
      amount: bigint;
    }
  | { kind: "burn"; account: PublicKey; mint: PublicKey; authority: PublicKey; amount: bigint }
  | {
      kind: "burnChecked";
      account: PublicKey;
      mint: PublicKey;
      authority: PublicKey;
      amount: bigint;
    }
  | { kind: "mintTo"; account: PublicKey; mint: PublicKey; authority: PublicKey; amount: bigint }
  | { kind: "pow"; name: string; args: Record<string, unknown>; accounts: PublicKey[] };

export interface TopIx {
  /** A pow_markets instruction (decoded through the IDL) or another program. */
  program: "pow" | "other" | "compute" | "token";
  name?: string;
  args?: Record<string, unknown>;
  accounts: PublicKey[];
  inner: Inner[];
  /** For program "token": a top-level parsed SPL instruction. */
  parsed?: Inner;
}

export interface TokenAccountInfo {
  account: PublicKey;
  mint: PublicKey;
  owner: PublicKey;
  pre?: bigint;
  post?: bigint;
}

function bnArgs(args: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args))
    out[k] = typeof v === "bigint" ? new BN(v.toString()) : v;
  return out;
}

export function powData(name: string, args: Record<string, unknown> = {}): string {
  return bs58.encode(testCoder.instruction.encode(name, bnArgs(args)));
}

function parsedSpl(i: Inner): Record<string, unknown> {
  const tokenAmount = (a: bigint) => ({
    amount: a.toString(),
    decimals: 6,
    uiAmount: Number(a) / 1e6,
    uiAmountString: (Number(a) / 1e6).toString(),
  });
  let parsed: Record<string, unknown>;
  switch (i.kind) {
    case "transfer":
      parsed = {
        type: "transfer",
        info: {
          source: i.source.toBase58(),
          destination: i.destination.toBase58(),
          authority: i.authority.toBase58(),
          amount: i.amount.toString(),
        },
      };
      break;
    case "transferChecked":
      parsed = {
        type: "transferChecked",
        info: {
          source: i.source.toBase58(),
          destination: i.destination.toBase58(),
          authority: i.authority.toBase58(),
          mint: i.mint.toBase58(),
          tokenAmount: tokenAmount(i.amount),
        },
      };
      break;
    case "burn":
      parsed = {
        type: "burn",
        info: {
          account: i.account.toBase58(),
          mint: i.mint.toBase58(),
          authority: i.authority.toBase58(),
          amount: i.amount.toString(),
        },
      };
      break;
    case "burnChecked":
      parsed = {
        type: "burnChecked",
        info: {
          account: i.account.toBase58(),
          mint: i.mint.toBase58(),
          authority: i.authority.toBase58(),
          tokenAmount: tokenAmount(i.amount),
        },
      };
      break;
    case "mintTo":
      parsed = {
        type: "mintTo",
        info: {
          account: i.account.toBase58(),
          mint: i.mint.toBase58(),
          mintAuthority: i.authority.toBase58(),
          amount: i.amount.toString(),
        },
      };
      break;
    default:
      throw new Error("not an SPL instruction");
  }
  return { program: "spl-token", programId: TOKEN_PROGRAM_ID, parsed, stackHeight: 2 };
}

function innerIx(i: Inner): unknown {
  if (i.kind === "pow")
    return {
      programId: PROGRAM_ID,
      accounts: i.accounts,
      data: powData(i.name, i.args),
      stackHeight: 2,
    };
  return parsedSpl(i);
}

export function parsedTx(o: {
  signer: PublicKey;
  ixs: TopIx[];
  tokens: TokenAccountInfo[];
  slot?: number;
  err?: unknown;
}): unknown {
  const keys: PublicKey[] = [o.signer];
  const add = (k: PublicKey) => {
    if (!keys.some((x) => x.equals(k))) keys.push(k);
  };
  for (const ix of o.ixs) for (const a of ix.accounts) add(a);
  for (const t of o.tokens) add(t.account);
  const instructions = o.ixs.map((ix) => {
    if (ix.program === "pow")
      return {
        programId: PROGRAM_ID,
        accounts: ix.accounts,
        data: powData(ix.name!, ix.args ?? {}),
      };
    if (ix.program === "token") return { ...parsedSpl(ix.parsed!), stackHeight: null };
    if (ix.program === "compute")
      return {
        programId: new PublicKey("ComputeBudget111111111111111111111111111111"),
        accounts: [],
        data: bs58.encode(Buffer.from([2, 0x40, 0x0d, 0x03, 0x00])),
      };
    return {
      programId: OTHER_PROGRAM,
      accounts: ix.accounts,
      data: bs58.encode(Buffer.from([9, 9])),
    };
  });
  const bal = (t: TokenAccountInfo, a: bigint) => ({
    accountIndex: keys.findIndex((k) => k.equals(t.account)),
    mint: t.mint.toBase58(),
    owner: t.owner.toBase58(),
    programId: TOKEN_PROGRAM_ID.toBase58(),
    uiTokenAmount: {
      amount: a.toString(),
      decimals: 6,
      uiAmount: Number(a) / 1e6,
      uiAmountString: (Number(a) / 1e6).toString(),
    },
  });
  return {
    slot: o.slot ?? 1000,
    blockTime: 1_796_083_200,
    version: "legacy",
    transaction: {
      signatures: ["sig"],
      message: {
        accountKeys: keys.map((k, i) => ({
          pubkey: k,
          signer: i === 0,
          writable: true,
          source: "transaction",
        })),
        instructions,
        recentBlockhash: "GHtXQBsoZHVnNFa9YevAzFr17DJjgHXk3ycTKD5xD3Zi",
      },
    },
    meta: {
      err: o.err ?? null,
      fee: 5000,
      preBalances: keys.map(() => 1),
      postBalances: keys.map(() => 1),
      innerInstructions: o.ixs
        .map((ix, index) => ({ index, instructions: ix.inner.map(innerIx) }))
        .filter((x) => x.instructions.length > 0),
      preTokenBalances: o.tokens.filter((t) => t.pre !== undefined).map((t) => bal(t, t.pre!)),
      postTokenBalances: o.tokens.filter((t) => t.post !== undefined).map((t) => bal(t, t.post!)),
      logMessages: [],
    },
  };
}

/** Token accounts of a party and a market's own accounts (pre and post present). */
export function partyTokens(p: Party, m: MarketKeys): TokenAccountInfo[] {
  return [
    { account: p.usdc, mint: USDC_MINT, owner: p.owner, pre: 100_000_000n, post: 1n },
    { account: p.yes, mint: m.yesMint, owner: p.owner, pre: 0n, post: 1n },
    { account: p.no, mint: m.noMint, owner: p.owner, pre: 0n, post: 1n },
    { account: p.lp, mint: m.lpMint, owner: p.owner, pre: 0n, post: 1n },
  ];
}
export function marketTokens(m: MarketKeys): TokenAccountInfo[] {
  return [
    { account: m.vault, mint: USDC_MINT, owner: m.market, pre: 1n, post: 1n },
    { account: m.poolYes, mint: m.yesMint, owner: m.market, pre: 1n, post: 1n },
    { account: m.poolNo, mint: m.noMint, owner: m.market, pre: 1n, post: 1n },
    { account: m.bond, mint: USDC_MINT, owner: m.market, pre: 0n, post: 0n },
    { account: FEE_VAULT, mint: USDC_MINT, owner: CONFIG, pre: 1n, post: 1n },
  ];
}

/** IDL account lists of the user instructions, in IDL order. */
export const ix = {
  buy: (p: Party, m: MarketKeys, side: "Yes" | "No") => [
    p.owner,
    CONFIG,
    m.market,
    m.yesMint,
    m.noMint,
    m.vault,
    m.poolYes,
    m.poolNo,
    FEE_VAULT,
    p.usdc,
    side === "Yes" ? p.yes : p.no,
    TOKEN_PROGRAM_ID,
  ],
  sell: (p: Party, m: MarketKeys, side: "Yes" | "No", usdc = p.usdc) => [
    p.owner,
    CONFIG,
    m.market,
    m.yesMint,
    m.noMint,
    m.vault,
    m.poolYes,
    m.poolNo,
    FEE_VAULT,
    usdc,
    side === "Yes" ? p.yes : p.no,
    TOKEN_PROGRAM_ID,
  ],
  mintSet: (p: Party, m: MarketKeys) => [
    p.owner,
    CONFIG,
    m.market,
    m.yesMint,
    m.noMint,
    m.vault,
    p.usdc,
    p.yes,
    p.no,
    TOKEN_PROGRAM_ID,
  ],
  mergeSet: (p: Party, m: MarketKeys) => [
    p.owner,
    m.market,
    m.yesMint,
    m.noMint,
    m.vault,
    p.yes,
    p.no,
    p.usdc,
    TOKEN_PROGRAM_ID,
  ],
  redeem: (p: Party, m: MarketKeys, usdc = p.usdc) => [
    p.owner,
    m.market,
    m.yesMint,
    m.noMint,
    m.vault,
    p.yes,
    p.no,
    usdc,
    TOKEN_PROGRAM_ID,
  ],
  addLiquidity: (p: Party, m: MarketKeys) => [
    p.owner,
    CONFIG,
    m.market,
    m.yesMint,
    m.noMint,
    m.lpMint,
    m.vault,
    m.poolYes,
    m.poolNo,
    p.usdc,
    p.yes,
    p.no,
    p.lp,
    TOKEN_PROGRAM_ID,
  ],
  removeLiquidity: (p: Party, m: MarketKeys) => [
    p.owner,
    m.market,
    m.yesMint,
    m.noMint,
    m.lpMint,
    m.poolYes,
    m.poolNo,
    p.lp,
    p.yes,
    p.no,
    TOKEN_PROGRAM_ID,
  ],
  seedLiquidity: (p: Party, m: MarketKeys) => [
    p.owner,
    CONFIG,
    m.market,
    m.yesMint,
    m.noMint,
    m.lpMint,
    m.vault,
    m.poolYes,
    m.poolNo,
    pdas.lpLocked(m.market)[0],
    p.usdc,
    p.yes,
    p.no,
    p.lp,
    TOKEN_PROGRAM_ID,
    new PublicKey("11111111111111111111111111111111"),
  ],
  dispute: (p: Party, m: MarketKeys) => [
    p.owner,
    CONFIG,
    m.market,
    m.bond,
    USDC_MINT,
    p.usdc,
    TOKEN_PROGRAM_ID,
    new PublicKey("11111111111111111111111111111111"),
  ],
  adminResolve: (admin: PublicKey, m: MarketKeys, disputerUsdc: PublicKey) => [
    admin,
    CONFIG,
    m.market,
    m.bond,
    FEE_VAULT,
    disputerUsdc,
    TOKEN_PROGRAM_ID,
  ],
  voidStaleDispute: (caller: PublicKey, m: MarketKeys, disputerUsdc: PublicKey) => [
    caller,
    CONFIG,
    m.market,
    m.bond,
    disputerUsdc,
    TOKEN_PROGRAM_ID,
  ],
  withdrawTreasury: (admin: PublicKey, dest: PublicKey) => [
    admin,
    CONFIG,
    FEE_VAULT,
    dest,
    TOKEN_PROGRAM_ID,
  ],
  finalize: (m: MarketKeys) => [m.market],
};
