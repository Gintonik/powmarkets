// Rules section (2026-12-01): no visible fingerprint; one "Locked on Solana" line linking to the market
// account on the explorer (this cluster), a check mark only when the rules hash matched, the hash in the (i).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const r = readFileSync(fileURLToPath(new URL("../../src/components/RulesPanel.tsx", import.meta.url)), "utf8");

describe("rules lock line", () => {
  it("no visible fingerprint text; the hex only inside the (i) behind Show fingerprint", () => {
    assert.doesNotMatch(r, /Fingerprint <code>/);
    assert.match(r, /<summary>Show fingerprint<\/summary>\s*<code>\{m\.rules_hash\}<\/code>/);
  });
  it("links the market account on the explorer, new tab, this cluster", () => {
    assert.match(r, /https:\/\/explorer\.solana\.com\/address\/\$\{encodeURIComponent\(address\)\}\$\{c\}/);
    assert.match(r, /cluster=\$\{encodeURIComponent\(config\.cluster\)\}/);
    assert.match(r, /href=\{explorerUrl\(m\.address\)\} target="_blank" rel="noopener noreferrer"/);
  });
  it("the check mark only when the rules matched the on-chain fingerprint", () => {
    assert.match(r, /when the market opened\{ok \? " ✓" : ""\}/);
  });
});
