// Météo-France observation API test inputs (docs/oracle.md §20.22 "Météo-France observation API reader, keyed").
// Written from the spec only.
//
// Fixtures (test/fixtures/depth/meteofrance-obs/):
//  - RECORDED-horaire-74056405-20261204T0600Z/0700Z/0800Z.json: real responses (recorded 2026-12-04 by the main
//    session, no key in them), each requested with date=…:00:00Z; one object each, validity_time = the requested
//    date, sss 0.41 / 0.41 / 0.40 m; RECORDED-horaire-74056405-latest.json: the no-date call (validity 12:00Z,
//    sss 0.4). Compact JSON, Content-Type `application/json; charset=UTF-8`.
//  - SYNTHETIC-*.json (built from the official docs): used only for what was not recorded: `empty` ([]) and the
//    6-minute record (validity 10:24Z; the 6-minute product is not used).
// `mfBody` derives other hours, null sss, two objects, wrong geo_id_insee, other validity_time and raw tokens
// (exponent, strings, …) from the RECORDED 07:00Z record, keeping its key set and compact form.
//
// THE KEY: tests use THROWAWAY values only (made here at random, prefixed "throwaway-mf-test-"); never a real key,
// never public-api.meteofrance.fr (every fetch in these tests is an injected fake; globalThis.fetch is stubbed).
//
// ASSUMED INTERFACES (the spec fixes only the network `meteofrance-obs`, engine `meteofrance-obs@1` field `sss`,
// parser `depth-meteofrance-obs@1` and `meteofranceObsEndpointFor(id)`; the rest mirrors the SWOB/NWAC names and is
// resolved by name here, so a different export name is a one-line change):
//   src/depth-readers.ts   meteofranceObsDepth(text: string, expect: { stationId: string; date: string | null })
//                          : DepthParse  (throws on refusal; `date` = the request's `date` parameter
//                          "YYYY-MM-DDTHH:00:00Z", null for the recorder's newest-reading call)
//   src/depth-snapshots.ts meteofranceObsRoundUrls(endpoint: string, anchorMs: number): string[] | null
//                          (the five URLs of an anchor, oldest first; tried with the entry if the endpoint fails)
//   src/sources.ts         meteofranceObsEndpointFor(id: string): string  (the template with DATE_ISO)
//   src/fetch.ts           createFetcher({ …, meteofranceKey?: string | null })  (the key, read once at start,
//                          is handed to the fetcher; absent/null = no meteofrance-obs request at all)
//   key reader             loadMeteofranceKey(env) in src/meteofrance-key.ts (or any module below, any export
//                          matching /meteofrance.*key/i): reads $CREDENTIALS_DIRECTORY/meteofrance-apikey,
//                          returns the key (a string or {key}) or a failure naming missing / invalid; never throws
//                          the key.
import { createHash, randomBytes } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import type { RawResponse } from "../../src/adapter.ts";
import { swobDoc, type Doc, type Obj } from "./depth.ts";
import { FIXTURES } from "./paths.ts";

export const MF_HOST = "public-api.meteofrance.fr";
export const MF_PATH = "/public/DPObs/v2/station/horaire";
export const MF_STATION = "74056405"; // AIGUILLES ROUGES-NIVOSE (synthetic fixture station)
export const MF_DIR = join(FIXTURES, "depth", "meteofrance-obs");
export const MF_NETWORK = "meteofrance-obs";
export const MF_PARSER = { engine: "meteofrance-obs@1", extract: { field: "sss" } };
export const MF_FORMAT_ENGINE = "depth-meteofrance-obs@1";
export const MF_CRED_NAME = "meteofrance-apikey";

export const HOUR = 3_600_000;
export const MIN = 60_000;
export const DAY = 86_400_000;
export const utc = (y: number, mo: number, d: number, h = 0, mi = 0, s = 0): number =>
  Date.UTC(y, mo - 1, d, h, mi, s);
export const iso = (ms: number): string => new Date(ms).toISOString();

// ------------------------------------------------------------------------------------------------ fixtures

export const fixtureText = (name: string): string => readFileSync(join(MF_DIR, name), "utf8");
export const HORAIRE_TEXT = (): string => fixtureText("SYNTHETIC-horaire-74056405.json");
export const SIXMIN_TEXT = (): string => fixtureText("SYNTHETIC-infrahoraire-6m-74056405.json");
export const EMPTY_TEXT = (): string => fixtureText("SYNTHETIC-empty.json");
/** A RECORDED response: hour "0600" | "0700" | "0800" of 2026-12-04, or "latest" (the no-date call, 12:00Z). */
export const recordedText = (which: "0600" | "0700" | "0800" | "latest"): string =>
  fixtureText(
    `RECORDED-horaire-74056405-${which === "latest" ? "latest" : `20261204T${which}Z`}.json`,
  );
export const RECORDED_CONTENT_TYPE = "application/json; charset=UTF-8";
/** The template record for derived bodies: the RECORDED 07:00Z record (fresh copy). */
export const horaireRecord = (): Obj => (JSON.parse(recordedText("0700")) as Obj[])[0]!;

/** `YYYY-MM-DDTHH:00:00Z` of the UTC hour starting at `hourMs` (the request's `date` and a record's validity_time). */
export function mfDate(hourMs: number): string {
  if (hourMs % HOUR !== 0) throw new Error(`not a whole hour: ${iso(hourMs)}`);
  return `${iso(hourMs).slice(0, 13)}:00:00Z`;
}

/** A raw JSON token written as is (e.g. "0.87", "1e0", "\"0.87\""). */
export type Raw = { raw: string };
export interface RecordOpts {
  /** geo_id_insee (default the station); `undefined` key removal via `drop` */
  geo?: unknown;
  /** validity_time (default the hour's mfDate) */
  validity?: unknown;
  /** sss: a raw token string like "0.87", null, or any JSON value via {json} (default "0.87") */
  sss?: string | null | { json: unknown };
  /** keys removed from the record */
  drop?: string[];
  /** keys added/overridden (JSON values) */
  extra?: Obj;
}
/** One record object's JSON text, based on the synthetic hourly record, for the UTC hour `hourMs`. */
export function mfRecordText(hourMs: number, o: RecordOpts = {}): string {
  const r = horaireRecord();
  r["geo_id_insee"] = o.geo === undefined ? MF_STATION : o.geo;
  r["validity_time"] = o.validity === undefined ? mfDate(hourMs) : o.validity;
  r["reference_time"] = `${iso(hourMs + 10 * MIN + 31_000).slice(0, 19)}Z`;
  r["insert_time"] = `${iso(hourMs + 3 * MIN + 12_000).slice(0, 19)}Z`;
  for (const [k, v] of Object.entries(o.extra ?? {})) r[k] = v;
  for (const k of o.drop ?? []) Reflect.deleteProperty(r, k);
  const PLACE = "__SSS_TOKEN__";
  let sssTok: string | null = null;
  if (r["sss"] !== undefined && !(o.drop ?? []).includes("sss")) {
    if (o.sss === undefined) sssTok = "0.87";
    else if (o.sss === null) sssTok = "null";
    else if (typeof o.sss === "string") sssTok = o.sss;
    else sssTok = JSON.stringify(o.sss.json);
    r["sss"] = PLACE;
  }
  let text = JSON.stringify(r);
  if (sssTok !== null) text = text.replace(`"${PLACE}"`, sssTok);
  return text;
}
/** A body: `[record]` for the hour, compact like the recorded responses. */
export function mfBody(hourMs: number, o: RecordOpts = {}): string {
  return `[${mfRecordText(hourMs, o)}]`;
}
/** A body of several records (each object's text given). */
export const mfBodyOf = (records: string[]): string => `[\n${records.join(",\n")}\n]\n`;

// ------------------------------------------------------------------------------------------------ URLs

/** The §20.22 request for station `id` and the UTC hour `hourMs`, built by hand (parameters in the spec order). */
export function mfUrl(id: string, hourMs: number): string {
  return `https://${MF_HOST}${MF_PATH}?id_station=${id}&format=json&date=${mfDate(hourMs)}`;
}
/** The display recorder's call: the same without `date` (the newest reading). */
export const mfLatestUrl = (id: string): string =>
  `https://${MF_HOST}${MF_PATH}?id_station=${id}&format=json`;
/** The entry's endpoint (template with the DATE_ISO placeholder; §20.22 "meteofranceObsEndpointFor(id)"). */
export const mfEndpoint = (id: string = MF_STATION): string =>
  `https://${MF_HOST}${MF_PATH}?id_station=${id}&format=json&date=DATE_ISO`;

/** {id, hourMs} of a URL in the exact §20.22 form (hourMs null for the no-date form), or null. */
export function parseMfUrl(url: string): { id: string; hourMs: number | null } | null {
  const m =
    /^https:\/\/public-api\.meteofrance\.fr\/public\/DPObs\/v2\/station\/horaire\?id_station=([0-9]{8})&format=json(?:&date=(\d{4})-(\d\d)-(\d\d)T(\d\d):00:00Z)?$/.exec(
      url,
    );
  if (m === null) return null;
  if (m[2] === undefined) return { id: m[1]!, hourMs: null };
  return {
    id: m[1]!,
    hourMs: Date.UTC(Number(m[2]), Number(m[3]) - 1, Number(m[4]), Number(m[5])),
  };
}
/** The five whole UTC hours a − 120 min … a + 120 min of a whole-hour anchor, oldest first. */
export const anchorHours = (anchorMs: number): number[] =>
  [-2, -1, 0, 1, 2].map((k) => anchorMs + k * HOUR);
/** The five URLs of an anchor (built by hand). */
export const anchorUrls = (anchorMs: number, id: string = MF_STATION): string[] =>
  anchorHours(anchorMs).map((h) => mfUrl(id, h));

export function rawResponse(
  body: string,
  url: string,
  fetchedAt: number,
  status = 200,
  type = "application/json; charset=UTF-8",
): RawResponse {
  const b = new Uint8Array(Buffer.from(body, "utf8"));
  return {
    url,
    final_url: url,
    status,
    headers: { "content-type": type },
    body: b,
    body_sha256: createHash("sha256").update(b).digest("hex"),
    fetched_at_ms: fetchedAt,
  };
}

/** mm from a metre token per §20.22, computed independently on the decimal text (no float). */
export function metresTokenToMm(tok: string): number {
  const m = /^(-?)(\d{1,2})(?:\.(\d{1,4}))?$/.exec(tok);
  if (m === null) throw new Error(`not a §20.22 token: ${tok}`);
  const frac = (m[3] ?? "").padEnd(4, "0");
  const tenthsOfMm = BigInt(m[2]!) * 10000n + BigInt(frac); // value in 0.1 mm
  const mm = Number(tenthsOfMm / 10n); // cut toward zero on the magnitude
  return m[1] === "-" && mm !== 0 ? -mm : 0 + mm;
}

// ------------------------------------------------------------------------------------------------ entries

export const MF_ID = 70; // manual entry, station 74056405
export const MF_AUTO_ID = 570; // its automatic twin
export const MF_NAME = "Météo-France Aiguilles Rouges Nivôse";
export const MF_PUBLISHER = "Météo-France";
export const MF_PAGE = "https://meteo.data.gouv.fr/datasets/observations-meteorologiques-74056405";

const R_KM = 6371.0088;
const rad = (x: number) => (x * Math.PI) / 180;
export function haversineKm(a: number, b: number, c: number, d: number): number {
  const x =
    Math.sin(rad(c - a) / 2) ** 2 +
    Math.cos(rad(a)) * Math.cos(rad(c)) * Math.sin(rad(d - b) / 2) ** 2;
  return 2 * R_KM * Math.asin(Math.min(1, Math.sqrt(x)));
}
const ST_LAT = 45.986333;
const ST_LON = 6.896833;
const RES_LAT = 45.958;
const RES_LON = 6.881;

/**
 * A manual meteofrance-obs DEPTH_GAIN entry modelled on the SWOB/NWAC fixture entries: Chamonix on AIGUILLES
 * ROUGES-NIVOSE 74056405 (station position from the synthetic record; elevation and the resort point are
 * illustrative). tz Europe/Paris, days end 08:00 (≤ 09:00), no data_tz (UTC from the body), units m (the `sss`
 * unit; ASSUMED: the loader takes `units: m` for this network), allowed_hosts exactly [public-api.meteofrance.fr],
 * endpoint = meteofranceObsEndpointFor(station). Attribution per §20.22: name starts "Météo-France ", publisher
 * exactly "Météo-France", url on https://meteo.data.gouv.fr/.
 */
export function mfEntry(o: { id?: number; status?: string; station?: string } = {}): Obj {
  const id = o.id ?? MF_ID;
  const sid = o.station ?? MF_STATION;
  return {
    id,
    key: `meteofrance-obs-example-${String(id)}`,
    status: o.status ?? "enabled",
    settlement: "manual",
    kind: "station",
    resort: "Chamonix",
    region: "Testland",
    name: MF_NAME,
    publisher: MF_PUBLISHER,
    url: MF_PAGE,
    named_by_resort: false,
    notes: "Météo-France Nivôse post; national service, not resort controlled (§20.22).",
    resort_lat: RES_LAT,
    resort_lon: RES_LON,
    resort_base_m: 1035,
    resort_top_m: 3842,
    station: {
      name: "AIGUILLES ROUGES-NIVOSE",
      network: MF_NETWORK,
      station_id: sid,
      lat: ST_LAT,
      lon: ST_LON,
      elevation_m: 2365,
      distance_km: Math.round(haversineKm(ST_LAT, ST_LON, RES_LAT, RES_LON) * 100) / 100,
    },
    history: true,
    metric: "DEPTH_GAIN",
    tz: "Europe/Paris",
    day: { tz: "Europe/Paris", ends_at: "08:00", label: "end" },
    units: "m",
    decimal_comma: false,
    encoding: "utf8",
    markers: { zero: [], trace: [], missing: [], not_final: [] },
    max_daily_mm: 1000,
    max_hs_mm: 6000,
    allowed_hosts: [MF_HOST],
    endpoint: mfEndpoint(sid),
  };
}
/** The automatic twin (§20.14.1): new id, settlement auto, the pinned parser, publish_lag_min. */
export function mfAutoEntry(o: { id?: number; hybrid?: boolean } = {}): Obj {
  const e = mfEntry({ id: o.id ?? MF_AUTO_ID });
  e["key"] = `meteofrance-obs-example-${String(o.id ?? MF_AUTO_ID)}-auto`;
  e["settlement"] = "auto";
  e["parser"] = structuredClone(MF_PARSER);
  e["publish_lag_min"] = 180;
  if (o.hybrid === true) e["hand_fallback"] = true;
  return e;
}
/** swobDoc() (admin fixture + depth entries + SWOB 46) plus the given entries (default: 70 and 570). */
export function mfDoc(entries: Obj[] = [mfEntry(), mfAutoEntry()]): Doc {
  const d = swobDoc();
  d.sources.push(...entries);
  return d;
}

// ------------------------------------------------------------------------------------------------ the key

/** A throwaway key: printable ASCII without spaces, 40 characters, random per call. Never a real key. */
export function throwawayKey(): string {
  // JWT-shaped (the reader accepts only an eyJ token of 100-4096 characters): three random hex parts
  return `eyJ${randomBytes(24).toString("hex")}.${randomBytes(24).toString("hex")}.${randomBytes(24).toString("hex")}`;
}
/** Every encoding a leak could take (as text, hex, base64, base64url). */
export function keyForms(key: string): string[] {
  const b = Buffer.from(key, "utf8");
  return [key, b.toString("hex"), b.toString("base64"), b.toString("base64url")];
}
/** Files under `dir` (recursively, any type, read as bytes) that hold the key in any of its forms. */
export function filesHoldingKey(dir: string, key: string): string[] {
  const forms = keyForms(key).map((f) => Buffer.from(f, "utf8"));
  const out: string[] = [];
  const walk = (d: string): void => {
    let names: string[];
    try {
      names = readdirSync(d);
    } catch {
      return;
    }
    for (const n of names) {
      const p = join(d, n);
      let st;
      try {
        st = statSync(p);
      } catch {
        continue;
      }
      if (st.isDirectory()) walk(p);
      else if (st.isFile()) {
        const b = readFileSync(p);
        if (forms.some((f) => b.includes(f))) out.push(p);
      }
    }
  };
  walk(dir);
  return out;
}
/** Text holds the key in any form. */
export const holdsKey = (text: string, key: string): boolean =>
  keyForms(key).some((f) => text.includes(f));

// ------------------------------------------------------------------------------------------------ interfaces

type Fn = (...a: never[]) => unknown;
async function mods(paths: string[]): Promise<Obj[]> {
  const out: Obj[] = [];
  for (const p of paths) {
    try {
      out.push((await import(p)) as Obj);
    } catch (e) {
      if ((e as { code?: string }).code !== "ERR_MODULE_NOT_FOUND") throw e;
    }
  }
  return out;
}
function pick(ms: Obj[], exact: string, re: RegExp, not?: RegExp): Fn {
  for (const m of ms) if (typeof m[exact] === "function") return m[exact] as Fn;
  for (const m of ms)
    for (const [k, v] of Object.entries(m))
      if (typeof v === "function" && re.test(k) && !(not?.test(k) ?? false)) return v as Fn;
  throw new Error(`no export ${exact} (or matching ${String(re)}): §20.22 not implemented yet`);
}
const SRC = (rel: string) => new URL(`../../src/${rel}`, import.meta.url).href;

export interface MfParse {
  readings: { at_ms: number; mm: number }[];
  through_ms: number | null;
  stamps: number[];
}
/** The reader: (text, stationId, date) → DepthParse; throws on refusal. */
export async function mfReader(): Promise<
  (text: string, stationId?: string, date?: string | null) => MfParse
> {
  const f = pick(
    await mods([SRC("depth-readers.ts")]),
    "meteofranceObsDepth",
    /meteofrance.*(obs|depth)/i,
    /url|round|endpoint|key/i,
  ) as unknown as (t: string, e: Obj) => MfParse;
  return (text, stationId = MF_STATION, date = null) => f(text, { stationId, date });
}
/** The round URL builder: (endpoint, anchorMs) → the five URLs (oldest first). */
export async function mfRoundUrls(): Promise<(endpoint: string, anchorMs: number) => string[]> {
  const f = pick(
    await mods([SRC("depth-snapshots.ts"), SRC("depth-readers.ts"), SRC("engines/depth/v1.ts")]),
    "meteofranceObsRoundUrls",
    /meteofrance.*(round|urls)/i,
  ) as unknown as (e: unknown, a: number) => string[] | null;
  return (endpoint, anchorMs) => {
    let r: unknown = null;
    try {
      r = f(endpoint, anchorMs);
    } catch {
      r = null;
    }
    if (!Array.isArray(r))
      r = f(
        {
          endpoint,
          station: {
            station_id: parseMfUrl(endpoint.replace("DATE_ISO", "2026-01-01T00:00:00Z"))?.id,
          },
          tz: "Europe/Paris",
        },
        anchorMs,
      );
    if (!Array.isArray(r)) throw new Error(`round URL builder returned ${JSON.stringify(r)}`);
    return r as string[];
  };
}
/** meteofranceObsEndpointFor(id) (name fixed by §20.22). */
export async function mfEndpointFor(): Promise<(id: string) => string> {
  const ms = await mods([SRC("sources.ts")]);
  const f = ms[0]?.["meteofranceObsEndpointFor"];
  if (typeof f !== "function")
    throw new Error("sources.ts exports no meteofranceObsEndpointFor (§20.22)");
  return f as (id: string) => string;
}

export type KeyResult = { ok: true; key: string } | { ok: false; why: string; raw: string };
/** The key reader: (env) → the key or a failure (normalised). */
export async function mfKeyReader(): Promise<
  (env: Record<string, string | undefined>) => KeyResult
> {
  const f = pick(
    await mods([
      SRC("meteofrance-key.ts"),
      SRC("meteofrance.ts"),
      SRC("credentials.ts"),
      SRC("fetch.ts"),
      SRC("signer/settings.ts"),
      SRC("depth-readers.ts"),
    ]),
    "loadMeteofranceKey",
    /meteofrance.*key|key.*meteofrance/i,
  ) as unknown as (env: Record<string, string | undefined>) => unknown;
  return (env) => {
    const r = f(env);
    if (typeof r === "string") return { ok: true, key: r };
    if (r !== null && typeof r === "object" && typeof (r as Obj)["key"] === "string")
      return { ok: true, key: (r as Obj)["key"] as string };
    const raw = (JSON.stringify(r) as string | undefined) ?? "undefined";
    return { ok: false, why: raw, raw };
  };
}
