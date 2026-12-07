// docs/oracle.md Appendix A.12 "Report format v4" (PowScout v4 prompt, 2026-12-03; backward compatible).
// Written from the spec only. baker() is the spec's Mt Baker example with `region: Pacific NW` and
// `ICON-EU=`; the verbatim example (`Pacific Northwest`, an open region label per §20.12, and `ICON=`, an A.12
// alias of ICON-EU in v4) is its own test.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parsePowscout, type ParseResult } from "../../../src/inbox/powscout.ts";
import {
  REGIONS,
  assertErrorAt,
  assertOk,
  assertRejected,
  blockText,
  edit,
  lineOf,
  type Fields,
} from "../../helpers/powscout.ts";

const NOW4 = Date.parse("2026-12-04T09:00:00Z"); // one hour after the example's run
const RUN4 = "2026-12-04T08:00Z";
const parse = (text: string): ParseResult =>
  parsePowscout(text, { now: NOW4, relayed: false, regions: REGIONS });

const V4 = "POWSCOUT REPORT v4";
const V3 = "POWSCOUT REPORT v3";
function rep(header: string, ...blocks: Fields[]): string {
  return [header, blocks.map(blockText).join("\n\n"), "END"].join("\n");
}

function baker(): Fields {
  return [
    ["type", "PICK"],
    ["run_time_utc", RUN4],
    ["storm_id", "PNW-20261209-baker"],
    ["rank", "1"],
    ["region", "Pacific NW"],
    ["resort", "Mt Baker Ski Area"],
    ["country", "US"],
    ["resort_lat_lon", "48.8570, -121.6650"],
    ["resort_timezone", "America/Los_Angeles"],
    ["resort_base_m", "1080"],
    ["resort_top_m", "1540"],
    ["storm_window_local", "2026-12-09T04:00-08:00/2026-12-12T04:00-08:00"],
    ["storm_window_utc", "2026-12-09T12:00Z/2026-12-12T12:00Z"],
    ["open_status", "open, 8/10 lifts"],
    ["models_cm", "ICON-EU=unknown, IFS=64, GFS=78, GEM=32"],
    ["freezing_level_m", "700-1100"],
    ["wind", "strong SW on ridges Wed"],
    ["confidence", "medium - IFS and GFS agree, GEM much lower"],
    ["station_1_name", "Wells Creek"],
    ["station_1_network", "NRCS SNOTEL"],
    ["station_1_id", "909"],
    ["station_1_url", "https://wcc.sc.egov.usda.gov/nwcc/site?sitenum=909"],
    ["station_1_elevation_m", "1231"],
    ["station_1_lat_lon", "48.8667, -121.7894"],
    ["station_1_distance_km", "9.2"],
    ["station_1_updates", "hourly"],
    ["station_1_measures", "depth"],
    ["station_1_depth_now", "112 cm @ 2026-12-04T07:00-08:00 | 2026-12-04T15:00Z"],
    ["station_1_data_url", "unknown"],
    ["station_1_how_to_read", 'CSV, column "Snow Depth (in)", hourly, local standard time'],
    [
      "station_1_last_storm_check",
      "rose 28 cm during the Nov 26-27 snowfall, then settled; looks healthy",
    ],
    ["notes", "anything else useful"],
  ];
}

const station2: Fields = [
  ["station_2_name", "Heather Meadows"],
  ["station_2_network", "NWAC"],
  ["station_2_id", "HM"],
];

function keyError(fields: Fields, key: string, header = V4): void {
  const text = rep(header, fields);
  assertErrorAt(parse(text), lineOf(text, `${key}: `), key);
}

// ---------------------------------------------------------------------------------------------
describe("A.12 header", () => {
  it("the v4 Mt Baker PICK is accepted (no chance_*, fair_line_cm, rain_risk; ICON-EU unknown)", () => {
    const r = parse(rep(V4, baker()));
    assertOk(r);
    const b = r.reports[0]!.blocks[0]!;
    assert.equal(b.type, "PICK");
    assert.equal(b.fields["resort_base_m"], "1080");
    assert.equal(
      b.fields["station_1_last_storm_check"],
      "rose 28 cm during the Nov 26-27 snowfall, then settled; looks healthy",
    );
  });

  it("the spec's example verbatim (region Pacific Northwest, ICON=unknown) is accepted", () => {
    assertOk(
      parse(
        rep(
          V4,
          edit(baker(), {
            region: "Pacific Northwest",
            models_cm: "ICON=unknown, IFS=64, GFS=78, GEM=32",
          }),
        ),
      ),
    );
  });

  it("A.12 ICON alias: `ICON=64` counts as ICON-EU (≥ 2 numeric values with one other model)", () => {
    assertOk(
      parse(rep(V4, edit(baker(), { models_cm: "ICON=64, IFS=unknown, GFS=78, GEM=unknown" }))),
    );
  });

  it("A.12 ICON alias: ICON and ICON-EU together name the same model twice → error", () => {
    keyError(edit(baker(), { models_cm: "ICON=60, ICON-EU=64, GFS=78, GEM=32" }), "models_cm");
  });

  it("A.12 ICON alias: ICON=unknown counts as no numeric value (one other number is not enough)", () => {
    keyError(
      edit(baker(), { models_cm: "ICON=unknown, IFS=64, GFS=unknown, GEM=unknown" }),
      "models_cm",
    );
  });

  it("a v3 report still works, and v3 + v4 reports mix in one submission", () => {
    const v3 = edit(baker(), {
      resort_base_m: null,
      station_1_last_storm_check: null,
      rank: "2",
      resort: "Mt Baker 2",
    });
    assertOk(parse(rep(V3, v3)));
    assertOk(parse([rep(V3, v3), rep(V4, baker())].join("\n\n")));
  });

  it("v4 has the same grammar: a v3-only error (missing resort_top_m) is an error in v4 too", () => {
    assertRejected(parse(rep(V4, edit(baker(), { resort_top_m: null, resort_base_m: null }))));
  });

  for (const h of [
    "POWSCOUT REPORT V4",
    "powscout report v4",
    "POWSCOUT REPORT v5",
    "POWSCOUT REPORT v4.0",
  ]) {
    it(`near-miss header ${JSON.stringify(h)} is an error`, () => {
      assertRejected(parse(rep(h, baker())));
    });
  }

  it("optional pricing keys keep their grammar when present", () => {
    assertOk(
      parse(
        rep(
          V4,
          edit(baker(), {
            chance_20cm: "85",
            chance_30cm: "65",
            chance_50cm: "30",
            chance_80cm: "5",
            fair_line_cm: "35",
            rain_risk: "low",
          }),
        ),
      ),
    );
    keyError(edit(baker(), { chance_20cm: "abc" }), "chance_20cm");
    keyError(edit(baker(), { fair_line_cm: "lots" }), "fair_line_cm");
    keyError(edit(baker(), { rain_risk: "maybe" }), "rain_risk");
  });
});

// ---------------------------------------------------------------------------------------------
describe("A.12 resort_base_m", () => {
  for (const v of ["0", "900", "1080", "1540", "unknown"]) {
    it(`resort_base_m ${v} accepted (top 1540)`, () => {
      assertOk(parse(rep(V4, edit(baker(), { resort_base_m: v }))));
    });
  }
  it("resort_base_m is optional", () => {
    assertOk(parse(rep(V4, edit(baker(), { resort_base_m: null }))));
  });
  it("resort_base_m 9000 accepted with a higher top", () => {
    assertOk(parse(rep(V4, edit(baker(), { resort_base_m: "9000", resort_top_m: "9100" }))));
  });
  for (const [why, v, top] of [
    ["greater than resort_top_m", "1541", "1540"],
    ["abc", "abc", "1540"],
    ["negative", "-5", "1540"],
    ["decimal", "1080.5", "1540"],
    ["with a leading zero (0900)", "0900", "1540"],
    ["00", "00", "1540"],
    ["with a unit", "1080 m", "1540"],
    ["over 9000", "9001", "9500"],
  ] as const) {
    it(`resort_base_m ${why} is an error`, () => {
      const r = parse(rep(V4, edit(baker(), { resort_base_m: v, resort_top_m: top })));
      const text = rep(V4, edit(baker(), { resort_base_m: v, resort_top_m: top }));
      assertRejected(r);
      assert.ok(
        r.errors.some((e) => e.key === "resort_base_m" || e.key === "resort_top_m"),
        JSON.stringify(r.errors),
      );
      if (why !== "greater than resort_top_m")
        assertErrorAt(r, lineOf(text, "resort_base_m: "), "resort_base_m");
    });
  }
  it("resort_base_m in a MARKET_READING is an error", () => {
    const reading: Fields = [
      ["type", "MARKET_READING"],
      ["run_time_utc", RUN4],
      ["storm_id", "PNW-20261209-baker"],
      ["resort", "Mt Baker Ski Area"],
      ["station_id", "909"],
      ["station_depth_now", "112 cm @ 2026-12-04T07:00-08:00 | 2026-12-04T15:00Z"],
      ["resort_base_m", "1080"],
    ];
    assertRejected(parse(rep(V4, reading)));
  });
});

// ---------------------------------------------------------------------------------------------
describe("A.12 station_N_last_storm_check", () => {
  it("200 characters accepted; 201 is an error", () => {
    assertOk(parse(rep(V4, edit(baker(), { station_1_last_storm_check: "c".repeat(200) }))));
    keyError(
      edit(baker(), { station_1_last_storm_check: "c".repeat(201) }),
      "station_1_last_storm_check",
    );
  });

  it("is optional", () => {
    assertOk(parse(rep(V4, edit(baker(), { station_1_last_storm_check: null }))));
  });

  it("without station_1_name is an error (on its own line)", () => {
    const f = baker().filter(
      ([k]) => !k.startsWith("station_1_") || k === "station_1_last_storm_check",
    );
    keyError(f, "station_1_last_storm_check");
  });

  it("with station_1_name: none is an error", () => {
    const f: Fields = [
      ...baker().filter(([k]) => !k.startsWith("station_1_")),
      ["station_1_name", "none"],
      ["station_1_last_storm_check", "flat"],
    ];
    keyError(f, "station_1_last_storm_check");
  });

  it("station_2 and station_3 checks accepted with their stations", () => {
    const f: Fields = [
      ...baker(),
      ...station2,
      ["station_2_last_storm_check", "sensor stayed flat"],
      ["station_3_name", "Austin Pass"],
      ["station_3_last_storm_check", "ok"],
    ];
    assertOk(parse(rep(V4, f)));
  });

  it("station_2_last_storm_check without station_2_name is an error", () => {
    keyError([...baker(), ["station_2_last_storm_check", "ok"]], "station_2_last_storm_check");
  });

  it("station_4_last_storm_check is an unknown key", () => {
    assertRejected(parse(rep(V4, [...baker(), ["station_4_last_storm_check", "ok"]])));
  });

  for (const [why, c] of [
    ["TAB", "\t"],
    ["U+200B", "​"],
    ["U+202E", "‮"],
    ["U+2028", " "],
    ["U+2029", " "],
  ] as const) {
    it(`a check with ${why} is refused (A.2 character rule)`, () => {
      assertRejected(
        parse(rep(V4, edit(baker(), { station_1_last_storm_check: `rose${c}28 cm` }))),
      );
    });
  }

  it("in a MARKET_READING it is an error (station keys are PICK-only)", () => {
    const reading: Fields = [
      ["type", "MARKET_READING"],
      ["run_time_utc", RUN4],
      ["storm_id", "PNW-20261209-baker"],
      ["resort", "Mt Baker Ski Area"],
      ["station_id", "909"],
      ["station_depth_now", "112 cm @ 2026-12-04T07:00-08:00 | 2026-12-04T15:00Z"],
      ["station_1_last_storm_check", "ok"],
    ];
    assertRejected(parse(rep(V4, reading)));
  });
});
