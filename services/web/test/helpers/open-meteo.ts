// Constructed Open-Meteo responses in the documented default format (hourly, timezone=GMT,
// ISO8601 "YYYY-MM-DDTHH:MM" times). Deterministic API with several models: one key per model,
// `snowfall_<model_id>`, `freezing_level_height_<model_id>`. Ensemble API with one model: `snowfall`
// (control) and `snowfall_member01..50` (no model suffix when one model is requested).
// Snowfall is in cm per hour, freezing level in m.
// NOTE: constructed, not recorded (no network in unit tests); re-check against a real recording.

export const DAY0 = Date.UTC(2026, 11, 1) / 1000; // 2026-12-01T00:00Z
export const HOURS = 72; // 2026-12-01 .. 2026-12-03
export const WINDOW_START = DAY0 + 86_400; // 2026-12-02T00:00Z
export const WINDOW_END = WINDOW_START + 86_400; // 2026-12-03T00:00Z

export function isoHour(unix: number): string {
  return new Date(unix * 1000).toISOString().slice(0, 16);
}
export const TIMES = Array.from({ length: HOURS }, (_, h) => isoHour(DAY0 + h * 3600));
const inWindow = (h: number) => DAY0 + h * 3600 >= WINDOW_START && DAY0 + h * 3600 < WINDOW_END;

export const MODEL_IDS = ["ecmwf_ifs025", "gfs_seamless", "icon_seamless", "gem_seamless"] as const;

/** `rate(model, hourIndex)` gives the hourly snowfall in cm (null = missing). */
export function deterministic(
  rate: (model: string, h: number, inWindow: boolean) => number | null,
  freezing: Record<string, number> = {
    ecmwf_ifs025: 1000,
    gfs_seamless: 1150,
    icon_seamless: 1160,
    gem_seamless: 1300,
  },
): unknown {
  const hourly: Record<string, unknown[]> = { time: TIMES };
  for (const m of MODEL_IDS) {
    hourly[`snowfall_${m}`] = TIMES.map((_, h) => rate(m, h, inWindow(h)));
    hourly[`freezing_level_height_${m}`] = TIMES.map(() => freezing[m] ?? null);
  }
  return {
    latitude: 40.588,
    longitude: -111.638,
    elevation: 3200,
    timezone: "GMT",
    hourly_units: { time: "iso8601", snowfall: "cm", freezing_level_height: "m" },
    hourly,
  };
}

/** Window rates ECMWF 1, GFS 0.5, ICON 2, GEM 1.5 cm/h (totals 24, 12, 48, 36); 10 cm/h outside. */
export function fourModels(missingGemHour = false): unknown {
  const r: Record<string, number> = {
    ecmwf_ifs025: 1,
    gfs_seamless: 0.5,
    icon_seamless: 2,
    gem_seamless: 1.5,
  };
  return deterministic((m, h, w) => {
    if (!w) return 10;
    if (missingGemHour && m === "gem_seamless" && DAY0 + h * 3600 === WINDOW_START + 5 * 3600)
      return null;
    return r[m]!;
  });
}

/**
 * Ensemble: member k (k = 0 control .. 50) has k cm in the first window hour and 0 in the rest of the
 * window (99 cm/h outside), so member totals are 0..50. `incomplete` members get one null hour.
 */
export function ensemble(incomplete = 0): unknown {
  const hourly: Record<string, unknown[]> = { time: TIMES };
  for (let k = 0; k <= 50; k++) {
    const key = k === 0 ? "snowfall" : `snowfall_member${String(k).padStart(2, "0")}`;
    hourly[key] = TIMES.map((_, h) => {
      if (!inWindow(h)) return 99;
      if (k >= 51 - incomplete && DAY0 + h * 3600 === WINDOW_START + 3 * 3600) return null;
      return DAY0 + h * 3600 === WINDOW_START ? k : 0;
    });
  }
  return {
    latitude: 40.588,
    longitude: -111.638,
    timezone: "GMT",
    hourly_units: { snowfall: "cm" },
    hourly,
  };
}
