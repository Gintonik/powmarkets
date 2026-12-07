// The overnight bug hunt of 2026-12-07 (side-session notes bug-hunt-dec7.md): one test per rule.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { AMBIGUOUS_DECIMAL, amountChars, formatCents, parseUsd, priceCents, readDecimalText } from "../../src/lib/money.ts";
import { countedDays, earlyResultUntil } from "../../src/lib/snowbar.ts";
import { plural, usdSigned } from "../../src/client/fmt.ts";
import { toCent } from "../../src/lib/pnl.ts";

const read = (f: string) => readFileSync(join(import.meta.dirname, "../..", f), "utf8");
const usd = (s: string) => {
  const t = readDecimalText(amountChars(s));
  return t === null ? "ambiguous" : parseUsd(t);
};

describe("a decimal comma is a decimal mark, never a 10x bet", () => {
  it("one comma is cents: 2,5 is $2.50, not $25", () => {
    assert.equal(usd("2,5"), 2_500_000n);
    assert.equal(usd("2,50"), 2_500_000n);
    assert.equal(usd("20,05"), 20_050_000n);
    assert.equal(usd(",5"), null); // no whole part: the grammar refuses it, as ".5"
    assert.equal(usd("2.5"), 2_500_000n);
    assert.equal(usd("25"), 25_000_000n);
    // a dot is always the decimal mark, as before (the confirm screen shows the amount)
    assert.equal(readDecimalText("1.000"), "1.000");
    assert.equal(readDecimalText("10,00"), "10.00");
  });
  it("anything that could be a thousands mark is refused, with words", () => {
    for (const s of ["1,000", "10,000", "1,000,5", "1.000,50", "1,000.50", "2,5,0", "2.5,0"]) assert.equal(usd(s), "ambiguous", s);
    assert.match(AMBIGUOUS_DECIMAL, /2\.50 or 2,50/);
  });
  it("the box keeps the comma (it used to drop it)", () => {
    assert.equal(amountChars("2,5"), "2,5");
    assert.equal(amountChars("$ 2,5x"), "2,5");
  });
  it("the trade panel reads every box through readDecimalText and says AMBIGUOUS_DECIMAL", () => {
    const t = read("src/components/TradePanel.tsx");
    assert.doesNotMatch(t, /replace\(\/\[\^0-9\.\]\/g/);
    assert.equal(t.split("amountChars(e.target.value)").length - 1, 3, "dollars, shares, price protection");
    assert.match(t, /const usdText = readDecimalText\(usd\);\s*const a = usdText === null \? null : parseUsd\(usdText\);/);
    assert.match(t, /const sharesText = readDecimalText\(shares\);\s*const s = sharesText === null \? null : parseShares\(sharesText\);/);
    assert.match(t, /usdText === null\s*\? AMBIGUOUS_DECIMAL/);
    assert.match(t, /sharesText === null \? AMBIGUOUS_DECIMAL/);
    assert.match(t, /parseSlippagePercent\(readDecimalText\(v\) \?\? ""\)/);
    // a malformed amount isn't "Enter at least $1" (1.0000001)
    assert.match(t, /"Enter an amount in dollars, like 20 or 2\.50\."/);
  });
});

describe("one price rule: the chance is the YES price, and YES + NO is 100¢", () => {
  it("YES + NO = 100 for every price, open or not", () => {
    for (const open of [true, false])
      for (let b = 0; b <= 10_000; b++) assert.equal(priceCents(b, open) + priceCents(10_000 - b, open), 100, `${b} ${open}`);
  });
  it("nearest cent, a half to the even cent", () => {
    assert.equal(priceCents(5465, true), 55); // Hinterstoder: 55% chance and Yes 55¢, No 45¢
    assert.equal(priceCents(4535, true), 45);
    assert.equal(priceCents(5470, true), 55); // the docs example, "54.7¢ (shown as 55¢)"
    assert.equal(priceCents(5450, true), 54);
    assert.equal(priceCents(4550, true), 46);
    assert.equal(priceCents(5550, true), 56);
    assert.equal(formatCents(3449, true), "34¢");
  });
  it("every chance on the site uses it; no Math.round(py / 100) left", () => {
    for (const f of ["src/components/MarketCards.tsx", "src/components/Featured.tsx", "src/pages/m/index.tsx", "src/lib/opened.ts", "src/lib/spark.ts"]) {
      assert.doesNotMatch(read(f), /Math\.round\([^)]*\/ 100\)/, f);
      assert.match(read(f), /priceCents\(/, f);
    }
    assert.match(read("src/docs/content.tsx"), /54\.7¢ \(shown as 55¢\)/);
    assert.match(read("src/docs/content.tsx"), /so YES and NO always add up to 100¢/);
  });
});

describe("a result counted when the line was reached (Kurodake)", () => {
  // market 2 as the API had it: window Dec 4 08:00 to Dec 6 08:00 JST, result counted to the end of day 1
  const m = { window_end: 1796425200, report: { observed_until: 1796338800 } };
  const windowDays = [
    { date: "2026-12-04", start: 1796252400, end: 1796338800 },
    { date: "2026-12-05", start: 1796338800, end: 1796425200 },
  ];
  const days = [
    { day: "2026-12-04", mm: 200 },
    { day: "2026-12-05", mm: 50 },
  ];
  it("is found, and the goal bar's day chips add up to the result", () => {
    assert.equal(earlyResultUntil(m), 1796338800);
    assert.deepEqual(countedDays(windowDays, days, earlyResultUntil(m)), [{ day: "2026-12-04", mm: 200 }]);
  });
  it("a whole-window result, or none, keeps every day", () => {
    assert.equal(earlyResultUntil({ window_end: 1796425200, report: { observed_until: 1796425200 } }), null);
    assert.equal(earlyResultUntil({ window_end: 1796425200, report: null }), null);
    assert.deepEqual(countedDays(windowDays, days, null), days);
  });
  it("the page, the result box and the chart say it", () => {
    assert.match(read("src/pages/m/index.tsx"), /days: countedDays\(windowDays, m\.snow_so_far\.days, earlyResultUntil\(m\)\),/);
    const r = read("src/components/ResultPanel.tsx");
    assert.match(r, /It was counted when the line was reached, on \$\{earlyDay\(m, early, n\.tz\)\}/);
    assert.match(r, /\.find\(\(d\) => d\.end === until\)/);
    assert.match(r, /snow after that doesn't change the result\./);
    assert.match(r, /\{heading\}<\/b>\.\{earlyNote\}/);
    assert.match(read("src/components/Charts.tsx"), /`result counted at \$\{snowLabel\(m\.report\.value_mm, n\.hint\)\}`/);
  });
});

describe("the leaderboard and the profile round profit the same way", () => {
  it("nearest cent, halves away from zero (deano: +$40.48 on both)", () => {
    assert.equal(usdSigned(40_476_795n), "+$40.48");
    assert.equal(usdSigned(toCent(40_476_795n)), "+$40.48");
    assert.equal(usdSigned(-40_476_795n), "−$40.48");
    assert.equal(usdSigned(40_474_999n), "+$40.47");
    assert.equal(usdSigned(4_999n), "$0.00");
    assert.equal(usdSigned(5_000n), "+$0.01");
    assert.equal(usdSigned(0n), "$0.00");
  });
  it("1 bet, 2 bets; the Powder board in the viewer's units", () => {
    assert.equal(plural(1, "bet", "bets"), "1 bet");
    assert.equal(plural(2, "bet", "bets"), "2 bets");
    const s = read("src/pages/season/index.tsx");
    assert.match(s, /\{plural\(r\.bets, "bet", "bets"\)\}/);
    assert.match(s, /toCent\(profit\) >= 0n \? "up" : "dn"/);
    assert.doesNotMatch(s, /powder_cm\} cm/);
    assert.match(s, /snowLabel\(Math\.round\(cm \* 10\), viewerUnits\(\)\)/);
    assert.match(read("src/components/ProfileCard.tsx"), /snowLabel\(Math\.round\(d\.powderCm \* 10\), d\.units\)/);
  });
});

describe("docs tables fit a phone", () => {
  it("each cell carries its heading; under 560 px a row is a card", () => {
    assert.match(read("src/docs/content.tsx"), /<td key=\{j\} data-h=\{head\[j\]\}>/);
    assert.match(read("src/styles/pow.css"), /@media \(max-width:560px\)\{\s*\.doc-table thead\{display:none\}/);
  });
});

describe("called off always says each share pays 50¢", () => {
  it("every 'resolves 50/50' on the screens says it on the same line (the challenge dialog left it out)", () => {
    for (const f of ["src/components/ResultPanel.tsx", "src/components/Claim.tsx", "src/components/MarketCards.tsx", "src/pages/bets/index.tsx"])
      for (const l of read(f).split("\n").filter((x) => x.includes("resolves 50/50"))) assert.match(l, /pays 50¢/, f);
  });
});

describe("bug hunt leftovers", () => {
  // The walletList setting (to skip the WalletConnect directory fetch) was reverted 2026-12-07: Google sign-in
  // stopped completing after it shipped. Privy keeps its default wallet list; sign-in stays email and Google.
  it("Privy sign-in is email and Google, with Privy's default wallet list", () => {
    const r = read("src/client/PrivyRoot.tsx");
    assert.doesNotMatch(r, /walletList:/);
    assert.match(r, /loginMethods: \["email", "google"\]/);
  });
  it("/m/ with no id: the first client render is the static one (no hydration error)", () => {
    const m = read("src/pages/m/index.tsx");
    assert.match(m, /const \[mounted, setMounted\] = useState\(false\);\s*useEffect\(\(\) => setMounted\(true\), \[\]\);\s*const ready = mounted && router\.isReady;/);
    assert.doesNotMatch(m, /router\.isReady &&/);
  });
  it("a market that doesn't exist says so, without 'Try again' or a forecast request", () => {
    const m = read("src/pages/m/index.tsx");
    assert.match(m, /status === 404 \? \(\s*\/\/[^\n]*\n\s*<div className="empty">\s*<b>We couldn&apos;t find that market\.<\/b>\s*<Link href="\/">/);
    assert.match(m, /const fc = useForecast\(m \? id : null\);/);
  });
});
