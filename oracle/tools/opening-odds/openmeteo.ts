// Open-Meteo URLs, response validation and window totals (docs/pricing.md §11.4.2, §11.6). Pure:
// bodies in, numbers out. Forecasts are display and opening-price inputs only; they never settle.
import { Refused } from "./args.ts";
import { r1, r2 } from "./maths.ts";

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

export const DET_MODELS = [
  "ecmwf_ifs025",
  "gfs_seamless",
  "icon_seamless",
  "gem_seamless",
] as const;
export const ENS_MODELS = ["ecmwf_ifs025", "gfs025", "icon_seamless", "gem_global"] as const;

export const DET_HOST = "api.open-meteo.com";
export const ENS_HOST = "ensemble-api.open-meteo.com";
const HOUR_MS = 3_600_000;

/** Every whole UTC hour t with ws < t <= we, in ms (an hourly value at t covers (t − 1 h, t]). */
export function windowHours(wsSec: number, weSec: number): number[] {
  const out: number[] = [];
  for (let t = (Math.floor(wsSec / 3600) + 1) * HOUR_MS; t <= weSec * 1000; t += HOUR_MS)
    out.push(t);
  return out;
}

const dateOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
const minuteOf = (ms: number): string => new Date(ms).toISOString().slice(0, 16);

/** `start_date` and `end_date` of the requests: the UTC dates of ws and we. */
export function requestDates(wsSec: number, weSec: number): { start: string; end: string } {
  return { start: dateOf(wsSec * 1000), end: dateOf(weSec * 1000) };
}

interface Place {
  lat: number;
  lon: number;
  elevation: number;
}

export function detUrl(p: Place, start: string, end: string): string {
  return (
    `https://${DET_HOST}/v1/forecast?latitude=${p.lat.toString()}&longitude=${p.lon.toString()}` +
    `&elevation=${p.elevation.toString()}&hourly=snowfall,precipitation,temperature_2m` +
    `&models=${DET_MODELS.join(",")}&timezone=GMT&start_date=${start}&end_date=${end}`
  );
}

export function ensUrl(p: Place, model: string, start: string, end: string): string {
  return (
    `https://${ENS_HOST}/v1/ensemble?latitude=${p.lat.toString()}&longitude=${p.lon.toString()}` +
    `&elevation=${p.elevation.toString()}&hourly=snowfall&models=${model}` +
    `&timezone=GMT&start_date=${start}&end_date=${end}`
  );
}

const CONTROL = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

/** The `reason` of an Open-Meteo error body, control characters removed, at most 200 characters. */
export function errorReason(body: unknown): string | null {
  if (!isObj(body) || body["error"] !== true) return null;
  const reason = body["reason"];
  const text = typeof reason === "string" ? reason : "no reason given";
  return Array.from(text.replace(CONTROL, "")).slice(0, 200).join("");
}

/** Best-effort reason from the text of a failed (non-200) response; null when there is none. */
export function failureReason(text: string): string | null {
  try {
    return errorReason(JSON.parse(text) as unknown);
  } catch {
    return null;
  }
}

interface Parsed {
  hourly: Obj;
  units: Obj;
  length: number;
  /** index in the hourly arrays of each window hour, ascending */
  at: number[];
}

function parseCommon(
  text: string,
  name: string,
  hours: readonly number[],
  elevation: number,
): Parsed {
  const bad = (what: string): never => {
    throw new Refused(`malformed ${name} response: ${what}`);
  };
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return bad("not JSON");
  }
  if (!isObj(body)) return bad("not a JSON object");
  const reason = errorReason(body);
  if (reason !== null) throw new Refused(`Open-Meteo error: ${reason}`);
  if (body["utc_offset_seconds"] !== 0) bad("utc_offset_seconds is not 0");
  const el = body["elevation"];
  if (typeof el !== "number" || !Number.isFinite(el) || Math.abs(el - elevation) > 1)
    bad("elevation differs from the request by more than 1 m");
  const hourly = body["hourly"];
  const units = body["hourly_units"];
  if (!isObj(hourly)) return bad("hourly is not an object");
  if (!isObj(units)) return bad("hourly_units is not an object");
  const time = hourly["time"];
  if (!Array.isArray(time) || time.length === 0) return bad("hourly.time is not an array");
  const index = new Map<string, number>();
  let prev = Number.NaN;
  for (const [i, t] of (time as unknown[]).entries()) {
    if (typeof t !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(t))
      return bad("hourly.time has a bad entry");
    const ms = Date.parse(`${t}:00Z`);
    if (Number.isNaN(ms)) return bad("hourly.time has a bad entry");
    if (i > 0 && ms - prev !== HOUR_MS) return bad("hourly.time is not strictly hourly");
    prev = ms;
    index.set(t, i);
  }
  const at: number[] = [];
  for (const h of hours) {
    const i = index.get(minuteOf(h));
    if (i === undefined) return bad("hourly.time does not cover the window");
    at.push(i);
  }
  return { hourly, units, length: time.length, at };
}

function series(p: Parsed, key: string, unit: string, name: string): (number | null)[] {
  const bad = (what: string): never => {
    throw new Refused(`malformed ${name} response: ${what}`);
  };
  const arr = p.hourly[key];
  if (!Array.isArray(arr)) return bad(`hourly.${key} is missing`);
  if (arr.length !== p.length) bad(`hourly.${key} has the wrong length`);
  if (p.units[key] !== unit) bad(`hourly_units.${key} is not ${unit}`);
  for (const x of arr as unknown[])
    if (x !== null && (typeof x !== "number" || !Number.isFinite(x)))
      bad(`hourly.${key} has a value that is not a number or null`);
  return arr as (number | null)[];
}

// A7: plausibility bounds. Anything outside is a broken or hostile response, not weather.
const MAX_SNOW_CM = 30;
const MIN_ENS_SNOW_CM = -0.1; // real ensembles carry tiny negative snowfall, summed as given
const MAX_PRECIP_MM = 100;
const MIN_TEMP_C = -60;
const MAX_TEMP_C = 50;
const MAX_TOTAL_MM = 20_000;
const MAX_MEMBERS = 80;
const implausible = (model: string): Refused => new Refused(`forecast implausible: ${model}`);

export interface DetModelOut {
  model: string;
  snow_mm: number;
  precip_mm: number;
  t_wet_c: number | null;
}

/** The deterministic response -> per-model totals over the window hours (§11.4.2). */
export function parseDeterministic(
  text: string,
  hours: readonly number[],
  elevation: number,
): DetModelOut[] {
  const name = "deterministic";
  const p = parseCommon(text, name, hours, elevation);
  return DET_MODELS.map((m) => {
    const snow = series(p, `snowfall_${m}`, "cm", name);
    const precip = series(p, `precipitation_${m}`, "mm", name);
    const temp = series(p, `temperature_2m_${m}`, "°C", name);
    let sn = 0;
    let pr = 0;
    let pt = 0;
    let pw = 0;
    for (const i of p.at) {
      const s = snow[i] ?? null;
      const q = precip[i] ?? null;
      const t = temp[i] ?? null;
      if (s === null || q === null || t === null) throw new Refused(`forecast incomplete: ${m}`);
      if (
        s < 0 ||
        s > MAX_SNOW_CM ||
        q < 0 ||
        q > MAX_PRECIP_MM ||
        t < MIN_TEMP_C ||
        t > MAX_TEMP_C
      )
        throw implausible(m);
      sn += s;
      pr += q;
      if (q > 0) {
        pt += q * t;
        pw += q;
      }
    }
    const out = {
      model: m,
      snow_mm: r1(10 * sn),
      precip_mm: r1(pr),
      t_wet_c: pw > 0 ? r2(pt / pw) : null,
    };
    if (out.snow_mm >= MAX_TOTAL_MM || out.precip_mm >= MAX_TOTAL_MM) throw implausible(m);
    return out;
  });
}

export interface EnsModelOut {
  model: string;
  members_mm: number[];
  dropped: number;
}

/** One ensemble response -> member totals over the window hours; incomplete members are dropped. */
export function parseEnsemble(
  text: string,
  model: string,
  hours: readonly number[],
  elevation: number,
): EnsModelOut {
  const name = `ensemble ${model}`;
  const p = parseCommon(text, name, hours, elevation);
  const keys = Object.keys(p.hourly).filter((k) => /^snowfall(_member\d{2})?$/.test(k));
  if (keys.length === 0) throw new Refused(`malformed ${name} response: no snowfall members`);
  if (keys.length > MAX_MEMBERS) throw implausible(model);
  const members: number[] = [];
  let dropped = 0;
  for (const k of keys) {
    const s = series(p, k, "cm", name);
    let sum = 0;
    let complete = true;
    for (const i of p.at) {
      const v = s[i] ?? null;
      if (v === null) complete = false;
      else if (v < MIN_ENS_SNOW_CM || v > MAX_SNOW_CM) throw implausible(model);
      else sum += v; // real ensembles carry tiny negative snowfall (-0.02 cm): summed as is
    }
    if (10 * sum >= MAX_TOTAL_MM) throw implausible(model);
    if (complete) members.push(r1(10 * sum));
    else dropped += 1;
  }
  if (members.length < 10)
    throw new Refused(`ensemble ${model}: only ${members.length.toString()} complete members`);
  return { model, members_mm: members, dropped };
}
