// docs/webapp.md §3.5 (W10): Open-Meteo forecasts, display only. Pure summary + URL builders here;
// fetching and storage live in forecast-store.ts.

export const MODELS = ["ECMWF", "GFS", "ICON", "GEM"] as const;
export const OPEN_METEO_MODEL_IDS = {
  ECMWF: "ecmwf_ifs025",
  GFS: "gfs_seamless",
  ICON: "icon_seamless",
  GEM: "gem_seamless",
} as const;

const HOUR = 3600;
const STEP = 3 * HOUR;
const MIN_ENSEMBLE_MEMBERS = 40;

const utcDate = (s: number): string => new Date(s * 1000).toISOString().slice(0, 10);

export function forecastUrls(
  point: { lat: number; lon: number; elevation_m: number | null },
  windowStart: number,
  windowEnd: number,
): { deterministic: string; ensemble: string } {
  const common = (u: URL): void => {
    u.searchParams.set("latitude", String(point.lat));
    u.searchParams.set("longitude", String(point.lon));
    if (point.elevation_m !== null) u.searchParams.set("elevation", String(point.elevation_m));
    u.searchParams.set("timezone", "GMT");
    u.searchParams.set("start_date", utcDate(windowStart));
    // one extra day so the last day's night part (18–06) is covered
    u.searchParams.set("end_date", utcDate(windowEnd));
  };
  const d = new URL("https://api.open-meteo.com/v1/forecast");
  d.searchParams.set("hourly", "snowfall,freezing_level_height");
  d.searchParams.set("models", Object.values(OPEN_METEO_MODEL_IDS).join(","));
  common(d);
  const e = new URL("https://ensemble-api.open-meteo.com/v1/ensemble");
  e.searchParams.set("hourly", "snowfall");
  e.searchParams.set("models", OPEN_METEO_MODEL_IDS.ECMWF);
  common(e);
  return { deterministic: d.href, ensemble: e.href };
}

export interface ForecastSummary {
  models: { model: string; total_cm: number | null; cumulative_cm: number[] }[];
  ensemble: {
    totals_cm: number[];
    p10_cm: number;
    p50_cm: number;
    p90_cm: number;
    clear_count: number;
    cumulative_cm: number[][];
  } | null;
  blend_cm: number | null;
  moved_24h_cm: number | null;
  day_parts: {
    date: string;
    morning_cm: number;
    afternoon_cm: number;
    night_cm: number;
    freezing_level_m: number | null;
  }[];
  steps: number[];
}

type Series = Map<number, number>; // unix hour → value (valid, finite, ≥ 0)

/** Reads `hourly.time` + `hourly[key]` into a map; malformed entries are skipped (= missing). */
function series(json: unknown, key: string): Series {
  const out: Series = new Map();
  if (typeof json !== "object" || json === null) return out;
  const hourly = (json as { hourly?: unknown }).hourly;
  if (typeof hourly !== "object" || hourly === null) return out;
  const times = (hourly as Record<string, unknown>).time;
  const vals = Object.hasOwn(hourly, key) ? (hourly as Record<string, unknown>)[key] : undefined;
  if (!Array.isArray(times) || !Array.isArray(vals)) return out;
  for (let i = 0; i < times.length && i < vals.length; i++) {
    const t: unknown = times[i];
    const v: unknown = vals[i];
    if (typeof t !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(t)) continue;
    if (typeof v !== "number" || !Number.isFinite(v) || v < 0) continue;
    const ms = Date.parse(`${t}:00Z`);
    if (Number.isFinite(ms)) out.set(ms / 1000, v);
  }
  return out;
}

function windowHours(start: number, end: number): number[] {
  const out: number[] = [];
  for (let t = Math.ceil(start / HOUR) * HOUR; t < end; t += HOUR) out.push(t);
  return out;
}

function stepsOf(start: number, end: number): number[] {
  const out: number[] = [];
  for (let t = start + STEP; t < end; t += STEP) out.push(t);
  if (end > start) out.push(end);
  return out;
}

/** Window total and 3-hourly cumulative series; null when any window hour is missing. */
function totals(s: Series, hours: number[], steps: number[]) {
  let sum = 0;
  const cum: number[] = [];
  let si = 0;
  for (const h of hours) {
    const v = s.get(h);
    if (v === undefined) return { total: null, cumulative: [] as number[] };
    while (si < steps.length && h >= (steps[si] as number)) {
      cum.push(Math.round(sum));
      si++;
    }
    sum += v;
  }
  while (si < steps.length) {
    cum.push(Math.round(sum));
    si++;
  }
  if (hours.length === 0) return { total: null, cumulative: [] as number[] };
  return { total: Math.round(sum), cumulative: cum };
}

/** Median; for an even count the mean of the middle two, rounded half up. */
function median(xs: number[]): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1
    ? (s[mid] as number)
    : ((s[mid - 1] as number) + (s[mid] as number)) / 2;
}

function nearestRank(sorted: number[], p: number): number {
  const rank = Math.max(1, Math.ceil((p / 100) * sorted.length));
  return sorted[rank - 1] as number;
}

function localParts(tz: string): (t: number) => { date: string; hour: number } {
  let fmt: Intl.DateTimeFormat;
  try {
    fmt = new Intl.DateTimeFormat("en-CA", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      hourCycle: "h23",
    });
  } catch {
    fmt = new Intl.DateTimeFormat("en-CA", {
      timeZone: "UTC",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      hourCycle: "h23",
    });
  }
  return (t) => {
    const p = Object.fromEntries(
      fmt.formatToParts(new Date(t * 1000)).map((x) => [x.type, x.value]),
    );
    return { date: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour) };
  };
}

function prevDate(date: string): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
}

/** Pure summary of the two Open-Meteo responses; never throws on malformed input. */
export function summarizeForecast(
  det: unknown,
  ens: unknown,
  a: {
    windowStart: number;
    windowEnd: number;
    thresholdMm: number;
    tz: string;
    nowS: number;
    previousBlendCm: number | null;
  },
): ForecastSummary {
  const hours = windowHours(a.windowStart, a.windowEnd);
  const steps = stepsOf(a.windowStart, a.windowEnd);

  const snow = MODELS.map((m) => series(det, `snowfall_${OPEN_METEO_MODEL_IDS[m]}`));
  const freezing = MODELS.map((m) =>
    series(det, `freezing_level_height_${OPEN_METEO_MODEL_IDS[m]}`),
  );
  const models = MODELS.map((model, i) => {
    const t = totals(snow[i] as Series, hours, steps);
    return { model, total_cm: t.total, cumulative_cm: t.cumulative };
  });

  const present = models.map((m) => m.total_cm).filter((x): x is number => x !== null);
  const med = present.length >= 2 ? median(present) : null;
  const blend_cm = med === null ? null : Math.floor(med + 0.5);

  // ensemble: control "snowfall" plus "snowfall_memberNN"
  let ensemble: ForecastSummary["ensemble"] = null;
  const memberTotals: number[] = [];
  const memberCum: number[][] = [];
  for (let k = 0; k <= 50; k++) {
    const key = k === 0 ? "snowfall" : `snowfall_member${String(k).padStart(2, "0")}`;
    const t = totals(series(ens, key), hours, steps);
    if (t.total !== null) {
      memberTotals.push(t.total);
      memberCum.push(t.cumulative);
    }
  }
  if (memberTotals.length >= MIN_ENSEMBLE_MEMBERS) {
    const sorted = [...memberTotals].sort((x, y) => x - y);
    ensemble = {
      totals_cm: memberTotals,
      p10_cm: nearestRank(sorted, 10),
      p50_cm: nearestRank(sorted, 50),
      p90_cm: nearestRank(sorted, 90),
      clear_count: memberTotals.filter((t) => t * 10 >= a.thresholdMm).length,
      cumulative_cm: memberCum,
    };
  }

  let moved_24h_cm: number | null = null;
  if (blend_cm !== null && a.previousBlendCm !== null) {
    const d = blend_cm - a.previousBlendCm;
    moved_24h_cm = Math.abs(d) < 1 ? null : d;
  }

  // day parts per local day: morning 06–12, afternoon 12–18, night 18–06 (next day)
  const local = localParts(a.tz);
  const today = local(a.nowS).date;
  const wanted = new Set(hours.map((h) => local(h).date).filter((d) => d >= today));
  const parts = new Map<string, { m: number; a: number; n: number; fl: number | null }>();
  for (const d of wanted) parts.set(d, { m: 0, a: 0, n: 0, fl: null });
  const allHours = new Set<number>();
  for (const s of [...snow, ...freezing]) for (const h of s.keys()) allHours.add(h);
  for (const h of [...allHours].sort((x, y) => x - y)) {
    const { date, hour } = local(h);
    const sv = median(snow.map((s) => s.get(h)).filter((x): x is number => x !== undefined));
    const fv = median(freezing.map((s) => s.get(h)).filter((x): x is number => x !== undefined));
    const partDate = hour < 6 ? prevDate(date) : date;
    const p = parts.get(partDate);
    if (p && sv !== null) {
      if (hour >= 6 && hour < 12) p.m += sv;
      else if (hour >= 12 && hour < 18) p.a += sv;
      else p.n += sv;
    }
    const own = parts.get(date);
    if (own && fv !== null) own.fl = own.fl === null ? fv : Math.max(own.fl, fv);
  }
  const day_parts = [...parts.entries()]
    .sort(([x], [y]) => (x < y ? -1 : 1))
    .map(([date, p]) => ({
      date,
      morning_cm: Math.round(p.m),
      afternoon_cm: Math.round(p.a),
      night_cm: Math.round(p.n),
      freezing_level_m: p.fl === null ? null : Math.round(p.fl / 50) * 50,
    }));

  return { models, ensemble, blend_cm, moved_24h_cm, day_parts, steps };
}

/** Blend of the newest stored snapshot that is 20–30 h old. */
export function previousBlend(
  snapshots: { fetchedAt: number; blendCm: number | null }[],
  nowS: number,
): number | null {
  let best: { fetchedAt: number; blendCm: number | null } | null = null;
  for (const s of snapshots) {
    const age = nowS - s.fetchedAt;
    if (age < 20 * HOUR || age > 30 * HOUR) continue;
    if (!best || s.fetchedAt > best.fetchedAt) best = s;
  }
  return best?.blendCm ?? null;
}

export function forecastStatus(
  lastFetchedAt: number | null,
  nowS: number,
  refreshS: number,
  hasPoint: boolean,
): "ok" | "stale" | "unavailable" | "not_applicable" {
  if (!hasPoint) return "not_applicable";
  if (lastFetchedAt === null) return "unavailable";
  return nowS - lastFetchedAt > 3 * refreshS ? "stale" : "ok";
}
