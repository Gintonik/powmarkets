// docs/oracle.md §20.18 with §13.3b: the display recorder's depth feed for an `nwac` DEPTH_GAIN source.
//  - a source WITHOUT consent is skipped (runtime guard: never a request to nwac.us);
//  - with consent: hourly, one request per station, the §20.18 URL with `to` = its own slot floored to the hour
//    and `from` = to − 32 h; readings by the same reader (depth_now = the latest valid reading);
// Source 60 (manual, station 27) and 61 (manual, station 54) of test/helpers/nwac.ts, loaded by the real loader
// with consent; the no-consent copies are those loaded entries with `consent` removed (the loader would refuse
// them, so this is the runtime guard). Written from the spec only.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { RawResponse } from "../../../src/adapter.ts";
import { openArchive } from "../../../src/archive.ts";
import { createRecorder } from "../../../src/display-recorder.ts";
import { loadSources, type SourceEntry } from "../../../src/sources.ts";
import { fakeFetcher } from "../../helpers/display-recorder.ts";
import { writeDepthSources, type Obj } from "../../helpers/depth.ts";
import {
  HOUR,
  MIN,
  NWAC_ID,
  bodyForUrl,
  nwacDoc,
  nwacEndpoint,
  nwacEntry,
  parseNwacUrl,
  rawResponse,
  utc,
} from "../../helpers/nwac.ts";
import { installOfflineFetch } from "../../helpers/readers.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

const ID54 = 61;
function entry54(): Obj {
  const e = nwacEntry({ id: ID54 });
  const s = e["station"] as Obj;
  s["nwac_id"] = 54;
  s["station_id"] = "54";
  s["name"] = "Crystal - Campbell Basin";
  e["endpoint"] = nwacEndpoint(54);
  e["name"] = "NWAC Crystal - Campbell Basin";
  return e;
}
const files = writeDepthSources(makeTmpDir("nwac-display-src"), nwacDoc([nwacEntry(), entry54()]));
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

function rig(
  start: number,
  sources: Map<number, SourceEntry>,
  stateDir = makeTmpDir("nwac-display-state"),
) {
  const clock = { now: start };
  const feedDir = join(makeTmpDir("nwac-display-out"), "feed");
  const fetcher = fakeFetcher(
    () => clock.now,
    (u): RawResponse => rawResponse(bodyForUrl(u), u, clock.now),
  );
  const rec = createRecorder({
    stateDir,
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
    calls: fetcher.calls,
    /** Ticks every minute from now to `to` (inclusive). */
    async runTo(to: number) {
      for (; clock.now <= to; clock.now += MIN) await rec.tick();
    },
    feedText: (id: number) => readFileSync(join(feedDir, `${String(id)}.json`), "utf8"),
    close: () => {
      rec.close();
    },
  };
}

const START = utc(2026, 12, 3, 16, 30);
const END = utc(2026, 12, 3, 19, 50);

describe("§20.18 display recorder: a source without consent is skipped", () => {
  it("over 3 h 20 min of ticks: not one request to nwac.us", async () => {
    const r = rig(START, new Map([[NWAC_ID, withoutConsent(NWAC_ID)]]));
    await r.runTo(END);
    assert.deepEqual(
      r.calls.map((c) => c.url),
      [],
    );
    r.close();
  });
  it("beside a consented source: only the consented station (27) is requested, never station 54", async () => {
    const r = rig(
      START,
      new Map([
        [NWAC_ID, withConsent(NWAC_ID)],
        [ID54, withoutConsent(ID54)],
      ]),
    );
    await r.runTo(END);
    assert.ok(r.calls.length > 0, "station 27 was requested");
    for (const c of r.calls) assert.equal(parseNwacUrl(c.url)?.id, 27, c.url);
    r.close();
  });
});

describe("§20.18 display recorder with consent: hourly, one request per station, the §20.18 URL", () => {
  it("every request is the exact form, to = the request's own hour, from = to − 32 h; allowed_hosts [nwac.us]", async () => {
    const r = rig(START, new Map([[NWAC_ID, withConsent(NWAC_ID)]]));
    await r.runTo(END);
    assert.ok(r.calls.length >= 3, `only ${String(r.calls.length)} requests in 3 h 20 min`);
    for (const c of r.calls) {
      const u = parseNwacUrl(c.url);
      assert.ok(u, `not the §20.18 form: ${c.url}`);
      assert.equal(u.id, 27);
      assert.equal(
        u.to,
        Math.floor(c.at / HOUR) * HOUR,
        `${c.url} at ${new Date(c.at).toISOString()}`,
      );
      assert.equal(u.from, u.to - 32 * HOUR);
      assert.deepEqual(c.allowedHosts, ["nwac.us"]);
    }
    r.close();
  });
  it("hourly: at most one request per UTC hour per station, and one in each full hour", async () => {
    const r = rig(START, new Map([[NWAC_ID, withConsent(NWAC_ID)]]));
    await r.runTo(END);
    const perHour = new Map<number, number>();
    for (const c of r.calls) {
      const h = Math.floor(c.at / HOUR) * HOUR;
      perHour.set(h, (perHour.get(h) ?? 0) + 1);
    }
    for (const [h, n] of perHour) assert.equal(n, 1, new Date(h).toISOString());
    for (const h of [17, 18, 19])
      assert.ok(perHour.has(utc(2026, 12, 3, h)), `no request in ${String(h)}Z`);
    r.close();
  });
  it("depth_now from the real body: 21 in → 533 mm at 2026-12-03T19:00:00Z", async () => {
    const r = rig(START, new Map([[NWAC_ID, withConsent(NWAC_ID)]]));
    await r.runTo(END);
    const f = JSON.parse(r.feedText(NWAC_ID)) as Obj;
    assert.equal(f["metric"], "DEPTH_GAIN");
    assert.deepEqual(f["depth_now"], { mm: 533, at: "2026-12-03T19:00:00Z" });
    r.close();
  });
});

describe("restart seeding: the newest of the attempt log and the newest fetch row", () => {
  it("an attempt at 13:07 without a fetch row (newest fetch 12:07), restart at 13:30: no request to nwac.us in that slot", async () => {
    const stateDir = makeTmpDir("nwac-seed-state");
    const sources = new Map([[NWAC_ID, withConsent(NWAC_ID)]]);
    const first = rig(utc(2026, 12, 3, 12, 0), sources, stateDir);
    await first.runTo(utc(2026, 12, 3, 12, 30));
    assert.ok(first.calls.length >= 1, "the 12:07 round ran");
    first.close();
    // 13:07: an attempt that timed out: the attempt row is there, no fetch row
    const a = openArchive(stateDir);
    try {
      assert.equal(
        a.tryAttempt(NWAC_ID, utc(2026, 12, 3, 13, 7), utc(2026, 12, 3, 13, 7), HOUR, 2),
        true,
      );
    } finally {
      a.close();
    }
    const second = rig(utc(2026, 12, 3, 13, 30), sources, stateDir);
    await second.runTo(utc(2026, 12, 3, 13, 59));
    assert.deepEqual(
      second.calls.map((c) => c.url),
      [],
      "a restart repeated the round of the 13:07 slot",
    );
    second.close();
  });
});
