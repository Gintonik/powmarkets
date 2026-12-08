// A market whose rules don't check is off the site for players. Off the lists, the
// featured spot, the map and the profile links; its page is "We couldn't find that market." for everyone but its
// holders, who keep it to sell or claim with betting closed; no "Rules not confirmed" or "Don't bet on it" anywhere.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { playable } from "../../src/lib/playable.ts";
import { pickFeatured } from "../../src/lib/featured.ts";
import type { MarketSummary } from "../../src/lib/api-types.ts";

const APP = fileURLToPath(new URL("../../", import.meta.url));
const read = (rel: string) => readFileSync(APP + rel, "utf8");
const walk = (d: string): string[] =>
  readdirSync(d).flatMap((f) => (statSync(join(d, f)).isDirectory() ? walk(join(d, f)) : [join(d, f)]));

describe("rules that don't check: off the site", () => {
  it("playable only when the rules check", () => {
    assert.equal(playable({ rules_status: "ok" }), true);
    for (const s of ["mismatch", "unknown_source", "source_not_enabled"] as const) assert.equal(playable({ rules_status: s }), false, s);
  });
  it("no warning tag or copy anywhere in the player views", () => {
    for (const f of walk(APP + "src").filter((f) => /\.(tsx?|css)$/.test(f))) {
      const s = readFileSync(f, "utf8");
      assert.doesNotMatch(s, /Rules not confirmed|rules not confirmed|confirm this market.s rules|Don.t bet on it|Don&apos;t bet on it|RulesWarning|RULES_WARNING/, f);
    }
  });
  it("the lists: the server leaves them out, the landing page filters them too; never featured", () => {
    assert.match(read("src/client/data.ts"), /markets: r\.markets\.filter\(playable\)/);
    const mk = (id: string, rules_status: MarketSummary["rules_status"]) =>
      ({ market_id: id, phase: "open", volume_usdc: "0", window_end: 1, rules_status }) as MarketSummary;
    assert.equal(pickFeatured([mk("7", "mismatch")], 0), null);
    assert.equal(pickFeatured([mk("7", "mismatch"), mk("8", "ok")], 0)?.market_id, "8");
  });
  it("the market page: not found unless you hold it; holders keep it with no Yes/No buttons", () => {
    const p = read("src/pages/m/index.tsx");
    assert.match(p, /if \(!playable\(m\) && !\(h\.yes > 0n \|\| h\.no > 0n \|\| h\.lp > 0n\)\) \{/);
    const gate = p.slice(p.indexOf("if (!playable(m)"), p.indexOf("if (!playable(m)") + 500);
    assert.match(gate, /We couldn't find that market\./);
    assert.match(p, /\{n\.rulesOk && <YesNoPills m=\{m\} big onPick=\{pickSide\} \/>\}/);
    assert.match(p, /\{open && n\.rulesOk && \(\s*<section className="sticky-bet"/);
    // its page is unlisted: the server sends listed false (no map link or thumbnail, noindex)
    assert.match(p, /const mapHref = m\.listed === false \? null : mapLinkFor\(MAP_URL, m\);/);
  });
  it("holders: buying and adding stay blocked, one neutral line", () => {
    assert.match(read("src/components/TradePanel.tsx"), /<div className="note">\s*Betting is closed on this market\.\s*<\/div>/);
    // the last check before signing still refuses a buy or an add (regress-r8-presign.test.ts runs it)
    assert.match(read("src/lib/presign.ts"), /if \(a\.market\.rules_status !== "ok"\)\s*return \{ ok: false, reason: "rules", text: "Betting is closed on this market\." \};/);
  });
  it("profiles: a row for such a market is not a link (its holder has My bets)", () => {
    const u = read("src/pages/u/index.tsx");
    assert.match(u, /if \(m && !playable\(m\)\) return <div className="bet prof-row">\{children\}<\/div>;/);
    assert.doesNotMatch(u, /<Link className="bet prof-row" key=/);
  });
  it("My bets keeps every market (?all=1), with no warning", () => {
    const b = read("src/pages/bets/index.tsx");
    assert.match(b, /const markets = useAllMarkets\(\);/);
    assert.doesNotMatch(b, /rulesOk/);
  });
});
