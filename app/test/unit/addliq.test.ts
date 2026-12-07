// Add liquidity: the LP cut reads "1.5%" (it read "150%"), the preview and the position show the
// pool share plus the YES / NO shares handed straight back, so a deposit never looks like a loss; plain names
// ("Add liquidity", "Remove liquidity") and a short risk line with a "How it works" link.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { quoteAddLiquidity } from "../../src/lib/amm.ts";
import { addPreview, lpFeeText, parseBack, sharesBack } from "../../src/lib/liquidity.ts";

const APP = fileURLToPath(new URL("../../", import.meta.url));
const read = (rel: string) => readFileSync(APP + rel, "utf8");
const USD = 1_000_000n;

describe("the LP fee", () => {
  it("fee 2% with 25% to the protocol is 1.5% (never 150%)", () => {
    assert.equal(lpFeeText(200, 2_500), "1.5%");
    assert.equal(lpFeeText(200, 0), "2%");
    assert.equal(lpFeeText(100, 2_500), "0.7%");
    assert.equal(lpFeeText(300, 5_000), "1.5%");
  });
});

describe("what a deposit gets you", () => {
  it("pool at 50/50: all of it is pool share, nothing back", () => {
    const pool = { y: 100n * USD, n: 100n * USD, total_shares: 100n * USD };
    const q = quoteAddLiquidity(10n * USD, pool.y, pool.n, pool.total_shares)!;
    const p = addPreview(pool, q, 5_000n)!;
    assert.equal(p.back, null);
    assert.ok(10n * USD - p.total <= 10_000n, String(p.total)); // within a cent
  });
  it("pool off 50/50: the likelier side's shares come back, and pool share + shares back ≈ what you put in", () => {
    // YES is 60¢: the pool holds fewer YES than NO (price YES = n / (y + n)), so YES shares come back
    const pool = { y: 80n * USD, n: 120n * USD, total_shares: 100n * USD };
    const py = (pool.n * 10_000n) / (pool.y + pool.n);
    const q = quoteAddLiquidity(10n * USD, pool.y, pool.n, pool.total_shares)!;
    const p = addPreview(pool, q, py)!;
    assert.equal(p.back?.side, "YES");
    assert.ok(p.back!.shares > 0n && p.back!.worth > 0n);
    assert.ok(p.shareWorth < 10n * USD);
    assert.ok(10n * USD - p.total <= 10_000n && p.total <= 10n * USD, String(p.total));
  });
  it("shares back: the side that came back; none when both are zero", () => {
    assert.equal(sharesBack(0n, 0n, 5_000n), null);
    assert.deepEqual(sharesBack(2n * USD, 0n, 6_000n), { side: "YES", shares: 2n * USD, worth: 1_200_000n });
    assert.deepEqual(parseBack("5,7"), { yes: 5n, no: 7n });
    assert.deepEqual(parseBack(null), { yes: 0n, no: 0n });
    assert.deepEqual(parseBack("junk"), { yes: 0n, no: 0n });
  });
});

describe("the panel", () => {
  const b = read("src/components/BackPool.tsx");
  it("plain names: Add liquidity / Remove liquidity; no 'to put in' label", () => {
    assert.match(b, /<summary>Advanced · Add liquidity<\/summary>/);
    assert.match(b, /"Add liquidity"/);
    assert.match(b, /Remove liquidity/);
    assert.doesNotMatch(b, /Back the pool|Take my money out|<label>to put in<\/label>|Handed straight back/);
  });
  it("a short risk line, the tick kept, the long version behind How it works", () => {
    assert.match(b, /Earn \{lpFeeText\(m\.fee_bps, m\.protocol_fee_share_bps\)\} of every trade\. Your share can be worth less at the end if the market swings one way\./);
    assert.match(b, /<Link href="\/docs\/liquidity\/">How it works<\/Link>/);
    assert.match(b, /I understand my share can be worth less\./);
    assert.doesNotMatch(b, /people watching the resort/);
  });
  it("preview and position: pool share + shares back (in My bets) = total", () => {
    assert.match(b, /You&apos;ll get/);
    assert.match(b, /Pool share/);
    assert.match(b, /\{preview\.back\.side\} shares back/);
    assert.match(b, /in <Link href="\/bets\/">My bets<\/Link>/);
  });
});
