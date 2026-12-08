// Snapshots and anchors of a depth station (docs/oracle.md §20.3, §20.10, §13.3b). Pure: no clock, files, network,
// admin, pins, settle or signer code (O24). Used by the `depth-anchors` admin tool and by the display recorder.
//
// A snapshot is all the files of ONE capture (they share the capture stamp `YYYYMMDDTHHMMSSZ`; the JMA logger
// saves two 3-hour blocks per capture). A row dated after the capture cannot have been in it and is dropped.
// An anchor comes from the FIRST snapshot whose own rows reach `anchor + 120 min` and that yields a depth.
import { anchorValue, ANCHOR_WINDOW_MS, type DepthReading } from "./depth.ts";
import { civilFromDays, resolveLocal, wallSeconds } from "./days.ts";
import { meteofranceObsDepth } from "./depth-readers.ts";
import type { DepthParse } from "./depth-readers.ts";

/** One file of a capture: its name, the capture it belongs to, and what the reader made of it. */
export interface SnapshotFile {
  name: string;
  stamp: string; // YYYYMMDDTHHMMSSZ
  captured: number; // ms, the instant `stamp` names
  parse: DepthParse;
}

export interface Snapshot {
  stamp: string;
  captured: number;
  files: string[];
  rows: Map<number, { mm: number; from: string }>; // valid readings kept (not after the capture)
  times: Set<number>; // every row time kept, valid or not
  /** Avalanche Canada (§20.30): the kept row times that carry no snowHeight key (see DepthParse.keyless). */
  keyless?: ReadonlySet<number>;
  dropped: number;
}

export interface SnapshotSet {
  /** Oldest capture first. */
  snapshots: Snapshot[];
  /** Identical readings met again (inside a snapshot or in a later one). */
  duplicates: number;
  /** Conflicts, in the order they were found (inside a snapshot first, then across snapshots). */
  notes: string[];
}

const isoSec = (ms: number): string =>
  `${new Date(Math.floor(ms / 1000) * 1000).toISOString().slice(0, 19)}Z`;
const cmp = (x: string, y: string): number => (x < y ? -1 : x > y ? 1 : 0);

/** `YYYYMMDDTHHMMSSZ` of an instant (whole seconds). */
export function captureStampOf(ms: number): string {
  return `${new Date(Math.floor(ms / 1000) * 1000).toISOString().slice(0, 19).replace(/[-:]/g, "")}Z`;
}

/** Groups files into snapshots (by capture stamp), oldest first, dropping rows dated after their capture. */
export function buildSnapshots(files: readonly SnapshotFile[]): SnapshotSet {
  const snapshots = new Map<string, Snapshot>();
  let duplicates = 0;
  const notes: string[] = [];
  // blocks of one snapshot in file-name order, snapshots oldest capture first
  const ordered = [...files].sort((x, y) => cmp(x.stamp, y.stamp) || cmp(x.name, y.name));
  for (const f of ordered) {
    let snap = snapshots.get(f.stamp);
    if (snap === undefined) {
      snap = {
        stamp: f.stamp,
        captured: f.captured,
        files: [],
        rows: new Map(),
        times: new Set(),
        keyless: new Set(),
        dropped: 0,
      };
      snapshots.set(f.stamp, snap);
    }
    snap.files.push(f.name);
    for (const t of f.parse.keyless ?? [])
      if (t <= f.captured) (snap.keyless as Set<number>).add(t);
    for (const t of f.parse.stamps) {
      if (t > f.captured) snap.dropped += 1;
      else snap.times.add(t);
    }
    for (const r of f.parse.readings) {
      if (r.at_ms > f.captured) continue;
      const have = snap.rows.get(r.at_ms);
      if (have === undefined) snap.rows.set(r.at_ms, { mm: r.mm, from: f.name });
      else if (have.mm === r.mm) duplicates += 1;
      else
        notes.push(
          `conflict at ${isoSec(r.at_ms)} inside snapshot ${f.stamp}: kept ${have.mm.toString()} mm from ${have.from}, ignored ${r.mm.toString()} mm from ${f.name}`,
        );
    }
  }
  const snaps = [...snapshots.values()].sort((x, y) => cmp(x.stamp, y.stamp));
  // the same instant with another value in a later snapshot: the earliest snapshot counts (reported)
  const firstSeen = new Map<number, { mm: number; stamp: string }>();
  for (const sn of snaps) {
    for (const [t, v] of sn.rows) {
      const have = firstSeen.get(t);
      if (have === undefined) firstSeen.set(t, { mm: v.mm, stamp: sn.stamp });
      else if (have.mm === v.mm) duplicates += 1;
      else
        notes.push(
          `conflict at ${isoSec(t)}: snapshot ${have.stamp} (captured first) has ${have.mm.toString()} mm, snapshot ${sn.stamp} has ${v.mm.toString()} mm`,
        );
    }
  }
  return { snapshots: snaps, duplicates, notes };
}

/** The latest row time of a snapshot, valid reading or not; null when it has none. */
export function snapshotThrough(sn: Snapshot): number | null {
  let max: number | null = null;
  for (const t of sn.times) if (max === null || t > max) max = t;
  return max;
}

export type AnchorOk = { mm: number; used: DepthReading[] };
export type AnchorNone = { none: "few" | "spread"; used: DepthReading[] };

export interface AnchorResolution {
  /** The first qualifying snapshot that yields a depth. */
  pinned: { sn: Snapshot; r: AnchorOk } | null;
  /** The last qualifying snapshot that yielded none (the reason shown when nothing is pinned). */
  lastNone: { sn: Snapshot; r: AnchorNone } | null;
  /** Snapshots that reach `anchor + 120 min`. */
  qualifying: number;
  /** Later qualifying snapshots whose value differs from the pinned one. */
  revisions: { sn: Snapshot; mm: number }[];
}

/**
 * §20.3 items 2 and 3: ONE snapshot whose own rows reach `anchor + 120 min` gives the value; the first
 * qualifying snapshot that yields a depth pins it; a later snapshot that differs is a revision.
 */
export function resolveAnchor(
  snapshots: readonly Snapshot[],
  anchorMs: number,
  maxHsMm: number,
  opts: { jmaBlocks?: boolean; swobHours?: boolean } = {},
): AnchorResolution {
  const reach = anchorMs + ANCHOR_WINDOW_MS;
  let pinned: AnchorResolution["pinned"] = null;
  let lastNone: AnchorResolution["lastNone"] = null;
  const revisions: AnchorResolution["revisions"] = [];
  let qualifying = 0;
  for (const sn of snapshots) {
    const t = snapshotThrough(sn); // any timestamp present, valid or not (§20.3 item 2, §20.8)
    if (t === null || t < reach) continue;
    // §20.30: the newest row up to anchor + 120 min must carry a snowHeight key (an Avalanche Canada row published without it
    // is not yet the station's value for that hour)
    if (sn.keyless !== undefined && sn.keyless.size > 0) {
      let last = Number.NEGATIVE_INFINITY;
      for (const x of sn.times) if (x <= reach && x > last) last = x;
      if (sn.keyless.has(last)) continue;
    }
    // a JMA snapshot must hold every 3-hour block of the anchor's window, else it is incomplete for it
    if (opts.jmaBlocks === true && !hasJmaBlocks(sn, anchorMs)) continue;
    // a SWOB-ML snapshot must hold exactly one file for every UTC hour of the anchor's window (§20.11)
    if (opts.swobHours === true && !hasSwobHours(sn, anchorMs)) continue;
    qualifying += 1;
    const rows = [...sn.rows.entries()].map(([at_ms, v]) => ({ at_ms, mm: v.mm }));
    const r = anchorValue(rows, anchorMs, maxHsMm);
    if ("none" in r) {
      lastNone = { sn, r };
      continue;
    }
    if (pinned === null) pinned = { sn, r };
    else if (r.mm !== pinned.r.mm) revisions.push({ sn, mm: r.mm });
  }
  return { pinned, lastNone, qualifying, revisions };
}

const JMA_BLOCK_MS = 3 * 3_600_000;
const JST_OFFSET_MS = 9 * 3_600_000;
const pad2 = (n: number): string => String(n).padStart(2, "0");

/**
 * The ids `YYYYMMDD_HH` (JST, HH = 0, 3, ... 21) of the 3-hour blocks that intersect the anchor's window
 * `[anchor - 120 min, anchor + 120 min]`.
 */
export function jmaBlocksFor(anchorMs: number): string[] {
  const lo = anchorMs - ANCHOR_WINDOW_MS;
  const hi = anchorMs + ANCHOR_WINDOW_MS;
  const ids: string[] = [];
  // JST blocks start at JST hours 0, 3, ..., 21: walk them from the block holding `lo`
  let start = Math.floor((lo + JST_OFFSET_MS) / JMA_BLOCK_MS) * JMA_BLOCK_MS - JST_OFFSET_MS;
  for (; start <= hi; start += JMA_BLOCK_MS) {
    if (start + JMA_BLOCK_MS <= lo) continue;
    const d = new Date(start + JST_OFFSET_MS);
    ids.push(
      `${String(d.getUTCFullYear()).padStart(4, "0")}${pad2(d.getUTCMonth() + 1)}${pad2(d.getUTCDate())}_${pad2(d.getUTCHours())}`,
    );
  }
  return ids;
}

/** True when the snapshot holds a file for every JMA block of the anchor's window (the id is in the file name). */
export function hasJmaBlocks(sn: Snapshot, anchorMs: number): boolean {
  return jmaBlocksFor(anchorMs).every((id) => sn.files.some((f) => f.includes(id)));
}

/**
 * The latest valid reading of a snapshot (display: "depth now"), or null. The validity rule of §20.3 item 1
 * applies: -50..0 mm reads as 0; below -50 mm or above `maxHsMm` is invalid and skipped (the reading before it
 * is used). Never negative.
 */
export function latestReading(sn: Snapshot, maxHsMm: number): DepthReading | null {
  const times = [...sn.rows.keys()].sort((a, b) => b - a);
  for (const at_ms of times) {
    let mm = sn.rows.get(at_ms)?.mm ?? Number.NaN;
    if (mm < 0 && mm >= -50) mm = 0;
    if (Number.isFinite(mm) && mm >= 0 && mm <= maxHsMm) return { at_ms, mm };
  }
  return null;
}

/** Every kept row time of the snapshots (oldest first) with the newest snapshot's value (§13.3b "hours"). */
export function mergedRows(snapshots: readonly Snapshot[]): Map<number, number> {
  const merged = new Map<number, number>();
  for (const sn of snapshots) for (const [at_ms, v] of sn.rows) merged.set(at_ms, v.mm);
  return merged;
}

/** At most this many hourly readings per market: the 14 days of files the display recorder keeps, plus one. */
export const HOURS_MAX = 24 * 14 + 1;

/**
 * Display only (§13.3b "hours"): at most one valid reading per UTC hour with `fromMs <= at_ms <= toMs`, ascending.
 * A row time met in several snapshots takes the newest snapshot's value. The validity rule of `latestReading`
 * applies (-50..0 mm reads as 0; below -50 mm or above `maxHsMm` is skipped). Per UTC hour the latest valid
 * reading is kept, with its own time. At most `limit` entries (the newest are kept).
 */
export function hourlyReadings(
  snapshots: readonly Snapshot[] | ReadonlyMap<number, number>,
  fromMs: number,
  toMs: number,
  maxHsMm: number,
  limit: number,
): DepthReading[] {
  const merged: ReadonlyMap<number, number> = Array.isArray(snapshots)
    ? mergedRows(snapshots as readonly Snapshot[])
    : (snapshots as ReadonlyMap<number, number>);
  const byHour = new Map<number, DepthReading>();
  for (const [at_ms, raw] of merged) {
    if (!(at_ms >= fromMs && at_ms <= toMs)) continue; // NaN-safe
    let mm = raw;
    if (mm < 0 && mm >= -50) mm = 0;
    if (!Number.isFinite(mm) || mm < 0 || mm > maxHsMm) continue;
    const hour = Math.floor(at_ms / 3_600_000);
    const have = byHour.get(hour);
    if (have === undefined || at_ms > have.at_ms) byHour.set(hour, { at_ms, mm });
  }
  const out = [...byHour.values()].sort((a, b) => a.at_ms - b.at_ms);
  return limit <= 0 ? [] : out.slice(-limit);
}

/** Hourly files per SWOB-ML fetch round: the current UTC hour and the 5 before it (§20.11). */
export const SWOB_HOURS = 6;
/** The 3-hour JMA blocks one recorder round fetches, counted back from the block of now (display-recorder fetchDepth). */
export const JMA_ROUND_BACKS = [1, 0] as const;

/**
 * The URLs of one SWOB-ML round for a source endpoint written with the tokens `YYYYMMDD`, `YYYY-MM-DD` and `HH00`
 * (UTC), oldest hour first, the current hour last; null when the endpoint lacks a token.
 */
export function swobRoundUrls(endpoint: string, nowMs: number): string[] | null {
  if (
    !endpoint.includes("YYYYMMDD") ||
    !endpoint.includes("YYYY-MM-DD") ||
    !endpoint.includes("HH00")
  )
    return null;
  const hour = Math.floor(nowMs / 3_600_000) * 3_600_000;
  const p = (n: number, w = 2): string => String(n).padStart(w, "0");
  return Array.from({ length: SWOB_HOURS }, (_, i) => {
    const b = new Date(hour - (SWOB_HOURS - 1 - i) * 3_600_000);
    const y = p(b.getUTCFullYear(), 4);
    const mo = p(b.getUTCMonth() + 1);
    const d = p(b.getUTCDate());
    return endpoint
      .split("YYYY-MM-DD")
      .join(`${y}-${mo}-${d}`)
      .split("YYYYMMDD")
      .join(`${y}${mo}${d}`)
      .split("HH00")
      .join(`${p(b.getUTCHours())}00`);
  });
}

/** `YYYYMMDD_HH` of a SWOB-ML hourly file URL (its UTC hour), or null. */
export function swobHourId(url: string): string | null {
  const m =
    /\/(\d{4})-(\d{2})-(\d{2})-(\d{2})00-(?:[A-Z]{4}|bc-tran-[0-9]{5})-AUTO-swob\.xml(?:$|\?)/.exec(
      url,
    );
  return m === null ? null : `${m[1] ?? ""}${m[2] ?? ""}${m[3] ?? ""}_${m[4] ?? ""}`;
}

/** The hour id `YYYYMMDD_HH` at the end of a SWOB-ML snapshot file name (`<hour>.xml` or `<capture>_<hour>.xml`), or null. */
export function swobFileHour(name: string): string | null {
  return /^(?:\d{8}T\d{6}Z_)?(\d{8}_\d{2})\.xml$/.exec(name)?.[1] ?? null;
}

/** The ids `YYYYMMDD_HH` (UTC) of the hours that intersect the anchor's window `[anchor - 120 min, anchor + 120 min]`. */
export function swobHoursFor(anchorMs: number): string[] {
  const H = 3_600_000;
  const ids: string[] = [];
  const p = (n: number, w = 2): string => String(n).padStart(w, "0");
  for (
    let t = Math.floor((anchorMs - ANCHOR_WINDOW_MS) / H);
    t <= Math.floor((anchorMs + ANCHOR_WINDOW_MS) / H);
    t++
  ) {
    const d = new Date(t * H);
    ids.push(
      `${p(d.getUTCFullYear(), 4)}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}_${p(d.getUTCHours())}`,
    );
  }
  return ids;
}

/** True when the snapshot holds exactly one file for every UTC hour of the anchor's window (and no hour twice). */
export function hasSwobHours(sn: Snapshot, anchorMs: number): boolean {
  const count = new Map<string, number>();
  for (const f of sn.files) {
    const h = swobFileHour(f);
    if (h !== null) count.set(h, (count.get(h) ?? 0) + 1);
  }
  if ([...count.values()].some((c) => c !== 1)) return false;
  return swobHoursFor(anchorMs).every((id) => count.get(id) === 1);
}

// ---------------------------------------------------------------- NWAC graph-data (docs/oracle.md §20.18)

/** The request window of an NWAC round: `to` = the slot floored to the hour, `from` = `to` - 32 h (§20.18). */
export const NWAC_WINDOW_MS = 32 * 3_600_000;

/** `YYYY-MM-DDTHH:MM:SS.000Z` of an instant, with `:` as `%3A` (URLSearchParams form). */
const nwacIso = (ms: number): string => new Date(ms).toISOString().replace(/:/g, "%3A");

/** The encoded `from` and `to` of the round for a slot (deterministic: every checker asks for the same URL). */
export function nwacWindowIso(slotMs: number): { from: string; to: string } {
  const to = Math.floor(slotMs / 3_600_000) * 3_600_000;
  return { from: nwacIso(to - NWAC_WINDOW_MS), to: nwacIso(to) };
}

/** The exact graph-data URL of one NWAC station for a slot (§20.18). */
export function nwacUrl(nwacId: number | string, slotMs: number): string {
  const w = nwacWindowIso(slotMs);
  return `https://nwac.us/weather/graph-data?stations=nwac%3A${String(nwacId)}&vars=snow_depth&from=${w.from}&to=${w.to}&units=default`;
}

/** An entry's endpoint template (tokens `FROM_ISO`, `TO_ISO`) filled for a slot; null when a token is missing. */
export function nwacRoundUrl(endpoint: string, slotMs: number): string | null {
  if (!endpoint.includes("FROM_ISO") || !endpoint.includes("TO_ISO")) return null;
  const w = nwacWindowIso(slotMs);
  return endpoint.split("FROM_ISO").join(w.from).split("TO_ISO").join(w.to);
}

// ---------------------------------------------------------------- LWD SMET weekly files (docs/oracle.md §20.23)

/** The name of an lwd-smet body inside its snapshot, evidence and saved files: the gzip file as served. */
export const lwdSmetFile = (stationId: string): string => `lwd-smet-${stationId}.smet.gz`;

// ---------------------------------------------------------------- South Tyrol timeseries (docs/oracle.md §20.21)

/** The Europe/Rome calendar day number (days since 1970-01-01) of an instant. */
const romeDay = (ms: number): number =>
  Math.floor(wallSeconds("Europe/Rome", Math.floor(ms / 1000)) / 86400);
const ymdOf = (day: number): string => civilFromDays(day).replace(/-/g, "");

/**
 * The request window of a South Tyrol round, `YYYYMMDD` each (deterministic from the slot, so every checker asks
 * for the same URL): `from` = the Europe/Rome date of slot - 32 h; `to` = the Europe/Rome date of the slot PLUS ONE
 * DAY (the API treats date_to as an exclusive day boundary).
 */
export function suedtirolWindowDates(slotMs: number): { from: string; to: string } {
  return { from: ymdOf(romeDay(slotMs - 32 * 3_600_000)), to: ymdOf(romeDay(slotMs) + 1) };
}

/** The exact timeseries URL of one South Tyrol station for a slot (§20.21). */
export function suedtirolUrl(scode: string, slotMs: number): string {
  const w = suedtirolWindowDates(slotMs);
  return `https://geoservices.buergernetz.bz.it/services/meteo/v1/timeseries?station_code=${scode}&sensor_code=HS&date_from=${w.from}&date_to=${w.to}`;
}

/** An entry endpoint template (tokens `FROM_DATE`, `TO_DATE`) filled for a slot; null when a token is missing. */
export function suedtirolRoundUrl(endpoint: string, slotMs: number): string | null {
  if (!endpoint.includes("FROM_DATE") || !endpoint.includes("TO_DATE")) return null;
  const w = suedtirolWindowDates(slotMs);
  return endpoint.split("FROM_DATE").join(w.from).split("TO_DATE").join(w.to);
}

// ---------------------------------------------------------------- GeoSphere TAWES (docs/oracle.md §20.20)

/** The request window of a TAWES round: `to` = the slot floored to the hour, `from` = `to` - 32 h (§20.20). */
export const TAWES_WINDOW_MS = 32 * 3_600_000;

/** `YYYY-MM-DDTHH:MM` (UTC, no seconds, no zone suffix, `:` unencoded) of an instant. */
const tawesIso = (ms: number): string => new Date(ms).toISOString().slice(0, 16);

/** The `start` and `end` of the round for a slot (deterministic: every checker asks for the same URL). */
export function tawesWindowIso(slotMs: number): { from: string; to: string } {
  const to = Math.floor(slotMs / 3_600_000) * 3_600_000;
  return { from: tawesIso(to - TAWES_WINDOW_MS), to: tawesIso(to) };
}

/** The exact 10-minute CSV URL of one TAWES station for a slot (§20.20). */
export function tawesUrl(stationId: number | string, slotMs: number): string {
  const w = tawesWindowIso(slotMs);
  return `https://dataset.api.hub.geosphere.at/v1/station/historical/tawes-v1-10min?parameters=SCHNEE&station_ids=${String(stationId)}&start=${w.from}&end=${w.to}&output_format=csv`;
}

/** An entry's endpoint template (tokens `FROM_ISO`, `TO_ISO`) filled for a slot; null when a token is missing. */
export function tawesRoundUrl(endpoint: string, slotMs: number): string | null {
  if (!endpoint.includes("FROM_ISO") || !endpoint.includes("TO_ISO")) return null;
  const w = tawesWindowIso(slotMs);
  return endpoint.split("FROM_ISO").join(w.from).split("TO_ISO").join(w.to);
}

// ---------------------------------------------------------------- Avalanche Canada measurements (docs/oracle.md §20.30)

/** The request window of an Avalanche Canada round: `to` = the slot floored to the hour, `from` = `to` - 36 h (§20.30). */
export const AVALANCHE_CANADA_WINDOW_MS = 36 * 3_600_000;

/** `YYYY-MM-DDTHH:00:00Z` (UTC, whole hours) of an instant on the hour. */
export const avalancheCanadaIso = (ms: number): string =>
  `${new Date(ms).toISOString().slice(0, 13)}:00:00Z`;

/** The `fromDate` and `toDate` of the round for a slot (deterministic: every checker asks for the same URL). */
export function avalancheCanadaWindowIso(slotMs: number): { from: string; to: string } {
  const to = Math.floor(slotMs / 3_600_000) * 3_600_000;
  return {
    from: avalancheCanadaIso(to - AVALANCHE_CANADA_WINDOW_MS),
    to: avalancheCanadaIso(to),
  };
}

/** An entry endpoint template (tokens `FROM_ISO`, `TO_ISO`) filled for a slot; null when a token is missing. */
export function avalancheCanadaRoundUrl(endpoint: string, slotMs: number): string | null {
  if (!endpoint.includes("FROM_ISO") || !endpoint.includes("TO_ISO")) return null;
  const w = avalancheCanadaWindowIso(slotMs);
  return endpoint.split("FROM_ISO").join(w.from).split("TO_ISO").join(w.to);
}

// ---------------------------------------------------------------- Meteo-France DPObs v2 (docs/oracle.md §20.22)

/** One call per whole UTC hour of the anchor window: a - 120 min ... a + 120 min (five hours). */
export const MF_OBS_OFFSETS: readonly number[] = [-2, -1, 0, 1, 2];

const mfObsDate = (ms: number): string => `${new Date(ms).toISOString().slice(0, 19)}Z`;

/**
 * The five URLs of the anchor `anchorMs` (a whole UTC hour), oldest hour first: the entry's endpoint template with
 * `DATE_ISO` replaced by `YYYY-MM-DDTHH:00:00Z`. Deterministic: every checker asks for the same URLs. Null when the
 * anchor is not a whole hour or the endpoint lacks the token (exactly once).
 */
export function meteofranceObsRoundUrls(endpoint: string, anchorMs: number): string[] | null {
  if (!Number.isSafeInteger(anchorMs) || anchorMs % 3_600_000 !== 0) return null;
  if (endpoint.split("DATE_ISO").length !== 2) return null;
  return MF_OBS_OFFSETS.map((k) =>
    endpoint.replace("DATE_ISO", mfObsDate(anchorMs + k * 3_600_000)),
  );
}

/**
 * The URLs of the round of `slotMs`: those of the anchor (`ends_at` of the day's `tz`) of the LOCAL DAY the slot
 * falls on. Null when the endpoint lacks the token, `ends_at` is not a whole hour or does not exist that day.
 */
export function meteofranceObsSlotUrls(
  endpoint: string,
  tz: string,
  endsAt: string,
  slotMs: number,
): string[] | null {
  const m = /^([01]\d|2[0-3]):00$/.exec(endsAt);
  if (m === null) return null;
  const day = Math.floor(wallSeconds(tz, Math.floor(slotMs / 1000)) / 86400);
  const at = resolveLocal(tz, day, Number(m[1]) * 3600);
  return at === null ? null : meteofranceObsRoundUrls(endpoint, at * 1000);
}

/** The requested hour (UTC ms) of a DPObs hourly URL in the exact §20.22 form, or null (also for the no-date form). */
export function meteofranceObsUrlHour(url: string): number | null {
  const m =
    /^https:\/\/public-api\.meteofrance\.fr\/public\/DPObs\/v2\/station\/horaire\?id_station=[0-9]{8}&format=json&date=(\d{4})-(\d{2})-(\d{2})T(\d{2}):00:00Z$/.exec(
      url,
    );
  if (m === null) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const h = Number(m[4]);
  if (h > 23) return null;
  const ms = Date.UTC(y, mo - 1, d, h);
  const b = new Date(ms);
  return b.getUTCFullYear() === y && b.getUTCMonth() === mo - 1 && b.getUTCDate() === d ? ms : null;
}

/** The requested date text (`YYYY-MM-DDTHH:00:00Z`) of a DPObs hourly URL, or null. */
export function meteofranceObsUrlDate(url: string): string | null {
  const h = meteofranceObsUrlHour(url);
  return h === null ? null : mfObsDate(h);
}

/** The requested date (`YYYY-MM-DDTHH:00:00Z`) of a stored DPObs body file name `[<capture>_]mfobs_<YYYYMMDD>T<HH>.json`, or null. */
export function meteofranceObsFileDate(name: string): string | null {
  const m = /(?:^|_)mfobs_(\d{4})(\d{2})(\d{2})T(\d{2})\.json$/.exec(name);
  return m === null ? null : `${m[1] ?? ""}-${m[2] ?? ""}-${m[3] ?? ""}T${m[4] ?? ""}:00:00Z`;
}

/** What one DPObs hourly response is worth (§20.22 rulings 1 and 10): a reading, an accepted answer without one, or unusable. */
export type MeteofranceObsKind = "reading" | "empty" | "early" | "failed" | "drift";

/**
 * Classifies a stored or fresh response of ONE hourly call: `reading` (a valid body with a value for the requested
 * hour), `empty` (a valid body without one: `[]`, `sss: null`, a record for another time), `failed` (a status other than
 * 200: a failed call) or `drift` (a 200 that is refused: content type, URL, UTF-8, shape, station or token). Only
 * `reading` and `empty` are accepted answers. `early` is the API's "nearest" answer: a record whose validity_time is
 * BEFORE the hour asked for (the hour is not published yet), or, in a slot that is not the final one (`atFinal`
 * false: the 11:00 slot), AFTER it (not the hour asked for): not an answer, the hour is asked again at 13:00. In the
 * final slot a record for a later hour is an ordinary `empty` answer.
 */
export function meteofranceObsClassify(
  stationId: string,
  r: MeteofranceObsResponse,
  atFinal: boolean,
): MeteofranceObsKind {
  if (r.status !== 200) return "failed";
  const ct = (r.headers["content-type"] ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  if (ct !== "application/json" && ct !== "text/plain") return "drift";
  const date = meteofranceObsUrlDate(r.url);
  if (date === null || r.final_url !== r.url || r.body.length === 0) return "drift";
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(r.body);
    if (meteofranceObsDepth(text, { stationId, date }).readings.length > 0) return "reading";
    return recordOtherTime(text, date, atFinal) ? "early" : "empty";
  } catch {
    return "drift";
  }
}

/**
 * True when the body is one record whose validity_time is before `date`, or (not `atFinal`) after it (both
 * `YYYY-MM-DDTHH:MM:SSZ`, so text order is time order).
 */
function recordOtherTime(text: string, date: string, atFinal: boolean): boolean {
  try {
    const top: unknown = JSON.parse(text);
    if (!Array.isArray(top) || top.length !== 1) return false;
    const rec = top[0] as { validity_time?: unknown } | null;
    const vt = rec?.validity_time;
    return typeof vt === "string" && (vt < date || (!atFinal && vt > date));
  } catch {
    return false;
  }
}

/** True when `slotMs` is the final slot of its local day: 13:00 in `tz` or later (ruling 10). */
export function meteofranceObsSlotIsFinal(tz: string, slotMs: number): boolean {
  const day = Math.floor(wallSeconds(tz, Math.floor(slotMs / 1000)) / 86400);
  const finalS = resolveLocal(tz, day, 13 * 3600);
  return finalS !== null && slotMs >= finalS * 1000;
}

/** The parts of a response the classifier looks at (adapter.ts RawResponse has them all). */
export interface MeteofranceObsResponse {
  url: string;
  final_url: string;
  status: number;
  headers: Record<string, string>;
  body: Uint8Array;
}

export interface MeteofranceObsCandidate<
  R extends MeteofranceObsResponse = MeteofranceObsResponse,
> {
  id: number;
  response: R;
  kind: MeteofranceObsKind;
}

/**
 * The accepted answer of each of `urls` (in that order) among `candidates` (oldest first): the newest `reading`,
 * else the newest `empty`; an hour with neither is left out. A failed call and a refused body are never in a round.
 */
export function meteofranceObsPick<C extends MeteofranceObsCandidate>(
  urls: readonly string[],
  candidates: readonly C[],
): C[] {
  const out: C[] = [];
  for (const u of urls) {
    let best: C | undefined;
    for (const c of candidates) {
      if (c.response.url !== u || (c.kind !== "reading" && c.kind !== "empty")) continue;
      if (best?.kind === "reading" && c.kind !== "reading") continue;
      best = c;
    }
    if (best !== undefined) out.push(best);
  }
  return out;
}

/**
 * §20.22 ruling 10: the parses of one round (one per accepted hour, any order) as the anchor rule must see them.
 * A round with all five hours answered, or a FINAL one (captured at or after 13:00 local of the anchor's day: the API
 * keeps 24 h, so it is the last chance), counts as reaching `anchor + 120 min` (the last hour is added to the times
 * if its record is absent). A round that is neither keeps its readings but has no times: nothing can pin from it.
 */
export function meteofranceObsRoundParses(
  items: readonly { hourMs: number; parse: DepthParse }[],
  capturedMs: number,
  tz: string,
  endsAt: string,
): DepthParse[] {
  const first = items[0];
  if (first === undefined) return [];
  const m = /^([01]\d|2[0-3]):00$/.exec(endsAt);
  const day = Math.floor(wallSeconds(tz, Math.floor(first.hourMs / 1000)) / 86400);
  const anchorS = m === null ? null : resolveLocal(tz, day, Number(m[1]) * 3600);
  const finalS = resolveLocal(tz, day, 13 * 3600);
  // complete = exactly the five anchor hours (a - 120 min ... a + 120 min), not just any five distinct hours
  const hours = new Set(items.map((i) => i.hourMs));
  const complete =
    anchorS !== null && MF_OBS_OFFSETS.every((k) => hours.has(anchorS * 1000 + k * 3_600_000));
  const final = finalS !== null && capturedMs >= finalS * 1000;
  if ((!complete && !final) || anchorS === null)
    return items.map((i) => ({ ...i.parse, through_ms: null, stamps: [] }));
  const reach = anchorS * 1000 + ANCHOR_WINDOW_MS;
  const has = items.some((i) => i.parse.stamps.includes(reach));
  return items.map((i, k) =>
    !has && k === items.length - 1
      ? {
          ...i.parse,
          stamps: [...i.parse.stamps, reach].sort((x, y) => x - y),
          through_ms: Math.max(i.parse.through_ms ?? reach, reach),
        }
      : i.parse,
  );
}
