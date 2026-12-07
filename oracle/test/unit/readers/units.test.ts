// docs/oracle.md §3.7 (units, decimal text, bounds), O5 (exact integer arithmetic rounded down
// once): oracle/src/units.ts.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parseDecimal, textToMm, toMm, type Unit } from "../../../src/units.ts";

function mm(text: string, unit: Unit, opts?: { decimalComma?: boolean; maxDailyMm?: number }) {
  const r = textToMm(text, unit, opts);
  assert.ok(r.ok, `${JSON.stringify(text)} ${unit}: ${JSON.stringify(r)}`);
  return r.value;
}
function err(
  text: string,
  unit: Unit = "cm",
  opts?: { decimalComma?: boolean; maxDailyMm?: number },
) {
  const r = textToMm(text, unit, opts);
  if (r.ok) assert.fail(`${JSON.stringify(text)} should be refused, got ${r.value}`);
  assert.equal(typeof r.detail, "string");
  assert.equal("value" in r, false, "a refusal carries no value");
  return r.error;
}

describe("units: §3.7 goldens", () => {
  const goldens: [string, Unit, number][] = [
    ["12.5", "cm", 125],
    ["0.3", "cm", 3],
    ["3.5", "in", 88],
    ["0.1", "in", 2],
    ["1", "in", 25],
    ["0.04", "in", 1],
  ];
  for (const [t, u, want] of goldens)
    it(`${t} ${u} → ${want} mm`, () => {
      assert.equal(mm(t, u), want);
    });
});

describe("units: each unit rounds down once, exactly", () => {
  it("mm: floor(d / 10^k)", () => {
    assert.equal(mm("0", "mm"), 0);
    assert.equal(mm("1", "mm"), 1);
    assert.equal(mm("12.9", "mm"), 12);
    assert.equal(mm("12.999", "mm"), 12);
    assert.equal(mm("999999.999", "mm"), 999999);
  });
  it("cm: floor(d · 10 / 10^k)", () => {
    assert.equal(mm("0", "cm"), 0);
    assert.equal(mm("1", "cm"), 10);
    assert.equal(mm("0.1", "cm"), 1);
    assert.equal(mm("0.09", "cm"), 0);
    assert.equal(mm("0.04", "cm"), 0);
    assert.equal(mm("12.55", "cm"), 125);
    assert.equal(mm("12.599", "cm"), 125);
    assert.equal(mm("55", "cm"), 550);
  });
  it("m: floor(d · 1000 / 10^k)", () => {
    assert.equal(mm("1.5", "m"), 1500);
    assert.equal(mm("0.001", "m"), 1);
    assert.equal(mm("999999.999", "m"), 999999999);
  });
  it("in: floor(d · 254 / (10 · 10^k)), 1 in = 25.4 mm exactly", () => {
    assert.equal(mm("0", "in"), 0);
    assert.equal(mm("0.03", "in"), 0); // 0.762
    assert.equal(mm("0.039", "in"), 0); // 0.9906
    assert.equal(mm("0.040", "in"), 1); // 1.016
    assert.equal(mm("2", "in"), 50); // 50.8
    assert.equal(mm("10", "in"), 254);
    assert.equal(mm("19.685", "in"), 499); // 499.999
    // the classic float trap: 0.1 + 0.2 style errors must not appear
    assert.equal(mm("0.7", "in"), 17); // 17.78
    // 999999.999 · 25.4 = 25399999.97 → 25399999
    assert.equal(mm("999999.999", "in"), 25399999);
  });
  it("results are safe integers (numbers), never fractions", () => {
    for (const u of ["mm", "cm", "m", "in"] as const)
      for (const t of ["0.001", "1.234", "999999.999", "7"]) {
        const v = mm(t, u);
        assert.equal(typeof v, "number");
        assert.ok(Number.isSafeInteger(v), `${t} ${u} → ${v}`);
      }
  });
  it("matches an independent bigint reference on a grid of inputs", () => {
    const factor: Record<Unit, [bigint, bigint]> = {
      mm: [1n, 1n],
      cm: [10n, 1n],
      m: [1000n, 1n],
      in: [254n, 10n],
    };
    for (const u of ["mm", "cm", "m", "in"] as const)
      for (let i = 0; i < 400; i++) {
        const intPart = (i * 7919) % 100000;
        const frac = String((i * 104729) % 1000).padStart(3, "0");
        const text = `${intPart}.${frac}`;
        const digits = BigInt(`${intPart}${frac}`);
        const [num, den] = factor[u];
        const want = (digits * num) / (den * 1000n); // bigint division truncates = floor for ≥ 0
        assert.equal(mm(text, u), Number(want), `${text} ${u}`);
      }
  });
});

describe("units: parseDecimal keeps the text exactly", () => {
  it("digits and scale", () => {
    assert.deepEqual(parseDecimal("012.50"), { ok: true, value: { digits: 1250n, scale: 2 } });
    assert.deepEqual(parseDecimal("7"), { ok: true, value: { digits: 7n, scale: 0 } });
    assert.deepEqual(parseDecimal("0.001"), { ok: true, value: { digits: 1n, scale: 3 } });
    assert.deepEqual(parseDecimal("999999.999"), {
      ok: true,
      value: { digits: 999999999n, scale: 3 },
    });
  });
  it("toMm on a Decimal", () => {
    assert.equal(toMm({ digits: 125n, scale: 1 }, "cm"), 125);
    assert.equal(toMm({ digits: 35n, scale: 1 }, "in"), 88);
    assert.equal(toMm({ digits: 0n, scale: 0 }, "m"), 0);
  });
  it("ASCII whitespace around the number is trimmed", () => {
    assert.equal(mm(" 12.5 ", "cm"), 125);
    assert.equal(mm("\t3\r\n", "cm"), 30);
  });
});

describe("units: refusals (§3.7: anything else → format, negative → range)", () => {
  const formats = [
    "",
    " ",
    "-",
    "+5",
    ".5",
    "5.",
    "1e3",
    "1E3",
    "0x10",
    "1 000",
    "10-15",
    "5+",
    "~5",
    "12cm",
    "abc",
    "NaN",
    "Infinity",
    "1234567", // 7 integer digits
    "1.2345", // 4 decimals
    "1.2.3",
    "1,5", // comma without decimal_comma
    "1,000",
    " 12", // NBSP is not ASCII whitespace
    "12 ",
    "１２", // full-width digits
    "١٢", // Arabic-Indic digits
    "12​",
  ];
  for (const t of formats)
    it(`${JSON.stringify(t)} → format`, () => {
      assert.equal(err(t), "format");
    });

  for (const t of ["-1", "-0", "-0.5", "-12.5", "-999999.999"])
    it(`${JSON.stringify(t)} → range`, () => {
      assert.equal(err(t), "range");
    });

  it("parseDecimal refuses the same way", () => {
    const comma = parseDecimal("1,5");
    if (comma.ok) assert.fail("1,5 parsed");
    assert.equal(comma.error, "format");
    const neg = parseDecimal("-3");
    if (neg.ok) assert.fail("-3 parsed");
    assert.equal(neg.error, "range");
  });
});

describe("units: decimal_comma", () => {
  it("a comma is the separator only with decimalComma", () => {
    assert.equal(mm("12,5", "cm", { decimalComma: true }), 125);
    assert.equal(mm("0,04", "in", { decimalComma: true }), 1);
    assert.equal(mm("7", "cm", { decimalComma: true }), 70);
    assert.equal(err("12,5", "cm", { decimalComma: false }), "format");
  });
  it("with decimalComma a dot is refused (it may be a thousands mark)", () => {
    assert.equal(err("12.5", "cm", { decimalComma: true }), "format");
    assert.equal(err("1.250", "cm", { decimalComma: true }), "format");
  });
  it("decimalComma refusals", () => {
    assert.equal(err("12,", "cm", { decimalComma: true }), "format");
    assert.equal(err(",5", "cm", { decimalComma: true }), "format");
    assert.equal(err("1,2345", "cm", { decimalComma: true }), "format");
    assert.equal(err("-1,5", "cm", { decimalComma: true }), "range");
  });
});

describe("units: max_daily_mm (§3.7 sanity bound)", () => {
  it("mm == max is accepted, max + 1 is range", () => {
    assert.equal(mm("150", "cm", { maxDailyMm: 1500 }), 1500);
    assert.equal(err("150.1", "cm", { maxDailyMm: 1500 }), "range");
    assert.equal(err("151", "cm", { maxDailyMm: 1500 }), "range");
    assert.equal(mm("200", "cm", { maxDailyMm: 2000 }), 2000);
    assert.equal(err("200.1", "cm", { maxDailyMm: 2000 }), "range");
  });
  it("the bound applies after rounding down", () => {
    // 150.09 cm = 1500.9 mm → 1500, within 1500
    assert.equal(mm("150.09", "cm", { maxDailyMm: 1500 }), 1500);
    // 59.06 in = 1500.124 mm → 1500
    assert.equal(mm("59.06", "in", { maxDailyMm: 1500 }), 1500);
    assert.equal(err("59.1", "in", { maxDailyMm: 1500 }), "range"); // 1501.14
  });
  it("max 0 allows only zero", () => {
    assert.equal(mm("0", "cm", { maxDailyMm: 0 }), 0);
    assert.equal(mm("0.09", "cm", { maxDailyMm: 0 }), 0);
    assert.equal(err("0.1", "cm", { maxDailyMm: 0 }), "range");
  });
  it("without maxDailyMm there is no bound beyond the regex", () => {
    assert.equal(mm("999999", "m"), 999999000);
  });
});
