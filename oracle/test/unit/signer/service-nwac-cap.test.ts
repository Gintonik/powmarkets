// docs/oracle.md §20.18 "Restarts" and "Hard request cap, persistent" through the REAL checker service
// (createSignerService) and the REAL display recorder, fakes only at their edges; restarts are new service /
// recorder instances on the SAME state (archive database, state dir), the old instance simply abandoned (a crash).
//  - every nwac request attempt (source_id, slot_ms, at_ms) is written to the client's archive BEFORE it is sent;
//  - a request is refused (not sent, `rate_cap`, logged, no alert storm) when that client already has 2 attempts
//    for the source in the last 60 minutes, whatever became of them (ok, failed, crash after recording);
//  - a slot with any recorded attempt is never retried by the catch-up;
//  - the display recorder seeds its next fetch from the last recorded attempt;
//  - other networks are unaffected (SNOTEL: hourly plus anchor bursts, no cap).
// "Sent" = a call reaching the injected fetcher. Seeding past attempts uses the archive's attempt log
// (`tryAttempt(sourceId, slotMs, atMs, windowMs, max)`; the name is the dev's, the spec names only the table
// fields). Written from the spec only.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { PublicKey } from "../../../src/admin/solana.ts";
import type { FetchRequest, RawResponse } from "../../../src/adapter.ts";
import { createRecorder } from "../../../src/display-recorder.ts";
import type { FetchOutcome } from "../../../src/fetch.ts";
import { rulesInputFor } from "../../../src/rules-input.ts";
import { buildRulesText, rulesHash } from "../../../src/rules.ts";
import { createChainClock } from "../../../src/signer/chain.ts";
import { createSignerService } from "../../../src/signer/service.ts";
import { loadSources, type SourceEntry } from "../../../src/sources.ts";
import { makeMarket } from "../../helpers/admin.ts";
import { lockFor, writeDepthSources } from "../../helpers/depth.ts";
import {
  AUTO_SNOTEL,
  entry,
  freshChecker,
  respond,
  steps,
  type Truth,
} from "../../helpers/depth-auto.ts";
import { fakeFetcher } from "../../helpers/display-recorder.ts";
import {
  HOUR,
  MIN,
  NWAC_AUTO_ID,
  NWAC_ID,
  bodyForUrl,
  nwacAutoEntry,
  nwacDoc,
  nwacEntry,
  parseNwacUrl,
  rawResponse,
  utc,
} from "../../helpers/nwac.ts";
import { installOfflineFetch } from "../../helpers/readers.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";

installOfflineFetch();

const d = nwacDoc([nwacEntry(), nwacAutoEntry()]);
const paths = writeDepthSources(makeTmpDir("nwac-cap-src"), d, lockFor(d));
const LOADED = loadSources(paths.sources, paths.lock);
const NWAC: SourceEntry = LOADED.get(NWAC_AUTO_ID)!;
const NWAC_MANUAL: SourceEntry = LOADED.get(NWAC_ID)!;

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
const serveNwac: Send = (req, now) =>
  Promise.resolve({
    ok: true,
    response: rawResponse(
      bodyForUrl(req.url, () => 20),
      req.url,
      now + 2000,
    ),
  });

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

/** The largest number of sent requests to nwac.us in any 60-min window (at_ms in (t − 60 min, t]). */
function maxPer60(sent: Sent[]): number {
  const ts = sent
    .filter((s) => parseNwacUrl(s.url) !== null)
    .map((s) => s.at)
    .sort((a, b) => a - b);
  let best = 0;
  for (let i = 0; i < ts.length; i++) {
    let n = 0;
    for (let j = i; j < ts.length && ts[j]! - ts[i]! < 60 * MIN; j++) n++;
    best = Math.max(best, n);
  }
  return best;
}
const show = (sent: Sent[]) => sent.map((s) => `${iso(s.at)} ${s.url}`).join("\n");

// 2026-12-10 (PST, UTC−8): slots 11:00 = 19:00Z, 13:00 = 21:00Z; market 08:00 PST 12-10 → 12-12.
const WIN: [number, number] = [utc(2026, 12, 10, 16), utc(2026, 12, 12, 16)];
const S11 = utc(2026, 12, 10, 19);
const S13 = utc(2026, 12, 10, 21);

// ---------------------------------------------------------------- (a) restarts with failing fetches

describe("§20.18 cap (a): 5 restarts at 11:30 local with timeouts/resets", () => {
  for (const error of ["timeout", "network"] as const)
    it(`${error}: at most one request for the 11:00 slot, never more than 2 in any 60 min`, async () => {
      const c = freshChecker("nwac-cap-a");
      const sent: Sent[] = [];
      for (let k = 0; k < 5; k++) {
        const at = utc(2026, 12, 10, 19, 30 + 2 * k);
        const p = startChecker({ c, src: NWAC, at, send: failWith(error), sent, win: WIN });
        await p.runTo(at + MIN);
      }
      const forS11 = sent.filter((s) => parseNwacUrl(s.url)?.to === S11);
      assert.ok(forS11.length <= 1, show(sent));
      assert.equal(sent.length, forS11.length, `requests for other slots:\n${show(sent)}`);
      // one more process carries on to 13:30 local: the 13:00 slot is fetched once, the cap still holds
      const last = startChecker({
        c,
        src: NWAC,
        at: utc(2026, 12, 10, 19, 41),
        send: failWith(error),
        sent,
        win: WIN,
      });
      await last.runTo(utc(2026, 12, 10, 21, 30));
      assert.ok(maxPer60(sent) <= 2, show(sent));
      assert.equal(sent.filter((s) => parseNwacUrl(s.url)?.to === S13).length, 1, show(sent));
      assert.ok(
        sent.every((s) => [S11, S13].includes(parseNwacUrl(s.url)?.to ?? -1)),
        show(sent),
      );
    });
});

// ---------------------------------------------------------------- (b) crash right after recording

describe("§20.18 cap (b): the attempt is recorded before sending; a crash after it is not retried", () => {
  it("the fetcher throws (process dies mid-request) at the 11:30 catch-up; a restart sends nothing for that slot", async () => {
    const c = freshChecker("nwac-cap-b1");
    const sent: Sent[] = [];
    const crash: Send = () => {
      throw new Error("process killed during the request");
    };
    const p1 = startChecker({
      c,
      src: NWAC,
      at: utc(2026, 12, 10, 19, 30),
      send: crash,
      sent,
      win: WIN,
    });
    await p1.runTo(utc(2026, 12, 10, 19, 30));
    const before = sent.length;
    const p2 = startChecker({
      c,
      src: NWAC,
      at: utc(2026, 12, 10, 19, 31),
      send: serveNwac,
      sent,
      win: WIN,
    });
    await p2.runTo(utc(2026, 12, 10, 20, 59));
    assert.ok(before <= 1, show(sent));
    assert.equal(sent.length, before, `new requests after the restart:\n${show(sent)}`);
  });
  it("the fetch never resolves (hung, then killed); a restart sends nothing for that slot", async () => {
    const c = freshChecker("nwac-cap-b2");
    const sent: Sent[] = [];
    const hang: Send = () => new Promise<FetchOutcome>(() => undefined);
    const p1 = startChecker({
      c,
      src: NWAC,
      at: utc(2026, 12, 10, 19, 30),
      send: hang,
      sent,
      win: WIN,
    });
    p1.tickNoWait();
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setTimeout(r, 50));
    const before = sent.length;
    const p2 = startChecker({
      c,
      src: NWAC,
      at: utc(2026, 12, 10, 19, 31),
      send: serveNwac,
      sent,
      win: WIN,
    });
    await p2.runTo(utc(2026, 12, 10, 20, 59));
    assert.ok(before <= 1, show(sent));
    assert.equal(sent.length, before, `new requests after the restart:\n${show(sent)}`);
  });
  it("the attempt is in the archive before the fetcher is called", async () => {
    const c = freshChecker("nwac-cap-b3");
    const sent: Sent[] = [];
    let seenAtSend: boolean | null = null;
    const probe: Send = (req, now) => {
      const a = c.archive as unknown as { hasAttempt?: (s: number, slot: number) => boolean };
      seenAtSend = typeof a.hasAttempt === "function" ? a.hasAttempt(NWAC_AUTO_ID, S11) : null;
      return serveNwac(req, now);
    };
    const p = startChecker({
      c,
      src: NWAC,
      at: utc(2026, 12, 10, 19),
      send: probe,
      sent,
      win: WIN,
    });
    await p.runTo(utc(2026, 12, 10, 19, 1));
    assert.equal(sent.length, 1, show(sent));
    assert.equal(
      seenAtSend,
      true,
      "no attempt recorded for (560, 11:00 slot) when the request was sent",
    );
  });
});

// ---------------------------------------------------------------- (c) the third request in 60 min

describe("§20.18 cap (c): a 3rd attempt in 60 min is refused with rate_cap and not sent", () => {
  it("2 attempts recorded at 12:10 and 12:20 local: the 13:00 slot is refused (rate_cap logged), nothing sent", async () => {
    const c = freshChecker("nwac-cap-c");
    const a = c.archive as unknown as {
      tryAttempt: (s: number, slot: number, at: number, win: number, max: number) => boolean;
    };
    assert.equal(typeof a.tryAttempt, "function", "the archive has no attempt log (tryAttempt)");
    assert.equal(a.tryAttempt(NWAC_AUTO_ID, S11, utc(2026, 12, 10, 20, 10), HOUR, 2), true);
    assert.equal(a.tryAttempt(NWAC_AUTO_ID, S11, utc(2026, 12, 10, 20, 20), HOUR, 2), true);
    const sent: Sent[] = [];
    const p = startChecker({
      c,
      src: NWAC,
      at: utc(2026, 12, 10, 20, 50),
      send: serveNwac,
      sent,
      win: WIN,
    });
    await p.runTo(utc(2026, 12, 10, 21, 5));
    assert.deepEqual(sent, [], show(sent));
    assert.ok(JSON.stringify(p.logs).includes("rate_cap"), "rate_cap not logged");
    assert.ok(p.alerts().filter((s) => s.includes("rate_cap")).length <= 1, p.alerts().join("\n"));
  });
  it("the archive refuses a 3rd attempt within 60 min and allows one once the oldest is 60 min old", () => {
    const c = freshChecker("nwac-cap-c2");
    const a = c.archive as unknown as {
      tryAttempt: (s: number, slot: number, at: number, win: number, max: number) => boolean;
    };
    const t = utc(2026, 12, 10, 19);
    assert.equal(a.tryAttempt(NWAC_AUTO_ID, S11, t, HOUR, 2), true);
    assert.equal(a.tryAttempt(NWAC_AUTO_ID, S11, t + 10 * MIN, HOUR, 2), true);
    assert.equal(a.tryAttempt(NWAC_AUTO_ID, S13, t + 59 * MIN, HOUR, 2), false);
    assert.equal(a.tryAttempt(NWAC_AUTO_ID, S13, t + 60 * MIN, HOUR, 2), true);
  });
  it("the cap holds across a restart of the process (same archive): the 13:00 slot after 2 fresh attempts is not sent", async () => {
    const c = freshChecker("nwac-cap-c3");
    const sent: Sent[] = [];
    // process 1: catch-up for 11:00 at 12:30 local (1 attempt, reset)
    const p1 = startChecker({
      c,
      src: NWAC,
      at: utc(2026, 12, 10, 20, 30),
      send: failWith("network"),
      sent,
      win: WIN,
    });
    await p1.runTo(utc(2026, 12, 10, 20, 31));
    const a = c.archive as unknown as {
      tryAttempt: (s: number, slot: number, at: number, win: number, max: number) => boolean;
    };
    // a second attempt on record at 12:40 local (seeded: no black-box way gives two attempts this close)
    a.tryAttempt(NWAC_AUTO_ID, S11, utc(2026, 12, 10, 20, 40), HOUR, 2);
    const p2 = startChecker({
      c,
      src: NWAC,
      at: utc(2026, 12, 10, 20, 45),
      send: serveNwac,
      sent,
      win: WIN,
    });
    await p2.runTo(utc(2026, 12, 10, 21, 10));
    assert.equal(sent.filter((s) => parseNwacUrl(s.url)?.to === S11).length, 1, show(sent));
    assert.equal(
      sent.filter((s) => parseNwacUrl(s.url)?.to === S13).length,
      0,
      `the 13:00 slot was sent with attempts at 12:30 and 12:40 local on record:\n${show(sent)}`,
    );
    assert.ok(JSON.stringify(p2.logs).includes("rate_cap"), "rate_cap not logged");
  });
});

// ---------------------------------------------------------------- (d) display recorder

describe("§20.18 cap (d): the display recorder seeds its next fetch from the last recorded attempt", () => {
  function recorder(
    stateDir: string,
    now: { t: number },
    serve: (u: string) => RawResponse | { error: "network" },
  ) {
    const fetcher = fakeFetcher(() => now.t, serve);
    const rec = createRecorder({
      stateDir,
      feedDir: join(makeTmpDir("nwac-cap-feed"), "feed"),
      sources: new Map([[NWAC_ID, NWAC_MANUAL]]),
      parsers: new Map(),
      display: new Map([[NWAC_ID, { name: "x", place: "x", region: "x" }]]),
      markets: () => [],
      fetcher,
      now: () => now.t,
    });
    return { rec, calls: fetcher.calls };
  }
  it("a failed fetch, then an immediate restart: no request before the next hour; then hourly again", async () => {
    const stateDir = makeTmpDir("nwac-cap-display");
    const now = { t: utc(2026, 12, 3, 16, 30) };
    const r1 = recorder(stateDir, now, () => ({ error: "network" }));
    let first: number | null = null;
    for (; now.t <= utc(2026, 12, 3, 17, 59) && first === null; now.t += MIN) {
      await r1.rec.tick();
      if (r1.calls.length > 0) first = r1.calls[0]!.at;
    }
    assert.ok(first !== null, "the first recorder never fetched");
    assert.equal(r1.calls.length, 1);
    // crash right after the failed fetch; restart one minute later on the same state dir
    const r2 = recorder(stateDir, now, (u) => rawResponse(bodyForUrl(u), u, now.t));
    const nextHour = Math.floor(first / HOUR) * HOUR + HOUR;
    for (; now.t < nextHour; now.t += MIN) await r2.rec.tick();
    assert.deepEqual(
      r2.calls.map((c) => iso(c.at)),
      [],
      `requests before ${iso(nextHour)} after the restart`,
    );
    for (; now.t <= nextHour + 2 * HOUR; now.t += MIN) await r2.rec.tick();
    assert.ok(r2.calls.length >= 1, "the restarted recorder never fetched again");
    const all = [...r1.calls, ...r2.calls].map((c) => ({ url: c.url, at: c.at }));
    assert.ok(maxPer60(all) <= 2, show(all));
    r1.rec.close();
    r2.rec.close();
  });
});

// ---------------------------------------------------------------- (f) other networks unaffected

describe("§20.18 cap (f): other networks are unaffected (SNOTEL auto source 510)", () => {
  it("SNOTEL still fetches every hour plus its 15-min anchor bursts (> 2 in 60 min), no rate_cap", async () => {
    const src = entry(AUTO_SNOTEL);
    const truth: Truth = steps([[0, 20]]);
    // Alaska 08:00 AKST = 17:00Z; market 12-09 17:00Z → 12-11 17:00Z; bursts at a + 120 min … a + 4 h
    const a1 = utc(2026, 12, 10, 17);
    const c = freshChecker("snotel-no-cap");
    const sent: Sent[] = [];
    const p = startChecker({
      c,
      src,
      at: utc(2026, 12, 10, 14, 30),
      send: (req, now) =>
        Promise.resolve({ ok: true, response: respond(src, truth, req.url, now + 2000) }),
      sent,
      win: [utc(2026, 12, 9, 17), utc(2026, 12, 11, 17)],
    });
    await p.runTo(utc(2026, 12, 10, 21, 30));
    for (let h = 15; h <= 21; h++)
      assert.ok(
        sent.some((s) => s.at === utc(2026, 12, 10, h)),
        `no SNOTEL fetch at ${String(h)}:00Z:\n${show(sent)}`,
      );
    const inBurst = sent.filter((s) => s.at >= a1 + 2 * HOUR && s.at < a1 + 3 * HOUR);
    assert.ok(inBurst.length > 2, show(sent));
    assert.ok(!JSON.stringify(p.logs).includes("rate_cap"), "rate_cap on a SNOTEL source");
  });
});

// ---------------------------------------------------------------- re-check regressions

type AttemptLog = {
  tryAttempt: (s: number, slot: number, at: number, win: number, max: number) => boolean;
};
const attempts = (c: Checker) => c.archive as unknown as AttemptLog;

describe("§20.18 cap, re-check (1): the wall clock steps back; attempts stamped later than now still count", () => {
  it("archive: 2 attempts at 11:00 local, a 3rd tried at 10:40 (20 min earlier) is refused", () => {
    const c = freshChecker("nwac-cap-back0");
    assert.equal(attempts(c).tryAttempt(NWAC_AUTO_ID, S11, S11, HOUR, 2), true);
    assert.equal(attempts(c).tryAttempt(NWAC_AUTO_ID, S11, S11, HOUR, 2), true);
    assert.equal(attempts(c).tryAttempt(NWAC_AUTO_ID, S13, S11 - 20 * MIN, HOUR, 2), false);
  });
  it("service: 2 attempts stamped 11:20 local, clock back at 11:00 → the 11:00 slot is refused (rate_cap), nothing sent; a restart sends nothing either", async () => {
    const c = freshChecker("nwac-cap-back1");
    const prevDay13 = utc(2026, 12, 9, 21); // another slot, so only the cap can stop the 11:00 round
    assert.equal(attempts(c).tryAttempt(NWAC_AUTO_ID, prevDay13, S11 + 20 * MIN, HOUR, 2), true);
    assert.equal(attempts(c).tryAttempt(NWAC_AUTO_ID, prevDay13, S11 + 20 * MIN, HOUR, 2), true);
    const sent: Sent[] = [];
    const p1 = startChecker({ c, src: NWAC, at: S11, send: serveNwac, sent, win: WIN });
    await p1.runTo(S11 + 2 * MIN);
    assert.deepEqual(sent, [], show(sent));
    assert.ok(JSON.stringify(p1.logs).includes("rate_cap"), "rate_cap not logged");
    const p2 = startChecker({ c, src: NWAC, at: S11 + 3 * MIN, send: serveNwac, sent, win: WIN });
    await p2.runTo(utc(2026, 12, 10, 20, 15));
    assert.deepEqual(sent, [], show(sent));
  });
});

describe("§20.18 cap, re-check (3): the attempt cannot be recorded → no request", () => {
  it("signer: tryAttempt throws (archive read-only) at the 11:00 slot: nothing is sent", async () => {
    const c = freshChecker("nwac-cap-ro");
    (c.archive as unknown as Record<string, unknown>)["tryAttempt"] = () => {
      throw new Error("attempt to write a readonly database");
    };
    const sent: Sent[] = [];
    const p = startChecker({ c, src: NWAC, at: S11 - MIN, send: serveNwac, sent, win: WIN });
    await p.runTo(S11 + 5 * MIN);
    assert.deepEqual(sent, [], show(sent));
  });
  it("display recorder: its archive is write-locked by another process: nothing is sent", async () => {
    const stateDir = makeTmpDir("nwac-cap-display-ro");
    const now = { t: utc(2026, 12, 3, 16, 30) };
    // create the recorder's state once (no source: no request), then lock it against writes
    createRecorder({
      stateDir,
      feedDir: join(makeTmpDir("nwac-cap-feed-ro0"), "feed"),
      sources: new Map(),
      parsers: new Map(),
      display: new Map(),
      markets: () => [],
      fetcher: fakeFetcher(
        () => now.t,
        () => ({ error: "network" }),
      ),
      now: () => now.t,
    }).close();
    const locker = new DatabaseSync(join(stateDir, "archive.sqlite"), { timeout: 0 });
    locker.exec("BEGIN IMMEDIATE");
    try {
      const fetcher = fakeFetcher(
        () => now.t,
        (u) => rawResponse(bodyForUrl(u), u, now.t),
      );
      const rec = createRecorder({
        stateDir,
        feedDir: join(makeTmpDir("nwac-cap-feed-ro"), "feed"),
        sources: new Map([[NWAC_ID, NWAC_MANUAL]]),
        parsers: new Map(),
        display: new Map([[NWAC_ID, { name: "x", place: "x", region: "x" }]]),
        markets: () => [],
        fetcher,
        now: () => now.t,
      });
      try {
        await rec.tick(); // a start with no earlier attempt would fetch at once
      } catch {
        // a failed write may surface as a thrown tick; what matters is that nothing was sent
      }
      assert.deepEqual(
        fetcher.calls.map((x) => x.url),
        [],
      );
      rec.close();
    } finally {
      locker.exec("ROLLBACK");
      locker.close();
    }
  });
});

describe("§20.18 re-check (4): SNOTEL keeps the old source_down rule", () => {
  it("2 parse failures within 2 h (two burst rounds), good rounds around them: no source_down", async () => {
    const src = entry(AUTO_SNOTEL);
    const truth: Truth = steps([[0, 20]]);
    const a1 = utc(2026, 12, 10, 17);
    const badAt = new Set([a1 + 2 * HOUR + 15 * MIN, a1 + 2 * HOUR + 30 * MIN]);
    const c = freshChecker("snotel-parse-fail");
    const sent: Sent[] = [];
    const p = startChecker({
      c,
      src,
      at: utc(2026, 12, 10, 14, 30),
      send: (req, now) =>
        Promise.resolve({
          ok: true,
          response: badAt.has(now)
            ? rawResponse("<html>busy</html>", req.url, now + 2000)
            : respond(src, truth, req.url, now + 2000),
        }),
      sent,
      win: [utc(2026, 12, 9, 17), utc(2026, 12, 11, 17)],
    });
    await p.runTo(utc(2026, 12, 10, 21, 30));
    assert.ok(
      [...badAt].every((t) => sent.some((s) => s.at === t)),
      show(sent),
    );
    assert.deepEqual(
      p.alerts().filter((s) => s.startsWith("source_down")),
      [],
      p.alerts().join("\n"),
    );
  });
});
