// `scripts/devnet-inbox-system.sh recent [N]` (docs/oracle.md §14.6) in the fake repo + fake system root
// of ./inbox-install.ts, with:
// - the REAL oracle/src/inbox sources (store.ts, recent.ts, …; main.ts stays the fake release marker)
//   in the fake repo, so `install` ships the real recent.ts; the real `yaml` package in the release;
// - pow-inbox's state directory as on the server: /var/lib/private/pow-inbox (0700, under a 0700
//   /var/lib/private) behind the /var/lib/pow-inbox -> private/pow-inbox link, holding inbox.sqlite
//   written by the real store (optionally still open, so inbox.sqlite-wal and -shm exist as while the
//   inbox runs);
// - a recording node in the release (/opt/pow-inbox/node/bin/node) and in nvm: each run appends its
//   argv0, cwd, argv and, for every path argument (and the cwd), the mode and entries of its directory
//   as seen BEFORE node starts, to <stub log>.node; then it runs the real node. Control files:
//   <stub log>.node-exit = <code>   a run of recent.ts exits <code> instead of running
//   <stub log>.node-signal = <SIG>  a run of recent.ts first sends <SIG> to the calling script
import assert from "node:assert/strict";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { openInboxStore, type InboxStore } from "../../src/inbox/store.ts";
import { seed, checkpoint, type Markers, type Sub } from "./inbox-recent.ts";
import { SOURCE_ROOT, buildInboxRepo, type InboxRepo, type RunResult } from "./inbox-install.ts";

export const LIVE_NAMES = ["inbox.sqlite", "inbox.sqlite-wal", "inbox.sqlite-shm"] as const;

export interface NodeRun {
  argv0: string;
  cwd: string;
  args: string[];
  /** dir -> { mode (octal string), entries } as seen before node started. */
  dirs: Map<string, { mode: string; entries: string[] }>;
}

export interface RecentRun extends RunResult {
  node: NodeRun[];
  /** Copies of the live inbox.sqlite seen by the sudo stub (STUB_DB_LIVE). */
  dbCopies: number;
}

export interface Live {
  dir: string; // $SYS/var/lib/private/pow-inbox
  link: string; // $SYS/var/lib/pow-inbox
  db: string;
  store: InboxStore | null;
  close(): void;
}

function nodeWrapper(log: string): string {
  const q = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;
  return `#!/bin/bash
# fake-node-binary (recording, oracle/test/helpers/inbox-recent-install.ts)
LOG=${q(`${log}.node`)}
{
  printf 'ARGV0\\037%s\\n' "$0"
  printf 'CWD\\037%s\\n' "$PWD"
  for a in "$@"; do printf 'ARG\\037%s\\n' "\${a//$'\\n'/\\\\n}"; done
  for a in "$PWD/." "$@"; do
    p="$a"
    case "$p" in --*=*) p="\${p#*=}" ;; esac
    case "$p" in /*) ;; ""|-*) continue ;; *) p="$PWD/$p" ;; esac
    d="\${p%/*}"; [ -n "$d" ] || continue
    [ -d "$d" ] || continue
    printf 'DIR\\037%s\\037%s' "$d" "$(/usr/bin/stat -c %a -- "$d")"
    ls -A -- "$d" 2>/dev/null | while IFS= read -r n; do printf '\\037%s' "$n"; done
    printf '\\n'
  done
  printf 'END\\n'
} >> "$LOG" 2>/dev/null
is_recent=0
for a in "$@"; do case "$a" in *recent.ts) is_recent=1 ;; esac; done
if [ "$is_recent" = 1 ] && [ -f "$LOG-signal" ]; then
  sig="$(cat "$LOG-signal")"; rm -f "$LOG-signal"
  pid=$PPID; top=""
  while [ -n "$pid" ] && [ "$pid" -gt 1 ]; do
    if tr '\\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null | grep -q 'devnet-inbox-system.sh recent'; then top=$pid; fi
    pid="$(awk '{print $4}' "/proc/$pid/stat" 2>/dev/null)"
  done
  [ -n "$top" ] && kill -s "$sig" "$top"
fi
if [ "$is_recent" = 1 ] && [ -f "$LOG-exit" ]; then
  echo "recent.ts: STUB-NODE-FAIL" >&2
  exit "$(cat "$LOG-exit")"
fi
exec ${q(process.execPath)} "$@"
`;
}

function parseNodeLog(path: string): NodeRun[] {
  if (!existsSync(path)) return [];
  const runs: NodeRun[] = [];
  let cur: NodeRun | null = null;
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const f = line.split("\x1f");
    if (f[0] === "ARGV0") {
      cur = { argv0: f[1] ?? "", cwd: "", args: [], dirs: new Map() };
    } else if (!cur) {
      continue;
    } else if (f[0] === "CWD") cur.cwd = f[1] ?? "";
    else if (f[0] === "ARG") cur.args.push(f[1] ?? "");
    else if (f[0] === "DIR") cur.dirs.set(f[1] ?? "", { mode: f[2] ?? "", entries: f.slice(3) });
    else if (f[0] === "END") {
      runs.push(cur);
      cur = null;
    }
  }
  return runs;
}

/** Writes the recording node over the release's and nvm's node (after `install`). */
export function recordNode(repo: InboxRepo): void {
  for (const p of [join(repo.sys.opt, "node/bin/node"), join(repo.nodeDir, "bin/node")]) {
    if (existsSync(p)) chmodSync(p, 0o755);
    rmSync(p, { force: true });
    writeFileSync(p, nodeWrapper(repo.log), { mode: 0o755 });
  }
}

/** The fake repo with the real inbox sources (main.ts excepted), `secrets` + `install` done. */
export function installedRecentRepo(): InboxRepo {
  const repo = buildInboxRepo();
  const src = join(SOURCE_ROOT, "oracle/src/inbox");
  for (const f of readdirSync(src)) {
    if (!f.endsWith(".ts") || f === "main.ts") continue;
    repo.write(`oracle/src/inbox/${f}`, readFileSync(join(src, f), "utf8"));
  }
  for (const args of [["secrets"], ["install"]]) {
    const r = repo.run(args);
    assert.equal(r.status, 0, `${args.join(" ")} failed\n${r.output}`);
  }
  const yaml = join(repo.sys.opt, "oracle/node_modules/yaml");
  rmSync(yaml, { recursive: true, force: true });
  cpSync(join(SOURCE_ROOT, "oracle/node_modules/yaml"), yaml, {
    recursive: true,
    dereference: true,
  });
  recordNode(repo);
  return repo;
}

/**
 * (Re)creates the live state directory holding `subs` (+ the markers' nonce). keepOpen: the store
 * stays open (WAL and -shm exist, recent rows only in the WAL); "checkpoint": open, but everything
 * checkpointed into inbox.sqlite (empty -wal); "closed": pow-inbox stopped (no -wal, no -shm).
 */
export function plantLive(
  repo: InboxRepo,
  subs: Sub[],
  mode: "open" | "checkpoint" | "closed",
  m?: Markers,
): Live {
  const priv = join(repo.sysRoot, "var/lib/private");
  const dir = join(priv, "pow-inbox");
  const link = join(repo.sysRoot, "var/lib/pow-inbox");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  chmodSync(priv, 0o700);
  chmodSync(dir, 0o700);
  if (!existsSync(link)) symlinkSync("private/pow-inbox", link);
  const db = join(dir, "inbox.sqlite");
  let store: InboxStore | null = openInboxStore(db);
  seed(store, subs, m);
  if (mode === "checkpoint") checkpoint(db);
  if (mode === "closed") {
    store.close();
    store = null;
  }
  const live: Live = {
    dir,
    link,
    db,
    store,
    close() {
      live.store?.close();
      live.store = null;
    },
  };
  return live;
}

export function runRecent(
  repo: InboxRepo,
  live: Live | null,
  args: string[],
  env: Record<string, string | undefined> = {},
): RecentRun {
  for (const s of ["node", "dbcopies"]) rmSync(`${repo.log}.${s}`, { force: true });
  const r = repo.run(["recent", ...args], live ? { STUB_DB_LIVE: live.db, ...env } : env);
  const dbc = `${repo.log}.dbcopies`;
  return {
    ...r,
    node: parseNodeLog(`${repo.log}.node`),
    dbCopies: existsSync(dbc)
      ? readFileSync(dbc, "utf8")
          .split("\n")
          .filter((l) => l !== "").length
      : 0,
  };
}

/** Every spelling of the live files the script might use (through the link or resolved). */
export function livePaths(repo: InboxRepo): string[] {
  const out: string[] = [];
  for (const d of ["var/lib/pow-inbox", "var/lib/private/pow-inbox"])
    for (const n of LIVE_NAMES) out.push(join(repo.sysRoot, d, n));
  return out;
}

/** sudo's target argv, skipping sudo's own options (as the sudo stub does). */
export function sudoArgv(args: string[]): string[] {
  const a = [...args];
  while (a.length > 0) {
    const x = a[0]!;
    if (x === "--") return a.slice(1);
    if (["-u", "-g", "-C", "-D", "-h", "-p", "-r", "-t", "-U"].includes(x)) a.splice(0, 2);
    else if (x.startsWith("-")) a.shift();
    else break;
  }
  return a;
}

/** Any subcommand of the script (e.g. `export-pick --storm X`), recorded like runRecent. */
export function runInbox(
  repo: InboxRepo,
  live: Live | null,
  args: string[],
  env: Record<string, string | undefined> = {},
): RecentRun {
  for (const s of ["node", "dbcopies"]) rmSync(`${repo.log}.${s}`, { force: true });
  const r = repo.run(args, live ? { STUB_DB_LIVE: live.db, ...env } : env);
  const dbc = `${repo.log}.dbcopies`;
  return {
    ...r,
    node: parseNodeLog(`${repo.log}.node`),
    dbCopies: existsSync(dbc)
      ? readFileSync(dbc, "utf8")
          .split("\n")
          .filter((l) => l !== "").length
      : 0,
  };
}
