// The display recorder's station set (docs/oracle.md §21.5, §21.7, D54-D59, O42-O47): hot-reloads the bookmarks of
// the synced folder, fetches each station on its format's schedule, and writes the station feed. Display only:
// nothing here is a pin, an observation or a report, and nothing here is read by settlement code.
//
// Reload (between ticks only): `current` must be a symlink to a plain `gen-<stamp>-<n>` folder beside it; its
// MANIFEST.json (<= 64 KiB) lists the files with sha256; a missing/bad manifest, missing or non-regular file or hash
// mismatch rejects the WHOLE generation and keeps the previous set (never a mix). Inside a complete generation each
// bookmark is checked (stations.ts, no network), built and run on its own: a refused bookmark is logged and skipped.
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  fchmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import type { Parser, RawResponse } from "./adapter.ts";
import type { Archive } from "./archive.ts";
import { createFetcher } from "./fetch.ts";
import { normalizeHost } from "./text.ts";
import type { FetchFn, LookupFn, RobotsCache } from "./fetch.ts";
import {
  LABEL_DISPLAY,
  LABEL_SETTLE,
  MAX_BOOKMARKS,
  checkBookmark,
  readStation,
  requestUrls,
  safeText,
  usesHour,
  stationEntry,
  stationParserFor,
} from "./stations.ts";
import type { Bookmark, StationFormat, StationRead } from "./stations.ts";
import type { SourceEntry } from "./sources.ts";

export interface StationSetDeps {
  dir: string; // /var/lib/pow-display-stations (read only)
  feedDir: string; // <feed>/stations is written here
  stateDir: string; // the recorder's own state folder: stations-state.json (D59 clocks) lives here
  formats: ReadonlyMap<string, StationFormat>;
  sourceIds: ReadonlySet<number>;
  archive: Archive;
  baseFetch: FetchFn;
  lookup: LookupFn;
  robots: RobotsCache;
  /** Request times per host of EVERY non-robots request of the recorder (shared with the manual sources). */
  hostLog: Map<string, number[]>;
  /** Times of the answers that were a redirect (3xx) per host, of every request of the recorder (bookmarks' too). */
  redirectLog?: Map<string, number[]>;
  /**
   * The most requests per rolling hour the recorder's own depth and manual sources can make to `host` (host-budget.ts
   * otherRequestsPerHour). The station fetches of one host never take more than the limit less this and the spare.
   */
  hostReserve?: (host: string) => number;
  now: () => number;
  log: (line: string) => void;
}
/**
 * Per-tick limits the recorder hands to `fetchDue`: `canStart` is asked (with the hosts a bookmark may use) before each
 * fetch and a false answer leaves the bookmark due for a later tick, untouched; `onHostDown` hears every host that
 * did not answer (timeout or network) during this fetch.
 */
export interface FetchGate {
  /** Asked with the hosts the bookmark's round requests; false leaves it due and untouched. */
  canStart?: (hosts: readonly string[]) => boolean;
  /** Hears every host that really gave no answer (timeout or network), never a local limit. */
  onHostDown?: (host: string) => void;
  /** Hears every host that answered a request (any status, a robots disallow, a refused redirect, a body too large). */
  onHostAnswered?: (host: string) => void;
  /** True once the tick budget is spent: the round in progress is dropped (no failure, nothing archived; its slot is over). */
  overBudget?: () => boolean;
  /** True for hosts that gave no answer in the previous tick: those bookmarks run in the "late" phase. */
  isLate?: (hosts: readonly string[]) => boolean;
  /** "normal" skips the late bookmarks, "late" runs only them (default "normal"). */
  phase?: "normal" | "late";
  /** At most this many bookmarks are fetched in this call (the late probe asks for 1). */
  limit?: number;
}
export interface StationSet {
  /** Looks at `current` and swaps in a new complete generation (never throws). */
  reload(): void;
  /** Fetches the stations that are due (rate limits, budgets, backoff); one result per fetched station. */
  fetchDue(
    nowMs: number,
    gate?: FetchGate,
  ): Promise<{ source_id: number; fetch_id: number | null; ok: boolean }[]>;
  writeFeed(nowMs: number): void;
  /** Every bookmark id loaded so far (prune needs them). */
  ids(): number[];
}

const HOUR = 3_600_000;
const DAY = 86_400_000;
const HIDE_AFTER_MS = 14 * DAY;
const BACKOFF_AFTER_MS = 7 * DAY;
const BACKOFF_EVERY_MS = 6 * HOUR;
const MAX_REQUESTS_PER_FETCH = 3;
/** A `{hour_utc}` round asks for 6 files (§20.11); redirects still count. */
const MAX_REQUESTS_PER_HOUR_ROUND = 8;
const MAX_REQUESTS_PER_HOST_HOUR = 120;
/**
 * Hosts with a lower budget (requests per hour, all requests of the recorder): GeoSphere allows 240 per hour per
 * address for the whole server, and the checkers use up to 120 (§20.20), so the recorder keeps to 60.
 */
const HOST_HOUR_LIMITS: ReadonlyMap<string, number> = new Map([
  ["dataset.api.hub.geosphere.at", 60],
]);
const hostLimit = (host: string): number =>
  HOST_HOUR_LIMITS.get(host.toLowerCase()) ?? MAX_REQUESTS_PER_HOST_HOUR;
/** Headroom a station fetch leaves per host for the recorder's other sources (the 120 is all requests). */
const HOST_RESERVE = 5;
/**
 * Whether a bookmark fetch of up to `size` requests fits on a host without taking a rolling hour over `limit`.
 *
 * `log` holds the times of every request of the recorder to the host, `own` those of the bookmark fetches
 * themselves (a subset of `log`, kept across a restart), `others` the most requests per rolling hour the recorder's
 * other sources (depth and manual) can make to the host (`hostReserve`, host-budget.ts).
 *
 * Guarantee. A bookmark fetch starts only when, counting the requests of the bookmark fetches in the rolling hour
 * that ends now, this fetch's `size`, `others` and HOST_RESERVE together stay within `limit`. Take any rolling hour W
 * and the last bookmark request b in it: the bookmark requests in W are among those in the hour ending at b, so they
 * were at most limit - HOST_RESERVE - others - size when that fetch was allowed, and with at most `others` requests of
 * the other sources the hour holds at most limit - HOST_RESERVE. Nothing depends on when or how the depth and manual
 * rounds run (on time, late, spread over ticks): only on their per-hour bound, which host-budget.ts derives from the
 * schedules. The recorder's own request log is also checked, so requests the bound did not foresee (a source made
 * more than its share) take room from the bookmarks first.
 *
 * Time. Requests are logged when they are made, which is later in a tick than the tick's start: every request in the
 * hour counts, future-dated ones included, and the caller asks with the clock at the moment of the check.
 *
 * Not covered, on purpose: a restart does not forget the bookmark requests (the set keeps its own times in stateDir,
 * fails closed for an hour if that file is unreadable), and the recorder seeds the last try of its depth sources from
 * its archive, but a depth source with nothing archived still runs a round at once; redirect hops of the other sources
 * are not in `others` (the set stops bookmarks on a host for an hour after one); a forward jump of the clock makes
 * requests look older than they are; the checkers' own requests and other processes share the host's own limits, not
 * this one; a transport failure, or a JMA round dropped for the tick budget, records no fetch row, so a restart in
 * the same slot can repeat that one round (HOST_RESERVE absorbs it).
 */
export function hostHasRoom(
  log: readonly number[],
  own: readonly number[],
  nowMs: number,
  limit: number,
  others: number,
  size = 1,
): boolean {
  const count = (xs: readonly number[]): number => {
    let c = 0;
    for (const t of xs) if (t > nowMs - HOUR) c++;
    return c;
  };
  if (count(own) + size + others + HOST_RESERVE > limit) return false;
  return count(log) + size + HOST_RESERVE <= limit;
}
const GEN = /^gen-[0-9]{8}T[0-9]{6}Z-[0-9]+$/;
const FILE = /^9[0-9]{5}\.json$/;
const MANIFEST_MAX = 64 * 1024;
const FILE_MAX_READ = 64 * 1024;
const FEED_FILE_MAX = 64 * 1024;

class Reject extends Error {}

type ErrKind = "http" | "schema" | "date" | "robots" | "bot_wall" | "range";
interface St {
  bm: Bookmark;
  sha: string;
  fmt: StationFormat;
  entry: SourceEntry;
  parser: Parser;
  firstSeen: number;
  lastAttempt: number | null;
  lastChecked: number | null;
  lastReadingAt: number | null; // the READING's own time (D59), never the fetch time
  failingSince: number | null;
  lastErr: ErrKind | null;
  history: Map<number, number>; // depth: the newest reading of each round (instant -> mm), last 14 days
  readingFetchedAt: Map<number, number>;
  printed: string | null;
  newSnow: { day: string; mm: number; period: "day" | "24h"; fetched_at: number } | null;
}

const isoZ = (ms: number): string =>
  `${new Date(Math.floor(ms / 1000) * 1000).toISOString().slice(0, 19)}Z`;
const sha256Hex = (b: Uint8Array): string => createHash("sha256").update(b).digest("hex");
const msgOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

function cleanStamp(s: string): string {
  return Array.from(s.replace(/[\p{Cc}\p{Cf}]/gu, ""))
    .slice(0, 40)
    .join("");
}

function errKind(read: Extract<StationRead, { ok: false }>): ErrKind {
  if (read.error === "http") return "http";
  if (read.detail.startsWith("bot_wall:")) return "bot_wall";
  if (read.error === "date") return "date";
  if (read.error === "range") return "range";
  return "schema";
}

function fsyncDir(dir: string): void {
  try {
    const fd = openSync(dir, "r");
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch {
    // best effort
  }
}

/** feed.ts's way: the mode is set on the open file (the unit's umask 077 would strip the open mode), then rename. */
function writeAtomic(dir: string, name: string, text: string, mode = 0o644): void {
  const tmp = join(dir, `.${name}.tmp-${randomBytes(6).toString("hex")}`);
  const fd = openSync(tmp, "wx", mode);
  try {
    fchmodSync(fd, mode);
    const buf = Buffer.from(text, "utf8");
    let off = 0;
    while (off < buf.length) off += writeSync(fd, buf, off, buf.length - off);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(tmp, join(dir, name));
  } catch (e) {
    unlinkSync(tmp);
    throw e;
  }
}

export function createStationSet(deps: StationSetDeps): StationSet {
  const states = new Map<number, St>();
  const everSeen = new Set<number>();
  let loadedGen: string | null = null;
  let refusedGen: string | null = null;
  const warned = new Set<string>();
  const warn = (m: string): void => {
    if (warned.has(m)) return;
    warned.add(m);
    deps.log(m);
  };
  const hostLog = deps.hostLog;
  /** Times of this set's own bookmark requests per host (a subset of hostLog), for hostHasRoom. */
  const ownLog = new Map<string, number[]>();
  // ... and kept across a restart (atomic small JSON), so a fresh process still counts what the last one spent
  const ownFile = join(deps.stateDir, "stations-requests.json");
  let lastOwn = "";
  /** No bookmark fetch on any host before this (the request file was unreadable: fail closed for an hour). */
  let blockedUntil = 0;
  let writeFailed = false;
  const codeOf = (e: unknown): string => {
    const c = (e as { code?: unknown } | null)?.code;
    return typeof c === "string" ? c : "error";
  };
  const hourOf = (ms: number): string => isoZ(Math.floor(ms / HOUR) * HOUR);
  try {
    let raw: string | null = null;
    try {
      raw = readFileSync(ownFile, "utf8");
    } catch (e) {
      if ((e as { code?: unknown }).code !== "ENOENT") throw e;
    }
    if (raw !== null) {
      const j = JSON.parse(raw) as { v?: unknown; hosts?: unknown };
      const hosts = j.hosts;
      if (
        j.v !== 1 ||
        typeof hosts !== "object" ||
        hosts === null ||
        Array.isArray(hosts) ||
        Object.values(hosts).some(
          (times) => !Array.isArray(times) || times.some((t) => !Number.isSafeInteger(t)),
        )
      )
        throw new Error("not the expected shape");
      for (const [host, times] of Object.entries(hosts as Record<string, number[]>))
        ownLog.set(
          normalizeHost(host),
          times.filter((t) => t > deps.now() - HOUR),
        );
      lastOwn = raw;
    }
  } catch (e) {
    blockedUntil = deps.now() + HOUR;
    warn(
      `display-recorder: stations: cannot read the request times (${msgOf(e)}): no station fetches until ${isoZ(blockedUntil)}`,
    );
  }
  /** Writes the request times; false when the write failed (no station fetch until one succeeds). */
  function saveOwn(nowMs: number): boolean {
    const hosts: Record<string, number[]> = {};
    for (const [host, times] of [...ownLog.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      const recent = times.filter((t) => t > nowMs - HOUR);
      ownLog.set(host, recent);
      if (recent.length > 0) hosts[host] = recent;
    }
    const text = JSON.stringify({ v: 1, hosts });
    if (text === lastOwn && !writeFailed) return true;
    try {
      writeAtomic(deps.stateDir, "stations-requests.json", text, 0o600);
      lastOwn = text;
      writeFailed = false;
      return true;
    } catch (e) {
      writeFailed = true;
      warn(
        `display-recorder: stations: cannot save the request times in the hour from ${hourOf(nowMs)} (${codeOf(e)}): no station fetches until it can`,
      );
      return false;
    }
  }
  /** Answers that were a redirect, of the recorder's depth and manual requests (every request less the set's own). */
  const ownRedirects = new Map<string, number[]>();
  const otherRedirects = (host: string, nowMs: number): number => {
    const n = (xs: readonly number[] | undefined): number =>
      (xs ?? []).filter((t) => t > nowMs - HOUR).length;
    return n(deps.redirectLog?.get(host)) - n(ownRedirects.get(host));
  };
  // what the other sources can ask of a host in an hour: worked out once per host and tick (it walks every source)
  let othersAt = -1;
  const othersCache = new Map<string, number>();
  const othersOf = (host: string, nowMs: number): number => {
    if (nowMs !== othersAt) {
      othersAt = nowMs;
      othersCache.clear();
    }
    let n = othersCache.get(host);
    if (n === undefined) {
      n = deps.hostReserve?.(host) ?? 0;
      othersCache.set(host, n);
    }
    return n;
  };
  /** Whether a bookmark fetch of `size` requests fits on `host` now (the clock of the moment, not of the tick start). */
  const room = (host: string, tickMs: number, size: number): boolean => {
    const now = Math.max(deps.now(), tickMs);
    const ok =
      now >= blockedUntil &&
      !writeFailed &&
      otherRedirects(host, now) <= 0 &&
      hostHasRoom(
        hostLog.get(host) ?? [],
        ownLog.get(host) ?? [],
        now,
        hostLimit(host),
        othersOf(host, tickMs),
        size,
      );
    if (!ok)
      warn(
        `display-recorder: stations: no room on ${host} for station fetches in the hour from ${hourOf(now)}`,
      );
    return ok;
  };
  const hostCount = (host: string, nowMs: number): number => {
    const l = (hostLog.get(host) ?? []).filter((t) => t > nowMs - HOUR);
    hostLog.set(host, l);
    return l.length;
  };

  // ---------------------------------------------------------------- state of one station

  // D59 clocks survive a restart: first sight and last reading time per bookmark (atomic small JSON)
  const clockFile = join(deps.stateDir, "stations-state.json");
  const saved = new Map<number, { first_seen: number; last_reading_at: number | null }>();
  let lastClocks = "";
  try {
    const j = JSON.parse(readFileSync(clockFile, "utf8")) as { stations?: Record<string, unknown> };
    for (const [k, v] of Object.entries(j.stations ?? {})) {
      const o = v as { first_seen?: unknown; last_reading_at?: unknown } | null;
      if (
        /^9[0-9]{5}$/.test(k) &&
        o !== null &&
        typeof o === "object" &&
        Number.isSafeInteger(o.first_seen)
      )
        saved.set(Number(k), {
          first_seen: o.first_seen as number,
          last_reading_at: Number.isSafeInteger(o.last_reading_at)
            ? (o.last_reading_at as number)
            : null,
        });
    }
    lastClocks = readFileSync(clockFile, "utf8");
  } catch {
    // no file yet, or unreadable: the clocks start now
  }

  function newState(bm: Bookmark, sha: string, fmt: StationFormat, nowMs: number): St {
    const entry = stationEntry(fmt, bm);
    const parser = stationParserFor(entry);
    const st: St = {
      bm,
      sha,
      fmt,
      entry,
      parser,
      firstSeen: saved.get(bm.bookmark_id)?.first_seen ?? nowMs,
      lastAttempt: null,
      lastChecked: null,
      lastReadingAt: saved.get(bm.bookmark_id)?.last_reading_at ?? null,
      failingSince: null,
      lastErr: null,
      history: new Map(),
      readingFetchedAt: new Map(),
      printed: null,
      newSnow: null,
    };
    rebuild(st);
    return st;
  }

  /** A restart keeps what was recorded: the rounds of the last day are read again from the archive. */
  function rebuild(st: St): void {
    const rows = deps.archive.listFetches(st.bm.bookmark_id);
    if (rows.length === 0) return;
    let lastOk = 0;
    for (const r of rows) {
      st.lastAttempt = Math.max(st.lastAttempt ?? 0, r.fetched_at_ms);
      st.lastChecked = st.lastAttempt;
      if (r.slot_ms !== null) lastOk = Math.max(lastOk, r.slot_ms);
    }
    const rounds = new Map<number, typeof rows>();
    for (const r of rows) {
      if (
        r.slot_ms === null ||
        r.slot_ms < lastOk - 26 * HOUR ||
        r.body_deleted_at_ms !== null ||
        r.status !== 200
      )
        continue;
      rounds.set(r.slot_ms, [...(rounds.get(r.slot_ms) ?? []), r]);
    }
    for (const [slot, group] of [...rounds.entries()].sort((a, b) => a[0] - b[0])) {
      try {
        const responses: RawResponse[] = [];
        for (const r of group) {
          const body = deps.archive.readBody(r.body_sha256);
          if (body === null) throw new Error("body gone");
          responses.push({
            url: r.url,
            final_url: r.final_url,
            status: r.status,
            headers: r.headers,
            body,
            body_sha256: r.body_sha256,
            fetched_at_ms: r.fetched_at_ms,
          });
        }
        apply(st, readStation(st.fmt, st.bm, st.entry, responses), slot);
      } catch (e) {
        deps.log(
          `display-recorder: station ${String(st.bm.bookmark_id)}: archived round skipped: ${msgOf(e)}`,
        );
      }
    }
    if (lastOk === 0) st.failingSince = st.lastAttempt;
    else {
      const later = rows.filter((r) => r.slot_ms === null && r.fetched_at_ms > lastOk);
      st.failingSince = later.length > 0 ? Math.min(...later.map((r) => r.fetched_at_ms)) : null;
    }
  }

  function apply(st: St, read: StationRead, fetchedAt: number): void {
    st.lastChecked = fetchedAt;
    if (!read.ok) {
      st.lastErr = errKind(read);
      st.failingSince ??= fetchedAt;
      return;
    }
    st.lastErr = null;
    st.failingSince = null;
    if (read.kind === "none") return;
    // D59: the reading's own time (a depth reading's instant, the end of a new-snow day), never later than the
    // fetch; a page that keeps showing an old value keeps an old clock
    const rt =
      read.kind === "depth"
        ? (read.readings[read.readings.length - 1]?.at_ms ?? null)
        : Date.parse(`${read.day}T00:00:00Z`) + DAY;
    if (rt !== null && Number.isFinite(rt))
      st.lastReadingAt = Math.max(st.lastReadingAt ?? 0, Math.min(rt, fetchedAt));
    if (read.kind === "depth") {
      const last = read.readings[read.readings.length - 1];
      if (last !== undefined) {
        st.history.set(last.at_ms, last.mm);
        st.readingFetchedAt.set(last.at_ms, fetchedAt);
      }
      for (const t of [...st.history.keys()])
        if (t < fetchedAt - 14 * DAY) {
          st.history.delete(t);
          st.readingFetchedAt.delete(t);
        }
      st.printed = read.stamp;
    } else {
      st.newSnow = { day: read.day, mm: read.mm, period: read.period, fetched_at: fetchedAt };
      st.printed = read.stamp;
    }
  }

  // ---------------------------------------------------------------- reload

  function reload(): void {
    try {
      doReload();
    } catch (e) {
      warn(`display-recorder: stations: reload failed: ${msgOf(e)}`);
    }
  }

  function doReload(): void {
    let target: string;
    try {
      target = readlinkSync(join(deps.dir, "current"));
    } catch (e) {
      warn(`display-recorder: stations: no usable current link in ${deps.dir}: ${msgOf(e)}`);
      return;
    }
    if (!GEN.test(target)) {
      warn(
        `display-recorder: stations: current points at ${JSON.stringify(target)}, not a plain gen-... name`,
      );
      return;
    }
    if (target === loadedGen || target === refusedGen) return;
    const gdir = join(deps.dir, target);
    try {
      const reject: (why: string) => never = (why) => {
        throw new Reject(why);
      };
      let files: { name: string; sha256: string; bytes: number }[];
      try {
        const mp = join(gdir, "MANIFEST.json");
        const st = lstatSync(mp);
        if (!st.isFile()) reject("MANIFEST.json is not a regular file");
        if (st.size > MANIFEST_MAX) reject("MANIFEST.json is larger than 64 KiB");
        const m: unknown = JSON.parse(readFileSync(mp, "utf8"));
        if (typeof m !== "object" || m === null || Array.isArray(m))
          reject("MANIFEST.json is not an object");
        const o = m as Record<string, unknown>;
        if (o["v"] !== 1 || o["generation"] !== target || !Array.isArray(o["files"]))
          reject("MANIFEST.json is for another generation or malformed");
        const seen = new Set<string>();
        files = [];
        for (const x of o["files"]) {
          const e = x as Record<string, unknown> | null;
          if (
            typeof e !== "object" ||
            e === null ||
            typeof e["name"] !== "string" ||
            !FILE.test(e["name"]) ||
            typeof e["sha256"] !== "string" ||
            !/^[0-9a-f]{64}$/.test(e["sha256"]) ||
            typeof e["bytes"] !== "number"
          )
            reject("a manifest entry is malformed or names a path");
          if (seen.has(e["name"])) reject(`${e["name"]} is listed twice`);
          seen.add(e["name"]);
          files.push({ name: e["name"], sha256: e["sha256"], bytes: e["bytes"] });
        }
        files.sort((a, b) => (a.name < b.name ? -1 : 1));
      } catch (e) {
        if (e instanceof Reject) throw e;
        reject(msgOf(e));
      }
      const contents = new Map<string, Uint8Array | null>(); // null = too large to read; refused alone
      for (const f of files) {
        const p = join(gdir, f.name);
        let st;
        try {
          st = lstatSync(p);
        } catch {
          reject(`${f.name} is missing`);
        }
        if (!st.isFile()) reject(`${f.name} is not a regular file`);
        if (st.size > FILE_MAX_READ) {
          contents.set(f.name, null);
          continue;
        }
        const bytes = new Uint8Array(readFileSync(p));
        if (sha256Hex(bytes) !== f.sha256) reject(`${f.name} does not match its manifest hash`);
        contents.set(f.name, bytes);
      }
      // a complete generation: now each bookmark on its own
      const accepted: Bookmark[] = [];
      const next = new Map<number, St>();
      const nowMs = deps.now();
      for (const f of files) {
        const bytes = contents.get(f.name);
        try {
          if (bytes === null || bytes === undefined)
            throw new Error("name: larger than the read limit");
          const v = checkBookmark(bytes, {
            file: f.name,
            formats: deps.formats,
            sourceIds: deps.sourceIds,
            retired: new Set(),
            accepted,
            settleHashes: new Map(),
          });
          if (!v.ok) {
            warn(
              `display-recorder: stations: ${f.name} refused: ${v.reason}: ${safeText(v.detail)}`,
            );
            continue;
          }
          accepted.push(v.bookmark);
          const fmt = deps.formats.get(v.bookmark.format);
          if (fmt === undefined) continue;
          const old = states.get(v.bookmark.bookmark_id);
          next.set(
            v.bookmark.bookmark_id,
            old !== undefined && old.sha === v.sha256 && old.fmt === fmt
              ? old
              : newState(v.bookmark, v.sha256, fmt, nowMs),
          );
        } catch (e) {
          warn(`display-recorder: stations: ${f.name} skipped: ${msgOf(e)}`);
        }
        if (accepted.length > MAX_BOOKMARKS) break;
      }
      states.clear();
      for (const [id, s] of next) {
        states.set(id, s);
        everSeen.add(id);
      }
      loadedGen = target;
      refusedGen = null;
      deps.log(`display-recorder: stations: loaded ${target} (${String(states.size)} bookmarks)`);
    } catch (e) {
      if (!(e instanceof Reject)) throw e;
      refusedGen = target;
      warn(
        `display-recorder: stations: generation ${target} refused (manifest or files): ${e.message}; keeping ${loadedGen ?? "no set"}`,
      );
    }
  }

  // ---------------------------------------------------------------- fetching

  function due(st: St, nowMs: number): boolean {
    if (st.lastAttempt === null) return true;
    if (
      st.failingSince !== null &&
      nowMs - st.failingSince >= BACKOFF_AFTER_MS &&
      nowMs < st.lastAttempt + BACKOFF_EVERY_MS
    )
      return false;
    const s = st.fmt.schedule;
    if (s.every_min !== undefined) return nowMs >= st.lastAttempt + s.every_min * 60_000;
    const after = st.lastAttempt;
    const day0 = Math.floor(after / DAY);
    for (let d = day0; d <= Math.floor(nowMs / DAY); d++)
      for (const hhmm of s.fetch_at ?? []) {
        const t = d * DAY + (Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5))) * 60_000;
        if (t > after && t <= nowMs) return true;
      }
    return false;
  }

  async function fetchOne(
    st: St,
    nowMs: number,
    gate: FetchGate | undefined,
    urls: readonly string[],
  ): Promise<{ source_id: number; fetch_id: number | null; ok: boolean }> {
    const id = st.bm.bookmark_id;
    st.lastAttempt = nowMs;
    st.lastChecked = nowMs;
    let used = 0;
    const refusal = { local: false }; // a limit of ours (not the host) ended a request
    const counted: FetchFn = (url, init) => {
      const u = new URL(url);
      if (u.pathname === "/robots.txt") return deps.baseFetch(url, init);
      const limit = usesHour(st.fmt.data_url)
        ? MAX_REQUESTS_PER_HOUR_ROUND
        : MAX_REQUESTS_PER_FETCH;
      if (used >= limit) {
        refusal.local = true;
        return Promise.reject(
          new Error(`more than ${String(limit)} requests for one bookmark fetch`),
        );
      }
      if (hostCount(u.hostname, nowMs) >= hostLimit(u.hostname)) {
        refusal.local = true;
        return Promise.reject(
          new Error(`host ${u.hostname}: ${String(hostLimit(u.hostname))} requests per hour used`),
        );
      }
      // every request of the fetch, redirect hops and other hosts included, counts against its own host (this one is
      // in `own` already once it was made, so the room for one more is asked)
      if (!room(normalizeHost(u.hostname), nowMs, 1)) {
        refusal.local = true;
        return Promise.reject(
          new Error(`host ${u.hostname}: no room left in this hour for a station fetch`),
        );
      }
      used++;
      const key = normalizeHost(u.hostname);
      const at = deps.now();
      const before = ownLog.get(key) ?? [];
      ownLog.set(key, [...before.filter((t) => t > at - HOUR), at]);
      // written before the request is made: a crash after it still counts it
      if (!saveOwn(at)) {
        ownLog.set(key, before);
        refusal.local = true;
        return Promise.reject(new Error("cannot save the request times"));
      }
      return deps.baseFetch(url, init).then((res) => {
        if (res.status >= 300 && res.status < 400)
          ownRedirects.set(key, [...(ownRedirects.get(key) ?? []), deps.now()]);
        return res;
      }); // the recorder's wrapper records it in the shared host log
    };
    const fetcher = createFetcher({
      fetch: counted,
      lookup: deps.lookup,
      robots: deps.robots,
      now: deps.now,
    });
    const responses: RawResponse[] = [];
    let failure: ErrKind | null = null;
    for (const [i, url] of urls.entries()) {
      if (i > 0 && gate?.overBudget?.() === true) {
        // the tick budget is spent: the round is dropped without a failure or an archived body. Its slot (or
        // interval) is over: the attempt stays written and the next try is the next slot.
        return { source_id: id, fetch_id: null, ok: false };
      }
      const out = await fetcher.get({ url }, st.fmt.hosts);
      if (out.ok || out.answered === true) {
        try {
          gate?.onHostAnswered?.(new URL(url).hostname); // the host asked, not where a redirect ended
        } catch {
          // no host to report
        }
      }
      if (!out.ok) {
        failure = out.error === "robots" ? "robots" : "http";
        if (
          (out.error === "timeout" || out.error === "network") &&
          !refusal.local &&
          out.cached !== true && // a cached robots.txt failure: no request was sent
          out.answered !== true // a robots.txt that answered (5xx, 429) is no silent host
        ) {
          let host = st.fmt.hosts[0] ?? "";
          try {
            host = new URL(out.url).hostname;
          } catch {
            // keep the format's first host
          }
          gate?.onHostDown?.(host);
        }
        break;
      }
      // an hourly-file round: the current hour's file may not be published yet (404); any other failure drops the round
      if (usesHour(st.fmt.data_url) && i === urls.length - 1 && out.response.status === 404)
        continue;
      responses.push(out.response);
      if (out.response.status !== 200) {
        failure = "http";
        break;
      }
    }
    let read: StationRead | null = null;
    if (failure === null) read = readStation(st.fmt, st.bm, st.entry, responses);
    const okRound = failure === null && read !== null && read.ok;
    let first: number | null = null;
    for (const r of responses) {
      const rid = deps.archive.recordFetch({
        source_id: id,
        response: r,
        slot_ms: okRound ? Math.floor(nowMs / 1000) * 1000 : null,
      });
      first ??= rid;
    }
    if (first !== null)
      deps.archive.setParse(
        first,
        read !== null && !read.ok
          ? { ok: false, error: read.error, detail: read.detail }
          : { ok: true, days: [] },
        null,
      );
    if (failure !== null) {
      st.lastErr = failure;
      st.failingSince ??= nowMs;
      return { source_id: id, fetch_id: first, ok: false };
    }
    apply(st, read as StationRead, nowMs);
    return { source_id: id, fetch_id: first, ok: read !== null && read.ok };
  }

  async function fetchDue(
    nowMs: number,
    gate?: FetchGate,
  ): Promise<{ source_id: number; fetch_id: number | null; ok: boolean }[]> {
    const out: { source_id: number; fetch_id: number | null; ok: boolean }[] = [];
    if (writeFailed) saveOwn(deps.now()); // a failed write is tried again before anything is fetched
    const hostsOf = (st: St): { urls: string[]; hosts: string[] } => {
      const urls = requestUrls(st.fmt, st.bm.station_id, nowMs);
      const hosts: string[] = [];
      for (const u of urls) {
        try {
          const h = normalizeHost(new URL(u).hostname);
          if (!hosts.includes(h)) hosts.push(h);
        } catch {
          // keep the format's hosts below
        }
      }
      return { urls, hosts: hosts.length > 0 ? hosts : st.fmt.hosts.map(normalizeHost) };
    };
    const late = gate?.phase === "late";
    const failBookmark = (st: St, e: unknown): void => {
      st.lastAttempt = nowMs;
      st.lastChecked = nowMs;
      st.lastErr = "http";
      st.failingSince ??= nowMs;
      deps.log(`display-recorder: station ${String(st.bm.bookmark_id)} failed: ${msgOf(e)}`);
      out.push({ source_id: st.bm.bookmark_id, fetch_id: null, ok: false });
    };
    // one bookmark whose request URLs cannot be built counts as a failed bookmark; the others still run
    const plans = new Map<St, { urls: string[]; hosts: string[] }>();
    for (const s of states.values()) {
      if (!due(s, nowMs)) continue;
      try {
        const p = hostsOf(s);
        if ((gate?.isLate?.(p.hosts) ?? false) === late) plans.set(s, p);
      } catch (e) {
        if (!late) failBookmark(s, e); // reported once per tick, in the normal phase
      }
    }
    const order = [...plans.keys()].sort(
      (a, b) =>
        (a.lastAttempt ?? -1) - (b.lastAttempt ?? -1) || a.bm.bookmark_id - b.bm.bookmark_id,
    );
    for (const st of order) {
      if (gate?.limit !== undefined && out.length >= gate.limit) break;
      const host = normalizeHost(st.fmt.hosts[0] ?? "");
      hostCount(host, nowMs); // drops what left the rolling hour
      const { urls, hosts } = plans.get(st) as { urls: string[]; hosts: string[] };
      // the whole fetch must fit, on every host its requests go to (the most requests a fetch of this format makes)
      const size = usesHour(st.fmt.data_url) ? MAX_REQUESTS_PER_HOUR_ROUND : MAX_REQUESTS_PER_FETCH;
      if (![host, ...hosts].every((h) => room(h, nowMs, size))) continue; // waits for the next tick
      // a host that did not answer, or a spent tick budget: leave the bookmark untouched and due (no attempt)
      if (gate?.canStart !== undefined && !gate.canStart(hosts)) continue;
      try {
        out.push(await fetchOne(st, nowMs, gate, urls));
      } catch (e) {
        failBookmark(st, e);
      }
    }
    saveOwn(nowMs);
    return out;
  }

  // ---------------------------------------------------------------- the station feed (§21.7)

  function stationFile(st: St, nowMs: number): string {
    const bm = st.bm;
    let depth: unknown = null;
    if (st.fmt.measures === "depth" && st.history.size > 0) {
      const at = Math.max(...st.history.keys());
      const mm = st.history.get(at) ?? 0;
      let ago: number | null = null;
      let bestD = HOUR + 1;
      for (const [t, v] of st.history) {
        const d = Math.abs(t - (at - DAY));
        if (d <= HOUR && d < bestD && t !== at) {
          bestD = d;
          ago = v;
        }
      }
      depth = {
        mm,
        text: `${String(Math.floor(mm / 10))} cm`,
        at_utc: isoZ(at),
        stamp_as_printed: cleanStamp(st.printed ?? isoZ(at)),
        fetched_at: isoZ(st.readingFetchedAt.get(at) ?? nowMs),
        mm_24h_ago: ago,
      };
    }
    const ns = st.newSnow;
    const settle = bm.status === "settle";
    return JSON.stringify({
      v: 1,
      display_only: true,
      verified: settle,
      label: settle ? LABEL_SETTLE : LABEL_DISPLAY,
      bookmark_id: bm.bookmark_id,
      format: bm.format,
      measures: st.fmt.measures,
      name: bm.name,
      network: bm.network,
      station_id: bm.station_id,
      resort: bm.resort,
      region: bm.region,
      lat: bm.lat,
      lon: bm.lon,
      elevation_m: bm.elevation_m,
      distance_km: bm.distance_km,
      page_url: bm.page_url,
      anchor_tz: bm.anchor_tz,
      depth,
      new_snow:
        st.fmt.measures === "new_snow" && ns !== null
          ? {
              day: ns.day,
              mm: ns.mm,
              text: `${String(Math.floor(ns.mm / 10))} cm`,
              period: ns.period,
              fetched_at: isoZ(ns.fetched_at),
            }
          : null,
      last_error_kind: st.lastErr,
      last_checked_at: st.lastChecked === null ? null : isoZ(st.lastChecked),
      generated_at: isoZ(nowMs),
      setup_sha256: st.sha,
    });
  }

  function saveClocks(): void {
    const stations: Record<string, { first_seen: number; last_reading_at: number | null }> = {};
    for (const [id, st] of [...states.entries()].sort((a, b) => a[0] - b[0]))
      stations[String(id)] = { first_seen: st.firstSeen, last_reading_at: st.lastReadingAt };
    const text = JSON.stringify({ v: 1, stations });
    if (text === lastClocks) return;
    try {
      writeAtomic(deps.stateDir, "stations-state.json", text, 0o600);
      lastClocks = text;
    } catch (e) {
      warn(`display-recorder: stations: cannot save the D59 clocks: ${msgOf(e)}`);
    }
  }

  function writeFeed(nowMs: number): void {
    if (loadedGen === null) return;
    const dir = join(deps.feedDir, "stations");
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o755 });
    chmodSync(dir, 0o755);
    const shown = [...states.values()]
      .filter((s) => nowMs - (s.lastReadingAt ?? s.firstSeen) <= HIDE_AFTER_MS) // D59
      .sort((a, b) => a.bm.bookmark_id - b.bm.bookmark_id);
    const texts: { name: string; text: string }[] = [];
    for (const s of shown) {
      try {
        const text = stationFile(s, nowMs);
        if (Buffer.byteLength(text) > FEED_FILE_MAX) throw new Error("larger than 64 KiB");
        texts.push({ name: `${String(s.bm.bookmark_id)}.json`, text });
      } catch (e) {
        deps.log(
          `display-recorder: station ${String(s.bm.bookmark_id)}: feed skipped: ${msgOf(e)}`,
        );
      }
    }
    for (const t of texts) writeAtomic(dir, t.name, t.text);
    const keep = new Set(texts.map((t) => t.name));
    for (const f of readdirSync(dir)) if (FILE.test(f) && !keep.has(f)) unlinkSync(join(dir, f));
    const index = {
      v: 1,
      display_only: true,
      generated_at: isoZ(nowMs),
      generation: loadedGen,
      stations: shown
        .filter((s) => keep.has(`${String(s.bm.bookmark_id)}.json`))
        .map((s) => ({
          bookmark_id: s.bm.bookmark_id,
          file: `${String(s.bm.bookmark_id)}.json`,
          name: s.bm.name,
          resort: s.bm.resort,
          region: s.bm.region,
          label: s.bm.status === "settle" ? LABEL_SETTLE : LABEL_DISPLAY,
        })),
    };
    writeAtomic(dir, "index.json", JSON.stringify(index));
    fsyncDir(dir);
    saveClocks();
  }

  return { reload, fetchDue, writeFeed, ids: () => [...everSeen] };
}
