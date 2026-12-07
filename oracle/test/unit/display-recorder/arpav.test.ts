// docs/oracle.md §20.25 with §13.3b: the display recorder's depth feed for an `arpav` DEPTH_GAIN source.
//  - a source WITHOUT consent is skipped (runtime guard: never a request to api.arpa.veneto.it);
//  - with consent: hourly, one request per station, always the entry endpoint (no window), allowed_hosts [host];
//  - readings by the same reader: depth_now = the newest valid reading; a redirected response is skipped.
// Source 80 (manual, Monte Piana 300001972) of test/helpers/arpav.ts, loaded by the real loader with consent; the
// no-consent copy is that loaded entry with `consent` removed (the loader would refuse it: this is the runtime guard).
// The fake station always answers with the real body saved 2026-12-04 19:28Z (its newest aggiornamento is 19:25Z), so
// the ticks run from 19:30Z. Written from the spec only.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { RawResponse } from "../../../src/adapter.ts";
import { createRecorder } from "../../../src/display-recorder.ts";
import { loadSources, type SourceEntry } from "../../../src/sources.ts";
import { fakeFetcher } from "../../helpers/display-recorder.ts";
import { writeDepthSources, type Obj } from "../../helpers/depth.ts";
import {
  ARPAV_ID,
  FILE_MP,
  HOST,
  HOUR,
  MIN,
  MP,
  ORN,
  arpavDoc,
  arpavEntry,
  endpointOf,
  fixtureText,
  rawResponse,
  utc,
} from "../../helpers/arpav.ts";
import { installOfflineFetch } from "../../helpers/readers.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

const files = writeDepthSources(makeTmpDir("arpav-display-src"), arpavDoc([arpavEntry()]));
const WITH: SourceEntry = loadSources(files.sources, files.lock).get(ARPAV_ID)!;
const WITHOUT: SourceEntry = (() => {
  const e = structuredClone(WITH) as unknown as Obj;
  Reflect.deleteProperty(e, "consent");
  return e as unknown as SourceEntry;
})();
const BODY = fixtureText(FILE_MP);

function rig(start: number, src: SourceEntry, redirect = false, body = BODY) {
  const clock = { now: start };
  const feedDir = join(makeTmpDir("arpav-display-out"), "feed");
  const fetcher = fakeFetcher(
    () => clock.now,
    (u): RawResponse => {
      const r = rawResponse(body, u, clock.now);
      return redirect ? { ...r, final_url: endpointOf(ORN) } : r;
    },
  );
  const rec = createRecorder({
    stateDir: makeTmpDir("arpav-display-state"),
    feedDir,
    sources: new Map([[ARPAV_ID, src]]),
    parsers: new Map(),
    display: new Map([[ARPAV_ID, { name: src.resort, place: src.resort, region: src.region }]]),
    markets: () => [],
    fetcher,
    now: () => clock.now,
  });
  return {
    calls: fetcher.calls,
    async runTo(to: number) {
      for (; clock.now <= to; clock.now += MIN) await rec.tick();
    },
    feedText: () => readFileSync(join(feedDir, `${String(ARPAV_ID)}.json`), "utf8"),
    close: () => {
      rec.close();
    },
  };
}

const START = utc(2026, 12, 4, 19, 30);
const END = utc(2026, 12, 4, 22, 50);

describe("§20.25 display recorder: a source without consent is skipped", () => {
  it("over 3 h 20 min of ticks: not one request", async () => {
    const r = rig(START, WITHOUT);
    await r.runTo(END);
    assert.deepEqual(r.calls, []);
    r.close();
  });
});

describe("§20.25 display recorder with consent: hourly, one request per station, the endpoint", () => {
  it("every request is exactly the entry endpoint (no window); allowed_hosts [api.arpa.veneto.it]", async () => {
    const r = rig(START, WITH);
    await r.runTo(END);
    assert.ok(r.calls.length >= 3, `only ${String(r.calls.length)} requests in 3 h 20 min`);
    for (const c of r.calls) {
      assert.equal(c.url, endpointOf(MP));
      assert.deepEqual(c.allowedHosts, [HOST]);
    }
    r.close();
  });
  it("hourly: at most one request per UTC hour, and one in each full hour", async () => {
    const r = rig(START, WITH);
    await r.runTo(END);
    const perHour = new Map<number, number>();
    for (const c of r.calls) {
      const h = Math.floor(c.at / HOUR) * HOUR;
      perHour.set(h, (perHour.get(h) ?? 0) + 1);
    }
    for (const [h, n] of perHour) assert.equal(n, 1, new Date(h).toISOString());
    for (const h of [20, 21, 22])
      assert.ok(perHour.has(utc(2026, 12, 4, h)), `no request in ${String(h)}Z`);
    r.close();
  });
  it("depth_now from the real body: 26 cm -> 260 mm at 2026-12-04T19:00:00Z (20:00 local)", async () => {
    const r = rig(START, WITH);
    await r.runTo(END);
    const f = JSON.parse(r.feedText()) as Obj;
    assert.equal(f["metric"], "DEPTH_GAIN");
    assert.deepEqual(f["depth_now"], { mm: 260, at: "2026-12-04T19:00:00Z" });
    r.close();
  });
});

describe("§20.25 display recorder: another station's body (Ornella behind the Monte Piana entry) is skipped", () => {
  it("no depth_now is shown from it", async () => {
    const r = rig(START, WITH, false, fixtureText("meteogrammi-tabella-300001960.json"));
    await r.runTo(END);
    assert.ok(r.calls.length >= 3);
    const f = JSON.parse(r.feedText()) as Obj;
    assert.ok(
      f["depth_now"] === undefined || f["depth_now"] === null,
      JSON.stringify(f["depth_now"]),
    );
    r.close();
  });
});

describe("§20.25 display recorder: a response whose final_url is another URL is skipped", () => {
  it("no depth_now is shown from it", async () => {
    const r = rig(START, WITH, true);
    await r.runTo(END);
    assert.ok(r.calls.length >= 3);
    const f = JSON.parse(r.feedText()) as Obj;
    assert.ok(
      f["depth_now"] === undefined || f["depth_now"] === null,
      JSON.stringify(f["depth_now"]),
    );
    r.close();
  });
});
