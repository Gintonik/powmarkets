// Regression tests for the R1 review and audit (docs/oracle.md "R1 review additions", before §3.6):
// robots.txt caching, failure and redirects; one deadline per get(); the connect-time address guard;
// the startup TLS/proxy assertion; archive modes, directory fsync, temp sweep and afterGap; engine
// strictness; the MeteoSwiss entry checks and O23 for the module parse helper.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  assertTlsEnv,
  createFetcher,
  GET_DEADLINE_MS,
  isPublicAddress,
  memoryRobotsCache,
  ROBOTS_FAIL_TTL_MS,
  ROBOTS_MAX_REDIRECTS,
  ROBOTS_TTL_MS,
  robotsAllowed,
  type FetchFn,
  type FetchOutcome,
  type RobotsCache,
} from "../../../src/fetch.ts";
import { bodyPath, openArchive } from "../../../src/archive.ts";
import type { ParseResult } from "../../../src/adapter.ts";
import { engine, parse } from "../../../src/engines/meteoswiss-nime/v1.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";
import {
  installOfflineFetch,
  nimeCsv,
  nimeRow,
  publicLookup,
  rawResponse,
  zerEntry,
} from "../../helpers/readers.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

const HOST = "data.geo.admin.ch";
const PATH = "/ch.meteoschweiz.ogd-nime/zer/ogd-nime_zer_d_recent.csv";
const URL0 = `https://${HOST}${PATH}`;
const ROBOTS = `https://${HOST}/robots.txt`;
const ALLOWED = [HOST] as const;
const T0 = Date.parse("2026-11-30T08:30:00Z");

// ---------------------------------------------------------------- fake network

type Handler = (url: string, init: RequestInit) => Response | Promise<Response>;
function net(routes: Record<string, Handler>) {
  const calls: string[] = [];
  const fn: FetchFn = (url, init) => {
    const u = new URL(url).href;
    calls.push(u);
    const h = routes[u];
    if (h === undefined) return Promise.reject(new TypeError(`no route for ${u}`));
    try {
      return Promise.resolve(h(u, init));
    } catch (e) {
      return Promise.reject(e instanceof Error ? e : new Error(String(e)));
    }
  };
  return { fn, calls, count: (u: string) => calls.filter((c) => c === u).length };
}
const csv = () => () =>
  new Response("station_abbr;x\r\n", { status: 200, headers: { "content-type": "text/csv" } });
const robots = (text: string) => () =>
  new Response(text, { status: 200, headers: { "content-type": "text/plain" } });
const status = (code: number) => () => new Response("x", { status: code });
const redirect = (location: string) => () =>
  new Response(null, { status: 301, headers: { location } });
const thrown = () => () => {
  throw new TypeError("ECONNRESET");
};
/** Answers after `ms` (real timers), or rejects when the request is aborted. */
const delayed =
  (ms: number, h: Handler): Handler =>
  (url, init) =>
    new Promise<Response>((resolve, reject) => {
      const t = setTimeout(() => {
        resolve(h(url, init));
      }, ms);
      init.signal?.addEventListener("abort", () => {
        clearTimeout(t);
        reject(new DOMException("aborted", "AbortError"));
      });
    });

type Lookup = (host: string) => Promise<string[]>;
function fetcher(
  fn: FetchFn,
  o: {
    now?: () => number;
    robots?: RobotsCache;
    timeoutMs?: number;
    deadlineMs?: number;
    lookup?: Lookup;
  } = {},
) {
  return createFetcher({
    fetch: fn,
    now: o.now ?? (() => T0),
    robots: o.robots ?? memoryRobotsCache(),
    lookup: o.lookup ?? publicLookup,
    ...(o.timeoutMs !== undefined ? { timeoutMs: o.timeoutMs } : {}),
    ...(o.deadlineMs !== undefined ? { deadlineMs: o.deadlineMs } : {}),
  });
}
function errKind(r: FetchOutcome): string {
  if (r.ok) assert.fail(`expected a refusal, got ok (${r.response.final_url})`);
  return r.error;
}

// ---------------------------------------------------------------- 1. robots.txt

describe("R1 review: robots.txt constants", () => {
  it("24 h for a good copy, 10 min for a failure, 5 robots redirects, 60 s per get()", () => {
    assert.equal(ROBOTS_TTL_MS, 86_400_000);
    assert.equal(ROBOTS_FAIL_TTL_MS, 600_000);
    assert.equal(ROBOTS_MAX_REDIRECTS, 5);
    assert.equal(GET_DEADLINE_MS, 60_000);
  });
});

describe("R1 review: robots.txt 200 is cached 24 h; the last good copy survives a failed refresh", () => {
  it("a 200 is not re-fetched before 24 h", async () => {
    let t = T0;
    const n = net({ [ROBOTS]: robots("User-agent: *\nDisallow: /private/\n"), [URL0]: csv() });
    const f = fetcher(n.fn, { now: () => t });
    assert.ok((await f.get({ url: URL0 }, ALLOWED)).ok);
    t = T0 + ROBOTS_TTL_MS - 1;
    assert.ok((await f.get({ url: URL0 }, ALLOWED)).ok);
    assert.equal(n.count(ROBOTS), 1);
  });

  for (const [what, failing] of [
    ["a 503", status(503)],
    ["a 500", status(500)],
    ["a network error", thrown()],
  ] as const)
    it(`a refresh that fails with ${what} keeps using the last good 200 copy`, async () => {
      let t = T0;
      let h: Handler = robots("User-agent: *\nDisallow: /private/\n");
      const n = net({ [ROBOTS]: (u, i) => h(u, i), [URL0]: csv() });
      const cache = memoryRobotsCache();
      const f = fetcher(n.fn, { now: () => t, robots: cache });
      assert.ok((await f.get({ url: URL0 }, ALLOWED)).ok);
      h = failing;
      t = T0 + ROBOTS_TTL_MS;
      const r = await f.get({ url: URL0 }, ALLOWED);
      assert.ok(r.ok, `the good copy allows the path: ${JSON.stringify(r)}`);
      assert.equal(n.count(ROBOTS), 2, "the refresh was attempted");
      assert.equal(n.count(URL0), 2);
      assert.equal(cache.get(HOST)?.status, 200, "the good copy stays in the cache");
    });

  it("the last good copy still disallows during a failed refresh (robots)", async () => {
    let t = T0;
    let h: Handler = robots("User-agent: *\nDisallow: /ch.meteoschweiz.ogd-nime/\n");
    const n = net({ [ROBOTS]: (u, i) => h(u, i), [URL0]: csv() });
    const f = fetcher(n.fn, { now: () => t });
    assert.equal(errKind(await f.get({ url: URL0 }, ALLOWED)), "robots");
    h = status(503);
    t = T0 + ROBOTS_TTL_MS + 5;
    assert.equal(errKind(await f.get({ url: URL0 }, ALLOWED)), "robots");
    assert.equal(n.count(URL0), 0);
  });
});

describe("R1 review: an unreachable robots.txt blocks only the current slot (≤ 10 min), as network/timeout", () => {
  for (const [what, h, kind] of [
    ["503", status(503), "network"],
    ["502", status(502), "network"],
    ["a network error", thrown(), "network"],
  ] as const)
    it(`${what} → ${kind}, cached < 10 min, retried at 10 min`, async () => {
      let t = T0;
      let robotsH: Handler = h;
      const n = net({ [ROBOTS]: (u, i) => robotsH(u, i), [URL0]: csv() });
      const f = fetcher(n.fn, { now: () => t });
      assert.equal(errKind(await f.get({ url: URL0 }, ALLOWED)), kind);
      t = T0 + ROBOTS_FAIL_TTL_MS - 1;
      assert.equal(errKind(await f.get({ url: URL0 }, ALLOWED)), kind);
      assert.equal(n.count(ROBOTS), 1, "not re-requested within the slot");
      assert.equal(n.count(URL0), 0);
      robotsH = status(404);
      t = T0 + ROBOTS_FAIL_TTL_MS;
      assert.ok((await f.get({ url: URL0 }, ALLOWED)).ok, "retried after 10 min");
      assert.equal(n.count(ROBOTS), 2);
    });

  it("a robots.txt timeout → timeout, and only for the slot", async () => {
    let t = T0;
    let robotsH: Handler = delayed(10_000, status(404));
    const n = net({ [ROBOTS]: (u, i) => robotsH(u, i), [URL0]: csv() });
    const f = fetcher(n.fn, { now: () => t, timeoutMs: 100 });
    assert.equal(errKind(await f.get({ url: URL0 }, ALLOWED)), "timeout");
    robotsH = status(404);
    t = T0 + ROBOTS_FAIL_TTL_MS;
    assert.ok((await f.get({ url: URL0 }, ALLOWED)).ok);
  });

  it("an unreachable robots.txt is never reported as robots", async () => {
    for (const h of [status(500), status(503), status(429), thrown()]) {
      const n = net({ [ROBOTS]: h, [URL0]: csv() });
      assert.notEqual(errKind(await fetcher(n.fn).get({ url: URL0 }, ALLOWED)), "robots");
    }
  });

  it("any 4xx except 429 allows everything (RFC 9309; 429 is unreachable, see fetch.test.ts)", async () => {
    for (const code of [400, 401, 403, 404, 405, 410, 418, 451, 499]) {
      const n = net({ [ROBOTS]: status(code), [URL0]: csv() });
      assert.ok((await fetcher(n.fn).get({ url: URL0 }, ALLOWED)).ok, `robots ${code}`);
    }
  });
});

describe("R1 review: robots.txt redirects (≤ 5 hops, each within allowed_hosts)", () => {
  const hop = (i: number) => `https://${HOST}/robots-${i}.txt`;
  const chain = (hops: number, final: Handler) => {
    const routes: Record<string, Handler> = { [URL0]: csv() };
    routes[ROBOTS] = hops === 0 ? final : redirect(hop(1));
    for (let i = 1; i <= hops; i++) routes[hop(i)] = i === hops ? final : redirect(hop(i + 1));
    return routes;
  };

  it("5 redirects are followed and the final robots.txt applies", async () => {
    const n = net(chain(5, robots("User-agent: *\nDisallow: /ch.\n")));
    assert.equal(errKind(await fetcher(n.fn).get({ url: URL0 }, ALLOWED)), "robots");
    assert.equal(n.count(hop(5)), 1);
    assert.equal(n.count(URL0), 0);

    const n2 = net(chain(5, robots("User-agent: *\nDisallow: /private/\n")));
    assert.ok((await fetcher(n2.fn).get({ url: URL0 }, ALLOWED)).ok);
  });

  it("a 6th redirect makes robots.txt unreachable (network); the target is not requested", async () => {
    const n = net(chain(6, robots("")));
    assert.equal(errKind(await fetcher(n.fn).get({ url: URL0 }, ALLOWED)), "network");
    assert.equal(n.count(hop(6)), 0);
    assert.equal(n.count(URL0), 0);
  });

  it("a robots.txt redirect off allowed_hosts is not followed (network)", async () => {
    const off = "https://robots.example.com/robots.txt";
    const n = net({ [ROBOTS]: redirect(off), [off]: robots(""), [URL0]: csv() });
    assert.equal(errKind(await fetcher(n.fn).get({ url: URL0 }, ALLOWED)), "network");
    assert.equal(n.count(off), 0);
    assert.equal(n.count(URL0), 0);
  });

  it("a robots.txt redirect to another allowed host is followed", async () => {
    const other = "mirror.example.ch";
    const target = `https://${other}/robots.txt`;
    const n = net({
      [ROBOTS]: redirect(target),
      [target]: robots("User-agent: *\nDisallow: /\n"),
      [URL0]: csv(),
    });
    assert.equal(errKind(await fetcher(n.fn).get({ url: URL0 }, [HOST, other])), "robots");
  });
});

describe("R1 review: robotsAllowed line ends and product token", () => {
  const P = PATH;
  const cases: [string, string, boolean][] = [
    ["CR-only line ends", "User-agent: *\rDisallow: /\r", false],
    ["CR-only, allow rule", "User-agent: *\rDisallow: /\rAllow: /ch.\r", true],
    [
      "mixed CR, LF, CRLF",
      "User-agent: Googlebot\r\nAllow: /\rUser-agent: *\nDisallow: /ch.\r\n",
      false,
    ],
    [
      "CR-only groups stay separate",
      "User-agent: PowMarketsOracle\rDisallow: /\r\rUser-agent: *\rAllow: /\r",
      false,
    ],
    [
      "`PowMarketsOracle/1.0` matches by product token",
      "User-agent: PowMarketsOracle/1.0\nDisallow: /\n\nUser-agent: *\nAllow: /\n",
      false,
    ],
    [
      "case-insensitive with version",
      "User-agent: powmarketsoracle/9\nDisallow: /\n\nUser-agent: *\nAllow: /\n",
      false,
    ],
    [
      "token ends at a space",
      "User-agent: POWMARKETSORACLE (+x)\nDisallow: /\n\nUser-agent: *\nAllow: /\n",
      false,
    ],
    [
      "our versioned group wins over *",
      "User-agent: *\nDisallow: /\n\nUser-agent: PowMarketsOracle/1.0\nAllow: /\n",
      true,
    ],
    [
      "a longer token is another bot",
      "User-agent: PowMarketsOracleX\nDisallow: /\n\nUser-agent: *\nAllow: /\n",
      true,
    ],
    [
      "a prefix token is another bot",
      "User-agent: PowMarkets\nDisallow: /\n\nUser-agent: *\nAllow: /\n",
      true,
    ],
  ];
  for (const [name, txt, want] of cases)
    it(`${name} → ${want ? "allowed" : "disallowed"}`, () => {
      assert.equal(robotsAllowed(txt, P), want);
    });
});

// ---------------------------------------------------------------- 2. deadline and addresses

describe("R1 review: one overall deadline per get()", () => {
  it("robots lookup and every hop share one deadline (each step under the per-request timeout)", async () => {
    const n = net({
      [ROBOTS]: delayed(80, status(404)),
      [URL0]: delayed(80, redirect(`https://${HOST}/b.csv`)),
      [`https://${HOST}/b.csv`]: delayed(80, csv()),
    });
    const started = Date.now();
    const r = await fetcher(n.fn, { timeoutMs: 1000, deadlineMs: 200 }).get({ url: URL0 }, ALLOWED);
    assert.equal(errKind(r), "timeout");
    assert.ok(Date.now() - started < 900, "the deadline, not the per-request timeout, ended it");
  });

  it("the same steps within the deadline succeed", async () => {
    const n = net({
      [ROBOTS]: delayed(20, status(404)),
      [URL0]: delayed(20, redirect(`https://${HOST}/b.csv`)),
      [`https://${HOST}/b.csv`]: delayed(20, csv()),
    });
    const r = await fetcher(n.fn, { timeoutMs: 1000, deadlineMs: 2000 }).get(
      { url: URL0 },
      ALLOWED,
    );
    assert.ok(r.ok);
  });
});

describe("R1 review: resolved addresses (DNS-rebinding guard)", () => {
  const refused = [
    "10.0.0.1",
    "10.255.255.255",
    "172.16.0.1",
    "172.31.255.254",
    "192.168.1.1",
    "127.0.0.1",
    "127.255.255.254",
    "169.254.169.254",
    "0.0.0.0",
    "::1",
    "::",
    "fe80::1",
    "febf::1",
    "fc00::1",
    "fd12:3456::1",
    "::ffff:10.0.0.1",
    "::ffff:127.0.0.1",
    "::ffff:169.254.169.254",
  ];
  const accepted = [
    "8.8.8.8",
    "1.1.1.1",
    "172.15.255.255",
    "172.32.0.1",
    "192.169.0.1",
    "2001:4860:4860::8888",
    "2a00:1450::1",
  ];
  for (const ip of refused)
    it(`${ip} is not public`, () => {
      assert.equal(isPublicAddress(ip), false);
    });
  for (const ip of accepted)
    it(`${ip} is public`, () => {
      assert.equal(isPublicAddress(ip), true);
    });
  it("anything that is not an IP address is refused", () => {
    for (const s of ["", "localhost", "data.geo.admin.ch", "999.1.1.1", "1.2.3"])
      assert.equal(isPublicAddress(s), false, s);
  });

  it("a private address for the target host → address, nothing requested", async () => {
    for (const addrs of [["10.0.0.5"], ["8.8.8.8", "127.0.0.1"], ["fd00::1"]]) {
      const n = net({ [ROBOTS]: status(404), [URL0]: csv() });
      const looked: string[] = [];
      const lookup: Lookup = (h) => {
        looked.push(h);
        return Promise.resolve(addrs);
      };
      assert.equal(
        errKind(await fetcher(n.fn, { lookup }).get({ url: URL0 }, ALLOWED)),
        "address",
        addrs.join(","),
      );
      assert.deepEqual(n.calls, []);
      assert.ok(looked.includes(HOST));
    }
  });

  it("a redirect to a host that resolves privately → address, never requested", async () => {
    const other = "rebind.example.ch";
    const target = `https://${other}/x.csv`;
    const n = net({
      [ROBOTS]: status(404),
      [URL0]: redirect(target),
      [`https://${other}/robots.txt`]: status(404),
      [target]: csv(),
    });
    const lookup: Lookup = (h) => Promise.resolve(h === other ? ["192.168.0.10"] : ["8.8.8.8"]);
    assert.equal(
      errKind(await fetcher(n.fn, { lookup }).get({ url: URL0 }, [HOST, other])),
      "address",
    );
    assert.equal(n.count(target), 0);
  });

  it("a failed or empty lookup → network", async () => {
    const n = net({ [ROBOTS]: status(404), [URL0]: csv() });
    assert.equal(
      errKind(
        await fetcher(n.fn, { lookup: () => Promise.reject(new Error("ENOTFOUND")) }).get(
          { url: URL0 },
          ALLOWED,
        ),
      ),
      "network",
    );
    assert.equal(
      errKind(
        await fetcher(n.fn, { lookup: () => Promise.resolve([]) }).get({ url: URL0 }, ALLOWED),
      ),
      "network",
    );
    assert.deepEqual(n.calls, []);
  });
});

// ---------------------------------------------------------------- 3. startup assertion

describe("R1 review: the startup assertion refuses weakened TLS or proxy settings", () => {
  const refused: Record<string, string>[] = [
    { NODE_TLS_REJECT_UNAUTHORIZED: "0" },
    { NODE_TLS_REJECT_UNAUTHORIZED: "" },
    { NODE_EXTRA_CA_CERTS: "/etc/ca.pem" },
    { NODE_OPTIONS: "--use-openssl-ca" },
    { NODE_OPTIONS: "--max-old-space-size=64 --use-system-ca" },
    { NODE_OPTIONS: "--use-bundled-ca --enable-source-maps" },
    { NODE_USE_SYSTEM_CA: "1" },
    { NODE_USE_SYSTEM_CA: "" },
    { NODE_USE_ENV_PROXY: "1" },
    { HTTP_PROXY: "http://proxy:3128" },
    { http_proxy: "http://proxy:3128" },
    { HTTPS_PROXY: "http://proxy:3128" },
    { https_proxy: "http://proxy:3128" },
    { ALL_PROXY: "socks5://proxy:1080" },
    { all_proxy: "socks5://proxy:1080" },
    { HTTPS_PROXY: "" },
  ];
  for (const env of refused)
    it(`refuses ${JSON.stringify(env)}`, () => {
      assert.throws(() => {
        assertTlsEnv(env);
      }, Error);
    });
  it("accepts a clean environment, NODE_TLS_REJECT_UNAUTHORIZED=1, harmless NODE_OPTIONS and NO_PROXY", () => {
    assertTlsEnv({});
    assertTlsEnv({ NODE_TLS_REJECT_UNAUTHORIZED: "1" });
    assertTlsEnv({ NODE_OPTIONS: "--max-old-space-size=64 --enable-source-maps" });
    assertTlsEnv({ NO_PROXY: "*", no_proxy: "localhost" });
    assertTlsEnv({ HTTP_PROXY: undefined, NODE_USE_SYSTEM_CA: undefined });
  });
});

// ---------------------------------------------------------------- 4. archive

const mode = (p: string) => statSync(p).mode & 0o777;
function filesUnder(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...filesUnder(p));
    else out.push(p);
  }
  return out;
}

describe("R1 review: archive modes, directory fsync, temp sweep", () => {
  it("the state dir and its archive dirs are 0700; bodies and DB files 0600", () => {
    const dir = join(makeTmpDir("pow-archive"), "state");
    const a = openArchive(dir);
    try {
      const r = a.putBody(new Uint8Array(Buffer.from("mode check")));
      assert.equal(mode(dir), 0o700);
      assert.equal(mode(join(dir, "archive")), 0o700);
      assert.equal(mode(join(dir, "archive", r.sha256.slice(0, 2))), 0o700);
      assert.equal(mode(r.path), 0o600);
      a.recordFetch({ source_id: 1, response: rawResponse("row") });
      for (const f of readdirSync(dir).filter((n) => n.startsWith("archive.sqlite")))
        assert.equal(mode(join(dir, f)), 0o600, f);
    } finally {
      a.close();
    }
  });

  it("new parent directories are fsynced (injected fsyncDir spy)", () => {
    const dir = makeTmpDir("pow-archive");
    const synced: string[] = [];
    const a = openArchive(dir, {
      fsyncDir: (d: string) => {
        synced.push(d);
      },
    });
    try {
      const r = a.putBody(new Uint8Array(Buffer.from("fsync check")));
      const fan = join(dir, "archive", r.sha256.slice(0, 2));
      assert.ok(
        synced.includes(fan),
        `the fan-out dir is fsynced after the rename: ${JSON.stringify(synced)}`,
      );
      assert.ok(
        synced.includes(join(dir, "archive")),
        "the parent of the new fan-out dir is fsynced",
      );
    } finally {
      a.close();
    }
  });

  it("stale .tmp-* files under the archive are swept on open; bodies stay", () => {
    const dir = makeTmpDir("pow-archive");
    const a = openArchive(dir);
    const body = new Uint8Array(Buffer.from("keep me"));
    const r = a.putBody(body);
    a.close();
    const fan = join(dir, "archive", r.sha256.slice(0, 2));
    const stale = [
      join(fan, `${r.sha256}.bin.tmp-4242-abcd`),
      join(fan, ".tmp-1"),
      join(dir, "archive", "zz.bin.tmp-9"),
    ];
    mkdirSync(join(dir, "archive"), { recursive: true });
    for (const p of stale) writeFileSync(p, "partial");
    const b = openArchive(dir);
    try {
      for (const p of stale) assert.ok(!existsSync(p), `${p} swept`);
      assert.deepEqual(b.readBody(r.sha256), body);
      assert.deepEqual(filesUnder(join(dir, "archive")), [bodyPath(dir, r.sha256)]);
    } finally {
      b.close();
    }
  });
});

describe("R1 review: afterGap counts only snapshots whose parse succeeded", () => {
  const H = 3600_000;
  const okParse: ParseResult = { ok: true, days: [] };

  it("a 200 with a failed parse inside a gap keeps afterGap true", () => {
    const a = openArchive(makeTmpDir("pow-archive"));
    try {
      a.setParse(
        a.recordFetch({ source_id: 1, response: rawResponse("a", { fetched_at_ms: T0 }) }),
        okParse,
      );
      a.markGap({ source_id: 1, from_ms: T0 + H, to_ms: T0 + 2 * H, reason: "fetch_failed" });
      const bad = a.recordFetch({
        source_id: 1,
        response: rawResponse("drift", { fetched_at_ms: T0 + 2 * H + 1 }),
      });
      a.setParse(bad, { ok: false, error: "schema", detail: "header" });
      assert.equal(a.afterGap(1, T0 + 3 * H), true);
    } finally {
      a.close();
    }
  });

  it("a 200 not (yet) parsed does not close a gap; a successful parse does", () => {
    const a = openArchive(makeTmpDir("pow-archive"));
    try {
      a.markGap({ source_id: 1, from_ms: T0, to_ms: T0 + H, reason: "skipped" });
      const id = a.recordFetch({
        source_id: 1,
        response: rawResponse("x", { fetched_at_ms: T0 + 2 * H }),
      });
      assert.equal(a.afterGap(1, T0 + 3 * H), true);
      a.setParse(id, okParse);
      assert.equal(a.afterGap(1, T0 + 3 * H), false);
    } finally {
      a.close();
    }
  });
});

// ---------------------------------------------------------------- 5–7. engine

const r = (date: string, hns: string) => nimeRow("ZER", date, hns);
const ZER = zerEntry();
function fails(res: ParseResult, kind: string, what = ""): void {
  if (res.ok) assert.fail(`expected ${kind}, got ok ${what}`);
  assert.equal(res.error, kind, `${what}: ${res.detail}`);
  assert.equal("days" in res, false);
}
const ddmmyyyy = (ms: number) => {
  const d = new Date(ms);
  return `${String(d.getUTCDate()).padStart(2, "0")}.${String(d.getUTCMonth() + 1).padStart(2, "0")}.${d.getUTCFullYear()}`;
};
const DAY = 86_400_000;

describe("R1 review: engine strictness", () => {
  for (const v of [" 5", "5 ", "\t5", "5\t", " ", "0 "])
    it(`no trimming: ${JSON.stringify(v)} → format`, () => {
      fails(parse(rawResponse(nimeCsv([r("01.12.2025", v)])), ZER), "format", v);
    });

  for (const v of ["00", "05", "007", "01.5", "00.5", "000"])
    it(`no leading zeros: ${v} → format`, () => {
      fails(parse(rawResponse(nimeCsv([r("01.12.2025", v)])), ZER), "format", v);
    });

  it('"0", "0.5" and "10" are fine', () => {
    const res = parse(
      rawResponse(nimeCsv([r("01.12.2025", "0"), r("02.12.2025", "0.5"), r("03.12.2025", "10")])),
      ZER,
    );
    assert.ok(res.ok);
    assert.deepEqual(
      res.days.map((d) => ("mm" in d ? d.mm : null)),
      [0, 5, 100],
    );
  });

  it("a stray CR inside a line → format", () => {
    for (const line of [
      "ZER;01.12.2025 00:00;0;5\r;0",
      "ZER\r;01.12.2025 00:00;0;5;0",
      "ZER;01.12.2025 00:00;0;5;0\r",
    ])
      fails(parse(rawResponse(nimeCsv([line])), ZER), "format", JSON.stringify(line));
    fails(
      parse(rawResponse(nimeCsv([r("01.12.2025", "5")]).replace("5;0\r\n", "5;0\r\r\n")), ZER),
      "format",
      "CRCRLF",
    );
  });

  it("years outside 1900–2100 → date; the bounds themselves are fine", () => {
    for (const d of ["31.12.1899", "01.01.2101", "01.01.0001", "31.12.9999", "01.01.1000"])
      fails(parse(rawResponse(nimeCsv([r(d, "1")])), ZER), "date", d);
    const ok = parse(rawResponse(nimeCsv([r("01.01.1900", "1")])), ZER);
    assert.ok(ok.ok);
    const ok2 = parse(rawResponse(nimeCsv([r("31.12.2100", "1")])), ZER);
    assert.ok(ok2.ok);
  });

  it("the 01.01.0001 + 31.12.9999 file → date", () => {
    fails(parse(rawResponse(nimeCsv([r("01.01.0001", "1"), r("31.12.9999", "1")])), ZER), "date");
  });

  it("a gap of 400 days between rows is fine, 401 → date", () => {
    const first = Date.UTC(2020, 0, 1);
    const ok = parse(
      rawResponse(nimeCsv([r(ddmmyyyy(first), "1"), r(ddmmyyyy(first + 400 * DAY), "2")])),
      ZER,
    );
    assert.ok(ok.ok, JSON.stringify(ok).slice(0, 200));
    assert.equal(ok.days.length, 401);
    fails(
      parse(
        rawResponse(nimeCsv([r(ddmmyyyy(first), "1"), r(ddmmyyyy(first + 401 * DAY), "2")])),
        ZER,
      ),
      "date",
    );
  });

  it("40,000 days per response are fine, 40,001 → date", () => {
    const first = Date.UTC(1950, 0, 1);
    const rows = (span: number) => {
      const out: string[] = [];
      for (let k = 0; k < span - 1; k += 400) out.push(r(ddmmyyyy(first + k * DAY), "0"));
      out.push(r(ddmmyyyy(first + (span - 1) * DAY), "0"));
      return out;
    };
    const ok = parse(rawResponse(nimeCsv(rows(40_000))), ZER);
    assert.ok(ok.ok, JSON.stringify(ok).slice(0, 200));
    assert.equal(ok.days.length, 40_000);
    fails(parse(rawResponse(nimeCsv(rows(40_001))), ZER), "date");
  });
});

describe("R1 review: meteoswiss-nime@1 entry checks", () => {
  const body = nimeCsv([r("01.12.2025", "5")]);
  it('the standard entry (latin1, missing [""], no decimal comma) parses', () => {
    assert.ok(parse(rawResponse(body), ZER).ok);
  });
  const bad: [string, ReturnType<typeof zerEntry>][] = [
    ["encoding utf8", zerEntry({ encoding: "utf8" })],
    ["encoding Latin-1", zerEntry({ encoding: "Latin-1" })],
    ["encoding windows-1252", zerEntry({ encoding: "windows-1252" })],
    [
      "markers.missing []",
      zerEntry({ markers: { zero: [], trace: [], missing: [], not_final: [] } }),
    ],
    [
      'markers.missing ["", "-"]',
      zerEntry({ markers: { zero: [], trace: [], missing: ["", "-"], not_final: [] } }),
    ],
    [
      'markers.missing ["-"]',
      zerEntry({ markers: { zero: [], trace: [], missing: ["-"], not_final: [] } }),
    ],
    ["decimal_comma true", zerEntry({ decimal_comma: true })],
  ];
  for (const [what, e] of bad)
    it(`${what} → schema`, () => {
      fails(parse(rawResponse(body), e), "schema", what);
      fails(engine.create({ field: "hns000d0" }).parse(e, [rawResponse(body)]), "schema", what);
    });
});

describe("R1 review: O23, the module parse(raw, entry) refuses a manual entry", () => {
  it("manual → ok:false; the same entry as auto parses", () => {
    const manual = zerEntry({ settlement: "manual" });
    delete manual.parser;
    delete manual.fetch_at;
    const res = parse(rawResponse(nimeCsv([r("01.12.2025", "5")])), manual);
    if (res.ok) assert.fail("a manual entry was parsed");
    assert.equal(res.error, "schema");
    assert.match(res.detail, /manual/);
    assert.ok(parse(rawResponse(nimeCsv([r("01.12.2025", "5")])), ZER).ok);
  });
});
