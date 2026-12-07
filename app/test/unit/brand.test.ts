// POW rebrand (brand kit "Glacier Navy", 2026-12-02; the site stays dark): exact kit tokens and the
// derived dark ones (AA contrast), Rubik + JetBrains Mono (numbers only), the outlined wordmark and the exact flake,
// nav "POW Map", the name "POW Markets" with the home headline "Trade the storm" (TAGLINE), the footer
// ("Snowfall prediction markets · Built on Solana", Branding, X), and the
// /branding page with its static kit (SVG + PNG + zip, never generated at runtime).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { DARK_COLORS, KIT_COLORS, LOGOS, TAGLINE, X_URL } from "../../src/lib/brand.ts";
import { WORDMARK } from "../../src/lib/wordmark.ts";

const APP = fileURLToPath(new URL("../../", import.meta.url));
const read = (rel: string) => readFileSync(APP + rel, "utf8");
const tokens = read("src/styles/tokens.css");
const tok = (name: string): string => {
  const m = new RegExp(`--${name}:(#[0-9A-F]{6});`).exec(tokens);
  assert.ok(m, name);
  return m[1]!;
};
const lum = (hex: string): number => {
  const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * c[0]! + 0.7152 * c[1]! + 0.0722 * c[2]!;
};
const contrast = (a: string, b: string): number => {
  const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
  return (x! + 0.05) / (y! + 0.05);
};

describe("tokens", () => {
  it("the kit's colours, exactly", () => {
    const kit = { "pow-navy": "#0E2A47", "pow-glacier": "#3FA9F5", "pow-ice": "#EAF2F8", "pow-white": "#FFFFFF", "pow-slate": "#4A5B70", "pow-line": "#D6E2EC", "pow-yes": "#1FA67A", "pow-no": "#E5484D", "pow-yes-tint": "#E3F5EE", "pow-yes-ink": "#146B4F", "pow-no-tint": "#FDE8E9", "pow-no-ink": "#A8282D" };
    for (const [k, v] of Object.entries(kit)) assert.equal(tok(k), v, k);
    for (const c of KIT_COLORS) assert.ok(tokens.toUpperCase().includes(c.hex), c.name);
    for (const c of DARK_COLORS) assert.ok(tokens.toUpperCase().includes(c.hex), c.name);
  });
  it("dark text passes WCAG AA (4.5:1) on every surface it sits on", () => {
    const surfaces = ["pow-bg", "pow-surface", "pow-surface-2"].map(tok);
    for (const t of ["pow-text", "pow-text-2", "pow-yes-text", "pow-no-text"]) for (const s of surfaces) assert.ok(contrast(tok(t), s) >= 4.5, `${t} on ${s}`);
    assert.ok(contrast(tok("pow-accent"), tok("pow-bg")) >= 4.5);
    assert.ok(contrast(tok("pow-accent"), tok("pow-surface")) >= 4.5);
    assert.ok(contrast(tok("pow-yes-text"), tok("pow-yes-soft")) >= 4.5);
    assert.ok(contrast(tok("pow-no-text"), tok("pow-no-soft")) >= 4.5);
    assert.ok(contrast(tok("pow-navy"), tok("pow-yes-solid")) >= 4.5);
    assert.ok(contrast(tok("pow-navy"), tok("pow-no-solid")) >= 4.5);
    assert.ok(contrast(tok("pow-slate"), tok("pow-bg")) < 4.5, "Slate is for light surfaces only");
    assert.equal(tok("pow-bg"), "#0E2A47");
  });
  it("the kit carries the same tokens file; the theme loads after night.css", () => {
    assert.equal(read("public/brand/pow-tokens.css"), tokens);
    const a = read("src/pages/_app.tsx");
    assert.ok(a.indexOf('import "../styles/tokens.css"') >= 0);
    assert.ok(a.indexOf('import "../styles/pow.css"') > a.indexOf('import "../styles/night.css"'));
  });
});

describe("type", () => {
  const a = read("src/pages/_app.tsx");
  it("Rubik 400/500/700/900 and JetBrains Mono 500; the old faces are gone", () => {
    assert.match(a, /Rubik\(\{ subsets: \["latin"\], weight: \["400", "500", "700", "900"\], variable: "--font-rubik"/);
    assert.match(a, /JetBrains_Mono\(\{ subsets: \["latin"\], weight: \["500"\], variable: "--font-mono"/);
    assert.doesNotMatch(a, /Anton|Outfit|Inter\b|Permanent_Marker/);
  });
  it("numbers in mono, headlines Rubik 900", () => {
    const p = read("src/styles/pow.css");
    assert.match(p, /\.tile \.v,\.lbr \.val,[^{]*\{\s*font-family:var\(--mono\);font-weight:500/);
    assert.match(p, /\.sec-h h2[^{]*\{\s*font-family:var\(--display\);font-weight:900;letter-spacing:-\.03em/);
  });
});

describe("logo", () => {
  it("the wordmark is outlined paths (no font needed) and the flake is the kit's, exactly", () => {
    assert.ok(WORDMARK.d.startsWith("M") && WORDMARK.d.length > 500);
    const w = read("src/components/Wordmark.tsx");
    assert.match(w, /\[20, 4, 20, 36\],\s*\[6\.1, 12, 33\.9, 28\],\s*\[6\.1, 28, 33\.9, 12\]/);
    assert.match(w, /strokeWidth="7" strokeLinecap="round"/);
    for (const l of LOGOS) {
      const s = read(`public/brand/${l.file}.svg`);
      assert.doesNotMatch(s, /<text|font-family/, l.file);
      assert.ok(s.includes(`fill="${l.text}"`) && s.includes(`stroke="${l.flake}"`), l.file);
    }
  });
  it("the top bar shows the wordmark, labelled POW Markets", () => {
    const t = read("src/components/TopBar.tsx");
    assert.match(t, /<Link className="logo" href="\/" aria-label="POW Markets home">\s*<Wordmark \/>/);
    assert.doesNotMatch(t, /pow\.markets</);
  });
  it("favicon and app icons: the white flake on a navy rounded square", () => {
    const d = read("src/pages/_document.tsx");
    assert.match(d, /<link rel="icon" href="\/favicon\.svg" type="image\/svg\+xml" \/>/);
    assert.match(d, /<link rel="apple-touch-icon" href="\/apple-touch-icon\.png" \/>/);
    assert.match(d, /<meta name="theme-color" content="#0E2A47" \/>/);
    assert.match(read("public/favicon.svg"), /rx="238\.59" fill="#0E2A47"/);
    for (const f of ["favicon.svg", "apple-touch-icon.png", "icon-192.png", "icon-512.png", "favicon-32.png"]) assert.ok(existsSync(APP + "public/" + f), f);
  });
});

describe("names, nav and footer", () => {
  const l = read("src/components/Layout.tsx");
  it("POW Map everywhere the map is named; never Pow Map or Forecast", () => {
    for (const f of ["src/components/TopBar.tsx", "src/components/Layout.tsx", "src/components/ProfileCard.tsx", "src/pages/faq/index.tsx", "src/pages/terms/index.tsx"]) {
      assert.doesNotMatch(read(f), /Pow Map|Forecast ↗/, f);
    }
    assert.match(read("src/components/TopBar.tsx"), /POW Map <IconExt \/>/);
    assert.match(l, /<span>POW Map<\/span>/);
  });
  it("the name is POW Markets in text and titles; the domain only in URLs", () => {
    const walk = (dir: string): string[] =>
      readdirSync(APP + dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(`${dir}/${e.name}`) : [`${dir}/${e.name}`]));
    for (const f of walk("src").filter((f) => f.endsWith(".tsx")))
      assert.doesNotMatch(read(f).replace(/https?:\/\/[^\s"'`]+|[\w.-]+@pow\.markets/g, ""), /pow\.markets/, f);
    assert.equal(TAGLINE, "Trade the storm");
    const h = read("src/pages/index.tsx");
    assert.match(h, /<title>\{`POW Markets · \$\{TAGLINE\}`\}<\/title>/);
    // the home hero: the headline above the featured market (which stays as it was), over the storm loop
    assert.match(h, /<StormHero\s+title=\{\s*<h1 className="home-h">\s*\{TAGLINE\}/);
    assert.ok(h.indexOf('className="home-h"') < h.indexOf("<FeaturedMarket"));
    // the subline (replaces "Snowfall prediction markets"), then the devnet note
    assert.match(
      read("src/components/StormHero.tsx"),
      /<p className="storm-sub">Snowfall prediction markets on Solana\. Watch the storm roll in, then call it\.<\/p>[\s\S]*<p className="home-note">Running on Solana devnet<\/p>/,
    );
  });
  it("footer: wordmark + tagline, the X icon, the name line and © POW Markets; Branding is in the docs library", () => {
    assert.match(l, /<div className="foot-brand">\s*<Wordmark height=\{16\} \/>\s*<span>Snowfall prediction markets · Built on Solana<\/span>/);
    const foot = l.slice(l.indexOf('<footer className="foot wrap">'), l.indexOf("</footer>"));
    assert.doesNotMatch(foot, /Trade the storm|GitHub/);
    assert.match(read("src/docs/content.tsx"), /<Link href="\/branding\/">Branding<\/Link>/);
    assert.match(foot, /<a className="foot-x" href=\{X_URL\} target="_blank" rel="noopener noreferrer" aria-label="POW Markets on X">\s*<IconX \/>\s*<\/a>/);
    assert.equal(X_URL, "https://x.com/pow_markets");
    assert.doesNotMatch(l, /Discord/);
    assert.match(l, /Devnet beta · © 2026 POW Markets/);
  });
  it("link previews carry the name and tagline", () => {
    const d = read("src/pages/_document.tsx");
    assert.match(d, /<meta name="description" content=\{`POW Markets\. \$\{TAGLINE\}\. Snowfall prediction markets on Solana's devnet\.`\} \/>/);
    assert.match(d, /<meta property="og:title" content=\{`POW Markets · \$\{TAGLINE\}`\} \/>/);
    assert.match(d, /<meta property="og:image" content="https:\/\/pow\.markets\/brand\/pow-og\.jpg" \/>/);
    assert.match(d, /<meta property="og:image:width" content="1200" \/>/);
    assert.match(d, /<meta property="og:image:height" content="630" \/>/);
    assert.match(d, /<meta name="twitter:image" content="https:\/\/pow\.markets\/brand\/pow-og\.jpg" \/>/);
    // The link-preview card is 1200x630 (1.91:1), the size every platform shows without cropping.
    const og = readFileSync(APP + "public/brand/pow-og.jpg");
    assert.equal(og[0], 0xff); assert.equal(og[1], 0xd8);
    assert.ok(og.length < 300_000, "preview card stays small enough for WhatsApp");
  });
});

describe("/branding", () => {
  const b = read("src/pages/branding/index.tsx");
  it("sections 01–07, the kit's downloads, copy in try/catch", () => {
    for (const [n, t] of [["01", "Logo"], ["02", "Stand-alone logo"], ["03", "Typography"], ["04", "Colour · Glacier Navy"], ["05", "System"], ["06", "Wallpapers"], ["07", "Banners"]])
      assert.ok(b.includes(`n="${n}" title="${t}"`), n);
    assert.match(b, /try \{\s*await navigator\.clipboard\.writeText\(hex\);/);
    assert.match(b, /href=\{KIT_ZIP\} download/);
    assert.match(read("public/sitemap.xml"), /https:\/\/pow\.markets\/branding\//);
  });
  it("every asset the page links exists; the zip holds them all", () => {
    const files = ["pow-logo-primary", "pow-logo-reversed", "pow-logo-mono-navy", "pow-logo-mono-white", "pow-icon-navy", "pow-icon-ice", "pow-app-icon", "pow-wallpaper-navy", "pow-wallpaper-flake", "pow-x-header"];
    const zip = readFileSync(APP + "public/brand/pow-brand-kit.zip").toString("latin1");
    for (const f of files)
      for (const ext of [".svg", ".png"]) {
        assert.ok(existsSync(`${APP}public/brand/${f}${ext}`), f + ext);
        assert.ok(zip.includes(`pow-brand-kit/${f}${ext}`), `zip ${f}${ext}`);
      }
    assert.ok(zip.includes("pow-brand-kit/README.txt") && zip.includes("pow-brand-kit/pow-tokens.css"));
    const png = readFileSync(APP + "public/brand/pow-wallpaper-navy.png");
    assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [1290, 2796]);
    const x = readFileSync(APP + "public/brand/pow-x-header.png");
    assert.deepEqual([x.readUInt32BE(16), x.readUInt32BE(20)], [1500, 500]);
  });
});
