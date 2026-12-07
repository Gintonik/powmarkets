// The snow-so-far bar on the market page. Pure: the per-day chips, the next reading
// and the time left in words (the goal bar's details). Display only; settlement never reads any of this.

/** Per-day chips for the window days that have a number, in window order. */
export function dayChips(windowDays: readonly { date: string }[] | null, days: readonly { day: string; mm: number }[] | undefined): { date: string; mm: number }[] {
  if (!windowDays || !days) return [];
  const by = new Map(days.map((d) => [d.day, d.mm]));
  return windowDays.flatMap((w) => (by.has(w.date) ? [{ date: w.date, mm: by.get(w.date) as number }] : []));
}

/**
 * A result counted as soon as the line was reached (bug hunt 2026-12-07, Kurodake: "Settled at 7.9 in" next to day
 * chips adding up to 9.9 in): the end of what was counted, before the window's end. Null when the result counted the
 * whole window, or there is none.
 */
export function earlyResultUntil(m: { window_end: number; report: { observed_until: number } | null }): number | null {
  return m.report !== null && m.report.observed_until < m.window_end ? m.report.observed_until : null;
}

/** The day chips for the goal bar: once a result counted early, only the days it counted, so they add up to it. */
export function countedDays(
  windowDays: readonly { date: string; end: number }[] | null,
  days: readonly { day: string; mm: number }[] | undefined,
  until: number | null,
): { day: string; mm: number }[] | undefined {
  if (until === null || !days) return days ? [...days] : days;
  const ends = new Map((windowDays ?? []).map((w) => [w.date, w.end]));
  return days.filter((d) => (ends.get(d.day) ?? Infinity) <= until);
}

/** The next reading for a depth market: the next day boundary of the window after now (null once all are past). */
export function nextReading(windowDays: readonly { start: number; end: number }[] | null, nowS: number): number | null {
  if (!windowDays) return null;
  for (const d of windowDays) if (d.end > nowS) return d.end;
  return null;
}

/** "≈ in 18 h", "≈ in 40 min"; null when it is not in the future. */
export function inWords(atS: number, nowS: number): string | null {
  const s = atS - nowS;
  if (s <= 0) return null;
  if (s < 3600) return `≈ in ${Math.max(1, Math.round(s / 60))} min`;
  return `≈ in ${Math.round(s / 3600)} h`;
}
