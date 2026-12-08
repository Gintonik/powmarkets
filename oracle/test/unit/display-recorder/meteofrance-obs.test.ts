// docs/oracle.md §20.22 "Display recorder": for a meteofrance-obs DEPTH_GAIN source the recorder fetches hourly at :07
// UTC, one call WITHOUT `date` (the newest reading), kept in its own archive for the "snow so far" line; it never
// settles anything. Through the real createRecorder (as display-recorder/nwac.test.ts) with a fake fetcher; and once
// with the real fetcher and a THROWAWAY key to check the key never lands in the recorder's state or feed, and once
// without a key (no request at all). Source 70 (manual, station 74056405) of test/helpers/meteofrance-obs.ts.
// Written from the spec only.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { RawResponse } from "../../../src/adapter.ts";
import { createRecorder } from "../../../src/display-recorder.ts";
import {
  createFetcher,
  memoryRobotsCache,
  type FetchFn,
  type Fetcher,
} from "../../../src/fetch.ts";
import { loadSources, type SourceEntry } from "../../../src/sources.ts";
import { fakeFetcher } from "../../helpers/display-recorder.ts";
import { writeDepthSources, type Obj } from "../../helpers/depth.ts";
import {
  HOUR,
  MF_HOST,
  MF_ID,
  MF_STATION,
  MIN,
  filesHoldingKey,
  mfBody,
  mfDoc,
  mfEntry,
  mfLatestUrl,
  parseMfUrl,
  rawResponse,
  throwawayKey,
  utc,
} from "../../helpers/meteofrance-obs.ts";
import { installOfflineFetch, publicLookup } from "../../helpers/readers.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

let cached: Map<number, SourceEntry> | null = null;
function sources(): Map<number, SourceEntry> {
  if (cached === null) {
    const f = writeDepthSources(makeTmpDir("mf-display-src"), mfDoc([mfEntry()]));
    const all = loadSources(f.sources, f.lock);
    const e = all.get(MF_ID);
    assert.ok(e, "entry 70 loaded");
    cached = new Map([[MF_ID, e]]);
  }
  return cached;
}
/** The newest record at `now`: the last whole hour before now − 10 min (as published), sss 0.87. */
const newestHour = (now: number) => Math.floor((now - 10 * MIN) / HOUR) * HOUR;

function rig(start: number, fetcher?: Fetcher) {
  const clock = { now: start };
  const feedDir = join(makeTmpDir("mf-display-out"), "feed");
  const stateDir = makeTmpDir("mf-display-state");
  const fake = fakeFetcher(
    () => clock.now,
    (u): RawResponse => rawResponse(mfBody(newestHour(clock.now)), u, clock.now),
  );
  const srcs = sources();
  const rec = createRecorder({
    stateDir,
    feedDir,
    sources: srcs,
    parsers: new Map(),
    display: new Map(
      [...srcs.values()].map((s) => [s.id, { name: s.resort, place: s.resort, region: s.region }]),
    ),
    markets: () => [],
    fetcher: fetcher ?? fake,
    now: () => clock.now,
  });
  return {
    clock,
    calls: fake.calls,
    stateDir,
    feedDir,
    async runTo(to: number) {
      for (; clock.now <= to; clock.now += MIN) await rec.tick();
    },
    feedText: (id: number) => readFileSync(join(feedDir, `${String(id)}.json`), "utf8"),
    close: () => {
      rec.close();
    },
  };
}

const START = utc(2026, 12, 4, 7, 30);
const END = utc(2026, 12, 4, 11, 50);

describe("§20.22 display recorder: hourly at :07 UTC, one call without `date`", () => {
  it("every call is the exact no-date URL on the pinned host", async () => {
    const r = rig(START);
    await r.runTo(END);
    assert.ok(r.calls.length >= 3, `only ${String(r.calls.length)} calls in 4 h 20 min`);
    for (const c of r.calls) {
      assert.equal(c.url, mfLatestUrl(MF_STATION));
      assert.deepEqual(parseMfUrl(c.url), { id: MF_STATION, hourMs: null });
      assert.deepEqual(c.allowedHosts, [MF_HOST]);
    }
    r.close();
  });
  it("a fresh recorder with nothing archived fetches at once (07:30Z, §20.22 ruling 13), then one call per UTC hour at :07 (08:07Z ... 11:07Z)", async () => {
    const r = rig(START);
    await r.runTo(END);
    assert.deepEqual(
      r.calls.map((c) => new Date(c.at).toISOString()),
      [
        new Date(START).toISOString(),
        ...[8, 9, 10, 11].map((h) => new Date(utc(2026, 12, 4, h, 7)).toISOString()),
      ],
    );
    r.close();
  });
  it("the feed's depth_now is the newest reading: 870 mm at 2026-12-04T10:00:00Z (the 11:07 call serves the 10:00Z record)", async () => {
    const r = rig(START);
    await r.runTo(END);
    const f = JSON.parse(r.feedText(MF_ID)) as Obj;
    assert.equal(f["metric"], "DEPTH_GAIN");
    assert.deepEqual(f["depth_now"], { mm: 870, at: "2026-12-04T10:00:00Z" });
    r.close();
  });
});

describe("§20.22 display recorder and the key", () => {
  it("with the real fetcher and a throwaway key: the header goes out, and no state or feed file holds the key", async () => {
    const key = throwawayKey();
    const seen: { url: string; apikey: string | null }[] = [];
    const hold: { r?: ReturnType<typeof rig> } = {};
    const now = (): number => hold.r?.clock.now ?? START;
    const fn: FetchFn = (url, init) => {
      const u = new URL(url).href;
      seen.push({ url: u, apikey: new Headers(init.headers).get("apikey") });
      if (u === `https://${MF_HOST}/robots.txt`)
        return Promise.resolve(new Response("", { status: 404 }));
      return Promise.resolve(
        new Response(mfBody(newestHour(now())), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    };
    const fetcher = createFetcher({
      fetch: fn,
      now,
      robots: memoryRobotsCache(),
      lookup: publicLookup,
      meteofranceKey: key,
    });
    const r = rig(START, fetcher);
    hold.r = r;
    await r.runTo(END);
    const api = seen.filter((s) => s.url === mfLatestUrl(MF_STATION));
    assert.ok(api.length >= 3, JSON.stringify(seen));
    for (const s of api) assert.equal(s.apikey, key);
    for (const s of seen.filter((x) => x.url !== mfLatestUrl(MF_STATION)))
      assert.equal(s.apikey, null, s.url);
    assert.deepEqual(filesHoldingKey(r.stateDir, key), []);
    assert.deepEqual(filesHoldingKey(r.feedDir, key), []);
    r.close();
  });
  it("without a key: not one request reaches the network (meteofrance_key_missing: no request)", async () => {
    const seen: string[] = [];
    const fn: FetchFn = (url) => {
      seen.push(url);
      return Promise.reject(new TypeError("must not be called"));
    };
    const fetcher = createFetcher({
      fetch: fn,
      now: () => START,
      robots: memoryRobotsCache(),
      lookup: publicLookup,
    });
    const r = rig(START, fetcher);
    await r.runTo(END);
    assert.deepEqual(seen, []);
    r.close();
  });
});
