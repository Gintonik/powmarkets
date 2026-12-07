// docs/webapp.md §3.1–§3.5, §4.6, §4.7 over HTTP with a stub chain RPC and injected fetch/clock:
// response shapes (u64 as strings), phases, stale flag, 503 before the first poll, 400/404/405,
// Cache-Control, no CORS, GET rate limit, POST Origin rule, the rules check effect (W9), the forecast
// route states, nickname routes, leaderboard off, and the faucet not being a pow-web route.
import { after, before, describe, it } from "node:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeTmpDir } from "../../../common/test/helpers/tmp.ts";
import assert from "node:assert/strict";
import { Keypair } from "@solana/web3.js";
import bs58 from "bs58";
import { PROGRAM_ID } from "../../../common/test/helpers/env.ts";
import { pdas, signDetached } from "../../../common/test/helpers/program.ts";
import { encodeMarket } from "../../../common/test/fixtures/builder.ts";
import {
  TestClock,
  USDC_MINT,
  coder,
  defaultChain,
  display,
  hashFor,
  http,
  marketFields,
  postJson,
  source,
  startTestWeb,
  writeLocalConfig,
  type Reply,
  type TestWeb,
} from "../helpers/web.ts";
import { WINDOW_END, WINDOW_START, ensemble, fourModels } from "../helpers/open-meteo.ts";
import { readHiddenMarkets } from "../../src/server.ts";

function assertError(r: Reply, status: number, code: string): void {
  assert.equal(r.status, status, r.text);
  assert.equal(r.body.error, code, r.text);
  assert.equal(typeof r.body.message, "string", r.text);
}
let ipN = 0;
const ip = () => `203.0.${Math.floor(++ipN / 250)}.${(ipN % 250) + 1}`;
const get = (t: TestWeb, path: string, from = ip()) =>
  http(t.port, "GET", path, undefined, { "x-forwarded-for": from });
type Summary = Record<string, unknown>;
const markets = (r: Reply) => r.body.markets as Summary[];

describe("before the first poll", () => {
  let t: TestWeb;
  before(async () => {
    t = await startTestWeb({ chain: await defaultChain(), env: { WEB_TRUST_PROXY: "1" } });
  });
  after(() => t.close());
  it("createWebServer + listen made no RPC call", () => {
    assert.deepEqual(
      t.stub.calls.map((c) => c.method),
      [],
    );
  });
  it("GET /api/markets → 503 chain_unavailable", async () => {
    assertError(await get(t, "/api/markets"), 503, "chain_unavailable");
    assertError(await get(t, "/api/markets/12"), 503, "chain_unavailable");
  });
  it("GET /api/health → 503 {ok:false, reason}, no-store", async () => {
    const r = await get(t, "/api/health");
    assert.equal(r.status, 503);
    assert.equal(r.body.ok, false);
    assert.equal(typeof r.body.reason, "string");
    assert.equal(r.headers["cache-control"], "no-store");
  });
});

describe("market routes after a poll", () => {
  let t: TestWeb;
  let clock: TestClock;
  before(async () => {
    clock = new TestClock();
    const chain = await defaultChain();
    // a mismatching market (rules hash of another tz) and one undecodable account
    const f20 = marketFields(20n);
    f20.rulesHash = await hashFor(f20, source(7, { tz: "Europe/Rome" }));
    chain.markets.push({ address: pdas.market(20n)[0], data: await encodeMarket(f20) });
    const f21 = marketFields(21n, { sourceId: 99 });
    chain.markets.push({ address: pdas.market(21n)[0], data: await encodeMarket(f21) });
    chain.markets.push({
      address: Keypair.generate().publicKey,
      data: Buffer.concat([Buffer.from(coder.accountDiscriminator("Market")), Buffer.alloc(10)]),
    });
    t = await startTestWeb({ chain, clock, env: { WEB_TRUST_PROXY: "1" } });
    await t.web.pollOnce();
  });
  after(() => t.close());

  it("the poll used getProgramAccounts and getMultipleAccounts", () => {
    const methods = t.stub.calls.map((c) => c.method);
    assert.ok(methods.includes("getProgramAccounts"), methods.join(","));
    assert.ok(methods.includes("getMultipleAccounts"), methods.join(","));
  });

  it("GET /api/markets: every decodable market whose rules check, ascending by id; chain fields; Cache-Control", async () => {
    const r = await get(t, "/api/markets");
    assert.equal(r.status, 200, r.text);
    assert.equal(r.headers["cache-control"], "public, max-age=5");
    assert.equal(r.body.chain_now, 1_796_083_200);
    assert.equal(r.body.slot, 312_345_678);
    assert.equal(r.body.paused, false);
    assert.equal(r.body.stale, false);
    assert.deepEqual(
      markets(r).map((m) => m.market_id),
      ["3", "5", "12"],
    );
    // 20 (mismatch) and 21 (unknown source) only with ?all=1
    assert.deepEqual(
      markets(await get(t, "/api/markets?all=1")).map((m) => m.market_id),
      ["3", "5", "12", "20", "21"],
    );
  });

  it("an undecodable account is skipped and logged", () => {
    assert.ok(t.log.records().some((l) => l.level === "warn" || l.level === "error"));
  });

  it("MarketSummary of an open market: u64 as strings, phase, price, rules ok, source block", async () => {
    const m = markets(await get(t, "/api/markets")).find((x) => x.market_id === "12")!;
    assert.equal(m.address, pdas.market(12n)[0].toBase58());
    assert.equal(m.resort, "Alta");
    assert.equal(m.status, "Trading");
    assert.equal(m.phase, "open");
    assert.equal(m.outcome, null);
    assert.equal(m.threshold_mm, 300);
    assert.equal(m.window_start, 1_796_083_200 + 86_400 + 13 * 3_600);
    assert.equal(m.window_end, 1_796_083_200 + 4 * 86_400 + 13 * 3_600);
    // first / last measuring day as the source labels them (here by end date, 06:00 America/Denver)
    assert.equal(m.first_day, "2026-12-03");
    assert.equal(m.last_day, "2026-12-05");
    assert.equal(m.source_id, null); // private while open
    assert.equal(m.opening_p_bps, 4600);
    assert.equal(m.low_confidence, false);
    assert.equal(m.fee_bps, 200);
    assert.equal(m.protocol_fee_share_bps, 2500);
    assert.equal(m.dispute_window, 43_200);
    assert.equal(m.dispute_bond, "5000000");
    assert.equal(m.y, "1000000000");
    assert.equal(m.n, "852000000");
    assert.equal(m.total_shares, "1000000000");
    assert.equal(m.price_yes_bps, 4600); // floor(852e6·10000 / 1852e6)
    assert.equal(m.report, null);
    assert.equal(m.dispute, null);
    assert.equal(m.volume_usdc, null); // indexer off
    assert.ok(!("opening_set_by_house" in m));
    assert.equal(m.rules_status, "ok");
    // open market: the source stays private until Finalized; where, how and units only
    const s = m.source as Record<string, unknown>;
    assert.ok(s);
    assert.deepEqual(Object.keys(s).sort(), [
      "kind",
      "metric",
      "place",
      "region",
      "tz",
      "units_hint",
    ]);
    assert.equal(s.kind, "resort_report"); // a resort's own report keeps its place
    assert.equal(s.tz, "America/Denver");
    assert.equal(s.place, display().place);
    assert.equal(s.region, display().region);
    assert.equal(s.units_hint, "us");
    assert.equal(s.metric, "HN_SUM");
    // map pin: the display point (a resort report names no resort_lat/lon)
    assert.deepEqual(m.resort_point, { lat: display().lat, lon: display().lon });
  });

  it("a Created market with empty reserves: phase opening, price null", async () => {
    const m = markets(await get(t, "/api/markets")).find((x) => x.market_id === "5")!;
    assert.equal(m.phase, "opening");
    assert.equal(m.price_yes_bps, null);
  });

  it("a finalized market: phase settled_yes, outcome Yes", async () => {
    const m = markets(await get(t, "/api/markets")).find((x) => x.market_id === "3")!;
    assert.equal(m.phase, "settled_yes");
    assert.equal(m.outcome, "Yes");
  });

  it("rules that don't check: off the lists and the map, kept for holders (?all=1)", async () => {
    const listed = markets(await get(t, "/api/markets")).map((x) => x.market_id);
    assert.ok(!listed.includes("20") && !listed.includes("21"), JSON.stringify(listed));
    assert.ok(listed.includes("12"));
    for (const x of markets(await get(t, "/api/markets")))
      assert.equal(x.rules_status, "ok", x.market_id as string);
    const r20 = await get(t, "/api/markets/20");
    assert.equal(r20.status, 200, r20.text);
    assert.equal(r20.body.listed, false);
    assert.equal((await get(t, "/api/markets/12")).body.listed, true);
  });

  it("W9: mismatch / unknown source → in ?all=1 with rules_status, source null", async () => {
    const all = markets(await get(t, "/api/markets?all=1"));
    const m20 = all.find((x) => x.market_id === "20")!;
    assert.equal(m20.rules_status, "mismatch");
    assert.equal(m20.source, null);
    assert.equal(m20.first_day, null);
    assert.equal(m20.resort_point, null);
    assert.equal(m20.last_day, null);
    const m21 = all.find((x) => x.market_id === "21")!;
    assert.equal(m21.rules_status, "unknown_source");
    assert.equal(m21.source, null);
  });

  it("GET /api/markets/12: rules text, hash, window days, price history (first point = opening price)", async () => {
    const r = await get(t, "/api/markets/12");
    assert.equal(r.status, 200, r.text);
    assert.equal(r.headers["cache-control"], "public, max-age=5");
    assert.equal(r.body.market_id, "12");
    // the market page's clock: chain time, as on /api/markets
    assert.equal(r.body.chain_now, 1_796_083_200);
    // open market: the rules text waits for Finalized; the hash is public
    assert.equal(r.body.rules_text, null);
    assert.match(r.body.rules_hash as string, /^[0-9a-f]{64}$/);
    // the oracle's windowDays: three measuring days ending 06:00 America/Denver, labelled by end date
    const wd = r.body.window_days as { date: string; start: number; end: number }[];
    assert.ok(Array.isArray(wd), JSON.stringify(r.body.window_days));
    assert.deepEqual(
      wd.map((d) => d.date),
      ["2026-12-03", "2026-12-04", "2026-12-05"],
    );
    assert.equal(wd[0]!.start, 1_796_083_200 + 86_400 + 13 * 3_600);
    const ph = r.body.price_history as [number, number][];
    assert.ok(Array.isArray(ph) && ph.length >= 1 && ph.length <= 500);
    assert.equal(ph[0]![1], 4600);
  });

  it("GET /api/markets/20 (mismatch): rules_text, source and window_days null; hash still given", async () => {
    const r = await get(t, "/api/markets/20");
    assert.equal(r.status, 200);
    assert.equal(r.body.rules_text, null);
    assert.equal(r.body.source, null);
    assert.equal(r.body.window_days, null);
    assert.match(r.body.rules_hash as string, /^[0-9a-f]{64}$/);
  });

  it("one loud rules_check_failed error per failing market per process start (not per poll), with the reason", async () => {
    await t.web.pollOnce();
    const lines = t.log.byMsg("rules_check_failed");
    assert.equal(lines.length, 2, JSON.stringify(lines));
    for (const l of lines) {
      assert.equal(l.level, "error");
      assert.equal(l.hidden, true);
      assert.match(String(l.reason), /rules hash|not in the metadata|not enabled/);
    }
  });

  for (const bad of ["abc", "-1", "1.5", "18446744073709551616", "0x10", "%20"]) {
    it(`GET /api/markets/${bad} → 400 bad_request`, async () => {
      assertError(await get(t, `/api/markets/${bad}`), 400, "bad_request");
    });
  }
  it("unknown id → 404 not_found", async () => {
    assertError(await get(t, "/api/markets/99"), 404, "not_found");
    assertError(await get(t, "/api/markets/18446744073709551615"), 404, "not_found");
  });

  it("GET /api/health → 200 with chain fields; no-store", async () => {
    const r = await get(t, "/api/health");
    assert.equal(r.status, 200, r.text);
    assert.equal(r.headers["cache-control"], "no-store");
    assert.equal(r.body.ok, true);
    assert.equal(r.body.cluster, "localnet");
    assert.equal(r.body.program_id, PROGRAM_ID.toBase58());
    assert.equal(r.body.slot, 312_345_678);
    assert.equal(r.body.chain_now, 1_796_083_200);
    assert.equal(r.body.stale, false);
    assert.equal((r.body.indexer as Record<string, unknown>).enabled, false);
    assert.ok("last_ok_at" in (r.body.forecast as Record<string, unknown>));
  });

  it("GET /api/config: public config, relay off; Cache-Control 30 s", async () => {
    const r = await get(t, "/api/config");
    assert.equal(r.status, 200, r.text);
    assert.equal(r.headers["cache-control"], "public, max-age=30");
    assert.equal(r.body.cluster, "localnet");
    assert.equal(r.body.program_id, PROGRAM_ID.toBase58());
    assert.equal(r.body.usdc_mint, USDC_MINT.toBase58());
    assert.equal(r.body.fee_vault, pdas.feeVault()[0].toBase58());
    assert.deepEqual(r.body.config, {
      fee_bps: 200,
      protocol_fee_share_bps: 2500,
      dispute_window: 43_200,
      dispute_bond: "5000000",
      paused: false,
    });
    assert.deepEqual(r.body.relay, { enabled: false, fee_payer: null });
  });

  it("stale: last good poll older than 60 s → stale true", async () => {
    clock.advanceSeconds(61);
    const r = await get(t, "/api/markets");
    assert.equal(r.status, 200);
    assert.equal(r.body.stale, true);
    assert.equal((await get(t, "/api/health")).body.stale, true);
  });

  it("a failed poll keeps the last snapshot; a good poll clears stale", async () => {
    t.stub.state.failPrograms = true;
    await t.web.pollOnce().catch(() => undefined);
    assert.equal((await get(t, "/api/markets")).status, 200);
    t.stub.state.failPrograms = false;
    await t.web.pollOnce();
    assert.equal((await get(t, "/api/markets")).body.stale, false);
  });

  it("Config.paused → open markets show phase paused", async () => {
    t.stub.state.paused = true;
    await t.web.pollOnce();
    const r = await get(t, "/api/markets");
    assert.equal(r.body.paused, true);
    assert.equal(markets(r).find((x) => x.market_id === "12")!.phase, "paused");
    t.stub.state.paused = false;
    await t.web.pollOnce();
  });

  it("price history gains a point when reserves change (at most one per 60 s)", async () => {
    const before = ((await get(t, "/api/markets/12")).body.price_history as unknown[]).length;
    const f = marketFields(12n, { y: 900_000_000n, n: 950_000_000n });
    f.rulesHash = await hashFor(f, source(7));
    const idx = t.stub.state.markets.findIndex((m) => m.address.equals(pdas.market(12n)[0]));
    t.stub.state.markets[idx] = { address: pdas.market(12n)[0], data: await encodeMarket(f) };
    clock.advanceSeconds(120);
    t.stub.state.chainNow += 120n;
    await t.web.pollOnce();
    const ph = (await get(t, "/api/markets/12")).body.price_history as [number, number][];
    assert.equal(ph.length, before + 1);
    assert.deepEqual(ph.at(-1), [
      Number(t.stub.state.chainNow),
      Math.floor((950_000_000 * 10_000) / 1_850_000_000),
    ]);
  });
});

describe("generic HTTP rules (§3.1)", () => {
  let t: TestWeb;
  let clock: TestClock;
  before(async () => {
    clock = new TestClock();
    t = await startTestWeb({ chain: await defaultChain(), clock, env: { WEB_TRUST_PROXY: "1" } });
    await t.web.pollOnce();
  });
  after(() => t.close());

  it("unknown route → 404 not_found", async () => {
    assertError(await get(t, "/api/nope"), 404, "not_found");
    assertError(await get(t, "/"), 404, "not_found");
  });
  it("wrong method → 405 method_not_allowed", async () => {
    assertError(await http(t.port, "DELETE", "/api/markets"), 405, "method_not_allowed");
    assertError(await postJson(t.port, "/api/markets", {}), 405, "method_not_allowed");
    assertError(await http(t.port, "PUT", "/api/nickname"), 405, "method_not_allowed");
  });
  it("the faucet is not a pow-web route (Caddy sends /api/faucet straight to 127.0.0.1:8787)", async () => {
    const r = await postJson(t.port, "/api/faucet", {
      wallet: Keypair.generate().publicKey.toBase58(),
    });
    assertError(r, 404, "not_found");
    assertError(await postJson(t.port, "/faucet", {}), 404, "not_found");
  });
  it("no CORS headers, no cookies", async () => {
    for (const p of ["/api/markets", "/api/config", "/api/health"]) {
      const r = await http(t.port, "GET", p, undefined, { origin: "https://evil.example" });
      assert.equal(r.headers["access-control-allow-origin"], undefined, p);
      assert.equal(r.headers["set-cookie"], undefined, p);
    }
  });
  it("JSON responses", async () => {
    const r = await get(t, "/api/markets");
    assert.match(String(r.headers["content-type"]), /^application\/json/);
  });
  it("leaderboard with the indexer off → 503 indexer_disabled", async () => {
    assertError(await get(t, "/api/leaderboard?board=profit"), 503, "indexer_disabled");
  });
  it("GET rate limit: 240 / 60 s per client IP, the 241st → 429 too_many_requests; another IP unaffected", async () => {
    const me = ip();
    for (let i = 0; i < 240; i++)
      assert.equal((await get(t, "/api/config", me)).status, 200, `request ${i}`);
    assertError(await get(t, "/api/config", me), 429, "too_many_requests");
    assert.equal((await get(t, "/api/config")).status, 200);
    clock.advanceSeconds(60);
    assert.equal((await get(t, "/api/config", me)).status, 200);
  });
  it("without WEB_TRUST_PROXY a client X-Forwarded-For is ignored (all share the peer's bucket)", async () => {
    // trust off is only allowed with the localnet origin form (§13 ruling 6)
    const t2 = await startTestWeb({
      chain: await defaultChain(),
      env: { WEB_TRUST_PROXY: "0", WEB_ORIGIN: "http://127.0.0.1:3000" },
    });
    try {
      await t2.web.pollOnce();
      for (let i = 0; i < 240; i++)
        await http(t2.port, "GET", "/api/config", undefined, { "x-forwarded-for": `10.9.${i}.1` });
      assertError(
        await http(t2.port, "GET", "/api/config", undefined, { "x-forwarded-for": "10.10.10.10" }),
        429,
        "too_many_requests",
      );
    } finally {
      await t2.close();
    }
  });
});

describe("nickname routes (§4.6)", () => {
  let t: TestWeb;
  let clock: TestClock;
  before(async () => {
    clock = new TestClock();
    t = await startTestWeb({ chain: await defaultChain(), clock, env: { WEB_TRUST_PROXY: "1" } });
  });
  after(() => t.close());
  // domain = host of WEB_ORIGIN (https://pow.markets); cluster = the detected cluster (localnet here)
  function body(kp: Keypair, nickname: string, issuedAt = clock.s) {
    const msg = Buffer.from(
      `pow.markets nickname v1\ndomain: pow.markets\ncluster: localnet\nwallet: ${kp.publicKey.toBase58()}\nnickname: ${nickname}\nissued_at: ${issuedAt}\n`,
    );
    return {
      wallet: kp.publicKey.toBase58(),
      nickname,
      issued_at: issuedAt,
      signature: bs58.encode(signDetached(msg, kp)),
    };
  }
  const post = (b: unknown, headers: Record<string, string> = {}, from = ip()) =>
    postJson(t.port, "/api/nickname", b, {
      origin: "https://pow.markets",
      "x-forwarded-for": from,
      ...headers,
    });

  it("POST valid → 200 {wallet, nickname}; GET returns it", async () => {
    const kp = Keypair.generate();
    const r = await post(body(kp, "PowderHound"));
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(r.json, { wallet: kp.publicKey.toBase58(), nickname: "PowderHound" });
    const g = await get(t, `/api/nickname/${kp.publicKey.toBase58()}`);
    assert.equal(g.status, 200);
    assert.deepEqual(g.json, {
      wallet: kp.publicKey.toBase58(),
      nickname: "PowderHound",
      picture: null,
    });
  });
  it("GET for a wallet without a name → nickname null", async () => {
    const w = Keypair.generate().publicKey.toBase58();
    assert.deepEqual((await get(t, `/api/nickname/${w}`)).json, {
      wallet: w,
      nickname: null,
      picture: null,
    });
  });
  it("Origin other than WEB_ORIGIN → 403 bad_origin; no Origin header is allowed", async () => {
    assertError(
      await post(body(Keypair.generate(), "OriginA"), { origin: "https://evil.example" }),
      403,
      "bad_origin",
    );
    const r = await postJson(t.port, "/api/nickname", body(Keypair.generate(), "OriginB"), {
      "x-forwarded-for": ip(),
    });
    assert.equal(r.status, 200, r.text);
  });
  it("wrong content type → 400 bad_request", async () => {
    const r = await http(
      t.port,
      "POST",
      "/api/nickname",
      JSON.stringify(body(Keypair.generate(), "CtypeA")),
      {
        "content-type": "text/plain",
        origin: "https://pow.markets",
        "x-forwarded-for": ip(),
      },
    );
    assertError(r, 400, "bad_request");
  });
  it("body over 1 KB → 400 bad_request", async () => {
    const b = { ...body(Keypair.generate(), "BigBody"), pad: "x".repeat(1100) };
    assertError(await post(b), 400, "bad_request");
  });
  it("error codes map to their statuses", async () => {
    const kp = Keypair.generate();
    assertError(await post({ ...body(kp, "Mapped"), wallet: "bad" }), 400, "invalid_wallet");
    assertError(await post(body(kp, "a b")), 400, "invalid_nickname");
    assertError(await post(body(kp, "Mapped", clock.s - 601)), 400, "stale_message");
    assertError(
      await post({ ...body(kp, "Mapped"), signature: bs58.encode(new Uint8Array(64).fill(1)) }),
      400,
      "bad_signature",
    );
    assertError(await post(body(kp, "TheAdmin")), 403, "reserved_name");
    assertError(await post(body(kp, "P0WDERHOUND")), 409, "nickname_taken");
    assert.equal((await post(body(kp, "Mapped"))).status, 200);
    clock.advanceSeconds(1);
    const c = await post(body(kp, "Mapped2"));
    assertError(c, 429, "change_cooldown");
    assert.equal(c.body.retry_after_s, 86_399);
  });
  it("rate: 10 POSTs / 3600 s per IP, the 11th → 429 too_many_requests (counted even when refused)", async () => {
    const me = ip();
    for (let i = 0; i < 10; i++)
      await post({ ...body(Keypair.generate(), `Rate${i}xx`), wallet: "bad" }, {}, me);
    assertError(await post(body(Keypair.generate(), "RateOk"), {}, me), 429, "too_many_requests");
    clock.advanceSeconds(3600);
    assert.equal((await post(body(Keypair.generate(), "RateOk2"), {}, me)).status, 200);
  });
});

describe("forecast route (§3.5)", () => {
  async function chainWithWindow() {
    const chain = await defaultChain();
    const f = marketFields(12n, {
      windowStart: BigInt(WINDOW_START),
      windowEnd: BigInt(WINDOW_END),
    });
    f.rulesHash = await hashFor(f, source(7));
    chain.markets = [{ address: pdas.market(12n)[0], data: await encodeMarket(f) }];
    chain.chainNow = BigInt(WINDOW_START - 3600);
    return chain;
  }
  function fakeFetch(calls: string[], fail = false): typeof globalThis.fetch {
    return (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      calls.push(url);
      if (fail) return Promise.reject(new Error("network down"));
      const host = new URL(url).host;
      const json = host.startsWith("ensemble-api") ? ensemble() : fourModels();
      return Promise.resolve(
        new Response(JSON.stringify(json), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    };
  }

  it("after a refresh: status ok with the summary; ≤ 2 Open-Meteo requests per market; Cache-Control 300", async () => {
    const calls: string[] = [];
    const t = await startTestWeb({
      chain: await chainWithWindow(),
      clock: new TestClock((WINDOW_START - 3600) * 1000),
      env: { WEB_OPEN_METEO: "1" },
      fetch: fakeFetch(calls),
    });
    try {
      await t.web.pollOnce();
      await t.web.refreshForecasts();
      assert.ok(calls.length >= 1 && calls.length <= 2, calls.join("\n"));
      for (const c of calls)
        assert.ok(
          ["api.open-meteo.com", "ensemble-api.open-meteo.com"].includes(new URL(c).host),
          c,
        );
      const r = await get(t, "/api/markets/12/forecast");
      assert.equal(r.status, 200, r.text);
      assert.equal(r.headers["cache-control"], "public, max-age=300");
      assert.equal(r.body.status, "ok");
      assert.equal(typeof r.body.fetched_at, "number");
      assert.equal(r.body.blend_cm, 30);
    } finally {
      await t.close();
    }
  });

  it("Open-Meteo down: refresh never throws; status unavailable, fetched_at null", async () => {
    const calls: string[] = [];
    const t = await startTestWeb({
      chain: await chainWithWindow(),
      clock: new TestClock((WINDOW_START - 3600) * 1000),
      env: { WEB_OPEN_METEO: "1" },
      fetch: fakeFetch(calls, true),
    });
    try {
      await t.web.pollOnce();
      await t.web.refreshForecasts();
      const r = await get(t, "/api/markets/12/forecast");
      assert.equal(r.status, 200, r.text);
      assert.equal(r.body.status, "unavailable");
      assert.equal(r.body.fetched_at, null);
    } finally {
      await t.close();
    }
  });

  it("no display point → not_applicable and no Open-Meteo request", async () => {
    const calls: string[] = [];
    const t = await startTestWeb({
      chain: await chainWithWindow(),
      clock: new TestClock((WINDOW_START - 3600) * 1000),
      env: { WEB_OPEN_METEO: "1" },
      display: new Map([[7, display({ lat: null, lon: null })]]),
      fetch: fakeFetch(calls),
    });
    try {
      await t.web.pollOnce();
      await t.web.refreshForecasts();
      assert.deepEqual(calls, []);
      assert.equal((await get(t, "/api/markets/12/forecast")).body.status, "not_applicable");
    } finally {
      await t.close();
    }
  });

  it("WEB_OPEN_METEO=0 → no request at all", async () => {
    const calls: string[] = [];
    const t = await startTestWeb({
      chain: await chainWithWindow(),
      env: { WEB_OPEN_METEO: "0" },
      fetch: fakeFetch(calls),
    });
    try {
      await t.web.pollOnce();
      await t.web.refreshForecasts();
      assert.deepEqual(calls, []);
    } finally {
      await t.close();
    }
  });

  it("unknown market → 404", async () => {
    const t = await startTestWeb({ chain: await chainWithWindow() });
    try {
      await t.web.pollOnce();
      assertError(await get(t, "/api/markets/99/forecast"), 404, "not_found");
    } finally {
      await t.close();
    }
  });
});

// §3.7: every MarketSummary carries a SnowSoFar. ASSUMED key name: `snow_so_far`.
describe("snow so far in MarketSummary (§3.7)", () => {
  it("no feed file → feed_unavailable with the rules source name; settled phase → settled", async () => {
    const t = await startTestWeb({ chain: await defaultChain() });
    try {
      await t.web.pollOnce();
      const all = markets(await get(t, "/api/markets"));
      const open = all.find((x) => x.market_id === "12")!.snow_so_far as Record<string, unknown>;
      assert.equal(open.status, "feed_unavailable");
      assert.equal(open.source_name, null); // private while open
      assert.equal(open.is_live, false);
      const done = all.find((x) => x.market_id === "3")!.snow_so_far as Record<string, unknown>;
      assert.equal(done.status, "settled");
    } finally {
      await t.close();
    }
  });
});

// §3.8: GET /api/regions → [{name, code, in_season, season_label}] by the injected UTC clock.
// Regions fixture in helpers/web.ts (season {from, to} "MM-DD", UTC, inclusive, wraps; none = all year).
describe("GET /api/regions (§3.8)", () => {
  async function regionsAt(ms: number) {
    const t = await startTestWeb({ chain: await defaultChain(), clock: new TestClock(ms) });
    try {
      const r = await get(t, "/api/regions");
      assert.equal(r.status, 200, r.text);
      const rows = r.json as {
        name: string;
        code: string;
        in_season: boolean;
        season_label: unknown;
      }[];
      assert.ok(Array.isArray(rows));
      return Object.fromEntries(rows.map((x) => [x.code, x]));
    } finally {
      await t.close();
    }
  }
  it("1 December: Alps and Rockies in season, Andes not; every row has name and a label", async () => {
    const r = await regionsAt(Date.UTC(2026, 11, 1, 12));
    assert.deepEqual(Object.keys(r).sort(), ["alps", "andes", "nowhere", "rockies"]);
    assert.equal(r.alps!.in_season, true);
    assert.equal(r.rockies!.in_season, true);
    assert.equal(r.andes!.in_season, false);
    assert.equal(r.alps!.name, "Alps");
    for (const x of Object.values(r)) assert.equal(typeof x.season_label, "string");
  });
  it("season edges in UTC, wrapping the new year: 04-30 in, 05-01 out, 10-31 out, 11-01 in", async () => {
    assert.equal((await regionsAt(Date.UTC(2027, 3, 30, 23, 59, 59)))["alps"]!.in_season, true);
    assert.equal((await regionsAt(Date.UTC(2027, 4, 1)))["alps"]!.in_season, false);
    assert.equal((await regionsAt(Date.UTC(2027, 9, 31, 23, 59, 59)))["alps"]!.in_season, false);
    assert.equal((await regionsAt(Date.UTC(2027, 10, 1)))["alps"]!.in_season, true);
  });
  it("a non-wrapping window: Andes 06-01..10-15", async () => {
    assert.equal((await regionsAt(Date.UTC(2027, 4, 31, 23, 59, 59)))["andes"]!.in_season, false);
    assert.equal((await regionsAt(Date.UTC(2027, 5, 1)))["andes"]!.in_season, true);
    assert.equal((await regionsAt(Date.UTC(2027, 9, 15, 23, 59, 59)))["andes"]!.in_season, true);
    assert.equal((await regionsAt(Date.UTC(2027, 9, 16)))["andes"]!.in_season, false);
  });
  it("a region without a season key is in season all year", async () => {
    for (const ms of [
      Date.UTC(2027, 0, 1),
      Date.UTC(2027, 6, 1),
      Date.UTC(2027, 11, 31, 23, 59, 59),
    ])
      assert.equal((await regionsAt(ms))["nowhere"]!.in_season, true, new Date(ms).toISOString());
  });
  it("works before the first chain poll (no chain data needed)", async () => {
    const t = await startTestWeb({ chain: await defaultChain() });
    try {
      assert.equal((await get(t, "/api/regions")).status, 200);
    } finally {
      await t.close();
    }
  });
});

// ---------------------------------------------------------------- live bug 2026-12-02: the fee relay showed as off
describe("GET /api/config relay: the configured relay key plus a healthy probe turn it on", () => {
  const RELAY = Keypair.generate().publicKey;
  function configWithRelay(): string {
    const dir = makeTmpDir("web-relay-cfg");
    const base = writeLocalConfig(dir);
    const j = JSON.parse(readFileSync(base, "utf8")) as Record<string, string>;
    j.relay = RELAY.toBase58();
    const p = join(dir, "with-relay.json");
    writeFileSync(p, JSON.stringify(j));
    return p;
  }
  const info =
    (body: unknown, status = 200): typeof globalThis.fetch =>
    (url: string | URL | Request) =>
      Promise.resolve(
        (typeof url === "string" ? url : url instanceof URL ? url.href : url.url) ===
          "http://127.0.0.1:8790/info"
          ? new Response(JSON.stringify(body), { status })
          : new Response("{}", { status: 404 }),
      );

  it("enabled, with the fee payer and caps, after one probe", async () => {
    const t = await startTestWeb({
      chain: await defaultChain(),
      env: { WEB_TRUST_PROXY: "1", WEB_RELAY_ENABLED: "1", POW_CONFIG: configWithRelay() },
      fetch: info({
        fee_payer: RELAY.toBase58(),
        max_cu_limit: 1_400_000,
        max_cu_price_micro_lamports: 5_000,
      }),
    });
    try {
      await t.web.pollOnce();
      await (t.web as unknown as { probeRelay(): Promise<void> }).probeRelay();
      const r = await get(t, "/api/config");
      assert.equal(r.status, 200, r.text);
      assert.deepEqual(r.body.relay, {
        enabled: true,
        fee_payer: RELAY.toBase58(),
        max_cu_price_micro_lamports: 5_000,
        max_cu_limit: 1_400_000,
      });
    } finally {
      await t.close();
    }
  });

  it("a failing probe leaves it off and logs relay_probe_failed once (not every probe)", async () => {
    const t = await startTestWeb({
      chain: await defaultChain(),
      env: { WEB_TRUST_PROXY: "1", WEB_RELAY_ENABLED: "1", POW_CONFIG: configWithRelay() },
      fetch: info({ error: "down" }, 503),
    });
    try {
      await t.web.pollOnce();
      const probe = () => (t.web as unknown as { probeRelay(): Promise<void> }).probeRelay();
      await probe();
      await probe();
      const r = await get(t, "/api/config");
      assert.deepEqual(r.body.relay, { enabled: false, fee_payer: null });
      assert.equal(t.log.records().filter((l) => l.msg === "relay_probe_failed").length, 1);
    } finally {
      await t.close();
    }
  });

  it("a fee payer that is not the configured relay key stays off", async () => {
    const t = await startTestWeb({
      chain: await defaultChain(),
      env: { WEB_TRUST_PROXY: "1", WEB_RELAY_ENABLED: "1", POW_CONFIG: configWithRelay() },
      fetch: info({ fee_payer: Keypair.generate().publicKey.toBase58() }),
    });
    try {
      await t.web.pollOnce();
      await (t.web as unknown as { probeRelay(): Promise<void> }).probeRelay();
      assert.deepEqual((await get(t, "/api/config")).body.relay, {
        enabled: false,
        fee_payer: null,
      });
    } finally {
      await t.close();
    }
  });

  it("the probe runs on its own timer of at most 30 s (well inside the 60 s freshness), not only after a chain poll", () => {
    const src = readFileSync(new URL("../../src/server.ts", import.meta.url), "utf8");
    const m = /const RELAY_PROBE_MS = ([0-9_]+);/.exec(src);
    assert.ok(m, "RELAY_PROBE_MS");
    assert.ok(Number(m[1]!.replace(/_/g, "")) <= 30_000);
    assert.match(src, /loop\(RELAY_PROBE_MS, probeRelay, 0\);/);
  });
});

// Alta (market 0, the old mock market) off the website's lists, its page still working.
describe("hidden markets (services/web/data/hidden-markets.txt)", () => {
  let t: TestWeb;
  before(async () => {
    const dir = makeTmpDir("web-hidden");
    const file = join(dir, "hidden.txt");
    writeFileSync(file, "# off the lists\n5\n\n");
    t = await startTestWeb({
      chain: await defaultChain(),
      clock: new TestClock(),
      env: { WEB_HIDDEN_MARKETS: file },
    });
    await t.web.pollOnce();
  });
  after(() => t.close());

  it("GET /api/markets leaves a hidden market out (the lists, region counts, the map and its thumbnails)", async () => {
    const r = await get(t, "/api/markets");
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(
      markets(r).map((m) => m.market_id),
      ["3", "12"],
    );
  });
  it("?all=1 keeps it (My bets and profiles, so holders can claim)", async () => {
    const r = await get(t, "/api/markets?all=1");
    assert.deepEqual(
      markets(r).map((m) => m.market_id),
      ["3", "5", "12"],
    );
  });
  it("its own page still works, marked unlisted; other markets are listed", async () => {
    const h = await get(t, "/api/markets/5");
    assert.equal(h.status, 200, h.text);
    assert.equal(h.body.market_id, "5");
    assert.equal(h.body.listed, false);
    assert.equal((await get(t, "/api/markets/3")).body.listed, true);
  });
  it("the list file: ids and comments; a bad line or a missing file refuses to start", () => {
    const dir = makeTmpDir("web-hidden-parse");
    const ok = join(dir, "ok.txt");
    writeFileSync(ok, "# c\n0\n 12 \n\n");
    assert.deepEqual([...readHiddenMarkets(ok)], ["0", "12"]);
    const bad = join(dir, "bad.txt");
    writeFileSync(bad, "Alta\n");
    assert.throws(() => readHiddenMarkets(bad), /not a market id/);
    assert.throws(() => readHiddenMarkets(join(dir, "nope.txt")), /missing/);
  });
  it("the shipped list hides Alta (0) only", () => {
    const shipped = readHiddenMarkets(
      new URL("../../data/hidden-markets.txt", import.meta.url).pathname,
    );
    assert.deepEqual([...shipped], ["0"]);
  });
});
