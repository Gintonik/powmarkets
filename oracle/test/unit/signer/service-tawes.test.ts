// docs/oracle.md §20.20 "Rate" and "the checker on a geosphere-tawes entry", through the REAL checker service
// (createSignerService), fakes only at its edges (as service-nwac.test.ts): a fake GeoSphere API serving the REAL
// rows of the saved 8989044 body inside each URL's window (published up to the request time), a fake chain with one
// v4 market on the auto source 570 (Europe/Vienna, days end 08:00 = 07:00Z), a fake key holder.
//  - normal hourly depth rounds (like nrcs-snotel; §20.14.2): every request is the §20.20 URL of its slot, one
//    request per round, at least one round in every hour;
//  - the anchors pin from the real data: 2026-12-03 07:00Z -> 210 mm, 2026-12-04 07:00Z -> 200 mm (§20.3);
//  - HTTP 429 is a failed round (`http`): no pin and no parser_drift from it, retried at the NEXT round, and never a
//    reason to send faster: the request times with a 429 are exactly those without it.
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
import { makeTmpDir } from "../../helpers/tmp.ts";
import {
  HOUR,
  MIN,
  TAWES_AUTO_ID,
  bodyForUrl,
  parseTawesUrl,
  rawResponse,
  tawesAutoEntry,
  tawesDoc,
  tawesUrlAt,
  utc,
} from "../../helpers/tawes.ts";

installOfflineFetch();

const d = tawesDoc([tawesAutoEntry()]);
const paths = writeDepthSources(makeTmpDir("tawes-service-src"), d, lockFor(d));
const SRC: SourceEntry = loadSources(paths.sources, paths.lock).get(TAWES_AUTO_ID)!;

const A0 = utc(2026, 12, 3, 7); // 08:00 Europe/Vienna
const A1 = utc(2026, 12, 4, 7);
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

function rig(o: {
  start: number;
  status?: (to: number, at: number) => number;
  c?: ReturnType<typeof freshChecker>;
  fail?: boolean;
}) {
  const c = o.c ?? freshChecker("tawes-svc");
  const wall = { now: o.start };
  const calls: { url: string; at: number; status: number }[] = [];
  const logs: { msg: string; fields?: Record<string, unknown> }[] = [];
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
      scanMarkets: () =>
        Promise.resolve([
          { address: new PublicKey(new Uint8Array(32).fill(5)), account: v4Account(SRC, A0, A1) },
        ]),
    },
    clock,
    keyd: {
      hello: () => Promise.resolve({ pubkey_hex: "00", state: "ok", reason: null }),
      sign: () => Promise.resolve({ refused: "test" }),
    },
    fetcher: {
      get: (req: FetchRequest) => {
        const u = parseTawesUrl(req.url);
        const status = u === null ? 0 : (o.status?.(u.to, wall.now) ?? 200);
        calls.push({ url: req.url, at: wall.now, status });
        if (o.fail === true)
          return Promise.resolve({
            ok: false as const,
            error: "network" as const,
            detail: "down",
            url: req.url,
          });
        if (u === null)
          return Promise.resolve({
            ok: false as const,
            error: "host" as const,
            detail: "not tawes",
            url: req.url,
          });
        if (status !== 200)
          return Promise.resolve({
            ok: true as const,
            response: rawResponse(
              '{"message":"Too Many Requests"}',
              req.url,
              wall.now + 2000,
              status,
              "application/json",
            ),
          });
        return Promise.resolve({
          ok: true as const,
          response: rawResponse(bodyForUrl(req.url, wall.now), req.url, wall.now + 2000),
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
  return { c, calls, alerts, runTo, logs };
}

// Inside the saved rows (2026-12-02T07:00 .. 2026-12-04T11:00Z).
const START = utc(2026, 12, 3, 8, 30);
const END = utc(2026, 12, 4, 10, 59);
const show = (calls: { url: string; at: number; status: number }[]) =>
  calls.map((c) => `${new Date(c.at).toISOString()} ${String(c.status)} ${c.url}`).join("\n");

describe("§20.20 checker service on a geosphere-tawes auto entry", () => {
  it("every request is the §20.20 URL of its slot (TO = slot floored to the hour, FROM = TO - 32 h)", async () => {
    const r = rig({ start: START });
    await r.runTo(END);
    assert.ok(r.calls.length > 0, "no request at all");
    for (const c of r.calls) assert.equal(c.url, tawesUrlAt("8989044", c.at), show(r.calls));
  });
  it("normal hourly rounds: at least one request in every hour 09Z (12-03) .. 10Z (12-04)", async () => {
    const r = rig({ start: START });
    await r.runTo(END);
    const hours = new Set(r.calls.map((c) => Math.floor(c.at / HOUR) * HOUR));
    for (let h = utc(2026, 12, 3, 9); h <= utc(2026, 12, 4, 10); h += HOUR)
      assert.ok(hours.has(h), `no request in ${new Date(h).toISOString()}\n${show(r.calls)}`);
  });
  it("one request per round: never two requests at the same instant", async () => {
    const r = rig({ start: START });
    await r.runTo(END);
    const at = r.calls.map((c) => c.at);
    assert.equal(new Set(at).size, at.length, show(r.calls));
  });
  it("anchors pin from the real rows: 2026-12-03T07:00Z -> 210 mm, 2026-12-04T07:00Z -> 200 mm", async () => {
    const r = rig({ start: START });
    await r.runTo(END);
    assert.equal(r.c.pins.getAnchor(TAWES_AUTO_ID, A0)?.mm, 210);
    assert.equal(r.c.pins.getAnchor(TAWES_AUTO_ID, A1)?.mm, 200);
  });
  it("fresh real rounds raise no parser_drift and no depth_stale", async () => {
    const r = rig({ start: START });
    await r.runTo(END);
    assert.ok(
      !r.alerts().some((s) => s.startsWith("parser_drift:") || s.startsWith("depth_stale:")),
      r.alerts().join("\n"),
    );
  });
});

describe("§20.20 HTTP 429 is a failed round (http), retried at the next round, never a reason to send faster", () => {
  // Every round whose URL ends at 09:00Z on 2026-12-03 (the first that reaches A0 + 120 min) answers 429.
  const BAD_TO = utc(2026, 12, 3, 9);
  const until = utc(2026, 12, 3, 12);
  it("the request times are exactly those of the same run without the 429", async () => {
    const good = rig({ start: START });
    await good.runTo(until);
    const bad = rig({ start: START, status: (to) => (to === BAD_TO ? 429 : 200) });
    await bad.runTo(until);
    assert.ok(
      bad.calls.some((c) => c.status === 429),
      "the 429 was never served",
    );
    assert.deepEqual(
      bad.calls.map((c) => c.at),
      good.calls.map((c) => c.at),
      `with 429:\n${show(bad.calls)}\nwithout:\n${show(good.calls)}`,
    );
  });
  it("no pin from the 429 round; the anchor pins at the next round (10:00Z hour) with the same 210 mm", async () => {
    const r = rig({ start: START, status: (to) => (to === BAD_TO ? 429 : 200) });
    await r.runTo(utc(2026, 12, 3, 9, 59));
    assert.equal(r.c.pins.getAnchor(TAWES_AUTO_ID, A0) ?? null, null, "pinned from a 429 round");
    await r.runTo(until);
    const p = r.c.pins.getAnchor(TAWES_AUTO_ID, A0);
    assert.ok(p, "not pinned after the 429 hour");
    assert.equal(p.mm, 210);
    assert.ok(
      p.slot_ms >= utc(2026, 12, 3, 10),
      `pinned at slot ${new Date(p.slot_ms).toISOString()}`,
    );
  });
  it("a 429 is not parser drift: no parser_drift alert", async () => {
    const r = rig({ start: START, status: (to) => (to === BAD_TO ? 429 : 200) });
    await r.runTo(until);
    assert.ok(!r.alerts().some((s) => s.startsWith("parser_drift:")), r.alerts().join("\n"));
  });
});

describe("§20.20 schedule: rounds at HH:12 UTC, one request an hour, restart catch-up of the current slot only", () => {
  it("every scheduled round lands at HH:12:00 UTC; only the first (catch-up at start) is off-slot", async () => {
    const r = rig({ start: START });
    await r.runTo(END);
    assert.equal(r.calls[0]!.at, START, "the first request is the start-up catch-up");
    for (const c of r.calls.slice(1))
      assert.equal(c.at % HOUR, 12 * MIN, `not at :12 ${new Date(c.at).toISOString()}`);
  });
  it("exactly one request in each hour 08Z (12-03) .. 10Z (12-04), no burst around the anchors", async () => {
    const r = rig({ start: START });
    await r.runTo(END);
    const per = new Map<number, number>();
    for (const c of r.calls) {
      const h = Math.floor(c.at / HOUR) * HOUR;
      per.set(h, (per.get(h) ?? 0) + 1);
    }
    for (let h = utc(2026, 12, 3, 8); h <= utc(2026, 12, 4, 10); h += HOUR)
      assert.equal(per.get(h), 1, `${new Date(h).toISOString()}\n${show(r.calls)}`);
    assert.equal(r.calls.length, per.size, "no request outside those hours");
  });
  it("a restart in the same hour repeats nothing; one hours later records a gap and runs no missed slot late", async () => {
    const first = rig({ start: START });
    await first.runTo(utc(2026, 12, 3, 8, 45));
    assert.equal(first.calls.length, 1);
    const same = rig({ start: utc(2026, 12, 3, 8, 50), c: first.c });
    await same.runTo(utc(2026, 12, 3, 8, 50));
    assert.equal(same.calls.length, 0, show(same.calls));
    const later = rig({ start: utc(2026, 12, 4, 6, 30), c: first.c });
    await later.runTo(utc(2026, 12, 4, 6, 30));
    assert.equal(later.calls.length, 0, show(later.calls));
    assert.ok(
      later.alerts().some((s) => s.startsWith("archive_gap:")),
      later.alerts().join(", "),
    );
  });
  it("a first start (empty archive) runs only the current hour's slot, once", async () => {
    const r = rig({ start: utc(2026, 12, 4, 6, 30) });
    await r.runTo(utc(2026, 12, 4, 6, 59));
    assert.equal(r.calls.length, 1, show(r.calls));
    assert.equal(r.calls[0]!.url, tawesUrlAt("8989044", utc(2026, 12, 4, 6, 12)));
    assert.equal(r.calls[0]!.at, utc(2026, 12, 4, 6, 30));
  });
  it("a failed attempt leaves only an attempts row: a restart does not repeat that slot", async () => {
    const first = rig({ start: START, fail: true });
    await first.runTo(START);
    assert.ok(first.calls.length >= 1);
    assert.ok(first.c.archive.hasAttempt(TAWES_AUTO_ID, utc(2026, 12, 3, 8, 12)), "attempt row");
    const again = rig({ start: utc(2026, 12, 3, 8, 40), c: first.c });
    await again.runTo(utc(2026, 12, 3, 8, 40));
    assert.equal(again.calls.length, 0, show(again.calls));
  });
});
