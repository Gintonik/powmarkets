// The sign-once lock of the key holder (docs/oracle.md §19.1a, O25, O26, O30, O35, D43, D44). The only module
// that imports key.ts: a signature leaves this process only through `Lock.sign`, after every check below.
//
// Order of one request: report (1) -> series (2) -> clock skew (3) -> fresh state (4) -> rates -> one BEGIN
// IMMEDIATE transaction (5: outcome lock, day values, per-market rate; COMMIT) -> high-water mark, file and
// directory fsynced (6) -> sign, self-verify, reply (7). Lock, day and signature rows are never deleted.
// Everything here is synchronous, so two requests can never interleave (the "mutex" of §19.1a).
import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { KeydRefusal } from "./errors.ts";
import { loadSigningKey, type SigningKey } from "./key.ts";
import { readReport } from "./report.ts";
import { parseSeries } from "./series.ts";

export const SKEW_MAX_S = 300;
export const CHAIN_REGRESSION_MAX_S = 120;
export const GAP_NEW_EPOCH_S = 900;
export const MARKET_RATE_MS = 60_000;
export const RATE_PER_MIN = 20;
const ALIVE_EVERY_MS = 60_000;

export interface LockOpts {
  index: 0 | 1 | 2;
  pubkeyHex: string;
  programIdHex: string;
  cluster: string;
  credentialsDirectory: string | undefined;
  stateDir: string;
  hwmDir: string;
  now: () => number; // wall ms
  log: (obj: Record<string, unknown>) => void;
  credentialsDirPattern?: RegExp;
  credentialsDirOwner?: number;
}
export interface SignRequest {
  report_hex: unknown;
  series_text: unknown;
  window_start_s: unknown;
  chain_s: unknown;
}
export type SignReply = { signature_hex: string } | { refused: string };
export interface Lock {
  pubkeyHex: string;
  sign(req: SignRequest): SignReply;
  /** Writes `last_alive_s` (also called by the 60 s timer). */
  alive(): void;
  close(): void;
}

interface Hwm {
  seq: number;
  last_alive_s: number;
  sign_epoch_s: number | null;
  pubkey_hex: string;
  program_id_hex: string;
  cluster: string;
  hwm_chain_s: number;
}

const stateErr = (msg: string): KeydRefusal => new KeydRefusal("state", msg);
const sha256hex = (b: string): string =>
  createHash("sha256").update(Buffer.from(b, "utf8")).digest("hex");

function fsyncDir(dir: string): void {
  const fd = openSync(dir, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Atomic rewrite: temp file, fsync, rename, fsync the directory. */
function writeHwmFile(dir: string, h: Hwm): void {
  const tmp = join(dir, "hwm.json.tmp");
  const fd = openSync(tmp, "w", 0o600);
  try {
    writeSync(fd, JSON.stringify(h) + "\n");
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, join(dir, "hwm.json"));
  fsyncDir(dir);
}

function readHwmFile(dir: string): Hwm {
  let o: unknown;
  try {
    o = JSON.parse(readFileSync(join(dir, "hwm.json"), "utf8"));
  } catch {
    throw stateErr("hwm.json is unreadable");
  }
  const r = (typeof o === "object" ? o : null) as Record<string, unknown> | null;
  const int = (k: string): number => {
    const v = r?.[k];
    if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0)
      throw stateErr(`hwm.json: ${k} is not a counter`);
    return v;
  };
  const str = (k: string): string => {
    const v = r?.[k];
    if (typeof v !== "string") throw stateErr(`hwm.json: ${k} is not text`);
    return v;
  };
  const epoch = r?.["sign_epoch_s"] ?? null;
  if (epoch !== null && (typeof epoch !== "number" || !Number.isSafeInteger(epoch)))
    throw stateErr("hwm.json: sign_epoch_s is invalid");
  return {
    seq: int("seq"),
    last_alive_s: int("last_alive_s"),
    sign_epoch_s: epoch,
    pubkey_hex: str("pubkey_hex"),
    program_id_hex: str("program_id_hex"),
    cluster: str("cluster"),
    hwm_chain_s: int("hwm_chain_s"),
  };
}

export function openLock(o: LockOpts): Lock {
  const letter = (["a", "b", "c"] as const)[o.index];
  const key: SigningKey = loadSigningKey({
    credentialsDirectory: o.credentialsDirectory,
    letter,
    pubkeyHex: o.pubkeyHex,
    ...(o.credentialsDirPattern === undefined
      ? {}
      : { credentialsDirPattern: o.credentialsDirPattern }),
    ...(o.credentialsDirOwner === undefined ? {} : { credentialsDirOwner: o.credentialsDirOwner }),
  });
  o.log({ msg: "key_loaded", index: o.index, pubkey_hex: key.pubkeyHex });

  mkdirSync(o.stateDir, { recursive: true, mode: 0o700 });
  mkdirSync(o.hwmDir, { recursive: true, mode: 0o700 });
  const dbPath = join(o.stateDir, "sign.sqlite");
  const hwmPath = join(o.hwmDir, "hwm.json");
  const tmpPath = join(o.hwmDir, "hwm.json.tmp");
  if (existsSync(tmpPath)) unlinkSync(tmpPath);
  const dbExists = existsSync(dbPath);
  const hwmExists = existsSync(hwmPath);
  if (dbExists !== hwmExists)
    throw stateErr("only one of sign.sqlite and hwm.json exists (restored or partly lost state)");

  if (!dbExists) closeSync(openSync(dbPath, "a", 0o600));
  chmodSync(dbPath, 0o600);
  const db = new DatabaseSync(dbPath, { timeout: 10_000 });
  const nowS = (): number => Math.floor(o.now() / 1000);
  let hwm: Hwm;
  try {
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS meta (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        state_created_at_s INTEGER,
        sign_epoch_s INTEGER,
        pubkey_hex TEXT NOT NULL,
        program_id_hex TEXT NOT NULL,
        cluster TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sign_lock (
        market TEXT PRIMARY KEY,
        outcome INTEGER NOT NULL,
        first_report_sha256 TEXT NOT NULL,
        first_at_ms INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS used_days (
        market TEXT NOT NULL,
        day TEXT NOT NULL,
        mm INTEGER NOT NULL,
        source_id INTEGER NOT NULL,
        start_mm INTEGER,
        end_mm INTEGER,
        PRIMARY KEY (market, day)
      );
      CREATE TABLE IF NOT EXISTS signatures (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        market TEXT NOT NULL,
        nonce TEXT NOT NULL,
        report_sha256 TEXT NOT NULL,
        outcome INTEGER NOT NULL,
        value_mm INTEGER NOT NULL,
        observed_until TEXT NOT NULL,
        raw_data_hash TEXT NOT NULL,
        at_ms INTEGER NOT NULL
      );
    `);
    // v4 (§20.14.5): older state files gain the two nullable columns; a stored NULL never matches a number.
    const cols = db.prepare("PRAGMA table_info(used_days)").all();
    for (const c of ["start_mm", "end_mm"])
      if (!cols.some((r) => r["name"] === c))
        db.exec(`ALTER TABLE used_days ADD COLUMN ${c} INTEGER`);
    for (const ext of ["-wal", "-shm"])
      if (existsSync(dbPath + ext)) chmodSync(dbPath + ext, 0o600);

    const maxSeqRow = db.prepare("SELECT MAX(seq) AS s FROM signatures").get();
    const maxSeq = Number(maxSeqRow?.["s"] ?? 0);
    if (!dbExists) {
      db.prepare(
        "INSERT INTO meta (id, state_created_at_s, sign_epoch_s, pubkey_hex, program_id_hex, cluster) VALUES (1, NULL, NULL, ?, ?, ?)",
      ).run(o.pubkeyHex, o.programIdHex, o.cluster);
      hwm = {
        seq: 0,
        last_alive_s: nowS(),
        sign_epoch_s: null,
        pubkey_hex: o.pubkeyHex,
        program_id_hex: o.programIdHex,
        cluster: o.cluster,
        hwm_chain_s: 0,
      };
      writeHwmFile(o.hwmDir, hwm);
    } else {
      const meta = db.prepare("SELECT * FROM meta WHERE id = 1").get();
      if (meta === undefined) throw stateErr("sign.sqlite has no meta row");
      const fromFile = readHwmFile(o.hwmDir);
      for (const [what, k, p, c] of [
        ["meta", meta["pubkey_hex"], meta["program_id_hex"], meta["cluster"]],
        ["hwm.json", fromFile.pubkey_hex, fromFile.program_id_hex, fromFile.cluster],
      ] as const)
        if (k !== o.pubkeyHex || p !== o.programIdHex || c !== o.cluster)
          throw stateErr(`${what} belongs to another key, program or cluster`);
      if (fromFile.seq > maxSeq)
        throw stateErr("sign.sqlite is older than the high-water mark (restored or partly lost)");
      const metaEpoch = (meta["sign_epoch_s"] as number | null) ?? null;
      const epoch =
        metaEpoch !== null && fromFile.sign_epoch_s !== null
          ? Math.max(metaEpoch, fromFile.sign_epoch_s)
          : (metaEpoch ?? fromFile.sign_epoch_s);
      hwm = { ...fromFile, sign_epoch_s: epoch, seq: Math.max(fromFile.seq, maxSeq) };
      // Gap rule (O30): a gap over 15 min since the last sign of life starts a new sign epoch.
      if (nowS() - hwm.last_alive_s > GAP_NEW_EPOCH_S) {
        hwm.sign_epoch_s = null;
        db.prepare(
          "UPDATE meta SET sign_epoch_s = NULL, state_created_at_s = NULL WHERE id = 1",
        ).run();
      }
      hwm.last_alive_s = nowS();
      writeHwmFile(o.hwmDir, hwm);
    }
  } catch (e) {
    db.close();
    throw e;
  }

  const getLock = db.prepare("SELECT outcome FROM sign_lock WHERE market = ?");
  const insLock = db.prepare(
    "INSERT INTO sign_lock (market, outcome, first_report_sha256, first_at_ms) VALUES (?, ?, ?, ?)",
  );
  const getDay = db.prepare(
    "SELECT mm, source_id, start_mm, end_mm FROM used_days WHERE market = ? AND day = ?",
  );
  const insDay = db.prepare(
    "INSERT INTO used_days (market, day, mm, source_id, start_mm, end_mm) VALUES (?, ?, ?, ?, ?, ?)",
  );
  const lastSig = db.prepare("SELECT MAX(at_ms) AS t FROM signatures WHERE market = ?");
  const insSig = db.prepare(
    `INSERT INTO signatures (market, nonce, report_sha256, outcome, value_mm, observed_until, raw_data_hash, at_ms)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const setEpoch = db.prepare(
    "UPDATE meta SET sign_epoch_s = ?, state_created_at_s = COALESCE(state_created_at_s, ?) WHERE id = 1",
  );
  const clearEpoch = db.prepare(
    "UPDATE meta SET sign_epoch_s = NULL, state_created_at_s = NULL WHERE id = 1",
  );
  const rateWindow: number[] = [];
  let closed = false;

  const persist = (): void => {
    writeHwmFile(o.hwmDir, hwm);
  };
  const timer = setInterval(() => {
    try {
      lock.alive();
    } catch {
      // a failed refresh only means a later start may begin a new epoch, which is the safe side
    }
  }, ALIVE_EVERY_MS);
  timer.unref();

  /** The one gap rule (§19.7b item 16), run before last_alive_s is ever rewritten: a gap over 15 min ends the epoch. */
  function noteGap(wallS: number): void {
    if (wallS - hwm.last_alive_s > GAP_NEW_EPOCH_S && hwm.sign_epoch_s !== null) {
      clearEpoch.run();
      hwm.sign_epoch_s = null;
      persist();
    }
  }

  const lock: Lock = {
    pubkeyHex: key.pubkeyHex,
    alive() {
      if (closed) return;
      noteGap(nowS()); // an overdue timer after a snapshot restore must not hide the gap
      hwm.last_alive_s = nowS();
      persist();
    },
    sign(req: SignRequest): SignReply {
      const wallMs = o.now();
      const wallS = Math.floor(wallMs / 1000);
      // 1: the report
      const rep = readReport(req.report_hex, o.programIdHex);
      if (rep === null) return { refused: "report" };
      const reportHex = req.report_hex as string;
      // 2: the series behind raw_data_hash
      const ser = parseSeries(req.series_text);
      if (
        ser === null ||
        ser.sourceId !== rep.sourceId ||
        ser.rulesHashHex !== rep.rulesHashHex ||
        sha256hex(req.series_text as string) !== rep.rawDataHashHex ||
        ser.sumMm !== rep.valueMm
      )
        return { refused: "series" };
      // 3: clocks
      const ws = req.window_start_s;
      const cs = req.chain_s;
      if (
        typeof ws !== "number" ||
        typeof cs !== "number" ||
        !Number.isSafeInteger(ws) ||
        !Number.isSafeInteger(cs) ||
        ws < 0 ||
        cs < 0
      )
        return { refused: "bad_request" };
      if (Math.abs(wallS - cs) > SKEW_MAX_S || cs < hwm.hwm_chain_s - CHAIN_REGRESSION_MAX_S)
        return { refused: "clock_skew" };
      // Gap rule while running (§19.7b item 16): a RAM-snapshot restore or a resume starts a new sign epoch.
      noteGap(wallS);
      // 4: fresh state; the epoch is set by the first request that passed the skew check
      if (hwm.sign_epoch_s === null) {
        const epoch = Math.max(wallS, cs);
        setEpoch.run(epoch, epoch);
        hwm.sign_epoch_s = epoch;
        persist();
      }
      if (ws < hwm.sign_epoch_s) return { refused: "fresh_state" };
      // rates (20 a minute overall)
      while (rateWindow.length > 0 && (rateWindow[0] ?? 0) <= wallMs - 60_000) rateWindow.shift();
      if (rateWindow.length >= RATE_PER_MIN) return { refused: "rate" };
      rateWindow.push(wallMs);

      // 5: one transaction
      const reportSha = sha256hex(reportHex);
      let seq: number;
      db.exec("BEGIN IMMEDIATE");
      try {
        const lk = getLock.get(rep.marketHex);
        if (lk !== undefined && lk["outcome"] !== rep.outcome) {
          db.exec("ROLLBACK");
          o.log({ msg: "sign_conflict", index: o.index, market: rep.marketHex });
          return { refused: "outcome_lock" };
        }
        if (lk === undefined) insLock.run(rep.marketHex, rep.outcome, reportSha, wallMs);
        for (const d of ser.days) {
          const row = getDay.get(rep.marketHex, d.day);
          if (row === undefined)
            insDay.run(rep.marketHex, d.day, d.mm, d.sourceId, d.startMm, d.endMm);
          else if (
            row["mm"] !== d.mm ||
            row["source_id"] !== d.sourceId ||
            row["start_mm"] !== d.startMm ||
            row["end_mm"] !== d.endMm
          ) {
            db.exec("ROLLBACK");
            return { refused: "day_changed" };
          }
        }
        const last = lastSig.get(rep.marketHex)?.["t"];
        // Whole seconds, like the fresh-state comparison (§19.7a item 8): 59 s refuses, 60 s signs.
        if (typeof last === "number" && wallS - Math.floor(last / 1000) < MARKET_RATE_MS / 1000) {
          db.exec("ROLLBACK");
          return { refused: "market_rate" };
        }
        const r = insSig.run(
          rep.marketHex,
          rep.nonce.toString(),
          reportSha,
          rep.outcome,
          rep.valueMm,
          rep.observedUntil.toString(),
          rep.rawDataHashHex,
          wallMs,
        );
        seq = Number(r.lastInsertRowid);
        db.exec("COMMIT");
      } catch (e) {
        try {
          db.exec("ROLLBACK");
        } catch {
          // no transaction left
        }
        throw e;
      }
      // 6: the high-water mark, file and directory fsynced, before any signature is released
      hwm.seq = Math.max(hwm.seq, seq);
      hwm.hwm_chain_s = Math.max(hwm.hwm_chain_s, cs);
      hwm.last_alive_s = wallS;
      persist();
      // 7: only now sign
      const signature = key.signBytes(Buffer.from(reportHex, "hex"));
      return { signature_hex: Buffer.from(signature).toString("hex") };
    },
    close() {
      if (closed) return;
      try {
        lock.alive();
      } catch {
        // see the timer
      }
      closed = true;
      clearInterval(timer);
      db.close();
    },
  };
  return lock;
}
