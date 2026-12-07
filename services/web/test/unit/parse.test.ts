// docs/webapp.md §4.4 (W11): the pure extractFlows on constructed jsonParsed transactions. Per
// top-level pow_markets instruction: USDC into {vault, fee_vault, bond_escrow} → paid by the source's
// owner; USDC out of vault/bond_escrow → received by the destination's owner; USDC between our own
// accounts ignored; YES burned in `redeem` → yes_redeemed; `volume` = buy amount_in / sell amount_out.
// Failed tx → no flows; pow_markets reached only by CPI → unsupported_cpi, no flows.
// One flow row per (signature, ix_index, owner, kind) (the `flows` primary key), so movements of one
// kind by one owner inside one instruction are summed.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { PublicKey } from "@solana/web3.js";
import { extractFlows } from "../../src/indexer/parse.ts";
import { PROGRAM_ID } from "../../../common/test/helpers/env.ts";
import { USDC_MINT, coder } from "../helpers/web.ts";
import {
  FEE_VAULT,
  OTHER_MINT,
  ix,
  marketKeys,
  marketTokens,
  parsedTx,
  party,
  partyTokens,
  type MarketKeys,
  type Party,
} from "../helpers/parsed-tx.ts";

const M7 = marketKeys(7n);
const M8 = marketKeys(8n);
const M9 = marketKeys(9n);
const ctx = {
  programId: PROGRAM_ID,
  usdcMint: USDC_MINT,
  coder,
  marketIdOf: (m: PublicKey) => [M7, M8, M9].find((k) => k.market.equals(m))?.id ?? null,
};
const alice = party();
const bob = party();
const admin = party();

type F = {
  ixIndex: number;
  owner: string;
  kind: string;
  amount: bigint;
  marketId: bigint;
  ix: string;
  signature: string;
  slot: number;
};
function run(tx: unknown, sig = "SIG1") {
  return extractFlows(tx as never, sig, ctx) as {
    failed: boolean;
    unsupportedCpi: boolean;
    flows: F[];
  };
}
/** Flows as "ix|owner|kind" → amount, asserting the (ix_index, owner, kind) key is unique. */
function table(flows: F[]): Record<string, bigint> {
  const out: Record<string, bigint> = {};
  for (const f of flows) {
    const k = `${f.ixIndex}|${f.owner}|${f.kind}`;
    assert.ok(!(k in out), `duplicate flow key ${k}`);
    out[k] = f.amount;
  }
  return out;
}
const o = (p: Party) => p.owner.toBase58();
const toks = (...ps: [Party, MarketKeys][]) => [
  ...ps.flatMap(([p, m]) => partyTokens(p, m)),
  ...new Set(ps.map(([, m]) => m)).values().flatMap((m) => marketTokens(m)),
];

describe("buy", () => {
  const tx = parsedTx({
    signer: alice.owner,
    slot: 1234,
    ixs: [
      {
        program: "pow",
        name: "buy",
        args: { side: { Yes: {} }, amount_in: 10_000_000n, min_out: 1n },
        accounts: ix.buy(alice, M7, "Yes"),
        inner: [
          {
            kind: "transfer",
            source: alice.usdc,
            destination: M7.vault,
            authority: alice.owner,
            amount: 9_950_000n,
          },
          {
            kind: "transfer",
            source: alice.usdc,
            destination: FEE_VAULT,
            authority: alice.owner,
            amount: 50_000n,
          },
          {
            kind: "mintTo",
            account: M7.poolYes,
            mint: M7.yesMint,
            authority: M7.market,
            amount: 9_950_000n,
          },
          {
            kind: "mintTo",
            account: M7.poolNo,
            mint: M7.noMint,
            authority: M7.market,
            amount: 9_950_000n,
          },
          {
            kind: "transfer",
            source: M7.poolYes,
            destination: alice.yes,
            authority: M7.market,
            amount: 18_000_000n,
          },
        ],
      },
    ],
    tokens: toks([alice, M7]),
  });
  it("paid = amount into vault + protocol fee into fee_vault; volume = amount_in", () => {
    const r = run(tx);
    assert.equal(r.failed, false);
    assert.equal(r.unsupportedCpi, false);
    assert.deepEqual(table(r.flows), {
      [`0|${o(alice)}|paid`]: 10_000_000n,
      [`0|${o(alice)}|volume`]: 10_000_000n,
    });
  });
  it("each flow carries signature, slot, market id and instruction name", () => {
    for (const f of run(tx, "SIGX").flows) {
      assert.equal(f.signature, "SIGX");
      assert.equal(f.slot, 1234);
      assert.equal(f.marketId, 7n);
      assert.equal(f.ix, "buy");
      assert.equal(typeof f.amount, "bigint");
    }
  });
  it("transferChecked is handled like transfer", () => {
    const tx2 = parsedTx({
      signer: alice.owner,
      ixs: [
        {
          program: "pow",
          name: "buy",
          args: { side: { No: {} }, amount_in: 3_000_000n, min_out: 1n },
          accounts: ix.buy(alice, M7, "No"),
          inner: [
            {
              kind: "transferChecked",
              source: alice.usdc,
              destination: M7.vault,
              authority: alice.owner,
              mint: USDC_MINT,
              amount: 3_000_000n,
            },
          ],
        },
      ],
      tokens: toks([alice, M7]),
    });
    assert.deepEqual(table(run(tx2).flows), {
      [`0|${o(alice)}|paid`]: 3_000_000n,
      [`0|${o(alice)}|volume`]: 3_000_000n,
    });
  });
  it("after a Compute Budget instruction the ix_index is the top-level index (1)", () => {
    const tx3 = parsedTx({
      signer: alice.owner,
      ixs: [
        { program: "compute", accounts: [], inner: [] },
        {
          program: "pow",
          name: "buy",
          args: { side: { Yes: {} }, amount_in: 2_000_000n, min_out: 1n },
          accounts: ix.buy(alice, M7, "Yes"),
          inner: [
            {
              kind: "transfer",
              source: alice.usdc,
              destination: M7.vault,
              authority: alice.owner,
              amount: 2_000_000n,
            },
          ],
        },
      ],
      tokens: toks([alice, M7]),
    });
    assert.deepEqual(table(run(tx3).flows), {
      [`1|${o(alice)}|paid`]: 2_000_000n,
      [`1|${o(alice)}|volume`]: 2_000_000n,
    });
  });
});

describe("sell", () => {
  function sellTx(dest: Party) {
    return parsedTx({
      signer: alice.owner,
      ixs: [
        {
          program: "pow",
          name: "sell",
          args: { side: { Yes: {} }, amount_out: 4_000_000n, max_in: 9_000_000n },
          accounts: ix.sell(alice, M7, "Yes", dest.usdc),
          inner: [
            {
              kind: "transfer",
              source: alice.yes,
              destination: M7.poolYes,
              authority: alice.owner,
              amount: 8_000_000n,
            },
            {
              kind: "burn",
              account: M7.poolYes,
              mint: M7.yesMint,
              authority: M7.market,
              amount: 4_030_000n,
            },
            {
              kind: "burn",
              account: M7.poolNo,
              mint: M7.noMint,
              authority: M7.market,
              amount: 4_030_000n,
            },
            {
              kind: "transfer",
              source: M7.vault,
              destination: dest.usdc,
              authority: M7.market,
              amount: 4_000_000n,
            },
            {
              kind: "transfer",
              source: M7.vault,
              destination: FEE_VAULT,
              authority: M7.market,
              amount: 30_000n,
            },
          ],
        },
      ],
      tokens: toks([alice, M7], [bob, M7]),
    });
  }
  it("received = vault → seller's USDC; vault → fee_vault ignored; volume = amount_out; pool burns are not yes_redeemed", () => {
    assert.deepEqual(table(run(sellTx(alice)).flows), {
      [`0|${o(alice)}|received`]: 4_000_000n,
      [`0|${o(alice)}|volume`]: 4_000_000n,
    });
  });
  it("USDC sent to another owner's account → received by that owner", () => {
    const t = table(run(sellTx(bob)).flows);
    assert.equal(t[`0|${o(bob)}|received`], 4_000_000n);
    assert.equal(t[`0|${o(alice)}|received`], undefined);
  });
});

describe("mint_set / merge_set", () => {
  it("mint_set: USDC into vault → paid", () => {
    const tx = parsedTx({
      signer: alice.owner,
      ixs: [
        {
          program: "pow",
          name: "mint_set",
          args: { amount: 5_000_000n },
          accounts: ix.mintSet(alice, M7),
          inner: [
            {
              kind: "transfer",
              source: alice.usdc,
              destination: M7.vault,
              authority: alice.owner,
              amount: 5_000_000n,
            },
            {
              kind: "mintTo",
              account: alice.yes,
              mint: M7.yesMint,
              authority: M7.market,
              amount: 5_000_000n,
            },
            {
              kind: "mintTo",
              account: alice.no,
              mint: M7.noMint,
              authority: M7.market,
              amount: 5_000_000n,
            },
          ],
        },
      ],
      tokens: toks([alice, M7]),
    });
    assert.deepEqual(table(run(tx).flows), { [`0|${o(alice)}|paid`]: 5_000_000n });
  });
  it("merge_set: vault → USDC → received; its YES burn is not yes_redeemed", () => {
    const tx = parsedTx({
      signer: alice.owner,
      ixs: [
        {
          program: "pow",
          name: "merge_set",
          args: { amount: 2_000_000n },
          accounts: ix.mergeSet(alice, M7),
          inner: [
            {
              kind: "burn",
              account: alice.yes,
              mint: M7.yesMint,
              authority: alice.owner,
              amount: 2_000_000n,
            },
            {
              kind: "burn",
              account: alice.no,
              mint: M7.noMint,
              authority: alice.owner,
              amount: 2_000_000n,
            },
            {
              kind: "transfer",
              source: M7.vault,
              destination: alice.usdc,
              authority: M7.market,
              amount: 2_000_000n,
            },
          ],
        },
      ],
      tokens: toks([alice, M7]),
    });
    assert.deepEqual(table(run(tx).flows), { [`0|${o(alice)}|received`]: 2_000_000n });
  });
  it("buy with auto-merge in one transaction: flows per instruction index", () => {
    const tx = parsedTx({
      signer: alice.owner,
      ixs: [
        {
          program: "pow",
          name: "buy",
          args: { side: { Yes: {} }, amount_in: 1_000_000n, min_out: 1n },
          accounts: ix.buy(alice, M7, "Yes"),
          inner: [
            {
              kind: "transfer",
              source: alice.usdc,
              destination: M7.vault,
              authority: alice.owner,
              amount: 1_000_000n,
            },
          ],
        },
        {
          program: "pow",
          name: "merge_set",
          args: { amount: 700_000n },
          accounts: ix.mergeSet(alice, M7),
          inner: [
            {
              kind: "burn",
              account: alice.yes,
              mint: M7.yesMint,
              authority: alice.owner,
              amount: 700_000n,
            },
            {
              kind: "burn",
              account: alice.no,
              mint: M7.noMint,
              authority: alice.owner,
              amount: 700_000n,
            },
            {
              kind: "transfer",
              source: M7.vault,
              destination: alice.usdc,
              authority: M7.market,
              amount: 700_000n,
            },
          ],
        },
      ],
      tokens: toks([alice, M7]),
    });
    assert.deepEqual(table(run(tx).flows), {
      [`0|${o(alice)}|paid`]: 1_000_000n,
      [`0|${o(alice)}|volume`]: 1_000_000n,
      [`1|${o(alice)}|received`]: 700_000n,
    });
  });
});

describe("liquidity", () => {
  it("add_liquidity: USDC into vault → paid", () => {
    const tx = parsedTx({
      signer: alice.owner,
      ixs: [
        {
          program: "pow",
          name: "add_liquidity",
          args: {
            amount: 20_000_000n,
            min_shares: 1n,
            max_yes_in: 20_000_000n,
            max_no_in: 20_000_000n,
          },
          accounts: ix.addLiquidity(alice, M7),
          inner: [
            {
              kind: "transfer",
              source: alice.usdc,
              destination: M7.vault,
              authority: alice.owner,
              amount: 20_000_000n,
            },
            {
              kind: "mintTo",
              account: alice.lp,
              mint: M7.lpMint,
              authority: M7.market,
              amount: 9_000_000n,
            },
          ],
        },
      ],
      tokens: toks([alice, M7]),
    });
    assert.deepEqual(table(run(tx).flows), { [`0|${o(alice)}|paid`]: 20_000_000n });
  });
  it("seed_liquidity: the admin's USDC into vault → paid by the admin", () => {
    const tx = parsedTx({
      signer: admin.owner,
      ixs: [
        {
          program: "pow",
          name: "seed_liquidity",
          args: { amount: 100_000_000n },
          accounts: ix.seedLiquidity(admin, M7),
          inner: [
            {
              kind: "transfer",
              source: admin.usdc,
              destination: M7.vault,
              authority: admin.owner,
              amount: 100_000_000n,
            },
          ],
        },
      ],
      tokens: toks([admin, M7]),
    });
    assert.deepEqual(table(run(tx).flows), { [`0|${o(admin)}|paid`]: 100_000_000n });
  });
  it("remove_liquidity moves no USDC → no flows", () => {
    const tx = parsedTx({
      signer: alice.owner,
      ixs: [
        {
          program: "pow",
          name: "remove_liquidity",
          args: { shares: 1_000n, min_yes_out: 0n, min_no_out: 0n },
          accounts: ix.removeLiquidity(alice, M7),
          inner: [
            {
              kind: "burn",
              account: alice.lp,
              mint: M7.lpMint,
              authority: alice.owner,
              amount: 1_000n,
            },
            {
              kind: "transfer",
              source: M7.poolYes,
              destination: alice.yes,
              authority: M7.market,
              amount: 800n,
            },
            {
              kind: "transfer",
              source: M7.poolNo,
              destination: alice.no,
              authority: M7.market,
              amount: 1_200n,
            },
          ],
        },
      ],
      tokens: toks([alice, M7]),
    });
    assert.deepEqual(run(tx).flows, []);
  });
});

describe("redeem", () => {
  function redeemTx(
    m: MarketKeys,
    yes: bigint,
    no: bigint,
    usdcOut: bigint,
    burnChecked = false,
    dest = alice,
  ) {
    return {
      program: "pow" as const,
      name: "redeem",
      args: { yes_amount: yes, no_amount: no },
      accounts: ix.redeem(alice, m, dest.usdc),
      inner: [
        burnChecked
          ? {
              kind: "burnChecked" as const,
              account: alice.yes,
              mint: m.yesMint,
              authority: alice.owner,
              amount: yes,
            }
          : {
              kind: "burn" as const,
              account: alice.yes,
              mint: m.yesMint,
              authority: alice.owner,
              amount: yes,
            },
        {
          kind: "burn" as const,
          account: alice.no,
          mint: m.noMint,
          authority: alice.owner,
          amount: no,
        },
        ...(usdcOut > 0n
          ? [
              {
                kind: "transfer" as const,
                source: m.vault,
                destination: dest.usdc,
                authority: m.market,
                amount: usdcOut,
              },
            ]
          : []),
      ],
    };
  }
  it("YES burned → yes_redeemed; vault → USDC → received; NO burned → nothing", () => {
    const tx = parsedTx({
      signer: alice.owner,
      ixs: [redeemTx(M7, 3_000_000n, 2_000_000n, 3_000_000n)],
      tokens: toks([alice, M7]),
    });
    assert.deepEqual(table(run(tx).flows), {
      [`0|${o(alice)}|yes_redeemed`]: 3_000_000n,
      [`0|${o(alice)}|received`]: 3_000_000n,
    });
  });
  it("a losing redeem (YES burned for $0 in a NO market) still records yes_redeemed, no received", () => {
    const tx = parsedTx({
      signer: alice.owner,
      ixs: [redeemTx(M7, 1_000_000n, 0n, 0n)],
      tokens: toks([alice, M7]),
    });
    assert.deepEqual(table(run(tx).flows), { [`0|${o(alice)}|yes_redeemed`]: 1_000_000n });
  });
  it("claim-all over 3 markets in one tx (burnChecked, a Called off market): per-market flows", () => {
    const tx = parsedTx({
      signer: alice.owner,
      ixs: [
        redeemTx(M7, 1_000_000n, 0n, 1_000_000n),
        redeemTx(M8, 3n, 5n, 3n, true),
        redeemTx(M9, 0n, 4_000_000n, 4_000_000n),
      ],
      tokens: toks([alice, M7], [alice, M8], [alice, M9]),
    });
    const r = run(tx);
    assert.deepEqual(table(r.flows), {
      [`0|${o(alice)}|yes_redeemed`]: 1_000_000n,
      [`0|${o(alice)}|received`]: 1_000_000n,
      [`1|${o(alice)}|yes_redeemed`]: 3n,
      [`1|${o(alice)}|received`]: 3n,
      [`2|${o(alice)}|received`]: 4_000_000n,
    });
    const ids = Object.fromEntries(r.flows.map((f) => [f.ixIndex, f.marketId]));
    assert.deepEqual(ids, { 0: 7n, 1: 8n, 2: 9n });
  });
  it("a YES burn of another market's mint is not yes_redeemed", () => {
    const t = redeemTx(M7, 1_000_000n, 0n, 0n);
    t.inner[0] = {
      kind: "burn",
      account: alice.yes,
      mint: M8.yesMint,
      authority: alice.owner,
      amount: 1_000_000n,
    };
    const tx = parsedTx({ signer: alice.owner, ixs: [t], tokens: toks([alice, M7], [alice, M8]) });
    assert.deepEqual(run(tx).flows, []);
  });
});

describe("disputes", () => {
  const disputeTx = parsedTx({
    signer: bob.owner,
    ixs: [
      {
        program: "pow",
        name: "dispute",
        accounts: ix.dispute(bob, M7),
        inner: [
          {
            kind: "transfer",
            source: bob.usdc,
            destination: M7.bond,
            authority: bob.owner,
            amount: 5_000_000n,
          },
        ],
      },
    ],
    tokens: toks([bob, M7]),
  });
  it("dispute: USDC into bond_escrow → paid by the disputer", () => {
    assert.deepEqual(table(run(disputeTx).flows), { [`0|${o(bob)}|paid`]: 5_000_000n });
  });
  it("admin_resolve refund: bond_escrow → disputer → received (signer is the admin)", () => {
    const tx = parsedTx({
      signer: admin.owner,
      ixs: [
        {
          program: "pow",
          name: "admin_resolve",
          args: { outcome: { No: {} } },
          accounts: ix.adminResolve(admin.owner, M7, bob.usdc),
          inner: [
            {
              kind: "transfer",
              source: M7.bond,
              destination: bob.usdc,
              authority: M7.market,
              amount: 5_000_000n,
            },
          ],
        },
      ],
      tokens: toks([bob, M7]),
    });
    assert.deepEqual(table(run(tx).flows), { [`0|${o(bob)}|received`]: 5_000_000n });
  });
  it("admin_resolve forfeit: bond_escrow → fee_vault is ignored", () => {
    const tx = parsedTx({
      signer: admin.owner,
      ixs: [
        {
          program: "pow",
          name: "admin_resolve",
          args: { outcome: { Yes: {} } },
          accounts: ix.adminResolve(admin.owner, M7, bob.usdc),
          inner: [
            {
              kind: "transfer",
              source: M7.bond,
              destination: FEE_VAULT,
              authority: M7.market,
              amount: 5_000_000n,
            },
          ],
        },
      ],
      tokens: toks([bob, M7]),
    });
    assert.deepEqual(run(tx).flows, []);
  });
  it("void_stale_dispute refund → received by the disputer", () => {
    const tx = parsedTx({
      signer: admin.owner,
      ixs: [
        {
          program: "pow",
          name: "void_stale_dispute",
          accounts: ix.voidStaleDispute(admin.owner, M7, bob.usdc),
          inner: [
            {
              kind: "transfer",
              source: M7.bond,
              destination: bob.usdc,
              authority: M7.market,
              amount: 5_000_000n,
            },
          ],
        },
      ],
      tokens: toks([bob, M7]),
    });
    assert.deepEqual(table(run(tx).flows), { [`0|${o(bob)}|received`]: 5_000_000n });
  });
});

describe("no flows", () => {
  it("withdraw_treasury (fee_vault → outside) produces no flows", () => {
    const tx = parsedTx({
      signer: admin.owner,
      ixs: [
        {
          program: "pow",
          name: "withdraw_treasury",
          args: { amount: 1_000_000n },
          accounts: ix.withdrawTreasury(admin.owner, admin.usdc),
          inner: [
            {
              kind: "transfer",
              source: FEE_VAULT,
              destination: admin.usdc,
              authority: FEE_VAULT,
              amount: 1_000_000n,
            },
          ],
        },
      ],
      tokens: toks([admin, M7]),
    });
    assert.deepEqual(run(tx).flows, []);
  });
  it("finalize produces no flows", () => {
    const tx = parsedTx({
      signer: admin.owner,
      ixs: [{ program: "pow", name: "finalize", accounts: ix.finalize(M7), inner: [] }],
      tokens: [],
    });
    const r = run(tx);
    assert.deepEqual(r.flows, []);
    assert.equal(r.failed, false);
  });
  it("a non-USDC mint moving into the vault account is ignored", () => {
    const tx = parsedTx({
      signer: alice.owner,
      ixs: [
        {
          program: "pow",
          name: "mint_set",
          args: { amount: 5n },
          accounts: ix.mintSet(alice, M7),
          inner: [
            {
              kind: "transferChecked",
              source: alice.usdc,
              destination: M7.vault,
              authority: alice.owner,
              mint: OTHER_MINT,
              amount: 5n,
            },
          ],
        },
      ],
      tokens: [
        { account: alice.usdc, mint: OTHER_MINT, owner: alice.owner, pre: 5n, post: 0n },
        { account: M7.vault, mint: OTHER_MINT, owner: M7.market, pre: 0n, post: 5n },
      ],
    });
    assert.deepEqual(run(tx).flows, []);
  });
  it("a plain top-level SPL transfer of YES between wallets (no program instruction) → no flows", () => {
    const tx = parsedTx({
      signer: alice.owner,
      ixs: [
        {
          program: "token",
          accounts: [],
          inner: [],
          parsed: {
            kind: "transfer",
            source: alice.yes,
            destination: bob.yes,
            authority: alice.owner,
            amount: 1_000_000n,
          },
        },
      ],
      tokens: toks([alice, M7], [bob, M7]),
    });
    const r = run(tx);
    assert.deepEqual(r.flows, []);
    assert.equal(r.unsupportedCpi, false);
  });
  it("a top-level SPL USDC transfer into the vault (not through the program) → no flows", () => {
    const tx = parsedTx({
      signer: alice.owner,
      ixs: [
        {
          program: "token",
          accounts: [],
          inner: [],
          parsed: {
            kind: "transfer",
            source: alice.usdc,
            destination: M7.vault,
            authority: alice.owner,
            amount: 1_000_000n,
          },
        },
      ],
      tokens: toks([alice, M7]),
    });
    assert.deepEqual(run(tx).flows, []);
  });
});

describe("failed and CPI", () => {
  it("meta.err set → failed, no flows", () => {
    const tx = parsedTx({
      signer: alice.owner,
      err: { InstructionError: [0, { Custom: 6000 }] },
      ixs: [
        {
          program: "pow",
          name: "buy",
          args: { side: { Yes: {} }, amount_in: 10n, min_out: 1n },
          accounts: ix.buy(alice, M7, "Yes"),
          inner: [],
        },
      ],
      tokens: toks([alice, M7]),
    });
    const r = run(tx);
    assert.equal(r.failed, true);
    assert.deepEqual(r.flows, []);
  });
  it("pow_markets reached only through CPI → unsupportedCpi, no flows", () => {
    const tx = parsedTx({
      signer: alice.owner,
      ixs: [
        {
          program: "other",
          accounts: ix.buy(alice, M7, "Yes"),
          inner: [
            {
              kind: "pow",
              name: "buy",
              args: { side: { Yes: {} }, amount_in: 1_000_000n, min_out: 1n },
              accounts: ix.buy(alice, M7, "Yes"),
            },
            {
              kind: "transfer",
              source: alice.usdc,
              destination: M7.vault,
              authority: alice.owner,
              amount: 1_000_000n,
            },
          ],
        },
      ],
      tokens: toks([alice, M7]),
    });
    const r = run(tx);
    assert.equal(r.unsupportedCpi, true);
    assert.equal(r.failed, false);
    assert.deepEqual(r.flows, []);
  });
  it("CPI in one instruction makes the whole transaction unsupported (no partial flows)", () => {
    const tx = parsedTx({
      signer: alice.owner,
      ixs: [
        {
          program: "pow",
          name: "mint_set",
          args: { amount: 5n },
          accounts: ix.mintSet(alice, M7),
          inner: [
            {
              kind: "transfer",
              source: alice.usdc,
              destination: M7.vault,
              authority: alice.owner,
              amount: 5n,
            },
          ],
        },
        {
          program: "other",
          accounts: ix.mergeSet(alice, M7),
          inner: [
            {
              kind: "pow",
              name: "merge_set",
              args: { amount: 5n },
              accounts: ix.mergeSet(alice, M7),
            },
          ],
        },
      ],
      tokens: toks([alice, M7]),
    });
    const r = run(tx);
    assert.equal(r.unsupportedCpi, true);
    assert.deepEqual(r.flows, []);
  });
});

describe("purity and idempotency (W11)", () => {
  it("the same input twice gives identical flows", () => {
    const tx = parsedTx({
      signer: alice.owner,
      ixs: [
        {
          program: "pow",
          name: "mint_set",
          args: { amount: 5_000_000n },
          accounts: ix.mintSet(alice, M7),
          inner: [
            {
              kind: "transfer",
              source: alice.usdc,
              destination: M7.vault,
              authority: alice.owner,
              amount: 5_000_000n,
            },
          ],
        },
      ],
      tokens: toks([alice, M7]),
    });
    const keyed = (_k: string, v: unknown): unknown => (v instanceof PublicKey ? v.toBase58() : v);
    const snapshot = JSON.stringify(tx, keyed);
    const a = run(tx);
    const b = run(tx);
    assert.deepEqual(a, b);
    assert.equal(JSON.stringify(tx, keyed), snapshot, "input not mutated");
  });
});
