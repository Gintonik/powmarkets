// docs/oracle.md §20.24 with §13.3b: the display recorder's depth feed for an `lwd-bayern` DEPTH_GAIN source.
//  - a source WITHOUT consent is skipped (runtime guard: never a request to api-la-dok.bayern.de);
//  - with consent: hourly (at :07 UTC), one request per station, the station's fixed URL, allowed_hosts [the host],
//    the consent flag passed to the fetcher; readings by the same reader (depth_now = the newest valid reading);
//  - a response whose final_url is not the request URL is skipped.
// Source 80 (manual, station 2) and 82 (manual, station 8) of test/helpers/lwd-bayern.ts, loaded by the real loader
// with consent; the no-consent copies are those loaded entries with `consent` removed (the loader would refuse them,
// so this is the runtime guard). The fake station answers with the saved rows published by the fetch time.
// Written from the spec only.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { FetchRequest, RawResponse } from "../../../src/adapter.ts";
import { createRecorder } from "../../../src/display-recorder.ts";
import type { FetchOutcome, Fetcher } from "../../../src/fetch.ts";
import { loadSources, type SourceEntry } from "../../../src/sources.ts";
import { writeDepthSources, type Obj } from "../../helpers/depth.ts";
import {
  HOST,
  HOUR,
  LWD_8_ID,
  LWD_ID,
  MIN,
  bodyAt,
  fixtureRows,
  instantOf,
  LWD_AUTO_ID,
  lwdAutoEntry,
  lwdDoc,
  lwdEntry,
  mmOf,
  rawResponse,
  urlOf,
  utc,
} from "../../helpers/lwd-bayern.ts";
import { installOfflineFetch } from "../../helpers/readers.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

const files = writeDepthSources(
  makeTmpDir("lwd-display-src"),
  lwdDoc([lwdEntry(), lwdEntry({ id: LWD_8_ID, sid: "8" })]),
);
const ALL = loadSources(files.sources, files.lock);
const withConsent = (id: number): SourceEntry => {
  const e = ALL.get(id);
  assert.ok(e, `entry ${String(id)} loaded`);
  return e;
};
const withoutConsent = (id: number): SourceEntry => {
  const e = structuredClone(withConsent(id)) as unknown as Obj;
  Reflect.deleteProperty(e, "consent");
  return e as unknown as SourceEntry;
};

interface Call {
  url: string;
  allowedHosts: string[];
  at: number;
  consent: boolean | undefined;
}
function rig(
  start: number,
  sources: Map<number, SourceEntry>,
  tweak: (r: RawResponse) => RawResponse = (r) => r,
) {
  const clock = { now: start };
  const calls: Call[] = [];
  const fetcher: Fetcher = {
    get(
      req: FetchRequest,
      allowedHosts: readonly string[],
      opts?: { consent?: boolean },
    ): Promise<FetchOutcome> {
      calls.push({
        url: req.url,
        allowedHosts: [...allowedHosts],
        at: clock.now,
        consent: opts?.consent,
      });
      const sid = /weatherWeb\/(\d+)$/.exec(req.url)?.[1] ?? "2";
      return Promise.resolve({
        ok: true,
        response: tweak(rawResponse(bodyAt(sid, clock.now), req.url, clock.now)),
      });
    },
  };
  const feedDir = join(makeTmpDir("lwd-display-out"), "feed");
  const rec = createRecorder({
    stateDir: makeTmpDir("lwd-display-state"),
    feedDir,
    sources,
    parsers: new Map(),
    display: new Map(
      [...sources.values()].map((s) => [
        s.id,
        { name: s.resort, place: s.resort, region: s.region },
      ]),
    ),
    markets: () => [],
    fetcher,
    now: () => clock.now,
  });
  return {
    calls,
    async runTo(to: number) {
      for (; clock.now <= to; clock.now += MIN) await rec.tick();
    },
    feedText: (id: number) => readFileSync(join(feedDir, `${String(id)}.json`), "utf8"),
    close: () => {
      rec.close();
    },
  };
}

// 2026-12-04 17:30Z .. 19:50Z: inside the saved rows (newest 19:10Z), away from any date change
const START = utc(2026, 12, 4, 17, 30);
const END = utc(2026, 12, 4, 19, 50);

describe("§20.24 display recorder: a source without consent is skipped", () => {
  it("over 2 h 20 min of ticks: not one request to the API", async () => {
    const r = rig(START, new Map([[LWD_ID, withoutConsent(LWD_ID)]]));
    await r.runTo(END);
    assert.deepEqual(
      r.calls.map((c) => c.url),
      [],
    );
    r.close();
  });
  it("beside a consented source: only the consented station (2) is requested, never station 8", async () => {
    const r = rig(
      START,
      new Map([
        [LWD_ID, withConsent(LWD_ID)],
        [LWD_8_ID, withoutConsent(LWD_8_ID)],
      ]),
    );
    await r.runTo(END);
    assert.ok(r.calls.length > 0, "station 2 was requested");
    for (const c of r.calls) assert.equal(c.url, urlOf(2));
    r.close();
  });
});

describe("§20.24 display recorder with consent: hourly, one request per station, the station URL", () => {
  it("every request is the station's exact URL, allowed_hosts [host], consent true", async () => {
    const r = rig(START, new Map([[LWD_ID, withConsent(LWD_ID)]]));
    await r.runTo(END);
    assert.ok(r.calls.length >= 2, `only ${String(r.calls.length)} requests in 2 h 20 min`);
    for (const c of r.calls) {
      assert.equal(c.url, urlOf(2));
      assert.deepEqual(c.allowedHosts, [HOST]);
      assert.equal(c.consent, true);
    }
    r.close();
  });
  it("hourly at :07 UTC: at most one request per UTC hour per station, and one in each full hour", async () => {
    const r = rig(START, new Map([[LWD_ID, withConsent(LWD_ID)]]));
    await r.runTo(END);
    const perHour = new Map<number, number>();
    for (const c of r.calls) {
      const h = Math.floor(c.at / HOUR) * HOUR;
      perHour.set(h, (perHour.get(h) ?? 0) + 1);
    }
    for (const [h, n] of perHour) assert.equal(n, 1, new Date(h).toISOString());
    for (const h of [18, 19])
      assert.ok(perHour.has(utc(2026, 12, 4, h)), `no request in ${String(h)}Z`);
    r.close();
  });
  it("two stations: one request each per hour", async () => {
    const r = rig(
      START,
      new Map([
        [LWD_ID, withConsent(LWD_ID)],
        [LWD_8_ID, withConsent(LWD_8_ID)],
      ]),
    );
    await r.runTo(END);
    for (const u of [urlOf(2), urlOf(8)]) {
      const perHour = new Map<number, number>();
      for (const c of r.calls.filter((x) => x.url === u)) {
        const h = Math.floor(c.at / HOUR) * HOUR;
        perHour.set(h, (perHour.get(h) ?? 0) + 1);
      }
      for (const n of perHour.values()) assert.equal(n, 1, u);
      assert.ok(perHour.size >= 2, u);
    }
    r.close();
  });
  it("depth_now = the newest saved reading published at the last request (cm x 10 of the real row)", async () => {
    const r = rig(START, new Map([[LWD_ID, withConsent(LWD_ID)]]));
    await r.runTo(END);
    const last = r.calls.at(-1)!;
    const rows = fixtureRows(2).filter((x) => instantOf(x.ts) <= last.at - 15 * MIN);
    const newest = rows.at(-1)!;
    const f = JSON.parse(r.feedText(LWD_ID)) as Obj;
    assert.equal(f["metric"], "DEPTH_GAIN");
    assert.deepEqual(f["depth_now"], {
      mm: mmOf(newest.hs!),
      at: `${new Date(instantOf(newest.ts)).toISOString().slice(0, 19)}Z`,
    });
    r.close();
  });
});

describe("§20.24 display recorder: responses that are not the station's own are skipped", () => {
  const none = (f: Obj): void => {
    assert.ok(
      f["depth_now"] === undefined || f["depth_now"] === null,
      JSON.stringify(f["depth_now"]),
    );
  };
  it("a response whose final_url is another station's URL: no depth_now", async () => {
    const r = rig(START, new Map([[LWD_ID, withConsent(LWD_ID)]]), (x) => ({
      ...x,
      final_url: urlOf(8),
    }));
    await r.runTo(END);
    assert.ok(r.calls.length >= 2);
    none(JSON.parse(r.feedText(LWD_ID)) as Obj);
    r.close();
  });
  it("a body of another station (rows with ID 8) answered to the station 2 URL: no depth_now", async () => {
    const r = rig(START, new Map([[LWD_ID, withConsent(LWD_ID)]]), (x) => {
      return rawResponse(bodyAt(8, x.fetched_at_ms), x.url, x.fetched_at_ms);
    });
    await r.runTo(END);
    assert.ok(r.calls.length >= 2);
    none(JSON.parse(r.feedText(LWD_ID)) as Obj);
    r.close();
  });
});

describe("§20.24 display recorder: an AUTO consent source is fetched too (so the consent allows one source per station)", () => {
  it("an enabled auto lwd-bayern entry is requested by the recorder: one station URL, consent passed", async () => {
    const f = writeDepthSources(makeTmpDir("lwd-display-auto-src"), lwdDoc([lwdAutoEntry()]));
    const auto = loadSources(f.sources, f.lock).get(LWD_AUTO_ID);
    assert.ok(auto);
    assert.equal(auto.settlement, "auto");
    const r = rig(START, new Map([[LWD_AUTO_ID, auto]]));
    await r.runTo(END);
    assert.ok(r.calls.length > 0, "the recorder fetched the auto source");
    assert.ok(r.calls.every((c) => c.url === urlOf(2) && c.consent === true));
    r.close();
  });
});
