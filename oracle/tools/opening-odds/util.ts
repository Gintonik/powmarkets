// Small helpers shared by the `fit` and `learn` commands: JSON input, path comparison, exclusive output.
import { readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { writeJsonExclusive } from "./files.ts";
import { lwdSmetGunzip } from "../../src/depth-readers.ts";
import { Failed, Refused } from "./args.ts";

/**
 * A27 review 3: the one place response bodies become text, for `price` and for re-derivation (attach, create-check,
 * learn). Station bodies are decoded exactly as the settlement engine does (oracle/src/engines/depth/v1.ts):
 * UTF-8, fatal, a leading BOM stripped; null = invalid UTF-8 = a rejected body. Forecast bodies: UTF-8, BOM
 * stripped, never fatal.
 */
export function decodeStationBody(body: Uint8Array, gz = false): string | null {
  // docs/oracle.md §20.23: an lwd-smet body is a gzip file; the oracle's capped gunzip, then its strict UTF-8
  if (gz) {
    try {
      return lwdSmetGunzip(body);
    } catch {
      return null;
    }
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(body);
  } catch {
    return null;
  }
}
export const decodeForecastBody = (body: Uint8Array): string => new TextDecoder().decode(body);

function readText(path: string, what: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch {
    throw new Failed(`cannot read ${what} ${path}`);
  }
}

/** Parsed JSON of a file; unreadable -> Failed, not JSON -> `bad(...)`. */
export function readJson(path: string, what: string, bad: string): unknown {
  const text = readText(path, what);
  try {
    return JSON.parse(text);
  } catch {
    throw new Refused(`${bad}: not JSON`);
  }
}

/** A path with its directory resolved through symlinks, so two spellings of one file compare equal. */
function realish(p: string): string {
  const abs = resolve(p);
  try {
    return join(realpathSync(dirname(abs)), basename(abs));
  } catch {
    return abs;
  }
}
export const samePath = (a: string, b: string): boolean => realish(a) === realish(b);

/** Writes a new file, never over an existing name (also when it appears after the check). */
export function writeExclusive(path: string, value: unknown): void {
  try {
    writeJsonExclusive(path, value);
  } catch (e) {
    if (e instanceof Error && "code" in e && e.code === "EEXIST")
      throw new Refused(`output ${path} already exists`);
    throw e;
  }
}
