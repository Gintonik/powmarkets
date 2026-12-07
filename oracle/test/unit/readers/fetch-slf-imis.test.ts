// docs/oracle.md §20.19 through the real createFetcher with an injected fetch (offline, as fetch-nwac.test.ts):
// slf-imis needs no consent (CC BY 4.0; robots.txt on measurement-api.slf.ch is 404), so a request to the §20.19
// endpoint goes out as usual without any consent option (robots.txt, then the URL), unlike nwac.us; the normal host
// rules still apply (a redirect to a host outside allowed_hosts is refused). Written from the spec only.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  createFetcher,
  memoryRobotsCache,
  type FetchFn,
  type FetchOutcome,
} from "../../../src/fetch.ts";
import { installOfflineFetch, publicLookup } from "../../helpers/readers.ts";
import { HOST, REAL_WFJ2_TEXT, slfUrl } from "../../helpers/slf-imis.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

const T0 = Date.parse("2026-12-04T11:45:00Z");
const URL_SLF = slfUrl("WFJ2");
const ROBOTS = `https://${HOST}/robots.txt`;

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
const json = (body: string) => () =>
  new Response(body, { status: 200, headers: { "content-type": "application/json" } });
const notFound = () =>
  new Response('{"detail":"Not Found"}', {
    status: 404,
    headers: { "content-type": "application/json" },
  });
const redirectTo = (loc: string) => () =>
  new Response(null, { status: 302, headers: { location: loc } });
const fetcher = (fn: FetchFn) =>
  createFetcher({ fetch: fn, now: () => T0, robots: memoryRobotsCache(), lookup: publicLookup });
const get = (
  f: ReturnType<typeof fetcher>,
  url: string,
  hosts: readonly string[],
): Promise<FetchOutcome> => f.get({ url }, hosts);

describe("§20.19 fetch: no consent gate for measurement-api.slf.ch", () => {
  it("no consent option at all: robots.txt (404 = no rules), then the endpoint; 200 with the body", async () => {
    const n = net({ [ROBOTS]: notFound, [URL_SLF]: json(REAL_WFJ2_TEXT) });
    const r = await get(fetcher(n.fn), URL_SLF, [HOST]);
    assert.ok(r.ok, JSON.stringify(r));
    assert.equal(r.response.status, 200);
    assert.equal(Buffer.from(r.response.body).toString("utf8"), REAL_WFJ2_TEXT);
    assert.deepEqual(n.calls, [ROBOTS, URL_SLF]);
  });
  it("the endpoint with the host outside allowed_hosts is refused, nothing sent to it", async () => {
    const n = net({ [ROBOTS]: notFound, [URL_SLF]: json(REAL_WFJ2_TEXT) });
    const r = await get(fetcher(n.fn), URL_SLF, ["www.slf.ch"]);
    assert.equal(r.ok, false);
    assert.ok(!n.calls.includes(URL_SLF), n.calls.join("\n"));
  });
  it("a redirect from the endpoint to www.slf.ch (not in allowed_hosts) is refused", async () => {
    const other = "https://www.slf.ch/en/";
    const n = net({
      [ROBOTS]: notFound,
      [URL_SLF]: redirectTo(other),
      ["https://www.slf.ch/robots.txt"]: notFound,
      [other]: json("[]"),
    });
    const r = await get(fetcher(n.fn), URL_SLF, [HOST]);
    assert.equal(r.ok, false, JSON.stringify(r));
    assert.ok(!n.calls.includes(other), n.calls.join("\n"));
  });
});
