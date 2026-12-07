// `export-pick`: the PICK blocks of one storm as JSON for `station-setup --pick-file` (docs/oracle.md §21.12a
// item 16), run by `scripts/devnet-inbox-system.sh export-pick` on a private COPY of the database.
//
//   node export-pick.ts --db <path> --storm <storm_id> [--run <run_time_utc>]
//
// Prints (stdout) an array of { submission_id, storm_id, rank, resort, run_time_utc, fields } for PICK blocks only,
// oldest first, and nothing else from the database (no sender, token, note, body, nonce or other block types). It
// refuses a missing --db file (and never creates one). Exit codes: 0 ok, 1 error or no matching PICK, 2 invalid
// arguments, 4 the copy fails PRAGMA quick_check or cannot be read (the caller retries the copy).
import { existsSync, statSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

const EXIT_ARGS = 2;
const EXIT_INCONSISTENT = 4;

function fail(code: number, msg: string): never {
  process.stderr.write(`export-pick: ${msg}\n`);
  process.exit(code);
}

function parseArgs(argv: string[]): { db: string; storm: string; run: string | null } {
  let db: string | undefined;
  let storm: string | undefined;
  let run: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] ?? "";
    const v = argv[i + 1];
    if (a !== "--db" && a !== "--storm" && a !== "--run")
      return fail(EXIT_ARGS, "usage: export-pick.ts --db <path> --storm <storm_id> [--run <utc>]");
    if (v === undefined) return fail(EXIT_ARGS, `${a} needs a value`);
    i++;
    if (a === "--db") db = v;
    else if (a === "--storm") storm = v;
    else run = v;
  }
  if (db === undefined || db === "") return fail(EXIT_ARGS, "--db <path> is required");
  if (storm === undefined || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/.test(storm))
    return fail(EXIT_ARGS, "--storm is required (letters, digits, . _ -; at most 100)");
  if (run !== undefined && !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?Z$/.test(run))
    return fail(EXIT_ARGS, "--run must be YYYY-MM-DDTHH:MMZ (seconds optional)");
  return { db, storm, run: run ?? null };
}

function main(): void {
  const { db: path, storm, run } = parseArgs(process.argv.slice(2));
  if (!existsSync(path) || !statSync(path).isFile()) fail(1, "--db is not an existing file");
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(path, { readOnly: true });
  } catch {
    return fail(EXIT_INCONSISTENT, "cannot open the database copy");
  }
  let text = "";
  try {
    const qc = db.prepare("PRAGMA quick_check").all() as { quick_check?: string }[];
    if (qc.length !== 1 || qc[0]?.quick_check !== "ok")
      fail(EXIT_INCONSISTENT, "quick_check is not ok");
    const runMs = run === null ? null : Date.parse(run);
    if (runMs !== null && !Number.isFinite(runMs)) fail(EXIT_ARGS, "--run is not a time");
    const rows = db
      .prepare(
        `SELECT submission_id, storm_id, rank, resort, run_time_utc, fields FROM blocks
         WHERE type = 'PICK' AND storm_id = ? AND (? IS NULL OR run_ms = ?) ORDER BY id`,
      )
      .all(storm, runMs, runMs) as Record<string, unknown>[];
    const out = rows.map((r) => {
      const fields: unknown = JSON.parse(String(r["fields"]));
      if (typeof fields !== "object" || fields === null || Array.isArray(fields))
        throw new Error("fields");
      if (typeof r["submission_id"] !== "number" || typeof r["resort"] !== "string")
        throw new Error("row");
      return {
        submission_id: r["submission_id"],
        storm_id: String(r["storm_id"]),
        rank: r["rank"] === null ? null : Number(r["rank"]),
        resort: r["resort"],
        run_time_utc: String(r["run_time_utc"]),
        fields,
      };
    });
    if (out.length === 0) fail(1, `no PICK for storm ${storm}${run === null ? "" : ` at ${run}`}`);
    text = `${JSON.stringify(out, null, 2)}\n`;
  } catch {
    return fail(EXIT_INCONSISTENT, "the database copy cannot be read");
  } finally {
    try {
      db.close();
    } catch {
      // nothing to do
    }
  }
  process.stdout.write(text);
}

main();
