// Nav bar (2026-12-01): no "TEST MONEY" pill, three text tabs (Leaderboard), one balance chip with a
// menu (refill, profile, units, sign out), the cm | in switch in the bar on desktop, test money in the footer.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

const APP = fileURLToPath(new URL("../../", import.meta.url));
const read = (rel: string) => readFileSync(APP + rel, "utf8");

describe("nav bar", () => {
  const t = read("src/components/TopBar.tsx") + read("src/components/ProfileCard.tsx");
  const l = read("src/components/Layout.tsx");
  it("one devnet notice, in the footer; never called money anywhere in the app", () => {
    assert.doesNotMatch(t + l, /TEST MONEY|Devnet beta · test money/);
    assert.match(l, /<footer className="foot wrap">[\s\S]*Devnet beta · © 2026 POW Markets[\s\S]*<\/footer>/);
    const walk = (dir: string): string[] =>
      readdirSync(APP + dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(`${dir}/${e.name}`) : [`${dir}/${e.name}`]));
    for (const f of [...walk("src/components"), ...walk("src/pages"), ...walk("src/client")].filter((x) => /\.tsx?$/.test(x))) {
      const text = read(f).split("\n").filter((x) => !/^\s*(\/\/|\*|\/\*)/.test(x)).join("\n");
      // the sign-in card footer says "powUSD has no real value"; nowhere else in the app
      const allowed = text.replace(/powUSD has no real value/g, "");
      assert.doesNotMatch(allowed.replace(/useMoney|byMarket|money\.ts|money\?\.|const money\b/g, ""), /test money|money traded|lose money|your money|take money|new money|not enough money|free to play|no gas fees|no real value/i, f);
    }
  });
  it("three tabs: Markets, My bets, Leaderboard", () => {
    assert.match(t, /label: "Markets"[\s\S]*label: "My bets"[\s\S]*label: "Leaderboard"/);
    assert.doesNotMatch(t, /label: "Season"/);
    assert.match(l, /label: "Leaderboard", Icon: IconSeason/);
  });
  it("signed out: Sign in + Get $100; signed in: one balance chip opening the profile card", () => {
    assert.match(t, />\s*Sign in\s*</);
    assert.match(t, /className="bal-chip"[\s\S]*aria-haspopup="dialog"/);
    for (const item of ["View full profile", "Edit profile", "Units", "POW Map", "Sign out"]) assert.ok(t.includes(item), item);
  });
  it("the refill time is never text: only the chip tooltip and a tap hint", () => {
    assert.doesNotMatch(t, />[^<>{}]*refill in/i);
    assert.match(t, /`Free refill in \$\{p\.faucetLeftText\}`/);
  });
  it("cm | in is in the profile card only, not in the bar", () => {
    const bar = read("src/components/TopBar.tsx");
    assert.doesNotMatch(bar, /<UnitsSwitch/);
    assert.match(read("src/components/ProfileCard.tsx"), /<UnitsSwitch units=\{d\.units\} onUnits=\{a\.onUnits\} \/>/);
  });
  it("POW Map: a fourth item that opens map.pow.markets in a new tab (bar, menu and phone tabs)", () => {
    assert.match(read("src/components/ProfileCard.tsx"), /MAP_URL = "https:\/\/map\.pow\.markets"/);
    assert.equal((t.match(/href=\{MAP_URL\} target="_blank" rel="noopener noreferrer"/g) ?? []).length, 2); // bar + card
    assert.match(l, /href=\{MAP_URL\} target="_blank" rel="noopener noreferrer"/);
    assert.match(t + l, /POW Map/);
  });
});
