// Storm watch, station basis (docs/components/storm-watch.md, Decisions 31-39): prints, for every enabled
// DEPTH_GAIN station entry of sources.yaml, the four-model forecast windows (2-4 measuring days in the next 7 days)
// with the opening-odds factor applied, as one JSON object for scripts/storm-watch.py.
//
//   node oracle/tools/storm-watch/station.ts --sources <path> --table <factors.json> --now <unix s>
//
// Contacts only api.open-meteo.com (the deterministic endpoint), through price.ts `fetchOne`. Reads no station data,
// no NWAC ledger, no consent. Exit 0 with the JSON on stdout (network failures included: they make entries
// `unavailable`), 1 when loadSources or the table is refused (stderr only), 2 for a bad command line.
import { resolveLocal, windowDays } from "../../src/days.ts";
import { loadSources, type SourceEntry } from "../../src/sources.ts";
import { Refused, type ToolIo } from "../opening-odds/args.ts";
import { bandOf } from "../opening-odds/derive.ts";
import { chooseFactor, resolveRegion, tableFor, type ProxyChoice } from "../opening-odds/factor.ts";
import { lockPathFor, toolMain } from "../opening-odds/files.ts";
import { r1, r2, r4 } from "../opening-odds/maths.ts";
import {
  DET_HOST,
  DET_MODELS,
  failureReason,
  parseDeterministic,
  windowHours,
} from "../opening-odds/openmeteo.ts";
import { fetchOne, loadPinnedTable } from "../opening-odds/price.ts";
import { loadProxies, proxyFor, type Proxies } from "../opening-odds/proxies.ts";
import { own, type Band, type Factors } from "../opening-odds/schema.ts";
import { decodeForecastBody } from "../opening-odds/util.ts";

export type StationIo = Pick<ToolIo, "argv" | "stdout" | "stderr" | "fetch" | "sleep"> & {
  nowMs?: () => number;
};

const BUDGET_MS = 150_000; // Decision 40g

const FORMAT = "pow.storm-watch-station/1";
const HORIZON_S = 168 * 3600;
const BATCH = 25;
const GAP_MS = 1000;
const MODEL_NAMES = ["ECMWF", "GFS", "ICON", "GEM"] as const; // mapped from DET_MODELS, same order
type ModelName = (typeof MODEL_NAMES)[number];

interface OutWindow {
  start: number;
  end: number;
  days: number;
  F_cm: number;
  expected_cm: number;
  models_cm: Record<ModelName, number>;
  adj_models_cm: Record<ModelName, number>;
  T_c: number | null;
  band: Band | null;
  f: number;
  region: string;
  region_note?: string;
}
interface OutSource {
  station: string;
  key: string;
  elevation_m: number;
  windows: OutWindow[];
}

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const reasonText = (s: string): string =>
  Array.from(s.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ""))
    .slice(0, 200)
    .join("");
const realSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/** Decision 31: enabled, kind station, metric DEPTH_GAIN, with a station block. */
const qualifies = (e: SourceEntry): boolean =>
  e.status === "enabled" &&
  e.kind === "station" &&
  e.metric === "DEPTH_GAIN" &&
  e.station !== undefined;

function parseArgs(
  argv: readonly string[],
): { sources: string; table: string; now: number } | null {
  const got = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 2) {
    const k = argv[i];
    const v = argv[i + 1];
    if (k === undefined || v === undefined || got.has(k)) return null;
    if (k !== "--sources" && k !== "--table" && k !== "--now") return null;
    got.set(k, v);
  }
  const sources = got.get("--sources");
  const table = got.get("--table");
  const nowText = got.get("--now");
  if (got.size !== 3 || sources === undefined || table === undefined || nowText === undefined)
    return null;
  if (sources === "" || table === "" || !/^\d{1,15}$/.test(nowText)) return null;
  return { sources, table, now: Number(nowText) };
}

/** The consecutive day boundaries (unix s) of an entry's measuring day, from the day before now to past now + 168 h. */
function boundaries(e: SourceEntry, now: number): number[] {
  const m = /^(\d\d):(\d\d)$/.exec(e.day.ends_at);
  if (m === null) return [];
  const sec = Number(m[1]) * 3600 + Number(m[2]) * 60;
  const first = Math.floor(now / 86400) - 1;
  let out: number[] = [];
  for (let d = first; d <= first + 12; d++) {
    const b = resolveLocal(e.day.tz, d, sec);
    if (b === null) {
      if (out.some((x) => x > now)) break; // a gap or fold ends the run of days
      out = [];
      continue;
    }
    out.push(b);
  }
  return out;
}

interface Span {
  start: number;
  end: number;
  days: number;
}
function spansOf(e: SourceEntry, now: number): Span[] {
  const b = boundaries(e, now).filter((x) => x > now);
  const out: Span[] = [];
  for (const n of [2, 3, 4])
    for (let i = 0; i + n < b.length; i++) {
      const start = b[i] ?? 0;
      const end = b[i + n] ?? 0;
      if (end > now + HORIZON_S) continue;
      if (start % 3600 !== 0 || end % 3600 !== 0) continue;
      const days = windowDays(e.day, BigInt(start), BigInt(end));
      if (days === null || days.length !== n) continue;
      out.push({ start, end, days: n });
    }
  return out;
}

const adjMm = (logF: number, mm: number): number =>
  Math.round(Math.max(0, Math.exp(logF) * (mm + 10) - 10));

interface Loc {
  lat: number;
  lon: number;
  elevation: number;
  entries: SourceEntry[];
}

function batchUrl(batch: readonly Loc[], start: string, end: string): string {
  const list = (f: (l: Loc) => number): string => batch.map((l) => f(l).toString()).join(",");
  return (
    `https://${DET_HOST}/v1/forecast?latitude=${list((l) => l.lat)}&longitude=${list((l) => l.lon)}` +
    `&elevation=${list((l) => l.elevation)}&hourly=snowfall,precipitation,temperature_2m` +
    `&models=${DET_MODELS.join(",")}&timezone=GMT&start_date=${start}&end_date=${end}`
  );
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** One body per location (index-aligned) or the reason the whole batch failed. */
function splitBatch(text: string, n: number): string[] | string {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return "malformed Open-Meteo response: not JSON";
  }
  if (n === 1) {
    if (!isObj(body)) return "malformed Open-Meteo response: not a JSON object";
    return [text];
  }
  if (!Array.isArray(body)) {
    const why = failureReason(text);
    return why === null
      ? "malformed Open-Meteo response: not an array"
      : `Open-Meteo error: ${why}`;
  }
  if (body.length !== n) return "malformed Open-Meteo response: wrong number of locations";
  const out: string[] = [];
  for (const [i, el] of (body as unknown[]).entries()) {
    if (!isObj(el)) return "malformed Open-Meteo response: element is not an object";
    if ("location_id" in el && el["location_id"] !== i)
      return "malformed Open-Meteo response: location_id is not the index";
    out.push(JSON.stringify(el));
  }
  return out;
}

export async function runStation(io: StationIo): Promise<number> {
  const args = parseArgs(io.argv);
  if (args === null) {
    io.stderr("usage: station.ts --sources <path> --table <factors.json> --now <unix s>");
    return 2;
  }
  const { now } = args;
  let entries: ReturnType<typeof loadSources>;
  let table: Factors;
  try {
    entries = loadSources(args.sources, lockPathFor(args.sources));
    table = loadPinnedTable(args.table).table;
  } catch (e) {
    io.stderr(errText(e));
    return 1;
  }

  const qual = [...entries.values()].filter(qualifies).sort((a, b) => a.id - b.id);
  const sourcesOut: Record<string, OutSource> = {};
  const unavailable: Record<string, string> = {};

  // proxies: read only when an nwac entry is present (a refusal makes only the nwac entries unavailable)
  let proxies: Proxies | null = null;
  let proxiesError: string | null = null;
  if (qual.some((e) => e.station?.network === "nwac")) {
    try {
      proxies = loadProxies(args.table);
    } catch (e) {
      proxiesError = errText(e);
    }
  }
  const live: SourceEntry[] = [];
  for (const e of qual) {
    if (e.station?.network === "nwac" && proxies === null)
      unavailable[String(e.id)] = reasonText(proxiesError ?? "station proxies unavailable");
    else live.push(e);
  }

  // locations: one per distinct (lat, lon, elevation_m)
  const locs = new Map<string, Loc>();
  for (const e of live) {
    const s = e.station;
    if (s === undefined) continue;
    const k = `${s.lat.toString()},${s.lon.toString()},${s.elevation_m.toString()}`;
    const have = locs.get(k);
    if (have === undefined)
      locs.set(k, { lat: s.lat, lon: s.lon, elevation: s.elevation_m, entries: [e] });
    else have.entries.push(e);
  }
  const all = [...locs.values()];
  const dates = {
    start: new Date(now * 1000).toISOString().slice(0, 10),
    end: new Date((now + HORIZON_S) * 1000).toISOString().slice(0, 10),
  };
  const sleep = io.sleep ?? realSleep;
  const clock = io.nowMs ?? Date.now;
  const began = clock();

  const failAll = (loc: Loc[], why: string): void => {
    for (const l of loc) for (const e of l.entries) unavailable[String(e.id)] = reasonText(why);
  };

  for (let from = 0; from < all.length; from += BATCH) {
    const batch = all.slice(from, from + BATCH);
    if (clock() - began >= BUDGET_MS) {
      failAll(batch, "time budget");
      continue;
    }
    if (from > 0) await sleep(GAP_MS);
    const r = await fetchOne(io, batchUrl(batch, dates.start, dates.end));
    if (!r.ok) {
      failAll(batch, r.error);
      continue;
    }
    const text = decodeForecastBody(r.body);
    if (r.status !== 200) {
      const why = failureReason(text);
      failAll(
        batch,
        `status ${r.status.toString()}${why === null ? "" : ` (Open-Meteo error: ${why})`}`,
      );
      continue;
    }
    const bodies = splitBatch(text, batch.length);
    if (typeof bodies === "string") {
      failAll(batch, bodies);
      continue;
    }
    batch.forEach((loc, i) => {
      const body = bodies[i] ?? "";
      const results = new Map<number, OutSource>();
      try {
        for (const e of loc.entries) {
          const s = e.station;
          if (s === undefined) continue;
          results.set(e.id, {
            station: s.name,
            key: `${s.network}:${s.station_id}`,
            elevation_m: s.elevation_m,
            windows: windowsFor(e, body, now, table, proxies),
          });
        }
      } catch (e) {
        if (!(e instanceof Refused)) throw e;
        failAll([loc], e.message);
        return;
      }
      for (const [id, v] of results) sourcesOut[String(id)] = v;
    });
  }

  io.stdout(JSON.stringify({ format: FORMAT, now, sources: sourcesOut, unavailable }));
  return 0;
}

/** The windows of one entry on one location's body. A Refused other than "forecast incomplete" propagates. */
function windowsFor(
  e: SourceEntry,
  body: string,
  now: number,
  table: Factors,
  proxies: Proxies | null,
): OutWindow[] {
  const s = e.station;
  if (s === undefined) return [];
  const key = `${s.network}:${s.station_id}`;
  const out: OutWindow[] = [];
  for (const span of spansOf(e, now)) {
    let det;
    try {
      det = parseDeterministic(body, windowHours(span.start, span.end), s.elevation_m);
    } catch (err) {
      if (
        err instanceof Refused &&
        (err.message.startsWith("forecast incomplete: ") ||
          err.message.startsWith("forecast implausible: "))
      )
        continue; // only this window is skipped (Decision 40b)
      throw err;
    }
    const F = r1(det.reduce((a, d) => a + d.snow_mm, 0) / 4);
    const tw = det.map((d) => d.t_wet_c).filter((t): t is number => t !== null);
    const T = tw.length === 0 ? null : r2(tw.reduce((a, b) => a + b, 0) / tw.length);
    const band = bandOf(T);
    const lead = r2((span.start - now) / 3600);
    let tn;
    try {
      tn = tableFor(table, span.days);
    } catch (err) {
      if (err instanceof Refused) continue; // no table for this length: skipped
      throw err;
    }
    // region (Decision 32): the table's; else an nwac proxy's table region; else none. No owner flag.
    let regionNote: string | undefined;
    let factor;
    try {
      const isTable = own(table.stations, key) !== undefined;
      let flag: string | null = null;
      if (!isTable) {
        const p = s.network === "nwac" ? (proxies?.proxy.get(key) ?? null) : null;
        flag = p === null ? "none" : (own(table.stations, p)?.region ?? "none");
      }
      const region = resolveRegion(table, tn, span.days, key, flag);
      let choice: ProxyChoice | null = null;
      if (s.network === "nwac" && proxies !== null)
        choice = {
          station_proxy: proxyFor(table, proxies, key, region.region),
          proxies_sha256: proxies.sha256,
        };
      factor = chooseFactor(tn, key, region, band, lead, choice);
    } catch (err) {
      if (!(err instanceof Refused)) throw err;
      regionNote = reasonText(err.message);
      try {
        factor = chooseFactor(tn, key, { region: "none", from: "flag" }, band, lead, null);
      } catch (err2) {
        if (err2 instanceof Refused) continue; // this window only (Decision 40d)
        throw err2;
      }
    }
    const logF = factor.factor.log_f;
    const models = {} as Record<ModelName, number>;
    const adj = {} as Record<ModelName, number>;
    det.forEach((d, i) => {
      const name = MODEL_NAMES[i] as ModelName;
      models[name] = Math.round(d.snow_mm) / 10;
      adj[name] = adjMm(logF, d.snow_mm) / 10;
    });
    out.push({
      start: span.start,
      end: span.end,
      days: span.days,
      F_cm: Math.round(F) / 10,
      expected_cm: adjMm(logF, F) / 10,
      models_cm: models,
      adj_models_cm: adj,
      T_c: T,
      band,
      f: r4(factor.factor.f),
      region: factor.factor.region,
      ...(regionNote === undefined ? {} : { region_note: regionNote }),
    });
  }
  return out;
}

if (import.meta.main) await toolMain(runStation);
