// docs/oracle.md §20.23 consent gate, runtime guard: the fetcher refuses every request to wiski.tirol.gv.at and
// lawinen.at for a source without consent (consent_missing), before anything is sent (robots.txt and redirect hops
// included). Through the real createFetcher with an injected fetch (offline). Written from the spec only.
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
import { OOE, SBG, TIROL, VOR, endpointOf, gzFixture } from "../../helpers/lwd-smet.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

const T0 = Date.parse("2026-12-10T10:00:30Z");
const CASES = [
  ["tirol", "wiski.tirol.gv.at", endpointOf(TIROL, "SAUL2"), "SAUL2"],
  ["vor", "lawinen.at", endpointOf(VOR, "ZURS1"), "ZURS1"],
  ["sbg", "lawinen.at", endpointOf(SBG, "ZWOE1"), "ZWOE1"],
  ["ooe", "lawinen.at", endpointOf(OOE, "KATR1"), "KATR1"],
] as const;

function net(routes: Record<string, () => Response>) {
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
const gzBody = (id: string) => () =>
  new Response(gzFixture(id), { status: 200, headers: { "content-type": "application/x-gzip" } });
const notFound = () =>
  new Response("nope", { status: 404, headers: { "content-type": "text/html" } });
const redirectTo = (loc: string) => () =>
  new Response(null, { status: 302, headers: { location: loc } });
const fetcher = (fn: FetchFn) =>
  createFetcher({ fetch: fn, now: () => T0, robots: memoryRobotsCache(), lookup: publicLookup });
type Get = (req: unknown, hosts: readonly string[], opts?: unknown) => Promise<FetchOutcome>;
const get =
  (f: ReturnType<typeof fetcher>): Get =>
  (req, hosts, opts) =>
    f.get(req as FetchRequest, hosts, opts as never);
function refusedWith(r: FetchOutcome, kind: string): void {
  if (r.ok) assert.fail(`expected ${kind}, got ok`);
  assert.equal(r.error, kind, JSON.stringify(r));
}
const touched = (calls: string[], host: string) =>
  calls.filter((u) => new URL(u).hostname === host);

describe("§20.23 fetch guard: the two hosts without consent are consent_missing, nothing is sent", () => {
  for (const [name, host, url, id] of CASES) {
    it(`${name}: no consent, consent false, {}: zero requests (not even robots.txt)`, async () => {
      for (const opts of [undefined, { consent: false }, {}]) {
        const n = net({ [`https://${host}/robots.txt`]: notFound, [url]: gzBody(id) });
        refusedWith(await get(fetcher(n.fn))({ url }, [host], opts), "consent_missing");
        assert.deepEqual(n.calls, []);
      }
    });
    it(`${name}: any path on ${host} is guarded; upper-case host too`, async () => {
      const n = net({});
      refusedWith(await get(fetcher(n.fn))({ url: `https://${host}/` }, [host]), "consent_missing");
      const r = await get(fetcher(n.fn))({ url: url.replace(host, host.toUpperCase()) }, [host]);
      assert.equal(r.ok, false);
      assert.deepEqual(touched(n.calls, host), []);
    });
    it(`${name}: with consent: robots.txt, then the file, 200 with the gzip bytes`, async () => {
      const n = net({ [`https://${host}/robots.txt`]: notFound, [url]: gzBody(id) });
      const r = await get(fetcher(n.fn))({ url }, [host], { consent: true });
      assert.ok(r.ok, JSON.stringify(r));
      assert.equal(r.response.status, 200);
      assert.equal(r.response.headers["content-type"], "application/x-gzip");
      assert.deepEqual(Buffer.from(r.response.body), gzFixture(id));
      assert.deepEqual(n.calls, [`https://${host}/robots.txt`, url]);
    });
  }
  it("a redirect from another allowed host to wiski.tirol.gv.at without consent: refused, never requested", async () => {
    const other = "data.geo.admin.ch";
    const u = `https://${other}/x`;
    const n = net({
      [`https://${other}/robots.txt`]: notFound,
      [u]: redirectTo(CASES[0][2]),
      [CASES[0][2]]: gzBody("SAUL2"),
    });
    refusedWith(
      await get(fetcher(n.fn))({ url: u }, [other, "wiski.tirol.gv.at"]),
      "consent_missing",
    );
    assert.deepEqual(touched(n.calls, "wiski.tirol.gv.at"), []);
  });
  it("a robots.txt that disallows everything is honoured with consent (robots refusal)", async () => {
    const n = net({
      "https://lawinen.at/robots.txt": () =>
        new Response("User-agent: *\nDisallow: /\n", {
          status: 200,
          headers: { "content-type": "text/plain" },
        }),
    });
    const r = await get(fetcher(n.fn))({ url: CASES[1][2] }, ["lawinen.at"], { consent: true });
    refusedWith(r, "robots");
  });
  it("look-alike hosts are not guarded: normal rules", async () => {
    const u = "https://lawinen.at.example.org/x";
    const n = net({
      "https://lawinen.at.example.org/robots.txt": notFound,
      [u]: () => new Response("{}"),
    });
    const r = await get(fetcher(n.fn))({ url: u }, ["lawinen.at.example.org"]);
    assert.ok(r.ok, JSON.stringify(r));
  });
});
