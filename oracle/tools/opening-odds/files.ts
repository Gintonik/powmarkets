// The file and time helpers of the opening-odds tool (docs/pricing.md §11.14 A1). The tool does not
// import the oracle's admin modules (they load chain and signer code); this module holds the few
// things it needs: local record reads, atomic and exclusive writes, local time, and the CLI wrapper.
// Node built-ins node:fs and node:path only; time zones through Intl; no environment is read here.
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { resolveLocal } from "../../src/days.ts";
import { Refused, type ToolIo } from "./args.ts";

/** A local record that exists but cannot be read or parsed (never overwritten silently). */
export class LocalRecordError extends Error {
  constructor(path: string) {
    super(`refused: local record unreadable (${path})`);
    this.name = "LocalRecordError";
  }
}

/** The JSON object in `path`, null when the file does not exist; unreadable or corrupt throws. */
export function readRecordFile(path: string): Record<string, unknown> | null {
  if (!existsSync(path)) return null;
  try {
    const j: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (typeof j !== "object" || j === null || Array.isArray(j)) throw new Error("not an object");
    return j as Record<string, unknown>;
  } catch {
    throw new LocalRecordError(path);
  }
}

/** Creates `dir` and any missing parents with mode 0700 (record directories are private). */
export function ensureDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
}

/** Writes `data` to a new temp file next to `path` (O_EXCL, O_NOFOLLOW, mode 0600) and fsyncs it. */
function writeTemp(path: string, data: string | Uint8Array): string {
  const dir = dirname(path);
  ensureDir(dir);
  const tmp = join(dir, `.${basename(path)}.tmp-${process.pid.toString()}`);
  const fd = openSync(
    tmp,
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW,
    0o600,
  );
  try {
    writeSync(fd, typeof data === "string" ? Buffer.from(data, "utf8") : data);
    fsyncSync(fd);
  } catch (e) {
    closeSync(fd);
    rmSync(tmp, { force: true });
    throw e;
  }
  closeSync(fd);
  return tmp;
}

/** Temp file in the same directory, fsynced, then renamed over `path`. */
export function writeFileAtomic(path: string, data: string | Uint8Array): void {
  renameSync(writeTemp(path, data), path);
}

/**
 * Creates `path` and fails (EEXIST) when anything is already there: the data goes to a temp file
 * that is hard-linked to the final name, so an existing name is never replaced.
 */
export function writeFileExclusive(path: string, data: string | Uint8Array): void {
  const tmp = writeTemp(path, data);
  try {
    linkSync(tmp, path);
  } finally {
    rmSync(tmp, { force: true });
  }
}

/** A directory that exists must be a real directory (not a symlink); absent is fine. */
export function realDirOrAbsent(path: string): void {
  let st;
  try {
    st = lstatSync(path);
  } catch {
    return;
  }
  if (st.isSymbolicLink()) throw new Refused(`${path} is a symlink`);
  if (!st.isDirectory()) throw new Refused(`${path} is not a directory`);
}

/**
 * A17.2: whether `path` is there, checked with lstat before anything opens it. A symlink, a FIFO, a
 * device or a directory is refused (`not a regular file: <name>`), so nothing blocks or follows a link.
 */
export function regularState(path: string): "missing" | "regular" {
  let st;
  try {
    st = lstatSync(path);
  } catch {
    return "missing";
  }
  if (!st.isFile()) throw new Refused(`not a regular file: ${basename(path)}`);
  return "regular";
}

/** The bytes of a regular file; a missing one is a refusal, a non-regular one too. */
export function readRegularFile(path: string, what: string): Buffer {
  if (regularState(path) === "missing") throw new Refused(`cannot read ${what}: ${path}`);
  try {
    return readFileSync(path);
  } catch {
    throw new Refused(`cannot read ${what}: ${path}`);
  }
}

/** JSON, 2-space indent, plus a newline. */
export const jsonText = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;

export function writeJsonAtomic(path: string, value: unknown): void {
  writeFileAtomic(path, jsonText(value));
}

/** Like writeJsonAtomic, but never replaces an existing file. */
export function writeJsonExclusive(path: string, value: unknown): void {
  writeFileExclusive(path, jsonText(value));
}

// ---------------------------------------------------------------- local time

function realDate(y: number, mo: number, d: number): boolean {
  if (mo < 1 || mo > 12 || d < 1) return false;
  const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
  const dim = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][mo - 1] ?? 0;
  return d <= dim;
}

/** `YYYY-MM-DD HH:MM` wall time in `tz` as a unix instant (seconds); a gap or a fold is refused. */
export function localToInstant(text: string, tz: string): bigint {
  const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})$/.exec(text);
  if (m === null) throw new Error(`not YYYY-MM-DD HH:MM: ${JSON.stringify(text)}`);
  const [y, mo, d, h, mi] = m.slice(1).map(Number) as [number, number, number, number, number];
  if (!realDate(y, mo, d) || h > 23 || mi > 59) throw new Error(`not a real time: ${text}`);
  const dayNum = Math.floor(Date.UTC(y, mo - 1, d) / 86_400_000);
  const t = resolveLocal(tz, dayNum, h * 3600 + mi * 60);
  if (t === null) throw new Error(`${text} does not exist or occurs twice in ${tz}`);
  return BigInt(t);
}

/** `YYYY-MM-DD HH:MM` of a unix instant (seconds) in `tz` (display only). */
export function instantToLocal(sec: bigint, tz: string): string {
  const f = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    calendar: "gregory",
    numberingSystem: "latn",
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
  const p: Record<string, string> = {};
  for (const part of f.formatToParts(Number(sec) * 1000)) p[part.type] = part.value;
  return `${p["year"] ?? ""}-${p["month"] ?? ""}-${p["day"] ?? ""} ${p["hour"] ?? ""}:${p["minute"] ?? ""}`;
}

/** The sources lock file beside a sources file. */
export const lockPathFor = (sourcesPath: string): string =>
  join(dirname(sourcesPath), "sources.lock.json");

// ---------------------------------------------------------------- process wrapper

/** The real process I/O for the CLI entry: argv, stdout, stderr and nothing else (the environment is read only by learn, in chain.ts). */
export async function toolMain(run: (io: ToolIo) => Promise<number>): Promise<void> {
  const io: ToolIo = {
    argv: process.argv.slice(2),
    stdout: (l) => process.stdout.write(`${l}\n`),
    stderr: (l) => process.stderr.write(`${l}\n`),
  };
  process.exitCode = await run(io);
}
