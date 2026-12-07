// docs/oracle.md §20.25 consent gate, runtime guard: "the fetcher refuses any request to api.arpa.veneto.it for a source
// without consent (consent_missing)". Through the real createFetcher with an injected fetch (offline, as
// fetch.test.ts). Written from the spec only.
//
// ASSUMED INTERFACE (the spec does not say how the fetcher learns the source's consent; name matched to the dev's
// after the fact): get(req, allowedHosts, { consent: true }) for a source that carries `consent`. With nothing passed
// (or consent false), a request to api.arpa.veneto.it is refused with error "consent_missing" BEFORE anything is sent (no
// robots.txt, no redirect hop).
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
import { FILE_MP, MP, endpointOf, fixtureText } from "../../helpers/arpav.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

const T0 = Date.parse("2026-12-04T19:28:30Z");
const URL_ARPAV = endpointOf(MP);
const MP_TEXT = fixtureText(FILE_MP);
const ROBOTS_ARPAV = "https://api.arpa.veneto.it/robots.txt";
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
const notFound = () =>
  new Response("nope", { status: 404, headers: { "content-type": "text/html" } });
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
const touchedArpav = (calls: string[]) =>
  calls.filter((u) => new URL(u).hostname.replace(/\.$/, "") === "api.arpa.veneto.it");

describe("§20.25 fetch guard: api.arpa.veneto.it without consent is consent_missing, nothing is sent", () => {
  it("no consent passed at all: error consent_missing, zero requests (not even robots.txt)", async () => {
    const n = net({ [ROBOTS_ARPAV]: notFound, [URL_ARPAV]: json(MP_TEXT) });
    const r = await get(fetcher(n.fn))({ url: URL_ARPAV }, ["api.arpa.veneto.it"]);
    refusedWith(r, "consent_missing");
    assert.deepEqual(n.calls, []);
  });
  it("consent: false passed: consent_missing, zero requests", async () => {
    const n = net({ [ROBOTS_ARPAV]: notFound, [URL_ARPAV]: json(MP_TEXT) });
    const r = await get(fetcher(n.fn))({ url: URL_ARPAV }, ["api.arpa.veneto.it"], {
      consent: false,
    });
    refusedWith(r, "consent_missing");
    assert.deepEqual(n.calls, []);
  });
  it("an options object without consent ({}) passed: consent_missing", async () => {
    const n = net({ [ROBOTS_ARPAV]: notFound, [URL_ARPAV]: json(MP_TEXT) });
    const r = await get(fetcher(n.fn))({ url: URL_ARPAV }, ["api.arpa.veneto.it"], {});
    refusedWith(r, "consent_missing");
    assert.deepEqual(n.calls, []);
  });
  it("any path on api.arpa.veneto.it is guarded (https://api.arpa.veneto.it/robots.txt itself, the home page)", async () => {
    for (const u of ["https://api.arpa.veneto.it/", "https://api.arpa.veneto.it/weather/"]) {
      const n = net({});
      refusedWith(await get(fetcher(n.fn))({ url: u }, ["api.arpa.veneto.it"]), "consent_missing");
      assert.deepEqual(n.calls, []);
    }
  });
  it("the host in upper case (https://API.ARPA.VENETO.IT/…) is the same host: refused, nothing sent", async () => {
    const n = net({});
    const r = await get(fetcher(n.fn))(
      { url: URL_ARPAV.replace("https://api.arpa.veneto.it/", "https://API.ARPA.VENETO.IT/") },
      ["api.arpa.veneto.it"],
    );
    assert.equal(r.ok, false);
    assert.deepEqual(touchedArpav(n.calls), []);
  });
  it("a redirect from another allowed host to api.arpa.veneto.it without consent: refused, api.arpa.veneto.it never requested", async () => {
    const n = net({
      [OTHER_ROBOTS]: notFound,
      [OTHER_URL]: redirectTo(URL_ARPAV),
      [ROBOTS_ARPAV]: notFound,
      [URL_ARPAV]: json(MP_TEXT),
    });
    const r = await get(fetcher(n.fn))({ url: OTHER_URL }, [OTHER_HOST, "api.arpa.veneto.it"]);
    refusedWith(r, "consent_missing");
    assert.deepEqual(touchedArpav(n.calls), []);
  });
});

describe("§20.25 fetch guard: with consent the request goes out as usual", () => {
  it("consent passed: robots.txt, then the URL; 200 with the body", async () => {
    const n = net({ [ROBOTS_ARPAV]: notFound, [URL_ARPAV]: json(MP_TEXT) });
    const r = await get(fetcher(n.fn))({ url: URL_ARPAV }, ["api.arpa.veneto.it"], WITH);
    assert.ok(r.ok, JSON.stringify(r));
    assert.equal(r.response.status, 200);
    assert.equal(Buffer.from(r.response.body).toString("utf8"), MP_TEXT);
    assert.deepEqual(n.calls, [ROBOTS_ARPAV, URL_ARPAV]);
  });
});

describe("§20.25 fetch guard: other hosts are unchanged", () => {
  it("a request to another host without any consent is fetched (control)", async () => {
    const n = net({ [OTHER_ROBOTS]: notFound, [OTHER_URL]: json("x") });
    const r = await get(fetcher(n.fn))({ url: OTHER_URL }, [OTHER_HOST]);
    assert.ok(r.ok, JSON.stringify(r));
    assert.deepEqual(n.calls, [OTHER_ROBOTS, OTHER_URL]);
  });
  it("a look-alike host (api.arpa.veneto.it.example.org) is not api.arpa.veneto.it: normal host rules apply, no consent_missing", async () => {
    const u = "https://api.arpa.veneto.it.example.org/weather/graph-data";
    const n = net({
      ["https://api.arpa.veneto.it.example.org/robots.txt"]: notFound,
      [u]: json("{}"),
    });
    const r = await get(fetcher(n.fn))({ url: u }, ["api.arpa.veneto.it.example.org"]);
    assert.ok(r.ok, JSON.stringify(r));
  });
});
