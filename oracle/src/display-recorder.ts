// The display recorder (docs/oracle.md §13.3a, D39): a keyless, display-only loop that keeps "snow so far" filled
// for MANUAL markets. It fetches the display-parser sources on the D24 schedule with fetch.ts, keeps its own
// archive (D23 retention and quota, every body unlinked), parses with the same engines and writes the §13.3 feed
// in reported mode. It never produces a pin and never reads or writes anything a signer or the keeper uses (O24):
// no import of pins, settle, signer or keeper code, no chain access, no keys, no oracle socket.
import { existsSync, readFileSync } from "node:fs";
import { parserFor } from "./adapter.ts";
import type { Parser, RawResponse } from "./adapter.ts";
import { bodyPath, openArchive } from "./archive.ts";
import type { Archive, FetchRow } from "./archive.ts";
import { windowDays } from "./days.ts";
import { anchorValue, ANCHOR_WINDOW_MS, dayRise } from "./depth.ts";
import type { DepthReading } from "./depth.ts";
import {
  avalancheCanadaDepth,
  bcAswsDepth,
  decodeBody,
  jmaAmedasPoint,
  lwdBayernDepth,
  lwdSmetDepthGz,
  lwdSmetServiceOfUrl,
  meteofranceObsDepth,
  nwacDepth,
  slfImisDepth,
  snotelHourlyCsv,
  suedtirolDepth,
  swobBcTranDepth,
  swobDepth,
  tawesDepth,
  arpavDepth,
} from "./depth-readers.ts";
import type { DepthParse } from "./depth-readers.ts";
import {
  avalancheCanadaRoundUrl,
  buildSnapshots,
  captureStampOf,
  latestReading,
  hourlyReadings,
  mergedRows,
  HOURS_MAX,
  lwdSmetFile,
  nwacRoundUrl,
  tawesRoundUrl,
  resolveAnchor,
  suedtirolRoundUrl,
  swobHourId,
  swobRoundUrls,
  JMA_ROUND_BACKS,
} from "./depth-snapshots.ts";
import type { SnapshotFile } from "./depth-snapshots.ts";
import { effectiveEntry } from "./display-parsers.ts";
import type { DisplayParserEntry } from "./display-parsers.ts";
import { REPORTED_NOTE, sourceFeedText, writeFeed } from "./feed.ts";
import type {
  DepthDay,
  DepthSoFar,
  FailedCheck,
  FeedMarket,
  FeedSourceInput,
  SignerLatest,
} from "./feed.ts";
import { createStationSet } from "./display-stations.ts";
import type { StationSet, StationSetDeps } from "./display-stations.ts";
import { GET_DEADLINE_MS } from "./fetch.ts";
import type { Fetcher } from "./fetch.ts";
import { runPrune } from "./prune.ts";
import { createRoundShare } from "./shared-round.ts";
import type { PruneReport } from "./prune.ts";
import { isSlotCapped, learnUpdateWindow, nextSlot } from "./schedule.ts";
import { normalizeHost } from "./text.ts";
import type { UpdateWindow } from "./schedule.ts";
import { isSwobNetwork, type SourceEntry } from "./sources.ts";
import { DEPTH_SLOT_EVERY_MS, otherRequestsPerHour } from "./host-budget.ts";

type StationSetFetch = StationSet["fetchDue"];

export const DISPLAY_NOTE = REPORTED_NOTE;
export type RecorderMarket = FeedMarket & { source_id: number };

export interface RecorderDeps {
  stateDir: string;
  feedDir: string;
  sources: ReadonlyMap<number, SourceEntry>;
  parsers: ReadonlyMap<number, DisplayParserEntry>;
  display: ReadonlyMap<number, { name: string; place: string; region: string }>;
  markets: () => readonly RecorderMarket[];
  fetcher: Fetcher;
  now: () => number;
  quotaBytes?: number;
  log?: (line: string) => void; // one line per skipped source or record problem
  /** Monotonic milliseconds for the tick budget (default `performance.now`). */
  clock?: () => number;
  /** After this many ms of one tick no new fetch starts; a source that did not start is untouched, a round in progress is over for its slot (default 120 000). */
  tickBudgetMs?: number;
  /** Fast station setup (§21.5): the synced bookmarks, their formats and what fetching them needs. */
  stations?: Omit<StationSetDeps, "archive" | "feedDir" | "stateDir" | "now" | "log">;
}
export interface TickReport {
  fetched: { source_id: number; fetch_id: number | null; ok: boolean }[];
  feeds: number[];
}
export interface Recorder {
  tick(): Promise<TickReport>;
  prune(): Promise<PruneReport>;
  close(): void;
}

const DAY_MS = 86_400_000;

interface State {
  id: number;
  src: SourceEntry; // the manual entry as sources.yaml holds it
  e: SourceEntry; // the effective (auto-shaped) entry
  parser: Parser;
  reported: Map<string, number>;
  latest: SignerLatest | null;
  lastSuccess: number | null;
  lastParseFailure: FailedCheck | null;
  lastFetchFailure: FailedCheck | null;
  lastChecked: number | null;
  lastAttempt: number | null;
  firstFetch: number | null; // the first archived fetch (no retry chains before it)
  stamps: Map<string, number>; // distinct page stamp -> first time seen (the learned window's input)
}

const isoDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

// ---------------------------------------------------------------- depth sources (§13.3b)

const HALF_HOUR_MS = DEPTH_SLOT_EVERY_MS;
const DEPTH_KEEP_MS = 14 * DAY_MS;
const JST_MS = 9 * 3_600_000;

/** §20.18, §20.21, §20.24, §20.30: an NWAC, South Tyrol, Lawinenwarndienst Bayern or Avalanche Canada source is fetched hourly (one request per station), at :07 UTC. */
function nwacSlot(nowMs: number): number {
  return Math.floor((nowMs - 7 * 60_000) / 3_600_000) * 3_600_000 + 7 * 60_000;
}

/** §20.19, §20.22: an SLF IMIS or Meteo-France source is fetched hourly (one request per station), at :07 UTC like NWAC. */
const hourlySlot = nwacSlot;
/** §20.20: a GeoSphere TAWES source is fetched hourly (one request per station), at :07 UTC like NWAC. */
const tawesSlot = nwacSlot;

/**
 * §20.26: a bc-asws source is fetched hourly at :20 UTC (the file is rebuilt at about :14 past the hour). All the
 * bc-asws sources share the round of one slot: one request, whatever tick each of them is due in.
 */
export function bcAswsSlot(nowMs: number): number {
  return Math.floor((nowMs - 20 * 60_000) / 3_600_000) * 3_600_000 + 20 * 60_000;
}

/** The latest :07 / :37 UTC slot at or before `nowMs`. */
function depthSlot(nowMs: number): number {
  return Math.floor((nowMs - 7 * 60_000) / HALF_HOUR_MS) * HALF_HOUR_MS + 7 * 60_000;
}

/** `YYYYMMDD_HH` (JST, HH = floor(hour / 3) * 3) of the 3-hour block that holds `ms`, `back` blocks earlier. */
function jmaBlock(ms: number, back: number): string {
  const d = new Date(ms + JST_MS);
  const hour = Math.floor(d.getUTCHours() / 3) * 3;
  const start =
    Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), hour) - back * 3 * 3_600_000;
  const b = new Date(start);
  const p = (n: number, w = 2): string => String(n).padStart(w, "0");
  return `${p(b.getUTCFullYear(), 4)}${p(b.getUTCMonth() + 1)}${p(b.getUTCDate())}_${p(b.getUTCHours())}`;
}

interface DepthState {
  id: number;
  src: SourceEntry;
  maxHs: number;
  stationId: string;
  files: SnapshotFile[]; // every parsed file of the last 14 days
  lastSuccess: number | null;
  lastFetchFailure: FailedCheck | null;
  lastParseFailure: FailedCheck | null;
  lastChecked: number | null;
  lastAttempt: number | null;
}

/** What a depth body is read with beyond its bytes: the capture instant and, when known, the body hash (§20.26). */
interface BodyCtx {
  capturedMs: number;
  sha256?: string;
}

function parseDepthBody(
  src: SourceEntry,
  bodyOf: Uint8Array | (() => Uint8Array),
  stationId: string,
  url: string,
  fetchedMs: number | null,
  ctx?: BodyCtx,
): DepthParse {
  const network = src.station?.network;
  const bytesOf = (): Uint8Array => (typeof bodyOf === "function" ? bodyOf() : bodyOf);
  if (network === "lwd-smet") {
    // §20.23: a gzip body; the service (cadence, nodata) comes from the exact endpoint
    const service = lwdSmetServiceOfUrl(url);
    if (service === null) throw new Error("the URL is not an lwd-smet weekly file");
    return lwdSmetDepthGz(bytesOf(), { stationId, service });
  }
  // §20.26: the shared SD.csv is decoded and scanned once per (hash, capture); every other body is decoded here
  if (network === "bc-asws") {
    if (ctx === undefined) throw new Error("a bc-asws body needs its capture time");
    return bcAswsDepth(() => decodeBody(bytesOf()), {
      stationId,
      capturedMs: ctx.capturedMs,
      ...(ctx.sha256 === undefined ? {} : { sha256: ctx.sha256 }),
    });
  }
  const text = decodeBody(bytesOf());
  if (network === "nrcs-snotel")
    return snotelHourlyCsv(text, src.station?.data_tz ?? "", { stationId });
  if (network === "jma-amedas") return jmaAmedasPoint(text, { stationId });
  if (network === "nwac") return nwacDepth(text, { nwacId: stationId });
  if (network === "slf-imis") return slfImisDepth(text, { code: stationId });
  if (network === "suedtirol-meteo") return suedtirolDepth(text, { stationId, url });
  if (network === "geosphere-tawes") return tawesDepth(text, { stationId });
  if (network === "lwd-bayern")
    return lwdBayernDepth(text, { stationId, url, fetchedAtMs: fetchedMs });
  if (network === "arpav") {
    const codice = src.station?.arpav_codice;
    if (codice === undefined) throw new Error("the entry has no arpav_codice");
    return arpavDepth(text, { stationId, codice, url, fetchedAtMs: fetchedMs });
  }
  if (network === "avalanche-canada") return avalancheCanadaDepth(text, { stationId, url });
  if (network === "swob-bc-tran") {
    const hour = swobHourId(url);
    if (hour === null) throw new Error("the URL is not a SWOB-ML hourly file");
    return swobBcTranDepth(text, { stationId, hour });
  }
  // §20.22: the recorder's call has no `date` (the newest record), so any validity_time is the reading's time
  if (network === "meteofrance-obs") return meteofranceObsDepth(text, { stationId, date: null });
  if (network === "eccc-swob") {
    const hour = swobHourId(url);
    if (hour === null) throw new Error("the URL is not a SWOB-ML hourly file");
    return swobDepth(text, { stationId, mscId: src.station?.msc_id, hour });
  }
  throw new Error(`network ${String(network)} has no depth reader`);
}

/** §20.30: the content type of an Avalanche Canada response, parameters aside, is exactly application/json. */
function isJsonType(headers: Readonly<Record<string, string>>): boolean {
  return (headers["content-type"] ?? "").split(";")[0]?.trim().toLowerCase() === "application/json";
}

const fileNameOf = (src: SourceEntry, url: string): string => {
  if (src.station?.network === "nwac") return "nwac.json";
  if (src.station?.network === "slf-imis") return "slf-imis.json";
  if (src.station?.network === "lwd-smet") return lwdSmetFile(src.station.station_id);
  if (src.station?.network === "suedtirol-meteo") return `suedtirol-${src.station.station_id}.json`;
  if (src.station?.network === "geosphere-tawes") return "tawes.csv";
  if (src.station?.network === "lwd-bayern") return `lwd-bayern-${src.station.station_id}.json`;
  if (src.station?.network === "arpav") return `arpav-${src.station.station_id}.json`;
  if (src.station?.network === "avalanche-canada")
    return `avalanche-canada-${src.station.station_id}.json`;
  if (src.station?.network === "bc-asws") return `bc-asws-${src.station.station_id}.csv`;
  if (src.station?.network === "meteofrance-obs") return "meteofrance-obs.json";
  if (isSwobNetwork(src.station?.network)) {
    const hour = swobHourId(url);
    if (hour === null) throw new Error("the URL is not a SWOB-ML hourly file");
    return `${hour}.xml`;
  }
  return /(\d{8}_\d{2})\.json/.exec(url)?.[1] ?? `${src.key}.csv`;
};

export function createRecorder(deps: RecorderDeps): Recorder {
  const log = deps.log ?? ((): void => undefined);
  const states: State[] = [];
  for (const id of [...deps.parsers.keys()].sort((a, b) => a - b)) {
    const p = deps.parsers.get(id);
    const src = deps.sources.get(id);
    if (p === undefined || src === undefined)
      throw new Error(`display recorder: parser for unknown source ${id}`);
    if (src.settlement !== "manual" || src.status !== "enabled")
      throw new Error(`display recorder: source ${id} is not a manual, enabled source (O23)`);
    const e = effectiveEntry(src, p);
    const parser = parserFor(e);
    if (parser === null) throw new Error(`display recorder: source ${id} has no parser`);
    states.push({
      id,
      src,
      e,
      parser,
      reported: new Map(),
      latest: null,
      lastSuccess: null,
      lastParseFailure: null,
      lastFetchFailure: null,
      lastChecked: null,
      lastAttempt: null,
      firstFetch: null,
      stamps: new Map(),
    });
  }

  const archive: Archive = openArchive(deps.stateDir);
  const stationSet =
    deps.stations === undefined
      ? null
      : createStationSet({
          ...deps.stations,
          // the most requests an hour the recorder's own depth and manual sources can make to a host (host-budget.ts)
          hostReserve: (host: string): number =>
            otherRequestsPerHour(
              host,
              deps.sources.values(),
              states.map((st) => ({
                src: st.src,
                requests: st.parser.requests(
                  st.e,
                  isoDay(deps.now() - 14 * DAY_MS),
                  isoDay(deps.now()),
                ).length,
              })),
            ),
          archive,
          feedDir: deps.feedDir,
          stateDir: deps.stateDir,
          now: deps.now,
          log,
        });

  // enabled DEPTH_GAIN sources, hand-settled or automatic (R8), need no display-parsers entry (§13.3b)
  const depthStates: DepthState[] = [];
  for (const src of [...deps.sources.values()].sort((a, b) => a.id - b.id)) {
    if (
      src.metric !== "DEPTH_GAIN" ||
      src.status !== "enabled" ||
      deps.parsers.has(src.id) ||
      src.max_hs_mm === undefined ||
      src.station === undefined
    )
      continue;
    // §20.18, §20.23, §20.24, §20.25, §20.30: a source whose publisher needs the owner's recorded consent is never fetched without it
    if (isSlotCapped(src) && src.consent === undefined) {
      log(
        `display-recorder: depth source ${src.id}: skipped, ${src.station.network} needs consent (§20.18, §20.23, §20.24, §20.25, §20.30)`,
      );
      continue;
    }
    depthStates.push({
      id: src.id,
      src,
      maxHs: src.max_hs_mm,
      stationId: src.station.station_id,
      files: [],
      lastSuccess: null,
      lastFetchFailure: null,
      lastParseFailure: null,
      lastChecked: null,
      lastAttempt: null,
    });
  }
  // a restart keeps what was recorded: rows of one round share their slot_ms (= the capture instant)
  for (const dst of depthStates) {
    // §20.18, §20.24, §20.25: a consent-network source seeds its next fetch from the last recorded ATTEMPT, not the last good body
    if (isSlotCapped(dst.src)) dst.lastAttempt = archive.lastAttemptMs(dst.id) ?? dst.lastAttempt;
    // §20.19/§20.21: a source without an attempt log seeds it from its newest archived fetch, so a restart does not
    // fetch again before the next slot (every depth network: a restart must not add a round inside a slot, host-budget.ts)
    {
      let newest: number | null = null;
      for (const row of archive.listFetches(dst.id))
        if (newest === null || row.fetched_at_ms > newest) newest = row.fetched_at_ms;
      if (newest !== null && (dst.lastAttempt === null || newest > dst.lastAttempt))
        dst.lastAttempt = newest;
    }
    // §20.22 round 3: a Meteo-France call that failed leaves no archived body, so the newest ATTEMPT (written before
    // every send) is what a restart reads: the hourly slot is not asked again inside the hour
    if (dst.src.station?.network === "meteofrance-obs") {
      const la = archive.lastAttemptMs(dst.id);
      if (la !== null && (dst.lastAttempt === null || la > dst.lastAttempt)) dst.lastAttempt = la;
    }
    // SWOB-ML: a round counts only whole. A slot with a missing, deleted, non-200 or unreadable body, or the same
    // hour twice, is dropped entirely (never a snapshot from the files that happen to remain).
    const badSlots = new Set<number>();
    if (isSwobNetwork(dst.src.station?.network)) {
      const hours = new Map<number, Set<string>>();
      for (const row of archive.listFetches(dst.id)) {
        if (row.slot_ms === null) continue;
        let why: string | null = null;
        const path = bodyPath(deps.stateDir, row.body_sha256);
        if (row.body_deleted_at_ms !== null || row.status !== 200 || !existsSync(path))
          why = "its body is missing, deleted or not a 200";
        else {
          try {
            parseDepthBody(dst.src, readFileSync(path), dst.stationId, row.url, row.fetched_at_ms);
            const hour = swobHourId(row.url) ?? "";
            const seen = hours.get(row.slot_ms) ?? new Set<string>();
            if (seen.has(hour)) why = `hour ${hour} appears twice`;
            seen.add(hour);
            hours.set(row.slot_ms, seen);
          } catch (e) {
            why = e instanceof Error ? e.message : String(e);
          }
        }
        if (why !== null && !badSlots.has(row.slot_ms)) {
          badSlots.add(row.slot_ms);
          log(
            `display-recorder: depth source ${dst.id}: archived round ${String(row.slot_ms)} dropped: ${why}`,
          );
        }
      }
    }
    for (const row of archive.listFetches(dst.id)) {
      if (row.slot_ms === null || row.body_deleted_at_ms !== null || row.status !== 200) continue;
      if (badSlots.has(row.slot_ms)) continue;
      // South Tyrol, LWD SMET, Lawinenwarndienst Bayern, ARPAV, Avalanche Canada, BC ASWS: the URL binds the station, so a redirected row is never read
      if (
        (dst.src.station?.network === "suedtirol-meteo" ||
          dst.src.station?.network === "lwd-smet" ||
          dst.src.station?.network === "lwd-bayern" ||
          dst.src.station?.network === "arpav" ||
          dst.src.station?.network === "avalanche-canada" ||
          dst.src.station?.network === "bc-asws") &&
        row.final_url !== row.url
      )
        continue;
      // §20.30: an Avalanche Canada body is application/json only; a row of another type is never read
      if (dst.src.station?.network === "avalanche-canada" && !isJsonType(row.headers)) continue;
      const path = bodyPath(deps.stateDir, row.body_sha256);
      if (!existsSync(path)) continue;
      try {
        const parse = parseDepthBody(
          dst.src,
          () => readFileSync(path),
          dst.stationId,
          row.url,
          row.fetched_at_ms,
          { capturedMs: Math.floor(row.slot_ms / 1000) * 1000, sha256: row.body_sha256 },
        );
        dst.files.push({
          name: fileNameOf(dst.src, row.url),
          stamp: captureStampOf(row.slot_ms),
          captured: Math.floor(row.slot_ms / 1000) * 1000,
          parse,
        });
        dst.lastSuccess = Math.max(dst.lastSuccess ?? row.fetched_at_ms, row.fetched_at_ms);
        dst.lastChecked = Math.max(dst.lastChecked ?? row.fetched_at_ms, row.fetched_at_ms);
        dst.lastAttempt = Math.max(dst.lastAttempt ?? row.fetched_at_ms, row.fetched_at_ms);
      } catch (e) {
        log(
          `display-recorder: depth source ${dst.id}: archived body skipped: ${e instanceof Error ? e.message : String(e)}`,
        );
      }
    }
  }

  // One tick's bounds (docs/components/display-recorder.md): a host that did not answer is not asked again in this
  // tick, and no fetch starts after the one shared budget. A source that did not start is untouched (no attempt, no
  // check): it stays due (a consent source skips the slot instead). A round the budget cuts is over for its slot.
  // Hosts that were silent are "late": one of them is probed per tick, after everything else, outside the budget.
  const clock = deps.clock ?? ((): number => performance.now());
  const budgetMs = deps.tickBudgetMs ?? 120_000;
  let tickStartedAt = 0;
  let hostsDown = new Set<string>();
  let lateHosts = new Set<string>(); // hosts that stay late until one of their requests is answered
  const lastProbe = new Map<string, number>(); // late host -> number of the tick that probed it last
  let tickNo = 0;
  let lateMode = false; // true during the late probe: outside the budget, with its own later cut-off
  const tb = { deferred: 0, consentSkipped: 0, lateStations: 0, budgetSpent: false };
  const hostOfUrl = (url: string): string | null => {
    try {
      return normalizeHost(new URL(url).hostname);
    } catch {
      return null;
    }
  };
  /** The hosts a source asks: those of its request URLs, else its allowed hosts. */
  const hostsOfUrls = (urls: readonly string[], allowed: readonly string[]): string[] => {
    const hs = new Set<string>();
    for (const u of urls) {
      const h = hostOfUrl(u);
      if (h !== null) hs.add(h);
    }
    return hs.size > 0 ? [...hs] : allowed.map(normalizeHost);
  };
  const markDown = (url: string, allowed: readonly string[]): void => {
    const h = hostOfUrl(url);
    if (h !== null) hostsDown.add(h);
    else for (const a of allowed) hostsDown.add(normalizeHost(a));
  };
  const startTick = (): void => {
    tickStartedAt = clock();
    // a host stays late until it actually answers (a tick that never got to it does not clear it; an answer
    // removes the host from lateHosts at once, see onHostAnswered)
    lateHosts = new Set([...hostsDown, ...lateHosts]);
    hostsDown = new Set();
    tb.deferred = 0;
    tb.consentSkipped = 0;
    tb.lateStations = 0;
    tb.budgetSpent = false;
    lateMode = false;
    tickNo++;
  };
  const overBudget = (): boolean => {
    // the late probe is outside the budget, but a round on it starts no further request once the tick is older than
    // the budget plus one request's deadline: a tick then ends within budget + 2 * GET_DEADLINE_MS (about 240 s)
    if (lateMode) return clock() - tickStartedAt >= budgetMs + GET_DEADLINE_MS;
    if (clock() - tickStartedAt < budgetMs) return false;
    tb.budgetSpent = true;
    return true;
  };
  const canStart = (hosts: readonly string[]): boolean => {
    // overBudget() is the budget in the normal phase and the 180 s cut-off in the late probe: nothing starts after it
    if (overBudget() || hosts.some((h) => hostsDown.has(normalizeHost(h)))) {
      if (!lateMode) tb.deferred++; // a refused late probe is counted once, as waiting on a late host
      return false;
    }
    return true;
  };
  const isLate = (hosts: readonly string[]): boolean =>
    hosts.some((h) => lateHosts.has(normalizeHost(h)));
  /** A host that gave no answer (timeout, connect failure): no more requests to it in this tick, late in the next. */
  const onHostDown = (h: string): void => {
    hostsDown.add(normalizeHost(h));
  };
  /** A host that answered anything (any status, a robots disallow, a refused redirect): it is no longer late. */
  const onHostAnswered = (h: string): void => {
    lateHosts.delete(normalizeHost(h));
  };
  const tracked: Fetcher = {
    async get(req, allowedHosts, opts) {
      // a host that gave no answer earlier in this tick is not asked again, not even inside a round
      const h = hostOfUrl(req.url);
      if (h !== null && hostsDown.has(h))
        return {
          ok: false,
          error: "network",
          detail: "host gave no answer earlier in this tick",
          url: req.url,
        };
      let out: Awaited<ReturnType<Fetcher["get"]>>;
      try {
        out = await deps.fetcher.get(req, allowedHosts, opts);
      } catch (e) {
        markDown(req.url, allowedHosts);
        throw e;
      }
      if (out.ok || out.answered === true) {
        if (h !== null) onHostAnswered(h);
      } else if (
        (out.error === "timeout" || out.error === "network") &&
        out.cached !== true // a cached robots.txt failure: no request was sent
      )
        markDown(req.url, allowedHosts);
      return out;
    },
  };

  const sharedAsws = createRoundShare<Awaited<ReturnType<Fetcher["get"]>>>();

  async function fetchDepth(
    dst: DepthState,
    nowMs: number,
  ): Promise<TickReport["fetched"][number]> {
    dst.lastAttempt = nowMs;
    dst.lastChecked = nowMs;
    const network = dst.src.station?.network;
    const urls: string[] = [];
    if (network === "jma-amedas") {
      if (!dst.src.endpoint.includes("YYYYMMDD_HH")) {
        dst.lastFetchFailure = { at_ms: nowMs, fetch_error: "network" };
        log(`display-recorder: depth source ${dst.id}: endpoint has no YYYYMMDD_HH`);
        return { source_id: dst.id, fetch_id: null, ok: false };
      }
      for (const back of JMA_ROUND_BACKS)
        urls.push(dst.src.endpoint.replace("YYYYMMDD_HH", jmaBlock(nowMs, back)));
    } else if (network === "bc-asws") {
      urls.push(dst.src.endpoint); // §20.26: one shared body per tick
    } else if (isSwobNetwork(network)) {
      const round = swobRoundUrls(dst.src.endpoint, nowMs);
      if (round === null) {
        dst.lastFetchFailure = { at_ms: nowMs, fetch_error: "network" };
        log(`display-recorder: depth source ${dst.id}: endpoint has no YYYYMMDD, YYYY-MM-DD, HH00`);
        return { source_id: dst.id, fetch_id: null, ok: false };
      }
      urls.push(...round);
    } else if (network === "nwac") {
      const one = nwacRoundUrl(dst.src.endpoint, nowMs);
      if (one === null) {
        dst.lastFetchFailure = { at_ms: nowMs, fetch_error: "network" };
        log(`display-recorder: depth source ${dst.id}: endpoint has no FROM_ISO, TO_ISO`);
        return { source_id: dst.id, fetch_id: null, ok: false };
      }
      urls.push(one);
    } else if (network === "suedtirol-meteo") {
      const one = suedtirolRoundUrl(dst.src.endpoint, nowMs);
      if (one === null) {
        dst.lastFetchFailure = { at_ms: nowMs, fetch_error: "network" };
        log(`display-recorder: depth source ${dst.id}: endpoint has no FROM_DATE, TO_DATE`);
        return { source_id: dst.id, fetch_id: null, ok: false };
      }
      urls.push(one);
    } else if (network === "avalanche-canada") {
      const one = avalancheCanadaRoundUrl(dst.src.endpoint, nowMs);
      if (one === null) {
        dst.lastFetchFailure = { at_ms: nowMs, fetch_error: "network" };
        log(`display-recorder: depth source ${dst.id}: endpoint has no FROM_ISO, TO_ISO`);
        return { source_id: dst.id, fetch_id: null, ok: false };
      }
      urls.push(one);
    } else if (network === "geosphere-tawes") {
      const one = tawesRoundUrl(dst.src.endpoint, nowMs);
      if (one === null) {
        dst.lastFetchFailure = { at_ms: nowMs, fetch_error: "network" };
        log(`display-recorder: depth source ${dst.id}: endpoint has no FROM_ISO, TO_ISO`);
        return { source_id: dst.id, fetch_id: null, ok: false };
      }
      urls.push(one);
    } else if (network === "meteofrance-obs") {
      // §20.22: one call WITHOUT `date` (the newest reading): the endpoint template minus its date parameter
      const one = dst.src.endpoint.endsWith("&date=DATE_ISO")
        ? dst.src.endpoint.slice(0, -"&date=DATE_ISO".length)
        : null;
      if (one === null) {
        dst.lastFetchFailure = { at_ms: nowMs, fetch_error: "network" };
        log(`display-recorder: depth source ${dst.id}: endpoint has no DATE_ISO`);
        return { source_id: dst.id, fetch_id: null, ok: false };
      }
      urls.push(one);
    } else urls.push(dst.src.endpoint); // snotel, slf-imis, lwd-bayern, arpav, lwd-smet, bc-asws: the fixed endpoint (avalanche-canada: its window above)
    let captured = Math.floor(nowMs / 1000) * 1000;
    let stamp = captureStampOf(captured);
    // one round = one snapshot, and only a whole round counts: if any URL fails (no answer, not 200, not
    // readable) nothing of the round becomes a snapshot (its bodies are archived without a slot)
    const got: { url: string; response: RawResponse; parse: DepthParse | null }[] = [];
    let fetchFailure: FailedCheck | null = null;
    let failed = false;
    for (const [i, url] of urls.entries()) {
      if (i > 0 && overBudget()) {
        // the tick budget is spent: the round is dropped without a trace (no failure, nothing archived). Its
        // slot is over: the attempt stays written, the next try is the next slot.
        return { source_id: dst.id, fetch_id: null, ok: false };
      }
      if (isSlotCapped(dst.src)) {
        // §20.18, §20.24, §20.25, §20.30 hard cap: write the attempt BEFORE sending; no record, no request
        let ok = false;
        try {
          ok = archive.tryAttempt(dst.id, captured, nowMs, 3_600_000, 2);
        } catch (e) {
          log(
            `display-recorder: depth source ${dst.id}: ${network ?? ""} attempt not recorded, nothing sent: ${e instanceof Error ? e.message : String(e)}`,
          );
        }
        if (!ok) {
          log(
            `display-recorder: depth source ${dst.id}: rate_cap (${network ?? ""}), nothing sent`,
          );
          failed = true;
          continue;
        }
      }
      if (network === "meteofrance-obs") {
        // §20.22 round 3: the attempt is written BEFORE the send (2 in a rolling hour at most): a restart loop cannot
        // ask the API again for the slot, whether or not the call leaves a body
        let ok = false;
        let unwritable = false;
        try {
          ok = archive.tryAttempt(dst.id, captured, nowMs, 3_600_000, 2, { url });
        } catch (e) {
          unwritable = true;
          log(
            `display-recorder: depth source ${dst.id}: archive_unwritable (${network}), attempt not recorded, nothing sent: ${e instanceof Error ? e.message : String(e)}`,
          );
        }
        if (!ok) {
          // our own cap or our own unwritable log, not a provider failure: no last_failure (as the consent networks)
          if (!unwritable)
            log(`display-recorder: depth source ${dst.id}: rate_cap (${network}), nothing sent`);
          failed = true;
          continue;
        }
      }
      // §20.26: every bc-asws source of one tick reads the same SD.csv; one request per tick, the outcome shared
      let out: Awaited<ReturnType<Fetcher["get"]>>;
      if (network === "bc-asws") {
        out = await sharedAsws.get(`${String(bcAswsSlot(nowMs))}|${url}`, () =>
          tracked.get({ url }, dst.src.allowed_hosts, { consent: false }),
        );
      } else
        out = await tracked.get({ url }, dst.src.allowed_hosts, {
          consent: dst.src.consent !== undefined,
        });
      // SWOB-ML: the current hour's file may not be published yet (404); any other failure drops the round
      if (isSwobNetwork(network) && i === urls.length - 1 && out.ok && out.response.status === 404)
        continue;
      if (!out.ok) {
        fetchFailure = { at_ms: nowMs, fetch_error: out.error };
        failed = true;
        if (out.error === "timeout" || out.error === "network") break; // the round is dropped anyway
        continue;
      }
      if (network === "bc-asws") {
        // §20.26: the round is the shared response's: its fetch instant is the capture for every source
        captured = Math.floor(out.response.fetched_at_ms / 1000) * 1000;
        stamp = captureStampOf(captured);
      }
      if (out.response.status !== 200) {
        fetchFailure = { at_ms: nowMs, status: out.response.status };
        failed = true;
        got.push({ url, response: out.response, parse: null });
        continue;
      }
      try {
        if (
          (network === "slf-imis" || network === "meteofrance-obs") &&
          out.response.final_url !== url
        )
          throw new Error("the response is not from the endpoint asked for (final_url differs)");
        if (
          (network === "suedtirol-meteo" ||
            network === "lwd-smet" ||
            network === "lwd-bayern" ||
            network === "arpav" ||
            network === "avalanche-canada" ||
            network === "bc-asws") &&
          out.response.final_url !== url
        )
          throw new Error("the response URL is not the request URL");
        if (network === "avalanche-canada" && !isJsonType(out.response.headers))
          throw new Error("the content type is not application/json (§20.30)");
        got.push({
          url,
          response: out.response,
          parse: parseDepthBody(
            dst.src,
            out.response.body,
            dst.stationId,
            url,
            out.response.fetched_at_ms,
            { capturedMs: captured, sha256: out.response.body_sha256 },
          ),
        });
      } catch (e) {
        dst.lastParseFailure = {
          at_ms: nowMs,
          parse: { error: "schema", detail: e instanceof Error ? e.message : String(e) },
        };
        failed = true;
        got.push({ url, response: out.response, parse: null });
      }
    }
    let firstId: number | null = null;
    for (const g of got) {
      const id = archive.recordFetch({
        source_id: dst.id,
        response: g.response,
        slot_ms: failed ? null : captured,
      });
      firstId ??= id;
      if (!failed && g.parse !== null)
        dst.files.push({ name: fileNameOf(dst.src, g.url), stamp, captured, parse: g.parse });
    }
    if (fetchFailure !== null) dst.lastFetchFailure = fetchFailure;
    if (!failed && got.length > 0) dst.lastSuccess = nowMs;
    // keep the last 14 days of files in memory
    dst.files = dst.files.filter((f) => f.captured >= nowMs - DEPTH_KEEP_MS);
    return { source_id: dst.id, fetch_id: firstId, ok: !failed && got.length > 0 };
  }

  function depthInput(dst: DepthState, all: readonly RecorderMarket[]): FeedSourceInput {
    const set = buildSnapshots(dst.files);
    const mine = all.filter((m) => m.source_id === dst.id);
    const byMarket = new Map<string, readonly DepthDay[]>();
    const soFarBy = new Map<string, DepthSoFar | null>();
    const hoursBy = new Map<string, readonly DepthReading[]>();
    const merged = mergedRows(set.snapshots);
    const hoursNow = deps.now();
    const openStarts = new Map<string, number>(); // market -> start anchor of the open day (ms)
    const brokenNotes = new Map<string, string[]>(); // market -> "<day>: depth data looks broken"
    let newest: { day: DepthDay; endMs: number } | null = null;
    // §20.22 ruling 13: the recorder holds ONE no-date reading per hourly capture, so a Meteo-France day's anchor is
    // resolved from that day's hourly captures together: every reading of the window, reaching anchor + 120 min
    const mfAnchorMm = (ms: number): number | null => {
      const rows = new Map<number, number>();
      let through = Number.NEGATIVE_INFINITY;
      for (const sn of set.snapshots) {
        for (const [t, v] of sn.rows) if (!rows.has(t)) rows.set(t, v.mm);
        for (const t of sn.times) through = Math.max(through, t);
      }
      if (through < ms + ANCHOR_WINDOW_MS) return null;
      const r = anchorValue(
        [...rows.entries()].map(([at_ms, mm]) => ({ at_ms, mm })),
        ms,
        dst.maxHs,
      );
      return "mm" in r ? r.mm : null;
    };
    const anchorMm = (ms: number): number | null =>
      dst.src.station?.network === "meteofrance-obs" ? mfAnchorMm(ms) : anchorMmOf(ms);
    const anchorMmOf = (ms: number): number | null =>
      resolveAnchor(set.snapshots, ms, dst.maxHs, {
        jmaBlocks: dst.src.station?.network === "jma-amedas",
        swobHours: isSwobNetwork(dst.src.station?.network),
      }).pinned?.r.mm ?? null;
    for (const m of mine) {
      let wd: ReturnType<typeof windowDays> = null;
      try {
        wd = windowDays(dst.src.day, m.window_start, m.window_end);
      } catch {
        wd = null;
      }
      const days: DepthDay[] = [];
      if (wd !== null && wd.length > 0) {
        const edges = [Number(wd[0]?.start ?? 0n) * 1000, ...wd.map((d) => Number(d.end) * 1000)];
        const mm = edges.map(anchorMm);
        // the open measuring day: the first window day whose END anchor is not resolved yet (§13.3b); none when
        // every day is complete
        const open = mm.findIndex((v, i) => i > 0 && v === null);
        if (open > 0) openStarts.set(m.market, edges[open - 1] ?? 0);
        for (let k = 1; k < edges.length; k++) {
          const a = mm[k - 1];
          const b = mm[k];
          const date = wd[k - 1]?.date;
          if (a === null || a === undefined || b === null || b === undefined || date === undefined)
            continue;
          const rise = dayRise(a, b, dst.src.depth_floor_mm ?? 20);
          if (rise === null) {
            // more than 1000 mm: shown as no value, and the market says why (once per day)
            const notes = brokenNotes.get(m.market) ?? [];
            const note = `${date}: depth data looks broken`;
            if (!notes.includes(note)) notes.push(note);
            brokenNotes.set(m.market, notes);
            continue;
          }
          const day = { day: date, mm: rise, start_mm: a, end_mm: b };
          days.push(day);
          const endMs = edges[k] ?? 0;
          if (newest === null || endMs > newest.endMs) newest = { day, endMs };
        }
      }
      byMarket.set(m.market, days);
      // §13.3b "hours": the station's readings over the window so far, one per UTC hour (display only)
      const ws = Number(m.window_start) * 1000;
      const we = Number(m.window_end) * 1000;
      if (Number.isFinite(ws) && Number.isFinite(we) && we > ws) {
        const limit = Math.min(HOURS_MAX, 24 * Math.ceil((we - ws) / DAY_MS) + 1);
        hoursBy.set(m.market, hourlyReadings(merged, ws, Math.min(hoursNow, we), dst.maxHs, limit));
      }
    }
    let reading: DepthReading | null = null;
    for (const sn of [...set.snapshots].reverse()) {
      reading = latestReading(sn, dst.maxHs);
      if (reading !== null) break;
    }
    for (const m of mine) {
      const startMs = openStarts.get(m.market);
      const startMm = startMs === undefined ? null : anchorMm(startMs);
      if (
        startMs === undefined ||
        startMm === null ||
        reading === null ||
        reading.at_ms <= startMs
      ) {
        soFarBy.set(m.market, null);
        continue;
      }
      const open = dayRise(startMm, reading.mm, dst.src.depth_floor_mm ?? 20);
      if (open === null) {
        soFarBy.set(m.market, null); // over 1000 mm: broken, like a broken day
        continue;
      }
      soFarBy.set(m.market, {
        start_mm: startMm,
        start_at_ms: startMs,
        now_mm: reading.mm,
        now_at_ms: reading.at_ms,
        open_day_mm: open,
        provisional_mm: 0, // the feed adds the completed days' total
      });
    }
    const failures = [dst.lastFetchFailure, dst.lastParseFailure].filter(
      (f): f is FailedCheck => f !== null,
    );
    failures.sort((a, b) => b.at_ms - a.at_ms);
    const latest: SignerLatest | null =
      newest === null
        ? null
        : {
            day: newest.day.day,
            mm: newest.day.mm,
            unit: "mm",
            digits_text: String(newest.day.mm),
            period: "day",
            stamp_as_printed: null,
            stamp_utc_ms: newest.endMs,
            fetched_at_ms: dst.lastSuccess ?? newest.endMs,
            parse_ok: true,
          };
    return {
      source: dst.src,
      display: deps.display.get(dst.id) ?? {
        name: dst.src.resort,
        place: dst.src.resort,
        region: dst.src.region,
      },
      learned: null,
      signers: [
        {
          index: 0,
          latest,
          last_success_at_ms: dst.lastSuccess,
          last_failure: failures[0] ?? null,
          last_checked_at_ms: dst.lastChecked,
          pins: new Map(),
        },
      ],
      markets: mine.map((m) => {
        const extra = brokenNotes.get(m.market) ?? [];
        return extra.length === 0
          ? m
          : { ...m, notes: [...m.notes, ...extra.filter((n) => !m.notes.includes(n))] };
      }),
      powscout: null,
      reported: new Map(),
      depth: {
        depth_now: reading === null ? null : { mm: reading.mm, at_ms: reading.at_ms },
        markets: byMarket,
        so_far: soFarBy,
        hours: hoursBy,
      },
    };
  }
  const period = (e: SourceEntry): string => (e.report?.field !== undefined ? "24h" : "day");

  function apply(st: State, row: FetchRow): void {
    const parse = row.parse;
    if (parse === null) return;
    st.lastChecked = Math.max(st.lastChecked ?? row.fetched_at_ms, row.fetched_at_ms);
    st.firstFetch = Math.min(st.firstFetch ?? row.fetched_at_ms, row.fetched_at_ms);
    st.lastAttempt = Math.max(st.lastAttempt ?? row.fetched_at_ms, row.fetched_at_ms);
    if (!parse.ok) {
      st.lastParseFailure = {
        at_ms: row.fetched_at_ms,
        parse: { error: parse.error, detail: parse.detail },
      };
      return;
    }
    st.lastSuccess = row.fetched_at_ms;
    if (row.stamp !== null && !st.stamps.has(row.stamp))
      st.stamps.set(row.stamp, row.fetched_at_ms);
    let newest: { day: string; mm: number } | null = null;
    for (const d of parse.days) {
      if ("missing" in d || !d.final) continue;
      st.reported.set(d.day, d.mm); // the most recent ok parse showing the day wins
      if (newest === null || d.day > newest.day) newest = { day: d.day, mm: d.mm };
    }
    if (newest !== null)
      st.latest = {
        day: newest.day,
        mm: newest.mm,
        unit: "mm",
        digits_text: String(newest.mm),
        period: period(st.e),
        stamp_as_printed: typeof parse.stamp === "string" ? parse.stamp : null,
        stamp_utc_ms: null,
        fetched_at_ms: row.fetched_at_ms,
        parse_ok: true,
      };
  }
  for (const st of states) for (const row of archive.listFetches(st.id)) apply(st, row);

  // Display only: the first time each distinct page stamp was seen stands in for the stamp instant.
  const learned = (st: State, nowMs: number): UpdateWindow | null =>
    learnUpdateWindow(st.e, [...st.stamps.values()], nowMs);

  function due(st: State, nowMs: number, all: readonly RecorderMarket[]): boolean {
    if (st.lastAttempt === null) return true;
    const slot = nextSlot(
      st.e,
      {
        learned: learned(st, nowMs),
        markets: all
          .filter((m) => m.source_id === st.id)
          .map((m) => ({
            window_start: m.window_start,
            window_end: m.window_end,
            final: m.final_seen_at_ms !== null,
          })),
        first_fetch_ms: st.firstFetch,
        hasDay: (d) => st.reported.has(d),
      },
      st.lastAttempt,
    );
    return slot !== null && slot.at_ms <= nowMs;
  }

  async function fetchOne(st: State, nowMs: number): Promise<TickReport["fetched"][number]> {
    const from = isoDay(nowMs - 14 * DAY_MS);
    const to = isoDay(nowMs);
    const responses: RawResponse[] = [];
    st.lastAttempt = nowMs;
    st.lastChecked = nowMs;
    for (const [i, req] of st.parser.requests(st.e, from, to).entries()) {
      if (i > 0 && overBudget()) {
        // the tick budget is spent: round dropped without a failure or an archived body; its interval is over
        return { source_id: st.id, fetch_id: null, ok: false };
      }
      const out = await tracked.get(req, st.src.allowed_hosts);
      if (!out.ok) {
        st.lastFetchFailure = { at_ms: nowMs, fetch_error: out.error };
        return { source_id: st.id, fetch_id: null, ok: false };
      }
      responses.push(out.response);
    }
    const ids = responses.map((r) => archive.recordFetch({ source_id: st.id, response: r }));
    const first = ids[0];
    if (first === undefined) return { source_id: st.id, fetch_id: null, ok: false };
    const result = st.parser.parse(st.e, responses);
    archive.setParse(
      first,
      result,
      result.ok && typeof result.stamp === "string" ? result.stamp : null,
    );
    const row = archive.getFetch(first);
    if (row !== undefined) apply(st, row);
    return { source_id: st.id, fetch_id: first, ok: result.ok };
  }

  function input(st: State, nowMs: number, all: readonly RecorderMarket[]): FeedSourceInput {
    const display = deps.display.get(st.id) ?? {
      name: st.src.resort,
      place: st.src.resort,
      region: st.src.region,
    };
    const w = learned(st, nowMs);
    const failures = [st.lastFetchFailure, st.lastParseFailure].filter(
      (f): f is FailedCheck => f !== null,
    );
    failures.sort((a, b) => b.at_ms - a.at_ms);
    return {
      source: st.src,
      display,
      learned: w === null ? null : { median_min: w.median_min },
      signers: [
        {
          index: 0,
          latest: st.latest,
          last_success_at_ms: st.lastSuccess,
          last_failure: failures[0] ?? null,
          last_checked_at_ms: st.lastChecked,
          pins: new Map(),
        },
      ],
      markets: all.filter((m) => m.source_id === st.id),
      powscout: null,
      reported: st.reported,
    };
  }

  return {
    async tick() {
      const nowMs = deps.now();
      let markets: readonly RecorderMarket[] = [];
      try {
        markets = deps.markets();
      } catch (e) {
        log(
          `display-recorder: market records unreadable: ${e instanceof Error ? e.message : String(e)}`,
        );
      }
      const fetched: TickReport["fetched"] = [];
      startTick();
      stationSet?.reload(); // between ticks only (§21.5)
      // Each source in its own try/catch: one failing source never stops the others (4.8).
      // Order: every source on a host that answered last tick first; the hosts that were silent are probed last.
      const manualHosts = (st: State): string[] => {
        // the 14-day window is only used to name the hosts; a manual source's requests do not reach past it today
        try {
          const urls = st.parser
            .requests(st.e, isoDay(nowMs - 14 * DAY_MS), isoDay(nowMs))
            .map((r) => r.url);
          return hostsOfUrls(urls, st.src.allowed_hosts);
        } catch {
          return st.src.allowed_hosts.map(normalizeHost);
        }
      };
      /** Runs a manual source; true when it started (a request was possible), false when it waits. */
      const runManual = async (st: State, hosts: readonly string[]): Promise<boolean> => {
        try {
          if (!canStart(hosts)) return false;
          fetched.push(await fetchOne(st, nowMs));
        } catch (e) {
          st.lastAttempt = nowMs;
          st.lastChecked = nowMs;
          st.lastFetchFailure = { at_ms: nowMs, fetch_error: "network" };
          log(
            `display-recorder: source ${st.id} failed: ${e instanceof Error ? e.message : String(e)}`,
          );
          fetched.push({ source_id: st.id, fetch_id: null, ok: false });
        }
        return true;
      };
      // depth sources: one round at :07 and :37 UTC (nwac and slf-imis: hourly at :07) (a start with no earlier attempt fetches at once)
      const depthDue = (dst: DepthState): boolean => {
        const net = dst.src.station?.network;
        const slot =
          net === "bc-asws"
            ? bcAswsSlot(nowMs)
            : isSlotCapped(dst.src) ||
                net === "slf-imis" ||
                net === "suedtirol-meteo" ||
                net === "meteofrance-obs"
              ? hourlySlot(nowMs)
              : net === "geosphere-tawes"
                ? tawesSlot(nowMs)
                : depthSlot(nowMs);
        return dst.lastAttempt === null || dst.lastAttempt < slot;
      };
      const depthHosts = (dst: DepthState): string[] =>
        hostsOfUrls([dst.src.endpoint], dst.src.allowed_hosts);
      /** Runs a depth source; true when it started, false when it waits or (consent) skips its slot. */
      const runDepth = async (dst: DepthState, hosts: readonly string[]): Promise<boolean> => {
        try {
          if (isSlotCapped(dst.src)) {
            // one capped request; the archive's 2-per-rolling-hour cap stays the hard limit. A source that cannot
            // start (the budget is spent, or its host gave no answer in this tick) waits: no request, no attempt
            // row, no failure, and lastAttempt untouched, so it stays due for the next tick of the slot.
            if (overBudget() || hosts.some((h) => hostsDown.has(normalizeHost(h)))) {
              tb.consentSkipped++;
              return false;
            }
          } else if (!canStart(hosts)) return false;
          fetched.push(await fetchDepth(dst, nowMs));
        } catch (e) {
          dst.lastAttempt = nowMs;
          dst.lastChecked = nowMs;
          dst.lastFetchFailure = { at_ms: nowMs, fetch_error: "network" };
          log(
            `display-recorder: depth source ${dst.id} failed: ${e instanceof Error ? e.message : String(e)}`,
          );
          fetched.push({ source_id: dst.id, fetch_id: null, ok: false });
        }
        return true;
      };
      const lateManual: [State, string[]][] = [];
      const lateDepth: [DepthState, string[]][] = [];
      // 1. consent (slot-capped) depth sources, least recently attempted first (ties by id): their hosts are
      // rationed hardest, so they go first, and the ones a slow tick could not reach go first in the next
      const consentOrder = depthStates
        .filter((d) => isSlotCapped(d.src))
        .sort((a, b) => (a.lastAttempt ?? -1) - (b.lastAttempt ?? -1) || a.id - b.id);
      for (const dst of consentOrder) {
        if (depthDue(dst)) await runDepth(dst, depthHosts(dst));
      }
      // 2. manual sources
      for (const st of states) {
        try {
          if (!due(st, nowMs, markets)) continue;
          const hosts = manualHosts(st);
          if (isLate(hosts)) lateManual.push([st, hosts]);
          else await runManual(st, hosts);
        } catch (e) {
          log(
            `display-recorder: source ${st.id} skipped: ${e instanceof Error ? e.message : String(e)}`,
          );
        }
      }
      // 3. the other depth sources
      for (const dst of depthStates) {
        if (isSlotCapped(dst.src) || !depthDue(dst)) continue;
        const hosts = depthHosts(dst);
        if (isLate(hosts)) lateDepth.push([dst, hosts]);
        else await runDepth(dst, hosts);
      }
      // 4. stations
      const runStations = async (gate: Parameters<StationSetFetch>[1]): Promise<number> => {
        if (stationSet === null) return 0;
        try {
          const got = await stationSet.fetchDue(nowMs, gate);
          fetched.push(...got);
          return got.length;
        } catch (e) {
          log(`display-recorder: stations failed: ${e instanceof Error ? e.message : String(e)}`);
          return 0;
        }
      };
      await runStations({
        canStart,
        onHostDown,
        onHostAnswered,
        overBudget,
        isLate: (hs) => {
          const late = isLate(hs);
          if (late) tb.lateStations++; // a due station that waits for the late probe
          return late;
        },
        phase: "normal",
      });
      // 5. the late probe: at most ONE late host per tick, the one probed longest ago, outside the budget and with
      // its own cut-off; one due source on it. If the host answers it leaves the late set.
      const probeOrder = [...lateHosts]
        .filter((h) => !hostsDown.has(h))
        .sort((a, b) => (lastProbe.get(a) ?? -1) - (lastProbe.get(b) ?? -1) || a.localeCompare(b));
      // due sources on a late host: they wait (old last_checked and status stay) unless this tick probes them
      let lateWaiting = lateManual.length + lateDepth.length + tb.lateStations;
      lateMode = true;
      for (const h of probeOrder) {
        const onH = (hosts: readonly string[]): boolean =>
          hosts.some((x) => normalizeHost(x) === h);
        let started = false;
        const m = lateManual.find(([, hs]) => onH(hs));
        const d = lateDepth.find(([, hs]) => onH(hs));
        if (m !== undefined) started = await runManual(m[0], m[1]);
        if (!started && d !== undefined) started = await runDepth(d[0], d[1]);
        if (!started)
          started =
            (await runStations({
              canStart,
              onHostDown,
              onHostAnswered,
              overBudget,
              isLate: onH,
              phase: "late",
              limit: 1,
            })) > 0;
        if (started) {
          lateWaiting--; // the probed source is no longer waiting
          lastProbe.set(h, tickNo);
          break;
        }
      }
      lateMode = false;
      if (tb.deferred > 0 || tb.consentSkipped > 0 || lateWaiting > 0) {
        const why = [
          ...(hostsDown.size > 0 ? [`no answer from ${[...hostsDown].sort().join(", ")}`] : []),
          ...(tb.budgetSpent ? ["tick budget"] : []),
        ].join("; ");
        const parts = [
          ...(tb.deferred > 0
            ? [`${String(tb.deferred)} sources left for the next tick (${why})`]
            : []),
          ...(tb.consentSkipped > 0
            ? [`${String(tb.consentSkipped)} consent sources wait for the next tick`]
            : []),
          ...(lateWaiting > 0
            ? [
                `${String(lateWaiting)} sources wait on late hosts (${[...lateHosts].sort().join(", ")})`,
              ]
            : []),
        ];
        log(`display-recorder: ${parts.join("; ")}`);
      }
      const inputs: FeedSourceInput[] = [];
      const ids: number[] = [];
      for (const st of states) {
        try {
          const i = input(st, nowMs, markets);
          sourceFeedText(i, nowMs); // refuse a feed that cannot be rendered before anything is written
          inputs.push(i);
          ids.push(st.id);
        } catch (e) {
          log(
            `display-recorder: feed of source ${st.id} skipped: ${e instanceof Error ? e.message : String(e)}`,
          );
        }
      }
      for (const dst of depthStates) {
        try {
          const i = depthInput(dst, markets);
          sourceFeedText(i, nowMs);
          inputs.push(i);
          ids.push(dst.id);
        } catch (e) {
          log(
            `display-recorder: feed of depth source ${dst.id} skipped: ${e instanceof Error ? e.message : String(e)}`,
          );
        }
      }
      writeFeed(deps.feedDir, inputs, nowMs);
      try {
        stationSet?.writeFeed(nowMs);
      } catch (e) {
        log(`display-recorder: station feed failed: ${e instanceof Error ? e.message : String(e)}`);
      }
      return { fetched, feeds: ids };
    },
    prune() {
      return runPrune({
        archive,
        stateDir: deps.stateDir,
        signerIndex: 0,
        sourceIds: [
          ...states.map((s) => s.id),
          ...depthStates.map((s) => s.id),
          ...(stationSet?.ids() ?? []),
        ],
        now: deps.now,
        scanMarkets: () => Promise.resolve([]),
        pinMarkets: () => [],
        // No chain access: the recorder own clock is its chain time (4.8).
        readClock: () => Promise.resolve(BigInt(Math.floor(deps.now() / 1000))),
        readStatus: () => Promise.resolve({ ok: false }),
        ...(deps.quotaBytes === undefined ? {} : { quotaBytes: deps.quotaBytes }),
      });
    },
    close() {
      archive.close();
    },
  };
}
