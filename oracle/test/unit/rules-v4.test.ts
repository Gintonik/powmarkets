// docs/oracle.md §20.2 (rules text v4) and §20.10 phase 1: RulesInput.depth = {dayBoundary} selects
// rules v4; depthResort builds the {resort} text. The goldens g3-v4 / g4-v4 in test/golden/rules were
// written by hand from §20.2 (G4 = the spec template filled in; G3 = G4 without the backup line);
// their .sha256 files come from `sha256sum`, not from rulesHash. G4 is kept for later (phase 1 has
// no backup line), so only its file is checked here.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as rulesModule from "../../src/rules.ts";
import { buildRulesText, rulesHash, type RulesInput } from "../../src/rules.ts";
import { GOLDEN } from "../helpers/paths.ts";

type V4Input = RulesInput & { depth?: { dayBoundary: string } };
// depthResort is looked up at call time, so a missing export fails only the tests that use it.
const depthResort = (resort: string, stationName: string, elevationM: number): string =>
  (
    rulesModule as unknown as { depthResort: (r: string, s: string, e: number) => string }
  ).depthResort(resort, stationName, elevationM);
const build = (input: V4Input): string => buildRulesText(input);

/** Golden input G3 (§20.2), with the resort written out (depthResort is tested separately). */
function g3(): V4Input {
  return {
    marketId: 124n,
    resort: "Zermatt (Example depth station XYZ, 3100 m, snow-depth station)",
    thresholdMm: 250,
    windowStart: 1796281200n,
    windowEnd: 1796540400n,
    tz: "Europe/Zurich",
    sourceId: 400,
    sourceName: "Example depth station XYZ, snow depth",
    sourceUrl: "https://example.org/xyz.csv",
    disputeWindowS: 43200n,
    disputeBond: 5000000n,
    depth: { dayBoundary: "08:00" },
  };
}

function golden(name: string): { text: string; sha256: string } {
  const bytes = readFileSync(join(GOLDEN, "rules", `${name}.txt`));
  const line = readFileSync(join(GOLDEN, "rules", `${name}.sha256`), "utf8");
  const m = /^([0-9a-f]{64}) [ *]?\S*\n?$/.exec(line);
  assert.ok(m, `bad sha256 file for ${name}: ${JSON.stringify(line)}`);
  assert.equal(createHash("sha256").update(bytes).digest("hex"), m[1], `${name}.sha256 is stale`);
  return { text: bytes.toString("utf8"), sha256: m[1]! };
}
const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const lines = (text: string) => text.slice(0, -1).split("\n");
const lineOf = (text: string, key: string) => {
  const l = lines(text).find((x) => x.startsWith(`${key}: `));
  assert.ok(l !== undefined, `no ${key} line in:\n${text}`);
  return l;
};
function refused(input: V4Input, field: string | RegExp): void {
  assert.throws(
    () => build(input),
    (e: unknown) => {
      assert.ok(e instanceof Error, `expected an Error, got ${String(e)}`);
      if (typeof field === "string")
        assert.ok(
          e.message.startsWith(field),
          `message should start with ${JSON.stringify(field)}: ${JSON.stringify(e.message)}`,
        );
      else assert.match(e.message, field);
      return true;
    },
  );
}

// The constant lines of §20.2, typed out here once more (independent of the golden files).
const FIXED: Record<string, string> = {
  metric:
    "metric: daily depth rise: each day runs from 08:00 local time to 08:00 the next day; a day's rise is the snow depth at its end minus the snow depth at its start, counted as zero if the depth did not rise or rose by less than 20 mm; the result is the sum of the daily rises of the window; falls in depth never subtract; settling, melting and wind can make this differ from the snow that fell",
  depth_reading:
    "depth_reading: the snow depth at a day boundary is the middle value of the station's valid readings from 120 minutes before to 120 minutes after it (the lower of the two middle values when their number is even), each reading in whole millimetres rounded down; readings from -50 mm to 0 mm count as 0; it needs at least 3 valid readings, at least half of them within 100 mm of the middle value; otherwise that boundary has no depth",
  broken_data:
    "broken_data: a day has no value if either of its depths is missing or if its rise is more than 1000 mm; a day without a value never counts as zero",
  rounding:
    "rounding: YES if the sum of the daily rises in whole millimetres is at least threshold_mm",
  early_yes:
    "early_yes: the market resolves YES as soon as the daily rises recorded so far reach the threshold",
  finality:
    "finality: otherwise it resolves only after every day of the window has a value; for each day boundary the first readings we saved count and later corrections by the station are ignored",
  void: "void: if some day of the window has no value 72 hours after the window end and the threshold was not reached, the market resolves 50/50 (VOID): each YES and each NO share pays 0.5 USDC",
  disputes:
    "disputes: anyone may dispute a proposed result within 43200 seconds by posting 5000000 USDC base units; the admin then decides; if the admin has not decided within 604800 seconds after the dispute, anyone can make the market VOID and the deposit is returned",
};
const ORDER = [
  "market_id",
  "question",
  "source_id",
  "source",
  "metric",
  "depth_reading",
  "broken_data",
  "window_utc",
  "time_zone",
  "threshold_mm",
  "rounding",
  "early_yes",
  "finality",
  "void",
  "disputes",
];
const keysOf = (text: string) =>
  lines(text)
    .slice(1)
    .map((l) => l.slice(0, l.indexOf(":")));

describe("golden G3 (rules v4, §20.2)", () => {
  it("g3-v4: the hand-written golden has the §20.2 shape (16 lines, one final LF, no CR, ASCII)", () => {
    const { text } = golden("g3-v4");
    assert.ok(text.endsWith("\n") && !text.endsWith("\n\n"), "one final LF");
    assert.ok(!text.includes("\r"), "no CR");
    assert.equal(lines(text).length, 16);
    assert.equal(lines(text)[0], "pow.markets rules v4");
    assert.deepEqual(keysOf(text), ORDER);
    assert.ok(/^[\x20-\x7e\n]*$/.test(text), "ASCII only");
    for (const [key, line] of Object.entries(FIXED)) assert.equal(lineOf(text, key), line, key);
  });
  it("g3-v4.sha256 is the committed sha256sum", () => {
    assert.equal(
      golden("g3-v4").sha256,
      "92bf0e31e56752d1017c14d5c92c92dcdeba9bb083383b5ef756e622ed76b388",
    );
  });
  it("buildRulesText(G3) is byte-equal to the golden", () => {
    assert.equal(build(g3()), golden("g3-v4").text);
  });
  it("rulesHash(G3) equals the committed sha256sum", () => {
    const { sha256 } = golden("g3-v4");
    const h = rulesHash(build(g3()));
    assert.ok(h instanceof Uint8Array);
    assert.equal(h.length, 32);
    assert.equal(hex(h), sha256);
  });
  it('G3 with the resort from depthResort("Zermatt", "Example depth station XYZ", 3100) is the golden', () => {
    const resort = depthResort("Zermatt", "Example depth station XYZ", 3100);
    assert.equal(build({ ...g3(), resort }), golden("g3-v4").text);
  });
  it("G4 golden (kept for later): G3 plus the backup_source line directly after source:", () => {
    const g4 = golden("g4-v4");
    assert.equal(g4.sha256, "53ac770c577582020bac161b3b37501038d7e147cbd963f1219c57725d9be9db");
    const a = lines(golden("g3-v4").text);
    const b = lines(g4.text);
    assert.equal(b.length, 17);
    assert.deepEqual(b.slice(0, 5), a.slice(0, 5));
    assert.equal(
      b[5],
      "backup_source: Example backup depth station (https://example.org/backup.csv), source_id 401; used for a day only when the station above has no value for that day within 12 hours after it was due; both depths of a day always come from the same station; values are never averaged or mixed within a day",
    );
    assert.deepEqual(b.slice(6), a.slice(5));
  });
});

describe("every v4 line byte-exact (§20.2)", () => {
  const t = () => build(g3());
  it("line 1 is `pow.markets rules v4`", () => {
    assert.equal(lines(t())[0], "pow.markets rules v4");
  });
  it("the keys come in the §20.2 order, with no backup_source line", () => {
    assert.deepEqual(keysOf(t()), ORDER);
  });
  it("market_id, source_id, source, window_utc, time_zone, threshold_mm", () => {
    assert.equal(lineOf(t(), "market_id"), "market_id: 124");
    assert.equal(lineOf(t(), "source_id"), "source_id: 400");
    assert.equal(
      lineOf(t(), "source"),
      "source: Example depth station XYZ, snow depth (https://example.org/xyz.csv)",
    );
    assert.equal(
      lineOf(t(), "window_utc"),
      "window_utc: 2026-12-03T07:00:00Z to 2026-12-06T07:00:00Z",
    );
    assert.equal(lineOf(t(), "time_zone"), "time_zone: Europe/Zurich");
    assert.equal(lineOf(t(), "threshold_mm"), "threshold_mm: 250");
  });
  it("question: the v4 wording with the depth clause", () => {
    assert.equal(
      lineOf(t(), "question"),
      "question: Will Zermatt (Example depth station XYZ, 3100 m, snow-depth station) get at least 25.0 cm of new snow between 2026-12-03 08:00 and 2026-12-06 08:00 (Europe/Zurich), counted as the total of the daily rises in snow depth at the station below?",
    );
  });
  for (const [key, line] of Object.entries(FIXED)) {
    it(`${key}: byte-exact`, () => {
      assert.equal(lineOf(t(), key), line);
    });
  }
  it("metric: carries the 20 mm noise floor (D46) exactly once", () => {
    const m = lineOf(t(), "metric");
    const floor = "counted as zero if the depth did not rise or rose by less than 20 mm;";
    assert.ok(m.includes(floor), m);
    assert.equal(m.split(floor).length, 2);
  });
  it("metric: both {HH:MM} are the dayBoundary (06:30 on a 06:30 window)", () => {
    const text = build({
      ...g3(),
      depth: { dayBoundary: "06:30" },
      windowStart: 1796281200n - 5400n,
      windowEnd: 1796540400n - 5400n,
    });
    assert.equal(lineOf(text, "metric"), FIXED["metric"]!.replaceAll("08:00", "06:30"));
  });
  it("the threshold formats as in v2 (255 mm → 25.5 cm)", () => {
    const text = build({ ...g3(), thresholdMm: 255 });
    assert.match(lineOf(text, "question"), / get at least 25\.5 cm of new snow between /);
    assert.equal(lineOf(text, "threshold_mm"), "threshold_mm: 255");
  });
  it("the disputes line uses the input dispute window and bond", () => {
    const text = build({ ...g3(), disputeWindowS: 7200n, disputeBond: 6000000n });
    assert.match(
      lineOf(text, "disputes"),
      /within 7200 seconds by posting 6000000 USDC base units;/,
    );
  });
  it("the v4 text never contains the v2/v3 metric or a backup line", () => {
    const text = t();
    assert.ok(!text.includes("snow-depth changes are not used"));
    assert.ok(!text.includes("backup_source"));
  });
  it("every line is LF-terminated, non-empty, without trailing spaces", () => {
    const text = t();
    assert.ok(text.endsWith("\n") && !text.endsWith("\n\n"));
    for (const l of lines(text)) {
      assert.ok(l.length > 0);
      assert.equal(l, l.trimEnd());
    }
  });
  it("same input → same output, the input is not modified", () => {
    const input = Object.freeze({ ...g3(), depth: Object.freeze({ dayBoundary: "08:00" }) });
    assert.equal(build(input), build(input));
    assert.deepEqual(input, g3());
  });
});

describe("depthResort (§20.2)", () => {
  it("builds `${resort} (${stationName}, ${elevationM} m, snow-depth station)`", () => {
    assert.equal(
      depthResort("Zermatt", "Example depth station XYZ", 3100),
      "Zermatt (Example depth station XYZ, 3100 m, snow-depth station)",
    );
    assert.equal(
      depthResort("Alyeska", "NRCS SNOTEL Example Mid", 457),
      "Alyeska (NRCS SNOTEL Example Mid, 457 m, snow-depth station)",
    );
  });
  const suffix = " (Example depth station XYZ, 3100 m, snow-depth station)";
  it("120 characters pass and are accepted by buildRulesText", () => {
    const r = depthResort("Z".repeat(120 - suffix.length), "Example depth station XYZ", 3100);
    assert.equal(r.length, 120);
    assert.doesNotThrow(() => build({ ...g3(), resort: r }));
  });
  it("121 characters throw with a message starting `resort`", () => {
    assert.throws(
      () => depthResort("Z".repeat(121 - suffix.length), "Example depth station XYZ", 3100),
      (e: unknown) => e instanceof Error && e.message.startsWith("resort"),
    );
  });
  it("a long station name alone can push it over 120 and throw", () => {
    assert.throws(
      () => depthResort("Zermatt", "S".repeat(90), 3100),
      (e: unknown) => e instanceof Error && e.message.startsWith("resort"),
    );
  });
  for (const [label, resort, station] of [
    ["a station name with U+200B", "Zermatt", "Example​XYZ"],
    ["a station name with NBSP", "Zermatt", "Example XYZ"],
    ["a station name not in NFC", "Zermatt", "Météo"],
    ["an empty station name", "Zermatt", ""],
    ["a station name with a trailing space", "Zermatt", "Example XYZ "],
    ["a station name with a newline", "Zermatt", "Example\nXYZ"],
    ["a resort with a newline", "Zer\nmatt", "Example XYZ"],
    ["an empty resort", "", "Example XYZ"],
  ] as const) {
    it(`throws for ${label} (same text rules as d21Resort)`, () => {
      assert.throws(
        () => depthResort(resort, station, 3100),
        (e: unknown) =>
          e instanceof Error &&
          !(e instanceof TypeError) &&
          /^(resort|stationName|station)/.test(e.message),
      );
    });
  }
  it("non-ASCII NFC names are kept", () => {
    assert.equal(
      depthResort("Niseko", "JMA 倶知安", 176),
      "Niseko (JMA 倶知安, 176 m, snow-depth station)",
    );
  });
});

describe("dayBoundary validation (§20.2 Validation)", () => {
  for (const b of ["00:00", "08:00", "09:59", "19:30", "23:59"]) {
    it(`${b} passes (window on that boundary)`, () => {
      // Shift G3 so both ends are at local b in Europe/Zurich (UTC+1 in December).
      const [h, m] = b.split(":").map(Number) as [number, number];
      const off = BigInt((h - 8) * 3600 + m * 60);
      const text = build({
        ...g3(),
        windowStart: 1796281200n + off,
        windowEnd: 1796540400n + off,
        depth: { dayBoundary: b },
      });
      assert.ok(lineOf(text, "metric").includes(`runs from ${b} local time to ${b} the next day`));
    });
  }
  for (const b of [
    "8:00",
    "08:0",
    "0800",
    "08:00:00",
    "24:00",
    "25:00",
    "08:60",
    "08:5a",
    " 08:00",
    "08:00 ",
    "08:00\n",
    "",
    "０８:００",
    "08.00",
  ]) {
    it(`dayBoundary ${JSON.stringify(b)} throws`, () => {
      refused({ ...g3(), depth: { dayBoundary: b } }, /^(depth|dayBoundary)/);
    });
  }
  for (const [label, v] of [
    ["null", null],
    ["undefined", undefined],
    ["800", 800],
    ["{}", {}],
  ] as [string, unknown][]) {
    it(`dayBoundary ${label} (not a string) throws`, () => {
      refused({ ...g3(), depth: { dayBoundary: v as string } }, /^(depth|dayBoundary)/);
    });
  }
  it("depth: null throws", () => {
    refused({ ...g3(), depth: null as unknown as { dayBoundary: string } }, /^depth/);
  });

  // windowStart and windowEnd must both be day boundaries (local dayBoundary in tz, exact seconds).
  for (const [label, ds, de, frag] of [
    ["start one minute early (07:59)", -60n, 0n, /^(windowStart|window|depth|dayBoundary)/],
    ["start one minute late (08:01)", 60n, 0n, /^(windowStart|window|depth|dayBoundary)/],
    ["start 30 s late (08:00:30)", 30n, 0n, /^(windowStart|window|depth|dayBoundary)/],
    ["end one minute early (07:59)", 0n, -60n, /^(windowEnd|window|depth|dayBoundary)/],
    ["end one minute late (08:01)", 0n, 60n, /^(windowEnd|window|depth|dayBoundary)/],
    ["end one second late", 0n, 1n, /^(windowEnd|window|depth|dayBoundary)/],
    ["both one hour late (09:00)", 3600n, 3600n, /^(window|depth|dayBoundary)/],
  ] as const) {
    it(`a window off the day boundary throws: ${label}`, () => {
      refused({ ...g3(), windowStart: 1796281200n + ds, windowEnd: 1796540400n + de }, frag);
    });
  }
  it("08:00 Zurich boundaries are not 08:00 in Europe/London: throws", () => {
    refused({ ...g3(), tz: "Europe/London" }, /^(window|tz|depth|dayBoundary)/);
  });
  it("a one-day window passes", () => {
    assert.doesNotThrow(() => build({ ...g3(), windowEnd: 1796281200n + 86400n }));
  });
  it("across spring-forward the boundary is wall-clock 08:00 (Zurich 2027-03-27 → 2027-03-29, 47 h)", () => {
    const ws = BigInt(Date.UTC(2027, 2, 27, 7) / 1000); // 08:00 CET
    const we = BigInt(Date.UTC(2027, 2, 29, 6) / 1000); // 08:00 CEST
    const text = build({ ...g3(), windowStart: ws, windowEnd: we });
    assert.match(
      lineOf(text, "question"),
      / between 2027-03-27 08:00 and 2027-03-29 08:00 \(Europe\/Zurich\)/,
    );
    refused(
      { ...g3(), windowStart: ws, windowEnd: we + 3600n },
      /^(windowEnd|window|depth|dayBoundary)/,
    );
  });
  it("other validation still applies to v4 (threshold 0, resort 121 characters)", () => {
    refused({ ...g3(), thresholdMm: 0 }, "thresholdMm");
    refused({ ...g3(), resort: "r".repeat(121) }, "resort");
  });
});

describe("v2/v3 are unchanged by v4 (§20, additive)", () => {
  const g1: RulesInput = {
    marketId: 123n,
    resort: "Zermatt (MeteoSwiss Zermatt ZER, valley measurement)",
    thresholdMm: 250,
    windowStart: 1796277600n,
    windowEnd: 1796536800n,
    tz: "Europe/Zurich",
    sourceId: 7,
    sourceName: "MeteoSwiss manual station Zermatt (ZER), daily fresh snow hns000d0",
    sourceUrl: "https://data.geo.admin.ch/ch.meteoschweiz.ogd-nime/zer/ogd-nime_zer_d_recent.csv",
    disputeWindowS: 43200n,
    disputeBond: 5000000n,
  };
  const g2: RulesInput = {
    ...g1,
    backup: {
      sourceId: 8,
      sourceName: "Example backup station",
      sourceUrl: "https://example.org/backup.csv",
    },
  };
  it("the g1-v2 and g2-v3 golden files keep their committed hashes", () => {
    assert.equal(
      golden("g1-v2").sha256,
      "09ea239632bbde3a0ccb62fe87e7401d9416df0ccb12eacd77c31a186f9d4212",
    );
    assert.equal(
      golden("g2-v3").sha256,
      "0903d2113309ecd192e89b8ac33acae3beb29adcbe4136ee2baffbf69509d2c6",
    );
  });
  it("without depth: G1 → v2 golden, G2 → v3 golden", () => {
    assert.equal(buildRulesText(g1), golden("g1-v2").text);
    assert.equal(buildRulesText(g2), golden("g2-v3").text);
  });
  it("depth: undefined is the same as no depth (v2)", () => {
    assert.equal(build({ ...g1, depth: undefined }), golden("g1-v2").text);
  });
  it("the same G1 input with depth 07:00 is v4, not v2", () => {
    const text = build({ ...g1, depth: { dayBoundary: "07:00" } });
    assert.equal(lines(text)[0], "pow.markets rules v4");
    assert.notEqual(hex(rulesHash(text)), golden("g1-v2").sha256);
  });
});
