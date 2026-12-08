// Archive before parse (docs/oracle.md §3.5, O11): raw bodies content-addressed by sha256 under
// <state>/archive/<sha[0:2]>/<sha>.bin (never overwritten), fetch rows and parse results in
// <state>/archive.sqlite, and gaps. A gap never creates a value.
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ParseResult, RawResponse } from "./adapter.ts";

export function bodyPath(stateDir: string, sha256: string): string {
  return join(stateDir, "archive", sha256.slice(0, 2), `${sha256}.bin`);
}

export interface FetchRow {
  id: number;
  source_id: number;
  url: string;
  final_url: string;
  status: number;
  headers: Record<string, string>;
  body_sha256: string;
  fetched_at_ms: number;
  slot_ms: number | null;
  stamp: string | null;
  parse: ParseResult | null;
  clock_ok: boolean | null; // the clock check at fetch time (null = not recorded), §4.8
  body_deleted_at_ms: number | null; // set on every row of a body when prune deletes it; kept forever
}

export interface Gap {
  source_id: number;
  from_ms: number;
  to_ms: number;
  reason:
    | "fetch_failed"
    | "skipped"
    | "process_down"
    | "stopped"
    | "lane_busy"
    | "unwritable"
    | "clock_bad";
}

export interface Archive {
  putBody(body: Uint8Array): { sha256: string; path: string; created: boolean };
  readBody(sha256: string): Uint8Array | null; // null if absent; throws if the bytes do not hash to sha256
  recordFetch(input: {
    source_id: number;
    response: RawResponse;
    slot_ms?: number | null;
    clock_ok?: boolean | null;
  }): number;
  setParse(fetchId: number, result: ParseResult, stamp?: string | null): void;
  getFetch(id: number): FetchRow | undefined;
  listFetches(sourceId: number): FetchRow[]; // ascending id
  /** The source's rows with afterId < id < beforeId, ascending. */
  listFetchesBetween(sourceId: number, afterId: number, beforeId: number): FetchRow[];
  markGap(g: Gap): void;
  /**
   * §20.18 hard request cap (nwac only): in ONE write transaction, refuse (false) when this archive already holds
   * `max` or more attempts for the source with `at_ms` in (atMs - windowMs, atMs]; otherwise record
   * (source_id, slot_ms, at_ms) and return true. Call it BEFORE sending. Throws when the attempt cannot be written
   * (the caller must then not send). `meta` (§20.22): the URL the attempt is for and the clock check at that
   * time; a restart asks only the URLs never attempted in a slot, and a slot with a bad-clock attempt is never
   * pinned by a re-ingest.
   */
  tryAttempt(
    sourceId: number,
    slotMs: number,
    atMs: number,
    windowMs: number,
    max: number,
    meta?: { url?: string; clockOk?: boolean },
  ): boolean;
  /**
   * The URLs attempted in the slot; `all` is true when an attempt without a URL is recorded for it (an older
   * archive, or a caller that does not name URLs): it counts for every URL of the slot.
   */
  attemptedUrls(sourceId: number, slotMs: number): { all: boolean; urls: string[] };
  /** True when an attempt of the slot was recorded with a bad clock check. */
  attemptClockBad(sourceId: number, slotMs: number): boolean;
  /** Removes the attempt of one URL of the slot (a call that was queued and never sent). */
  dropAttempt(sourceId: number, slotMs: number, url: string): void;
  /** A clock check that failed AFTER the last row was written: every attempt of the slot now says clock_ok = 0. */
  markSlotClockBad(sourceId: number, slotMs: number): void;
  /** True when any attempt is recorded for the source and slot. */
  hasAttempt(sourceId: number, slotMs: number): boolean;
  /** The distinct slots with a recorded attempt for the source, ascending (§20.22: a slot whose every call failed has no row). */
  attemptSlots(sourceId: number): number[];
  /** The latest recorded attempt time (ms) of the source, or null. */
  lastAttemptMs(sourceId: number): number | null;
  gaps(sourceId: number): Gap[]; // ascending from_ms
  afterGap(sourceId: number, atMs: number): boolean;
  /**
   * Delete a body inside one write transaction (excludes recordFetch): `allow` sees every row of ANY source naming
   * the body; only if it returns true is the file removed and `body_deleted_at_ms` set on all those rows.
   */
  deleteBody(sha256: string, atMs: number, allow: (rows: FetchRow[]) => boolean): boolean;
  close(): void;
}

const sha256Hex = (b: Uint8Array): string => createHash("sha256").update(b).digest("hex");
const SHA = /^[0-9a-f]{64}$/;

type Row = Record<string, unknown>;

function toFetchRow(r: Row): FetchRow {
  const parse = r["parse"];
  return {
    id: r["id"] as number,
    source_id: r["source_id"] as number,
    url: r["url"] as string,
    final_url: r["final_url"] as string,
    status: r["status"] as number,
    headers: JSON.parse(r["headers"] as string) as Record<string, string>,
    body_sha256: r["body_sha256"] as string,
    fetched_at_ms: r["fetched_at_ms"] as number,
    slot_ms: (r["slot_ms"] as number | null) ?? null,
    stamp: (r["stamp"] as string | null) ?? null,
    parse: typeof parse === "string" ? (JSON.parse(parse) as ParseResult) : null,
    clock_ok: r["clock_ok"] === null || r["clock_ok"] === undefined ? null : r["clock_ok"] === 1,
    body_deleted_at_ms: (r["body_deleted_at_ms"] as number | null | undefined) ?? null,
  };
}

/** Default directory fsync: open, fsync, close. */
function defaultFsyncDir(dir: string): void {
  const fd = openSync(dir, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Delete every file below `dir` whose name contains `.tmp-` (left by a crashed putBody). */
function sweepTmp(dir: string): void {
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) sweepTmp(p);
    else if (name.includes(".tmp-")) unlinkSync(p);
  }
}

export function openArchive(
  stateDir: string,
  opts?: {
    fsyncDir?: (dir: string) => void;
    /** Test hook: called inside deleteBody's transaction just before COMMIT. */
    beforeDeleteCommit?: (sha256: string) => void;
  },
): Archive {
  const fsyncDir = opts?.fsyncDir ?? defaultFsyncDir;
  /** Create `dir` and any missing parents with mode 0700, fsyncing the parent of each new directory. */
  function mkdir700(dir: string): void {
    if (existsSync(dir)) return;
    mkdir700(dirname(dir));
    mkdirSync(dir, { mode: 0o700 });
    chmodSync(dir, 0o700); // not subject to the umask
    fsyncDir(dirname(dir));
  }
  mkdir700(stateDir);
  chmodSync(stateDir, 0o700); // also for a directory that already existed
  sweepTmp(join(stateDir, "archive"));
  const dbPath = join(stateDir, "archive.sqlite");
  closeSync(openSync(dbPath, "a", 0o600));
  chmodSync(dbPath, 0o600);
  const db = new DatabaseSync(dbPath, { timeout: 10_000 });
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = FULL;
    CREATE TABLE IF NOT EXISTS fetches (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      source_id INTEGER NOT NULL,
      url TEXT NOT NULL,
      final_url TEXT NOT NULL,
      status INTEGER NOT NULL,
      headers TEXT NOT NULL,
      body_sha256 TEXT NOT NULL,
      fetched_at_ms INTEGER NOT NULL,
      slot_ms INTEGER,
      stamp TEXT,
      parse TEXT,
      clock_ok INTEGER,
      body_deleted_at_ms INTEGER
    );
    CREATE INDEX IF NOT EXISTS fetches_source ON fetches (source_id, id);
    CREATE TABLE IF NOT EXISTS gaps (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      source_id INTEGER NOT NULL,
      from_ms INTEGER NOT NULL,
      to_ms INTEGER NOT NULL,
      reason TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS gaps_source ON gaps (source_id, from_ms);
    CREATE TABLE IF NOT EXISTS attempts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      source_id INTEGER NOT NULL,
      slot_ms INTEGER NOT NULL,
      at_ms INTEGER NOT NULL,
      url TEXT,
      clock_ok INTEGER
    );
    CREATE INDEX IF NOT EXISTS attempts_source ON attempts (source_id, at_ms);
  `);
  // An archive created before §4.8 lacks the two newer columns.
  const have = new Set(
    db
      .prepare("PRAGMA table_info(fetches)")
      .all()
      .map((c) => c["name"] as string),
  );
  if (!have.has("clock_ok")) db.exec("ALTER TABLE fetches ADD COLUMN clock_ok INTEGER");
  if (!have.has("body_deleted_at_ms"))
    db.exec("ALTER TABLE fetches ADD COLUMN body_deleted_at_ms INTEGER");
  // an attempt log created before §20.22 round 3 lacks the url and clock columns (such an attempt counts for every URL)
  const haveAttempts = new Set(
    db
      .prepare("PRAGMA table_info(attempts)")
      .all()
      .map((c) => c["name"] as string),
  );
  if (!haveAttempts.has("url")) db.exec("ALTER TABLE attempts ADD COLUMN url TEXT");
  if (!haveAttempts.has("clock_ok")) db.exec("ALTER TABLE attempts ADD COLUMN clock_ok INTEGER");
  for (const ext of ["-wal", "-shm"]) if (existsSync(dbPath + ext)) chmodSync(dbPath + ext, 0o600);
  const stateRoot = stateDir;

  function verified(path: string, sha: string): Uint8Array {
    const bytes = new Uint8Array(readFileSync(path));
    if (sha256Hex(bytes) !== sha) throw new Error(`archive body ${path} does not hash to its name`);
    return bytes;
  }

  function putBody(body: Uint8Array): { sha256: string; path: string; created: boolean } {
    const sha = sha256Hex(body);
    const path = bodyPath(stateRoot, sha);
    if (existsSync(path)) {
      verified(path, sha);
      return { sha256: sha, path, created: false };
    }
    const dir = dirname(path);
    mkdir700(dir);
    const tmp = join(dir, `.tmp-${sha}-${randomBytes(6).toString("hex")}`);
    const fd = openSync(tmp, "wx", 0o600);
    try {
      let off = 0;
      while (off < body.length) off += writeSync(fd, body, off, body.length - off);
      fsyncSync(fd);
    } catch (e) {
      closeSync(fd);
      unlinkSync(tmp);
      throw e;
    }
    closeSync(fd);
    try {
      linkSync(tmp, path); // fails if the name exists: never an overwrite
    } catch (e) {
      unlinkSync(tmp);
      if ((e as NodeJS.ErrnoException).code === "EEXIST") {
        verified(path, sha);
        return { sha256: sha, path, created: false };
      }
      throw e;
    }
    unlinkSync(tmp);
    fsyncDir(dir);
    return { sha256: sha, path, created: true };
  }

  const insertFetch = db.prepare(
    `INSERT INTO fetches (source_id, url, final_url, status, headers, body_sha256, fetched_at_ms, slot_ms, clock_ok)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );

  return {
    putBody,
    readBody(sha256) {
      if (!SHA.test(sha256)) throw new Error("not a sha256");
      const path = bodyPath(stateRoot, sha256);
      if (!existsSync(path)) return null;
      return verified(path, sha256);
    },
    recordFetch({ source_id, response, slot_ms, clock_ok }) {
      if (sha256Hex(response.body) !== response.body_sha256)
        throw new Error("response body_sha256 does not match the body");
      // The write lock is taken before the body is stored: a delete re-checking its rows cannot interleave.
      db.exec("BEGIN IMMEDIATE");
      try {
        putBody(response.body); // body first: no body, no row
        const r = insertFetch.run(
          source_id,
          response.url,
          response.final_url,
          response.status,
          JSON.stringify(response.headers),
          response.body_sha256,
          response.fetched_at_ms,
          slot_ms ?? null,
          clock_ok === undefined || clock_ok === null ? null : clock_ok ? 1 : 0,
        );
        db.exec("COMMIT");
        return Number(r.lastInsertRowid);
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    },
    deleteBody(sha256, atMs, allow) {
      if (!SHA.test(sha256)) throw new Error("not a sha256");
      db.exec("BEGIN IMMEDIATE");
      try {
        const rows = db
          .prepare("SELECT * FROM fetches WHERE body_sha256 = ? ORDER BY id")
          .all(sha256)
          .map(toFetchRow);
        if (!allow(rows)) {
          db.exec("ROLLBACK");
          return false;
        }
        db.prepare("UPDATE fetches SET body_deleted_at_ms = ? WHERE body_sha256 = ?").run(
          atMs,
          sha256,
        );
        opts?.beforeDeleteCommit?.(sha256);
        db.exec("COMMIT");
      } catch (e) {
        try {
          db.exec("ROLLBACK");
        } catch {
          // already rolled back
        }
        throw e;
      }
      // The rows are committed as deleted first; the file is unlinked only after COMMIT.
      const path = bodyPath(stateRoot, sha256);
      if (existsSync(path)) unlinkSync(path);
      return true;
    },
    listFetchesBetween(sourceId, afterId, beforeId) {
      return db
        .prepare("SELECT * FROM fetches WHERE source_id = ? AND id > ? AND id < ? ORDER BY id")
        .all(sourceId, afterId, beforeId)
        .map(toFetchRow);
    },
    setParse(fetchId, result, stamp) {
      const r = db
        .prepare("UPDATE fetches SET parse = ?, stamp = ? WHERE id = ? AND parse IS NULL")
        .run(JSON.stringify(result), stamp ?? null, fetchId);
      if (r.changes === 0)
        throw new Error(`fetch ${fetchId}: unknown id or parse result already stored`);
    },
    getFetch(id) {
      const r = db.prepare("SELECT * FROM fetches WHERE id = ?").get(id);
      return r === undefined ? undefined : toFetchRow(r);
    },
    listFetches(sourceId) {
      return db
        .prepare("SELECT * FROM fetches WHERE source_id = ? ORDER BY id")
        .all(sourceId)
        .map(toFetchRow);
    },
    markGap(g) {
      if (!(g.to_ms > g.from_ms)) throw new Error("gap must have to_ms > from_ms");
      db.prepare("INSERT INTO gaps (source_id, from_ms, to_ms, reason) VALUES (?, ?, ?, ?)").run(
        g.source_id,
        g.from_ms,
        g.to_ms,
        g.reason,
      );
    },
    tryAttempt(sourceId, slotMs, atMs, windowMs, max, meta) {
      db.exec("BEGIN IMMEDIATE");
      try {
        const n = db
          .prepare(
            // no upper bound: an attempt stamped after "now" (the clock stepped back) still counts (fail closed)
            "SELECT COUNT(*) AS n FROM attempts WHERE source_id = ? AND at_ms > ?",
          )
          .get(sourceId, atMs - windowMs);
        if (((n?.["n"] as number | undefined) ?? 0) >= max) {
          db.exec("COMMIT");
          return false;
        }
        db.prepare(
          "INSERT INTO attempts (source_id, slot_ms, at_ms, url, clock_ok) VALUES (?, ?, ?, ?, ?)",
        ).run(
          sourceId,
          slotMs,
          atMs,
          meta?.url ?? null,
          meta?.clockOk === undefined ? null : meta.clockOk ? 1 : 0,
        );
        db.exec("COMMIT");
        return true;
      } catch (e) {
        try {
          db.exec("ROLLBACK");
        } catch {
          // the original error is the one that matters
        }
        throw e;
      }
    },
    hasAttempt(sourceId, slotMs) {
      return (
        db
          .prepare("SELECT 1 AS x FROM attempts WHERE source_id = ? AND slot_ms = ? LIMIT 1")
          .get(sourceId, slotMs) !== undefined
      );
    },
    attemptedUrls(sourceId, slotMs) {
      const rows = db
        .prepare("SELECT url FROM attempts WHERE source_id = ? AND slot_ms = ? ORDER BY id")
        .all(sourceId, slotMs);
      const urls: string[] = [];
      let all = false;
      for (const r of rows) {
        const u = r["url"];
        if (typeof u === "string") urls.push(u);
        else all = true;
      }
      return { all, urls };
    },
    attemptClockBad(sourceId, slotMs) {
      return (
        db
          .prepare(
            "SELECT 1 AS x FROM attempts WHERE source_id = ? AND slot_ms = ? AND clock_ok = 0 LIMIT 1",
          )
          .get(sourceId, slotMs) !== undefined
      );
    },
    dropAttempt(sourceId, slotMs, url) {
      db.prepare(
        "DELETE FROM attempts WHERE id = (SELECT MAX(id) FROM attempts WHERE source_id = ? AND slot_ms = ? AND url = ?)",
      ).run(sourceId, slotMs, url);
    },
    markSlotClockBad(sourceId, slotMs) {
      db.prepare("UPDATE attempts SET clock_ok = 0 WHERE source_id = ? AND slot_ms = ?").run(
        sourceId,
        slotMs,
      );
    },
    attemptSlots(sourceId) {
      return db
        .prepare(
          "SELECT DISTINCT slot_ms AS s FROM attempts WHERE source_id = ? ORDER BY slot_ms ASC",
        )
        .all(sourceId)
        .map((r) => r["s"] as number);
    },
    lastAttemptMs(sourceId) {
      const r = db
        .prepare("SELECT MAX(at_ms) AS m FROM attempts WHERE source_id = ?")
        .get(sourceId);
      return (r?.["m"] as number | null | undefined) ?? null;
    },
    gaps(sourceId) {
      return db
        .prepare(
          "SELECT source_id, from_ms, to_ms, reason FROM gaps WHERE source_id = ? ORDER BY from_ms, id",
        )
        .all(sourceId)
        .map((r) => ({
          source_id: r["source_id"] as number,
          from_ms: r["from_ms"] as number,
          to_ms: r["to_ms"] as number,
          reason: r["reason"] as Gap["reason"],
        }));
    },
    afterGap(sourceId, atMs) {
      const p = db
        .prepare(
          "SELECT MAX(fetched_at_ms) AS p FROM fetches WHERE source_id = ? AND status = 200 AND json_extract(parse, '$.ok') = 1 AND fetched_at_ms < ?",
        )
        .get(sourceId, atMs);
      const prev = (p?.["p"] as number | null | undefined) ?? null;
      const g =
        prev === null
          ? db
              .prepare("SELECT 1 AS x FROM gaps WHERE source_id = ? AND from_ms < ? LIMIT 1")
              .get(sourceId, atMs)
          : db
              .prepare(
                "SELECT 1 AS x FROM gaps WHERE source_id = ? AND from_ms < ? AND to_ms > ? LIMIT 1",
              )
              .get(sourceId, atMs, prev);
      return g !== undefined;
    },
    close() {
      db.close();
    },
  };
}
