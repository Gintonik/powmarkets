// docs/webapp.md §3.5 (W10): Open-Meteo URLs, the pure summary (window totals, nearest-rank
// percentiles, clear_count at the exact threshold, median of 4 and of 3 models, missing hour → null,
// day parts), moved_24h_cm and its 20–30 h snapshot, and the ok/stale/unavailable/not_applicable state.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  MODELS,
  OPEN_METEO_MODEL_IDS,
  forecastStatus,
  forecastUrls,
  previousBlend,
  summarizeForecast,
} from "../../src/forecast.ts";
import {
  WINDOW_END,
  WINDOW_START,
  deterministic,
  ensemble,
  fourModels,
} from "../helpers/open-meteo.ts";

const args = (over: Partial<Parameters<typeof summarizeForecast>[2]> = {}) => ({
  windowStart: WINDOW_START,
  windowEnd: WINDOW_END,
  thresholdMm: 300,
  tz: "UTC",
  nowS: WINDOW_START,
  previousBlendCm: null,
  ...over,
});
const totalOf = (s: ReturnType<typeof summarizeForecast>, model: string) =>
  s.models.find((m) => m.model === model)?.total_cm;

describe("model constants", () => {
  it("display names and Open-Meteo ids", () => {
    assert.deepEqual([...MODELS], ["ECMWF", "GFS", "ICON", "GEM"]);
    assert.deepEqual(OPEN_METEO_MODEL_IDS, {
      ECMWF: "ecmwf_ifs025",
      GFS: "gfs_seamless",
      ICON: "icon_seamless",
      GEM: "gem_seamless",
    });
  });
});

describe("forecastUrls", () => {
  const u = forecastUrls(
    { lat: 40.588, lon: -111.638, elevation_m: 3200 },
    WINDOW_START,
    WINDOW_END,
  );
  it("deterministic: api.open-meteo.com/v1/forecast with the four models, hourly snowfall and freezing level", () => {
    const d = new URL(u.deterministic);
    assert.equal(d.protocol, "https:");
    assert.equal(d.host, "api.open-meteo.com");
    assert.equal(d.pathname, "/v1/forecast");
    assert.deepEqual(d.searchParams.get("hourly")!.split(",").sort(), [
      "freezing_level_height",
      "snowfall",
    ]);
    assert.deepEqual(d.searchParams.get("models")!.split(","), [
      "ecmwf_ifs025",
      "gfs_seamless",
      "icon_seamless",
      "gem_seamless",
    ]);
    assert.equal(Number(d.searchParams.get("latitude")), 40.588);
    assert.equal(Number(d.searchParams.get("longitude")), -111.638);
    assert.equal(Number(d.searchParams.get("elevation")), 3200);
    assert.equal(d.searchParams.get("timezone"), "GMT");
  });
  it("ensemble: ensemble-api.open-meteo.com/v1/ensemble, snowfall, ecmwf_ifs025", () => {
    const e = new URL(u.ensemble);
    assert.equal(e.protocol, "https:");
    assert.equal(e.host, "ensemble-api.open-meteo.com");
    assert.equal(e.pathname, "/v1/ensemble");
    assert.equal(e.searchParams.get("hourly"), "snowfall");
    assert.equal(e.searchParams.get("models"), "ecmwf_ifs025");
    assert.equal(e.searchParams.get("timezone"), "GMT");
    assert.equal(Number(e.searchParams.get("latitude")), 40.588);
  });
  it("start_date/end_date cover the window", () => {
    for (const s of [u.deterministic, u.ensemble]) {
      const p = new URL(s).searchParams;
      const start = p.get("start_date")!;
      const end = p.get("end_date")!;
      assert.match(start, /^\d{4}-\d{2}-\d{2}$/);
      assert.ok(start <= "2026-12-02", start);
      assert.ok(end >= "2026-12-02", end); // window_end is 2026-12-03T00:00Z, exclusive
    }
  });
});

describe("summarizeForecast: models", () => {
  it("window totals per model, outside hours ignored", () => {
    const s = summarizeForecast(fourModels(), ensemble(), args());
    assert.deepEqual(
      s.models.map((m) => m.model),
      ["ECMWF", "GFS", "ICON", "GEM"],
    );
    assert.equal(totalOf(s, "ECMWF"), 24);
    assert.equal(totalOf(s, "GFS"), 12);
    assert.equal(totalOf(s, "ICON"), 48);
    assert.equal(totalOf(s, "GEM"), 36);
  });
  it("blend = median of 4 (mean of the middle two) = 30", () => {
    assert.equal(summarizeForecast(fourModels(), ensemble(), args()).blend_cm, 30);
  });
  it("a model with one missing hour in the window → total_cm null; blend = median of 3", () => {
    const s = summarizeForecast(fourModels(true), ensemble(), args());
    assert.equal(totalOf(s, "GEM"), null);
    assert.equal(s.blend_cm, 24);
  });
  it("median of an even count rounds half up (24 and 25 → 25)", () => {
    // ECMWF 25 (one hour of 2), GFS 12, ICON 48, GEM 24
    const det = deterministic((m, h, w) => {
      if (!w) return 0;
      if (m === "ecmwf_ifs025") return h === 24 ? 2 : 1;
      return { gfs_seamless: 0.5, icon_seamless: 2, gem_seamless: 1 }[m]!;
    });
    const s = summarizeForecast(det, ensemble(), args());
    assert.equal(totalOf(s, "ECMWF"), 25);
    assert.equal(s.blend_cm, 25);
  });
  it("fewer than 2 models → blend null", () => {
    const det = deterministic((m, _h, w) => (m === "ecmwf_ifs025" ? 1 : w ? null : 1));
    const s = summarizeForecast(det, ensemble(), args());
    assert.equal(totalOf(s, "ECMWF"), 24);
    assert.equal(s.blend_cm, null);
  });
  it("cumulative series: one value per step, non-decreasing, ends at the total", () => {
    const s = summarizeForecast(fourModels(), ensemble(), args());
    assert.ok(s.steps.length > 0);
    for (const m of s.models) {
      assert.equal(m.cumulative_cm.length, s.steps.length, m.model);
      for (let i = 1; i < m.cumulative_cm.length; i++)
        assert.ok(m.cumulative_cm[i]! >= m.cumulative_cm[i - 1]!);
      assert.equal(m.cumulative_cm.at(-1), m.total_cm, m.model);
    }
    // 3-hourly steps
    for (let i = 1; i < s.steps.length; i++) assert.equal(s.steps[i]! - s.steps[i - 1]!, 3 * 3600);
  });
  it("money-free integers: every cm value is an integer", () => {
    const s = summarizeForecast(fourModels(), ensemble(), args());
    for (const m of s.models) if (m.total_cm !== null) assert.ok(Number.isInteger(m.total_cm));
    assert.ok(Number.isInteger(s.blend_cm));
  });
});

describe("summarizeForecast: ensemble", () => {
  it("51 member totals; p10/p50/p90 nearest-rank (5, 25, 45)", () => {
    const e = summarizeForecast(fourModels(), ensemble(), args()).ensemble!;
    assert.ok(e);
    assert.deepEqual(
      [...e.totals_cm].sort((a, b) => a - b),
      Array.from({ length: 51 }, (_, i) => i),
    );
    assert.equal(e.p10_cm, 5);
    assert.equal(e.p50_cm, 25);
    assert.equal(e.p90_cm, 45);
  });
  it("clear_count: members with total ≥ threshold_mm / 10, at the exact threshold", () => {
    assert.equal(
      summarizeForecast(fourModels(), ensemble(), args({ thresholdMm: 300 })).ensemble!.clear_count,
      21,
    );
    assert.equal(
      summarizeForecast(fourModels(), ensemble(), args({ thresholdMm: 305 })).ensemble!.clear_count,
      20,
    );
    assert.equal(
      summarizeForecast(fourModels(), ensemble(), args({ thresholdMm: 0 })).ensemble!.clear_count,
      51,
    );
    assert.equal(
      summarizeForecast(fourModels(), ensemble(), args({ thresholdMm: 510 })).ensemble!.clear_count,
      0,
    );
  });
  it("40 complete members → summary; 39 → null", () => {
    const e40 = summarizeForecast(fourModels(), ensemble(11), args()).ensemble;
    assert.ok(e40);
    assert.equal(e40.totals_cm.length, 40);
    assert.equal(summarizeForecast(fourModels(), ensemble(12), args()).ensemble, null);
  });
});

describe("summarizeForecast: moved_24h_cm", () => {
  it("blend now − previous blend", () => {
    assert.equal(
      summarizeForecast(fourModels(), ensemble(), args({ previousBlendCm: 48 })).moved_24h_cm,
      -18,
    );
    assert.equal(
      summarizeForecast(fourModels(), ensemble(), args({ previousBlendCm: 20 })).moved_24h_cm,
      10,
    );
  });
  it("null with no previous snapshot or |Δ| < 1", () => {
    assert.equal(summarizeForecast(fourModels(), ensemble(), args()).moved_24h_cm, null);
    assert.equal(
      summarizeForecast(fourModels(), ensemble(), args({ previousBlendCm: 30 })).moved_24h_cm,
      null,
    );
  });
});

describe("summarizeForecast: day parts", () => {
  const uniform = deterministic(() => 1);
  it("per local day not yet ended: morning 06–12 and afternoon 12–18 (median of models, cm)", () => {
    const s = summarizeForecast(uniform, ensemble(), args({ nowS: WINDOW_START }));
    const dates = s.day_parts.map((d) => d.date);
    assert.ok(!dates.includes("2026-12-01"), "a day that has ended is not listed");
    const d2 = s.day_parts.find((d) => d.date === "2026-12-02");
    assert.ok(d2, JSON.stringify(dates));
    assert.equal(d2.morning_cm, 6);
    assert.equal(d2.afternoon_cm, 6);
    for (let i = 1; i < dates.length; i++) assert.ok(dates[i]! > dates[i - 1]!);
  });
  it("freezing level = the day's max of the median, rounded to 50 m", () => {
    const s = summarizeForecast(uniform, ensemble(), args());
    const d2 = s.day_parts.find((d) => d.date === "2026-12-02")!;
    assert.equal(d2.freezing_level_m, 1150);
  });
  it("days are local to the source tz (Pacific/Auckland is UTC+13 in December)", () => {
    const s = summarizeForecast(
      uniform,
      ensemble(),
      args({ tz: "Pacific/Auckland", nowS: WINDOW_START }),
    );
    // 2026-12-02T00:00Z is 13:00 on 2026-12-02 in Auckland: 2026-12-01 has ended there.
    assert.ok(!s.day_parts.some((d) => d.date === "2026-12-01"));
    assert.ok(s.day_parts.some((d) => d.date === "2026-12-02"));
  });
});

describe("summarizeForecast never throws on malformed input", () => {
  for (const [name, det, ens] of [
    ["empty objects", {}, {}],
    ["nulls", null, null],
    ["strings", "garbage", "garbage"],
    [
      "hourly not arrays",
      { hourly: { time: 5, snowfall_ecmwf_ifs025: "x" } },
      { hourly: { snowfall: {} } },
    ],
    [
      "negative and NaN values",
      deterministic(() => Number.NaN),
      { hourly: { time: [], snowfall: [-1] } },
    ],
  ] as const) {
    it(name, () => {
      const s = summarizeForecast(det, ens, args());
      assert.equal(s.ensemble, null);
      assert.equal(s.blend_cm, null);
      for (const m of s.models) assert.equal(m.total_cm, null);
    });
  }
});

describe("previousBlend: newest snapshot 20–30 h old", () => {
  const now = 1_800_000_000;
  const h = 3600;
  it("picks the newest one inside the window", () => {
    const snaps = [
      { fetchedAt: now - 19 * h, blendCm: 1 },
      { fetchedAt: now - 21 * h, blendCm: 2 },
      { fetchedAt: now - 25 * h, blendCm: 3 },
      { fetchedAt: now - 31 * h, blendCm: 4 },
    ];
    assert.equal(previousBlend(snaps, now), 2);
    assert.equal(previousBlend([...snaps].reverse(), now), 2);
  });
  it("none inside → null", () => {
    assert.equal(
      previousBlend(
        [
          { fetchedAt: now - 19 * h, blendCm: 1 },
          { fetchedAt: now - 31 * h, blendCm: 4 },
        ],
        now,
      ),
      null,
    );
    assert.equal(previousBlend([], now), null);
  });
});

describe("forecastStatus", () => {
  const R = 3600;
  it("no point → not_applicable (even with a snapshot)", () => {
    assert.equal(forecastStatus(1000, 1000, R, false), "not_applicable");
    assert.equal(forecastStatus(null, 1000, R, false), "not_applicable");
  });
  it("no snapshot → unavailable", () => {
    assert.equal(forecastStatus(null, 1000, R, true), "unavailable");
  });
  it("ok up to 3 × refresh old; stale when older", () => {
    assert.equal(forecastStatus(0, 0, R, true), "ok");
    assert.equal(forecastStatus(0, 3 * R, R, true), "ok");
    assert.equal(forecastStatus(0, 3 * R + 1, R, true), "stale");
  });
});
