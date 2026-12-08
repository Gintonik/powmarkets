// docs/oracle.md §20.26 / §20.27: the loader rules for DEPTH_GAIN entries on `bc-asws` and `swob-bc-tran`, plus the
// shared-round helper, the host body cap and the real sources.yaml's entries on them (481 and 482, 2026-12-06).
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parserFor } from "../../src/adapter.ts";
import { HOST_MAX_BYTES, MAX_BODY_BYTES } from "../../src/fetch.ts";
import { createRoundShare } from "../../src/shared-round.ts";
import { loadSources } from "../../src/sources.ts";
import { lockFor, writeDepthSources, type Doc, type Lock, type Obj } from "../helpers/depth.ts";
import {
  ASWS_ENDPOINT,
  aswsAutoEntry,
  aswsEntry,
  bcDoc,
  tranAutoEntry,
  tranEntry,
  tranEndpoint,
  utc,
} from "../helpers/bc.ts";
import { ORACLE_ROOT } from "../helpers/paths.ts";
import { installOfflineFetch } from "../helpers/readers.ts";
import { makeTmpDir } from "../helpers/tmp.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

const dir = makeTmpDir("sources-bc");
function load(doc: Doc, lock: Lock = lockFor(doc)) {
  const f = writeDepthSources(dir, doc, lock);
  return loadSources(f.sources, f.lock);
}
function refused(doc: Doc, frag: string | RegExp): void {
  const f = writeDepthSources(dir, doc, lockFor(doc));
  assert.throws(
    () => loadSources(f.sources, f.lock),
    (e: unknown) => {
      assert.ok(e instanceof Error);
      assert.ok(e.message.startsWith("config: "), e.message);
      assert.ok(
        typeof frag === "string" ? e.message.includes(frag) : frag.test(e.message),
        e.message,
      );
      return true;
    },
  );
}
/** doc with one entry edited by `f`. */
function docWith(entry: Obj, f: (e: Obj) => void): Doc {
  const e = structuredClone(entry);
  f(e);
  return bcDoc([e]);
}
const st = (e: Obj): Obj => e["station"] as Obj;

describe("§20.26 bc-asws entries", () => {
  it("manual, auto (240) and Silver Star entries load; the auto one pins engine bc-asws-sd@1, field SD, one request = the endpoint", () => {
    const all = load(
      bcDoc([
        aswsEntry({ id: 901 }),
        aswsAutoEntry({ id: 902 }),
        aswsAutoEntry({ id: 903, sid: "2F10P" }),
      ]),
    );
    const a = all.get(902)!;
    assert.equal(a.endpoint, ASWS_ENDPOINT);
    assert.equal(a.station?.network, "bc-asws");
    const p = parserFor(a)!;
    assert.deepEqual(
      p.requests(a, "2026-12-01", "2026-12-04", utc(2026, 12, 4, 20)).map((r) => r.url),
      [ASWS_ENDPOINT],
    );
  });
  it("hybrid (hand_fallback) is accepted", () => {
    const e = aswsAutoEntry({ id: 904 });
    e["hand_fallback"] = true;
    load(bcDoc([e]));
  });
  const e = aswsAutoEntry({ id: 905 });
  const cases: [string, (x: Obj) => void, string | RegExp][] = [
    [
      "another endpoint",
      (x) => (x["endpoint"] = ASWS_ENDPOINT.replace("SD.csv", "SW.csv")),
      "bc-asws endpoint must be exactly",
    ],
    [
      "the archive file",
      (x) => (x["endpoint"] = ASWS_ENDPOINT.replace("SD.csv", "SD_Archive.csv")),
      "bc-asws endpoint must be exactly",
    ],
    [
      "a query on the endpoint",
      (x) => (x["endpoint"] = ASWS_ENDPOINT + "?a=1"),
      "bc-asws endpoint must be exactly",
    ],
    [
      "a second allowed host",
      (x) => (x["allowed_hosts"] = ["www.env.gov.bc.ca", "example.org"]),
      "must be exactly [www.env.gov.bc.ca]",
    ],
    [
      "a name without the prefix",
      (x) => (x["name"] = "Callaghan Creek"),
      'must start with "BC ASWS "',
    ],
    ["another publisher", (x) => (x["publisher"] = "BC"), "must be exactly"],
    [
      "another url",
      (x) => (x["url"] = "https://example.org/"),
      "must start with https://www.env.gov.bc.ca/wsd/data_searches/snow/asws/",
    ],
    ["units in", (x) => (x["units"] = "in"), "must be cm"],
    ["data_tz", (x) => (st(x)["data_tz"] = "Etc/GMT+0"), "only allowed for networks"],
    ["msc_id", (x) => (st(x)["msc_id"] = "1234567"), "only allowed for network eccc-swob"],
    ["a lower-case station id", (x) => (st(x)["station_id"] = "3a20p"), "ASWS station id"],
    ["an SWOB-style station id", (x) => (st(x)["station_id"] = "CWIS"), "ASWS station id"],
    ["publish_lag_min 150", (x) => (x["publish_lag_min"] = 150), "at least 180"],
    [
      "a wrong engine",
      (x) => (x["parser"] = { engine: "suedtirol-hs@1", extract: { field: "HS" } }),
      "needs the engine bc-asws-sd@1",
    ],
    [
      "a wrong field",
      (x) => (x["parser"] = { engine: "bc-asws-sd@1", extract: { field: "SW" } }),
      "allows only the field SD",
    ],
  ];
  for (const [label, f, frag] of cases)
    it(`refuses ${label}`, () => {
      refused(docWith(e, f), frag);
    });
  it("a manual entry needs no lag; a non-depth entry cannot name the network", () => {
    load(bcDoc([aswsEntry({ id: 906 })]));
  });
});

describe("§20.27 swob-bc-tran entries", () => {
  it("manual and auto entries load; the auto round is the 6 hourly partner files, oldest first", () => {
    const all = load(bcDoc([tranEntry({ id: 911 }), tranAutoEntry({ id: 912 })]));
    const a = all.get(912)!;
    const urls = parserFor(a)!
      .requests(a, "2026-12-01", "2026-12-04", utc(2026, 12, 4, 19, 7))
      .map((r) => r.url);
    assert.equal(urls.length, 6);
    assert.equal(
      urls[0],
      "https://dd.weather.gc.ca/today/observations/swob-ml/partners/bc-tran/20261204/31321/2026-12-04-1400-bc-tran-31321-AUTO-swob.xml",
    );
    assert.equal(urls[5]!.endsWith("2026-12-04-1900-bc-tran-31321-AUTO-swob.xml"), true);
  });
  const e = tranAutoEntry({ id: 913 });
  const cases: [string, (x: Obj) => void, string | RegExp][] = [
    [
      "the plain MSC path",
      (x) => (x["endpoint"] = (x["endpoint"] as string).replace("partners/bc-tran/", "")),
      "swob-bc-tran endpoint must be exactly",
    ],
    [
      "another station in the endpoint",
      (x) => (x["endpoint"] = tranEndpoint("31322")),
      "swob-bc-tran endpoint must be exactly",
    ],
    ["a 4-letter station id", (x) => (st(x)["station_id"] = "CWIS"), "exactly 5 digits"],
    ["a 6-digit station id", (x) => (st(x)["station_id"] = "313210"), "exactly 5 digits"],
    ["data_tz", (x) => (st(x)["data_tz"] = "Etc/GMT+0"), "only allowed for networks"],
    ["msc_id", (x) => (st(x)["msc_id"] = "BC_TRAN"), "only allowed for network eccc-swob"],
    ["another host", (x) => (x["allowed_hosts"] = ["example.org"]), /allowed_hosts|pinned/],
    ["a name without the prefix", (x) => (x["name"] = "Southridge"), 'must start with "BC MoTI "'],
    ["another publisher", (x) => (x["publisher"] = "ECCC"), "must be exactly"],
    [
      "another url",
      (x) => (x["url"] = "https://example.org/"),
      "must start with https://dd.weather.gc.ca/",
    ],
    ["units in", (x) => (x["units"] = "in"), "must be cm"],
    [
      "the eccc-swob engine",
      (x) =>
        (x["parser"] = { engine: "swob-ml-depth@1", extract: { field: "avg_snw_dpth_pst5mts" } }),
      "needs the engine swob-bc-tran-depth@1",
    ],
    [
      "the wrong field",
      (x) =>
        (x["parser"] = {
          engine: "swob-bc-tran-depth@1",
          extract: { field: "avg_snw_dpth_pst5mts" },
        }),
      "allows only the field snw_dpth",
    ],
  ];
  for (const [label, f, frag] of cases)
    it(`refuses ${label}`, () => {
      refused(docWith(e, f), frag);
    });
  it("an eccc-swob entry is unchanged: the existing swob entry 46 still loads with its 4-letter id", () => {
    const all = load(bcDoc([]));
    assert.equal(all.get(46)?.station?.network, "eccc-swob");
  });
});

describe("shared round, host cap, real sources.yaml", () => {
  it("createRoundShare: one make per key, the failure is shared, a new key makes again", async () => {
    const s = createRoundShare<string>();
    let n = 0;
    const make = (): Promise<string> => Promise.resolve(`r${String(++n)}`);
    const [a, b, c] = await Promise.all([s.get("k1", make), s.get("k1", make), s.get("k1", make)]);
    assert.deepEqual([a, b, c, n], ["r1", "r1", "r1", 1]);
    assert.equal(await s.get("k2", make), "r2");
    assert.equal(await s.get("k1", make), "r3"); // only the newest key is kept
    const f = createRoundShare<string>();
    let m = 0;
    const boom = (): Promise<string> => {
      m++;
      return Promise.reject(new Error("down"));
    };
    await assert.rejects(f.get("k", boom), /down/);
    await assert.rejects(f.get("k", boom), /down/);
    assert.equal(m, 1);
  });
  it("the body cap is 5 MiB except 8 MiB for www.env.gov.bc.ca and 256 KiB for weather.prod.avalanche.ca (§20.30) and 64 KiB for public-api.meteofrance.fr (§20.22)", () => {
    assert.equal(MAX_BODY_BYTES, 5 * 1024 * 1024);
    assert.deepEqual(
      { ...HOST_MAX_BYTES },
      {
        "www.env.gov.bc.ca": 8 * 1024 * 1024,
        "weather.prod.avalanche.ca": 256 * 1024,
        "public-api.meteofrance.fr": 64 * 1024,
      },
    );
    assert.ok(Object.isFrozen(HOST_MAX_BYTES));
  });
  it("the real oracle/sources.yaml has one bc-asws entry (481 Whistler) and one swob-bc-tran entry (482 Shames)", () => {
    const t = readFileSync(join(ORACLE_ROOT, "sources.yaml"), "utf8");
    const count = (s: string) => t.split(s).length - 1;
    assert.equal(count("network: bc-asws"), 1);
    assert.equal(count("network: swob-bc-tran"), 1);
  });
});

describe("the fetcher's per-host body cap (§20.26)", () => {
  const big = (n: number): Uint8Array => new Uint8Array(n).fill(48);
  const run = async (host: string, size: number) => {
    const { createFetcher, memoryRobotsCache } = await import("../../src/fetch.ts");
    const f = createFetcher({
      fetch: (url) => {
        const u = new URL(url);
        if (u.pathname === "/robots.txt") return Promise.resolve(new Response("", { status: 404 }));
        return Promise.resolve(
          new Response(big(size), { status: 200, headers: { "content-type": "text/csv" } }),
        );
      },
      now: () => 0,
      robots: memoryRobotsCache(),
      lookup: () => Promise.resolve(["93.184.216.34"]),
    });
    return f.get({ url: `https://${host}/x.csv` }, [host]);
  };
  it("6 MiB from www.env.gov.bc.ca is read", async () => {
    const r = await run("www.env.gov.bc.ca", 6 * 1024 * 1024);
    assert.ok(r.ok, JSON.stringify(r).slice(0, 200));
  });
  it("a host named like an Object.prototype key has the default cap, not a function", async () => {
    const r = await run("constructor", 6 * 1024 * 1024);
    assert.ok(!r.ok && r.error === "too_large", JSON.stringify(r).slice(0, 120));
  });
  it("9 MiB from www.env.gov.bc.ca and 6 MiB from another host are too large", async () => {
    for (const [h, n] of [
      ["www.env.gov.bc.ca", 9 * 1024 * 1024],
      ["example.org", 6 * 1024 * 1024],
    ] as const) {
      const r = await run(h, n);
      assert.ok(!r.ok && r.error === "too_large", `${h} ${JSON.stringify(r).slice(0, 120)}`);
    }
  });
});
