// docs/oracle.md §13 (inbox pages, token, CSRF, limits), §14.4 (server, env, XFF) and §16.
// The server binds 127.0.0.1 on an ephemeral port; the clock, store and notifier are injected.
import { describe, it, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  A4_KEYS,
  HOUR,
  NOW,
  ORIGIN,
  edit,
  fullReport,
  heartbeat,
  pickFields,
  readingFields,
  report,
  utcMinute,
} from "../../helpers/powscout.ts";
import {
  getNonce,
  nonceFrom,
  postForm,
  postJson,
  request,
  sha256hex,
  startTestServer,
  submitForm,
  type HttpResult,
  assertSecurityHeaders,
  acceptedId,
  jsonPaddedTo,
  type StartOpts,
  type TestServer,
} from "../../helpers/http.ts";
import { DEFAULT_LIMITS } from "../../../src/inbox/ratelimit.ts";

async function start(t: TestContext, o: StartOpts = {}): Promise<TestServer> {
  const ts = await startTestServer(o);
  t.after(() => ts.close());
  return ts;
}

describe("pages", () => {
  for (const page of ["report", "pick", "crosscheck"]) {
    it(`GET /in/<secret>/${page} serves the plain form with token, report and a nonce`, async (t) => {
      const ts = await start(t);
      const r = await request({ port: ts.port, path: ts.path(page) });
      assert.equal(r.status, 200);
      assert.match(String(r.headers["content-type"]), /^text\/html; charset=utf-8/i);
      assertSecurityHeaders(r);
      assert.match(r.body, /<form\b[^>]*method="post"/i);
      assert.match(r.body, /<input\b[^>]*name="token"/);
      assert.match(r.body, /<textarea\b[^>]*name="report"/);
      assert.ok(nonceFrom(r.body).length >= 16);
      assert.ok(!/<script/i.test(r.body), "no JavaScript");
    });
  }

  it("every GET gets a fresh nonce", async (t) => {
    const ts = await start(t);
    assert.notEqual(await getNonce(ts), await getNonce(ts));
  });

  it("the individual-fields view has one input per Appendix A key", async (t) => {
    const ts = await start(t);
    const r = await request({ port: ts.port, path: `${ts.path()}?view=fields` });
    assert.equal(r.status, 200);
    for (const k of A4_KEYS) {
      assert.match(r.body, new RegExp(`<(input|select|textarea)\\b[^>]*name="${k}"`), `field ${k}`);
    }
    assert.match(r.body, /<input\b[^>]*name="token"/);
    nonceFrom(r.body);
  });

  it("PUT on a real page is 405; on any other path it is 404", async (t) => {
    const ts = await start(t);
    const a = await request({ port: ts.port, method: "PUT", path: ts.path() });
    assert.equal(a.status, 405);
    assertSecurityHeaders(a);
    const b = await request({ port: ts.port, method: "PUT", path: "/in/nope/report" });
    assert.equal(b.status, 404);
  });
});

describe("404: a wrong secret is indistinguishable from any unknown path", () => {
  it("same status, body and headers for every miss", async (t) => {
    const ts = await start(t);
    const wrong = randomBytes(32).toString("base64url");
    const s = ts.secret;
    const misses: {
      method?: string;
      path: string;
      headers?: Record<string, string>;
      body?: string;
    }[] = [
      { path: "/" },
      { path: "/in" },
      { path: "/in/" },
      { path: "/robots.txt" },
      { path: `/in/${wrong}/report` },
      { path: `/in/${wrong}/report?view=fields` },
      { path: `/in/${s.slice(0, -1)}/report` },
      { path: `/in/${s}x/report` },
      { path: `/in/${s.toUpperCase() === s ? s.toLowerCase() : s.toUpperCase()}/report` },
      { path: `/in/${s}` },
      { path: `/in/${s}/` },
      { path: `/in/${s}/nope` },
      { path: `/in/${s}/report/extra` },
      { path: `/${s}/report` },
      {
        method: "POST",
        path: `/in/${wrong}/report`,
        headers: { "Content-Type": "application/json", Origin: "https://evil.example" },
        body: JSON.stringify({ token: ts.token, report: fullReport() }),
      },
    ];
    const results: HttpResult[] = [];
    for (const m of misses) results.push(await request({ port: ts.port, ...m }));
    const shape = (r: HttpResult) => ({
      status: r.status,
      body: r.body,
      headers: Object.fromEntries(
        Object.entries(r.headers).filter(
          ([k]) => !["date", "connection", "keep-alive"].includes(k),
        ),
      ),
    });
    const first = shape(results[0]!);
    assert.equal(first.status, 404);
    assertSecurityHeaders(results[0]!);
    for (let i = 1; i < results.length; i++) {
      assert.deepEqual(shape(results[i]!), first, `miss #${i} (${misses[i]!.path}) differs`);
    }
    assert.equal(ts.store.listSubmissions().length, 0);
    assert.ok(!results.some((r) => r.body.includes(s) || r.body.includes(wrong)));
  });
});

describe("form submissions", () => {
  it("accepted: shows id and block count; stores sender, source form, page, verbatim body", async (t) => {
    const ts = await start(t);
    const text = `Here you go:\r\n${fullReport().replace(/\n/g, "\r\n")}`;
    const r = await submitForm(ts, text, { headers: { Origin: ORIGIN } });
    assert.equal(r.status, 200);
    assertSecurityHeaders(r);
    const { id, blocks } = acceptedId(r);
    assert.equal(blocks, 3);
    const row = ts.store.getSubmission(id)!;
    assert.equal(row.sender, "powscout");
    assert.equal(row.source, "form");
    assert.equal(row.form, "report");
    assert.equal(row.status, "accepted");
    assert.equal(row.received_at, NOW);
    assert.equal(row.body, text);
    assert.equal(row.sha256, createHash("sha256").update(text, "utf8").digest("hex"));
    assert.ok(!r.body.includes(ts.token));
  });

  it("a heartbeat-only paste is accepted with 0 blocks", async (t) => {
    const ts = await start(t);
    const r = await submitForm(ts, heartbeat(NOW - HOUR));
    assert.equal(r.status, 200);
    assert.equal(acceptedId(r).blocks, 0);
    assert.equal(ts.store.listHeartbeats().length, 1);
  });

  for (const page of ["pick", "crosscheck"]) {
    it(`/${page} is an alias of /report (same parser), recorded as form "${page}"`, async (t) => {
      const ts = await start(t);
      const r = await submitForm(ts, report(pickFields()), { page });
      assert.equal(r.status, 200);
      assert.equal(ts.store.getSubmission(acceptedId(r).id)!.form, page);
    });
  }

  it("each sender has its own token; the row records which sender", async (t) => {
    const ts = await start(t);
    const r = await submitForm(ts, report(pickFields()), { token: ts.token2 });
    assert.equal(r.status, 200);
    assert.equal(ts.store.getSubmission(acceptedId(r).id)!.sender, "relay2");
  });

  it("rejected: 422 page lists every error by line and key, stores the raw text as rejected", async (t) => {
    const ts = await start(t);
    const text = report(edit(pickFields(), { rank: "4", country: "ita" }));
    const r = await submitForm(ts, text);
    assert.equal(r.status, 422);
    assertSecurityHeaders(r);
    assert.ok(r.body.includes("line 5, rank:"), r.body);
    assert.ok(r.body.includes("line 8, country:"), r.body);
    assert.ok(!r.body.includes(ts.token), "never echoes the token");
    const rows = ts.store.listSubmissions();
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.status, "rejected");
    assert.equal(rows[0]!.body, text);
    assert.deepEqual(ts.store.listBlocks(), []);
  });

  it("the rejected page escapes HTML from the submission", async (t) => {
    const ts = await start(t);
    const text = ["POWSCOUT REPORT v2", "type: PICK", "<script>alert(1)</script>: x", "END"].join(
      "\n",
    );
    const r = await submitForm(ts, text);
    assert.equal(r.status, 422);
    assert.ok(!/<script/i.test(r.body), r.body);
  });

  it("the fields view is serialised to Appendix A text in A.4 order and parsed the same way", async (t) => {
    const ts = await start(t);
    const nonce = await getNonce(ts);
    const entries: [string, string][] = [
      ["token", ts.token],
      ["nonce", nonce],
      ...pickFields().reverse(),
      ["settlement_value_now", ""],
      ["after_storm_total_cm", ""],
    ];
    const r = await request({
      port: ts.port,
      method: "POST",
      path: ts.path(),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(entries).toString(),
    });
    assert.equal(r.status, 200, r.body);
    const row = ts.store.getSubmission(acceptedId(r).id)!;
    assert.equal(row.body, report(pickFields()));
    assert.equal(row.source, "form");
  });

  it("a fields-view value containing a line break cannot inject lines", async (t) => {
    const ts = await start(t);
    const nonce = await getNonce(ts);
    const fields = Object.fromEntries(
      edit(pickFields(), { rank: "1", resort: "Cervinia\nrank: 2" }),
    );
    const r = await postForm(ts, { token: ts.token, nonce, ...fields });
    assert.ok(r.status === 400 || r.status === 422, `status ${r.status}`);
    assert.ok(ts.store.listSubmissions().every((s) => s.status === "rejected"));
    assert.deepEqual(ts.store.listBlocks(), []);
  });
});

describe("token", () => {
  it("missing token: 403, nothing stored, nothing notified", async (t) => {
    const ts = await start(t);
    const nonce = await getNonce(ts);
    const r = await postForm(ts, { nonce, report: fullReport() });
    assert.equal(r.status, 403);
    assertSecurityHeaders(r);
    assert.equal(ts.store.listSubmissions().length, 0);
    assert.deepEqual(ts.notifier.sent, []);
  });

  it("wrong token: 403, never echoed, nothing stored", async (t) => {
    const ts = await start(t);
    const bad = randomBytes(32).toString("base64url");
    const r = await submitForm(ts, fullReport(), { token: bad });
    assert.equal(r.status, 403);
    assert.ok(!r.body.includes(bad));
    assert.equal(ts.store.listSubmissions().length, 0);
  });

  it("the token's sha256 is not a token", async (t) => {
    const ts = await start(t);
    const r = await submitForm(ts, fullReport(), { token: sha256hex(ts.token) });
    assert.equal(r.status, 403);
  });

  it("a token differing only in case or by a trailing character is refused", async (t) => {
    const ts = await start(t);
    const flipped =
      ts.token.toUpperCase() === ts.token ? ts.token.toLowerCase() : ts.token.toUpperCase();
    assert.equal((await submitForm(ts, fullReport(), { token: flipped })).status, 403);
    assert.equal((await submitForm(ts, fullReport(), { token: `${ts.token}x` })).status, 403);
    assert.equal(
      (await submitForm(ts, fullReport(), { token: ts.token.slice(0, -1) })).status,
      403,
    );
  });

  it("the token is never stored, in any database file", async (t) => {
    const ts = await start(t);
    await submitForm(ts, fullReport());
    await submitForm(ts, "junk");
    await postJson(ts, { token: ts.token, report: fullReport() });
    for (const f of readdirSync(ts.dir)) {
      const bytes = readFileSync(join(ts.dir, f)).toString("latin1");
      assert.ok(!bytes.includes(ts.token), `token found in ${f}`);
    }
  });
});

describe("form nonce (CSRF): HMAC-signed, 2 h expiry, accepted once", () => {
  it("missing nonce: 403, nothing stored", async (t) => {
    const ts = await start(t);
    const r = await postForm(ts, { token: ts.token, report: fullReport() });
    assert.equal(r.status, 403);
    assert.equal(ts.store.listSubmissions().length, 0);
  });

  it("a nonce is accepted once", async (t) => {
    const ts = await start(t);
    const nonce = await getNonce(ts);
    assert.equal(
      (await postForm(ts, { token: ts.token, nonce, report: fullReport() })).status,
      200,
    );
    const again = await postForm(ts, { token: ts.token, nonce, report: fullReport() });
    assert.equal(again.status, 403);
    assert.equal(ts.store.listSubmissions().length, 1);
  });

  it("a tampered nonce is refused", async (t) => {
    const ts = await start(t);
    const nonce = await getNonce(ts);
    const i = Math.floor(nonce.length / 2);
    const tampered = nonce.slice(0, i) + (nonce[i] === "A" ? "B" : "A") + nonce.slice(i + 1);
    assert.equal(
      (await postForm(ts, { token: ts.token, nonce: tampered, report: fullReport() })).status,
      403,
    );
  });

  it("a made-up nonce is refused", async (t) => {
    const ts = await start(t);
    const nonce = randomBytes(48).toString("base64url");
    assert.equal(
      (await postForm(ts, { token: ts.token, nonce, report: fullReport() })).status,
      403,
    );
  });

  it("a nonce signed with another key is refused", async (t) => {
    const other = await start(t);
    const nonce = await getNonce(other);
    const ts = await start(t, { secret: other.secret, token: other.token });
    assert.equal(
      (await postForm(ts, { token: ts.token, nonce, report: fullReport() })).status,
      403,
    );
  });

  it("exactly 2 h old: accepted", async (t) => {
    const ts = await start(t);
    const nonce = await getNonce(ts);
    ts.clock.t += 2 * HOUR;
    const rep = report(edit(pickFields(), { run_time_utc: utcMinute(ts.clock.t - HOUR) }));
    assert.equal((await postForm(ts, { token: ts.token, nonce, report: rep })).status, 200);
  });

  it("2 h + 1 ms old: refused", async (t) => {
    const ts = await start(t);
    const nonce = await getNonce(ts);
    ts.clock.t += 2 * HOUR + 1;
    const rep = heartbeat(ts.clock.t - HOUR);
    assert.equal((await postForm(ts, { token: ts.token, nonce, report: rep })).status, 403);
    assert.equal(ts.store.listSubmissions().length, 0);
  });

  it("a nonce stays valid across a restart, and a used one stays used", async (t) => {
    const a = await startTestServer();
    const n1 = await getNonce(a);
    const n2 = await getNonce(a);
    assert.equal(
      (await postForm(a, { token: a.token, nonce: n1, report: fullReport() })).status,
      200,
    );
    await a.close();
    const b = await start(t, {
      dbPath: a.dbPath,
      secret: a.secret,
      token: a.token,
      nonceKey: a.nonceKey,
      clock: a.clock,
    });
    assert.equal(
      (await postForm(b, { token: b.token, nonce: n1, report: fullReport() })).status,
      403,
    );
    assert.equal(
      (await postForm(b, { token: b.token, nonce: n2, report: fullReport() })).status,
      200,
    );
  });

  it("JSON submissions need no nonce", async (t) => {
    const ts = await start(t);
    assert.equal((await postJson(ts, { token: ts.token, report: fullReport() })).status, 200);
  });
});

describe("Origin / Referer", () => {
  const ok: Record<string, string>[] = [
    {},
    { Origin: ORIGIN },
    { Referer: `${ORIGIN}/in/x/report` },
    { Origin: ORIGIN, Referer: `${ORIGIN}/` },
  ];
  const bad: Record<string, string>[] = [
    { Origin: "https://evil.example" },
    { Origin: "null" },
    { Origin: "http://pow.markets" },
    { Origin: "https://pow.markets:8443" },
    { Origin: "https://pow.markets.evil.example" },
    { Referer: "https://pow.markets.evil.example/in/x" },
    { Referer: "https://evil.example/https://pow.markets/" },
    { Origin: ORIGIN, Referer: "https://evil.example/" },
  ];
  for (const h of ok) {
    it(`accepted with ${JSON.stringify(h)}`, async (t) => {
      const ts = await start(t);
      assert.equal((await submitForm(ts, fullReport(), { headers: h })).status, 200);
      assert.equal(
        (await postJson(ts, { token: ts.token, report: fullReport() }, { headers: h })).status,
        200,
      );
    });
  }
  for (const h of bad) {
    it(`403 with ${JSON.stringify(h)} (form and JSON), nothing stored`, async (t) => {
      const ts = await start(t);
      const f = await submitForm(ts, fullReport(), { headers: h });
      assert.equal(f.status, 403);
      assertSecurityHeaders(f);
      assert.equal(
        (await postJson(ts, { token: ts.token, report: fullReport() }, { headers: h })).status,
        403,
      );
      assert.equal(ts.store.listSubmissions().length, 0);
    });
  }
});

describe("content types", () => {
  it("accepts a charset parameter on both types", async (t) => {
    const ts = await start(t);
    const nonce = await getNonce(ts);
    const f = await postForm(
      ts,
      { token: ts.token, nonce, report: fullReport() },
      { contentType: "application/x-www-form-urlencoded; charset=UTF-8" },
    );
    assert.equal(f.status, 200);
    const j = await postJson(
      ts,
      { token: ts.token, report: fullReport() },
      { contentType: "application/json; charset=utf-8" },
    );
    assert.equal(j.status, 200);
  });

  for (const ct of [
    "text/plain",
    "multipart/form-data; boundary=x",
    "application/xml",
    "application/json-patch+json",
    "text/html",
  ]) {
    it(`415 for ${ct}`, async (t) => {
      const ts = await start(t);
      const r = await postJson(ts, { token: ts.token, report: fullReport() }, { contentType: ct });
      assert.equal(r.status, 415);
      assertSecurityHeaders(r);
      assert.equal(ts.store.listSubmissions().length, 0);
    });
  }

  it("415 without a Content-Type", async (t) => {
    const ts = await start(t);
    const r = await request({
      port: ts.port,
      method: "POST",
      path: ts.path(),
      body: JSON.stringify({ token: ts.token, report: fullReport() }),
    });
    assert.equal(r.status, 415);
  });
});

describe("JSON {token, report}", () => {
  it("accepted: 200 JSON {status, id, blocks}; source json", async (t) => {
    const ts = await start(t);
    const r = await postJson(ts, { token: ts.token, report: fullReport() });
    assert.equal(r.status, 200);
    assert.match(String(r.headers["content-type"]), /^application\/json/);
    assertSecurityHeaders(r);
    const o = JSON.parse(r.body) as { status: string; id: number; blocks: number };
    assert.equal(o.status, "accepted");
    assert.equal(o.blocks, 3);
    const row = ts.store.getSubmission(o.id)!;
    assert.equal(row.source, "json");
    assert.equal(row.body, fullReport());
    assert.ok(!r.body.includes(ts.token));
  });

  it("rejected: 422 JSON {status, id, errors[{line, key, message}]}", async (t) => {
    const ts = await start(t);
    const r = await postJson(ts, {
      token: ts.token,
      report: report(edit(pickFields(), { rank: "0" })),
    });
    assert.equal(r.status, 422);
    const o = JSON.parse(r.body) as {
      status: string;
      id: number;
      errors: { line: number; key: string | null; message: string }[];
    };
    assert.equal(o.status, "rejected");
    assert.ok(
      o.errors.some((e) => e.line === 5 && e.key === "rank" && typeof e.message === "string"),
    );
    assert.equal(ts.store.getSubmission(o.id)!.status, "rejected");
    assert.ok(!r.body.includes(ts.token));
  });

  it("the same parser as the form (6 h rule, not the relayed 48 h)", async (t) => {
    const ts = await start(t);
    const old = report(edit(pickFields(), { run_time_utc: utcMinute(NOW - 7 * HOUR) }));
    assert.equal((await postJson(ts, { token: ts.token, report: old })).status, 422);
  });

  it("missing or wrong token: 403", async (t) => {
    const ts = await start(t);
    assert.equal((await postJson(ts, { report: fullReport() })).status, 403);
    assert.equal((await postJson(ts, { token: "x", report: fullReport() })).status, 403);
    assert.equal(ts.store.listSubmissions().length, 0);
  });

  for (const [label, body] of [
    ["malformed JSON", "{not json"],
    ["an array", "[]"],
    ["report not a string", JSON.stringify({ token: "t", report: 5 })],
    ["token not a string", JSON.stringify({ token: 5, report: "x" })],
  ] as const) {
    it(`400 for ${label}`, async (t) => {
      const ts = await start(t);
      const b = label.startsWith("report") ? body.replace('"t"', JSON.stringify(ts.token)) : body;
      const r = await request({
        port: ts.port,
        method: "POST",
        path: ts.path(),
        headers: { "Content-Type": "application/json" },
        body: b,
      });
      assert.equal(r.status, 400);
      assert.equal(ts.store.listSubmissions().length, 0);
    });
  }
});

describe("body limit 64 KiB (R2); the 32 KiB report limit is the parser's", () => {
  it("a JSON body of exactly 65536 bytes is processed", async (t) => {
    const ts = await start(t);
    const r = await request({
      port: ts.port,
      method: "POST",
      path: ts.path(),
      headers: { "Content-Type": "application/json" },
      body: jsonPaddedTo(ts.token, fullReport(), 64 * 1024),
    });
    assert.equal(r.status, 200, r.body.slice(0, 300));
  });

  it("a JSON body of 65537 bytes: 413, nothing stored, nothing notified", async (t) => {
    const ts = await start(t);
    const r = await request({
      port: ts.port,
      method: "POST",
      path: ts.path(),
      headers: { "Content-Type": "application/json" },
      body: jsonPaddedTo(ts.token, fullReport(), 64 * 1024 + 1),
    });
    assert.equal(r.status, 413);
    assertSecurityHeaders(r);
    assert.equal(ts.store.listSubmissions().length, 0);
    assert.deepEqual(ts.notifier.sent, []);
  });

  it("a form body of 65537 bytes: 413, nothing stored", async (t) => {
    const ts = await start(t);
    const nonce = await getNonce(ts);
    const head = new URLSearchParams({ token: ts.token, nonce }).toString() + "&report=";
    const body = head + "x".repeat(64 * 1024 + 1 - head.length);
    const r = await request({
      port: ts.port,
      method: "POST",
      path: ts.path(),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
    });
    assert.equal(r.status, 413);
    assert.equal(ts.store.listSubmissions().length, 0);
  });

  it("a chunked body (no Content-Length) over 64 KiB: 413, nothing stored", async (t) => {
    const ts = await start(t);
    const r = await request({
      port: ts.port,
      method: "POST",
      path: ts.path(),
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: ts.token, report: "x".repeat(70_000) }),
      chunked: true,
    });
    assert.equal(r.status, 413);
    assert.equal(ts.store.listSubmissions().length, 0);
  });
});

describe("rate limits", () => {
  // Distinct bodies: identical JSON bodies on one UTC day are deduplicated (R13).
  let hbN = 0;
  const hb = (ts: TestServer) => `${heartbeat(ts.clock.t - HOUR)}\nnote ${hbN++}`;

  // §14: 80/81 per sender per day (was 30/31); 60/61 per IP per hour unchanged.
  // All requests come from one IP, so the clock moves on one hour every 50 requests (same UTC day)
  // to stay under the per-IP limit.
  it("the default limits are 80 per sender per day and 60 per IP per hour", () => {
    assert.deepEqual({ ...DEFAULT_LIMITS }, { perSenderPerDay: 80, perIpPerHour: 60 });
  });

  it("per sender: 80 submissions per UTC day accepted, the 81st is 429 and not stored", async (t) => {
    const ts = await start(t);
    ts.clock.t = Date.parse("2026-12-01T01:00:00Z");
    let sent = 0;
    const tick = () => {
      if (++sent % 50 === 0) ts.clock.t += HOUR;
    };
    for (let i = 0; i < 79; i++) {
      assert.equal(
        (await postJson(ts, { token: ts.token, report: hb(ts) })).status,
        200,
        `#${i + 1}`,
      );
      tick();
    }
    assert.equal(
      (await postJson(ts, { token: ts.token, report: "junk counts too" })).status,
      422,
      "#80",
    );
    tick();
    const r = await postJson(ts, { token: ts.token, report: hb(ts) });
    assert.equal(r.status, 429, "#81");
    assertSecurityHeaders(r);
    assert.equal(ts.store.listSubmissions().length, 80);
    assert.equal(
      (await postJson(ts, { token: ts.token2, report: hb(ts) })).status,
      200,
      "another sender",
    );
    ts.clock.t = Date.parse("2026-12-02T00:00:00Z");
    assert.equal(
      (await postJson(ts, { token: ts.token, report: hb(ts) })).status,
      200,
      "next UTC day",
    );
  });

  it("per sender: requests refused before the token check do not count", async (t) => {
    const ts = await start(t);
    ts.clock.t = Date.parse("2026-12-01T01:00:00Z");
    for (let i = 0; i < 5; i++) await postJson(ts, { token: "wrong", report: hb(ts) });
    for (let i = 0; i < 80; i++) {
      if (i === 50) ts.clock.t += HOUR; // keep under the per-IP limit (60/h)
      assert.equal(
        (await postJson(ts, { token: ts.token, report: hb(ts) })).status,
        200,
        `#${i + 1}`,
      );
    }
  });

  it("per IP: 60 requests per UTC hour, the 61st is 429; the next hour is fresh", async (t) => {
    const ts = await start(t);
    ts.clock.t = Date.parse("2026-12-01T10:00:00Z");
    for (let i = 0; i < 60; i++) {
      ts.clock.t += 59_000;
      assert.equal((await request({ port: ts.port, path: ts.path() })).status, 200, `#${i + 1}`);
    }
    ts.clock.t = Date.parse("2026-12-01T10:59:59.999Z");
    const r = await request({ port: ts.port, path: ts.path() });
    assert.equal(r.status, 429, "#61");
    assertSecurityHeaders(r);
    ts.clock.t = Date.parse("2026-12-01T11:00:00Z");
    assert.equal((await request({ port: ts.port, path: ts.path() })).status, 200);
  });

  it("per IP: every request counts, unknown paths and POSTs included", async (t) => {
    const ts = await start(t);
    for (let i = 0; i < 40; i++) await request({ port: ts.port, path: "/nope" });
    for (let i = 0; i < 20; i++) await postJson(ts, { token: "wrong", report: "x" });
    assert.equal((await request({ port: ts.port, path: ts.path() })).status, 429);
    assert.equal((await request({ port: ts.port, path: "/nope" })).status, 429);
  });

  it("counters persist across a restart", async (t) => {
    const a = await startTestServer();
    for (let i = 0; i < 60; i++) await request({ port: a.port, path: a.path() });
    await a.close();
    const b = await start(t, {
      dbPath: a.dbPath,
      secret: a.secret,
      token: a.token,
      nonceKey: a.nonceKey,
      clock: a.clock,
    });
    assert.equal((await request({ port: b.port, path: b.path() })).status, 429);
  });

  it("X-Forwarded-For from 127.0.0.1 is trusted: the client IP is its rightmost entry", async (t) => {
    const ts = await start(t);
    const xff = (v: string) => ({ "X-Forwarded-For": v });
    for (let i = 0; i < 60; i++) {
      const r = await request({
        port: ts.port,
        path: ts.path(),
        headers: xff("198.51.100.1, 203.0.113.9"),
      });
      assert.equal(r.status, 200, `#${i + 1}`);
    }
    assert.equal(
      (await request({ port: ts.port, path: ts.path(), headers: xff("203.0.113.9") })).status,
      429,
    );
    assert.equal(
      (await request({ port: ts.port, path: ts.path(), headers: xff("198.51.100.1") })).status,
      200,
    );
    assert.equal(
      (await request({ port: ts.port, path: ts.path(), headers: xff("203.0.113.10") })).status,
      200,
    );
    assert.equal(
      (await request({ port: ts.port, path: ts.path() })).status,
      200,
      "127.0.0.1 itself",
    );
  });

  it(
    "X-Forwarded-For from any other address is ignored",
    { skip: process.platform !== "linux" && "needs 127.0.0.2 as a local address (Linux)" },
    async (t) => {
      const ts = await start(t);
      for (let i = 0; i < 60; i++) {
        const r = await request({
          port: ts.port,
          path: ts.path(),
          localAddress: "127.0.0.2",
          headers: { "X-Forwarded-For": `203.0.113.${i}` },
        });
        assert.equal(r.status, 200, `#${i + 1}`);
      }
      const r = await request({
        port: ts.port,
        path: ts.path(),
        localAddress: "127.0.0.2",
        headers: { "X-Forwarded-For": "203.0.113.200" },
      });
      assert.equal(r.status, 429);
      assert.equal(
        (await request({ port: ts.port, path: ts.path() })).status,
        200,
        "127.0.0.1 unaffected",
      );
    },
  );

  it("limits are injectable", async (t) => {
    const ts = await start(t, { limits: { perIpPerHour: 3, perSenderPerDay: 1 } });
    assert.equal((await postJson(ts, { token: ts.token, report: hb(ts) })).status, 200);
    assert.equal((await postJson(ts, { token: ts.token, report: hb(ts) })).status, 429);
    assert.equal((await request({ port: ts.port, path: ts.path() })).status, 200);
    assert.equal((await request({ port: ts.port, path: ts.path() })).status, 429);
  });
});

describe("notifications and logs through the server", () => {
  it("an accepted PICK notifies pick_new; a rejected paste notifies inbox_rejected without token or body", async (t) => {
    const ts = await start(t);
    await submitForm(ts, report(pickFields(), readingFields()));
    assert.equal(ts.notifier.of("pick_new").length, 1);
    const canary = "BODYCANARY55";
    await submitForm(ts, report(edit(pickFields(), { rank: "9", notes: canary })));
    const rej = ts.notifier.of("inbox_rejected");
    assert.equal(rej.length, 1);
    const s = JSON.stringify(rej);
    assert.ok(!s.includes(ts.token));
    assert.ok(!s.includes(canary));
  });

  it("no log line ever contains the path secret, a token, a token hash, the nonce key or a nonce", async (t) => {
    const ts = await start(t);
    const nonce = await getNonce(ts);
    await postForm(ts, { token: ts.token, nonce, report: fullReport() });
    await postForm(ts, { token: ts.token, nonce, report: fullReport() });
    await submitForm(ts, "junk");
    await submitForm(ts, fullReport(), { token: ts.token2 });
    await postJson(ts, { token: `${ts.token}x`, report: fullReport() });
    await request({ port: ts.port, path: `/in/${ts.secret}/nope` });
    await request({ port: ts.port, method: "PUT", path: ts.path() });
    const all = ts.logLines.join("\n");
    for (const [name, v] of [
      ["secret", ts.secret],
      ["token", ts.token],
      ["token2", ts.token2],
      ["token hash", sha256hex(ts.token)],
      ["nonce key (hex)", ts.nonceKey.toString("hex")],
      ["nonce key (base64url)", ts.nonceKey.toString("base64url")],
      ["nonce", nonce],
    ] as const) {
      assert.ok(!all.includes(v), `${name} appears in the logs`);
    }
  });
});
