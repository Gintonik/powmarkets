// docs/oracle.md §20.22 through the REAL checker service (createSignerService), fakes only at its edges (as
// service-nwac.test.ts): a fake DPObs web answering each §20.22 URL with a one-record body (or [], a 429, a network
// failure), a fake chain with one v4 market on the auto source 570 (station 74056405, Europe/Paris), a fake key holder.
//  - Slots: 11:00 and 13:00 Europe/Paris only; the 11:00 round makes one call per hour of that day's anchor window
//    (the five URLs, a − 120 min … a + 120 min, in UTC); 13:00 retries ONLY the hours with no accepted reading yet;
//    no other checker requests. A 429 is a failed call (no retry inside the slot).
//  - The anchor: §20.3 unchanged (≥ 3 valid readings of the 5 hourly calls, lower median, half within 100 mm).
//  - The API keeps 24 h: a day with both slots failed has no anchor (missing, never 0); later rounds never ask for it.
//  - Restarts as nwac (§20.18): no request at a time that is not one of the two slots; a missed slot of the CURRENT
//    local day is caught up once.
//  - THE KEY (with the real fetcher, a throwaway key): sent only as the `apikey` header to public-api.meteofrance.fr
//    on the §20.22 endpoint URLs; never in a URL, a log line, the archive, the pin store or any state file.
// Written from the spec only. ASSUMED: createFetcher({ …, meteofranceKey }) (see test/helpers/meteofrance-obs.ts).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { PublicKey } from "../../../src/admin/solana.ts";
import type { FetchRequest } from "../../../src/adapter.ts";
import { createFetcher, memoryRobotsCache, type FetchFn } from "../../../src/fetch.ts";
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
  MF_AUTO_ID,
  MF_HOST,
  MF_STATION,
  MIN,
  anchorUrls,
  filesHoldingKey,
  holdsKey,
  mfAutoEntry,
  mfBody,
  mfDoc,
  mfUrl,
  parseMfUrl,
  rawResponse,
  throwawayKey,
  utc,
} from "../../helpers/meteofrance-obs.ts";
import { installOfflineFetch, publicLookup } from "../../helpers/readers.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";

installOfflineFetch();

let cachedSrc: SourceEntry | null = null;
function SRC(): SourceEntry {
  if (cachedSrc === null) {
    const d = mfDoc([mfAutoEntry()]);
    const paths = writeDepthSources(makeTmpDir("mf-service-src"), d, lockFor(d));
    const e = loadSources(paths.sources, paths.lock).get(MF_AUTO_ID);
    assert.ok(e, "entry 570 loaded");
    cachedSrc = e;
  }
  return cachedSrc;
}

const A0 = utc(2026, 12, 10, 7); // 08:00 CET
const A1 = utc(2026, 12, 11, 7);
const A2 = utc(2026, 12, 12, 7);
const S11 = (d: number) => utc(2026, 12, d, 10); // 11:00 CET
const S13 = (d: number) => utc(2026, 12, d, 12); // 13:00 CET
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

/** The depth (m, as a token) at a UTC hour: 0.80 until 2026-12-11 00:00Z, then 0.95. */
const metres = (h: number): string => (h < utc(2026, 12, 11) ? "0.80" : "0.95");

/** What the fake web answers for (hour, slot hour) — default: a good record. */
type Answer = "ok" | "empty" | "null" | "other-time" | "429" | "network" | "503";

interface Call {
  url: string;
  at: number;
  hourMs: number | null;
}
function rig(o: {
  start: number;
  checker?: ReturnType<typeof freshChecker>;
  /** answer per (hour of the URL, slot hour of the call) */
  answer?: (hourMs: number, atMs: number) => Answer;
  /** use this Fetcher-like instead of the fake (e.g. the real fetcher with a key) */
  fetcher?: {
    get: (req: FetchRequest, hosts: readonly string[], opts?: unknown) => Promise<unknown>;
  };
}) {
  const c = o.checker ?? freshChecker("mf-svc");
  const wall = { now: o.start };
  const calls: Call[] = [];
  const logs: { msg: string; fields?: Record<string, unknown> }[] = [];
  const address = new PublicKey(new Uint8Array(32).fill(5));
  const clock = createChainClock({ wallNow: () => wall.now, monoNow: () => wall.now });
  const answer = o.answer ?? (() => "ok");
  const fake = {
    get: (req: FetchRequest) => {
      const u = parseMfUrl(req.url);
      calls.push({ url: req.url, at: wall.now, hourMs: u?.hourMs ?? null });
      if (u === null || u.hourMs === null)
        return Promise.resolve({
          ok: false as const,
          error: "host" as const,
          detail: "not §20.22",
          url: req.url,
        });
      const a = answer(u.hourMs, wall.now);
      const at = wall.now + 2000;
      if (a === "network")
        return Promise.resolve({
          ok: false as const,
          error: "network" as const,
          detail: "fake reset",
          url: req.url,
        });
      const resp =
        a === "429"
          ? rawResponse('{"code":"900804","message":"Message throttled out"}', req.url, at, 429)
          : a === "503"
            ? rawResponse("<html>503</html>", req.url, at, 503, "text/html")
            : a === "empty"
              ? rawResponse("[]", req.url, at)
              : a === "null"
                ? rawResponse(mfBody(u.hourMs, { sss: null }), req.url, at)
                : a === "other-time"
                  ? rawResponse(
                      mfBody(u.hourMs, {
                        validity: new Date(u.hourMs - HOUR).toISOString().slice(0, 19) + "Z",
                      }),
                      req.url,
                      at,
                    )
                  : rawResponse(mfBody(u.hourMs, { sss: metres(u.hourMs) }), req.url, at);
      return Promise.resolve({ ok: true as const, response: resp });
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
    sources: new Map([[SRC().id, SRC()]]),
    archive: c.archive,
    pins: c.pins,
    chain: {
      readClock: () => Promise.resolve(BigInt(Math.floor(wall.now / 1000))),
      readConfig: () => Promise.reject(new Error("not used")),
      readMarket: () => Promise.resolve(null),
      scanMarkets: () => Promise.resolve([{ address, account: v4Account(SRC(), A0, A2) }]),
    },
    clock,
    keyd: {
      hello: () => Promise.resolve({ pubkey_hex: "00", state: "ok", reason: null }),
      sign: () => Promise.resolve({ refused: "test" }),
    },
    fetcher: (o.fetcher ?? fake) as never,
    ownPubkey: new PublicKey(new Uint8Array(32).fill(3)),
    wallNow: () => wall.now,
    log: (msg, fields) => logs.push({ msg, ...(fields === undefined ? {} : { fields }) }),
  });
  const runTo = async (to: number) => {
    for (; wall.now <= to; wall.now += MIN) await svc.tick().then(() => svc.idle());
    wall.now = to;
  };
  const inSlot = (slot: number) => calls.filter((x) => x.at >= slot && x.at < slot + HOUR);
  return { c, calls, logs, runTo, inSlot, wall };
}
const show = (calls: Call[]) =>
  calls.map((x) => `${new Date(x.at).toISOString()} ${x.url}`).join("\n");
const urlsOf = (calls: Call[]) => calls.map((x) => x.url).sort();

const START = utc(2026, 12, 10, 9, 30); // 10:30 CET
const END = utc(2026, 12, 11, 12, 30); // 13:30 CET next day

// ---------------------------------------------------------------- slots and the five URLs

describe("§20.22 checker service: rounds only at 11:00 and 13:00 Europe/Paris", () => {
  it("all hours answered at 11:00: requests only in the 10Z hour of each day, exactly the five URLs; 13:00 asks nothing", async () => {
    const r = rig({ start: START });
    await r.runTo(END);
    const hours = [...new Set(r.calls.map((x) => Math.floor(x.at / HOUR) * HOUR))];
    assert.deepEqual(
      hours.map((h) => new Date(h).toISOString()),
      [S11(10), S11(11)].map((h) => new Date(h).toISOString()),
      show(r.calls),
    );
    assert.deepEqual(urlsOf(r.inSlot(S11(10))), [...anchorUrls(A0)].sort(), show(r.calls));
    assert.deepEqual(urlsOf(r.inSlot(S11(11))), [...anchorUrls(A1)].sort(), show(r.calls));
    assert.equal(r.calls.length, 10, show(r.calls));
  });
  it("the anchors pin from those rounds: 2026-12-10T07:00Z → 800 mm, 2026-12-11T07:00Z → 950 mm", async () => {
    const r = rig({ start: START });
    await r.runTo(END);
    assert.equal(r.c.pins.getAnchor(MF_AUTO_ID, A0)?.mm, 800);
    assert.equal(r.c.pins.getAnchor(MF_AUTO_ID, A1)?.mm, 950);
  });
  it("no URL is ever requested twice in one slot", async () => {
    const r = rig({ start: START, answer: (h) => (h === A0 ? "429" : "ok") });
    await r.runTo(END);
    for (const s of [S11(10), S13(10), S11(11), S13(11)]) {
      const u = r.inSlot(s).map((x) => x.url);
      assert.equal(new Set(u).size, u.length, show(r.inSlot(s)));
    }
  });
});

// ---------------------------------------------------------------- 13:00 retries only missing hours

describe("§20.22 the 13:00 slot retries only the hours with no accepted reading yet", () => {
  const H = (k: number) => A0 + k * HOUR; // k = -2 … 2
  for (const [label, kind] of [
    ["[] (no record)", "empty"],
    ["sss null", "null"],
    ["validity_time of another hour (nearest available)", "other-time"],
    ["429 (a failed call)", "429"],
    ["a network failure", "network"],
    ["HTTP 503", "503"],
  ] as const)
    it(`hours 05Z and 08Z answered with ${label} at 11:00: 13:00 asks for exactly those two`, async () => {
      const miss = new Set([H(-2), H(1)]);
      const r = rig({
        start: START,
        answer: (h, at) => (at < S13(10) && miss.has(h) ? kind : "ok"),
      });
      await r.runTo(utc(2026, 12, 10, 13));
      assert.deepEqual(urlsOf(r.inSlot(S11(10))), [...anchorUrls(A0)].sort(), show(r.calls));
      if (kind === "429" || kind === "network" || kind === "503") {
        // §20.22 is explicit only that the failed hours are retried; whether one failed call voids the other four
        // readings of the round is not fixed, so only "both failed hours are retried" is asserted for failures.
        const got = new Set(urlsOf(r.inSlot(S13(10))));
        for (const h of miss) assert.ok(got.has(mfUrl(MF_STATION, h)), show(r.calls));
      } else
        assert.deepEqual(
          urlsOf(r.inSlot(S13(10))),
          anchorUrls(A0)
            .filter((u) => miss.has(parseMfUrl(u)!.hourMs!))
            .sort(),
          show(r.calls),
        );
    });
  it("a 429 at 11:00 is not retried inside the 11:00 slot (one call per URL until 13:00)", async () => {
    const r = rig({ start: START, answer: (h, at) => (at < S13(10) && h === A0 ? "429" : "ok") });
    await r.runTo(utc(2026, 12, 10, 11, 59));
    const target = anchorUrls(A0)[2]!;
    assert.equal(r.calls.filter((x) => x.url === target).length, 1, show(r.calls));
  });
  it("three hours [] at 11:00 (only 2 valid: no anchor yet), values at 13:00 → the anchor pins from all five", async () => {
    const miss = new Set([H(-2), H(0), H(2)]);
    const r = rig({
      start: START,
      answer: (h, at) => (at < S13(10) && miss.has(h) ? "empty" : "ok"),
    });
    await r.runTo(utc(2026, 12, 10, 11, 30));
    assert.equal(r.c.pins.getAnchor(MF_AUTO_ID, A0), undefined, "pinned from only 2 readings");
    await r.runTo(utc(2026, 12, 10, 13));
    assert.deepEqual(
      urlsOf(r.inSlot(S13(10))),
      anchorUrls(A0)
        .filter((u) => miss.has(parseMfUrl(u)!.hourMs!))
        .sort(),
      show(r.calls),
    );
    // Not stated in §20.22 how the 13:00 retry and the 11:00 readings combine; the only way the retry can ever
    // complete an anchor is with the 11:00 readings kept: the anchor must pin (800 mm, five readings 0.80 m).
    const pin = r.c.pins.getAnchor(MF_AUTO_ID, A0);
    assert.equal(pin?.mm, 800, JSON.stringify(pin));
  });
  it("both slots answer [] for the same three hours: no anchor for that day (missing, never 0)", async () => {
    const miss = new Set([H(-2), H(0), H(2)]);
    const r = rig({ start: START, answer: (h) => (miss.has(h) ? "empty" : "ok") });
    await r.runTo(END);
    assert.equal(r.c.pins.getAnchor(MF_AUTO_ID, A0), undefined);
  });
});

// ---------------------------------------------------------------- a day with both slots failed

describe("§20.22 the API keeps 24 h: a day with both slots failed has no anchor, and is never fetched later", () => {
  it("every call of 2026-12-10 fails at both slots: no anchor 07:00Z on 12-10; 12-11's rounds ask only for 12-11's hours", async () => {
    const r = rig({
      start: START,
      answer: (_h, at) => (at < utc(2026, 12, 11) ? "network" : "ok"),
    });
    await r.runTo(END);
    assert.equal(r.c.pins.getAnchor(MF_AUTO_ID, A0), undefined);
    for (const x of r.calls.filter((y) => y.at >= utc(2026, 12, 11)))
      assert.ok(anchorUrls(A1).includes(x.url), `asked for another day: ${x.url}`);
    assert.equal(r.c.pins.getAnchor(MF_AUTO_ID, A1)?.mm, 950);
  });
});

// ---------------------------------------------------------------- budget

describe("§20.22 request budget: ≤ 10 calls per checker per station per local day", () => {
  it("over three days with every call failing: at most 10 per day, none outside the two slot hours", async () => {
    const r = rig({ start: START, answer: () => "network" });
    await r.runTo(utc(2026, 12, 13, 0));
    const perDay = new Map<string, number>();
    for (const x of r.calls) {
      const d = new Date(x.at + HOUR).toISOString().slice(0, 10);
      perDay.set(d, (perDay.get(d) ?? 0) + 1);
      const h = new Date(x.at).getUTCHours();
      assert.ok(h === 10 || h === 12, `call at ${new Date(x.at).toISOString()}`);
    }
    for (const [d, n] of perDay) assert.ok(n <= 10, `${d}: ${String(n)} calls\n${show(r.calls)}`);
  });
});

// ---------------------------------------------------------------- restarts

describe("§20.22 restarts (slots as nwac, §20.18)", () => {
  it("started 10:30 CET (no slot yet today): no request at the first tick; the first is at 11:00 (10:00Z)", async () => {
    const r = rig({ start: utc(2026, 12, 10, 9, 30) });
    await r.runTo(utc(2026, 12, 10, 10, 30));
    assert.ok(r.calls.length > 0);
    for (const x of r.calls) assert.ok(x.at >= S11(10), show(r.calls));
  });
  it("started 00:30 CET: no catch-up for yesterday's anchor hours; the first request is at 11:00", async () => {
    const r = rig({ start: utc(2026, 12, 10, 23, 30) });
    await r.runTo(utc(2026, 12, 11, 10, 30));
    assert.ok(r.calls.length > 0);
    for (const x of r.calls) {
      assert.ok(x.at >= S11(11), show(r.calls));
      assert.ok(anchorUrls(A1).includes(x.url), show(r.calls));
    }
  });
  it("started 12:00 CET with nothing archived for today's 11:00: one catch-up of the five URLs before 13:00, nothing else", async () => {
    const r = rig({ start: utc(2026, 12, 10, 11) });
    await r.runTo(utc(2026, 12, 10, 11, 59));
    assert.deepEqual(urlsOf(r.calls), [...anchorUrls(A0)].sort(), show(r.calls));
  });
  it("every request in a long run asks for the current local day's anchor hours only", async () => {
    const r = rig({ start: utc(2026, 12, 10, 13), answer: (h) => (h === A1 ? "empty" : "ok") });
    await r.runTo(utc(2026, 12, 12, 13));
    for (const x of r.calls) {
      const day = Date.UTC(
        new Date(x.at).getUTCFullYear(),
        new Date(x.at).getUTCMonth(),
        new Date(x.at).getUTCDate(),
        7,
      );
      assert.ok(anchorUrls(day).includes(x.url), show(r.calls));
    }
  });
});

// ---------------------------------------------------------------- THE KEY, end to end

describe("§20.22 the key through the real fetcher: header only, only to the pinned host; never stored or logged", () => {
  /** A fake network behind the real createFetcher: records every request with its headers. */
  function net(o: { answer?: (hourMs: number) => "ok" | "429" | "500" | "throw" } = {}) {
    const seen: { url: string; headers: Headers }[] = [];
    const fn: FetchFn = (url, init) => {
      const u = new URL(url).href;
      seen.push({ url: u, headers: new Headers(init.headers) });
      if (u === `https://${MF_HOST}/robots.txt`)
        return Promise.resolve(
          new Response("nope", { status: 404, headers: { "content-type": "text/plain" } }),
        );
      const p = parseMfUrl(u);
      if (p === null || p.hourMs === null)
        return Promise.reject(new TypeError(`no route for ${u}`));
      const a = o.answer?.(p.hourMs) ?? "ok";
      if (a === "throw") {
        const k = new Headers(init.headers).get("apikey") ?? "";
        return Promise.reject(new TypeError(`socket hang up (request header apikey: ${k})`));
      }
      if (a === "429")
        return Promise.resolve(
          new Response(`throttled for key ${new Headers(init.headers).get("apikey") ?? ""}`, {
            status: 429,
          }),
        );
      if (a === "500")
        return Promise.resolve(
          new Response(`error, apikey=${new Headers(init.headers).get("apikey") ?? ""}`, {
            status: 500,
          }),
        );
      return Promise.resolve(
        new Response(mfBody(p.hourMs, { sss: metres(p.hourMs) }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    };
    return { fn, seen };
  }
  async function runWithKey(o: Parameters<typeof net>[0] = {}) {
    const key = throwawayKey();
    const n = net(o);
    let r: ReturnType<typeof rig> | null = null;
    const fetcher = createFetcher({
      fetch: n.fn,
      now: () => r?.wall.now ?? START,
      robots: memoryRobotsCache(),
      lookup: publicLookup,
      meteofranceKey: key,
    });
    r = rig({ start: START, fetcher: fetcher as never });
    await r.runTo(utc(2026, 12, 10, 13, 30));
    return { key, n, r };
  }

  it("every §20.22 call carries `apikey: <key>`; nothing else carries it; robots.txt never does", async () => {
    const { key, n } = await runWithKey();
    const api = n.seen.filter((s) => parseMfUrl(s.url) !== null);
    assert.ok(api.length >= 5, `only ${String(api.length)} API calls`);
    for (const s of api) assert.equal(s.headers.get("apikey"), key, s.url);
    for (const s of n.seen.filter((x) => parseMfUrl(x.url) === null))
      assert.equal(s.headers.get("apikey"), null, `key sent to ${s.url}`);
    for (const s of n.seen) {
      assert.ok(!holdsKey(s.url, key), `key in URL ${s.url}`);
      assert.equal(new URL(s.url).hostname, MF_HOST);
      assert.equal(s.headers.get("authorization"), null);
    }
  });
  for (const [label, answer] of [
    ["all calls succeed", undefined],
    ["a 429 that echoes the key in its body", () => "429" as const],
    ["a 500 that echoes the key in its body", () => "500" as const],
    ["a transport error whose message names the header", () => "throw" as const],
  ] as const)
    it(`${label}: the key is in no log line, no archive/pin/state file, no stored URL`, async () => {
      const { key, r } = await runWithKey(answer === undefined ? {} : { answer });
      assert.ok(!holdsKey(JSON.stringify(r.logs), key), "a log line holds the key");
      const bad = filesHoldingKey(r.c.stateDir, key).filter((f) =>
        // a body the API sent back is stored as received (§20.22 "Data are not altered"): only those body files
        // may hold what the server echoed; nothing we wrote ourselves (rows, pins, health, evidence) may.
        answer === undefined ? true : !/\.bin$/.test(f),
      );
      assert.deepEqual(bad, [], "state files hold the key");
      for (const row of r.c.archive.listFetches(MF_AUTO_ID)) {
        const t = JSON.stringify(row);
        assert.ok(!t.includes("apikey"), `archive row names apikey: ${t.slice(0, 200)}`);
      }
    });
  it("the station id in every stored row is the entry's; URLs are the plain §20.22 URLs", async () => {
    const { r } = await runWithKey();
    const rows = r.c.archive.listFetches(MF_AUTO_ID);
    assert.ok(rows.length >= 5);
    for (const row of rows) {
      const u = String((row as unknown as Record<string, unknown>)["url"]);
      assert.equal(parseMfUrl(u)?.id, MF_STATION, u);
    }
  });
});

describe("§20.22 no credential → no meteofrance-obs request at all", () => {
  it("the real fetcher without a key: the service runs both slots and nothing reaches the network", async () => {
    const seen: string[] = [];
    const fn: FetchFn = (url) => {
      seen.push(url);
      return Promise.reject(new TypeError("must not be called"));
    };
    const fetcher = createFetcher({
      fetch: fn,
      now: () => START,
      robots: memoryRobotsCache(),
      lookup: publicLookup,
    });
    const r = rig({ start: START, fetcher: fetcher as never });
    await r.runTo(utc(2026, 12, 10, 13, 30));
    assert.deepEqual(seen, []);
    assert.equal(r.c.pins.getAnchor(MF_AUTO_ID, A0), undefined);
  });
});
