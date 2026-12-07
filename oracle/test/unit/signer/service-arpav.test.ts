// docs/oracle.md §20.25 (the rules of §20.18 for a consent network) through the REAL checker service
// (createSignerService) with fakes only at its edges: the checkers fetch an `arpav` source at two daily slots, 11:00
// and 13:00 Europe/Rome (10:00Z and 12:00Z in winter), never hourly, never a burst; the persistent attempt cap (2 per
// 60 min) holds across restarts and failing fetches; a missed slot is retried at most once (the 13:00 slot); the first
// tick between slots makes no request at a time that is not a slot; each request is exactly the entry endpoint.
// "Sent" = a call reaching the injected fetcher. Written from the spec only.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { PublicKey } from "../../../src/admin/solana.ts";
import type { FetchRequest } from "../../../src/adapter.ts";
import type { FetchOutcome } from "../../../src/fetch.ts";
import { rulesInputFor } from "../../../src/rules-input.ts";
import { buildRulesText, rulesHash } from "../../../src/rules.ts";
import { createChainClock } from "../../../src/signer/chain.ts";
import { createSignerService } from "../../../src/signer/service.ts";
import { loadSources, type SourceEntry } from "../../../src/sources.ts";
import { makeMarket } from "../../helpers/admin.ts";
import { lockFor, writeDepthSources } from "../../helpers/depth.ts";
import { freshChecker } from "../../helpers/depth-auto.ts";
import {
  ARPAV_AUTO_ID,
  HOUR,
  MIN,
  MP,
  arpavAutoEntry,
  arpavDoc,
  endpointOf,
  localOf,
  rawResponse,
  series,
  utc,
} from "../../helpers/arpav.ts";
import { installOfflineFetch } from "../../helpers/readers.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";

installOfflineFetch();

const d = arpavDoc([arpavAutoEntry()]);
const paths = writeDepthSources(makeTmpDir("arpav-svc-src"), d, lockFor(d));
const LOADED = loadSources(paths.sources, paths.lock);
const ARPAV: SourceEntry = LOADED.get(ARPAV_AUTO_ID)!;

const sec = (ms: number): bigint => BigInt(Math.floor(ms / 1000));
const iso = (ms: number) => new Date(ms).toISOString();

function v4Account(src: SourceEntry, ws: number, we: number) {
  const text = buildRulesText(
    rulesInputFor({
      marketId: 9n,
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
    market_id: 9n,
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

type Checker = ReturnType<typeof freshChecker>;
type Send = (req: FetchRequest, now: number) => Promise<FetchOutcome>;
interface Sent {
  url: string;
  at: number;
}
const failWith =
  (error: "timeout" | "network"): Send =>
  (req) =>
    Promise.resolve({ ok: false, error, detail: "fake reset", url: req.url });
/** A station answering at `now`: 30-minute rows from 2026-12-08 00:30 local to the last half hour <= now - 35 min. */
const serveArpav: Send = (req, now) => {
  const fetched = now + 2000;
  const last = Math.floor((fetched - 35 * MIN) / (30 * MIN)) * 30 * MIN;
  const body = series(utc(2026, 12, 7, 23, 30), last, () => "20", {
    updated: localOf(fetched - 5 * MIN),
  });
  return Promise.resolve({ ok: true, response: rawResponse(body, req.url, fetched) });
};

/**
 * One checker process on `c` (shared state across restarts), source `src` with one v4 market [ws, we].
 * `sent` collects every request that reached the fetcher (shared across restarts).
 */
function startChecker(o: {
  c: Checker;
  src: SourceEntry;
  at: number;
  send: Send;
  sent: Sent[];
  win: [number, number];
}) {
  const wall = { now: o.at };
  const logs: { msg: string; fields?: Record<string, unknown> }[] = [];
  const address = new PublicKey(new Uint8Array(32).fill(5));
  const clock = createChainClock({ wallNow: () => wall.now, monoNow: () => wall.now });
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
      listen: { kind: "path", path: join(o.c.stateDir, "sock") },
      fetchFixtures: null,
      testNowOffsetMs: null,
      keydSocket: "",
      tokenPath: "",
      stateDir: o.c.stateDir,
      build: "test",
      quotaBytes: null,
    },
    config: { programId: new PublicKey(new Uint8Array(32).fill(7)) } as never,
    sources: new Map([[o.src.id, o.src]]),
    archive: o.c.archive,
    pins: o.c.pins,
    chain: {
      readClock: () => Promise.resolve(BigInt(Math.floor(wall.now / 1000))),
      readConfig: () => Promise.reject(new Error("not used")),
      readMarket: () => Promise.resolve(null),
      scanMarkets: () =>
        Promise.resolve([{ address, account: v4Account(o.src, o.win[0], o.win[1]) }]),
    },
    clock,
    keyd: {
      hello: () => Promise.resolve({ pubkey_hex: "00", state: "ok", reason: null }),
      sign: () => Promise.resolve({ refused: "test" }),
    },
    fetcher: {
      get: (req: FetchRequest) => {
        o.sent.push({ url: req.url, at: wall.now });
        return o.send(req, wall.now);
      },
    },
    ownPubkey: new PublicKey(new Uint8Array(32).fill(3)),
    wallNow: () => wall.now,
    log: (msg, fields) => logs.push({ msg, ...(fields === undefined ? {} : { fields }) }),
  });
  return {
    wall,
    logs,
    /** Ticks every minute from now to `to` inclusive; a throwing tick (chain side) is swallowed. */
    async runTo(to: number) {
      for (; wall.now <= to; wall.now += MIN) {
        try {
          await svc.tick().then(() => svc.idle());
        } catch {
          // only the chain side of tick() can throw here: a source round that throws is logged as source_failed inside its lane and never reaches the tick
        }
      }
    },
    /** Starts one tick without waiting for it (for a fetch that never resolves). */
    tickNoWait() {
      void svc.tick().catch(() => undefined);
    },
    alerts: () =>
      logs
        .filter((l) => l.msg === "alert")
        .map((l) => (typeof l.fields?.["subject"] === "string" ? l.fields["subject"] : "")),
  };
}

const url = endpointOf(MP);
const sentAt = (sent: Sent[]): string[] => sent.map((s) => iso(s.at).slice(0, 16));
/** The largest number of sent requests in any 60-min window. */
function maxPer60(sent: Sent[]): number {
  const ts = sent.map((s) => s.at).sort((a, b) => a - b);
  let best = 0;
  for (let i = 0; i < ts.length; i++) {
    let n = 0;
    for (let j = i; j < ts.length && ts[j]! - ts[i]! < 60 * MIN; j++) n++;
    best = Math.max(best, n);
  }
  return best;
}
// 2026-12-10 (CET, UTC+1): slots 11:00 = 10:00Z, 13:00 = 12:00Z; market 08:00 local 12-10 -> 12-12.
const WIN: [number, number] = [utc(2026, 12, 10, 7), utc(2026, 12, 12, 7)];
const S11 = utc(2026, 12, 10, 10);
const S13 = utc(2026, 12, 10, 12);

describe("§20.25 slots: two a day, 11:00 and 13:00 Europe/Rome", () => {
  it("a checker running 08:00Z..15:00Z of 2026-12-10 sends exactly 2 requests, at the two slots, both the endpoint", async () => {
    const c = freshChecker("arpav-svc-slots");
    const sent: Sent[] = [];
    const p = startChecker({
      c,
      src: ARPAV,
      at: utc(2026, 12, 10, 8),
      send: serveArpav,
      sent,
      win: WIN,
    });
    await p.runTo(utc(2026, 12, 10, 15));
    assert.deepEqual(
      sentAt(sent),
      ["2026-12-10T10:00", "2026-12-10T12:00"],
      sentAt(sent).join(", "),
    );
    for (const s of sent) assert.equal(s.url, url);
  });
  it("no hourly rounds and no anchor burst around the day boundary (08:00 local = 07:00Z) either", async () => {
    const c = freshChecker("arpav-svc-noburst");
    const sent: Sent[] = [];
    const p = startChecker({
      c,
      src: ARPAV,
      at: utc(2026, 12, 10, 5),
      send: serveArpav,
      sent,
      win: WIN,
    });
    await p.runTo(utc(2026, 12, 10, 9, 59));
    assert.deepEqual(sent, [], sentAt(sent).join(", "));
  });
  it("a start at 10:30Z (between the slots) catches up the 11:00 slot once, never a request at 10:30", async () => {
    const c = freshChecker("arpav-svc-catchup");
    const sent: Sent[] = [];
    const p = startChecker({
      c,
      src: ARPAV,
      at: utc(2026, 12, 10, 10, 30),
      send: serveArpav,
      sent,
      win: WIN,
    });
    await p.runTo(utc(2026, 12, 10, 11, 59));
    assert.ok(sent.length <= 1, sentAt(sent).join(", "));
  });
  it("a start at 08:00Z makes no request at its first tick (before the first slot)", async () => {
    const c = freshChecker("arpav-svc-first");
    const sent: Sent[] = [];
    const p = startChecker({
      c,
      src: ARPAV,
      at: utc(2026, 12, 10, 8),
      send: serveArpav,
      sent,
      win: WIN,
    });
    await p.runTo(utc(2026, 12, 10, 8, 5));
    assert.deepEqual(sent, []);
  });
  it("the slots follow the local clock: in January (CET) they are the same UTC hours, on a CEST day they would move (not read: winter only)", async () => {
    const c = freshChecker("arpav-svc-jan");
    const sent: Sent[] = [];
    const p = startChecker({
      c,
      src: ARPAV,
      at: utc(2027, 1, 20, 8),
      send: serveArpav,
      sent,
      win: [utc(2027, 1, 20, 7), utc(2027, 1, 22, 7)],
    });
    await p.runTo(utc(2027, 1, 20, 15));
    assert.deepEqual(sentAt(sent), ["2027-01-20T10:00", "2027-01-20T12:00"]);
  });
});

describe("§20.25 cap: 5 restarts with failing fetches, at most 2 attempts per 60 min", () => {
  for (const error of ["timeout", "network"] as const)
    it(`${error}: one request for the 11:00 slot, the 13:00 slot once, never more than 2 in 60 min`, async () => {
      const c = freshChecker("arpav-svc-cap");
      const sent: Sent[] = [];
      for (let k = 0; k < 5; k++) {
        const at = utc(2026, 12, 10, 10, 30 + 2 * k);
        const p = startChecker({ c, src: ARPAV, at, send: failWith(error), sent, win: WIN });
        await p.runTo(at + MIN);
      }
      assert.ok(sent.length <= 1, sentAt(sent).join(", "));
      const last = startChecker({
        c,
        src: ARPAV,
        at: utc(2026, 12, 10, 10, 41),
        send: failWith(error),
        sent,
        win: WIN,
      });
      await last.runTo(utc(2026, 12, 10, 12, 30));
      assert.ok(maxPer60(sent) <= 2, sentAt(sent).join(", "));
      assert.equal(
        sent.filter((s) => s.at >= S13 && s.at < S13 + HOUR).length,
        1,
        sentAt(sent).join(", "),
      );
    });
  it("the attempt is in the archive before the fetcher is called, and a crash after it is not retried by a restart", async () => {
    const c = freshChecker("arpav-svc-crash");
    const sent: Sent[] = [];
    let seen: boolean | null = null;
    const crash: Send = () => {
      const a = c.archive as unknown as { hasAttempt?: (s: number, slot: number) => boolean };
      seen = typeof a.hasAttempt === "function" ? a.hasAttempt(ARPAV_AUTO_ID, S11) : null;
      throw new Error("process killed during the request");
    };
    const p1 = startChecker({
      c,
      src: ARPAV,
      at: utc(2026, 12, 10, 10),
      send: crash,
      sent,
      win: WIN,
    });
    await p1.runTo(utc(2026, 12, 10, 10, 1));
    assert.equal(seen, true, "no attempt recorded when the request was sent");
    const before = sent.length;
    const p2 = startChecker({
      c,
      src: ARPAV,
      at: utc(2026, 12, 10, 10, 20),
      send: serveArpav,
      sent,
      win: WIN,
    });
    await p2.runTo(utc(2026, 12, 10, 11, 59));
    assert.equal(sent.length, before, sentAt(sent).join(", "));
  });
});

describe("§20.25 a served round fills the source and a failed round counts twice before source_down", () => {
  it("the 11:00 round reads the body: no alert; two failed rounds (11:00 and 13:00) raise source_down", async () => {
    const c = freshChecker("arpav-svc-down");
    const sent: Sent[] = [];
    const p = startChecker({
      c,
      src: ARPAV,
      at: utc(2026, 12, 10, 8),
      send: failWith("network"),
      sent,
      win: WIN,
    });
    await p.runTo(utc(2026, 12, 10, 12, 5));
    assert.equal(sent.length, 2, sentAt(sent).join(", "));
    assert.ok(
      p.alerts().some((a) => a.startsWith("source_down:")),
      JSON.stringify(p.alerts()),
    );
    const c2 = freshChecker("arpav-svc-ok");
    const sent2: Sent[] = [];
    const q = startChecker({
      c: c2,
      src: ARPAV,
      at: utc(2026, 12, 10, 8),
      send: serveArpav,
      sent: sent2,
      win: WIN,
    });
    await q.runTo(utc(2026, 12, 10, 12, 5));
    assert.equal(sent2.length, 2);
    assert.ok(
      !q.alerts().some((a) => a.startsWith("source_down:") || a.startsWith("parser_drift:")),
      JSON.stringify(q.alerts()),
    );
  });
  it("a body the reader refuses (a summer-time row) raises parser_drift", async () => {
    const c = freshChecker("arpav-svc-drift");
    const sent: Sent[] = [];
    const summer: Send = (req, now) =>
      Promise.resolve({
        ok: true,
        response: rawResponse(
          series(utc(2026, 7, 1, 7), utc(2026, 7, 1, 9), () => "20", {
            updated: "2026-07-01T11:00:00",
          }),
          req.url,
          now + 2000,
        ),
      });
    const p = startChecker({
      c,
      src: ARPAV,
      at: utc(2026, 12, 10, 8),
      send: summer,
      sent,
      win: WIN,
    });
    await p.runTo(utc(2026, 12, 10, 10, 5));
    assert.ok(
      p.alerts().some((a) => a.startsWith("parser_drift:")),
      JSON.stringify(p.alerts()),
    );
  });
});
