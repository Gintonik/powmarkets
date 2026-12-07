// src/lib/money.ts — docs/webapp.md §5.1 (parse without floats; display rounding), design brief §6
// (dollars and cents), mockup helpers `money`, `cents`, `sh`.
import { describe, it, before } from "node:test";
import assert from "node:assert/strict";

type Money = typeof import("../../src/lib/money.ts");
let m: Money;
before(async () => {
  m = await import("../../src/lib/money.ts");
});

const U64_MAX = 18_446_744_073_709_551_615n;

describe("parseUsd (^\\d{1,7}(\\.\\d{1,6})?$, ≤ $1,000,000 → micro-USDC)", () => {
  const accept: [string, bigint][] = [
    ["1", 1_000_000n],
    ["0.000001", 1n],
    ["20", 20_000_000n],
    ["47.6", 47_600_000n],
    ["47.60", 47_600_000n],
    ["0.1", 100_000n],
    ["0.10", 100_000n],
    ["1.234567", 1_234_567n],
    ["0", 0n],
    ["01", 1_000_000n],
    ["999999.999999", 999_999_999_999n],
    ["1000000", 1_000_000_000_000n],
    ["1000000.0", 1_000_000_000_000n],
    ["1000000.000000", 1_000_000_000_000n],
    ["0.3", 300_000n], // 0.1 + 0.2 style float traps
    ["0.29", 290_000n],
    ["1.005", 1_005_000n], // parseFloat("1.005") * 1e6 = 1004999.999…
    ["4.35", 4_350_000n], // parseFloat("4.35") * 1e6 = 4349999.999…
  ];
  for (const [s, want] of accept)
    it(`accepts ${JSON.stringify(s)} → ${want}`, () => assert.equal(m.parseUsd(s), want));

  const refuse = [
    "0.0000001", // 7 decimals
    "1e3",
    "1E3",
    "-1",
    "+1",
    "1,000",
    "1 000",
    "",
    ".",
    ".5",
    "1.",
    " 1",
    "1 ",
    "$1",
    "1.2.3",
    "0x10",
    "Infinity",
    "NaN",
    "１", // full-width digit
    "١", // Arabic-Indic digit
    "1000000.000001", // over $1,000,000
    "1000001",
    "9999999",
    "12345678", // 8 integer digits
    "1\n",
    "1_000",
  ];
  for (const s of refuse)
    it(`refuses ${JSON.stringify(s)}`, () => assert.equal(m.parseUsd(s), null));
});

describe("parseShares (same grammar, shares → 6-decimal base units)", () => {
  it("accepts and converts", () => {
    assert.equal(m.parseShares("41.3"), 41_300_000n);
    assert.equal(m.parseShares("1"), 1_000_000n);
    assert.equal(m.parseShares("0.000001"), 1n);
    assert.equal(m.parseShares("123.456789"), 123_456_789n);
  });
  it("refuses what parseUsd refuses by grammar", () => {
    for (const s of ["0.0000001", "1e3", "-1", "1,000", "", ".5", "1.", "abc", " 2"])
      assert.equal(m.parseShares(s), null, s);
  });
});

describe("formatUsd: gets/guaranteed → floor to the cent, pays/fee → ceil (docs/webapp.md §5.1)", () => {
  const cases: [bigint, string, string][] = [
    // micro,           floor,                    ceil
    [0n, "$0.00", "$0.00"],
    [1n, "$0.00", "$0.01"],
    [9_999n, "$0.00", "$0.01"],
    [10_000n, "$0.01", "$0.01"],
    [10_001n, "$0.01", "$0.02"],
    [999_999n, "$0.99", "$1.00"],
    [1_000_000n, "$1.00", "$1.00"],
    [47_600_000n, "$47.60", "$47.60"],
    [47_609_999n, "$47.60", "$47.61"],
    [124_500_000n, "$124.50", "$124.50"],
    [1_234_567_890n, "$1,234.56", "$1,234.57"],
    [1_234_570_000n, "$1,234.57", "$1,234.57"],
    [9_999_999n, "$9.99", "$10.00"],
    [999_999_999n, "$999.99", "$1,000.00"],
    [1_000_000_000_000n, "$1,000,000.00", "$1,000,000.00"],
    [U64_MAX, "$18,446,744,073,709.55", "$18,446,744,073,709.56"], // exact: no Number() on amounts
  ];
  for (const [micro, fl, ce] of cases) {
    it(`${micro} → ${fl} / ${ce}`, () => {
      assert.equal(m.formatUsd(micro, "floor"), fl);
      assert.equal(m.formatUsd(micro, "ceil"), ce);
    });
  }
  it("negative amounts use the minus sign U+2212 before the dollar sign: −$5.00", () => {
    assert.equal(m.formatUsd(-5_000_000n, "floor"), "−$5.00");
    assert.equal(m.formatUsd(-5_000_000n, "ceil"), "−$5.00");
    assert.equal(m.formatUsd(-1_234_560_000n, "floor"), "−$1,234.56");
  });
});

describe("formatShares: floor to 0.1 (mockup `sh`: one decimal, en-US grouping)", () => {
  const cases: [bigint, string][] = [
    [41_300_000n, "41.3"],
    [41_399_999n, "41.3"],
    [41_350_000n, "41.3"], // floor, not round
    [41_000_000n, "41.0"],
    [0n, "0.0"],
    [99_999n, "0.0"],
    [100_000n, "0.1"],
    [999_999_999n, "999.9"],
    [1_234_567_000_000n, "1,234,567.0"],
  ];
  for (const [u, want] of cases) it(`${u} → ${want}`, () => assert.equal(m.formatShares(u), want));
});

describe("formatCents: whole cents, clamped to 1¢–99¢ while open (docs/webapp.md §5.1)", () => {
  it("exact cents", () => {
    assert.equal(m.formatCents(4_200, true), "42¢");
    assert.equal(m.formatCents(5_800, true), "58¢");
    assert.equal(m.formatCents(5_000, false), "50¢");
  });
  it("open markets never show 0¢ or 100¢", () => {
    assert.equal(m.formatCents(0, true), "1¢");
    assert.equal(m.formatCents(1, true), "1¢");
    assert.equal(m.formatCents(50, true), "1¢");
    assert.equal(m.formatCents(100, true), "1¢");
    assert.equal(m.formatCents(9_900, true), "99¢");
    assert.equal(m.formatCents(9_999, true), "99¢");
    assert.equal(m.formatCents(10_000, true), "99¢");
  });
  it("closed markets are not clamped", () => {
    assert.equal(m.formatCents(10_000, false), "100¢");
    assert.equal(m.formatCents(0, false), "0¢");
  });
});
