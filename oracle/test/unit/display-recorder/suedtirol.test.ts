// docs/oracle.md §20.21 with §13.3b: the display recorder's depth feed for a `suedtirol-meteo` DEPTH_GAIN source.
//  - hourly, one request per station: the §20.21 URL with the window derived from the recorder's own round time
//    (FROM = Europe/Rome date of t − 32 h, TO = Europe/Rome date of t + 1 day), allowed_hosts [the host];
//  - readings by the same reader: depth_now = the newest valid reading of the body.
// Source 70 (manual, 61690SF Piz La Ila) of test/helpers/suedtirol.ts, loaded by the real loader. The fake station
// answers with the saved 61690SF rows in [FROM 00:00 local, fetch time]. Written from the spec only.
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
  FILE_61690SF,
  HOST,
  HOUR,
  MIN,
  SUED_ID,
  bodyForUrl,
  fixtureValues,
  mmOf,
  parseUrl,
  rawResponse,
  suedtirolDoc,
  suedtirolEntry,
  utc,
  windowOf,
} from "../../helpers/suedtirol.ts";
import { installOfflineFetch } from "../../helpers/readers.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

const files = writeDepthSources(makeTmpDir("sued-display-src"), suedtirolDoc([suedtirolEntry()]));
const SRC: SourceEntry = loadSources(files.sources, files.lock).get(SUED_ID)!;

function rig(start: number, redirect = false) {
  const clock = { now: start };
  const feedDir = join(makeTmpDir("sued-display-out"), "feed");
  const fetcher = fakeFetcher(
    () => clock.now,
    (u): RawResponse => {
      const r = rawResponse(bodyForUrl(u, clock.now, FILE_61690SF), u, clock.now);
      // audit M1: a same-host redirect to another station code
      return redirect
        ? { ...r, final_url: u.replace("station_code=61690SF", "station_code=74200MS") }
        : r;
    },
  );
  const rec = createRecorder({
    stateDir: makeTmpDir("sued-display-state"),
    feedDir,
    sources: new Map([[SUED_ID, SRC]]),
    parsers: new Map(),
    display: new Map([[SUED_ID, { name: SRC.resort, place: SRC.resort, region: SRC.region }]]),
    markets: () => [],
    fetcher,
    now: () => clock.now,
  });
  return {
    calls: fetcher.calls,
    async runTo(to: number) {
      for (; clock.now <= to; clock.now += MIN) await rec.tick();
    },
    feedText: () => readFileSync(join(feedDir, `${String(SUED_ID)}.json`), "utf8"),
    close: () => {
      rec.close();
    },
  };
}

// 2026-12-04 08:30Z … 11:35Z: inside the saved rows (newest 11:30Z), away from any local or UTC date change.
const START = utc(2026, 12, 4, 8, 30);
const END = utc(2026, 12, 4, 11, 35);

describe("§20.21 display recorder: hourly, one request per station, the §20.21 URL", () => {
  it("every request is the exact form for station 61690SF with the window of its own time; allowed_hosts [host]", async () => {
    const r = rig(START);
    await r.runTo(END);
    assert.ok(r.calls.length >= 3, `only ${String(r.calls.length)} requests in 3 h 05 min`);
    for (const c of r.calls) {
      const u = parseUrl(c.url);
      assert.ok(u, `not the §20.21 form: ${c.url}`);
      assert.equal(u.scode, "61690SF");
      assert.deepEqual(
        { from: u.from, to: u.to },
        windowOf(c.at),
        `${c.url} at ${new Date(c.at).toISOString()}`,
      );
      assert.deepEqual(c.allowedHosts, [HOST]);
    }
    r.close();
  });
  it("hourly: at most one request per UTC hour, and one in each full hour", async () => {
    const r = rig(START);
    await r.runTo(END);
    const perHour = new Map<number, number>();
    for (const c of r.calls) {
      const h = Math.floor(c.at / HOUR) * HOUR;
      perHour.set(h, (perHour.get(h) ?? 0) + 1);
    }
    for (const [h, n] of perHour) assert.equal(n, 1, new Date(h).toISOString());
    for (const h of [9, 10, 11])
      assert.ok(perHour.has(utc(2026, 12, 4, h)), `no request in ${String(h)}Z`);
    r.close();
  });
  it("depth_now = the newest saved reading at the last request (floor(cm × 10) of the real row)", async () => {
    const r = rig(START);
    await r.runTo(END);
    const last = r.calls.at(-1)!;
    const at = Math.floor(last.at / (10 * MIN)) * 10 * MIN;
    const tok = fixtureValues(FILE_61690SF).get(at);
    assert.ok(tok !== undefined, new Date(at).toISOString());
    const f = JSON.parse(r.feedText()) as Obj;
    assert.equal(f["metric"], "DEPTH_GAIN");
    assert.deepEqual(f["depth_now"], {
      mm: mmOf(tok),
      at: `${new Date(at).toISOString().slice(0, 19)}Z`,
    });
    r.close();
  });
});

describe("§20.21 display recorder: a response whose final_url is another station's URL is skipped", () => {
  it("no depth_now is shown from it", async () => {
    const r = rig(START, true);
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
