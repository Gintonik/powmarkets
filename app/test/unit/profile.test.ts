// Profiles (2026-12-01): nickname first, never the full address in page text, short address + copy,
// join date, open positions and past bets, realized / unrealized / total P&L; reachable from the menu and
// the leaderboard.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const APP = fileURLToPath(new URL("../../", import.meta.url));
const read = (rel: string) => readFileSync(APP + rel, "utf8");

describe("profile page", () => {
  const p = read("src/pages/u/index.tsx");
  it("nickname first, else anon; the address only shortened, copied in full but never shown", () => {
    assert.match(p, /const name = d\.nickname \?\? "anon";/);
    assert.match(p, /\{shortAddr\(w\)\}/);
    assert.match(p, /navigator\.clipboard\.writeText\(w\)/);
    // the wallet reaches the page only through shortAddr(w), the copy and the data hooks
    assert.doesNotMatch(p, /\{w\}|=\{w\}|\$\{w\}/);
  });
  it("P&L: sells count; tiles Total P&L, In open bets, the season's live P&L; rows add up", () => {
    // one module for the page and the card (tested with the project lead's numbers in pnl.test.ts)
    assert.match(p, /summarize\(inputs, d\.season\.id \?\? null\)/);
    assert.match(p, /position\(/);
    for (const k of ["Total P&amp;L", "In open bets"]) assert.ok(p.includes(k), k);
    assert.match(p, /\$\{d\.season\.label\} P&L/);
    assert.doesNotMatch(p, /Unrealized|Realized/);
    // open rows: "Net in … → now …" with the put in / took out / worth tooltip; past rows: "Put in … → Got back …"
    assert.match(p, /title=\{openTitle\(r\.p\)\}/);
    assert.match(p, /\{openLine\(r\.p\)\}/);
    assert.match(p, /\{pastLine\(r\.p\)\}/);
    // the season of each market comes from the server (by window_end)
    assert.match(p, /seasonId: x\.season_id \?\? null/);
    // settled only from the server's flag (never counted twice)
    assert.match(p, /settled: x\.settled/);
    // another wallet's shares without the viewer's own pending-trade overlay; pool shares valued
    assert.match(p, /rawHoldingsOf\(m, balances\)/);
    assert.match(p, /worthWithLp\(m, h\)/);
  });
  it("house wallets and bad addresses have no profile; the menu hides it for house wallets", () => {
    assert.match(p, /err\.status === 404 \|\| err\.status === 400/);
    assert.match(p, /new PublicKey\(s\)\.toBase58\(\) === s/);
    assert.match(read("src/components/Layout.tsx"), /address && !isHouseWallet\(address\)/);
  });
  it("called off reads 50/50, never refund", () => {
    assert.match(p, /Called off · 50\/50/);
    assert.doesNotMatch(p, /refund/i);
  });
  it("reachable from the menu and the leaderboard", () => {
    assert.match(read("src/components/Layout.tsx"), /`\/u\/\?w=\$\{address\}`/);
    assert.match(read("src/pages/season/index.tsx"), /href=\{`\/u\/\?w=\$\{r\.wallet\}`\}/);
  });
});

describe("profile values", () => {
  it("a pool share is worth its share of the reserves at the current price", async () => {
    const { lpWorth, sharesWorth } = await import("../../src/lib/value.ts");
    // 10% of a 1000/1000 pool at 50c: 100 YES + 100 NO = $100
    assert.equal(lpWorth(100_000_000n, 1_000_000_000n, 1_000_000_000n, 1_000_000_000n, 5000n), 100_000_000n);
    assert.equal(lpWorth(0n, 1n, 1n, 1n, 5000n), 0n);
    assert.equal(lpWorth(5n, 1n, 1n, 0n, 5000n), 0n);
    assert.equal(sharesWorth(2_000_000n, 0n, 5000n), 1_000_000n);
    assert.equal(sharesWorth(0n, 1_000_000n, 3000n), 700_000n);
  });
});
