// docs/oracle.md Appendix A.10: PowScout report format v3 (2026-12-01), read alongside v2.
// Written from the spec only. Fixtures: test/fixtures/powscout/powscout-v3-prompt.txt is the project lead's
// paste text as-is; powscout-v3-zermatt-example.txt is its example report, cut verbatim from it.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parsePowscout, type ParseResult } from "../../../src/inbox/powscout.ts";
import {
  RUN,
  SEASONED_REGIONS,
  afterFields,
  assertErrorAt,
  assertErrorAtOneOf,
  assertOk,
  assertRejected,
  blockText,
  ctx,
  edit,
  fullReport,
  heartbeat,
  lineOf,
  pickFields,
  readingFields,
  report,
  type Fields,
} from "../../helpers/powscout.ts";
import { FIXTURES } from "../../helpers/paths.ts";

const parse = (text: string, over: Parameters<typeof ctx>[0] = {}) =>
  parsePowscout(text, ctx(over));

const V3 = "POWSCOUT REPORT v3";

/** `POWSCOUT REPORT v3`, the blocks separated by one blank line, `END`. */
function report3(...blocks: Fields[]): string {
  return [V3, blocks.map(blockText).join("\n\n"), "END"].join("\n");
}

const STATION_NAMES = ["Gornergrat", "Stockhorn", "Theodulpass"] as const;

/** All nine station_N_* keys of station N, valid (the paste text's station 1, renamed for N > 1). */
function station(n: 1 | 2 | 3): Fields {
  const id = n === 1 ? "ZER2" : `ZER${n + 1}`;
  return [
    [`station_${n}_name`, STATION_NAMES[n - 1]!],
    [`station_${n}_network`, "SLF IMIS"],
    [`station_${n}_id`, id],
    [`station_${n}_url`, `https://example.org/station/${id}`],
    [`station_${n}_elevation_m`, "2700"],
    [`station_${n}_lat_lon`, "45.9840, 7.7850"],
    [`station_${n}_distance_km`, "1.5"],
    [`station_${n}_updates`, "every 30 min"],
    [`station_${n}_measures`, "depth"],
  ];
}

/** The paste text's Zermatt PICK (one station), but run at RUN so it is valid at NOW like the v2 builders. */
function pick3(): Fields {
  return [
    ["type", "PICK"],
    ["run_time_utc", RUN],
    ["storm_id", "ALPS-20261204-zermatt"],
    ["rank", "1"],
    ["region", "Alps"],
    ["resort", "Zermatt"],
    ["country", "CH"],
    ["resort_lat_lon", "45.9763, 7.6586"],
    ["resort_timezone", "Europe/Zurich"],
    ["resort_top_m", "3883"],
    ["storm_window_local", "2026-12-04T00:00+01:00/2026-12-07T00:00+01:00"],
    ["storm_window_utc", "2026-12-03T23:00Z/2026-12-06T23:00Z"],
    ["open_status", "open, 30/52 lifts"],
    ["models_cm", "ICON-EU=45, IFS=38, GFS=30, GEM=unknown"],
    ["rain_risk", "low"],
    ["freezing_level_m", "1400-1800"],
    ["wind", "strong SW on ridges, Sat"],
    ["chance_20cm", "85"],
    ["chance_30cm", "65"],
    ["chance_50cm", "30"],
    ["chance_80cm", "5"],
    ["fair_line_cm", "35"],
    ["confidence", "medium - models agree on timing, ICON wetter"],
    ["resort_report_url", "https://www.example-resort.com/snow-report"],
    ...station(1),
    ["notes", "anything else useful"],
  ];
}

/** pick3 with all three stations. */
function pick3Stations(): Fields {
  return [...pick3(), ...station(2), ...station(3)];
}

/** A v3 MARKET_READING with only the station reading (A.10 test list). */
function reading3(): Fields {
  return [
    ["type", "MARKET_READING"],
    ["run_time_utc", RUN],
    ["storm_id", "ALPS-20261204-zermatt"],
    ["resort", "Zermatt"],
    ["station_id", "ZER2"],
    ["station_depth_now", "182 cm @ 2026-12-01T04:30+01:00 | 2026-12-01T03:30Z"],
  ];
}

/** The settlement keys a v3 MARKET_READING needs when it carries settlement_value_now. */
const SETTLEMENT_READING: Record<string, string> = {
  settlement_source_url: "https://www.zermatt.ch/en/snow-report",
  settlement_field_label: "New snow 24h",
  settlement_value_now: "12 cm @ 2026-12-01T04:30+01:00 | 2026-12-01T03:30Z",
  settlement_period: "24h",
};

/** A.10 required keys of a v3 PICK. */
const REQUIRED_PICK3 = [
  "run_time_utc",
  "storm_id",
  "rank",
  "region",
  "resort",
  "country",
  "resort_lat_lon",
  "resort_timezone",
  "resort_top_m",
  "storm_window_local",
  "storm_window_utc",
  "models_cm",
  "confidence",
] as const;

/** Every A.10 new key, with a value that is valid in a v3 block. */
const NEW_PICK_KEYS: Fields = [
  ["resort_top_m", "3883"],
  ["resort_report_url", "https://www.example-resort.com/snow-report"],
  ...station(1),
];
const NEW_READING_KEYS: Fields = [
  ["station_id", "ZER2"],
  ["station_depth_now", "182 cm @ 2026-12-01T04:30+01:00 | 2026-12-01T03:30Z"],
  ["station_depth_start", "140 cm @ 2026-11-30T00:00+01:00 | 2026-11-29T23:00Z"],
];

/** A.10 clarifications: a cross-key error is on the line of the key that needs the other key. */
function assertErrorOn(text: string, key: string, over: Parameters<typeof ctx>[0] = {}): void {
  assertErrorAt(parse(text, over), lineOf(text, `${key}: `), key);
}

/** A.10 clarifications: a missing "one of" is on the block's `type` line (line 2 here). */
function assertOneOfMissing(r: ParseResult): void {
  assertErrorAtOneOf(r, 2, ["station_depth_now", "settlement_value_now"]);
}

const without = (fields: Fields, pred: (k: string) => boolean): Fields =>
  fields.filter(([k]) => !pred(k));

// ---------------------------------------------------------------------------------------------
describe("A.10 the paste text's Zermatt example (fixture)", () => {
  const PROMPT = join(FIXTURES, "powscout", "powscout-v3-prompt.txt");
  const EXAMPLE = join(FIXTURES, "powscout", "powscout-v3-zermatt-example.txt");
  const prompt = readFileSync(PROMPT, "utf8");
  const example = readFileSync(EXAMPLE, "utf8");
  // The example's run is 2026-12-02T08:00Z; received one hour later.
  const at = { now: Date.parse("2026-12-02T09:00:00Z"), regions: SEASONED_REGIONS };
  // A.10 clarifications: the paste's two placeholder lines are not part of a valid report; the
  // example fixture is the paste's report with exactly those two lines dropped.
  const PLACEHOLDERS = [
    "station_2_name: ...",
    "(station_2_* and station_3_* the same way, or leave them out)",
  ];
  const oneStation = example;

  it("the paste-text fixture is the pasted file as-is (sha256)", () => {
    assert.equal(
      createHash("sha256").update(readFileSync(PROMPT)).digest("hex"),
      "18f39eadac8aabc8087754cad0aed0bd6615cd7cfc6ce06e5d13b4a7855128f2",
    );
  });

  it("the example fixture is the paste text from `POWSCOUT REPORT v3` to `END` minus the two placeholders", () => {
    const lines = prompt.split("\n");
    const s = lines.indexOf(V3);
    const e = lines.indexOf("END", s);
    assert.ok(s >= 0 && e > s);
    const slice = lines.slice(s, e + 1);
    for (const p of PLACEHOLDERS) assert.equal(slice.filter((l) => l === p).length, 1);
    assert.equal(example, slice.filter((l) => !PLACEHOLDERS.includes(l)).join("\n") + "\n");
  });

  it("the full example (Zermatt, one station) is accepted", () => {
    const r = parsePowscout(oneStation, at);
    assertOk(r);
    assert.equal(r.reports.length, 1);
    assert.equal(r.reports[0]!.line, 1);
    const blocks = r.reports[0]!.blocks;
    assert.equal(blocks.length, 1);
    assert.equal(blocks[0]!.type, "PICK");
    assert.equal(blocks[0]!.line, 2);
  });

  it("returns the example's values as given, new keys included", () => {
    const r = parsePowscout(oneStation, at);
    assertOk(r);
    const want: Record<string, string> = {};
    for (const l of oneStation.split("\n").slice(1, -2)) {
      const i = l.indexOf(": ");
      want[l.slice(0, i)] = l.slice(i + 2);
    }
    assert.equal(want["station_1_measures"], "depth");
    assert.deepEqual({ ...r.reports[0]!.blocks[0]!.fields }, want);
  });

  it("the same with `station_1_name: none` and no other station keys is accepted", () => {
    const text = oneStation
      .split("\n")
      .filter((l) => !l.startsWith("station_") || l.startsWith("station_1_name: "))
      .map((l) => (l.startsWith("station_1_name: ") ? "station_1_name: none" : l))
      .join("\n");
    assert.equal(text.split("\n").filter((l) => l.startsWith("station_")).length, 1);
    assertOk(parsePowscout(text, at));
  });

  it("the example's MARKET_READING (station only) is accepted", () => {
    const text = [
      V3,
      "type: MARKET_READING",
      "run_time_utc: 2026-12-05T07:00Z",
      "storm_id: ALPS-20261204-zermatt",
      "resort: Zermatt",
      "station_id: ZER2",
      "station_depth_now: 182 cm @ 2026-12-05T07:30+01:00 | 2026-12-05T06:30Z",
      "station_depth_start: 140 cm @ 2026-12-04T00:00+01:00 | 2026-12-03T23:00Z",
      "notes: optional",
      "END",
    ].join("\n");
    assertOk(
      parsePowscout(text, { now: Date.parse("2026-12-05T08:00:00Z"), regions: SEASONED_REGIONS }),
    );
  });
});

// ---------------------------------------------------------------------------------------------
describe("A.10 header and envelope", () => {
  it("a v3 report built like the example is valid at NOW (builder sanity)", () => {
    assertOk(parse(report3(pick3())));
    assertOk(parse(report3(pick3Stations())));
    assertOk(parse(report3(reading3())));
  });

  it("trims leading and trailing spaces on the v3 header and END lines", () => {
    assertOk(parse(["  " + V3 + "   ", blockText(pick3()), "  END "].join("\n")));
  });

  for (const line of [
    "powscout report v3",
    "POWSCOUT REPORT V3",
    "POWSCOUT REPORT v5",
    "PowScout Report v3",
    "POWSCOUT  REPORT v3",
    "POWSCOUT REPORT v3 (draft)",
    "POWSCOUT REPORT v3.0",
  ]) {
    it(`${JSON.stringify(line)} is a near-miss error on its line`, () => {
      assertErrorAt(parse([line, report3(pick3())].join("\n")), 1, null);
      const after = [report3(pick3()), line].join("\n");
      assertErrorAt(parse(after), after.split("\n").length, null);
    });
  }

  // A.12 (2026-12-03): v4 is now a valid header (report-v4.test.ts); v5 stays a near-miss.
  it("`POWSCOUT REPORT v5` used as a header (with END) is an error at that line", () => {
    const text = ["POWSCOUT REPORT v5", blockText(pick3()), "END"].join("\n");
    assertErrorAt(parse(text), 1, null);
  });

  it("refuses a v3 report without END", () => {
    const r = parse([V3, blockText(pick3())].join("\n"));
    assertRejected(r);
    assert.ok(
      r.errors.some((e) => e.line === 1),
      JSON.stringify(r.errors),
    );
  });

  it("a submission mixing a v2 and a v3 report is accepted (both orders)", () => {
    const a = parse([fullReport(), report3(pick3(), reading3())].join("\n"));
    assertOk(a);
    assert.equal(a.reports.length, 2);
    assert.equal(a.reports[0]!.blocks.length, 3);
    assert.equal(a.reports[1]!.blocks.length, 2);
    assertOk(parse([report3(pick3()), report(pickFields())].join("\n")));
  });

  it("a v3 report next to chat noise and a heartbeat is accepted", () => {
    const r = parse(
      ["PowScout summary: one storm", report3(pick3()), heartbeat(Date.parse(RUN))].join("\n"),
    );
    assertOk(r);
    assert.equal(r.reports.length, 1);
    assert.equal(r.heartbeats.length, 1);
  });

  it("at most 4 reports per submission counts v2 and v3 together: 2 + 2 accepted", () => {
    const text = [
      report(readingFields()),
      report3(reading3()),
      report(readingFields()),
      report3(reading3()),
    ].join("\n");
    assertOk(parse(text));
  });

  it("... 2 v2 + 3 v3 refused", () => {
    const text = [
      report(readingFields()),
      report(readingFields()),
      report3(reading3()),
      report3(reading3()),
      report3(reading3()),
    ].join("\n");
    assertRejected(parse(text));
  });

  it("... 5 v3 reports refused", () => {
    assertRejected(parse(Array.from({ length: 5 }, () => report3(reading3())).join("\n")));
  });

  it("a repeated (storm_id, rank) among PICKs within one v3 report is refused", () => {
    const text = report3(
      pick3(),
      edit(pick3(), { resort: "Cervinia", resort_timezone: "Europe/Rome" }),
    );
    assertErrorAtOneOf(parse(text), null, ["storm_id", "rank"]);
  });

  it("a repeated (storm_id, rank) across a v2 and a v3 report is refused", () => {
    const v3same = edit(pick3(), { storm_id: "ALPS-20261203-a1" });
    assertOk(parse(report3(v3same)));
    assertErrorAtOneOf(parse([report(pickFields()), report3(v3same)].join("\n")), null, [
      "storm_id",
      "rank",
    ]);
    assertErrorAtOneOf(parse([report3(v3same), report(pickFields())].join("\n")), null, [
      "storm_id",
      "rank",
    ]);
  });

  it("the same storm with another rank across v2 and v3 is fine", () => {
    const v3rank2 = edit(pick3(), { storm_id: "ALPS-20261203-a1", rank: "2" });
    assertOk(parse([report(pickFields()), report3(v3rank2)].join("\n")));
  });

  it("13 blocks in a v3 report are refused, 12 accepted", () => {
    assertOk(parse(report3(...Array.from({ length: 12 }, reading3))));
    assertRejected(parse(report3(...Array.from({ length: 13 }, reading3))));
  });
});

// ---------------------------------------------------------------------------------------------
describe("A.10 new keys are v3 only", () => {
  for (const [key, value] of NEW_PICK_KEYS) {
    it(`${key} in a v2 PICK is an unknown-key error (key null)`, () => {
      const text = report(edit(pickFields(), { [key]: value }));
      assertErrorAt(parse(text), lineOf(text, `${key}: `), null);
    });
  }
  for (const [key, value] of NEW_READING_KEYS) {
    it(`${key} in a v2 MARKET_READING is an unknown-key error (key null)`, () => {
      const text = report(edit(readingFields(), { [key]: value }));
      assertErrorAt(parse(text), lineOf(text, `${key}: `), null);
    });
  }

  for (const key of [
    "station_4_name",
    "station_0_name",
    "station_10_name",
    "station_1_elevation",
  ]) {
    it(`${key} is an unknown key in v3 too (N = 1, 2, 3 only)`, () => {
      const text = report3(edit(pick3Stations(), { [key]: "Gornergrat" }));
      assertErrorAt(parse(text), lineOf(text, `${key}: `), null);
    });
  }
});

// ---------------------------------------------------------------------------------------------
describe("A.10 required keys of a v3 PICK", () => {
  for (const key of REQUIRED_PICK3) {
    it(`v3 PICK without ${key} is refused (error at the type line, key ${key})`, () => {
      assertErrorAt(parse(report3(edit(pick3(), { [key]: null }))), 2, key);
    });
    it(`v3 PICK with ${key}: unknown is refused`, () => {
      const text = report3(edit(pick3(), { [key]: "unknown" }));
      assertErrorAt(parse(text), lineOf(text, `${key}: `), key);
    });
  }

  it("the minimal v3 PICK (A.10 required keys only) is accepted", () => {
    const keep = new Set<string>(["type", ...REQUIRED_PICK3]);
    assertOk(parse(report3(pick3().filter(([k]) => keep.has(k)))));
  });

  it("models_cm still needs ≥ 2 numeric values in v3", () => {
    const text = report3(
      edit(pick3(), { models_cm: "ICON-EU=45, IFS=unknown, GFS=unknown, GEM=unknown" }),
    );
    assertErrorAt(parse(text), lineOf(text, "models_cm: "), "models_cm");
  });

  it("a v3 PICK with no settlement_* key is accepted", () => {
    const fields = pick3();
    assert.ok(fields.every(([k]) => !k.startsWith("settlement_")));
    assertOk(parse(report3(fields)));
  });

  it("a v2 PICK still needs its settlement keys", () => {
    for (const key of [
      "settlement_source_url",
      "settlement_field_label",
      "settlement_period",
      "settlement_measured",
    ]) {
      assertErrorAt(parse(report(edit(pickFields(), { [key]: null }))), 2, key);
    }
    const none = without(pickFields(), (k) => k.startsWith("settlement_"));
    assertRejected(parse(report(none)));
  });

  it("the v2 PICK's settlement keys moved into a v3 report are accepted", () => {
    const settle = pickFields().filter(([k]) => k.startsWith("settlement_"));
    assertOk(parse(report3([...pick3(), ...settle])));
  });
});

// ---------------------------------------------------------------------------------------------
describe("A.10 v3 settlement_* keys keep their A.4 syntax, not A.5's settlement constraints", () => {
  const settle = pickFields().filter(([k]) => k.startsWith("settlement_"));
  const pickWith = (changes: Record<string, string | null>) =>
    report3(edit([...pick3(), ...settle], changes));

  for (const [key, value] of [
    ["settlement_period", "48h"],
    ["settlement_period", "since last report"],
    ["settlement_period", "24h"],
    ["settlement_measured", "no"],
    ["settlement_source_url", "unknown"],
    ["settlement_period", "unknown"],
    ["settlement_measured", "unknown"],
  ] as const) {
    it(`v3 PICK ${key}: ${value} is accepted`, () => {
      assertOk(parse(pickWith({ [key]: value })));
    });
  }

  it("v3 PICK with only settlement_source_url (no other settlement key) is accepted", () => {
    assertOk(parse(report3(edit(pick3(), { settlement_source_url: "https://www.zermatt.ch/" }))));
  });

  for (const [key, value] of [
    ["settlement_source_url", "http://www.zermatt.ch/snow"],
    ["settlement_source_url", "https://www.zermatt.ch/snow report"],
    ["settlement_period", "weekly"],
    ["settlement_period", "fixed 15:00"],
    ["settlement_measured", "maybe"],
    ["settlement_stamp", "date only"],
    ["settlement_value_now", "12 cm"],
    ["settlement_value_now", "12 cm @ 2026-12-01T04:30+01:00 | 2026-12-01T04:30Z"],
    ["settlement_value_now", "30 cm (20 in) @ 2026-12-01T04:30+01:00 | 2026-12-01T03:30Z"],
    ["settlement_field_label", "x".repeat(101)],
  ] as const) {
    it(`v3 PICK ${key}: ${JSON.stringify(value.length > 40 ? value.slice(0, 20) + "…" : value)} is refused`, () => {
      const text = pickWith({ [key]: value });
      assertErrorAt(parse(text), lineOf(text, `${key}: `), key);
    });
  }

  it("v3 settlement_stamp: date-only with local T07:34 is refused, T00:00 + matching UTC accepted", () => {
    const bad = report3(
      edit(reading3(), {
        ...SETTLEMENT_READING,
        settlement_stamp: "date-only",
        settlement_value_now: "12 cm @ 2026-12-01T07:34+01:00 | 2026-12-01T06:34Z",
        station_depth_now: null,
        station_id: null,
      }),
    );
    assertErrorAt(parse(bad), lineOf(bad, "settlement_value_now: "), "settlement_value_now");
    const ok = report3(
      edit(reading3(), {
        ...SETTLEMENT_READING,
        settlement_stamp: "date-only",
        settlement_value_now: "12 cm @ 2026-12-01T00:00+01:00 | 2026-11-30T23:00Z",
        station_depth_now: null,
        station_id: null,
      }),
    );
    assertOk(parse(ok));
  });
});

// ---------------------------------------------------------------------------------------------
describe("A.10 station rules", () => {
  it("stations 1, 2 and 3 with every key are accepted", () => {
    assertOk(parse(report3(pick3Stations())));
  });

  it("station 1 with only its name is accepted", () => {
    assertOk(
      parse(
        report3(
          edit(
            without(pick3(), (k) => k.startsWith("station_")),
            { station_1_name: "Gornergrat" },
          ),
        ),
      ),
    );
  });

  it("no station key at all is accepted", () => {
    assertOk(parse(report3(without(pick3(), (k) => k.startsWith("station_")))));
  });

  it("`station_1_name: none` plus `station_1_id` → error", () => {
    const base = without(pick3(), (k) => k.startsWith("station_"));
    assertErrorOn(
      report3(edit(base, { station_1_name: "none", station_1_id: "ZER2" })),
      "station_1_id",
    );
  });

  for (const key of [
    "station_1_network",
    "station_1_url",
    "station_1_elevation_m",
    "station_1_lat_lon",
    "station_1_distance_km",
    "station_1_updates",
    "station_1_measures",
  ]) {
    it(`\`station_1_name: none\` plus ${key} → error`, () => {
      const fields = edit(pick3(), { station_1_name: "none" }).filter(
        ([k]) => !k.startsWith("station_") || k === "station_1_name" || k === key,
      );
      assertErrorOn(report3(fields), key);
    });
  }

  it("`station_1_name: none` plus a station 2 → error", () => {
    const base = without(pick3(), (k) => k.startsWith("station_"));
    assertErrorOn(
      report3([...edit(base, { station_1_name: "none" }), ...station(2)]),
      "station_2_name",
    );
  });

  it("`station_1_name: none` plus `station_1_id: unknown` → error (any other station_* key)", () => {
    const base = without(pick3(), (k) => k.startsWith("station_"));
    assertErrorOn(
      report3(edit(base, { station_1_name: "none", station_1_id: "unknown" })),
      "station_1_id",
    );
  });

  it("`station_2_name: none` → error", () => {
    const text = report3([...pick3(), ["station_2_name", "none"]]);
    assertErrorAt(parse(text), lineOf(text, "station_2_name: "), "station_2_name");
  });

  it("`station_3_name: none` → error", () => {
    const text = report3([...pick3(), ...station(2), ["station_3_name", "none"]]);
    assertErrorAt(parse(text), lineOf(text, "station_3_name: "), "station_3_name");
  });

  it("`station_3_name` without station 2 → error", () => {
    assertErrorOn(report3([...pick3(), ...station(3)]), "station_3_name");
    assertErrorOn(report3([...pick3(), ["station_3_name", "Theodulpass"]]), "station_3_name");
  });

  it("station 2 without station 1 → error", () => {
    assertErrorOn(
      report3([...without(pick3(), (k) => k.startsWith("station_")), ...station(2)]),
      "station_2_name",
    );
  });

  it("station 2 and 3 without station 1 → error", () => {
    const base = without(pick3(), (k) => k.startsWith("station_"));
    assertErrorOn(report3([...base, ...station(2), ...station(3)]), "station_2_name");
  });

  for (const n of [1, 2, 3] as const) {
    for (const [key] of station(n).slice(1)) {
      it(`${key} without station_${n}_name → error`, () => {
        const fields = without(pick3Stations(), (k) => k === `station_${n}_name`);
        assertErrorOn(report3(fields), key);
      });
    }
  }

  it("station N > 1 counts the station's name, not just any of its keys", () => {
    // station 2 has keys but no name; station 3 is complete.
    const fields = without(pick3Stations(), (k) => k === "station_2_name");
    assertErrorOn(report3(fields), "station_3_name");
    assertErrorOn(report3(fields), "station_2_id");
  });

  it("station keys of station 1 may appear in any order, after station 2", () => {
    assertOk(
      parse(
        report3([
          ...without(pick3(), (k) => k.startsWith("station_")),
          ...station(2),
          ...station(1),
        ]),
      ),
    );
  });

  it("a duplicate station key in a block is refused at its second occurrence", () => {
    const text = report3([...pick3(), ["station_1_id", "ZER9"]]);
    assertErrorAt(parse(text), lineOf(text, "station_1_id: ", 2), "station_1_id");
  });
});

// ---------------------------------------------------------------------------------------------
describe("A.10 `unknown` on optional keys", () => {
  it("`unknown` is allowed for every optional key of a v3 PICK (station 1–3 names kept)", () => {
    const names = new Set(["station_1_name", "station_2_name", "station_3_name"]);
    const req = new Set<string>(["type", ...REQUIRED_PICK3]);
    const changes: Record<string, string> = {};
    for (const [k] of pick3Stations()) if (!req.has(k) && !names.has(k)) changes[k] = "unknown";
    assert.ok("resort_report_url" in changes && "station_3_measures" in changes);
    assertOk(parse(report3(edit(pick3Stations(), changes))));
  });

  for (const n of [1, 2, 3] as const) {
    for (const [key] of station(n).slice(1)) {
      it(`${key}: unknown is accepted`, () => {
        assertOk(parse(report3(edit(pick3Stations(), { [key]: "unknown" }))));
      });
    }
    it(`station_${n}_name: unknown is refused`, () => {
      const text = report3(edit(pick3Stations(), { [`station_${n}_name`]: "unknown" }));
      assertErrorAt(parse(text), lineOf(text, `station_${n}_name: `), `station_${n}_name`);
    });
  }

  it("resort_report_url: unknown is accepted", () => {
    assertOk(parse(report3(edit(pick3(), { resort_report_url: "unknown" }))));
  });

  it("station_depth_start: unknown is accepted next to a station_depth_now", () => {
    assertOk(parse(report3(edit(reading3(), { station_depth_start: "unknown" }))));
  });
});

// ---------------------------------------------------------------------------------------------
describe("A.10 station text keys: text ≤ 64 (or ≤ 300) with the A.2 free-text character rule", () => {
  const PICK_TEXT: [key: string, max: number][] = [
    ["station_1_name", 64],
    ["station_1_network", 64],
    ["station_1_id", 64],
    ["station_2_name", 64],
    ["station_2_network", 64],
    ["station_2_id", 64],
    ["station_3_name", 64],
    ["station_3_network", 64],
    ["station_3_id", 64],
    ["station_1_updates", 300],
    ["station_2_updates", 300],
    ["station_3_updates", 300],
  ];
  const cases: [key: string, max: number, at: (v: string) => string][] = [
    ...PICK_TEXT.map(
      ([k, m]) =>
        [k, m, (v: string) => report3(edit(pick3Stations(), { [k]: v }))] as [
          string,
          number,
          (v: string) => string,
        ],
    ),
    ["station_id", 64, (v: string) => report3(edit(reading3(), { station_id: v }))],
  ];

  for (const [key, max, at] of cases) {
    it(`${key}: ${max} characters accepted, ${max + 1} refused`, () => {
      assertOk(parse(at("a".repeat(max))));
      const text = at("a".repeat(max + 1));
      assertErrorAt(parse(text), lineOf(text, `${key}: `), key);
    });

    it(`${key}: the limit counts characters, not bytes (${max} × é accepted)`, () => {
      assertOk(parse(at("é".repeat(max))));
    });

    it(`${key}: accepts non-ASCII text with spaces and punctuation`, () => {
      const r = parse(at("Mönch – Jungfraujoch (SLF/IMIS) 3'571"));
      assertOk(r);
    });

    for (const [name, ch] of [
      ["U+200B", "​"],
      ["TAB", "\t"],
      ["U+2028", " "],
      ["U+2029", " "],
      ["U+202E (Cf)", "‮"],
      ["U+FEFF (Cf)", "﻿"],
      ["U+0085 (Cc)", "\u0085"],
    ] as const) {
      it(`${key}: refuses ${name}`, () => {
        const text = at(`ZER${ch}2`);
        assertErrorAt(parse(text), lineOf(text, `${key}: `), key);
      });
    }
  }
});

// ---------------------------------------------------------------------------------------------
describe("A.10 typed station and resort keys", () => {
  // [key, value, accepted?]
  const CASES: [string, string, boolean][] = [];
  for (const key of ["resort_top_m", "station_1_elevation_m", "station_3_elevation_m"]) {
    for (const v of ["0", "1", "2700", "3883", "99999"]) CASES.push([key, v, true]);
    for (const v of ["100000", "2700.5", "2700 m", "-5", "2,700", "3 883", "+2700", "2.7k", "1e3"])
      CASES.push([key, v, false]);
  }
  for (const key of ["station_1_distance_km", "station_2_distance_km"]) {
    for (const v of ["0", "1", "1.5", "1.25", "0.05", "12", "9999", "9999.99"])
      CASES.push([key, v, true]);
    for (const v of [
      "10000",
      "1.255",
      "-1",
      ".5",
      "1.",
      "1,5",
      "1.5 km",
      "1e3",
      "+1",
      "1.5.1",
      "one",
    ])
      CASES.push([key, v, false]);
  }
  for (const key of ["station_1_measures", "station_3_measures"]) {
    for (const v of ["depth", "new snow", "both"]) CASES.push([key, v, true]);
    for (const v of [
      "snow",
      "Depth",
      "BOTH",
      "new  snow",
      "new-snow",
      "newsnow",
      "depth, new snow",
      "depth and new snow",
    ])
      CASES.push([key, v, false]);
  }
  for (const key of ["station_1_lat_lon", "station_2_lat_lon"]) {
    for (const v of ["45.9840, 7.7850", "-45.98402, -170.78501", "90.0, 180.0"])
      CASES.push([key, v, true]);
    for (const v of [
      "45.9840,7.7850",
      "45, 7",
      "91.0, 7.0",
      "45.9840, 181.0",
      "45.984012, 7.7850",
      "45.9840 7.7850",
    ])
      CASES.push([key, v, false]);
  }
  for (const key of ["station_1_url", "station_3_url", "resort_report_url"]) {
    CASES.push([key, "https://example.org/station/ZER2", true]);
    CASES.push([key, "https://e.org/" + "a".repeat(300 - "https://e.org/".length), true]);
    CASES.push([key, "https://e.org/" + "a".repeat(301 - "https://e.org/".length), false]);
    CASES.push([key, "http://example.org/station/ZER2", false]);
    CASES.push([key, "https://example.org/station ZER2", false]);
    CASES.push([key, "example.org/station/ZER2", false]);
  }

  for (const [key, value, ok] of CASES) {
    const shown = value.length > 40 ? `${value.slice(0, 20)}… (${value.length} chars)` : value;
    it(`${key}: ${JSON.stringify(shown)} is ${ok ? "accepted" : "refused"}`, () => {
      const text = report3(edit(pick3Stations(), { [key]: value }));
      const r = parse(text);
      if (ok) assertOk(r);
      else assertErrorAt(r, lineOf(text, `${key}: `), key);
    });
  }

  it("`station_1_measures: snow` → error (A.10 test list)", () => {
    const text = report3(edit(pick3(), { station_1_measures: "snow" }));
    assertErrorAt(parse(text), lineOf(text, "station_1_measures: "), "station_1_measures");
  });
});

// ---------------------------------------------------------------------------------------------
describe("A.10 v3 MARKET_READING", () => {
  const at = { now: Date.parse("2026-12-05T08:00:00Z"), regions: SEASONED_REGIONS };
  const readingAt = (changes: Record<string, string | null>) =>
    report3(edit(edit(reading3(), { run_time_utc: "2026-12-05T07:00Z" }), changes));

  it("with only `station_id` and `station_depth_now` is accepted", () => {
    const r = parse(report3(reading3()));
    assertOk(r);
    assert.deepEqual({ ...r.reports[0]!.blocks[0]!.fields }, Object.fromEntries(reading3()));
  });

  it("`station_depth_now: 182 cm @ 2026-12-05T07:30+01:00 | 2026-12-05T06:30Z` is accepted", () => {
    assertOk(
      parsePowscout(
        readingAt({ station_depth_now: "182 cm @ 2026-12-05T07:30+01:00 | 2026-12-05T06:30Z" }),
        at,
      ),
    );
  });

  for (const bad of [
    "182 cm @ 2026-12-05T07:30+01:00 | 2026-12-05T07:30Z",
    "182 cm @ 2026-12-05T07:30+01:00 | 2026-12-05T06:31Z",
    "182 cm @ 2026-12-05T07:30+00:00 | 2026-12-05T06:30Z",
  ]) {
    it(`station_depth_now with a mismatched UTC → error (${bad})`, () => {
      const text = readingAt({ station_depth_now: bad });
      assertErrorAt(
        parsePowscout(text, at),
        lineOf(text, "station_depth_now: "),
        "station_depth_now",
      );
    });
  }

  for (const bad of [
    "182 cm",
    "182 @ 2026-12-05T07:30+01:00 | 2026-12-05T06:30Z",
    "182 cm @ 2026-12-05T07:30+01:00",
    "182 cm @ 2026-12-05T06:30Z",
    "182cm @ 2026-12-05T07:30+01:00 | 2026-12-05T06:30Z",
    "182 cm @ 2026-12-05 07:30+01:00 | 2026-12-05T06:30Z",
    "182 cm (60 in) @ 2026-12-05T07:30+01:00 | 2026-12-05T06:30Z",
    "-5 cm @ 2026-12-05T07:30+01:00 | 2026-12-05T06:30Z",
  ]) {
    for (const key of ["station_depth_now", "station_depth_start"]) {
      it(`${key}: ${JSON.stringify(bad)} → error`, () => {
        const text = readingAt({ [key]: bad });
        assertErrorAt(parsePowscout(text, at), lineOf(text, `${key}: `), key);
      });
    }
  }

  it("station_depth_now in inches (`72 in`) with the cm conversion is accepted", () => {
    assertOk(
      parsePowscout(
        readingAt({
          station_depth_now: "182.9 cm (72 in) @ 2026-12-05T07:30+01:00 | 2026-12-05T06:30Z",
        }),
        at,
      ),
    );
  });

  it("station_depth_now with seconds in both stamps is accepted", () => {
    assertOk(
      parsePowscout(
        readingAt({ station_depth_now: "182 cm @ 2026-12-05T07:30+01:00 | 2026-12-05T06:30:00Z" }),
        at,
      ),
    );
  });

  it("station_depth_start with a mismatched UTC → error", () => {
    const text = readingAt({
      station_depth_start: "140 cm @ 2026-12-04T00:00+01:00 | 2026-12-04T00:00Z",
    });
    assertErrorAt(
      parsePowscout(text, at),
      lineOf(text, "station_depth_start: "),
      "station_depth_start",
    );
  });

  it("with neither a depth nor a settlement value → error", () => {
    const text = report3(edit(reading3(), { station_depth_now: null }));
    assertOneOfMissing(parse(text));
  });

  it("with neither, even keeping station_id and station_depth_start → error", () => {
    const text = report3(
      edit(reading3(), {
        station_depth_now: null,
        station_depth_start: "140 cm @ 2026-11-30T00:00+01:00 | 2026-11-29T23:00Z",
      }),
    );
    assertOneOfMissing(parse(text));
  });

  it("station_depth_now: unknown with no settlement value → error", () => {
    const text = report3(edit(reading3(), { station_depth_now: "unknown" }));
    assertOneOfMissing(parse(text));
  });

  it("station_depth_now: unknown and settlement_value_now: unknown → error", () => {
    const text = report3(
      edit(reading3(), {
        ...SETTLEMENT_READING,
        station_depth_now: "unknown",
        settlement_value_now: "unknown",
      }),
    );
    assertOneOfMissing(parse(text));
  });

  it("station_depth_now: unknown with a settlement value is accepted", () => {
    assertOk(
      parse(report3(edit(reading3(), { ...SETTLEMENT_READING, station_depth_now: "unknown" }))),
    );
  });

  it("with `station_depth_now` but no `station_id` → error", () => {
    const text = report3(edit(reading3(), { station_id: null }));
    assertErrorOn(text, "station_depth_now");
  });

  it("with `station_depth_start` but no `station_id` → error (settlement value present)", () => {
    const text = report3(
      edit(reading3(), {
        ...SETTLEMENT_READING,
        station_id: null,
        station_depth_now: null,
        station_depth_start: "140 cm @ 2026-11-30T00:00+01:00 | 2026-11-29T23:00Z",
      }),
    );
    assertErrorOn(text, "station_depth_start");
  });

  it("`station_depth_start` alone (with `station_id`) plus `settlement_value_now` is accepted", () => {
    const text = report3(
      edit(reading3(), {
        ...SETTLEMENT_READING,
        station_depth_now: null,
        station_depth_start: "140 cm @ 2026-11-30T00:00+01:00 | 2026-11-29T23:00Z",
      }),
    );
    assertOk(parse(text));
  });

  it("station_id alone with a settlement value is accepted", () => {
    assertOk(parse(report3(edit(reading3(), { ...SETTLEMENT_READING, station_depth_now: null }))));
  });

  it("a v2-shaped reading (settlement value only) in a v3 report is accepted", () => {
    assertOk(
      parse(
        report3(edit(readingFields(), { storm_id: "ALPS-20261204-zermatt", resort: "Zermatt" })),
      ),
    );
  });

  it("both a station depth and a settlement value are accepted", () => {
    assertOk(parse(report3(edit(reading3(), SETTLEMENT_READING))));
  });

  for (const key of ["settlement_source_url", "settlement_field_label", "settlement_period"]) {
    it(`settlement_value_now without ${key} → error (as v2)`, () => {
      const text = report3(edit(reading3(), { ...SETTLEMENT_READING, [key]: null }));
      assertErrorOn(text, "settlement_value_now");
    });
    it(`settlement_value_now with ${key}: unknown → error`, () => {
      const text = report3(edit(reading3(), { ...SETTLEMENT_READING, [key]: "unknown" }));
      assertErrorOn(text, "settlement_value_now");
    });
  }

  it('`station_id: unknown` does not satisfy "needs station_id" (station_depth_now)', () => {
    assertErrorOn(report3(edit(reading3(), { station_id: "unknown" })), "station_depth_now");
  });

  it('`station_id: unknown` does not satisfy "needs station_id" (station_depth_start)', () => {
    const text = report3(
      edit(reading3(), {
        ...SETTLEMENT_READING,
        station_id: "unknown",
        station_depth_now: null,
        station_depth_start: "140 cm @ 2026-11-30T00:00+01:00 | 2026-11-29T23:00Z",
      }),
    );
    assertErrorOn(text, "station_depth_start");
  });

  it("`station_id: unknown` with only a settlement value is accepted (nothing needs it)", () => {
    assertOk(
      parse(
        report3(
          edit(reading3(), {
            ...SETTLEMENT_READING,
            station_id: "unknown",
            station_depth_now: null,
          }),
        ),
      ),
    );
  });

  it("settlement_stamp: date-only does not apply to station_depth_* (full stamps at 04:30 accepted)", () => {
    const text = report3(
      edit(reading3(), {
        ...SETTLEMENT_READING,
        settlement_stamp: "date-only",
        settlement_value_now: "12 cm @ 2026-12-01T00:00+01:00 | 2026-11-30T23:00Z",
        station_depth_start: "140 cm @ 2026-11-30T04:30+01:00 | 2026-11-30T03:30Z",
      }),
    );
    assertOk(parse(text));
  });

  it("settlement_stamp: date-only with only a station depth is accepted (station stamp at 04:30)", () => {
    assertOk(parse(report3(edit(reading3(), { settlement_stamp: "date-only" }))));
  });

  it("settlement_stamp: date-only does not relax station_depth_now's same-instant check", () => {
    const text = report3(
      edit(reading3(), {
        ...SETTLEMENT_READING,
        settlement_stamp: "date-only",
        settlement_value_now: "12 cm @ 2026-12-01T00:00+01:00 | 2026-11-30T23:00Z",
        station_depth_now: "182 cm @ 2026-12-01T00:00+01:00 | 2026-12-01T00:00Z",
      }),
    );
    assertErrorOn(text, "station_depth_now");
  });

  it("settlement_stamp: full with station_depth_* is accepted", () => {
    assertOk(parse(report3(edit(reading3(), { settlement_stamp: "full" }))));
  });

  for (const key of ["run_time_utc", "storm_id", "resort"]) {
    it(`v3 MARKET_READING without ${key} → error`, () => {
      assertErrorAt(parse(report3(edit(reading3(), { [key]: null }))), 2, key);
    });
    it(`v3 MARKET_READING with ${key}: unknown → error`, () => {
      const text = report3(edit(reading3(), { [key]: "unknown" }));
      assertErrorAt(parse(text), lineOf(text, `${key}: `), key);
    });
  }

  it("the old v2-required settlement keys are not required in a v3 reading (A.10 test list case)", () => {
    const fields = reading3();
    assert.ok(fields.every(([k]) => !k.startsWith("settlement_")));
    assertOk(parse(report3(fields)));
  });
});

// ---------------------------------------------------------------------------------------------
describe("A.10 AFTER_STORM and heartbeat unchanged", () => {
  it("an AFTER_STORM in a v3 report is accepted", () => {
    assertOk(parse(report3(afterFields())));
  });

  for (const key of ["after_storm_total_cm", "after_storm_period"]) {
    it(`a v3 AFTER_STORM without ${key} → error`, () => {
      assertErrorAt(parse(report3(edit(afterFields(), { [key]: null }))), 2, key);
    });
  }

  it("a v3 report of PICK, MARKET_READING and AFTER_STORM is accepted", () => {
    const r = parse(report3(pick3Stations(), reading3(), afterFields()));
    assertOk(r);
    assert.deepEqual(
      r.reports[0]!.blocks.map((b) => b.type),
      ["PICK", "MARKET_READING", "AFTER_STORM"],
    );
  });
});

// ---------------------------------------------------------------------------------------------
describe("A.10 clarifications: station keys only in their block type", () => {
  const stationKeys = [...station(1), ...station(2), ...station(3)];
  for (const [key, value] of stationKeys) {
    for (const [kind, base] of [
      ["MARKET_READING", reading3],
      ["AFTER_STORM", afterFields],
    ] as const) {
      it(`${key} in a v3 ${kind} is an unknown-key error (key null)`, () => {
        const text = report3(edit(base(), { [key]: value }));
        assertErrorAt(parse(text), lineOf(text, `${key}: `), null);
      });
    }
  }
  it("station_1_name: none in a v3 MARKET_READING is an unknown-key error (key null)", () => {
    const text = report3(edit(reading3(), { station_1_name: "none" }));
    assertErrorAt(parse(text), lineOf(text, "station_1_name: "), null);
  });
  for (const [key, value] of NEW_READING_KEYS) {
    for (const [kind, base] of [
      ["PICK", pick3],
      ["AFTER_STORM", afterFields],
    ] as const) {
      it(`${key} in a v3 ${kind} is an unknown-key error (key null)`, () => {
        const text = report3(edit(base(), { [key]: value }));
        assertErrorAt(parse(text), lineOf(text, `${key}: `), null);
      });
    }
  }
});

// ---------------------------------------------------------------------------------------------
// Regression (v3 review): a malformed line naming a v3 key inside a v2 report echoed that key.
// R9: an error key is only ever a key of the report's own version; otherwise null, no entry.
describe("regression: v3 key names in malformed lines are not echoed in a v2 report (R9)", () => {
  const V3_NAMES = ["resort_top_m", "station_1_name", "station_id", "station_depth_now"];
  const MALFORMED = ["resort_top_m:5", "station_1_name:x", "station_1_name:"];
  /** The header, a valid block, then `extra` lines, END; returns the text and the first extra line. */
  const withLines = (header: string, block: Fields, ...extra: string[]) => {
    const text = [header, blockText(block), ...extra, "END"].join("\n");
    return { text, line: text.split("\n").length - extra.length };
  };
  const nameOf = (line: string) => line.slice(0, line.indexOf(":"));
  const assertNoV3Echo = (r: ParseResult) => {
    for (const e of r.errors) {
      assert.ok(e.key === null || !V3_NAMES.includes(e.key), `key ${String(e.key)} echoed`);
      for (const k of V3_NAMES) assert.ok(!e.message.includes(k), e.message);
    }
  };

  for (const bad of MALFORMED) {
    it(`v2 PICK: ${JSON.stringify(bad)} → key null`, () => {
      const { text, line } = withLines("POWSCOUT REPORT v2", pickFields(), bad);
      const r = parse(text);
      assertErrorAt(r, line, null);
      assertNoV3Echo(r);
    });

    it(`v2 PICK: ${JSON.stringify(bad)} creates no entry (a later well-formed line is just unknown)`, () => {
      const { text, line } = withLines(
        "POWSCOUT REPORT v2",
        pickFields(),
        bad,
        `${nameOf(bad)}: 5`,
      );
      const r = parse(text);
      assertErrorAt(r, line, null);
      assertErrorAt(r, line + 1, null);
      assertNoV3Echo(r);
    });

    it(`v3 PICK: ${JSON.stringify(bad)} → key ${nameOf(bad)}`, () => {
      const name = nameOf(bad);
      const base = without(
        pick3(),
        (k) => k === name || (name === "station_1_name" && k.startsWith("station_")),
      );
      const { text, line } = withLines(V3, base, bad);
      assertErrorAt(parse(text), line, name);
    });
  }

  for (const bad of ["station_id:ZER2", "station_depth_now:182 cm"]) {
    it(`v2 MARKET_READING: ${JSON.stringify(bad)} → key null`, () => {
      const { text, line } = withLines("POWSCOUT REPORT v2", readingFields(), bad);
      const r = parse(text);
      assertErrorAt(r, line, null);
      assertNoV3Echo(r);
    });
    it(`v3 MARKET_READING: ${JSON.stringify(bad)} → key ${nameOf(bad)}`, () => {
      const base = edit(reading3(), {
        ...SETTLEMENT_READING,
        station_id: null,
        station_depth_now: null,
      });
      const { text, line } = withLines(V3, base, bad);
      assertErrorAt(parse(text), line, nameOf(bad));
    });
  }

  it("v2: a v3 key line with a TAB (control-character path) → key null", () => {
    const { text, line } = withLines("POWSCOUT REPORT v2", pickFields(), "resort_top_m:\t5");
    const r = parse(text);
    assertErrorAt(r, line, null);
    assertNoV3Echo(r);
  });

  for (const first of [
    "resort_top_m:5",
    "resort_top_m: 5",
    "station_1_name: Gornergrat",
    "station_1_name:x",
  ]) {
    const name = nameOf(first);
    it(`a v3 key as the first line of a v2 block (${JSON.stringify(first)}) → key null`, () => {
      const text = ["POWSCOUT REPORT v2", first, blockText(pickFields()), "END"].join("\n");
      const r = parse(text);
      assertErrorAt(r, 2, null);
      assertNoV3Echo(r);
    });
    it(`... the same as the first line of a v3 block → key ${name}`, () => {
      const text = [V3, first, blockText(without(pick3(), (k) => k === name)), "END"].join("\n");
      assertErrorAt(parse(text), 2, name);
    });
  }
});

// ---------------------------------------------------------------------------------------------
// A.10 (2026-12-01): setup-hint keys station_N_data_url, station_N_depth_now and
// station_N_how_to_read (PICK only, need station_N_name, `unknown` allowed).
describe("A.10 station setup hints: station_N_data_url, station_N_depth_now, station_N_how_to_read", () => {
  const DEPTH_OK = "182 cm @ 2026-12-01T04:30+01:00 | 2026-12-01T03:30Z";
  const hints = (n: 1 | 2 | 3): Fields => [
    [`station_${n}_data_url`, `https://example.org/api/station/ZER${n}.csv`],
    [`station_${n}_depth_now`, DEPTH_OK],
    [`station_${n}_how_to_read`, "HS column (cm), times in UTC, refreshed every 30 min"],
  ];
  const allHints = (): Fields => [...pick3Stations(), ...hints(1), ...hints(2), ...hints(3)];
  const HINT_KEYS = ([1, 2, 3] as const).flatMap((n) => hints(n));
  const noStations = () => without(pick3(), (k) => k.startsWith("station_"));

  it("all three hints for stations 1–3 are accepted and returned as given", () => {
    const r = parse(report3(allHints()));
    assertOk(r);
    const fields = r.reports[0]!.blocks[0]!.fields;
    for (const [k, v] of HINT_KEYS) assert.equal(fields[k], v);
  });

  for (const [key, value] of HINT_KEYS) {
    const n = Number(key.split("_")[1]) as 1 | 2 | 3;

    it(`${key}: a valid value alone is accepted`, () => {
      assertOk(parse(report3([...pick3Stations(), [key, value]])));
    });

    it(`${key}: unknown is accepted`, () => {
      assertOk(parse(report3(edit(allHints(), { [key]: "unknown" }))));
    });

    it(`${key} without station_${n}_name → error on its line`, () => {
      const fields = without(allHints(), (k) => k === `station_${n}_name`);
      assertErrorOn(report3(fields), key);
    });

    it(`${key} without station_${n}_name, value unknown → error on its line`, () => {
      const fields = edit(
        without(allHints(), (k) => k === `station_${n}_name`),
        { [key]: "unknown" },
      );
      assertErrorOn(report3(fields), key);
    });

    it(`${key} in a v3 MARKET_READING is an unknown-key error (key null)`, () => {
      const text = report3(edit(reading3(), { [key]: value }));
      assertErrorAt(parse(text), lineOf(text, `${key}: `), null);
    });

    it(`${key} in a v3 AFTER_STORM is an unknown-key error (key null)`, () => {
      const text = report3(edit(afterFields(), { [key]: value }));
      assertErrorAt(parse(text), lineOf(text, `${key}: `), null);
    });

    for (const [kind, base] of [
      ["PICK", pickFields],
      ["MARKET_READING", readingFields],
    ] as const) {
      it(`${key} in a v2 ${kind} is an unknown-key error (key null, not echoed)`, () => {
        const text = report(edit(base(), { [key]: value }));
        const r = parse(text);
        assertErrorAt(r, lineOf(text, `${key}: `), null);
        for (const e of r.errors) {
          assert.notEqual(e.key, key);
          assert.ok(!e.message.includes(key), e.message);
        }
      });
    }

    it(`malformed \`${key}:x\` in a v2 PICK → key null, not echoed`, () => {
      const text = ["POWSCOUT REPORT v2", blockText(pickFields()), `${key}:x`, "END"].join("\n");
      const r = parse(text);
      assertErrorAt(r, text.split("\n").length - 1, null);
      for (const e of r.errors) {
        assert.notEqual(e.key, key);
        assert.ok(!e.message.includes(key), e.message);
      }
    });

    it(`malformed \`${key}:x\` as the first line of a v2 block → key null`, () => {
      const text = ["POWSCOUT REPORT v2", `${key}:x`, blockText(pickFields()), "END"].join("\n");
      const r = parse(text);
      assertErrorAt(r, 2, null);
      for (const e of r.errors) assert.notEqual(e.key, key);
    });

    it(`malformed \`${key}:x\` in a v3 PICK → key ${key}`, () => {
      const text = [V3, blockText(pick3Stations()), `${key}:x`, "END"].join("\n");
      assertErrorAt(parse(text), text.split("\n").length - 1, key);
    });
  }

  for (const key of ["station_1_data_url", "station_1_depth_now", "station_1_how_to_read"]) {
    for (const value of ["unknown", "x"]) {
      it(`\`station_1_name: none\` plus ${key}: ${value} → error on its line`, () => {
        const v = value === "x" ? HINT_KEYS.find(([k]) => k === key)![1] : value;
        const text = report3(edit(noStations(), { station_1_name: "none", [key]: v }));
        assertErrorOn(text, key);
      });
    }
  }

  for (const n of [1, 3] as const) {
    const key = `station_${n}_data_url`;
    for (const [value, ok] of [
      ["https://example.org/api/station/ZER2.json?from=2026-12-01&format=csv", true],
      ["https://e.org/" + "a".repeat(300 - "https://e.org/".length), true],
      ["https://e.org/" + "a".repeat(301 - "https://e.org/".length), false],
      ["http://example.org/api/station/ZER2.csv", false],
      ["https://example.org/api/station ZER2.csv", false],
      ["example.org/api/station/ZER2.csv", false],
      ["ftp://example.org/ZER2.csv", false],
    ] as const) {
      const shown = value.length > 50 ? `${value.slice(0, 20)}… (${value.length} chars)` : value;
      it(`${key}: ${JSON.stringify(shown)} is ${ok ? "accepted" : "refused"}`, () => {
        const text = report3(edit(allHints(), { [key]: value }));
        if (ok) assertOk(parse(text));
        else assertErrorOn(text, key);
      });
    }
  }

  for (const n of [1, 2, 3] as const) {
    const key = `station_${n}_depth_now`;
    for (const good of [
      DEPTH_OK,
      "182.9 cm (72 in) @ 2026-12-01T04:30+01:00 | 2026-12-01T03:30Z",
      "182 cm @ 2026-12-01T04:30+01:00 | 2026-12-01T03:30:00Z",
    ]) {
      it(`${key}: ${JSON.stringify(good)} accepted`, () => {
        assertOk(parse(report3(edit(allHints(), { [key]: good }))));
      });
    }
    for (const bad of [
      "182 cm @ 2026-12-01T04:30+01:00 | 2026-12-01T04:30Z",
      "182 cm @ 2026-12-01T04:30+01:00 | 2026-12-01T03:31Z",
      "182 cm @ 2026-12-01T04:30+00:00 | 2026-12-01T03:30Z",
      "182 cm",
      "182 @ 2026-12-01T04:30+01:00 | 2026-12-01T03:30Z",
      "182 cm @ 2026-12-01T04:30+01:00",
      "182 cm @ 2026-12-01T03:30Z",
      "182cm @ 2026-12-01T04:30+01:00 | 2026-12-01T03:30Z",
      "182 cm (60 in) @ 2026-12-01T04:30+01:00 | 2026-12-01T03:30Z",
      "-5 cm @ 2026-12-01T04:30+01:00 | 2026-12-01T03:30Z",
    ]) {
      it(`${key}: ${JSON.stringify(bad)} → error`, () => {
        assertErrorOn(report3(edit(allHints(), { [key]: bad })), key);
      });
    }
  }

  it("settlement_stamp: date-only does not apply to station_N_depth_now (04:30 stamps accepted)", () => {
    const settle = pickFields().filter(([k]) => k.startsWith("settlement_"));
    const text = report3(
      edit([...allHints(), ...settle], {
        settlement_stamp: "date-only",
        settlement_value_now: "12 cm @ 2026-12-01T00:00+01:00 | 2026-11-30T23:00Z",
      }),
    );
    assertOk(parse(text));
  });

  it("settlement_stamp: date-only alone does not apply to station_N_depth_now either", () => {
    assertOk(parse(report3(edit(allHints(), { settlement_stamp: "date-only" }))));
  });

  it("settlement_stamp: date-only does not relax station_1_depth_now's same-instant check", () => {
    const text = report3(
      edit(allHints(), {
        settlement_stamp: "date-only",
        station_1_depth_now: "182 cm @ 2026-12-01T00:00+01:00 | 2026-12-01T00:00Z",
      }),
    );
    assertErrorOn(text, "station_1_depth_now");
  });

  for (const n of [1, 2, 3] as const) {
    const key = `station_${n}_how_to_read`;
    const at = (v: string) => report3(edit(allHints(), { [key]: v }));

    it(`${key}: 300 characters accepted, 301 refused`, () => {
      assertOk(parse(at("a".repeat(300))));
      assertErrorOn(at("a".repeat(301)), key);
    });

    it(`${key}: the limit counts characters (300 × é accepted)`, () => {
      assertOk(parse(at("é".repeat(300))));
    });

    it(`${key}: accepts "Open – partial (3/12 lifts)" and non-ASCII text`, () => {
      assertOk(parse(at("Open – partial (3/12 lifts)")));
      assertOk(parse(at("積雪深 column, cm; JST (+09:00); 10-min data")));
    });

    for (const [name, ch] of [
      ["U+200B", "​"],
      ["U+2028", " "],
      ["U+2029", " "],
      ["TAB", "\t"],
      ["U+202E (Cf)", "‮"],
      ["U+FEFF (Cf)", "﻿"],
      ["U+0085 (Cc)", "\u0085"],
    ] as const) {
      it(`${key}: refuses ${name}`, () => {
        assertErrorOn(at(`HS${ch}column`), key);
      });
    }
  }
});

// ---------------------------------------------------------------------------------------------
// A.10 clarifications, time zone (amended 2026-12-01): station_N_depth_now and station_depth_now
// accept any offset as long as <local> and <utc> are the same instant. The resort-zone check stays
// only for storm windows and settlement_value_now.
describe("A.10 station depth time zone: any offset, same instant", () => {
  const PLUS2 = "182 cm @ 2026-12-01T05:30+02:00 | 2026-12-01T03:30Z";
  const UTC0 = "182 cm @ 2026-12-01T03:30+00:00 | 2026-12-01T03:30Z";
  const ZURICH = "182 cm @ 2026-12-01T04:30+01:00 | 2026-12-01T03:30Z";

  it("the Zermatt PICK is in Europe/Zurich (+01:00 in December)", () => {
    assert.equal(Object.fromEntries(pick3())["resort_timezone"], "Europe/Zurich");
  });

  for (const n of [1, 2, 3] as const) {
    const key = `station_${n}_depth_now`;
    for (const [label, value] of [
      ["Zurich +01:00", ZURICH],
      ["+02:00 (not Zurich's offset), same instant", PLUS2],
      ["UTC +00:00, same instant", UTC0],
      ["-05:00, same instant", "182 cm @ 2026-11-30T22:30-05:00 | 2026-12-01T03:30Z"],
    ] as const) {
      it(`Zermatt PICK ${key}: ${label} is accepted`, () => {
        assertOk(parse(report3([...pick3Stations(), [key, value]])));
      });
    }
    for (const bad of [
      "182 cm @ 2026-12-01T05:30+02:00 | 2026-12-01T05:30Z",
      "182 cm @ 2026-12-01T03:30+00:00 | 2026-12-01T03:31Z",
    ]) {
      it(`Zermatt PICK ${key}: mismatched instants (${bad}) → error on that key`, () => {
        assertErrorOn(report3([...pick3Stations(), [key, bad]]), key);
      });
    }
  }

  describe("a US resort's PICK during daylight time (America/Los_Angeles, PDT -07:00)", () => {
    // Storm 2027-04-11 15:00Z – 2027-04-13 15:00Z; run 12 h before, received 1 h after the run.
    const now = Date.parse("2027-04-11T04:00:00Z");
    const pdx = (changes: Record<string, string | null>) =>
      report3(
        edit(pick3Stations(), {
          run_time_utc: "2027-04-11T03:00Z",
          storm_id: "PNW-20270411-baker",
          region: "Pacific NW",
          resort: "Mt. Baker",
          country: "US",
          resort_lat_lon: "48.85700, -121.66500",
          resort_timezone: "America/Los_Angeles",
          resort_top_m: "1543",
          storm_window_local: "2027-04-11T08:00-07:00/2027-04-13T08:00-07:00",
          storm_window_utc: "2027-04-11T15:00Z/2027-04-13T15:00Z",
          station_1_lat_lon: "48.86000, -121.68000",
          ...changes,
        }),
      );

    it("the PICK itself (PDT window) is accepted", () => {
      assertOk(parse(pdx({}), { now }));
    });

    it("station_1_depth_now in PST (-08:00) all year, same instant, is accepted", () => {
      assertOk(
        parse(pdx({ station_1_depth_now: "200 cm @ 2027-04-10T18:30-08:00 | 2027-04-11T02:30Z" }), {
          now,
        }),
      );
    });

    it("station_1_depth_now in PDT (-07:00), same instant, is accepted", () => {
      assertOk(
        parse(pdx({ station_1_depth_now: "200 cm @ 2027-04-10T19:30-07:00 | 2027-04-11T02:30Z" }), {
          now,
        }),
      );
    });

    it("station_1_depth_now in PST with a mismatched UTC → error", () => {
      const text = pdx({
        station_1_depth_now: "200 cm @ 2027-04-10T18:30-08:00 | 2027-04-11T01:30Z",
      });
      assertErrorOn(text, "station_1_depth_now", { now });
    });

    it("the storm window keeps its zone check: a PST local window is refused", () => {
      const text = pdx({ storm_window_local: "2027-04-11T07:00-08:00/2027-04-13T07:00-08:00" });
      assertErrorAtOneOf(parse(text, { now }), null, ["storm_window_local", "storm_window_utc"]);
    });
  });

  it("MARKET_READING: station_depth_now at +02:00 with a matching UTC is accepted", () => {
    assertOk(parse(report3(edit(reading3(), { station_depth_now: PLUS2 }))));
  });

  it("MARKET_READING: station_depth_now at +00:00 with a matching UTC is accepted", () => {
    assertOk(parse(report3(edit(reading3(), { station_depth_now: UTC0 }))));
  });

  it("MARKET_READING: station_depth_start at -05:00 with a matching UTC is accepted", () => {
    const text = report3(
      edit(reading3(), {
        station_depth_start: "140 cm @ 2026-11-29T18:00-05:00 | 2026-11-29T23:00Z",
      }),
    );
    assertOk(parse(text));
  });

  it("MARKET_READING: +02:00 with a mismatched UTC is still refused", () => {
    const text = report3(
      edit(reading3(), {
        station_depth_now: "182 cm @ 2026-12-01T05:30+02:00 | 2026-12-01T05:30Z",
      }),
    );
    assertErrorOn(text, "station_depth_now");
  });

  it("the Zermatt storm window keeps its zone check: +02:00 local window is refused", () => {
    const text = report3(
      edit(pick3(), { storm_window_local: "2026-12-04T01:00+02:00/2026-12-07T01:00+02:00" }),
    );
    assertErrorAtOneOf(parse(text), null, ["storm_window_local", "storm_window_utc"]);
  });
});
