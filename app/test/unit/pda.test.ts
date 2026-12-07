// src/lib/pda.ts — SPEC §7 seeds; ATAs of the classic SPL Token program (docs/webapp.md §5.3).
import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import { PublicKey } from "@solana/web3.js";
import * as X from "../helpers/chain.ts";

type Pda = typeof import("../../src/lib/pda.ts");
let p: Pda;
before(async () => {
  p = await import("../../src/lib/pda.ts");
});

const eq = (a: PublicKey, b: PublicKey, what: string) =>
  assert.equal(a.toBase58(), b.toBase58(), what);

describe("PDAs (SPEC §7)", () => {
  it('config = ["config"], fee vault = ["fees"]', () => {
    eq(p.configPda(X.PROGRAM_ID), X.expConfig(), "config");
    eq(p.feeVaultPda(X.PROGRAM_ID), X.expFeeVault(), "fee vault");
  });
  it('market = ["market", market_id u64 LE] for 0, 1, 12, 256, 2^32, u64::MAX', () => {
    for (const id of [0n, 1n, 12n, 256n, 1n << 32n, (1n << 64n) - 1n])
      eq(p.marketPda(X.PROGRAM_ID, id), X.expMarket(id), `id ${id}`);
    assert.notEqual(
      p.marketPda(X.PROGRAM_ID, 1n).toBase58(),
      p.marketPda(X.PROGRAM_ID, 256n).toBase58(),
    ); // LE, not BE
  });
  it("per-market PDAs", () => {
    const m = X.expMarket(12n);
    const got = p.marketPdas(X.PROGRAM_ID, m);
    const want = X.expMarketPdas(m);
    for (const k of Object.keys(want) as (keyof typeof want)[]) eq(got[k], want[k], k);
    assert.deepEqual(Object.keys(got).sort(), Object.keys(want).sort());
  });
  it("uses the program id it is given (no hidden constant)", () => {
    const other = new PublicKey("Fg6PaFpoGXkYsidMpWTK6W2BeZ7FEfcYkg476zPFsLnS");
    assert.notEqual(p.configPda(other).toBase58(), p.configPda(X.PROGRAM_ID).toBase58());
    eq(
      p.marketPda(other, 5n),
      PublicKey.findProgramAddressSync([Buffer.from("market"), X.u64le(5n)], other)[0],
      "other program",
    );
  });
  it("ata(owner, mint) = classic SPL Token associated token account", () => {
    const yes = X.expMarketPdas(X.expMarket(12n)).yesMint;
    eq(p.ata(X.USER.publicKey, X.USDC_MINT), X.expAta(X.USER.publicKey, X.USDC_MINT), "usdc");
    eq(p.ata(X.USER.publicKey, yes), X.expAta(X.USER.publicKey, yes), "yes");
    eq(p.ata(X.RELAY.publicKey, yes), X.expAta(X.RELAY.publicKey, yes), "other owner");
  });
});
