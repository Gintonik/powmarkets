// Market logos (docs/webapp.md §1.7): one optional file per market, checked at build time; otherwise a
// mountain with the country flag. No bundled set of resort logos.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { COUNTRY_NAME, countryOfTz, logoSrc } from "../../src/lib/resort-mark.ts";
// Plain .mjs build script (tests are outside tsc).
import { MAX_BYTES, Refusal, problemsOf, scanLogos } from "../../scripts/gen-logos.mjs";

const APP = fileURLToPath(new URL("../../", import.meta.url));
const REPO = fileURLToPath(new URL("../../../", import.meta.url));
const SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><path d="M0 0h10v10z"/></svg>';
const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
const WEBP = Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBPVP8 ")]);

function dir(files: Record<string, string | Buffer>): string {
  const d = mkdtempSync(join(tmpdir(), "logos-"));
  for (const [n, b] of Object.entries(files)) writeFileSync(join(d, n), b);
  return d;
}

describe("logoSrc", () => {
  const logos = { "7": "markets/7.svg", "8": "markets/9.svg", "10": "https://evil.example/10.svg" };
  it("only the market's own file under /markets/", () => {
    assert.equal(logoSrc({ market_id: "7" }, logos), "/markets/7.svg");
    assert.equal(logoSrc({ market_id: "8" }, logos), null);
    assert.equal(logoSrc({ market_id: "10" }, logos), null);
    assert.equal(logoSrc({ market_id: "0" }, logos), null);
    assert.equal(logoSrc({ market_id: "__proto__" }, logos), null);
    assert.equal(logoSrc({ market_id: "toString" }, logos), null);
  });
});

describe("country flag fallback", () => {
  it("the planned regions' zones (2026-12-04) have a country, a flag and a zone name", async () => {
    const { zoneName } = await import("../../src/client/time.ts");
    const flags = readFileSync(APP + "src/components/ResortMark.tsx", "utf8");
    for (const [tz, c, name] of [
      ["Europe/Rome", "IT", "Italian time"],
      ["Europe/Vaduz", "LI", "Liechtenstein time"],
      ["Europe/Zurich", "CH", "Swiss time"],
      ["Europe/Vienna", "AT", "Austrian time"],
      ["Europe/Paris", "FR", "French time"],
      ["Europe/Madrid", "ES", "Spanish time"],
      ["Europe/Andorra", "AD", "Andorran time"],
      ["Europe/Berlin", "DE", "German time"],
      ["Europe/Ljubljana", "SI", "Slovenian time"],
      ["Europe/Oslo", "NO", "Norwegian time"],
      ["Europe/Helsinki", "FI", "Finnish time"],
      ["Europe/Bratislava", "SK", "Slovak time"],
      ["Europe/Prague", "CZ", "Czech time"],
      ["Europe/Warsaw", "PL", "Polish time"],
      ["America/Vancouver", "CA", "Pacific time"],
      ["America/Toronto", "CA", "Eastern time"],
      ["America/New_York", "US", "Eastern time"],
    ] as const) {
      assert.equal(countryOfTz(tz), c, tz);
      assert.ok(COUNTRY_NAME[c], c);
      assert.match(flags, new RegExp(`^  ${c}: \\(`, "m"), `flag ${c}`);
      assert.equal(zoneName(tz, 1_796_392_800), name, tz);
    }
  });
  it("every time zone in sources.yaml has a country with a flag", () => {
    const yaml = readFileSync(REPO + "oracle/sources.yaml", "utf8");
    const zones = new Set([...yaml.matchAll(/^\s+tz:\s*"([^"]+)"/gm)].map((x) => x[1]!));
    assert.ok(zones.size > 0);
    for (const tz of zones) {
      const c = countryOfTz(tz);
      assert.ok(c, `no country for ${tz}`);
      assert.ok(COUNTRY_NAME[c]);
    }
  });
  it("the new regions' zones (EASTNA, CALIFORNIA, PYRENEES, CARPATHIANS) have a country, a flag and a zone name", async () => {
    const { zoneName } = await import("../../src/client/time.ts");
    for (const [tz, c] of [
      ["America/New_York", "US"],
      ["America/Detroit", "US"],
      ["America/Toronto", "CA"],
      ["America/Montreal", "CA"],
      ["America/Halifax", "CA"],
      ["America/Moncton", "CA"],
      ["America/St_Johns", "CA"],
      ["America/Los_Angeles", "US"],
      ["Europe/Madrid", "ES"],
      ["Europe/Andorra", "AD"],
      ["Europe/Paris", "FR"],
      ["Europe/Warsaw", "PL"],
      ["Europe/Bratislava", "SK"],
      ["Europe/Bucharest", "RO"],
      ["Europe/Kyiv", "UA"],
      ["Europe/Kiev", "UA"],
    ] as const) {
      assert.equal(countryOfTz(tz), c, tz);
      assert.ok(COUNTRY_NAME[c], c);
    }
    for (const [tz, n] of [
      ["America/New_York", "Eastern time"],
      ["America/Detroit", "Eastern time"],
      ["America/Toronto", "Eastern time"],
      ["America/Montreal", "Eastern time"],
      ["America/Halifax", "Atlantic time"],
      ["America/Moncton", "Atlantic time"],
      ["America/St_Johns", "Newfoundland time"],
      ["America/Los_Angeles", "Pacific time"],
      ["Europe/Madrid", "Spanish time"],
      ["Europe/Andorra", "Andorran time"],
      ["Europe/Paris", "French time"],
      ["Europe/Warsaw", "Polish time"],
      ["Europe/Bratislava", "Slovak time"],
      ["Europe/Bucharest", "Romanian time"],
      ["Europe/Kyiv", "Ukrainian time"],
      ["Europe/Kiev", "Ukrainian time"],
    ] as const)
      assert.equal(zoneName(tz, 0), n, tz);
    const marks = readFileSync(APP + "src/components/ResortMark.tsx", "utf8");
    for (const c of ["ES", "AD", "PL", "SK", "RO", "UA"]) assert.match(marks, new RegExp(`\\n  ${c}: \\(`), c);
  });
  it("unknown zones (and UTC, used when rules are not confirmed) get no flag", () => {
    assert.equal(countryOfTz("UTC"), null);
    assert.equal(countryOfTz("Europe/London"), null); // Berlin has a flag since 2026-12-04
    assert.equal(countryOfTz("constructor"), null);
  });
});

describe("gen-logos (build-time check of public/markets)", () => {
  it("a missing or empty folder means no logos", () => {
    assert.deepEqual(scanLogos(join(tmpdir(), "no-such-logos-dir-xyz")), {});
    assert.deepEqual(scanLogos(dir({})), {});
  });
  it("lists good files by market id", () => {
    assert.deepEqual(scanLogos(dir({ "7.svg": SVG, "12.png": PNG, "0.webp": WEBP })), {
      "0": "markets/0.webp",
      "7": "markets/7.svg",
      "12": "markets/12.png",
    });
  });
  it("refuses bad names, two files for one market, wrong formats and big files", () => {
    for (const files of [
      { "alta.svg": SVG },
      { "07.svg": SVG },
      { "7.gif": SVG },
      { "7.svg.bak": SVG },
      { "7.svg": SVG, "7.png": PNG },
      { "7.png": SVG },
      { "7.webp": PNG },
      { "7.svg": "" },
      { "7.svg": SVG.replace("</svg>", `<path d="${"M0 0".repeat(MAX_BYTES / 4)}"/></svg>`) },
    ])
      assert.throws(() => scanLogos(dir(files)), Refusal, JSON.stringify(Object.keys(files)));
  });
  it("refuses a symlink or a folder", () => {
    const d = dir({});
    const outside = join(dir({ "x.svg": SVG }), "x.svg");
    symlinkSync(outside, join(d, "7.svg"));
    assert.throws(() => scanLogos(d), Refusal);
    const d2 = dir({});
    mkdirSync(join(d2, "8.svg"));
    assert.throws(() => scanLogos(d2), Refusal);
  });
  it("unsafe SVGs are refused (fails closed on unknown elements)", () => {
    for (const bad of [
      '<svg><script>alert(1)</script></svg>',
      '<svg onload="x()"><path d="M0 0"/></svg>',
      '<svg><foreignObject/></svg>',
      '<svg><image href="https://x.example/a.png"/></svg>',
      '<svg><use href="https://x.example/a.svg#b"/></svg>',
      '<svg><a href="javascript:x()"><path/></a></svg>',
      '<svg><style>@import url(https://x.example/a.css)</style></svg>',
      '<svg><path style="fill:url(https://x.example/f)"/></svg>',
      '<svg><path fill="url(data:x)"/></svg>',
      '<?xml version="1.0"?><svg/>',
      '<!DOCTYPE svg [<!ENTITY x "y">]><svg/>',
      "<svg><!-- c --></svg>",
      "<svg><animate/></svg>",
      "<svg><feImage/></svg>",
      "<html><svg/></html>",
    ])
      assert.notDeepEqual(problemsOf("1.svg", Buffer.from(bad)), [], bad);
    assert.deepEqual(problemsOf("1.svg", Buffer.from(SVG)), []);
    assert.deepEqual(problemsOf("1.svg", Buffer.from('<svg><use href="#a"/><path fill="url(#g)"/></svg>')), []);
  });
  it("the repo's own public/markets passes (if it has any files)", () => {
    assert.doesNotThrow(() => scanLogos(APP + "public/markets"));
  });
  it("runs with every build (chained to gen-config)", () => {
    const pkg = JSON.parse(readFileSync(APP + "package.json", "utf8")) as { scripts: Record<string, string> };
    assert.match(pkg.scripts["gen-config"]!, /gen-logos\.mjs --dir public\/markets --out src\/generated\/market-logos\.ts/);
    assert.match(pkg.scripts["build"]!, /^npm run gen-config && /);
  });
});

describe("rendering", () => {
  const read = (rel: string) => readFileSync(APP + rel, "utf8");
  it("cards and the market page use the mark; decorative; onError falls back to mountain + flag", () => {
    assert.match(read("src/components/MarketCards.tsx"), /<ResortMark m=\{m\} \/>/);
    assert.match(read("src/pages/m/index.tsx"), /<ResortMark m=\{m\} size="lg" \/>/);
    const c = read("src/components/ResortMark.tsx");
    assert.match(c, /alt=""/);
    assert.match(c, /aria-hidden="true"/);
    assert.match(c, /onError=/);
    assert.match(c, /<Mountain \/>/);
    assert.match(c, /countryOfTz\(n\.tz\)/);
  });
  it("no bundled resort logo set is left behind", () => {
    assert.throws(() => readFileSync(APP + "public/resorts/100.svg"));
  });
});
