// docs/oracle.md §20.18 "Request rate" through the REAL checker service (createSignerService), fakes only at its
// edges (as test/unit/signer/service-depth.test.ts): a fake NWAC web serving §20.18 bodies for the URL's window, a
// fake chain with one v4 market on the nwac auto source 560 (station 27, America/Los_Angeles), a fake key holder.
//  - the checker fetches only at 11:00 and 13:00 local, one request per round, the §20.18 URL of the slot;
//  - anchors pin from those rounds (08:00 PST = 16:00Z; the 11:00 round's 32 h window covers 14:00Z..18:00Z);
//  - depth_stale (§20.14.7, > 3 h) does not fire for the hours between nwac rounds (they are 2 h and 22 h apart
//    by design); a round whose newest valid reading is more than 3 h older than its capture still raises it;
//  - Restarts: no nwac request at the first tick between slots; only if the most recent slot of the CURRENT local
//    day has no archived round for the source, that one slot once (catch-up, URL of that slot). Never a round
//    for a time that is not one of the two slots.
// Written from the spec only.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { PublicKey } from "../../../src/admin/solana.ts";
import type { FetchRequest } from "../../../src/adapter.ts";
import { rulesInputFor } from "../../../src/rules-input.ts";
import { buildRulesText, rulesHash } from "../../../src/rules.ts";
import { createChainClock } from "../../../src/signer/chain.ts";
import { createSignerService } from "../../../src/signer/service.ts";
import { loadSources, type SourceEntry } from "../../../src/sources.ts";
import { makeMarket } from "../../helpers/admin.ts";
import { lockFor, writeDepthSources } from "../../helpers/depth.ts";
import { freshChecker } from "../../helpers/depth-auto.ts";
import {
  HOUR,
  MIN,
  NWAC_AUTO_ID,
  hourly,
  nwacAutoEntry,
  nwacBody,
  nwacDoc,
  nwacUrlAt,
  nwacUrlTo,
  parseNwacUrl,
  rawResponse,
  utc,
} from "../../helpers/nwac.ts";
import { installOfflineFetch } from "../../helpers/readers.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";

installOfflineFetch();

const d = nwacDoc([nwacAutoEntry()]);
const paths = writeDepthSources(makeTmpDir("nwac-service-src"), d, lockFor(d));
const SRC: SourceEntry = loadSources(paths.sources, paths.lock).get(NWAC_AUTO_ID)!;

const A0 = utc(2026, 12, 10, 16); // 08:00 PST
const A1 = utc(2026, 12, 11, 16);
const WE = utc(2026, 12, 12, 16);
const sec = (ms: number): bigint => BigInt(Math.floor(ms / 1000));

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

/** inches at hour t: 20 until 2026-12-11 06:00Z, then 24. */
const inches = (t: number): number => (t < utc(2026, 12, 11, 6) ? 20 : 24);

function rig(o: {
  start: number;
  lagH?: number;
  checker?: ReturnType<typeof freshChecker>;
  /** rounds (by their URL's `to`) answered with a network failure */
  failTo?: number[];
  /** rounds (by their URL's `to`) answered with HTTP 503 or a parser_drift body (unit cm) */
  badTo?: Map<number, "503" | "drift">;
}) {
  const c = o.checker ?? freshChecker("nwac-svc");
  const wall = { now: o.start };
  const calls: { url: string; at: number }[] = [];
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
    sources: new Map([[SRC.id, SRC]]),
    archive: c.archive,
    pins: c.pins,
    chain: {
      readClock: () => Promise.resolve(BigInt(Math.floor(wall.now / 1000))),
      readConfig: () => Promise.reject(new Error("not used")),
      readMarket: () => Promise.resolve(null),
      scanMarkets: () => Promise.resolve([{ address, account: v4Account(SRC, A0, WE) }]),
    },
    clock,
    keyd: {
      hello: () => Promise.resolve({ pubkey_hex: "00", state: "ok", reason: null }),
      sign: () => Promise.resolve({ refused: "test" }),
    },
    fetcher: {
      get: (req: FetchRequest) => {
        calls.push({ url: req.url, at: wall.now });
        const u = parseNwacUrl(req.url);
        if (u === null)
          return Promise.resolve({
            ok: false as const,
            error: "host" as const,
            detail: "not nwac",
            url: req.url,
          });
        // the station publishes up to `to` (fresh) or stopped `lagH` hours before it (stale)
        if ((o.failTo ?? []).includes(u.to))
          return Promise.resolve({
            ok: false as const,
            error: "network" as const,
            detail: "fake reset",
            url: req.url,
          });
        const bad = o.badTo?.get(u.to);
        if (bad === "503")
          return Promise.resolve({
            ok: true as const,
            response: rawResponse(
              "<html>503 Service Unavailable</html>",
              req.url,
              wall.now + 2000,
              503,
            ),
          });
        if (bad === "drift")
          return Promise.resolve({
            ok: true as const,
            response: rawResponse(
              nwacBody({ id: u.id, series: { unit: "cm" }, points: hourly(u.from, u.to, inches) }),
              req.url,
              wall.now + 2000,
            ),
          });
        const last = u.to - (o.lagH ?? 0) * HOUR;
        const body = nwacBody({ id: u.id, points: hourly(u.from, last, inches) });
        return Promise.resolve({
          ok: true as const,
          response: rawResponse(body, req.url, wall.now + 2000),
        });
      },
    },
    ownPubkey: new PublicKey(new Uint8Array(32).fill(3)),
    wallNow: () => wall.now,
    log: (msg, fields) => logs.push({ msg, ...(fields === undefined ? {} : { fields }) }),
  });
  const alerts = () =>
    logs
      .filter((l) => l.msg === "alert")
      .map((l) => (typeof l.fields?.["subject"] === "string" ? l.fields["subject"] : ""));
  const runTo = async (to: number) => {
    for (; wall.now <= to; wall.now += MIN) await svc.tick().then(() => svc.idle());
    wall.now = to;
  };
  return { c, calls, alerts, runTo };
}

const START = utc(2026, 12, 10, 18, 30);
const END = utc(2026, 12, 11, 22, 30);

describe("§20.18 checker service: nwac rounds only at 11:00 and 13:00 local", () => {
  it("2026-12-10 18:30Z … 12-11 22:30Z: requests only in 19Z and 21Z, each the §20.18 URL of its slot", async () => {
    const r = rig({ start: START });
    await r.runTo(END);
    assert.ok(r.calls.length > 0, "no request at all");
    const hours = [...new Set(r.calls.map((c) => Math.floor(c.at / HOUR) * HOUR))].sort(
      (a, b) => a - b,
    );
    assert.deepEqual(
      hours.map((h) => new Date(h).toISOString()),
      [
        utc(2026, 12, 10, 19),
        utc(2026, 12, 10, 21),
        utc(2026, 12, 11, 19),
        utc(2026, 12, 11, 21),
      ].map((h) => new Date(h).toISOString()),
    );
    for (const c of r.calls) assert.equal(c.url, nwacUrlAt(27, c.at), new Date(c.at).toISOString());
  });
  it("one request per round: four rounds, four requests (no hourly or burst fetches)", async () => {
    const r = rig({ start: START });
    await r.runTo(END);
    assert.equal(
      r.calls.length,
      4,
      r.calls.map((c) => `${new Date(c.at).toISOString()} ${c.url}`).join("\n"),
    );
  });
  it("the anchors pin from those rounds: 2026-12-10T16:00Z → 508 mm (20 in), 2026-12-11T16:00Z → 609 mm (24 in = 609.6, rounded down)", async () => {
    const r = rig({ start: START });
    await r.runTo(END);
    assert.equal(r.c.pins.getAnchor(NWAC_AUTO_ID, A0)?.mm, 508);
    assert.equal(r.c.pins.getAnchor(NWAC_AUTO_ID, A1)?.mm, 609);
  });
});

describe("§20.18 depth_stale for nwac rounds", () => {
  const subject = /^depth_stale:a:560:\d{4}-\d{2}-\d{2}$/;
  it("fresh rounds hours apart (2 h, then 22 h): no depth_stale", async () => {
    const r = rig({ start: START });
    await r.runTo(END);
    assert.ok(!r.alerts().some((s) => s.startsWith("depth_stale:")), r.alerts().join("\n"));
  });
  it("a round whose newest valid reading is 4 h older than its capture raises depth_stale:a:560:<date>", async () => {
    const r = rig({ start: START, lagH: 4 });
    await r.runTo(END);
    assert.ok(
      r.alerts().some((s) => subject.test(s)),
      r.alerts().join("\n"),
    );
  });
  it("a round whose newest valid reading is 2 h older than its capture does not", async () => {
    const r = rig({ start: START, lagH: 2 });
    await r.runTo(END);
    assert.ok(!r.alerts().some((s) => s.startsWith("depth_stale:")), r.alerts().join("\n"));
  });
});

describe("§20.18 Restarts: catch-up of the most recent slot of the current local day, once", () => {
  /** An archived round (one fetch row) of source 560 for `slot`, as a checker that fetched it would have. */
  function archived(slot: number) {
    const c = freshChecker("nwac-svc-archived");
    const url = nwacUrlAt(27, slot);
    const u = parseNwacUrl(url)!;
    const body = nwacBody({ id: 27, points: hourly(u.from, u.to, inches) });
    c.archive.recordFetch({
      source_id: NWAC_AUTO_ID,
      response: rawResponse(body, url, slot + 2000),
      slot_ms: slot,
      clock_ok: true,
    });
    return c;
  }
  const show = (calls: { url: string; at: number }[]) =>
    calls.map((c) => `${new Date(c.at).toISOString()} ${c.url}`).join("\n");

  it("started 14:00 PST (22:00Z), no round for today's 13:00: one request for 13:00 (to 21:00Z), then nothing until 11:00 next day", async () => {
    const r = rig({ start: utc(2026, 12, 10, 22) });
    await r.runTo(utc(2026, 12, 11, 19, 30));
    assert.equal(r.calls.length, 2, show(r.calls));
    assert.equal(r.calls[0]!.url, nwacUrlTo(27, utc(2026, 12, 10, 21)), show(r.calls));
    assert.ok(r.calls[0]!.at < utc(2026, 12, 11, 19), show(r.calls));
    assert.equal(r.calls[1]!.at, utc(2026, 12, 11, 19), show(r.calls));
    assert.equal(r.calls[1]!.url, nwacUrlAt(27, utc(2026, 12, 11, 19)));
  });
  it("started 14:00 PST with today's 13:00 round archived: no request until 11:00 next day", async () => {
    const r = rig({ start: utc(2026, 12, 10, 22), checker: archived(utc(2026, 12, 10, 21)) });
    await r.runTo(utc(2026, 12, 11, 19, 30));
    assert.equal(r.calls.length, 1, show(r.calls));
    assert.equal(r.calls[0]!.at, utc(2026, 12, 11, 19), show(r.calls));
  });
  it("started 12:00 PST (20:00Z), no round for today's 11:00: one catch-up for 11:00 (to 19:00Z), then the 13:00 slot", async () => {
    const r = rig({ start: utc(2026, 12, 10, 20) });
    await r.runTo(utc(2026, 12, 10, 21, 30));
    assert.equal(r.calls.length, 2, show(r.calls));
    assert.equal(r.calls[0]!.url, nwacUrlTo(27, utc(2026, 12, 10, 19)), show(r.calls));
    assert.ok(r.calls[0]!.at < utc(2026, 12, 10, 21), show(r.calls));
    assert.equal(r.calls[1]!.at, utc(2026, 12, 10, 21), show(r.calls));
    assert.equal(r.calls[1]!.url, nwacUrlAt(27, utc(2026, 12, 10, 21)));
  });
  it("started 12:00 PST with today's 11:00 round archived: no request until 13:00", async () => {
    const r = rig({ start: utc(2026, 12, 10, 20), checker: archived(utc(2026, 12, 10, 19)) });
    await r.runTo(utc(2026, 12, 10, 21, 30));
    assert.equal(r.calls.length, 1, show(r.calls));
    assert.equal(r.calls[0]!.at, utc(2026, 12, 10, 21), show(r.calls));
  });
  it("started 10:30 PST (no slot yet today): no request at the first tick; the first is at 11:00 (19:00Z)", async () => {
    const r = rig({ start: utc(2026, 12, 10, 18, 30) });
    await r.runTo(utc(2026, 12, 10, 19, 30));
    assert.equal(r.calls.length, 1, show(r.calls));
    assert.equal(r.calls[0]!.at, utc(2026, 12, 10, 19), show(r.calls));
  });
  it("started 00:30 PST (yesterday's 13:00 not archived): no catch-up for yesterday; the first request is at 11:00", async () => {
    const r = rig({ start: utc(2026, 12, 11, 8, 30) });
    await r.runTo(utc(2026, 12, 11, 19, 30));
    assert.equal(r.calls.length, 1, show(r.calls));
    assert.equal(r.calls[0]!.at, utc(2026, 12, 11, 19), show(r.calls));
  });
  it("every request in these runs is for one of the two slots (its URL's to is 11:00 or 13:00 local)", async () => {
    const r = rig({ start: utc(2026, 12, 10, 22) });
    await r.runTo(utc(2026, 12, 12, 0));
    for (const c of r.calls) {
      const h = new Date(parseNwacUrl(c.url)!.to).getUTCHours();
      assert.ok(h === 19 || h === 21, show(r.calls));
    }
  });
});

describe("§20.18 source_down for nwac: only after 2 consecutive failed slot rounds", () => {
  const down = (a: string[]) => a.filter((s) => s.startsWith("source_down"));
  it("one failed round at 11:00 after the ~22 h gap raises nothing", async () => {
    const r = rig({ start: START, failTo: [utc(2026, 12, 11, 19)] });
    await r.runTo(utc(2026, 12, 11, 20, 59));
    assert.deepEqual(down(r.alerts()), [], r.alerts().join("\n"));
  });
  it("11:00 and 13:00 both failed: source_down is raised", async () => {
    const r = rig({ start: START, failTo: [utc(2026, 12, 11, 19), utc(2026, 12, 11, 21)] });
    await r.runTo(utc(2026, 12, 11, 22));
    assert.ok(down(r.alerts()).length >= 1, r.alerts().join("\n"));
  });
  it("failed 13:00 then good 11:00 next day, failed 13:00: never two in a row, nothing raised", async () => {
    const r = rig({ start: START, failTo: [utc(2026, 12, 10, 21), utc(2026, 12, 11, 21)] });
    await r.runTo(utc(2026, 12, 11, 22));
    assert.deepEqual(down(r.alerts()), [], r.alerts().join("\n"));
  });
});

describe("§20.18 depth_stale for nwac compares the newest reading with the round's `to`, not the capture", () => {
  // Started 17:00 PST on 2026-12-10 (01:00Z on 12-11): one catch-up for the 13:00 slot (to = 21:00Z), captured ~4 h later.
  const at17 = utc(2026, 12, 11, 1);
  it("catch-up at 17:00 for the 13:00 slot, newest reading 12:00 local (1 h before to): no depth_stale", async () => {
    const r = rig({ start: at17, lagH: 1 });
    await r.runTo(at17 + 5 * MIN);
    assert.equal(r.calls.length, 1, r.calls.map((c) => c.url).join("\n"));
    assert.equal(parseNwacUrl(r.calls[0]!.url)?.to, utc(2026, 12, 10, 21));
    assert.ok(!r.alerts().some((s) => s.startsWith("depth_stale:")), r.alerts().join("\n"));
  });
  it("the same catch-up with the newest reading 4 h before to: depth_stale:a:560:<date>", async () => {
    const r = rig({ start: at17, lagH: 4 });
    await r.runTo(at17 + 5 * MIN);
    assert.ok(
      r.alerts().some((s) => /^depth_stale:a:560:\d{4}-\d{2}-\d{2}$/.test(s)),
      r.alerts().join("\n"),
    );
  });
});

describe("§20.18 source_down for nwac counts PARSE failures as failed slot rounds (re-check regression)", () => {
  const down = (a: string[]) => a.filter((s) => s.startsWith("source_down"));
  const D11 = utc(2026, 12, 11, 19);
  const D13 = utc(2026, 12, 11, 21);
  it("HTTP 503 at 11:00 and 13:00: source_down is raised", async () => {
    const r = rig({
      start: START,
      badTo: new Map([
        [D11, "503"],
        [D13, "503"],
      ]),
    });
    await r.runTo(utc(2026, 12, 11, 22));
    assert.ok(down(r.alerts()).length >= 1, r.alerts().join("\n"));
  });
  it("a parser_drift body (unit cm) at 11:00 and 13:00: source_down is raised", async () => {
    const r = rig({
      start: START,
      badTo: new Map([
        [D11, "drift"],
        [D13, "drift"],
      ]),
    });
    await r.runTo(utc(2026, 12, 11, 22));
    assert.ok(down(r.alerts()).length >= 1, r.alerts().join("\n"));
  });
  it("a transport failure at 11:00 and a parse failure at 13:00: source_down is raised", async () => {
    const r = rig({ start: START, failTo: [D11], badTo: new Map([[D13, "drift"]]) });
    await r.runTo(utc(2026, 12, 11, 22));
    assert.ok(down(r.alerts()).length >= 1, r.alerts().join("\n"));
  });
  it("a 503 at 11:00 only (13:00 good): nothing raised", async () => {
    const r = rig({ start: START, badTo: new Map([[D11, "503"]]) });
    await r.runTo(utc(2026, 12, 11, 22));
    assert.deepEqual(down(r.alerts()), [], r.alerts().join("\n"));
  });
  it("parse failure, good, parse failure (13:00, 11:00, 13:00): never two in a row, nothing raised", async () => {
    const r = rig({
      start: START,
      badTo: new Map([
        [utc(2026, 12, 10, 21), "drift"],
        [D13, "drift"],
      ]),
    });
    await r.runTo(utc(2026, 12, 11, 22));
    assert.deepEqual(down(r.alerts()), [], r.alerts().join("\n"));
  });
});
