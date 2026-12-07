import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

/**
 * SQLite via node:sqlite: WAL journal, 5 s busy timeout. Switching a fresh
 * file to WAL can fail with SQLITE_BUSY without consulting the busy handler
 * when another process opens it at the same moment, so that step is retried
 * for up to 5 s (plus at most one busy_timeout wait on the last try).
 */
export function openDb(path: string): DatabaseSync {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    const mode = setWalMode(db);
    if (path !== ":memory:" && mode !== "wal") {
      throw new Error(`openDb: journal_mode is "${mode}", expected "wal"`);
    }
  } catch (err) {
    db.close();
    throw err;
  }
  return db;
}

const BUSY_RETRY_MS = 5000;
const sleepCell = new Int32Array(new SharedArrayBuffer(4));

function setWalMode(db: DatabaseSync): string {
  const deadline = Date.now() + BUSY_RETRY_MS;
  for (;;) {
    try {
      const mode = db.prepare("PRAGMA journal_mode = WAL").get()?.journal_mode;
      return typeof mode === "string" ? mode.toLowerCase() : "";
    } catch (err) {
      const code = (err as { errcode?: unknown }).errcode;
      const busy = typeof code === "number" && (code & 0xff) === 5;
      if (!busy || Date.now() >= deadline) throw err;
      Atomics.wait(sleepCell, 0, 0, 20);
    }
  }
}
