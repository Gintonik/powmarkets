// Helpers for the storm-board tests (docs/oracle.md §20.13). Written from the spec only.
//
// Fixture DBs are built with the real inbox store (openInboxStore / recordSubmission / linkMarket),
// then copied into a fresh "snapshot" file that holds ONLY the `blocks` and `market_links` tables,
// like the operator's 30-minute copy (§20.13 "Database"). The table definitions are copied from
// the live file's own sqlite_master, never written by hand.
//
// Temp dirs live under ~/.cache/pow-oracle-tests (or $POW_TEST_TMP), never /tmp, and are removed
// when the test process exits.
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  utimesSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { openInboxStore, type InboxStore } from "../../src/inbox/store.ts";
import type { ParseResult } from "../../src/inbox/powscout.ts";
import { FIXTURES, ORACLE_ROOT } from "./paths.ts";

export const MINUTE = 60_000;
export const HOUR = 3_600_000;
export const DAY = 86_400_000;

/** The tool under test. */
export const STORM_BOARD = join(ORACLE_ROOT, "src/admin/storm-board.ts");
/** oracle/test/fixtures/storm-board. */
export const SB_FIXTURES = join(FIXTURES, "storm-board");
/** Preload that makes any outbound network attempt print NETWORK-ATTEMPT and exit 97. */
export const NO_NETWORK = join(SB_FIXTURES, "no-network.ts");

// ---------------------------------------------------------------------------------------------
// temp dirs (off /tmp)

const TMP_BASE = process.env["POW_TEST_TMP"] ?? join(homedir(), ".cache", "pow-oracle-tests");
const created: string[] = [];

export function sbTmpDir(label = "storm-board"): string {
  mkdirSync(TMP_BASE, { recursive: true });
  const d = mkdtempSync(join(TMP_BASE, `${label}-`));
  created.push(d);
  return d;
}

function makeWritable(p: string): void {
  try {
    const st = statSync(p);
    chmodSync(p, st.isDirectory() ? 0o700 : 0o600);
    if (st.isDirectory()) for (const e of readdirSync(p)) makeWritable(join(p, e));
  } catch {
    /* gone */
  }
}

export function removeSbTmpDirs(): void {
  for (const d of created.splice(0)) {
    makeWritable(d);
    rmSync(d, { recursive: true, force: true });
  }
}
process.on("exit", removeSbTmpDirs);

// ---------------------------------------------------------------------------------------------
// PICK blocks

export type Fields = Record<string, string>;

/** `YYYY-MM-DDTHH:MMZ`. */
export function utcMinute(ms: number): string {
  return new Date(ms).toISOString().slice(0, 16) + "Z";
}

export interface PickSpec {
  storm_id: string;
  rank: 1 | 2 | 3;
  region: string;
  resort: string;
  run: number; // run_time_utc, ms
  start: number; // storm_window_utc start, ms
  hours?: number; // window length, default 48
  fair?: string; // fair_line_cm
  models?: string; // models_cm
  chance20?: string; // chance_20cm
  station?: {
    name: string;
    network: string;
    id: string;
    distance_km: string;
    elevation_m: string;
    updates: string;
  };
  extra?: Fields; // overrides / hostile values, applied last
}

/** A v3-style PICK field map (the store takes any fields; the parser is not involved). */
export function pick(s: PickSpec): Fields {
  const end = s.start + (s.hours ?? 48) * HOUR;
  const st = s.station ?? {
    name: "Plateau Rosa",
    network: "ARPA VdA",
    id: "VDA-1093",
    distance_km: "4.25",
    elevation_m: "3480",
    updates: "hourly",
  };
  const f: Fields = {
    type: "PICK",
    run_time_utc: utcMinute(s.run),
    storm_id: s.storm_id,
    rank: String(s.rank),
    region: s.region,
    resort: s.resort,
    country: "XX",
    resort_lat_lon: "45.93361, 7.62944",
    resort_timezone: "UTC",
    storm_window_local: `${utcMinute(s.start).replace("Z", "+00:00")}/${utcMinute(end).replace("Z", "+00:00")}`,
    storm_window_utc: `${utcMinute(s.start)}/${utcMinute(end)}`,
    models_cm: s.models ?? "ICON-EU=58, IFS=64.5, GFS=41",
    chance_20cm: s.chance20 ?? "95%",
    confidence: "medium",
    fair_line_cm: s.fair ?? "45 cm",
    settlement_source_url: "https://www.cervinia.it/en/snow-report",
    settlement_field_label: "Neve fresca 24h",
    settlement_period: "24h",
    settlement_measured: "yes",
    resort_report_url: "https://www.cervinia.it/en/report",
    station_1_name: st.name,
    station_1_network: st.network,
    station_1_id: st.id,
    station_1_url: "https://stations.example.org/st/1",
    station_1_data_url: "https://stations.example.org/st/1.csv",
    station_1_distance_km: st.distance_km,
    station_1_elevation_m: st.elevation_m,
    station_1_updates: st.updates,
    station_1_measures: "depth",
    notes: "see https://powscout.example.net/notes",
  };
  return { ...f, ...(s.extra ?? {}) };
}

// ---------------------------------------------------------------------------------------------
// fixture inbox

export interface Link {
  storm_id: string;
  resort: string;
  market_id: bigint;
}

/** A live inbox built through the store API; `snapshot()` makes the two-table copy the tool reads. */
export class InboxFixture {
  readonly dir: string;
  readonly livePath: string;
  readonly links: Link[] = [];
  private store: InboxStore | undefined;

  constructor(label = "sb-inbox") {
    this.dir = sbTmpDir(label);
    this.livePath = join(this.dir, "live", "inbox.sqlite");
    this.store = openInboxStore(this.livePath);
  }

  private s(): InboxStore {
    if (this.store === undefined) throw new Error("fixture already closed");
    return this.store;
  }

  /** One accepted submission (one report) holding these PICK blocks, received at `received_at`. */
  submit(received_at: number, ...blocks: Fields[]): void {
    const result: ParseResult = {
      reports: [
        {
          line: 1,
          blocks: blocks.map((fields, i) => ({ type: "PICK" as const, line: 2 + i * 50, fields })),
        },
      ],
      heartbeats: [],
      errors: [],
    };
    const body = [
      "POWSCOUT REPORT v3",
      blocks
        .map((b) =>
          Object.entries(b)
            .map(([k, v]) => `${k}: ${v}`)
            .join("\n"),
        )
        .join("\n\n"),
      "END",
    ].join("\n");
    const r = this.s().recordSubmission({
      sender: "powscout",
      source: "relayed",
      form: null,
      note: "test fixture",
      received_at,
      body,
      result,
    });
    if (r.status !== "accepted" || r.blocks !== blocks.length) {
      throw new Error(`fixture submission not stored: ${JSON.stringify(r)}`);
    }
  }

  link(storm_id: string, resort: string, market_id: bigint, now: number): void {
    this.s().linkMarket(storm_id, resort, market_id, now);
    this.links.push({ storm_id, resort, market_id });
  }

  /** Blocks as the store returns them (for the pure-function tests). */
  blocks() {
    return this.s().listBlocks();
  }

  close(): void {
    this.store?.close();
    this.store = undefined;
  }

  /**
   * Closes the live store and writes a fresh SQLite file at `dst` with only `tables` (default
   * `blocks` and `market_links`), definitions and indexes copied from the live sqlite_master,
   * journal mode DELETE. Its mtime is set 1 h in the past so a touch is visible.
   */
  snapshot(
    dst = join(this.dir, "snap", "inbox.sqlite"),
    tables = ["blocks", "market_links"],
    journal: "DELETE" | "WAL" = "DELETE",
  ): string {
    this.close();
    snapshotTables(this.livePath, dst, tables, journal);
    return dst;
  }
}

export function snapshotTables(
  src: string,
  dst: string,
  tables: readonly string[],
  journal: "DELETE" | "WAL" = "DELETE",
): void {
  mkdirSync(dirname(dst), { recursive: true });
  const db = new DatabaseSync(dst);
  try {
    db.exec(`PRAGMA journal_mode = ${journal}`);
    // blocks.submission_id REFERENCES submissions, which the copy leaves out on purpose
    db.exec("PRAGMA foreign_keys = OFF");
    db.exec(`ATTACH DATABASE '${src.replace(/'/g, "''")}' AS live`);
    for (const t of tables) {
      const tbl = db
        .prepare("SELECT sql FROM live.sqlite_master WHERE type = 'table' AND name = ?")
        .get(t) as { sql: string } | undefined;
      if (tbl === undefined) throw new Error(`live inbox has no table ${t}`);
      db.exec(tbl.sql);
      db.exec(`INSERT INTO main."${t}" SELECT * FROM live."${t}"`);
      const idx = db
        .prepare(
          "SELECT sql FROM live.sqlite_master WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL",
        )
        .all(t) as { sql: string }[];
      for (const i of idx) db.exec(i.sql);
    }
    db.exec("DETACH DATABASE live");
  } finally {
    db.close();
  }
  const past = new Date(Date.now() - HOUR);
  utimesSync(dst, past, past);
}

/** User tables of a SQLite file (sqlite_% internals excluded). */
export function tablesOf(path: string): string[] {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return (
      db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
        )
        .all() as { name: string }[]
    ).map((r) => r.name);
  } finally {
    db.close();
  }
}

// ---------------------------------------------------------------------------------------------
// running the CLI

/** tsx's CLI: $STORM_BOARD_TSX, else the npx cache (`npx tsx` without network), else undefined. */
function findTsx(): string | undefined {
  const env = process.env["STORM_BOARD_TSX"];
  if (env !== undefined && env !== "") return env;
  const npx = join(homedir(), ".npm", "_npx");
  if (!existsSync(npx)) return undefined;
  for (const d of readdirSync(npx)) {
    const cli = join(npx, d, "node_modules", "tsx", "dist", "cli.mjs");
    if (existsSync(cli)) return cli;
  }
  return undefined;
}
export const TSX_CLI = findTsx();

export interface RunOpts {
  home?: string; // HOME for the child (default: a fresh empty dir)
  cwd?: string; // default ORACLE_ROOT
  tmp?: string; // TMPDIR for the child (default: a fresh dir)
  network?: "deny" | "allow"; // default deny (preload)
}

export type RunResult = SpawnSyncReturns<string>;

/** `tsx src/admin/storm-board.ts …args` (node with type stripping when tsx is not available). */
export function runBoard(args: readonly string[], o: RunOpts = {}): RunResult {
  const home = o.home ?? sbTmpDir("sb-home");
  const tmp = o.tmp ?? sbTmpDir("sb-child-tmp");
  const env: Record<string, string> = {
    PATH: process.env["PATH"] ?? "",
    HOME: home,
    TMPDIR: tmp,
    TZ: "Asia/Tokyo", // UTC output must not depend on the local zone
  };
  if ((o.network ?? "deny") === "deny")
    env["NODE_OPTIONS"] = `--import=${pathToFileURL(NO_NETWORK).href}`;
  const argv = TSX_CLI === undefined ? [STORM_BOARD, ...args] : [TSX_CLI, STORM_BOARD, ...args];
  return spawnSync(process.execPath, argv, {
    cwd: o.cwd ?? ORACLE_ROOT,
    env,
    encoding: "utf8",
    timeout: 60_000,
  });
}

export function show(r: RunResult): string {
  return `status ${String(r.status)} signal ${String(r.signal)}\n--- stdout\n${r.stdout}\n--- stderr\n${r.stderr}`;
}

/** Succeeded with markdown on stdout and no network attempt. */
export function okBoard(r: RunResult): string {
  if (r.status !== 0 || r.stderr.includes("NETWORK-ATTEMPT")) throw new Error(show(r));
  return r.stdout;
}

// ---------------------------------------------------------------------------------------------
// reading the board

/**
 * Lines that start an entry for `id`: a markdown heading or table row that contains the storm id,
 * or a line that begins with it after markdown prefix characters (`#`, `|`, `-`, `*`, `>`, spaces,
 * backticks).
 */
export function entryLines(out: string, id: string): number[] {
  const lines = out.split("\n");
  const at: number[] = [];
  lines.forEach((l, i) => {
    const heading = /^\s*(#{1,6}\s|\|)/.test(l) && l.includes(id);
    if (heading || l.replace(/^[\s#|*>`_-]+/, "").startsWith(id)) at.push(i);
  });
  return at;
}

/** Index of the first line mentioning `id`, or -1. */
export function firstLine(out: string, id: string): number {
  return out.split("\n").findIndex((l) => l.includes(id));
}

/** The text from `id`'s first line up to the first line of the next storm in `ids` (board order). */
export function sectionOf(out: string, id: string, ids: readonly string[]): string {
  const lines = out.split("\n");
  const start = firstLine(out, id);
  if (start < 0) throw new Error(`${id} is not on the board:\n${out}`);
  let end = lines.length;
  for (const other of ids) {
    if (other === id) continue;
    const o = firstLine(out, other);
    if (o > start && o < end) end = o;
  }
  return lines.slice(start, end).join("\n");
}

// ---------------------------------------------------------------------------------------------
// read-only evidence

export interface FileState {
  sha256: string;
  mtimeMs: number;
  size: number;
}

export function fileState(p: string): FileState {
  const st = statSync(p);
  return {
    sha256: createHash("sha256").update(readFileSync(p)).digest("hex"),
    mtimeMs: st.mtimeMs,
    size: st.size,
  };
}

export function listing(dir: string): string[] {
  return readdirSync(dir).sort();
}

/** Makes `file` 0444 and its directory 0555 for the duration of `fn`. */
export function withReadOnly<T>(file: string, fn: () => T): T {
  const dir = dirname(file);
  chmodSync(file, 0o444);
  chmodSync(dir, 0o555);
  try {
    return fn();
  } finally {
    chmodSync(dir, 0o700);
    chmodSync(file, 0o600);
  }
}

/** SQLite header bytes 18-19: 1 = rollback journal, 2 = WAL. */
export function headerJournal(p: string): "rollback" | "wal" {
  const b = readFileSync(p).subarray(18, 20);
  return b[0] === 2 && b[1] === 2 ? "wal" : "rollback";
}

/** The board's `updates N` counts (storm row lines; station_1 "updates <text>" never starts with a digit). */
export function updateCounts(section: string): number[] {
  return [...section.matchAll(/\bupdates:?\s+(\d+)\b/g)].map((m) => Number(m[1]));
}
