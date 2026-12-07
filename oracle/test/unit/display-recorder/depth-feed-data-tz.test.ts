// docs/oracle.md §21.12a item 13 with §13.3b: the display recorder's depth feed reads SNOTEL rows in the entry's
// `station.data_tz`, never in a zone derived from `tz`. Source 44 (fixtures/admin/depth-sources-utah.yaml): tz
// America/Denver (MST = UTC−7 in winter), data_tz Etc/GMT+8, days ending 08:00 MST = 15:00Z.
// Body: hourly rows in UTC−8 from 2026-11-30 00:00 to 2026-12-01 10:00 (captured 2026-12-01T18:07Z = 10:07 UTC−8):
// 20 in, except 2026-12-01 08:00 and later = 30 in.
// - depth_now: the 10:00 row = 18:00Z, 762 mm (read as UTC−7 it would be 17:00Z).
// - anchor 2026-12-01 08:00 MST = 15:00Z, ±120 min = 05:00–09:00 UTC−8: 20,20,20,30,30 → lower median 508 mm,
//   so the day 2026-12-01 has start 508, end 508, mm 0 (read as UTC−7: 06:00–10:00 → 762, a 254 mm rise).
// Written from the spec only.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { RawResponse } from "../../../src/adapter.ts";
import { createRecorder, type RecorderMarket } from "../../../src/display-recorder.ts";
import { loadSources } from "../../../src/sources.ts";
import { sec, utc } from "../../helpers/checker.ts";
import { fakeFetcher } from "../../helpers/display-recorder.ts";
import { UTAH_ID, fixedLocal, utahDoc, writeDepthSources } from "../../helpers/depth.ts";
import { installOfflineFetch } from "../../helpers/readers.ts";
import { snotelCsv } from "../../helpers/stations.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

const files = writeDepthSources(makeTmpDir("depth-feed-tz-sources"), utahDoc());
const ALL = loadSources(files.sources, files.lock);
const S44 = ALL.get(UTAH_ID)!;
const H = 3_600_000;

function body(): string {
  const rows: { date: string; inches: number | null }[] = [];
  for (let t = Date.UTC(2026, 10, 30, 8); t <= Date.UTC(2026, 11, 1, 18); t += H) {
    const local = fixedLocal(t, -8);
    rows.push({ date: local, inches: local >= "2026-12-01 08:00" ? 30 : 20 });
  }
  return snotelCsv("766", "Snowbird, UT", rows);
}
function raw(text: string, url: string): RawResponse {
  const b = Buffer.from(text, "utf8");
  return {
    url,
    final_url: url,
    status: 200,
    headers: { "content-type": "text/csv" },
    body: b,
    body_sha256: createHash("sha256").update(b).digest("hex"),
    fetched_at_ms: 0,
  };
}
const MARKET: RecorderMarket = {
  market: "MktU",
  market_id: 44n,
  status: "Trading",
  window_start: sec(utc(2026, 11, 30, 15)),
  window_end: sec(utc(2026, 12, 1, 15)),
  final_seen_at_ms: null,
  notes: [],
  source_id: UTAH_ID,
};

async function oneRound(): Promise<Record<string, unknown>> {
  assert.ok(S44, "entry 44 did not load");
  const now = utc(2026, 12, 1, 18, 7);
  const fetcher = fakeFetcher(
    () => now,
    (u) => (u === S44.endpoint ? raw(body(), u) : { error: "network" }),
  );
  const feedDir = join(makeTmpDir("depth-feed-tz-out"), "feed");
  const rec = createRecorder({
    stateDir: makeTmpDir("depth-feed-tz-state"),
    feedDir,
    sources: new Map([[UTAH_ID, S44]]),
    parsers: new Map(),
    display: new Map([[UTAH_ID, { name: S44.resort, place: S44.resort, region: S44.region }]]),
    markets: () => [MARKET],
    fetcher,
    now: () => now,
  });
  try {
    await rec.tick();
  } finally {
    rec.close();
  }
  assert.deepEqual(
    fetcher.calls.map((c) => c.url),
    [S44.endpoint],
  );
  return JSON.parse(readFileSync(join(feedDir, `${String(UTAH_ID)}.json`), "utf8")) as Record<
    string,
    unknown
  >;
}

describe("§21.12a item 13: the depth feed reads source 44 in UTC−8 (data_tz), not MST (tz)", () => {
  it("depth_now: 762 mm at 2026-12-01T18:00:00Z (the 10:00 row in UTC−8)", async () => {
    const f = await oneRound();
    assert.deepEqual(f["depth_now"], { mm: 762, at: "2026-12-01T18:00:00Z" });
  });
  it("the day 2026-12-01: start 508, end 508, mm 0 (anchors 08:00 MST over UTC−8 rows)", async () => {
    const f = await oneRound();
    const m = (f["pins_by_market"] as Record<string, { days: Record<string, unknown>[] }>)["MktU"]!;
    assert.ok(m, `no market entry\n${JSON.stringify(f)}`);
    assert.equal(m.days.length, 1, JSON.stringify(m.days));
    const d = m.days[0]!;
    assert.equal(d["day"], "2026-12-01");
    assert.equal(d["start_mm"], 508);
    assert.equal(d["end_mm"], 508);
    assert.equal(d["mm"], 0);
  });
});
