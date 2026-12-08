// The documentation library (2026-12-02; rewritten as eight pages 2026-12-03): every document and page of text grouped under "Documentation"
// as one library with topics on the left, and the footer that always sits at the bottom of the page.
// Content is data (src/docs/content.tsx), built statically; the old About / How it
// works / FAQ / Terms / Privacy URLs redirect into it.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { neighbours, searchDocs } from "../../src/lib/docs-search.ts";

const APP = fileURLToPath(new URL("../../", import.meta.url));
const read = (rel: string) => readFileSync(APP + rel, "utf8");
const c = read("src/docs/content.tsx");
const SLUGS = ["overview", "trading", "liquidity", "markets", "methodology", "settlement", "architecture", "account", "data-sources", "legal"];

describe("docs library", () => {
  it("ten pages in three groups, in reading order, slugs unique", () => {
    assert.match(c, /\{ title: "Guide", pages: \[OVERVIEW, TRADING, LIQUIDITY\] \},\s*\{ title: "Protocol", pages: \[MARKETS, METHODOLOGY, SETTLEMENT, ARCHITECTURE\] \},\s*\{ title: "More", pages: \[ACCOUNT, DATA_SOURCES_PAGE, LEGAL\] \},/);
    const slugs = [...c.matchAll(/^  slug: "([a-z0-9-]+)",/gm)].map((m) => m[1]);
    assert.deepEqual(slugs, SLUGS);
  });
  it("one static page per slug, an overview, and all of them in the sitemap", () => {
    const p = read("src/pages/docs/[slug].tsx");
    assert.match(p, /export function getStaticPaths\(\)[\s\S]*DOC_PAGES\.map\(\(p\) => p\.slug\)[\s\S]*fallback: false/);
    assert.ok(existsSync(APP + "src/pages/docs/index.tsx"));
    const map = read("public/sitemap.xml");
    assert.match(map, /https:\/\/pow\.markets\/docs\/<\/loc>/);
    for (const s of SLUGS) assert.match(map, new RegExp(`https://pow\\.markets/docs/${s}/</loc>`), s);
    for (const old of ["about", "how-it-works", "faq", "terms", "privacy"]) assert.doesNotMatch(map, new RegExp(`pow\\.markets/${old}/<`), old);
  });
  it("the old URLs still work: static redirects into the docs (no JavaScript needed)", () => {
    const want: Record<string, string> = { about: "overview/", "how-it-works": "trading/", faq: "overview/", terms: "legal/#terms", privacy: "legal/#privacy" };
    for (const [old, to] of Object.entries(want)) {
      const s = read(`src/pages/${old}/index.tsx`);
      assert.ok(s.includes(`<DocRedirect to="${to}" />`), old);
      assert.ok(s.includes(`Moved.redirectTo = "/docs/${to}";`), old);
      assert.ok(SLUGS.includes(to.split("/")[0]!), to);
    }
    // in the static HTML: _app writes it outside ClusterGate (page bodies render client-side), from the page or its props
    const a = read("src/pages/_app.tsx");
    assert.match(a, /const redirectTo = \(Component as \{ redirectTo\?: string \}\)\.redirectTo \?\? \(pageProps as \{ redirectTo\?: string \}\)\.redirectTo;/);
    assert.match(a, /<meta httpEquiv="refresh" content=\{`0; url=\$\{redirectTo\}`\} \/>/);
    assert.match(a, /<link rel="canonical" href=\{`https:\/\/pow\.markets\$\{redirectTo\}`\} \/>/);
  });
  it("every earlier small page redirects to its section (static), and every target exists", () => {
    const old = ["what-is-pow-markets", "quick-start", "test-money", "shares", "prices-are-odds", "buying-and-selling", "lines-and-odds", "where-results-come-from", "challenge-window", "called-off", "locked-on-solana", "profile-and-pnl", "profile-picture", "wallets-and-sign-out", "units", "backing-the-pool", "pow-map", "brand-kit", "faq", "terms", "privacy", "disclaimers", "contact"];
    const block = c.slice(c.indexOf("export const DOC_ALIASES"), c.indexOf("};", c.indexOf("export const DOC_ALIASES")));
    const pairs = [...block.matchAll(/^\s+"?([a-z0-9-]+)"?: "([a-z]+)\/(#[a-z0-9-]+)?",$/gm)].map((m) => [m[1], m[2], m[3]]);
    assert.deepEqual(pairs.map((x) => x[0]).sort(), [...old].sort());
    for (const [, page, hash] of pairs) {
      assert.ok(SLUGS.includes(page!), page);
      if (hash) assert.ok(c.includes(`id: "${hash.slice(1)}"`), `${page}${hash}`);
    }
    const r = read("src/pages/docs/[slug].tsx");
    assert.match(r, /\.\.\.Object\.keys\(DOC_ALIASES\)/);
    assert.match(r, /redirectTo: `\/docs\/\$\{to\}`/);
    assert.match(r, /if \(to\) return <DocRedirect to=\{to\} \/>;/);
  });
  it("layout: topics left (a Topics drawer on phones), article, On this page, Previous / Next, search", () => {
    const d = read("src/components/Docs.tsx");
    assert.match(d, /<aside className="docs-side">/);
    assert.match(d, /<details className="docs-drawer" key=\{current \?\? "overview"\}>\s*<summary>Topics<\/summary>/);
    assert.match(d, /<nav className="docs-toc" aria-label="On this page">/);
    assert.match(d, /<nav className="docs-pn" aria-label="Previous and next">/);
    assert.match(d, /searchDocs\(DOC_INDEX, q\)/);
    const css = read("src/styles/pow.css");
    assert.match(css, /\.docs\{display:grid;grid-template-columns:240px minmax\(0,1fr\)/);
    assert.match(css, /@media \(max-width:900px\)\{\.docs\{[^}]*\}\.docs-side\{display:none\}/);
  });
  it("search: titles and headings, every word must match, own-heading hits first", () => {
    const idx = [
      { title: "Where results come from", page: "Where results come from", href: "/docs/where-results-come-from/" },
      { title: "Depth gain at station X", page: "Where results come from", href: "/docs/where-results-come-from/#depth-gain" },
      { title: "Called off", page: "Called off", href: "/docs/called-off/" },
    ];
    assert.deepEqual(searchDocs(idx, "depth gain").map((h) => h.href), ["/docs/where-results-come-from/#depth-gain"]);
    assert.deepEqual(searchDocs(idx, "  ").length, 0);
    assert.equal(searchDocs(idx, "results")[0]!.href, "/docs/where-results-come-from/");
    assert.equal(searchDocs(idx, "CALLED")[0]!.href, "/docs/called-off/");
  });
  it("previous / next follow the reading order", () => {
    const ps = [{ slug: "a" }, { slug: "b" }, { slug: "c" }];
    assert.deepEqual(neighbours(ps, "a"), { prev: null, next: { slug: "b" } });
    assert.deepEqual(neighbours(ps, "c"), { prev: { slug: "b" }, next: null });
    assert.deepEqual(neighbours(ps, "x"), { prev: null, next: null });
  });
  it("wording and facts: 50/50 never a refund; the fee split; the limits; the program id; no marketing lines", () => {
    assert.doesNotMatch(c, /refund/i);
    assert.match(c, /resolves 50\/50: each YES and each NO share pays 50¢/);
    assert.doesNotMatch(c, /overpredict|free to play|no gas fees/i);
    // the docs describe how it works now: automatic settlement, 1 cm floor, 2-hour window, no backup
    assert.match(c, /a rise under the market&apos;s daily floor \(1 cm\) counts as 0/);
    assert.match(c, /opens a 2-hour challenge window\. Anyone can challenge[\s\S]{0,40}\$50 bond/);
    // SPEC v0.13: an unruled challenge keeps the posted result; the bond goes to the treasury
    assert.match(c, /\["No ruling within 7 days", "the posted result stands \(the keeper makes it final\); the bond is kept by the protocol treasury"\]/);
    assert.doesNotMatch(c, /unruled for 7/);
    assert.doesNotMatch(c, /by hand|manual|no signer|12-hour|12 hours|2 cm|older markets|backup|new-snow|resort-controlled/i);
    assert.match(c, /id: "how-it-settles",\s+title: "How it settles",/);
    assert.match(c, /at least 2 of 3 must agree on the result/);
    assert.match(c, /Anyone has 2 hours to challenge it\./);
    assert.match(c, /id: "hidden-station",\s+title: "Why the station is hidden",/);
    assert.match(c, /\["Liquidity providers", "75%", "1\.5%"/);
    assert.match(c, /\["Protocol", "25%", "0\.5%"/);
    assert.match(c, /\["Open markets overall", "at most 12"\]/);
    assert.match(c, /\["Open markets per storm", "at most 2"\]/);
    assert.match(c, /const PROGRAM_ID = "2uGhhkcaqa6wDZnk6TcQQzx396LJm9QoRVutte8TAjzb";/);
  });
  it("legal: terms, privacy and disclaimers keep their text and draft date; contact address", () => {
    assert.match(c, /const LEGAL_DRAFT = "Dec 2, 2026";/);
    for (const id of ["terms", "privacy", "disclaimers", "branding", "contact"]) assert.ok(c.includes(`id: "${id}", title:`) || c.includes(`id: "${id}",\n      title:`), id);
    assert.match(c, /Questions, bugs, or a nickname or picture to remove: <Mail \/>/);
    assert.match(read("src/components/DocPage.tsx"), /export const CONTACT_EMAIL = "hello@pow\.markets";/);
    const walk = (dir: string): string[] =>
      readdirSync(APP + dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(`${dir}/${e.name}`) : [`${dir}/${e.name}`]));
    // no personal data in the shipped app: no email address in src/ or public/ except the contact address
    for (const f of [...walk("src"), ...walk("public")].filter((x) => /\.(tsx?|css|html|json|svg|txt|md|webmanifest|xml)$/.test(x))) {
      const emails = read(f).match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g) ?? [];
      // allowed: the contact address and reserved example addresses (placeholders such as you@example.com)
      assert.deepEqual(emails.filter((e) => e.toLowerCase() !== "hello@pow.markets" && !/@example\.com$/i.test(e)), [], f);
      assert.doesNotMatch(read(f), /@gmail\.com/i, f);
    }
  });
});

describe("footer", () => {
  const l = read("src/components/Layout.tsx");
  it("thin: Documentation, Data sources and Branding as plain quiet links (no pill), a quiet X icon, then the devnet line", () => {
    const nav = l.slice(l.indexOf('<nav aria-label="Site"'), l.indexOf("</nav>", l.indexOf('<nav aria-label="Site"')));
    const links = [...nav.matchAll(/<(?:a|Link)\s[^>]*?href=\{?"?([^\s"}]+)/g)].map((m) => m[1]);
    assert.deepEqual(links, ["/docs/", "/docs/data-sources/", "/branding/", "X_URL"]);
    assert.match(nav, /<Link className="foot-link" href="\/branding\/">\s*Branding\s*<\/Link>/);
    assert.match(nav, /<Link className="foot-link" href="\/docs\/data-sources\/">\s*Data sources\s*<\/Link>/);
    assert.match(nav, /<Link className="foot-link" href="\/docs\/">\s*Documentation\s*<\/Link>/);
    assert.doesNotMatch(nav, /foot-docs/);
    assert.doesNotMatch(nav, /Terms|Privacy|Contact|POW Map/);
    assert.match(l, /Devnet beta · © 2026 POW Markets/);
  });
  it("the docs index: the ten pages as cards, each with its one-line summary", () => {
    const d = read("src/pages/docs/index.tsx");
    assert.match(d, /\{DOC_PAGES\.map\(\(p\) => \(\s*<Link key=\{p\.slug\} href=\{`\/docs\/\$\{p\.slug\}\/`\} className="docs-card">/);
    assert.equal([...c.matchAll(/^  lead: "/gm)].length, 10);
  });
  it("always at the bottom: a full-height column, the footer pushed down", () => {
    const css = read("src/styles/pow.css");
    assert.match(css, /\.app\{display:flex;flex-direction:column;min-height:100vh;min-height:100dvh\}/);
    assert.match(css, /\.app>main\{flex:1 0 auto;display:flex;flex-direction:column;width:100%\}/);
    assert.match(css, /\.app>main>\.foot\{margin-top:auto\}/);
  });
  it("New here? links the Quick start and the docs", () => {
    assert.match(read("src/components/Featured.tsx"), /<Link href="\/docs\/overview\/#quick-start">Quick start<\/Link> · <Link href="\/docs\/">Documentation<\/Link>/);
  });
});

describe("selection limits", () => {
  it("the area limit is 2 open markets within 150 km", () => {
    assert.match(c, /\["Open markets within 150 km of a resort", "at most 2"\]/);
    assert.doesNotMatch(c, /150 km of a resort", "at most 3"/);
  });
  it("trading time is a guideline, not a cap (create-market only warns; 2026-12-05)", () => {
    assert.match(c, /\["Trading time", "about 5 days from opening to the end of the window \(a guideline; longer when a storm is spotted early\)"\]/);
    assert.doesNotMatch(c, /at most 5 days|5-day cap/);
    assert.match(c, /<p>A limit can be overridden for a single market; every override is recorded\.<\/p>/);
  });
});

describe("no 'admin' in player-facing copy (passive, no actor)", () => {
  it("the lifecycle rows, word for word", () => {
    // a state dot and the state's name lead each row (lib/market-state.ts, 2026-12-05)
    assert.match(c, /\[<><StateDot k="paused" \/>Trading paused<\/>, "Trading is paused\. Removing liquidity, results and payouts can never be paused\.", "Remove liquidity"\]/);
    assert.match(c, /\[<><StateDot k="challenged" \/>Challenged<\/>, "The challenge is reviewed against the station data and ruled YES, NO or called off within 7 days\. With no ruling by then, the posted result stands\.", "Wait"\]/);
  });
  it("'admin' only on the Architecture page; never 'POW team'", () => {
    const arch = c.indexOf('slug: "architecture"');
    const after = c.indexOf('slug: "account"');
    const outside = c.slice(0, arch) + c.slice(after);
    assert.doesNotMatch(outside.replace(/^\s*(\/\/|\*|\/\*).*$/gm, ""), /\badmin\b/i);
    assert.doesNotMatch(c, /POW team/i);
    for (const f of ["src/components/MarketCards.tsx", "src/components/ResultPanel.tsx", "src/pages/bets/index.tsx"]) {
      const text = read(f).split("\n").filter((x) => !/^\s*(\/\/|\*|\/\*)/.test(x)).join("\n");
      assert.doesNotMatch(text, /the admin|POW team/i, f);
    }
  });
  it("the Data sources opening line holds while Alta (a resort report, opened before 2026-12-02) is open", () => {
    assert.match(c, /Markets settle from real measuring stations:/);
    assert.doesNotMatch(c, /Every market settles from a real measuring station/);
  });
});
