// LWD Tirol / LWD Vorarlberg SMET depth reader test inputs (docs/oracle.md §20.23). Written from the spec only.
//
// Real samples (oracle/test/fixtures/depth/lwd-smet/, saved 2026-12-04 ~19:29Z; see README.md), each the gzip file
// exactly as served:
//   Tirol       (wiski.tirol.gv.at)  SAUL2, SGIG2, INAC2, TLAE2: 7 days, 10-min rows, nodata -777, UTC `Z`
//   Vorarlberg  (lawinen.at)         ZURS1, LANG1, LECH1 (HS all nodata): 7 days, 5-min rows, nodata -999
// The HS column differs per station (SAUL2 column 3, SGIG2 column 2, ZURS1 column 8): it is found by the header.
//
// Expected readings are computed HERE with decimal-string arithmetic (not the reader's code), and the §20.3 anchors
// of the real days were computed once with an independent script (python Decimal) and are listed in ANCHORS.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import type { RawResponse } from "../../src/adapter.ts";
import { swobDoc, type Doc, type Obj } from "./depth.ts";
import { FIXTURES } from "./paths.ts";

export const MIN = 60_000;
export const HOUR = 3_600_000;
export const DAY = 86_400_000;
export const utc = (y: number, mo: number, d: number, h = 0, mi = 0, s = 0): number =>
  Date.UTC(y, mo - 1, d, h, mi, s);

export const TIROL_HOST = "wiski.tirol.gv.at";
export const LAWINEN_HOST = "lawinen.at";
export const VOR_HOST = LAWINEN_HOST; // kept for entry host lists
/** The four services (§20.23): Tirol on wiski.tirol.gv.at; Vorarlberg, Salzburg, Oberösterreich on lawinen.at. */
export type Service = "tirol" | "vor" | "sbg" | "ooe";
export const TIROL: Service = "tirol";
export const VOR: Service = "vor";
export const SBG: Service = "sbg";
export const OOE: Service = "ooe";
export const SERVICES: Service[] = [TIROL, VOR, SBG, OOE];
export const HOST_OF: Record<Service, string> = {
  tirol: TIROL_HOST,
  vor: LAWINEN_HOST,
  sbg: LAWINEN_HOST,
  ooe: LAWINEN_HOST,
};
export const CADENCE_MS: Record<Service, number> = {
  tirol: 10 * MIN,
  vor: 5 * MIN,
  sbg: 10 * MIN,
  ooe: 10 * MIN,
};
export const NODATA: Record<Service, string> = {
  tirol: "-777",
  vor: "-999",
  sbg: "-999",
  ooe: "-999",
};

export const endpointOf = (service: Service, id: string): string =>
  service === "tirol"
    ? `https://wiski.tirol.gv.at/lawine/grafiken/smet/woche/${id}.smet.gz`
    : `https://lawinen.at/smet/${service}/woche/${id}.smet.gz`;

export const FIX_DIR = join(FIXTURES, "depth", "lwd-smet");
export const REAL: { id: string; service: Service; hsColumn: number }[] = [
  { id: "SAUL2", service: TIROL, hsColumn: 2 },
  { id: "SGIG2", service: TIROL, hsColumn: 1 },
  { id: "INAC2", service: TIROL, hsColumn: 2 },
  { id: "TLAE2", service: TIROL, hsColumn: 1 },
  { id: "ZURS1", service: VOR, hsColumn: 7 },
  { id: "LANG1", service: VOR, hsColumn: 6 },
  { id: "LECH1", service: VOR, hsColumn: 7 },
  { id: "ZWOE1", service: SBG, hsColumn: 7 },
  { id: "KATR1", service: OOE, hsColumn: 8 },
];
export const serviceOfId = (id: string): Service => REAL.find((r) => r.id === id)!.service;
/** The saved file, byte for byte as served (gzip). */
export const gzFixture = (id: string): Buffer => readFileSync(join(FIX_DIR, `${id}.smet.gz`));
/** The saved file's text (inflated by node:zlib, an independent implementation). */
export const textFixture = (id: string): string => gunzipSync(gzFixture(id)).toString("utf8");
/** The fetch time the tests assume for the real files (the files were saved at 19:29Z; newest row <= 19:20Z). */
export const REAL_FETCHED_AT = utc(2026, 12, 4, 19, 29);
export const gz = (text: string, level = 9): Buffer =>
  gzipSync(Buffer.from(text, "utf8"), { level });

// ------------------------------------------------------------------------------------------------ rows

export interface SmetRow {
  at_ms: number;
  /** the raw HS token (or the host's nodata) */
  hs: string;
  cols: string[];
}
/** The data rows of a SMET text as written: the time, the whole line's columns, and the HS token by the header. */
export function parseSmet(text: string): {
  header: Map<string, string>;
  fields: string[];
  rows: SmetRow[];
} {
  const lines = text.replaceAll("\r", "").split("\n");
  const at = lines.indexOf("[DATA]");
  const header = new Map<string, string>();
  for (const l of lines.slice(2, at)) {
    const m = /^([A-Za-z_][A-Za-z0-9_.]*)\s*=\s*(.*)$/.exec(l);
    if (m !== null) header.set(m[1]!, m[2]!);
  }
  const fields = (header.get("fields") ?? "").split(/\s+/);
  const hs = fields.indexOf("HS");
  const rows: SmetRow[] = [];
  for (const l of lines.slice(at + 1)) {
    if (l === "") continue;
    const cols = l.split(/\s+/);
    rows.push({ at_ms: Date.parse(cols[0]!), hs: cols[hs]!, cols });
  }
  return { header, fields, rows };
}

/** Whole mm of a non-negative decimal token in metres, by string arithmetic (independent of the reader). */
export function mmOfM(tok: string): number {
  const m = /^(\d+)(?:\.(\d+))?$/.exec(tok);
  if (m === null) throw new Error(`not a non-negative token: ${tok}`);
  return Number(m[1]) * 1000 + Number((m[2] ?? "").padEnd(3, "0").slice(0, 3));
}

/** The §20.3 anchors (08:00 Europe/Vienna = 07:00Z in winter) of the real files, from an independent script. */
export const ANCHORS: Record<string, [string, number, number][]> = {
  // [day, mm, n readings in 05:00Z..09:00Z]
  SAUL2: [
    ["2026-11-30", 733, 25],
    ["2026-12-01", 717, 25],
    ["2026-12-02", 698, 25],
    ["2026-12-03", 682, 25],
    ["2026-12-04", 670, 25],
  ],
  SGIG2: [
    ["2026-11-30", 432, 25],
    ["2026-12-01", 421, 25],
    ["2026-12-02", 412, 25],
    ["2026-12-03", 409, 25],
    ["2026-12-04", 406, 25],
  ],
  INAC2: [
    ["2026-11-30", 419, 25],
    ["2026-12-01", 401, 25],
    ["2026-12-02", 392, 25],
    ["2026-12-03", 382, 25],
    ["2026-12-04", 369, 25],
  ],
  TLAE2: [
    ["2026-11-30", 263, 21],
    ["2026-12-01", 243, 25],
    ["2026-12-02", 406, 25],
    ["2026-12-03", 382, 25],
    ["2026-12-04", 248, 25],
  ],
  ZURS1: [
    ["2026-11-30", 430, 49],
    ["2026-12-01", 400, 49],
    ["2026-12-02", 380, 49],
    ["2026-12-03", 370, 49],
    ["2026-12-04", 350, 49],
  ],
  ZWOE1: [
    ["2026-11-30", 180, 25],
    ["2026-12-01", 200, 25],
    ["2026-12-02", 190, 25],
    ["2026-12-03", 190, 25],
    ["2026-12-04", 170, 25],
  ],
  KATR1: [
    ["2026-11-30", 200, 25],
    ["2026-12-01", 190, 25],
    ["2026-12-02", 160, 25],
    ["2026-12-03", 170, 25],
    ["2026-12-04", 170, 25],
  ],
  LANG1: [
    ["2026-11-30", 490, 49],
    ["2026-12-01", 460, 49],
    ["2026-12-02", 440, 49],
    ["2026-12-03", 420, 49],
    ["2026-12-04", 400, 49],
  ],
};

// ------------------------------------------------------------------------------------------------ synthetic files

export interface SmetSpec {
  service: Service;
  id?: string;
  version?: "1.1" | "1.2";
  /** extra or replacement header lines after [HEADER], default: a typical header */
  header?: string[];
  fields?: string[];
  /** the data lines (already formatted), default: `rows` */
  lines?: string[];
  /** default 07:00Z..09:00Z grid, HS 0.5 m */
  from?: number;
  to?: number;
  hs?: (t: number) => string | undefined;
}
/** A SMET text in the real layout; one HS column among others. */
export function smetText(o: SmetSpec): string {
  const id = o.id ?? "SAUL2";
  const fields = o.fields ?? ["timestamp", "HS", "TA"];
  const header = o.header ?? [
    `station_id = ${id}`,
    `station_name = Test`,
    `nodata = ${NODATA[o.service]}`,
    `fields = ${fields.join(" ")}`,
    `units = ISO8601 ${fields
      .slice(1)
      .map((f) => (f === "HS" ? "m" : "1"))
      .join(" ")}`,
  ];
  const step = CADENCE_MS[o.service];
  const lines: string[] = [];
  if (o.lines === undefined) {
    const from = o.from ?? utc(2026, 12, 4, 4, 0);
    const to = o.to ?? utc(2026, 12, 4, 10, 0);
    for (let t = from; t <= to; t += step) {
      const v = (o.hs ?? (() => "0.5"))(t);
      if (v === undefined) continue;
      const cols = fields.map((f) =>
        f === "timestamp" ? stamp(t) : f === "HS" ? v : NODATA[o.service],
      );
      lines.push(cols.join(" "));
    }
  } else lines.push(...o.lines);
  return `SMET ${o.version ?? "1.2"} ASCII\n[HEADER]\n${header.join("\n")}\n[DATA]\n${lines.join("\n")}\n`;
}
export const stamp = (t: number): string => `${new Date(t).toISOString().slice(0, 19)}Z`;

// ------------------------------------------------------------------------------------------------ responses

export function rawResponse(
  body: Uint8Array,
  url: string,
  fetchedAt: number,
  o: { status?: number; contentType?: string; finalUrl?: string } = {},
): RawResponse {
  const b = Buffer.from(body);
  return {
    url,
    final_url: o.finalUrl ?? url,
    status: o.status ?? 200,
    headers: { "content-type": o.contentType ?? "application/x-gzip" },
    body: b,
    body_sha256: createHash("sha256").update(b).digest("hex"),
    fetched_at_ms: fetchedAt,
  };
}

// ------------------------------------------------------------------------------------------------ entries

export const TIROL_ID = 80; // manual, SAUL2 Ulmerhütte (St. Anton)
export const TIROL_AUTO_ID = 580; // its automatic twin
export const TIROL_HYBRID_ID = 581; // automatic with hand_fallback (§20.15)
export const VOR_ID = 82; // manual, ZURS1 Zürs Hexenboden
export const VOR_AUTO_ID = 582;
export const SBG_ID = 83; // manual, ZWOE1 (Postalm)
export const OOE_ID = 84; // manual, KATR1 (Postalm)
export const SBG_AUTO_ID = 583;
export const OOE_AUTO_ID = 584;
export const TIROL_PUBLISHER = "Land Tirol - LWD Tirol";
export const VOR_PUBLISHER = "LWD Vorarlberg / lawinen.at";
export const SBG_PUBLISHER = "LWD Salzburg / lawinen.at";
export const OOE_PUBLISHER = "LWD Oberösterreich / lawinen.at";
export const PARSER = { engine: "lwd-smet-hs@1", extract: { field: "HS" } };
export const CONSENT = { date: "2026-12-04", ref: "granted by phone to the owner, 2026-12-04" };

type Which = Service;
const BASE: Record<Which, Obj> = {
  tirol: {
    resort: "St. Anton am Arlberg",
    name: "LWD Tirol Ulmerhütte (SAUL2)",
    publisher: TIROL_PUBLISHER,
    url: "https://lawine.tirol.gv.at/",
    resort_lat: 47.1297,
    resort_lon: 10.2686,
    resort_base_m: 1304,
    resort_top_m: 2811,
    station: {
      name: "Ulmerhuette",
      network: "lwd-smet",
      station_id: "SAUL2",
      lat: 47.147023,
      lon: 10.211916,
      elevation_m: 2205,
      distance_km: 4.7,
    },
  },
  sbg: {
    resort: "Postalm",
    name: "LWD Salzburg Zwölferhorn Bergstation (ZWOE1)",
    publisher: SBG_PUBLISHER,
    url: "https://lawinen.at/",
    resort_lat: 47.7357,
    resort_lon: 13.4067,
    resort_base_m: 1050,
    resort_top_m: 1560,
    station: {
      name: "Zwoelferhorn Bergstation",
      network: "lwd-smet",
      station_id: "ZWOE1",
      lat: 47.74194444,
      lon: 13.35416667,
      elevation_m: 1487,
      distance_km: 4.0,
    },
  },
  ooe: {
    resort: "Postalm",
    name: "LWD Oberösterreich Katrin Bad Ischl (KATR1)",
    publisher: OOE_PUBLISHER,
    url: "https://lawinen.at/",
    resort_lat: 47.7357,
    resort_lon: 13.4067,
    resort_base_m: 1050,
    resort_top_m: 1560,
    station: {
      name: "Katrin Bad Ischl",
      network: "lwd-smet",
      station_id: "KATR1",
      lat: 47.6863,
      lon: 13.5831,
      elevation_m: 1420,
      distance_km: 14.3,
    },
  },
  vor: {
    resort: "Zürs am Arlberg",
    name: "LWD Vorarlberg Zürs Hexenboden (ZURS1)",
    publisher: VOR_PUBLISHER,
    url: "https://lawinen.at/",
    resort_lat: 47.1883,
    resort_lon: 10.1747,
    resort_base_m: 1720,
    resort_top_m: 2450,
    station: {
      name: "Zuers Hexenboden",
      network: "lwd-smet",
      station_id: "ZURS1",
      lat: 47.173592,
      lon: 10.170777,
      elevation_m: 1920,
      distance_km: 1.66,
    },
  },
};

/** A manual lwd-smet DEPTH_GAIN entry (days end 08:00 Europe/Vienna = 07:00Z in winter), with consent. */
export function lwdEntry(which: Which = "tirol", o: { id?: number } = {}): Obj {
  const b = structuredClone(BASE[which]);
  const st = b["station"] as Obj;
  const host = HOST_OF[which];
  const id = o.id ?? { tirol: TIROL_ID, vor: VOR_ID, sbg: SBG_ID, ooe: OOE_ID }[which];
  return {
    id,
    key: `lwd-smet-example-${String(st["station_id"]).toLowerCase()}-${String(id)}`,
    status: "enabled",
    settlement: "manual",
    kind: "station",
    resort: b["resort"],
    region: "Testland",
    name: b["name"],
    publisher: b["publisher"],
    url: b["url"],
    named_by_resort: false,
    notes:
      "Avalanche warning service station (consent by phone 2026-12-04); not run by the resort (§20.23).",
    resort_lat: b["resort_lat"],
    resort_lon: b["resort_lon"],
    resort_base_m: b["resort_base_m"],
    resort_top_m: b["resort_top_m"],
    station: st,
    history: true,
    metric: "DEPTH_GAIN",
    tz: "Europe/Vienna",
    day: { tz: "Europe/Vienna", ends_at: "08:00", label: "end" },
    units: "cm",
    decimal_comma: false,
    encoding: "utf8",
    markers: { zero: [], trace: [], missing: [], not_final: [] },
    max_daily_mm: 1000,
    max_hs_mm: 4000,
    allowed_hosts: [host],
    endpoint: endpointOf(which, String(st["station_id"])),
    consent: structuredClone(CONSENT),
  };
}
export function lwdAutoEntry(which: Which = "tirol", o: { id?: number } = {}): Obj {
  const e = lwdEntry(which, {
    id:
      o.id ?? { tirol: TIROL_AUTO_ID, vor: VOR_AUTO_ID, sbg: SBG_AUTO_ID, ooe: OOE_AUTO_ID }[which],
  });
  e["settlement"] = "auto";
  e["parser"] = structuredClone(PARSER);
  e["publish_lag_min"] = 180;
  delete e["notes"];
  return e;
}
export function lwdHybridEntry(o: { id?: number } = {}): Obj {
  const e = lwdAutoEntry("tirol", { id: o.id ?? TIROL_HYBRID_ID });
  e["hand_fallback"] = true;
  return e;
}
/** swobDoc() plus the given entries (default: the Tirol manual and auto entries). */
export function lwdDoc(entries: Obj[] = [lwdEntry(), lwdAutoEntry()]): Doc {
  const d = swobDoc();
  d.sources.push(...entries);
  return d;
}
