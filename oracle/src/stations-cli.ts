// `station-setup`: from a PICK to a display-only station bookmark (docs/oracle.md §21.6, D54-D59, O42). Keyless,
// no chain, no signer, no pins: it reads the inbox store READ-ONLY, fetches only the format's own hosts through
// fetch.ts (robots.txt, allowed hosts, pinned DNS), and writes only oracle/stations/<id>.json (on --write).
// PICK text is untrusted setup hints (A.10): station_N_url, station_N_data_url and station_N_how_to_read are
// never fetched or copied; the data URL is the format's template expanded with a station id that matched its
// pattern.
//
// Usage: station-setup draft --storm <storm_id> --run <run_time_utc> --n <1..3> [--write]
//          [--name TEXT --lat N --lon N --elevation-m N --metadata-url URL]   (formats without a metadata block)
//          [--rank 1..3] [--pick-file export.json]   (several PICKs for the run: pick one; export file instead of INBOX_DB)
//          [--data-tz Etc/GMT+7]   (snotel: only confirms NRCS's dataTimeZone; other station_fixed formats: default derived)
// Env: INBOX_DB, STATIONS_DIR, STATION_FORMATS_DIR, ORACLE_SOURCES, ORACLE_SOURCES_LOCK.
import { existsSync, lstatSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { FetchFn, LookupFn } from "./fetch.ts";
import { createFetcher, createPinnedFetch, memoryRobotsCache, systemLookup } from "./fetch.ts";
import type { RawResponse } from "./adapter.ts";
import { standardOffsetSeconds } from "./depth-readers.ts";
import { SNOTEL_ENGINE } from "./engines/station-depth/v1.ts";
import { loadSources } from "./sources.ts";
import {
  checkBookmark,
  depthCrossCheck,
  distanceKm,
  expandTemplate,
  expectedDataUrl,
  formatForNetwork,
  loadFormats,
  readMetadata,
  readStation,
  requestUrls,
  usesHour,
  retiredIds,
  safeText,
  stationEntry,
  stationIdOk,
  urlProblem,
} from "./stations.ts";
import type { Bookmark, StationFormat } from "./stations.ts";

export interface SetupDeps {
  fetchFn?: FetchFn;
  lookup?: LookupFn;
  now?: () => number;
  log?: (line: string) => void;
}

const isoZ = (ms: number): string =>
  `${new Date(Math.floor(ms / 1000) * 1000).toISOString().slice(0, 19)}Z`;
const round = (x: number, d: number): number => Math.round(x * 10 ** d) / 10 ** d;

interface PickRow {
  rank: number | null;
  fields: Record<string, string>;
}

function fieldsOf(v: unknown): Record<string, string> | null {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return null;
  const out: Record<string, string> = {};
  for (const [k, x] of Object.entries(v)) if (typeof x === "string") out[k] = x;
  return out;
}

/** The PICK blocks of the storm and run, newest first, read read-only (no -wal/-shm is created next to a read-only database). */
function readPicks(dbPath: string, storm: string, run: string): PickRow[] {
  if (!existsSync(dbPath)) throw new Error(`the inbox database ${dbPath} does not exist`);
  const uri = `file:${encodeURI(dbPath)}?${existsSync(`${dbPath}-wal`) ? "mode=ro" : "immutable=1"}`;
  const db = new DatabaseSync(uri, { readOnly: true });
  try {
    const rows = db
      .prepare(
        "SELECT rank, fields FROM blocks WHERE type = 'PICK' AND storm_id = ? AND run_time_utc = ? ORDER BY id DESC",
      )
      .all(storm, run);
    const out: PickRow[] = [];
    for (const r of rows) {
      const f = fieldsOf(JSON.parse(String(r["fields"])));
      if (f !== null)
        out.push({ rank: typeof r["rank"] === "number" ? r["rank"] : null, fields: f });
    }
    return out;
  } finally {
    db.close();
  }
}

/** The PICK blocks of the storm and run from an `export-pick` file (§21.12a item 16), newest first. */
function readPickFile(path: string, storm: string, run: string): PickRow[] {
  const st = lstatSync(path);
  if (!st.isFile()) throw new Error(`the pick file ${path} is not a regular file`);
  if (st.size > 1_048_576) throw new Error(`the pick file ${path} is larger than 1 MiB`);
  const j: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (!Array.isArray(j)) throw new Error("the pick file is not an array");
  const out: PickRow[] = [];
  for (const e of j as unknown[]) {
    if (typeof e !== "object" || e === null) throw new Error("the pick file has a bad element");
    const o = e as Record<string, unknown>;
    const f = fieldsOf(o["fields"]);
    if (f === null || typeof o["storm_id"] !== "string" || typeof o["run_time_utc"] !== "string")
      throw new Error("the pick file has a bad element");
    if (o["storm_id"] === storm && o["run_time_utc"] === run)
      out.push({ rank: typeof o["rank"] === "number" ? o["rank"] : null, fields: f });
  }
  return out.reverse(); // the file is oldest first
}

/**
 * `82 cm @ 2026-12-01T07:00+01:00 | 2026-12-01T06:00Z` (or `32 cm (12.6 in) @ ...`) as whole mm and the instant (the
 * UTC part when given). With the optional `(<m> in)` the `cm` value must agree: `|n - m x 2.54| <= 0.6`, else
 * unreadable; the inches (the source's original) are what is used (§21.12a item 14).
 */
function parseDepthNow(text: string): { mm: number; at_ms: number } | null {
  const m =
    /^([0-9]+(?:\.[0-9]+)?)\s*(mm|cm|m|in)(?:\s*\(\s*([0-9]+(?:\.[0-9]+)?)\s*in\s*\))?\s*@\s*(\S+)(?:\s*\|\s*(\S+))?$/.exec(
      text.trim(),
    );
  if (m === null) return null;
  const k = { mm: 1, cm: 10, m: 1000, in: 25.4 }[m[2] as "mm" | "cm" | "m" | "in"];
  const when = m[5] ?? m[4] ?? "";
  // an explicit zone (Z or +hh:mm) is required: a time without one is never guessed as local time
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:\d{2})$/.test(when)) return null;
  const at = Date.parse(when);
  if (!Number.isFinite(at)) return null;
  if (m[3] !== undefined) {
    if (m[2] !== "cm" || Math.abs(Number(m[1]) - Number(m[3]) * 2.54) > 0.6 + 1e-9) return null;
    return { mm: Math.floor(Number(m[3]) * 25.4 + 1e-9), at_ms: at };
  }
  return { mm: Math.floor(Number(m[1]) * k + 1e-9), at_ms: at };
}

const awdbUrl = (stationId: string): string =>
  `https://wcc.sc.egov.usda.gov/awdbRestApi/services/v1/stations?stationTriplets=${stationId}`;

/** `Etc/GMT±n` from the AWDB station list's dataTimeZone (hours, e.g. -9.0), or null (missing, fractional, outside -12..14). */
function awdbDataTz(body: string, stationId: string): string | null {
  let j: unknown;
  try {
    j = JSON.parse(body);
  } catch {
    return null;
  }
  if (!Array.isArray(j)) return null;
  for (const e of j as unknown[]) {
    if (typeof e !== "object" || e === null) continue;
    const o = e as Record<string, unknown>;
    if (o["stationTriplet"] !== stationId) continue;
    const h = o["dataTimeZone"];
    if (typeof h !== "number" || !Number.isInteger(h) || h < -12 || h > 14) return null;
    return h <= 0 ? `Etc/GMT+${String(-h)}` : `Etc/GMT-${String(h)}`;
  }
  return null;
}

function parseLatLon(text: string | undefined): { lat: number; lon: number } | null {
  const m = /^\s*(-?[0-9]+(?:\.[0-9]+)?)\s*,\s*(-?[0-9]+(?:\.[0-9]+)?)\s*$/.exec(text ?? "");
  return m === null ? null : { lat: Number(m[1]), lon: Number(m[2]) };
}

function flags(argv: string[]): { cmd: string; opt: Map<string, string>; write: boolean } | string {
  const [cmd, ...rest] = argv;
  if (cmd !== "draft")
    return "usage: station-setup draft --storm ID --run TIME --n 1..3 [--write] [...]";
  const opt = new Map<string, string>();
  let write = false;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i] ?? "";
    if (a === "--write") write = true;
    else if (a.startsWith("--") && i + 1 < rest.length) opt.set(a.slice(2), rest[++i] ?? "");
    else return `unknown or incomplete option ${a}`;
  }
  return { cmd, opt, write };
}

/** Runs one `station-setup` command; every line goes through `deps.log`. Returns the exit code (0 = done). */
export async function runStationSetup(
  argv: string[],
  env: Record<string, string | undefined>,
  deps: SetupDeps = {},
): Promise<number> {
  const out = deps.log ?? ((l: string): void => void process.stdout.write(`${l}\n`));
  const log = (l: string): void => {
    out(safeText(l, 400));
  };
  const now = deps.now ?? ((): number => Date.now());
  const stop = (line: string): number => {
    log(safeText(line, 80));
    return 1;
  };
  const f = flags(argv);
  if (typeof f === "string") return stop(f);
  const need = (k: string): string => {
    const v = env[k];
    if (v === undefined || v === "") throw new Error(`${k} is required`);
    return v;
  };
  try {
    const storm = f.opt.get("storm") ?? "";
    const run = f.opt.get("run") ?? "";
    const n = Number(f.opt.get("n"));
    if (storm === "" || run === "" || !Number.isInteger(n) || n < 1 || n > 3)
      return stop("usage: station-setup draft --storm ID --run TIME --n 1..3 [--write]");
    const formats = loadFormats(need("STATION_FORMATS_DIR"));
    const stationsDir = need("STATIONS_DIR");

    // step 1: the PICK and its format
    const pickFile = f.opt.get("pick-file");
    if (pickFile !== undefined && (env["INBOX_DB"] ?? "") !== "")
      return stop("both --pick-file and INBOX_DB are given: use one");
    const rankText = f.opt.get("rank");
    if (rankText !== undefined && !/^[1-3]$/.test(rankText))
      return stop("usage: --rank must be 1, 2 or 3");
    const picks =
      pickFile !== undefined
        ? readPickFile(pickFile, storm, run)
        : readPicks(need("INBOX_DB"), storm, run);
    const ranks = [...new Set(picks.map((r) => r.rank))].sort((a, b) => (a ?? 0) - (b ?? 0));
    let chosen: PickRow | undefined;
    if (rankText !== undefined) chosen = picks.find((r) => r.rank === Number(rankText));
    else if (ranks.length > 1)
      return stop(
        `ambiguous: ${String(ranks.length)} PICKs for ${storm} at ${run} (ranks ${ranks.map((r) => String(r ?? "-")).join(", ")}); pass --rank`,
      );
    else chosen = picks[0];
    if (chosen === undefined)
      return stop(
        `no PICK ${storm} at ${run}${rankText === undefined ? "" : ` rank ${rankText}`} in the ${pickFile === undefined ? "inbox store" : "pick file"}`,
      );
    const pick = chosen.fields;
    const key = (k: string): string | undefined => pick[`station_${String(n)}_${k}`];
    const network = key("network");
    if (network === undefined) return stop(`the PICK has no station ${String(n)}`);
    const fmt: StationFormat | undefined = formatForNetwork(formats, network);
    if (fmt === undefined)
      return stop(
        `needs a format: no format for network ${JSON.stringify(network)} (the slow lane, §21.1)`,
      );

    // step 2: the station id and the URLs from the format's templates
    const stationId = key("id") ?? "";
    if (!stationIdOk(fmt, stationId))
      return stop(`station_id: ${JSON.stringify(stationId)} does not match ${fmt.id}'s pattern`);
    const dataUrl = expectedDataUrl(fmt, stationId);
    const pageUrl = fmt.page_url === null ? null : expandTemplate(fmt.page_url, stationId);
    for (const [k, v] of [
      ["url", key("url")],
      ["data_url", key("data_url")],
    ] as const) {
      if (v === undefined) continue;
      let same = false;
      try {
        const u = new URL(v);
        same = fmt.hosts.includes(u.hostname) && v.includes(stationId);
      } catch {
        same = false;
      }
      log(
        `note: PowScout's station_${String(n)}_${k} ${same ? "points at the format's host and id" : "differs from the format's"}; it is not used`,
      );
    }

    // sources, regions, existing bookmarks
    const sources = loadSources(need("ORACLE_SOURCES"), need("ORACLE_SOURCES_LOCK"));
    const sourceIds = new Set(sources.keys());
    const retired = new Set<number>();
    const rp = join(stationsDir, "retired.json");
    if (existsSync(rp)) {
      const ids = retiredIds(readFileSync(rp, "utf8"));
      if (typeof ids === "string") return stop(`retired.json: ${ids}`);
      for (const id of ids) retired.add(id);
    }
    const accepted: Bookmark[] = [];
    let maxId = 900000;
    for (const id of retired) maxId = Math.max(maxId, id);
    for (const name of readdirSync(stationsDir).sort()) {
      if (!/^9[0-9]{5}\.json$/.test(name)) continue;
      maxId = Math.max(maxId, Number(name.slice(0, 6)));
      const p = join(stationsDir, name);
      if (!lstatSync(p).isFile()) continue;
      const v = checkBookmark(new Uint8Array(readFileSync(p)), {
        file: name,
        formats,
        sourceIds,
        retired,
        accepted,
        settleHashes: new Map(),
      });
      if (v.ok) accepted.push(v.bookmark);
      else log(`warning: existing ${name} is refused: ${v.reason}: ${safeText(v.detail)}`);
    }

    const fetcher = createFetcher({
      fetch: deps.fetchFn ?? createPinnedFetch(systemLookup),
      lookup: deps.lookup ?? systemLookup,
      robots: memoryRobotsCache(),
      now,
    });
    const allowed = [...new Set([...fmt.hosts, ...fmt.page_hosts])];

    // step 3: name, position and height
    const powPos = parseLatLon(key("lat_lon"));
    const powElev = Number(key("elevation_m"));
    let meta: {
      name: string;
      lat: number;
      lon: number;
      elevation_m: number;
      method: "network" | "manual";
      url: string;
    };
    if (fmt.metadata !== null) {
      const url = expandTemplate(fmt.metadata.url, stationId);
      const out = await fetcher.get({ url }, allowed);
      if (!out.ok) return stop(`${out.error === "robots" ? "robots" : "metadata"}: ${out.detail}`);
      if (out.response.status !== 200)
        return stop(`metadata: HTTP status ${String(out.response.status)}`);
      const r = readMetadata(fmt, stationId, new TextDecoder("utf-8").decode(out.response.body));
      if (typeof r === "string") return stop(`metadata: ${r}`);
      if (powPos === null || !Number.isFinite(powElev))
        return stop(
          "pick_unverifiable: the PICK has no usable station position or height to compare",
        );
      const km = distanceKm(powPos.lat, powPos.lon, r.lat, r.lon);
      if (km > 2 || Math.abs(r.elevation_m - powElev) > 100)
        return stop(
          `pick_mismatch: the network lists the station ${km.toFixed(1)} km and ${String(Math.abs(r.elevation_m - powElev))} m from PowScout's values`,
        );
      meta = { ...r, method: "network", url };
    } else {
      const name = f.opt.get("name");
      const lat = Number(f.opt.get("lat"));
      const lon = Number(f.opt.get("lon"));
      const el = Number(f.opt.get("elevation-m"));
      const murl = f.opt.get("metadata-url");
      if (
        name === undefined ||
        murl === undefined ||
        !Number.isFinite(lat) ||
        !Number.isFinite(lon) ||
        !Number.isFinite(el)
      )
        return stop(
          `metadata needed: ${fmt.id} has no metadata block; open the official station page and pass --name --lat --lon --elevation-m --metadata-url`,
        );
      const mp = urlProblem(murl, allowed);
      if (mp !== null) return stop(`url: rule ${String(mp.rule)}: --metadata-url: ${mp.detail}`);
      meta = {
        name,
        lat: round(lat, 6),
        lon: round(lon, 6),
        elevation_m: Math.round(el),
        method: "manual",
        url: murl,
      };
    }

    // step 4: resort point, distance, id, the bookmark
    const resort = pick["resort"] ?? "";
    let rpt = parseLatLon(pick["resort_lat_lon"]);
    for (const s of sources.values())
      if (s.resort === resort && s.resort_lat !== undefined && s.resort_lon !== undefined) {
        rpt = { lat: s.resort_lat, lon: s.resort_lon };
        break;
      }
    if (rpt === null)
      return stop("the resort position is unknown (no sources.yaml entry and no resort_lat_lon)");
    const anchorTz = pick["resort_timezone"] ?? "";
    let dataTz: string | null = null;
    if (fmt.engine === SNOTEL_ENGINE) {
      // NRCS publishes the station's fixed data offset: read, never guessed; --data-tz may only confirm it
      const out = await fetcher.get({ url: awdbUrl(stationId) }, allowed);
      if (!out.ok) return stop(`data_tz_unknown: ${out.error}: ${out.detail}`);
      if (out.response.status !== 200)
        return stop(`data_tz_unknown: AWDB HTTP status ${String(out.response.status)}`);
      const z = awdbDataTz(new TextDecoder("utf-8").decode(out.response.body), stationId);
      if (z === null)
        return stop("data_tz_unknown: NRCS lists no usable dataTimeZone for the station");
      const given = f.opt.get("data-tz");
      if (given !== undefined && given !== z)
        return stop(`data_tz_unknown: --data-tz ${given} differs from NRCS's ${z}`);
      dataTz = z;
      // a data offset far from the resort's own standard offset is suspect (a wrong station or a wrong NRCS entry)
      let anchorOff: number | null = null;
      try {
        anchorOff = standardOffsetSeconds(anchorTz) / 3600;
      } catch {
        anchorOff = null;
      }
      const nrcsOff = (z.startsWith("Etc/GMT+") ? -1 : 1) * Number(z.slice(8));
      if (anchorOff !== null && Math.abs(nrcsOff - anchorOff) > 1 && given !== z)
        return stop(
          `data_tz_suspect: NRCS dataTimeZone ${String(nrcsOff)} h is ${String(Math.abs(nrcsOff - anchorOff))} h from ${anchorTz}'s standard offset; confirm with --data-tz ${z}`,
        );
    } else if (fmt.time.payload === "station_fixed") {
      dataTz = f.opt.get("data-tz") ?? null;
      if (dataTz === null) {
        const off = standardOffsetSeconds(anchorTz) / 3600;
        dataTz = off === 0 ? "UTC" : `Etc/GMT${off < 0 ? "+" : "-"}${String(Math.abs(off))}`;
      }
    }
    const id = maxId + 1;
    const nowMs = now();
    const bm: Bookmark = {
      v: 1,
      bookmark_id: id,
      format: fmt.id,
      station_id: stationId,
      name: meta.name,
      network: network.trim(),
      data_url: dataUrl,
      page_url: pageUrl,
      lat: meta.lat,
      lon: meta.lon,
      elevation_m: meta.elevation_m,
      resort,
      region: pick["region"] ?? "",
      resort_lat: round(rpt.lat, 6),
      resort_lon: round(rpt.lon, 6),
      distance_km: round(distanceKm(meta.lat, meta.lon, rpt.lat, rpt.lon), 2),
      data_tz: dataTz,
      anchor_tz: anchorTz,
      metadata: { method: meta.method, url: meta.url, checked_at: isoZ(nowMs) },
      status: "display",
      source_id: null,
      from_pick: { storm_id: storm, run_time_utc: run, n },
      created_at: isoZ(nowMs),
    };
    const text = `${JSON.stringify(bm, null, 2)}\n`;
    const v = checkBookmark(new Uint8Array(Buffer.from(text, "utf8")), {
      file: `${String(id)}.json`,
      formats,
      sourceIds,
      retired,
      accepted,
      settleHashes: new Map(),
    });
    if (!v.ok) return stop(`${v.reason}: ${v.detail}`);

    // step 4 (continued): robots.txt and one test fetch and parse (fetch.ts does robots on every host)
    const entry = stationEntry(fmt, bm);
    const responses: RawResponse[] = [];
    const urls = requestUrls(fmt, stationId, nowMs);
    for (const [i, url] of urls.entries()) {
      const out = await fetcher.get({ url }, fmt.hosts);
      if (!out.ok) return stop(`${out.error === "robots" ? "robots" : "fetch"}: ${out.detail}`);
      // hourly files: the current hour's file may not be published yet (404)
      if (usesHour(fmt.data_url) && i === urls.length - 1 && out.response.status === 404) continue;
      responses.push(out.response);
    }
    const read = readStation(fmt, bm, entry, responses);
    if (!read.ok) return stop(`parse: ${read.error}: ${read.detail}`);
    if (read.kind === "none") return stop(`no reading: ${read.reason}`);
    let valueLine: string;
    if (read.kind === "depth") {
      const last = read.readings[read.readings.length - 1];
      if (last === undefined) return stop("no reading");
      const stated = key("depth_now");
      if (stated !== undefined) {
        const s = parseDepthNow(stated);
        if (s === null) return stop("pick_unverifiable: station_depth_now could not be read");
        const c = depthCrossCheck(read.readings, s);
        if (!c.ok) return stop(`${c.reason}: ${c.detail}`);
        log(
          `depth check: ours ${String(c.reading.mm)} mm at ${isoZ(c.reading.at_ms)} against PowScout ${String(s.mm)} mm at ${isoZ(s.at_ms)}`,
        );
      }
      valueLine = `value now: ${String(last.mm)} mm (${(last.mm / 10).toFixed(1)} cm), reading time ${isoZ(last.at_ms)}`;
    } else valueLine = `value now: ${String(read.mm)} mm for ${read.day} (${read.period})`;

    // step 5: the one-screen summary and, on --write, the file
    log(`station ${stationId} (${meta.name}), network ${bm.network}, format ${fmt.id}`);
    log(
      `resort ${resort} (${bm.region}): ${bm.distance_km.toFixed(2)} km, height ${String(bm.elevation_m)} m`,
    );
    log(valueLine);
    if (bm.data_tz !== null) log(`data time zone ${bm.data_tz}`);
    if (f.write) {
      writeFileSync(join(stationsDir, `${String(id)}.json`), text, { flag: "wx", mode: 0o644 });
      log(
        `wrote ${String(id)}.json (status display). Next: the data-verifier's judgement (§21.6 step 6), commit, then sync-stations.`,
      );
    } else log("draft only (no --write): nothing written");
    return 0;
  } catch (e) {
    return stop(`error: ${e instanceof Error ? e.message : String(e)}`);
  }
}

if (import.meta.main) {
  void runStationSetup(process.argv.slice(2), process.env).then((code) => {
    process.exit(code);
  });
}
