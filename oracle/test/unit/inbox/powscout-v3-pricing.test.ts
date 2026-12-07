// docs/oracle.md Appendix A.10b (2026-12-01): PowScout v3 pricing keys, display and pricing records only,
// never settlement. v3 only; all optional; `unknown` allowed for each; expert_* and snowforecast_cm only
// in PICK, nearby_* only in AFTER_STORM; anywhere else (and in v2 reports) they are unknown keys: error,
// never echoed (R9). Chaining as for stations: any expert_N_* needs expert_N_source (not `unknown`) in the
// same block, expert N > 1 needs expert N − 1; the same for nearby_N_*; cross-key errors on the dependent
// key's line. Written from the spec only.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parsePowscout, type ParseResult } from "../../../src/inbox/powscout.ts";
import {
  MINUTE,
  NOW,
  RUN,
  afterFields,
  assertErrorAt,
  assertOk,
  assertRejected,
  blockText,
  ctx,
  edit,
  lineOf,
  pickFields,
  readingFields,
  type Fields,
} from "../../helpers/powscout.ts";

const parse = (text: string) => parsePowscout(text, ctx());
const V2 = "POWSCOUT REPORT v2";
const V3 = "POWSCOUT REPORT v3";
const report3 = (...blocks: Fields[]) => [V3, blocks.map(blockText).join("\n\n"), "END"].join("\n");
const report2 = (...blocks: Fields[]) => [V2, blocks.map(blockText).join("\n\n"), "END"].join("\n");

/** A valid v3 PICK (A.10 required keys, no station, no settlement keys). */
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
    ["models_cm", "ICON-EU=45, IFS=38, GFS=30, GEM=unknown"],
    ["confidence", "medium - models agree on timing"],
  ];
}
/** A v3 MARKET_READING (station only, A.10). */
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

function expert(n: 1 | 2 | 3): Fields {
  const names = ["MeteoSwiss regional forecast", "SLF snow and avalanche bulletin", "Meteoblue"];
  return [
    [`expert_${n}_source`, names[n - 1]!],
    [`expert_${n}_url`, `https://example.org/forecast/${n}`],
    [`expert_${n}_issued_utc`, "2026-12-01T06:00Z"],
    [`expert_${n}_snow_cm`, "30-50 cm @ 2500 m"],
    [`expert_${n}_period_local`, "2026-12-04T00:00+01:00/2026-12-07T00:00+01:00"],
  ];
}
function nearby(n: 1 | 2 | 3): Fields {
  const names = [
    "Breuil-Cervinia snow report",
    "Valtournenche snow report",
    "ARPA VdA Plateau Rosa",
  ];
  return [
    [`nearby_${n}_source`, names[n - 1]!],
    [`nearby_${n}_url`, `https://example.org/report/${n}`],
    [`nearby_${n}_total_cm`, "45 cm @ 2050 m"],
    [`nearby_${n}_period_local`, "2026-11-28T07:00+01:00/2026-11-30T07:00+01:00"],
  ];
}
const SNOWFORECAST: [string, string] = ["snowforecast_cm", "42 cm @ 3000 m"];

/** The key's line, then assert an error exactly there naming the key. */
function errorOn(text: string, key: string, nth = 1): ParseResult {
  const r = parse(text);
  assertErrorAt(r, lineOf(text, `${key}: `, nth), key);
  return r;
}
/** An unknown-key error (key null) on the key's line, and the key name never echoed. */
function unknownOn(text: string, key: string): void {
  const r = parse(text);
  assertErrorAt(r, lineOf(text, `${key}: `), null);
  for (const e of r.errors) {
    assert.notEqual(e.key, key, `key ${key} echoed`);
    assert.ok(!e.message.includes(key), e.message);
  }
}
const setPick = (changes: Record<string, string | null>, base: Fields = pick3()) =>
  report3(edit(base, changes));
const setAfter = (changes: Record<string, string | null>, base: Fields = afterFields()) =>
  report3(edit(base, changes));

// ---------------------------------------------------------------------------------------------
describe("A.10b builders and full realistic examples", () => {
  it("builder sanity: the plain v3 PICK and AFTER_STORM are valid", () => {
    assertOk(parse(report3(pick3())));
    assertOk(parse(report3(afterFields())));
  });
  it("a full realistic PICK with 2 experts and snowforecast_cm is accepted, values returned as given", () => {
    const fields = [...pick3(), ...expert(1), ...expert(2), SNOWFORECAST];
    const r = parse(report3(fields));
    assertOk(r);
    const got = r.reports[0]!.blocks[0]!.fields;
    for (const [k, v] of [...expert(1), ...expert(2), SNOWFORECAST]) assert.equal(got[k], v, k);
  });
  it("an AFTER_STORM with 2 nearby totals is accepted", () => {
    const r = parse(report3([...afterFields(), ...nearby(1), ...nearby(2)]));
    assertOk(r);
    assert.equal(r.reports[0]!.blocks[0]!.fields["nearby_2_total_cm"], "45 cm @ 2050 m");
  });
  it("all three experts and all three nearby keys are accepted", () => {
    assertOk(parse(report3([...pick3(), ...expert(1), ...expert(2), ...expert(3), SNOWFORECAST])));
    assertOk(parse(report3([...afterFields(), ...nearby(1), ...nearby(2), ...nearby(3)])));
  });
  it("a submission with the full PICK and the full AFTER_STORM in one v3 report is accepted", () => {
    assertOk(
      parse(
        report3(
          [...pick3(), ...expert(1), ...expert(2), SNOWFORECAST],
          [...afterFields(), ...nearby(1), ...nearby(2)],
        ),
      ),
    );
  });
});

// ---------------------------------------------------------------------------------------------
describe("A.10b each key with valid values and with `unknown`", () => {
  const base1 = () => [...pick3(), ...expert(1)];
  for (const key of ["url", "issued_utc", "snow_cm", "period_local"]) {
    it(`expert_1_${key}: unknown (expert_1_source given) is accepted`, () => {
      assertOk(parse(setPick({ [`expert_1_${key}`]: "unknown" }, base1())));
    });
  }
  it("expert_1_source: unknown on its own is accepted", () => {
    assertOk(parse(setPick({ expert_1_source: "unknown" })));
  });
  it("snowforecast_cm: unknown is accepted", () => {
    assertOk(parse(setPick({ snowforecast_cm: "unknown" })));
  });
  for (const key of ["url", "total_cm", "period_local"]) {
    it(`nearby_1_${key}: unknown (nearby_1_source given) is accepted`, () => {
      assertOk(
        parse(setAfter({ [`nearby_1_${key}`]: "unknown" }, [...afterFields(), ...nearby(1)])),
      );
    });
  }
  it("nearby_1_source: unknown on its own is accepted", () => {
    assertOk(parse(setAfter({ nearby_1_source: "unknown" })));
  });
  it("each expert key alone with its source is accepted", () => {
    for (const [k, v] of expert(1).slice(1))
      assertOk(parse(report3([...pick3(), ["expert_1_source", "MeteoSwiss"], [k, v]])));
  });
});

// ---------------------------------------------------------------------------------------------
describe("A.10b `<lo>-<hi> cm @ <elev> m` and `<cm> cm @ <elev> m` syntax", () => {
  const snow = (v: string) => setPick({ expert_1_snow_cm: v }, [...pick3(), ...expert(1)]);
  for (const v of [
    "0-0 cm @ 0 m",
    "30-30 cm @ 2500 m",
    "0-9999 cm @ 9999 m",
    "9999-9999 cm @ 9999 m",
    "30-50 cm @ unknown m",
  ]) {
    it(`expert_1_snow_cm ${JSON.stringify(v)} is accepted`, () => {
      assertOk(parse(snow(v)));
    });
  }
  for (const v of [
    "50-30 cm @ 2500 m", // lo > hi
    "31-30 cm @ 2500 m",
    "30-10000 cm @ 2500 m", // 10000
    "10000-10000 cm @ 2500 m",
    "30-50 cm @ 10000 m",
    "30-50 cm @ 2500", // missing " m"
    "30-50 cm @ 2500m",
    "30-50 cm @ unknown",
    "30-50 cm",
    "30-50cm @ 2500 m",
    "30 - 50 cm @ 2500 m",
    "30-50 cm  @ 2500 m",
    "30.5-50 cm @ 2500 m",
    "-5-30 cm @ 2500 m",
    "30 cm @ 2500 m", // a single value
    "30-50 in @ 2500 m",
    "30-50 cm @ 2500 ft",
    "30-50 cm @ -10 m",
    "unknown-50 cm @ 2500 m",
  ]) {
    it(`expert_1_snow_cm ${JSON.stringify(v)} is refused on its line`, () => {
      errorOn(snow(v), "expert_1_snow_cm");
    });
  }
  const one = (key: "snowforecast_cm" | "nearby_1_total_cm", v: string) =>
    key === "snowforecast_cm"
      ? setPick({ snowforecast_cm: v })
      : setAfter({ nearby_1_total_cm: v }, [...afterFields(), ...nearby(1)]);
  for (const key of ["snowforecast_cm", "nearby_1_total_cm"] as const) {
    for (const v of ["0 cm @ 0 m", "9999 cm @ 9999 m", "42 cm @ unknown m"]) {
      it(`${key} ${JSON.stringify(v)} is accepted`, () => {
        assertOk(parse(one(key, v)));
      });
    }
    for (const v of [
      "10000 cm @ 3000 m",
      "42 cm @ 10000 m",
      "42 cm @ 3000", // missing " m"
      "42 cm",
      "42-50 cm @ 3000 m",
      "42.5 cm @ 3000 m",
      "42cm @ 3000 m",
      "-1 cm @ 3000 m",
      "42 in @ 3000 m",
    ]) {
      it(`${key} ${JSON.stringify(v)} is refused on its line`, () => {
        errorOn(one(key, v), key);
      });
    }
  }
});

// ---------------------------------------------------------------------------------------------
describe("A.10b expert_N_issued_utc: utc, not in the future (the run_time_utc clock)", () => {
  const at = (v: string) => setPick({ expert_1_issued_utc: v }, [...pick3(), ...expert(1)]);
  const minute = (ms: number) => new Date(ms).toISOString().slice(0, 16) + "Z";
  it("equal to the receipt time is accepted", () => {
    assertOk(parse(at(minute(NOW))));
  });
  it("days old is accepted (no age limit)", () => {
    assertOk(parse(at("2026-11-27T12:00Z")));
  });
  it("seconds are optional (accepted with :SS)", () => {
    assertOk(parse(at("2026-12-01T06:00:30Z")));
  });
  it("one minute in the future is refused", () => {
    errorOn(at(minute(NOW + MINUTE)), "expert_1_issued_utc");
  });
  it("one second in the future is refused", () => {
    errorOn(at("2026-12-01T08:00:01Z"), "expert_1_issued_utc");
  });
  for (const v of [
    "2026-12-01 06:00Z",
    "2026-12-01T06:00",
    "2026-12-01T06:00+00:00",
    "2026-13-01T06:00Z",
  ]) {
    it(`malformed ${JSON.stringify(v)} is refused`, () => {
      errorOn(at(v), "expert_1_issued_utc");
    });
  }
});

// ---------------------------------------------------------------------------------------------
describe("A.10b *_period_local: span_local, end > start, no zone check", () => {
  const ex = (v: string) => setPick({ expert_1_period_local: v }, [...pick3(), ...expert(1)]);
  const nb = (v: string) =>
    setAfter({ nearby_1_period_local: v }, [...afterFields(), ...nearby(1)]);
  for (const [label, build, key] of [
    ["expert_1_period_local", ex, "expert_1_period_local"],
    ["nearby_1_period_local", nb, "nearby_1_period_local"],
  ] as const) {
    it(`${label}: end == start is refused`, () => {
      errorOn(build("2026-12-04T00:00+01:00/2026-12-04T00:00+01:00"), key);
    });
    it(`${label}: end < start is refused`, () => {
      errorOn(build("2026-12-07T00:00+01:00/2026-12-04T00:00+01:00"), key);
    });
    it(`${label}: the same instant written in two offsets (end == start) is refused`, () => {
      errorOn(build("2026-12-04T01:00+01:00/2026-12-04T00:00Z"), key);
    });
    it(`${label}: an offset other than the resort's is accepted (no zone check)`, () => {
      assertOk(parse(build("2026-12-04T00:00-05:00/2026-12-07T00:00-05:00")));
    });
    it(`${label}: one minute long is accepted`, () => {
      assertOk(parse(build("2026-12-04T00:00+01:00/2026-12-04T00:01+01:00")));
    });
    for (const v of [
      "2026-12-04T00:00Z/2026-12-07T00:00Z".replace("Z/", "/"),
      "2026-12-04/2026-12-07",
      "2026-12-04T00:00+01:00",
    ]) {
      it(`${label}: malformed ${JSON.stringify(v)} is refused`, () => {
        errorOn(build(v), key);
      });
    }
  }
});

// ---------------------------------------------------------------------------------------------
describe("A.10b url and free-text rules", () => {
  const urlCases: [string, boolean][] = [
    ["https://example.org/forecast", true],
    [`https://e.org/${"a".repeat(300 - 14)}`, true],
    [`https://e.org/${"a".repeat(301 - 14)}`, false],
    ["http://example.org/forecast", false],
    ["example.org/forecast", false],
    ["https://example.org/a b", false],
    ["ftp://example.org/x", false],
  ];
  for (const [v, ok] of urlCases) {
    it(`expert_1_url ${JSON.stringify(v.length > 60 ? `${v.slice(0, 20)}…(${v.length})` : v)} → ${ok ? "accepted" : "refused"}`, () => {
      const text = setPick({ expert_1_url: v }, [...pick3(), ...expert(1)]);
      if (ok) assertOk(parse(text));
      else errorOn(text, "expert_1_url");
    });
    it(`nearby_1_url ${JSON.stringify(v.length > 60 ? `${v.slice(0, 20)}…(${v.length})` : v)} → ${ok ? "accepted" : "refused"}`, () => {
      const text = setAfter({ nearby_1_url: v }, [...afterFields(), ...nearby(1)]);
      if (ok) assertOk(parse(text));
      else errorOn(text, "nearby_1_url");
    });
  }
  for (const key of ["expert_1_source", "nearby_1_source"] as const) {
    const build = (v: string) =>
      key === "expert_1_source"
        ? setPick({ expert_1_source: v }, [...pick3(), ...expert(1)])
        : setAfter({ nearby_1_source: v }, [...afterFields(), ...nearby(1)]);
    it(`${key}: 64 characters are accepted`, () => {
      assertOk(parse(build("s".repeat(64))));
    });
    it(`${key}: 65 characters are refused`, () => {
      errorOn(build("s".repeat(65)), key);
    });
    it(`${key}: U+200B is refused`, () => {
      errorOn(build("Meteo​Swiss"), key);
    });
    it(`${key}: a TAB is refused`, () => {
      errorOn(build("Meteo\tSwiss"), key);
    });
    it(`${key}: U+202E is refused`, () => {
      errorOn(build("Meteo‮Swiss"), key);
    });
    it(`${key}: non-ASCII text is accepted`, () => {
      assertOk(parse(build("Météo-France — Bulletin neige")));
    });
  }
});

// ---------------------------------------------------------------------------------------------
describe("A.10b chaining (as for stations; errors on the dependent key's line)", () => {
  for (const [kind, one, base, set] of [
    ["expert", expert, pick3, setPick],
    ["nearby", nearby, afterFields, setAfter],
  ] as const) {
    const src = `${kind}_1_source`;
    it(`${kind}_2 without ${kind}_1 is refused on ${kind}_2_source`, () => {
      const text = report3([...base(), ...one(2)]);
      errorOn(text, `${kind}_2_source`);
    });
    it(`${kind}_3 with ${kind}_1 but without ${kind}_2 is refused on ${kind}_3_source`, () => {
      const text = report3([...base(), ...one(1), ...one(3)]);
      errorOn(text, `${kind}_3_source`);
    });
    it(`${kind}_1_url without ${src} is refused on ${kind}_1_url`, () => {
      const text = report3([...base(), [`${kind}_1_url`, "https://example.org/x"]]);
      errorOn(text, `${kind}_1_url`);
    });
    it(`${src}: unknown with ${kind}_1_url is refused on ${kind}_1_url`, () => {
      const text = set({ [src]: "unknown" }, [...base(), ...one(1)]);
      errorOn(text, `${kind}_1_url`);
    });
    it(`${src}: unknown with every other ${kind}_1 key: each one is refused`, () => {
      const text = set({ [src]: "unknown" }, [...base(), ...one(1)]);
      const r = parse(text);
      assertRejected(r);
      for (const [k] of one(1).slice(1))
        assert.ok(
          r.errors.some((e) => e.key === k && e.line === lineOf(text, `${k}: `)),
          `no error on ${k}: ${JSON.stringify(r.errors)}`,
        );
    });
    it(`${src}: unknown with ${kind}_1_url: unknown is still refused (any ${kind}_1_* needs a source)`, () => {
      const text = report3([...base(), [src, "unknown"], [`${kind}_1_url`, "unknown"]]);
      errorOn(text, `${kind}_1_url`);
    });
    it(`a ${kind}_2 key in another block does not satisfy ${kind}_2's need of ${kind}_1`, () => {
      const text = report3([...base(), ...one(1)], [...base(), ...one(2)]);
      const r = parse(text);
      assertErrorAt(r, lineOf(text, `${kind}_2_source: `), `${kind}_2_source`);
    });
  }
});

// ---------------------------------------------------------------------------------------------
describe("A.10b block placement: expert/snowforecast only in PICK, nearby only in AFTER_STORM", () => {
  const readingV3 = reading3;
  for (const [label, block, key, value] of [
    ["expert_1_source in AFTER_STORM", afterFields, "expert_1_source", "MeteoSwiss"],
    ["expert_1_source in MARKET_READING", readingV3, "expert_1_source", "MeteoSwiss"],
    ["snowforecast_cm in AFTER_STORM", afterFields, "snowforecast_cm", "42 cm @ 3000 m"],
    ["snowforecast_cm in MARKET_READING", readingV3, "snowforecast_cm", "42 cm @ 3000 m"],
    ["nearby_1_source in PICK", pick3, "nearby_1_source", "Breuil-Cervinia"],
    ["nearby_1_total_cm in PICK", pick3, "nearby_1_total_cm", "45 cm @ 2050 m"],
    ["nearby_1_source in MARKET_READING", readingV3, "nearby_1_source", "Breuil-Cervinia"],
  ] as const) {
    // Ruling 2026-12-01: in a v3 block of the wrong type these are known v3 keys, so the placement
    // error may name the key (as for station keys); R9 (never echo) applies to v2 reports only.
    it(`${label} → an error on that line (key named or null)`, () => {
      const text = report3([...block(), [key, value]]);
      const r = parse(text);
      assertRejected(r);
      const line = lineOf(text, `${key}: `);
      assert.ok(
        r.errors.some((e) => e.line === line && (e.key === null || e.key === key)),
        JSON.stringify(r.errors),
      );
    });
  }
});

// ---------------------------------------------------------------------------------------------
describe("A.10b in v2 reports: unknown keys, never echoed (R9)", () => {
  const PRICING = [
    "expert_1_source",
    "expert_1_snow_cm",
    "snowforecast_cm",
    "nearby_1_source",
    "nearby_1_total_cm",
  ];
  for (const [key, value, block] of [
    ["expert_1_source", "MeteoSwiss", pickFields],
    ["expert_1_snow_cm", "30-50 cm @ 2500 m", pickFields],
    ["snowforecast_cm", "42 cm @ 3000 m", pickFields],
    ["nearby_1_source", "Breuil-Cervinia", afterFields],
    ["nearby_1_total_cm", "45 cm @ 2050 m", afterFields],
  ] as const) {
    it(`v2: well-formed ${key} → unknown-key error, key null, not echoed`, () => {
      unknownOn(report2([...block(), [key, value]]), key);
    });
  }
  for (const bad of [
    "expert_1_source:MeteoSwiss",
    "snowforecast_cm:",
    "nearby_1_total_cm:45 cm @ 2050 m",
    "expert_1_snow_cm 30-50 cm @ 2500 m",
  ]) {
    it(`v2: malformed line ${JSON.stringify(bad)} → error with key null, no pricing key name in any error`, () => {
      const text = [V2, blockText(pickFields()), bad, "END"].join("\n");
      const r = parse(text);
      const line = text.split("\n").indexOf(bad) + 1;
      assertErrorAt(r, line, null);
      for (const e of r.errors) {
        assert.ok(e.key === null || !PRICING.includes(e.key), `key ${String(e.key)} echoed`);
        for (const k of PRICING) assert.ok(!e.message.includes(k), e.message);
        assert.ok(!e.message.includes("MeteoSwiss"), e.message);
      }
    });
  }
  it("v2 MARKET_READING with an expert key: unknown, not echoed", () => {
    unknownOn(report2([...readingFields(), ["expert_1_source", "MeteoSwiss"]]), "expert_1_source");
  });
});
