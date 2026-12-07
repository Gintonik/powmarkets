// `attach` (docs/pricing.md §11.4.9, §11.14 A3, A6, A11): copy the important parts of a pricing file
// into the market's local record as its new last key `pricing`. No network. Writes only
// markets/<id>.json. The pricing file is never trusted: sources.yaml gives the station, zone, window
// text and URLs; the table it names is found by its sha256; the raw response bodies are re-parsed and
// the station check is replayed over the stored station bodies; every derived number, block, warning
// and the decision is derived again. After a table refit, pass the old table with
// `--table <old factors.json>` (the old file is in git history).
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { loadSources, needsConsent } from "../../src/sources.ts";
import { canonical } from "../../src/parser-id.ts";
import { Refused, type AttachArgs, type ToolIo } from "./args.ts";
import { chooseFactor, resolveRegion, type ProxyChoice } from "./factor.ts";
import {
  LocalRecordError,
  instantToLocal,
  lockPathFor,
  regularState,
  readRecordFile,
  writeJsonAtomic,
} from "./files.ts";
import { hitsCounter, must, r1, r2 } from "./maths.ts";
import {
  DET_MODELS,
  ENS_MODELS,
  detUrl,
  ensUrl,
  parseDeterministic,
  parseEnsemble,
  requestDates,
  windowHours,
} from "./openmeteo.ts";
import {
  BLOCK_CODES,
  DEFAULT_SOURCES,
  DEFAULT_TABLE,
  bandOf,
  buildLineSet,
  allBlocks,
  deriveWarnings,
  modelSpread,
  isRateLimitedText,
  lineNumbers,
  partsAt,
  pinTable,
  pricingName,
  stationCheckOut,
} from "./derive.ts";
import {
  DEC,
  checker,
  isObj,
  own,
  validatePricing,
  validateTable,
  type Obj,
  type PricingFile,
} from "./schema.ts";
import { planOf } from "./networks.ts";
import { decodeForecastBody, decodeStationBody } from "./util.ts";

/** The first responses of a pricing file are the forecasts: the deterministic run and the 4 ensembles. */
const FORECAST_BODIES = 5;
import {
  jmaCheck,
  nwacCheck,
  roundCheck,
  roundNetwork,
  snotelCheck,
  type Getter,
} from "./station.ts";
import { loadProxies, proxyFor } from "./proxies.ts";

export const NAME_RE = /^\d{1,5}-\d{8}T\d{4}Z-\d{8}T\d{4}Z-\d{8}T\d{6}Z\.json$/;
const WRITTEN_AT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$/;
const DAY_MS = 86_400_000;

const sha256 = (b: Uint8Array): string => createHash("sha256").update(b).digest("hex");

export interface RecordInputs {
  sourceId: number;
  windowStart: string;
  windowEnd: string;
  thresholdMm: number;
  openingPBps: number;
  writtenMs: number;
}

/** Step 1: the market record's kind, inputs and written_at, well-formed. */
export function recordInputs(record: Obj): RecordInputs {
  const c = checker("the market record is malformed");
  if (record["kind"] !== "pow.create-market/1") c.fail("kind is not pow.create-market/1");
  const inputs = record["inputs"];
  if (!isObj(inputs)) return c.fail("inputs is not an object");
  const written = c.re(record["written_at"], WRITTEN_AT_RE, "written_at");
  const writtenMs = Date.parse(written);
  if (Number.isNaN(writtenMs)) c.fail("written_at is not a time");
  return {
    sourceId: c.int(inputs["source_id"], "inputs.source_id", 0, 65_535),
    windowStart: c.re(inputs["window_start"], DEC, "inputs.window_start"),
    windowEnd: c.re(inputs["window_end"], DEC, "inputs.window_end"),
    thresholdMm: c.int(inputs["threshold_mm"], "inputs.threshold_mm", 1, 1_000_000),
    openingPBps: c.int(inputs["opening_p_bps"], "inputs.opening_p_bps", 0, 10_000),
    writtenMs,
  };
}

/** A real directory (not a symlink) at `path`. */
export function realDir(path: string): void {
  let st;
  try {
    st = lstatSync(path);
  } catch {
    throw new Refused(`${path} does not exist`);
  }
  if (st.isSymbolicLink()) throw new Refused(`${path} is a symlink`);
  if (!st.isDirectory()) throw new Refused(`${path} is not a directory`);
}

/** Step 2 path rules: a regular file directly inside <records>/pricing/ with a §11.3.1 name. */
export function pricingPath(records: string, given: string): string {
  const path = resolve(given);
  const dir = resolve(records, "pricing");
  if (dirname(path) !== dir) throw new Refused(`--pricing must be a file directly inside ${dir}`);
  if (!NAME_RE.test(basename(path)))
    throw new Refused(`--pricing: ${basename(path)} is not a pricing file name`);
  let st;
  try {
    st = lstatSync(path);
  } catch {
    throw new Refused(`cannot read the pricing file ${path}`);
  }
  if (!st.isFile()) throw new Refused(`not a regular file: ${basename(path)}`);
  return path;
}

/** The ensemble and model parts of a line, from the file's own numbers (PO4). */
export function recomputeLine(p: PricingFile, lineMm: number): ReturnType<typeof lineNumbers> {
  const ensC = p.forecast.ensemble.map((e) =>
    hitsCounter(p.factor.log_f, p.residuals.values, e.members_mm),
  );
  const detC = p.forecast.deterministic.map((d) =>
    hitsCounter(p.factor.log_f, p.residuals.values, [d.snow_mm]),
  );
  // A25: the mean part, unless the file is a pre-A25 one (only learn re-derives those)
  const mean =
    p.lines[0]?.mean === undefined
      ? undefined
      : must(
          partsAt(
            ["mean"],
            [hitsCounter(p.factor.log_f, p.residuals.values, [p.forecast.F_mm])],
            lineMm,
          )[0],
          "mean part",
        );
  return lineNumbers(partsAt(ENS_MODELS, ensC, lineMm), partsAt(DET_MODELS, detC, lineMm), mean);
}

/** PO4 (step 3): every line of the file is what its own members, totals, residuals and log_f give. */
export function checkLines(p: PricingFile): void {
  for (const l of p.lines) {
    const want = recomputeLine(p, l.line_mm);
    const have = {
      ens: l.ens,
      det: l.det,
      ...(l.mean === undefined ? {} : { mean: l.mean }),
      p_ens_bps: l.p_ens_bps,
      p_det_bps: l.p_det_bps,
      ...(l.p_mean_bps === undefined ? {} : { p_mean_bps: l.p_mean_bps }),
      opening_raw_bps: l.opening_raw_bps,
      opening_bps: l.opening_bps,
      clamped: l.clamped,
    };
    if (canonical(want) !== canonical(have))
      throw new Refused(`the pricing file does not recompute (line ${l.line_mm.toString()})`);
  }
}

const rederiveError = (field: string): Refused =>
  new Refused(`pricing file does not re-derive: ${field}`);

const PRINTABLE = /^[\x20-\x7e]{0,200}$/;

/** A11.3: strings copied into a record are printable ASCII, at most 200 characters, known codes. */
function checkStrings(p: PricingFile): void {
  p.blocks.forEach((b, i) => {
    if (!BLOCK_CODES.includes(b.code)) throw rederiveError(`blocks[${i.toString()}].code`);
    if (!PRINTABLE.test(b.text)) throw rederiveError(`blocks[${i.toString()}].text`);
  });
  p.warnings.forEach((w, i) => {
    if (!PRINTABLE.test(w)) throw rederiveError(`warnings[${i.toString()}]`);
  });
  for (const [k, v] of [
    ["station.name", p.station.name],
    ["station.key", p.station.key],
    ["tz", p.tz],
  ] as const)
    if (!PRINTABLE.test(v)) throw rederiveError(k);
}

/** A table found by its sha256: its bytes and its path (A21.3: the proxies file is read beside it). */
export interface FoundTable {
  bytes: Buffer;
  path: string;
}

/** The table named by a pricing file, from the candidate files (first match by sha256). */
export function findTable(sha: string, paths: readonly string[]): FoundTable | null {
  for (const path of paths) {
    if (regularState(path) === "missing") continue;
    let bytes: Buffer;
    try {
      bytes = readFileSync(path);
    } catch {
      continue;
    }
    if (sha256(bytes) !== sha) continue;
    pinTable(path, bytes); // A17.1: a table is only used when it is the fit of the history beside it
    return { bytes, path };
  }
  return null;
}

/** A pricing file's bytes -> validated content; only the tool's own serialisation is accepted (A17.4). */
export function parsePricing(bytes: Buffer): PricingFile {
  const text = bytes.toString("utf8");
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Refused("the pricing file is malformed: not JSON");
  }
  if (
    text !==
    `${JSON.stringify(json, null, 2)}
`
  )
    throw new Refused("pricing file is not in canonical form");
  return validatePricing(json);
}

/** sources.yaml, loaded with its lock; a loader failure is a refusal. */
export function loadSourceMap(path: string): ReturnType<typeof loadSources> {
  regularState(path);
  regularState(lockPathFor(path));
  try {
    return loadSources(path, lockPathFor(path));
  } catch (e) {
    throw new Refused(e instanceof Error ? e.message : String(e));
  }
}

/**
 * §11.14 A3 and A11: derive the file again from sources.yaml, the table (whose bytes are given) and the
 * raw bodies: station, tz and window text, every response URL, totals, F, T, band, lead, name, factor,
 * the station check (replayed over the stored station bodies), blocks, warnings and decision.
 */
export async function rederive(
  p: PricingFile,
  fileName: string,
  records: string,
  found: FoundTable,
  sources: ReturnType<typeof loadSources>,
  opts: { learn: boolean } = { learn: false },
): Promise<void> {
  checkStrings(p);
  // A25.6: a file made before A25 (no mean parts) only re-derives for learn, by the A22 rule
  const a22 = p.lines.every((l) => l.mean === undefined);
  if (a22 && !opts.learn)
    throw new Refused(
      "pricing file does not re-derive: it was made before A25 (no mean); price again",
    );
  const tableBytes = found.bytes;

  // the source, from sources.yaml
  const src = sources.get(p.source_id);
  const station = src?.station;
  if (src === undefined || station === undefined) throw rederiveError("source_id");
  if (needsConsent(station.network) && src.consent === undefined)
    throw new Refused(
      `${station.network} source ${p.source_id.toString()} has no recorded consent`,
    );
  const units = src.units === "in" || src.units === "cm" ? src.units : null;
  if (units === null || src.max_hs_mm === undefined) throw rederiveError("source");
  const maxHs = src.max_hs_mm;
  const want = {
    key: `${station.network}:${station.station_id}`,
    name: station.name,
    network: station.network,
    lat: station.lat,
    lon: station.lon,
    elevation_m: station.elevation_m,
  };
  // `attach` runs within 24 h of `price` and compares the name too; `learn` identifies a station by
  // key, position, elevation and zone only (a rename in sources.yaml changes nothing) (A13.2)
  const changed = new Refused("station changed since pricing (pass --sources <old sources.yaml>)");
  for (const k of ["key", "name", "network", "lat", "lon", "elevation_m"] as const)
    if (p.station[k] !== want[k] && !(opts.learn && (k === "name" || k === "network")))
      throw opts.learn ? changed : rederiveError(`station.${k}`);
  if (p.floor_mm !== (src.depth_floor_mm ?? 20))
    throw opts.learn ? changed : rederiveError("floor_mm");
  if (p.tz !== src.tz) throw opts.learn ? changed : rederiveError("tz");
  if (instantToLocal(BigInt(p.window.start), src.tz) !== p.window.start_local)
    throw rederiveError("window.start_local");
  if (instantToLocal(BigInt(p.window.end), src.tz) !== p.window.end_local)
    throw rederiveError("window.end_local");

  const table = validateTable(JSON.parse(tableBytes.toString("utf8")) as unknown);
  if (table.version !== p.table.version) throw rederiveError("table.version");
  if (table.history_sha256 !== p.table.history_sha256) throw rederiveError("table.history_sha256");

  // the raw bodies: present, hashing to their names, and parsing to the stored totals
  const rawDir = join(records, "pricing", "raw");
  const texts = new Map<string, string>();
  const stationTexts = new Map<string, string | null>();
  for (const [ri, r] of p.responses.entries()) {
    const path = join(rawDir, r.sha256);
    let body: Buffer;
    if (regularState(path) === "missing")
      throw new Refused(`raw body ${r.sha256} missing or different`);
    try {
      body = readFileSync(path);
    } catch {
      throw new Refused(`raw body ${r.sha256} missing or different`);
    }
    if (sha256(body) !== r.sha256 || body.length !== r.bytes)
      throw new Refused(`raw body ${r.sha256} missing or different`);
    // A27 review 3: forecast and station bodies are decoded as `price` decodes them
    if (ri < FORECAST_BODIES) texts.set(r.sha256, decodeForecastBody(body));
    else stationTexts.set(r.sha256, decodeStationBody(body, planOf(station.network)?.gz === true));
  }
  const names = ["deterministic", ...ENS_MODELS.map((m) => `ensemble:${m}`)];
  names.forEach((n, i) => {
    if (p.responses[i]?.name !== n) throw rederiveError("responses");
  });
  const hours = windowHours(Number(p.window.start), Number(p.window.end));
  const elevation = station.elevation_m;
  const sha = (i: number): string => p.responses[i]?.sha256 ?? "?";
  const different = (i: number): Refused => new Refused(`raw body ${sha(i)} missing or different`);
  let det;
  try {
    det = parseDeterministic(texts.get(sha(0)) ?? "", hours, elevation);
  } catch {
    throw different(0);
  }
  if (canonical(det) !== canonical(p.forecast.deterministic)) throw different(0);
  ENS_MODELS.forEach((m, i) => {
    let got;
    try {
      got = parseEnsemble(texts.get(sha(i + 1)) ?? "", m, hours, elevation);
    } catch {
      throw different(i + 1);
    }
    if (canonical(got) !== canonical(p.forecast.ensemble[i])) throw different(i + 1);
  });

  // the derived numbers
  const F = r1(det.reduce((a, d) => a + d.snow_mm, 0) / 4);
  if (F !== p.forecast.F_mm) throw rederiveError("forecast.F_mm");
  const tw = det.map((d) => d.t_wet_c).filter((t): t is number => t !== null);
  const T = tw.length === 0 ? null : r2(tw.reduce((a, b) => a + b, 0) / tw.length);
  if (T !== p.forecast.T_c) throw rederiveError("forecast.T_c");
  const band = bandOf(T);
  if (band !== p.forecast.band) throw rederiveError("forecast.band");
  const runAtSec = Date.parse(p.run_at) / 1000;
  const wsSec = Number(p.window.start);
  const weSec = Number(p.window.end);
  const leadH = r2((wsSec - runAtSec) / 3600);
  if (leadH !== p.lead_h) throw rederiveError("lead_h");
  if (pricingName(p.source_id, wsSec, weSec, runAtSec) !== fileName) throw rederiveError("name");
  if (p.table.n_days_table !== p.window.n_days.toString())
    throw rederiveError("table.n_days_table");
  const tn = own(table.tables, p.table.n_days_table);
  if (tn === undefined) throw rederiveError("table.n_days_table");

  // the factor, chosen again from the table
  let region;
  try {
    region = resolveRegion(
      table,
      tn,
      p.window.n_days,
      p.station.key,
      p.factor.region_from === "flag" ? p.factor.region : null,
    );
  } catch {
    throw rederiveError("factor.region");
  }
  // A21.3 (nwac files only): the proxies file beside the table, read again (an edit changes its sha256 or the proxy)
  let proxyChoice: ProxyChoice | null = null;
  if (station.network === "nwac") {
    const proxies = loadProxies(found.path);
    if (p.factor.proxies_sha256 !== proxies.sha256)
      throw new Refused(
        "pricing file does not re-derive: factor.proxies_sha256 (the station-proxies.json beside the table differs; place the old station-proxies.json beside the old table, from git history)",
      );
    proxyChoice = {
      station_proxy: proxyFor(table, proxies, p.station.key, region.region),
      proxies_sha256: proxies.sha256,
    };
  }
  const fr = chooseFactor(tn, p.station.key, region, band, leadH, proxyChoice);
  const have = p.factor;
  const wantF = fr.factor;
  for (const k of [
    "region",
    "region_from",
    "how",
    "station_n",
    "station_band_log",
    "region_band_log",
    "same_day",
    "log_f",
    "f",
    ...(proxyChoice === null ? [] : (["station_proxy", "proxies_sha256"] as const)),
  ] as const)
    if (wantF[k] !== have[k]) throw rederiveError(`factor.${k}`);
  if (fr.residuals.from !== p.residuals.from) throw rederiveError("residuals.from");
  if (canonical(fr.residuals.values) !== canonical(p.residuals.values))
    throw rederiveError("residuals.values");

  // the line set (lines, order, labels) and line_scan, built again from the file's own numbers
  const set = buildLineSet({
    logF: p.factor.log_f,
    residuals: p.residuals.values,
    ensMembers: p.forecast.ensemble.map((e) => e.members_mm),
    detSnow: p.forecast.deterministic.map((d) => d.snow_mm),
    F,
    requestedMm: p.requested_mm,
    units,
    rule: a22 ? "a22" : "mean",
  });
  if (canonical(set.lines) !== canonical(p.lines)) throw rederiveError("lines");
  if (canonical(set.fair) !== canonical(p.fair)) throw rederiveError("fair");
  if (canonical(modelSpread(det)) !== canonical(p.model_spread))
    throw rederiveError("model_spread");
  if (canonical(set.lineScan) !== canonical(p.line_scan)) throw rederiveError("line_scan");

  // the station check, replayed over the stored station bodies
  const byUrl = new Map(p.responses.map((r) => [r.url, r]));
  const requested: string[] = [];
  const getter: Getter = (_name, url) => {
    requested.push(url);
    const r = byUrl.get(url);
    if (r === undefined) return Promise.resolve({ status: null, text: null });
    return Promise.resolve({ status: r.status, text: stationTexts.get(r.sha256) ?? null });
  };
  const input = {
    stationId: station.station_id,
    units,
    day: src.day,
    dataTz: station.data_tz ?? null,
    nowMs: Date.parse(p.run_at),
    maxHsMm: maxHs,
  };
  // A21.2: a run the request cap stopped made no request: its last block is `rate_limited`
  const limited = p.blocks.filter((b) => b.code === "rate_limited");
  const limitBlock = limited[0];
  if (limited.length > 1 || (limited.length === 1 && !needsConsent(station.network)))
    throw rederiveError("blocks");
  if (
    limitBlock !== undefined &&
    (p.blocks.at(-1) !== limitBlock ||
      !isRateLimitedText(limitBlock.text, src.tz, runAtSec, station.network))
  )
    throw rederiveError("blocks");
  let sc;
  const noRequestGetter: Getter = () => Promise.resolve({ status: null, text: null });
  const check = planOf(station.network)?.check;
  if (check === undefined) throw rederiveError("station.network");
  if (check === "snotel") sc = await snotelCheck(getter, input);
  else if (check === "nwac")
    sc = await nwacCheck(
      getter,
      { ...input, nwacId: station.station_id },
      limitBlock !== undefined,
    );
  else if (check === "jma") sc = await jmaCheck(getter, () => Promise.resolve(), input);
  else
    // a limited run (a consent network behind the request ledger) made no request: its round check reads every anchor as no data
    sc = await roundCheck(
      limitBlock !== undefined ? noRequestGetter : getter,
      () => Promise.resolve(),
      {
        ...input,
        network: roundNetwork(station.network),
        endpoint: src.endpoint,
        mscId: station.msc_id,
        arpavCodice: station.arpav_codice,
      },
    );
  if (canonical(stationCheckOut(sc)) !== canonical(p.station_check))
    throw rederiveError("station_check");
  const wantBlocks = allBlocks({ band, T, F, sc, maxHs }, set.fairBlocks);
  if (limitBlock !== undefined) wantBlocks.push(limitBlock);
  if (canonical(wantBlocks) !== canonical(p.blocks)) throw rederiveError("blocks");
  if (canonical(deriveWarnings(leadH, sc)) !== canonical(p.warnings))
    throw rederiveError("warnings");
  if ((p.blocks.length === 0 ? "open" : "do_not_open") !== p.decision)
    throw rederiveError("decision");

  // every response URL is what `price` builds for this source and window
  const place = { lat: station.lat, lon: station.lon, elevation: station.elevation_m };
  const dates = requestDates(wsSec, weSec);
  const wantUrls = [
    detUrl(place, dates.start, dates.end),
    ...ENS_MODELS.map((m) => ensUrl(place, m, dates.start, dates.end)),
    ...requested.filter((u) => byUrl.has(u)),
  ];
  if (canonical(wantUrls) !== canonical(p.responses.map((r) => r.url)))
    throw rederiveError("responses[].url");
}

const quantile = (sorted: number[], p: number): number => {
  const v = sorted[Math.max(1, Math.ceil((p / 100) * sorted.length)) - 1];
  if (v === undefined) throw new Error("internal: empty ensemble");
  return v;
};
const isoSec = (ms: number): string => `${new Date(ms).toISOString().slice(0, 19)}Z`;
const pct = (bps: number): string => `${(bps / 100).toFixed(2)}%`;

/** A20.6: the opening rule of a line from its why tags. */
export function openingRule(p: PricingFile, lineMm: number): "fair_50" | "model" | "other" {
  const why = p.lines.find((l) => l.line_mm === lineMm)?.why ?? [];
  if (why.includes("fair")) return "fair_50";
  if (why.includes("fair_up")) return "model";
  return "other";
}

/** The §11.3.2 block, derived from a validated pricing file (and its bytes) and the record's inputs. */
export function buildBlock(
  p: PricingFile,
  bytes: Uint8Array,
  fileName: string,
  inputs: RecordInputs,
  attachedAt: string,
): Obj & { at_threshold: ReturnType<typeof lineNumbers> } {
  const ensQ = p.forecast.ensemble.map((e) => {
    const s = [...e.members_mm].sort((a, b) => a - b);
    return {
      model: e.model,
      n: s.length,
      p10: quantile(s, 10),
      p50: quantile(s, 50),
      p90: quantile(s, 90),
    };
  });
  const atT = recomputeLine(p, inputs.thresholdMm);
  return {
    kind: "pow.opening-odds-attach/1",
    pricing_file: `pricing/${fileName}`,
    pricing_sha256: sha256(bytes),
    floor_mm: p.floor_mm,
    run_at: p.run_at,
    lead_h: p.lead_h,
    table_version: p.table.version,
    table_sha256: p.table.sha256,
    responses_sha256: p.responses.map((r) => r.sha256),
    station_key: p.station.key,
    region: p.factor.region,
    n_days: p.window.n_days,
    F_mm: p.forecast.F_mm,
    models_mm: Object.fromEntries(p.forecast.deterministic.map((d) => [d.model, d.snow_mm])),
    T_c: p.forecast.T_c,
    band: p.forecast.band,
    model_spread: p.model_spread,
    ensemble_quantiles_mm: ensQ,
    factor: {
      how: p.factor.how,
      station_n: p.factor.station_n,
      region: p.factor.region,
      same_day: p.factor.same_day,
      log_f: p.factor.log_f,
      f: p.factor.f,
      ...("station_proxy" in p.factor ? { station_proxy: p.factor.station_proxy } : {}),
    },
    lines: p.lines.map((l) => ({
      line_mm: l.line_mm,
      why: l.why,
      p_ens_bps: l.p_ens_bps,
      p_det_bps: l.p_det_bps,
      opening_raw_bps: l.opening_raw_bps,
      opening_bps: l.opening_bps,
      clamped: l.clamped,
    })),
    at_threshold: { line_mm: inputs.thresholdMm, ...atT },
    market_opening_p_bps: inputs.openingPBps,
    opening_rule: openingRule(p, inputs.thresholdMm),
    decision: p.decision,
    blocks: p.blocks,
    attached_at: attachedAt,
  } as Obj & { at_threshold: ReturnType<typeof lineNumbers> };
}

/** A block without its attach time, as canonical text (for the identical-block comparison). */
export function blockCore(v: unknown): string {
  if (!isObj(v)) return canonical(v);
  return canonical(Object.fromEntries(Object.entries(v).filter(([k]) => k !== "attached_at")));
}

export async function runAttach(io: ToolIo, args: AttachArgs): Promise<number> {
  const out = (l: string): void => {
    io.stdout(l);
  };
  const nowMs = io.wallNowMs?.() ?? Date.now();
  if (!existsSync(args.records) || !statSync(args.records).isDirectory())
    throw new Refused(`--records must be an existing directory: ${args.records}`);
  realDir(join(args.records, "markets"));
  realDir(join(args.records, "pricing"));

  // 1: the record
  const recordPath = join(args.records, "markets", `${args.market}.json`);
  let record: Obj | null;
  try {
    record = readRecordFile(recordPath);
  } catch (e) {
    if (e instanceof LocalRecordError) throw new Refused(`local record unreadable (${recordPath})`);
    throw e;
  }
  if (record === null) throw new Refused(`no local record for market ${args.market}`);
  const inputs = recordInputs(record);

  // 2: the pricing file, strictly
  const path = pricingPath(args.records, args.pricing);
  const bytes = readFileSync(path);
  const p = parsePricing(bytes);

  // 3: recompute every line, then derive the file again (A3, A11)
  checkLines(p);
  const found = findTable(p.table.sha256, [args.table ?? DEFAULT_TABLE]);
  if (found === null)
    throw new Refused(
      `table ${p.table.sha256} not found (after a refit pass --table <old factors.json>, from git history, with the old station-proxies.json beside it)`,
    );
  await rederive(
    p,
    basename(path),
    args.records,
    found,
    loadSourceMap(args.sources ?? DEFAULT_SOURCES),
  );

  // 4: the same source and window
  if (
    p.source_id !== inputs.sourceId ||
    p.window.start !== inputs.windowStart ||
    p.window.end !== inputs.windowEnd
  )
    throw new Refused("the pricing file is for another source or window");

  // 5: run_at <= written_at <= run_at + 24 h (whole seconds)
  const runMs = Date.parse(p.run_at);
  const writtenMs = Math.floor(inputs.writtenMs / 1000) * 1000;
  if (writtenMs < runMs)
    throw new Refused(
      "the pricing was made after the market record was written; it cannot be its opening pricing",
    );
  if (writtenMs > runMs + DAY_MS)
    throw new Refused("the pricing is more than 24 h older than the market record");

  // 6: the block
  const block = buildBlock(
    p,
    bytes,
    basename(path),
    inputs,
    isoSec(Math.floor(nowMs / 1000) * 1000),
  );
  const atT = block.at_threshold;

  // 7: an existing block
  const existing = record["pricing"];
  if (existing !== undefined) {
    if (blockCore(existing) === blockCore(block)) {
      out("already attached (identical)");
      return 0;
    }
    throw new Refused("the record already has a different pricing block");
  }

  // 8: summary, warnings, write
  const codes = p.blocks.map((b) => b.code).join(", ");
  out(
    `market ${args.market}: pricing pricing/${basename(path)} (run at ${p.run_at}, lead ${p.lead_h.toFixed(2)} h)`,
  );
  out(`decision: ${p.decision === "open" ? "OPEN" : `DO NOT OPEN: ${codes}`}`);
  out(
    `forecast F ${(p.forecast.F_mm / 10).toFixed(1)} cm, band ${p.forecast.band ?? "none"}; factor f ${p.factor.f.toFixed(4)} (${p.factor.how}, region ${p.factor.region})`,
  );
  out(
    `at the threshold ${(inputs.thresholdMm / 10).toString()} cm: ensemble ${pct(atT.p_ens_bps)} / models ${pct(atT.p_det_bps)}${atT.p_mean_bps === undefined ? "" : ` / mean ${pct(atT.p_mean_bps)}`} -> opening ${pct(atT.opening_bps)}; the market opens at ${pct(inputs.openingPBps)}`,
  );
  if (p.decision === "do_not_open")
    out(`WARNING: this market was opened against a DO NOT OPEN pricing: ${codes}`);
  const wantBps = block["opening_rule"] === "fair_50" ? 5000 : atT.opening_bps;
  if (Math.abs(wantBps - inputs.openingPBps) > 100)
    out(
      `WARNING: the pricing's opening at the threshold (${pct(wantBps)}) differs from the market's opening price (${pct(inputs.openingPBps)}) by more than 1 percentage point`,
    );
  if (args.dryRun) {
    out("dry run: the record was not changed");
    return 0;
  }
  writeJsonAtomic(recordPath, { ...record, pricing: block });
  out(`attached to ${recordPath}`);
  return 0;
}
