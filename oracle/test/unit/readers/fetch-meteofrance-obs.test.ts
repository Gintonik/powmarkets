// docs/oracle.md §20.22 "The API key": through the real createFetcher with an injected fetch (offline, as
// fetch-nwac.test.ts), a THROWAWAY key:
//  - sent only as the request header `apikey: <key>`, only to public-api.meteofrance.fr, only on a request whose URL
//    passed the entry's host and endpoint checks (never on robots.txt, never to another host, never as ?apikey=);
//  - redirects are not followed for this network: a 3xx is a failed call, so the header never reaches another host;
//  - the key is in no URL, no error message, no outcome the fetcher returns;
//  - no credential → no meteofrance-obs request at all (nothing sent, not even robots.txt).
// ASSUMED INTERFACE: createFetcher({ …, meteofranceKey?: string | null }) (the process reads the key once at start
// and hands it to its fetcher). Written from the spec only.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  createFetcher,
  memoryRobotsCache,
  type FetchFn,
  type FetchOutcome,
} from "../../../src/fetch.ts";
import { installOfflineFetch, publicLookup } from "../../helpers/readers.ts";
import {
  recordedText,
  MF_HOST,
  MF_STATION,
  holdsKey,
  mfLatestUrl,
  mfUrl,
  throwawayKey,
  utc,
} from "../../helpers/meteofrance-obs.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

const T0 = Date.parse("2026-12-04T07:10:30Z");
const URL_MF = mfUrl(MF_STATION, utc(2026, 12, 4, 7));
const ROBOTS_MF = `https://${MF_HOST}/robots.txt`;
const OTHER_HOST = "data.geo.admin.ch";
const OTHER_URL = `https://${OTHER_HOST}/ch.meteoschweiz.ogd-nime/zer/ogd-nime_zer_d_recent.csv`;
const OTHER_ROBOTS = `https://${OTHER_HOST}/robots.txt`;

type Handler = (init: RequestInit) => Response | Promise<Response>;
interface Seen {
  url: string;
  apikey: string | null;
  headerNames: string[];
}
function net(routes: Record<string, Handler>) {
  const seen: Seen[] = [];
  const fn: FetchFn = (url, init) => {
    const u = new URL(url).href;
    const h = new Headers(init.headers);
    seen.push({ url: u, apikey: h.get("apikey"), headerNames: [...h.keys()] });
    const r = routes[u];
    if (r === undefined) return Promise.reject(new TypeError(`no route for ${u}`));
    return Promise.resolve(r(init));
  };
  return { fn, seen };
}
const json = (body: string) => () =>
  new Response(body, { status: 200, headers: { "content-type": "application/json" } });
const notFound = () =>
  new Response("nope", { status: 404, headers: { "content-type": "text/html" } });
const redirect = (status: number, loc: string) => () =>
  new Response(null, { status, headers: { location: loc } });

function fetcher(fn: FetchFn, key: string | null | undefined) {
  const base = { fetch: fn, now: () => T0, robots: memoryRobotsCache(), lookup: publicLookup };
  return createFetcher(key === undefined ? base : { ...base, meteofranceKey: key });
}
const get = (
  f: ReturnType<typeof fetcher>,
  url: string,
  hosts: readonly string[],
): Promise<FetchOutcome> => f.get({ url }, hosts);
const leakFree = (r: FetchOutcome, key: string) => {
  assert.ok(
    !holdsKey(
      JSON.stringify(r, (_k, v: unknown) => (v instanceof Uint8Array ? "<bytes>" : v)),
      key,
    ),
    `outcome holds the key: ${JSON.stringify(r).slice(0, 300)}`,
  );
};

// ---------------------------------------------------------------- the header

describe("§20.22 the key goes only as the `apikey` header to the pinned host, on the endpoint", () => {
  it("GET the §20.22 URL: robots.txt without the header, then the URL with `apikey: <key>`; 200 with the body", async () => {
    const key = throwawayKey();
    const n = net({ [ROBOTS_MF]: notFound, [URL_MF]: json(recordedText("0700")) });
    const r = await get(fetcher(n.fn, key), URL_MF, [MF_HOST]);
    assert.ok(r.ok, JSON.stringify(r));
    assert.equal(Buffer.from(r.response.body).toString("utf8"), recordedText("0700"));
    const api = n.seen.filter((s) => s.url === URL_MF);
    assert.equal(api.length, 1);
    assert.equal(api[0]!.apikey, key);
    for (const s of n.seen.filter((x) => x.url !== URL_MF))
      assert.equal(s.apikey, null, `key sent to ${s.url}`);
    for (const s of n.seen) assert.ok(!holdsKey(s.url, key), `key in URL ${s.url}`);
    leakFree(r, key);
  });
  it("the display recorder's no-date URL on the same endpoint also carries the header (and only it)", async () => {
    const key = throwawayKey();
    const u = mfLatestUrl(MF_STATION);
    const n = net({ [ROBOTS_MF]: notFound, [u]: json(recordedText("0700")) });
    const r = await get(fetcher(n.fn, key), u, [MF_HOST]);
    assert.ok(r.ok, JSON.stringify(r));
    assert.equal(n.seen.find((s) => s.url === u)?.apikey, key);
    assert.equal(n.seen.find((s) => s.url === ROBOTS_MF)?.apikey ?? null, null);
  });
  it("the stored response keeps no request header (RawResponse.headers has no apikey)", async () => {
    const key = throwawayKey();
    const n = net({ [ROBOTS_MF]: notFound, [URL_MF]: json(recordedText("0700")) });
    const r = await get(fetcher(n.fn, key), URL_MF, [MF_HOST]);
    assert.ok(r.ok);
    assert.ok(!Object.keys(r.response.headers).some((k) => /apikey|authorization/i.test(k)));
    leakFree(r, key);
  });
  it("another host never gets the header, even with the key loaded (data.geo.admin.ch)", async () => {
    const key = throwawayKey();
    const n = net({ [OTHER_ROBOTS]: notFound, [OTHER_URL]: json("x") });
    const r = await get(fetcher(n.fn, key), OTHER_URL, [OTHER_HOST]);
    assert.ok(r.ok, JSON.stringify(r));
    for (const s of n.seen) {
      assert.equal(s.apikey, null, `key sent to ${s.url}`);
      assert.ok(!s.headerNames.includes("apikey"));
    }
  });
  it("a look-alike host (public-api.meteofrance.fr.example.org) never gets the header", async () => {
    const key = throwawayKey();
    const u = URL_MF.replace(MF_HOST, `${MF_HOST}.example.org`);
    const n = net({ [`https://${MF_HOST}.example.org/robots.txt`]: notFound, [u]: json("[]") });
    await get(fetcher(n.fn, key), u, [`${MF_HOST}.example.org`]);
    for (const s of n.seen) assert.equal(s.apikey, null, `key sent to ${s.url}`);
  });
  for (const [label, u] of [
    [
      "another path on the pinned host (/public/DPPaquetObs/v1/…)",
      `https://${MF_HOST}/public/DPPaquetObs/v1/paquet/horaire?id_station=${MF_STATION}&format=json`,
    ],
    ["the 6-minute product", URL_MF.replace("station/horaire", "station/infrahoraire-6m")],
    ["the host's root", `https://${MF_HOST}/`],
    ["the endpoint with an extra parameter", `${URL_MF}&x=1`],
    ["the endpoint with a non-8-digit station", URL_MF.replace(MF_STATION, "7405640")],
  ] as const)
    it(`${label}: never sent with the header`, async () => {
      const key = throwawayKey();
      const n = net({ [ROBOTS_MF]: notFound, [u]: json("[]") });
      const r = await get(fetcher(n.fn, key), u, [MF_HOST]);
      for (const s of n.seen) assert.equal(s.apikey, null, `key sent to ${s.url}`);
      leakFree(r, key);
    });
  it("a request whose host is not in allowed_hosts is refused before anything is sent (no header anywhere)", async () => {
    const key = throwawayKey();
    const n = net({ [ROBOTS_MF]: notFound, [URL_MF]: json("[]") });
    const r = await get(fetcher(n.fn, key), URL_MF, [OTHER_HOST]);
    assert.equal(r.ok, false);
    assert.deepEqual(n.seen, []);
    leakFree(r, key);
  });
});

// ---------------------------------------------------------------- redirects

describe("§20.22 redirects are not followed for this network (a 3xx is a failed call)", () => {
  for (const status of [301, 302, 303, 307, 308]) {
    it(`${String(status)} to another allowed host: not followed, the other host never contacted`, async () => {
      const key = throwawayKey();
      const n = net({
        [ROBOTS_MF]: notFound,
        [URL_MF]: redirect(status, OTHER_URL),
        [OTHER_ROBOTS]: notFound,
        [OTHER_URL]: json("[]"),
      });
      const r = await get(fetcher(n.fn, key), URL_MF, [MF_HOST, OTHER_HOST]);
      assert.equal(
        n.seen.find((s) => s.url === URL_MF)?.apikey,
        key,
        "precondition: the call carried the key",
      );
      assert.deepEqual(
        n.seen.filter((s) => new URL(s.url).hostname === OTHER_HOST).map((s) => s.url),
        [],
        "the redirect was followed",
      );
      assert.ok(!r.ok || (r.response.status >= 300 && r.response.status < 400), JSON.stringify(r));
      leakFree(r, key);
    });
    it(`${String(status)} to another URL on the same host: not followed (one API request only)`, async () => {
      const key = throwawayKey();
      const other = mfUrl(MF_STATION, utc(2026, 12, 4, 6));
      const n = net({
        [ROBOTS_MF]: notFound,
        [URL_MF]: redirect(status, other),
        [other]: json("[]"),
      });
      const r = await get(fetcher(n.fn, key), URL_MF, [MF_HOST]);
      assert.deepEqual(
        n.seen.filter((s) => s.url !== ROBOTS_MF).map((s) => s.url),
        [URL_MF],
      );
      assert.ok(!r.ok || (r.response.status >= 300 && r.response.status < 400), JSON.stringify(r));
    });
  }
  it("a redirect from another host TO the pinned host never adds the header on that hop", async () => {
    const key = throwawayKey();
    const n = net({
      [OTHER_ROBOTS]: notFound,
      [OTHER_URL]: redirect(302, URL_MF),
      [ROBOTS_MF]: notFound,
      [URL_MF]: json("[]"),
    });
    await get(fetcher(n.fn, key), OTHER_URL, [OTHER_HOST, MF_HOST]);
    for (const s of n.seen) assert.equal(s.apikey, null, `key sent on a redirect hop to ${s.url}`);
  });
  it("control: the fetcher still follows a redirect on another network (data.geo.admin.ch → itself)", async () => {
    const to = `https://${OTHER_HOST}/x.csv`;
    const n = net({ [OTHER_ROBOTS]: notFound, [OTHER_URL]: redirect(302, to), [to]: json("x") });
    const r = await get(fetcher(n.fn, throwawayKey()), OTHER_URL, [OTHER_HOST]);
    assert.ok(r.ok, JSON.stringify(r));
    assert.equal(r.response.final_url, to);
  });
});

// ---------------------------------------------------------------- errors never carry the key

describe("§20.22 the key is in no error, whatever fails", () => {
  const cases: [string, Handler][] = [
    [
      "a 429 whose body echoes the key",
      (i) =>
        new Response(`throttled ${new Headers(i.headers).get("apikey") ?? ""}`, { status: 429 }),
    ],
    [
      "a 401 (key refused by the API)",
      () => new Response('{"code":"900901","description":"Invalid Credentials"}', { status: 401 }),
    ],
    ["a 500", () => new Response("boom", { status: 500 })],
    [
      "a transport error whose message names the header",
      (i) => {
        throw new TypeError(
          `socket hang up; header apikey: ${new Headers(i.headers).get("apikey") ?? ""}`,
        );
      },
    ],
    [
      "a body over the size limit",
      () => new Response(new Uint8Array(6 * 1024 * 1024), { status: 200 }),
    ],
  ];
  for (const [label, h] of cases)
    it(`${label}: the outcome (ok or not, its detail and url) never holds the key`, async () => {
      const key = throwawayKey();
      const n = net({ [ROBOTS_MF]: notFound, [URL_MF]: h });
      let r: FetchOutcome;
      const pre = () => {
        assert.equal(
          n.seen.find((s) => s.url === URL_MF)?.apikey,
          key,
          "precondition: the API call carried the key (else this check is vacuous)",
        );
      };
      try {
        r = await get(fetcher(n.fn, key), URL_MF, [MF_HOST]);
        pre();
      } catch (e) {
        pre();
        assert.ok(
          !holdsKey(String(e) + String((e as Error).stack), key),
          "a thrown error holds the key",
        );
        return;
      }
      if (r.ok) assert.ok(!holdsKey(r.response.url + r.response.final_url, key));
      else assert.ok(!holdsKey(r.detail + r.url, key), r.detail);
    });
});

// ---------------------------------------------------------------- no credential

describe("§20.22 no credential → no meteofrance-obs request (nothing sent at all)", () => {
  for (const [label, key] of [
    ["no meteofranceKey option", undefined],
    ["meteofranceKey null", null],
  ] as const)
    it(`${label}: the §20.22 URL is refused, zero requests (not even robots.txt)`, async () => {
      const n = net({ [ROBOTS_MF]: notFound, [URL_MF]: json(recordedText("0700")) });
      const r = await get(fetcher(n.fn, key), URL_MF, [MF_HOST]);
      assert.equal(r.ok, false, JSON.stringify(r));
      assert.deepEqual(n.seen, []);
    });
  it("without a key, other hosts are fetched as usual (control)", async () => {
    const n = net({ [OTHER_ROBOTS]: notFound, [OTHER_URL]: json("x") });
    const r = await get(fetcher(n.fn, undefined), OTHER_URL, [OTHER_HOST]);
    assert.ok(r.ok, JSON.stringify(r));
  });
});
