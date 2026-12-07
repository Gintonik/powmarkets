// docs/oracle.md §20.24 consent gate, runtime guard: "the fetcher refuses api-la-dok.bayern.de (and any subdomain;
// robots.txt and redirect hops included) for a source without consent (consent_missing), before any network use".
// Through the real createFetcher with an injected fetch (offline). Written from the spec only.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  createFetcher,
  memoryRobotsCache,
  type FetchFn,
  type FetchOutcome,
} from "../../../src/fetch.ts";
import type { FetchRequest } from "../../../src/adapter.ts";
import { installOfflineFetch, publicLookup } from "../../helpers/readers.ts";
import { CONSENT_NETWORKS, NETWORKS } from "../../../src/sources.ts";
import { HOST, bodyAt, urlOf, utc } from "../../helpers/lwd-bayern.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

const T0 = Date.parse("2026-12-10T10:00:30Z");
const URL_LWD = urlOf(2);
const BODY = bodyAt(2, utc(2026, 12, 4, 10));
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
const json = (body: string) => () =>
  new Response(body, { status: 200, headers: { "content-type": "application/json" } });
// the service's own 404 for an unknown path: HTTP 404 with a JSON body "Url not found"
const notFound = () =>
  new Response("Url not found", { status: 404, headers: { "content-type": "application/json" } });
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

describe("§20.24 fetch guard: api-la-dok.bayern.de without consent is consent_missing, nothing is sent", () => {
  it("no consent passed at all: error consent_missing, zero requests (not even robots.txt)", async () => {
    const n = net({ [ROBOTS]: notFound, [URL_LWD]: json(BODY) });
    refusedWith(await get(fetcher(n.fn))({ url: URL_LWD }, [HOST]), "consent_missing");
    assert.deepEqual(n.calls, []);
  });
  it("consent: false, and an options object without consent ({}): consent_missing, zero requests", async () => {
    for (const opts of [{ consent: false }, {}]) {
      const n = net({ [ROBOTS]: notFound, [URL_LWD]: json(BODY) });
      refusedWith(await get(fetcher(n.fn))({ url: URL_LWD }, [HOST], opts), "consent_missing");
      assert.deepEqual(n.calls, []);
    }
  });
  it("any path on the host is guarded (the station list, robots.txt itself, the root)", async () => {
    for (const u of [
      `https://${HOST}/public/weatherstations/all`,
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
      URL_LWD.replace(HOST, HOST.toUpperCase()),
      URL_LWD.replace(HOST, `x.${HOST}`),
      URL_LWD.replace(HOST, `${HOST}.`),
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
      [OTHER_URL]: redirectTo(URL_LWD),
      [ROBOTS]: notFound,
      [URL_LWD]: json(BODY),
    });
    refusedWith(
      await get(fetcher(n.fn))({ url: OTHER_URL }, [OTHER_HOST, HOST]),
      "consent_missing",
    );
    assert.deepEqual(touched(n.calls), []);
  });
  it("the site host lawinenwarndienst.bayern.de is a different host (not guarded by this entry)", async () => {
    const u = "https://lawinenwarndienst.bayern.de/robots.txt";
    const n = net({ [u]: () => new Response("User-agent: *\nDisallow:\n", { status: 200 }) });
    const r = await get(fetcher(n.fn))({ url: u }, ["lawinenwarndienst.bayern.de"]);
    assert.notEqual((r as { error?: string }).error, "consent_missing");
  });
});

describe("§20.24 fetch guard: with consent the request goes out as usual", () => {
  it("consent passed: robots.txt (404 JSON 'Url not found' = no rules), then the URL; 200 with the body", async () => {
    const n = net({ [ROBOTS]: notFound, [URL_LWD]: json(BODY) });
    const r = await get(fetcher(n.fn))({ url: URL_LWD }, [HOST], WITH);
    assert.ok(r.ok, JSON.stringify(r));
    assert.equal(r.response.status, 200);
    assert.equal(Buffer.from(r.response.body).toString("utf8"), BODY);
    assert.deepEqual(n.calls, [ROBOTS, URL_LWD]);
  });
});

describe("§20.24 fetch guard: other hosts are unchanged", () => {
  it("a request to another host without any consent is fetched (control)", async () => {
    const n = net({ [OTHER_ROBOTS]: notFound, [OTHER_URL]: json("x") });
    const r = await get(fetcher(n.fn))({ url: OTHER_URL }, [OTHER_HOST]);
    assert.ok(r.ok, JSON.stringify(r));
    assert.deepEqual(n.calls, [OTHER_ROBOTS, OTHER_URL]);
  });
  it("a look-alike host (api-la-dok.bayern.de.example.org) is not the API: normal host rules apply", async () => {
    const u = `https://${HOST}.example.org/public/weatherWeb/2`;
    const n = net({ [`https://${HOST}.example.org/robots.txt`]: notFound, [u]: json("{}") });
    const r = await get(fetcher(n.fn))({ url: u }, [`${HOST}.example.org`]);
    assert.ok(r.ok, JSON.stringify(r));
  });
});

describe("§20.24 the fetch guard covers the pinned host of every consent network", () => {
  for (const n of CONSENT_NETWORKS)
    it(`${n}: ${NETWORKS[n].host} without consent is consent_missing, nothing sent`, async () => {
      const h = NETWORKS[n].host;
      const net1 = net({});
      refusedWith(await get(fetcher(net1.fn))({ url: `https://${h}/x` }, [h]), "consent_missing");
      assert.deepEqual(net1.calls, []);
    });
});
