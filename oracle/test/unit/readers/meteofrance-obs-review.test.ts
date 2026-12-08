// docs/oracle.md §20.22 rulings 11, 14 and 15 (review and audit), at the unit level, written from the spec only:
//  11. pacing: at least 700 ms between two requests to the host per process; a request to it times out after 10 s;
//  14. the echo scrub covers JSON-escaped and percent-encoded forms and the kept response headers; the
//      meteofrance_key_invalid alert subject carries the date; pow-display-recorder.service has LimitCORE=0;
//  15. a record for another time is "no reading" before its sss token is parsed; day.ends_at is 05:00-08:00.
// THROWAWAY keys only; every fetch is an injected fake (globalThis.fetch is stubbed).
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  createFetcher,
  memoryRobotsCache,
  MF_TIMEOUT_MS,
  type FetchFn,
} from "../../../src/fetch.ts";
import { meteofranceObsRoundParses } from "../../../src/depth-snapshots.ts";
import { loadSources } from "../../../src/sources.ts";
import { writeDepthSources, type Obj } from "../../helpers/depth.ts";
import {
  MF_HOST,
  MF_STATION,
  mfBody,
  mfDoc,
  mfEntry,
  mfReader,
  mfUrl,
  recordedText,
  throwawayKey,
  utc,
} from "../../helpers/meteofrance-obs.ts";
import { ORACLE_ROOT, REPO_ROOT } from "../../helpers/paths.ts";
import { installOfflineFetch, publicLookup } from "../../helpers/readers.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

const H7 = utc(2026, 12, 4, 7);
const U7 = mfUrl(MF_STATION, H7);
const U8 = mfUrl(MF_STATION, utc(2026, 12, 4, 8));

function fetcherWith(fn: FetchFn, key: string | null, extra: Obj = {}) {
  return createFetcher({
    fetch: fn,
    now: () => Date.parse("2026-12-04T07:10:30Z"),
    robots: memoryRobotsCache(),
    lookup: publicLookup,
    meteofranceKey: key,
    ...extra,
  });
}
const ok200 = (b: string) =>
  new Response(b, { status: 200, headers: { "content-type": "application/json" } });

describe("§20.22 ruling 11: pacing and the 10 s timeout", () => {
  it("the timeout constant is 10 s", () => {
    assert.equal(MF_TIMEOUT_MS, 10_000);
  });
  it("the pace is the process-wide host pacer: two fetchers of one process are 700 ms apart too (review M3)", async () => {
    const at: { url: string; t: number }[] = [];
    const fn: FetchFn = (url) => {
      at.push({ url: new URL(url).href, t: performance.now() });
      return Promise.resolve(
        url.endsWith("/robots.txt") ? new Response("", { status: 404 }) : ok200("[]"),
      );
    };
    assert.ok((await fetcherWith(fn, throwawayKey()).get({ url: U7 }, [MF_HOST])).ok);
    assert.ok((await fetcherWith(fn, throwawayKey()).get({ url: U8 }, [MF_HOST])).ok);
    for (let i = 1; i < at.length; i++)
      assert.ok(at[i]!.t - at[i - 1]!.t >= 650, `request ${String(i)}`);
  });
  it("two API calls through one fetcher are at least 700 ms apart (robots.txt counts as a call to the host)", async () => {
    const at: { url: string; t: number }[] = [];
    const fn: FetchFn = (url) => {
      at.push({ url: new URL(url).href, t: performance.now() });
      return Promise.resolve(
        url.endsWith("/robots.txt") ? new Response("", { status: 404 }) : ok200("[]"),
      );
    };
    const f = fetcherWith(fn, throwawayKey());
    assert.ok((await f.get({ url: U7 }, [MF_HOST])).ok);
    assert.ok((await f.get({ url: U8 }, [MF_HOST])).ok);
    const calls = at.filter((x) => x.url === U7 || x.url === U8);
    assert.equal(calls.length, 2);
    assert.ok(calls[1]!.t - calls[0]!.t >= 650, `${String(calls[1]!.t - calls[0]!.t)} ms apart`);
    for (let i = 1; i < at.length; i++)
      assert.ok(at[i]!.t - at[i - 1]!.t >= 650, `request ${String(i)}`);
  });
  it("another host is not paced", async () => {
    const at: number[] = [];
    const host = "data.geo.admin.ch";
    const fn: FetchFn = (url) => {
      at.push(performance.now());
      return Promise.resolve(
        url.endsWith("/robots.txt") ? new Response("", { status: 404 }) : ok200("x"),
      );
    };
    const f = fetcherWith(fn, throwawayKey());
    await f.get({ url: `https://${host}/a` }, [host]);
    await f.get({ url: `https://${host}/b` }, [host]);
    assert.ok(at[at.length - 1]! - at[0]! < 500);
  });
  it("a request that never answers fails with timeout after 10 s (not after the fetcher's longer timeoutMs)", async (t) => {
    t.diagnostic("takes about 10 s");
    const fn: FetchFn = (url, init) =>
      url.endsWith("/robots.txt")
        ? Promise.resolve(new Response("", { status: 404 }))
        : new Promise<Response>((_res, rej) => {
            init.signal?.addEventListener("abort", () => {
              rej(new TypeError("aborted"));
            });
          });
    const f = fetcherWith(fn, throwawayKey(), { timeoutMs: 50_000, deadlineMs: 55_000 });
    const t0 = performance.now();
    const r = await f.get({ url: U7 }, [MF_HOST]);
    const took = performance.now() - t0;
    assert.ok(!r.ok && r.error === "timeout", JSON.stringify(r).slice(0, 200));
    assert.ok(took >= 9_500 && took < 25_000, `${String(took)} ms`);
  });
});

describe("§20.22 ruling 14: the echo scrub covers escaped forms and kept headers", () => {
  // a key of the strict allowlist (an eyJ token, base64url parts, `=` padding): its base64 form ends in `==`, so
  // the percent-encoded form differs from the plain one
  const key = `eyJ${"ab_cd-ef".repeat(8)}.${"gh-ij_kl".repeat(8)}.0123456789mnop=`;
  const forms = (k: string): string[] => {
    const b = Buffer.from(k, "utf8");
    const base = [k, b.toString("hex"), b.toString("base64"), b.toString("base64url")];
    return base.flatMap((f) => [
      JSON.stringify(f).slice(1, -1),
      JSON.stringify(f).slice(1, -1).split("/").join("\\/"),
      encodeURIComponent(f),
    ]);
  };
  const echo = (f: string) => (): Response =>
    new Response(`error: bad key ${f}`, {
      status: 401,
      headers: {
        "content-type": "text/plain",
        etag: `"${f}"`,
        date: "Fri, 04 Dec 2026 07:10:30 GMT",
      },
    });
  for (const f of forms(key)) {
    it(`a 401 echoing the key as ${JSON.stringify(f.slice(0, 18))}...: stored body empty, kept headers without it`, async () => {
      const fn: FetchFn = (url) =>
        Promise.resolve(
          url.endsWith("/robots.txt") ? new Response("", { status: 404 }) : echo(f)(),
        );
      const r = await fetcherWith(fn, key).get({ url: U7 }, [MF_HOST]);
      assert.ok(r.ok);
      const text = Buffer.from(r.response.body).toString("utf8");
      assert.ok(!text.includes(f), "the echoed form is in the stored body");
      for (const v of Object.values(r.response.headers))
        assert.ok(!v.includes(f), `header holds the form: ${v}`);
      assert.ok(!JSON.stringify(r.response).includes(f));
    });
  }
  it("a long dot-separated PART of the key (20 or more characters) echoed alone is scrubbed too; a short part is left", async () => {
    const parts = key.split(".");
    const long = parts[1]!;
    assert.ok(long.length >= 20);
    const fn: FetchFn = (url) =>
      Promise.resolve(
        url.endsWith("/robots.txt")
          ? new Response("", { status: 404 })
          : new Response(`error: bad token part ${long} and ${parts[2]!}`, {
              status: 401,
              headers: { "content-type": "text/plain", etag: `"${long}"` },
            }),
      );
    const r = await fetcherWith(fn, key).get({ url: U7 }, [MF_HOST]);
    assert.ok(r.ok);
    const text = Buffer.from(r.response.body).toString("utf8");
    assert.ok(!text.includes(long), "a long part of the key is in the stored body");
    for (const v of Object.values(r.response.headers))
      assert.ok(!v.includes(long), `a header holds a part of the key: ${v}`);
  });
  it("a long part of the key echoed WITHOUT its = padding is scrubbed too (a decoder drops the padding)", async () => {
    const padded = `eyJ${"ab_cd-ef".repeat(8)}.${"gh-ij_kl".repeat(8)}==.0123456789mnopqrstuvwx=`;
    const bare = padded.split(".")[1]!.replace(/=+$/, "");
    assert.ok(bare.length >= 20 && bare !== padded.split(".")[1]);
    const fn: FetchFn = (url) =>
      Promise.resolve(
        url.endsWith("/robots.txt")
          ? new Response("", { status: 404 })
          : new Response(`error: bad token part ${bare} seen`, {
              status: 401,
              headers: { "content-type": "text/plain", etag: `"${bare}"` },
            }),
      );
    const r = await fetcherWith(fn, padded).get({ url: U7 }, [MF_HOST]);
    assert.ok(r.ok);
    const text = Buffer.from(r.response.body).toString("utf8");
    assert.ok(!text.includes(bare), "the unpadded part is in the stored body");
    for (const v of Object.values(r.response.headers))
      assert.ok(!v.includes(bare), `a header holds the unpadded part: ${v}`);
  });
  it("a transport error naming the key in an escaped form is scrubbed from the failure detail", async () => {
    const esc = JSON.stringify(key).slice(1, -1).split("/").join("\\/");
    const fn: FetchFn = (url) =>
      url.endsWith("/robots.txt")
        ? Promise.resolve(new Response("", { status: 404 }))
        : Promise.reject(
            new TypeError(`reset (header apikey: ${esc}) and ${encodeURIComponent(key)}`),
          );
    const r = await fetcherWith(fn, key).get({ url: U7 }, [MF_HOST]);
    assert.ok(!r.ok && !r.detail.includes(esc) && !r.detail.includes(encodeURIComponent(key)));
  });
});

describe("§20.22 ruling 14: static checks", () => {
  it("pow-display-recorder.service has LimitCORE=0", () => {
    const t = readFileSync(
      join(REPO_ROOT, "services/systemd/system/pow-display-recorder.service"),
      "utf8",
    );
    assert.match(t, /^LimitCORE=0$/m);
  });
  it("the meteofrance_key_invalid alert subject carries the date", () => {
    const t = readFileSync(join(ORACLE_ROOT, "src/signer/main.ts"), "utf8");
    assert.match(t, /meteofrance_key_invalid:\$\{s\.letter\}:\$\{[^}]*toISOString\(\)[^}]*\}/);
  });
  it("the display installer hides /run/credentials from the probe and the validator units", () => {
    const t = readFileSync(join(REPO_ROOT, "scripts/devnet-display-system.sh"), "utf8");
    const n = t.split('props+=(-p "TemporaryFileSystem=/run/credentials:ro")').length - 1;
    assert.equal(n, 2, "expected the property in the probe and in the validator");
  });
});

describe("§20.22 ruling 15: a record for another time is no reading before its sss token is looked at", () => {
  const D = "2026-12-04T10:00:00Z";
  const other = (sss: string | { json: unknown } | null) =>
    mfBody(utc(2026, 12, 4, 10), { validity: "2026-12-04T09:00:00Z", sss });
  for (const [label, tok] of [
    ["an exponent token", "8.7e-1"],
    ["a string", { json: "0.87" }],
    ["a 3-digit integer part", "123.4"],
    ["a boolean", "true"],
  ] as const)
    it(`another-time record with ${label}: no reading, not refused`, async () => {
      const f = await mfReader();
      assert.deepEqual(f(other(tok), MF_STATION, D).readings, []);
    });
  it("another-time record WITHOUT an sss key: no reading, not refused", async () => {
    const f = await mfReader();
    assert.deepEqual(
      f(
        mfBody(utc(2026, 12, 4, 10), { validity: "2026-12-04T09:00:00Z", drop: ["sss"] }),
        MF_STATION,
        D,
      ).readings,
      [],
    );
  });
  it("control: the same bad token on the requested hour is still refused", async () => {
    const f = await mfReader();
    assert.throws(() => f(mfBody(utc(2026, 12, 4, 10), { sss: "8.7e-1" }), MF_STATION, D));
  });
  it("control: a bad validity_time form is refused even when it would be another time", async () => {
    const f = await mfReader();
    assert.throws(() =>
      f(mfBody(utc(2026, 12, 4, 10), { validity: "2026-12-04T09:00:00+00:00" }), MF_STATION, D),
    );
  });
  it("the no-date call still refuses a bad token (nothing to compare with)", async () => {
    const f = await mfReader();
    assert.throws(() =>
      f(recordedText("latest").replace('"sss":0.4', '"sss":4e-1'), MF_STATION, null),
    );
  });
});

describe("§20.22 ruling 15: day.ends_at is 05:00-08:00 for this network", () => {
  const dir = makeTmpDir("mf-review-src");
  const withEnd = (t: string) => {
    const e = mfEntry();
    e["day"] = { tz: "Europe/Paris", ends_at: t, label: "end" };
    const d = mfDoc([e]);
    const f = writeDepthSources(dir, d);
    return () => loadSources(f.sources, f.lock);
  };
  for (const t of ["05:00", "06:00", "08:00"])
    it(`ends_at ${t} loads`, () => {
      assert.equal(withEnd(t)().get(70)!.day.ends_at, t);
    });
  for (const t of ["00:00", "01:00", "02:00", "03:00", "04:00", "04:59", "08:01", "09:00", "10:00"])
    it(`ends_at ${t} is refused, naming ends_at`, () => {
      assert.throws(
        withEnd(t),
        (e: unknown) =>
          e instanceof Error && /ends_at/.test(e.message) && /source 70\b/.test(e.message),
      );
    });
});

describe("§20.22 ruling 10: `complete` is exactly the five anchor hours (audit L4)", () => {
  // anchor 08:00 Europe/Paris on 2026-12-10 = 07:00Z; the five hours are 05Z ... 09Z
  const A = utc(2026, 12, 10, 7);
  const item = (h: number) => ({
    hourMs: h,
    parse: { readings: [{ at_ms: h, mm: 800 }], through_ms: h, stamps: [h] },
  });
  const before13 = utc(2026, 12, 10, 10, 30);
  const after13 = utc(2026, 12, 10, 12, 0);
  const hours = (ks: number[]) => ks.map((k) => item(A + k * 3_600_000));
  it("the five anchor hours before 13:00 local: complete, the last hour's time is added (reach a + 120 min)", () => {
    const out = meteofranceObsRoundParses(
      hours([-2, -1, 0, 1, 2]),
      before13,
      "Europe/Paris",
      "08:00",
    );
    assert.ok(out.every((p) => p.through_ms !== null));
  });
  it("five distinct hours that are NOT the anchor hours (a-3 ... a+1) before 13:00 local: not complete, no times", () => {
    const out = meteofranceObsRoundParses(
      hours([-3, -2, -1, 0, 1]),
      before13,
      "Europe/Paris",
      "08:00",
    );
    assert.ok(out.every((p) => p.through_ms === null && p.stamps.length === 0));
  });
  it("four anchor hours plus one stray hour before 13:00 local: not complete", () => {
    const out = meteofranceObsRoundParses(
      hours([-2, -1, 0, 1, 5]),
      before13,
      "Europe/Paris",
      "08:00",
    );
    assert.ok(out.every((p) => p.through_ms === null));
  });
  it("a round of four anchor hours is final at 13:00 local: it reaches the anchor window", () => {
    const out = meteofranceObsRoundParses(hours([-2, -1, 0, 1]), after13, "Europe/Paris", "08:00");
    assert.ok(out.every((p) => p.through_ms !== null));
  });
});

describe("§20.22 ruling 11 (audit M2): the 100 calls a minute of the key are shared by 3 checkers and the recorder", () => {
  // Four processes (3 checkers, 1 display recorder), each with its own pacer (its own clock function) and all
  // starting at the same instant: the worst case. Each runs 10 stations x 5 hourly URLs.
  const STATIONS = Array.from({ length: 10 }, (_, i) => String(74056405 + i));
  it("N=10 stations: no 60 s window of the four processes together holds more than 100 requests to the host, and each process keeps 2800 ms between its requests", async () => {
    const stamps: number[][] = [];
    for (let p = 0; p < 4; p++) {
      let clock = 0;
      const mine: number[] = [];
      stamps.push(mine);
      const fn: FetchFn = (url) => {
        mine.push(clock);
        return Promise.resolve(
          url.endsWith("/robots.txt") ? new Response("", { status: 404 }) : ok200("[]"),
        );
      };
      const f = fetcherWith(fn, throwawayKey(), {
        mono: () => clock,
        sleep: (ms: number) => {
          clock += ms;
          return Promise.resolve();
        },
      });
      for (const st of STATIONS)
        for (let k = 0; k < 5; k++) {
          const r = await f.get({ url: mfUrl(st, utc(2026, 12, 4, 5 + k)) }, [MF_HOST]);
          assert.ok(r.ok, JSON.stringify(r).slice(0, 200));
        }
    }
    for (const mine of stamps) {
      assert.ok(mine.length >= 50, `only ${String(mine.length)} requests`);
      for (let i = 1; i < mine.length; i++)
        assert.ok(mine[i]! - mine[i - 1]! >= 2800, `gap ${String(mine[i]! - mine[i - 1]!)} ms`);
    }
    const all = stamps.flat().sort((a, b) => a - b);
    let worst = 0;
    for (let i = 0, j = 0; i < all.length; i++) {
      while (all[i]! - all[j]! >= 60_000) j++;
      worst = Math.max(worst, i - j + 1);
    }
    assert.ok(worst <= 100, `${String(worst)} requests in one 60 s window`);
  });
  it("a body above 64 KiB from the host is refused (too_large); 64 KiB is read", async () => {
    const big =
      (n: number): FetchFn =>
      (url) =>
        Promise.resolve(
          url.endsWith("/robots.txt")
            ? new Response("", { status: 404 })
            : ok200(`[${" ".repeat(n)}]`),
        );
    const fOk = fetcherWith(big(64 * 1024 - 2), throwawayKey(), {
      mono: () => 0,
      sleep: () => Promise.resolve(),
    });
    const a = await fOk.get({ url: U7 }, [MF_HOST]);
    assert.ok(a.ok, JSON.stringify(a).slice(0, 200));
    const fBig = fetcherWith(big(64 * 1024 + 10), throwawayKey(), {
      mono: () => 0,
      sleep: () => Promise.resolve(),
    });
    const b = await fBig.get({ url: U8 }, [MF_HOST]);
    assert.ok(!b.ok && b.error === "too_large", JSON.stringify(b).slice(0, 200));
  });
});
