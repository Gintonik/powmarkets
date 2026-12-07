// BC ASWS (docs/oracle.md §20.26) and SWOB bc-tran (§20.27) test inputs. Real samples, all saved 2026-12-04 (README.md of
// each fixture directory):
//   test/fixtures/depth/bc-asws/SD-20261204T1941Z-tail.csv   the real SD.csv (fetched 19:41:12Z), header + rows since 11-30
//   test/fixtures/depth/bc-asws/SD-<season>-<date>.csv        column extracts of SD_Archive.csv around the largest one-day
//                                                              rise of Callaghan Creek in 2023-24, 2024-25, 2025-26
//   test/fixtures/depth/swob-bc-tran/*.xml                    real partner files of Southridge 31321 (12-03, 12-04, UTC hours
//                                                              14..18), Little Dragon Snow 37223, Strawberry Pass 32221 and
//                                                              Panorama 37291 (MSNG) at 12-04 18Z
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { RawResponse } from "../../src/adapter.ts";
import { swobDoc, type Doc, type Obj } from "./depth.ts";
import { FIXTURES } from "./paths.ts";

export const HOUR = 3_600_000;
export const MIN = 60_000;
export const utc = (y: number, mo: number, d: number, h = 0, mi = 0, s = 0): number =>
  Date.UTC(y, mo - 1, d, h, mi, s);

export const ASWS_HOST = "www.env.gov.bc.ca";
export const ASWS_ENDPOINT = "https://www.env.gov.bc.ca/wsd/data_searches/snow/asws/data/SD.csv";
export const ASWS_PUBLISHER = "BC River Forecast Centre, Province of British Columbia";
export const ASWS_URL = "https://www.env.gov.bc.ca/wsd/data_searches/snow/asws/";
export const ASWS_DIR = join(FIXTURES, "depth", "bc-asws");
export const TAIL = "SD-20261204T1941Z-tail.csv";
export const TAIL_FETCHED = utc(2026, 12, 4, 19, 41, 12);
export const SEASONS = {
  "2023-24": { file: "SD-2023-24-2024-01-05.csv", d: [2024, 1, 5] },
  "2024-25": { file: "SD-2024-25-2025-03-07.csv", d: [2025, 3, 7] },
  "2025-26": { file: "SD-2025-26-2026-02-22.csv", d: [2026, 2, 22] },
} as const;
export const aswsText = (name: string): string => readFileSync(join(ASWS_DIR, name), "utf8");

export const TRAN_HOST = "dd.weather.gc.ca";
export const TRAN_DIR = join(FIXTURES, "depth", "swob-bc-tran");
export const tranName = (id: string, y: number, mo: number, d: number, h: number): string =>
  `${String(y)}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}-${String(h).padStart(2, "0")}00-bc-tran-${id}-AUTO-swob.xml`;
/**
 * The partner file of a UTC hour is complete about 43 min after it (real resultTime of the saved 13Z files: HH:43), so
 * a round before HH:45 gets 404 for that hour (test stubs only; the files themselves are the saved real bodies).
 */
export const tranPublished = (hourMs: number, atMs: number): boolean => atMs >= hourMs + 45 * MIN;
export const tranText = (name: string): string => readFileSync(join(TRAN_DIR, name), "utf8");
export const TRAN_PUBLISHER =
  "Environment and Climate Change Canada / BC Ministry of Transportation";
export const tranEndpoint = (id: string): string =>
  `https://dd.weather.gc.ca/today/observations/swob-ml/partners/bc-tran/YYYYMMDD/${id}/YYYY-MM-DD-HH00-bc-tran-${id}-AUTO-swob.xml`;

export function rawResponse(
  body: string,
  url: string,
  fetchedAt: number,
  type = "text/csv",
  status = 200,
): RawResponse {
  const b = Buffer.from(body, "utf8");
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

/** The hourly csv cell of a station column of a text, by an independent split (test inputs only). */
export function column(text: string, id: string): Map<number, string> {
  const lines = text.split("\r\n").filter((l) => l !== "");
  const head = lines[0]!.split(",");
  const c = head.findIndex((h) => h.startsWith(`${id} `));
  if (c < 0) throw new Error(`no column ${id}`);
  const out = new Map<number, string>();
  for (const l of lines.slice(1)) {
    const cells = l.split(",");
    out.set(Date.parse(`${cells[0]!.replace(" ", "T")}:00Z`), cells[c]!);
  }
  return out;
}

const ASWS_STATIONS: Record<string, Obj> = {
  "3A20P": {
    resort: "Whistler Blackcomb",
    name: "BC ASWS Callaghan Creek (3A20P)",
    resort_lat: 50.08479,
    resort_lon: -122.92569,
    resort_base_m: 653,
    resort_top_m: 2259,
    station: {
      name: "Callaghan Creek",
      lat: 50.1371,
      lon: -123.1029,
      elevation_m: 1017,
      distance_km: 13.9,
    },
  },
  "2F10P": {
    resort: "Silver Star",
    name: "BC ASWS Silver Star Mountain (2F10P)",
    resort_lat: 50.3589,
    resort_lon: -119.0614,
    resort_base_m: 1146,
    resort_top_m: 1886,
    station: {
      name: "Silver Star Mountain",
      lat: 50.37136,
      lon: -119.06211,
      elevation_m: 1840,
      distance_km: 1.39,
    },
  },
};

/** A manual bc-asws DEPTH_GAIN entry (days end 08:00 America/Vancouver = 16:00Z in winter). */
export function aswsEntry(o: { id: number; sid?: "3A20P" | "2F10P" }): Obj {
  const sid = o.sid ?? "3A20P";
  const s = structuredClone(ASWS_STATIONS[sid]!);
  return {
    id: o.id,
    key: `bc-asws-example-${sid.toLowerCase()}-${String(o.id)}`,
    status: "enabled",
    settlement: "manual",
    kind: "station",
    resort: s["resort"],
    region: "Testland",
    name: s["name"],
    publisher: ASWS_PUBLISHER,
    url: ASWS_URL,
    named_by_resort: false,
    notes:
      "BC River Forecast Centre automated snow weather station (OGL-BC 2.0); not run by the resort (§20.26).",
    resort_lat: s["resort_lat"],
    resort_lon: s["resort_lon"],
    resort_base_m: s["resort_base_m"],
    resort_top_m: s["resort_top_m"],
    station: { ...(s["station"] as Obj), network: "bc-asws", station_id: sid },
    history: true,
    metric: "DEPTH_GAIN",
    tz: "America/Vancouver",
    day: { tz: "America/Vancouver", ends_at: "08:00", label: "end" },
    units: "cm",
    decimal_comma: false,
    encoding: "utf8",
    markers: { zero: [], trace: [], missing: [], not_final: [] },
    max_daily_mm: 1000,
    max_hs_mm: 4000,
    allowed_hosts: [ASWS_HOST],
    endpoint: ASWS_ENDPOINT,
  };
}
export function aswsAutoEntry(o: { id: number; sid?: "3A20P" | "2F10P" }): Obj {
  const e = aswsEntry(o);
  e["settlement"] = "auto";
  e["parser"] = { engine: "bc-asws-sd@1", extract: { field: "SD" } };
  e["publish_lag_min"] = 240;
  delete e["notes"];
  return e;
}

/** A manual swob-bc-tran entry: Whitewater / Southridge 31321 (days end 08:00 America/Vancouver). */
export function tranEntry(o: { id: number }): Obj {
  return {
    id: o.id,
    key: `bc-tran-example-31321-${String(o.id)}`,
    status: "enabled",
    settlement: "manual",
    kind: "station",
    resort: "Whitewater",
    region: "Testland",
    name: "BC MoTI Southridge (31321)",
    publisher: TRAN_PUBLISHER,
    url: "https://dd.weather.gc.ca/today/observations/swob-ml/partners/bc-tran/",
    named_by_resort: false,
    notes: "BC Ministry of Transportation avalanche weather station via MSC SWOB-ML (§20.27).",
    resort_lat: 49.44023,
    resort_lon: -117.15824,
    resort_base_m: 1390,
    resort_top_m: 2060,
    station: {
      name: "Southridge",
      network: "swob-bc-tran",
      station_id: "31321",
      lat: 49.41778,
      lon: -117.16111,
      elevation_m: 1990,
      distance_km: 2.5,
    },
    history: true,
    metric: "DEPTH_GAIN",
    tz: "America/Vancouver",
    day: { tz: "America/Vancouver", ends_at: "08:00", label: "end" },
    units: "cm",
    decimal_comma: false,
    encoding: "utf8",
    markers: { zero: [], trace: [], missing: [], not_final: [] },
    max_daily_mm: 1000,
    max_hs_mm: 4000,
    allowed_hosts: [TRAN_HOST],
    endpoint: tranEndpoint("31321"),
  };
}
export function tranAutoEntry(o: { id: number }): Obj {
  const e = tranEntry(o);
  e["settlement"] = "auto";
  e["parser"] = { engine: "swob-bc-tran-depth@1", extract: { field: "snw_dpth" } };
  e["publish_lag_min"] = 180;
  delete e["notes"];
  return e;
}
export function bcDoc(entries: Obj[]): Doc {
  const d = swobDoc();
  d.sources.push(...entries);
  return d;
}
