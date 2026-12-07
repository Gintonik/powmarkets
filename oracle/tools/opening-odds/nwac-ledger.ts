// The consent-network request ledger (docs/pricing.md §11.14 A21.2; our promise to NWAC, docs/oracle.md §20.18, and to
// the Lawinenwarndienst Bayern, §20.24, ARPAV, §20.25, and Avalanche Canada, §20.30). It serves EVERY consent network (sources.ts CONSENT_NETWORKS: nwac, lwd-bayern, arpav, lwd-smet, avalanche-canada); the file keeps its
// first name (`nwac-requests.json`) and the ToolIo field `nwacLedgerPath` so existing state and callers stay valid.
// `price` is its own client of each: at most 1 request per station per rolling 60 minutes, and none in the
// station zone's local 11:00-11:59 and 13:00-13:59 hours (the checkers' slots). ONE ledger per host,
// `$XDG_STATE_HOME/pow-pricing/nwac-requests.json` (default `~/.local/state/pow-pricing/`), shaped
// `{ "<network>:<station_id>": ["YYYY-MM-DDTHH:MM:SSZ", ...] }`, whole seconds, oldest first, the last 48 h kept.
// The rules are checked at run start (`checkGate`, read-only) and again at send time under an exclusive lock
// file beside the ledger (`sendWithLedger`): re-read, re-check with a fresh clock, record the actual send time
// (atomic rewrite), send, release the lock in `finally`. A request that is not sent is not recorded; a failed
// one is. A malformed ledger, or one with an entry over 5 min in the future, refuses and is never overwritten.
// Local files only; no network here.
import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  linkSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeSync,
} from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { CONSENT_NETWORKS } from "../../src/sources.ts";
import { Refused } from "./args.ts";
import {
  ensureDir,
  instantToLocal,
  readRegularFile,
  regularState,
  writeJsonAtomic,
} from "./files.ts";
import { planOf } from "./networks.ts";

export const LEDGER_NAME = "nwac-requests.json";
const HOUR_SEC = 3600;
const KEEP_SEC = 48 * HOUR_SEC;
const FUTURE_SEC = 5 * 60;
const STALE_LOCK_MS = 10 * 60_000;
const LOCK_WAIT_STEP_MS = 250;
const LOCK_WAIT_TRIES = 40;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
/**
 * A ledger key is `<network>:<station_id>` of a consent network (sources.ts CONSENT_NETWORKS) with the station id format
 * of that network's plan (networks.ts keyRe): one list, one pattern per network. Anything else is refused before
 * anything is written.
 */
export function isLedgerKey(key: string): boolean {
  const i = key.indexOf(":");
  if (i < 0) return false;
  const network = key.slice(0, i);
  if (!CONSENT_NETWORKS.some((n) => n === network)) return false;
  const id = key.slice(i + 1);
  // nwac's plan pattern is the loose pre-A27 one (A16-A25 files); its ledger keys were always the nwac_id (1..9999)
  if (network === "nwac") return /^[1-9]\d{0,3}$/.test(id);
  return planOf(network)?.keyRe.test(id) ?? false;
}
/** The checkers' hours (local): no pricing request in them. */
const CHECKER_HOURS: readonly number[] = [11, 13];

const isoSec = (sec: number): string => `${new Date(sec * 1000).toISOString().slice(0, 19)}Z`;
const localHour = (sec: number, tz: string): number =>
  Number(instantToLocal(BigInt(sec), tz).slice(11, 13));

/** The ledger path: `$XDG_STATE_HOME/pow-pricing/` or `~/.local/state/pow-pricing/`. */
export function defaultLedgerPath(): string {
  const xdg = process.env["XDG_STATE_HOME"];
  if (xdg !== undefined && isAbsolute(xdg)) return join(xdg, "pow-pricing", LEDGER_NAME); // a relative one is ignored
  const home = process.env["HOME"] ?? process.env["USERPROFILE"];
  if (home === undefined || !isAbsolute(home))
    throw new Refused(
      "no absolute state directory for the consent-network request ledger (every consent network) (HOME is not absolute)",
    );
  return join(home, ".local", "state", "pow-pricing", LEDGER_NAME);
}

/** The ledger as station key -> request times (unix seconds, ascending); malformed or future-dated refuses. */
function readLedger(path: string, nowSec: number): Map<string, number[]> {
  const out = new Map<string, number[]>();
  if (regularState(path) === "missing") return out;
  let parsed: unknown;
  try {
    parsed = JSON.parse(
      readRegularFile(path, "the consent-network request ledger (every consent network)").toString(
        "utf8",
      ),
    );
  } catch (e) {
    if (e instanceof Refused) throw e;
    throw new Refused(
      "the consent-network request ledger (every consent network) is malformed: not JSON",
    );
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
    throw new Refused(
      "the consent-network request ledger (every consent network) is malformed: not an object",
    );
  const raw = parsed as Record<string, unknown>;
  for (const [k, v] of Object.entries(raw)) {
    const bad = (): Refused =>
      new Refused(`the consent-network request ledger (every consent network) is malformed: ${k}`);
    if (!isLedgerKey(k) || !Array.isArray(v)) throw bad();
    const secs: number[] = [];
    for (const t of v as unknown[]) {
      if (typeof t !== "string" || !ISO_RE.test(t)) throw bad();
      const ms = Date.parse(t);
      if (Number.isNaN(ms)) throw bad();
      if (ms / 1000 > nowSec + FUTURE_SEC)
        throw new Refused(
          `the consent-network request ledger (every consent network) holds an entry in the future: ${k}`,
        );
      secs.push(ms / 1000);
    }
    out.set(
      k,
      secs.sort((a, b) => a - b),
    );
  }
  return out;
}

export type Gate = { limited: false } | { limited: true; nextSec: number };

function decide(mine: readonly number[], tz: string, nowSec: number): Gate {
  const newest = mine.at(-1);
  const recent = newest !== undefined && nowSec - newest < HOUR_SEC;
  if (!recent && !CHECKER_HOURS.includes(localHour(nowSec, tz))) return { limited: false };
  let next = Math.max(nowSec, newest === undefined ? nowSec : newest + HOUR_SEC);
  while (CHECKER_HOURS.includes(localHour(next, tz)))
    next = (Math.floor(next / HOUR_SEC) + 1) * HOUR_SEC;
  return { limited: true, nextSec: next };
}

/** Run-start check (read-only): may a request for `key` be sent at `nowMs`? Nothing is written. */
export function checkGate(ledgerPath: string, key: string, tz: string, nowMs: number): Gate {
  if (!isLedgerKey(key))
    throw new Refused(`the ledger key ${key} is not a consent-network station key`);
  const nowSec = Math.floor(nowMs / 1000);
  return decide(readLedger(ledgerPath, nowSec).get(key) ?? [], tz, nowSec);
}

/**
 * One attempt at the exclusive lock (`O_EXCL`); the file holds this run's pid and a random token. Returns the
 * token, or null when the lock is busy (or vanished meanwhile: the caller tries again). A lock older than
 * 10 min is taken over by renaming it to a unique name (only one run can win the rename), never by
 * unlink-then-create; a fresh lock moved by mistake is put back.
 */
function tryAcquire(lockPath: string): string | null {
  ensureDir(dirname(lockPath));
  const token = randomBytes(16).toString("hex");
  const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL;
  try {
    const fd = openSync(lockPath, flags, 0o600);
    try {
      writeSync(fd, `${process.pid.toString()}\n${token}\n`);
    } finally {
      closeSync(fd);
    }
    return token;
  } catch (e) {
    if (!(e instanceof Error && "code" in e && e.code === "EEXIST")) throw e;
  }
  let before: string;
  try {
    if (Date.now() - statSync(lockPath).mtimeMs <= STALE_LOCK_MS) return null;
    before = readFileSync(lockPath, "utf8");
  } catch {
    return null; // it vanished: the caller retries
  }
  const moved = `${lockPath}.stale-${token}`;
  try {
    renameSync(lockPath, moved);
  } catch {
    return null; // another run took it over first
  }
  try {
    if (readFileSync(moved, "utf8") !== before) linkSync(moved, lockPath); // not the stale one: put it back
  } catch {
    // best effort
  }
  rmSync(moved, { force: true });
  return null;
}

/** Removes the lock only when it still holds this run's token. */
function release(lockPath: string, token: string): void {
  try {
    if (readFileSync(lockPath, "utf8").split("\n")[1] === token) rmSync(lockPath, { force: true });
  } catch {
    // already gone
  }
}

/**
 * Send time: under the exclusive lock, re-reads the ledger, re-checks both rules at a fresh clock reading,
 * records the actual send time, then runs `send`; the lock is released in `finally`. Not allowed: nothing is
 * written and `send` is not called. A lock held by a live run is waited for (about 10 s), then refused.
 */
export async function sendWithLedger<T>(
  ledgerPath: string,
  key: string,
  tz: string,
  clock: () => number,
  sleep: (ms: number) => Promise<void>,
  send: () => Promise<T>,
): Promise<{ sent: true; value: T } | { sent: false; nextSec: number }> {
  if (!isLedgerKey(key))
    throw new Refused(`the ledger key ${key} is not a consent-network station key`);
  const lockPath = `${ledgerPath}.lock`;
  let token: string | null = null;
  for (let i = 0; i < LOCK_WAIT_TRIES && token === null; i++) {
    token = tryAcquire(lockPath);
    if (token === null) await sleep(LOCK_WAIT_STEP_MS);
  }
  if (token === null)
    throw new Refused(
      "the consent-network request ledger (every consent network) is locked by another run",
    );
  try {
    const nowSec = Math.floor(clock() / 1000);
    const ledger = readLedger(ledgerPath, nowSec);
    const gate = decide(ledger.get(key) ?? [], tz, nowSec);
    if (gate.limited) return { sent: false, nextSec: gate.nextSec };
    if (!ledger.has(key)) ledger.set(key, []);
    const kept: [string, string[]][] = [];
    for (const [k, secs] of ledger) {
      const live = secs.filter((t) => nowSec - t <= KEEP_SEC);
      if (k === key) live.push(nowSec);
      if (live.length > 0) kept.push([k, live.map(isoSec)]);
    }
    writeJsonAtomic(ledgerPath, Object.fromEntries(kept));
    return { sent: true, value: await send() };
  } finally {
    release(lockPath, token);
  }
}
