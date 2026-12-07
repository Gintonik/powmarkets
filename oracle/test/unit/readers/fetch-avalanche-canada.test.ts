// docs/oracle.md §20.30 consent gate, runtime guard: "the fetcher refuses weather.prod.avalanche.ca (and any subdomain;
// robots.txt and redirect hops included) for a source without consent (consent_missing), before any network use", and the
// per-host body cap (256 KiB). Through the real createFetcher with an injected fetch (offline). Written from the spec only.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  CONSENT_HOSTS,
  HOST_MAX_BYTES,
  MAX_BODY_BYTES,
  createFetcher,
  memoryRobotsCache,
  type FetchFn,
  type FetchOutcome,
} from "../../../src/fetch.ts";
import type { FetchRequest } from "../../../src/adapter.ts";
import { installOfflineFetch, publicLookup } from "../../helpers/readers.ts";
import { CONSENT_NETWORKS, NETWORKS } from "../../../src/sources.ts";
import { HOST, roundUrlOf, serveBody, utc } from "../../helpers/avalanche-canada.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

const T0 = utc(2026, 12, 5, 19, 0, 30);
const URL_AV = roundUrlOf(20, T0);
const BODY = serveBody(URL_AV, T0);
const ROBOTS = `https://${HOST}/robots.txt`;
const OTHER_HOST = "data.geo.admin.ch";
const OTHER_URL = `https://${OTHER_HOST}/ch.meteoschweiz.ogd-nime/zer/ogd-nime_zer_d_recent.csv`;
const OTHER_ROBOTS = `https://${OTHER_HOST}/robots.txt`;

type Handler = () => Response;
function net(routes: Record<string, Handler>) {
  const calls: string[] = [];
  const fn: FetchFn = (url) => {
    const u = new URL(url).href;
    calls.push(u);
    const h = routes[u];
    if (h === undefined) return Promise.reject(new TypeError(`no route for ${u}`));
    return Promise.resolve(h());
  };
  return { fn, calls };
}
const json =
  (body: string, headers: Record<string, string> = {}) =>
  () =>
    new Response(body, {
      status: 200,
      headers: { "content-type": "application/json; charset=utf-8", ...headers },
    });
// the host's robots.txt answer observed 2026-12-05: HTTP 404 "404 page not found" (text/plain): no rules
const notFound = () =>
  new Response("404 page not found", { status: 404, headers: { "content-type": "text/plain" } });
const redirectTo = (loc: string) => () =>
  new Response(null, { status: 302, headers: { location: loc } });

const fetcher = (fn: FetchFn) =>
  createFetcher({ fetch: fn, now: () => T0, robots: memoryRobotsCache(), lookup: publicLookup });

const WITH = { consent: true };
type Get = (req: unknown, hosts: readonly string[], src?: unknown) => Promise<FetchOutcome>;
const get =
  (f: ReturnType<typeof fetcher>): Get =>
  (req, hosts, src) =>
    f.get(req as FetchRequest, hosts, src as never);

function refusedWith(r: FetchOutcome, kind: string): void {
  if (r.ok) assert.fail(`expected ${kind}, got ok (${r.response.final_url})`);
  assert.equal(r.error, kind, JSON.stringify(r));
}
const touched = (calls: string[]) =>
  calls.filter((u) => new URL(u).hostname.replace(/\.$/, "").endsWith(HOST));

describe("§20.30 fetch guard: weather.prod.avalanche.ca without consent is consent_missing, nothing is sent", () => {
  it("no consent passed at all: error consent_missing, zero requests (not even robots.txt)", async () => {
    const n = net({ [ROBOTS]: notFound, [URL_AV]: json(BODY) });
    refusedWith(await get(fetcher(n.fn))({ url: URL_AV }, [HOST]), "consent_missing");
    assert.deepEqual(n.calls, []);
  });
  it("consent: false, and an options object without consent ({}): consent_missing, zero requests", async () => {
    for (const opts of [{ consent: false }, {}]) {
      const n = net({ [ROBOTS]: notFound, [URL_AV]: json(BODY) });
      refusedWith(await get(fetcher(n.fn))({ url: URL_AV }, [HOST], opts), "consent_missing");
      assert.deepEqual(n.calls, []);
    }
  });
  it("any path on the host is guarded (the station list, robots.txt itself, the root)", async () => {
    for (const u of [
      `https://${HOST}/stations`,
      `https://${HOST}/robots.txt`,
      `https://${HOST}/`,
    ]) {
      const n = net({});
      refusedWith(await get(fetcher(n.fn))({ url: u }, [HOST]), "consent_missing");
      assert.deepEqual(n.calls, []);
    }
  });
  it("the host in upper case, and a subdomain, are the same host: refused, nothing sent", async () => {
    for (const u of [
      URL_AV.replace(HOST, HOST.toUpperCase()),
      URL_AV.replace(HOST, `x.${HOST}`),
      URL_AV.replace(HOST, `${HOST}.`),
    ]) {
      const n = net({});
      const r = await get(fetcher(n.fn))({ url: u }, [HOST, `x.${HOST}`, `${HOST}.`]);
      assert.equal(r.ok, false);
      assert.deepEqual(touched(n.calls), [], u);
    }
  });
  it("a redirect from another allowed host to the API without consent: refused, the API never requested", async () => {
    const n = net({
      [OTHER_ROBOTS]: notFound,
      [OTHER_URL]: redirectTo(URL_AV),
      [ROBOTS]: notFound,
      [URL_AV]: json(BODY),
    });
    refusedWith(
      await get(fetcher(n.fn))({ url: OTHER_URL }, [OTHER_HOST, HOST]),
      "consent_missing",
    );
    assert.deepEqual(touched(n.calls), []);
  });
  it("the site and web API hosts (avalanche.ca, www., api.) are never fetched, even when listed as allowed: host refusal, nothing sent", async () => {
    for (const h of ["avalanche.ca", "www.avalanche.ca", "api.avalanche.ca"]) {
      const u = `https://${h}/robots.txt`;
      const n = net({ [u]: () => new Response("", { status: 200 }) });
      refusedWith(await get(fetcher(n.fn))({ url: u }, [h], WITH), "host");
      assert.deepEqual(n.calls, [], h);
    }
  });
  it("a redirect from another allowed host to avalanche.ca is refused (redirect), the site never requested", async () => {
    const site = "https://avalanche.ca/weather/stations/20";
    const n = net({
      [OTHER_ROBOTS]: notFound,
      [OTHER_URL]: redirectTo(site),
      "https://avalanche.ca/robots.txt": notFound,
      [site]: json("x"),
    });
    refusedWith(
      await get(fetcher(n.fn))({ url: OTHER_URL }, [OTHER_HOST, "avalanche.ca"]),
      "redirect",
    );
    assert.deepEqual(
      n.calls.filter((c) => c.includes("//avalanche.ca")),
      [],
    );
  });
});

describe("§20.30 fetch guard: with consent the request goes out as usual", () => {
  it("consent passed: robots.txt (404 = no rules), then the URL; 200 with the body", async () => {
    const n = net({ [ROBOTS]: notFound, [URL_AV]: json(BODY) });
    const r = await get(fetcher(n.fn))({ url: URL_AV }, [HOST], WITH);
    assert.ok(r.ok, JSON.stringify(r));
    assert.equal(r.response.status, 200);
    assert.equal(r.response.url, URL_AV);
    assert.equal(r.response.final_url, URL_AV);
    assert.equal(Buffer.from(r.response.body).toString("utf8"), BODY);
    assert.deepEqual(n.calls, [ROBOTS, URL_AV]);
  });
  it("a 301 to another station on the same host is NOT followed: exactly one data request, the 301 is returned as it is", async () => {
    const other = roundUrlOf(21, T0);
    const n = net({
      [ROBOTS]: notFound,
      [URL_AV]: () => new Response(null, { status: 301, headers: { location: other } }),
      [other]: json(BODY),
    });
    const r = await get(fetcher(n.fn))({ url: URL_AV }, [HOST], WITH);
    assert.ok(r.ok, JSON.stringify(r));
    assert.equal(r.response.status, 301);
    assert.equal(r.response.url, URL_AV);
    assert.equal(r.response.final_url, URL_AV);
    assert.deepEqual(n.calls, [ROBOTS, URL_AV]);
  });
  it("every redirect status (301, 302, 303, 307, 308), also to another host, stays unfollowed: one data request", async () => {
    for (const status of [301, 302, 303, 307, 308]) {
      const n = net({
        [ROBOTS]: notFound,
        [URL_AV]: () =>
          new Response(null, {
            status,
            headers: { location: "https://evil.example.org/stations/20/measurements" },
          }),
      });
      const r = await get(fetcher(n.fn))({ url: URL_AV }, [HOST], WITH);
      assert.ok(r.ok, JSON.stringify(r));
      assert.equal(r.response.status, status);
      assert.equal(r.response.final_url, URL_AV);
      assert.deepEqual(n.calls, [ROBOTS, URL_AV], String(status));
    }
  });
  it("control: another host still follows a redirect inside its allowed hosts", async () => {
    const target = `https://${OTHER_HOST}/ch.meteoschweiz.ogd-nime/zer/second.csv`;
    const n = net({
      [OTHER_ROBOTS]: notFound,
      [OTHER_URL]: redirectTo(target),
      [target]: json("x"),
    });
    const r = await get(fetcher(n.fn))({ url: OTHER_URL }, [OTHER_HOST]);
    assert.ok(r.ok, JSON.stringify(r));
    assert.equal(r.response.final_url, target);
  });
  it("robots.txt that disallows the path stops the request (robots)", async () => {
    const n = net({
      [ROBOTS]: () => new Response("User-agent: *\nDisallow: /stations/\n", { status: 200 }),
      [URL_AV]: json(BODY),
    });
    refusedWith(await get(fetcher(n.fn))({ url: URL_AV }, [HOST], WITH), "robots");
    assert.deepEqual(n.calls, [ROBOTS]);
  });
});

describe("§20.30 per-host body cap: 256 KiB for weather.prod.avalanche.ca (the generic 5 MiB cap is far above need)", () => {
  it("HOST_MAX_BYTES has the host at 262144 bytes, frozen, below the generic cap; the host is a consent host", () => {
    assert.equal(HOST_MAX_BYTES[HOST], 262_144);
    assert.equal(Math.min(MAX_BODY_BYTES, 262_144), 262_144);
    assert.ok(Object.isFrozen(HOST_MAX_BYTES));
    assert.ok(CONSENT_HOSTS.includes(HOST));
  });
  it("a body of exactly 262144 bytes is read; one byte more is too_large (streamed)", async () => {
    const ok = "[" + " ".repeat(262_144 - 2) + "]";
    const n1 = net({ [ROBOTS]: notFound, [URL_AV]: json(ok) });
    const r1 = await get(fetcher(n1.fn))({ url: URL_AV }, [HOST], WITH);
    assert.ok(r1.ok, JSON.stringify(r1));
    assert.equal(r1.response.body.length, 262_144);
    const n2 = net({ [ROBOTS]: notFound, [URL_AV]: json(ok + " ") });
    refusedWith(await get(fetcher(n2.fn))({ url: URL_AV }, [HOST], WITH), "too_large");
  });
  it("a content-length over the cap is refused before the body is read", async () => {
    const n = net({
      [ROBOTS]: notFound,
      [URL_AV]: () =>
        new Response("[]", {
          status: 200,
          headers: { "content-type": "application/json", "content-length": "300000" },
        }),
    });
    refusedWith(await get(fetcher(n.fn))({ url: URL_AV }, [HOST], WITH), "too_large");
  });
  it("another host keeps the generic cap: a 300 KB body from another allowed host is read", async () => {
    const big = "x".repeat(300_000);
    const n = net({ [OTHER_ROBOTS]: notFound, [OTHER_URL]: json(big) });
    const r = await get(fetcher(n.fn))({ url: OTHER_URL }, [OTHER_HOST]);
    assert.ok(r.ok, JSON.stringify(r));
  });
});

describe("§20.30 other hosts are unchanged", () => {
  it("a request to another host without any consent is fetched (control)", async () => {
    const n = net({ [OTHER_ROBOTS]: notFound, [OTHER_URL]: json("x") });
    const r = await get(fetcher(n.fn))({ url: OTHER_URL }, [OTHER_HOST]);
    assert.ok(r.ok, JSON.stringify(r));
    assert.deepEqual(n.calls, [OTHER_ROBOTS, OTHER_URL]);
  });
  it("a look-alike host (weather.prod.avalanche.ca.example.org) is not the API: normal host rules apply", async () => {
    const u = `https://${HOST}.example.org/stations/20/measurements`;
    const n = net({ [`https://${HOST}.example.org/robots.txt`]: notFound, [u]: json("{}") });
    const r = await get(fetcher(n.fn))({ url: u }, [`${HOST}.example.org`]);
    assert.ok(r.ok, JSON.stringify(r));
  });
});

describe("§20.30 the fetch guard covers the pinned host of every consent network", () => {
  for (const n of CONSENT_NETWORKS)
    it(`${n}: ${NETWORKS[n].host} without consent is consent_missing, nothing sent`, async () => {
      const h = NETWORKS[n].host;
      const net1 = net({});
      refusedWith(await get(fetcher(net1.fn))({ url: `https://${h}/x` }, [h]), "consent_missing");
      assert.deepEqual(net1.calls, []);
    });
});
