// docs/relay.md §2 routes and §3 steps 1–2:
//  1. route, method, Content-Type: application/json, body ≤ 4 KB, `tx` a base64 string → 404/405/400 bad_request
//  2. per-IP request rate 30 / 60 s and 600 / 24 h (sliding, in memory); every request reaching
//     this step counts → 429 too_many_requests
// GET /info and GET /health (own bucket 60 / 600 s per IP). Errors are {"error","message"}.
import "../helpers/blocking-stdout.ts"; // first: see the helper (force-exit truncation)
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { assertError, http, startTestRelay, type TestRelay } from "../helpers/relay.ts";
import { EXTERNAL, MA, POOL_A, PROGRAM_ID, RELAY, b64, flow, userSigned } from "../helpers/tx.ts";

const JSON_CT = { "content-type": "application/json" };
const garbageTx = Buffer.from("not a transaction at all").toString("base64");

function post(t: TestRelay, body: string, headers: Record<string, string> = JSON_CT) {
  return http(t.port, "POST", "/submit", body, headers);
}

describe("step 1: route, method, content type, size, tx shape", () => {
  let t: TestRelay;
  before(async () => {
    t = await startTestRelay();
  });
  after(() => t.close());

  it("unknown routes → 404", async () => {
    assert.equal((await http(t.port, "GET", "/nope")).status, 404);
    assert.equal((await http(t.port, "POST", "/submit/x", "{}", JSON_CT)).status, 404);
    assert.equal((await http(t.port, "POST", "/api/relay/submit", "{}", JSON_CT)).status, 404);
  });

  it("wrong methods → 405", async () => {
    assert.equal((await http(t.port, "GET", "/submit")).status, 405);
    assert.equal((await http(t.port, "PUT", "/submit", "{}", JSON_CT)).status, 405);
    assert.equal((await http(t.port, "POST", "/info", "{}", JSON_CT)).status, 405);
    assert.equal((await http(t.port, "POST", "/health", "{}", JSON_CT)).status, 405);
  });

  const valid = () =>
    b64(userSigned(flow.buy(EXTERNAL.publicKey, MA, POOL_A, "yes", 20_000_000n), EXTERNAL));
  for (const [label, body, ct] of [
    ["invalid JSON", "{tx:", "application/json"],
    ["missing tx", "{}", "application/json"],
    ["tx is a number", '{"tx":5}', "application/json"],
    ["tx is null", '{"tx":null}', "application/json"],
    ["tx is an array", '{"tx":["a"]}', "application/json"],
    ["body is an array", '["x"]', "application/json"],
    ["tx not base64 (%$#)", '{"tx":"%$#@!"}', "application/json"],
    ["wrong content type", JSON.stringify({ tx: "AAAA" }), "text/plain"],
    ["no content type", JSON.stringify({ tx: "AAAA" }), ""],
  ] as const) {
    it(`${label} → 400 bad_request`, async () => {
      const r = await post(t, body, ct ? { "content-type": ct } : {});
      assertError(r, 400, "bad_request");
    });
  }

  it("body of 4097 bytes → 400 bad_request; 4096 bytes passes step 1", async () => {
    const tx = valid();
    const pad = (len: number) => {
      const base = JSON.stringify({ tx, pad: "" });
      return JSON.stringify({ tx, pad: "x".repeat(len - base.length) });
    };
    const big = pad(4097);
    assert.equal(Buffer.byteLength(big), 4097);
    assertError(await post(t, big), 400, "bad_request");
    const ok = pad(4096);
    assert.equal(Buffer.byteLength(ok), 4096);
    const r = await post(t, ok);
    assert.notEqual(r.body.error, "bad_request", r.text);
  });

  it("refusals have the error shape and JSON content type", async () => {
    const r = await post(t, "{}");
    assert.match(String(r.headers["content-type"]), /application\/json/);
    assert.equal(typeof r.body.message, "string");
  });
});

describe("step 2: per-IP request rate (30 / 60 s, 600 / 24 h)", () => {
  it("30 requests pass step 2, the 31st → 429 too_many_requests; another IP unaffected; free at +60 s", async () => {
    const t = await startTestRelay();
    try {
      for (let i = 0; i < 30; i++)
        assertError(await t.submit(garbageTx, "198.51.100.1"), 400, "invalid_transaction");
      const r = await t.submit(garbageTx, "198.51.100.1");
      assertError(r, 429, "too_many_requests");
      assertError(await t.submit(garbageTx, "198.51.100.2"), 400, "invalid_transaction");
      t.clock.advanceSeconds(59);
      assertError(await t.submit(garbageTx, "198.51.100.1"), 429, "too_many_requests");
      t.clock.advanceSeconds(1);
      assertError(await t.submit(garbageTx, "198.51.100.1"), 400, "invalid_transaction");
    } finally {
      await t.close();
    }
  });

  it("step 2 runs before step 3+: a valid tx from a limited IP is 429 and never simulated", async () => {
    const t = await startTestRelay();
    try {
      for (let i = 0; i < 30; i++) await t.submit(garbageTx, "198.51.100.3");
      const tx = userSigned(flow.buy(EXTERNAL.publicKey, MA, POOL_A, "yes", 20_000_000n), EXTERNAL);
      assertError(await t.submit(tx, "198.51.100.3"), 429, "too_many_requests");
      assert.equal(t.chain.count("simulateTransaction"), 0);
    } finally {
      await t.close();
    }
  });

  it("step-1 refusals do not count toward step 2", async () => {
    const t = await startTestRelay();
    try {
      for (let i = 0; i < 40; i++)
        assertError(
          await http(t.port, "POST", "/submit", "{}", {
            ...JSON_CT,
            "x-forwarded-for": "198.51.100.4",
          }),
          400,
          "bad_request",
        );
      assertError(await t.submit(garbageTx, "198.51.100.4"), 400, "invalid_transaction");
    } finally {
      await t.close();
    }
  });

  it("600 per 24 h: the 601st request in a day → 429 even when spread out; free 24 h after the first", async () => {
    const t = await startTestRelay();
    try {
      for (let i = 0; i < 600; i++) {
        assertError(await t.submit(garbageTx, "198.51.100.5"), 400, "invalid_transaction");
        t.clock.advanceSeconds(3); // ≤ 20 per 60 s, never the short window
      }
      assertError(await t.submit(garbageTx, "198.51.100.5"), 429, "too_many_requests");
      t.clock.advanceSeconds(86_400 - 600 * 3);
      assertError(await t.submit(garbageTx, "198.51.100.5"), 400, "invalid_transaction");
    } finally {
      await t.close();
    }
  });
});

describe("GET /info", () => {
  it("fee payer, cluster, program, caps and limits", async () => {
    const t = await startTestRelay({ settings: { maxCuPrice: 1234, maxSlippageBps: 100 } });
    try {
      const r = await http(t.port, "GET", "/info");
      assert.equal(r.status, 200, r.text);
      assert.equal(r.body.fee_payer, RELAY.publicKey.toBase58());
      assert.equal(r.body.cluster, "localnet");
      assert.equal(r.body.program_id, PROGRAM_ID.toBase58());
      assert.equal(
        r.body.max_cu_limit,
        1_400_000,
        "the submitted-limit cap the relay accepts (ruling 30)",
      );
      assert.equal(r.body.max_cu_price_micro_lamports, 1234, "the configured RELAY_MAX_CU_PRICE");
      assert.equal(
        r.body.max_slippage_bps,
        100,
        "ruling 28: the configured RELAY_MAX_SLIPPAGE_BPS",
      );
      assert.equal(typeof r.body.limits, "object");
      assert.notEqual(r.body.limits, null);
    } finally {
      await t.close();
    }
  });
});

describe("GET /health", () => {
  it("200 with balance, 24 h spend and the cap", async () => {
    const t = await startTestRelay({ settings: { dailyCapLamports: 300_000_000 } });
    try {
      const r = await http(t.port, "GET", "/health");
      assert.equal(r.status, 200, r.text);
      assert.equal(r.body.ok, true);
      assert.equal(Number(r.body.fee_payer_lamports), t.chain.relayLamports);
      assert.equal(Number(r.body.spent_24h_lamports), 0);
      assert.equal(Number(r.body.daily_cap_lamports), 300_000_000);
    } finally {
      await t.close();
    }
  });

  it("503 {ok:false, reason} below RELAY_MIN_LAMPORTS", async () => {
    const t = await startTestRelay();
    try {
      t.chain.relayLamports = 49_999_999;
      const r = await http(t.port, "GET", "/health");
      assert.equal(r.status, 503, r.text);
      assert.equal(r.body.ok, false);
      assert.equal(typeof r.body.reason, "string");
    } finally {
      await t.close();
    }
  });

  it("503 when the RPC is down", async () => {
    const t = await startTestRelay();
    try {
      for (const m of ["getBalance", "getAccountInfo", "getMultipleAccounts"])
        t.chain.fail.set(m, "http");
      const r = await http(t.port, "GET", "/health");
      assert.equal(r.status, 503, r.text);
      assert.equal(r.body.ok, false);
    } finally {
      await t.close();
    }
  });

  it("own bucket: 60 per 600 s per IP, the 61st → 429; /submit's bucket is untouched", async () => {
    const t = await startTestRelay();
    try {
      const h = () =>
        http(t.port, "GET", "/health", undefined, { "x-forwarded-for": "198.51.100.40" });
      for (let i = 0; i < 60; i++) assert.equal((await h()).status, 200, `#${i + 1}`);
      assertError(await h(), 429, "too_many_requests");
      assertError(await t.submit(garbageTx, "198.51.100.40"), 400, "invalid_transaction");
      t.clock.advanceSeconds(600);
      assert.equal((await h()).status, 200);
    } finally {
      await t.close();
    }
  });
});
