// The display feed (docs/oracle.md §13.3). Display only (O18): nothing here is read back by the oracle, and no
// other module imports this one. Text is a fixed-shape JSON, size-capped; files are written atomically.
import {
  chmodSync,
  closeSync,
  existsSync,
  fchmodSync,
  fsyncSync,
  mkdirSync,
  openSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import type { ParseErrorKind } from "./adapter.ts";
import { windowDays } from "./days.ts";
import type { FetchErrorKind } from "./fetch.ts";
import type { SourceEntry } from "./sources.ts";

export const FEED_MAX_BYTES = 262_144;
export const FEED_TEXT_MAX = 40;
export const FEED_NOTE_MAX = 200;
export const FEED_NOTES_PER_MARKET = 10;
export const FEED_FINAL_KEEP_MS = 1_209_600_000; // 14 d
export const FEED_MISSING_AFTER_MS = 129_600_000; // 36 h

export type FeedErrorKind = "http" | "schema" | "date" | "stale_stamp" | "robots" | "bot_wall";
export interface FailedCheck {
  at_ms: number;
  fetch_error?: FetchErrorKind;
  status?: number;
  parse?: { error: ParseErrorKind; detail: string };
}

export function errorKind(f: FailedCheck): FeedErrorKind {
  if (f.fetch_error !== undefined) return f.fetch_error === "robots" ? "robots" : "http";
  if (f.status !== undefined && f.status !== 200) return "http";
  if (f.parse !== undefined) {
    if (f.parse.error === "http") return "http";
    if (f.parse.detail.startsWith("bot_wall:")) return "bot_wall";
    if (f.parse.detail.startsWith("stale_stamp:")) return "stale_stamp";
    if (f.parse.error === "date") return "date";
  }
  return "schema";
}

export interface SignerLatest {
  day: string;
  mm: number;
  unit: "mm" | "cm" | "m" | "in";
  digits_text: string;
  period: string;
  stamp_as_printed: string | null;
  stamp_utc_ms: number | null;
  fetched_at_ms: number;
  parse_ok: boolean;
}
export interface SignerView {
  index: number;
  latest: SignerLatest | null;
  last_success_at_ms: number | null;
  last_failure: FailedCheck | null;
  last_checked_at_ms: number | null;
  pins: ReadonlyMap<string, ReadonlyMap<string, number>>;
}
export interface FeedMarket {
  market: string;
  market_id: bigint;
  status: string;
  window_start: bigint;
  window_end: bigint;
  final_seen_at_ms: number | null;
  notes: readonly string[];
}
export interface FeedSourceInput {
  source: SourceEntry;
  display: { name: string; place: string; region: string };
  learned: { median_min: number } | null;
  signers: readonly SignerView[];
  markets: readonly FeedMarket[];
  powscout: { value_mm: number; value_text: string; at_ms: number } | null;
  /** Reported mode (D39, §13.3a; manual sources only): day -> mm as read by the display recorder. */
  reported?: ReadonlyMap<string, number>;
  /**
   * Depth feed of a hand-settled DEPTH_GAIN source (§13.3b; reported mode, additive): the latest valid reading
   * and, per market key, the days whose two anchors are both known. Absent for every other source.
   */
  depth?: {
    depth_now: { mm: number; at_ms: number } | null;
    markets: ReadonlyMap<string, readonly DepthDay[]>;
    /** Provisional "so far" of the open measuring day per market key (§13.3b); absent or null = none. */
    so_far?: ReadonlyMap<string, DepthSoFar | null>;
    /** The station's readings over each market's window so far, one per UTC hour (§13.3b "hours"; display only). */
    hours?: ReadonlyMap<string, readonly { at_ms: number; mm: number }[]>;
  };
}
export interface DepthSoFar {
  start_mm: number;
  start_at_ms: number;
  now_mm: number;
  now_at_ms: number;
  open_day_mm: number; // max(0, now - start), 0 under the 20 mm floor
  provisional_mm: number; // total_mm_reported + open_day_mm
}
export interface DepthDay {
  day: string; // the day's end date
  mm: number; // the rise after the 20 mm floor
  start_mm: number;
  end_mm: number;
}

/** The note every reported-mode market carries first (§13.3a). */
export const REPORTED_NOTE = "display only; this market settles by hand" as const;
/** The same note for an automatic depth-gain source (§20.14, R8): the checkers settle it; the numbers shown are the recorder's. */
export const REPORTED_NOTE_AUTO = "display only; this market settles automatically" as const;
const noteFor = (input: FeedSourceInput): string =>
  input.source.settlement === "auto" ? REPORTED_NOTE_AUTO : REPORTED_NOTE;

const iso = (ms: number): string =>
  new Date(Math.floor(ms / 1000) * 1000).toISOString().slice(0, 19) + "Z";
const cut = (s: string, n: number): string => {
  const cps = Array.from(s);
  return cps.length <= n ? s : cps.slice(0, n).join("");
};
const OPEN_STATUS: ReadonlySet<string> = new Set(["Created", "Trading", "Proposed", "Disputed"]);
const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

interface DayOut {
  day: string;
  mm: number | null;
  agreeing_checkers: number;
  status: "locked" | "pending" | "disagree" | "missing" | "reported";
  start_mm?: number;
  end_mm?: number;
}
interface MarketOut {
  key: string;
  final_seen_at_ms: number | null;
  market_id: string;
  days: DayOut[];
  total_mm_agreed: number;
  reported: boolean;
  notes: string[];
  so_far?: Record<string, unknown> | null;
  hours?: { at: string; mm: number }[];
}

function marketOut(input: FeedSourceInput, m: FeedMarket, nowMs: number): MarketOut {
  if (input.depth !== undefined) {
    // §13.3b: one entry per day whose two anchors are both known; nothing else is listed
    const depthDays = input.depth.markets.get(m.market) ?? [];
    const total = depthDays.reduce((sum, d) => sum + d.mm, 0);
    const sf = input.depth.so_far?.get(m.market) ?? null;
    const hours = input.depth.hours?.get(m.market) ?? [];
    return {
      key: m.market,
      final_seen_at_ms: m.final_seen_at_ms,
      market_id: m.market_id.toString(),
      days: depthDays.map((d) => ({
        day: d.day,
        mm: d.mm,
        agreeing_checkers: 0,
        status: "reported",
        start_mm: d.start_mm,
        end_mm: d.end_mm,
      })),
      total_mm_agreed: total,
      reported: true,
      so_far:
        sf === null
          ? null
          : {
              start_mm: sf.start_mm,
              start_at: iso(sf.start_at_ms),
              now_mm: sf.now_mm,
              now_at: iso(sf.now_at_ms),
              open_day_mm: sf.open_day_mm,
              provisional_mm: total + sf.open_day_mm,
              provisional: true,
            },
      hours: hours.map((h) => ({ at: iso(h.at_ms), mm: h.mm })),
      notes: [
        noteFor(input),
        ...m.notes.slice(-(FEED_NOTES_PER_MARKET - 1)).map((n) => cut(n, FEED_NOTE_MAX)),
      ],
    };
  }
  let wd: ReturnType<typeof windowDays> = null;
  try {
    wd = windowDays(input.source.day, m.window_start, m.window_end);
  } catch {
    wd = null;
  }
  let total = 0;
  const reported = input.reported;
  const days: DayOut[] = (wd ?? []).map((d) => {
    if (reported !== undefined) {
      const v = reported.get(d.date);
      if (v !== undefined) {
        total += v;
        return { day: d.date, mm: v, agreeing_checkers: 0, status: "reported" };
      }
      const late = BigInt(Math.floor(nowMs)) >= d.end * 1000n + BigInt(FEED_MISSING_AFTER_MS);
      return { day: d.date, mm: null, agreeing_checkers: 0, status: late ? "missing" : "pending" };
    }
    const values: number[] = [];
    for (const s of input.signers) {
      const v = s.pins.get(m.market)?.get(d.date);
      if (v !== undefined) values.push(v);
    }
    const groups = new Map<number, number>();
    for (const v of values) groups.set(v, (groups.get(v) ?? 0) + 1);
    let bestMm: number | null = null;
    let best = 0;
    for (const [v, n] of groups)
      if (n > best) {
        best = n;
        bestMm = v;
      }
    let status: DayOut["status"];
    if (best >= 2) status = "locked";
    else if (values.length >= 2) status = "disagree";
    else if (BigInt(Math.floor(nowMs)) >= d.end * 1000n + BigInt(FEED_MISSING_AFTER_MS))
      status = "missing";
    else status = "pending";
    const mm = status === "locked" ? bestMm : null;
    if (mm !== null) total += mm;
    return { day: d.date, mm, agreeing_checkers: best, status };
  });
  return {
    key: m.market,
    final_seen_at_ms: m.final_seen_at_ms,
    market_id: m.market_id.toString(),
    days,
    total_mm_agreed: total,
    reported: reported !== undefined,
    notes:
      reported === undefined
        ? m.notes.slice(-FEED_NOTES_PER_MARKET).map((n) => cut(n, FEED_NOTE_MAX))
        : [
            noteFor(input),
            ...m.notes.slice(-(FEED_NOTES_PER_MARKET - 1)).map((n) => cut(n, FEED_NOTE_MAX)),
          ],
  };
}

function latestOut(input: FeedSourceInput): Record<string, unknown> | null {
  const groups = new Map<string, { first: SignerView; latest: SignerLatest; n: number }>();
  const ordered = [...input.signers].sort((a, b) => a.index - b.index);
  for (const s of ordered) {
    if (s.latest === null) continue;
    const k = `${s.latest.day}|${s.latest.mm}`;
    const g = groups.get(k);
    if (g === undefined) groups.set(k, { first: s, latest: s.latest, n: 1 });
    else g.n++;
  }
  let win: { first: SignerView; latest: SignerLatest; n: number } | null = null;
  for (const g of groups.values())
    if (win === null || g.n > win.n || (g.n === win.n && g.first.index < win.first.index)) win = g;
  if (win === null) return null;
  const l = win.latest;
  const text = `${Math.floor(l.mm / 10)} cm` + (l.unit === "in" ? ` (${l.digits_text} in)` : "");
  return {
    day: l.day,
    mm: l.mm,
    value_text: cut(text, FEED_TEXT_MAX),
    period: l.period,
    stamp_as_printed: l.stamp_as_printed === null ? null : cut(l.stamp_as_printed, FEED_TEXT_MAX),
    stamp_utc: l.stamp_utc_ms === null ? null : iso(l.stamp_utc_ms),
    fetched_at: iso(l.fetched_at_ms),
    parse_ok: l.parse_ok,
    checkers_agreeing: input.reported === undefined ? win.n : 0,
  };
}

function lastErrorKind(input: FeedSourceInput): FeedErrorKind | null {
  let failure: FailedCheck | null = null;
  let success = Number.NEGATIVE_INFINITY;
  for (const s of input.signers) {
    if (s.last_failure !== null && (failure === null || s.last_failure.at_ms > failure.at_ms))
      failure = s.last_failure;
    if (s.last_success_at_ms !== null) success = Math.max(success, s.last_success_at_ms);
  }
  return failure !== null && failure.at_ms > success ? errorKind(failure) : null;
}

function hhmm(min: number): string {
  return `${String(Math.floor(min / 60)).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}`;
}

function render(input: FeedSourceInput, nowMs: number, markets: MarketOut[]): string {
  const checked = input.signers.reduce<number | null>(
    (m, s) =>
      s.last_checked_at_ms === null
        ? m
        : m === null
          ? s.last_checked_at_ms
          : Math.max(m, s.last_checked_at_ms),
    null,
  );
  const pins: Record<string, unknown> = {};
  for (const m of markets)
    pins[m.key] = m.reported
      ? {
          market_id: m.market_id,
          days: m.days,
          total_mm_reported: m.total_mm_agreed,
          ...(m.so_far === undefined ? {} : { so_far: m.so_far }),
          ...(m.hours === undefined ? {} : { hours: m.hours }),
          notes: m.notes,
        }
      : {
          market_id: m.market_id,
          days: m.days,
          total_mm_agreed: m.total_mm_agreed,
          notes: m.notes,
        };
  const p = input.powscout;
  const powscout =
    p === null || nowMs - p.at_ms > FEED_FINAL_KEEP_MS
      ? null
      : { value_mm: p.value_mm, value_text: cut(p.value_text, FEED_TEXT_MAX), at: iso(p.at_ms) };
  return JSON.stringify({
    v: 1,
    display_only: true,
    source_id: input.source.id,
    generated_at: iso(nowMs),
    latest: latestOut(input),
    last_error_kind: lastErrorKind(input),
    last_checked_at: checked === null ? null : iso(checked),
    typical_update_local: input.learned === null ? null : hhmm(input.learned.median_min),
    tz: input.source.tz,
    ...(input.depth === undefined
      ? {}
      : {
          metric: "DEPTH_GAIN",
          depth_now:
            input.depth.depth_now === null
              ? null
              : { mm: input.depth.depth_now.mm, at: iso(input.depth.depth_now.at_ms) },
        }),
    pins_by_market: pins,
    powscout,
  });
}

export function sourceFeedText(input: FeedSourceInput, nowMs: number): string {
  const shown = input.markets
    .filter((m) =>
      m.final_seen_at_ms === null
        ? OPEN_STATUS.has(m.status)
        : nowMs <= m.final_seen_at_ms + FEED_FINAL_KEEP_MS,
    )
    .sort((a, b) => cmp(a.market, b.market));
  let outs = shown.map((m) => marketOut(input, m, nowMs));
  const fits = (): string | null => {
    const t = render(input, nowMs, outs);
    return Buffer.byteLength(t, "utf8") <= FEED_MAX_BYTES ? t : null;
  };
  let text = fits();
  if (text !== null) return text;
  // 0. Hourly readings (display only, §13.3b "hours"): halve every market's list, oldest half first, until it fits or
  //    every list is empty.
  for (;;) {
    let trimmed = false;
    for (const o of outs) {
      if (o.hours === undefined || o.hours.length === 0) continue;
      o.hours = o.hours.slice(Math.ceil(o.hours.length / 2));
      trimmed = true;
    }
    if (!trimmed) break;
    text = fits();
    if (text !== null) return text;
  }
  // 1. Final markets, oldest final_seen_at first.
  const finals = outs
    .filter((o) => o.final_seen_at_ms !== null)
    .sort((a, b) => (a.final_seen_at_ms ?? 0) - (b.final_seen_at_ms ?? 0) || cmp(a.key, b.key));
  for (const f of finals) {
    outs = outs.filter((o) => o !== f);
    text = fits();
    if (text !== null) return text;
  }
  // 2. Notes, one at a time, round-robin over the markets in key order, oldest note first.
  for (;;) {
    let removed = false;
    for (const o of outs) {
      const keep = o.reported ? 1 : 0; // the hand-settlement note is never dropped
      if (o.notes.length <= keep) continue;
      o.notes.splice(keep, 1);
      removed = true;
      text = fits();
      if (text !== null) return text;
    }
    if (!removed) break;
  }
  throw new Error(`feed for source ${input.source.id} exceeds ${FEED_MAX_BYTES} bytes`);
}

const listed = (i: FeedSourceInput): boolean =>
  i.reported !== undefined
    ? (i.source.settlement === "manual" || i.source.metric === "DEPTH_GAIN") &&
      i.source.status === "enabled"
    : i.source.settlement === "auto" &&
      (i.source.status === "recording" || i.source.status === "enabled");

export function indexText(inputs: readonly FeedSourceInput[], nowMs: number): string {
  const sources = inputs
    .filter(listed)
    .sort((a, b) => a.source.id - b.source.id)
    .map((i) => ({
      source_id: i.source.id,
      file: `${i.source.id}.json`,
      name: i.display.name,
      place: i.display.place,
      region: i.display.region,
    }));
  return JSON.stringify({ v: 1, display_only: true, generated_at: iso(nowMs), sources });
}

function writeAtomic(
  dir: string,
  name: string,
  text: string,
  beforeRename?: (tmpPath: string, finalPath: string) => void,
): void {
  const fin = join(dir, name);
  const tmp = join(dir, `.${name}.tmp-${randomBytes(6).toString("hex")}`);
  const fd = openSync(tmp, "wx", 0o644);
  try {
    const buf = Buffer.from(text, "utf8");
    let off = 0;
    while (off < buf.length) off += writeSync(fd, buf, off, buf.length - off);
    fchmodSync(fd, 0o644);
    fsyncSync(fd);
    closeSync(fd);
  } catch (e) {
    try {
      closeSync(fd);
    } catch {
      // already closed
    }
    unlinkSync(tmp);
    throw e;
  }
  try {
    beforeRename?.(tmp, fin);
    renameSync(tmp, fin);
  } catch (e) {
    if (existsSync(tmp)) unlinkSync(tmp);
    throw e;
  }
}

export function writeFeed(
  dir: string,
  inputs: readonly FeedSourceInput[],
  nowMs: number,
  opts?: { beforeRename?: (tmpPath: string, finalPath: string) => void },
): void {
  const mine = inputs.filter(listed).sort((a, b) => a.source.id - b.source.id);
  // Render everything first: a feed that does not fit writes nothing.
  const files = mine.map((i) => ({ name: `${i.source.id}.json`, text: sourceFeedText(i, nowMs) }));
  const index = indexText(mine, nowMs);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o755 });
  chmodSync(dir, 0o755);
  for (const f of files) writeAtomic(dir, f.name, f.text, opts?.beforeRename);
  writeAtomic(dir, "index.json", index, opts?.beforeRename);
  try {
    const dfd = openSync(dir, "r");
    try {
      fsyncSync(dfd);
    } finally {
      closeSync(dfd);
    }
  } catch {
    // directory fsync is best effort
  }
}
