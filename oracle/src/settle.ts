// The observation of a market (docs/oracle.md §4.2–§4.5, §4.7, §5, SPEC §6.3). Pure: no clock, I/O or
// environment; the caller passes `nowMs`. Values come only from pins (the first complete report, O2); a day
// without a pin is never 0 (O3); the backup is used only by the exact D22 rule and never averaged (O16).
// Rules v4 (depth gain, docs/oracle.md §20.14.4): the day pins are derived from two anchor pins (pins.ts), the
// series is POWOBS/3 (each day's start and end depth), YES comes at the first day end whose running sum reaches
// the line (never intraday), NO only when every day has a value.
import { createHash } from "node:crypto";
import { windowDays } from "./days.ts";
import type { Pin } from "./pins.ts";
import { NO_DATA_TIMEOUT_MS, dayEndMs } from "./schedule.ts";
import { seriesText } from "./series.ts";
import type { SourceEntry } from "./sources.ts";

export const BACKUP_GRACE_MS = 43_200_000; // 12 h

export interface PinLookup {
  get(sourceId: number, day: string): Pin | undefined;
  /**
   * The scheduler's primary_closed(source, day) (§19.1b, §19.7a item 1). Absent means "not closed": the backup
   * is never used (fail safe).
   */
  primaryClosed?(sourceId: number, day: string): boolean;
}
export interface MarketSpec {
  market: string;
  primary: SourceEntry;
  backup: SourceEntry | null;
  rulesHash: Uint8Array;
  /** The rules text version the market matched (§4.6, §20.14.4); v4 = depth gain, no backup. */
  rules: "v2" | "v3" | "v4";
  thresholdMm: number;
  windowStart: bigint;
  windowEnd: bigint;
}
export interface ObservedDay {
  day: string;
  mm: number;
  source_id: number;
  fetch_id: number;
  /** Rules v4 only: the anchor depths the day's rise was made from. */
  start_mm?: number;
  end_mm?: number;
}
export interface Observation {
  outcome: 0 | 1; // 0 = YES, 1 = NO (SPEC §5 report byte)
  value_mm: number;
  observed_until: bigint;
  raw_data_hash: string;
  series_text: string;
  days: ObservedDay[];
  fetch_ids: number[];
}
export type ObserveResult =
  | { observation: Observation; reason: null }
  | { observation: null; reason: "incomplete" | "unmappable" | "too_late" | "unknown_source" };

/** The lock time of a day: its end plus the primary's publish_lag_min (§4.7). */
export function lockTimeMs(primary: SourceEntry, day: string): number {
  return dayEndMs(primary.day, day) + (primary.publish_lag_min ?? 0) * 60_000;
}

/** §19.7b item 9: a day is a value, settled without one ("missing"), or still `pending`. */
export type DayState =
  { kind: "value"; day: ObservedDay } | { kind: "missing" } | { kind: "pending" };

export function dayState(m: MarketSpec, pins: PinLookup, day: string, nowMs: number): DayState {
  const used = (p: Pin): ObservedDay => ({
    day,
    mm: p.mm,
    source_id: p.source_id,
    fetch_id: p.fetch_id,
    ...(p.start_mm === undefined ? {} : { start_mm: p.start_mm }),
    ...(p.end_mm === undefined ? {} : { end_mm: p.end_mm }),
  });
  const primary = pins.get(m.primary.id, day);
  const deadline = lockTimeMs(m.primary, day) + BACKUP_GRACE_MS;
  if (m.backup === null) {
    if (primary !== undefined) return { kind: "value", day: used(primary) };
    // Ruling 9: no primary pin is pending until the deadline has passed and the primary is closed.
    return nowMs > deadline && pins.primaryClosed?.(m.primary.id, day) === true
      ? { kind: "missing" }
      : { kind: "pending" };
  }
  // §19.1b: a primary counts when its CONFIRMING slot is on time; the backup only once the primary is closed.
  if (primary !== undefined && primary.confirmed_slot_ms <= deadline)
    return { kind: "value", day: used(primary) };
  if (nowMs > deadline && pins.primaryClosed?.(m.primary.id, day) === true) {
    const b = pins.get(m.backup.id, day);
    return b === undefined ? { kind: "missing" } : { kind: "value", day: used(b) };
  }
  return { kind: "pending" }; // the deadline has not passed, or the primary is not closed yet
}

export function dayValue(
  m: MarketSpec,
  pins: PinLookup,
  day: string,
  nowMs: number,
): ObservedDay | null {
  const s = dayState(m, pins, day, nowMs);
  return s.kind === "value" ? s.day : null;
}

const incomplete = (
  reason: "incomplete" | "unmappable" | "too_late" | "unknown_source",
): ObserveResult => ({ observation: null, reason });

export function observe(
  m: MarketSpec,
  pins: PinLookup,
  nowMs: number,
  log?: (msg: string, fields?: Record<string, unknown>) => void,
): ObserveResult {
  if (m.primary.settlement === "manual" || m.backup?.settlement === "manual")
    return incomplete("unknown_source");
  if (BigInt(Math.floor(nowMs)) >= m.windowEnd * 1000n + BigInt(NO_DATA_TIMEOUT_MS))
    return incomplete("too_late");
  let wd: ReturnType<typeof windowDays>;
  try {
    wd = windowDays(m.primary.day, m.windowStart, m.windowEnd);
  } catch {
    return incomplete("unmappable");
  }
  if (wd === null) return incomplete("unmappable");

  const counted: ObservedDay[] = [];
  let sum = 0;
  let cutEnd: bigint | null = null;
  let valued = 0;
  for (const d of wd) {
    if (BigInt(Math.floor(nowMs)) < d.end * 1000n) break; // the day has not ended yet
    const st = dayState(m, pins, d.date, nowMs);
    if (st.kind === "pending") return incomplete("incomplete"); // never a YES built around a pending day
    if (st.kind === "missing") continue;
    const v = st.day;
    if (m.rules === "v4" && (v.start_mm === undefined || v.end_mm === undefined)) {
      // a v4 day pin without both anchor depths cannot make a POWOBS/3 line: never signed (§20.14.4)
      log?.("depth_pin_corrupt", { market: m.market, day: d.date });
      return incomplete("incomplete");
    }
    valued++;
    counted.push(v);
    sum += v.mm;
    if (sum >= m.thresholdMm) {
      cutEnd = d.end;
      break;
    }
  }
  let outcome: 0 | 1;
  let observedUntil: bigint;
  if (cutEnd !== null) {
    outcome = 0;
    observedUntil = cutEnd;
  } else if (valued === wd.length) {
    outcome = 1;
    observedUntil = m.windowEnd;
  } else {
    return incomplete("incomplete");
  }
  const text = seriesText({
    format: m.rules === "v4" ? "POWOBS/3" : m.backup === null ? "POWOBS/1" : "POWOBS/2",
    sourceId: m.primary.id,
    rulesHash: m.rulesHash,
    ...(m.rules === "v4" && m.primary.depth_floor_mm === 10 ? { floorMm: 10 as const } : {}),
    days: counted.map((c) => ({
      day: c.day,
      mm: c.mm,
      sourceId: c.source_id,
      ...(c.start_mm === undefined ? {} : { startMm: c.start_mm }),
      ...(c.end_mm === undefined ? {} : { endMm: c.end_mm }),
    })),
  });
  return {
    reason: null,
    observation: {
      outcome,
      value_mm: sum,
      observed_until: observedUntil,
      raw_data_hash: createHash("sha256").update(text, "utf8").digest("hex"),
      series_text: text,
      days: counted,
      fetch_ids: [...new Set(counted.map((c) => c.fetch_id))].sort((a, b) => a - b),
    },
  };
}

/** §4.4: exactly the four fields the report carries (fetch ids may differ between signers). */
export function sameObservation(a: Observation, b: Observation): boolean {
  return (
    a.outcome === b.outcome &&
    a.value_mm === b.value_mm &&
    a.observed_until === b.observed_until &&
    a.raw_data_hash === b.raw_data_hash
  );
}
