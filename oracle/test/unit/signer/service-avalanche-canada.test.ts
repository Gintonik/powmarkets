// docs/oracle.md §20.30 "Rate and schedule" through the REAL checker service (createSignerService), fakes only at its
// edges; restarts are new service instances on the SAME state (archive database, state dir), the old instance
// simply abandoned (a crash). The NWAC mechanism (§20.18) applies unchanged to avalanche-canada:
//  - every request attempt (source_id, slot_ms, at_ms) is written to the client's archive BEFORE it is sent;
//  - a request is refused (not sent, `rate_cap`, logged) when that client already has 2 attempts for the source in
//    the last 60 minutes, whatever became of them (ok, failed, crash after recording);
//  - a slot with any recorded attempt is never retried by the catch-up; only 2 failed slot rounds raise source_down;
//  - the consent flag reaches the fetcher; the request is the round URL of the slot (one request per round);
//  - normal day: exactly one request at 11:00 and one at 13:00 local, nothing in between.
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
  AV_AUTO_ID,
  HOUR,
  MIN,
  avAutoEntry,
  avDoc,
  roundUrlOf,
  serveResponse,
  utc,
} from "../../helpers/avalanche-canada.ts";
import { installOfflineFetch } from "../../helpers/readers.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";

installOfflineFetch();

const d = avDoc([avAutoEntry()]);
const paths = writeDepthSources(makeTmpDir("avcan-cap-src"), d, lockFor(d));
const LOADED = loadSources(paths.sources, paths.lock);
const AV: SourceEntry = LOADED.get(AV_AUTO_ID)!;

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
  consent: boolean | undefined;
}
const failWith =
  (error: "timeout" | "network"): Send =>
  (req) =>
    Promise.resolve({ ok: false, error, detail: "fake reset", url: req.url });
const serveAv: Send = (req, now) =>
  Promise.resolve({
    ok: true,
    response: serveResponse(req.url, now + 2000),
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
      get: (req: FetchRequest, _hosts: readonly string[], opts?: { consent?: boolean }) => {
        o.sent.push({ url: req.url, at: wall.now, consent: opts?.consent });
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

/** The largest number of sent requests to the API in any 60-min window (at_ms in [t, t + 60 min)). */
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
const show = (sent: Sent[]) => sent.map((s) => `${iso(s.at)} ${s.url}`).join("\n");
type AttemptLog = {
  tryAttempt: (s: number, slot: number, at: number, win: number, max: number) => boolean;
};
const attempts = (c: Checker) => c.archive as unknown as AttemptLog;

// 2026-12-10 (America/Vancouver, MST, UTC-7 all year under tz 2026e): slots 11:00 = 18:00Z, 13:00 = 20:00Z; market 08:00 MST (15:00Z) 12-10 -> 12-12.
const WIN: [number, number] = [utc(2026, 12, 10, 15), utc(2026, 12, 12, 15)];
const S11 = utc(2026, 12, 10, 18);
const S13 = utc(2026, 12, 10, 20);

describe("§20.30 a normal day: one request at 11:00 and one at 13:00 local, with the consent flag", () => {
  it("a checker running from 09:00 to 15:00 local sends exactly 2 requests, to the station URL, consent true", async () => {
    // 2026-12-04: the saved rows run to 12-05T10:00Z, so both slots are answered from real rows
    const c = freshChecker("avcan-cap-day");
    const sent: Sent[] = [];
    const win4: [number, number] = [utc(2026, 12, 3, 15), utc(2026, 12, 5, 15)];
    const p = startChecker({
      c,
      src: AV,
      at: utc(2026, 12, 4, 16),
      send: serveAv,
      sent,
      win: win4,
    });
    await p.runTo(utc(2026, 12, 4, 22));
    assert.deepEqual(
      sent.map((s) => [iso(s.at), s.url, s.consent]),
      [
        [iso(utc(2026, 12, 4, 18)), roundUrlOf(20, utc(2026, 12, 4, 18)), true],
        [iso(utc(2026, 12, 4, 20)), roundUrlOf(20, utc(2026, 12, 4, 20)), true],
      ],
      show(sent),
    );
    assert.ok(
      p.alerts().every((a) => !a.startsWith("source_down")),
      p.alerts().join("\n"),
    );
  });
  it("the 11:00 round pins the day's anchors (08:00 MST = 15:00Z; readings 13:00Z..17:00Z) from the real rows", async () => {
    const c = freshChecker("avcan-cap-pin");
    const sent: Sent[] = [];
    const p = startChecker({
      c,
      src: AV,
      at: utc(2026, 12, 4, 17, 59),
      send: serveAv,
      sent,
      win: [utc(2026, 12, 3, 15), utc(2026, 12, 5, 15)],
    });
    await p.runTo(utc(2026, 12, 4, 18, 5));
    assert.equal(sent.length, 1, show(sent));
    assert.equal(c.pins.getAnchor(AV_AUTO_ID, utc(2026, 12, 4, 15))?.mm, 570);
    assert.equal(c.pins.getAnchor(AV_AUTO_ID, utc(2026, 12, 3, 15))?.mm, 590);
  });
});

describe("§20.30 cap (a): 5 restarts at 11:30 local with timeouts/resets", () => {
  for (const error of ["timeout", "network"] as const)
    it(`${error}: at most one request for the 11:00 slot, never more than 2 in any 60 min`, async () => {
      const c = freshChecker("avcan-cap-a");
      const sent: Sent[] = [];
      for (let k = 0; k < 5; k++) {
        const at = utc(2026, 12, 10, 18, 30 + 2 * k);
        const p = startChecker({ c, src: AV, at, send: failWith(error), sent, win: WIN });
        await p.runTo(at + MIN);
      }
      assert.ok(sent.length <= 1, show(sent));
      // one more process carries on to 13:30 local: the 13:00 slot is fetched once, the cap still holds
      const last = startChecker({
        c,
        src: AV,
        at: utc(2026, 12, 10, 18, 41),
        send: failWith(error),
        sent,
        win: WIN,
      });
      await last.runTo(utc(2026, 12, 10, 20, 30));
      assert.ok(maxPer60(sent) <= 2, show(sent));
      assert.equal(sent.filter((s) => s.at >= S13).length, 1, show(sent));
      assert.ok(
        sent.every((s) => s.at === S13 || (s.at >= S11 && s.at < S13)),
        show(sent),
      );
    });
  it("2 failed slot rounds (11:00 and 13:00) raise source_down; one does not", async () => {
    const c = freshChecker("avcan-cap-down");
    const sent: Sent[] = [];
    const p = startChecker({
      c,
      src: AV,
      at: utc(2026, 12, 10, 17),
      send: failWith("network"),
      sent,
      win: WIN,
    });
    await p.runTo(S11 + 30 * MIN);
    assert.deepEqual(
      p.alerts().filter((s) => s.startsWith("source_down")),
      [],
      p.alerts().join("\n"),
    );
    await p.runTo(S13 + 30 * MIN);
    assert.equal(
      p.alerts().filter((s) => s.startsWith("source_down")).length,
      1,
      p.alerts().join("\n"),
    );
  });
});

describe("§20.30 cap (b): the attempt is recorded before sending; a crash after it is not retried", () => {
  it("the fetcher throws (process dies mid-request) at the 11:30 catch-up; a restart sends nothing for that slot", async () => {
    const c = freshChecker("avcan-cap-b1");
    const sent: Sent[] = [];
    const crash: Send = () => {
      throw new Error("process killed during the request");
    };
    const p1 = startChecker({
      c,
      src: AV,
      at: utc(2026, 12, 10, 18, 30),
      send: crash,
      sent,
      win: WIN,
    });
    await p1.runTo(utc(2026, 12, 10, 18, 30));
    const before = sent.length;
    const p2 = startChecker({
      c,
      src: AV,
      at: utc(2026, 12, 10, 18, 31),
      send: serveAv,
      sent,
      win: WIN,
    });
    await p2.runTo(utc(2026, 12, 10, 19, 59));
    assert.ok(before <= 1, show(sent));
    assert.equal(sent.length, before, `new requests after the restart:\n${show(sent)}`);
  });
  it("the attempt is in the archive before the fetcher is called", async () => {
    const c = freshChecker("avcan-cap-b3");
    const sent: Sent[] = [];
    let seenAtSend: boolean | null = null;
    const probe: Send = (req, now) => {
      seenAtSend = c.archive.hasAttempt(AV_AUTO_ID, S11);
      return serveAv(req, now);
    };
    const p = startChecker({ c, src: AV, at: utc(2026, 12, 10, 18), send: probe, sent, win: WIN });
    await p.runTo(utc(2026, 12, 10, 18, 1));
    assert.equal(sent.length, 1, show(sent));
    assert.equal(
      seenAtSend,
      true,
      "no attempt recorded for (590, 11:00 slot) when the request was sent",
    );
  });
  it("a restart after a successful 11:00 round sends nothing for it, and the 13:00 slot is sent once", async () => {
    const c = freshChecker("avcan-cap-b4");
    const sent: Sent[] = [];
    const p1 = startChecker({ c, src: AV, at: S11, send: serveAv, sent, win: WIN });
    await p1.runTo(S11 + 5 * MIN);
    assert.equal(sent.length, 1, show(sent));
    const p2 = startChecker({ c, src: AV, at: S11 + 20 * MIN, send: serveAv, sent, win: WIN });
    await p2.runTo(utc(2026, 12, 10, 21));
    assert.equal(sent.length, 2, show(sent));
    assert.equal(sent[1]!.at, S13);
  });
});

describe("§20.30 cap (c): a 3rd attempt in 60 min is refused with rate_cap and not sent", () => {
  it("2 attempts recorded at 12:10 and 12:20 local: the 13:00 slot is refused (rate_cap logged), nothing sent", async () => {
    const c = freshChecker("avcan-cap-c");
    assert.equal(attempts(c).tryAttempt(AV_AUTO_ID, S11, utc(2026, 12, 10, 19, 10), HOUR, 2), true);
    assert.equal(attempts(c).tryAttempt(AV_AUTO_ID, S11, utc(2026, 12, 10, 19, 20), HOUR, 2), true);
    const sent: Sent[] = [];
    const p = startChecker({
      c,
      src: AV,
      at: utc(2026, 12, 10, 19, 50),
      send: serveAv,
      sent,
      win: WIN,
    });
    await p.runTo(utc(2026, 12, 10, 20, 5));
    assert.deepEqual(sent, [], show(sent));
    assert.ok(JSON.stringify(p.logs).includes("rate_cap"), "rate_cap not logged");
  });
  it("the archive refuses a 3rd attempt within 60 min and allows one once the oldest is 60 min old", () => {
    const c = freshChecker("avcan-cap-c2");
    const t = utc(2026, 12, 10, 18);
    assert.equal(attempts(c).tryAttempt(AV_AUTO_ID, S11, t, HOUR, 2), true);
    assert.equal(attempts(c).tryAttempt(AV_AUTO_ID, S11, t + 10 * MIN, HOUR, 2), true);
    assert.equal(attempts(c).tryAttempt(AV_AUTO_ID, S13, t + 59 * MIN, HOUR, 2), false);
    assert.equal(attempts(c).tryAttempt(AV_AUTO_ID, S13, t + 60 * MIN, HOUR, 2), true);
  });
  it("the clock steps back: 2 attempts stamped 11:20 local, clock at 11:00 -> the slot is refused, nothing sent", async () => {
    const c = freshChecker("avcan-cap-back");
    const prev13 = utc(2026, 12, 9, 20);
    assert.equal(attempts(c).tryAttempt(AV_AUTO_ID, prev13, S11 + 20 * MIN, HOUR, 2), true);
    assert.equal(attempts(c).tryAttempt(AV_AUTO_ID, prev13, S11 + 20 * MIN, HOUR, 2), true);
    const sent: Sent[] = [];
    const p = startChecker({ c, src: AV, at: S11, send: serveAv, sent, win: WIN });
    await p.runTo(S11 + 2 * MIN);
    assert.deepEqual(sent, [], show(sent));
    assert.ok(JSON.stringify(p.logs).includes("rate_cap"), "rate_cap not logged");
  });
  it("the attempt cannot be recorded (archive read-only): nothing is sent", async () => {
    const c = freshChecker("avcan-cap-ro");
    (c.archive as unknown as Record<string, unknown>)["tryAttempt"] = () => {
      throw new Error("attempt to write a readonly database");
    };
    const sent: Sent[] = [];
    const p = startChecker({ c, src: AV, at: S11 - MIN, send: serveAv, sent, win: WIN });
    await p.runTo(S11 + 5 * MIN);
    assert.deepEqual(sent, [], show(sent));
  });
});
