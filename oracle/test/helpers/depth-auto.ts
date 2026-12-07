// Shared inputs for the automatic DEPTH_GAIN tests (docs/oracle.md §20.14). Written from the spec:
//  - auto twins of the real depth entries (410 Alyeska SNOTEL 1103, 411 Sounkyo JMA 12471) and of the SWOB fixture
//    entry 46 (CWIS), each with the §20.14.1 parser block, endpoint form and publish_lag_min, loaded by the REAL
//    loader (so the tests see the SourceEntry the checkers see);
//  - fake stations: a function "depth at instant t" turned into the exact bodies each network serves (SNOTEL hourly
//    CSV in fixed AKST, JMA 3-hour point JSON blocks in JST, SWOB-ML hourly XML in UTC);
//  - `checkerRound`: one fetch round exactly as §20.14.2 / §3.5 say a checker runs it (requests derived from the
//    SLOT, every body archived with slot_ms and clock_ok before parse, the parse stored on the round's first row,
//    then ONE pins.ingest with the other rows in ctx.with).
// Interface names that the spec leaves open come from .auto-depth-interfaces.md (dev notes, 2026-12-03).
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parse as parseYaml } from "yaml";
import { parserFor, type ParseResult, type RawResponse } from "../../src/adapter.ts";
import { openArchive, type Archive } from "../../src/archive.ts";
import { openPinStore, type IngestResult, type PinStore } from "../../src/pins.ts";
import type { MarketSpec, PinLookup } from "../../src/settle.ts";
import { loadSources, type SourceEntry } from "../../src/sources.ts";
import type { Snapshot } from "../../src/depth-snapshots.ts";
import { lockFor, writeDepthSources, swobDoc, type Doc, type Obj } from "./depth.ts";
import { ORACLE_ROOT, FIXTURES } from "./paths.ts";
import { makeTmpDir } from "./tmp.ts";
import { swobXml } from "./swob.ts";

export const MIN = 60_000;
export const HOUR = 3_600_000;
export const DAY = 86_400_000;
export const utc = (y: number, mo: number, d: number, h = 0, mi = 0, s = 0): number =>
  Date.UTC(y, mo - 1, d, h, mi, s);
export const sec = (ms: number): bigint => BigInt(ms / 1000);
export const sha = (s: string | Uint8Array): string => createHash("sha256").update(s).digest("hex");
/** `YYYY-MM-DDTHH:MMZ` (the §20.14.7 alert subject form). */
export const isoMin = (ms: number): string => `${new Date(ms).toISOString().slice(0, 16)}Z`;

// ------------------------------------------------------------------------------------------------ entries

/** Manual (hand) entries of oracle/sources.yaml that the markets 1 and 2 use. */
export const REAL_SNOTEL = 410;
export const REAL_JMA = 411;
/** Their automatic twins (D38: going automatic on the same station needs a new source id). */
export const AUTO_SNOTEL = 510;
export const AUTO_JMA = 511;
/** The SWOB fixture entry (46, CWIS) and its automatic twin. */
export const MANUAL_SWOB = 46;
export const AUTO_SWOB = 546;

export const SNOTEL_ENDPOINT =
  "https://wcc.sc.egov.usda.gov/reportGenerator/view_csv/customSingleStationReport/hourly/start_of_period/1103:AK:SNTL%7Cid=%22%22%7Cname/-48,0/SNWD::value";
export const JMA_ENDPOINT = "https://www.jma.go.jp/bosai/amedas/data/point/12471/YYYYMMDD_HH.json";
export const SWOB_ENDPOINT =
  "https://dd.weather.gc.ca/today/observations/swob-ml/YYYYMMDD/CWIS/YYYY-MM-DD-HH00-CWIS-AUTO-swob.xml";

/** §20.14.1 / R1: the pinned engine and field per network. */
export const PARSERS: Record<string, { engine: string; extract: { field: string } }> = {
  "nrcs-snotel": { engine: "snotel-hourly-depth@1", extract: { field: "SNWD" } },
  "jma-amedas": { engine: "jma-amedas-point@1", extract: { field: "snow" } },
  "eccc-swob": { engine: "swob-ml-depth@1", extract: { field: "avg_snw_dpth_pst5mts" } },
};

/** The real 410 and 411 entries of oracle/sources.yaml (fresh deep copies). */
export function realEntries(): { version: unknown; s410: Obj; s411: Obj } {
  const doc = parseYaml(readFileSync(join(ORACLE_ROOT, "sources.yaml"), "utf8")) as Doc;
  const get = (id: number): Obj => {
    const e = doc.sources.find((x) => x["id"] === id);
    if (e === undefined) throw new Error(`oracle/sources.yaml has no entry ${id}`);
    return structuredClone(e);
  };
  return { version: doc.version, s410: get(REAL_SNOTEL), s411: get(REAL_JMA) };
}

/** The automatic twin of a manual depth entry: new id and key, `settlement: auto`, parser, lag; nothing else. */
export function autoTwin(manual: Obj, id: number, over: Obj = {}): Obj {
  const e = structuredClone(manual);
  const network = (e["station"] as Obj)["network"] as string;
  const parser = PARSERS[network];
  if (parser === undefined) throw new Error(`no parser for ${network}`);
  Object.assign(e, {
    id,
    key: `${String(e["key"])}-auto`,
    settlement: "auto",
    parser: structuredClone(parser),
    publish_lag_min: 150,
    ...over,
  });
  delete e["fetch_at"];
  delete e["notes"];
  return e;
}

/**
 * The document of every automatic-depth test: 410, 411 (manual, as in oracle/sources.yaml), their auto twins 510
 * and 511, the SWOB fixture entry 46 (manual) and its auto twin 546, plus the admin fixture entries (depthDoc).
 */
export function autoDoc(): Doc {
  const doc = swobDoc();
  const { s410, s411 } = realEntries();
  const s46 = doc.sources.find((x) => x["id"] === MANUAL_SWOB)!;
  doc.sources.push(
    s410,
    s411,
    autoTwin(s410, AUTO_SNOTEL),
    autoTwin(s411, AUTO_JMA),
    autoTwin(s46, AUTO_SWOB, { endpoint: SWOB_ENDPOINT }),
  );
  return doc;
}

/** autoDoc() (or `doc`) written with its lock and loaded by the real loader. */
export function loadAuto(doc: Doc = autoDoc()): {
  sources: Map<number, SourceEntry>;
  paths: { sources: string; lock: string };
} {
  const paths = writeDepthSources(makeTmpDir("depth-auto-src"), doc, lockFor(doc));
  return { sources: loadSources(paths.sources, paths.lock), paths };
}

let cached: Map<number, SourceEntry> | null = null;
/** The loaded auto entries (510 SNOTEL, 511 JMA, 546 SWOB), cached per test process. */
export function autoEntries(): Map<number, SourceEntry> {
  cached ??= loadAuto().sources;
  return cached;
}
export const entry = (id: number): SourceEntry => {
  const e = autoEntries().get(id);
  if (e === undefined) throw new Error(`no entry ${id}`);
  return e;
};

// ------------------------------------------------------------------------------------------------ fake stations

/**
 * A station's truth: the published value at an hourly instant `t` (ms), in the source's units (SNOTEL inches,
 * JMA/SWOB cm), `null` = no value published for that hour (empty cell / no `snow` key / MSNG), or `undefined` =
 * the hour is absent from the payload altogether.
 */
export type Truth = (t: number) => number | null | undefined;

const p2 = (n: number): string => String(n).padStart(2, "0");

/** The real NRCS comment block of the SNOTEL 1103 fixture (everything before the column header). */
const SNOTEL_HEAD: string = (() => {
  const text = readFileSync(
    join(FIXTURES, "depth", "snotel-1103", "20261201T124912Z.body"),
    "utf8",
  );
  const i = text.indexOf("Date,Snow Depth (in)");
  if (i < 0) throw new Error("snotel fixture: no header");
  return text.slice(0, i);
})();

/** SNOTEL hourly CSV as served at `fetchedAt`: rows of the last 48 h (hours <= fetchedAt), AKST (UTC-9) wall time. */
export function snotelBody(truth: Truth, fetchedAt: number): string {
  const end = Math.floor(fetchedAt / HOUR) * HOUR;
  const rows: string[] = [];
  for (let t = end - 48 * HOUR; t <= end; t += HOUR) {
    const v = truth(t);
    if (v === undefined) continue;
    const w = new Date(t - 9 * HOUR);
    const stamp = `${w.getUTCFullYear()}-${p2(w.getUTCMonth() + 1)}-${p2(w.getUTCDate())} ${p2(w.getUTCHours())}:00`;
    rows.push(`${stamp},${v === null ? "" : String(v)}`);
  }
  return `${SNOTEL_HEAD}Date,Snow Depth (in)\n${rows.join("\n")}\n`;
}

/** The JST 3-hour block id `YYYYMMDD_HH` of a JMA point URL. */
export function jmaBlockOf(url: string): number {
  const m = /\/(\d{4})(\d{2})(\d{2})_(\d{2})\.json$/.exec(url);
  if (m === null) throw new Error(`not a JMA point url: ${url}`);
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4])) - 9 * HOUR;
}

/** JMA point JSON of the block starting at `blockMs` (UTC instant of its JST start), keys <= fetchedAt, 10-min grid. */
export function jmaBody(truth: Truth, blockMs: number, fetchedAt: number, station = 12471): string {
  const o: Record<string, unknown> = {};
  for (let t = blockMs; t < blockMs + 3 * HOUR && t <= fetchedAt; t += 10 * MIN) {
    const j = new Date(t + 9 * HOUR);
    const key = `${j.getUTCFullYear()}${p2(j.getUTCMonth() + 1)}${p2(j.getUTCDate())}${p2(j.getUTCHours())}${p2(j.getUTCMinutes())}00`;
    const row: Record<string, unknown> = {
      prefNumber: Math.floor(station / 1000),
      observationNumber: station % 1000,
      precipitation10m: [0.0, 0],
    };
    if (t % HOUR === 0) {
      const v = truth(t);
      if (v === undefined) continue;
      if (v !== null) row["snow"] = [v, 0];
    }
    o[key] = row;
  }
  return JSON.stringify(o);
}

/** The UTC hour (ms) a SWOB URL names. */
export function swobHourOf(url: string): number {
  const m = /\/(\d{4})-(\d{2})-(\d{2})-(\d{2})00-[A-Z]{4}-AUTO-swob\.xml$/.exec(url);
  if (m === null) throw new Error(`not a SWOB url: ${url}`);
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]));
}

/** A fake web for one station: the response to `url` fetched at `fetchedAt`. */
export function respond(
  src: SourceEntry,
  truth: Truth,
  url: string,
  fetchedAt: number,
): RawResponse {
  const net = src.station?.network;
  let body: string;
  let status = 200;
  let type = "text/plain;charset=UTF-8";
  if (net === "nrcs-snotel") body = snotelBody(truth, fetchedAt);
  else if (net === "jma-amedas") {
    body = jmaBody(truth, jmaBlockOf(url), fetchedAt);
    type = "application/json";
  } else if (net === "eccc-swob") {
    const h = swobHourOf(url);
    const v = truth(h);
    if (h > fetchedAt || v === undefined) {
      status = 404;
      body = "Not Found";
    } else body = swobXml(h, { value: v === null ? "MSNG" : String(v) });
    type = "application/xml";
  } else throw new Error(`no fake web for ${String(net)}`);
  const bytes = new Uint8Array(Buffer.from(body, "utf8"));
  return {
    url,
    final_url: url,
    status,
    headers: { "content-type": type },
    body: bytes,
    body_sha256: sha(bytes),
    fetched_at_ms: fetchedAt,
  };
}

// ------------------------------------------------------------------------------------------------ checker

export interface Checker {
  stateDir: string;
  archive: Archive;
  pins: PinStore;
}
export function freshChecker(label = "depth-checker", signerIndex = 0): Checker {
  const stateDir = makeTmpDir(label);
  return {
    stateDir,
    archive: openArchive(stateDir),
    pins: openPinStore(stateDir, { signerIndex, now: () => 0 }),
  };
}

export interface RoundOut {
  ids: number[];
  result: ParseResult;
  ing: IngestResult;
  urls: string[];
}

/** The URLs of the round for `slotMs` (the engine's own `requests`, slot-derived). */
export function roundUrls(src: SourceEntry, slotMs: number): string[] {
  const parser = parserFor(src);
  if (parser === null) throw new Error("manual entry");
  const iso = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
  return parser.requests(src, iso(slotMs - 14 * DAY), iso(slotMs), slotMs).map((r) => r.url);
}

/**
 * One checker fetch round (§20.14.2): requests from the slot, responses from `web` (default: the fake station
 * `truth`, each fetched `lagMs` after the slot, 1 s apart), archive every body, parse the round, ingest once.
 */
export function checkerRound(
  c: Checker,
  src: SourceEntry,
  slotMs: number,
  o: {
    truth?: Truth;
    web?: (url: string, fetchedAt: number) => RawResponse;
    lagMs?: number;
    clockOk?: boolean;
    cover?: (atMs: number) => boolean;
  } = {},
): RoundOut {
  const parser = parserFor(src);
  if (parser === null) throw new Error("manual entry");
  const urls = roundUrls(src, slotMs);
  const lag = o.lagMs ?? 5_000;
  const web =
    o.web ??
    ((u: string, at: number): RawResponse => {
      if (o.truth === undefined) throw new Error("checkerRound: truth or web needed");
      return respond(src, o.truth, u, at);
    });
  const responses = urls.map((u, i) => web(u, slotMs + lag + i * 1000));
  const clockOk = o.clockOk ?? true;
  const ids = responses.map((r) =>
    c.archive.recordFetch({ source_id: src.id, response: r, slot_ms: slotMs, clock_ok: clockOk }),
  );
  const result = parser.parse(src, responses);
  c.archive.setParse(ids[0]!, result, null);
  const ing = c.pins.ingest(src, c.archive, ids[0]!, {
    clockOk,
    learned: null,
    with: ids.slice(1),
    ...(o.cover === undefined ? {} : { cover: o.cover }),
  });
  return { ids, result, ing, urls };
}

/** The first burst slot of an anchor (a + 120 min, §20.14.2). */
export const burst = (a: number, k = 0): number => a + 120 * MIN + k * 15 * MIN;

/** Rebuilds the `Snapshot` of a depth parse (dev notes: rows Map(at_ms -> {mm, from: ""}), captured = capture_ms). */
export function snapshotOf(r: ParseResult): Snapshot {
  if (!r.ok || r.depth === undefined) throw new Error(`not a depth parse: ${JSON.stringify(r)}`);
  const d = r.depth;
  return {
    stamp: d.stamp,
    captured: d.capture_ms,
    files: [...d.files],
    rows: new Map(d.rows.map(([t, mm]) => [t, { mm, from: "" }])),
    times: new Set(d.times),
    dropped: d.dropped,
  };
}

// ------------------------------------------------------------------------------------------------ sqlite views

/** Rows of `anchor_pins` straight from pins.sqlite (the spec names the table and columns, §20.14.3). */
export function anchorRows(stateDir: string, sourceId?: number): Record<string, unknown>[] {
  const db = new DatabaseSync(join(stateDir, "pins.sqlite"), { readOnly: true });
  try {
    const q =
      sourceId === undefined
        ? db.prepare("SELECT * FROM anchor_pins ORDER BY source_id, anchor_ms")
        : db.prepare("SELECT * FROM anchor_pins WHERE source_id = ? ORDER BY anchor_ms");
    return sourceId === undefined ? q.all() : q.all(sourceId);
  } finally {
    db.close();
  }
}
export function tableColumns(stateDir: string, table: string): string[] {
  const db = new DatabaseSync(join(stateDir, "pins.sqlite"), { readOnly: true });
  try {
    return (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map(
      (r) => r.name,
    );
  } finally {
    db.close();
  }
}
export function sqlAll(
  stateDir: string,
  sql: string,
  ...args: (string | number)[]
): Record<string, unknown>[] {
  const db = new DatabaseSync(join(stateDir, "pins.sqlite"), { readOnly: true });
  try {
    return db.prepare(sql).all(...args);
  } finally {
    db.close();
  }
}

// ------------------------------------------------------------------------------------------------ markets

export const RULES_HASH = Uint8Array.from({ length: 32 }, (_, i) => i);
export const RULES_HEX = Buffer.from(RULES_HASH).toString("hex");

export function v4Spec(src: SourceEntry, ws: number, we: number, thresholdMm: number): MarketSpec {
  return {
    market: "DepthMkt1111111111111111111111111111111111",
    primary: src,
    backup: null,
    rulesHash: RULES_HASH,
    rules: "v4",
    thresholdMm,
    windowStart: sec(ws),
    windowEnd: sec(we),
  };
}
export const lookup = (pins: PinStore, closed = true): PinLookup => ({
  get: (s, d) => pins.get(s, d),
  primaryClosed: () => closed,
});

/** POWOBS/3 text (§20.3 item 8) written out by hand. */
export function powobs3(
  sourceId: number,
  rulesHex: string,
  days: [day: string, mm: number, src: number, start: number, end: number][],
): string {
  return `POWOBS/3\nsource_id=${sourceId}\nrules_hash=${rulesHex}\n${days.map((d) => `${d.join(",")}\n`).join("")}`;
}

/** D46: the day value of two anchors. */
export const rise = (start: number, end: number): number | null => {
  const g = Math.max(0, end - start);
  if (g > 1000) return null;
  return g >= 20 ? g : 0;
};

/** A step truth: depth `v(t)` given as [fromMs, value] steps (each value holds until the next step). */
export function steps(list: [number, number | null][]): Truth {
  const sorted = [...list].sort((a, b) => a[0] - b[0]);
  return (t: number) => {
    let v: number | null | undefined = undefined;
    for (const [from, x] of sorted) if (from <= t) v = x;
    return v;
  };
}
