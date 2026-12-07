// docs/webapp.md §3.7 (W17): "Snow so far" from the oracle's per-source feed files. Untrusted display
// data; this module only reads files (no sockets, no network). Two feed directories (D39): the checkers'
// feed (auto sources) and the keyless display recorder's feed (manual sources). The recorder parses
// untrusted web pages, so every entry is lstat'ed, opened without following links and size-capped.
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  readdirSync,
} from "node:fs";
import { join } from "node:path";
import { silentLogger, type Logger } from "../../common/src/log.ts";
import type { Phase } from "./phase.ts";

const MAX_FILE_BYTES = 256 * 1024;
const MIN_REREAD_MS = 30_000;
const STALE_S = 10_800;
const LIVE_MM = 100;
const LIVE_AGE_S = 86_400;
const MAX_DAILY_MM = 2_000;
const MAX_FILES = 1_000;
const ERROR_KINDS = ["http", "schema", "date", "stale_stamp", "robots", "bot_wall"] as const;
/** Day statuses each feed may write (oracle.md §13.3, §13.3a): the recorder never locks a day. */
const KIND_STATUSES: Record<FeedKind, readonly string[]> = {
  checkers: ["locked", "pending", "disagree", "missing"],
  recorder: ["reported", "pending", "missing"],
};

/** oracle.md §13.3a: every recorder market entry carries this note. */
export const RECORDER_NOTE = "display only; this market settles by hand";
/** The note of an automatic depth-gain source's recorder feed (oracle.md §20.14, R8). */
export const RECORDER_NOTE_AUTO = "display only; this market settles automatically";

/** "checkers": /var/lib/pow-oracle-feed (auto sources). "recorder": the display recorder (manual sources). */
export type FeedKind = "checkers" | "recorder";
export interface FeedDir {
  dir: string;
  kind: FeedKind;
}

export interface FeedLatest {
  day: string;
  mm: number;
  value_text: string;
  period: string;
  stamp_as_printed: string | null;
  /** unix seconds; null when the page prints no time */
  stamp_utc: number | null;
  fetched_at: number;
  checkers_agreeing: number;
}
export interface FeedPins {
  market_id: string;
  days: {
    day: string;
    mm: number | null;
    agreeing_checkers: number;
    status: "locked" | "pending" | "disagree" | "missing" | "reported";
    /** Depth feeds (§13.3b): the day's two depth anchors, when both are known. */
    start_mm?: number;
    end_mm?: number;
  }[];
  /** total_mm_agreed (checkers: locked days) or total_mm_reported (recorder: reported days) */
  total_mm: number;
  /** Depth feeds (§13.3b): provisional total incl. the open measuring day; null when absent or malformed. */
  so_far_provisional_mm: number | null;
  /** Depth feeds: the open measuring day's start anchor (with a valid so_far only). */
  so_far_start: { at: number; mm: number } | null;
  /** Depth feeds (2026-12-05): the station's hourly depth readings in the window; null when absent or malformed. */
  hours: { at: number; mm: number }[] | null;
  notes: string[];
}
export interface FeedFile {
  kind: FeedKind;
  source_id: number;
  generated_at: number;
  latest: FeedLatest | null;
  last_error_kind: (typeof ERROR_KINDS)[number] | null;
  last_checked_at: number;
  typical_update_local: string | null;
  tz: string;
  /** keyed by market pubkey (base58) */
  pins_by_market: Map<string, FeedPins>;
  powscout: { value_mm: number; value_text: string; at: number } | null;
  /** Depth feeds (§13.3b): the station's latest snow depth; null when absent or malformed (display only). */
  depth_now: { mm: number; at: number } | null;
  /** true only when the file says `metric: "DEPTH_GAIN"` */
  depth_metric: boolean;
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const own = (o: Obj, k: string): unknown => (Object.hasOwn(o, k) ? o[k] : undefined);
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]00:00)$/;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

class Bad extends Error {}
function iso(v: unknown): number {
  if (typeof v !== "string" || !ISO_RE.test(v)) throw new Bad();
  const ms = Date.parse(v);
  if (!Number.isFinite(ms)) throw new Bad();
  return Math.floor(ms / 1000);
}
function day(v: unknown): string {
  if (typeof v !== "string" || !DAY_RE.test(v) || !Number.isFinite(Date.parse(`${v}T00:00:00Z`)))
    throw new Bad();
  return v;
}
function int(v: unknown, min: number, max: number): number {
  if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) throw new Bad();
  return v;
}
function text(v: unknown, max: number): string {
  if (typeof v !== "string" || v.length > max) throw new Bad();
  return v;
}

function parseLatest(v: unknown, kind: FeedKind): FeedLatest | null {
  if (v === null) return null;
  if (!isObj(v)) throw new Bad();
  const period = own(v, "period");
  if (
    period !== "24h" &&
    period !== "day" &&
    !(typeof period === "string" && /^fixed \d{2}:\d{2}-\d{2}:\d{2}$/.test(period))
  )
    throw new Bad();
  if (own(v, "parse_ok") !== true) throw new Bad();
  const sap = own(v, "stamp_as_printed");
  const su = own(v, "stamp_utc");
  return {
    day: day(own(v, "day")),
    mm: int(own(v, "mm"), 0, MAX_DAILY_MM),
    value_text: text(own(v, "value_text"), 40),
    period,
    stamp_as_printed: sap === null ? null : text(sap, 40),
    stamp_utc: su === null ? null : iso(su),
    fetched_at: iso(own(v, "fetched_at")),
    checkers_agreeing:
      kind === "recorder"
        ? int(own(v, "checkers_agreeing"), 0, 0)
        : int(own(v, "checkers_agreeing"), 1, 3),
  };
}

/** §20.3: a daily rise under 20 mm counts as 0; above 1000 mm the day is broken (no so_far). */
const SO_FAR_FLOOR_MM = 20;
const SO_FAR_MAX_RISE_MM = 1000;

/** The open measuring day's start anchor of a valid so_far (null otherwise). */
function soFarStart(v: unknown): { at: number; mm: number } | null {
  try {
    if (!isObj(v)) return null;
    return { at: iso(own(v, "start_at")), mm: int(own(v, "start_mm"), 0, MAX_DEPTH_MM) };
  } catch {
    return null;
  }
}

/** A window of up to 31 days, hourly, plus the start. */
const MAX_HOURS = 24 * 31 + 1;
/** 2026-12-05 `hours`: [{at, mm}] ascending by at; strict, any malformation reads as none (no line), never an error. */
function parseHours(v: unknown): { at: number; mm: number }[] | null {
  try {
    if (!Array.isArray(v) || v.length > MAX_HOURS) return null;
    let prev = -Infinity;
    return v.map((h: unknown) => {
      if (!isObj(h)) throw new Bad();
      const at = iso(own(h, "at"));
      if (at <= prev) throw new Bad();
      prev = at;
      return { at, mm: int(own(h, "mm"), 0, MAX_DEPTH_MM) };
    });
  } catch {
    return null;
  }
}

/** §13.3b `so_far`: strict; any malformation (or absence, in older feeds) reads as none, never as zero. */
function parseSoFar(v: unknown, totalMm: number): number | null {
  try {
    if (!isObj(v)) return null;
    const startAt = iso(own(v, "start_at"));
    const nowAt = iso(own(v, "now_at"));
    const startMm = int(own(v, "start_mm"), 0, MAX_DEPTH_MM);
    const nowMm = int(own(v, "now_mm"), 0, MAX_DEPTH_MM);
    const open = int(own(v, "open_day_mm"), 0, MAX_DAILY_MM);
    const prov = int(own(v, "provisional_mm"), open, Number.MAX_SAFE_INTEGER);
    if (own(v, "provisional") !== true || nowAt < startAt) return null;
    // consistency (§13.3b): the open day is the floored rise, at most 1000 mm, and the total adds up
    const rise = nowMm - startMm;
    if (rise > SO_FAR_MAX_RISE_MM) return null;
    if (open !== (rise < SO_FAR_FLOOR_MM ? 0 : rise)) return null;
    if (prov !== totalMm + open) return null;
    return prov;
  } catch {
    return null;
  }
}

function parsePins(v: unknown, kind: FeedKind): FeedPins {
  if (!isObj(v)) throw new Bad();
  const marketId = own(v, "market_id");
  if (typeof marketId !== "string" || !/^[0-9]{1,20}$/.test(marketId)) throw new Bad();
  const days = own(v, "days");
  const notes = own(v, "notes") ?? [];
  if (!Array.isArray(days) || days.length > 400 || !Array.isArray(notes) || notes.length > 10)
    throw new Bad();
  const totalMm = int(
    own(v, kind === "recorder" ? "total_mm_reported" : "total_mm_agreed"),
    0,
    Number.MAX_SAFE_INTEGER,
  );
  return {
    market_id: marketId,
    days: days.map((d: unknown) => {
      if (!isObj(d)) throw new Bad();
      const status = own(d, "status");
      if (typeof status !== "string" || !KIND_STATUSES[kind].includes(status)) throw new Bad();
      const mm = own(d, "mm");
      const out: FeedPins["days"][number] = {
        day: day(own(d, "day")),
        mm: mm === null ? null : int(mm, 0, MAX_DAILY_MM),
        agreeing_checkers: int(own(d, "agreeing_checkers"), 0, kind === "recorder" ? 0 : 3),
        status: status as FeedPins["days"][number]["status"],
      };
      // optional depth anchors: kept only when both are whole depths (display only; a bad pair is just dropped)
      const a = own(d, "start_mm");
      const b = own(d, "end_mm");
      if (
        kind === "recorder" &&
        Number.isInteger(a) &&
        Number.isInteger(b) &&
        (a as number) >= 0 &&
        (b as number) >= 0 &&
        (a as number) <= MAX_DEPTH_MM &&
        (b as number) <= MAX_DEPTH_MM
      ) {
        out.start_mm = a as number;
        out.end_mm = b as number;
      }
      return out;
    }),
    total_mm: totalMm,
    so_far_provisional_mm: kind === "recorder" ? parseSoFar(own(v, "so_far"), totalMm) : null,
    so_far_start:
      kind === "recorder" && parseSoFar(own(v, "so_far"), totalMm) !== null
        ? soFarStart(own(v, "so_far"))
        : null,
    hours: kind === "recorder" ? parseHours(own(v, "hours")) : null,
    notes: (() => {
      const out = notes.map((n: unknown) => text(n, 200));
      if (kind === "recorder" && !out.includes(RECORDER_NOTE) && !out.includes(RECORDER_NOTE_AUTO))
        throw new Bad();
      return out;
    })(),
  };
}

/**
 * Schema v1 check of one feed file (`sourceId` = the file name's id). null on any top-level
 * failure; an invalid `pins_by_market` entry drops only that entry. Never throws.
 */
export function parseFeedFile(
  json: unknown,
  sourceId: number,
  kind: FeedKind = "checkers",
): FeedFile | null {
  try {
    if (!isObj(json)) return null;
    if (own(json, "v") !== 1 || own(json, "display_only") !== true) return null;
    if (own(json, "source_id") !== sourceId) return null;
    const lek = own(json, "last_error_kind");
    if (lek !== null && !ERROR_KINDS.includes(lek as never)) return null;
    const tul = own(json, "typical_update_local");
    if (tul !== null && !(typeof tul === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(tul)))
      return null;
    const tz = own(json, "tz");
    if (typeof tz !== "string" || tz === "" || tz.length > 64) return null;
    const pinsRaw = own(json, "pins_by_market");
    if (!isObj(pinsRaw)) return null;
    const pins = new Map<string, FeedPins>();
    for (const [k, v] of Object.entries(pinsRaw)) {
      if (k.length > 64) continue;
      try {
        pins.set(k, parsePins(v, kind));
      } catch {
        /* drop only this entry */
      }
    }
    const ps = own(json, "powscout");
    let powscout: FeedFile["powscout"] = null;
    if (ps !== null) {
      if (!isObj(ps)) return null;
      powscout = {
        value_mm: int(own(ps, "value_mm"), 0, 100_000),
        value_text: text(own(ps, "value_text"), 40),
        at: iso(own(ps, "at")),
      };
    }
    // Depth feeds only (§13.3b): a bad depth_now leaves the depth unknown, never drops the file.
    let depthNow: FeedFile["depth_now"] = null;
    try {
      const dn = own(json, "depth_now");
      if (dn !== undefined && dn !== null) {
        if (!isObj(dn)) throw new Bad();
        depthNow = { mm: int(own(dn, "mm"), 0, MAX_DEPTH_MM), at: iso(own(dn, "at")) };
      }
    } catch {
      depthNow = null;
    }
    return {
      kind,
      source_id: sourceId,
      generated_at: iso(own(json, "generated_at")),
      latest: parseLatest(own(json, "latest"), kind),
      last_error_kind: lek as FeedFile["last_error_kind"],
      last_checked_at: iso(own(json, "last_checked_at")),
      typical_update_local: tul,
      tz,
      pins_by_market: pins,
      powscout,
      depth_now: depthNow,
      depth_metric: own(json, "metric") === "DEPTH_GAIN",
    };
  } catch {
    return null;
  }
}

/**
 * Reads a regular file of at most `max` bytes without following a symlink: lstat must say regular
 * file, the open refuses links (O_NOFOLLOW) and never blocks on a FIFO (O_NONBLOCK), fstat of the
 * opened file must again say regular file, and at most max+1 bytes are ever read.
 * "too_large" | "not_regular" | Buffer.
 */
function readRegularCapped(path: string, max: number): Buffer | "too_large" | "not_regular" {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) return "not_regular";
    if (st.size > max) return "too_large";
    const buf = Buffer.alloc(max + 1);
    let n = 0;
    while (n < buf.length) {
      const got = readSync(fd, buf, n, buf.length - n, null);
      if (got === 0) break;
      n += got;
    }
    return n > max ? "too_large" : buf.subarray(0, n);
  } finally {
    closeSync(fd);
  }
}

/**
 * Reads `<dir>/<source_id>.json` from each feed directory (D39: the checkers' feed and the display
 * recorder's feed). Only regular files named `<number>.json` are read (index.json and anything else is
 * ignored); symlinks, directories and FIFOs are skipped. A file is re-read at most every 30 s and only
 * when it changed; an oversized or malformed file keeps the previous good copy (`warn` log). A source
 * present in more than one directory is ambiguous and shown as having no feed (`warn` log).
 */
export function createReadingsReader(
  feedDirs: string | readonly FeedDir[],
  opts: { now?: () => number; logger?: Logger } = {},
) {
  const dirs: readonly FeedDir[] =
    typeof feedDirs === "string" ? [{ dir: feedDirs, kind: "checkers" }] : feedDirs;
  const now = opts.now ?? Date.now;
  const logger = opts.logger ?? silentLogger;
  type Entry = { key: string; readAtMs: number; file: FeedFile | null };
  const feeds = dirs.map((d) => ({ ...d, state: new Map<number, Entry>() }));
  type Feed = (typeof feeds)[number];
  /** source_id -> index of the directory that listed it on the last refresh; -1 = listed by several */
  let where = new Map<number, number>();
  let warnedBoth = "";

  function refreshOne({ dir, kind, state }: Feed, id: number, name: string): void {
    const path = join(dir, name);
    let lst;
    try {
      lst = lstatSync(path);
    } catch {
      return;
    }
    const key = `${lst.dev}:${lst.ino}:${lst.mtimeMs}:${lst.size}`;
    const prev = state.get(id);
    if (!lst.isFile()) {
      // Warn at most once per entry and per 30 s, never on every poll; any earlier good copy is kept.
      const badKey = `bad:${lst.dev}:${lst.ino}`;
      const t0 = now();
      if (prev && (prev.key === badKey || t0 - prev.readAtMs < MIN_REREAD_MS)) return;
      logger.warn("feed_file_rejected", { source_id: id, kind, reason: "not_regular" });
      state.set(id, { key: badKey, readAtMs: t0, file: prev?.file ?? null });
      return;
    }
    const t = now();
    if (prev && (prev.key === key || t - prev.readAtMs < MIN_REREAD_MS)) return;
    const next: Entry = { key, readAtMs: t, file: prev?.file ?? null };
    state.set(id, next);
    if (lst.size > MAX_FILE_BYTES) {
      logger.warn("feed_file_rejected", { source_id: id, kind, reason: "too_large" });
      return;
    }
    let parsed: FeedFile | null = null;
    try {
      const got = readRegularCapped(path, MAX_FILE_BYTES);
      if (typeof got === "string") {
        logger.warn("feed_file_rejected", { source_id: id, kind, reason: got });
        return;
      }
      parsed = parseFeedFile(JSON.parse(got.toString("utf8")), id, kind);
    } catch {
      parsed = null;
    }
    if (parsed === null) {
      logger.warn("feed_file_rejected", { source_id: id, kind, reason: "schema" });
      return;
    }
    next.file = parsed;
  }

  return {
    refresh(): void {
      const seen = new Map<number, number>();
      feeds.forEach((feed, di) => {
        let names: string[];
        try {
          names = readdirSync(feed.dir);
        } catch {
          return;
        }
        let n = 0;
        for (const name of names) {
          const m = /^([0-9]{1,5})\.json$/.exec(name);
          if (!m) continue;
          if (++n > MAX_FILES) break;
          const id = Number(m[1]);
          seen.set(id, seen.has(id) && seen.get(id) !== di ? -1 : di);
          refreshOne(feed, id, name);
        }
      });
      const both = [...seen].filter(([, di]) => di === -1).map(([id]) => id);
      // Ambiguous sources lose every cached copy, so nothing comes back once they leave a directory.
      for (const id of both) for (const { state } of feeds) state.delete(id);
      const sig = both.join(",");
      if (sig !== warnedBoth && both.length > 0)
        logger.warn("feed_source_in_both_dirs", { source_ids: sig });
      warnedBoth = sig;
      where = seen;
    },
    current(sourceId: number): FeedFile | null {
      const di = where.get(sourceId);
      if (di === -1) return null;
      if (di !== undefined) return feeds[di]?.state.get(sourceId)?.file ?? null;
      // No longer listed anywhere: keep the last good copy (it goes stale by its own timestamp).
      for (const { state } of feeds) {
        const f = state.get(sourceId)?.file;
        if (f) return f;
      }
      return null;
    },
  };
}

export type ReadingsReader = ReturnType<typeof createReadingsReader>;

export type SnowStatus =
  "reported" | "waiting_first_report" | "feed_stale" | "feed_unavailable" | "settled";

export interface SnowSoFar {
  status: SnowStatus;
  window_total_mm: number | null;
  days_reported: number;
  days_in_window: number | null;
  latest: {
    value_mm: number;
    day: string;
    /** null when the page prints no time */
    page_updated_at: number | null;
    fetched_at: number;
    /** verbatim from the resort's page (plain text, never HTML) */
    value_text: string;
    stamp_as_printed: string | null;
    /** the latest day's pin is pending, disagree or absent (§13 ruling 2); always false for a
     *  hand-settled market (nothing is ever locked there) */
    not_locked: boolean;
  } | null;
  /** D39: the numbers come from the display recorder; the market settles by hand, not by checkers */
  settles_by_hand: boolean;
  source_name: string;
  usual_update_local: string | null;
  base_depth_mm: number | null;
  powscout: { value_mm: number; stamp: number } | null;
  feed_generated_at: number | null;
  is_live: boolean;
  /** Counted window days with their numbers, in window order (display only: the bar's per-day chips). */
  days: { day: string; mm: number }[];
  /** Depth markets: the station's latest snow depth while fresh (DEPTH_NOW_MAX_AGE_S), else null. */
  depth_now_mm: number | null;
  /** When that reading was taken (unix s), with depth_now_mm; null when it is null. */
  depth_now_at: number | null;
  /** Depth markets: window_total_mm includes the open measuring day (a provisional "so far"); false elsewhere. */
  provisional: boolean;
  /** Depth markets: the "measured so far" line on the forecast chart (measuredLine); null when there is none. */
  measured: Measured | null;
}

/** The "measured so far" line. Derived numbers only (never a raw depth or anything naming the
 *  station), so it is public while the market is open. line: [unix s, mm so far] from the window start to the last
 *  reading (at most the window end); marks: one per counted day at its end, the official numbers (the day chips). */
export interface Measured {
  line: [number, number][];
  marks: { day: string; at: number; mm: number; total_mm: number }[];
}

/** §20.3: the same rule as the totals: a day's rise under 20 mm counts 0, a fall counts 0, over 1000 mm is broken. */
function riseMm(fromMm: number, toMm: number): number | null {
  const r = toMm - fromMm;
  if (r > SO_FAR_MAX_RISE_MM) return null;
  return r < SO_FAR_FLOOR_MM ? 0 : r;
}

/**
 * The line by the settlement rule, hour by hour: the counted days before the reading's day, plus that day's rise from
 * its start anchor so far. At each counted day's end it is exactly the official total (the marks), and at the latest
 * reading of the open day exactly the provisional total, so it never disagrees with "so far" or the chips. A reading
 * in a day without a known start anchor (or a broken one) is left out. null: not a depth feed, no hours, or the
 * window has not started.
 *
 * It never goes down (settling snow made it wiggle): each hour holds the day's highest rise so far,
 * capped by the day's own end (its official number, or for a day without one its latest reading), so the day still
 * ends exactly on the chip and the open day on the provisional total.
 */
export function measuredLine(
  windowDays: readonly { date: string; start: number; end: number }[] | null,
  pins: FeedPins | null,
  nowS: number,
): Measured | null {
  // no readings: no line (never a straight guess between the day marks)
  if (!windowDays || windowDays.length === 0 || !pins?.hours || pins.hours.length === 0)
    return null;
  const first = windowDays[0] as { start: number };
  const lastEnd = (windowDays.at(-1) as { end: number }).end;
  if (nowS <= first.start) return null;
  const counted = new Map(
    pins.days.filter((d) => d.status === "reported" && d.mm !== null).map((d) => [d.day, d]),
  );
  const marks: Measured["marks"] = [];
  const anchors: (number | null)[] = [];
  const before: number[] = [];
  let total = 0;
  for (const w of windowDays) {
    before.push(total);
    const c = counted.get(w.date);
    anchors.push(
      c?.start_mm ??
        (pins.so_far_start && pins.so_far_start.at === w.start ? pins.so_far_start.mm : null),
    );
    if (c && w.end <= nowS) {
      total += c.mm as number;
      marks.push({ day: w.date, at: w.end, mm: c.mm as number, total_mm: total });
    }
  }
  const rises: { at: number; k: number; r: number }[] = [];
  for (const h of pins.hours) {
    if (h.at <= first.start || h.at > Math.min(nowS, lastEnd)) continue;
    const k = windowDays.findIndex((w) => h.at > w.start && h.at <= w.end);
    const anchor = anchors[k];
    if (k < 0 || anchor === null || anchor === undefined) continue;
    const r = riseMm(anchor, h.mm);
    if (r !== null) rises.push({ at: h.at, k, r });
  }
  // each day's cap: its official number, else its latest reading (the hours are ascending, so the last one wins)
  const cap = new Map<number, number>();
  for (const x of rises) cap.set(x.k, x.r);
  for (const mk of marks)
    cap.set(
      windowDays.findIndex((w) => w.date === mk.day),
      mk.mm,
    );
  const pts = new Map<number, number>([[first.start, 0]]);
  const high = new Map<number, number>();
  for (const x of rises) {
    const h = Math.max(high.get(x.k) ?? 0, x.r);
    high.set(x.k, h);
    pts.set(x.at, (before[x.k] as number) + Math.min(h, cap.get(x.k) as number));
  }
  for (const mk of marks) pts.set(mk.at, mk.total_mm); // the official numbers win at the day ends
  const line = [...pts.entries()].sort((a, b) => a[0] - b[0]);
  return line.length > 1 ? { line, marks } : null;
}

/** "On the ground now" only while the depth reading is at most 36 h old. */
const DEPTH_NOW_MAX_AGE_S = 36 * 3_600;
/** A depth above 50 m is not a reading. */
const MAX_DEPTH_MM = 50_000;

const SETTLED_PHASES: readonly Phase[] = [
  "result_in",
  "challenged",
  "settled_yes",
  "settled_no",
  "called_off",
];

/** §3.7: always one of the five statuses; feed and PowScout numbers are display only. */
export function snowSoFar(
  m: {
    phase: Phase;
    source_id: number;
    address: string;
    market_id: string;
    window_days: { date: string; start?: number; end?: number }[] | null;
  },
  sourceName: string,
  feed: FeedFile | null,
  nowS: number,
): SnowSoFar {
  const out: SnowSoFar = {
    status: "feed_unavailable",
    window_total_mm: null,
    days_reported: 0,
    days_in_window: m.window_days?.length ?? null,
    latest: null,
    source_name: sourceName,
    usual_update_local: feed?.typical_update_local ?? null,
    base_depth_mm: null, // not in feed v1, so "Base" is never shown
    powscout: null,
    feed_generated_at: feed?.generated_at ?? null,
    is_live: false,
    settles_by_hand:
      feed?.kind === "recorder" && !(pinsOf(feed, m)?.notes.includes(RECORDER_NOTE_AUTO) ?? false),
    days: [],
    provisional: false,
    measured: null,
    depth_now_mm:
      feed?.depth_now && nowS - feed.depth_now.at <= DEPTH_NOW_MAX_AGE_S ? feed.depth_now.mm : null,
    depth_now_at:
      feed?.depth_now && nowS - feed.depth_now.at <= DEPTH_NOW_MAX_AGE_S ? feed.depth_now.at : null,
  };
  const windowSet = m.window_days ? new Set(m.window_days.map((d) => d.date)) : null;
  const pins = feed ? pinsOf(feed, m) : null;
  const counted = countedStatus(feed);
  const pinDays = (pins?.days ?? []).filter((d) => windowSet === null || windowSet.has(d.day));
  const locked = pinDays.filter((d) => d.status === counted && d.mm !== null);
  out.days_reported = locked.length;
  const order = new Map((m.window_days ?? []).map((d, i) => [d.date, i]));
  out.days = locked
    .map((d) => ({ day: d.day, mm: d.mm as number }))
    .sort((a, b) => (order.get(a.day) ?? 0) - (order.get(b.day) ?? 0));
  // depth recorder feeds only; before the window: none; after close: the whole window
  if (
    feed?.kind === "recorder" &&
    feed.depth_metric &&
    m.window_days &&
    "start" in (m.window_days[0] ?? {})
  )
    out.measured = measuredLine(
      m.window_days as { date: string; start: number; end: number }[],
      pins,
      nowS,
    );

  if (SETTLED_PHASES.includes(m.phase)) return { ...out, status: "settled" };
  if (!feed) return out;

  const latest = feed.latest;
  const latestInWindow = latest !== null && windowSet !== null && windowSet.has(latest.day);
  const hasWindowDay =
    pinDays.some((d) => d.status === counted || d.status === "pending") || latestInWindow;
  out.latest = latest
    ? {
        value_mm: latest.mm,
        day: latest.day,
        page_updated_at: latest.stamp_utc,
        fetched_at: latest.fetched_at,
        value_text: latest.value_text,
        stamp_as_printed: latest.stamp_as_printed,
        not_locked:
          feed.kind === "checkers" &&
          pins?.days.find((d) => d.day === latest.day)?.status !== "locked",
      }
    : null;
  out.powscout = feed.powscout
    ? { value_mm: feed.powscout.value_mm, stamp: feed.powscout.at }
    : null;
  // §13.3b: a depth recorder feed's provisional so_far (open market only) is the shown total
  const provisional =
    (m.phase === "open" || m.phase === "paused") && feed.kind === "recorder" && feed.depth_metric
      ? (pins?.so_far_provisional_mm ?? null)
      : null;
  // a provisional total is always marked provisional, also when the feed is stale
  if (provisional !== null) {
    out.window_total_mm = provisional;
    out.provisional = true;
  } else if (hasWindowDay) out.window_total_mm = locked.reduce((s, d) => s + (d.mm ?? 0), 0);

  const stale =
    nowS - feed.generated_at > STALE_S || (latest === null && feed.last_error_kind !== null);
  if (stale) return { ...out, status: "feed_stale" };
  if (!hasWindowDay && provisional === null) return { ...out, status: "waiting_first_report" };
  out.status = "reported";
  out.is_live =
    m.phase === "open" &&
    latestInWindow &&
    latest.mm >= LIVE_MM &&
    latest.stamp_utc !== null &&
    nowS - latest.stamp_utc <= LIVE_AGE_S;
  return out;
}

/** The day status that counts toward the total: "locked" (checkers) or "reported" (display recorder). */
function countedStatus(feed: FeedFile | null): "locked" | "reported" {
  return feed?.kind === "recorder" ? "reported" : "locked";
}

/**
 * This market's entry in `pins_by_market`: keyed by market address (base58), and its `market_id`
 * field must be this market's id; anything else is ignored.
 */
export function pinsOf(feed: FeedFile, m: { address: string; market_id: string }): FeedPins | null {
  const p = feed.pins_by_market.get(m.address);
  return p && p.market_id === m.market_id ? p : null;
}

/**
 * §13 ruling 3: for a called-off market, the first window day the feed has no locked (recorder:
 * reported) value for
 * (null when unknown: no window days or no feed).
 */
export function neverReportedDay(
  m: { address: string; market_id: string; window_days: { date: string }[] | null },
  feed: FeedFile | null,
): string | null {
  if (!m.window_days || !feed) return null;
  const pins = pinsOf(feed, m);
  const counted = countedStatus(feed);
  const locked = new Set(
    pins ? pins.days.filter((d) => d.status === counted).map((d) => d.day) : [],
  );
  return m.window_days.find((d) => !locked.has(d.date))?.date ?? null;
}
