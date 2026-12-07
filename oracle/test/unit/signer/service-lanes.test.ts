// Host lanes (2026-12-06, docs/oracle.md "Host lanes"): through the REAL checker service (createSignerService) with
// the real sources.yaml entries and a fake fetcher, fake chain and fake key holder at its edges.
//  - a source on a hanging host does not delay a source on another host, the market scan or the dispute watch;
//  - sources that share a host (spelled differently or not) run serially in id order inside one lane;
//  - a lane that is still running is not started twice; once free, the next tick runs what is due;
//  - slot-capped (nwac) sources write one attempt and send one request per slot across concurrent lanes;
//  - a first-start round in flight keeps its primary "not closed" for the scan (pending, never a missing day);
//  - no host breaker: every source sends its own requests, a timeout is an ordinary failed round;
//  - idle() waits for a tick in flight and survives a rejected tick; clock_ok must be good at start and at record time;
//  - stop(): no round starts after it, and nothing is sent or written for a tick that was waiting on the chain.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { PublicKey } from "../../../src/admin/solana.ts";
import type { FetchRequest } from "../../../src/adapter.ts";
import type { FetchOutcome } from "../../../src/fetch.ts";
import { rulesInputFor } from "../../../src/rules-input.ts";
import { buildRulesText, rulesHash } from "../../../src/rules.ts";
import { nwacLatestSlotToday } from "../../../src/schedule.ts";
import { createChainClock } from "../../../src/signer/chain.ts";
import { createSignerService } from "../../../src/signer/service.ts";
import { loadSources, type SourceEntry } from "../../../src/sources.ts";
import { makeMarket } from "../../helpers/admin.ts";
import { freshChecker } from "../../helpers/depth-auto.ts";
import { installOfflineFetch } from "../../helpers/readers.ts";
import { rawResponse } from "../../helpers/tawes.ts";

installOfflineFetch();

const ROOT = new URL("../../../", import.meta.url).pathname;
const ALL = loadSources(join(ROOT, "sources.yaml"), join(ROOT, "sources.lock.json"));
const pick = (...ids: number[]): ReadonlyMap<number, SourceEntry> =>
  new Map(ids.map((id) => [id, ALL.get(id)!] as const));
// 415, 416, 430..432: nrcs-snotel (wcc.sc.egov.usda.gov); 417: jma-amedas (www.jma.go.jp); 412: nwac (nwac.us, slot capped)
const T0 = Date.UTC(2026, 12 - 1, 3, 20, 30); // 12:30 PST: the nwac slot of 12:00 PST is the latest of the day
const MIN = 60_000;
const flush = async (): Promise<void> => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
};
const sec = (ms: number): bigint => BigInt(Math.floor(ms / 1000));
// a two-day window (days 2026-12-02 and 2026-12-03) of the snotel source 415 (days end 08:00 PST = 16:00Z), over by T0 and past its backup deadline
const WIN: [number, number] = [Date.UTC(2026, 12 - 1, 1, 16), Date.UTC(2026, 12 - 1, 3, 16)];
const MARKET = new PublicKey(new Uint8Array(32).fill(5));

function account(src: SourceEntry, status: "Trading" | "Proposed") {
  const text = buildRulesText(
    rulesInputFor({
      marketId: 9n,
      entry: src,
      backup: null,
      thresholdMm: 300,
      windowStart: sec(WIN[0]),
      windowEnd: sec(WIN[1]),
      disputeWindow: 43_200n,
      disputeBond: 5_000_000n,
    }),
  );
  return makeMarket({
    market_id: 9n,
    source_id: src.id,
    threshold_mm: 300,
    window_start: sec(WIN[0]),
    window_end: sec(WIN[1]),
    dispute_window: 43_200n,
    dispute_bond: 5_000_000n,
    rules_hash: rulesHash(text),
    status,
  });
}

interface Gate {
  host: string;
  release: () => void;
}
interface RigOpts {
  hang?: string[];
  /** per request to a host (n counts from 1 over the whole run): a scripted answer */
  answer?: (host: string, n: number) => "ok" | "timeout";
  /** called inside every fetcher.get (a test can change the clock during a request) */
  onGet?: () => void;
  /** wallNow throws while this is true (a tick that rejects) */
  boom?: { on: boolean };
  /** a market of this source on the fake chain, with a status that the test can change */
  market?: { src: number; status: "Trading" | "Proposed" };
  /** the first readClock waits until `releaseClock` is called */
  holdClock?: boolean;
  /** a pin the pin store has for source 415 on this day, with this depth gain */
  pin?: { day: string; mm: number; src?: number };
}
function rig(sources: ReadonlyMap<number, SourceEntry>, o: RigOpts = {}) {
  const c = freshChecker("lanes");
  const wall = { now: T0 };
  const events: { ev: "start" | "end"; host: string; url: string }[] = [];
  const logs: { msg: string; fields?: Record<string, unknown> }[] = [];
  const gates: Gate[] = [];
  const pin = o.pin;
  const hung = new Set(o.hang ?? []);
  const perHost = new Map<string, number>();
  const counts = { clockReads: 0, scans: 0 };
  const market = o.market === undefined ? undefined : { ...o.market };
  let releaseClock: () => void = () => undefined;
  let clockHeld = o.holdClock === true;
  let clockGate = new Promise<void>((r) => {
    releaseClock = r;
  });
  /** the next readClock waits until `releaseClock` is called */
  const holdNextClock = (): void => {
    clockHeld = true;
    clockGate = new Promise<void>((r) => {
      releaseClock = r;
    });
  };
  const skew = { ms: 0 }; // added to the monotonic clock: the chain estimate runs ahead, so the wall clock looks behind
  const clock = createChainClock({ wallNow: () => wall.now, monoNow: () => wall.now + skew.ms });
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
    sources: sources,
    archive: c.archive,
    pins:
      pin === undefined
        ? c.pins
        : {
            ...c.pins,
            get: (id: number, day: string) =>
              id === (pin.src ?? 415) && day === pin.day
                ? {
                    source_id: id,
                    day,
                    mm: pin.mm,
                    fetch_id: 1,
                    body_sha256: "0".repeat(64),
                    parser_id: "test",
                    pinned_at_ms: T0 - 3_600_000,
                    after_gap: false,
                    slot_ms: T0 - 3_600_000,
                    confirmed_slot_ms: T0 - 3_600_000,
                    bodies: ["0".repeat(64)],
                    start_mm: 0,
                    end_mm: pin.mm,
                  }
                : c.pins.get(id, day),
          },
    chain: {
      readClock: async () => {
        counts.clockReads += 1;
        if (clockHeld) {
          clockHeld = false;
          await clockGate;
        }
        return BigInt(Math.floor(wall.now / 1000));
      },
      readConfig: () => Promise.reject(new Error("not used")),
      readMarket: () => Promise.resolve(null),
      scanMarkets: () => {
        counts.scans += 1;
        return Promise.resolve(
          market === undefined
            ? []
            : [{ address: MARKET, account: account(ALL.get(market.src)!, market.status) }],
        );
      },
    },
    clock,
    keyd: {
      hello: () => Promise.resolve({ pubkey_hex: "00", state: "ok", reason: null }),
      sign: () => Promise.resolve({ refused: "test" }),
    },
    fetcher: {
      get: (req: FetchRequest): Promise<FetchOutcome> => {
        const host = new URL(req.url).hostname;
        events.push({ ev: "start", host, url: req.url });
        o.onGet?.();
        const n = (perHost.get(host) ?? 0) + 1;
        perHost.set(host, n);
        const done = (): FetchOutcome => {
          events.push({ ev: "end", host, url: req.url });
          return {
            ok: true as const,
            response: rawResponse("x", req.url, wall.now, 200, "text/plain"),
          };
        };
        if (o.answer?.(host, n) === "timeout") {
          events.push({ ev: "end", host, url: req.url });
          return Promise.resolve({
            ok: false as const,
            error: "timeout" as const,
            detail: "no answer",
            url: req.url,
          });
        }
        if (!hung.has(host)) return Promise.resolve(done());
        return new Promise<FetchOutcome>((resolve) => {
          gates.push({
            host,
            release: () => {
              hung.delete(host);
              resolve(done());
            },
          });
        });
      },
    },
    ownPubkey: new PublicKey(new Uint8Array(32).fill(3)),
    wallNow: () => {
      if (o.boom?.on === true) throw new Error("boom");
      return wall.now;
    },
    log: (msg, fields) => logs.push({ msg, ...(fields === undefined ? {} : { fields }) }),
  });
  const starts = (host: string): string[] =>
    events.filter((e) => e.ev === "start" && e.host === host).map((e) => e.url);
  return {
    c,
    wall,
    skew,
    hung,
    svc,
    events,
    logs,
    gates,
    counts,
    starts,
    market,
    releaseClock: () => {
      releaseClock();
    },
    holdNextClock,
  };
}

const SNOTEL = "wcc.sc.egov.usda.gov";
const JMA = "www.jma.go.jp";
const NWAC = "nwac.us";

describe("checker host lanes", () => {
  it("a hanging host delays neither another host's round nor the market scan nor the dispute watch", async () => {
    const r = rig(pick(415, 417), { hang: [SNOTEL], market: { src: 415, status: "Trading" } });
    await r.svc.tick(); // first start: scan, then one round per source
    await flush();
    assert.equal(r.starts(SNOTEL).length, 1, "the snotel request is in flight");
    assert.ok(r.starts(JMA).length >= 1, "the jma request was sent while snotel hangs");
    assert.ok(r.c.archive.listFetches(417).length >= 1, "the jma round is archived");
    assert.equal(r.c.archive.listFetches(415).length, 0, "the snotel round is still pending");
    // the market is Proposed from now on: the next scan must run the watch although the snotel lane hangs
    r.market!.status = "Proposed";
    const reads = r.counts.clockReads;
    r.wall.now += 61_000;
    await r.svc.tick(); // returns although the snotel lane hangs
    assert.ok(r.counts.clockReads > reads, "the clock was read again during the hang");
    const h = await r.svc.handlers.health();
    assert.equal(h["last_scan_chain_s"], String(Math.floor(r.wall.now / 1000)), "a scan ran");
    const addr = MARKET.toBase58();
    const watched = r.logs.some(
      (l) =>
        (l.msg === "proposal_agrees" && l.fields?.["market"] === addr) ||
        (l.msg === "alert" && String(l.fields?.["subject"]).includes(addr)),
    );
    assert.ok(watched, "the watch of the Proposed market ran during the hang");
    r.gates[0]!.release();
    await r.svc.idle();
    assert.equal(r.c.archive.listFetches(415).length, 1);
  });

  it("sources that share a host run serially in id order inside one lane", async () => {
    const r = rig(pick(416, 415), { hang: [SNOTEL] });
    await r.svc.tick();
    await flush();
    assert.equal(r.starts(SNOTEL).length, 1, "only the first source of the lane has started");
    r.gates[0]!.release();
    await flush();
    const order = r.events.filter((e) => e.host === SNOTEL).map((e) => e.ev);
    assert.deepEqual(
      order.slice(0, 3),
      ["start", "end", "start"],
      "the second starts after the first ended",
    );
    await r.svc.idle();
    assert.equal(r.c.archive.listFetches(415).length, 1);
    assert.equal(r.c.archive.listFetches(416).length, 1);
    assert.ok(
      r.c.archive.listFetches(415)[0]!.id < r.c.archive.listFetches(416)[0]!.id,
      "415 was archived before 416",
    );
  });

  it("hosts that differ only in case or a trailing dot are one lane", async () => {
    const a = { ...ALL.get(415)!, allowed_hosts: ["A.example"] };
    const b = { ...ALL.get(416)!, allowed_hosts: ["a.example."] };
    const r = rig(
      new Map([
        [415, a],
        [416, b],
      ]),
      { hang: [SNOTEL] },
    );
    await r.svc.tick();
    await flush();
    assert.equal(r.starts(SNOTEL).length, 1, "the second source waits for the first (one lane)");
    r.gates[0]!.release();
    await r.svc.idle();
    assert.equal(r.starts(SNOTEL).length, 2);
    const order = r.events.map((e) => e.ev);
    assert.deepEqual(order, ["start", "end", "start", "end"]);
  });

  it("a lane still running is not started twice; when free, the next tick runs what is due", async () => {
    const r = rig(pick(415, 417), { hang: [SNOTEL] });
    await r.svc.tick();
    await flush();
    for (let i = 0; i < 3; i++) {
      r.wall.now += MIN;
      await r.svc.tick();
      await flush();
    }
    assert.equal(r.starts(SNOTEL).length, 1, "the busy lane was skipped by the later ticks");
    r.gates[0]!.release();
    await r.svc.idle();
    assert.equal(r.starts(SNOTEL).length, 1);
    // the lane is free: the next ticks run its due slot
    for (let i = 0; i < 70; i++) {
      r.wall.now += MIN;
      await r.svc.tick();
      await r.svc.idle();
    }
    assert.ok(r.starts(SNOTEL).length >= 2, "the freed lane runs its due slot");
    assert.equal(
      r.logs.filter((l) => l.msg === "source_failed" || l.msg === "lane_failed").length,
      0,
    );
  });

  it("a slot-capped nwac source gets one attempt and one request per slot while another lane hangs", async () => {
    const r = rig(pick(412, 415, 417), { hang: [SNOTEL] });
    await r.svc.tick();
    await r.svc.tick();
    await flush();
    for (let i = 0; i < 3; i++) {
      r.wall.now += MIN;
      await r.svc.tick();
      await r.svc.tick();
      await flush();
    }
    assert.equal(r.starts(NWAC).length, 1, `nwac requests: ${r.starts(NWAC).join(" ")}`);
    const slot = nwacLatestSlotToday(ALL.get(412)!, T0)!;
    assert.equal(r.c.archive.hasAttempt(412, slot), true);
    r.gates[0]!.release();
    await r.svc.idle();
    assert.equal(r.starts(NWAC).length, 1);
  });

  it("a first-start round in flight keeps the primary not closed: the scan answers pending, not a missing day", async () => {
    // day 2026-12-03 is pinned at 400 mm (threshold 300); day 2026-12-02 has no pin. If its primary counted as
    // closed (a missing day) the observation would be YES from the second day alone; while the round is open it
    // must stay pending.
    const r = rig(pick(415), {
      hang: [SNOTEL],
      market: { src: 415, status: "Trading" },
      pin: { day: "2026-12-03", mm: 400 },
    });
    await r.svc.tick();
    await flush();
    assert.equal(r.starts(SNOTEL).length, 1, "the first-start request is held open");
    for (let i = 0; i < 3; i++) {
      r.wall.now += 61_000;
      await r.svc.tick(); // scans (marketScanS = 60) while the round is open
    }
    const during = await r.svc.handlers.observe(MARKET.toBase58());
    assert.equal(during["observation"], null, JSON.stringify(during));
    assert.equal(during["reason"], "incomplete", "pending: the primary is not closed");
    r.gates[0]!.release();
    await r.svc.idle();
    assert.equal(r.c.archive.listFetches(415).length, 1, "the round was archived once released");
    r.wall.now += 61_000;
    await r.svc.tick();
    await r.svc.idle();
    const after = await r.svc.handlers.observe(MARKET.toBase58());
    assert.notEqual(after["observation"], null, "the round is over: the day is closed and counts");
  });

  describe("no host breaker", () => {
    it("sources A<B<C on one host: A and B time out, C still fetches every pass (no fetch_failed gap)", async () => {
      // one request per source and pass: requests 1,2 of every pass of 3 time out, the third is answered
      const r = rig(pick(415, 416, 430), {
        answer: (h, n) => (h === SNOTEL && n % 3 !== 0 ? "timeout" : "ok"),
      });
      for (let pass = 0; pass < 3; pass++) {
        if (pass > 0) r.wall.now = Date.UTC(2026, 12 - 1, 3, 20 + pass, 1);
        await r.svc.tick();
        await r.svc.idle();
        assert.equal(
          r.c.archive.listFetches(430).length,
          pass + 1,
          `pass ${String(pass)}: C fetched`,
        );
      }
      assert.equal(r.starts(SNOTEL).length, 9, "every source sent its own request in every pass");
      assert.ok(
        !r.c.archive.gaps(430).some((g) => g.reason === "fetch_failed"),
        "no failed round for C",
      );
      assert.ok(r.c.archive.gaps(415).some((g) => g.reason === "fetch_failed"));
      assert.ok(r.c.archive.gaps(416).some((g) => g.reason === "fetch_failed"));
      assert.equal(r.logs.filter((l) => l.msg === "host_breaker").length, 0);
    });
  });

  describe("first start of a slot-capped source", () => {
    it("a held nwac catch-up round: pending, no backup observation, no alert; then the primary value", async () => {
      // day 2026-12-03 is pinned at 400 mm (threshold 300), day 2026-12-02 has no pin: as long as the nwac catch-up
      // round is open the primary is not closed, so the answer is pending; after it the day counts
      const r = rig(pick(412), {
        hang: [NWAC],
        market: { src: 412, status: "Trading" },
        pin: { day: "2026-12-03", mm: 400, src: 412 },
      });
      await r.svc.tick();
      await flush();
      assert.equal(r.starts(NWAC).length, 1, "the catch-up request is held open");
      for (let i = 0; i < 3; i++) {
        r.wall.now += 61_000;
        await r.svc.tick(); // scans while the round is open
      }
      const during = await r.svc.handlers.observe(MARKET.toBase58());
      assert.equal(during["observation"], null, JSON.stringify(during));
      assert.equal(during["reason"], "incomplete", "pending: the primary is not closed");
      assert.ok(!("backup" in during), "no backup observation");
      assert.equal(
        r.logs.filter((l) => l.msg === "alert").length,
        0,
        "no mismatch or proposal alert",
      );
      r.gates[0]!.release();
      await r.svc.idle();
      r.wall.now += 61_000;
      await r.svc.tick();
      await r.svc.idle();
      const after = await r.svc.handlers.observe(MARKET.toBase58());
      assert.notEqual(after["observation"], null, JSON.stringify(after));
    });
  });

  describe("tick and shutdown plumbing", () => {
    it("idle() waits for a tick in flight even when a second tick() joined it", async () => {
      const r = rig(pick(415), { holdClock: true });
      const t1 = r.svc.tick();
      const t2 = r.svc.tick(); // returns the tick in flight
      await flush();
      r.svc.stop();
      let done = false;
      const idle = r.svc.idle().then(() => {
        done = true;
      });
      await flush();
      assert.equal(done, false, "idle waits while the held clock read is out");
      r.releaseClock();
      await idle;
      await Promise.all([t1, t2]);
      assert.equal(r.counts.clockReads >= 1, true);
    });
    it("a rejected tick does not make idle() reject (shutdown must still close the stores)", async () => {
      const boom = { on: true };
      const r = rig(pick(415), { boom });
      const t = r.svc.tick();
      await assert.rejects(t, /boom/);
      boom.on = false;
      await r.svc.idle(); // resolves
      boom.on = true;
      const t2 = r.svc.tick();
      t2.catch(() => undefined);
      await r.svc.idle(); // resolves although t2 rejects
    });
    it("stop() while a due slot of a lane is held: the next source of the lane does not run its slot", async () => {
      const r = rig(pick(415, 416));
      await r.svc.tick(); // first start of both
      await r.svc.idle();
      assert.equal(r.starts(SNOTEL).length, 2);
      r.hung.add(SNOTEL);
      r.wall.now = Date.UTC(2026, 12 - 1, 3, 21, 1); // the 21:00 slot is due for both
      await r.svc.tick();
      await flush();
      assert.equal(r.starts(SNOTEL).length, 3, "415's slot is in flight");
      r.svc.stop();
      r.gates[0]!.release();
      await r.svc.idle();
      assert.equal(r.starts(SNOTEL).length, 3, "416 did not start its slot after stop");
      assert.equal(r.c.archive.listFetches(416).length, 1);
    });
    it("stop() before the first round of a lane's next source: it never starts", async () => {
      const r = rig(pick(415, 416), { hang: [SNOTEL] });
      await r.svc.tick();
      await flush();
      r.svc.stop();
      r.gates[0]!.release();
      await r.svc.idle();
      assert.equal(r.starts(SNOTEL).length, 1);
      assert.equal(r.c.archive.listFetches(416).length, 0);
    });
  });

  describe("clock_ok", () => {
    it("good at the start and at record time: true", async () => {
      const r = rig(pick(415));
      await r.svc.tick();
      await r.svc.idle();
      assert.equal(r.c.archive.listFetches(415)[0]!.clock_ok, true);
    });
    it("good at the start, bad by record time (the clock jumped during the request): false", async () => {
      const holder: { skew?: { ms: number } } = {};
      const r = rig(pick(415), {
        onGet: () => {
          if (holder.skew) holder.skew.ms = 600_000; // the chain estimate runs 600 s ahead of the wall clock: beyond the 300 s limit
        },
      });
      holder.skew = r.skew;
      await r.svc.tick();
      await r.svc.idle();
      assert.equal(r.c.archive.listFetches(415)[0]!.clock_ok, false);
      assert.equal(r.c.archive.listFetches(415).length, 1, "the round is archived, but cannot pin");
    });
  });

  describe("shutdown", () => {
    it("stop() while the tick waits on the chain: nothing is sent or written, idle resolves at once", async () => {
      const r = rig(pick(412, 415, 417), { holdClock: true });
      const t = r.svc.tick(); // waits in readClock
      await flush();
      r.svc.stop();
      r.releaseClock();
      await t;
      await r.svc.idle();
      assert.equal(r.events.length, 0, "no fetcher.get call after stop");
      const slot = nwacLatestSlotToday(ALL.get(412)!, T0)!;
      assert.equal(r.c.archive.hasAttempt(412, slot), false, "no attempt row");
      assert.deepEqual(r.svc.pending(), []);
    });
    it("stop() while a later tick refreshes the clock: that tick starts no market scan", async () => {
      const r = rig(pick(415, 417));
      await r.svc.tick();
      await r.svc.idle();
      const scans = r.counts.scans;
      r.wall.now += 61_000; // a scan and a clock refresh are due
      r.holdNextClock();
      const t = r.svc.tick(); // waits in the clock refresh
      await flush();
      r.svc.stop();
      r.releaseClock();
      await t;
      await r.svc.idle();
      assert.equal(r.counts.scans, scans, "no scan after stop()");
    });
    it("pending() names the sources of a running lane", async () => {
      const r = rig(pick(415, 416, 417), { hang: [SNOTEL] });
      await r.svc.tick();
      await flush();
      assert.deepEqual(r.svc.pending(), [415, 416]);
      r.gates[0]!.release();
      await r.svc.idle();
      assert.deepEqual(r.svc.pending(), []);
    });
  });
});
