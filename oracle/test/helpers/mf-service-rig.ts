// A checker service rig for the Météo-France review rulings (docs/oracle.md §20.22 rulings 10-12): the REAL
// createSignerService with fakes only at its edges (as test/unit/signer/service-meteofrance-obs.test.ts), for one or
// more auto sources, a scripted DPObs answer per (hour, call time) and a recorded call log. Written from the spec only.
import { join } from "node:path";
import { PublicKey } from "../../src/admin/solana.ts";
import type { FetchRequest, RawResponse } from "../../src/adapter.ts";
import { rulesInputFor } from "../../src/rules-input.ts";
import { buildRulesText, rulesHash } from "../../src/rules.ts";
import { createChainClock } from "../../src/signer/chain.ts";
import { createSignerService } from "../../src/signer/service.ts";
import { loadSources, type SourceEntry } from "../../src/sources.ts";
import { makeMarket } from "./admin.ts";
import { lockFor, writeDepthSources, type Doc } from "./depth.ts";
import { freshChecker } from "./depth-auto.ts";
import {
  HOUR,
  MF_AUTO_ID,
  MIN,
  mfAutoEntry,
  mfBody,
  mfDoc,
  parseMfUrl,
  rawResponse,
} from "./meteofrance-obs.ts";
import { makeTmpDir } from "./tmp.ts";

export const sec = (ms: number): bigint => BigInt(Math.floor(ms / 1000));

export function loadAll(doc: Doc): Map<number, SourceEntry> {
  const p = writeDepthSources(makeTmpDir("mf-rig-src"), doc, lockFor(doc));
  return loadSources(p.sources, p.lock);
}
export const mfSource = (): SourceEntry => loadAll(mfDoc([mfAutoEntry()])).get(MF_AUTO_ID)!;

export function v4Account(src: SourceEntry, ws: number, we: number, marketId: bigint) {
  const text = buildRulesText(
    rulesInputFor({
      marketId,
      entry: src,
      backup: null,
      thresholdMm: 300,
      windowStart: sec(ws),
      windowEnd: sec(we),
      disputeWindow: 43_200n,
      disputeBond: 5_000_000n,
    }),
  );
  return makeMarket({
    market_id: marketId,
    source_id: src.id,
    threshold_mm: 300,
    window_start: sec(ws),
    window_end: sec(we),
    dispute_window: 43_200n,
    dispute_bond: 5_000_000n,
    rules_hash: rulesHash(text),
    status: "Trading",
  });
}

/** What the fake web answers for a DPObs call. */
export type Answer =
  | { kind: "reading"; m: string }
  | { kind: "null" }
  | { kind: "empty" }
  | { kind: "429" }
  | { kind: "network" }
  | { kind: "refused" } // a 200 whose body is refused (two records)
  | { kind: "other-time" } // the record of the hour BEFORE (the API's nearest answer: not published yet)
  | { kind: "later" }; // the record of the hour AFTER the one asked for

export interface Call {
  url: string;
  at: number;
  hourMs: number | null;
}

export function mfRig(o: {
  start: number;
  sources: SourceEntry[];
  window: { ws: number; we: number };
  checker?: ReturnType<typeof freshChecker>;
  /** the answer to a DPObs call by (hour of the URL, wall time of the call) */
  answer?: (hourMs: number, at: number) => Answer;
  /** any other source's fetch (e.g. nwac), by request */
  other?: (req: FetchRequest, at: number) => unknown;
  /** runs before a DPObs call answers (e.g. to move the wall clock: a slow API) */
  onMfCall?: (url: string) => Promise<void> | void;
  random?: () => number;
  mfStation?: string;
  /** the n-th (1-based) Meteo-France call is answered `cancelled` (the real fetcher's answer to a stop while queued): nothing is sent */
  cancelCall?: (n: number, url: string) => boolean;
  /** seconds added to the chain clock this service reads (a bad clock when beyond the skew limit) */
  chainOffsetS?: number;
}) {
  const c = o.checker ?? freshChecker("mf-rig");
  const wall = { now: o.start };
  const calls: Call[] = [];
  const cancelled: string[] = [];
  let mfCalls = 0;
  const scans = { n: 0 }; // market scans the fake chain served
  const logs: { msg: string; fields?: Record<string, unknown> }[] = [];
  const clock = createChainClock({ wallNow: () => wall.now, monoNow: () => wall.now });
  const answer = o.answer ?? ((): Answer => ({ kind: "reading", m: "0.80" }));
  const fetcher = {
    get: async (req: FetchRequest) => {
      const u = parseMfUrl(req.url);
      if (u === null || u.hourMs === null) {
        if (o.other !== undefined) return o.other(req, wall.now);
        return { ok: false as const, error: "host" as const, detail: "not §20.22", url: req.url };
      }
      mfCalls += 1;
      if (o.cancelCall?.(mfCalls, req.url) === true) {
        cancelled.push(req.url);
        return { ok: false as const, error: "cancelled" as const, detail: "stopped", url: req.url };
      }
      calls.push({ url: req.url, at: wall.now, hourMs: u.hourMs });
      await o.onMfCall?.(req.url);
      const a = answer(u.hourMs, wall.now);
      const at = wall.now + 2000;
      if (a.kind === "network")
        return {
          ok: false as const,
          error: "network" as const,
          detail: "fake reset",
          url: req.url,
        };
      let resp: RawResponse;
      if (a.kind === "429")
        resp = rawResponse('{"code":"900804","message":"throttled"}', req.url, at, 429);
      else if (a.kind === "empty") resp = rawResponse("[]", req.url, at);
      else if (a.kind === "null") resp = rawResponse(mfBody(u.hourMs, { sss: null }), req.url, at);
      else if (a.kind === "other-time")
        resp = rawResponse(
          mfBody(u.hourMs, {
            validity: `${new Date(u.hourMs - HOUR).toISOString().slice(0, 19)}Z`,
          }),
          req.url,
          at,
        );
      else if (a.kind === "later")
        resp = rawResponse(
          mfBody(u.hourMs, {
            validity: `${new Date(u.hourMs + HOUR).toISOString().slice(0, 19)}Z`,
          }),
          req.url,
          at,
        );
      else if (a.kind === "refused")
        resp = rawResponse(
          `[${mfBody(u.hourMs).slice(1, -1)},${mfBody(u.hourMs).slice(1, -1)}]`,
          req.url,
          at,
        );
      else resp = rawResponse(mfBody(u.hourMs, { sss: a.m }), req.url, at);
      return { ok: true as const, response: resp };
    },
  };
  const svc = createSignerService({
    settings: {
      index: 0,
      letter: "a",
      rpcUrl: "http://127.0.0.1:1",
      configPath: "",
      idlPath: "",
      sourcesPath: "",
      lockPath: "",
      marketScanS: 60,
      httpTimeoutMs: 1000,
      listen: { kind: "path", path: join(c.stateDir, "sock") },
      fetchFixtures: null,
      testNowOffsetMs: null,
      keydSocket: "",
      tokenPath: "",
      stateDir: c.stateDir,
      build: "test",
      quotaBytes: null,
    },
    config: { programId: new PublicKey(new Uint8Array(32).fill(7)) } as never,
    sources: new Map(o.sources.map((s) => [s.id, s])),
    archive: c.archive,
    pins: c.pins,
    chain: {
      readClock: () => Promise.resolve(BigInt(Math.floor(wall.now / 1000) + (o.chainOffsetS ?? 0))),
      readConfig: () => Promise.reject(new Error("not used")),
      readMarket: () => Promise.resolve(null),
      scanMarkets: () => {
        scans.n += 1;
        return Promise.resolve(
          o.sources.map((s, i) => ({
            address: new PublicKey(new Uint8Array(32).fill(5 + i)),
            account: v4Account(s, o.window.ws, o.window.we, BigInt(9 + i)),
          })),
        );
      },
    },
    clock,
    keyd: {
      hello: () => Promise.resolve({ pubkey_hex: "00", state: "ok", reason: null }),
      sign: () => Promise.resolve({ refused: "test" }),
    },
    fetcher: fetcher as never,
    ownPubkey: new PublicKey(new Uint8Array(32).fill(3)),
    wallNow: () => wall.now,
    log: (msg, fields) => logs.push({ msg, ...(fields === undefined ? {} : { fields }) }),
    ...(o.random === undefined ? {} : { random: o.random }),
  });
  const runTo = async (to: number) => {
    for (; wall.now <= to; wall.now += MIN) await svc.tick().then(() => svc.idle());
    wall.now = to;
  };
  return { c, calls, cancelled, logs, runTo, wall, svc, scans, clock };
}
