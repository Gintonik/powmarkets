// docs/relay.md §3 steps 6 and 7 and §4, through `checkStatic` (pure):
//  6. every top-level instruction passes §4 (program allow-list, per-instruction account and
//     argument rules), ≤ 12 instructions, ≤ 6 pow_markets instructions, every pow_markets
//     instruction's signer is U → else 400 not_allowed, `reason` naming the instruction index and rule.
//  7. account index 0 (the relay) appears in no instruction's account list except as the `payer` of
//     an ATA CreateIdempotent → else 400 not_allowed "payer_use".
// Each §4 cell has a passing case and a failing case. Guards (R4) are in check-guards.test.ts.
import "../helpers/blocking-stdout.ts"; // first: see the helper (force-exit truncation)
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  ComputeBudgetProgram,
  Keypair,
  NONCE_ACCOUNT_LENGTH,
  PublicKey,
  SystemProgram,
  SYSVAR_RECENT_BLOCKHASHES_PUBKEY,
  TransactionInstruction,
  type VersionedTransaction,
} from "@solana/web3.js";
import {
  createApproveInstruction,
  createCloseAccountInstruction,
  createSetAuthorityInstruction,
  createTransferCheckedInstruction,
  createTransferInstruction,
  AuthorityType,
} from "@solana/spl-token";
import {
  ALT_PROGRAM_ID,
  BPF_LOADER_UPGRADEABLE,
  ED25519_PROGRAM_ID,
  EXTERNAL,
  FIELDS_A,
  MA,
  MB,
  MEMO_PROGRAM_ID,
  MGHOST,
  OTHER,
  POOL_A,
  POOL_B,
  PROGRAM_ID,
  RELAY,
  SYSTEM_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
  U64_MAX,
  USDC_MINT,
  ata,
  ataCreate,
  checkContext,
  cu,
  ix,
  isRefusal,
  marketsMap,
  plan,
  powIx,
  resign,
  specAccounts,
  unsigned,
  userSigned,
  type MarketKeys,
} from "../helpers/tx.ts";
import { idlAccounts, pdas } from "../../../common/test/helpers/program.ts";
import * as check from "../../src/check.ts";

const U = EXTERNAL;
const UP = U.publicKey;

type Ctx = Awaited<ReturnType<typeof checkContext>>;

async function run(ixs: TransactionInstruction[], ctx?: Ctx, tx?: VersionedTransaction) {
  return check.checkStatic(tx ?? userSigned(ixs, U), ctx ?? (await checkContext()));
}

async function passes(ixs: TransactionInstruction[], ctx?: Ctx) {
  const r = await run(ixs, ctx);
  assert.ok(!isRefusal(r), `expected a pass, got ${JSON.stringify(r)}`);
  return r;
}

/** not_allowed, and when `index` is given the reason names that instruction index. */
async function notAllowed(
  ixs: TransactionInstruction[],
  index?: number,
  ctx?: Ctx,
  tx?: VersionedTransaction,
) {
  const r = await run(ixs, ctx, tx);
  assert.ok(isRefusal(r), "expected not_allowed, got a pass");
  assert.equal(r.status, 400, JSON.stringify(r));
  assert.equal(r.error, "not_allowed", JSON.stringify(r));
  assert.equal(typeof r.reason, "string", JSON.stringify(r));
  if (index !== undefined)
    assert.match(
      r.reason!,
      new RegExp(`(^|\\D)${index}(\\D|$)`),
      `reason must name index ${index}: ${r.reason}`,
    );
  return r;
}

const buyOk = (amount = 20_000_000n) =>
  ix.buy(UP, MA, "yes", amount, plan.buy(POOL_A, "yes", amount).minOut);

// ================================================================ program allow-list

describe("§4 program allow-list: smuggled top-level instructions → not_allowed (index named)", () => {
  const nonce = Keypair.generate().publicKey;
  const userUsdc = ata(UP, USDC_MINT);
  const cases: [string, () => TransactionInstruction][] = [
    [
      "System transfer from the user",
      () => SystemProgram.transfer({ fromPubkey: UP, toPubkey: OTHER.publicKey, lamports: 1 }),
    ],
    [
      "System transfer from the relay",
      () =>
        SystemProgram.transfer({
          fromPubkey: RELAY.publicKey,
          toPubkey: OTHER.publicKey,
          lamports: 1,
        }),
    ],
    [
      "System transfer of 0 lamports",
      () => SystemProgram.transfer({ fromPubkey: UP, toPubkey: UP, lamports: 0 }),
    ],
    [
      "System AdvanceNonceAccount (durable nonce)",
      () => SystemProgram.nonceAdvance({ noncePubkey: nonce, authorizedPubkey: UP }),
    ],
    [
      "System createAccount paid by the relay",
      () =>
        SystemProgram.createAccount({
          fromPubkey: RELAY.publicKey,
          newAccountPubkey: UP,
          lamports: 1,
          space: NONCE_ACCOUNT_LENGTH,
          programId: SYSTEM_PROGRAM_ID,
        }),
    ],
    ["System assign", () => SystemProgram.assign({ accountPubkey: UP, programId: PROGRAM_ID })],
    [
      "SPL Token Transfer",
      () => createTransferInstruction(userUsdc, ata(OTHER.publicKey, USDC_MINT), UP, 1n),
    ],
    [
      "SPL Token TransferChecked",
      () =>
        createTransferCheckedInstruction(
          userUsdc,
          USDC_MINT,
          ata(OTHER.publicKey, USDC_MINT),
          UP,
          1n,
          6,
        ),
    ],
    [
      "SPL Token Approve (delegate = relay)",
      () => createApproveInstruction(userUsdc, RELAY.publicKey, UP, 1n),
    ],
    [
      "SPL Token Approve (delegate = other)",
      () => createApproveInstruction(userUsdc, OTHER.publicKey, UP, U64_MAX),
    ],
    [
      "SPL Token SetAuthority (owner → other)",
      () =>
        createSetAuthorityInstruction(userUsdc, UP, AuthorityType.AccountOwner, OTHER.publicKey),
    ],
    [
      "SPL Token SetAuthority (close → relay)",
      () =>
        createSetAuthorityInstruction(userUsdc, UP, AuthorityType.CloseAccount, RELAY.publicKey),
    ],
    [
      "SPL Token CloseAccount, rent to the relay",
      () => createCloseAccountInstruction(userUsdc, RELAY.publicKey, UP),
    ],
    [
      "SPL Token CloseAccount, rent to the user",
      () => createCloseAccountInstruction(userUsdc, UP, UP),
    ],
    [
      "Token-2022 Transfer",
      () =>
        createTransferInstruction(
          userUsdc,
          ata(OTHER.publicKey, USDC_MINT),
          UP,
          1n,
          [],
          TOKEN_2022_PROGRAM_ID,
        ),
    ],
    [
      "Memo",
      () =>
        new TransactionInstruction({
          programId: MEMO_PROGRAM_ID,
          keys: [],
          data: Buffer.from("hi"),
        }),
    ],
    [
      "ed25519 precompile",
      () =>
        new TransactionInstruction({
          programId: ED25519_PROGRAM_ID,
          keys: [],
          data: Buffer.from([0, 0]),
        }),
    ],
    [
      "a foreign (CPI-capable) program",
      () =>
        new TransactionInstruction({
          programId: Keypair.generate().publicKey,
          keys: [{ pubkey: UP, isSigner: true, isWritable: true }],
          data: Buffer.from([1]),
        }),
    ],
    [
      "a foreign program given the relay as writable",
      () =>
        new TransactionInstruction({
          programId: Keypair.generate().publicKey,
          keys: [{ pubkey: RELAY.publicKey, isSigner: true, isWritable: true }],
          data: Buffer.from([1]),
        }),
    ],
    [
      "BPF upgradeable loader",
      () =>
        new TransactionInstruction({
          programId: BPF_LOADER_UPGRADEABLE,
          keys: [],
          data: Buffer.from([3, 0, 0, 0]),
        }),
    ],
    [
      "Address lookup table program",
      () =>
        new TransactionInstruction({
          programId: ALT_PROGRAM_ID,
          keys: [{ pubkey: UP, isSigner: true, isWritable: true }],
          data: Buffer.alloc(16),
        }),
    ],
    [
      "Sysvar as a program",
      () =>
        new TransactionInstruction({
          programId: SYSVAR_RECENT_BLOCKHASHES_PUBKEY,
          keys: [],
          data: Buffer.alloc(0),
        }),
    ],
  ];
  for (const [label, make] of cases) {
    it(`${label}, appended after a valid buy`, async () => {
      await notAllowed([buyOk(), make()], 1);
    });
    it(`${label}, placed first`, async () => {
      await notAllowed([make(), buyOk()], 0);
    });
  }

  it("the relay key used as a program id → not_allowed", async () => {
    const tx = unsigned([buyOk()], { version: 0 });
    tx.message.compiledInstructions[0]!.programIdIndex = 0;
    await notAllowed([], 0, undefined, resign(tx, U));
  });
});

describe("§4 no pow_markets admin or keeper instruction (each → not_allowed)", () => {
  const m = MA;
  const accts = {
    ...specAccounts(UP, m),
    admin: UP,
    caller: UP,
    proposer: UP,
    destination: ata(UP, USDC_MINT),
    program: PROGRAM_ID,
    program_data: pdas.programData()[0],
    instructions_sysvar: new PublicKey("Sysvar1nstructions1111111111111111111111111"),
    lp_locked: m.lpLocked,
    admin_usdc: ata(UP, USDC_MINT),
    admin_yes: ata(UP, m.yesMint),
    admin_no: ata(UP, m.noMint),
    admin_lp: ata(UP, m.lpMint),
  };
  const cases: [string, Record<string, unknown>][] = [
    [
      "init_config",
      {
        args: {
          fee_bps: 200,
          protocol_fee_share_bps: 2500,
          oracle_signers: [UP],
          threshold: 1,
          dispute_window: 10n,
          dispute_bond: 1n,
        },
      },
    ],
    ["set_paused", { paused: true }],
    ["set_dispute_bond", { amount: 50_000_000n }],
    [
      "create_market",
      {
        args: {
          market_id: 50n,
          resort: "X",
          threshold_mm: 1,
          window_start: 1n,
          window_end: 2n,
          source_id: 1,
          rules_hash: new Array(32).fill(0),
          metric: { HnSum: {} },
          opening_p_bps: 5000,
          low_confidence: false,
        },
      },
    ],
    ["seed_liquidity", { amount: 5_000_000n }],
    ["propose_resolution", { report: new Array(175).fill(0) }],
    ["admin_resolve", { outcome: { Yes: {} } }],
    ["finalize", {}],
    ["void_market", {}],
    ["void_stale_dispute", {}],
    ["withdraw_treasury", { amount: 1n }],
  ];
  for (const [name, args] of cases) {
    // a valid merge_set keeps U as signer 1 even for instructions without a user slot (finalize)
    it(`${name} with the user's accounts → not_allowed`, async () => {
      await notAllowed([powIx(name, args, accts), ix.mergeSet(UP, MA, 1n)], 0);
    });
  }
  it("unknown 8-byte discriminator → not_allowed", async () => {
    await notAllowed([powIx("buy", {}, specAccounts(UP, MA), { data: Buffer.alloc(25, 0xee) })], 0);
  });
  it("buy data truncated (args cut) → not_allowed", async () => {
    const good = buyOk();
    await notAllowed(
      [
        powIx("buy", {}, specAccounts(UP, MA), {
          data: good.data.subarray(0, good.data.length - 1),
        }),
      ],
      0,
    );
  });
  it("empty data → not_allowed", async () => {
    await notAllowed([powIx("buy", {}, specAccounts(UP, MA), { data: Buffer.alloc(0) })], 0);
  });
});

// ================================================================ per-instruction cells

interface IxCase {
  name: string;
  build: (o?: Parameters<typeof ix.buy>[5]) => TransactionInstruction;
  market: MarketKeys;
}

const B = (amount: bigint) => plan.buy(POOL_A, "yes", amount);
const S = plan.sell(POOL_A, "no", 30_000_000n, 1_000_000_000n);
const A = plan.add(POOL_A, 40_000_000n);
const R = plan.remove(POOL_A, 50_000_000n);

const IX_CASES: IxCase[] = [
  { name: "mint_set", market: MA, build: (o) => ix.mintSet(UP, MA, 10_000_000n, o) },
  { name: "merge_set", market: MA, build: (o) => ix.mergeSet(UP, MA, 10_000_000n, o) },
  {
    name: "buy",
    market: MA,
    build: (o) => ix.buy(UP, MA, "yes", 20_000_000n, B(20_000_000n).minOut, o),
  },
  { name: "sell", market: MA, build: (o) => ix.sell(UP, MA, "no", S.amountOut, S.maxIn, o) },
  {
    name: "add_liquidity",
    market: MA,
    build: (o) => ix.addLiquidity(UP, MA, 40_000_000n, A.minShares, A.maxYesIn, A.maxNoIn, o),
  },
  {
    name: "remove_liquidity",
    market: MA,
    build: (o) => ix.removeLiquidity(UP, MA, 50_000_000n, R.minYesOut, R.minNoOut, o),
  },
  { name: "redeem", market: MA, build: (o) => ix.redeem(UP, MA, 3n, 4n, o) },
  { name: "dispute", market: MB, build: (o) => ix.dispute(UP, MB, o) },
];

/** A plausible-but-wrong value for each slot (the most tempting substitution for an attacker). */
function wrongFor(name: string, slot: string, m: MarketKeys): PublicKey {
  const other = m === MA ? MB : MA;
  const map: Record<string, PublicKey> = {
    config: Keypair.generate().publicKey,
    market: other.address,
    yes_mint: m.noMint,
    no_mint: m.yesMint,
    lp_mint: other.lpMint,
    vault: other.vault,
    pool_yes: m.poolNo,
    pool_no: m.poolYes,
    fee_vault: ata(PROGRAM_ID, USDC_MINT),
    bond_escrow: other.bond,
    usdc_mint: Keypair.generate().publicKey,
    user_usdc: ata(OTHER.publicKey, USDC_MINT),
    disputer_usdc: ata(OTHER.publicKey, USDC_MINT),
    user_yes: ata(OTHER.publicKey, m.yesMint),
    user_no: ata(OTHER.publicKey, m.noMint),
    user_lp: ata(OTHER.publicKey, m.lpMint),
    user_outcome: ata(UP, name === "sell" ? m.yesMint : m.noMint), // the user's ATA of the other side
    token_program: TOKEN_2022_PROGRAM_ID,
    system_program: Keypair.generate().publicKey,
  };
  const v = map[slot];
  if (!v) throw new Error(`no wrong value for ${slot}`);
  return v;
}

describe("§4 per-instruction account cells", () => {
  for (const c of IX_CASES) {
    describe(c.name, () => {
      it("pass: spec-correct accounts", async () => {
        const r = await passes([c.build()]);
        assert.ok(r.ixNames.includes(c.name), `ixNames ${JSON.stringify(r.ixNames)}`);
      });

      it("account count = IDL count − 1 → not_allowed", async () => {
        await notAllowed([c.build({ dropLast: 1 })], 0);
      });
      it("account count = IDL count + 1 (random extra) → not_allowed", async () => {
        await notAllowed(
          [
            c.build({
              extra: [{ pubkey: Keypair.generate().publicKey, isSigner: false, isWritable: false }],
            }),
          ],
          0,
        );
      });
      it("account count = IDL count + 1 (extra = relay, writable) → not_allowed", async () => {
        await notAllowed(
          [c.build({ extra: [{ pubkey: RELAY.publicKey, isSigner: false, isWritable: true }] })],
          0,
        );
      });

      const slots = idlAccounts(c.name).map((a) => a.name);
      for (const slot of slots) {
        const signerSlot = slot === "user" || slot === "disputer";
        if (signerSlot) {
          // a second, valid instruction keeps U as tx signer 1, so only step 6 can refuse
          it(`${slot} = relay key → not_allowed (signer must be U; relay only as payer)`, async () => {
            await notAllowed(
              [c.build({ replace: { [slot]: RELAY.publicKey } }), ix.mergeSet(UP, MA, 1n)],
              0,
            );
          });
          it(`${slot} = another wallet, not a tx signer → not_allowed`, async () => {
            await notAllowed(
              [
                c.build({
                  replace: { [slot]: OTHER.publicKey },
                  flags: { [slot]: { isSigner: false } },
                }),
                ix.mergeSet(UP, MA, 1n),
              ],
              0,
            );
          });
          continue;
        }
        if (slot === "market") {
          // §13 ruling 3: an account that is not a Market of the program → 400 unknown_market
          for (const [what, key] of [
            ["relay key", RELAY.publicKey],
            ["a random key", Keypair.generate().publicKey],
          ] as const) {
            it(`market = ${what} → 400 unknown_market`, async () => {
              const r = await run([c.build({ replace: { market: key } })]);
              assert.ok(isRefusal(r), "expected unknown_market, got a pass");
              assert.equal(r.status, 400);
              assert.equal(r.error, "unknown_market", JSON.stringify(r));
            });
          }
        } else {
          it(`${slot} = relay key → not_allowed`, async () => {
            await notAllowed([c.build({ replace: { [slot]: RELAY.publicKey } })], 0);
          });
          it(`${slot} = a random key → not_allowed`, async () => {
            await notAllowed([c.build({ replace: { [slot]: Keypair.generate().publicKey } })], 0);
          });
        }
        it(`${slot} = plausible wrong value → not_allowed`, async () => {
          await notAllowed([c.build({ replace: { [slot]: wrongFor(c.name, slot, c.market) } })], 0);
        });
        if (slot.startsWith("user_") || slot === "disputer_usdc") {
          it(`${slot} = the user's own token account at a non-ATA address → not_allowed`, async () => {
            await notAllowed([c.build({ replace: { [slot]: pdas.vault(UP)[0] } })], 0);
          });
        }
      }
    });
  }

  it("market that is not in the read set (missing, foreign-owned or undecodable) → 400 unknown_market (§13 ruling 3)", async () => {
    const r = await run([ix.mergeSet(UP, MGHOST, 1n)]);
    assert.ok(isRefusal(r));
    assert.equal(r.status, 400);
    assert.equal(r.error, "unknown_market", JSON.stringify(r));
  });

  it("buy on market B whose fee_vault is the Config fee vault passes (fee_vault is global)", async () => {
    const q = plan.buy(POOL_B, "no", 10_000_000n);
    await passes([ix.buy(UP, MB, "no", 10_000_000n, q.minOut)]);
  });

  it("market account belonging to another market id than its seeds (market B data under A's slot set) → not_allowed", async () => {
    const accts = { ...specAccounts(UP, MA), market: MB.address };
    await notAllowed([powIx("mint_set", { amount: 1n }, accts)], 0);
  });

  it("config = Config PDA of another program id → not_allowed", async () => {
    await notAllowed(
      [
        ix.mintSet(UP, MA, 1n, {
          replace: { config: pdas.config(Keypair.generate().publicKey)[0] },
        }),
      ],
      0,
    );
  });
});

// ================================================================ arguments

describe("§4 argument rules (non-guard)", () => {
  it("mint_set amount 0 → not_allowed; 1 passes; u64::MAX passes static checks", async () => {
    await notAllowed([ix.mintSet(UP, MA, 0n)], 0);
    await passes([ix.mintSet(UP, MA, 1n)]);
    await passes([ix.mintSet(UP, MA, U64_MAX)]);
  });
  it("merge_set amount 0 → not_allowed; 1 passes", async () => {
    await notAllowed([ix.mergeSet(UP, MA, 0n)], 0);
    await passes([ix.mergeSet(UP, MA, 1n)]);
  });
  it("redeem (0, 0) → not_allowed; (1, 0) and (0, 1) pass", async () => {
    await notAllowed([ix.redeem(UP, MA, 0n, 0n)], 0);
    await passes([ix.redeem(UP, MA, 1n, 0n)]);
    await passes([ix.redeem(UP, MA, 0n, 1n)]);
    await passes([ix.redeem(UP, MA, U64_MAX, U64_MAX)]);
  });
  it("buy amount_in 0 → not_allowed", async () => {
    await notAllowed([ix.buy(UP, MA, "yes", 0n, 1n)], 0);
  });
  it("sell amount_out 0 → not_allowed", async () => {
    await notAllowed([ix.sell(UP, MA, "yes", 0n, 1n)], 0);
  });
  it("add_liquidity amount 0 → not_allowed", async () => {
    await notAllowed([ix.addLiquidity(UP, MA, 0n, 1n, 1n, 1n)], 0);
  });
  it("remove_liquidity shares 0 → not_allowed", async () => {
    await notAllowed([ix.removeLiquidity(UP, MA, 0n, 0n, 0n)], 0);
  });
});

// ================================================================ counts

describe("§3 step 6 counts: ≤ 12 instructions, ≤ 6 pow_markets instructions", () => {
  const merges = (n: number) =>
    Array.from({ length: n }, (_, i) => ix.mergeSet(UP, MA, BigInt(i + 1)));
  const creates = (n: number) =>
    [USDC_MINT, MA.yesMint, MA.noMint, MA.lpMint, MB.yesMint, MB.noMint]
      .slice(0, n)
      .map((mint) => ataCreate(RELAY.publicKey, UP, mint));
  /** 4 merges on A and 1 on B (so B's mints may be created too). */
  const pow5 = () => [...merges(4), ix.mergeSet(UP, MB, 1n)];

  it("6 pow_markets instructions pass; 7 → not_allowed", async () => {
    await passes(merges(6));
    await notAllowed(merges(7));
  });

  it("12 instructions pass (CU limit + CU price + 5 creates + 5 pow); 13 → not_allowed", async () => {
    const twelve = [cu.limit(400_000), cu.price(1), ...creates(5), ...pow5()];
    assert.equal(twelve.length, 12);
    assert.ok(userSigned(twelve, U).serialize().length <= 1232, "precondition: fits");
    await passes(twelve);
    const thirteen = [cu.limit(400_000), cu.price(1), ...creates(6), ...pow5()];
    assert.ok(userSigned(thirteen, U).serialize().length <= 1232, "precondition: fits");
    await notAllowed(thirteen);
  });
});

// ================================================================ ATA program

describe("§4 ATA program: only CreateIdempotent with exact accounts", () => {
  const needed = (
    mint: PublicKey,
    payer = RELAY.publicKey,
    o?: Parameters<typeof ataCreate>[3],
  ) => [ataCreate(payer, UP, mint, o), buyOk()];

  it("pass: relay pays, USDC mint", async () => {
    const r = await passes(needed(USDC_MINT));
    assert.equal(r.ataCreatesByRelay.length, 1);
    assert.ok(r.ataCreatesByRelay[0]!.ata.equals(ata(UP, USDC_MINT)));
    assert.ok(r.ataCreatesByRelay[0]!.owner.equals(UP));
    assert.ok(r.ataCreatesByRelay[0]!.mint.equals(USDC_MINT));
  });
  it("pass: user pays (not counted as relay-paid)", async () => {
    const r = await passes(needed(USDC_MINT, UP));
    assert.equal(r.ataCreatesByRelay.length, 0);
  });
  for (const [label, mint] of [
    ["YES mint of the named market", MA.yesMint],
    ["NO mint of the named market", MA.noMint],
    ["LP mint of the named market", MA.lpMint],
  ] as const) {
    it(`pass: ${label}`, async () => {
      await passes(needed(mint));
    });
  }
  it("mint of a market not named by any pow_markets instruction → not_allowed (index 0)", async () => {
    await notAllowed(needed(MB.yesMint), 0);
  });
  it("random mint → not_allowed", async () => {
    await notAllowed(needed(Keypair.generate().publicKey), 0);
  });
  it("owner = another wallet (relay pays rent for someone else) → not_allowed", async () => {
    await notAllowed([ataCreate(RELAY.publicKey, OTHER.publicKey, USDC_MINT), buyOk()], 0);
  });
  it("owner = relay → not_allowed", async () => {
    await notAllowed([ataCreate(RELAY.publicKey, RELAY.publicKey, USDC_MINT), buyOk()], 0);
  });
  it("associated_token not the ATA of (owner, mint) → not_allowed", async () => {
    await notAllowed(needed(USDC_MINT, RELAY.publicKey, { ata: ata(UP, MA.yesMint) }), 0);
    await notAllowed(needed(USDC_MINT, RELAY.publicKey, { ata: Keypair.generate().publicKey }), 0);
  });
  it("token program = Token-2022 (and its ATA) → not_allowed", async () => {
    await notAllowed(
      needed(USDC_MINT, RELAY.publicKey, { tokenProgram: TOKEN_2022_PROGRAM_ID }),
      0,
    );
  });
  it("system_program slot wrong → not_allowed", async () => {
    const i = ataCreate(RELAY.publicKey, UP, USDC_MINT);
    i.keys[4] = { pubkey: Keypair.generate().publicKey, isSigner: false, isWritable: false };
    await notAllowed([i, buyOk()], 0);
  });
  for (const [label, data] of [
    ["Create (empty data)", Buffer.alloc(0)],
    ["Create ([0])", Buffer.from([0])],
    ["RecoverNested ([2])", Buffer.from([2])],
    ["CreateIdempotent with trailing byte ([1, 0])", Buffer.from([1, 0])],
    ["unknown ([9])", Buffer.from([9])],
  ] as const) {
    it(`${label} → not_allowed`, async () => {
      await notAllowed(needed(USDC_MINT, RELAY.publicKey, { data }), 0);
    });
  }
  it("payer = a third key (would be a 3rd signer) → refused", async () => {
    const r = await run([ataCreate(OTHER.publicKey, UP, USDC_MINT), buyOk()]);
    assert.ok(isRefusal(r));
    assert.equal(r.status, 400);
  });
});

// ================================================================ Compute Budget

describe("§4 Compute Budget", () => {
  it("SetComputeUnitLimit 1_400_000 passes (cuLimit = 1_400_000); 1_400_001 → not_allowed (ruling 30)", async () => {
    const r = await passes([cu.limit(1_400_000), buyOk()]);
    assert.equal(r.cuLimit, 1_400_000);
    await notAllowed([cu.limit(1_400_001), buyOk()], 0);
  });
  it("SetComputeUnitPrice = max (5_000) passes (cuPrice = 5_000); 5_001 → not_allowed", async () => {
    const r = await passes([cu.price(5_000), buyOk()]);
    assert.equal(r.cuPrice, 5_000);
    await notAllowed([cu.price(5_001), buyOk()], 0);
  });
  it("the price cap follows ctx.maxCuPrice (0 → any price > 0 refused)", async () => {
    const ctx = await checkContext({ maxCuPrice: 0 });
    await passes([cu.price(0), buyOk()], ctx);
    await notAllowed([cu.price(1), buyOk()], 0, ctx);
  });
  it("SetComputeUnitPrice u64::MAX → not_allowed", async () => {
    await notAllowed([cu.price(U64_MAX), buyOk()], 0);
  });
  it("two SetComputeUnitLimit → not_allowed (even both small)", async () => {
    await notAllowed([cu.limit(100_000), cu.limit(100_000), buyOk()]);
  });
  it("two SetComputeUnitPrice → not_allowed (even both 0)", async () => {
    await notAllowed([cu.price(0), cu.price(0), buyOk()]);
  });
  it("RequestHeapFrame → not_allowed", async () => {
    await notAllowed([cu.heap(256 * 1024), buyOk()], 0);
  });
  it("SetLoadedAccountsDataSizeLimit → not_allowed", async () => {
    await notAllowed([cu.loadedAccounts(64 * 1024), buyOk()], 0);
  });
  it("Compute Budget with truncated data → not_allowed", async () => {
    await notAllowed(
      [
        new TransactionInstruction({
          programId: ComputeBudgetProgram.programId,
          keys: [],
          data: Buffer.from([2, 1]),
        }),
        buyOk(),
      ],
      0,
    );
  });
  it("without SetComputeUnitLimit: cuLimit = 200_000 × non-Compute-Budget instructions", async () => {
    const r = await passes([cu.price(1), ataCreate(RELAY.publicKey, UP, USDC_MINT), buyOk()]);
    assert.equal(r.cuLimit, 400_000);
    assert.equal(r.cuPrice, 1);
    const r0 = await passes([buyOk()]);
    assert.equal(r0.cuLimit, 200_000);
    assert.equal(r0.cuPrice, 0);
  });
  it("without SetComputeUnitLimit: capped at 1_400_000 (8 non-CB instructions)", async () => {
    const ixs = [
      ataCreate(RELAY.publicKey, UP, USDC_MINT),
      ataCreate(RELAY.publicKey, UP, MA.yesMint),
      ...Array.from({ length: 6 }, (_, i) => ix.mergeSet(UP, MA, BigInt(i + 1))),
    ];
    const r = await passes(ixs);
    assert.equal(r.cuLimit, 1_400_000);
  });
});

// ================================================================ step 7: relay position

describe("§3 step 7 and §13 ruling 8: relay key only as fee payer and CreateIdempotent payer", () => {
  it("relay as ATA payer passes", async () => {
    await passes([ataCreate(RELAY.publicKey, UP, USDC_MINT), buyOk()]);
  });
  it("Compute Budget instruction carrying the relay as an account → not_allowed at step 6 (index 0)", async () => {
    const c = cu.limit(200_000);
    c.keys.push({ pubkey: RELAY.publicKey, isSigner: false, isWritable: true });
    await notAllowed([c, buyOk()], 0);
  });
  it("Compute Budget instruction carrying any account → not_allowed (index 0)", async () => {
    const c = cu.price(1);
    c.keys.push({ pubkey: Keypair.generate().publicKey, isSigner: false, isWritable: false });
    await notAllowed([c, buyOk()], 0);
  });
  it("CreateIdempotent with the relay appended as a 7th account → not_allowed (index 0)", async () => {
    await notAllowed(
      [
        ataCreate(RELAY.publicKey, UP, USDC_MINT, {
          extra: [{ pubkey: RELAY.publicKey, isSigner: false, isWritable: true }],
        }),
        buyOk(),
      ],
      0,
    );
  });
  it("CreateIdempotent with a random 7th account → not_allowed (index 0)", async () => {
    await notAllowed(
      [
        ataCreate(RELAY.publicKey, UP, USDC_MINT, {
          extra: [{ pubkey: Keypair.generate().publicKey, isSigner: false, isWritable: false }],
        }),
        buyOk(),
      ],
      0,
    );
  });
  it("CreateIdempotent with only 5 accounts (token program dropped) → not_allowed (index 0)", async () => {
    const a = ataCreate(RELAY.publicKey, UP, USDC_MINT);
    a.keys = a.keys.slice(0, 5);
    await notAllowed([a, buyOk()], 0);
  });
  it("relay key duplicated at another static index and used in a buy slot → refused", async () => {
    const tx = unsigned([buyOk()]); // legacy: staticAccountKeys is the live array
    const keys = tx.message.staticAccountKeys;
    const vaultIdx = keys.findIndex((k) => k.equals(MA.vault));
    assert.ok(vaultIdx > 1);
    keys[vaultIdx] = RELAY.publicKey;
    const r = await run([], undefined, resign(tx, U));
    assert.ok(isRefusal(r), "duplicate relay key must be refused");
    assert.equal(r.status, 400);
  });
  it("user key duplicated at another static index → refused", async () => {
    const tx = unsigned([buyOk()]);
    const keys = tx.message.staticAccountKeys;
    const i = keys.findIndex((k) => k.equals(ata(UP, USDC_MINT)));
    keys[i] = UP;
    const r = await run([], undefined, resign(tx, U));
    assert.ok(isRefusal(r));
    assert.equal(r.status, 400);
  });
  it("instruction account index out of range → refused 400, no throw", async () => {
    const tx = unsigned([buyOk()], { version: 0 });
    tx.message.compiledInstructions[0]!.accountKeyIndexes[3] = 250;
    const r = await run([], undefined, resign(tx, U));
    assert.ok(isRefusal(r));
    assert.equal(r.status, 400);
  });
});

// ================================================================ §13 ruling 2

describe("§13 ruling 2: at least one pow_markets instruction (no_program_instruction)", () => {
  async function noProgram(ixs: TransactionInstruction[]) {
    const r = await run(ixs);
    assert.ok(isRefusal(r), "expected a refusal, got a pass");
    assert.equal(r.status, 400, JSON.stringify(r));
    assert.equal(r.error, "not_allowed", JSON.stringify(r));
    assert.equal(r.reason, "no_program_instruction", JSON.stringify(r));
  }
  it("only a user-paid USDC ATA create → refused", async () => {
    await noProgram([ataCreate(UP, UP, USDC_MINT)]);
  });
  it("only Compute Budget (with a user-paid create to make U a signer) → refused", async () => {
    await noProgram([cu.limit(200_000), cu.price(1), ataCreate(UP, UP, USDC_MINT)]);
  });
  it("one pow_markets instruction is enough (merge_set) → passes", async () => {
    await passes([ataCreate(RELAY.publicKey, UP, USDC_MINT), ix.mergeSet(UP, MA, 1n)]);
  });
});

// ================================================================ marketsReferenced

describe("marketsReferenced", () => {
  it("returns each market named by a pow_markets instruction once; ignores other programs", async () => {
    const c = await checkContext();
    const refs = (ixs: TransactionInstruction[]) =>
      check
        .marketsReferenced(unsigned(ixs), { programId: c.programId, coder: c.coder })
        .map((k) => k.toBase58())
        .sort();
    assert.deepEqual(refs([buyOk(), ix.mergeSet(UP, MA, 1n)]), [MA.address.toBase58()]);
    assert.deepEqual(
      refs([ix.redeem(UP, MA, 1n, 1n), ix.redeem(UP, MB, 1n, 1n), cu.limit(1)]),
      [MA.address.toBase58(), MB.address.toBase58()].sort(),
    );
    assert.deepEqual(refs([ataCreate(RELAY.publicKey, UP, USDC_MINT), cu.limit(1)]), []);
  });
});

// sanity: the fixtures the cells rely on
describe("fixture sanity", () => {
  it("markets map has A and B; FIELDS_A trading", async () => {
    const m = await marketsMap();
    assert.ok(m.has(MA.address.toBase58()) && m.has(MB.address.toBase58()));
    assert.equal(FIELDS_A.status, "Trading");
  });
});
