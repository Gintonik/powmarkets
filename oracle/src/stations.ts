// Fast station setup: formats, bookmarks and their checks (docs/oracle.md §21; D54-D59; O42-O48).
// Pure: no network and no file writes (it reads format and region files). It imports only adapter.ts, the
// engines, sources.ts parsing helpers and text.ts, never pins, settle, signer, keyd or keeper code (O42). The
// recorder, `station-setup` and `sync-stations` all run these same checks.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { ENGINES } from "./adapter.ts";
import type { Parser, ParseErrorKind, ParseResult, RawResponse } from "./adapter.ts";
import { stampInstantMs } from "./engines/common.ts";
import { metadataReader } from "./engines/json-path/v1.ts";
import {
  STATION_DEPTH_ENGINES,
  depthSeries,
  fixedOffsetSeconds,
  offsetAtMs,
} from "./engines/station-depth/v1.ts";
import { parseYamlPlain } from "./sources.ts";
import type { Network, SourceEntry } from "./sources.ts";
import { textProblem } from "./text.ts";

// ---------------------------------------------------------------- types

type Obj = Record<string, unknown>;
export interface StationFormat {
  version: 1;
  name: string;
  rev: number;
  /** `<name>@<rev>` */
  id: string;
  title: string;
  networks: string[];
  measures: "depth" | "new_snow";
  engine: string;
  extract: Obj;
  report?: { field: string; stamp: string };
  station_id: { pattern: string; max_len: number };
  hosts: string[];
  data_url: string;
  page_url: string | null;
  page_hosts: string[];
  metadata: { url: string; engine: string; extract: Obj } | null;
  units: "cm" | "mm" | "in" | "m";
  decimal_comma: boolean;
  encoding: string;
  markers: { zero: string[]; trace: string[]; missing: string[]; not_final: string[] };
  max_mm: number;
  time: { payload: "utc" | "offset" | "network_fixed" | "station_fixed"; network_tz?: string };
  day?: { tz: string; ends_at: string; label: "end" | "start" };
  anchor_tz: string[];
  schedule: { fetch_at?: string[]; every_min?: number };
  settle_ok: boolean;
}

export interface Bookmark {
  v: 1;
  bookmark_id: number;
  format: string;
  station_id: string;
  name: string;
  network: string;
  data_url: string;
  page_url: string | null;
  lat: number;
  lon: number;
  elevation_m: number;
  resort: string;
  region: string;
  resort_lat: number;
  resort_lon: number;
  distance_km: number;
  data_tz: string | null;
  anchor_tz: string;
  metadata: { method: "network" | "manual"; url: string; checked_at: string };
  status: "display" | "settle";
  source_id: number | null;
  from_pick: { storm_id: string; run_time_utc: string; n: number } | null;
  created_at: string;
}

export interface BookmarkCtx {
  file: string;
  formats: ReadonlyMap<string, StationFormat>;
  sourceIds: ReadonlySet<number>;
  retired: ReadonlySet<number>;
  accepted: readonly Bookmark[];
  /** Enabled sources.yaml id -> station_setup.bookmark_sha256 (§21.8 item 3). */
  settleHashes: ReadonlyMap<number, string>;
}

export type Reason =
  | "name"
  | "json"
  | "schema"
  | "id"
  | "format"
  | "network"
  | "station_id"
  | "url"
  | "host"
  | "data_url"
  | "tz"
  | "region"
  | "distance"
  | "duplicate"
  | "status"
  | "robots"
  | "cap";

export type Verdict =
  { ok: true; bookmark: Bookmark; sha256: string } | { ok: false; reason: Reason; detail: string };

export const MAX_BOOKMARKS = 200;
export const MAX_PER_RESORT = 3;
export const MAX_DISTANCE_KM = 30;
export const BOOKMARK_MAX_BYTES = 4096;
export const FORMAT_MAX_BYTES = 16 * 1024;
export const LABEL_DISPLAY = "unverified station, display only" as const;
export const LABEL_SETTLE = "settlement station, display copy" as const;

const GENERIC_ENGINES: ReadonlySet<string> = new Set([
  "json-path@1",
  "html-fields@1",
  "text-regex@1",
]);
const NETWORK_OF: Record<string, Network> = {
  "meteoswiss-nime@1": "meteoswiss",
  "geosphere-klima@1": "geosphere",
  "meteofrance-quot@1": "meteofrance",
  "jma-etrn@1": "jma",
  "acis-stndata@1": "noaa-acis",
  "depth-nrcs-snotel@1": "nrcs-snotel",
  "depth-jma-amedas@1": "jma-amedas",
  "depth-eccc-swob@1": "eccc-swob",
  "depth-nwac@1": "nwac",
  "depth-slf-imis@1": "slf-imis",
  "depth-suedtirol-meteo@1": "suedtirol-meteo",
  "depth-geosphere-tawes@1": "geosphere-tawes",
  "depth-lwd-bayern@1": "lwd-bayern",
  "depth-arpav@1": "arpav",
  "depth-lwd-smet@1": "lwd-smet",
  "depth-swob-bc-tran@1": "swob-bc-tran",
  "depth-avalanche-canada@1": "avalanche-canada",
  "depth-meteofrance-obs@1": "meteofrance-obs",
};
const engineKnown = (id: string): boolean => ENGINES.has(id) || STATION_DEPTH_ENGINES.has(id);

/**
 * The parser of a station entry (§21.4 `stationEntry`): a settlement engine or a station-only depth engine
 * (§21.1). Only the display path uses it; the settlement registry (adapter.ts `parserFor`) never reaches the
 * depth engines.
 */
export function stationParserFor(src: SourceEntry): Parser {
  if (src.parser === undefined) throw new Error(`source ${String(src.id)}: no parser`);
  const def = ENGINES.get(src.parser.engine) ?? STATION_DEPTH_ENGINES.get(src.parser.engine);
  if (def === undefined) throw new Error(`engine ${src.parser.engine} is not registered`);
  return def.create(src.parser.extract);
}

/** The ids of a `retired.json` text (`{"v":1,"ids":[integers]}`), or why it is unusable. */
export function retiredIds(text: string): number[] | string {
  let j: unknown;
  try {
    j = JSON.parse(text);
  } catch {
    return "not JSON";
  }
  if (!isObj(j) || j["v"] !== 1 || !Array.isArray(j["ids"]) || Object.keys(j).length !== 2)
    return 'not {"v":1,"ids":[...]}';
  const out: number[] = [];
  for (const id of j["ids"] as unknown[]) {
    if (typeof id !== "number" || !Number.isInteger(id) || id < 900000 || id > 999999)
      return "an id is not an integer 900000..999999";
    out.push(id);
  }
  return out;
}

/** Text from a bookmark, a PICK or a page, made safe for a log or refusal line: no Cc/Cf, at most 80 characters. */
export function safeText(s: string, max = 80): string {
  const t = Array.from(s.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "?"));
  return t.length <= max ? t.join("") : `${t.slice(0, max).join("")}...`;
}

const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const sha256Hex = (b: Uint8Array): string => createHash("sha256").update(b).digest("hex");
const chars = (s: string): number => Array.from(s).length;

// ---------------------------------------------------------------- text, zones, URLs (§21.4)

const BAD_TEXT_CHARS = /[<>"`\\]/;
/** Why `s` is not a §21.4 text of 1..max characters, or null. */
function textRuleProblem(s: unknown, max: number): string | null {
  if (typeof s !== "string") return "is not a string";
  if (s === "") return "is empty";
  if (chars(s) > max) return `is longer than ${String(max)} characters`;
  const p = textProblem(s);
  if (p !== null) return p;
  if (BAD_TEXT_CHARS.test(s)) return 'contains one of < > " ` \\';
  return null;
}

function zoneValid(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}
/** An Area/City IANA zone (not UTC, not Etc/*). */
function areaZone(tz: unknown): tz is string {
  return (
    typeof tz === "string" &&
    /^[A-Z][A-Za-z_]+(\/[A-Za-z0-9_+-]+)+$/.test(tz) &&
    !tz.startsWith("Etc/") &&
    zoneValid(tz)
  );
}
/** A fixed-offset zone a station may keep its clock in: UTC or Etc/GMT±N. */
function fixedZone(tz: unknown): tz is string {
  return typeof tz === "string" && /^(UTC|Etc\/GMT[+-](?:[0-9]|1[0-4]))$/.test(tz) && zoneValid(tz);
}

const LOCAL_SUFFIXES = [
  ".localhost",
  ".local",
  ".internal",
  ".lan",
  ".home.arpa",
  ".arpa",
  ".test",
  ".example",
  ".invalid",
  ".onion",
];
const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/;

/**
 * §21.4 URL rules 1-7. Null when `text` is accepted for a host in `hosts`; else the rule (1..7) and why. When
 * several rules fail the reported one follows §21.12a item 1: scheme, user info, IP literal, local name,
 * non-ASCII or IDN host, port, host not listed, path or template.
 */
export function urlProblem(
  text: string,
  hosts: readonly string[],
): { rule: number; detail: string } | null {
  const no = (rule: number, detail: string): { rule: number; detail: string } => ({
    rule,
    detail: safeText(detail),
  });
  if (text.length > 300) return no(1, "longer than 300 characters");
  for (const ch of text) {
    const c = ch.codePointAt(0) ?? 0;
    if (c < 0x21 || c > 0x7e) return no(1, "not printable ASCII (0x21-0x7E)");
  }
  if (text.includes("\\")) return no(1, "contains a backslash");
  if (!text.startsWith("https://")) return no(2, "the scheme is not https:");
  const rest = text.slice("https://".length);
  const authEnd = rest.search(/[/?#]/);
  const authority = authEnd < 0 ? rest : rest.slice(0, authEnd);
  if (authority.includes("@")) return no(3, "user name or password in the URL");
  if (text.includes("#")) return no(3, "fragment in the URL");
  if (authority.startsWith("[")) return no(4, "IP literal");
  const colon = authority.lastIndexOf(":");
  const host = colon < 0 ? authority : authority.slice(0, colon);
  const port = colon < 0 ? null : authority.slice(colon + 1);
  if (host !== host.toLowerCase()) return no(2, "upper-case host (not the parser's own form)");
  let parsed: URL | null = null;
  try {
    parsed = new URL(text);
  } catch {
    parsed = null;
  }
  if (parsed !== null && (IPV4.test(parsed.hostname) || IPV4.test(host)))
    return no(4, "IPv4 address");
  if (host === "localhost" || LOCAL_SUFFIXES.some((s) => host.endsWith(s)))
    return no(6, "local or special-use name");
  const labels = host.split(".");
  const shape =
    labels.length >= 2 &&
    labels.length <= 10 &&
    host.length <= 253 &&
    labels.every(
      (l) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(l) && !l.startsWith("xn--"),
    ) &&
    /^[a-z]+$/.test(labels[labels.length - 1] ?? "");
  if (!shape) return no(5, "host is not 2-10 labels of [a-z0-9-] ending in an alphabetic label");
  if (port !== null) return no(3, "port in the URL");
  if (!hosts.includes(host)) return no(7, `host ${host} is not in the allowed list`);
  if (parsed === null || parsed.href !== text) return no(2, "not the URL parser's own form");
  return null;
}

// ---------------------------------------------------------------- templates

const PLACEHOLDERS = [
  "{id}",
  "{id_lower}",
  "{id_upper}",
  "{block3h}",
  "{hour_utc}",
  "{nwac_from}",
  "{nwac_to}",
  "{sued_from}",
  "{sued_to}",
  "{tawes_from}",
  "{tawes_to}",
] as const;
/** Placeholders only a data_url may use (they expand per round, not per station). */
const ROUND_PLACEHOLDERS: ReadonlySet<string> = new Set([
  "{block3h}",
  "{hour_utc}",
  "{nwac_from}",
  "{nwac_to}",
  "{sued_from}",
  "{sued_to}",
  "{tawes_from}",
  "{tawes_to}",
]);
const SAMPLE_TAWES_ISO = "2026-01-01T00:00";
const SAMPLE_ISO = "2026-01-01T00%3A00%3A00.000Z";
/**
 * §20.18: the round's 32 h window (to = the hour of `ms`, from = to - 32 h) as ISO UTC with `:` as `%3A`. This
 * duplicates depth-snapshots.ts nwacWindowIso on purpose: O42 lets stations.ts import only adapter.ts, the engines,
 * sources.ts and text.ts, so it cannot import the shared depth modules. Keep the two in step (a test compares them).
 */
function nwacWindowIso(ms: number): { from: string; to: string } {
  const to = Math.floor(ms / 3_600_000) * 3_600_000;
  const iso = (t: number): string => new Date(t).toISOString().replace(/:/g, "%3A");
  return { from: iso(to - 32 * 3_600_000), to: iso(to) };
}
const SAMPLE_YMD = "20260101";
/**
 * §20.21: the round's window as YYYYMMDD in Europe/Rome (from = the date of ms - 32 h, to = the date of ms plus one
 * day). This duplicates depth-snapshots.ts suedtirolWindowDates on purpose (O42, as nwacWindowIso). Keep in step.
 */
function suedWindow(ms: number): { from: string; to: string } {
  const day = (t: number): number =>
    Math.floor((t + offsetAtMs("Europe/Rome", t) * 1000) / 86_400_000);
  const ymd = (d: number): string =>
    new Date(d * 86_400_000).toISOString().slice(0, 10).replace(/-/g, "");
  return { from: ymd(day(ms - 32 * 3_600_000)), to: ymd(day(ms) + 1) };
}
/**
 * §20.20: the TAWES round's 32 h window (to = the hour of `ms`, from = to - 32 h) as `YYYY-MM-DDTHH:MM` UTC. Same
 * duplication and reason as nwacWindowIso (a test compares it with depth-snapshots.ts tawesWindowIso).
 */
function tawesWindowIso(ms: number): { from: string; to: string } {
  const to = Math.floor(ms / 3_600_000) * 3_600_000;
  const iso = (t: number): string => new Date(t).toISOString().slice(0, 16);
  return { from: iso(to - 32 * 3_600_000), to: iso(to) };
}
const SAMPLE_ID = "Ab1:2-3";
const SAMPLE_BLOCK = "20260101_00";
const SAMPLE_HOUR = "20260101/Ab1:2-3/2026-01-01-0000";
/** The hourly files of one round for `{hour_utc}` (§20.11): the current UTC hour and the 5 before it. */
export const HOUR_FILES_PER_ROUND = 6;

/** Why a URL template is bad (placeholders), or null. `{block3h}` and `{hour_utc}` are for data URLs only. */
function templateProblem(tpl: string, allowBlock: boolean): string | null {
  let rest = tpl;
  for (const p of PLACEHOLDERS) {
    if (ROUND_PLACEHOLDERS.has(p) && !allowBlock) {
      if (rest.includes(p)) return `${p} is only for a data_url`;
      continue;
    }
    rest = rest.split(p).join("");
  }
  if (/[{}]/.test(rest)) return "unknown placeholder or stray brace";
  const authEnd = tpl.slice("https://".length).search(/[/?#]/);
  const authority =
    authEnd < 0
      ? tpl.slice("https://".length)
      : tpl.slice("https://".length, "https://".length + authEnd);
  if (authority.includes("{")) return "a placeholder in the host";
  return null;
}

/**
 * Expands the placeholders; `{block3h}` / `{hour_utc}` are replaced only when `block` / `hour` is given (else they
 * stay literal). `{hour_utc}` is the path piece `YYYYMMDD/<id>/YYYY-MM-DD-HH00` of one UTC hour (§20.11); the
 * template adds `-<id>-AUTO-swob.xml`.
 */
export function expandTemplate(
  tpl: string,
  id: string,
  block?: string,
  hour?: string,
  win?: { from: string; to: string },
  sued?: { from: string; to: string },
  tawesWin?: { from: string; to: string },
): string {
  let out = tpl
    .split("{id_lower}")
    .join(id.toLowerCase())
    .split("{id_upper}")
    .join(id.toUpperCase())
    .split("{id}")
    .join(id);
  if (block !== undefined) out = out.split("{block3h}").join(block);
  if (hour !== undefined) out = out.split("{hour_utc}").join(hour.split("<id>").join(id));
  if (win !== undefined)
    out = out.split("{nwac_from}").join(win.from).split("{nwac_to}").join(win.to);
  if (sued !== undefined)
    out = out.split("{sued_from}").join(sued.from).split("{sued_to}").join(sued.to);
  if (tawesWin !== undefined)
    out = out.split("{tawes_from}").join(tawesWin.from).split("{tawes_to}").join(tawesWin.to);
  return out;
}
const usesBlock = (tpl: string): boolean => tpl.includes("{block3h}");
export const usesHour = (tpl: string): boolean => tpl.includes("{hour_utc}");
/** §20.21: `{sued_from}` / `{sued_to}` = the round's South Tyrol window as YYYYMMDD; one URL per round. */
export const usesSuedWindow = (tpl: string): boolean =>
  tpl.includes("{sued_from}") || tpl.includes("{sued_to}");
/** §20.18: `{nwac_from}` / `{nwac_to}` = the round's 32 h window as ISO with `:` encoded; one URL per round. */
export const usesWindow = (tpl: string): boolean =>
  tpl.includes("{nwac_from}") || tpl.includes("{nwac_to}");

/** §20.20: `{tawes_from}` / `{tawes_to}` = the round's 32 h window as `YYYY-MM-DDTHH:MM` UTC; one URL per round. */
export const usesTawesWindow = (tpl: string): boolean =>
  tpl.includes("{tawes_from}") || tpl.includes("{tawes_to}");

/** The URL piece of the UTC hour that holds `ms`, `back` hours earlier: `YYYYMMDD/<id>/YYYY-MM-DD-HH00`. */
function hourPiece(ms: number, back: number): string {
  const b = new Date(Math.floor(ms / 3_600_000) * 3_600_000 - back * 3_600_000);
  const p = (n: number, w = 2): string => String(n).padStart(w, "0");
  const y = p(b.getUTCFullYear(), 4);
  const mo = p(b.getUTCMonth() + 1);
  const d = p(b.getUTCDate());
  return `${y}${mo}${d}/<id>/${y}-${mo}-${d}-${p(b.getUTCHours())}00`;
}

/** A data URL with its `{block3h}` / `{hour_utc}` sample-filled, for checks that need a concrete URL. */
export const probeUrl = (u: string): string =>
  u
    .split("{block3h}")
    .join(SAMPLE_BLOCK)
    .split("{hour_utc}")
    .join(SAMPLE_HOUR)
    .split("{nwac_from}")
    .join(SAMPLE_ISO)
    .split("{nwac_to}")
    .join(SAMPLE_ISO)
    .split("{sued_from}")
    .join(SAMPLE_YMD)
    .split("{sued_to}")
    .join(SAMPLE_YMD)
    .split("{tawes_from}")
    .join(SAMPLE_TAWES_ISO)
    .split("{tawes_to}")
    .join(SAMPLE_TAWES_ISO);

/** The expanded data_url a bookmark must carry (`{block3h}` left as written). */
export const expectedDataUrl = (f: StationFormat, stationId: string): string =>
  expandTemplate(f.data_url, stationId);

/**
 * The URLs of one request round (§21.12a item 12): the template with {id}, {id_lower}, {id_upper} expanded; with
 * {block3h} (the 3-hour block stamp YYYYMMDD_HH, HH = floor(hour/3)*3, read in `tz`) the previous and the current
 * block, else one URL. With {hour_utc} (§20.11) the last 6 UTC hours, oldest first, the current hour last. Pure.
 */
export function expandUrls(tpl: string, o: { id: string; tz: string; now_ms: number }): string[] {
  if (usesWindow(tpl))
    return [expandTemplate(tpl, o.id, undefined, undefined, nwacWindowIso(o.now_ms))];
  if (usesSuedWindow(tpl))
    return [expandTemplate(tpl, o.id, undefined, undefined, undefined, suedWindow(o.now_ms))];
  if (usesTawesWindow(tpl))
    return [
      expandTemplate(
        tpl,
        o.id,
        undefined,
        undefined,
        undefined,
        undefined,
        tawesWindowIso(o.now_ms),
      ),
    ];
  if (usesHour(tpl))
    return Array.from({ length: HOUR_FILES_PER_ROUND }, (_, i) =>
      expandTemplate(tpl, o.id, undefined, hourPiece(o.now_ms, HOUR_FILES_PER_ROUND - 1 - i)),
    );
  if (!usesBlock(tpl)) return [expandTemplate(tpl, o.id)];
  const off = offsetAtMs(o.tz, o.now_ms);
  const block = (back: number): string => {
    const local = new Date(o.now_ms + off * 1000);
    const start =
      Date.UTC(
        local.getUTCFullYear(),
        local.getUTCMonth(),
        local.getUTCDate(),
        Math.floor(local.getUTCHours() / 3) * 3,
      ) -
      back * 3 * 3_600_000;
    const b = new Date(start);
    const p = (n: number, w = 2): string => String(n).padStart(w, "0");
    return `${p(b.getUTCFullYear(), 4)}${p(b.getUTCMonth() + 1)}${p(b.getUTCDate())}_${p(b.getUTCHours())}`;
  };
  return [1, 0].map((back) => expandTemplate(tpl, o.id, block(back)));
}

/** The URLs of one round for a bookmark (the block zone is the format's network_tz). */
export const requestUrls = (f: StationFormat, stationId: string, nowMs: number): string[] =>
  expandUrls(f.data_url, { id: stationId, tz: f.time.network_tz ?? "UTC", now_ms: nowMs });

// ---------------------------------------------------------------- formats (§21.1)

const FORMAT_KEYS = [
  "version",
  "name",
  "rev",
  "title",
  "networks",
  "measures",
  "engine",
  "extract",
  "report",
  "station_id",
  "hosts",
  "data_url",
  "page_url",
  "page_hosts",
  "metadata",
  "units",
  "decimal_comma",
  "encoding",
  "markers",
  "max_mm",
  "time",
  "day",
  "anchor_tz",
  "schedule",
  "settle_ok",
];
const FORMAT_REQUIRED = [
  "version",
  "name",
  "rev",
  "title",
  "networks",
  "measures",
  "engine",
  "extract",
  "station_id",
  "hosts",
  "data_url",
  "page_hosts",
  "metadata",
  "units",
  "max_mm",
  "time",
  "anchor_tz",
  "schedule",
  "settle_ok",
];

function keysProblem(
  o: Obj,
  allowed: readonly string[],
  required: readonly string[],
): string | null {
  for (const k of Object.keys(o))
    if (!allowed.includes(k)) return `unknown key ${JSON.stringify(k)}`;
  for (const k of required) if (!(k in o)) return `missing key ${JSON.stringify(k)}`;
  return null;
}

/** Why a station-id pattern is refused (§21.1 `station_id`), or null. Bounded quantifiers only, no `.`. */
function idPatternProblem(pat: string): string | null {
  if (!pat.startsWith("^") || !pat.endsWith("$") || pat.endsWith("\\$") || pat.length < 3)
    return "not anchored ^...$";
  const body = pat.slice(1, -1);
  const bare = /[A-Za-z0-9:_-]/;
  let i = 0;
  let atom: "none" | "plain" | "group" = "none";
  let depth = 0;
  while (i < body.length) {
    const c = body.charAt(i);
    if (c === "[") {
      const close = body.indexOf("]", i + 1);
      if (close < 0) return "unclosed [";
      const cls = body.slice(i + 1, close);
      if (cls === "" || cls.startsWith("^")) return "a negated or empty class";
      if (
        !/^(?:[A-Za-z0-9:_.]|\\d|\\-|\\\.|[A-Za-z0-9]-[A-Za-z0-9])+$/.test(cls) &&
        !/^[A-Za-z0-9:_.-]+$/.test(cls)
      )
        return "a class holds characters outside [A-Za-z0-9:_.-]";
      i = close + 1;
      atom = "plain";
    } else if (c === "\\") {
      const n = body.charAt(i + 1);
      if ((n !== "d" && !".-:_".includes(n)) || n === "") return `escape \\${n} is not allowed`;
      i += 2;
      atom = "plain";
    } else if (c === "(") {
      if (body.charAt(i + 1) === "?") {
        if (body.charAt(i + 2) !== ":") return "only (?: groups";
        i += 3;
      } else i += 1;
      depth++;
      atom = "none";
    } else if (c === ")") {
      depth--;
      if (depth < 0) return "unbalanced )";
      i += 1;
      atom = "group";
    } else if (c === "|") {
      i += 1;
      atom = "none";
    } else if (c === "{") {
      const m = /^\{(\d{1,2})(?:,(\d{1,2}))?\}/.exec(body.slice(i));
      if (m === null) return "an unbounded or malformed {m,n}";
      if (atom === "none") return "a quantifier with nothing to repeat";
      if (atom === "group") return "a quantified group";
      i += m[0].length;
    } else if (c === "?") {
      if (atom !== "plain") return "a quantifier on a group or nothing";
      i += 1;
    } else if (bare.test(c)) {
      i += 1;
      atom = "plain";
    } else return `character ${JSON.stringify(c)} is not allowed (no . ^ $ * + / or spaces)`;
  }
  if (depth !== 0) return "unbalanced (";
  try {
    new RegExp(pat);
  } catch {
    return "not a valid regular expression";
  }
  return null;
}

/** `{id}` may appear only as the whole value of an `anchors` entry. */
function idPlaceProblem(v: unknown): string | null {
  if (typeof v === "string") return v.includes("{id") ? "{id} outside an anchor value" : null;
  if (Array.isArray(v)) {
    for (const x of v) {
      const p = idPlaceProblem(x);
      if (p !== null) return p;
    }
  } else if (isObj(v)) {
    for (const [k, x] of Object.entries(v)) {
      if (k === "anchors" && isObj(x)) {
        for (const [ak, av] of Object.entries(x)) {
          if (ak.includes("{id")) return "{id} in an anchor path";
          if (typeof av === "string" ? av.includes("{id") && av !== "{id}" : false)
            return "{id} outside an anchor value";
        }
        continue;
      }
      const p = idPlaceProblem(x);
      if (p !== null) return p;
    }
  }
  return null;
}

function listOfTexts(v: unknown, min: number, max: number, maxLen: number): string | null {
  if (!Array.isArray(v) || v.length < min || v.length > max)
    return `must be a list of ${String(min)}-${String(max)}`;
  for (const x of v) {
    const p = textRuleProblem(x, maxLen);
    if (p !== null) return `entry ${JSON.stringify(x)} ${p}`;
  }
  return null;
}

function hostListProblem(v: unknown, min: number, max: number): string | null {
  if (!Array.isArray(v) || v.length < min || v.length > max)
    return `must be a list of ${String(min)}-${String(max)} hosts`;
  const seen = new Set<string>();
  for (const h of v) {
    if (typeof h !== "string") return "a host is not text";
    const p = urlProblem(`https://${h}/`, [h]);
    if (p !== null) return `host ${JSON.stringify(h)}: rule ${String(p.rule)}: ${p.detail}`;
    if (seen.has(h)) return `host ${h} is listed twice`;
    seen.add(h);
  }
  return null;
}

function templateUrlProblem(
  tpl: unknown,
  hosts: readonly string[],
  allowBlock: boolean,
): string | null {
  if (typeof tpl !== "string") return "is not text";
  const t = templateProblem(tpl, allowBlock);
  if (t !== null) return t;
  const url = expandTemplate(
    tpl,
    SAMPLE_ID,
    SAMPLE_BLOCK,
    SAMPLE_HOUR,
    { from: SAMPLE_ISO, to: SAMPLE_ISO },
    { from: SAMPLE_YMD, to: SAMPLE_YMD },
    { from: SAMPLE_TAWES_ISO, to: SAMPLE_TAWES_ISO },
  );
  const p = urlProblem(url, hosts);
  return p === null ? null : `rule ${String(p.rule)}: ${p.detail}`;
}

function parseFormat(file: string, text: string): StationFormat {
  const bad = (why: string): never => {
    throw new Error(`format ${file}: ${why}`);
  };
  let doc: unknown;
  try {
    doc = parseYamlPlain(text);
  } catch (e) {
    return bad(e instanceof Error ? e.message : String(e));
  }
  if (!isObj(doc)) return bad("not a mapping");
  const kp = keysProblem(doc, FORMAT_KEYS, FORMAT_REQUIRED);
  if (kp !== null) bad(kp);
  const d = doc;
  if (d["version"] !== 1) bad("version must be 1");
  const name = d["name"];
  if (typeof name !== "string" || !/^[a-z][a-z0-9-]{1,30}$/.test(name)) bad("bad name");
  if (`${String(name)}.yaml` !== file) bad(`name ${String(name)} differs from the file name`);
  const rev = d["rev"];
  if (typeof rev !== "number" || !Number.isInteger(rev) || rev < 1)
    bad("rev must be an integer >= 1");
  const tp = textRuleProblem(d["title"], 100);
  if (tp !== null) bad(`title ${tp}`);
  const np = listOfTexts(d["networks"], 1, 8, 64);
  if (np !== null) bad(`networks ${np}`);
  const measures = d["measures"];
  if (measures !== "depth" && measures !== "new_snow") bad("measures must be depth or new_snow");
  const engine = d["engine"];
  if (typeof engine !== "string" || !engineKnown(engine))
    bad(`engine ${String(engine)} is not registered`);
  const generic = GENERIC_ENGINES.has(String(engine));
  const extract = d["extract"];
  if (!isObj(extract)) bad("extract must be a mapping");
  const ip = idPlaceProblem(extract);
  if (ip !== null) bad(`extract: ${ip}`);
  try {
    (ENGINES.get(String(engine)) ?? STATION_DEPTH_ENGINES.get(String(engine)))?.create(
      extract as Obj,
    );
  } catch (e) {
    bad(e instanceof Error ? e.message : String(e));
  }
  let report: StationFormat["report"];
  if ("report" in d) {
    const r = d["report"];
    if (!generic) bad("report is only for a generic engine");
    if (
      !isObj(r) ||
      keysProblem(r, ["field", "stamp"], ["field", "stamp"]) !== null ||
      r["field"] !== "value" ||
      r["stamp"] !== "stamp"
    )
      bad('report must be {field: "value", stamp: "stamp"}');
    report = { field: "value", stamp: "stamp" };
  } else if (generic && measures === "depth")
    bad("a depth format on a generic engine needs a report block");
  if (generic && measures === "depth") {
    const st = (extract as Obj)["stamp"];
    if (!isObj(st) || typeof st["format"] !== "string")
      bad("a depth report needs extract.stamp.format");
  }
  const sid = d["station_id"];
  if (!isObj(sid) || keysProblem(sid, ["pattern", "max_len"], ["pattern", "max_len"]) !== null)
    bad("station_id needs exactly pattern and max_len");
  const sidO = sid as Obj;
  const ml = sidO["max_len"];
  if (typeof ml !== "number" || !Number.isInteger(ml) || ml < 1 || ml > 32)
    bad("station_id.max_len must be 1..32");
  if (typeof sidO["pattern"] !== "string") bad("station_id.pattern must be text");
  const pp = idPatternProblem(String(sidO["pattern"]));
  if (pp !== null) bad(`station_id.pattern: ${pp}`);
  const hp = hostListProblem(d["hosts"], 1, 3);
  if (hp !== null) bad(`hosts ${hp}`);
  const hosts = d["hosts"] as string[];
  const php = hostListProblem(d["page_hosts"], 1, 5);
  if (php !== null) bad(`page_hosts ${php}`);
  const pageHosts = d["page_hosts"] as string[];
  const du = templateUrlProblem(d["data_url"], hosts, true);
  if (du !== null) bad(`data_url ${du}`);
  const dataUrl = d["data_url"] as string;
  if (!PLACEHOLDERS.slice(0, 3).some((p) => dataUrl.includes(p)))
    bad("data_url has no {id} placeholder");
  let pageUrl: string | null = null;
  if (d["page_url"] !== undefined && d["page_url"] !== null) {
    const pu = templateUrlProblem(d["page_url"], pageHosts, false);
    if (pu !== null) bad(`page_url ${pu}`);
    pageUrl = d["page_url"] as string;
  }
  let metadata: StationFormat["metadata"] = null;
  const md = d["metadata"];
  if (md !== null) {
    if (
      !isObj(md) ||
      keysProblem(md, ["url", "engine", "extract"], ["url", "engine", "extract"]) !== null
    )
      bad("metadata must be null or exactly {url, engine, extract}");
    const m = md as Obj;
    const mu = templateUrlProblem(m["url"], [...hosts, ...pageHosts], false);
    if (mu !== null) bad(`metadata.url ${mu}`);
    if (m["engine"] !== "json-path@1")
      bad("metadata.engine must be json-path@1 (the only metadata reader)");
    if (!isObj(m["extract"])) bad("metadata.extract must be a mapping");
    const mp = idPlaceProblem(m["extract"]);
    if (mp !== null) bad(`metadata.extract: ${mp}`);
    try {
      metadataReader(m["extract"] as Obj);
    } catch (e) {
      bad(e instanceof Error ? e.message : String(e));
    }
    metadata = { url: m["url"] as string, engine: "json-path@1", extract: m["extract"] as Obj };
  }
  const units = d["units"];
  if (units !== "cm" && units !== "mm" && units !== "in" && units !== "m")
    bad("units must be cm, mm, in or m");
  // §20.22: m (metres) only for the Meteo-France observation format, whose `sss` is in metres
  if (units === "m" && d["engine"] !== "depth-meteofrance-obs@1")
    bad("units m is only for the depth-meteofrance-obs@1 engine");
  const dc = (d["decimal_comma"] ?? false) as unknown;
  if (typeof dc !== "boolean") bad("decimal_comma must be a boolean");
  const enc = d["encoding"] ?? "utf-8";
  if (enc !== "utf-8" && enc !== "utf8" && enc !== "latin1")
    bad("encoding must be utf-8 or latin1");
  let markers = {
    zero: [] as string[],
    trace: [] as string[],
    missing: [] as string[],
    not_final: [] as string[],
  };
  if ("markers" in d) {
    const mk = d["markers"];
    const keys = ["zero", "trace", "missing", "not_final"];
    if (!isObj(mk) || keysProblem(mk, keys, keys) !== null)
      bad("markers needs exactly zero, trace, missing, not_final");
    for (const k of keys) {
      const l = (mk as Obj)[k];
      if (!Array.isArray(l) || l.some((x) => typeof x !== "string"))
        bad(`markers.${k} must be a list of text`);
    }
    markers = mk as typeof markers;
  }
  const maxMm = d["max_mm"];
  const cap = measures === "depth" ? 8000 : 2000;
  if (typeof maxMm !== "number" || !Number.isInteger(maxMm) || maxMm < 1 || maxMm > cap)
    bad(`max_mm must be an integer 1..${String(cap)}`);
  const time = d["time"];
  if (!isObj(time) || keysProblem(time, ["payload", "network_tz"], ["payload"]) !== null)
    bad("time needs payload (and network_tz)");
  const tm = time as Obj;
  const payload = tm["payload"];
  if (!["utc", "offset", "network_fixed", "station_fixed"].includes(String(payload)))
    bad("time.payload is not known");
  if (payload === "network_fixed") {
    if (
      typeof tm["network_tz"] !== "string" ||
      !(
        areaZone(tm["network_tz"]) ||
        (fixedZone(tm["network_tz"]) && tm["network_tz"] !== "UTC")
      ) ||
      fixedOffsetSeconds(tm["network_tz"]) === null
    )
      bad(
        "time.network_tz must be a fixed-offset zone (an IANA Area/City zone, or Etc/GMT±N; not UTC)",
      );
  } else if ("network_tz" in tm) bad("time.network_tz only with network_fixed");
  if (usesBlock(dataUrl) && payload !== "network_fixed")
    bad("{block3h} needs time.payload network_fixed");
  if (usesHour(dataUrl) && payload !== "utc") bad("{hour_utc} needs time.payload utc");
  if (usesWindow(dataUrl) && payload !== "utc")
    bad("{nwac_from} / {nwac_to} need time.payload utc");
  if (usesWindow(dataUrl) && !(dataUrl.includes("{nwac_from}") && dataUrl.includes("{nwac_to}")))
    bad("{nwac_from} and {nwac_to} go together");
  if (usesSuedWindow(dataUrl) && payload !== "offset")
    bad("{sued_from} / {sued_to} need time.payload offset");
  if (
    usesSuedWindow(dataUrl) &&
    !(dataUrl.includes("{sued_from}") && dataUrl.includes("{sued_to}"))
  )
    bad("{sued_from} and {sued_to} go together");
  if (usesWindow(dataUrl) && usesTawesWindow(dataUrl))
    bad("{nwac_*} and {tawes_*} placeholders cannot be mixed in one data_url");
  if (usesTawesWindow(dataUrl) && payload !== "utc")
    bad("{tawes_from} / {tawes_to} need time.payload utc");
  if (
    usesTawesWindow(dataUrl) &&
    !(dataUrl.includes("{tawes_from}") && dataUrl.includes("{tawes_to}"))
  )
    bad("{tawes_from} and {tawes_to} go together");
  let day: StationFormat["day"];
  if (measures === "new_snow") {
    const dy = d["day"];
    if (
      !isObj(dy) ||
      keysProblem(dy, ["tz", "ends_at", "label"], ["tz", "ends_at", "label"]) !== null
    )
      bad("a new_snow format needs day {tz, ends_at, label}");
    const dd = dy as Obj;
    const tz = dd["tz"];
    if (typeof tz !== "string" || !(tz === "station" ? payload === "station_fixed" : zoneValid(tz)))
      bad("day.tz is not a zone (or station without station_fixed)");
    if (typeof dd["ends_at"] !== "string" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(dd["ends_at"]))
      bad("day.ends_at must be HH:MM");
    if (dd["label"] !== "end" && dd["label"] !== "start") bad("day.label must be end or start");
    day = {
      tz: tz as string,
      ends_at: dd["ends_at"] as string,
      label: dd["label"] as "end" | "start",
    };
  } else if ("day" in d) bad("a depth format has no day block");
  const az = d["anchor_tz"];
  if (!Array.isArray(az) || az.length < 1 || az.length > 20 || !az.every(areaZone))
    bad("anchor_tz must be a list of IANA zones");
  const sch = d["schedule"];
  if (!isObj(sch) || keysProblem(sch, ["fetch_at", "every_min"], []) !== null)
    bad("schedule needs fetch_at or every_min");
  const s = sch as Obj;
  if ("fetch_at" in s === "every_min" in s)
    bad("schedule needs exactly one of fetch_at, every_min");
  if ("fetch_at" in s) {
    const f = s["fetch_at"];
    if (
      !Array.isArray(f) ||
      f.length < 1 ||
      f.length > 4 ||
      !f.every((x) => typeof x === "string" && /^([01]\d|2[0-3]):[0-5]\dZ$/.test(x))
    )
      bad("fetch_at must be 1-4 HH:MMZ");
  } else {
    const e = s["every_min"];
    if (typeof e !== "number" || !Number.isInteger(e) || e < 30 || e > 360)
      bad("every_min must be an integer 30..360");
  }
  const so = d["settle_ok"];
  if (typeof so !== "boolean") bad("settle_ok must be a boolean");
  if (so === true && generic) bad("settle_ok true needs a network code engine");

  return {
    version: 1,
    name: name as string,
    rev: rev as number,
    id: `${String(name)}@${String(rev)}`,
    title: d["title"] as string,
    networks: d["networks"] as string[],
    measures: measures as "depth" | "new_snow",
    engine: engine as string,
    extract: extract as Obj,
    ...(report === undefined ? {} : { report }),
    station_id: { pattern: String(sidO["pattern"]), max_len: ml as number },
    hosts,
    data_url: dataUrl,
    page_url: pageUrl,
    page_hosts: pageHosts,
    metadata,
    units: units as "cm" | "mm" | "in" | "m",
    decimal_comma: dc as boolean,
    encoding: enc === "latin1" ? "latin1" : "utf8",
    markers,
    max_mm: maxMm as number,
    time: {
      payload: payload as StationFormat["time"]["payload"],
      ...(payload === "network_fixed" ? { network_tz: tm["network_tz"] as string } : {}),
    },
    ...(day === undefined ? {} : { day }),
    anchor_tz: az as string[],
    schedule: s,
    settle_ok: so as boolean,
  };
}

/** Loads every `<name>.yaml` of `dir` (D55: once, at start). Any bad file refuses the whole directory. */
export function loadFormats(dir: string): Map<string, StationFormat> {
  const out = new Map<string, StationFormat>();
  const nets = new Map<string, string>();
  for (const file of readdirSync(dir).sort()) {
    if (!file.endsWith(".yaml")) continue;
    const p = join(dir, file);
    const st = statSync(p);
    if (!st.isFile()) continue;
    if (st.size > FORMAT_MAX_BYTES) throw new Error(`format ${file}: larger than 16 KiB`);
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(readFileSync(p));
    } catch {
      throw new Error(`format ${file}: not valid UTF-8`);
    }
    if (text.startsWith("﻿")) throw new Error(`format ${file}: starts with a BOM`);
    const f = parseFormat(file, text);
    if (out.has(f.id)) throw new Error(`format ${file}: duplicate ${f.id}`);
    for (const n of f.networks) {
      const k = n.trim().toLowerCase();
      const other = nets.get(k);
      if (other !== undefined)
        throw new Error(`format ${file}: network ${JSON.stringify(n)} is also in ${other}`);
      nets.set(k, file);
    }
    out.set(f.id, f);
  }
  return out;
}

/** The format a PICK network name maps to (§21.1 `networks`, trimmed, case-insensitive), or undefined. */
export function formatForNetwork(
  formats: ReadonlyMap<string, StationFormat>,
  network: string,
): StationFormat | undefined {
  const k = network.trim().toLowerCase();
  for (const f of formats.values())
    if (f.networks.some((n) => n.trim().toLowerCase() === k)) return f;
  return undefined;
}

export const stationIdOk = (f: StationFormat, id: string): boolean =>
  id.length <= f.station_id.max_len && new RegExp(f.station_id.pattern).test(id);

// ---------------------------------------------------------------- stationEntry (§21.4)

/** The zone the payload's clock readings are in. */
export function payloadTz(f: StationFormat, dataTz: string | null): string {
  if (f.time.payload === "station_fixed") return dataTz ?? "UTC";
  if (f.time.payload === "network_fixed") return f.time.network_tz ?? "UTC";
  return "UTC";
}

function withId(v: unknown, id: string): unknown {
  if (Array.isArray(v)) return v.map((x) => withId(x, id));
  if (!isObj(v)) return v;
  const o: Obj = {};
  for (const [k, x] of Object.entries(v)) {
    if (k === "anchors" && isObj(x))
      o[k] = Object.fromEntries(Object.entries(x).map(([ak, av]) => [ak, av === "{id}" ? id : av]));
    else o[k] = withId(x, id);
  }
  return o;
}

/**
 * The display-only SourceEntry the engine needs (§21.4): endpoint, allowed_hosts, units, markers, day, max_daily_mm
 * and the station block come ONLY from the format and the bookmark's station (O43). The D21/D47 placement checks
 * are skipped (they apply at promotion). Deterministic.
 */
export function stationEntry(f: StationFormat, b: Bookmark): SourceEntry {
  const depth = f.measures === "depth";
  const tz = payloadTz(f, b.data_tz);
  const dayTz = f.day === undefined ? tz : f.day.tz === "station" ? (b.data_tz ?? "UTC") : f.day.tz;
  const day =
    f.day === undefined
      ? { tz, ends_at: "00:00", label: "end" as const }
      : { tz: dayTz, ends_at: f.day.ends_at, label: f.day.label };
  const entry: SourceEntry = {
    id: b.bookmark_id,
    key: `station-${String(b.bookmark_id)}`,
    status: "enabled",
    kind: "station",
    resort: b.resort,
    region: b.region,
    name: b.name,
    publisher: b.network,
    url: b.page_url ?? expectedDataUrl(f, b.station_id),
    metric: depth ? "DEPTH_GAIN" : "HN_SUM",
    ...(depth ? { max_hs_mm: f.max_mm } : {}),
    tz: b.anchor_tz,
    day,
    ...(f.report === undefined
      ? {}
      : {
          report: {
            field: f.report.field,
            stamp: f.report.stamp,
            tz,
            stamp_window: ["00:00", "23:59"] as [string, string],
            stamp_kind: "full" as const,
          },
        }),
    units: f.units,
    decimal_comma: f.decimal_comma,
    encoding: f.encoding,
    markers: {
      zero: [...f.markers.zero],
      trace: [...f.markers.trace],
      missing: [...f.markers.missing],
      not_final: [...f.markers.not_final],
    },
    max_daily_mm: f.max_mm,
    allowed_hosts: [...f.hosts],
    endpoint: expectedDataUrl(f, b.station_id),
    settlement: "auto",
    parser: { engine: f.engine as never, extract: withId(f.extract, b.station_id) as Obj },
    station: {
      name: b.name,
      network: (NETWORK_OF[f.engine] ?? b.network) as Network,
      station_id: b.station_id,
      lat: b.lat,
      lon: b.lon,
      elevation_m: b.elevation_m,
      distance_km: b.distance_km,
      ...(f.engine === "depth-nrcs-snotel@1" && b.data_tz !== null ? { data_tz: b.data_tz } : {}),
    },
  };
  return entry;
}

// ---------------------------------------------------------------- reading a station

export interface DepthPoint {
  at_ms: number;
  mm: number;
}
export type StationRead =
  | { ok: true; kind: "depth"; readings: DepthPoint[]; stamp: string }
  | {
      ok: true;
      kind: "new_snow";
      day: string;
      mm: number;
      period: "day" | "24h";
      stamp: string | null;
    }
  | { ok: true; kind: "none"; reason: string }
  | { ok: false; error: ParseErrorKind; detail: string };

const isoZ = (ms: number): string => `${new Date(ms).toISOString().slice(0, 19)}Z`;

/** Parses the responses of one round for this station with its format's engine (pure). */
export function readStation(
  f: StationFormat,
  b: Bookmark,
  entry: SourceEntry,
  responses: RawResponse[],
): StationRead {
  const bad = (error: ParseErrorKind, detail: string): StationRead => ({
    ok: false,
    error,
    detail,
  });
  if (f.measures === "depth" && STATION_DEPTH_ENGINES.has(f.engine)) {
    const s = depthSeries(f.engine, entry, responses);
    if ("ok" in s) return bad(s.error, s.detail);
    const last = s.readings[s.readings.length - 1];
    if (last === undefined)
      return { ok: true, kind: "none", reason: "no valid reading in the body" };
    return { ok: true, kind: "depth", readings: s.readings, stamp: isoZ(last.at_ms) };
  }
  let result: ParseResult;
  try {
    result = stationParserFor(entry).parse(entry, responses);
  } catch (e) {
    return bad("schema", e instanceof Error ? e.message : String(e));
  }
  if (!result.ok) return bad(result.error, result.detail);
  if (f.measures === "depth") {
    const d = result.days[0];
    if (d === undefined)
      return { ok: true, kind: "none", reason: "the stamp is not in the day window" };
    if ("missing" in d) return { ok: true, kind: "none", reason: `value ${d.reason}` };
    const stamp = result.stamp ?? "";
    const fmt = (f.extract["stamp"] as Obj | undefined)?.["format"];
    const at = typeof fmt === "string" ? stampInstantMs(payloadTz(f, b.data_tz), fmt, stamp) : null;
    if (at === null) return bad("date", "the reading time cannot be read from the stamp");
    return { ok: true, kind: "depth", readings: [{ at_ms: at, mm: d.mm }], stamp };
  }
  let newest: { day: string; mm: number } | null = null;
  for (const d of result.days) {
    if ("missing" in d || !d.final) continue;
    if (newest === null || d.day > newest.day) newest = { day: d.day, mm: d.mm };
  }
  if (newest === null) return { ok: true, kind: "none", reason: "no final day with a value" };
  return {
    ok: true,
    kind: "new_snow",
    day: newest.day,
    mm: newest.mm,
    period: entry.report?.field !== undefined ? "24h" : "day",
    stamp: typeof result.stamp === "string" ? result.stamp : null,
  };
}

/** The station's name, position and height from the network's own list (§21.6 step 3). */
export function readMetadata(
  f: StationFormat,
  stationId: string,
  bodyText: string,
): { name: string; lat: number; lon: number; elevation_m: number } | string {
  if (f.metadata === null) return "the format has no metadata block";
  const r = metadataReader(f.metadata.extract)(bodyText, stationId);
  if (typeof r === "string") return r;
  const lat = Number(r.lat);
  const lon = Number(r.lon);
  const el = Number(r.elevation_m);
  if (!Number.isFinite(lat) || lat < -90 || lat > 90) return "lat is out of range";
  if (!Number.isFinite(lon) || lon < -180 || lon > 180) return "lon is out of range";
  if (!Number.isFinite(el) || el < -500 || el > 9000) return "elevation is out of range";
  return {
    name: r.name,
    lat: Math.round(lat * 1e6) / 1e6,
    lon: Math.round(lon * 1e6) / 1e6,
    elevation_m: Math.round(el),
  };
}

// ---------------------------------------------------------------- bookmarks (§21.2, §21.4)

class Num {
  readonly text: string;
  constructor(text: string) {
    this.text = text;
  }
  get v(): number {
    return Number(this.text);
  }
}
class JsonErr extends Error {}

/** Strict JSON: no duplicate keys, numbers kept as written. */
function strictJson(text: string): unknown {
  let i = 0;
  const ws = (): void => {
    while (i < text.length && " \t\n\r".includes(text.charAt(i))) i++;
  };
  const str = (): string => {
    const start = i;
    i++;
    while (i < text.length && text.charAt(i) !== '"') {
      if (text.charCodeAt(i) < 32) throw new JsonErr("control character in a string");
      i += text.charAt(i) === "\\" ? 2 : 1;
    }
    if (i >= text.length) throw new JsonErr("unterminated string");
    i++;
    return JSON.parse(text.slice(start, i)) as string;
  };
  const val = (depth: number): unknown => {
    if (depth > 8) throw new JsonErr("nesting too deep");
    ws();
    const c = text.charAt(i);
    if (c === '"') return str();
    if (c === "{") {
      i++;
      const o: Obj = {};
      ws();
      if (text.charAt(i) === "}") {
        i++;
        return o;
      }
      for (;;) {
        ws();
        if (text.charAt(i) !== '"') throw new JsonErr("key expected");
        const k = str();
        ws();
        if (text.charAt(i) !== ":") throw new JsonErr(": expected");
        i++;
        if (Object.hasOwn(o, k)) throw new JsonErr(`duplicate key ${JSON.stringify(k)}`);
        o[k] = val(depth + 1);
        ws();
        const d = text.charAt(i++);
        if (d === "}") return o;
        if (d !== ",") throw new JsonErr(", or } expected");
      }
    }
    if (c === "[") {
      i++;
      const a: unknown[] = [];
      ws();
      if (text.charAt(i) === "]") {
        i++;
        return a;
      }
      for (;;) {
        a.push(val(depth + 1));
        ws();
        const d = text.charAt(i++);
        if (d === "]") return a;
        if (d !== ",") throw new JsonErr(", or ] expected");
      }
    }
    for (const [lit, v] of [
      ["true", true],
      ["false", false],
      ["null", null],
    ] as const)
      if (text.startsWith(lit, i)) {
        i += lit.length;
        return v;
      }
    const m = /^-?[0-9]+(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/.exec(text.slice(i));
    if (m === null) throw new JsonErr("unexpected character");
    i += m[0].length;
    return new Num(m[0]);
  };
  const v = val(0);
  ws();
  if (i !== text.length) throw new JsonErr("trailing characters");
  return v;
}

const TS = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})Z$/;
function tsOk(s: unknown, withSeconds = true): boolean {
  if (typeof s !== "string") return false;
  const m = (withSeconds ? TS : /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?Z$/).exec(s);
  if (m === null) return false;
  const [y, mo, d, h, mi, se] = [m[1], m[2], m[3], m[4], m[5], m[6] ?? "00"].map(Number) as [
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  const t = new Date(Date.UTC(y, mo - 1, d, h, mi, se));
  return (
    t.getUTCFullYear() === y &&
    t.getUTCMonth() === mo - 1 &&
    t.getUTCDate() === d &&
    h < 24 &&
    mi < 60 &&
    se < 60
  );
}

function haversineKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const r = (x: number): number => (x * Math.PI) / 180;
  const a =
    Math.sin(r(lat2 - lat1) / 2) ** 2 +
    Math.cos(r(lat1)) * Math.cos(r(lat2)) * Math.sin(r(lon2 - lon1) / 2) ** 2;
  return 2 * 6371.0088 * Math.asin(Math.min(1, Math.sqrt(a)));
}
export const distanceKm = haversineKm;

const BOOKMARK_KEYS = [
  "v",
  "bookmark_id",
  "format",
  "station_id",
  "name",
  "network",
  "data_url",
  "page_url",
  "lat",
  "lon",
  "elevation_m",
  "resort",
  "region",
  "resort_lat",
  "resort_lon",
  "distance_km",
  "data_tz",
  "anchor_tz",
  "metadata",
  "status",
  "source_id",
  "from_pick",
  "created_at",
];

/** The bookmark with numbers read, or why its shape is wrong (reason `schema`). */
function schemaCheck(o: Obj): Bookmark | string {
  const kp = keysProblem(o, BOOKMARK_KEYS, BOOKMARK_KEYS);
  if (kp !== null) return kp;
  const num = (
    k: string,
    min: number,
    max: number,
    int: boolean,
    dec?: number,
  ): number | string => {
    const x = o[k];
    if (!(x instanceof Num)) return `${k} is not a number`;
    return numCheck(k, x, min, max, int, dec);
  };
  const out: Obj = {};
  const nums: [string, number, number, boolean, number?][] = [
    ["v", 1, 1, true],
    ["bookmark_id", 900000, 999999, true],
    ["lat", -90, 90, false, 6],
    ["lon", -180, 180, false, 6],
    ["elevation_m", -500, 9000, true],
    ["resort_lat", -90, 90, false, 6],
    ["resort_lon", -180, 180, false, 6],
    ["distance_km", 0, 20040, false, 3],
  ];
  for (const [k, a, b, i, d] of nums) {
    const r = num(k, a, b, i, d);
    if (typeof r === "string") return r;
    out[k] = r;
  }
  for (const [k, max] of [
    ["name", 64],
    ["network", 64],
    ["resort", 64],
    ["region", 64],
  ] as const) {
    const p = textRuleProblem(o[k], max);
    if (p !== null) return `${k} ${p}`;
    out[k] = o[k];
  }
  if (typeof o["format"] !== "string" || !/^[a-z][a-z0-9-]{1,30}@[0-9]{1,4}$/.test(o["format"]))
    return "format is not <name>@<rev>";
  if (!areaZone(o["anchor_tz"])) return "anchor_tz is not an IANA Area/City zone";
  for (const k of ["format", "station_id", "data_url", "anchor_tz"]) {
    if (typeof o[k] !== "string" || o[k] === "") return `${k} is not text`;
    out[k] = o[k];
  }
  if (o["page_url"] !== null && typeof o["page_url"] !== "string")
    return "page_url is not text or null";
  out["page_url"] = o["page_url"];
  if (o["data_tz"] !== null && typeof o["data_tz"] !== "string")
    return "data_tz is not text or null";
  out["data_tz"] = o["data_tz"];
  const md = o["metadata"];
  if (
    !isObj(md) ||
    keysProblem(md, ["method", "url", "checked_at"], ["method", "url", "checked_at"]) !== null
  )
    return "metadata needs exactly method, url, checked_at";
  if (md["method"] !== "network" && md["method"] !== "manual")
    return "metadata.method must be network or manual";
  if (typeof md["url"] !== "string" || !tsOk(md["checked_at"]))
    return "metadata.url or checked_at is wrong";
  out["metadata"] = { method: md["method"], url: md["url"], checked_at: md["checked_at"] };
  if (o["status"] !== "display" && o["status"] !== "settle")
    return "status must be display or settle";
  out["status"] = o["status"];
  if (o["source_id"] === null) out["source_id"] = null;
  else {
    const r = num("source_id", 0, 65535, true);
    if (typeof r === "string") return r;
    out["source_id"] = r;
  }
  const fp = o["from_pick"];
  if (fp === null) out["from_pick"] = null;
  else {
    if (
      !isObj(fp) ||
      keysProblem(fp, ["storm_id", "run_time_utc", "n"], ["storm_id", "run_time_utc", "n"]) !== null
    )
      return "from_pick needs exactly storm_id, run_time_utc, n";
    const sp = textRuleProblem(fp["storm_id"], 100);
    if (sp !== null) return `from_pick.storm_id ${sp}`;
    if (!tsOk(fp["run_time_utc"], false)) return "from_pick.run_time_utc is not a time";
    const n = fp["n"];
    if (!(n instanceof Num) || typeof numCheck("n", n, 1, 3, true) === "string")
      return "from_pick.n must be 1..3";
    out["from_pick"] = { storm_id: fp["storm_id"], run_time_utc: fp["run_time_utc"], n: n.v };
  }
  if (!tsOk(o["created_at"])) return "created_at is not YYYY-MM-DDTHH:MM:SSZ";
  out["created_at"] = o["created_at"];
  return out as unknown as Bookmark;
}

function numCheck(
  k: string,
  x: Num,
  min: number,
  max: number,
  int: boolean,
  dec?: number,
): number | string {
  if (!/^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/.test(x.text)) return `${k} is not a plain number`;
  if (/^-0(?:\.0+)?$/.test(x.text)) return `${k} is -0`;
  const v = x.v;
  if (!Number.isFinite(v) || v < min || v > max)
    return `${k} is outside ${String(min)}..${String(max)}`;
  if (int && !/^-?[0-9]+$/.test(x.text)) return `${k} is not an integer`;
  if (dec !== undefined) {
    // at most `dec` decimals; the tolerance absorbs float noise of a computed value (40.861000000000004)
    const scaled = v * 10 ** dec;
    if (Math.abs(scaled - Math.round(scaled)) > 1e-4)
      return `${k} has more than ${String(dec)} decimals`;
  }
  return v;
}

/**
 * The §21.4 checks of one bookmark file (pure). `bytes` are the exact file bytes (sha256 is of them). Reasons
 * are the `sync-stations` refusal reasons; the order of the checks follows §21.4.
 */
export function checkBookmark(bytes: Uint8Array, ctx: BookmarkCtx): Verdict {
  const no = (reason: Reason, detail: string): Verdict => ({
    ok: false,
    reason,
    detail: safeText(detail),
  });
  if (!/^9[0-9]{5}\.json$/.test(ctx.file))
    return no("name", `file name ${ctx.file} is not 9nnnnn.json`);
  if (bytes.length > BOOKMARK_MAX_BYTES)
    return no("name", `file is larger than ${String(BOOKMARK_MAX_BYTES)} bytes`);
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return no("json", "not valid UTF-8");
  }
  if (text.startsWith("﻿")) return no("json", "starts with a BOM");
  if (text.includes("\r")) return no("json", "contains CR (LF line ends only)");
  let raw: unknown;
  try {
    raw = strictJson(text);
  } catch (e) {
    return no("json", e instanceof Error ? e.message : "not JSON");
  }
  if (!isObj(raw)) return no("json", "not a JSON object");
  const parsed = schemaCheck(raw);
  if (typeof parsed === "string") return no("schema", parsed);
  const b = parsed;
  if (ctx.file !== `${String(b.bookmark_id)}.json`)
    return no("id", `bookmark_id ${String(b.bookmark_id)} differs from the file name`);
  if (ctx.retired.has(b.bookmark_id)) return no("id", "the id is retired (never reused)");
  if (ctx.sourceIds.has(b.bookmark_id)) return no("id", "the id is a sources.yaml id");
  if (ctx.accepted.some((a) => a.bookmark_id === b.bookmark_id)) return no("id", "duplicate id");
  const f = ctx.formats.get(b.format);
  if (f === undefined) return no("format", `unknown format ${b.format}`);
  const net = b.network.trim().toLowerCase();
  if (!f.networks.some((n) => n.trim().toLowerCase() === net))
    return no("network", `network ${b.network} is not one of ${f.id}'s`);
  if (!stationIdOk(f, b.station_id))
    return no(
      "station_id",
      `station id ${JSON.stringify(b.station_id)} does not match the format's pattern`,
    );
  const want = expectedDataUrl(f, b.station_id);
  const probe = probeUrl;
  const wp = urlProblem(probe(want), f.hosts);
  if (wp !== null) return no("url", `rule ${String(wp.rule)}: the expanded data URL: ${wp.detail}`);
  if (b.data_url !== want) {
    const p = urlProblem(probe(b.data_url), f.hosts);
    if (p !== null) return no("url", `rule ${String(p.rule)}: data_url: ${p.detail}`);
    return no(
      "data_url",
      "data_url is not exactly the format's data_url expanded with the station id",
    );
  }
  if (b.page_url !== null) {
    const p = urlProblem(b.page_url, f.page_hosts);
    if (p !== null) return no("url", `rule ${String(p.rule)}: page_url: ${p.detail}`);
  }
  const mp = urlProblem(b.metadata.url, [...f.hosts, ...f.page_hosts]);
  if (mp !== null) return no("url", `rule ${String(mp.rule)}: metadata.url: ${mp.detail}`);
  if (f.time.payload === "station_fixed") {
    if (!fixedZone(b.data_tz))
      return no("tz", "data_tz must be UTC or Etc/GMT±N for a station_fixed format");
  } else if (b.data_tz !== null) return no("tz", "data_tz must be null for this format");
  if (!f.anchor_tz.includes(b.anchor_tz))
    return no("tz", `anchor_tz ${b.anchor_tz} is not in the format's list`);
  // §20.12: the region is a free label (checked as text above); an unknown name is an open label
  const d = haversineKm(b.lat, b.lon, b.resort_lat, b.resort_lon);
  if (Math.abs(d - b.distance_km) > 0.05)
    return no(
      "distance",
      `distance_km ${String(b.distance_km)} differs from the recomputed ${d.toFixed(2)}`,
    );
  if (d > MAX_DISTANCE_KM)
    return no(
      "distance",
      `${d.toFixed(2)} km is more than ${String(MAX_DISTANCE_KM)} km from the resort`,
    );
  const fname = (s: string): string => s.slice(0, s.lastIndexOf("@"));
  if (
    ctx.accepted.some((a) => fname(a.format) === fname(b.format) && a.station_id === b.station_id)
  )
    return no("duplicate", "the same format and station is already bookmarked");
  if (ctx.accepted.filter((a) => a.resort === b.resort).length >= MAX_PER_RESORT)
    return no(
      "duplicate",
      `a ${String(MAX_PER_RESORT + 1)}th bookmark for ${b.resort} (3 per resort)`,
    );
  const sha = sha256Hex(bytes);
  if (b.status === "display") {
    if (b.source_id !== null) return no("status", "a display bookmark has no source_id");
  } else {
    if (b.source_id === null) return no("status", "a settle bookmark needs a source_id");
    if (!f.settle_ok) return no("status", `${f.id} is not settle_ok`);
    if (ctx.settleHashes.get(b.source_id) !== sha)
      return no("status", "no enabled sources.yaml entry with this bookmark_sha256");
  }
  if (ctx.accepted.length >= MAX_BOOKMARKS)
    return no("cap", `more than ${String(MAX_BOOKMARKS)} bookmarks`);
  return { ok: true, bookmark: b, sha256: sha };
}

// ---------------------------------------------------------------- D56 and the evidence hash

/**
 * D56 as amended 2026-12-01: PowScout's depth_now against OUR reading nearest its stated station time (within
 * 2 h, inclusive, else pick_unverifiable), within max(100 mm, 20% of ours), else pick_mismatch.
 */
export function depthCrossCheck(
  readings: readonly DepthPoint[],
  stated: DepthPoint,
):
  | { ok: true; reading: DepthPoint }
  | { ok: false; reason: "pick_unverifiable" | "pick_mismatch"; detail: string } {
  let best: DepthPoint | undefined;
  // the settlement validity rule (§20.3 item 1): -50..0 mm reads as 0, below -50 mm is invalid; never negative
  const valid = readings.flatMap((r) =>
    r.mm >= 0 ? [r] : r.mm >= -50 ? [{ at_ms: r.at_ms, mm: 0 }] : [],
  );
  for (const r of valid)
    if (
      best === undefined ||
      Math.abs(r.at_ms - stated.at_ms) < Math.abs(best.at_ms - stated.at_ms)
    )
      best = r;
  if (best === undefined)
    return { ok: false, reason: "pick_unverifiable", detail: "we have no reading to compare" };
  const away = Math.abs(best.at_ms - stated.at_ms);
  if (away > 2 * 3_600_000)
    return {
      ok: false,
      reason: "pick_unverifiable",
      detail: `our nearest reading is ${String(Math.round(away / 60_000))} min from PowScout's time`,
    };
  const diff = Math.abs(best.mm - stated.mm);
  if (diff > 100 && diff * 5 > best.mm)
    return {
      ok: false,
      reason: "pick_mismatch",
      detail: `ours ${String(best.mm)} mm, PowScout ${String(stated.mm)} mm`,
    };
  return { ok: true, reading: best };
}

/** §21.8 item 4: the text whose sha256 the evidence manifest records. */
export function setupText(o: {
  format: string;
  format_sha256: string;
  bookmark_sha256: string;
}): string {
  return `POWSTATION/1\nformat=${o.format}\nformat_sha256=${o.format_sha256}\nbookmark_sha256=${o.bookmark_sha256}\n`;
}
