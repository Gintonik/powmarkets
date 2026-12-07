// `recent`: a read-only view of the last N inbox submissions (docs/oracle.md §14.6), run by
// `scripts/devnet-inbox-system.sh recent [N]` on a private COPY of the database.
//
//   node recent.ts --db <path> --limit N      (N in 1-50, default 10)
//
// Prints, newest first, one header line per submission and its details (stored errors for a rejected
// one, blocks and heartbeats for an accepted one). Every text that came from a submission is
// JSON-quoted with control, format, line and paragraph separator characters escaped. It never prints
// the body, the note, the form, the token, the secret or a nonce. It refuses a missing --db file (and
// never creates one). Exit codes: 0 ok, 1 error, 2 invalid arguments, 4 the copy fails
// PRAGMA quick_check (the caller retries the copy).
import { existsSync, statSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

const EXIT_ARGS = 2;
const EXIT_INCONSISTENT = 4;

function fail(code: number, msg: string): never {
  process.stderr.write(`recent: ${msg}\n`);
  process.exit(code);
}

const UNSAFE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

/** A JSON string with every control, format, line and paragraph separator character escaped. */
function q(s: string): string {
  return JSON.stringify(s).replace(UNSAFE, (c) => {
    const cp = c.codePointAt(0) ?? 0;
    const u = (n: number): string => `\\u${n.toString(16).padStart(4, "0")}`;
    if (cp <= 0xffff) return u(cp);
    const v = cp - 0x10000;
    return u(0xd800 + (v >> 10)) + u(0xdc00 + (v & 0x3ff));
  });
}

/** A stored number, or an error (the caller exits 4): nothing unchecked is ever printed. */
function int(v: unknown): number {
  if (typeof v !== "number" || !Number.isSafeInteger(v)) throw new Error("not an integer");
  return v;
}
function str(v: unknown): string {
  if (typeof v !== "string") throw new Error("not a string");
  return v;
}
/** One of the known words, printed as is; anything else is JSON-quoted. */
function word(v: unknown, known: string[]): string {
  const s = str(v);
  return known.includes(s) ? s : q(s);
}

const iso = (ms: number): string => new Date(ms).toISOString();

interface SubRow {
  id: unknown;
  sender: unknown;
  source: unknown;
  received_at: unknown;
  status: unknown;
  errors: unknown;
}
interface BlockRow {
  type: unknown;
  storm_id: unknown;
  resort: unknown;
  rank: unknown;
  line: unknown;
}
interface HbRow {
  at: unknown;
}

function parseArgs(argv: string[]): { db: string; limit: number } {
  let db: string | undefined;
  let limit = 10;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] ?? "";
    if (a === "--db" || a === "--limit") {
      const v = argv[++i];
      if (v === undefined) fail(EXIT_ARGS, `${a} needs a value`);
      if (a === "--db") db = v;
      else {
        if (!/^[1-9][0-9]?$/.test(v) || Number(v) > 50) fail(EXIT_ARGS, "--limit must be 1-50");
        limit = Number(v);
      }
    } else {
      fail(EXIT_ARGS, "usage: recent.ts --db <path> --limit N");
    }
  }
  if (db === undefined || db === "") fail(EXIT_ARGS, "--db <path> is required");
  return { db, limit };
}

function main(): void {
  const { db: path, limit } = parseArgs(process.argv.slice(2));
  // never create a database: the file must exist
  if (!existsSync(path) || !statSync(path).isFile()) fail(1, "--db is not an existing file");

  let db: DatabaseSync;
  try {
    db = new DatabaseSync(path);
  } catch {
    return fail(EXIT_INCONSISTENT, "cannot open the database copy");
  }
  let out = "";
  try {
    const qc = db.prepare("PRAGMA quick_check").all() as { quick_check?: string }[];
    if (qc.length !== 1 || qc[0]?.quick_check !== "ok") {
      fail(EXIT_INCONSISTENT, "quick_check is not ok");
    }
    const subs = db
      .prepare(
        "SELECT id, sender, source, received_at, status, errors FROM submissions ORDER BY id DESC LIMIT ?",
      )
      .all(limit) as unknown as SubRow[];
    const blocks = db.prepare(
      "SELECT type, storm_id, resort, rank, line FROM blocks WHERE submission_id = ? ORDER BY id",
    );
    const hbs = db.prepare("SELECT at FROM heartbeats WHERE submission_id = ? ORDER BY id");
    for (const s of subs) {
      const id = int(s.id);
      const status = word(s.status, ["accepted", "rejected"]);
      out += `#${String(id)} ${iso(int(s.received_at))} ${word(s.source, ["form", "json", "relayed"])} ${status} sender=${q(str(s.sender))}
`;
      if (s.status === "rejected") {
        const errs: unknown = JSON.parse(str(s.errors));
        if (!Array.isArray(errs)) throw new Error("errors");
        for (const e of errs as { line?: unknown; key?: unknown; message?: unknown }[]) {
          const k = e.key === null ? "-" : str(e.key);
          const key = e.key === null || /^[A-Za-z0-9_]+$/.test(k) ? k : q(k);
          out += `  line ${String(int(e.line))}, ${key} : ${q(str(e.message))}
`;
        }
      } else {
        for (const b of blocks.all(id) as unknown as BlockRow[]) {
          const type = word(b.type, ["PICK", "MARKET_READING", "AFTER_STORM", "SNOW_TABLE"]);
          out +=
            `  ${type} storm_id=${q(str(b.storm_id))} resort=${q(str(b.resort))} ` +
            `rank=${b.rank === null ? "-" : String(int(b.rank))} line=${String(int(b.line))}
`;
        }
        for (const h of hbs.all(id) as unknown as HbRow[])
          out += `  heartbeat ${iso(int(h.at))}
`;
      }
    }
  } catch {
    return fail(EXIT_INCONSISTENT, "the database copy cannot be read");
  } finally {
    try {
      db.close();
    } catch {
      // nothing to do
    }
  }
  process.stdout.write(out);
}

main();
