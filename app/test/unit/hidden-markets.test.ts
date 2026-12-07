// Hide Alta (market 0) from the website. The list lives in services/web/data/hidden-markets.txt;
// pow-web leaves those markets out of /api/markets. The landing page uses that list; My bets and profiles ask for
// ?all=1 so holders can still claim; a hidden market's own page works, unlisted.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const APP = fileURLToPath(new URL("../../", import.meta.url));
const read = (rel: string) => readFileSync(APP + rel, "utf8");

describe("hidden markets in the app", () => {
  it("the landing page uses the listed markets", () => {
    assert.match(read("src/pages/index.tsx"), /const markets = useMarkets\(\);/);
    assert.match(read("src/client/data.ts"), /apiGet<MarketsResponse>\("\/api\/markets"\)\.then\(\(r\) => \(\{ \.\.\.r, markets: r\.markets\.filter\(playable\) \}\)\),\s*"markets",/);
  });
  it("My bets, profiles and the profile card use every market (?all=1)", () => {
    assert.match(read("src/client/data.ts"), /apiGet<MarketsResponse>\("\/api\/markets\?all=1"\), "markets-all"/);
    for (const f of ["src/pages/bets/index.tsx", "src/pages/u/index.tsx", "src/components/ProfileCard.tsx"]) {
      const s = read(f);
      assert.match(s, /const markets = useAllMarkets\(\);/, f);
      assert.doesNotMatch(s, /useMarkets\(/, f);
    }
  });
  it("an unlisted market page: no map link or thumbnail, noindex", () => {
    const p = read("src/pages/m/index.tsx");
    assert.match(p, /const mapHref = m\.listed === false \? null : mapLinkFor\(MAP_URL, m\);/);
    assert.match(p, /\{mapHref && mapThumb && <MapThumb/);
    assert.match(p, /\{m\.listed === false && <meta name="robots" content="noindex" \/>\}/);
  });
  it("no market id is special-cased in the app", () => {
    for (const f of ["src/pages/index.tsx", "src/pages/m/index.tsx", "src/client/data.ts", "src/lib/featured.ts"])
      assert.doesNotMatch(read(f), /market_id === "0"|id === "0"/, f);
  });
});
