// Pins: "the first complete report counts" (docs/oracle.md §4.1, §3.4 item 3a, §3.5 gaps). A pinned day never
// changes (O2); a later different value is a revision plus one alert; a missing, undated, intraday or not-final
// value never pins (O3); a pin is written only for an archived body (O11). One `ingest` is one transaction.
// Depth stations (docs/oracle.md §20.14.3): a round is one snapshot; each day boundary it reaches (+120 min) is
// resolved by `resolveAnchor` (the one function `depth-anchors` uses); the first qualifying snapshot that yields a
// depth pins the ANCHOR, and a day pin is derived from two pinned anchors. Anchors and day pins are per source.
// `depth_seen` and the depth alerts are alerts only: nothing here reads them to pin (O50). Depth data comes only
// through depth.ts, depth-snapshots.ts and the adapter's parse (O49).
import { chmodSync, closeSync, existsSync, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parserFor } from "./adapter.ts";
import type { DayValue, DepthRound } from "./adapter.ts";
import type { Archive } from "./archive.ts";
import {
  dayEndMs,
  depthBoundaries,
  insideWindow,
  localInstantMs,
  localMinuteOfDay,
} from "./schedule.ts";
import type { UpdateWindow } from "./schedule.ts";
import { civilFromDays, daysFromCivil, wallSeconds } from "./days.ts";
import { ANCHOR_WINDOW_MS, dayRise } from "./depth.ts";
import { resolveAnchor } from "./depth-snapshots.ts";
import { meteofranceObsRoundFor, meteofranceObsRoundInput } from "./meteofrance-round.ts";
import type { Snapshot } from "./depth-snapshots.ts";
import { isSwobNetwork, type SourceEntry } from "./sources.ts";

export interface Pin {
  source_id: number;
  day: string;
  mm: number;
  fetch_id: number;
  body_sha256: string;
  parser_id: string;
  pinned_at_ms: number;
  after_gap: boolean;
  slot_ms: number; // the scheduled slot of the pinning fetch row (its fetched_at_ms when it has none), §4.8
  // §19.1b: the scheduled slot of the snapshot that made this a pin (the confirming snapshot of a resort page;
  // equal to slot_ms for series feeds). The backup deadline compares this slot, never slot_ms.
  confirmed_slot_ms: number;
  bodies: string[]; // sha256 of every contributing row, ascending fetch id, no duplicates; body_sha256 is [0]
  /** Depth day pins only (§20.14.3): the two anchors the day's rise was made from. */
  start_mm?: number;
  end_mm?: number;
}
/** The pinned depth at one day boundary of a depth station (§20.14.3). */
export interface AnchorPin {
  source_id: number;
  anchor_ms: number;
  mm: number;
  n_valid: number;
  used: [number, number][]; // [at_ms, mm] of the readings that gave the median
  capture_ms: number;
  fetch_id: number;
  body_sha256: string;
  bodies: string[];
  parser_id: string;
  slot_ms: number;
  confirmed_slot_ms: number;
  after_gap: boolean;
  pinned_at_ms: number;
}
export interface AnchorRevision {
  source_id: number;
  anchor_ms: number;
  mm: number;
  fetch_id: number;
}
export interface Revision {
  source_id: number;
  day: string;
  mm: number;
  stamp: string | null;
  fetch_id: number;
}
export type PinAlert =
  | { kind: "source_revision"; subject: string; source_id: number; day: string; mm: number }
  | { kind: "stale_value"; subject: string; source_id: number; day: string }
  | {
      kind: "depth_drop" | "depth_flat" | "depth_step";
      subject: string;
      source_id: number;
      at_ms: number;
    }
  | {
      // each its own kind and subject, so none is swallowed by another alert of the day (§20.14.7)
      kind: "depth_spread" | "depth_range" | "depth_cap";
      subject: string;
      source_id: number;
      at_ms: number;
    };
export type HoldReason =
  "not_final" | "lag" | "before_window" | "no_window" | "stale" | "unconfirmed";
export interface IngestResult {
  skipped: null | "duplicate" | "manual" | "clock_skew" | "parse_failed";
  pinned: Pin[];
  revisions: Revision[];
  held: { day: string; reason: HoldReason }[];
  alerts: PinAlert[];
}
export interface SeriesRow {
  raw_data_hash: string;
  market: string;
  series_text: string;
  fetch_ids: number[];
}
/** One row of the checker's sign log (docs/oracle.md §19.1 "Per-signer evidence directories"); never a signature. */
export interface SignLogRow {
  market: string;
  nonce: string; // decimal
  report_sha256: string;
  outcome: number;
  value_mm: number;
  raw_data_hash: string;
  answer: string; // "signed" or the refused check
  at_ms: number;
}
export interface IngestCtx {
  clockOk?: boolean;
  learned?: UpdateWindow | null;
  with?: number[];
  /**
   * Depth only: the slot of the round when it is not the slot of the row that carries the parse (a final Meteo-France
   * round made of readings fetched in an earlier slot, §20.22 ruling 10). It is the slot_ms / confirmed_slot_ms of a pin.
   */
  slotMs?: number;
  /**
   * Depth alerts only (§20.14.7): true while some non-final market's window `[window_start - 120 min,
   * window_end + 72 h]` covers the instant. Absent = covered. Never read by a pin.
   */
  cover?: (atMs: number) => boolean;
}
export interface PinStore {
  ingest(src: SourceEntry, archive: Archive, fetchId: number, ctx: IngestCtx): IngestResult;
  /**
   * Restart after a crash (§20.14.3, R13; depth sources only): ingests, oldest round first, every round whose
   * rows exist but whose first row is not in `ingested`, re-parsing from the archived bodies when its parse is
   * missing. A round with a pruned body is skipped and listed. Never re-pins.
   */
  reingestDepth(
    src: SourceEntry,
    archive: Archive,
    ctx?: { cover?: (atMs: number) => boolean; skipSlots?: ReadonlySet<number> },
  ): { ingested: number[]; skipped: { slot_ms: number; why: string }[]; alerts: PinAlert[] };
  getAnchor(sourceId: number, anchorMs: number): AnchorPin | undefined;
  listAnchors(sourceId: number): AnchorPin[];
  anchorRevisions(sourceId: number): AnchorRevision[];
  get(sourceId: number, day: string): Pin | undefined;
  list(sourceId: number): Pin[];
  revisions(sourceId: number): Revision[];
  alerts(): PinAlert[];
  putSeries(row: SeriesRow): void;
  getSeries(rawDataHash: string): SeriesRow[];
  seriesMarkets(): string[];
  /** The open (unconfirmed) run of a rolling value for a day, §19.7a item 1; undefined when none. */
  openRun(
    sourceId: number,
    day: string,
  ): { first_slot_ms: number; last_slot_ms: number } | undefined;
  appendSignLog(row: SignLogRow): void;
  signLog(market: string): SignLogRow[];
  close(): void;
}

/** Two consecutive equal snapshots of a rolling value must span this much slot time before it pins (§4.8). */
const CONFIRM_MS = 600_000;

type Row = Record<string, unknown>;

const toAnchor = (r: Row): AnchorPin => ({
  source_id: r["source_id"] as number,
  anchor_ms: r["anchor_ms"] as number,
  mm: r["mm"] as number,
  n_valid: r["n_valid"] as number,
  used: JSON.parse(r["used"] as string) as [number, number][],
  capture_ms: r["capture_ms"] as number,
  fetch_id: r["fetch_id"] as number,
  body_sha256: r["body_sha256"] as string,
  bodies: JSON.parse(r["bodies"] as string) as string[],
  parser_id: r["parser_id"] as string,
  slot_ms: r["slot_ms"] as number,
  confirmed_slot_ms: r["confirmed_slot_ms"] as number,
  after_gap: (r["after_gap"] as number) === 1,
  pinned_at_ms: r["pinned_at_ms"] as number,
});

/** `YYYY-MM-DDTHH:MMZ` (alert subjects, §20.14.7). */
const isoMin = (ms: number): string => `${new Date(ms).toISOString().slice(0, 16)}Z`;

const toPin = (r: Row): Pin => ({
  source_id: r["source_id"] as number,
  day: r["day"] as string,
  mm: r["mm"] as number,
  fetch_id: r["fetch_id"] as number,
  body_sha256: r["body_sha256"] as string,
  parser_id: r["parser_id"] as string,
  pinned_at_ms: r["pinned_at_ms"] as number,
  after_gap: (r["after_gap"] as number) === 1,
  slot_ms: r["slot_ms"] as number,
  confirmed_slot_ms: (r["confirmed_slot_ms"] as number | null) ?? (r["slot_ms"] as number),
  bodies: JSON.parse(r["bodies"] as string) as string[],
  ...(typeof r["start_mm"] === "number" ? { start_mm: r["start_mm"] } : {}),
  ...(typeof r["end_mm"] === "number" ? { end_mm: r["end_mm"] } : {}),
});

const empty = (skipped: IngestResult["skipped"]): IngestResult => ({
  skipped,
  pinned: [],
  revisions: [],
  held: [],
  alerts: [],
});

export function openPinStore(
  stateDir: string,
  opts: { signerIndex: number; now: () => number },
): PinStore {
  if (!existsSync(stateDir)) mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const dbPath = join(stateDir, "pins.sqlite");
  closeSync(openSync(dbPath, "a", 0o600));
  chmodSync(dbPath, 0o600);
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = FULL;
    CREATE TABLE IF NOT EXISTS pins (
      source_id INTEGER NOT NULL,
      day TEXT NOT NULL,
      mm INTEGER NOT NULL,
      fetch_id INTEGER NOT NULL,
      body_sha256 TEXT NOT NULL,
      parser_id TEXT NOT NULL,
      pinned_at_ms INTEGER NOT NULL,
      after_gap INTEGER NOT NULL,
      slot_ms INTEGER NOT NULL,
      bodies TEXT NOT NULL,
      PRIMARY KEY (source_id, day)
    );
    CREATE TABLE IF NOT EXISTS runs (
      source_id INTEGER NOT NULL,
      day TEXT NOT NULL,
      stamp TEXT NOT NULL,
      mm INTEGER NOT NULL,
      first_fetch_id INTEGER NOT NULL,
      first_slot_ms INTEGER NOT NULL,
      last_slot_ms INTEGER NOT NULL,
      last_fetch_id INTEGER NOT NULL DEFAULT 0,
      bodies TEXT NOT NULL,
      after_gap INTEGER NOT NULL,
      PRIMARY KEY (source_id, day)
    );
    CREATE TABLE IF NOT EXISTS revisions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      source_id INTEGER NOT NULL,
      day TEXT NOT NULL,
      mm INTEGER NOT NULL,
      stamp TEXT,
      fetch_id INTEGER NOT NULL,
      UNIQUE (source_id, day, mm)
    );
    CREATE TABLE IF NOT EXISTS alerts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      subject TEXT NOT NULL UNIQUE,
      body TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS ingested (fetch_id INTEGER PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS sightings (
      fetch_id INTEGER NOT NULL,
      source_id INTEGER NOT NULL,
      day TEXT NOT NULL,
      mm INTEGER NOT NULL,
      fetched_at_ms INTEGER NOT NULL,
      PRIMARY KEY (fetch_id, day)
    );
    CREATE INDEX IF NOT EXISTS sightings_source ON sightings (source_id, fetched_at_ms);
    CREATE TABLE IF NOT EXISTS sign_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      market TEXT NOT NULL,
      nonce TEXT NOT NULL,
      report_sha256 TEXT NOT NULL,
      outcome INTEGER NOT NULL,
      value_mm INTEGER NOT NULL,
      raw_data_hash TEXT NOT NULL,
      answer TEXT NOT NULL,
      at_ms INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS anchor_pins (
      source_id INTEGER NOT NULL,
      anchor_ms INTEGER NOT NULL,
      mm INTEGER NOT NULL,
      n_valid INTEGER NOT NULL,
      used TEXT NOT NULL,
      capture_ms INTEGER NOT NULL,
      fetch_id INTEGER NOT NULL,
      body_sha256 TEXT NOT NULL,
      bodies TEXT NOT NULL,
      parser_id TEXT NOT NULL,
      slot_ms INTEGER NOT NULL,
      confirmed_slot_ms INTEGER NOT NULL,
      after_gap INTEGER NOT NULL,
      pinned_at_ms INTEGER NOT NULL,
      PRIMARY KEY (source_id, anchor_ms)
    );
    CREATE TABLE IF NOT EXISTS anchor_revisions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      source_id INTEGER NOT NULL,
      anchor_ms INTEGER NOT NULL,
      mm INTEGER NOT NULL,
      fetch_id INTEGER NOT NULL,
      UNIQUE (source_id, anchor_ms, mm)
    );
    CREATE TABLE IF NOT EXISTS depth_seen (
      source_id INTEGER NOT NULL,
      at_ms INTEGER NOT NULL,
      mm INTEGER NOT NULL,
      fetch_id INTEGER NOT NULL,
      PRIMARY KEY (source_id, at_ms)
    );
    CREATE TABLE IF NOT EXISTS series (
      raw_data_hash TEXT NOT NULL,
      market TEXT NOT NULL,
      series_text TEXT NOT NULL,
      fetch_ids TEXT NOT NULL,
      PRIMARY KEY (raw_data_hash, market)
    );
  `);
  if (
    !db
      .prepare("PRAGMA table_info(runs)")
      .all()
      .some((c) => c["name"] === "last_fetch_id")
  )
    db.exec("ALTER TABLE runs ADD COLUMN last_fetch_id INTEGER NOT NULL DEFAULT 0");
  if (
    !db
      .prepare("PRAGMA table_info(pins)")
      .all()
      .some((c) => c["name"] === "confirmed_slot_ms")
  )
    db.exec("ALTER TABLE pins ADD COLUMN confirmed_slot_ms INTEGER"); // NULL (older rows) reads as slot_ms
  for (const col of ["start_mm", "end_mm"])
    if (
      !db
        .prepare("PRAGMA table_info(pins)")
        .all()
        .some((c) => c["name"] === col)
    )
      db.exec(`ALTER TABLE pins ADD COLUMN ${col} INTEGER`); // NULL: not a depth day pin
  for (const ext of ["-wal", "-shm"]) if (existsSync(dbPath + ext)) chmodSync(dbPath + ext, 0o600);

  const idx = opts.signerIndex;
  const letter = (["a", "b", "c"] as const)[idx] ?? String(idx); // depth alert subjects name the checker by letter (§20.14.7)
  const getPin = db.prepare("SELECT * FROM pins WHERE source_id = ? AND day = ?");
  const insPin = db.prepare(
    `INSERT INTO pins (source_id, day, mm, fetch_id, body_sha256, parser_id, pinned_at_ms, after_gap, slot_ms, bodies, confirmed_slot_ms)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const insRev = db.prepare(
    "INSERT OR IGNORE INTO revisions (source_id, day, mm, stamp, fetch_id) VALUES (?, ?, ?, ?, ?)",
  );
  const insAlert = db.prepare("INSERT OR IGNORE INTO alerts (subject, body) VALUES (?, ?)");
  const insSighting = db.prepare(
    "INSERT OR IGNORE INTO sightings (fetch_id, source_id, day, mm, fetched_at_ms) VALUES (?, ?, ?, ?, ?)",
  );
  const lastEarlier = db.prepare(
    `SELECT mm FROM sightings WHERE source_id = ? AND day < ?
     ORDER BY fetched_at_ms DESC, fetch_id DESC LIMIT 1`,
  );

  const getRun = db.prepare("SELECT * FROM runs WHERE source_id = ? AND day = ?");
  const putRun = db.prepare(
    `INSERT OR REPLACE INTO runs (source_id, day, stamp, mm, first_fetch_id, first_slot_ms, last_slot_ms, bodies, after_gap, last_fetch_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );

  interface Start {
    fetch_id: number;
    slot_ms: number;
    bodies: string[];
    after_gap: boolean;
  }

  function ingestTx(
    src: SourceEntry,
    archive: Archive,
    fetchId: number,
    ctx: { learned?: UpdateWindow | null },
    ids: ReadonlySet<number>,
    row: NonNullable<ReturnType<Archive["getFetch"]>>,
    bodies: string[],
    days: DayValue[],
    resultStamp: string | null,
  ): IngestResult {
    const out = empty(null);
    const parserId = parserFor(src)?.id;
    if (parserId === undefined) throw new Error("ingest: no parser");
    const rep = src.report;
    const dateOnly = rep?.stamp_kind === "date-only";
    const confirm = dateOnly || rep?.stamp !== undefined; // resort pages: two snapshots before a pin (4.8)
    const lagMs = (src.publish_lag_min ?? 0) * 60_000;
    const learned = ctx.learned ?? null;
    const tz = rep?.tz ?? src.tz;
    const slot = row.slot_ms ?? row.fetched_at_ms;
    const sightings: { day: string; mm: number }[] = [];
    const qualifying = new Set<string>();

    const raise = (a: PinAlert): void => {
      const r = insAlert.run(a.subject, JSON.stringify(a));
      if (Number(r.changes) === 1) out.alerts.push(a);
    };
    const pin = (v: { day: string; mm: number }, from: Start): void => {
      const p: Pin = {
        source_id: src.id,
        day: v.day,
        mm: v.mm,
        fetch_id: from.fetch_id,
        body_sha256: from.bodies[0] ?? row.body_sha256,
        parser_id: parserId,
        pinned_at_ms: opts.now(),
        after_gap: from.after_gap,
        slot_ms: from.slot_ms,
        confirmed_slot_ms: slot, // the snapshot being ingested is the one that confirms (§19.1b)
        bodies: from.bodies,
      };
      insPin.run(
        p.source_id,
        p.day,
        p.mm,
        p.fetch_id,
        p.body_sha256,
        p.parser_id,
        p.pinned_at_ms,
        p.after_gap ? 1 : 0,
        p.slot_ms,
        JSON.stringify(p.bodies),
        p.confirmed_slot_ms,
      );
      out.pinned.push(p);
    };

    for (const v of days) {
      if ("missing" in v) continue;
      if (dateOnly) sightings.push({ day: v.day, mm: v.mm });
      const pinned = getPin.get(src.id, v.day);
      if (pinned !== undefined) {
        if (!v.final) continue;
        if (pinned["mm"] === v.mm) continue;
        const stamp = v.stamp ?? resultStamp;
        const r = insRev.run(src.id, v.day, v.mm, stamp, fetchId);
        if (Number(r.changes) === 1) {
          out.revisions.push({ source_id: src.id, day: v.day, mm: v.mm, stamp, fetch_id: fetchId });
          raise({
            kind: "source_revision",
            subject: `source_revision:${idx}:${src.id}:${v.day}:${v.mm}`,
            source_id: src.id,
            day: v.day,
            mm: v.mm,
          });
        }
        continue;
      }
      if (!v.final) {
        out.held.push({ day: v.day, reason: "not_final" });
        continue;
      }
      if (dateOnly) {
        if (learned === null) {
          out.held.push({ day: v.day, reason: "no_window" });
          continue;
        }
        const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v.day);
        if (m === null) throw new Error(`ingest: bad day ${v.day}`);
        // The window for printed date L opens at from_min on L, or on L - 1 when it starts before midnight.
        const dayNum = daysFromCivil(Number(m[1]), Number(m[2]), Number(m[3]));
        const opens = localInstantMs(
          tz,
          learned.from_min <= learned.median_min ? dayNum : dayNum - 1,
          learned.from_min * 60,
        );
        if (row.fetched_at_ms < opens) {
          out.held.push({ day: v.day, reason: "before_window" });
          continue;
        }
        if (v.mm !== 0) {
          const prev = lastEarlier.get(src.id, v.day);
          if (prev !== undefined && prev["mm"] === v.mm) {
            out.held.push({ day: v.day, reason: "stale" });
            raise({
              kind: "stale_value",
              subject: `stale_value:${idx}:${src.id}:${v.day}`,
              source_id: src.id,
              day: v.day,
            });
            continue;
          }
        }
      } else if (!confirm) {
        if (row.fetched_at_ms < dayEndMs(src.day, v.day) + lagMs) {
          out.held.push({ day: v.day, reason: "lag" });
          continue;
        }
      }
      const here: Start = {
        fetch_id: fetchId,
        slot_ms: slot,
        bodies,
        after_gap: archive.afterGap(src.id, row.fetched_at_ms),
      };
      if (!confirm) {
        pin(v, here);
        continue;
      }
      // Rolling and date-only reports pin only after the same (stamp, value) was seen in an unbroken run of
      // consecutive clean snapshots spanning >= 10 min of slot time; the pin is the run's first snapshot. With a
      // learned update window every snapshot of the run must lie inside it.
      if (learned !== null && !insideWindow(learned, localMinuteOfDay(tz, slot))) {
        out.held.push({ day: v.day, reason: "unconfirmed" });
        continue;
      }
      qualifying.add(v.day);
      const stamp = v.stamp ?? resultStamp ?? "";
      const run = getRun.get(src.id, v.day);
      let first = here;
      if (
        run !== undefined &&
        run["stamp"] === stamp &&
        run["mm"] === v.mm &&
        consecutive(
          archive,
          src.id,
          run["last_fetch_id"] as number,
          run["last_slot_ms"] as number,
          fetchId,
          slot,
          ids,
        )
      ) {
        first = {
          fetch_id: run["first_fetch_id"] as number,
          slot_ms: run["first_slot_ms"] as number,
          bodies: JSON.parse(run["bodies"] as string) as string[],
          after_gap: (run["after_gap"] as number) === 1,
        };
      }
      if (slot - first.slot_ms >= CONFIRM_MS) {
        pin(v, first);
        db.prepare("DELETE FROM runs WHERE source_id = ? AND day = ?").run(src.id, v.day);
      } else {
        putRun.run(
          src.id,
          v.day,
          stamp,
          v.mm,
          first.fetch_id,
          first.slot_ms,
          slot,
          JSON.stringify(first.bodies),
          first.after_gap ? 1 : 0,
          fetchId,
        );
        out.held.push({ day: v.day, reason: "unconfirmed" });
      }
    }
    breakRuns(src.id, qualifying);
    for (const s of sightings) insSighting.run(fetchId, src.id, s.day, s.mm, row.fetched_at_ms);
    return out;
  }

  const insDayPin = db.prepare(
    `INSERT INTO pins (source_id, day, mm, fetch_id, body_sha256, parser_id, pinned_at_ms, after_gap, slot_ms, bodies, confirmed_slot_ms, start_mm, end_mm)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const getAnchorRow = db.prepare(
    "SELECT * FROM anchor_pins WHERE source_id = ? AND anchor_ms = ?",
  );
  const insAnchor = db.prepare(
    `INSERT INTO anchor_pins (source_id, anchor_ms, mm, n_valid, used, capture_ms, fetch_id, body_sha256, bodies, parser_id, slot_ms, confirmed_slot_ms, after_gap, pinned_at_ms)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const insAnchorRev = db.prepare(
    "INSERT OR IGNORE INTO anchor_revisions (source_id, anchor_ms, mm, fetch_id) VALUES (?, ?, ?, ?)",
  );
  const insSeen = db.prepare(
    "INSERT OR IGNORE INTO depth_seen (source_id, at_ms, mm, fetch_id) VALUES (?, ?, ?, ?)",
  );
  const seenIn = db.prepare(
    "SELECT mm FROM depth_seen WHERE source_id = ? AND at_ms >= ? AND at_ms <= ?",
  );

  /** One round of a depth station (§20.14.3). Runs inside the caller's transaction. */
  function ingestDepthTx(
    src: SourceEntry,
    archive: Archive,
    fetchId: number,
    ctx: IngestCtx,
    row: NonNullable<ReturnType<Archive["getFetch"]>>,
    bodies: string[],
    depth: DepthRound,
  ): IngestResult {
    const out = empty(null);
    const parserId = parserFor(src)?.id;
    if (parserId === undefined) throw new Error("ingest: no parser");
    const maxHs = src.max_hs_mm ?? 0;
    const network = src.station?.network;
    const cover = ctx.cover ?? ((): boolean => true);
    const slot = ctx.slotMs ?? row.slot_ms ?? row.fetched_at_ms;
    const afterGap = archive.afterGap(src.id, row.fetched_at_ms);
    const snap: Snapshot = {
      stamp: depth.stamp,
      captured: depth.capture_ms,
      files: [...depth.files],
      rows: new Map(depth.rows.map(([at, mm]) => [at, { mm, from: "" }])),
      times: new Set(depth.times),
      keyless: new Set(depth.keyless ?? []),
      dropped: depth.dropped,
    };
    const raise = (a: PinAlert): void => {
      const r = insAlert.run(a.subject, JSON.stringify(a));
      if (Number(r.changes) === 1) out.alerts.push(a);
    };
    const dayOf = (n: number): number => dayEndMs(src.day, civilFromDays(n)); // label end: day n ends here
    const dayNumOf = (ms: number): number =>
      Math.floor(wallSeconds(src.day.tz, Math.floor(ms / 1000)) / 86400);
    const validMm = (mm: number): number | null => {
      const v = mm < 0 && mm >= -50 ? 0 : mm;
      return v >= 0 && v <= maxHs ? v : null;
    };

    // alerts-only log of first-seen valid readings (O50) and the step alert
    const valid: { at_ms: number; mm: number }[] = [];
    for (const [at, mm] of [...depth.rows].sort((a, b) => a[0] - b[0])) {
      const v = validMm(mm);
      if (v === null) continue;
      valid.push({ at_ms: at, mm: v });
      insSeen.run(src.id, at, v, fetchId);
    }
    for (let i = 1; i < valid.length; i++) {
      const a = valid[i - 1];
      const b = valid[i];
      if (a === undefined || b === undefined || Math.abs(b.mm - a.mm) <= 100 || !cover(b.at_ms))
        continue;
      // the boundary that ends the day the second reading belongs to: strictly after it, so a reading exactly on a
      // boundary starts the next day and names that day's end anchor
      const next = depthBoundaries(src, b.at_ms + 1, b.at_ms + 2 * 86_400_000)[0];
      if (next === undefined) continue;
      raise({
        kind: "depth_step",
        subject: `depth_step:${letter}:${src.id}:${isoMin(next)}`,
        source_id: src.id,
        at_ms: b.at_ms,
      });
    }

    // candidate boundaries: earliest row time <= b + 120 min <= through
    let earliest = Number.POSITIVE_INFINITY;
    let through = Number.NEGATIVE_INFINITY;
    for (const t of snap.times) {
      earliest = Math.min(earliest, t);
      through = Math.max(through, t);
    }
    const fresh: number[] = [];
    if (snap.times.size > 0) {
      for (const b of depthBoundaries(
        src,
        earliest - ANCHOR_WINDOW_MS,
        through - ANCHOR_WINDOW_MS,
      )) {
        const res = resolveAnchor([snap], b, maxHs, {
          jmaBlocks: network === "jma-amedas",
          swobHours: isSwobNetwork(network),
        });
        if (res.qualifying === 0) continue;
        const have = getAnchorRow.get(src.id, b);
        if (res.pinned !== null) {
          const r = res.pinned.r;
          if (have === undefined) {
            insAnchor.run(
              src.id,
              b,
              r.mm,
              r.used.length,
              JSON.stringify(r.used.map((u) => [u.at_ms, u.mm])),
              depth.capture_ms,
              fetchId,
              bodies[0] ?? row.body_sha256,
              JSON.stringify(bodies),
              parserId,
              slot,
              slot,
              afterGap ? 1 : 0,
              opts.now(),
            );
            fresh.push(b);
          } else if (have["mm"] !== r.mm) {
            const ins = insAnchorRev.run(src.id, b, r.mm, fetchId);
            if (Number(ins.changes) === 1)
              raise({
                kind: "source_revision",
                subject: `source_revision:${idx}:${src.id}:${isoMin(b)}:${r.mm}`,
                source_id: src.id,
                day: isoMin(b),
                mm: r.mm,
              });
          }
        } else if (have === undefined && res.lastNone !== null && cover(b)) {
          let detail: "depth_spread" | "depth_range" | null = null;
          if (res.lastNone.r.none === "spread") detail = "depth_spread";
          else if (
            depth.rows.some(
              ([at, mm]) =>
                at >= b - ANCHOR_WINDOW_MS && at <= b + ANCHOR_WINDOW_MS && validMm(mm) === null,
            )
          )
            detail = "depth_range";
          if (detail !== null)
            raise({
              kind: detail,
              subject: `${detail}:${letter}:${src.id}:${isoMin(b)}`,
              source_id: src.id,
              at_ms: b,
            });
        }
      }
    }

    // alerts on the new anchors, then derived day pins (market independent, R9)
    const anchorOf = (ms: number): AnchorPin | undefined => {
      const r = getAnchorRow.get(src.id, ms);
      return r === undefined ? undefined : toAnchor(r);
    };
    for (const b of fresh) {
      const me = anchorOf(b);
      if (me === undefined) continue;
      const n = dayNumOf(b);
      const prev = anchorOf(dayOf(n - 1));
      const nxt = anchorOf(dayOf(n + 1));
      if (prev !== undefined && prev.mm - me.mm > 300 && cover(b))
        raise({
          kind: "depth_drop",
          subject: `depth_drop:${letter}:${src.id}:${isoMin(b)}`,
          source_id: src.id,
          at_ms: b,
        });
      if (nxt !== undefined && me.mm - nxt.mm > 300 && cover(nxt.anchor_ms))
        raise({
          kind: "depth_drop",
          subject: `depth_drop:${letter}:${src.id}:${isoMin(nxt.anchor_ms)}`,
          source_id: src.id,
          at_ms: nxt.anchor_ms,
        });
      if (cover(b)) {
        const seen = seenIn.all(src.id, b - 86_400_000, b).map((r) => r["mm"] as number);
        if (seen.length >= 12 && seen.every((v) => v === seen[0]))
          raise({
            kind: "depth_flat",
            subject: `depth_flat:${letter}:${src.id}:${isoMin(b)}`,
            source_id: src.id,
            at_ms: b,
          });
      }
      for (const dn of [n, n + 1]) {
        const day = civilFromDays(dn);
        if (getPin.get(src.id, day) !== undefined) continue;
        const a0 = anchorOf(dayOf(dn - 1));
        const a1 = anchorOf(dayOf(dn));
        if (a0 === undefined || a1 === undefined) continue;
        const rise = dayRise(a0.mm, a1.mm, src.depth_floor_mm ?? 20);
        if (rise === null) {
          if (cover(a1.anchor_ms))
            raise({
              kind: "depth_cap",
              subject: `depth_cap:${letter}:${src.id}:${isoMin(a1.anchor_ms)}`,
              source_id: src.id,
              at_ms: a1.anchor_ms,
            });
          continue;
        }
        const all = [...new Set([...a0.bodies, ...a1.bodies])].sort();
        const p: Pin = {
          source_id: src.id,
          day,
          mm: rise,
          fetch_id: fetchId,
          body_sha256: all[0] ?? row.body_sha256,
          parser_id: parserId,
          pinned_at_ms: opts.now(),
          after_gap: a0.after_gap || a1.after_gap,
          slot_ms: Math.max(a0.slot_ms, a1.slot_ms),
          confirmed_slot_ms: Math.max(a0.confirmed_slot_ms, a1.confirmed_slot_ms),
          bodies: all,
          start_mm: a0.mm,
          end_mm: a1.mm,
        };
        insDayPin.run(
          p.source_id,
          p.day,
          p.mm,
          p.fetch_id,
          p.body_sha256,
          p.parser_id,
          p.pinned_at_ms,
          p.after_gap ? 1 : 0,
          p.slot_ms,
          JSON.stringify(p.bodies),
          p.confirmed_slot_ms,
          a0.mm,
          a1.mm,
        );
        out.pinned.push(p);
      }
    }
    return out;
  }

  /**
   * Two snapshots are consecutive when no other fetch row of the source lies between them (a non-200 or failed
   * parse breaks the run) and no archive gap overlaps the interval between their slots.
   */
  function consecutive(
    archive: Archive,
    sourceId: number,
    lastId: number,
    lastSlot: number,
    id: number,
    slot: number,
    own: ReadonlySet<number>,
  ): boolean {
    if (archive.listFetchesBetween(sourceId, lastId, id).some((r) => !own.has(r.id))) return false;
    return !archive.gaps(sourceId).some((g) => g.from_ms < slot && g.to_ms > lastSlot);
  }

  /** Runs of days that did not qualify in this snapshot are over (a different or absent value breaks them). */
  function breakRuns(sourceId: number, keep: ReadonlySet<string>): void {
    for (const r of db.prepare("SELECT day FROM runs WHERE source_id = ?").all(sourceId)) {
      const d = r["day"] as string;
      if (!keep.has(d))
        db.prepare("DELETE FROM runs WHERE source_id = ? AND day = ?").run(sourceId, d);
    }
  }

  const store: PinStore = {
    ingest(src, archive, fetchId, ctx) {
      const row = archive.getFetch(fetchId);
      if (row === undefined) throw new Error(`ingest: unknown fetch ${fetchId}`);
      if (row.source_id !== src.id)
        throw new Error(
          `ingest: fetch ${fetchId} belongs to source ${row.source_id}, not ${src.id}`,
        );
      if (row.parse === null) throw new Error(`ingest: fetch ${fetchId} has no parse result`);
      if (archive.readBody(row.body_sha256) === null)
        throw new Error(`ingest: the body of fetch ${fetchId} is not in the archive (O11)`);
      // A multi-response parse is stored on fetchId; every other row that contributed must exist and be archived.
      const ids = new Set<number>([fetchId]);
      let memberBadClock = false;
      for (const w of ctx.with ?? []) {
        const wr = archive.getFetch(w);
        if (wr === undefined) throw new Error(`ingest: unknown fetch ${w} in ctx.with`);
        if (wr.source_id !== src.id)
          throw new Error(`ingest: fetch ${w} belongs to another source`);
        if (archive.readBody(wr.body_sha256) === null)
          throw new Error(`ingest: the body of fetch ${w} is not in the archive (O11)`);
        if (wr.clock_ok === false) memberBadClock = true;
        ids.add(w);
      }
      const bodies: string[] = [];
      for (const id of [...ids].sort((a, b) => a - b)) {
        const sha = archive.getFetch(id)?.body_sha256;
        if (sha !== undefined && !bodies.includes(sha)) bodies.push(sha);
      }
      if (src.settlement === "manual") return empty("manual");
      if (db.prepare("SELECT 1 AS x FROM ingested WHERE fetch_id = ?").get(fetchId) !== undefined)
        return empty("duplicate");
      // a round that holds ANY row whose clock check failed never pins (audit: not only the row that carries the parse)
      if (row.clock_ok === false || memberBadClock || ctx.clockOk === false) {
        // A fetch whose clock check failed never pins, not even when it is ingested again later.
        db.prepare("INSERT INTO ingested (fetch_id) VALUES (?)").run(fetchId);
        return empty("clock_skew");
      }
      const parse = row.parse;
      if (!parse.ok) return empty("parse_failed");
      const stamp = typeof parse.stamp === "string" ? parse.stamp : null;
      db.exec("BEGIN IMMEDIATE");
      try {
        db.prepare("INSERT INTO ingested (fetch_id) VALUES (?)").run(fetchId);
        let res: IngestResult;
        if (src.metric === "DEPTH_GAIN") {
          res =
            parse.depth === undefined
              ? empty(null)
              : ingestDepthTx(src, archive, fetchId, ctx, row, bodies, parse.depth);
        } else if (parse.undated === true || parse.intraday === true) {
          // Whatever days holds, such a parse pins nothing and records nothing; it does end any open run.
          breakRuns(src.id, new Set());
          res = empty(null);
        } else {
          res = ingestTx(src, archive, fetchId, ctx, ids, row, bodies, parse.days, stamp);
        }
        db.exec("COMMIT");
        return res;
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    },
    reingestDepth(src, archive, rctx) {
      const done: number[] = [];
      const skipped: { slot_ms: number; why: string }[] = [];
      const alerts: PinAlert[] = [];
      if (src.metric !== "DEPTH_GAIN" || src.settlement !== "auto")
        return { ingested: done, skipped, alerts };
      // A round = consecutive rows of one slot whose URLs follow the engine's request order strictly (rows are
      // archived in that order). A row whose URL is not later in that order than the previous row's starts a new
      // round: the same slot run again after a crash is a separate round, never merged into the first (§20.14.3).
      type FRow = NonNullable<ReturnType<Archive["getFetch"]>>;
      const wanted = parserFor(src);
      const wantOf = (slot: number): string[] => {
        const day = new Date(slot).toISOString().slice(0, 10);
        return (wanted?.requests(src, day, day, slot) ?? []).map((q) => q.url);
      };
      if (src.station?.network === "meteofrance-obs") {
        // §20.22 ruling 12: a round is the accepted answers of the day's hours, some from an earlier slot; it is
        // rebuilt from the archived rows exactly as the checker built it (src/meteofrance-round.ts)
        // slots with an attempt but no row count too: a final round whose every call failed still pins from the
        // readings of the earlier slot (ruling 10)
        const slots = [
          ...new Set([
            ...archive.listFetches(src.id).flatMap((r) => (r.slot_ms === null ? [] : [r.slot_ms])),
            ...archive.attemptSlots(src.id),
          ]),
        ].sort((a, b) => a - b);
        for (const slot of slots) {
          // a slot the live checker is still completing (a stop part-way through its round, a restart inside the
          // slot) is left to it: pinning it now from the readings held would pin a round the restart can finish
          if (rctx?.skipSlots?.has(slot) === true) {
            skipped.push({ slot_ms: slot, why: "slot still open" });
            continue;
          }
          try {
            const round = meteofranceObsRoundFor(
              archive,
              src.id,
              src.station.station_id,
              src.day.tz,
              slot,
              wantOf(slot),
            );
            const first = round.first;
            if (first === undefined) continue;
            if (
              db.prepare("SELECT 1 AS x FROM ingested WHERE fetch_id = ?").get(first.id) !==
              undefined
            )
              continue;
            if (first.row.parse !== null && !first.row.parse.ok) continue;
            if (first.row.parse === null) {
              const parser = parserFor(src);
              if (parser === null) continue;
              const result = parser.parse(
                src,
                meteofranceObsRoundInput(
                  round.members.map((m) => m.response),
                  round.capture_ms,
                ),
              );
              archive.setParse(first.id, result, null);
              if (!result.ok) continue;
            }
            const res = store.ingest(src, archive, first.id, {
              ...(first.row.clock_ok === false ? { clockOk: false } : {}),
              with: round.members.filter((m) => m.id !== first.id).map((m) => m.id),
              slotMs: slot,
              ...(rctx?.cover === undefined ? {} : { cover: rctx.cover }),
            });
            alerts.push(...res.alerts);
            if (res.skipped === null || res.skipped === "clock_skew") done.push(first.id);
          } catch (e) {
            skipped.push({ slot_ms: slot, why: e instanceof Error ? e.message : "unknown" });
          }
        }
        return { ingested: done, skipped, alerts };
      }
      const rounds: { slot: number; rows: FRow[]; last: number }[] = [];
      for (const r of archive.listFetches(src.id)) {
        if (r.slot_ms === null) continue;
        const pos = wantOf(r.slot_ms).indexOf(r.url);
        const cur = rounds[rounds.length - 1];
        if (cur !== undefined && cur.slot === r.slot_ms && pos >= 0 && pos > cur.last) {
          cur.rows.push(r);
          cur.last = pos;
        } else rounds.push({ slot: r.slot_ms, rows: [r], last: pos });
      }
      for (const { slot, rows } of rounds) {
        const first = rows[0];
        if (first === undefined) continue;
        if (
          db.prepare("SELECT 1 AS x FROM ingested WHERE fetch_id = ?").get(first.id) !== undefined
        )
          continue;
        if (first.parse !== null && !first.parse.ok) continue; // a failed parse is not a crash victim
        // a partial round (some rows archived before the crash) never forms a snapshot: its URLs must be exactly
        // the ones the engine asks for at that slot (SNOTEL one body, JMA three blocks, SWOB six hours)
        const want = wantOf(slot).sort();
        const have = rows.map((r) => r.url).sort();
        if (want.length === 0 || want.join(" ") !== have.join(" ")) {
          skipped.push({ slot_ms: slot, why: "partial round" });
          continue;
        }
        try {
          const bodiesOf = rows.map((r) => ({
            r,
            body: r.body_deleted_at_ms === null ? archive.readBody(r.body_sha256) : null,
          }));
          if (bodiesOf.some((b) => b.body === null)) {
            skipped.push({ slot_ms: slot, why: "a body is pruned or missing" });
            continue;
          }
          if (first.parse === null) {
            const parser = parserFor(src);
            if (parser === null) continue;
            const result = parser.parse(
              src,
              bodiesOf.map(({ r, body }) => ({
                url: r.url,
                final_url: r.final_url,
                status: r.status,
                headers: r.headers,
                body: body ?? new Uint8Array(),
                body_sha256: r.body_sha256,
                fetched_at_ms: r.fetched_at_ms,
              })),
            );
            archive.setParse(first.id, result, null);
            if (!result.ok) continue;
          }
          const res = store.ingest(src, archive, first.id, {
            ...(first.clock_ok === false ? { clockOk: false } : {}),
            with: rows.slice(1).map((r) => r.id),
            ...(rctx?.cover === undefined ? {} : { cover: rctx.cover }),
          });
          alerts.push(...res.alerts);
          if (res.skipped === null || res.skipped === "clock_skew") done.push(first.id);
        } catch (e) {
          skipped.push({ slot_ms: slot, why: e instanceof Error ? e.message : "unknown" });
        }
      }
      return { ingested: done, skipped, alerts };
    },
    getAnchor(sourceId, anchorMs) {
      const r = getAnchorRow.get(sourceId, anchorMs);
      return r === undefined ? undefined : toAnchor(r);
    },
    listAnchors(sourceId) {
      return db
        .prepare("SELECT * FROM anchor_pins WHERE source_id = ? ORDER BY anchor_ms")
        .all(sourceId)
        .map(toAnchor);
    },
    anchorRevisions(sourceId) {
      return db
        .prepare("SELECT * FROM anchor_revisions WHERE source_id = ? ORDER BY anchor_ms, id")
        .all(sourceId)
        .map((r) => ({
          source_id: r["source_id"] as number,
          anchor_ms: r["anchor_ms"] as number,
          mm: r["mm"] as number,
          fetch_id: r["fetch_id"] as number,
        }));
    },
    get(sourceId, day) {
      const r = getPin.get(sourceId, day);
      return r === undefined ? undefined : toPin(r);
    },
    list(sourceId) {
      return db
        .prepare("SELECT * FROM pins WHERE source_id = ? ORDER BY day")
        .all(sourceId)
        .map(toPin);
    },
    revisions(sourceId) {
      return db
        .prepare("SELECT * FROM revisions WHERE source_id = ? ORDER BY day, id")
        .all(sourceId)
        .map((r) => ({
          source_id: r["source_id"] as number,
          day: r["day"] as string,
          mm: r["mm"] as number,
          stamp: (r["stamp"] as string | null) ?? null,
          fetch_id: r["fetch_id"] as number,
        }));
    },
    alerts() {
      return db
        .prepare("SELECT body FROM alerts ORDER BY id")
        .all()
        .map((r) => JSON.parse(r["body"] as string) as PinAlert);
    },
    putSeries(row) {
      const ids = JSON.stringify(row.fetch_ids);
      db.exec("BEGIN IMMEDIATE");
      try {
        const old = db
          .prepare(
            "SELECT series_text, fetch_ids FROM series WHERE raw_data_hash = ? AND market = ?",
          )
          .get(row.raw_data_hash, row.market);
        if (old === undefined) {
          db.prepare(
            "INSERT INTO series (raw_data_hash, market, series_text, fetch_ids) VALUES (?, ?, ?, ?)",
          ).run(row.raw_data_hash, row.market, row.series_text, ids);
        } else if (old["series_text"] !== row.series_text || old["fetch_ids"] !== ids) {
          throw new Error(
            `series ${row.raw_data_hash} for ${row.market} is already stored differently`,
          );
        }
        db.exec("COMMIT");
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    },
    getSeries(rawDataHash) {
      return db
        .prepare("SELECT * FROM series WHERE raw_data_hash = ? ORDER BY market")
        .all(rawDataHash)
        .map((r) => ({
          raw_data_hash: r["raw_data_hash"] as string,
          market: r["market"] as string,
          series_text: r["series_text"] as string,
          fetch_ids: JSON.parse(r["fetch_ids"] as string) as number[],
        }));
    },
    openRun(sourceId, day) {
      const r = getRun.get(sourceId, day);
      return r === undefined
        ? undefined
        : {
            first_slot_ms: r["first_slot_ms"] as number,
            last_slot_ms: r["last_slot_ms"] as number,
          };
    },
    appendSignLog(row) {
      db.prepare(
        `INSERT INTO sign_log (market, nonce, report_sha256, outcome, value_mm, raw_data_hash, answer, at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        row.market,
        row.nonce,
        row.report_sha256,
        row.outcome,
        row.value_mm,
        row.raw_data_hash,
        row.answer,
        row.at_ms,
      );
    },
    signLog(market) {
      return db
        .prepare("SELECT * FROM sign_log WHERE market = ? ORDER BY id")
        .all(market)
        .map((r) => ({
          market: r["market"] as string,
          nonce: r["nonce"] as string,
          report_sha256: r["report_sha256"] as string,
          outcome: r["outcome"] as number,
          value_mm: r["value_mm"] as number,
          raw_data_hash: r["raw_data_hash"] as string,
          answer: r["answer"] as string,
          at_ms: r["at_ms"] as number,
        }));
    },
    seriesMarkets() {
      return db
        .prepare("SELECT DISTINCT market FROM series ORDER BY market")
        .all()
        .map((r) => r["market"] as string);
    },
    close() {
      db.close();
    },
  };
  return store;
}
