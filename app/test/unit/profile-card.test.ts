// Profile card popover (2026-12-01): header (avatar, nickname, short address + copy), a P&L card,
// balance + more test money, menu rows, sign out LAST, footer; never the full address in text; no Close button.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const c = readFileSync(fileURLToPath(new URL("../../src/components/ProfileCard.tsx", import.meta.url)), "utf8");
const l = readFileSync(fileURLToPath(new URL("../../src/components/Layout.tsx", import.meta.url)), "utf8");

describe("profile card", () => {
  it("order: header, P&L, balance, menu, sign out last (the devnet notice is the site footer only)", () => {
    const at = (s: string) => {
      const i = c.indexOf(s, c.indexOf("export function ProfileCardView"));
      assert.ok(i > 0, s);
      return i;
    };
    const order = ['className="pcard-h"', 'className="pcard-pnl"', 'className="pcard-bal"', 'className="pcard-menu"', 'className="pcard-out"'];
    for (let i = 1; i < order.length; i++) assert.ok(at(order[i - 1]!) < at(order[i]!), order[i]);
  });
  it("the address only shortened in text; copied in full", () => {
    assert.match(c, /\{shortAddr\(d\.address\)\}/);
    assert.match(c, /navigator\.clipboard\.writeText\(d\.address\)/);
    assert.doesNotMatch(c, /\{d\.address\}/);
  });
  it("no Close button; the old account dialog with the full address is gone", () => {
    assert.doesNotMatch(c, />\s*Close\s*</);
    assert.doesNotMatch(l, /AccountModal/);
  });
  it("P&L card: the season's live P&L (sells and open bets at today's price), in open bets, bets, win rate, powder", () => {
    for (const k of ["P&L", "In open bets", "Bets", "Win rate", "Powder called"]) assert.ok(c.includes(k), k);
    assert.doesNotMatch(c, />Open bets</);
    // the same numbers as the profile page: one module, raw holdings (no pending-trade overlay)
    assert.match(c, /summarize\(/);
    assert.match(c, /rawHoldingsOf\(/);
    assert.doesNotMatch(c, /seasonProfit: s \? BigInt\(s\.profit_usdc\)/);
  });
  it("Sign out for everyone (same thing as disconnect); wallet users also get Switch wallet above it; the sublabel names the wallet", () => {
    const v = c.slice(c.indexOf("export function ProfileCardView"));
    const sw = v.indexOf("Switch wallet\n");
    const out = v.indexOf('className="pcard-out"');
    assert.ok(sw > 0 && out > sw, "Switch wallet, then the sign-out button");
    assert.match(v, /<span>Sign out<\/span>/);
    assert.doesNotMatch(c, /Disconnect wallet/);
    assert.match(v, /\[d\.account\.label, shortAddr\(d\.address\)\]\.filter\(Boolean\)\.join\(" · "\)/);
    assert.match(v, /d\.account\.kind === "wallet" && \(/);
    assert.match(v, /a\.onSwitchWallet\(\)/);
  });
});
