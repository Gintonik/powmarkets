// docs/oracle.md §20.22 (round 3, audit Info): a call queued behind the host pacer is not sent when the caller
// stopped while it waited: the fetcher re-checks `cancelled()` after the pacing wait and before the send, and the
// outcome is `cancelled` (nothing reached the host). Through the real createFetcher with an injected fetch, an
// injected pacing clock and a THROWAWAY key.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createFetcher, memoryRobotsCache, type FetchFn } from "../../../src/fetch.ts";
import { installOfflineFetch, publicLookup } from "../../helpers/readers.ts";
import {
  recordedText,
  MF_HOST,
  MF_STATION,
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

function rig(onSleep: () => void) {
  const seen: string[] = [];
  const fn: FetchFn = (url) => {
    const u = new URL(url).href;
    seen.push(u);
    if (u === ROBOTS_MF) return Promise.resolve(new Response("nope", { status: 404 }));
    return Promise.resolve(new Response(recordedText("0700"), { status: 200 }));
  };
  let t = 0;
  const f = createFetcher({
    fetch: fn,
    now: () => T0,
    robots: memoryRobotsCache(),
    lookup: publicLookup,
    meteofranceKey: throwawayKey(),
    mono: () => t,
    sleep: (ms) => {
      onSleep();
      t += ms;
      return Promise.resolve();
    },
  });
  return { f, seen };
}

describe("§20.22 a call queued behind the pacer is not sent after the caller stopped", () => {
  it("stopped while the call waited for the pacer: outcome `cancelled`, the API URL never reached the host", async () => {
    let stopped = false;
    const { f, seen } = rig(() => {
      stopped = true;
    });
    const r = await f.get({ url: URL_MF }, [MF_HOST], { cancelled: () => stopped });
    assert.ok(!r.ok, "the call was sent although the caller had stopped");
    assert.equal(r.error, "cancelled");
    assert.ok(!seen.includes(URL_MF), `the API was called: ${seen.join()}`);
  });
  it("not stopped: the same call goes out after the wait", async () => {
    let slept = 0;
    const { f, seen } = rig(() => {
      slept += 1;
    });
    const r = await f.get({ url: URL_MF }, [MF_HOST], { cancelled: () => false });
    assert.ok(r.ok, JSON.stringify(r));
    assert.ok(slept >= 1, "the pacer did not wait (the test proves nothing)");
    assert.ok(seen.includes(URL_MF));
  });
});

describe("§20.22 a stop while robots.txt waits on the pacer", () => {
  it("is `cancelled`, not a cached `network` robots failure: the robots cache stays empty and the API is not asked", async () => {
    let t = 0;
    const mono = (): number => t;
    let stopped = false;
    const seen: string[] = [];
    const fn: FetchFn = (url) => {
      const u = new URL(url).href;
      seen.push(u);
      if (u === ROBOTS_MF) return Promise.resolve(new Response("nope", { status: 404 }));
      return Promise.resolve(new Response(recordedText("0700"), { status: 200 }));
    };
    const key = throwawayKey();
    const common = { fetch: fn, now: () => T0, lookup: publicLookup, meteofranceKey: key, mono };
    // a first fetcher of the process uses the host (its robots.txt call books the pacer slot)
    const first = createFetcher({
      ...common,
      robots: memoryRobotsCache(),
      sleep: (ms) => {
        t += ms;
        return Promise.resolve();
      },
    });
    assert.ok((await first.get({ url: URL_MF }, [MF_HOST])).ok);
    // a second fetcher (empty robots cache) must wait for the pacer before ITS robots.txt call: the stop comes then
    const robots = memoryRobotsCache();
    const second = createFetcher({
      ...common,
      robots,
      sleep: (ms) => {
        stopped = true;
        t += ms;
        return Promise.resolve();
      },
    });
    const before = seen.length;
    const r = await second.get({ url: URL_MF }, [MF_HOST], { cancelled: () => stopped });
    assert.ok(!r.ok);
    assert.equal(r.error, "cancelled", JSON.stringify(r));
    assert.equal(robots.get(MF_HOST), undefined, "a cancelled robots.txt call was cached");
    assert.equal(seen.length, before, "something was sent after the stop");
  });
});
