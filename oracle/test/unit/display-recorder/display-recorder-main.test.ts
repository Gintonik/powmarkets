// D39 part 2: oracle/src/display-recorder-main.ts (TEST-CONTRACT "C: display recorder, part 2"; docs/oracle.md
// §13.3a, §3.5 R1 review TLS/proxy refusal, D23 daily prune, §18.6 market records). Startup refusals (env, TLS
// first, config) with exit 2; one tick against the real Snowbird recording writes the feed; the daily prune;
// SIGTERM → clean exit 0 (injected and as a real process); nothing under keys/ is ever touched; the unit's ExecStart
// is the built file.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  runMain,
  startDisplayRecorder,
  type RecorderMainDeps,
} from "../../../src/display-recorder-main.ts";
import { USER_AGENT } from "../../../src/fetch.ts";
import { DAY, HOUR, snowbirdSnapshot, utc } from "../../helpers/checker.ts";
import { writeAdminSources } from "../../helpers/admin.ts";
import { parsersYaml } from "../../helpers/display-recorder.ts";
import { ORACLE_ROOT, ORACLE_SRC, REPO_ROOT } from "../../helpers/paths.ts";
import { installOfflineFetch, publicLookup } from "../../helpers/readers.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

const MAIN = join(ORACLE_SRC, "display-recorder-main.ts");
const T0 = utc(2026, 12, 1, 12, 45);

/** A complete environment: live sources.yaml + lock, a display-parsers.yaml for Snowbird 101, one market record. */
function setup(over: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  const root = makeTmpDir("pow-drmain");
  const parsers = join(root, "display-parsers.yaml");
  writeFileSync(parsers, parsersYaml({ "100": null, "117": null, "200": null }));
  const records = join(root, "records");
  mkdirSync(join(records, "markets"), { recursive: true });
  writeFileSync(
    join(records, "markets", "7.json"),
    JSON.stringify(
      {
        kind: "pow.create-market/1",
        cluster: "devnet",
        program_id: "11111111111111111111111111111111",
        market: "MktA",
        market_id: "7",
        state: "seeded",
        inputs: {
          source_id: 101,
          backup_source_id: null,
          resort: "Snowbird",
          tz: "America/Denver",
          window_start_local: "2026-11-30 05:30",
          window_end_local: "2026-12-02 05:30",
          window_start: String(utc(2026, 11, 30, 12, 30) / 1000),
          window_end: String(utc(2026, 12, 2, 12, 30) / 1000),
          threshold_mm: 250,
          opening_p_bps: 5000,
          low_confidence: false,
          seed: "5000000",
        },
        written_at: "2026-11-29T00:00:00Z",
      },
      null,
      2,
    ),
  );
  return {
    PATH: process.env.PATH,
    RECORDER_STATE_DIR: join(root, "state"),
    RECORDER_FEED_DIR: join(root, "feed"),
    RECORDER_SOURCES: join(ORACLE_ROOT, "sources.yaml"),
    RECORDER_SOURCES_LOCK: join(ORACLE_ROOT, "sources.lock.json"),
    RECORDER_DISPLAY_PARSERS: parsers,
    RECORDER_RECORDS_DIR: records,
    RECORDER_TICK_MS: "60000",
    ...over,
  };
}

interface Harness {
  deps: RecorderMainDeps;
  clock: { now: number };
  intervals: { fn: () => void; ms: number; handle: object }[];
  cleared: unknown[];
  signals: Map<string, () => void>;
  logs: string[];
  requests: { url: string; ua: string | null }[];
}
function harness(): Harness {
  const h: Harness = {
    clock: { now: T0 },
    intervals: [],
    cleared: [],
    signals: new Map(),
    logs: [],
    requests: [],
    deps: {},
  };
  const body = snowbirdSnapshot("2026-12-01 05:30:00", "3", 0).body;
  h.deps = {
    fetchFn: (url: string, init: RequestInit) => {
      const headers = new Headers(init.headers);
      h.requests.push({ url, ua: headers.get("user-agent") });
      if (new URL(url).pathname === "/robots.txt")
        return Promise.resolve(new Response("User-agent: *\nAllow: /\n", { status: 200 }));
      return Promise.resolve(
        new Response(body, {
          status: 200,
          headers: { "content-type": "text/plain; charset=utf-8" },
        }),
      );
    },
    lookup: publicLookup,
    now: () => h.clock.now,
    execArgv: [],
    setInterval: (fn, ms) => {
      const handle = {};
      h.intervals.push({ fn, ms, handle });
      return handle;
    },
    clearInterval: (x) => {
      h.cleared.push(x);
    },
    onSignal: (sig, fn) => {
      h.signals.set(sig, fn);
    },
    log: (l) => {
      h.logs.push(l);
    },
  };
  return h;
}
async function refusedWith(
  env: Record<string, string | undefined>,
  re: RegExp,
  h = harness(),
): Promise<void> {
  await assert.rejects(startDisplayRecorder(env, h.deps), (e: unknown) => {
    assert.ok(e instanceof Error);
    assert.match(e.message, re);
    return true;
  });
  assert.equal(await runMain(env, h.deps), 2);
  assert.ok(
    h.logs.some((l) => l.startsWith("refused:")),
    h.logs.join("\n"),
  );
}

describe("display-recorder-main: startup refusals (exit 2)", () => {
  it("missing or relative paths, bad tick or quota → refused: env", async () => {
    for (const k of [
      "RECORDER_STATE_DIR",
      "RECORDER_FEED_DIR",
      "RECORDER_SOURCES",
      "RECORDER_SOURCES_LOCK",
      "RECORDER_DISPLAY_PARSERS",
      "RECORDER_RECORDS_DIR",
    ]) {
      await refusedWith(setup({ [k]: undefined }), /^refused: env:/);
      await refusedWith(setup({ [k]: "relative/path" }), /^refused: env:/);
    }
    for (const t of ["999", "3600001", "1e4", "60000.5", "-1", ""])
      await refusedWith(setup({ RECORDER_TICK_MS: t }), /^refused: env:/);
    for (const q of ["0", "-5", "abc"])
      await refusedWith(setup({ RECORDER_QUOTA_BYTES: q }), /^refused: env:/);
  });

  it("tick interval edges 1000 and 3600000 are accepted", async () => {
    for (const t of ["1000", "3600000"]) {
      const h = harness();
      const r = await startDisplayRecorder(setup({ RECORDER_TICK_MS: t }), h.deps);
      assert.equal(h.intervals[0]?.ms, Number(t));
      await r.stop();
    }
  });

  it("weakened TLS or proxy env → refused: tls, checked before anything else", async () => {
    await refusedWith(setup({ NODE_TLS_REJECT_UNAUTHORIZED: "0" }), /^refused: tls:/);
    await refusedWith(setup({ NODE_EXTRA_CA_CERTS: "/tmp/ca.pem" }), /^refused: tls:/);
    await refusedWith(setup({ HTTPS_PROXY: "http://proxy:3128" }), /^refused: tls:/);
    const h = harness();
    h.deps.execArgv = ["--use-system-ca"];
    await refusedWith(setup(), /^refused: tls:/, h);
    // TLS first: every RECORDER_* missing still reports tls, and nothing is created.
    const env = setup({ NODE_TLS_REJECT_UNAUTHORIZED: "0" });
    await refusedWith({ PATH: env.PATH, NODE_TLS_REJECT_UNAUTHORIZED: "0" }, /^refused: tls:/);
    await refusedWith(env, /^refused: tls:/);
    assert.equal(existsSync(env.RECORDER_STATE_DIR!), false, "no state dir before the TLS check");
    assert.equal(existsSync(env.RECORDER_FEED_DIR!), false);
  });

  it("bad config → refused: config (sources, lock, display parsers)", async () => {
    await refusedWith(
      setup({ RECORDER_SOURCES: "/nonexistent/sources.yaml" }),
      /^refused: config:/,
    );
    await refusedWith(
      setup({ RECORDER_SOURCES_LOCK: "/nonexistent/lock.json" }),
      /^refused: config:/,
    );
    const env = setup();
    writeFileSync(
      env.RECORDER_DISPLAY_PARSERS!,
      parsersYaml({ "999": { parser: { engine: "x", extract: {} } } }),
    );
    await refusedWith(env, /^refused: config:/);
    // §4.8: a bad market record no longer refuses startup (see "record robustness" below).
  });
});

describe("display-recorder-main: running", () => {
  // §14.7 review 1: "The recorder runs its first pass right after start" (the installer's health check waits
  // for an index.json written after the restart), so the first tick does not wait for the timer.
  it("starts with one timer and runs its first tick right away (timer never fired); it writes the Snowbird feed", async () => {
    const h = harness();
    const env = setup();
    const r = await startDisplayRecorder(env, h.deps);
    assert.equal(h.intervals.length, 1);
    assert.equal(h.intervals[0]!.ms, 60000);
    assert.ok(h.logs.includes("display-recorder: started"));
    const count = (): number => h.requests.length;
    const feedFile = join(env.RECORDER_FEED_DIR!, "101.json");
    const indexFile = join(env.RECORDER_FEED_DIR!, "index.json");
    const deadline = Date.now() + 5000;
    while (!(existsSync(feedFile) && existsSync(indexFile)) && Date.now() < deadline)
      await new Promise((res) => setTimeout(res, 10));
    assert.ok(existsSync(indexFile), "no index.json after start without any timer tick");
    assert.ok(existsSync(feedFile), "no 101.json after start without any timer tick");
    assert.ok(count() >= 1, "the first tick fetched nothing");
    assert.ok(
      h.requests.every((q) => q.ua === USER_AGENT),
      "the fixed UA on every request",
    );
    assert.ok(
      h.requests.some(
        (q) => q.url === "https://api.snowbird.com/api/v1/dor/agent-friendly/snow-reports",
      ),
    );
    const f = JSON.parse(readFileSync(join(env.RECORDER_FEED_DIR!, "101.json"), "utf8")) as {
      display_only: boolean;
      latest: { mm: number };
      pins_by_market: Record<
        string,
        { market_id: string; days: unknown[]; total_mm_reported: number; notes: string[] }
      >;
    };
    assert.equal(f.display_only, true);
    assert.equal(f.latest.mm, 76);
    assert.deepEqual(f.pins_by_market.MktA, {
      market_id: "7",
      days: [
        { day: "2026-12-01", mm: 76, agreeing_checkers: 0, status: "reported" },
        { day: "2026-12-02", mm: null, agreeing_checkers: 0, status: "pending" },
      ],
      total_mm_reported: 76,
      notes: ["display only; this market settles by hand"],
    });
    assert.ok(!existsSync(join(env.RECORDER_STATE_DIR!, "pins.sqlite")));
    await r.stop();
  });

  it("a landed settlement more than 14 days past its dispute deadline drops the market from the feed", async () => {
    const h = harness();
    const env = setup();
    mkdirSync(join(env.RECORDER_RECORDS_DIR!, "settlements"));
    writeFileSync(
      join(env.RECORDER_RECORDS_DIR!, "settlements", "7.json"),
      JSON.stringify({
        kind: "pow.settle-manual/1",
        market: "MktA",
        market_id: "7",
        state: "landed",
        dispute_deadline: String((T0 - 15 * DAY) / 1000),
      }),
    );
    const r = await startDisplayRecorder(env, h.deps);
    await r.tickOnce();
    const f = JSON.parse(readFileSync(join(env.RECORDER_FEED_DIR!, "101.json"), "utf8")) as {
      pins_by_market: object;
    };
    assert.deepEqual(f.pins_by_market, {});
    await r.stop();
  });

  it("prune runs once per UTC day from 03:00 UTC", async () => {
    const h = harness();
    h.clock.now = utc(2026, 12, 2, 2, 59);
    const r = await startDisplayRecorder(setup(), h.deps);
    await r.tickOnce();
    assert.equal(r.lastPruneAt(), null);
    h.clock.now = utc(2026, 12, 2, 3, 0);
    await r.tickOnce();
    assert.equal(r.lastPruneAt(), utc(2026, 12, 2, 3, 0));
    h.clock.now = utc(2026, 12, 2, 23, 0);
    await r.tickOnce();
    assert.equal(r.lastPruneAt(), utc(2026, 12, 2, 3, 0));
    h.clock.now = utc(2026, 12, 3, 3, 0) + HOUR;
    await r.tickOnce();
    assert.equal(r.lastPruneAt(), utc(2026, 12, 3, 4, 0));
    await r.stop();
  });

  it("SIGTERM: the timer is cleared and done resolves 0; runMain returns 0", async () => {
    const h = harness();
    const r = await startDisplayRecorder(setup(), h.deps);
    const term = h.signals.get("SIGTERM");
    assert.ok(term, "a SIGTERM handler is registered");
    term();
    assert.equal(await r.done, 0);
    assert.deepEqual(h.cleared, [h.intervals[0]!.handle]);
    const h2 = harness();
    const code = runMain(setup(), h2.deps);
    for (let i = 0; i < 500 && !h2.signals.has("SIGTERM"); i++)
      await new Promise((res) => setTimeout(res, 10));
    h2.signals.get("SIGTERM")!();
    assert.equal(await code, 0);
  });

  it("as a real process: started, then SIGTERM → exit 0 (no tick, no network)", async () => {
    // The recorder runs its first pass right away at start, and SIGTERM waits for it. With the real
    // sources.yaml that pass fetches every enabled depth station (dozens of hosts), so the process
    // would not exit within the test timeout. A registry with no depth source and no display parser
    // keeps the first pass offline.
    const reg = makeTmpDir("pow-drmain-reg");
    const { sources, lock } = writeAdminSources(reg);
    const parsers = join(reg, "display-parsers.yaml");
    writeFileSync(parsers, "version: 1\nsources: {}\n");
    const env = setup({
      RECORDER_TICK_MS: "3600000",
      RECORDER_SOURCES: sources,
      RECORDER_SOURCES_LOCK: lock,
      RECORDER_DISPLAY_PARSERS: parsers,
    });
    const child = spawn(process.execPath, [MAIN], { env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stderr.on("data", (d: Buffer) => (err += d.toString()));
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => {
        reject(new Error(`no start line: ${out}${err}`));
      }, 20_000);
      child.stdout.on("data", (d: Buffer) => {
        out += d.toString();
        if (out.includes("display-recorder: started")) {
          clearTimeout(t);
          resolve();
        }
      });
    });
    child.kill("SIGTERM");
    const code = await new Promise<number | null>((res) =>
      child.on("exit", (c) => {
        res(c);
      }),
    );
    assert.equal(code, 0, err);
  });
});

describe("display-recorder-main: never touches keys", () => {
  it("static: no keys.ts import, no credential names", () => {
    const t = readFileSync(MAIN, "utf8");
    for (const w of [
      "keys.ts",
      "keys.js",
      "loadKeypairFile",
      "LoadCredential",
      "KEYPAIR",
      "CREDENTIALS_DIRECTORY",
      "credstore",
    ])
      assert.ok(!t.includes(w), w);
  });

  it("run time: every fs path used during start, a tick and stop lies outside keys/ and credstore", () => {
    const dir = makeTmpDir("pow-drkeys");
    const log = join(dir, "paths.txt");
    const env = setup();
    const u = (p: string): string => pathToFileURL(p).href;
    const script = `
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const seen = [];
const wrap = (o, names) => { for (const n of names) { const f = o[n]; if (typeof f !== "function") continue;
  o[n] = function (p, ...a) { if (typeof p === "string" || p instanceof URL) seen.push(String(p)); return f.call(this, p, ...a); }; } };
wrap(fs, ["openSync","readFileSync","statSync","lstatSync","existsSync","readdirSync","accessSync","realpathSync","open","readFile","stat","readdir","access","createReadStream","opendirSync"]);
wrap(fs.promises, ["open","readFile","stat","lstat","readdir","access","opendir"]);
syncBuiltinESMExports();
globalThis.fetch = () => { throw new Error("network in an offline test"); };
const m = await import(${JSON.stringify(u(MAIN))});
const c = await import(${JSON.stringify(u(join(ORACLE_ROOT, "test/helpers/checker.ts")))});
const r = await import(${JSON.stringify(u(join(ORACLE_ROOT, "test/helpers/readers.ts")))});
const body = c.snowbirdSnapshot("2026-12-01 05:30:00", "3", 0).body;
const run = await m.startDisplayRecorder(${JSON.stringify(env)}, {
  fetchFn: (url) => Promise.resolve(new URL(url).pathname === "/robots.txt" ? new Response("User-agent: *\\nAllow: /\\n") : new Response(body, { headers: { "content-type": "text/plain; charset=utf-8" } })),
  lookup: r.publicLookup, now: () => ${T0}, execArgv: [], setInterval: () => ({}), clearInterval: () => {}, onSignal: () => {}, log: () => {} });
const t = await run.tickOnce();
await run.stop();
fs.writeFileSync(${JSON.stringify(log)}, JSON.stringify({ ok: t.fetched.some((f) => f.ok), seen }));
`;
    const file = join(dir, "probe.mjs");
    writeFileSync(file, script);
    const res = spawnSync(process.execPath, [file], {
      encoding: "utf8",
      cwd: ORACLE_ROOT,
      env: { PATH: process.env.PATH },
    });
    assert.equal(res.status, 0, res.stderr);
    const { ok, seen } = JSON.parse(readFileSync(log, "utf8")) as { ok: boolean; seen: string[] };
    assert.equal(ok, true, "the probe really ran a tick");
    assert.ok(seen.length > 0, "the probe saw file access");
    const bad = seen.filter(
      (p) =>
        /(^|[/\\])keys([/\\]|$)/.test(p) ||
        p.includes("credstore") ||
        p.startsWith(join(REPO_ROOT, "keys")),
    );
    assert.deepEqual(bad, []);
  });
});

describe("display-recorder-main: build output and the unit's ExecStart", () => {
  const BUILT = "oracle/dist/oracle/src/display-recorder-main.js";
  it("ExecStart runs the built file under /opt/pow-markets", () => {
    const unit = readFileSync(
      join(REPO_ROOT, "services/systemd/system/pow-display-recorder.service"),
      "utf8",
    );
    const exec = unit
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.startsWith("ExecStart="));
    assert.equal(exec.length, 1, "exactly one ExecStart");
    const argv = exec[0]!.slice("ExecStart=".length).split(/\s+/);
    assert.equal(argv[argv.length - 1], `/opt/pow-markets/${BUILT}`);
  });

  it(
    "npm run build emits it, and the built file refuses an empty env with exit 2",
    { timeout: 180_000 },
    () => {
      const build = spawnSync("npm", ["run", "build"], {
        cwd: ORACLE_ROOT,
        encoding: "utf8",
        timeout: 170_000,
      });
      assert.equal(build.status, 0, `${build.stdout}\n${build.stderr}`);
      const built = join(REPO_ROOT, BUILT);
      assert.ok(existsSync(built), BUILT);
      const r = spawnSync(process.execPath, [built], {
        encoding: "utf8",
        env: { PATH: process.env.PATH ?? "" },
        timeout: 30_000,
      });
      assert.equal(r.status, 2, `${r.stdout}${r.stderr}`);
      assert.ok(`${r.stdout}\n${r.stderr}`.split("\n").some((l) => l.startsWith("refused:")));
    },
  );
});

describe("display-recorder-main: §4.8 record robustness", () => {
  const marketsOf = (env: Record<string, string | undefined>): string[] => {
    const f = JSON.parse(readFileSync(join(env.RECORDER_FEED_DIR!, "101.json"), "utf8")) as {
      pins_by_market: object;
    };
    return Object.keys(f.pins_by_market);
  };
  const record = (env: Record<string, string | undefined>, name: string, body: string): void => {
    writeFileSync(join(env.RECORDER_RECORDS_DIR!, "markets", name), body);
  };
  const valid = (market: string, marketId: string): string =>
    JSON.stringify({
      kind: "pow.create-market/1",
      market,
      market_id: marketId,
      state: "seeded",
      inputs: {
        source_id: 101,
        window_start: String(utc(2026, 11, 30, 12, 30) / 1000),
        window_end: String(utc(2026, 12, 2, 12, 30) / 1000),
      },
    });

  it('market_id "../../x" is skipped and logged; the good market stays', async () => {
    const h = harness();
    const env = setup();
    record(env, "evil.json", valid("MktEvil", "../../x"));
    const r = await startDisplayRecorder(env, h.deps);
    await r.tickOnce();
    assert.deepEqual(marketsOf(env), ["MktA"]);
    assert.ok(
      h.logs.some((l) => l.includes("evil.json")),
      h.logs.join("\n"),
    );
    await r.stop();
  });

  it("partial, invalid or wrong-kind JSON files are skipped and logged; startup goes on", async () => {
    const h = harness();
    const env = setup();
    record(env, "8.json", "{ not json");
    record(env, "9.json", valid("MktB", "9").slice(0, 40));
    record(env, "10.json", JSON.stringify({ kind: "pow.settle-manual/1", market_id: "10" }));
    const r = await startDisplayRecorder(env, h.deps);
    await r.tickOnce();
    assert.deepEqual(marketsOf(env), ["MktA"]);
    for (const f of ["8.json", "9.json", "10.json"])
      assert.ok(
        h.logs.some((l) => l.includes(f)),
        `${f}: ${h.logs.join("\n")}`,
      );
    await r.stop();
  });

  it("a missing records directory is logged; the feed is written with no markets", async () => {
    const h = harness();
    const env = setup({ RECORDER_RECORDS_DIR: join(makeTmpDir("pow-drmain-norec"), "absent") });
    const r = await startDisplayRecorder(env, h.deps);
    await r.tickOnce();
    assert.deepEqual(marketsOf(env), []);
    assert.ok(
      h.logs.some((l) => l.includes("records")),
      h.logs.join("\n"),
    );
    await r.stop();
  });
});
