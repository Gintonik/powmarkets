// docs/oracle.md §20.19 through the checker: unlike nwac, slf-imis has no consent gate, no slots and no request cap —
// the checkers' normal hourly depth rounds (§20.14.2: hourly on the hour plus a + 120 min + k·15 min bursts), one
// request per round, exactly the §20.19 endpoint; anchors pin from those rounds; source_down / depth_stale as for
// SNOTEL. (The anchors of one round on the saved body: test/unit/checker/depth-slf-imis.test.ts.)
// The REAL checker service (createSignerService), fakes only at its edges (as service-nwac.test.ts): a fake SLF
//     API answering the endpoint with a 3-day body relative to the request time, a fake chain with one v4 market on
//     the auto source 570 (WFJ2, Europe/Zurich), a fake key holder.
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
import { installOfflineFetch } from "../../helpers/readers.ts";
import {
  MIN,
  HOUR,
  SLF_AUTO_ID,
  bodyAt,
  rawResponse,
  slfAutoEntry,
  slfDoc,
  slfUrl,
  utc,
} from "../../helpers/slf-imis.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";

installOfflineFetch();

const d = slfDoc([slfAutoEntry()]);
const paths = writeDepthSources(makeTmpDir("slf-service-src"), d, lockFor(d));
const SRC: SourceEntry = loadSources(paths.sources, paths.lock).get(SLF_AUTO_ID)!;

// ---------------------------------------------------------------- 2. the service, hourly rounds

const A0 = utc(2026, 12, 10, 7); // 08:00 CET
const A1 = utc(2026, 12, 11, 7);
const WE = utc(2026, 12, 12, 7);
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

/** HS at t: 48.212 cm (482 mm) until 2026-12-11 00:00Z, then 60.555 cm (605 mm). */
const hs = (t: number): string => (t < utc(2026, 12, 11, 0) ? "48.212" : "60.555");

function rig(o: { start: number; lagH?: number }) {
  const c = freshChecker("slf-svc");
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
        if (req.url !== slfUrl("WFJ2"))
          return Promise.resolve({
            ok: false as const,
            error: "host" as const,
            detail: "not the slf endpoint",
            url: req.url,
          });
        const at = wall.now + 2000;
        return Promise.resolve({
          ok: true as const,
          response: rawResponse(bodyAt("WFJ2", at, hs, (o.lagH ?? 0) * HOUR), req.url, at),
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

const START = utc(2026, 12, 10, 8, 30);
const END = utc(2026, 12, 11, 10, 30);

describe("§20.19 checker service: normal hourly depth rounds, one request each, the exact endpoint", () => {
  it("every request is exactly the §20.19 endpoint (no window, no slot in the URL)", async () => {
    const r = rig({ start: START });
    await r.runTo(END);
    assert.ok(r.calls.length > 0, "no request at all");
    for (const c of r.calls) assert.equal(c.url, slfUrl("WFJ2"), new Date(c.at).toISOString());
  });
  it("hourly: a request in every UTC hour from 09Z on 12-10 to 10Z on 12-11 (no 11:00/13:00 slots)", async () => {
    const r = rig({ start: START });
    await r.runTo(END);
    const hours = new Set(r.calls.map((c) => Math.floor(c.at / HOUR) * HOUR));
    for (let h = utc(2026, 12, 10, 9); h <= utc(2026, 12, 11, 10); h += HOUR)
      assert.ok(hours.has(h), `no request in ${new Date(h).toISOString()}`);
  });
  it("anchor bursts (a + 120 min + k·15 min) run, and no nwac-style cap: ≥ 3 requests within 60 min after A1 + 120 min", async () => {
    const r = rig({ start: START });
    await r.runTo(END);
    const burst = r.calls.filter((c) => c.at >= A1 + 120 * MIN && c.at < A1 + 180 * MIN);
    assert.ok(burst.length >= 3, burst.map((c) => new Date(c.at).toISOString()).join("\n"));
    assert.ok(
      r.calls.some((c) => c.at >= A1 + 135 * MIN && c.at < A1 + 136 * MIN),
      "no burst round at A1 + 135 min",
    );
  });
  it("the anchors pin: 2026-12-10T07:00Z → 482 mm (48.212 cm), 2026-12-11T07:00Z → 605 mm (60.555 cm)", async () => {
    const r = rig({ start: START });
    await r.runTo(END);
    assert.equal(r.c.pins.getAnchor(SLF_AUTO_ID, A0)?.mm, 482);
    assert.equal(r.c.pins.getAnchor(SLF_AUTO_ID, A1)?.mm, 605);
  });
});

describe("§20.19 depth_stale as for SNOTEL (hourly rounds, > 3 h)", () => {
  const subject = /^depth_stale:a:570:\d{4}-\d{2}-\d{2}$/;
  it("fresh rounds: no depth_stale", async () => {
    const r = rig({ start: START });
    await r.runTo(utc(2026, 12, 10, 14));
    assert.ok(!r.alerts().some((s) => s.startsWith("depth_stale:")), r.alerts().join("\n"));
  });
  it("newest reading 4 h older than the capture: depth_stale:a:570:<date>", async () => {
    const r = rig({ start: START, lagH: 4 });
    await r.runTo(utc(2026, 12, 10, 14));
    assert.ok(
      r.alerts().some((s) => subject.test(s)),
      r.alerts().join("\n"),
    );
  });
  it("newest reading 2 h older than the capture: no depth_stale", async () => {
    const r = rig({ start: START, lagH: 2 });
    await r.runTo(utc(2026, 12, 10, 14));
    assert.ok(!r.alerts().some((s) => s.startsWith("depth_stale:")), r.alerts().join("\n"));
  });
});
