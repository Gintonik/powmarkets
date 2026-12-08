// The Meteo-France API key (docs/oracle.md §20.22 "The API key"). A secret, handled like the IPC tokens (§19.2):
// read ONCE at process start from `$CREDENTIALS_DIRECTORY/meteofrance-apikey` (a systemd credential of the checker
// and display recorder units only), never from an environment variable, never from any other path. The file must be
// a regular file (a symlink or directory is refused); after one trailing newline is stripped it must match a strict
// ALLOWLIST: the portal's key is a JWT (`eyJ...`, three dot-separated base64url parts, `=` padding allowed at the end
// of a part), 100-4096 characters. Anything else disables the network in that process. A failure result names the
// reason only, never the bytes it read; the key is never logged, never part of a URL, an error, an alert, the
// archive, a snapshot or a state file: it is only the request header `apikey` (src/fetch.ts), sent to
// public-api.meteofrance.fr and nowhere else.
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";

export const METEOFRANCE_KEY_CREDENTIAL = "meteofrance-apikey";
export const METEOFRANCE_KEY_MIN = 100;
export const METEOFRANCE_KEY_MAX = 4096;

export type MeteofranceKeyResult =
  | { ok: true; key: string }
  | { ok: false; error: "meteofrance_key_missing" | "meteofrance_key_invalid" };

/** The only accepted shape (measured on the portal's real key: eyJ..., 2 dots, `=` padding). */
const KEY_ALLOWED = /^eyJ[A-Za-z0-9_-]+={0,2}\.[A-Za-z0-9_-]+={0,2}\.[A-Za-z0-9_-]+={0,2}$/;

// Extra layer: a Solana keypair file (a JSON array of 32 or more byte values) is refused by name too. The allowlist
// already excludes it; `creds --meteofrance-key` keeps the same check.
const KEYPAIR_SHAPE = /^\[[0-9]{1,3}(,[0-9]{1,3}){31,}\]$/;

/** True for a key of the allowed shape: an eyJ JWT of 100-4096 characters (see KEY_ALLOWED). */
export function meteofranceKeyValid(key: string): boolean {
  return (
    key.length >= METEOFRANCE_KEY_MIN &&
    key.length <= METEOFRANCE_KEY_MAX &&
    KEY_ALLOWED.test(key) &&
    !KEYPAIR_SHAPE.test(key)
  );
}

/**
 * Reads the credential of this process. Never throws (the process keeps running with the network disabled): no
 * `CREDENTIALS_DIRECTORY`, or no such file, is `meteofrance_key_missing`; anything unreadable or of the wrong shape
 * is `meteofrance_key_invalid`.
 */
export function loadMeteofranceKey(env: Record<string, string | undefined>): MeteofranceKeyResult {
  const dir = env["CREDENTIALS_DIRECTORY"];
  if (dir === undefined || dir === "") return { ok: false, error: "meteofrance_key_missing" };
  const path = join(dir, METEOFRANCE_KEY_CREDENTIAL);
  let fd: number | null = null;
  try {
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(path);
    } catch (e) {
      if ((e as { code?: string }).code === "ENOENT" || (e as { code?: string }).code === "ENOTDIR")
        return { ok: false, error: "meteofrance_key_missing" };
      return { ok: false, error: "meteofrance_key_invalid" };
    }
    if (!st.isFile() || st.isSymbolicLink()) return { ok: false, error: "meteofrance_key_invalid" };
    // at most 4096 characters and one newline: a larger file is never read
    if (st.size > METEOFRANCE_KEY_MAX + 1) return { ok: false, error: "meteofrance_key_invalid" };
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    const fst = fstatSync(fd);
    if (!fst.isFile() || fst.size > METEOFRANCE_KEY_MAX + 1)
      return { ok: false, error: "meteofrance_key_invalid" };
    const buf = Buffer.alloc(METEOFRANCE_KEY_MAX + 2);
    let n = 0;
    for (;;) {
      const r = readSync(fd, buf, n, buf.length - n, null);
      if (r === 0) break;
      n += r;
      if (n >= buf.length) return { ok: false, error: "meteofrance_key_invalid" };
    }
    let text = buf.subarray(0, n).toString("latin1");
    if (text.endsWith("\n")) text = text.slice(0, -1);
    return meteofranceKeyValid(text)
      ? { ok: true, key: text }
      : { ok: false, error: "meteofrance_key_invalid" };
  } catch {
    return { ok: false, error: "meteofrance_key_invalid" };
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // nothing to do
      }
    }
  }
}
