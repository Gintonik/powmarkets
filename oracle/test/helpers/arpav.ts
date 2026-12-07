// ARPAV (ARPA Veneto, Centro Valanghe di Arabba) depth reader test inputs (docs/oracle.md §20.25). Written from the
// spec only.
//
// Real samples (oracle/test/fixtures/depth/arpav/, saved by the 2026-12-04 build run; see README.md):
//   meteogrammi-tabella-300001972.json  Monte Piana (codice 394, 2262 m): 2114 rows of 6 sensors, 136 "Altezza neve"
//                                       rows 2026-12-02T00:30:00 .. 2026-12-04T20:00:00, fetched 2026-12-04 19:28:28Z
//   meteogrammi-tabella-300001960.json  Monti Alti di Ornella (codice 382, 2227 m): 1620 rows, 136 snow-depth rows,
//                                       fetched 2026-12-04 19:28:53Z
// Body (spec): {"success":true,"data":[rows of every sensor],"meta":{...}}; the snow-depth rows are the ones with
// nome_sensore "Altezza neve"; valore is a STRING (cm) or null; times are local wall clock, read as UTC+01:00 and
// accepted only in Europe/Rome standard time (+/- 2 h around each time).
//
// Europe/Rome offsets are computed HERE by the EU rule (summer time from the last Sunday of March 01:00Z to the last
// Sunday of October 01:00Z), not with Intl, so the tests are an independent check of the reader's zone handling.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { RawResponse } from "../../src/adapter.ts";
import { swobDoc, type Doc, type Obj } from "./depth.ts";
import { FIXTURES } from "./paths.ts";

export const MIN = 60_000;
export const HOUR = 3_600_000;
export const DAY = 86_400_000;
export const utc = (y: number, mo: number, d: number, h = 0, mi = 0, s = 0): number =>
  Date.UTC(y, mo - 1, d, h, mi, s);

export const HOST = "api.arpa.veneto.it";
export const FIX_DIR = join(FIXTURES, "depth", "arpav");
export const FILE_MP = "meteogrammi-tabella-300001972.json";
export const FILE_ORN = "meteogrammi-tabella-300001960.json";
export const MP = "300001972"; // Monte Piana, codice 394
export const ORN = "300001960"; // Monti Alti di Ornella, codice 382
export const fixtureText = (name: string): string => readFileSync(join(FIX_DIR, name), "utf8");
/** When the real samples were fetched (Date header). */
export const MP_FETCHED_AT = utc(2026, 12, 4, 19, 28, 28);
export const ORN_FETCHED_AT = utc(2026, 12, 4, 19, 28, 53);

export const endpointOf = (codseqst: string): string =>
  `https://${HOST}/REST/v1/meteo_meteogrammi_tabella?codseqst=${codseqst}`;

// ------------------------------------------------------------------------------------------------ Europe/Rome

function lastSunday01Z(y: number, m: number): number {
  const lastDay = Date.UTC(y, m, 0);
  return lastDay - new Date(lastDay).getUTCDay() * DAY + HOUR;
}
/** The Europe/Rome UTC offset in hours at instant `ms` (EU rule): 1 (CET) or 2 (CEST). */
export function romeOffsetH(ms: number): 1 | 2 {
  const y = new Date(ms).getUTCFullYear();
  return ms >= lastSunday01Z(y, 3) && ms < lastSunday01Z(y, 10) ? 2 : 1;
}
/** The instant of an ARPAV local time text read as UTC+01:00 (the spec's reading in winter). */
export const instantOf = (local: string): number => Date.parse(`${local}Z`) - HOUR;
/** The local text (UTC+01:00) of an instant. */
export const localOf = (ms: number): string => new Date(ms + HOUR).toISOString().slice(0, 19);

// ------------------------------------------------------------------------------------------------ bodies

export interface RowOpts {
  codice?: number;
  station?: string;
  sensor?: string;
  tipo?: string;
  unit?: string;
  /** the raw JSON token of valore: '"27"', "null", "27" (a number) ... */
  rawValue?: string;
  updated?: string;
  /** extra raw `,"key":value` text appended inside the object */
  extra?: string;
  /** keys to drop */
  drop?: string[];
}
/** One row in the real byte style (compact JSON, the real key order). `valore` is a cm string by default. */
export function rowText(local: string, valore: string | null, o: RowOpts = {}): string {
  const raw = o.rawValue ?? (valore === null ? "null" : JSON.stringify(valore));
  const parts: [string, string][] = [
    ["codice", String(o.codice ?? 394)],
    ["nome_stazione", JSON.stringify(o.station ?? "Monte Piana")],
    ["nome_sensore", JSON.stringify(o.sensor ?? "Altezza neve")],
    ["dataora", JSON.stringify(local)],
    ["valore", raw],
    ["unitnm", JSON.stringify(o.unit ?? "cm")],
    ["tipo", JSON.stringify(o.tipo ?? "NIVOM")],
    ["aggiornamento", JSON.stringify(o.updated ?? "2026-12-04T20:25:00")],
    ["precisionefalda", "null"],
  ];
  const kept = parts.filter(([k]) => !(o.drop ?? []).includes(k));
  return `{${kept.map(([k, v]) => `"${k}":${v}`).join(",")}${o.extra ?? ""}}`;
}
/** A whole body from row texts. */
export function bodyOf(rows: string[], o: { head?: string; meta?: string } = {}): string {
  return `{"success":${o.head ?? "true"},"data":[${rows.join(",")}],"meta":${o.meta ?? `{"total":${String(rows.length)},"filters":[["codseqst"]]}`}}`;
}
/** The rows of a body as parsed objects (tests only; the reader never uses JSON.parse). */
export interface ParsedRow {
  codice: number;
  nome_stazione: string;
  nome_sensore: string;
  dataora: string;
  valore: string | null;
  unitnm: string;
  tipo: string;
  aggiornamento: string;
  precisionefalda: null;
}
export const parsedRows = (text: string): ParsedRow[] =>
  (JSON.parse(text) as { data: ParsedRow[] }).data;
export const SNOW = "Altezza neve";
export const snowRows = (text: string): ParsedRow[] =>
  parsedRows(text).filter((r) => r.nome_sensore === SNOW);

/**
 * Synthetic body: snow-depth rows every 30 minutes from `from` to `to` (ascending), valore from `value(t)` (a string
 * or null; `undefined` leaves the row out), plus one row of two other sensors per half hour (as the real bodies).
 */
export function series(
  from: number,
  to: number,
  value: (t: number) => string | null | undefined,
  o: { updated?: string; codice?: number; station?: string } = {},
): string {
  const rows: string[] = [];
  const step = 30 * MIN;
  for (let t = Math.ceil(from / step) * step; t <= to; t += step) {
    rows.push(
      rowText(localOf(t), "5", {
        sensor: "Temperatura aria a 8m",
        tipo: "TARIA8M",
        unit: "°C",
        codice: o.codice ?? 394,
        station: o.station ?? "Monte Piana",
      }),
    );
    const v = value(t);
    if (v !== undefined)
      rows.push(
        rowText(localOf(t), v, {
          codice: o.codice ?? 394,
          station: o.station ?? "Monte Piana",
          ...(o.updated === undefined ? {} : { updated: o.updated }),
        }),
      );
  }
  return bodyOf(rows);
}

/** mm = cm x 10 cut toward zero, then the sign, on the decimal string (independent). */
export function mmOf(tok: string): number {
  const m = /^(-?)(\d+)(?:\.(\d+))?$/.exec(tok);
  if (m === null) throw new Error(`not a spec token: ${tok}`);
  const mag = Number(m[2]) * 10 + Number((m[3] ?? "0").charAt(0));
  return m[1] === "-" && mag !== 0 ? -mag : mag;
}

export function rawResponse(
  body: string,
  url: string,
  fetchedAt: number,
  status = 200,
): RawResponse {
  const b = Buffer.from(body, "utf8");
  return {
    url,
    final_url: url,
    status,
    headers: { "content-type": "application/json" },
    body: b,
    body_sha256: createHash("sha256").update(b).digest("hex"),
    fetched_at_ms: fetchedAt,
  };
}

// ------------------------------------------------------------------------------------------------ entries

export const ARPAV_ID = 80; // manual, Monte Piana (Cortina)
export const ARPAV_AUTO_ID = 580; // its automatic twin
export const ARPAV_HYBRID_ID = 581; // automatic with hand_fallback (§20.15)
export const ARPAV_ORN_ID = 82; // manual, Monti Alti di Ornella (Arabba)
export const PUBLISHER = "ARPAV – Centro Valanghe di Arabba";
export const CONSENT = { date: "2026-12-04", ref: "granted by phone to the owner, 2026-12-04" };
export const PARSER = { engine: "arpav-hs@1", extract: { field: "Altezza neve" } };

const R = 6371.0088;
const rad = (d: number): number => (d * Math.PI) / 180;
/** The §3.9 great-circle distance in km. */
export function km(aLat: number, aLon: number, bLat: number, bLon: number): number {
  const dLat = rad(bLat - aLat);
  const dLon = rad(bLon - aLon);
  const h =
    Math.sin(dLat / 2) ** 2 + Math.cos(rad(aLat)) * Math.cos(rad(bLat)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

const STATIONS: Record<string, Obj> = {
  [MP]: {
    resort: "Cortina d'Ampezzo",
    name: "ARPAV Monte Piana",
    resort_lat: 46.5405,
    resort_lon: 12.1357,
    resort_base_m: 1224,
    resort_top_m: 3039,
    station: {
      name: "Monte Piana",
      lat: 46.6134,
      lon: 12.2503,
      elevation_m: 2262,
      arpav_codice: 394,
    },
  },
  [ORN]: {
    resort: "Arabba",
    name: "ARPAV Monti Alti di Ornella",
    resort_lat: 46.4986,
    resort_lon: 11.8742,
    resort_base_m: 1309,
    resort_top_m: 2785,
    station: {
      name: "Monti Alti di Ornella",
      lat: 46.4757,
      lon: 11.8863,
      elevation_m: 2227,
      arpav_codice: 382,
    },
  },
};

/** A manual arpav DEPTH_GAIN entry (days end 08:00 Europe/Rome = 07:00Z in winter), with consent unless null. */
export function arpavEntry(
  o: { id?: number; codseqst?: string; consent?: Obj | null; status?: string } = {},
): Obj {
  const cs = o.codseqst ?? MP;
  const s = structuredClone(STATIONS[cs]!);
  const st = s["station"] as Obj;
  const id = o.id ?? (cs === MP ? ARPAV_ID : ARPAV_ORN_ID);
  const e: Obj = {
    id,
    key: `arpav-example-${cs}-${String(id)}`,
    status: o.status ?? "enabled",
    settlement: "manual",
    kind: "station",
    resort: s["resort"],
    region: "Testland",
    name: s["name"],
    publisher: PUBLISHER,
    url: "https://www.arpa.veneto.it/",
    named_by_resort: false,
    notes:
      "ARPAV snow-depth station (CC BY 4.0, consent 2026-12-04); not run by the resort (§20.25).",
    resort_lat: s["resort_lat"],
    resort_lon: s["resort_lon"],
    resort_base_m: s["resort_base_m"],
    resort_top_m: s["resort_top_m"],
    station: {
      ...st,
      network: "arpav",
      station_id: cs,
      distance_km:
        Math.round(
          km(
            s["resort_lat"] as number,
            s["resort_lon"] as number,
            st["lat"] as number,
            st["lon"] as number,
          ) * 100,
        ) / 100,
    },
    history: true,
    metric: "DEPTH_GAIN",
    tz: "Europe/Rome",
    day: { tz: "Europe/Rome", ends_at: "08:00", label: "end" },
    units: "cm",
    decimal_comma: false,
    encoding: "utf8",
    markers: { zero: [], trace: [], missing: [], not_final: [] },
    max_daily_mm: 1000,
    max_hs_mm: 4000,
    allowed_hosts: [HOST],
    endpoint: endpointOf(cs),
  };
  if (o.consent !== null) e["consent"] = structuredClone(o.consent ?? CONSENT);
  return e;
}
/** The automatic twin (§20.14.1): new id, settlement auto, the pinned parser, publish_lag_min 180. */
export function arpavAutoEntry(
  o: { id?: number; codseqst?: string; consent?: Obj | null } = {},
): Obj {
  const e = arpavEntry({
    id: o.id ?? ARPAV_AUTO_ID,
    codseqst: o.codseqst ?? MP,
    consent: o.consent,
  });
  e["settlement"] = "auto";
  e["parser"] = structuredClone(PARSER);
  e["publish_lag_min"] = 180;
  delete e["notes"];
  return e;
}
/** The hybrid (§20.15): the auto entry with hand_fallback: true. */
export function arpavHybridEntry(o: { id?: number } = {}): Obj {
  const e = arpavAutoEntry({ id: o.id ?? ARPAV_HYBRID_ID });
  e["hand_fallback"] = true;
  return e;
}
/** swobDoc() plus the given entries (default: the auto entry 580 alone: one source per station, §20.25). */
export function arpavDoc(entries: Obj[] = [arpavAutoEntry()]): Doc {
  const d = swobDoc();
  d.sources.push(...entries);
  return d;
}

// ------------------------------------------------------------------------------------------------ interfaces

export interface AReading {
  at_ms: number;
  mm: number;
}
export interface AParse {
  readings: AReading[];
  through_ms: number | null;
  stamps: number[];
}
export interface ReadOpts {
  stationId?: string;
  url?: string | null;
  /** the body's fetch time (nothing later than fetched_at + 10 min); null: unknown (offline) */
  fetchedAtMs?: number | null;
  /** the station number the rows must carry (the entry's arpav_codice); default 394 for Monte Piana, 382 for Ornella */
  codice?: number | null;
}
/** The reader: arpavDepth(text, {stationId, url, fetchedAtMs}) -> DepthParse; throws on refusal. */
export async function arpavReader(): Promise<(text: string, o?: ReadOpts) => AParse> {
  const m = (await import("../../src/depth-readers.ts")) as unknown as Obj;
  const f = m["arpavDepth"];
  if (typeof f !== "function") throw new Error("src/depth-readers.ts has no export arpavDepth");
  return (text, o = {}) => {
    const stationId = o.stationId ?? MP;
    return (f as (t: string, e: Obj) => AParse)(text, {
      stationId,
      codice: o.codice === undefined ? (stationId === ORN ? 382 : 394) : o.codice,
      url: o.url === undefined ? endpointOf(stationId) : o.url,
      fetchedAtMs: o.fetchedAtMs === undefined ? MP_FETCHED_AT : o.fetchedAtMs,
    });
  };
}
export async function arpavMmFn(): Promise<(tok: string) => number | null> {
  const m = (await import("../../src/depth-readers.ts")) as unknown as Obj;
  const f = m["arpavMm"];
  if (typeof f !== "function") throw new Error("src/depth-readers.ts has no export arpavMm");
  return f as (tok: string) => number | null;
}
