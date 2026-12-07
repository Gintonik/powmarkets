// docs/oracle.md §20.19 with §13.3b: the display recorder's depth feed for an `slf-imis` DEPTH_GAIN source.
//  - no consent gate: a loaded slf-imis entry is fetched;
//  - hourly, one request per station, exactly the §20.19 endpoint, allowed_hosts [measurement-api.slf.ch];
//  - readings by the same reader: depth_now = the latest valid reading (44.752 cm → 447 mm at 2026-12-04T11:30:00Z
//    in the saved WFJ2 body).
// Sources 70 (WFJ2) and 71 (GOR2) of test/helpers/slf-imis.ts, loaded by the real loader. Written from the spec only.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { RawResponse } from "../../../src/adapter.ts";
import { createRecorder } from "../../../src/display-recorder.ts";
import { loadSources, type SourceEntry } from "../../../src/sources.ts";
import { fakeFetcher } from "../../helpers/display-recorder.ts";
import { writeDepthSources, type Obj } from "../../helpers/depth.ts";
import { installOfflineFetch } from "../../helpers/readers.ts";
import {
  HOST,
  HOUR,
  MIN,
  REAL_GOR2_TEXT,
  REAL_WFJ2_TEXT,
  SLF_GOR2_ID,
  SLF_ID,
  rawResponse,
  slfDoc,
  slfEntry,
  slfUrl,
  utc,
} from "../../helpers/slf-imis.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

const files = writeDepthSources(
  makeTmpDir("slf-display-src"),
  slfDoc([slfEntry(), slfEntry({ code: "GOR2" })]),
);
const ALL = loadSources(files.sources, files.lock);
const src = (id: number): SourceEntry => {
  const e = ALL.get(id);
  assert.ok(e, `entry ${String(id)} loaded`);
  return e;
};

function rig(
  start: number,
  sources: Map<number, SourceEntry>,
  finalUrl: (u: string) => string = (u) => u,
) {
  const clock = { now: start };
  const feedDir = join(makeTmpDir("slf-display-out"), "feed");
  const fetcher = fakeFetcher(
    () => clock.now,
    (u): RawResponse | { error: "network" } =>
      u === slfUrl("WFJ2")
        ? { ...rawResponse(REAL_WFJ2_TEXT, u, clock.now), final_url: finalUrl(u) }
        : u === slfUrl("GOR2")
          ? rawResponse(REAL_GOR2_TEXT, u, clock.now)
          : { error: "network" },
  );
  const rec = createRecorder({
    stateDir: makeTmpDir("slf-display-state"),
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
    async runTo(to: number) {
      for (; clock.now <= to; clock.now += MIN) await rec.tick();
    },
    feedText: (id: number) => readFileSync(join(feedDir, `${String(id)}.json`), "utf8"),
    close: () => {
      rec.close();
    },
  };
}

// The saved bodies end 2026-12-04T11:30Z; the run starts after that (a reading after fetched_at + 10 min is `date`).
const START = utc(2026, 12, 4, 11, 40);
const END = utc(2026, 12, 4, 14, 50);

describe("§20.19 display recorder: hourly, one request per station, the exact endpoint (no consent needed)", () => {
  it("every request is exactly the endpoint of its station, allowed_hosts [measurement-api.slf.ch]", async () => {
    const r = rig(
      START,
      new Map([
        [SLF_ID, src(SLF_ID)],
        [SLF_GOR2_ID, src(SLF_GOR2_ID)],
      ]),
    );
    await r.runTo(END);
    assert.ok(r.calls.length >= 6, `only ${String(r.calls.length)} requests in 3 h 10 min`);
    for (const c of r.calls) {
      assert.ok(c.url === slfUrl("WFJ2") || c.url === slfUrl("GOR2"), c.url);
      assert.deepEqual(c.allowedHosts, [HOST]);
    }
    assert.ok(
      r.calls.some((c) => c.url === slfUrl("GOR2")),
      "GOR2 was never requested",
    );
    r.close();
  });
  it("hourly: at most one request per UTC hour per station, and one in each full hour", async () => {
    const r = rig(START, new Map([[SLF_ID, src(SLF_ID)]]));
    await r.runTo(END);
    const perHour = new Map<number, number>();
    for (const c of r.calls) {
      const h = Math.floor(c.at / HOUR) * HOUR;
      perHour.set(h, (perHour.get(h) ?? 0) + 1);
    }
    for (const [h, n] of perHour) assert.equal(n, 1, new Date(h).toISOString());
    for (const h of [12, 13, 14])
      assert.ok(perHour.has(utc(2026, 12, 4, h)), `no request in ${String(h)}Z`);
    r.close();
  });
  it("depth_now from the saved WFJ2 body: 44.752 cm → 447 mm at 2026-12-04T11:30:00Z", async () => {
    const r = rig(START, new Map([[SLF_ID, src(SLF_ID)]]));
    await r.runTo(END);
    const f = JSON.parse(r.feedText(SLF_ID)) as Obj;
    assert.equal(f["metric"], "DEPTH_GAIN");
    assert.deepEqual(f["depth_now"], { mm: 447, at: "2026-12-04T11:30:00Z" });
    r.close();
  });
  it("a same-host redirect to another path (/daily-snow) is not recorded: no depth_now (audit M2)", async () => {
    const r = rig(START, new Map([[SLF_ID, src(SLF_ID)]]), (u) =>
      u.replace("/measurements?", "/daily-snow?"),
    );
    await r.runTo(END);
    assert.ok(r.calls.length > 0, "the endpoint was requested");
    const f = JSON.parse(r.feedText(SLF_ID)) as Obj;
    assert.ok(
      f["depth_now"] === undefined || f["depth_now"] === null,
      JSON.stringify(f["depth_now"]),
    );
    r.close();
  });
  it("depth_now from the saved GOR2 body: its last row, floor(cm × 10)", async () => {
    const last = /"measure_date":"([^"]+)","HS":([0-9.]+)[^{]*\}\]$/.exec(REAL_GOR2_TEXT);
    assert.ok(last, "last GOR2 row");
    const [i, d = "0"] = last[2]!.split(".");
    const mm = Number(i) * 10 + Number(d[0]);
    const r = rig(START, new Map([[SLF_GOR2_ID, src(SLF_GOR2_ID)]]));
    await r.runTo(END);
    const f = JSON.parse(r.feedText(SLF_GOR2_ID)) as Obj;
    assert.deepEqual(f["depth_now"], { mm, at: last[1] });
    r.close();
  });
});
