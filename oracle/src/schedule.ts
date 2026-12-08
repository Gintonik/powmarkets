// What to fetch when (docs/oracle.md §3.5 D24, §16 "Cadence"). Pure: no clock, I/O, randomness or
// environment. Slots are exact instants; the per-signer jitter is added by the runner.
import { civilFromDays, daysFromCivil, resolveLocal, wallSeconds, windowDays } from "./days.ts";
import type { MeasuringDay } from "./days.ts";
import { needsConsent } from "./sources.ts";
import type { SourceEntry } from "./sources.ts";

export const QUARTER_MS = 900_000;
export const HOUR_MS = 3_600_000;
export const LEARN_SPAN_MS = 1_209_600_000; // 14 days of stamps
export const LEARN_MIN_OBSERVATIONS = 3;
export const WINDOW_HALF_MIN = 60;
export const WINDOW_MOVED_MIN = 30;
export const NO_DATA_TIMEOUT_MS = 259_200_000; // 72 h

const DAY_MS = 86_400_000;

export interface UpdateWindow {
  median_min: number; // local minute of day 0…1439
  from_min: number; // (median − 60) mod 1440, inclusive
  to_min: number; // (median + 60) mod 1440, exclusive
}

const zoneOf = (src: SourceEntry): string => src.report?.tz ?? src.tz;

/** Local minute of day (0…1439) at an instant, DST-aware, seconds dropped. */
export function localMinuteOfDay(tz: string, atMs: number): number {
  const w = wallSeconds(tz, Math.floor(atMs / 1000));
  const sod = ((w % 86400) + 86400) % 86400;
  return Math.floor(sod / 60);
}

/**
 * The instant of local date `dayNum` (days since 1970-01-01) at `secOfDay` in `tz`. A time inside a DST gap
 * maps to the instant the clock would show it with the offset before the change; a time that occurs twice
 * maps to its first occurrence.
 */
export function localInstantMs(tz: string, dayNum: number, secOfDay: number): number {
  const exact = resolveLocal(tz, dayNum, secOfDay);
  if (exact !== null) return exact * 1000;
  const w = dayNum * 86400 + secOfDay;
  const cands = new Set<number>();
  for (const probe of [w - 86400, w + 86400]) {
    const off = wallSeconds(tz, probe) - probe;
    cands.add(w - off);
  }
  return Math.min(...cands) * 1000;
}

export function learnUpdateWindow(
  src: SourceEntry,
  observedMs: readonly number[],
  nowMs: number,
): UpdateWindow | null {
  const tz = zoneOf(src);
  const minutes = observedMs
    .filter((t) => nowMs - LEARN_SPAN_MS <= t && t <= nowMs)
    .map((t) => localMinuteOfDay(tz, t));
  if (minutes.length < LEARN_MIN_OBSERVATIONS) return null;
  // Circular median (§4.8): the observed minute with the least summed circular distance to all the others; a
  // tie goes to the smallest minute value. Stamps either side of local midnight give a window across it.
  const circ = (a: number, b: number): number => {
    const d = Math.abs(a - b);
    return Math.min(d, 1440 - d);
  };
  let median = 0;
  let bestCost = Number.POSITIVE_INFINITY;
  for (const m of [...new Set(minutes)].sort((a, b) => a - b)) {
    let cost = 0;
    for (const a of minutes) cost += circ(a, m);
    if (cost < bestCost) {
      bestCost = cost;
      median = m;
    }
  }
  return {
    median_min: median,
    from_min: (median - WINDOW_HALF_MIN + 1440) % 1440,
    to_min: (median + WINDOW_HALF_MIN) % 1440,
  };
}

export function windowMoved(prev: UpdateWindow | null, next: UpdateWindow | null): boolean {
  if (prev === null || next === null) return false;
  const d = Math.abs(next.median_min - prev.median_min);
  return Math.min(d, 1440 - d) > WINDOW_MOVED_MIN;
}

function endSecOfDay(day: MeasuringDay): number {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(day.ends_at);
  if (m === null) throw new Error(`day.ends_at: not HH:MM: ${day.ends_at}`);
  return Number(m[1]) * 3600 + Number(m[2]) * 60;
}

function parseLabel(label: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(label);
  if (m === null) throw new Error(`not a day label: ${label}`);
  return daysFromCivil(Number(m[1]), Number(m[2]), Number(m[3]));
}

/** End instant of the labelled day (label end: the label date at ends_at; label start: the next date). */
export function dayEndMs(day: MeasuringDay, label: string): number {
  const n = parseLabel(label);
  return localInstantMs(day.tz, day.label === "end" ? n : n + 1, endSecOfDay(day));
}

/** The latest label d with dayEndMs(d) + publish_lag_min·60000 ≤ atMs. */
export function expectedDay(src: SourceEntry, atMs: number): string {
  const t = atMs - (src.publish_lag_min ?? 0) * 60_000;
  const secOfDay = endSecOfDay(src.day);
  const n = Math.floor(wallSeconds(src.day.tz, Math.floor(t / 1000)) / 86400);
  for (let e = n + 1; e >= n - 3; e--) {
    if (localInstantMs(src.day.tz, e, secOfDay) <= t)
      return civilFromDays(src.day.label === "end" ? e : e - 1);
  }
  throw new Error("expectedDay: no day found");
}

export type SlotKind =
  "recording" | "fetch_at" | "retry" | "hourly" | "window" | "anchor" | "nwac" | "tawes";
export interface Slot {
  at_ms: number;
  kind: SlotKind;
  day?: string;
}
export interface ScheduleCtx {
  learned: UpdateWindow | null;
  markets: readonly { window_start: bigint; window_end: bigint; final: boolean }[];
  first_fetch_ms: number | null; // the source's first recorded fetch; no retries before it (§4.8)
  hasDay: (day: string) => boolean;
}

function fetchAtOffsets(src: SourceEntry): number[] {
  const out: number[] = [];
  for (const s of src.fetch_at ?? []) {
    const m = /^([01]\d|2[0-3]):([0-5]\d)Z$/.exec(s);
    if (m === null) throw new Error(`fetch_at: not HH:MMZ: ${s}`);
    out.push((Number(m[1]) * 60 + Number(m[2])) * 60_000);
  }
  return [...new Set(out)].sort((a, b) => a - b);
}

/** The first fetch_at instant strictly after `x`. */
function nextFetchAt(offsets: readonly number[], x: number): number {
  const base = Math.floor(x / DAY_MS) * DAY_MS;
  for (let d = 0; d < 3; d++)
    for (const o of offsets) {
      const t = base + d * DAY_MS + o;
      if (t > x) return t;
    }
  throw new Error("nextFetchAt: no slot");
}

/** The latest fetch_at instants ≤ `x`, newest first, back to `fromMs`. */
function* fetchAtsBack(offsets: readonly number[], x: number, fromMs: number): Generator<number> {
  let base = Math.floor(x / DAY_MS) * DAY_MS;
  for (; base + DAY_MS > fromMs; base -= DAY_MS)
    for (let i = offsets.length - 1; i >= 0; i--) {
      const t = base + (offsets[i] ?? 0);
      if (t <= x && t >= fromMs) yield t;
    }
}

export function insideWindow(w: UpdateWindow, minute: number): boolean {
  return (minute - w.from_min + 1440) % 1440 < 2 * WINDOW_HALF_MIN;
}

function openBound(ctx: ScheduleCtx): number {
  let m = Number.NEGATIVE_INFINITY;
  for (const k of ctx.markets)
    if (!k.final) m = Math.max(m, Number(k.window_end) * 1000 + NO_DATA_TIMEOUT_MS);
  return m;
}

/** Depth sources (docs/oracle.md §20.14.2): the first burst slot is this long after the anchor (the +120 min window half). */
export const ANCHOR_LAG_MS = 7_200_000;
/** Burst slots per anchor: `a + 120 min + k * 15 min`, k = 0 ... 8 (two hours of 15-minute polls). */
export const ANCHOR_BURST = 9;

/** Every day boundary (`day.ends_at` local, DST-safe) of a depth source in `[fromMs, toMs]`, ascending. */
export function depthBoundaries(src: SourceEntry, fromMs: number, toMs: number): number[] {
  const secOfDay = endSecOfDay(src.day);
  const lo = Math.floor(wallSeconds(src.day.tz, Math.floor(fromMs / 1000)) / 86400) - 1;
  const hi = Math.floor(wallSeconds(src.day.tz, Math.floor(toMs / 1000)) / 86400) + 1;
  const out: number[] = [];
  for (let n = lo; n <= hi; n++) {
    const t = localInstantMs(src.day.tz, n, secOfDay);
    if (t >= fromMs && t <= toMs) out.push(t);
  }
  return out;
}

/**
 * True for a source of a slot-capped (consent) network. */
export const isSlotCapped = (src: SourceEntry): boolean => needsConsent(src.station?.network);

/** §20.18, §20.22: the networks fetched at the two daily slots (11:00 and 13:00 local) and nothing else: the consent networks and Meteo-France. */
export const usesTwoSlots = (src: SourceEntry): boolean =>
  isSlotCapped(src) || src.station?.network === "meteofrance-obs";

/** §20.18: the two daily rounds of a consent-network source, local seconds of day (11:00 and 13:00 in the entry's tz). */
export const NWAC_SLOT_SECONDS: readonly number[] = [11 * 3600, 13 * 3600];

/**
 * §20.18 (restarts): the most recent NWAC slot (11:00 or 13:00 local) at or before `nowMs` on the current local
 * day, or null before 11:00. A checker that starts between slots never fetches at a time that is not a slot.
 */
export function nwacLatestSlotToday(src: SourceEntry, nowMs: number): number | null {
  const today = Math.floor(wallSeconds(src.tz, Math.floor(nowMs / 1000)) / 86400);
  let best: number | null = null;
  for (const sec of NWAC_SLOT_SECONDS) {
    const t = localInstantMs(src.tz, today, sec);
    if (t <= nowMs && (best === null || t > best)) best = t;
  }
  return best;
}

/** §20.20: a GeoSphere TAWES source has one round per hour at HH:12 UTC (the HH:00 row is published a few minutes late). */
export const TAWES_SLOT_MIN = 12;
const TAWES_SLOT_OFFSET_MS = TAWES_SLOT_MIN * 60_000;

/** The most recent TAWES slot (HH:12 UTC) at or before `nowMs`; restarts catch up this one slot at most. */
export function tawesLatestSlot(nowMs: number): number {
  return Math.floor((nowMs - TAWES_SLOT_OFFSET_MS) / HOUR_MS) * HOUR_MS + TAWES_SLOT_OFFSET_MS;
}

/**
 * The next slot of a GeoSphere TAWES source (§20.20): hourly at HH:12 UTC, no anchor bursts (inside one hour the
 * request window, and so the URL, is the same, a burst would only repeat it). `recording` uses the same slots.
 */
function nextTawes(afterMs: number): Slot {
  return { at_ms: tawesLatestSlot(afterMs) + HOUR_MS, kind: "tawes" };
}

/**
 * The next slot of an NWAC source (§20.18, "a few requests per hour" promised to the publisher): 11:00 and 13:00
 * local time every day, no hourly rounds and no 15-minute bursts. A `recording` source uses the same slots.
 */
function nextNwac(src: SourceEntry, afterMs: number): Slot {
  const today = Math.floor(wallSeconds(src.tz, Math.floor(afterMs / 1000)) / 86400);
  for (let n = today - 1; n <= today + 2; n++)
    for (const sec of NWAC_SLOT_SECONDS) {
      const t = localInstantMs(src.tz, n, sec);
      if (t > afterMs) return { at_ms: t, kind: "nwac" };
    }
  throw new Error("nextNwac: no slot");
}

/**
 * The next slot of an automatic DEPTH_GAIN source: hourly on the hour, plus 15-minute polls from `a + 120 min` for
 * two hours after every anchor of every non-final market (`recording`: after every day boundary instead, so the
 * recording is the same as the enabled source's but no market is needed). A burst slot that falls on the hour is
 * one slot (kind "anchor"). `fetch_at` is not used (forbidden for depth entries).
 */
function nextDepth(src: SourceEntry, ctx: ScheduleCtx, afterMs: number): Slot {
  if (usesTwoSlots(src)) return nextNwac(src, afterMs);
  if (src.station?.network === "geosphere-tawes") return nextTawes(afterMs);
  const recording = src.status === "recording";
  const hour = (Math.floor(afterMs / HOUR_MS) + 1) * HOUR_MS;
  let best: Slot = { at_ms: hour, kind: recording ? "recording" : "hourly" };
  const consider = (a: number): void => {
    for (let k = 0; k < ANCHOR_BURST; k++) {
      const t = a + ANCHOR_LAG_MS + k * QUARTER_MS;
      if (t <= afterMs) continue;
      if (t <= best.at_ms) best = { at_ms: t, kind: recording ? "recording" : "anchor" };
      return;
    }
  };
  if (recording) {
    for (const b of depthBoundaries(
      src,
      afterMs - ANCHOR_LAG_MS - ANCHOR_BURST * QUARTER_MS,
      afterMs + HOUR_MS,
    ))
      consider(b);
    return best;
  }
  for (const k of ctx.markets) {
    if (k.final) continue;
    let wd: ReturnType<typeof windowDays>;
    try {
      wd = windowDays(src.day, k.window_start, k.window_end);
    } catch {
      continue;
    }
    if (wd === null || wd.length === 0) continue;
    consider(Number(wd[0]?.start ?? 0n) * 1000);
    for (const d of wd) consider(Number(d.end) * 1000);
  }
  return best;
}

const RETRY_LOOKBACK_MS = 420 * DAY_MS;

function nextAuto(src: SourceEntry, ctx: ScheduleCtx, afterMs: number): Slot | null {
  if (src.metric === "DEPTH_GAIN") return nextDepth(src, ctx, afterMs);
  if (src.status === "recording")
    return { at_ms: (Math.floor(afterMs / QUARTER_MS) + 1) * QUARTER_MS, kind: "recording" };

  const offsets = fetchAtOffsets(src);
  if (offsets.length > 0) {
    const f = nextFetchAt(offsets, afterMs);
    let best: Slot = { at_ms: f, kind: "fetch_at", day: expectedDay(src, f) };
    // §4.8: a retry chain starts at a fetch_at slot only when its expected day lies inside the window of an open
    // market and the slot is not before the source's first recorded fetch; it runs hourly while the day stays
    // missing, until that market's window_end + 72 h.
    const firstFetch = ctx.first_fetch_ms;
    const open: { days: Set<string>; bound: number; startMs: number }[] = [];
    for (const k of ctx.markets) {
      if (k.final) continue;
      let wd: ReturnType<typeof windowDays>;
      try {
        wd = windowDays(src.day, k.window_start, k.window_end);
      } catch {
        continue;
      }
      if (wd === null) continue;
      open.push({
        days: new Set(wd.map((d) => d.date)),
        bound: Number(k.window_end) * 1000 + NO_DATA_TIMEOUT_MS,
        startMs: Number(k.window_start) * 1000,
      });
    }
    if (firstFetch !== null && open.length > 0) {
      const from = Math.max(
        firstFetch,
        Math.min(...open.map((o) => o.startMs)),
        afterMs - RETRY_LOOKBACK_MS,
      );
      // Chains, oldest first: an earlier-started chain's day wins between retries.
      for (const s of [...fetchAtsBack(offsets, afterMs, from)].reverse()) {
        const r = s + Math.max(1, Math.floor((afterMs - s) / HOUR_MS) + 1) * HOUR_MS;
        if (r >= best.at_ms) continue;
        const d = expectedDay(src, s);
        let bound = Number.NEGATIVE_INFINITY;
        for (const o of open) if (o.days.has(d)) bound = Math.max(bound, o.bound);
        if (r >= bound || ctx.hasDay(d)) continue;
        best = { at_ms: r, kind: "retry", day: d };
      }
    }
    return best;
  }

  const hour = (Math.floor(afterMs / HOUR_MS) + 1) * HOUR_MS;
  const w = ctx.learned;
  if (w !== null) {
    const tz = zoneOf(src);
    for (let q = (Math.floor(afterMs / QUARTER_MS) + 1) * QUARTER_MS; q <= hour; q += QUARTER_MS)
      if (insideWindow(w, localMinuteOfDay(tz, q))) return { at_ms: q, kind: "window" };
  }
  return { at_ms: hour, kind: "hourly" };
}

export function nextSlot(src: SourceEntry, ctx: ScheduleCtx, afterMs: number): Slot | null {
  if (src.settlement === "manual") return null;
  if (src.status === "retired") {
    const limit = openBound(ctx);
    if (limit === Number.NEGATIVE_INFINITY) return null;
    const s = nextAuto({ ...src, status: "enabled" }, ctx, afterMs);
    return s !== null && s.at_ms < limit ? s : null;
  }
  return nextAuto(src, ctx, afterMs);
}
