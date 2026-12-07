// The station gap check (docs/pricing.md §11.4.7, rule P6): the anchor rule (the settlement rule from
// oracle/src/depth.ts through a thin adapter, §11.14 A12), the SNOTEL and JMA readers (parity-tested
// against oracle/src/depth-readers.ts), the station URLs, the morning walk, and the generic round check (A27).
// Integers only: depths are whole mm; decimals are converted with exact arithmetic.
import { Refused } from "./args.ts";
import { JMA_HOST, NWAC_HOST, SNOTEL_HOST, planOf } from "./networks.ts";
import { instantToLocal, localToInstant } from "./files.ts";
import { anchorValue as depthAnchor, type DepthReading } from "../../src/depth.ts";
import {
  avalancheCanadaDepth,
  lwdBayernDepth,
  arpavDepth,
  lwdSmetDepth,
  lwdSmetServiceOfUrl,
  bcAswsDepth,
  nwacDepth,
  slfImisDepth,
  suedtirolDepth,
  swobBcTranDepth,
  swobDepth,
  tawesDepth,
} from "../../src/depth-readers.ts";
import {
  avalancheCanadaIso,
  suedtirolRoundUrl,
  swobHourId,
  swobRoundUrls,
  tawesRoundUrl,
} from "../../src/depth-snapshots.ts";
import {
  avalancheCanadaEndpointFor,
  lwdBayernEndpointFor,
  nwacEndpointFor,
} from "../../src/sources.ts";
import { floorScaled } from "./maths.ts";
import type { AnchorRow } from "./schema.ts";

export interface Reading {
  /** unix milliseconds (UTC) */
  at: number;
  /** whole mm; null = present but missing or invalid */
  mm: number | null;
}
export type AnchorResult =
  { mm: number; n_valid: number } | { why: "few" | "spread"; n_valid: number };

const MIN_MS = 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

/**
 * §11.4.7 anchor rule: the settlement code's own rule (oracle/src/depth.ts), on this tool's reading
 * shape. Readings with no value (or no whole-mm value) are left out.
 */
export const anchorValue = (
  readings: readonly Reading[],
  aMs: number,
  maxHsMm: number,
): AnchorResult => {
  const rs: DepthReading[] = [];
  for (const r of readings)
    if (r.mm !== null && Number.isSafeInteger(r.mm)) rs.push({ at_ms: r.at, mm: r.mm });
  const v = depthAnchor(rs, aMs, maxHsMm);
  return "none" in v
    ? { why: v.none, n_valid: v.used.length }
    : { mm: v.mm, n_valid: v.used.length };
};

// ---------------------------------------------------------------- readers

const SNOTEL_ROW = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}),(.*)$/;
const SNOTEL_VALUE = /^-?\d{1,5}(\.\d{1,3})?$/;

/**
 * NRCS Report Generator hourly CSV. Times are local standard time (no DST): at = local − offset.
 * Values are converted with exact decimal arithmetic, floored once: in -> ×25.4, cm -> ×10.
 * The whole body is rejected (throws) on any format violation.
 */
export function snotelHourlyCsv(
  text: string,
  units: "in" | "cm",
  standardOffsetMin: number,
): Reading[] {
  let header = false;
  let prev = Number.NEGATIVE_INFINITY;
  const out: Reading[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (line.startsWith("#") || line === "") continue;
    if (!header) {
      const cols = line.split(",");
      const second = cols[1];
      // A8: the depth column is `SNWD` or `Snow Depth (<u>)` with <u> the source's own unit
      if (cols.length !== 2 || (second !== "SNWD" && second !== `Snow Depth (${units})`))
        throw new Error("station body has an unexpected header");
      header = true;
      continue;
    }
    const m = SNOTEL_ROW.exec(line);
    if (m === null) throw new Error("snotel csv: a row is not YYYY-MM-DD HH:MM,<value>");
    const [y, mo, d, h, mi] = [m[1], m[2], m[3], m[4], m[5]].map(Number) as [
      number,
      number,
      number,
      number,
      number,
    ];
    const local = Date.UTC(y, mo - 1, d, h, mi);
    const back = new Date(local);
    if (
      back.getUTCFullYear() !== y ||
      back.getUTCMonth() !== mo - 1 ||
      back.getUTCDate() !== d ||
      h > 23 ||
      mi !== 0
    )
      throw new Error("snotel csv: a time is not a real whole hour");
    const at = local - standardOffsetMin * MIN_MS;
    if (at <= prev) throw new Error("snotel csv: times are not strictly ascending");
    prev = at;
    const value = m[6] ?? "";
    if (value === "") {
      out.push({ at, mm: null });
      continue;
    }
    if (!SNOTEL_VALUE.test(value)) throw new Error("snotel csv: a value is not a number");
    out.push({
      at,
      mm: units === "in" ? floorScaled(value, 254n, 10n) : floorScaled(value, 10n, 1n),
    });
  }
  if (!header) throw new Error("snotel csv: no header");
  return out;
}

const JMA_KEY = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/;
const JST_MS = 9 * HOUR_MS;

/** JMA AMeDAS point block: keys YYYYMMDDHHmmss (JST); only :00:00 keys are used. Rejects the body on any violation. */
export function jmaAmedasPoint(json: unknown): Reading[] {
  if (typeof json !== "object" || json === null || Array.isArray(json))
    throw new Error("jma block: not an object");
  const out: Reading[] = [];
  for (const [key, entry] of Object.entries(json)) {
    const m = JMA_KEY.exec(key);
    if (m === null) throw new Error("jma block: a key is not YYYYMMDDHHmmss");
    const [y, mo, d, h, mi, s] = m.slice(1).map(Number) as [
      number,
      number,
      number,
      number,
      number,
      number,
    ];
    const t = Date.UTC(y, mo - 1, d, h, mi, s);
    const back = new Date(t);
    if (
      back.getUTCFullYear() !== y ||
      back.getUTCMonth() !== mo - 1 ||
      back.getUTCDate() !== d ||
      h > 23 ||
      mi > 59 ||
      s > 59
    )
      throw new Error("jma block: a key is not a real time");
    if (mi !== 0 || s !== 0) continue;
    if (typeof entry !== "object" || entry === null || Array.isArray(entry))
      throw new Error("jma block: an entry is not an object");
    const at = t - JST_MS;
    const snow = (entry as Record<string, unknown>)["snow"];
    if (snow === undefined) {
      out.push({ at, mm: null });
      continue;
    }
    if (!Array.isArray(snow) || snow.length !== 2)
      throw new Error("jma block: snow is not [cm, flag]");
    const [cm, flag] = snow as [unknown, unknown];
    if (typeof flag !== "number" || (cm !== null && typeof cm !== "number"))
      throw new Error("jma block: snow is not [cm, flag]");
    if (flag !== 0 || cm === null || !Number.isFinite(cm)) {
      out.push({ at, mm: null });
      continue;
    }
    const text = String(cm);
    if (/e/i.test(text)) throw new Error("jma block: snow depth in exponent notation");
    out.push({ at, mm: floorScaled(text, 10n, 1n) });
  }
  return out.sort((a, b) => a.at - b.at);
}

// ---------------------------------------------------------------- time zones and anchors

/**
 * The UTC offset in minutes of a SNOTEL data time zone `Etc/GMT+n` (UTC-n) or `Etc/GMT-n` (UTC+n)
 * (A14): the zone the station's CSV times are in. Anything else is refused (throws).
 */
export function dataTzOffsetMin(dataTz: string): number {
  const m = /^Etc\/GMT([+-])(\d{1,2})$/.exec(dataTz);
  const n = Number(m?.[2]);
  if (m === null || n > 14) throw new Error(`data_tz ${dataTz} is not Etc/GMT+n or Etc/GMT-n`);
  return (m[1] === "+" ? -n : n) * 60;
}

export interface Anchor {
  /** instant, unix ms */
  ms: number;
  /** local wall time `YYYY-MM-DD HH:MM` */
  local: string;
  /** local calendar date `YYYY-MM-DD` */
  date: string;
}

/** The day boundaries a of the source with now − 14 d <= a and a + 180 min <= now, newest first. */
export function eligibleAnchors(day: { tz: string; ends_at: string }, nowMs: number): Anchor[] {
  const out = new Map<number, Anchor>();
  for (let k = 0; k <= 17; k++) {
    const date = new Date(nowMs + DAY_MS - k * DAY_MS).toISOString().slice(0, 10);
    let sec: bigint;
    try {
      sec = localToInstant(`${date} ${day.ends_at}`, day.tz);
    } catch {
      continue; // a gap or a fold: no such boundary on that date
    }
    const ms = Number(sec) * 1000;
    if (nowMs - 14 * DAY_MS <= ms && ms + 180 * MIN_MS <= nowMs)
      out.set(ms, { ms, local: instantToLocal(sec, day.tz), date });
  }
  return [...out.values()].sort((a, b) => b.ms - a.ms);
}

// ---------------------------------------------------------------- requests and the walk

export { SNOTEL_HOST, JMA_HOST };

/** The last 340 hours (14 days + the ± 2 h of the oldest anchor). */
export function snotelUrl(stationId: string): string {
  const id = encodeURIComponent(stationId).replace(/%3A/g, ":");
  return (
    `https://${SNOTEL_HOST}/reportGenerator/view_csv/customSingleStationReport/hourly/` +
    `start_of_period/${id}%7Cid=%22%22%7Cname/-340,0/SNWD::value`
  );
}

export function jmaUrl(stationId: string, date: string, hh: string): string {
  return `https://${JMA_HOST}/bosai/amedas/data/point/${encodeURIComponent(stationId)}/${date}_${hh}.json`;
}

/** One station request; status null = no usable response (network, timeout, size). */
export interface StationGet {
  status: number | null;
  text: string | null;
}
export type Getter = (name: string, url: string) => Promise<StationGet>;

export interface StationCheck {
  anchors: AnchorRow[];
  held_back_to: string | null;
  latest_mm: number | null;
  max_hs_mm: number;
  /** why a request or body failed (first failure), for the block text; not stored in the file */
  note: string | null;
}

/** The reason a station response is unusable, or null when it is a good 200. */
function failureNote(res: StationGet): string | null {
  if (res.status === null) return "station request failed";
  if (res.status !== 200 || res.text === null)
    return `station request returned status ${res.status.toString()}`;
  return null;
}
const readerNote = (e: unknown): string =>
  (e instanceof Error ? e.message : "station body rejected").replace(/[^ -~]/g, "?").slice(0, 120);

const noData = (a: Anchor): AnchorRow => ({
  local: a.local,
  at: String(a.ms / 1000),
  mm: null,
  n_valid: 0,
  why: "no_data",
});
function rowOf(a: Anchor, readings: readonly Reading[], maxHs: number): AnchorRow {
  const v = anchorValue(readings, a.ms, maxHs);
  const base = { local: a.local, at: String(a.ms / 1000) };
  return "mm" in v
    ? { ...base, mm: v.mm, n_valid: v.n_valid, why: null }
    : { ...base, mm: null, n_valid: v.n_valid, why: v.why };
}
const finish = (
  anchors: AnchorRow[],
  held: string | null,
  maxHs: number,
  note: string | null,
): StationCheck => ({
  anchors,
  held_back_to: held,
  latest_mm: anchors.find((x) => x.mm !== null)?.mm ?? null,
  max_hs_mm: maxHs,
  note,
});

export interface CheckInput {
  stationId: string;
  units: "in" | "cm";
  day: { tz: string; ends_at: string };
  /** the SNOTEL CSV time zone, `Etc/GMT±n` (station.data_tz); not used for JMA */
  dataTz: string | null;
  nowMs: number;
  maxHsMm: number;
}

/** SNOTEL: one request covers every anchor; any failure makes every anchor no_data. */
export async function snotelCheck(get: Getter, c: CheckInput): Promise<StationCheck> {
  const anchors = eligibleAnchors(c.day, c.nowMs);
  const res = await get("station", snotelUrl(c.stationId));
  let readings: Reading[] | null = null;
  let note = failureNote(res);
  if (note === null && res.text !== null) {
    try {
      if (c.dataTz === null) throw new Error("station has no data_tz");
      readings = snotelHourlyCsv(res.text, c.units, dataTzOffsetMin(c.dataTz));
    } catch (e) {
      note = readerNote(e);
    }
  }
  const rs = readings;
  return finish(
    anchors.map((a) => (rs === null ? noData(a) : rowOf(a, rs, c.maxHsMm))),
    null,
    c.maxHsMm,
    note,
  );
}

/** The 3-hour block starts (JST ms) overlapping a ± 120 min, newest first. */
function jmaBlocks(aMs: number): number[] {
  const block = 3 * HOUR_MS;
  const lo = Math.floor((aMs - 120 * MIN_MS + JST_MS) / block) * block;
  const hi = Math.floor((aMs + 120 * MIN_MS + JST_MS) / block) * block;
  const out: number[] = [];
  for (let b = hi; b >= lo; b -= block) out.push(b);
  return out;
}

/** JMA: back morning by morning (at most 8), 09 then 06 blocks, ≥ 1 s apart; the first 404 stops. */
export async function jmaCheck(
  get: Getter,
  sleep: (ms: number) => Promise<void>,
  c: CheckInput,
): Promise<StationCheck> {
  const anchors: AnchorRow[] = [];
  let held: string | null = null;
  let first = true;
  let note: string | null = null;
  walk: for (const a of eligibleAnchors(c.day, c.nowMs).slice(0, 8)) {
    const readings: Reading[] = [];
    let failed = false;
    for (const b of jmaBlocks(a.ms)) {
      const iso = new Date(b).toISOString();
      const date = iso.slice(0, 10).replace(/-/g, "");
      const hh = iso.slice(11, 13);
      if (!first) await sleep(1100);
      first = false;
      const res = await get(`jma:${date}_${hh}`, jmaUrl(c.stationId, date, hh));
      if (res.status === 404) {
        held = a.date;
        break walk;
      }
      if (res.status !== 200 || res.text === null) {
        failed = true;
        note ??= failureNote(res);
        continue;
      }
      try {
        readings.push(...jmaAmedasPoint(JSON.parse(res.text) as unknown));
      } catch (e) {
        failed = true;
        note ??= readerNote(e);
      }
    }
    anchors.push(failed ? noData(a) : rowOf(a, readings, c.maxHsMm));
  }
  return finish(anchors, held, c.maxHsMm, note);
}

// ---------------------------------------------------------------- NWAC (A21)

export { NWAC_HOST };

const ISO_COLON = /:/g;
const hourFloor = (ms: number): number => Math.floor(ms / HOUR_MS) * HOUR_MS;

/**
 * A21.2: the one request's window, whole-hour UTC instants: FROM = the earliest eligible anchor - 120 min,
 * TO = the run time. Both are floored to the hour (NWAC publishes whole hours).
 */
export function nwacWindow(
  day: { tz: string; ends_at: string },
  nowMs: number,
): { fromMs: number; toMs: number } {
  const oldest = eligibleAnchors(day, nowMs).at(-1);
  if (oldest === undefined) throw new Refused("no eligible anchor: nothing to request");
  const fromMs = hourFloor(oldest.ms - 120 * MIN_MS);
  return { fromMs, toMs: hourFloor(nowMs) };
}

/** The oracle's own endpoint of the entry (`nwacEndpointFor`, §20.18) with FROM_ISO and TO_ISO filled in. */
export function nwacUrl(nwacId: string, fromMs: number, toMs: number): string {
  const iso = (ms: number): string => new Date(ms).toISOString().replace(ISO_COLON, "%3A");
  return nwacEndpointFor(Number(nwacId))
    .replace("FROM_ISO", () => iso(fromMs))
    .replace("TO_ISO", () => iso(toMs));
}

/**
 * NWAC telemetry (A21.2): one request covers every anchor, parsed with the oracle's `nwacDepth` (whole
 * inches -> floor(in x 254 / 10) mm) and anchored with the settlement rule. Any failure makes every anchor
 * no_data. `skipped`: the request cap stopped the request (no request is made, the same result as a
 * failed one, with its own note).
 */
export async function nwacCheck(
  get: Getter,
  c: CheckInput & { nwacId: string },
  skipped: boolean,
): Promise<StationCheck> {
  const anchors = eligibleAnchors(c.day, c.nowMs);
  let readings: Reading[] | null = null;
  let note: string | null;
  if (skipped) note = "no request was made (nwac request limit)";
  else {
    const w = nwacWindow(c.day, c.nowMs);
    const res = await get("station", nwacUrl(c.nwacId, w.fromMs, w.toMs));
    note = failureNote(res);
    if (note === null && res.text !== null) {
      try {
        readings = nwacDepth(res.text, { nwacId: c.nwacId }).readings.map((r) => ({
          at: r.at_ms,
          mm: r.mm,
        }));
      } catch (e) {
        note = readerNote(e);
      }
    }
  }
  const rs = readings;
  return finish(
    anchors.map((a) => (rs === null ? noData(a) : rowOf(a, rs, c.maxHsMm))),
    null,
    c.maxHsMm,
    note,
  );
}

// ---------------------------------------------------------------- generic round check (A27.3)

const SLF_PERIOD = "period_in_days=3";
/** A27.3: at most this many station requests per run (SWOB: 3 rounds x 6 files = 18). */
const ROUND_MAX_REQUESTS = 24;

export interface RoundInput extends CheckInput {
  network:
    | "slf-imis"
    | "suedtirol-meteo"
    | "eccc-swob"
    | "geosphere-tawes"
    | "lwd-bayern"
    | "arpav"
    | "lwd-smet"
    | "bc-asws"
    | "swob-bc-tran"
    | "avalanche-canada";
  /** the entry's endpoint (template or URL as the oracle loader pinned it) */
  endpoint: string;
  /** eccc-swob: the MSC station number of the entry */
  mscId: string | undefined;
  /** arpav: the entry's station number `arpav_codice` (§20.25) */
  arpavCodice?: number | undefined;
}

/** The network name of a round-check plan, narrowed. */
export function roundNetwork(network: string): RoundInput["network"] {
  if (
    network === "slf-imis" ||
    network === "suedtirol-meteo" ||
    network === "eccc-swob" ||
    network === "geosphere-tawes" ||
    network === "lwd-bayern" ||
    network === "arpav" ||
    network === "lwd-smet" ||
    network === "bc-asws" ||
    network === "swob-bc-tran" ||
    network === "avalanche-canada"
  )
    return network;
  throw new Error(`internal: ${network} has no round check`);
}

/** A27.3: the SLF endpoint must end exactly in `period_in_days=3` (checked before any request). */
function slfUrl(endpoint: string): string {
  if (!endpoint.endsWith(SLF_PERIOD))
    throw new Refused("the slf-imis endpoint does not end in period_in_days=3");
  return `${endpoint.slice(0, -SLF_PERIOD.length)}period_in_days=7`;
}

/**
 * The URLs the oracle's own checker fetches for the round at slot a + 180 min, built by the oracle's functions from
 * the entry endpoint. slf-imis: the endpoint with its final `period_in_days=3` as `period_in_days=7`. Every URL must
 * be https: with exactly the plan's host (A27 review 4).
 */
export function roundUrls(c: RoundInput, anchorMs: number): string[] {
  const slotMs = anchorMs + 180 * MIN_MS;
  let urls: (string | null)[] | null;
  switch (c.network) {
    case "slf-imis":
      urls = [slfUrl(c.endpoint)];
      break;
    case "suedtirol-meteo":
      urls = [suedtirolRoundUrl(c.endpoint, slotMs)];
      break;
    case "arpav": // §20.25: the endpoint is the table URL; the API serves the last 60 h, whatever the slot
      urls = [c.endpoint];
      break;
    case "eccc-swob":
    case "swob-bc-tran":
      urls = swobRoundUrls(c.endpoint, slotMs);
      break;
    case "geosphere-tawes":
      urls = [tawesRoundUrl(c.endpoint, slotMs)];
      break;
    case "lwd-bayern":
      // §20.24: one fixed URL per station, the same at every slot (no window); fetched once for all anchors
      if (c.endpoint !== lwdBayernEndpointFor(c.stationId))
        throw new Refused("the lwd-bayern endpoint is not the station's weatherWeb URL");
      urls = [c.endpoint];
      break;
    case "lwd-smet":
      urls = [c.endpoint]; // §20.23: the weekly file, one URL for every anchor
      break;
    case "avalanche-canada": {
      if (c.endpoint !== avalancheCanadaEndpointFor(c.stationId))
        throw new Refused(
          "the avalanche-canada endpoint is not the station's measurements template",
        );
      // §20.30: ONE request per run: one window from 2 h before the oldest of the newest three eligible mornings to the run
      // time (both floored to the hour), the same URL for every anchor (fetched once)
      const picked = eligibleAnchors(c.day, c.nowMs).slice(0, 3);
      const oldest = picked.reduce((m, a) => Math.min(m, a.ms), Number.POSITIVE_INFINITY);
      if (!Number.isFinite(oldest))
        throw new Refused("the avalanche-canada round has no eligible morning");
      const from = Math.floor((oldest - 2 * HOUR_MS) / HOUR_MS) * HOUR_MS;
      const to = Math.floor(c.nowMs / HOUR_MS) * HOUR_MS;
      if (to - from > 192 * HOUR_MS)
        throw new Refused("the avalanche-canada window is over 8 days");
      urls = [
        c.endpoint
          .split("FROM_ISO")
          .join(avalancheCanadaIso(from))
          .split("TO_ISO")
          .join(avalancheCanadaIso(to)),
      ];
      break;
    }
    case "bc-asws":
      urls = [c.endpoint]; // §20.26: the one shared file
      break;
    default:
      return unreachable(c.network);
  }
  const ok: string[] = [];
  if (urls !== null) for (const u of urls) if (u !== null) ok.push(u);
  if (urls === null || ok.length !== urls.length)
    throw new Refused(`the ${c.network} endpoint lacks its round tokens`);
  const plan = planOf(c.network);
  const hosts = plan?.hosts ?? (plan === undefined ? [] : [plan.host]);
  for (const u of ok) {
    let url: URL;
    try {
      url = new URL(u);
    } catch {
      throw new Refused(`the ${c.network} round URL is not a URL`);
    }
    if (
      url.protocol !== "https:" ||
      !hosts.includes(url.host) ||
      url.username !== "" ||
      url.password !== ""
    )
      throw new Refused(`the ${c.network} round URL is not https on host ${hosts.join(" or ")}`);
  }
  return ok;
}

const unreachable = (x: never): never => {
  throw new Error(`internal: unhandled network ${String(x)}`);
};

function parseRound(c: RoundInput, url: string, text: string): Reading[] {
  let rs;
  switch (c.network) {
    case "slf-imis":
      rs = slfImisDepth(text, { code: c.stationId });
      break;
    case "suedtirol-meteo":
      rs = suedtirolDepth(text, { stationId: c.stationId, url });
      break;
    case "geosphere-tawes":
      rs = tawesDepth(text, { stationId: c.stationId });
      break;
    case "arpav":
      if (c.arpavCodice === undefined) throw new Error("the arpav entry has no arpav_codice");
      rs = arpavDepth(text, {
        stationId: c.stationId,
        codice: c.arpavCodice,
        url,
        fetchedAtMs: c.nowMs,
      });
      break;
    case "avalanche-canada":
      rs = avalancheCanadaDepth(text, { stationId: c.stationId, url });
      break;
    case "lwd-smet": {
      const service = lwdSmetServiceOfUrl(url);
      if (service === null) throw new Error("lwd-smet url is not a weekly file");
      rs = lwdSmetDepth(text, { stationId: c.stationId, service });
      break;
    }
    case "bc-asws":
      rs = bcAswsDepth(text, { stationId: c.stationId, capturedMs: c.nowMs });
      break;
    case "swob-bc-tran": {
      const hour = swobHourId(url);
      if (hour === null) throw new Error("swob url has no hour");
      rs = swobBcTranDepth(text, { stationId: c.stationId, hour });
      break;
    }
    case "eccc-swob": {
      const hour = swobHourId(url);
      if (hour === null) throw new Error("swob url has no hour");
      rs = swobDepth(text, { stationId: c.stationId, mscId: c.mscId, hour });
      break;
    }
    case "lwd-bayern":
      // the run time stands for the capture (a body's newest row is about 15 min old; the reader allows 5 min ahead)
      rs = lwdBayernDepth(text, { stationId: c.stationId, url, fetchedAtMs: c.nowMs });
      break;
    default:
      return unreachable(c.network);
  }
  return rs.readings.map((r) => ({ at: r.at_ms, mm: r.mm }));
}

/**
 * The generic round check: the newest 3 eligible mornings, each over the readings of every body of its round
 * (the settlement anchor rule). Requests one at a time, >= 1 s apart, an identical URL once. A failed request or a
 * rejected body makes that round's anchors no_data. SWOB only: a 404 on the newest hour (last URL) of a round is
 * left out (not yet published); a 404 on any other file of an older anchor's round stops the walk.
 * `held_back_to` is set only by that stop.
 */
export async function roundCheck(
  get: Getter,
  sleep: (ms: number) => Promise<void>,
  c: RoundInput,
): Promise<StationCheck> {
  const eligible = eligibleAnchors(c.day, c.nowMs);
  const picked = eligible.slice(0, 3);
  // every URL is built and checked before the first request
  if (c.network === "slf-imis") slfUrl(c.endpoint);
  const plans = picked.map((a) => roundUrls(c, a.ms));
  const anchors: AnchorRow[] = [];
  let held: string | null = null;
  let note: string | null = null;
  const seen = new Map<string, StationGet>();
  let sent = 0;
  walk: for (const [i, a] of picked.entries()) {
    const readings: Reading[] = [];
    let failed = false;
    const urls = plans[i] ?? [];
    for (const [k, url] of urls.entries()) {
      let res = seen.get(url);
      if (res === undefined) {
        if (sent >= ROUND_MAX_REQUESTS) throw new Error("internal: more than 24 station requests");
        if (sent > 0) await sleep(1100);
        sent += 1;
        res = await get(`round:${sent.toString()}`, url);
        seen.set(url, res);
      }
      if ((c.network === "eccc-swob" || c.network === "swob-bc-tran") && res.status === 404) {
        if (k === urls.length - 1 && urls.length > 1) continue; // the newest hour, not yet published
        if (i > 0) {
          held = a.date;
          break walk;
        }
      }
      if (res.status !== 200 || res.text === null) {
        failed = true;
        note ??= failureNote(res);
        continue;
      }
      try {
        readings.push(...parseRound(c, url, res.text));
      } catch (e) {
        failed = true;
        note ??= readerNote(e);
      }
    }
    anchors.push(failed ? noData(a) : rowOf(a, readings, c.maxHsMm));
  }
  return finish(anchors, held, c.maxHsMm, note);
}
