// `price` (docs/pricing.md §11.2-§11.8): fetch the four models and their ensembles for one station and
// window, run the station gap check, choose the reality factor, price the lines, decide OPEN or DO NOT
// OPEN, and write one pricing file. Public web data in, files out. No keys, no chain, no settlement.
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { windowDays } from "../../src/days.ts";
import { loadSources, needsConsent } from "../../src/sources.ts";
import {
  ensureDir,
  localToInstant,
  realDirOrAbsent,
  lockPathFor,
  writeFileAtomic,
  writeJsonExclusive,
} from "./files.ts";
import { Failed, Refused, type PriceArgs, type ToolIo } from "./args.ts";
import {
  DEFAULT_SOURCES,
  DEFAULT_TABLE,
  buildLineSet,
  modelSpread,
  allBlocks,
  deriveWarnings,
  pinTable,
  pricingName,
  rateLimitedText,
  readTableBytes,
  sign2,
  stationCheckOut,
  bandOf,
} from "./derive.ts";
import { chooseFactor, resolveRegion, tableFor, type ProxyChoice } from "./factor.ts";
import { checkGate, defaultLedgerPath, sendWithLedger } from "./nwac-ledger.ts";
import { planOf } from "./networks.ts";
import { loadProxies, proxyFor } from "./proxies.ts";
import { decodeForecastBody, decodeStationBody } from "./util.ts";
import { must, r1, r2 } from "./maths.ts";
import {
  ENS_MODELS,
  detUrl,
  ensUrl,
  failureReason,
  parseDeterministic,
  parseEnsemble,
  requestDates,
  windowHours,
} from "./openmeteo.ts";
import { own, type Factors, type PricingFile } from "./schema.ts";
import {
  jmaCheck,
  nwacCheck,
  roundCheck,
  roundNetwork,
  snotelCheck,
  type Getter,
  type StationCheck,
} from "./station.ts";

export const USER_AGENT = "pow-markets-opening-odds/1 (non-commercial)";
const MAX_BODY = 8 * 1024 * 1024;
const TIMEOUT_MS = 30_000;
type SourceEntry = ReturnType<typeof loadSources> extends Map<number, infer E> ? E : never;

const sha256 = (b: Uint8Array): string => createHash("sha256").update(b).digest("hex");
const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

// ---------------------------------------------------------------- network

type Fetched = { ok: true; status: number; body: Uint8Array } | { ok: false; error: string };

/** One GET: no redirects, 30 s timeout, at most 8 MiB, the honest User-Agent. Never throws. */
export async function fetchOne(io: ToolIo, url: string): Promise<Fetched> {
  const f = io.fetch ?? globalThis.fetch;
  try {
    const res = await f(url, {
      method: "GET",
      redirect: "error",
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: { "User-Agent": USER_AGENT },
    });
    const declared = Number(res.headers.get("content-length") ?? "0");
    if (Number.isFinite(declared) && declared > MAX_BODY)
      return { ok: false, error: "the response is larger than 8 MiB" };
    const chunks: Uint8Array[] = [];
    let total = 0;
    if (res.body !== null) {
      const reader = res.body.getReader();
      for (;;) {
        const chunk = (await reader.read()) as { done: boolean; value?: Uint8Array };
        if (chunk.done || chunk.value === undefined) break;
        const value = chunk.value;
        total += value.length;
        if (total > MAX_BODY) {
          await reader.cancel();
          return { ok: false, error: "the response is larger than 8 MiB" };
        }
        chunks.push(value);
      }
    }
    return { ok: true, status: res.status, body: Buffer.concat(chunks) };
  } catch (e) {
    return { ok: false, error: errText(e) };
  }
}

const realSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

// ---------------------------------------------------------------- helpers

const isoSec = (sec: number): string => `${new Date(sec * 1000).toISOString().slice(0, 19)}Z`;
const pct = (bps: number): string => `${(bps / 100).toFixed(2)}%`;

/** A file path that must not be a symlink if it exists. */
function notSymlink(path: string): void {
  let st;
  try {
    st = lstatSync(path);
  } catch {
    return;
  }
  if (st.isSymbolicLink()) throw new Refused(`${path} is a symlink`);
}

/**
 * §11.14 A2: the table must be byte-equal to fit(history.json) with the history beside it.
 * Returns the validated table.
 */
export function loadPinnedTable(path: string): { bytes: Buffer; table: Factors } {
  const bytes = readTableBytes(path);
  return { bytes, table: pinTable(path, bytes) };
}

interface Recorded {
  name: string;
  url: string;
  status: number;
  bytes: number;
  sha256: string;
  body: Uint8Array;
}

// ---------------------------------------------------------------- the command

export async function runPrice(io: ToolIo, args: PriceArgs): Promise<number> {
  const out = (l: string): void => {
    io.stdout(l);
  };
  const nowMs = io.wallNowMs?.() ?? Date.now();
  const runAtSec = Math.floor(nowMs / 1000);

  if (!existsSync(args.records) || !statSync(args.records).isDirectory())
    throw new Refused(`--records must be an existing directory: ${args.records}`);

  // sources and the source
  const sourcesPath = args.sources ?? DEFAULT_SOURCES;
  let sources: ReturnType<typeof loadSources>;
  try {
    sources = loadSources(sourcesPath, lockPathFor(sourcesPath));
  } catch (e) {
    throw new Refused(errText(e));
  }
  const id = args.source;
  const src: SourceEntry | undefined = sources.get(id);
  if (src === undefined) throw new Refused(`source ${id.toString()} does not exist`);
  // A21.2: the oracle's runtime guard, as soon as the source is resolved (before the retired check)
  if (needsConsent(src.station?.network) && src.consent === undefined)
    throw new Refused(`${src.station?.network} source ${id.toString()} has no recorded consent`);
  if (src.status === "retired") throw new Refused(`source ${id.toString()} is retired`);
  if (src.metric !== "DEPTH_GAIN") throw new Refused(`source ${id.toString()} is not DEPTH_GAIN`);
  const station = src.station;
  if (station === undefined) throw new Refused(`source ${id.toString()} has no station`);
  const plan = planOf(station.network);
  if (plan === undefined)
    throw new Refused(
      `source ${id.toString()}: station network ${station.network} is not supported`,
    );
  // a network with several hosts (lwd-smet): the host of the entry's own endpoint, which must be one of them
  let stationHost = plan.host;
  if (plan.hosts !== undefined) {
    const endpointHost = hostOfUrl(src.endpoint);
    if (endpointHost === null || !plan.hosts.includes(endpointHost))
      throw new Refused(
        `the endpoint host of source ${id.toString()} is not one of ${plan.hosts.join(", ")}`,
      );
    stationHost = endpointHost;
  }
  if (!src.allowed_hosts.includes(stationHost))
    throw new Refused(`host ${stationHost} is not in allowed_hosts of source ${id.toString()}`);
  const units = src.units === "in" || src.units === "cm" ? src.units : null;
  const supported = units !== null && plan.units.includes(units);
  if (units === null || !supported)
    throw new Refused(
      `source ${id.toString()}: network/units not supported (${station.network}, ${src.units})`,
    );
  const maxHs = src.max_hs_mm;
  if (maxHs === undefined) throw new Refused(`source ${id.toString()} has no max_hs_mm`);

  // window (P1)
  const instant = (text: string): bigint => {
    try {
      return localToInstant(text, src.tz);
    } catch (e) {
      throw new Refused(errText(e));
    }
  };
  const ws = instant(args.windowStart);
  const we = instant(args.windowEnd);
  const days = windowDays(src.day, ws, we);
  if (days === null) throw new Refused("the window is not on the source's day boundary");
  const nDays = days.length;
  if (nDays < 1 || nDays > 4) throw new Refused(`no table for ${nDays.toString()}-day windows`);
  if (ws % 3600n !== 0n || we % 3600n !== 0n)
    throw new Refused("the window is not on whole UTC hours");
  if (Number(ws) * 1000 <= nowMs) throw new Refused("the window has started");
  const wsSec = Number(ws);
  const weSec = Number(we);

  // the table, pinned to the history beside it (A2)
  const tablePath = args.table ?? DEFAULT_TABLE;
  const { bytes: tableBytes, table } = loadPinnedTable(tablePath);
  const tn = tableFor(table, nDays);
  const stationKey = `${station.network}:${station.station_id}`;
  const region = resolveRegion(table, tn, nDays, stationKey, args.region);
  // A21.3 (nwac only): the station proxies beside the table; other networks never read the file
  let proxyChoice: ProxyChoice | null = null;
  if (station.network === "nwac") {
    const proxies = loadProxies(tablePath);
    proxyChoice = {
      station_proxy: proxyFor(table, proxies, stationKey, region.region),
      proxies_sha256: proxies.sha256,
    };
  }
  const stationProxy = proxyChoice?.station_proxy ?? null;

  // the output name (never overwrite)
  const pricingDir = join(args.records, "pricing");
  const name = pricingName(id, wsSec, weSec, runAtSec);
  const pricingPath = join(pricingDir, name);
  const rawDir = join(pricingDir, "raw");
  if (!args.dryRun) {
    realDirOrAbsent(pricingDir);
    realDirOrAbsent(rawDir);
    if (existsSync(pricingPath)) throw new Refused(`pricing file ${name} already exists`);
  }

  // A21.2: the NWAC request cap, checked now to block early (a refusal costs no request); checked again,
  // under the lock, at send time
  const nwacRun = needsConsent(station.network)
    ? (() => {
        const ledger = io.nwacLedgerPath ?? defaultLedgerPath();
        return { ledger, early: checkGate(ledger, stationKey, src.tz, nowMs) };
      })()
    : null;

  // forecasts
  const hours = windowHours(wsSec, weSec);
  const place = { lat: station.lat, lon: station.lon, elevation: station.elevation_m };
  const dates = requestDates(wsSec, weSec);
  const responses: Recorded[] = [];
  const record = (rname: string, url: string, r: { status: number; body: Uint8Array }): string => {
    responses.push({
      name: rname,
      url,
      status: r.status,
      bytes: r.body.length,
      sha256: sha256(r.body),
      body: r.body,
    });
    return decodeForecastBody(r.body);
  };
  const forecast = async (rname: string, url: string): Promise<string> => {
    const r = await fetchOne(io, url);
    if (!r.ok) throw new Failed(`${rname} request failed: ${r.error}`);
    const text = record(rname, url, r);
    if (r.status !== 200) {
      const why = failureReason(text);
      throw new Failed(
        `${rname} request failed: status ${r.status.toString()}${why === null ? "" : ` (Open-Meteo error: ${why})`}`,
      );
    }
    return text;
  };
  const detText = await forecast("deterministic", detUrl(place, dates.start, dates.end));
  const det = parseDeterministic(detText, hours, station.elevation_m);
  const ens = [];
  for (const m of ENS_MODELS) {
    const text = await forecast(`ensemble:${m}`, ensUrl(place, m, dates.start, dates.end));
    ens.push(parseEnsemble(text, m, hours, station.elevation_m));
  }

  // F, T, band (P1, P2)
  const F = r1(det.reduce((a, d) => a + d.snow_mm, 0) / 4);
  const tw = det.map((d) => d.t_wet_c).filter((t): t is number => t !== null);
  const T = tw.length === 0 ? null : r2(tw.reduce((a, b) => a + b, 0) / tw.length);
  const band = bandOf(T);

  // factor (P3) and lines (P4, P5)
  const leadH = r2((wsSec - runAtSec) / 3600);
  const fr = chooseFactor(tn, stationKey, region, band, leadH, proxyChoice);
  const logF = fr.factor.log_f;
  const res = fr.residuals.values;
  const requestedMm = [...new Set(args.lineCms.map((c) => 10 * c))];
  const { lines, lineScan, fair, fairBlocks, labelOf } = buildLineSet({
    logF,
    residuals: res,
    ensMembers: ens.map((e) => e.members_mm),
    detSnow: det.map((d) => d.snow_mm),
    F,
    requestedMm,
    units,
  });

  const spread = modelSpread(det);

  // station gap check (P6)
  const getter: Getter = async (gname, url) => {
    const r = await fetchOne(io, url);
    if (!r.ok) return { status: null, text: null };
    record(gname, url, r);
    // A27 review 3: the settlement engine's decoding (shared with re-derivation); invalid UTF-8 = no text
    return { status: r.status, text: decodeStationBody(r.body, plan.gz === true) };
  };
  const checkInput = {
    stationId: station.station_id,
    units,
    day: src.day,
    dataTz: station.data_tz ?? null,
    nowMs,
    maxHsMm: maxHs,
  };
  const sleep = io.sleep ?? realSleep;
  // a limited run makes no station request: every anchor of its round check reads as no data
  const noRequestGetter: Getter = () => Promise.resolve({ status: null, text: null });
  let sc: StationCheck;
  let rateLimited: string | null = null;
  if (nwacRun !== null) {
    const nwacIn = { ...checkInput, nwacId: station.station_id };
    const stop: { nextSec: number | null } = {
      nextSec: nwacRun.early.limited ? nwacRun.early.nextSec : null,
    };
    const sendGetter: Getter = async (gname, url) => {
      const r = await sendWithLedger(
        nwacRun.ledger,
        stationKey,
        src.tz,
        () => io.wallNowMs?.() ?? Date.now(),
        sleep,
        () => getter(gname, url),
      );
      if (r.sent) return r.value;
      stop.nextSec = r.nextSec; // the send-time re-check failed: no request was made
      return { status: null, text: null };
    };
    // nwac: its own check (A21.2); lwd-bayern (docs/oracle.md §20.24): the generic round check behind the same ledger
    const check = (g: Getter, skipped: boolean): Promise<StationCheck> =>
      station.network === "nwac"
        ? nwacCheck(g, nwacIn, skipped)
        : roundCheck(g, sleep, {
            ...checkInput,
            network: roundNetwork(station.network),
            endpoint: src.endpoint,
            mscId: station.msc_id,
            arpavCodice: station.arpav_codice,
          });
    const sent = stop.nextSec === null ? await check(sendGetter, false) : null;
    if (sent !== null && stop.nextSec === null) sc = sent;
    else {
      // limited at run start, or the send-time re-check failed: no request was made
      if (stop.nextSec === null) throw new Error("internal: no next allowed time");
      rateLimited = rateLimitedText(stop.nextSec, src.tz, station.network);
      sc = await check(station.network === "nwac" ? getter : noRequestGetter, true);
    }
  } else if (plan.check === "snotel") sc = await snotelCheck(getter, checkInput);
  else if (plan.check === "jma") sc = await jmaCheck(getter, sleep, checkInput);
  else
    sc = await roundCheck(getter, sleep, {
      ...checkInput,
      network: roundNetwork(station.network),
      endpoint: src.endpoint,
      mscId: station.msc_id,
      arpavCodice: station.arpav_codice,
    });

  // blocks (§11.4.8)
  const blocks = allBlocks({ band, T, F, sc, maxHs }, fairBlocks);
  if (rateLimited !== null) blocks.push({ code: "rate_limited", text: rateLimited });
  const warnings = deriveWarnings(leadH, sc);
  const decision = blocks.length === 0 ? ("open" as const) : ("do_not_open" as const);

  const file: PricingFile = {
    kind: "pow.opening-odds/1",
    run_at: isoSec(runAtSec),
    source_id: id,
    floor_mm: src.depth_floor_mm ?? 20,
    station: {
      key: stationKey,
      name: station.name,
      network: station.network,
      lat: station.lat,
      lon: station.lon,
      elevation_m: station.elevation_m,
    },
    tz: src.tz,
    window: {
      start_local: args.windowStart,
      end_local: args.windowEnd,
      start: ws.toString(),
      end: we.toString(),
      n_days: nDays,
    },
    lead_h: leadH,
    table: {
      version: table.version,
      sha256: sha256(tableBytes),
      n_days_table: nDays.toString(),
      history_sha256: table.history_sha256,
    },
    forecast: { deterministic: det, F_mm: F, T_c: T, band, ensemble: ens },
    factor: fr.factor,
    residuals: fr.residuals,
    lines,
    fair,
    model_spread: spread,
    line_scan: lineScan,
    requested_mm: requestedMm,
    station_check: stationCheckOut(sc),
    blocks,
    warnings,
    decision,
    responses: responses.map((r) => ({
      name: r.name,
      url: r.url,
      status: r.status,
      bytes: r.bytes,
      sha256: r.sha256,
    })),
  };

  // output
  out(decision === "open" ? "OPEN" : `DO NOT OPEN: ${blocks.map((b) => b.code).join(", ")}`);
  out(`station: ${station.name} (${stationKey}), source ${id.toString()}`);
  out(
    `window: ${args.windowStart} to ${args.windowEnd} ${src.tz}; UTC ${isoSec(wsSec)} to ${isoSec(weSec)}`,
  );
  out(`days: ${nDays.toString()}`);
  out(`lead: ${leadH.toFixed(2)} h (run at ${file.run_at})`);
  for (const d of det)
    out(
      `${d.model}: ${(d.snow_mm / 10).toFixed(1)} cm, T ${d.t_wet_c === null ? "none (no precipitation)" : `${sign2(d.t_wet_c)} C`}`,
    );
  out(
    `forecast F ${(F / 10).toFixed(1)} cm, T ${T === null ? "none" : `${sign2(T)} C`}, band ${band ?? "none"}`,
  );
  out(
    `models range: ${spread.min.model} ${spread.min.cm.toFixed(1)} cm to ${spread.max.model} ${spread.max.cm.toFixed(1)} cm (x${spread.ratio.toFixed(2)})`,
  );
  out(
    `factor f ${fr.factor.f.toFixed(4)} (${fr.factor.how}, station n ${fr.factor.station_n.toString()}, region ${fr.factor.region}, table v${table.version.toString()}${fr.factor.same_day ? ", same-day uplift" : ""}${stationProxy === null ? "" : `, proxy ${stationProxy}`})`,
  );
  for (const l of lines)
    out(
      `${(l.line_mm / 10).toString()} cm: ensemble ${pct(l.p_ens_bps)} / models ${pct(l.p_det_bps)} / mean ${pct(must(l.p_mean_bps, "p_mean_bps"))} → opening ${pct(l.opening_bps)}${l.clamped ? ` (clamped from ${pct(l.opening_raw_bps)})` : ""}`,
    );
  for (const s of lineScan) {
    const band2535 =
      s.band_25_35_mm.length === 0 ? "none" : s.band_25_35_mm.map((x) => x.toString()).join(" ");
    out(
      `${s.set} ${s.model}: 50% line ${s.nearest_50_mm.toString()} mm; 25-35% lines (mm): ${band2535}`,
    );
  }
  const fairText = `Fair line: ${fair.label} (${fair.line_mm.toString()} mm): model ${(fair.p_raw_bps / 100).toFixed(2)}%`;
  const ups = lines.filter((x) => x.why.includes("fair_up"));
  if (decision === "do_not_open") out(`${fairText} (not opened: blocked)`);
  else {
    out(`${fairText} -> open at 50%`);
    out(
      `create-market inputs for the fair line: --threshold-mm ${fair.line_mm.toString()} --opening-p-bps 5000`,
    );
    if (ups.length > 0) out("Bigger dump lines:");
    for (const l of ups) {
      const label = labelOf(l.line_mm);
      const model = `${label}: model ${(must(l.p_mean_bps, "p_mean_bps") / 100).toFixed(2)}%`;
      if (l.clamped) out(`${model} (not openable: outside 30-70%)`);
      else {
        out(`${model} -> opening ${pct(l.opening_bps)}`);
        out(
          `create-market inputs for ${label}: --threshold-mm ${l.line_mm.toString()} --opening-p-bps ${l.opening_bps.toString()}`,
        );
      }
    }
  }
  for (const a of sc.anchors)
    out(
      a.mm === null
        ? `anchor ${a.local}: no depth (${a.why ?? "?"}, ${a.n_valid.toString()} readings)`
        : `anchor ${a.local}: ${a.mm.toString()} mm (${a.n_valid.toString()} readings)`,
    );
  if (sc.held_back_to !== null) out(`station site does not hold ${sc.held_back_to} or older`);
  for (const b of blocks) out(b.text);
  for (const w of warnings) out(w);
  const stationRow = own(tn.stations, stationKey);
  const hint = stationRow?.bands;
  out(
    `manual check: confirm last winter's station anchor success was at least 90% (station windows per band in the table: ${
      hint === undefined
        ? "none"
        : (["cold", "mild", "warm"] as const)
            .map((b) => `${b} ${(hint[b]?.n ?? 0).toString()}`)
            .join(", ")
    })`,
  );

  if (args.dryRun) {
    out(`pricing file (dry run, not written): ${pricingPath}`);
    return decision === "open" ? 0 : 3;
  }

  // writes: nothing is written until every target is known to be safe (A6)
  const shas = [...new Set(responses.map((r) => r.sha256))];
  realDirOrAbsent(pricingDir);
  realDirOrAbsent(rawDir);
  for (const s of shas) {
    const path = join(rawDir, s);
    notSymlink(path);
    if (existsSync(path) && sha256(readFileSync(path)) !== s)
      throw new Refused(`raw body ${path} does not hash to its name`);
  }
  if (existsSync(pricingPath)) throw new Refused(`pricing file ${name} already exists`);
  ensureDir(rawDir);
  realDirOrAbsent(pricingDir);
  realDirOrAbsent(rawDir);
  for (const s of shas) {
    const path = join(rawDir, s);
    if (existsSync(path)) continue;
    const r = must(
      responses.find((x) => x.sha256 === s),
      "response body",
    );
    writeFileAtomic(path, r.body);
  }
  try {
    writeJsonExclusive(pricingPath, file);
  } catch (e) {
    if (e instanceof Error && "code" in e && e.code === "EEXIST")
      throw new Refused(`pricing file ${name} already exists`);
    throw e;
  }
  out(`pricing file: ${pricingPath}`);
  return decision === "open" ? 0 : 3;
}

/** The host of a URL, or null when it is not one (the endpoint was loaded by the oracle loader, so this is defensive). */
function hostOfUrl(u: string): string | null {
  try {
    return new URL(u).host;
  } catch {
    return null;
  }
}
