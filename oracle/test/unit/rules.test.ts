// docs/oracle.md §4.6 (v0.9, D33) and SPEC.md §6.2: oracle/src/rules.ts builds the canonical rules
// text (v2 without a backup, v3 with one) and hashes it. The goldens in test/golden/rules were
// written by hand from SPEC §6.2; their .sha256 files come from `sha256sum`, not from rulesHash.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as rulesModule from "../../src/rules.ts";
import { buildRulesText, rulesHash, type RulesInput } from "../../src/rules.ts";
import { GOLDEN, ORACLE_SRC } from "../helpers/paths.ts";
import { matchRules, rulesInputFor } from "../../src/rules-input.ts";
import type { SourceEntry } from "../../src/sources.ts";

// d21Resort is looked up at call time, so a missing export fails only the tests that use it.
const d21Resort = (resort: string, stationName: string): string =>
  (rulesModule as unknown as { d21Resort: (r: string, s: string) => string }).d21Resort(
    resort,
    stationName,
  );
const U64_MAX = 2n ** 64n - 1n;
const I64_MAX = 2n ** 63n - 1n;
const MAX_UNIX = 253402300799n; // 9999-12-31T23:59:59Z

/** Golden input G1 (§4.6). */
function g1(): RulesInput {
  return {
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
}
/** Golden input G2 = G1 plus a backup (§4.6). */
function g2(): RulesInput {
  return {
    ...g1(),
    backup: {
      sourceId: 8,
      sourceName: "Example backup station",
      sourceUrl: "https://example.org/backup.csv",
    },
  };
}

function golden(name: string): { text: string; sha256: string } {
  const bytes = readFileSync(join(GOLDEN, "rules", `${name}.txt`));
  const line = readFileSync(join(GOLDEN, "rules", `${name}.sha256`), "utf8");
  const m = /^([0-9a-f]{64}) [ *]?\S*\n?$/.exec(line);
  assert.ok(m, `bad sha256 file for ${name}: ${JSON.stringify(line)}`);
  // The committed hash must be the hash of the committed bytes (independent of rules.ts).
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

/** Assert that building `input` throws an Error whose message starts with `field`. */
function refused(input: RulesInput, field: string | RegExp): void {
  assert.throws(
    () => buildRulesText(input),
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

describe("goldens G1 (v2) and G2 (v3)", () => {
  for (const [name, input, version, count] of [
    ["g1-v2", g1, "v2", 14],
    ["g2-v3", g2, "v3", 15],
  ] as const) {
    it(`${name}: the hand-written golden has the §6.2 shape`, () => {
      const { text } = golden(name);
      assert.ok(text.endsWith("\n") && !text.endsWith("\n\n"), "one final LF");
      assert.ok(!text.includes("\r"), "no CR");
      assert.equal(lines(text).length, count);
      assert.equal(lines(text)[0], `pow.markets rules ${version}`);
    });

    it(`${name}: buildRulesText is byte-equal to the golden`, () => {
      const { text } = golden(name);
      assert.equal(buildRulesText(input()), text);
    });

    it(`${name}: rulesHash equals the committed sha256sum and node:crypto`, () => {
      const { text, sha256 } = golden(name);
      const h = rulesHash(text);
      assert.ok(h instanceof Uint8Array, "rulesHash returns a Uint8Array");
      assert.equal(h.length, 32);
      assert.equal(hex(h), sha256);
      assert.equal(hex(rulesHash(buildRulesText(input()))), sha256);
    });
  }

  it("G1 variable lines are exactly the §4.6 ones", () => {
    const t = buildRulesText(g1());
    assert.equal(
      lineOf(t, "question"),
      "question: Will Zermatt (MeteoSwiss Zermatt ZER, valley measurement) get at least 25.0 cm of new snow between 2026-12-03 07:00 and 2026-12-06 07:00 (Europe/Zurich)?",
    );
    assert.equal(
      lineOf(t, "window_utc"),
      "window_utc: 2026-12-03T06:00:00Z to 2026-12-06T06:00:00Z",
    );
    assert.equal(lineOf(t, "threshold_mm"), "threshold_mm: 250");
    assert.match(lineOf(t, "disputes"), /within 43200 seconds by posting 5000000 USDC base units;/);
    assert.match(lineOf(t, "disputes"), /within 604800 seconds after the dispute/);
  });

  it("v3 equals v2 except line 1 and one backup_source line directly after source:", () => {
    const v2 = lines(buildRulesText(g1()));
    const v3 = lines(buildRulesText(g2()));
    assert.equal(v3.length, v2.length + 1);
    const at = v2.findIndex((l) => l.startsWith("source: "));
    assert.equal(at, 4);
    assert.deepEqual(v3.slice(1, at + 1), v2.slice(1, at + 1));
    assert.ok(v3[at + 1]!.startsWith("backup_source: "));
    assert.deepEqual(v3.slice(at + 2), v2.slice(at + 1));
  });

  it("a different backup changes the v3 text and hash", () => {
    const other = { ...g2(), backup: { ...g2().backup!, sourceId: 9 } };
    assert.notEqual(buildRulesText(other), buildRulesText(g2()));
    assert.match(lineOf(buildRulesText(other), "backup_source"), /, source_id 9; used for a day/);
  });
});

describe("rulesHash", () => {
  it("is SHA-256 of the UTF-8 bytes (non-ASCII text)", () => {
    const s = "Val d'Isère — 新雪\n";
    assert.equal(hex(rulesHash(s)), createHash("sha256").update(s, "utf8").digest("hex"));
  });
  it("of the empty string is the SHA-256 of nothing", () => {
    assert.equal(
      hex(rulesHash("")),
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
  });
  it("returns a fresh 32-byte array each call", () => {
    const a = rulesHash("x");
    const b = rulesHash("x");
    assert.notEqual(a, b);
    assert.deepEqual(a, b);
  });
});

describe("formatting (SPEC §6.2)", () => {
  for (const [t, shown] of [
    [1, "0.1"],
    [5, "0.5"],
    [9, "0.9"],
    [10, "1.0"],
    [100, "10.0"],
    [250, "25.0"],
    [255, "25.5"],
    [2000, "200.0"],
    [4294967295, "429496729.5"],
  ] as const) {
    it(`threshold ${t} mm → ${shown} cm, threshold_mm: ${t}`, () => {
      const text = buildRulesText({ ...g1(), thresholdMm: t });
      assert.match(
        lineOf(text, "question"),
        new RegExp(` get at least ${shown.replace(".", "\\.")} cm of new snow `),
      );
      assert.equal(lineOf(text, "threshold_mm"), `threshold_mm: ${t}`);
    });
  }

  it("decimals have no sign, separators or leading zeros (0 and the maxima)", () => {
    const text = buildRulesText({
      ...g1(),
      marketId: U64_MAX,
      sourceId: 0,
      disputeWindowS: I64_MAX,
      disputeBond: U64_MAX,
    });
    assert.equal(lineOf(text, "market_id"), "market_id: 18446744073709551615");
    assert.equal(lineOf(text, "source_id"), "source_id: 0");
    assert.match(
      lineOf(text, "disputes"),
      /within 9223372036854775807 seconds by posting 18446744073709551615 USDC base units/,
    );
    assert.equal(lineOf(buildRulesText({ ...g1(), marketId: 0n }), "market_id"), "market_id: 0");
    assert.equal(
      lineOf(buildRulesText({ ...g1(), sourceId: 65535 }), "source_id"),
      "source_id: 65535",
    );
  });

  it("the source line is `<name> (<url>)` and time_zone is the IANA name", () => {
    const t = buildRulesText(g1());
    assert.equal(
      lineOf(t, "source"),
      "source: MeteoSwiss manual station Zermatt (ZER), daily fresh snow hns000d0 (https://data.geo.admin.ch/ch.meteoschweiz.ogd-nime/zer/ogd-nime_zer_d_recent.csv)",
    );
    assert.equal(lineOf(t, "time_zone"), "time_zone: Europe/Zurich");
  });

  it("every line is LF-terminated, without CR or trailing spaces, with one final LF", () => {
    for (const input of [g1(), g2()]) {
      const t = buildRulesText(input);
      assert.ok(t.endsWith("\n") && !t.endsWith("\n\n"));
      assert.ok(!t.includes("\r"));
      for (const l of lines(t)) {
        assert.ok(l.length > 0, "no empty line");
        assert.equal(l, l.trimEnd(), `trailing space in ${JSON.stringify(l)}`);
      }
    }
  });

  it("non-ASCII names are kept as given", () => {
    const t = buildRulesText({
      ...g1(),
      resort: "Val d'Isère",
      sourceName: "Météo-France Val d'Isère",
    });
    assert.match(lineOf(t, "question"), /^question: Will Val d'Isère get at least /);
    assert.match(lineOf(t, "source"), /^source: Météo-France Val d'Isère \(https:/);
  });
});

describe("local time: wall clock in tz, seconds dropped, DST (§4.6)", () => {
  const sec = (iso: string) => BigInt(Date.parse(iso) / 1000);
  const between = (start: string, end: string, tz: string) => {
    const t = buildRulesText({ ...g1(), windowStart: sec(start), windowEnd: sec(end), tz });
    const m = / between (.+) and (.+) \((.+)\)\?$/.exec(lineOf(t, "question"));
    assert.ok(m, lineOf(t, "question"));
    return { start: m[1], end: m[2], tz: m[3], utc: lineOf(t, "window_utc"), text: t };
  };

  it("America/Denver across spring-forward 2027-03-14 (MST → MDT)", () => {
    const r = between("2027-03-14T07:00:00Z", "2027-03-15T06:00:00Z", "America/Denver");
    assert.equal(r.start, "2027-03-14 00:00");
    assert.equal(r.end, "2027-03-15 00:00");
    assert.equal(r.tz, "America/Denver");
    assert.equal(r.utc, "window_utc: 2027-03-14T07:00:00Z to 2027-03-15T06:00:00Z");
    assert.equal(lineOf(r.text, "time_zone"), "time_zone: America/Denver");
  });

  it("America/Denver: one second before the jump is 01:59, the jump itself is 03:00", () => {
    const r = between("2027-03-14T08:59:59Z", "2027-03-14T09:00:00Z", "America/Denver");
    assert.equal(r.start, "2027-03-14 01:59");
    assert.equal(r.end, "2027-03-14 03:00");
    assert.equal(r.utc, "window_utc: 2027-03-14T08:59:59Z to 2027-03-14T09:00:00Z");
  });

  it("America/Denver fall-back 2027-11-07: both 01:30s print as 01:30", () => {
    const r = between("2027-11-07T07:30:00Z", "2027-11-07T08:30:00Z", "America/Denver");
    assert.equal(r.start, "2027-11-07 01:30");
    assert.equal(r.end, "2027-11-07 01:30");
  });

  it("seconds are truncated, never rounded (…:59 stays HH:MM); window_utc keeps them", () => {
    const r = between("2026-12-03T06:00:59Z", "2026-12-06T06:59:59Z", "Europe/Zurich");
    assert.equal(r.start, "2026-12-03 07:00");
    assert.equal(r.end, "2026-12-06 07:59");
    assert.equal(r.utc, "window_utc: 2026-12-03T06:00:59Z to 2026-12-06T06:59:59Z");
  });

  it("Europe/Zurich summer time (+02:00) and a date change at local midnight", () => {
    const r = between("2027-06-30T22:00:00Z", "2027-07-01T21:59:00Z", "Europe/Zurich");
    assert.equal(r.start, "2027-07-01 00:00");
    assert.equal(r.end, "2027-07-01 23:59");
  });

  it("a half-hour zone (Asia/Kolkata) and a negative zone before 1970-01-01 local", () => {
    assert.equal(
      between("2026-12-03T06:00:00Z", "2026-12-04T06:00:00Z", "Asia/Kolkata").start,
      "2026-12-03 11:30",
    );
    const r = between("1970-01-01T00:00:00Z", "1970-01-02T00:00:00Z", "America/New_York");
    assert.equal(r.start, "1969-12-31 19:00");
    assert.equal(r.utc, "window_utc: 1970-01-01T00:00:00Z to 1970-01-02T00:00:00Z");
  });

  it("windowEnd may be 253402300799 (9999-12-31T23:59:59Z)", () => {
    const t = buildRulesText({ ...g1(), windowEnd: MAX_UNIX, tz: "America/New_York" });
    assert.match(lineOf(t, "window_utc"), / to 9999-12-31T23:59:59Z$/);
    assert.match(lineOf(t, "question"), / and 9999-12-31 18:59 \(America\/New_York\)\?$/);
  });
});

describe("validation: throws with the field name first (§4.6)", () => {
  const base = g2;

  it("the goldens themselves are valid", () => {
    assert.doesNotThrow(() => buildRulesText(g1()));
    assert.doesNotThrow(() => buildRulesText(g2()));
  });

  // marketId 0…2^64−1
  it("marketId -1 and 2^64 throw; 0 and 2^64−1 pass", () => {
    refused({ ...base(), marketId: -1n }, "marketId");
    refused({ ...base(), marketId: U64_MAX + 1n }, "marketId");
    assert.doesNotThrow(() => buildRulesText({ ...base(), marketId: 0n }));
    assert.doesNotThrow(() => buildRulesText({ ...base(), marketId: U64_MAX }));
  });

  // thresholdMm a safe integer 1…2^32−1
  for (const t of [0, -1, -250, 1.5, 0.5, 2 ** 32, Number.NaN, Infinity, Number.MAX_SAFE_INTEGER]) {
    it(`thresholdMm ${t} throws`, () => {
      refused({ ...base(), thresholdMm: t }, "thresholdMm");
    });
  }

  // 0 ≤ windowStart < windowEnd ≤ 253402300799
  it("windowStart -1 throws; 0 passes", () => {
    refused({ ...base(), windowStart: -1n }, "windowStart");
    assert.doesNotThrow(() =>
      buildRulesText({ ...base(), windowStart: 0n, tz: "America/New_York" }),
    );
  });
  it("windowEnd == windowStart throws", () => {
    refused({ ...base(), windowEnd: base().windowStart }, /^window(Start|End)/);
  });
  it("windowEnd < windowStart throws", () => {
    refused({ ...base(), windowEnd: base().windowStart - 1n }, /^window(Start|End)/);
  });
  it("windowEnd = windowStart + 1 passes", () => {
    assert.doesNotThrow(() => buildRulesText({ ...base(), windowEnd: base().windowStart + 1n }));
  });
  it("windowEnd 253402300800 throws", () => {
    refused({ ...base(), windowEnd: MAX_UNIX + 1n }, "windowEnd");
  });
  it("a negative windowEnd throws", () => {
    refused({ ...base(), windowStart: 0n, windowEnd: -5n }, /^window(Start|End)/);
  });

  // tz in Intl.supportedValuesOf("timeZone")
  for (const tz of ["+01:00", "Mars/Base", "CET", "Etc/GMT+1", "UTC", "europe/zurich", "Zurich"]) {
    it(`tz ${JSON.stringify(tz)} (not in Intl.supportedValuesOf) throws`, () => {
      assert.ok(!Intl.supportedValuesOf("timeZone").includes(tz), `precondition: ${tz} is listed`);
      refused({ ...base(), tz }, "tz");
    });
  }

  // sourceId and backup.sourceId integers 0…65535, different from each other
  for (const id of [65536, -1, 1.5, Number.NaN]) {
    it(`sourceId ${id} throws`, () => {
      refused({ ...g1(), sourceId: id }, "sourceId");
    });
    it(`backup.sourceId ${id} throws`, () => {
      refused({ ...base(), backup: { ...base().backup!, sourceId: id } }, /^backup/);
    });
  }
  it("backup.sourceId == sourceId throws", () => {
    refused({ ...base(), backup: { ...base().backup!, sourceId: 7 } }, /^(backup\.)?sourceId/);
  });
  it("backup.sourceId 0 and 65535 pass", () => {
    for (const id of [0, 65535])
      assert.doesNotThrow(() =>
        buildRulesText({ ...base(), backup: { ...base().backup!, sourceId: id } }),
      );
  });

  // disputeWindowS 1…2^63−1, disputeBond 1…2^64−1
  it("disputeWindowS 0, -1 and 2^63 throw", () => {
    for (const v of [0n, -1n, I64_MAX + 1n])
      refused({ ...base(), disputeWindowS: v }, "disputeWindowS");
  });
  it("disputeBond 0, -1 and 2^64 throw", () => {
    for (const v of [0n, -1n, U64_MAX + 1n]) refused({ ...base(), disputeBond: v }, "disputeBond");
  });

  // Strings: non-empty, no leading/trailing space, no Cc (LF, CR, TAB, …), Cf, Zl, Zp.
  type StringField =
    "resort" | "sourceName" | "sourceUrl" | "backup.sourceName" | "backup.sourceUrl";
  const withString = (field: StringField, v: string): RulesInput => {
    const b = base();
    if (field === "backup.sourceName") return { ...b, backup: { ...b.backup!, sourceName: v } };
    if (field === "backup.sourceUrl") return { ...b, backup: { ...b.backup!, sourceUrl: v } };
    return { ...b, [field]: v };
  };
  const goodOf = (field: StringField): string =>
    field === "resort"
      ? "Zermatt"
      : field.endsWith("Url")
        ? "https://example.org/a"
        : "Example station";
  const BAD_CHARS: [string, string][] = [
    ["LF", "\n"],
    ["CR", "\r"],
    ["TAB", "\t"],
    ["NUL", "\u0000"],
    ["DEL", "\u007f"],
    ["NEL (C1)", "\u0085"],
    ["U+200B", "\u200b"],
    ["U+FEFF", "\ufeff"],
    ["U+202E", "\u202e"],
    ["U+00AD", "\u00ad"],
    ["U+2028", "\u2028"],
    ["U+2029", "\u2029"],
  ];
  for (const field of [
    "resort",
    "sourceName",
    "sourceUrl",
    "backup.sourceName",
    "backup.sourceUrl",
  ] as const) {
    for (const [name, ch] of BAD_CHARS) {
      it(`${field} containing ${name} throws`, () => {
        const good = goodOf(field);
        refused(withString(field, `${good}${ch}x`), field);
      });
    }
    it(`${field} empty throws`, () => {
      refused(withString(field, ""), field);
    });
    it(`${field} with a leading or trailing space throws`, () => {
      refused(withString(field, ` ${goodOf(field)}`), field);
      refused(withString(field, `${goodOf(field)} `), field);
    });
  }
  it("tz with a newline or surrounding space throws", () => {
    refused({ ...base(), tz: "Europe/Zurich\n" }, "tz");
    refused({ ...base(), tz: " Europe/Zurich" }, "tz");
    refused({ ...base(), tz: "" }, "tz");
  });

  // Lengths: resort ≤ 120, names ≤ 200, URLs ≤ 300.
  it("resort 120 characters passes, 121 throws", () => {
    assert.doesNotThrow(() => buildRulesText({ ...base(), resort: "r".repeat(120) }));
    refused({ ...base(), resort: "r".repeat(121) }, "resort");
  });
  for (const field of ["sourceName", "backup.sourceName"] as const) {
    it(`${field} 200 characters passes, 201 throws`, () => {
      assert.doesNotThrow(() => buildRulesText(withString(field, "n".repeat(200))));
      refused(withString(field, "n".repeat(201)), field);
    });
  }
  for (const field of ["sourceUrl", "backup.sourceUrl"] as const) {
    it(`${field}: 300 characters pass, 301 throw; http://, no scheme, a space throw`, () => {
      const url = (n: number) => `https://e.org/${"a".repeat(n - 14)}`;
      assert.equal(url(300).length, 300);
      assert.doesNotThrow(() => buildRulesText(withString(field, url(300))));
      refused(withString(field, url(301)), field);
      refused(withString(field, "http://example.org/backup.csv"), field);
      refused(withString(field, "example.org/backup.csv"), field);
      refused(withString(field, "HTTPS://example.org/backup.csv"), field);
      refused(withString(field, "https://example.org/a b.csv"), field);
    });
  }
});

describe("purity (§4.6)", () => {
  it("same input → same output, and the input is not modified", () => {
    const input = g2();
    const frozen = Object.freeze({ ...input, backup: Object.freeze({ ...input.backup! }) });
    const a = buildRulesText(frozen);
    const b = buildRulesText(frozen);
    assert.equal(a, b);
    assert.deepEqual(frozen, g2());
  });

  it("does not depend on the process time zone or locale", () => {
    const before = process.env["TZ"];
    try {
      process.env["TZ"] = "Pacific/Kiritimati";
      assert.equal(buildRulesText(g1()), golden("g1-v2").text);
    } finally {
      if (before === undefined) delete process.env["TZ"];
      else process.env["TZ"] = before;
    }
  });

  it("static: oracle/src/rules.ts imports only node:crypto and reads no clock, env or files", () => {
    const raw = readFileSync(join(ORACLE_SRC, "rules.ts"), "utf8");
    const src = raw.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/(^|[^:"'`\\])\/\/[^\n]*/g, "$1");
    const specs: string[] = [];
    const re = /(?:^|[\s;])(?:import|export)\s+(?:type\s+)?(?:[^'";]*?\sfrom\s*)?["']([^"']+)["']/g;
    for (const m of src.matchAll(re)) specs.push(m[1]!);
    for (const s of specs) assert.equal(s, "node:crypto", `rules.ts imports ${s}`);
    assert.doesNotMatch(src, /\bimport\s*\(/, "no dynamic import()");
    assert.doesNotMatch(src, /\brequire\s*\(/, "no require()");
    assert.doesNotMatch(src, /\bprocess\b/, "no process (env, argv, clock)");
    assert.doesNotMatch(src, /\bDate\.now\b|\bperformance\b|new\s+Date\s*\(\s*\)/, "no clock");
    assert.doesNotMatch(src, /\bfetch\s*\(|\bglobalThis\b/, "no I/O or globals");
    assert.doesNotMatch(src, /\bMath\.random\b/, "deterministic");
  });
});

// ---------------------------------------------------------------------------------------------
// Regression tests from the batch-2 review and audit (docs/oracle.md §3.1 rule 5, §3.9 Text and
// Hosts, §4.6 Validation and Time zone).

describe("review: d21Resort (§3.1 rule 5)", () => {
  it("builds exactly `{resort} ({station.name}, valley measurement)` (the G1 resort)", () => {
    assert.equal(d21Resort("Zermatt", "MeteoSwiss Zermatt ZER"), g1().resort);
  });
  it("120 characters pass, 121 throw with a message starting `resort`", () => {
    const suffix = " (MeteoSwiss Zermatt ZER, valley measurement)";
    assert.equal(d21Resort("Z".repeat(120 - suffix.length), "MeteoSwiss Zermatt ZER").length, 120);
    assert.throws(
      () => d21Resort("Z".repeat(121 - suffix.length), "MeteoSwiss Zermatt ZER"),
      (e: unknown) => e instanceof Error && e.message.startsWith("resort"),
    );
  });
  for (const [label, resort, station] of [
    ["a station name with U+200B", "Zermatt", "MeteoSwiss\u200bZER"],
    ["a station name with NBSP", "Zermatt", "MeteoSwiss\u00a0ZER"],
    ["a station name not in NFC", "Zermatt", "Me\u0301te\u0301o"],
    ["an empty station name", "Zermatt", ""],
    ["a station name with a trailing space", "Zermatt", "MeteoSwiss ZER "],
    ["a resort with a newline", "Zer\nmatt", "MeteoSwiss ZER"],
    ["an empty resort", "", "MeteoSwiss ZER"],
  ] as const) {
    it(`throws for ${label}`, () => {
      assert.throws(
        () => d21Resort(resort, station),
        (e: unknown) =>
          e instanceof Error &&
          !(e instanceof TypeError) &&
          /^(resort|stationName|station)/.test(e.message),
      );
    });
  }
  it("its output is accepted by buildRulesText", () => {
    const resort = d21Resort("Val d'Isère", "Météo-France Val d'Isère");
    assert.match(
      buildRulesText({ ...g1(), resort }),
      /Will Val d'Isère \(Météo-France Val d'Isère, valley measurement\) get/,
    );
  });
});

describe("review: rules-text strings are NFC and free of invisible or odd characters", () => {
  const BAD: [string, string][] = [
    ["NBSP U+00A0", "\u00a0"],
    ["EN SPACE U+2002", "\u2002"],
    ["EM SPACE U+2003", "\u2003"],
    ["NARROW NBSP U+202F", "\u202f"],
    ["IDEOGRAPHIC SPACE U+3000", "\u3000"],
    ["OGHAM SPACE U+1680", "\u1680"],
    ["Hangul filler U+115F", "\u115f"],
    ["Hangul filler U+1160", "\u1160"],
    ["Hangul filler U+3164", "\u3164"],
    ["Hangul filler U+FFA0", "\uffa0"],
    ["braille blank U+2800", "\u2800"],
    ["CGJ U+034F", "\u034f"],
    ["private use U+E000 (Co)", "\ue000"],
    ["private use U+F8FF (Co)", "\uf8ff"],
    ["unassigned U+0378 (Cn)", "\u0378"],
    ["noncharacter U+FFFF (Cn)", "\uffff"],
  ];
  type F = "resort" | "sourceName" | "backup.sourceName";
  const set = (field: F, v: string): RulesInput => {
    const b = g2();
    if (field === "backup.sourceName") return { ...b, backup: { ...b.backup!, sourceName: v } };
    return { ...b, [field]: v };
  };
  for (const field of ["resort", "sourceName", "backup.sourceName"] as const) {
    for (const [label, ch] of BAD) {
      it(`${field} containing ${label} throws`, () => {
        refused(set(field, `Zer${ch}matt`), field);
      });
    }
    it(`${field} not in NFC (e + U+0300) throws`, () => {
      refused(set(field, "Val d'Ise\u0300re"), field);
    });
    it(`${field} in NFC with accents passes`, () => {
      assert.doesNotThrow(() => buildRulesText(set(field, "Val d'Isère")));
    });
  }
  for (const field of ["sourceUrl", "backup.sourceUrl"] as const) {
    it(`${field} containing NBSP or U+3000 throws`, () => {
      const b = g2();
      for (const ch of ["\u00a0", "\u3000"]) {
        const url = `https://example.org/a${ch}b`;
        const input: RulesInput =
          field === "sourceUrl"
            ? { ...b, sourceUrl: url }
            : { ...b, backup: { ...b.backup!, sourceUrl: url } };
        refused(input, field);
      }
    });
  }
});

describe("review: URL hosts in the rules text (§3.9 Hosts)", () => {
  for (const url of [
    "https://127.0.0.1/data.csv",
    "https://0x7f000001/data.csv",
    "https://2130706433/data.csv",
    "https://127.1/data.csv",
    "https://[::1]/data.csv",
    "https://localhost/data.csv",
    "https://station.local/data.csv",
    "https://station.internal/data.csv",
    "https://app.localhost/data.csv",
    "https://example.org:8443/data.csv",
    "https://user@example.org/data.csv",
    "https://user:pw@example.org/data.csv",
  ]) {
    it(`sourceUrl ${url} throws`, () => {
      refused({ ...g1(), sourceUrl: url }, "sourceUrl");
    });
    it(`backup.sourceUrl ${url} throws`, () => {
      const b = g2();
      refused({ ...b, backup: { ...b.backup!, sourceUrl: url } }, "backup.sourceUrl");
    });
  }
  it("an explicit :443 passes", () => {
    assert.doesNotThrow(() =>
      buildRulesText({ ...g1(), sourceUrl: "https://example.org:443/data.csv" }),
    );
  });
});

describe("review: time-zone name and year range (§4.6 Time zone)", () => {
  for (const tz of [
    "Europe/zurich",
    "Europe/ZURICH",
    "EUROPE/ZURICH",
    "America/denver",
    "Asia/kolkata",
  ]) {
    it(`tz ${tz} (a case variant of a real zone) throws`, () => {
      refused({ ...g1(), tz }, "tz");
    });
  }
  for (const tz of ["Asia/Kolkata", "Asia/Calcutta", "America/Argentina/Buenos_Aires"]) {
    it(`tz ${tz} passes`, () => {
      const t = buildRulesText({ ...g1(), tz });
      assert.ok(t.includes(`time_zone: ${tz}\n`));
    });
  }
  it("a window whose local end is in year 10000 throws (Asia/Tokyo at the max time)", () => {
    refused({ ...g1(), windowEnd: MAX_UNIX, tz: "Asia/Tokyo" }, /^(tz|windowEnd)/);
  });
  it("a window whose local start is in year 10000 throws", () => {
    refused(
      { ...g1(), windowStart: MAX_UNIX - 3600n, windowEnd: MAX_UNIX, tz: "Asia/Tokyo" },
      /^(tz|windowStart|windowEnd)/,
    );
  });
  it("Asia/Tokyo one hour before local year 10000 passes", () => {
    // 9999-12-31T14:59:59Z = 9999-12-31 23:59 in Tokyo
    assert.doesNotThrow(() =>
      buildRulesText({ ...g1(), windowEnd: MAX_UNIX - 9n * 3600n, tz: "Asia/Tokyo" }),
    );
  });
});

describe("review: backup: null", () => {
  it("throws with a message starting `backup`", () => {
    refused({ ...g1(), backup: null } as unknown as RulesInput, /^backup/);
  });
});

describe('disputeRule: the "stands" and "void" dispute lines (SPEC §6.2 v0.13)', () => {
  const lastLine = (t: string): string => t.trimEnd().split("\n").at(-1)!;
  const butLast = (t: string): string => t.trimEnd().split("\n").slice(0, -1).join("\n");
  const entry = {
    id: 7,
    name: g1().sourceName,
    url: g1().sourceUrl,
    tz: "Europe/Zurich",
    resort: g1().resort,
    metric: "HN_SUM",
  } as unknown as SourceEntry;
  const base = {
    marketId: 123n,
    entry,
    backup: null,
    thresholdMm: 250,
    windowStart: 1796277600n,
    windowEnd: 1796536800n,
    disputeWindow: 43200n,
    disputeBond: 5000000n,
  };
  const stands = (): string => buildRulesText({ ...g1(), disputeRule: "stands" });

  it("stands differs from the old text only in the last line", () => {
    const old = buildRulesText(g1());
    assert.equal(old, golden("g1-v2").text);
    assert.equal(butLast(stands()), butLast(old));
    assert.notEqual(lastLine(stands()), lastLine(old));
    assert.equal(
      lastLine(stands()),
      "disputes: anyone may dispute a proposed result within 43200 seconds by posting 5000000 USDC base units; the dispute is then reviewed and decided; if no decision is made within 604800 seconds after the dispute, the proposed result stands and the deposit goes to the treasury",
    );
  });
  it('rulesInputFor defaults to stands; "void" gives the old text', () => {
    assert.equal(buildRulesText(rulesInputFor(base)), stands());
    assert.equal(
      buildRulesText(rulesInputFor({ ...base, disputeRule: "void" })),
      buildRulesText(g1()),
    );
  });
  it("matchRules matches a market hashed with either line", () => {
    const market = (text: string) => ({
      market_id: 123n,
      threshold_mm: 250,
      window_start: 1796277600n,
      window_end: 1796536800n,
      dispute_window: 43200n,
      dispute_bond: 5000000n,
      rules_hash: rulesHash(text),
    });
    assert.equal(matchRules(market(stands()), entry, null)?.text, stands());
    assert.equal(matchRules(market(buildRulesText(g1())), entry, null)?.text, buildRulesText(g1()));
  });
  it("an unknown disputeRule value throws", () => {
    assert.throws(
      () => buildRulesText({ ...g1(), disputeRule: "refund" } as unknown as RulesInput),
      /^Error: disputeRule|^disputeRule|disputeRule/,
    );
    refused({ ...g1(), disputeRule: "void" } as unknown as RulesInput, /^disputeRule/);
  });
});
