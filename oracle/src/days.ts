// Measuring days and window mapping (docs/oracle.md §3.4, §3.9 `day`).
// Pure: no value imports, no clock, environment or I/O. Local wall times come from Intl; the result
// does not depend on the process time zone.
//   label "end":   day D covers [D-1 at ends_at, D at ends_at) in day.tz
//   label "start": day D covers [D at ends_at, D+1 at ends_at) in day.tz
// A window maps onto days only when both ends are exact day boundaries. A window of more than
// MAX_DAYS days throws (callers treat it as unmappable).

export interface MeasuringDay {
  tz: string; // any zone Intl accepts, including "UTC"
  ends_at: string; // "HH:MM" local wall time in tz
  label: "end" | "start";
}

const MAX_DAYS = 400;
const MIN_SEC = -62135596800; // 0001-01-01T00:00:00Z
const MAX_SEC = 253402300799; // 9999-12-31T23:59:59Z

const formats = new Map<string, Intl.DateTimeFormat>();
function formatter(tz: string): Intl.DateTimeFormat {
  let f = formats.get(tz);
  if (f === undefined) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      calendar: "gregory",
      numberingSystem: "latn",
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
    });
    formats.set(tz, f);
  }
  return f;
}

/** Days since 1970-01-01 of a proleptic Gregorian date. */
export function daysFromCivil(y0: number, m: number, d: number): number {
  const y = m <= 2 ? y0 - 1 : y0;
  const era = Math.floor(y / 400);
  const yoe = y - era * 400;
  const doy = Math.floor((153 * (m > 2 ? m - 3 : m + 9) + 2) / 5) + d - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return era * 146097 + doe - 719468;
}

export function civilFromDays(days: number): string {
  const z = days + 719468;
  const era = Math.floor(z / 146097);
  const doe = z - era * 146097;
  const yoe = Math.floor(
    (doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365,
  );
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const d = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const m = mp < 10 ? mp + 3 : mp - 9;
  const y = yoe + era * 400 + (m <= 2 ? 1 : 0);
  return `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

/** The local wall clock at instant `t` (unix seconds) as seconds since 1970-01-01 "as if UTC". */
export function wallSeconds(tz: string, t: number): number {
  const p: Record<string, number> = {};
  for (const part of formatter(tz).formatToParts(t * 1000))
    if (part.type !== "literal" && part.type !== "era") p[part.type] = Number(part.value);
  const get = (k: string): number => p[k] ?? Number.NaN;
  return (
    daysFromCivil(get("year"), get("month"), get("day")) * 86400 +
    get("hour") * 3600 +
    get("minute") * 60 +
    get("second")
  );
}

const offsetAt = (tz: string, t: number): number => wallSeconds(tz, t) - t;

/** Node's own short zone name at instant `t` (unix seconds), e.g. "PDT", or null (used by the stamp readers). */
export function zoneShortName(tz: string, t: number): string | null {
  try {
    const v = new Intl.DateTimeFormat("en-US", { timeZone: tz, timeZoneName: "short" })
      .formatToParts(t * 1000)
      .find((x) => x.type === "timeZoneName")?.value;
    return v ?? null;
  } catch {
    return null;
  }
}

/** The unique instant whose local wall time is `secOfDay` on local date `dayNum`, else null. */
export function resolveLocal(tz: string, dayNum: number, secOfDay: number): number | null {
  const w = dayNum * 86400 + secOfDay;
  const found = new Set<number>();
  for (const probe of [w - 86400, w, w + 86400]) {
    const o = offsetAt(tz, probe);
    const t = w - o;
    if (offsetAt(tz, t) === o) found.add(t);
  }
  const [only] = found;
  return found.size === 1 && only !== undefined ? only : null; // 0: DST gap, 2: DST fold
}

export function windowDays(
  day: MeasuringDay,
  windowStart: bigint,
  windowEnd: bigint,
): { date: string; start: bigint; end: bigint }[] | null {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(day.ends_at);
  if (m === null) throw new Error(`day.ends_at: not HH:MM: ${day.ends_at}`);
  const secOfDay = Number(m[1]) * 3600 + Number(m[2]) * 60;
  if (windowEnd <= windowStart) return null;
  const s = Number(windowStart);
  const e = Number(windowEnd);
  if (s < MIN_SEC || e > MAX_SEC) return null;

  const firstDay = Math.floor(wallSeconds(day.tz, s) / 86400);
  if (resolveLocal(day.tz, firstDay, secOfDay) !== s) return null;

  const bounds: number[] = [s];
  for (let d = firstDay + 1; ; d++) {
    const b = resolveLocal(day.tz, d, secOfDay);
    if (b === null || b > e) return null;
    bounds.push(b);
    if (bounds.length - 1 > MAX_DAYS) throw new Error(`window longer than ${MAX_DAYS} days`);
    if (b === e) break;
  }
  const out: { date: string; start: bigint; end: bigint }[] = [];
  for (let i = 0; i + 1 < bounds.length; i++) {
    out.push({
      date: civilFromDays(firstDay + i + (day.label === "end" ? 1 : 0)),
      start: BigInt(bounds[i] ?? 0),
      end: BigInt(bounds[i + 1] ?? 0),
    });
  }
  return out;
}
