// Dates and countdowns. Resort time zones are trusted only when the market's rules are confirmed;
// otherwise everything is shown in UTC with "UTC" (docs/webapp.md §5.9).
export function safeTz(tz: string | null | undefined): string {
  if (!tz) return "UTC";
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return tz;
  } catch {
    return "UTC";
  }
}

export function dayLabel(unixS: number, tz: string, opts?: Intl.DateTimeFormatOptions): string {
  return new Intl.DateTimeFormat("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
    timeZone: tz,
    ...opts,
  }).format(new Date(unixS * 1000));
}

/** A moment inside the window's last measuring day, for labels like "by Sun Dec 6". window_end is the end of that
 *  day (usually the next midnight, so the next date); 12 h earlier is inside the day whatever its end time or DST. */
export function lastDayS(m: { window_start: number; window_end: number }): number {
  return Math.max(m.window_start, m.window_end - 43_200);
}

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** A "YYYY-MM-DD" date as "Sun, Dec 6" (the date itself, no time zone shift). */
export function dateLabel(date: string, opts?: Intl.DateTimeFormatOptions): string | null {
  const m = DATE_RE.exec(date);
  if (!m) return null;
  const t = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12);
  // A real calendar date only (no "2026-02-30" rolling over into March).
  if (!Number.isFinite(t) || new Date(t).toISOString().slice(0, 10) !== date) return null;
  return dayLabel(t / 1000, "UTC", opts);
}

/** The window's last measuring day ("by Sun, Dec 6"): the server's date when known, else estimated. */
export function lastDayLabel(
  m: { window_start: number; window_end: number; last_day?: string | null },
  tz: string,
  opts?: Intl.DateTimeFormatOptions,
): string {
  return (m.last_day ? dateLabel(m.last_day, opts) : null) ?? dayLabel(lastDayS(m), tz, opts);
}

/** The window's first measuring day: the server's date when known, else the day the window starts. */
export function firstDayLabel(
  m: { window_start: number; first_day?: string | null },
  tz: string,
  opts?: Intl.DateTimeFormatOptions,
): string {
  return (m.first_day ? dateLabel(m.first_day, opts) : null) ?? dayLabel(m.window_start, tz, opts);
}

export function timeLabel(unixS: number, tz: string): string {
  return new Intl.DateTimeFormat("en-US", {
    hour: "numeric",
    minute: "2-digit",
    timeZone: tz,
    timeZoneName: "short",
  }).format(new Date(unixS * 1000));
}

/** "2d 4h", "3h 05m", "4m 09s", "0s". */
export function fmtLeft(sec: number): string {
  if (sec <= 0) return "0s";
  const d = Math.floor(sec / 86_400);
  const h = Math.floor((sec % 86_400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  if (d >= 1) return `${d}d\u00A0${h}h`;
  if (h >= 1) return `${h}h\u00A0${String(m).padStart(2, "0")}m`;
  return `${m}m\u00A0${String(s).padStart(2, "0")}s`;
}

/** Spaces to non-breaking spaces: a date or amount that must stay on one line ("Dec 4"). */
export const nb = (s: string): string => s.replace(/ /g, "\u00A0");

/** "2h 05m ago" style for the age of a copy. */
export function fmtAgo(sec: number): string {
  if (sec < 60) return "just now";
  if (sec < 3600) return `${Math.floor(sec / 60)} min ago`;
  return `${Math.floor(sec / 3600)} h ago`;
}

const ZONE_NAMES: Readonly<Record<string, string>> = {
  "America/Anchorage": "Alaska time",
  "America/Los_Angeles": "Pacific time",
  "America/Vancouver": "Pacific time",
  "America/Denver": "Mountain time",
  "America/Boise": "Mountain time",
  "America/Edmonton": "Mountain time",
  "Asia/Tokyo": "Japan time",
  "Europe/Zurich": "Swiss time",
  "Europe/Vienna": "Austrian time",
  "Europe/Paris": "French time",
  // Alps and northern/central Europe readers (2026-12-04)
  "Europe/Rome": "Italian time",
  "Europe/Vaduz": "Liechtenstein time",
  "Europe/Berlin": "German time",
  "Europe/Ljubljana": "Slovenian time",
  "Europe/Oslo": "Norwegian time",
  "Europe/Helsinki": "Finnish time",
  "Europe/Prague": "Czech time",
  // new regions (2026-12-02)
  "America/New_York": "Eastern time",
  "America/Detroit": "Eastern time",
  "America/Toronto": "Eastern time",
  "America/Montreal": "Eastern time",
  "America/Halifax": "Atlantic time",
  "America/Moncton": "Atlantic time",
  "America/St_Johns": "Newfoundland time",
  "Europe/Madrid": "Spanish time",
  "Europe/Andorra": "Andorran time",
  "Europe/Warsaw": "Polish time",
  "Europe/Bratislava": "Slovak time",
  "Europe/Bucharest": "Romanian time",
  "Europe/Kyiv": "Ukrainian time",
  "Europe/Kiev": "Ukrainian time",
  UTC: "UTC",
};

/** "Japan time", "Mountain time"; otherwise the short zone at that moment ("GMT+9"). */
export function zoneName(tz: string, atS: number): string {
  if (Object.hasOwn(ZONE_NAMES, tz)) return ZONE_NAMES[tz] as string;
  return timeLabel(atS, tz).split(" ").pop() ?? tz;
}

/** "08:00" in the zone (24 h). */
export function clock24(unixS: number, tz: string): string {
  return new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: tz }).format(
    new Date(unixS * 1000),
  );
}

/** "Depth gain" and "Wed, Dec 2 08:00 – Sat, Dec 5 08:00" (or "New snow" and "Fri, Dec 4 – Sun, Dec 6"). */
export function windowParts(
  m: { window_start: number; window_end: number; first_day?: string | null; last_day?: string | null },
  tz: string,
  depth: boolean,
): { kind: string; dates: string } {
  if (depth)
    return {
      kind: "Depth gain",
      dates: `${dayLabel(m.window_start, tz)} ${clock24(m.window_start, tz)} – ${dayLabel(m.window_end, tz)} ${clock24(m.window_end, tz)}`,
    };
  return { kind: "New snow", dates: `${firstDayLabel(m, tz)} – ${lastDayLabel(m, tz)}` };
}
