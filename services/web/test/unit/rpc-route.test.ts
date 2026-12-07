// docs/webapp.md §3.6 over HTTP (W2, W3): POST /api/rpc forwards allowed requests to RPC_URL through
// the injected `rpcFetch` (a fake upstream on 127.0.0.1), caps the body at 8 KB, refuses batches,
// rate-limits per client IP with the injected clock, caps in-flight requests at 8, maps every upstream
// failure to a generic 502, redacts node errors, and never leaks the upstream URL, host or key in a
// response body, header or log line.
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { redirectingFetch } from "../../../common/test/helpers/rpc-stub.ts";
import {
  type FakeUpstream,
  RPC_URL_WITH_KEY,
  SECRET_KEY,
  TestClock,
  UPSTREAM_HOST,
  plainChain,
  http,
  postJson,
  startFakeUpstream,
  startTestWeb,
  type Reply,
  type TestWeb,
} from "../helpers/web.ts";
import { legacyTx, powIx, systemIx } from "../helpers/tx.ts";

let ipCounter = 1;
function freshIp(): string {
  ipCounter++;
  return `198.51.${Math.floor(ipCounter / 250)}.${(ipCounter % 250) + 1}`;
}
function rpc(
  port: number,
  body: unknown,
  ip = freshIp(),
  headers: Record<string, string> = {},
): Promise<Reply> {
  return postJson(port, "/api/rpc", body, { "x-forwarded-for": ip, ...headers });
}
const getSlot = (id: unknown = 1) => ({ jsonrpc: "2.0", id, method: "getSlot" });
const sendTx = (id = 1) => ({
  jsonrpc: "2.0",
  id,
  method: "sendTransaction",
  params: [legacyTx([powIx()]), { encoding: "base64" }],
});
const simTx = (id = 1) => ({ ...sendTx(id), method: "simulateTransaction" });

function assertNoLeak(text: string, where: string): void {
  for (const s of [SECRET_KEY, UPSTREAM_HOST, "api-key", "helius"]) {
    assert.ok(!text.includes(s), `${where} leaks ${s}: ${text.slice(0, 300)}`);
  }
}
function assertReplyNoLeak(r: Reply): void {
  assertNoLeak(r.text, "body");
  assertNoLeak(JSON.stringify(r.headers), "headers");
}
function assertGeneric502(r: Reply, id: unknown): void {
  assert.equal(r.status, 502, r.text);
  assert.deepEqual(r.json, {
    jsonrpc: "2.0",
    id,
    error: { code: -32000, message: "upstream unavailable" },
  });
  assertReplyNoLeak(r);
}

describe("POST /api/rpc", () => {
  let up: FakeUpstream;
  let upForClose: FakeUpstream | undefined;
  let web: TestWeb | undefined;
  let clock: TestClock;
  // non-null views for the tests (before() assigns both or throws)
  let t: TestWeb;
  before(async () => {
    up = await startFakeUpstream();
    upForClose = up;
    clock = new TestClock();
    web = await startTestWeb({
      chain: await plainChain(),
      clock,
      env: { RPC_URL: RPC_URL_WITH_KEY, WEB_TRUST_PROXY: "1" },
      rpcFetch: redirectingFetch(up.url),
    });
    t = web;
  });
  after(async () => {
    // close the fake upstream even when startTestWeb threw, so the file never hangs
    try {
      await web?.close();
    } finally {
      await upForClose?.close();
    }
  });
  const reset = () => {
    up.requests.length = 0;
    up.reply = (r) => ({ kind: "json", body: { jsonrpc: "2.0", id: r.id, result: 4242 } });
  };

  it("forwards an allowed request to RPC_URL (path and query kept) and passes the 200 JSON through unchanged", async () => {
    reset();
    const reply = {
      jsonrpc: "2.0",
      id: 9,
      result: { context: { slot: 5 }, value: 77 },
      extra: "kept",
    };
    up.reply = () => ({ kind: "json", body: reply });
    const r = await rpc(t.port, {
      jsonrpc: "2.0",
      id: 9,
      method: "getBalance",
      params: [legacyKey()],
    });
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(r.json, reply);
    assert.equal(up.requests.length, 1);
    assert.equal(up.requests[0]!.path, `/?api-key=${SECRET_KEY}`);
    assert.equal((JSON.parse(up.requests[0]!.body) as { method?: unknown }).method, "getBalance");
    assertReplyNoLeak(r);
  });

  it("does not copy upstream response headers", async () => {
    reset();
    up.reply = (r) => ({
      kind: "json",
      body: { jsonrpc: "2.0", id: r.id, result: 1 },
      headers: { "x-upstream-host": UPSTREAM_HOST, "x-api-key-echo": SECRET_KEY },
    });
    const r = await rpc(t.port, getSlot());
    assert.equal(r.status, 200);
    assertReplyNoLeak(r);
  });

  it("method not allowed → 400 -32601, never forwarded", async () => {
    reset();
    const r = await rpc(t.port, {
      jsonrpc: "2.0",
      id: 3,
      method: "getProgramAccounts",
      params: [],
    });
    assert.equal(r.status, 400, r.text);
    assert.equal((r.body.error as { code?: number } | undefined)?.code, -32601);
    assert.equal(up.requests.length, 0);
  });

  it("batch → 400, never forwarded", async () => {
    reset();
    const r = await rpc(t.port, [getSlot(1), getSlot(2)]);
    assert.equal(r.status, 400, r.text);
    assert.equal(up.requests.length, 0);
  });

  it("sendTransaction with a System instruction → 400, never forwarded", async () => {
    reset();
    const r = await rpc(t.port, {
      jsonrpc: "2.0",
      id: 1,
      method: "sendTransaction",
      params: [legacyTx([powIx(), systemIx()]), { encoding: "base64" }],
    });
    assert.equal(r.status, 400, r.text);
    assert.equal(up.requests.length, 0);
  });

  it("body of exactly 8192 bytes accepted, 8193 refused with 400 before forwarding", async () => {
    reset();
    const core = JSON.stringify(getSlot());
    const exact = core + " ".repeat(8192 - Buffer.byteLength(core));
    const r1 = await http(t.port, "POST", "/api/rpc", exact, {
      "content-type": "application/json",
      "x-forwarded-for": freshIp(),
    });
    assert.equal(r1.status, 200, r1.text);
    const r2 = await http(t.port, "POST", "/api/rpc", exact + " ", {
      "content-type": "application/json",
      "x-forwarded-for": freshIp(),
    });
    assert.equal(r2.status, 400, r2.text);
    assert.equal(up.requests.length, 1);
  });

  it("wrong content type → 400, not forwarded", async () => {
    reset();
    const r = await http(t.port, "POST", "/api/rpc", JSON.stringify(getSlot()), {
      "content-type": "text/plain",
      "x-forwarded-for": freshIp(),
    });
    assert.equal(r.status, 400);
    assert.equal(up.requests.length, 0);
  });

  it("GET /api/rpc → 405 method_not_allowed", async () => {
    const r = await http(t.port, "GET", "/api/rpc");
    assert.equal(r.status, 405);
    assert.equal(r.body.error, "method_not_allowed");
  });

  it("malformed JSON → 400", async () => {
    const r = await http(t.port, "POST", "/api/rpc", "{not json", {
      "content-type": "application/json",
      "x-forwarded-for": freshIp(),
    });
    assert.equal(r.status, 400);
  });

  it("upstream HTTP 500 → generic 502 (with the request id)", async () => {
    reset();
    up.reply = () => ({
      kind: "raw",
      status: 500,
      text: `boom at ${UPSTREAM_HOST} api-key=${SECRET_KEY}`,
    });
    assertGeneric502(await rpc(t.port, getSlot(11)), 11);
  });

  it("upstream HTTP 429 → generic 502", async () => {
    reset();
    up.reply = () => ({ kind: "raw", status: 429, text: "Too many requests" });
    assertGeneric502(await rpc(t.port, getSlot("abc")), "abc");
  });

  it("upstream 200 non-JSON → generic 502", async () => {
    reset();
    up.reply = () => ({ kind: "raw", status: 200, text: `<html>${UPSTREAM_HOST}</html>` });
    assertGeneric502(await rpc(t.port, getSlot(12)), 12);
  });

  it("upstream 200 JSON over 1 MB → generic 502", async () => {
    reset();
    up.reply = (r) => ({
      kind: "json",
      body: { jsonrpc: "2.0", id: r.id, result: "x".repeat(1024 * 1024 + 10) },
    });
    assertGeneric502(await rpc(t.port, getSlot(13)), 13);
  });

  it("upstream JSON-RPC error is passed through with the key, host and 'api-key' redacted", async () => {
    reset();
    up.reply = (r) => ({
      kind: "json",
      body: {
        jsonrpc: "2.0",
        id: r.id,
        error: {
          code: -32002,
          message: `Transaction simulation failed at https://${UPSTREAM_HOST}/?api-key=${SECRET_KEY}`,
          data: { note: `host ${UPSTREAM_HOST} key ${SECRET_KEY} api-key` },
        },
      },
    });
    const r = await rpc(t.port, simTx(14));
    assert.equal(r.status, 200, r.text);
    const err = (r.json as { error: { code: number; message: string } }).error;
    assert.equal(err.code, -32002);
    assert.ok(err.message.startsWith("Transaction simulation failed at "), err.message);
    assert.ok(r.text.includes("[redacted]"), r.text);
    assertReplyNoLeak(r);
  });

  it("network error → generic 502", async () => {
    const t2 = await startTestWeb({
      chain: await plainChain(),
      env: { RPC_URL: RPC_URL_WITH_KEY },
      rpcFetch: () =>
        Promise.reject(new Error(`getaddrinfo ENOTFOUND ${UPSTREAM_HOST} ${SECRET_KEY}`)),
    });
    try {
      assertGeneric502(await rpc(t2.port, getSlot(15)), 15);
      for (const line of t2.log.lines) assertNoLeak(line, "log");
    } finally {
      await t2.close();
    }
  });

  it("at most 16 upstream requests in flight; the 17th → 503 -32005 busy", async () => {
    reset();
    up.reply = () => ({ kind: "hang" });
    const pending = Array.from({ length: 16 }, (_, i) => rpc(t.port, getSlot(100 + i)));
    // wait until all 16 reached the upstream
    for (let i = 0; i < 300 && up.requests.length < 16; i++)
      await new Promise((r) => setTimeout(r, 10));
    assert.equal(up.requests.length, 16);
    const extra = await rpc(t.port, getSlot(200));
    assert.equal(extra.status, 503, extra.text);
    assert.equal((extra.json as { error?: { code?: number } }).error?.code, -32005);
    assert.equal(up.requests.length, 16);
    up.releaseHanging();
    await Promise.all(pending);
  });

  it("per IP: 6 in flight (3-4 tabs and a bet); the 7th from that IP → 503 busy, another IP still passes", async () => {
    reset();
    up.reply = () => ({ kind: "hang" });
    const ip = freshIp();
    const pending = Array.from({ length: 6 }, (_, i) => rpc(t.port, getSlot(300 + i), ip));
    for (let i = 0; i < 300 && up.requests.length < 6; i++)
      await new Promise((r) => setTimeout(r, 10));
    assert.equal(up.requests.length, 6);
    const seventh = await rpc(t.port, getSlot(400), ip);
    assert.equal(seventh.status, 503, seventh.text);
    assert.equal((seventh.json as { error?: { code?: number } }).error?.code, -32005);
    const other = rpc(t.port, getSlot(401));
    const count = (): number => up.requests.length;
    for (let i = 0; i < 300 && count() < 7; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(up.requests.length, 7);
    up.releaseHanging();
    await Promise.all([...pending, other]);
  });

  it("per-IP rate: 900 requests / 300 s, the 901st → 429 -32029 'rate limited'; ok again after the window", async () => {
    reset();
    const ip = freshIp();
    for (let i = 0; i < 900; i++) {
      const r = await rpc(t.port, getSlot(i), ip);
      assert.equal(r.status, 200, `request ${i}: ${r.text}`);
    }
    const r = await rpc(t.port, getSlot(901), ip);
    assert.equal(r.status, 429, r.text);
    assert.deepEqual((r.json as { error: unknown }).error, {
      code: -32029,
      message: "rate limited",
    });
    assert.equal(up.requests.length, 900);
    // another IP is not affected
    assert.equal((await rpc(t.port, getSlot(1))).status, 200);
    clock.advanceSeconds(300);
    assert.equal((await rpc(t.port, getSlot(902), ip)).status, 200);
  });

  it("sendTransaction 30 / 600 s per IP; the 31st → 429 -32029", async () => {
    reset();
    const ip = freshIp();
    for (let i = 0; i < 30; i++)
      assert.equal((await rpc(t.port, sendTx(i), ip)).status, 200, `send ${i}`);
    const r = await rpc(t.port, sendTx(31), ip);
    assert.equal(r.status, 429, r.text);
    assert.equal((r.json as { error: { code: number } }).error.code, -32029);
    // other methods still pass for that IP
    assert.equal((await rpc(t.port, getSlot(), ip)).status, 200);
    clock.advanceSeconds(599);
    assert.equal((await rpc(t.port, sendTx(32), ip)).status, 429);
    clock.advanceSeconds(1);
    assert.equal((await rpc(t.port, sendTx(33), ip)).status, 200);
  });

  it("simulateTransaction 60 / 600 s per IP; the 61st → 429", async () => {
    reset();
    const ip = freshIp();
    for (let i = 0; i < 60; i++)
      assert.equal((await rpc(t.port, simTx(i), ip)).status, 200, `sim ${i}`);
    assert.equal((await rpc(t.port, simTx(61), ip)).status, 429);
  });

  it("no log line contains the key, host, 'api-key', or a request body", async () => {
    reset();
    await rpc(t.port, sendTx(77));
    const tx = sendTx().params[0] as string;
    for (const line of t.log.lines) {
      assertNoLeak(line, "log");
      assert.ok(!line.includes(tx.slice(0, 40)), `log has the transaction: ${line}`);
    }
    const recs = t.log.records().filter((r) => r.method === "sendTransaction");
    assert.ok(recs.length > 0, "a log line names the method");
  });
});

describe("POST /api/rpc upstream timeout (10 s)", () => {
  it("a hanging upstream → generic 502 after ~10 s", async () => {
    const up = await startFakeUpstream();
    up.reply = () => ({ kind: "hang" });
    let t: TestWeb | undefined;
    try {
      t = await startTestWeb({
        chain: await plainChain(),
        env: { RPC_URL: RPC_URL_WITH_KEY },
        rpcFetch: redirectingFetch(up.url),
      });
      const started = Date.now();
      const r = await rpc(t.port, getSlot(21));
      const took = Date.now() - started;
      assertGeneric502(r, 21);
      assert.ok(took >= 9_000 && took < 20_000, `took ${took} ms`);
    } finally {
      try {
        await t?.close();
      } finally {
        await up.close();
      }
    }
  });
});

function legacyKey(): string {
  return "4Nd1mBQtrMJVYVfKf2PJy9NZUZdTAsp7D4xWLs4gDB4T";
}
