// Entry point of the display recorder (docs/oracle.md §13.3a, D39). Keyless and display-only: no keys, no chain
// reads, no oracle socket. Reads its configuration from RECORDER_* variables, refuses to start on a bad one
// (exit 2), ticks on a timer, prunes once a day after 03:00 UTC (D23) and exits 0 on SIGTERM/SIGINT.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { loadDisplayParsers } from "./display-parsers.ts";
import { createRecorder } from "./display-recorder.ts";
import type { RecorderMarket, TickReport } from "./display-recorder.ts";
import {
  assertTlsEnv,
  createFetcher,
  createPinnedFetch,
  memoryRobotsCache,
  systemLookup,
} from "./fetch.ts";
import type { FetchFn, LookupFn } from "./fetch.ts";
import { loadMeteofranceKey } from "./meteofrance-key.ts";
import { loadSources } from "./sources.ts";
import { loadFormats } from "./stations.ts";
import { validateStations } from "./stations-validate.ts";
import type { StationSetDeps } from "./display-stations.ts";

export interface RecorderMainDeps {
  fetchFn?: FetchFn;
  lookup?: LookupFn;
  now?: () => number;
  execArgv?: readonly string[];
  setInterval?: (fn: () => void, ms: number) => unknown;
  clearInterval?: (h: unknown) => void;
  onSignal?: (sig: "SIGTERM" | "SIGINT", fn: () => void) => void;
  log?: (line: string) => void;
}
export interface RunningRecorder {
  tickOnce(): Promise<TickReport>;
  lastPruneAt(): number | null;
  stop(): Promise<void>;
  done: Promise<number>;
}

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const PRUNE_UTC_HOUR = 3;

class Refusal extends Error {}
function refuse(where: string, why: string): never {
  throw new Refusal(`refused: ${where}: ${why}`);
}
const msgOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

function pathEnv(env: Record<string, string | undefined>, name: string): string {
  const v = env[name];
  if (v === undefined || v === "") return refuse("env", `${name} is required`);
  if (!isAbsolute(v)) return refuse("env", `${name} must be an absolute path`);
  return v;
}

function readJson(path: string): Record<string, unknown> {
  const v: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (typeof v !== "object" || v === null || Array.isArray(v)) throw new Error("not an object");
  return v as Record<string, unknown>;
}
const field = (o: Record<string, unknown>, k: string): unknown => o[k];

const DIGITS = /^[0-9]+$/;

/**
 * The manual markets of the 18.6 records (no chain reads): status Trading, or Proposed once a settlement landed.
 * Every file is validated on its own; a bad, partial or unreadable one is skipped and logged once (4.8).
 */
function readMarkets(
  recordsDir: string,
  known: ReadonlySet<number>,
  nowMs: number,
  warn: (msg: string) => void,
): RecorderMarket[] {
  const dir = join(recordsDir, "markets");
  let names: string[];
  try {
    names = readdirSync(dir).sort();
  } catch (e) {
    warn(`display-recorder: records: cannot read ${dir}: ${msgOf(e)}`);
    return [];
  }
  const out: RecorderMarket[] = [];
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    try {
      const rec = readJson(join(dir, name));
      if (field(rec, "kind") !== "pow.create-market/1")
        throw new Error("not a create-market record");
      const inp = field(rec, "inputs");
      if (typeof inp !== "object" || inp === null) throw new Error("no inputs");
      const inputs = inp as Record<string, unknown>;
      const sourceId = inputs["source_id"];
      if (typeof sourceId !== "number") throw new Error("inputs.source_id is not a number");
      if (!known.has(sourceId)) continue; // no display parser: not ours
      const market = field(rec, "market");
      const marketId = field(rec, "market_id");
      if (typeof market !== "string" || market === "") throw new Error("market missing");
      if (typeof marketId !== "string" || !DIGITS.test(marketId))
        throw new Error("market_id must match ^[0-9]+$");
      const ws = inputs["window_start"];
      const we = inputs["window_end"];
      if (typeof ws !== "string" || !DIGITS.test(ws) || typeof we !== "string" || !DIGITS.test(we))
        throw new Error("window_start or window_end is not a decimal string");
      let status = "Trading";
      let finalSeen: number | null = null;
      const sfile = join(recordsDir, "settlements", `${marketId}.json`);
      if (existsSync(sfile)) {
        try {
          const s = readJson(sfile);
          if (field(s, "state") === "landed") {
            status = "Proposed";
            const dd = field(s, "dispute_deadline");
            if (typeof dd === "string" && DIGITS.test(dd) && nowMs >= Number(BigInt(dd) * 1000n))
              finalSeen = Number(BigInt(dd) * 1000n);
          }
        } catch (e) {
          warn(`display-recorder: records: settlements/${marketId}.json skipped: ${msgOf(e)}`);
        }
      }
      out.push({
        market,
        market_id: BigInt(marketId),
        status,
        window_start: BigInt(ws),
        window_end: BigInt(we),
        final_seen_at_ms: finalSeen,
        notes: [],
        source_id: sourceId,
      });
    } catch (e) {
      warn(`display-recorder: records: markets/${name} skipped: ${msgOf(e)}`);
    }
  }
  return out;
}

export function startDisplayRecorder(
  env: Record<string, string | undefined>,
  deps: RecorderMainDeps = {},
): Promise<RunningRecorder> {
  try {
    return Promise.resolve(startSync(env, deps));
  } catch (e) {
    return Promise.reject(e instanceof Error ? e : new Error(String(e)));
  }
}

function startSync(
  env: Record<string, string | undefined>,
  deps: RecorderMainDeps,
): RunningRecorder {
  const log = deps.log ?? ((l: string): void => void process.stdout.write(`${l}\n`));
  const now = deps.now ?? ((): number => Date.now());

  try {
    assertTlsEnv(env, deps.execArgv ?? process.execArgv);
  } catch (e) {
    return refuse("tls", msgOf(e));
  }

  const stateDir = pathEnv(env, "RECORDER_STATE_DIR");
  const feedDir = pathEnv(env, "RECORDER_FEED_DIR");
  const sourcesPath = pathEnv(env, "RECORDER_SOURCES");
  const lockPath = pathEnv(env, "RECORDER_SOURCES_LOCK");
  const parsersPath = pathEnv(env, "RECORDER_DISPLAY_PARSERS");
  const recordsDir = pathEnv(env, "RECORDER_RECORDS_DIR");
  let tickMs = 60_000;
  const t = env["RECORDER_TICK_MS"];
  if (t !== undefined) {
    if (!/^[0-9]{1,8}$/.test(t) || Number(t) < 1000 || Number(t) > 3_600_000)
      refuse("env", "RECORDER_TICK_MS must be an integer 1000..3600000");
    tickMs = Number(t);
  }
  let quotaBytes: number | undefined;
  const q = env["RECORDER_QUOTA_BYTES"];
  if (q !== undefined) {
    if (!/^[0-9]{1,15}$/.test(q) || Number(q) < 1)
      refuse("env", "RECORDER_QUOTA_BYTES must be a positive integer");
    quotaBytes = Number(q);
  }

  let sources: ReturnType<typeof loadSources>;
  let parsers: ReturnType<typeof loadDisplayParsers>;
  try {
    sources = loadSources(sourcesPath, lockPath);
    parsers = loadDisplayParsers(parsersPath, { sources });
  } catch (e) {
    return refuse("config", msgOf(e));
  }

  const display = new Map<number, { name: string; place: string; region: string }>();
  for (const id of parsers.keys()) {
    const s = sources.get(id);
    if (s !== undefined) display.set(id, { name: s.resort, place: s.resort, region: s.region });
  }
  const known = new Set(parsers.keys());
  // enabled DEPTH_GAIN sources, hand-settled or automatic (R8), are recorded too (§13.3b): their markets are ours as well
  for (const e of sources.values())
    if (e.metric === "DEPTH_GAIN" && e.status === "enabled") known.add(e.id);
  // A bad record is logged once, not on every tick.
  const warned = new Set<string>();
  const warn = (msg: string): void => {
    if (warned.has(msg)) return;
    warned.add(msg);
    log(msg);
  };
  const lookup = deps.lookup ?? systemLookup;
  const rawFetch = deps.fetchFn ?? createPinnedFetch(systemLookup);
  // every non-robots request of the recorder is logged per host: the station cap (120 per host per hour) counts them all
  const hostLog = new Map<string, number[]>();
  // ... and the answers that were a redirect (3xx), per host: the station fetches stop on such a host for an hour
  const redirectLog = new Map<string, number[]>();
  const baseFetch: FetchFn = (url, init) => {
    const u = new URL(url);
    if (u.pathname === "/robots.txt") return rawFetch(url, init);
    hostLog.set(u.hostname, [
      ...(hostLog.get(u.hostname) ?? []).filter((t) => t > now() - HOUR_MS),
      now(),
    ]);
    return rawFetch(url, init).then((res) => {
      if (res.status >= 300 && res.status < 400)
        redirectLog.set(u.hostname, [
          ...(redirectLog.get(u.hostname) ?? []).filter((t) => t > now() - HOUR_MS),
          now(),
        ]);
      return res;
    });
  };
  const robots = memoryRobotsCache();
  // §20.22: the Meteo-France API key, read once at start by src/meteofrance-key.ts (never logged). Without
  // a valid one no request to its host is ever sent; only the display recorder's own fetcher holds it (the station
  // bookmarks' fetcher below has none, so a bookmark of the Meteo-France format fails closed).
  const mfKey = loadMeteofranceKey(env);
  if (!mfKey.ok && [...sources.values()].some((e) => e.station?.network === "meteofrance-obs"))
    log(`display-recorder: ${mfKey.error}: no request to the Meteo-France API is sent`);
  const fetcher = createFetcher({
    fetch: baseFetch,
    lookup,
    robots,
    now,
    meteofranceKey: mfKey.ok ? mfKey.key : null,
  });

  // Fast station setup (§21.5, D55): formats load once and a bad one refuses start; bookmarks hot-reload.
  let stations:
    Omit<StationSetDeps, "archive" | "feedDir" | "stateDir" | "now" | "log"> | undefined;
  if (env["RECORDER_STATIONS_DIR"] !== undefined && env["RECORDER_STATIONS_DIR"] !== "") {
    const dir = pathEnv(env, "RECORDER_STATIONS_DIR");
    const formatsDir = pathEnv(env, "RECORDER_FORMATS_DIR");
    try {
      stations = {
        dir,
        formats: loadFormats(formatsDir),
        sourceIds: new Set(sources.keys()),
        baseFetch,
        lookup,
        robots,
        hostLog,
        redirectLog,
      };
    } catch (e) {
      return refuse("formats", msgOf(e));
    }
  }
  const recorder = createRecorder({
    stateDir,
    feedDir,
    sources,
    parsers,
    display,
    markets: () => readMarkets(recordsDir, known, now(), warn),
    log,
    fetcher,
    now,
    ...(stations === undefined ? {} : { stations }),
    ...(quotaBytes === undefined ? {} : { quotaBytes }),
  });

  let lastPrune: number | null = null;
  let current: Promise<TickReport> | null = null;
  let stopped = false;

  async function runTick(): Promise<TickReport> {
    const report = await recorder.tick();
    const at = now();
    const today = Math.floor(at / DAY_MS);
    const hour = Math.floor((at % DAY_MS) / HOUR_MS);
    if (hour >= PRUNE_UTC_HOUR && (lastPrune === null || Math.floor(lastPrune / DAY_MS) < today)) {
      try {
        const p = await recorder.prune();
        lastPrune = at;
        log(
          `display-recorder: prune deleted ${p.deleted.length}${p.aborted ? ` aborted ${p.aborted}` : ""}`,
        );
      } catch (e) {
        log(`display-recorder: prune failed: ${msgOf(e)}`);
      }
    }
    return report;
  }

  // One pass at a time: a call while a pass is running (the first pass runs right after start) shares it.
  function tickOnce(): Promise<TickReport> {
    if (current !== null) return current;
    const run = runTick().finally(() => {
      current = null;
    });
    current = run;
    return run;
  }

  const setTimer =
    deps.setInterval ?? ((fn: () => void, ms: number): unknown => setInterval(fn, ms));
  const clearTimer =
    deps.clearInterval ??
    ((h: unknown): void => {
      clearInterval(h as NodeJS.Timeout);
    });
  const timerTick = (): void => {
    if (current !== null || stopped) return;
    tickOnce().catch((e: unknown) => {
      log(`display-recorder: tick failed: ${msgOf(e)}`);
    });
  };
  const handle = setTimer(timerTick, tickMs);

  let stopping: Promise<void> | null = null;
  const stop = (): Promise<void> => {
    stopping ??= (async () => {
      stopped = true;
      clearTimer(handle);
      if (current !== null) await current.catch(() => undefined);
      recorder.close();
    })();
    return stopping;
  };

  let finish: (code: number) => void = () => undefined;
  const done = new Promise<number>((resolve) => {
    finish = resolve;
  });
  const onSignal =
    deps.onSignal ??
    ((sig: "SIGTERM" | "SIGINT", fn: () => void): void => {
      process.once(sig, fn);
    });
  for (const sig of ["SIGTERM", "SIGINT"] as const)
    onSignal(sig, () => {
      void stop().then(() => {
        finish(0);
      });
    });

  log("display-recorder: started");
  // The first pass runs right away (the installer's health check waits for an index.json written after the
  // restart); the timer takes over from there. A failure is logged like any other tick's.
  timerTick();
  return { tickOnce, lastPruneAt: () => lastPrune, stop, done };
}

export async function runMain(
  env: Record<string, string | undefined>,
  deps: RecorderMainDeps = {},
): Promise<number> {
  const log = deps.log ?? ((l: string): void => void process.stdout.write(`${l}\n`));
  try {
    const running = await startDisplayRecorder(env, deps);
    return await running.done;
  } catch (e) {
    if (e instanceof Refusal) {
      log(e.message);
      return 2;
    }
    log(`error: ${msgOf(e)}`);
    return 1;
  }
}

if (import.meta.main) {
  // `--validate-stations <dir>`: the sandboxed validator of the installer's sync-stations (docs/oracle.md §21.5)
  const run =
    process.argv[2] === "--validate-stations"
      ? validateStations(process.argv[3] ?? "", process.env)
      : runMain(process.env);
  void run.then((code) => {
    process.exit(code);
  });
}
