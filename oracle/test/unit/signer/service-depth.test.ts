// docs/oracle.md §20.14.2, §20.14.3 (R13), §20.14.7 (depth_stale, R12) and §20.14.11 (health depth_anchors) through
// the REAL checker service (createSignerService) with fakes only at its edges: a fake web (the fake station of
// helpers/depth-auto.ts), a fake chain (clock + one v4 market on source 511), a fake key holder. Real archive and
// pins.sqlite in temp dirs. The wall clock is driven by the test; nothing touches the network.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PublicKey } from "../../../src/admin/solana.ts";
import { createSignerService } from "../../../src/signer/service.ts";
import { createChainClock } from "../../../src/signer/chain.ts";
import { rulesInputFor } from "../../../src/rules-input.ts";
import { buildRulesText, rulesHash } from "../../../src/rules.ts";
import type { SourceEntry } from "../../../src/sources.ts";
import type { FetchRequest } from "../../../src/adapter.ts";
import { makeMarket } from "../../helpers/admin.ts";
import {
  AUTO_JMA,
  AUTO_SNOTEL,
  DAY,
  HOUR,
  MIN,
  burst,
  entry,
  freshChecker,
  respond,
  roundUrls,
  sec,
  steps,
  utc,
  type Truth,
} from "../../helpers/depth-auto.ts";
import { installOfflineFetch } from "../../helpers/readers.ts";

installOfflineFetch();
const A0 = utc(2026, 12, 9, 23);
const A1 = A0 + DAY;
const WE = A0 + 2 * DAY;
const SRC = (): SourceEntry => entry(AUTO_JMA);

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

function rig(o: {
  truth: Truth;
  withMarket?: boolean;
  start: number;
  checker?: ReturnType<typeof freshChecker>;
  srcId?: number;
  win?: [number, number];
}) {
  const c = o.checker ?? freshChecker("svc-depth");
  const wall = { now: o.start };
  const calls: { url: string; at: number }[] = [];
  const logs: { msg: string; fields?: Record<string, unknown> }[] = [];
  const src = o.srcId === undefined ? SRC() : entry(o.srcId);
  const [winS, winE] = o.win ?? [A0, WE];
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
    sources: new Map([[src.id, src]]),
    archive: c.archive,
    pins: c.pins,
    chain: {
      readClock: () => Promise.resolve(BigInt(Math.floor(wall.now / 1000))),
      readConfig: () => Promise.reject(new Error("not used")),
      readMarket: () => Promise.resolve(null),
      scanMarkets: () =>
        Promise.resolve(
          o.withMarket === false ? [] : [{ address, account: v4Account(src, winS, winE) }],
        ),
    },
    clock,
    keyd: {
      hello: () => Promise.resolve({ pubkey_hex: "00", state: "ok", reason: null }),
      sign: () => Promise.resolve({ refused: "test" }),
    },
    fetcher: {
      get: (req: FetchRequest) => {
        calls.push({ url: req.url, at: wall.now });
        return Promise.resolve({
          ok: true as const,
          response: respond(src, o.truth, req.url, wall.now),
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
  /** Tick every minute from now to `to`. */
  const runTo = async (to: number) => {
    for (; wall.now <= to; wall.now += MIN) await svc.tick().then(() => svc.idle());
    wall.now = to;
  };
  return { c, wall, calls, logs, alerts, svc, runTo, src };
}

const truth: Truth = steps([
  [0, 50],
  [A1 - 3 * HOUR, 80],
]);

describe("§20.14.2 the service fetches by slot: requests derive from the slot", () => {
  it("every archived round's URLs are the engine's URLs for its slot_ms; bursts after a scan found the market", async () => {
    const r = rig({ truth, start: A1 - 30 * MIN });
    await r.runTo(A1 + 5 * HOUR);
    const rows = r.c.archive.listFetches(AUTO_JMA);
    assert.ok(rows.length > 0);
    const bySlot = new Map<number, string[]>();
    for (const x of rows) {
      const s = x.slot_ms ?? -1;
      bySlot.set(s, [...(bySlot.get(s) ?? []), x.url]);
    }
    for (const [slot, urls] of bySlot)
      assert.deepEqual(urls, roundUrls(r.src, slot), new Date(slot).toISOString());
    const slots = new Set(bySlot.keys());
    for (let k = 0; k <= 8; k++) assert.ok(slots.has(burst(A1, k)), `burst k=${k}`);
    assert.equal(r.c.pins.getAnchor(AUTO_JMA, A1)?.mm, 800);
  });
});

describe("§20.14.3 R13: crash restart re-ingests archived rounds before the first slot", () => {
  it("a round archived (rows + parse) but never ingested is pinned at start, before the first slot", async () => {
    const c = freshChecker("svc-depth-crash");
    const src = SRC();
    const urls = roundUrls(src, burst(A0));
    const res = urls.map((u, i) => respond(src, truth, u, burst(A0) + 5000 + i * 1000));
    const ids = res.map((x) =>
      c.archive.recordFetch({ source_id: src.id, response: x, slot_ms: burst(A0), clock_ok: true }),
    );
    assert.ok(ids.length === 3);
    assert.equal(c.pins.getAnchor(AUTO_JMA, A0), undefined);
    // re-ingested at start, before the first slot is run (after the first market scan, so alerts know coverage)
    const r = rig({ truth, start: burst(A0) + HOUR, checker: c });
    await r.svc.tick().then(() => r.svc.idle());
    assert.equal(
      c.pins.getAnchor(AUTO_JMA, A0)?.fetch_id,
      ids[0],
      "pinned from the crashed round, not a new fetch",
    );
    assert.equal(
      c.pins.getAnchor(AUTO_JMA, A0)?.mm,
      500,
      "re-ingested at start (parse rebuilt from the bodies)",
    );
  });
});

describe("§20.14.7 depth_stale (R12): newest valid reading > 3 h older than the capture", () => {
  const stale: Truth = (t) => (t > A1 - 4 * HOUR ? null : truth(t));
  const subject = /^depth_stale:a:511:\d{4}-\d{2}-\d{2}$/;
  it("alerted while a market's window covers the instant", async () => {
    const r = rig({ truth: stale, start: A1 - 10 * MIN });
    await r.runTo(A1 + 3 * HOUR);
    assert.ok(
      r.alerts().some((s) => subject.test(s)),
      r.alerts().join("\n"),
    );
  });
  it("not alerted when the newest reading is within 3 h", async () => {
    const r = rig({ truth, start: A1 - 10 * MIN });
    await r.runTo(A1 + 3 * HOUR);
    assert.ok(!r.alerts().some((s) => s.startsWith("depth_stale:")), r.alerts().join("\n"));
  });
  it("not alerted without a covering market", async () => {
    const r = rig({ truth: stale, start: A1 - 10 * MIN, withMarket: false });
    await r.runTo(A1 + 3 * HOUR);
    assert.ok(!r.alerts().some((s) => s.startsWith("depth_stale:")), r.alerts().join("\n"));
  });
});

describe("§20.14.11 health.json depth_anchors: last 7 pinned anchors per auto DEPTH_GAIN source", () => {
  it("{ '511': [{anchor_utc, mm}] } after the anchors are pinned", async () => {
    const r = rig({ truth, start: A1 - 10 * MIN });
    await r.runTo(A1 + 3 * HOUR);
    const h = JSON.parse(readFileSync(join(r.c.stateDir, "health.json"), "utf8")) as Record<
      string,
      unknown
    >;
    const da = h["depth_anchors"] as
      Record<string, { anchor_utc: string; mm: number }[]> | undefined;
    assert.ok(da, `health.json has no depth_anchors: ${JSON.stringify(h)}`);
    const list = da[String(AUTO_JMA)]!;
    assert.ok(list.length >= 1 && list.length <= 7);
    const last = list[list.length - 1]!;
    assert.equal(Date.parse(last.anchor_utc), A1);
    assert.equal(last.mm, 800);
    for (const k of Object.keys(last)) assert.ok(["anchor_utc", "mm"].includes(k), k);
  });
});

// Review 2026-12-03: alerts raised while re-ingesting crashed rounds at start must not be lost because the market list
// (the coverage) is not known yet: after a restart, depth_drop / depth_flat from re-ingested rounds still reach the
// outbox while a market covers the instant.
describe("§20.14.3 R13 + §20.14.7: re-ingest after a restart raises the depth alerts (coverage known)", () => {
  function crash(
    c: ReturnType<typeof freshChecker>,
    src: SourceEntry,
    slot: number,
    t: Truth,
  ): void {
    const urls = roundUrls(src, slot);
    const res = urls.map((u, i) => respond(src, t, u, slot + 5000 + i * 1000));
    const ids = res.map((x) =>
      c.archive.recordFetch({ source_id: src.id, response: x, slot_ms: slot, clock_ok: true }),
    );
    assert.ok(ids.length > 0);
  }
  it("depth_drop (JMA, 500 → 180 mm) from two crashed rounds", async () => {
    const c = freshChecker("svc-reingest-drop");
    const t: Truth = steps([
      [0, 50],
      [A1 - 3 * HOUR, 18],
    ]);
    crash(c, SRC(), burst(A0), t);
    crash(c, SRC(), burst(A1), t);
    const r = rig({ truth: t, start: burst(A1) + 30 * MIN, checker: c });
    await r.runTo(burst(A1) + 40 * MIN);
    assert.equal(c.pins.getAnchor(AUTO_JMA, A1)?.mm, 180);
    const want = `depth_drop:a:${AUTO_JMA}:${new Date(A1).toISOString().slice(0, 16)}Z`;
    assert.ok(r.alerts().includes(want), `${want} not in ${r.alerts().join(" | ")}`);
  });
  it("depth_flat (SNOTEL, 24 h of equal readings) from one crashed round", async () => {
    const c = freshChecker("svc-reingest-flat");
    const S = utc(2026, 12, 10, 17);
    const t: Truth = () => 30;
    crash(c, entry(AUTO_SNOTEL), burst(S), t);
    const r = rig({
      truth: t,
      start: burst(S) + 30 * MIN,
      checker: c,
      srcId: AUTO_SNOTEL,
      win: [S - DAY, S + DAY],
    });
    await r.runTo(burst(S) + 40 * MIN);
    assert.equal(c.pins.getAnchor(AUTO_SNOTEL, S)?.mm, 762);
    const want = `depth_flat:a:${AUTO_SNOTEL}:${new Date(S).toISOString().slice(0, 16)}Z`;
    assert.ok(r.alerts().includes(want), `${want} not in ${r.alerts().join(" | ")}`);
  });
});
