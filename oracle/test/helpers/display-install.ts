// A temporary fake repo + fake system root for testing scripts/devnet-display-system.sh (docs/oracle.md
// §14.7, §13.3a, §4.8) without sudo, systemd, the network, the real .env, the real keys/ or real records.
// Same approach as ./inbox-install.ts; the stubs are ../fixtures/install/display-stubs/ (each documents
// its knobs).
//
// The script's view of the system: every system path is "$POW_SYS_ROOT$path" (/opt/pow-display{,.new},
// /etc/systemd/system, /etc/sysusers.d, /var/lib/pow-oracle-feed-display, /var/lib/pow-display-records,
// ...). Paths inside units and probes are the real ones. The fake server already runs the keeper/faucet
// (/opt/pow-markets), the website (/opt/pow-web) and the inbox (/opt/pow-inbox), with their units,
// credentials and the checkers' feed (/var/lib/pow-oracle-feed).
//
// Owners: the test user cannot chown, so the stubs record the intended owner of each path (install -o/-g,
// chown) and ownerOf() answers from that record; anything else made through sudo is root:root.
// Time: the stubbed `sleep` never sleeps; the recorder's "within 2 min" clock is the sum of sleeps.
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { userInfo } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  parseCalls,
  walk,
  type StubCall,
} from "../../../services/common/test/helpers/fake-repo.ts";
import { REPO_ROOT } from "./paths.ts";
import { makeTmpDir } from "./tmp.ts";

export { type StubCall, walk };
export const SOURCE_ROOT = process.env.POW_TEST_SOURCE_ROOT ?? REPO_ROOT;
export const SCRIPT = "scripts/devnet-display-system.sh";
export const UNIT_NAME = "pow-display-recorder.service";
export const FAKE_API_KEY = "FAKEDISPLAYKEY4";
export const FAKE_RPC_URL = `https://devnet.helius-rpc.com/?api-key=${FAKE_API_KEY}`;
export const DOTENV_MARKER = "dotenv-must-never-ship";
export const RELAY_KEY_CONTENT = "FAKE-RELAY-KEY-NOT-REAL\n";
export const BUILD_MARK = "// built by npm run build from:";
/** The source the fake market records and feed use. */
export const SOURCE_ID = 12;

const STUB_DIR = fileURLToPath(new URL("../fixtures/install/display-stubs/", import.meta.url));
const STUBS: Record<string, string> = {
  sudo: "sudo.sh",
  systemctl: "systemctl.sh",
  "systemd-run": "systemd-run.sh",
  nsenter: "nsenter.sh",
  curl: "curl.sh",
};
for (const n of [
  "npm",
  "install",
  "chown",
  "journalctl",
  "sleep",
  "ss",
  "stat",
  "find",
  "timeout",
  "bash",
  "systemd-sysusers",
  "getent",
  "id",
  "du",
])
  STUBS[n] = "misc.sh";

export interface RunResult {
  status: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  output: string;
  calls: StubCall[];
  /** "METHOD URL" lines curl was asked for. */
  requests: string[];
  /** "host:port" connects made outside any sandbox. */
  outside: string[];
}

export interface DisplayRepo {
  root: string;
  home: string;
  tmp: string;
  sysRoot: string;
  stubBin: string;
  log: string;
  sys: {
    opt: string;
    optNew: string;
    optOld: string;
    optMarkets: string;
    optWeb: string;
    optInbox: string;
    credstore: string;
    units: string;
    unit: string;
    sysusers: string;
    feed: string;
    records: string;
    recordsMarkets: string;
    checkersFeed: string;
    stateDir: string;
  };
  /** The repo's admin-records/devnet. */
  adminRecords: string;
  write(rel: string, text: string, mode?: number): void;
  writeSys(abs: string, text: string, mode?: number): void;
  run(args: string[], extraEnv?: Record<string, string | undefined>): RunResult;
}

function writeFile(path: string, text: string, mode = 0o644): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, { mode });
  chmodSync(path, mode);
}
const fakeKeyJson = () => JSON.stringify(Array.from(randomBytes(64)));

export const RELEASE_LINE = (v: string) => `// release ${v}`;

/** A §18.6 create-market record. */
export function marketRecord(id: number, sourceId = SOURCE_ID): string {
  return (
    JSON.stringify(
      {
        kind: "pow.create-market/1",
        cluster: "devnet",
        program_id: "Prog1111111111111111111111111111111111111111",
        market: marketAddress(id),
        market_id: String(id),
        state: "seeded",
        inputs: {
          source_id: sourceId,
          backup_source_id: null,
          resort: "Alta",
          tz: "America/Denver",
          window_start_local: "2026-12-01",
          window_end_local: "2026-12-07",
          window_start: "1764572400",
          window_end: "1765177200",
          threshold_mm: 300,
          opening_p_bps: 5000,
          low_confidence: false,
          seed: "100000000",
        },
        config: { admin: "Admin111", dispute_window: "86400", dispute_bond: "10000000" },
        rules_version: "v3",
        rules_text: "rules",
        rules_hash: "ab".repeat(32),
        txs: { create_market: "sig1", seed_liquidity: "sig2" },
        written_at: "2026-11-30T12:00:00Z",
      },
      null,
      2,
    ) + "\n"
  );
}

/** Names in admin-records/devnet/markets that sync-records must copy (valid name, valid JSON). */
export const GOOD_RECORDS = ["0.json", "1.json", "07.json"];
/** Names it must skip and report. */
export const BAD_RECORDS = [
  "2.json",
  "5.json",
  "notes.txt",
  "3.json.bak",
  "abc.json",
  "9.json",
  "-1.json",
  "11.json",
  "12.json",
];
/** admin-records/devnet/settlements: copied, and skipped (and reported). */
export const GOOD_SETTLEMENTS = ["0.json", "1.json"];
export const BAD_SETTLEMENTS = ["x.json", "14.json", "15.json", "16.json"];

/** A §18.6 settle-manual record. */
export function settlementRecord(id: number): string {
  return (
    JSON.stringify(
      {
        kind: "pow.settle-manual/1",
        cluster: "devnet",
        program_id: "Prog1111111111111111111111111111111111111111",
        market: marketAddress(id),
        market_id: String(id),
        state: "landed",
        rules_version: "v3",
        rules_hash: "ab".repeat(32),
        outcome: "YES",
        threshold_mm: 300,
        value_mm: 370,
        observed_until: "1765177200",
        nonce: "1",
        days: [{ day: "2026-12-01", typed: "25 cm", mm: 250, source_id: SOURCE_ID }],
        series_text: "2026-12-01 250\n",
        raw_data_hash: "cd".repeat(32),
        evidence: [{ name: "page.html", sha256: "ef".repeat(32), bytes: 15 }],
        signers: ["Orc1111", "Orc2222"],
        fee_payer: "Fee1111",
        tx: "sig3",
        dispute_deadline: "1765263600",
        written_at: "2026-12-07T12:00:00Z",
      },
      null,
      2,
    ) + "\n"
  );
}

/** The market account address of market <id> (base58, as the feed keys pins_by_market, feed.ts). */
export function marketAddress(id: number): string {
  const alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  let s = "Mkt";
  let x = id * 7919 + 17;
  while (s.length < 44) {
    s += alphabet.charAt(x % alphabet.length);
    x = Math.floor(x / 3) + s.length * 31;
  }
  return s;
}

/** dist files reachable from dist/oracle/src/display-recorder-main.js in the stub build (misc.sh npm). */
export const RECORDER_CLOSURE = [
  "display-recorder-main.js",
  "display-recorder.js",
  "fetch.js",
  "display-parsers.js",
  "sources.js",
  "feed.js",
  "adapter.js",
  "engines/index.js",
  "engines/json-path.js",
  "engines/text-regex.js",
  "archive.js",
  "prune.js",
  "schedule.js",
  "parser-id.js",
  "days.js",
  "rules.js",
  "text.js",
  "tz.js",
].map((f) => `oracle/dist/oracle/src/${f}`);

function fakeTree(w: (rel: string, text: string, mode?: number) => void, root: string): void {
  w(".env", `RPC_URL=${FAKE_RPC_URL}\nFAKE_DOTENV=${DOTENV_MARKER}\n`, 0o600);
  w("oracle/.env", `FAKE_DOTENV=${DOTENV_MARKER}-oracle\n`, 0o600);
  for (const k of ["relay", "keeper", "oracle-1", "oracle-2", "dev-wallet", "faucet-wallet"])
    w(`keys/${k}.json`, fakeKeyJson(), 0o600);

  w(
    "oracle/package.json",
    JSON.stringify(
      {
        name: "@pow/oracle",
        private: true,
        type: "module",
        scripts: { build: "tsc -p tsconfig.build.json" },
        dependencies: { yaml: "2.9.1" },
        devDependencies: { typescript: "5.9.3", eslint: "9.39.5" },
      },
      null,
      2,
    ) + "\n",
  );
  w("oracle/package-lock.json", '{"name":"@pow/oracle","lockfileVersion":3,"packages":{}}\n');
  w("oracle/node_modules/yaml/package.json", '{"name":"yaml","version":"2.9.1"}\n');
  w("oracle/node_modules/yaml/index.js", "export default {};\n");
  w("oracle/node_modules/typescript/package.json", '{"name":"typescript","version":"5.9.3"}\n');
  w("oracle/node_modules/eslint/package.json", '{"name":"eslint","version":"9.39.5"}\n');
  w("oracle/node_modules/.bin/tsc", "#!/bin/sh\nexit 0\n", 0o755);

  w(
    "oracle/src/display-recorder-main.ts",
    `${RELEASE_LINE("v1")}\nimport "./display-recorder.ts";\n`,
  );
  for (const m of ["display-recorder", "feed", "fetch", "display-parsers", "sources"])
    w(`oracle/src/${m}.ts`, `export const x = 1;\n`);
  w("oracle/src/admin/settle-manual.ts", "// admin tool: must never ship\n");
  w("oracle/src/inbox/main.ts", "// inbox\n");
  // A stale build that is NOT what the current sources compile to.
  w("oracle/dist/oracle/src/display-recorder-main.js", "// stale dist, never rebuilt\n");
  w("oracle/sources.yaml", "sources: []\n");
  w("oracle/sources.lock.json", '{"version":1,"entries":{}}\n');
  w("oracle/display-parsers.yaml", "version: 1\nparsers: {}\n");
  w("oracle/display.yaml", "version: 1\nsources: {}\n");
  w("oracle/test/unit/x.test.ts", "// test: must not ship\n");
  w("oracle/README.md", "# oracle\n");

  w("config/regions.yaml", "regions:\n  - name: Rockies\n    code: ROCKIES\n");
  w("config/devnet.json", "{}\n");
  w("services/package.json", '{"name":"pow-markets-services","private":true}\n');
  w("services/keeper/src/main.ts", "// keeper: must not ship\n");
  w("services/node_modules/@solana/web3.js/package.json", '{"name":"@solana/web3.js"}\n');
  w("services/node_modules/@anchor-lang/core/package.json", '{"name":"@anchor-lang/core"}\n');

  // Admin records (§18.6) and what must never be copied.
  const rec = "admin-records/devnet";
  w(`${rec}/markets/0.json`, marketRecord(0));
  w(`${rec}/markets/1.json`, marketRecord(1));
  w(`${rec}/markets/07.json`, marketRecord(7));
  w(`${rec}/markets/2.json`, '{"kind": "pow.create-market/1", "market_id": "2"'); // truncated
  w(`${rec}/markets/5.json`, ""); // empty
  w(`${rec}/markets/notes.txt`, "operator notes\n");
  w(`${rec}/markets/3.json.bak`, marketRecord(3));
  w(`${rec}/markets/abc.json`, marketRecord(4));
  w(`${rec}/markets/-1.json`, marketRecord(6));
  mkdirSync(join(root, `${rec}/markets/8.json`), { recursive: true }); // a directory, not a file
  symlinkSync("../../../keys/relay.json", join(root, `${rec}/markets/9.json`)); // a key, valid JSON
  w(`${rec}/markets/11.json`, JSON.stringify({ kind: "pow.other/1", market_id: "11" }) + "\n");
  w(`${rec}/markets/12.json`, fakeKeyJson() + "\n"); // a 64-int key array: valid JSON, never a record
  w(`${rec}/settlements/0.json`, settlementRecord(0));
  w(`${rec}/settlements/1.json`, settlementRecord(1));
  w(`${rec}/settlements/x.json`, settlementRecord(2));
  w(`${rec}/settlements/14.json`, marketRecord(14)); // the wrong kind for settlements/
  w(`${rec}/settlements/15.json`, fakeKeyJson() + "\n");
  w(`${rec}/settlements/16.json`, '{"kind":"pow.settle-manual/1"'); // truncated
  const h = "cd".repeat(32);
  w(`${rec}/evidence/${h}/series.txt`, "2026-12-01 120\n");
  w(`${rec}/evidence/${h}/manifest.json`, "{}\n");
  w(`${rec}/evidence/${h}/files/${"ef".repeat(32)}`, "evidence bytes\n");
}

export function buildDisplayRepo(): DisplayRepo {
  const scriptSrc = join(SOURCE_ROOT, SCRIPT);
  if (!existsSync(scriptSrc)) {
    throw new Error(`${SCRIPT} does not exist yet (docs/oracle.md §14.7): nothing to test`);
  }
  const base = makeTmpDir("display-sys");
  const root = join(base, "repo");
  const home = join(base, "home");
  const tmp = join(base, "tmp");
  const sysRoot = join(base, "sys");
  const stubBin = join(base, "stub-bin");
  const log = join(base, "stub.log");
  for (const d of [root, home, tmp, sysRoot, stubBin]) mkdirSync(d, { recursive: true });
  writeFileSync(log, "");

  const w = (rel: string, text: string, mode = 0o644) => {
    writeFile(join(root, rel), text, mode);
  };
  w(SCRIPT, readFileSync(scriptSrc, "utf8"), 0o755);
  w("scripts/devnet/lib.sh", readFileSync(join(SOURCE_ROOT, "scripts/devnet/lib.sh"), "utf8"));
  for (const u of [
    UNIT_NAME,
    "pow-inbox.service",
    "pow-keeper.service",
    "pow-faucet.service",
    "pow-web.service",
    "pow-relay.service",
  ]) {
    const p = join(SOURCE_ROOT, "services/systemd/system", u);
    if (existsSync(p)) w(`services/systemd/system/${u}`, readFileSync(p, "utf8"));
  }
  fakeTree(w, root);
  chmodSync(join(root, "keys"), 0o700);

  const nodeDir = join(home, ".nvm/versions/node/v24.0.0");
  writeFile(
    join(nodeDir, "bin/node"),
    `#!/bin/sh\n# fake-node-binary\nexec ${JSON.stringify(process.execPath)} "$@"\n`,
    0o755,
  );
  writeFile(join(nodeDir, "lib/node_modules/npm/index.js"), "// npm\n");

  copyFileSync(join(STUB_DIR, "_header.sh"), join(stubBin, "_header.sh"));
  for (const [name, file] of Object.entries(STUBS)) {
    copyFileSync(join(STUB_DIR, file), join(stubBin, name));
    chmodSync(join(stubBin, name), 0o755);
  }

  const S = (abs: string) => join(sysRoot, abs);
  const sys = {
    opt: S("/opt/pow-display"),
    optNew: S("/opt/pow-display.new"),
    optOld: S("/opt/pow-display.old"),
    optMarkets: S("/opt/pow-markets"),
    optWeb: S("/opt/pow-web"),
    optInbox: S("/opt/pow-inbox"),
    credstore: S("/etc/credstore"),
    units: S("/etc/systemd/system"),
    unit: S(`/etc/systemd/system/${UNIT_NAME}`),
    sysusers: S("/etc/sysusers.d"),
    feed: S("/var/lib/pow-oracle-feed-display"),
    records: S("/var/lib/pow-display-records"),
    recordsMarkets: S("/var/lib/pow-display-records/markets"),
    checkersFeed: S("/var/lib/pow-oracle-feed"),
    stateDir: S("/var/lib/pow-display-recorder"),
  };
  writeFile(
    join(sys.optMarkets, "oracle/dist/oracle/src/display-recorder-main.js"),
    "// keeper copy\n",
  );
  writeFile(join(sys.optWeb, "services/web/dist/main.js"), "// web release\n");
  writeFile(join(sys.optInbox, "oracle/src/inbox/main.ts"), "// inbox release\n");
  for (const u of [
    "pow-keeper.service",
    "pow-faucet.service",
    "pow-web.service",
    "pow-inbox.service",
  ])
    writeFile(join(sys.units, u), `# installed ${u}\n[Service]\nExecStart=/bin/true\n`);
  writeFile(join(sys.credstore, "relay-key"), RELAY_KEY_CONTENT, 0o600);
  writeFile(join(sys.credstore, "inbox-secret"), "Q".repeat(43) + "\n", 0o600);
  chmodSync(sys.credstore, 0o700);
  writeFile(
    join(sys.checkersFeed, "index.json"),
    '{"v":1,"display_only":true,"generated_at":"2026-12-01T00:00:00Z","sources":[]}\n',
  );
  mkdirSync(S("/root"), { recursive: true, mode: 0o700 });

  const repo: DisplayRepo = {
    root,
    home,
    tmp,
    sysRoot,
    stubBin,
    log,
    sys,
    adminRecords: join(root, "admin-records/devnet"),
    write: w,
    writeSys(abs, text, mode = 0o644) {
      writeFile(S(abs), text, mode);
    },
    run(args, extraEnv = {}) {
      const before = readFileSync(log, "utf8").length;
      for (const s of ["requests", "findcount", "sleep10", "signalled", "mvfail", "outside"])
        rmSync(`${log}.${s}`, { force: true });
      // Built from scratch: no BASH_ENV, SHELLOPTS, BASH_XTRACEFD or PS4 (no debug tracing).
      const merged: Record<string, string | undefined> = {
        PATH: [stubBin, join(nodeDir, "bin"), "/usr/bin", "/bin"].join(":"),
        HOME: home,
        TMPDIR: tmp,
        LANG: "C",
        LC_ALL: "C",
        USER: userInfo().username,
        LOGNAME: userInfo().username,
        POW_SYS_ROOT: sysRoot,
        POW_TEST_ALLOW_SYS_ROOT: "1",
        STUB_LOG: log,
        ...extraEnv,
      };
      const env: Record<string, string> = {};
      for (const [k, v] of Object.entries(merged)) if (v !== undefined) env[k] = v;
      const r = spawnSync("/bin/bash", [join(root, SCRIPT), ...args], {
        cwd: root,
        encoding: "utf8",
        // A guard against a hung run, not a speed limit: every sleep is stubbed, so a run is pure process work, and on
        // a loaded machine (several gates at once) one install took over 90 s and was killed.
        timeout: 300_000,
        env,
        stdio: ["ignore", "pipe", "pipe"],
      });
      const lines = (p: string) =>
        existsSync(p)
          ? readFileSync(p, "utf8")
              .split("\n")
              .filter((l) => l !== "")
          : [];
      return {
        status: r.status,
        signal: r.signal,
        stdout: r.stdout,
        stderr: r.stderr,
        output: `${r.stdout}\n${r.stderr}`,
        calls: parseCalls(readFileSync(log, "utf8").slice(before)),
        requests: lines(`${log}.requests`),
        outside: lines(`${log}.outside`),
      };
    },
  };
  return repo;
}

/** pow-display-recorder's state per the systemctl stub. */
export function recorderState(repo: DisplayRepo): string {
  const p = `${repo.log}.state.pow-display-recorder`;
  return existsSync(p) ? readFileSync(p, "utf8").trim() : "inactive";
}

/** Users created through systemd-sysusers (name -> the sysusers line). */
export function createdUsers(repo: DisplayRepo): Map<string, string> {
  const p = `${repo.log}.users`;
  const m = new Map<string, string>();
  if (!existsSync(p)) return m;
  for (const l of readFileSync(p, "utf8").split("\n")) {
    const i = l.indexOf("\t");
    if (i > 0) m.set(l.slice(0, i), l.slice(i + 1));
  }
  return m;
}

/** The intended owner ("user:group") of a path: the last install -o/-g or chown that covers it. */
export function ownerOf(repo: DisplayRepo, abs: string): string {
  const p = `${repo.log}.owners`;
  let owner = "root:root";
  if (!existsSync(p)) return owner;
  for (const l of readFileSync(p, "utf8").split("\n")) {
    const [path, who, rec] = l.split("\t");
    if (!path || !who) continue;
    const norm = path.replace(/\/+$/, "");
    if (norm === abs || (rec === "R" && abs.startsWith(norm + "/"))) owner = who;
  }
  return owner;
}

export function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const e of walk(dir)) {
    const st = lstatSync(e.abs);
    const mode = (st.mode & 0o7777).toString(8);
    let what = "";
    if (e.kind === "file") what = createHash("sha256").update(readFileSync(e.abs)).digest("hex");
    else if (e.kind === "link") what = readlinkSync(e.abs);
    out[e.rel] = `${e.kind}:${mode}:${what}`;
  }
  return out;
}

export function ls(dir: string): string[] {
  return existsSync(dir) ? readdirSync(dir).sort() : [];
}

// ---------------------------------------------------------------- display feed fixtures (§13.3, §13.3a)

export interface FeedOptions {
  /** Minutes since index.json was generated (default 2). */
  indexAgeMin?: number;
  /** Minutes since the source file was generated (default 2). */
  sourceAgeMin?: number;
  /** null: no reading yet (latest is null and no day has a reported value). */
  latest?: Record<string, unknown> | null;
  /** Market ids present in pins_by_market, each keyed by its market ADDRESS (feed.ts). Default [0]. */
  markets?: number[];
  lastErrorKind?: string | null;
  /** null: never checked (feed.ts writes null then). */
  lastCheckedAt?: string | null;
}

export const FEED_LATEST = {
  day: "2026-12-01",
  mm: 250,
  value_text: "25 cm (10 in)",
  period: "24h",
  stamp_as_printed: "Updated Dec 1 6:30 AM",
  stamp_utc: "2026-12-01T13:30:00Z",
  fetched_at: "2026-12-01T13:40:00Z",
  parse_ok: true,
  checkers_agreeing: 0,
};
/** total_mm_reported for the reported case (250 + 120). */
export const FEED_TOTAL_MM = 370;
export const LAST_CHECKED = "2026-12-01T13:50:00Z";
export const REPORTED_NOTE = "display only; this market settles by hand";

const iso = (minAgo: number) =>
  new Date(Date.now() - minAgo * 60_000).toISOString().replace(/\.\d+Z$/, "Z");

/** One market entry of pins_by_market exactly as feed.ts render() writes it in reported mode. */
export function feedMarket(id: number, reported: boolean): Record<string, unknown> {
  return {
    market_id: String(id),
    days: reported
      ? [
          { day: "2026-12-01", mm: 250, agreeing_checkers: 0, status: "reported" },
          { day: "2026-12-02", mm: 120, agreeing_checkers: 0, status: "reported" },
          { day: "2026-12-03", mm: null, agreeing_checkers: 0, status: "pending" },
        ]
      : [
          { day: "2026-12-01", mm: null, agreeing_checkers: 0, status: "pending" },
          { day: "2026-12-02", mm: null, agreeing_checkers: 0, status: "pending" },
        ],
    total_mm_reported: reported ? FEED_TOTAL_MM : 0,
    notes: [REPORTED_NOTE],
  };
}

/** The source file object (feed.ts render(): same keys, same order). */
export function feedSource(o: FeedOptions = {}): Record<string, unknown> {
  const reported = o.latest !== null;
  const pins: Record<string, unknown> = {};
  for (const id of o.markets ?? [0]) pins[marketAddress(id)] = feedMarket(id, reported);
  return {
    v: 1,
    display_only: true,
    source_id: SOURCE_ID,
    generated_at: iso(o.sourceAgeMin ?? 2),
    latest: o.latest === undefined ? FEED_LATEST : o.latest,
    last_error_kind: o.lastErrorKind === undefined ? null : o.lastErrorKind,
    last_checked_at: o.lastCheckedAt === undefined ? LAST_CHECKED : o.lastCheckedAt,
    typical_update_local: null,
    tz: "America/Denver",
    pins_by_market: pins,
    powscout: null,
  };
}

/** Writes the recorder's feed (index.json + <SOURCE_ID>.json) under POW_SYS_ROOT, compact JSON like feed.ts. */
export function writeFeed(repo: DisplayRepo, o: FeedOptions = {}): void {
  const indexAge = o.indexAgeMin ?? 2;
  const sourceAge = o.sourceAgeMin ?? 2;
  const index = {
    v: 1,
    display_only: true,
    generated_at: iso(indexAge),
    sources: [
      {
        source_id: SOURCE_ID,
        file: `${String(SOURCE_ID)}.json`,
        name: "Alta",
        place: "Alta",
        region: "Rockies",
      },
    ],
  };
  const f = repo.sys.feed;
  writeFile(join(f, "index.json"), JSON.stringify(index));
  writeFile(join(f, `${String(SOURCE_ID)}.json`), JSON.stringify(feedSource(o)));
  const t = (min: number) => new Date(Date.now() - min * 60_000);
  utimesSync(join(f, "index.json"), t(indexAge), t(indexAge));
  utimesSync(join(f, `${String(SOURCE_ID)}.json`), t(sourceAge), t(sourceAge));
}

/** Adds or removes TemporaryFileSystem=/etc/credstore:ro in the fake repo's unit (hardening block). */
export function setCredstoreHidden(repo: DisplayRepo, hidden: boolean): void {
  const p = join(repo.root, "services/systemd/system", UNIT_NAME);
  let t = readFileSync(p, "utf8")
    .split("\n")
    .filter((l) => !/^\s*TemporaryFileSystem=\/etc\/credstore/.test(l))
    .join("\n");
  if (hidden)
    t = t.replace(/\n\[Install\]/, "\nTemporaryFileSystem=/etc/credstore:ro\n\n[Install]");
  writeFileSync(p, t);
}
