// docs/oracle.md §20.22 ruling 13: the display recorder's "snow so far" for a Météo-France market. The recorder holds ONE
// no-date reading per hourly capture, so a day's anchor is resolved from that day's hourly captures together
// (every reading of the window, reaching anchor + 120 min). Through the real createRecorder with a fake fetcher and a
// market on source 70 (manual, station 74056405, Europe/Paris, days end 08:00). Written from the spec only.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { RawResponse } from "../../../src/adapter.ts";
import { createRecorder, type RecorderMarket } from "../../../src/display-recorder.ts";
import { loadSources, type SourceEntry } from "../../../src/sources.ts";
import { fakeFetcher } from "../../helpers/display-recorder.ts";
import { writeDepthSources } from "../../helpers/depth.ts";
import {
  HOUR,
  MF_ID,
  MIN,
  mfBody,
  mfDoc,
  mfEntry,
  rawResponse,
  utc,
} from "../../helpers/meteofrance-obs.ts";
import { installOfflineFetch } from "../../helpers/readers.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

const f = writeDepthSources(makeTmpDir("mf-display-market-src"), mfDoc([mfEntry()]));
const SRC: SourceEntry = loadSources(f.sources, f.lock).get(MF_ID)!;
const sec = (ms: number): bigint => BigInt(Math.floor(ms / 1000));
const WS = utc(2026, 12, 5, 7); // 08:00 CET
const WE = utc(2026, 12, 6, 7);
const MARKET: RecorderMarket = {
  market: "MktMf",
  market_id: 41n,
  status: "Trading",
  window_start: sec(WS),
  window_end: sec(WE),
  final_seen_at_ms: null,
  notes: [],
  source_id: MF_ID,
};
/** The newest record at `now` (the last whole hour before now - 10 min), with a depth by hour. */
const newestHour = (now: number) => Math.floor((now - 10 * MIN) / HOUR) * HOUR;

function rig(depthOf: (hour: number) => string, start: number) {
  const clock = { now: start };
  const feedDir = join(makeTmpDir("mf-display-market-out"), "feed");
  const fetcher = fakeFetcher(
    () => clock.now,
    (u): RawResponse =>
      rawResponse(
        mfBody(newestHour(clock.now), { sss: depthOf(newestHour(clock.now)) }),
        u,
        clock.now,
      ),
  );
  const rec = createRecorder({
    stateDir: makeTmpDir("mf-display-market-state"),
    feedDir,
    sources: new Map([[MF_ID, SRC]]),
    parsers: new Map(),
    display: new Map([[MF_ID, { name: SRC.resort, place: SRC.resort, region: SRC.region }]]),
    markets: () => [MARKET],
    fetcher,
    now: () => clock.now,
  });
  return {
    async runTo(to: number) {
      for (; clock.now <= to; clock.now += MIN) await rec.tick();
    },
    feed: () =>
      JSON.parse(readFileSync(join(feedDir, `${String(MF_ID)}.json`), "utf8")) as Record<
        string,
        unknown
      >,
    close: () => {
      rec.close();
    },
  };
}
type SoFar = { start_mm: number; start_at: string; now_mm: number; now_at: string } | null;
const soFar = (feed: Record<string, unknown>): SoFar => {
  const m = (feed["pins_by_market"] as Record<string, { so_far?: SoFar }>)["MktMf"];
  return m?.so_far ?? null;
};

describe("§20.22 ruling 13: snow so far from a day's hourly captures together", () => {
  // depths: 0.80 m until 08:00Z, 0.90 m from 09:00Z (the hour a + 2 h is 09:00Z)
  const depth = (h: number) => (h >= utc(2026, 12, 5, 9) ? "0.90" : "0.80");
  it("at 10:30Z (records 05Z-09Z captured by the hourly calls) the start anchor is the median of the five hourly readings (0.80, 0.80, 0.80, 0.80, 0.90 -> 800), now 900", async () => {
    const r = rig(depth, utc(2026, 12, 5, 4, 30));
    await r.runTo(utc(2026, 12, 5, 10, 30));
    const s = soFar(r.feed());
    assert.ok(
      s !== null,
      "so_far is null although the five hours of the anchor window were captured",
    );
    assert.equal(s.start_mm, 800);
    assert.equal(Date.parse(s.start_at), WS);
    assert.equal(s.now_mm, 900);
    r.close();
  });
  it("before the hour a + 2 h (09:00Z) is captured there is no start anchor yet: so_far is null", async () => {
    const r = rig(depth, utc(2026, 12, 5, 4, 30));
    await r.runTo(utc(2026, 12, 5, 8, 30)); // newest capture is the 07:00Z record
    assert.equal(soFar(r.feed()), null);
    r.close();
  });
});
