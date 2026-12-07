// docs/oracle.md §3.5 "Fetch rules" (HTTPS only, default CA validation, 30 s timeout, 5 MiB cap,
// redirects only to allowed_hosts (max 3), User-Agent exactly `PowMarketsOracle/1.0
// (+https://pow.markets)` on every request (D27), robots.txt honoured and re-checked daily, no
// cookies), §3.6 (never bypass), O12, §16 "Fetch" and "robots disallow stops fetching":
// oracle/src/fetch.ts with an injected fetch, clock and robots cache. Offline (§12.2).
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  assertTlsEnv,
  createFetcher,
  FETCH_TIMEOUT_MS,
  MAX_BODY_BYTES,
  MAX_REDIRECTS,
  memoryRobotsCache,
  ROBOTS_FAIL_TTL_MS,
  ROBOTS_TTL_MS,
  robotsAllowed,
  USER_AGENT,
  type FetchFn,
  type FetchOutcome,
  type RobotsCache,
} from "../../../src/fetch.ts";
import { installOfflineFetch, publicLookup, sha256hex } from "../../helpers/readers.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

const UA = "PowMarketsOracle/1.0 (+https://pow.markets)";
const HOST = "data.geo.admin.ch";
const PATH = "/ch.meteoschweiz.ogd-nime/zer/ogd-nime_zer_d_recent.csv";
const URL0 = `https://${HOST}${PATH}`;
const ROBOTS = `https://${HOST}/robots.txt`;
const ALLOWED = [HOST] as const;
const T0 = Date.parse("2026-11-30T08:30:00Z");
const CSV = "station_abbr;reference_timestamp;rre150d0;hns000d0;hto000d0\r\n";

type Handler = (url: string, init: RequestInit) => Response | Promise<Response>;
interface Call {
  url: string;
  init: RequestInit;
  headers: Headers;
}

function net(routes: Record<string, Handler>) {
  const calls: Call[] = [];
  const fn: FetchFn = (url, init) => {
    // URLs are compared in WHATWG form (host lower-cased, default port dropped).
    const u = new URL(url).href;
    calls.push({ url: u, init, headers: new Headers(init.headers) });
    const h = routes[u];
    if (h === undefined) return Promise.reject(new TypeError(`no route for ${u}`));
    try {
      return Promise.resolve(h(u, init));
    } catch (e) {
      return Promise.reject(e instanceof Error ? e : new Error(String(e)));
    }
  };
  return { fn, calls, urls: () => calls.map((c) => c.url) };
}

const ok =
  (body: string | Uint8Array = CSV, headers: Record<string, string> = {}) =>
  () =>
    new Response(typeof body === "string" ? body : new Uint8Array(body), {
      status: 200,
      headers: { "content-type": "text/csv", ...headers },
    });
const status =
  (code: number, headers: Record<string, string> = {}) =>
  () =>
    new Response(code === 204 || code === 304 ? null : "x", { status: code, headers });
const redirect = (code: number, location?: string) => () =>
  new Response(null, { status: code, headers: location === undefined ? {} : { location } });
const robots = (text: string) => () =>
  new Response(text, { status: 200, headers: { "content-type": "text/plain" } });
const robots404 = status(404, { "content-type": "text/html" });

function fetcher(
  fn: FetchFn,
  o: { now?: () => number; robots?: RobotsCache; timeoutMs?: number; maxBytes?: number } = {},
) {
  return createFetcher({
    fetch: fn,
    now: o.now ?? (() => T0),
    robots: o.robots ?? memoryRobotsCache(),
    lookup: publicLookup,
    ...(o.timeoutMs !== undefined ? { timeoutMs: o.timeoutMs } : {}),
    ...(o.maxBytes !== undefined ? { maxBytes: o.maxBytes } : {}),
  });
}

function okResponse(r: FetchOutcome) {
  assert.ok(r.ok, `expected ok, got ${JSON.stringify(r)}`);
  return r.response;
}
function errKind(r: FetchOutcome): string {
  if (r.ok) assert.fail(`expected a refusal, got ok (${r.response.final_url})`);
  assert.equal(typeof r.detail, "string");
  assert.equal("response" in r, false);
  return r.error;
}

describe("fetch: constants (§3.5, D27)", () => {
  it("the user agent, timeout, size cap, redirect cap and robots TTL", () => {
    assert.equal(USER_AGENT, UA);
    assert.equal(FETCH_TIMEOUT_MS, 30_000);
    assert.equal(MAX_BODY_BYTES, 5 * 1024 * 1024);
    assert.equal(MAX_REDIRECTS, 3);
    assert.equal(ROBOTS_TTL_MS, 24 * 60 * 60 * 1000);
  });
});

describe("fetch: a plain GET", () => {
  it("checks robots.txt, then fetches the target and returns a RawResponse", async () => {
    const n = net({
      [ROBOTS]: robots404,
      [URL0]: ok(CSV, {
        "content-length": String(CSV.length),
        date: "Mon, 30 Nov 2026 08:30:01 GMT",
        "last-modified": "Mon, 30 Nov 2026 07:20:33 GMT",
        etag: '"abc"',
        "x-amz-meta-sha256": "ff",
        "set-cookie": "s=1",
        server: "AmazonS3",
      }),
    });
    const r = okResponse(await fetcher(n.fn).get({ url: URL0 }, ALLOWED));
    assert.deepEqual(n.urls(), [ROBOTS, URL0]);
    assert.equal(r.url, URL0);
    assert.equal(r.final_url, URL0);
    assert.equal(r.status, 200);
    assert.deepEqual(r.headers, {
      "content-type": "text/csv",
      "content-length": String(CSV.length),
      date: "Mon, 30 Nov 2026 08:30:01 GMT",
      "last-modified": "Mon, 30 Nov 2026 07:20:33 GMT",
      etag: '"abc"',
    });
    assert.ok(r.body instanceof Uint8Array);
    assert.equal(Buffer.from(r.body).toString("latin1"), CSV);
    assert.equal(r.body_sha256, sha256hex(CSV));
    assert.match(r.body_sha256, /^[0-9a-f]{64}$/);
    assert.equal(r.fetched_at_ms, T0);
  });

  it("only the five header names, lower-cased, and only those present", async () => {
    const n = net({
      [ROBOTS]: robots404,
      [URL0]: () =>
        new Response("a", {
          status: 200,
          headers: { "Content-Type": "text/csv; charset=ISO-8859-1" },
        }),
    });
    const r = okResponse(await fetcher(n.fn).get({ url: URL0 }, ALLOWED));
    assert.deepEqual(r.headers, { "content-type": "text/csv; charset=ISO-8859-1" });
  });

  it("every request carries exactly the user agent, GET, manual redirects, a signal and no cookie", async () => {
    const n = net({
      [ROBOTS]: robots404,
      [URL0]: redirect(302, "/other.csv"),
      [`https://${HOST}/other.csv`]: () =>
        new Response(CSV, {
          status: 200,
          headers: { "content-type": "text/csv", "set-cookie": "a=b" },
        }),
    });
    const f = fetcher(n.fn);
    okResponse(await f.get({ url: URL0 }, ALLOWED));
    okResponse(await f.get({ url: URL0, accept: "text/csv" }, ALLOWED));
    assert.ok(n.calls.length >= 5);
    for (const c of n.calls) {
      assert.equal(c.headers.get("user-agent"), UA, c.url);
      assert.equal(c.init.method, "GET");
      assert.equal(c.init.redirect, "manual", c.url);
      assert.ok(c.init.signal instanceof AbortSignal, `${c.url} has no AbortSignal`);
      assert.equal(c.headers.get("cookie"), null);
      assert.equal(c.headers.get("authorization"), null);
      assert.equal(c.init.body ?? null, null);
    }
    const targets = n.calls.filter((c) => c.url !== ROBOTS);
    assert.equal(targets[0]!.headers.get("accept"), null, "no accept unless asked");
    const withAccept = targets.filter((c) => c.headers.get("accept") === "text/csv");
    assert.equal(withAccept.length, 2, "accept is sent on every hop of the second request");
  });

  it("a non-200 status is returned (the caller archives it; the parser says http)", async () => {
    for (const code of [404, 500, 503, 429, 204]) {
      const n = net({ [ROBOTS]: robots404, [URL0]: status(code) });
      const r = okResponse(await fetcher(n.fn).get({ url: URL0 }, ALLOWED));
      assert.equal(r.status, code);
    }
  });

  it("a thrown fetch is network", async () => {
    const n = net({
      [ROBOTS]: robots404,
      [URL0]: () => {
        throw new TypeError("fetch failed");
      },
    });
    assert.equal(errKind(await fetcher(n.fn).get({ url: URL0 }, ALLOWED)), "network");
  });

  it("fetched_at_ms is the wall clock when the final request is sent", async () => {
    let t = T0;
    let sentAt = -1;
    const n = net({
      [ROBOTS]: () => {
        t += 1000;
        return robots404();
      },
      [URL0]: redirect(301, "/final.csv"),
      [`https://${HOST}/final.csv`]: () => {
        sentAt = t;
        t += 5000;
        return ok()();
      },
    });
    const r = okResponse(await fetcher(n.fn, { now: () => t }).get({ url: URL0 }, ALLOWED));
    assert.notEqual(sentAt, -1);
    assert.equal(r.fetched_at_ms, sentAt);
  });
});

describe("fetch: scheme and hosts (§3.5, §3.9 Hosts, O12)", () => {
  const refused: [string, string][] = [
    [`http://${HOST}${PATH}`, "scheme"],
    [`ftp://${HOST}${PATH}`, "scheme"],
    [`https://example.org${PATH}`, "host"],
    [`https://evil.${HOST}${PATH}`, "host"],
    [`https://${HOST}.evil.org${PATH}`, "host"],
    [`https://geo.admin.ch${PATH}`, "host"],
    [`https://${HOST}:8443${PATH}`, "host"],
    [`https://user@${HOST}${PATH}`, "host"],
    [`https://user:pw@${HOST}${PATH}`, "host"],
    [`https://www.snow-forecast.com/`, "host"],
  ];
  for (const [url, kind] of refused)
    it(`${url} → ${kind}, nothing requested`, async () => {
      const n = net({});
      assert.equal(errKind(await fetcher(n.fn).get({ url }, ALLOWED)), kind);
      assert.equal(n.calls.length, 0);
    });

  it("an empty allowed list refuses everything", async () => {
    const n = net({});
    assert.equal(errKind(await fetcher(n.fn).get({ url: URL0 }, [])), "host");
    assert.equal(n.calls.length, 0);
  });

  it("case, an explicit :443 and one trailing dot are normalised (both sides)", async () => {
    for (const [url, allowed] of [
      [`https://DATA.GEO.ADMIN.CH${PATH}`, [HOST]],
      [`https://${HOST}:443${PATH}`, [HOST]],
      [`https://${HOST}.${PATH}`, [HOST]],
      [URL0, [`${HOST}.`]],
      [URL0, ["Data.Geo.Admin.Ch"]],
    ] as const) {
      const n = net({
        [ROBOTS]: robots404,
        [`https://${HOST}./robots.txt`]: robots404,
        [URL0]: ok(),
        [`https://${HOST}.${PATH}`]: ok(),
      });
      const r = await fetcher(n.fn).get({ url }, allowed);
      assert.ok(r.ok, `${url} with ${JSON.stringify(allowed)}: ${JSON.stringify(r)}`);
    }
  });
});

describe("fetch: redirects (only to allowed_hosts, max 3)", () => {
  it("a relative redirect on the same host is followed; final_url is the last URL", async () => {
    const n = net({
      [ROBOTS]: robots404,
      [URL0]: redirect(302, "/b.csv"),
      [`https://${HOST}/b.csv`]: ok(),
    });
    const r = okResponse(await fetcher(n.fn).get({ url: URL0 }, ALLOWED));
    assert.equal(r.url, URL0);
    assert.equal(r.final_url, `https://${HOST}/b.csv`);
    assert.equal(r.status, 200);
  });

  for (const code of [301, 302, 303, 307, 308])
    it(`${code} is a redirect`, async () => {
      const n = net({
        [ROBOTS]: robots404,
        [URL0]: redirect(code, `https://${HOST}/c.csv`),
        [`https://${HOST}/c.csv`]: ok(),
      });
      const r = okResponse(await fetcher(n.fn).get({ url: URL0 }, ALLOWED));
      assert.equal(r.final_url, `https://${HOST}/c.csv`);
    });

  it("a redirect to another allowed host is followed (its robots.txt is checked too)", async () => {
    const other = "data2.example.ch";
    const n = net({
      [ROBOTS]: robots404,
      [URL0]: redirect(302, `https://${other}/x.csv`),
      [`https://${other}/robots.txt`]: robots404,
      [`https://${other}/x.csv`]: ok(),
    });
    const r = okResponse(await fetcher(n.fn).get({ url: URL0 }, [HOST, other]));
    assert.equal(r.final_url, `https://${other}/x.csv`);
    assert.ok(n.urls().includes(`https://${other}/robots.txt`));
  });

  const offHost: [string, string][] = [
    ["off-host", "https://evil.example.com/x.csv"],
    ["a subdomain", `https://cdn.${HOST}/x.csv`],
    ["http on the same host", `http://${HOST}/x.csv`],
    ["another port", `https://${HOST}:8443/x.csv`],
    ["userinfo", `https://u@${HOST}/x.csv`],
    ["a forecast host", "https://www.snow-forecast.com/x"],
  ];
  for (const [what, loc] of offHost)
    it(`a redirect to ${what} → redirect, never requested`, async () => {
      const n = net({ [ROBOTS]: robots404, [URL0]: redirect(302, loc), [loc]: ok() });
      assert.equal(errKind(await fetcher(n.fn).get({ url: URL0 }, ALLOWED)), "redirect");
      assert.deepEqual(n.urls(), [ROBOTS, URL0]);
    });

  it("a redirect without location → redirect", async () => {
    const n = net({ [ROBOTS]: robots404, [URL0]: redirect(302) });
    assert.equal(errKind(await fetcher(n.fn).get({ url: URL0 }, ALLOWED)), "redirect");
  });

  it("3 redirects are followed, a 4th is refused", async () => {
    const hop = (i: number) => `https://${HOST}/h${i}.csv`;
    const three = net({
      [ROBOTS]: robots404,
      [URL0]: redirect(302, hop(1)),
      [hop(1)]: redirect(302, hop(2)),
      [hop(2)]: redirect(302, hop(3)),
      [hop(3)]: ok(),
    });
    const r = okResponse(await fetcher(three.fn).get({ url: URL0 }, ALLOWED));
    assert.equal(r.final_url, hop(3));

    const four = net({
      [ROBOTS]: robots404,
      [URL0]: redirect(302, hop(1)),
      [hop(1)]: redirect(302, hop(2)),
      [hop(2)]: redirect(302, hop(3)),
      [hop(3)]: redirect(302, hop(4)),
      [hop(4)]: ok(),
    });
    assert.equal(errKind(await fetcher(four.fn).get({ url: URL0 }, ALLOWED)), "redirect");
    assert.ok(!four.urls().includes(hop(4)), "the 4th target is never requested");
  });

  it("a redirect loop ends as redirect", async () => {
    const n = net({ [ROBOTS]: robots404, [URL0]: redirect(302, URL0) });
    assert.equal(errKind(await fetcher(n.fn).get({ url: URL0 }, ALLOWED)), "redirect");
    assert.ok(n.calls.filter((c) => c.url === URL0).length <= MAX_REDIRECTS + 1);
  });

  it("no cookie from a redirect response is sent on the next hop", async () => {
    const n = net({
      [ROBOTS]: robots404,
      [URL0]: () =>
        new Response(null, { status: 302, headers: { location: "/n.csv", "set-cookie": "sid=1" } }),
      [`https://${HOST}/n.csv`]: ok(),
    });
    okResponse(await fetcher(n.fn).get({ url: URL0 }, ALLOWED));
    for (const c of n.calls) assert.equal(c.headers.get("cookie"), null);
  });
});

describe("fetch: robots.txt (honoured, re-checked daily, never bypassed)", () => {
  it("a disallow for our path → robots; the target is never requested", async () => {
    const n = net({
      [ROBOTS]: robots("User-agent: *\nDisallow: /ch.meteoschweiz.ogd-nime/\n"),
      [URL0]: ok(),
    });
    assert.equal(errKind(await fetcher(n.fn).get({ url: URL0 }, ALLOWED)), "robots");
    assert.deepEqual(n.urls(), [ROBOTS]);
  });

  it("a disallow naming our user agent → robots", async () => {
    const n = net({
      [ROBOTS]: robots("User-agent: PowMarketsOracle\nDisallow: /\n\nUser-agent: *\nAllow: /\n"),
      [URL0]: ok(),
    });
    assert.equal(errKind(await fetcher(n.fn).get({ url: URL0 }, ALLOWED)), "robots");
    assert.deepEqual(n.urls(), [ROBOTS]);
  });

  it("4xx robots.txt allows everything; a 5xx or a network error blocks as network, never robots (R1 review)", async () => {
    for (const code of [400, 401, 403, 404, 410, 451]) {
      const n = net({ [ROBOTS]: status(code), [URL0]: ok() });
      assert.ok((await fetcher(n.fn).get({ url: URL0 }, ALLOWED)).ok, `robots ${code}`);
    }
    for (const code of [500, 502, 503]) {
      const n = net({ [ROBOTS]: status(code), [URL0]: ok() });
      assert.equal(errKind(await fetcher(n.fn).get({ url: URL0 }, ALLOWED)), "network", `${code}`);
      assert.deepEqual(n.urls(), [ROBOTS]);
    }
    const down = net({
      [ROBOTS]: () => {
        throw new TypeError("ECONNRESET");
      },
      [URL0]: ok(),
    });
    assert.equal(errKind(await fetcher(down.fn).get({ url: URL0 }, ALLOWED)), "network");
    assert.deepEqual(down.urls(), [ROBOTS]);
  });

  it("a 429 or 5xx robots.txt is unreachable for 10 minutes and keeps the last good copy (audit LOW-1)", async () => {
    for (const code of [429, 500, 503]) {
      // a good copy exists: a failed refresh at the TTL keeps using it, and tries again only after 10 minutes
      let t = T0;
      let robotsAnswer = robots("User-agent: *\nDisallow: /private/\n");
      const n = net({ [ROBOTS]: () => robotsAnswer(), [URL0]: ok() });
      const f = fetcher(n.fn, { now: () => t });
      okResponse(await f.get({ url: URL0 }, ALLOWED));
      robotsAnswer = status(code);
      t = T0 + ROBOTS_TTL_MS;
      okResponse(await f.get({ url: URL0 }, ALLOWED));
      const calls = () => n.urls().filter((u) => u === ROBOTS).length;
      assert.equal(calls(), 2, `${code}: the refresh was tried once`);
      t += ROBOTS_FAIL_TTL_MS - 1;
      okResponse(await f.get({ url: URL0 }, ALLOWED));
      assert.equal(calls(), 2, `${code}: not again within 10 minutes`);
      t += 1;
      okResponse(await f.get({ url: URL0 }, ALLOWED));
      assert.equal(calls(), 3, `${code}: again after 10 minutes`);
      // the kept copy still disallows
      const bad = net({
        [ROBOTS]: () => robotsAnswer(),
        [URL0]: ok(),
      });
      const cache = memoryRobotsCache();
      cache.set(HOST, {
        fetched_at_ms: T0 - ROBOTS_TTL_MS,
        status: 200,
        body: "User-agent: *\nDisallow: /\n",
      });
      assert.equal(
        errKind(await fetcher(bad.fn, { robots: cache }).get({ url: URL0 }, ALLOWED)),
        "robots",
        `${code}: the old Disallow stays in force`,
      );
    }
  });

  it("a 429 robots.txt with no good copy blocks as network for 10 minutes (not no robots file)", async () => {
    let t = T0;
    const n = net({ [ROBOTS]: status(429), [URL0]: ok() });
    const f = fetcher(n.fn, { now: () => t });
    assert.equal(errKind(await f.get({ url: URL0 }, ALLOWED)), "network");
    t = T0 + ROBOTS_FAIL_TTL_MS - 1;
    assert.equal(errKind(await f.get({ url: URL0 }, ALLOWED)), "network");
    assert.equal(n.urls().filter((u) => u === ROBOTS).length, 1);
    assert.deepEqual(
      n.urls().filter((u) => u === URL0),
      [],
    );
  });

  it("a redirect target disallowed by robots.txt → robots, never requested", async () => {
    const n = net({
      [ROBOTS]: robots("User-agent: *\nDisallow: /private/\n"),
      [URL0]: redirect(302, "/private/x.csv"),
      [`https://${HOST}/private/x.csv`]: ok(),
    });
    assert.equal(errKind(await fetcher(n.fn).get({ url: URL0 }, ALLOWED)), "robots");
    assert.ok(!n.urls().includes(`https://${HOST}/private/x.csv`));
  });

  it("robots.txt is cached for 24 h and re-fetched at exactly 24 h", async () => {
    let t = T0;
    const cache = memoryRobotsCache();
    const n = net({ [ROBOTS]: robots404, [URL0]: ok() });
    const f = fetcher(n.fn, { now: () => t, robots: cache });
    const robotsCalls = () => n.urls().filter((u) => u === ROBOTS).length;
    okResponse(await f.get({ url: URL0 }, ALLOWED));
    assert.equal(robotsCalls(), 1);
    const stored = cache.get(HOST);
    assert.ok(stored !== undefined, "the robots entry is stored under the host");
    assert.equal(stored.status, 404);
    t = T0 + ROBOTS_TTL_MS - 1;
    okResponse(await f.get({ url: URL0 }, ALLOWED));
    assert.equal(robotsCalls(), 1, "still fresh at TTL − 1 ms");
    t = T0 + ROBOTS_TTL_MS;
    okResponse(await f.get({ url: URL0 }, ALLOWED));
    assert.equal(robotsCalls(), 2, "re-checked at TTL");
  });

  it("a new disallow found at the daily re-check stops fetching that path", async () => {
    let t = T0;
    let text = "User-agent: *\nDisallow: /private/\n";
    const n = net({ [ROBOTS]: () => robots(text)(), [URL0]: ok() });
    const f = fetcher(n.fn, { now: () => t });
    okResponse(await f.get({ url: URL0 }, ALLOWED));
    text = "User-agent: *\nDisallow: /ch.meteoschweiz.ogd-nime/\n";
    t = T0 + 60_000;
    okResponse(await f.get({ url: URL0 }, ALLOWED)); // still within the day: cached rules
    t = T0 + ROBOTS_TTL_MS;
    const before = n.urls().filter((u) => u === URL0).length;
    assert.equal(errKind(await f.get({ url: URL0 }, ALLOWED)), "robots");
    assert.equal(n.urls().filter((u) => u === URL0).length, before);
  });

  it("a cached entry is used without a request; a fresh unreachable entry (status 0) blocks as network", async () => {
    const cache = memoryRobotsCache();
    cache.set(HOST, { fetched_at_ms: T0, status: 0, body: "" });
    const n = net({ [ROBOTS]: robots404, [URL0]: ok() });
    assert.equal(
      errKind(await fetcher(n.fn, { robots: cache }).get({ url: URL0 }, ALLOWED)),
      "network",
    );
    assert.equal(n.calls.length, 0);

    const cache2 = memoryRobotsCache();
    cache2.set(HOST, { fetched_at_ms: T0, status: 200, body: "User-agent: *\nDisallow:\n" });
    const n2 = net({ [ROBOTS]: robots404, [URL0]: ok() });
    okResponse(await fetcher(n2.fn, { robots: cache2 }).get({ url: URL0 }, ALLOWED));
    assert.deepEqual(n2.urls(), [URL0]);
  });

  it("only a robots.txt failure remembered from earlier is marked cached (no request was sent for it now)", async () => {
    const n = net({ [ROBOTS]: status(503), [URL0]: ok() });
    const f = fetcher(n.fn);
    const first = await f.get({ url: URL0 }, ALLOWED);
    assert.ok(!first.ok && first.cached !== true, "this call asked the host");
    const second = await f.get({ url: URL0 }, ALLOWED);
    assert.ok(
      !second.ok && second.cached === true && second.detail.endsWith(", cached)"),
      "the failure is remembered",
    );
    assert.deepEqual(n.urls(), [ROBOTS], "one robots request in all");
  });

  it("a robots.txt timeout is stored as unreachable and blocks as timeout, never robots", async () => {
    const cache = memoryRobotsCache();
    const n = net({ [ROBOTS]: hang, [URL0]: ok() });
    const r = await fetcher(n.fn, { robots: cache, timeoutMs: 100 }).get({ url: URL0 }, ALLOWED);
    assert.equal(errKind(r), "timeout");
    assert.equal(cache.get(HOST)?.status, 0);
    assert.deepEqual(n.urls(), [ROBOTS]);
  });
});

describe("robotsAllowed (RFC 9309)", () => {
  const P = PATH;
  const cases: [string, string, string, boolean][] = [
    ["empty file", "", P, true],
    ["disallow all", "User-agent: *\nDisallow: /\n", P, false],
    ["empty disallow", "User-agent: *\nDisallow:\n", P, true],
    ["other bot only", "User-agent: Googlebot\nDisallow: /\n", P, true],
    ["prefix", "User-agent: *\nDisallow: /ch.meteoschweiz.ogd-nime/\n", P, false],
    ["other prefix", "User-agent: *\nDisallow: /ch.meteoschweiz.ogd-smn/\n", P, true],
    [
      "our group wins over *",
      "User-agent: *\nDisallow: /\n\nUser-agent: PowMarketsOracle\nAllow: /\n",
      P,
      true,
    ],
    [
      "our group disallows although * allows",
      "User-agent: *\nAllow: /\n\nUser-agent: PowMarketsOracle\nDisallow: /ch.\n",
      P,
      false,
    ],
    ["token is case-insensitive", "User-agent: powmarketsoracle\nDisallow: /\n", P, false],
    ["keys are case-insensitive", "USER-AGENT: *\nDISALLOW: /\n", P, false],
    [
      "longest match wins (allow)",
      "User-agent: *\nDisallow: /ch.meteoschweiz.ogd-nime/\nAllow: /ch.meteoschweiz.ogd-nime/zer/\n",
      P,
      true,
    ],
    [
      "longest match wins (disallow)",
      "User-agent: *\nAllow: /ch.\nDisallow: /ch.meteoschweiz.ogd-nime/zer/\n",
      P,
      false,
    ],
    ["allow wins a tie", "User-agent: *\nDisallow: /ch.\nAllow: /ch.\n", P, true],
    ["* wildcard", "User-agent: *\nDisallow: /*/zer/\n", P, false],
    ["$ anchor matches the end", "User-agent: *\nDisallow: /*.csv$\n", P, false],
    [
      "$ anchor does not match with a query",
      "User-agent: *\nDisallow: /*.csv$\n",
      `${P}?x=1`,
      true,
    ],
    ["comments and CRLF", "# hi\r\nUser-agent: * # all\r\nDisallow: / # nope\r\n", P, false],
    [
      "grouped user agents",
      "User-agent: Googlebot\nUser-agent: PowMarketsOracle\nDisallow: /\n",
      P,
      false,
    ],
    ["case-sensitive paths", "User-agent: *\nDisallow: /CH.\n", P, true],
  ];
  for (const [name, txt, path, want] of cases)
    it(`${name} → ${want ? "allowed" : "disallowed"}`, () => {
      assert.equal(robotsAllowed(txt, path), want);
    });

  it("the default user agent is USER_AGENT; another product token picks another group", () => {
    const txt = "User-agent: OtherBot\nDisallow: /\n\nUser-agent: *\nAllow: /\n";
    assert.equal(robotsAllowed(txt, PATH), true);
    assert.equal(robotsAllowed(txt, PATH, "OtherBot/2.0"), false);
  });
});

function hang(_url: string, init: RequestInit): Promise<Response> {
  return new Promise((_resolve, reject) => {
    const s = init.signal;
    if (s)
      s.addEventListener("abort", () => {
        reject(new DOMException("aborted", "AbortError"));
      });
  });
}

describe("fetch: timeout (30 s default) covers the body", () => {
  it("a request that never answers → timeout", async () => {
    const n = net({ [ROBOTS]: robots404, [URL0]: hang });
    const started = Date.now();
    const r = await fetcher(n.fn, { timeoutMs: 100 }).get({ url: URL0 }, ALLOWED);
    assert.equal(errKind(r), "timeout");
    assert.ok(Date.now() - started < 5000);
  });

  it("a body that stalls after the headers → timeout", async () => {
    const n = net({
      [ROBOTS]: robots404,
      [URL0]: () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(c) {
              c.enqueue(new TextEncoder().encode("station_abbr;"));
            },
            pull() {
              return new Promise<void>(() => undefined);
            },
          }),
          { status: 200, headers: { "content-type": "text/csv" } },
        ),
    });
    const r = await fetcher(n.fn, { timeoutMs: 100 }).get({ url: URL0 }, ALLOWED);
    assert.equal(errKind(r), "timeout");
  });
});

describe("fetch: body cap (5 MiB)", () => {
  const stream = (chunks: Uint8Array[]) =>
    new ReadableStream<Uint8Array>({
      start(c) {
        for (const ch of chunks) c.enqueue(ch);
        c.close();
      },
    });

  it("exactly maxBytes is accepted, maxBytes + 1 is too_large (streamed, no content-length)", async () => {
    const a = new Uint8Array(600).fill(65);
    const b = new Uint8Array(424).fill(66);
    const n = net({
      [ROBOTS]: robots404,
      [URL0]: () =>
        new Response(stream([a, b]), { status: 200, headers: { "content-type": "text/csv" } }),
    });
    const r = okResponse(await fetcher(n.fn, { maxBytes: 1024 }).get({ url: URL0 }, ALLOWED));
    assert.equal(r.body.length, 1024);
    assert.equal(r.body_sha256, sha256hex(Buffer.concat([a, b])));

    const n2 = net({
      [ROBOTS]: robots404,
      [URL0]: () =>
        new Response(stream([a, b, new Uint8Array(1)]), {
          status: 200,
          headers: { "content-type": "text/csv" },
        }),
    });
    assert.equal(
      errKind(await fetcher(n2.fn, { maxBytes: 1024 }).get({ url: URL0 }, ALLOWED)),
      "too_large",
    );
  });

  it("a content-length above the cap → too_large", async () => {
    const n = net({
      [ROBOTS]: robots404,
      [URL0]: () =>
        new Response("small", {
          status: 200,
          headers: { "content-type": "text/csv", "content-length": "1025" },
        }),
    });
    assert.equal(
      errKind(await fetcher(n.fn, { maxBytes: 1024 }).get({ url: URL0 }, ALLOWED)),
      "too_large",
    );
  });

  it("the default cap is 5 MiB: 5 MiB passes, 5 MiB + 1 byte does not", async () => {
    const big = new Uint8Array(MAX_BODY_BYTES).fill(48);
    const n = net({ [ROBOTS]: robots404, [URL0]: ok(big) });
    const r = okResponse(await fetcher(n.fn).get({ url: URL0 }, ALLOWED));
    assert.equal(r.body.length, MAX_BODY_BYTES);
    const n2 = net({ [ROBOTS]: robots404, [URL0]: ok(new Uint8Array(MAX_BODY_BYTES + 1)) });
    assert.equal(errKind(await fetcher(n2.fn).get({ url: URL0 }, ALLOWED)), "too_large");
  });
});

describe("fetch: TLS environment (default CA validation)", () => {
  it("refuses NODE_TLS_REJECT_UNAUTHORIZED other than 1 and any NODE_EXTRA_CA_CERTS", () => {
    for (const env of [
      { NODE_TLS_REJECT_UNAUTHORIZED: "0" },
      { NODE_TLS_REJECT_UNAUTHORIZED: "" },
      { NODE_TLS_REJECT_UNAUTHORIZED: "false" },
      { NODE_EXTRA_CA_CERTS: "/tmp/ca.pem" },
      { NODE_EXTRA_CA_CERTS: "" },
      { NODE_TLS_REJECT_UNAUTHORIZED: "1", NODE_EXTRA_CA_CERTS: "/x" },
    ])
      assert.throws(
        () => {
          assertTlsEnv(env);
        },
        Error,
        JSON.stringify(env),
      );
  });
  it("accepts an environment without them, or with NODE_TLS_REJECT_UNAUTHORIZED=1", () => {
    assertTlsEnv({});
    assertTlsEnv({ PATH: "/usr/bin" });
    assertTlsEnv({ NODE_TLS_REJECT_UNAUTHORIZED: "1" });
    assertTlsEnv({ NODE_TLS_REJECT_UNAUTHORIZED: undefined, NODE_EXTRA_CA_CERTS: undefined });
  });
});

describe("fetch: pacing of the GeoSphere host (§20.20: at least 1 s between two requests from one process)", () => {
  const GH = "dataset.api.hub.geosphere.at";
  const GURL = `https://${GH}/v1/station/historical/tawes-v1-10min?parameters=SCHNEE&station_ids=11311&start=2026-12-03T03:00&end=2026-12-04T11:00&output_format=csv`;
  function paced() {
    let clock = 5_000;
    const waits: number[] = [];
    const n = net({
      [`https://${GH}/robots.txt`]: status(404),
      [GURL]: ok(),
    });
    const f = createFetcher({
      fetch: n.fn,
      now: () => T0,
      robots: memoryRobotsCache(),
      lookup: publicLookup,
      mono: () => clock,
      sleep: (ms) => {
        waits.push(ms);
        clock += ms;
        return Promise.resolve();
      },
    });
    return { f, waits, n, tick: (ms: number) => (clock += ms) };
  }
  it("robots.txt then the data (back to back): the second waits 1000 ms; a later request waits only the rest", async () => {
    const p = paced();
    okResponse(await p.f.get({ url: GURL }, [GH]));
    assert.deepEqual(p.waits, [1000]);
    p.tick(400);
    okResponse(await p.f.get({ url: GURL }, [GH]));
    assert.deepEqual(p.waits, [1000, 600]);
    p.tick(5000);
    okResponse(await p.f.get({ url: GURL }, [GH]));
    assert.deepEqual(p.waits, [1000, 600], "no wait after a long gap");
  });
  it("another host is never paced", async () => {
    const waits: number[] = [];
    const n = net({ [ROBOTS]: robots404, [URL0]: ok() });
    const f = createFetcher({
      fetch: n.fn,
      now: () => T0,
      robots: memoryRobotsCache(),
      lookup: publicLookup,
      mono: () => 0,
      sleep: (ms) => {
        waits.push(ms);
        return Promise.resolve();
      },
    });
    okResponse(await f.get({ url: URL0 }, ALLOWED));
    assert.deepEqual(waits, []);
  });
});

describe("fetch: the GeoSphere pacer is process-wide (every fetcher of a process shares it)", () => {
  const GH = "dataset.api.hub.geosphere.at";
  const GURL = `https://${GH}/v1/station/historical/tawes-v1-10min?parameters=SCHNEE&station_ids=11311&start=2026-12-03T03:00&end=2026-12-04T11:00&output_format=csv`;
  it("two fetchers on the real clock (one shared robots cache) keep 1 s between their requests to the host", async () => {
    const n = net({ [`https://${GH}/robots.txt`]: status(404), [GURL]: ok() });
    const stamps: number[] = [];
    const wrapped: FetchFn = (url, init) => {
      stamps.push(performance.now());
      return n.fn(url, init);
    };
    const robotsCache = memoryRobotsCache();
    const mk = () =>
      createFetcher({ fetch: wrapped, now: () => T0, robots: robotsCache, lookup: publicLookup });
    okResponse(await mk().get({ url: GURL }, [GH]));
    okResponse(await mk().get({ url: GURL }, [GH]));
    okResponse(await mk().get({ url: GURL }, [GH]));
    assert.equal(stamps.length, 4, "robots.txt once, then three data requests");
    for (let i = 1; i < stamps.length; i++)
      assert.ok(
        stamps[i]! - stamps[i - 1]! >= 950,
        `gap ${String(stamps[i]! - stamps[i - 1]!)} ms`,
      );
  });
  it("two fetchers sharing an injected clock share one pacer (the second waits the rest of the second)", async () => {
    let clock = 10_000;
    const waits: number[] = [];
    const mono = (): number => clock;
    const sleep = (ms: number): Promise<void> => {
      waits.push(ms);
      clock += ms;
      return Promise.resolve();
    };
    const n = net({ [`https://${GH}/robots.txt`]: status(404), [GURL]: ok() });
    const robotsCache = memoryRobotsCache();
    const mk = () =>
      createFetcher({
        fetch: n.fn,
        now: () => T0,
        robots: robotsCache,
        lookup: publicLookup,
        mono,
        sleep,
      });
    okResponse(await mk().get({ url: GURL }, [GH]));
    assert.deepEqual(waits, [1000]);
    clock += 300;
    okResponse(await mk().get({ url: GURL }, [GH]));
    assert.deepEqual(waits, [1000, 700]);
  });
});

describe("fetch: a stale cached 'no robots file' (404) survives a later 5xx refresh (RFC 9309 allows a cached copy)", () => {
  it("404 cached, the refresh at the TTL answers 503: the request still goes out, the refresh is retried after 10 minutes", async () => {
    let t = T0;
    let answer = status(404);
    const n = net({ [ROBOTS]: () => answer(), [URL0]: ok() });
    const f = fetcher(n.fn, { now: () => t });
    okResponse(await f.get({ url: URL0 }, ALLOWED));
    answer = status(503);
    t = T0 + ROBOTS_TTL_MS;
    okResponse(await f.get({ url: URL0 }, ALLOWED));
    const calls = () => n.urls().filter((u) => u === ROBOTS).length;
    assert.equal(calls(), 2, "the refresh was tried once");
    t += ROBOTS_FAIL_TTL_MS - 1;
    okResponse(await f.get({ url: URL0 }, ALLOWED));
    assert.equal(calls(), 2, "not again within 10 minutes");
    t += 1;
    okResponse(await f.get({ url: URL0 }, ALLOWED));
    assert.equal(calls(), 3, "again after 10 minutes");
  });
});

describe("fetch: `answered` marks a failure where the host did answer", () => {
  const ans = (r: FetchOutcome): boolean => !r.ok && r.answered === true;
  it("a robots.txt that answered 503 or 429 is answered; a repeat from the cache is still marked cached", async () => {
    for (const code of [503, 429]) {
      const n = net({ [ROBOTS]: status(code), [URL0]: ok() });
      const f = fetcher(n.fn);
      const first = await f.get({ url: URL0 }, ALLOWED);
      assert.equal(errKind(first), "network");
      assert.ok(ans(first), `status ${String(code)} is an answer`);
      const second = await f.get({ url: URL0 }, ALLOWED);
      assert.ok(!second.ok && second.cached === true && ans(second), "no new request");
    }
  });
  it("a robots.txt redirect without Location, or to a host that is not allowed, is an answer (also from the cache)", async () => {
    for (const r302 of [redirect(302), redirect(302, "https://evil.example/robots.txt")]) {
      const n = net({ [ROBOTS]: r302, [URL0]: ok() });
      const f = fetcher(n.fn);
      const first = await f.get({ url: URL0 }, ALLOWED);
      assert.equal(errKind(first), "network");
      assert.ok(ans(first), "first call");
      const second = await f.get({ url: URL0 }, ALLOWED);
      assert.ok(!second.ok && second.cached === true && ans(second), "remembered failure");
    }
  });
  it("a robots.txt timeout, a connect failure and a failing data request are not answers", async () => {
    const n = net({ [ROBOTS]: hang, [URL0]: ok() });
    assert.ok(!ans(await fetcher(n.fn, { timeoutMs: 100 }).get({ url: URL0 }, ALLOWED)));
    const n2 = net({}); // no route: the request itself fails
    const r2 = await fetcher(n2.fn).get({ url: URL0 }, ALLOWED);
    assert.equal(errKind(r2), "network");
    assert.ok(!ans(r2));
  });
  it("a robots disallow, a refused redirect and a too-large body are answers", async () => {
    const n = net({ [ROBOTS]: robots("User-agent: *\nDisallow: /\n"), [URL0]: ok() });
    const d = await fetcher(n.fn).get({ url: URL0 }, ALLOWED);
    assert.equal(errKind(d), "robots");
    assert.ok(ans(d));
    const n2 = net({ [ROBOTS]: robots404, [URL0]: redirect(302, "https://evil.example/x") });
    const r = await fetcher(n2.fn).get({ url: URL0 }, ALLOWED);
    assert.equal(errKind(r), "redirect");
    assert.ok(ans(r));
    const n3 = net({ [ROBOTS]: robots404, [URL0]: ok("x".repeat(50)) });
    const t = await fetcher(n3.fn, { maxBytes: 10 }).get({ url: URL0 }, ALLOWED);
    assert.equal(errKind(t), "too_large");
    assert.ok(ans(t));
  });
});
