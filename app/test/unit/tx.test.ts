// src/lib/tx.ts — docs/webapp.md §5.3–§5.7, W7, W8; account lists decoded back through the IDL coder and
// compared with SPEC §7.1/§7.3/§7.4. Order in each list: [SetComputeUnitLimit if cuLimit], CreateIdempotent
// for each needed ATA not in existingAtas (payer = feePayer, owner = user), the program ix(s), then merge_set.
import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import {
  PublicKey,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from "@solana/web3.js";
import * as X from "../helpers/chain.ts";

type Tx = typeof import("../../src/lib/tx.ts");
let tx: Tx;
before(async () => {
  tx = await import("../../src/lib/tx.ts");
});

const coder = X.testCoder();
const ID = 12n;
const MARKET = X.expMarket(ID);
const M = { address: MARKET, market_id: ID };
const P = X.expMarketPdas(MARKET);
const user = X.USER.publicKey;
const relay = X.RELAY.publicKey;
const A = {
  usdc: X.expAta(user, X.USDC_MINT),
  yes: X.expAta(user, P.yesMint),
  no: X.expAta(user, P.noMint),
  lp: X.expAta(user, P.lpMint),
};
const ALL = new Set([A.usdc, A.yes, A.no, A.lp].map((k) => k.toBase58()));
const has = (...ks: PublicKey[]) => new Set(ks.map((k) => k.toBase58()));
const MINT_OF: Record<string, PublicKey> = {
  [A.usdc.toBase58()]: X.USDC_MINT,
  [A.yes.toBase58()]: P.yesMint,
  [A.no.toBase58()]: P.noMint,
  [A.lp.toBase58()]: P.lpMint,
};

function ctx(o: { existing?: Set<string>; feePayer?: PublicKey; cuLimit?: number } = {}) {
  return {
    programId: X.PROGRAM_ID,
    usdcMint: X.USDC_MINT,
    coder,
    feePayer: o.feePayer ?? relay,
    user,
    existingAtas: o.existing ?? ALL,
    ...(o.cuLimit !== undefined ? { cuLimit: o.cuLimit } : {}),
  };
}

/** SPEC §7 account lists (names), which the IDL must also follow. */
const SPEC_ACCOUNTS: Record<string, string[]> = {
  buy: [
    "user",
    "config",
    "market",
    "yes_mint",
    "no_mint",
    "vault",
    "pool_yes",
    "pool_no",
    "fee_vault",
    "user_usdc",
    "user_outcome",
    "token_program",
  ],
  sell: [
    "user",
    "config",
    "market",
    "yes_mint",
    "no_mint",
    "vault",
    "pool_yes",
    "pool_no",
    "fee_vault",
    "user_usdc",
    "user_outcome",
    "token_program",
  ],
  add_liquidity: [
    "user",
    "config",
    "market",
    "yes_mint",
    "no_mint",
    "lp_mint",
    "vault",
    "pool_yes",
    "pool_no",
    "user_usdc",
    "user_yes",
    "user_no",
    "user_lp",
    "token_program",
  ],
  remove_liquidity: [
    "user",
    "market",
    "yes_mint",
    "no_mint",
    "lp_mint",
    "pool_yes",
    "pool_no",
    "user_lp",
    "user_yes",
    "user_no",
    "token_program",
  ],
  merge_set: [
    "user",
    "market",
    "yes_mint",
    "no_mint",
    "vault",
    "user_yes",
    "user_no",
    "user_usdc",
    "token_program",
  ],
  redeem: [
    "user",
    "market",
    "yes_mint",
    "no_mint",
    "vault",
    "user_yes",
    "user_no",
    "user_usdc",
    "token_program",
  ],
  dispute: [
    "disputer",
    "config",
    "market",
    "bond_escrow",
    "usdc_mint",
    "disputer_usdc",
    "token_program",
    "system_program",
  ],
};

function expectedKey(name: string, side: "yes" | "no" | null): PublicKey {
  switch (name) {
    case "user":
    case "disputer":
      return user;
    case "config":
      return X.expConfig();
    case "market":
      return MARKET;
    case "yes_mint":
      return P.yesMint;
    case "no_mint":
      return P.noMint;
    case "lp_mint":
      return P.lpMint;
    case "vault":
      return P.vault;
    case "pool_yes":
      return P.poolYes;
    case "pool_no":
      return P.poolNo;
    case "bond_escrow":
      return P.bondEscrow;
    case "fee_vault":
      return X.expFeeVault();
    case "usdc_mint":
      return X.USDC_MINT;
    case "user_usdc":
    case "disputer_usdc":
      return A.usdc;
    case "user_yes":
      return A.yes;
    case "user_no":
      return A.no;
    case "user_lp":
      return A.lp;
    case "user_outcome":
      return side === "no" ? A.no : A.yes;
    case "token_program":
      return X.TOKEN_PROGRAM;
    case "system_program":
      return X.SYSTEM_PROGRAM;
  }
  throw new Error(`no expectation for account ${name}`);
}

/** Decode a program ix and check name, args and every account (pubkey + IDL signer/writable flags, IDL order). */
function checkProgramIx(
  ix: TransactionInstruction,
  name: string,
  args: Record<string, unknown>,
  side: "yes" | "no" | null = null,
) {
  assert.equal(ix.programId.toBase58(), X.PROGRAM_ID.toBase58(), `${name}: program id`);
  const d = X.decodeIx(ix);
  assert.equal(d.name, name);
  assert.deepEqual(d.args, args, `${name}: args`);
  const idlIx = X.IDL.instructions.find((i) => i.name === name)!;
  assert.deepEqual(
    idlIx.accounts.map((a) => a.name),
    SPEC_ACCOUNTS[name],
    `${name}: IDL order differs from SPEC §7`,
  );
  assert.equal(ix.keys.length, idlIx.accounts.length, `${name}: account count`);
  idlIx.accounts.forEach((a, i) => {
    const k = ix.keys[i]!;
    assert.equal(
      k.pubkey.toBase58(),
      expectedKey(a.name, side).toBase58(),
      `${name}.${a.name} (#${i})`,
    );
    assert.equal(k.isSigner, !!a.signer, `${name}.${a.name} signer flag`);
    assert.equal(k.isWritable, !!a.writable, `${name}.${a.name} writable flag`);
  });
}

/** Check a CreateIdempotent and return the ATA it creates. */
function checkCreate(ix: TransactionInstruction, payer: PublicKey): string {
  assert.equal(
    ix.programId.toBase58(),
    X.ATA_PROGRAM.toBase58(),
    "expected an ATA program instruction",
  );
  assert.deepEqual([...ix.data], [1], "CreateIdempotent (instruction 1), never Create (0)");
  assert.equal(ix.keys.length, 6);
  const [p, ata, owner, mint, sys, tok] = ix.keys as [any, any, any, any, any, any];
  assert.equal(p.pubkey.toBase58(), payer.toBase58(), "payer = feePayer");
  assert.ok(p.isSigner && p.isWritable);
  assert.ok(ata.isWritable && !ata.isSigner);
  assert.equal(owner.pubkey.toBase58(), user.toBase58(), "owner = user");
  const want = MINT_OF[ata.pubkey.toBase58()];
  assert.ok(want, `creates an unexpected account ${ata.pubkey.toBase58()}`);
  assert.equal(mint.pubkey.toBase58(), want.toBase58());
  assert.equal(sys.pubkey.toBase58(), X.SYSTEM_PROGRAM.toBase58());
  assert.equal(tok.pubkey.toBase58(), X.TOKEN_PROGRAM.toBase58());
  return ata.pubkey.toBase58();
}

/** Split a list into [creates…] and the rest; check creates; return the set of created ATAs. */
function creates(
  ixs: TransactionInstruction[],
  payer: PublicKey,
): { made: string[]; rest: TransactionInstruction[] } {
  let i = 0;
  const made: string[] = [];
  while (i < ixs.length && ixs[i]!.programId.equals(X.ATA_PROGRAM))
    made.push(checkCreate(ixs[i++]!, payer));
  assert.equal(new Set(made).size, made.length, "an ATA is created twice");
  return { made: made.sort(), rest: ixs.slice(i) };
}
const sortedB58 = (...ks: PublicKey[]) => ks.map((k) => k.toBase58()).sort();

function onlyAllowedPrograms(ixs: TransactionInstruction[]) {
  const ok = new Set([X.PROGRAM_ID, X.ATA_PROGRAM, X.COMPUTE_BUDGET].map((k) => k.toBase58()));
  for (const ix of ixs)
    assert.ok(ok.has(ix.programId.toBase58()), `W7: top-level program ${ix.programId.toBase58()}`);
}

describe("appPrograms / messagesEqual", () => {
  it("appPrograms = [programId, ATA program, Compute Budget]", () => {
    assert.deepEqual(
      tx.appPrograms(X.PROGRAM_ID).map((k) => k.toBase58()),
      [X.PROGRAM_ID.toBase58(), X.ATA_PROGRAM.toBase58(), X.COMPUTE_BUDGET.toBase58()],
    );
  });
  it("messagesEqual compares every byte and the length", () => {
    assert.equal(tx.messagesEqual(Uint8Array.from([1, 2, 3]), Uint8Array.from([1, 2, 3])), true);
    assert.equal(tx.messagesEqual(new Uint8Array(0), new Uint8Array(0)), true);
    assert.equal(tx.messagesEqual(Uint8Array.from([1, 2, 3]), Uint8Array.from([1, 2, 4])), false);
    assert.equal(
      tx.messagesEqual(Uint8Array.from([1, 2, 3]), Uint8Array.from([1, 2, 3, 0])),
      false,
    );
    assert.equal(
      tx.messagesEqual(Uint8Array.from([1, 2, 3, 0]), Uint8Array.from([1, 2, 3])),
      false,
    );
    assert.equal(tx.messagesEqual(Uint8Array.from([9, 2, 3]), Uint8Array.from([1, 2, 3])), false);
  });
});

describe("buildBuyIxs (§5.3: buy needs the side ATA; merge_set needs USDC, YES, NO)", () => {
  for (const side of ["yes", "no"] as const) {
    it(`${side}: all ATAs exist → just buy`, () => {
      const ixs = tx.buildBuyIxs(ctx(), M, side, 20_000_000n, 41_234_567n, 0n);
      assert.equal(ixs.length, 1);
      checkProgramIx(ixs[0]!, "buy", { side, amount_in: 20_000_000n, min_out: 41_234_567n }, side);
    });
    it(`${side}: no ATAs → creates exactly the side ATA, then buy`, () => {
      const ixs = tx.buildBuyIxs(ctx({ existing: new Set() }), M, side, 20_000_000n, 1n, 0n);
      const { made, rest } = creates(ixs, relay);
      assert.deepEqual(made, sortedB58(side === "yes" ? A.yes : A.no));
      assert.equal(rest.length, 1);
      checkProgramIx(rest[0]!, "buy", { side, amount_in: 20_000_000n, min_out: 1n }, side);
    });
  }
  it("auto-merge appended after buy with the given amount (W8: only inside the signed tx)", () => {
    const ixs = tx.buildBuyIxs(
      ctx({ existing: has(A.usdc, A.no) }),
      M,
      "yes",
      20_000_000n,
      40_000_000n,
      30_000_000n,
    );
    const { made, rest } = creates(ixs, relay);
    assert.deepEqual(made, sortedB58(A.yes));
    assert.equal(rest.length, 2);
    checkProgramIx(
      rest[0]!,
      "buy",
      { side: "yes", amount_in: 20_000_000n, min_out: 40_000_000n },
      "yes",
    );
    checkProgramIx(rest[1]!, "merge_set", { amount: 30_000_000n });
  });
  it("merge with nothing existing creates USDC, YES and NO once each", () => {
    const ixs = tx.buildBuyIxs(ctx({ existing: new Set() }), M, "no", 5_000_000n, 9_000_000n, 1n);
    const { made, rest } = creates(ixs, relay);
    assert.deepEqual(made, sortedB58(A.usdc, A.yes, A.no));
    assert.deepEqual(
      rest.map((i) => X.decodeIx(i).name),
      ["buy", "merge_set"],
    );
  });
  it("cuLimit → SetComputeUnitLimit first; fee payer = the user when the relay is off", () => {
    const ixs = tx.buildBuyIxs(
      ctx({ existing: new Set(), feePayer: user, cuLimit: 200_000 }),
      M,
      "yes",
      1_000_000n,
      1n,
      0n,
    );
    assert.equal(ixs[0]!.programId.toBase58(), X.COMPUTE_BUDGET.toBase58());
    assert.equal(ixs[0]!.data[0], 2, "SetComputeUnitLimit");
    assert.equal(Buffer.from(ixs[0]!.data).readUInt32LE(1), 200_000);
    const { made, rest } = creates(ixs.slice(1), user);
    assert.deepEqual(made, sortedB58(A.yes));
    assert.equal(rest.length, 1);
  });
  it("no compute budget instruction without cuLimit", () => {
    for (const ix of tx.buildBuyIxs(ctx({ existing: new Set() }), M, "yes", 1_000_000n, 1n, 5n))
      assert.ok(!ix.programId.equals(X.COMPUTE_BUDGET));
  });
});

describe("buildSellIxs (sell needs USDC)", () => {
  for (const side of ["yes", "no"] as const) {
    it(side, () => {
      const ixs = tx.buildSellIxs(
        ctx({ existing: has(A.yes, A.no) }),
        M,
        side,
        9_870_000n,
        20_100_000n,
      );
      const { made, rest } = creates(ixs, relay);
      assert.deepEqual(made, sortedB58(A.usdc));
      assert.equal(rest.length, 1);
      checkProgramIx(rest[0]!, "sell", { side, amount_out: 9_870_000n, max_in: 20_100_000n }, side);
    });
  }
});

describe("buildAddLiquidityIxs (needs YES, NO, LP)", () => {
  it("creates the missing ones and sets all three guards", () => {
    const ixs = tx.buildAddLiquidityIxs(
      ctx({ existing: has(A.usdc) }),
      M,
      10_000_000n,
      9_100_000n,
      10_000_000n,
      8_600_000n,
    );
    const { made, rest } = creates(ixs, relay);
    assert.deepEqual(made, sortedB58(A.yes, A.no, A.lp));
    assert.equal(rest.length, 1);
    checkProgramIx(rest[0]!, "add_liquidity", {
      amount: 10_000_000n,
      min_shares: 9_100_000n,
      max_yes_in: 10_000_000n,
      max_no_in: 8_600_000n,
    });
  });
});

describe("buildRemoveLiquidityIxs (needs YES, NO; merge_set appended when mergeAmount > 0)", () => {
  it("without merge", () => {
    const ixs = tx.buildRemoveLiquidityIxs(
      ctx({ existing: has(A.usdc, A.lp) }),
      M,
      5_000_000n,
      4_900_000n,
      4_100_000n,
      0n,
    );
    const { made, rest } = creates(ixs, relay);
    assert.deepEqual(made, sortedB58(A.yes, A.no));
    assert.equal(rest.length, 1);
    checkProgramIx(rest[0]!, "remove_liquidity", {
      shares: 5_000_000n,
      min_yes_out: 4_900_000n,
      min_no_out: 4_100_000n,
    });
  });
  it("with merge", () => {
    const ixs = tx.buildRemoveLiquidityIxs(
      ctx({ existing: has(A.lp) }),
      M,
      5_000_000n,
      4_900_000n,
      4_100_000n,
      4_100_000n,
    );
    const { made, rest } = creates(ixs, relay);
    assert.deepEqual(made, sortedB58(A.usdc, A.yes, A.no));
    assert.equal(rest.length, 2);
    checkProgramIx(rest[0]!, "remove_liquidity", {
      shares: 5_000_000n,
      min_yes_out: 4_900_000n,
      min_no_out: 4_100_000n,
    });
    checkProgramIx(rest[1]!, "merge_set", { amount: 4_100_000n });
  });
});

describe("buildMergeIxs", () => {
  it("merge_set alone (needs USDC, YES, NO)", () => {
    const ixs = tx.buildMergeIxs(ctx({ existing: has(A.yes, A.no) }), M, 3_000_000n);
    const { made, rest } = creates(ixs, relay);
    assert.deepEqual(made, sortedB58(A.usdc));
    assert.equal(rest.length, 1);
    checkProgramIx(rest[0]!, "merge_set", { amount: 3_000_000n });
  });
});

describe("buildClaimIxs (§5.5: [creates] remove_liquidity(all LP) if LP, then redeem(all yes, all no))", () => {
  it("YES/NO holder without LP", () => {
    const ixs = tx.buildClaimIxs(
      ctx({ existing: has(A.yes) }),
      M,
      { yes: 47_600_000n, no: 3_000_000n, lp: 0n },
      null,
    );
    const { made, rest } = creates(ixs, relay);
    assert.deepEqual(made, sortedB58(A.usdc, A.no));
    assert.equal(rest.length, 1);
    checkProgramIx(rest[0]!, "redeem", { yes_amount: 47_600_000n, no_amount: 3_000_000n });
  });
  it("only one side held: both user_yes and user_no are still passed (and created if missing)", () => {
    const ixs = tx.buildClaimIxs(
      ctx({ existing: has(A.usdc, A.no) }),
      M,
      { yes: 0n, no: 3_000_001n, lp: 0n },
      null,
    );
    const { made, rest } = creates(ixs, relay);
    assert.deepEqual(made, sortedB58(A.yes));
    checkProgramIx(rest[0]!, "redeem", { yes_amount: 0n, no_amount: 3_000_001n });
  });
  it("LP holder: remove_liquidity(all LP, guards) then redeem, never more than guaranteed", () => {
    const h = { yes: 2_000_000n, no: 0n, lp: 9_000_000n };
    const g = { minYesOut: 8_000_000n, minNoOut: 7_000_000n };
    const ixs = tx.buildClaimIxs(ctx(), M, h, g);
    assert.equal(ixs.length, 2);
    checkProgramIx(ixs[0]!, "remove_liquidity", {
      shares: 9_000_000n,
      min_yes_out: 8_000_000n,
      min_no_out: 7_000_000n,
    });
    const r = X.decodeIx(ixs[1]!);
    assert.equal(r.name, "redeem");
    const ya = r.args.yes_amount as bigint,
      na = r.args.no_amount as bigint;
    assert.ok(ya >= h.yes && ya <= h.yes + g.minYesOut, `yes_amount ${ya}`);
    assert.ok(na >= h.no && na <= h.no + g.minNoOut, `no_amount ${na}`);
    assert.ok(ya + na > 0n);
  });
  it("never contains merge_set (redeem handles both sides in Finalized markets, W8)", () => {
    const ixs = tx.buildClaimIxs(
      ctx({ existing: new Set() }),
      M,
      { yes: 5n, no: 5n, lp: 0n },
      null,
    );
    for (const ix of ixs)
      if (ix.programId.equals(X.PROGRAM_ID)) assert.notEqual(X.decodeIx(ix).name, "merge_set");
  });
});

describe("buildDisputeIxs (§5.7: [CreateIdempotent USDC if missing] dispute())", () => {
  it("USDC exists", () => {
    const ixs = tx.buildDisputeIxs(ctx(), M);
    assert.equal(ixs.length, 1);
    checkProgramIx(ixs[0]!, "dispute", {});
  });
  it("USDC missing", () => {
    const ixs = tx.buildDisputeIxs(ctx({ existing: new Set() }), M);
    const { made, rest } = creates(ixs, relay);
    assert.deepEqual(made, sortedB58(A.usdc));
    assert.equal(rest.length, 1);
    checkProgramIx(rest[0]!, "dispute", {});
  });
});

describe("W7: only pow_markets, ATA and Compute Budget instructions — never System or SPL Token", () => {
  it("every builder, every ATA situation, with and without cuLimit", () => {
    for (const existing of [new Set<string>(), ALL]) {
      for (const cu of [undefined, 300_000]) {
        const c = ctx({ existing, ...(cu ? { cuLimit: cu } : {}) });
        const lists = [
          tx.buildBuyIxs(c, M, "yes", 1_000_000n, 1n, 1n),
          tx.buildSellIxs(c, M, "no", 1_000_000n, 2_000_000n),
          tx.buildAddLiquidityIxs(c, M, 1_000_000n, 1n, 1_000_000n, 1_000_000n),
          tx.buildRemoveLiquidityIxs(c, M, 1_000_000n, 1n, 1n, 1n),
          tx.buildMergeIxs(c, M, 1n),
          tx.buildClaimIxs(c, M, { yes: 1n, no: 1n, lp: 1_000n }, { minYesOut: 1n, minNoOut: 1n }),
          tx.buildDisputeIxs(c, M),
        ];
        for (const l of lists) {
          onlyAllowedPrograms(l);
          if (cu) assert.ok(l[0]!.programId.equals(X.COMPUTE_BUDGET));
          assert.ok(l.filter((i) => i.programId.equals(X.COMPUTE_BUDGET)).length <= 1);
        }
      }
    }
  });
});

describe("packClaims (§5.5: as many markets per tx as fit in 1232 bytes, no lookup tables)", () => {
  const BH = "4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY"; // any base58 32-byte value
  function items(count: number, withLp: (i: number) => boolean) {
    const out: TransactionInstruction[][] = [];
    for (let i = 0; i < count; i++) {
      const id = 100n + BigInt(i);
      const m = { address: X.expMarket(id), market_id: id };
      const pd = X.expMarketPdas(m.address);
      const ex = new Set(
        [
          A.usdc,
          X.expAta(user, pd.yesMint),
          X.expAta(user, pd.noMint),
          X.expAta(user, pd.lpMint),
        ].map((k) => k.toBase58()),
      );
      const c = { ...ctx(), existingAtas: ex };
      out.push(
        withLp(i)
          ? tx.buildClaimIxs(
              c,
              m,
              { yes: 1_000_000n, no: 2_000_000n, lp: 3_000_000n },
              { minYesOut: 1n, minNoOut: 1n },
            )
          : tx.buildClaimIxs(c, m, { yes: 1_000_000n, no: 0n, lp: 0n }, null),
      );
    }
    return out;
  }
  const size = (ixs: TransactionInstruction[], legacy: boolean): number => {
    try {
      const msg = new TransactionMessage({
        payerKey: relay,
        recentBlockhash: BH,
        instructions: ixs,
      });
      return new VersionedTransaction(
        legacy ? msg.compileToLegacyMessage() : msg.compileToV0Message(),
      ).serialize().length;
    } catch {
      return Infinity;
    }
  };
  const same = (a: TransactionInstruction, b: TransactionInstruction) =>
    a.programId.equals(b.programId) &&
    Buffer.from(a.data).equals(Buffer.from(b.data)) &&
    a.keys.length === b.keys.length &&
    a.keys.every((k, i) => k.pubkey.equals(b.keys[i]!.pubkey));

  for (const [name, n, lp] of [
    ["3 redeem-only markets", 3, () => false],
    ["9 redeem-only markets", 9, () => false],
    ["7 markets, every other with LP", 7, (i: number) => i % 2 === 0],
  ] as [string, number, (i: number) => boolean][]) {
    it(name, () => {
      const its = items(n, lp);
      const txs = tx.packClaims(ctx(), its, BH);
      assert.ok(txs.length >= 1);
      let g = 0;
      for (const [ti, t] of txs.entries()) {
        assert.ok(t instanceof VersionedTransaction);
        const bytes = t.serialize().length;
        assert.ok(bytes <= 1232, `tx ${ti} is ${bytes} bytes`);
        const msg = t.message;
        assert.equal((msg.addressTableLookups ?? []).length, 0, "no lookup tables");
        assert.equal(msg.recentBlockhash, BH);
        assert.equal(msg.staticAccountKeys[0]!.toBase58(), relay.toBase58(), "fee payer first");
        const userIdx = msg.staticAccountKeys.findIndex((k) => k.equals(user));
        assert.ok(
          userIdx >= 0 && userIdx < msg.header.numRequiredSignatures,
          "user is a required signer",
        );
        const got = TransactionMessage.decompile(msg).instructions;
        onlyAllowedPrograms(got);
        // whole items, in order
        let k = 0;
        const start = g;
        while (k < got.length) {
          const item = its[g];
          assert.ok(item, `tx ${ti} has extra instructions`);
          for (const ix of item)
            assert.ok(same(got[k++]!, ix), `tx ${ti}: item ${g} split or changed`);
          g++;
        }
        assert.ok(g > start, `tx ${ti} is empty`);
        // greedy: the next item would not have fitted
        if (ti < txs.length - 1) {
          const legacy = t.version === "legacy";
          assert.ok(
            size([...got, ...its[g]!], legacy) > 1232,
            `tx ${ti} could have taken item ${g}`,
          );
        }
      }
      assert.equal(g, its.length, "every item packed exactly once");
    });
  }
  it("three redeem-only claims fit in one transaction", () => {
    assert.equal(
      tx.packClaims(
        ctx(),
        items(3, () => false),
        BH,
      ).length,
      1,
    );
  });
});
