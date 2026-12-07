// The checker's loop (docs/oracle.md §19.1 "The loop"): schedule -> fetch -> archive -> parse -> pins, a market
// scan every ORACLE_MARKET_SCAN_S, the watcher, the daily prune, the health file, and the three IPC handlers.
// Single-threaded: one tick every 15 s of wall time, never two at once. It reads the chain and the web; it never
// sends a transaction and holds no key (O34).
import { chmodSync, existsSync, readdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isParserDrift, parserFor } from "../adapter.ts";
import type { Parser, RawResponse } from "../adapter.ts";
import type { Archive } from "../archive.ts";
import type { Fetcher } from "../fetch.ts";
import type { PinStore } from "../pins.ts";
import { runPrune } from "../prune.ts";
import { createRoundShare } from "../shared-round.ts";
import { normalizeHost } from "../text.ts";
import type { MarketInfo } from "../prune.ts";
import {
  learnUpdateWindow,
  nextSlot,
  isSlotCapped,
  nwacLatestSlotToday,
  tawesLatestSlot,
  NO_DATA_TIMEOUT_MS,
} from "../schedule.ts";
import type { ScheduleCtx, UpdateWindow } from "../schedule.ts";
import { BACKUP_GRACE_MS, lockTimeMs, observe } from "../settle.ts";
import type { MarketSpec, PinLookup } from "../settle.ts";
import type { SourceEntry } from "../sources.ts";
import type { PowConfig } from "../../../services/common/src/config.ts";
import { PublicKey } from "../../../services/common/src/solana.ts";
import type { MarketAccount } from "../../../services/common/src/types.ts";
import type { ChainClock, ChainReader } from "./chain.ts";
import { pruneEvidenceBodies, writeEvidence } from "./evidence.ts";
import type { IpcHandlers } from "./ipc.ts";
import type { KeydClient } from "./keyd-client.ts";
import { handleSign, marketSpecFor } from "./sign.ts";
import type { SignerSettings } from "./settings.ts";
import { judgeProposal, mismatchAlert } from "./watcher.ts";

const DAY_MS = 86_400_000;
const MISSED_SLOT_MS = 900_000; // 15 min
const WATCH_EVERY_MS = 600_000;
const CONFIRM_MS = 600_000; // pins.ts CONFIRM_MS: a rolling value needs 10 min of slot time
const PRUNE_UTC_HOUR = 3;

// ------------------------------------------------------------------------------------------------ health

export interface SignerHealth {
  index: string;
  pubkey: string;
  build: string;
  sources_ok: number[];
  sources_failing: number[];
  last_scan_chain_s: string | null;
  clock_skew_s: number | null;
  /** Auto DEPTH_GAIN sources only (§20.14.11): source id -> the last 7 pinned anchors. Absent when there is none. */
  depth_anchors?: Record<string, { anchor_utc: string; mm: number }[]>;
  markets: {
    market_id: string;
    status: string;
    observation: {
      outcome: number;
      value_mm: number;
      observed_until: string;
      raw_data_hash: string;
    } | null;
    reason: string | null;
  }[];
}

const HEALTH_FIELDS = [
  "index",
  "pubkey",
  "build",
  "sources_ok",
  "sources_failing",
  "last_scan_chain_s",
  "clock_skew_s",
  "depth_anchors",
  "markets",
] as const;

/** `<state>/health.json`, atomic, mode 0600, the listed fields only (no signature, token, key, RPC URL or path). */
export function writeHealth(stateDir: string, h: Record<string, unknown>): void {
  const out: Record<string, unknown> = {};
  for (const k of HEALTH_FIELDS) if (k in h) out[k] = h[k];
  const tmp = join(stateDir, "health.json.tmp");
  writeFileSync(tmp, JSON.stringify(out, null, 2) + "\n", { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, join(stateDir, "health.json"));
}

/** Markets whose bodies prune must not touch: every series row's market and every directory under evidence/. */
export function signerPinMarkets(pins: { seriesMarkets(): string[] }, stateDir: string): string[] {
  const out = new Set<string>(pins.seriesMarkets());
  const root = join(stateDir, "evidence");
  if (existsSync(root))
    for (const name of readdirSync(root))
      if (statSync(join(root, name)).isDirectory()) out.add(name);
  return [...out].sort();
}

// ------------------------------------------------------------------------------------------------ service

export interface ServiceDeps {
  settings: SignerSettings;
  config: PowConfig;
  sources: ReadonlyMap<number, SourceEntry>;
  archive: Archive;
  pins: PinStore;
  chain: ChainReader;
  clock: ChainClock;
  keyd: KeydClient;
  fetcher: Fetcher;
  ownPubkey: PublicKey;
  wallNow: () => number;
  log: (msg: string, fields?: Record<string, unknown>) => void;
}
export interface SignerService {
  handlers: IpcHandlers;
  tick(): Promise<void>;
  /** Resolves when no source lane is running (shutdown, tests). */
  idle(): Promise<void>;
  /** Shutdown: no new source round starts after this (a round in flight finishes). */
  stop(): void;
  /** Ids of the sources whose lane is running now. */
  pending(): number[];
  alert(kind: string, subject: string): void;
}

interface SrcState {
  src: SourceEntry;
  parser: Parser;
  lastSlot: number | null; // the last slot that was processed (fetched, failed or marked as a gap)
  consecutiveFailures: number;
  lastOkMs: number | null;
  failing: boolean;
}
interface CachedMarket {
  address: PublicKey;
  account: MarketAccount;
  spec: MarketSpec | null;
  reason: string | null; // why there is no spec
  final: boolean;
}

/** §20.18: at most this many nwac attempts per source in this window, per client. */
export const NWAC_CAP_MAX = 2;
export const NWAC_CAP_WINDOW_MS = 3_600_000;
/** §20.20: at most this many geosphere-tawes attempts per source in that window (one round an hour, 1 request). */
export const TAWES_CAP_MAX = 3;

const isoDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

export function createSignerService(d: ServiceDeps): SignerService {
  const { settings, archive, pins, chain, clock } = d;
  const letter = settings.letter;
  const alerted = new Set<string>();
  const alert = (kind: string, subject: string): void => {
    if (alerted.has(subject)) return;
    alerted.add(subject);
    d.log("alert", { kind, subject });
  };

  // ---- sources that are read automatically (manual sources have no parser, O23)
  const states: SrcState[] = [];
  for (const src of [...d.sources.values()].sort((a, b) => a.id - b.id)) {
    if (src.settlement !== "auto") continue;
    const parser = parserFor(src);
    if (parser === null) continue;
    let last: number | null = null;
    for (const r of archive.listFetches(src.id))
      last = Math.max(last ?? 0, r.slot_ms ?? r.fetched_at_ms);
    for (const g of archive.gaps(src.id)) last = Math.max(last ?? 0, g.to_ms);
    states.push({
      src,
      parser,
      lastSlot: last,
      consecutiveFailures: 0,
      lastOkMs: null,
      failing: false,
    });
  }
  const stateOf = new Map(states.map((s) => [s.src.id, s]));
  const isDepth = (s: SourceEntry): boolean => s.metric === "DEPTH_GAIN";

  let cache = new Map<string, CachedMarket>();
  let lastScanChainS: bigint | null = null;
  let lastScanAtMs = 0;
  let lastWatchAtMs = 0;
  let lastPruneAtMs: number | null = null;
  const evidenceDone = new Set<string>();

  // ---- scheduler context
  const learned = (st: SrcState, nowMs: number): UpdateWindow | null => {
    const stamps = new Map<string, number>();
    for (const r of archive.listFetches(st.src.id))
      if (r.stamp !== null && !stamps.has(r.stamp)) stamps.set(r.stamp, r.fetched_at_ms);
    return learnUpdateWindow(st.src, [...stamps.values()], nowMs);
  };
  const firstFetch = (st: SrcState): number | null =>
    archive.listFetches(st.src.id)[0]?.fetched_at_ms ?? null;
  const ctxFor = (st: SrcState): ScheduleCtx => ({
    learned: learned(st, d.wallNow()),
    markets: [...cache.values()]
      .filter((m) => m.account.source_id === st.src.id || m.spec?.backup?.id === st.src.id)
      .map((m) => ({
        window_start: m.account.window_start,
        window_end: m.account.window_end,
        final: m.final,
      })),
    first_fetch_ms: firstFetch(st),
    hasDay: (day) => pins.get(st.src.id, day) !== undefined,
  });

  /**
   * primary_closed(source, day) (§19.1b, §19.7a item 1): every primary slot scheduled at or before the backup
   * deadline has been processed, and a primary value first seen at or before the deadline that is still
   * unconfirmed has had the first later slot that could confirm it processed too.
   */
  const primaryClosed = (sourceId: number, day: string): boolean => {
    const st = stateOf.get(sourceId);
    if (st === undefined || st.lastSlot === null) return false;
    const deadline = lockTimeMs(st.src, day) + BACKUP_GRACE_MS;
    const ctx = ctxFor(st);
    const upcoming = nextSlot(st.src, ctx, st.lastSlot);
    if (upcoming !== null && upcoming.at_ms <= deadline) return false;
    const run = pins.openRun(sourceId, day);
    if (run !== undefined && run.first_slot_ms <= deadline) {
      const confirming = nextSlot(st.src, ctx, run.first_slot_ms + CONFIRM_MS - 1);
      if (confirming !== null && confirming.at_ms > st.lastSlot) return false;
    }
    return true;
  };
  const lookup: PinLookup = {
    get: (sourceId, day) => pins.get(sourceId, day),
    primaryClosed,
  };

  /**
   * Depth alerts only (§20.14.7): true while some non-final market of the source has its window
   * `[window_start - 120 min, window_end + 72 h]` around the instant.
   */
  const coverFor =
    (sourceId: number) =>
    (atMs: number): boolean =>
      [...cache.values()].some(
        (m) =>
          !m.final &&
          m.account.source_id === sourceId &&
          atMs >= (Number(m.account.window_start) - 7200) * 1000 &&
          atMs <= (Number(m.account.window_end) + 72 * 3600) * 1000,
      );

  // R13: a round left half-done by a crash is ingested again from its archived bodies, oldest first, before any
  // slot. Done once, after the first market scan, so the alert coverage is real (alerts only).
  let reingested = false;
  function reingestAll(): void {
    reingested = true;
    for (const st of states) {
      if (!isDepth(st.src)) continue;
      try {
        const r = pins.reingestDepth(st.src, archive, { cover: coverFor(st.src.id) });
        for (const s of r.skipped)
          d.log("depth_reingest_skipped", { source_id: st.src.id, slot_ms: s.slot_ms, why: s.why });
        for (const a of r.alerts) alert(a.kind, a.subject);
      } catch (e) {
        d.log("depth_reingest_failed", {
          source_id: st.src.id,
          error: e instanceof Error ? e.message : "unknown",
        });
      }
    }
  }

  // ---- fetching
  const sharedAsws = createRoundShare<Awaited<ReturnType<Fetcher["get"]>>>();
  async function runSlot(st: SrcState, slotMs: number): Promise<void> {
    const src = st.src;
    const wall = d.wallNow();
    // clock_ok is read before the first request and again just before the rows are written; both must be good
    const clockBefore = clock.clockOk();
    const responses: RawResponse[] = [];
    /** A failed round: the failure counters, the alerts and the gap. */
    const failRound = (error: string): void => {
      st.consecutiveFailures += 1;
      if (error === "robots") alert("robots_disallow", `robots_disallow:${letter}:${src.id}`);
      // §20.18: nwac rounds are hours apart by design, so only 2 consecutive failed rounds count
      const nwac = isSlotCapped(src);
      if (
        nwac
          ? st.consecutiveFailures >= 2
          : st.consecutiveFailures >= 4 || (st.lastOkMs !== null && wall - st.lastOkMs > 7_200_000)
      ) {
        st.failing = true;
        alert("source_down", `source_down:${letter}:${src.id}:${isoDay(wall)}`);
      }
      const from_ms = Math.min(st.lastSlot ?? slotMs - 1, slotMs - 1);
      archive.markGap({ source_id: src.id, from_ms, to_ms: slotMs, reason: "fetch_failed" });
    };
    const from = isoDay(wall - 14 * DAY_MS);
    const to = isoDay(wall);
    // a depth round's URLs derive from the slot, so every checker asks for the same files (§20.14.2)
    for (const req of st.parser.requests(src, from, to, slotMs)) {
      if (isSlotCapped(src)) {
        // §20.18 hard cap: the attempt is written BEFORE sending; no record, no request
        let ok: boolean;
        try {
          ok = archive.tryAttempt(src.id, slotMs, wall, NWAC_CAP_WINDOW_MS, NWAC_CAP_MAX);
        } catch (e) {
          d.log("nwac_attempt_unwritable", {
            source_id: src.id,
            error: e instanceof Error ? e.message : "unknown",
          });
          return;
        }
        if (!ok) {
          d.log("rate_cap", { source_id: src.id, slot_ms: slotMs });
          return;
        }
      }
      if (src.station?.network === "geosphere-tawes") {
        // §20.20: the attempt is written BEFORE sending, so a failed round leaves an attempts row and a restart does
        // not repeat it (hasAttempt in schedule); at most TAWES_CAP_MAX per hour and source
        let ok: boolean;
        try {
          ok = archive.tryAttempt(src.id, slotMs, wall, NWAC_CAP_WINDOW_MS, TAWES_CAP_MAX);
        } catch (e) {
          d.log("tawes_attempt_unwritable", {
            source_id: src.id,
            error: e instanceof Error ? e.message : "unknown",
          });
          return;
        }
        if (!ok) {
          d.log("rate_cap", { source_id: src.id, slot_ms: slotMs });
          return;
        }
      }
      // §20.26: every bc-asws source of one slot reads the same SD.csv; one request per (URL, slot) and process,
      // the outcome (a failure too) shared by the other sources of the slot
      let out: Awaited<ReturnType<Fetcher["get"]>>;
      if (src.station?.network === "bc-asws") {
        out = await sharedAsws.get(`${String(slotMs)}|${req.url}`, () =>
          d.fetcher.get(req, src.allowed_hosts, { consent: false }),
        );
      } else
        out = await d.fetcher.get(req, src.allowed_hosts, {
          consent: src.consent !== undefined,
        });
      if (!out.ok) {
        failRound(out.error);
        return;
      }
      responses.push(out.response);
    }
    // Archive before parse (O11): every body is stored with its row first. clock_ok: good at the start and now.
    const clockOk = clockBefore && clock.clockOk();
    const ids = responses.map((r) =>
      archive.recordFetch({ source_id: src.id, response: r, slot_ms: slotMs, clock_ok: clockOk }),
    );
    const first = ids[0];
    if (first === undefined) return;
    const result = st.parser.parse(src, responses);
    archive.setParse(
      first,
      result,
      result.ok && typeof result.stamp === "string" ? result.stamp : null,
    );
    if (isParserDrift(result))
      alert("parser_drift", `parser_drift:${letter}:${src.id}:${isoDay(wall)}`);
    if (result.ok) {
      st.consecutiveFailures = 0;
      st.failing = false;
      st.lastOkMs = wall;
    } else {
      st.consecutiveFailures += 1;
      // §20.18: for nwac a failed parse (an error page, parser_drift) is a failed slot round too
      if (isSlotCapped(src) && st.consecutiveFailures >= 2) {
        st.failing = true;
        alert("source_down", `source_down:${letter}:${src.id}:${isoDay(wall)}`);
      }
    }
    if (!clockOk) alert("clock_skew", `clock_skew:${letter}:${isoDay(wall)}`);
    if (result.ok && result.depth !== undefined && clockOk) {
      // depth_stale (R12): the newest valid reading is more than 3 h older than the capture
      const maxHs = src.max_hs_mm ?? 0;
      // §20.18: an nwac round is compared with its `to` (the slot hour), so a late catch-up is not called stale
      const staleRef = isSlotCapped(src)
        ? Math.floor(slotMs / 3_600_000) * 3_600_000
        : result.depth.capture_ms;
      let newest: number | null = null;
      for (const [at, mm] of result.depth.rows)
        if (mm >= -50 && mm <= maxHs && (newest === null || at > newest)) newest = at;
      if (
        (newest === null || staleRef - newest > 3 * 3_600_000) &&
        coverFor(src.id)(result.depth.capture_ms)
      )
        alert("depth_stale", `depth_stale:${letter}:${src.id}:${isoDay(wall)}`);
    }
    const ing = pins.ingest(src, archive, first, {
      clockOk,
      learned: learned(st, wall),
      with: ids.slice(1),
      ...(isDepth(src) ? { cover: coverFor(src.id) } : {}),
    });
    for (const a of ing.alerts) alert(a.kind, a.subject);
  }

  /** One source: its first snapshot, or every slot that is due. Never throws. */
  async function scheduleOne(st: SrcState): Promise<void> {
    try {
      const now = d.wallNow();
      if (st.lastSlot === null) {
        // First start for this source: one snapshot now, then the schedule. lastSlot is set only when the round is
        // over (a scan during the round must see the primary as not closed, primaryClosed).
        if (stopping) return;
        try {
          await firstStart(st, now);
        } finally {
          st.lastSlot = now;
        }
        return;
      }
      await dueSlots(st, now);
    } catch (e) {
      d.log("source_failed", {
        source_id: st.src.id,
        error: e instanceof Error ? e.message : "unknown",
      });
    }
  }

  async function firstStart(st: SrcState, now: number): Promise<void> {
    if (isSlotCapped(st.src)) {
      // §20.18 restarts: no round at a time that is not a slot; only the most recent slot of the local day,
      // once, if it has no archived round for this source (catch-up)
      const slot = nwacLatestSlotToday(st.src, now);
      if (
        slot !== null &&
        !archive.hasAttempt(st.src.id, slot) &&
        !archive.listFetches(st.src.id).some((r) => r.slot_ms === slot)
      )
        await runSlot(st, slot);
      return;
    }
    if (st.src.station?.network === "geosphere-tawes") {
      // §20.20 restarts: no round at a time that is not a slot; only the current hour's slot (HH:12 UTC), once,
      // if it has no archived round for this source (catch-up)
      const slot = tawesLatestSlot(now);
      if (
        !archive.hasAttempt(st.src.id, slot) &&
        !archive.listFetches(st.src.id).some((r) => r.slot_ms === slot)
      )
        await runSlot(st, slot);
      return;
    }
    await runSlot(st, now);
  }

  async function dueSlots(st: SrcState, now: number): Promise<void> {
    if (st.lastSlot === null) return;

    for (let guard = 0; guard < 200; guard++) {
      if (stopping) break;
      const next = nextSlot(st.src, ctxFor(st), st.lastSlot);
      if (next === null || next.at_ms > now) break;
      if (now - next.at_ms > MISSED_SLOT_MS) {
        // A slot missed by more than 15 min (process down) is recorded, not run late.
        archive.markGap({
          source_id: st.src.id,
          from_ms: st.lastSlot,
          to_ms: next.at_ms,
          reason: "process_down",
        });
        alert("archive_gap", `archive_gap:${letter}:${st.src.id}:${isoDay(now)}`);
        st.lastSlot = next.at_ms;
        continue;
      }
      const slot = next.at_ms;
      try {
        await runSlot(st, slot);
      } finally {
        st.lastSlot = slot;
      }
    }
  }

  // ---- host lanes (2026-12-06): sources that share any allowed host are one lane (union-find); inside a lane the
  // sources run serially in id order, lanes run concurrently and detached, so a hanging host delays only the
  // sources on that host, never the market scan, the dispute watch or the clock refresh.
  const lanes: SrcState[][] = (() => {
    const parent = states.map((_, i) => i);
    const find = (x: number): number => {
      let r = x;
      while (parent[r] !== r) r = parent[r] as number;
      let c = x;
      while (parent[c] !== r) {
        const n = parent[c] as number;
        parent[c] = r;
        c = n;
      }
      return r;
    };
    const owner = new Map<string, number>();
    states.forEach((st, i) => {
      for (const h of st.src.allowed_hosts) {
        const key = normalizeHost(h);
        const o = owner.get(key);
        if (o === undefined) owner.set(key, i);
        else parent[find(i)] = find(o);
      }
    });
    const byRoot = new Map<number, SrcState[]>();
    states.forEach((st, i) => {
      const r = find(i);
      const l = byRoot.get(r);
      if (l === undefined) byRoot.set(r, [st]);
      else l.push(st);
    });
    return [...byRoot.values()]; // states are in id order, so each lane is too
  })();
  const running = new Map<number, Promise<void>>(); // lane index -> its pass in flight (single flight)
  let stopping = false;

  /** Starts every lane that is not still running from an earlier tick; does not wait for any. */
  function schedule(): void {
    if (stopping) return;
    lanes.forEach((lane, idx) => {
      if (running.has(idx)) return;
      const p = (async (): Promise<void> => {
        for (const st of lane) {
          if (stopping) return;
          await scheduleOne(st);
        }
      })()
        .catch((e: unknown) => {
          d.log("lane_failed", {
            lane: idx,
            source_ids: lane.map((x) => x.src.id),
            error: e instanceof Error ? e.message : "unknown",
          });
        })
        .finally(() => {
          running.delete(idx);
        });
      running.set(idx, p);
    });
  }
  let inflight: Promise<void> | null = null;
  async function idle(): Promise<void> {
    // a rejected tick is the caller's business (main.ts logs it); it must not make shutdown take the crash path
    while (inflight !== null || ticking || running.size > 0)
      await Promise.all([
        ...(inflight === null ? [] : [inflight.catch(() => undefined)]),
        ...running.values(),
      ]);
  }
  const pending = (): number[] =>
    lanes.flatMap((lane, idx) => (running.has(idx) ? lane.map((x) => x.src.id) : []));

  // ---- chain: clock, scan, watcher
  async function refreshClock(): Promise<bigint | null> {
    try {
      const now = await chain.readClock();
      if (clock.record(Number(now)) === "rpc_stale") {
        d.log("rpc_stale");
        return null;
      }
      return now;
    } catch {
      return null;
    }
  }

  const isFinal = (m: MarketAccount, nowS: bigint): boolean =>
    m.status === "Finalized" ||
    (m.status === "Proposed" && nowS >= m.dispute_deadline) ||
    ((m.status === "Created" || m.status === "Trading") &&
      nowS >= m.window_end + BigInt(NO_DATA_TIMEOUT_MS / 1000));

  function observationOf(
    m: CachedMarket,
  ): { obs: ReturnType<typeof observe>; chainS: number } | null {
    const est = clock.estimateS();
    if (m.spec === null || est === null || !clock.clockOk()) return null;
    return {
      obs: observe(m.spec, lookup, est * 1000, (msg, f) => {
        d.log(msg, f);
      }),
      chainS: est,
    };
  }

  async function scan(): Promise<void> {
    const now = await refreshClock();
    if (now === null) return;
    let rows: Awaited<ReturnType<ChainReader["scanMarkets"]>>;
    try {
      rows = await chain.scanMarkets();
    } catch {
      d.log("scan_failed");
      return;
    }
    const next = new Map<string, CachedMarket>();
    for (const r of rows) {
      const resolved = marketSpecFor(r.address, r.account, d.sources);
      next.set(r.address.toBase58(), {
        address: r.address,
        account: r.account,
        spec: "spec" in resolved ? resolved.spec : null,
        reason: "reason" in resolved ? resolved.reason : null,
        final: isFinal(r.account, now),
      });
      if ("reason" in resolved && resolved.reason === "rules_mismatch")
        alert("rules_mismatch", `rules_mismatch:${letter}:${r.address.toBase58()}`);
    }
    cache = next;
    lastScanChainS = now;
    lastScanAtMs = d.wallNow();
    // Every signable observation is stored as a series row before any sign request (O11).
    for (const m of cache.values()) {
      if (m.account.status !== "Trading") continue;
      const o = observationOf(m);
      if (o?.obs.observation != null)
        pins.putSeries({
          raw_data_hash: o.obs.observation.raw_data_hash,
          market: m.address.toBase58(),
          series_text: o.obs.observation.series_text,
          fetch_ids: o.obs.observation.fetch_ids,
        });
    }
    const skew = clock.skewS();
    if (skew !== null && Math.abs(skew) > 300)
      alert("clock_skew", `clock_skew:${letter}:${isoDay(d.wallNow())}`);
    watch();
    publishHealth();
  }

  function watch(): void {
    lastWatchAtMs = d.wallNow();
    for (const [addr, m] of cache) {
      if (m.spec === null) continue;
      if (m.account.status !== "Proposed" && m.account.status !== "Disputed") continue;
      const o = observationOf(m);
      const own = o === null ? null : o.obs.observation;
      const verdict = judgeProposal(m.account, own);
      if (m.account.status === "Proposed") {
        if (verdict === "agree") d.log("proposal_agrees", { market: addr });
        else {
          const a = mismatchAlert(letter, addr, m.account, own, verdict);
          alert(a.kind, a.subject);
        }
        continue;
      }
      if (evidenceDone.has(addr)) continue;
      try {
        writeEvidence({
          stateDir: settings.stateDir,
          market: addr,
          onchain: {
            market_id: m.account.market_id.toString(),
            status: m.account.status,
            source_id: m.account.source_id,
            report_value_mm: m.account.report_value_mm,
            report_observed_until: m.account.report_observed_until.toString(),
            report_raw_data_hash: Buffer.from(m.account.report_raw_data_hash).toString("hex"),
            dispute_deadline: m.account.dispute_deadline.toString(),
          },
          rulesText: null,
          entry: m.spec.primary,
          backup: m.spec.backup,
          observation: own === null ? null : own,
          verdict,
          archive,
          pins,
          sinceMs: (Number(m.account.window_start) - 86_400) * 1000,
          window: { start_s: m.account.window_start, end_s: m.account.window_end },
        });
        evidenceDone.add(addr);
        alert("dispute_evidence_ready", `dispute_evidence_ready:${addr}:${letter}`);
      } catch (e) {
        d.log("evidence_failed", {
          market: addr,
          error: e instanceof Error ? e.message : "unknown",
        });
      }
    }
  }

  function publishHealth(): void {
    const skew = clock.skewS();
    const h: SignerHealth = {
      index: letter,
      pubkey: d.ownPubkey.toBase58(),
      build: settings.build,
      sources_ok: states.filter((s) => !s.failing).map((s) => s.src.id),
      sources_failing: states.filter((s) => s.failing).map((s) => s.src.id),
      last_scan_chain_s: lastScanChainS === null ? null : lastScanChainS.toString(),
      clock_skew_s: skew === null ? null : Math.round(skew),
      markets: [...cache.values()]
        .filter(
          (m) => m.spec !== null || m.reason === "rules_mismatch" || m.reason === "unknown_source",
        )
        .filter((m) => d.sources.get(m.account.source_id)?.settlement === "auto")
        .map((m) => {
          const o = m.account.status === "Trading" ? observationOf(m) : null;
          const ob = o?.obs.observation ?? null;
          return {
            market_id: m.account.market_id.toString(),
            status: m.account.status,
            observation:
              ob === null
                ? null
                : {
                    outcome: ob.outcome,
                    value_mm: ob.value_mm,
                    observed_until: ob.observed_until.toString(),
                    raw_data_hash: ob.raw_data_hash,
                  },
            reason:
              m.reason ?? o?.obs.reason ?? (m.account.status === "Trading" ? "clock_skew" : null),
          };
        }),
    };
    const anchors: Record<string, { anchor_utc: string; mm: number }[]> = {};
    for (const s of states)
      if (isDepth(s.src))
        anchors[String(s.src.id)] = pins
          .listAnchors(s.src.id)
          .slice(-7)
          .map((a) => ({
            anchor_utc: `${new Date(a.anchor_ms).toISOString().slice(0, 19)}Z`,
            mm: a.mm,
          }));
    if (Object.keys(anchors).length > 0) h.depth_anchors = anchors;
    writeHealth(settings.stateDir, h as unknown as Record<string, unknown>);
  }

  // ---- prune (daily, 03:00 UTC)
  async function prune(): Promise<void> {
    const sourceIds = [
      ...new Set(
        states.flatMap((s) => [s.src.id, ...(s.src.backup_id == null ? [] : [s.src.backup_id])]),
      ),
    ];
    let clockRead = 0n;
    const report = await runPrune({
      archive,
      stateDir: settings.stateDir,
      signerIndex: settings.index,
      sourceIds,
      now: d.wallNow,
      scanMarkets: async () => {
        try {
          const rows = await chain.scanMarkets();
          return rows.map((r): MarketInfo => ({
            market: r.address.toBase58(),
            source_id: r.account.source_id,
            backup_id: d.sources.get(r.account.source_id)?.backup_id ?? null,
            window_start: r.account.window_start,
            window_end: r.account.window_end,
          }));
        } catch {
          return null;
        }
      },
      readClock: async () => {
        clockRead = await chain.readClock();
        return clockRead;
      },
      readStatus: async (market) => {
        try {
          const m = await chain.readMarket(new PublicKey(market));
          if (m === null) return { ok: false };
          return {
            ok: true,
            status: m.status,
            chain_now: await chain.readClock(),
            dispute_deadline: m.status === "Proposed" ? m.dispute_deadline : null,
          };
        } catch {
          return { ok: false };
        }
      },
      pinMarkets: () => signerPinMarkets(pins, settings.stateDir),
      ...(settings.quotaBytes === null ? {} : { quotaBytes: settings.quotaBytes }),
    });
    for (const a of report.alerts) alert(a.kind, a.subject);
    if (report.aborted === null) {
      const gone = pruneEvidenceBodies({ stateDir: settings.stateDir, chainNowS: clockRead });
      if (gone.length > 0) d.log("evidence_bodies_pruned", { markets: gone.length });
    } else d.log("prune_aborted", { why: report.aborted });
  }

  // ---- handlers
  const handlers: IpcHandlers = {
    observe(market) {
      let key: string;
      try {
        key = new PublicKey(market).toBase58();
      } catch {
        return Promise.resolve({ observation: null, reason: "unknown_source" });
      }
      const m = cache.get(key);
      if (m === undefined) return Promise.resolve({ observation: null, reason: "unknown_source" });
      if (m.reason !== null) return Promise.resolve({ observation: null, reason: m.reason });
      if (m.account.status !== "Trading")
        return Promise.resolve({ observation: null, reason: "not_trading" });
      const o = observationOf(m);
      if (o === null) return Promise.resolve({ observation: null, reason: "clock_skew" });
      const ob = o.obs.observation;
      if (ob === null) return Promise.resolve({ observation: null, reason: o.obs.reason });
      pins.putSeries({
        raw_data_hash: ob.raw_data_hash,
        market: key,
        series_text: ob.series_text,
        fetch_ids: ob.fetch_ids,
      });
      return Promise.resolve({
        observation: {
          outcome: ob.outcome,
          value_mm: ob.value_mm,
          observed_until: ob.observed_until.toString(),
          raw_data_hash: ob.raw_data_hash,
        },
        chain_s: o.chainS.toString(),
      });
    },
    sign(reportHex) {
      return handleSign(
        {
          letter,
          chain,
          clock,
          programId: d.config.programId,
          ownPubkey: d.ownPubkey,
          keyd: d.keyd,
          sources: d.sources,
          lookup,
          putSeries: (r) => {
            pins.putSeries(r);
          },
          logSign: (r) => {
            pins.appendSignLog({
              market: r.market,
              nonce: r.nonce.toString(),
              report_sha256: r.report_sha256,
              outcome: r.outcome,
              value_mm: r.value_mm,
              raw_data_hash: r.raw_data_hash,
              answer: r.answer,
              at_ms: d.wallNow(),
            });
          },
          alert,
          log: d.log,
        },
        reportHex,
      );
    },
    health() {
      const skew = clock.skewS();
      return Promise.resolve({
        index: letter,
        pubkey: d.ownPubkey.toBase58(),
        build: settings.build,
        ok: clock.clockOk() && lastScanChainS !== null,
        last_scan_chain_s: lastScanChainS === null ? "0" : lastScanChainS.toString(),
        clock_skew_s: skew === null ? 0 : Math.round(skew),
      });
    },
  };

  let ticking = false;
  return {
    handlers,
    alert,
    idle,
    pending,
    stop() {
      stopping = true;
    },
    tick() {
      if (ticking && inflight !== null) return inflight; // one tick at a time; the caller joins the one in flight
      const p = tickOnce();
      inflight = p;
      const clear = (): void => {
        if (inflight === p) inflight = null;
      };
      p.then(clear, clear);
      return p;
    },
  };
  async function tickOnce(): Promise<void> {
    if (ticking) return;
    ticking = true;
    try {
      const now = d.wallNow();
      // The chain reference must be fresh before anything is pinned (a pin needs clock_ok).
      if (clock.estimateS() === null || now - lastScanAtMs > 60_000) await refreshClock();
      if (!reingested) {
        if (lastScanChainS === null) await scan();
        reingestAll(); // before any new round, so the first qualifying snapshot stays the oldest
      }
      schedule(); // detached: lanes never delay the scan below
      if (stopping) return; // shutting down: no new scan or prune (they could outlast the 15 s shutdown cap)
      if (lastScanChainS === null || now - lastScanAtMs >= settings.marketScanS * 1000)
        await scan();
      else if (
        now - lastWatchAtMs >= WATCH_EVERY_MS &&
        [...cache.values()].some((m) => m.account.status === "Proposed")
      ) {
        await scan();
      }
      const at = new Date(now);
      const today = Math.floor(now / DAY_MS);
      if (
        at.getUTCHours() >= PRUNE_UTC_HOUR &&
        (lastPruneAtMs === null || Math.floor(lastPruneAtMs / DAY_MS) < today)
      ) {
        lastPruneAtMs = now;
        try {
          await prune();
        } catch (e) {
          d.log("prune_failed", { error: e instanceof Error ? e.message : "unknown" });
        }
      }
    } finally {
      ticking = false;
    }
  }
}
