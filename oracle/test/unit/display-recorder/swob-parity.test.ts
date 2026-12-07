// Review regression (docs/oracle.md §20.11, §13.3b, §20.10): PARITY. The same six hourly SWOB-ML files, taken once by
// the display recorder's depth feed (one round = one snapshot) and once by the `depth-anchors` admin tool (one capture
// `<capture>_<YYYYMMDD>_<HH>.xml` = one snapshot), give the identical anchor value: both use the shared depth-snapshots rule.
// The anchor compared is 2026-12-02 08:00Z = 03:00 America/Toronto. The feed only shows anchors at day boundaries,
// so the recorder runs on a copy of source 46 whose day ends at 03:00 (window 2026-12-01 03:00 → 2026-12-02 03:00
// EST); its end_mm is the anchor. The start anchor comes from a synthetic round the day before.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { RawResponse } from "../../../src/adapter.ts";
import type { AdminIo } from "../../../src/admin/shared.ts";
import { createRecorder } from "../../../src/display-recorder.ts";
import { loadSources } from "../../../src/sources.ts";
import { runTool } from "../../helpers/admin.ts";
import { sec, utc } from "../../helpers/checker.ts";
import { SWOB_ID, depthEntry, swobDoc, writeDepthSources } from "../../helpers/depth.ts";
import { fakeFetcher } from "../../helpers/display-recorder.ts";
import { installOfflineFetch } from "../../helpers/readers.ts";
import { hourOfUrl, realSwob, swobXml } from "../../helpers/swob.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";
import { readFileSync } from "node:fs";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

const dir = makeTmpDir("swob-parity");
const H = (h: number, d = 2) => Date.UTC(2026, 11, d, h);
const pad = (n: number) => String(n).padStart(2, "0");

function raw(body: string, url: string, status = 200): RawResponse {
  const b = Buffer.from(body, "utf8");
  return {
    url,
    final_url: url,
    status,
    headers: { "content-type": "application/xml" },
    body: b,
    body_sha256: createHash("sha256").update(b).digest("hex"),
    fetched_at_ms: 0,
  };
}

/** The recorder's end_mm for 2026-12-02 08:00Z, given the six bodies (by UTC hour 5..10) of the 10:37Z round. */
async function recorderAnchor(bodies: Record<number, string>): Promise<unknown> {
  const doc = swobDoc();
  depthEntry(doc, SWOB_ID)["day"] = { tz: "America/Toronto", ends_at: "03:00", label: "end" };
  const f = writeDepthSources(dir, doc);
  const s46 = loadSources(f.sources, f.lock).get(SWOB_ID)!;
  const clock = { now: utc(2026, 12, 1, 10, 37) };
  let serve = (u: string): RawResponse => {
    const h = hourOfUrl(u);
    return h === null ? raw("nf", u, 404) : raw(swobXml(h, { value: "10" }), u);
  };
  const fetcher = fakeFetcher(
    () => clock.now,
    (u) => serve(u),
  );
  const feedDir = join(makeTmpDir("swob-parity-out"), "feed");
  const rec = createRecorder({
    stateDir: makeTmpDir("swob-parity-state"),
    feedDir,
    sources: new Map([[SWOB_ID, s46]]),
    parsers: new Map(),
    display: new Map([[SWOB_ID, { name: s46.resort, place: s46.resort, region: s46.region }]]),
    markets: () => [
      {
        market: "MktP",
        market_id: 47n,
        status: "Trading",
        window_start: sec(H(8, 1)),
        window_end: sec(H(8, 2)),
        final_seen_at_ms: null,
        notes: [],
        source_id: SWOB_ID,
      },
    ],
    fetcher,
    now: () => clock.now,
  });
  await rec.tick(); // 2026-12-01 10:37Z: start anchor 100 mm
  clock.now = utc(2026, 12, 2, 10, 37);
  serve = (u) => {
    const h = hourOfUrl(u);
    for (let k = 5; k <= 10; k++) if (h === H(k)) return raw(bodies[k]!, u);
    return raw("nf", u, 404);
  };
  await rec.tick();
  rec.close();
  const feed = JSON.parse(readFileSync(join(feedDir, `${String(SWOB_ID)}.json`), "utf8")) as {
    pins_by_market: Record<string, { days: Record<string, unknown>[] }>;
  };
  const days = feed.pins_by_market["MktP"]!.days;
  assert.equal(days.length, 1, JSON.stringify(days));
  assert.equal(days[0]!["start_mm"], 100);
  return days[0]!["end_mm"];
}

/** depth-anchors' median for "2026-12-02 03:00" (America/Toronto) on the same six bodies as one capture. */
async function toolAnchor(bodies: Record<number, string>, label: string): Promise<number> {
  const d = join(dir, `ev-${label}`);
  mkdirSync(d, { recursive: true });
  const ev = Object.entries(bodies).map(([h, b]) => {
    const p = join(d, `20261202T103700Z_20261202_${pad(Number(h))}.xml`);
    writeFileSync(p, b);
    return p;
  });
  const runDepthAnchors = (
    (await import("../../../src/admin/depth-anchors.ts")) as unknown as {
      runDepthAnchors: (io: AdminIo) => Promise<number>;
    }
  ).runDepthAnchors;
  const r = await runTool(
    runDepthAnchors,
    [
      "--sources",
      writeDepthSources(dir, swobDoc()).sources,
      "--source",
      String(SWOB_ID),
      ...ev.flatMap((e) => ["--evidence", e]),
      "--at",
      "2026-12-02 03:00",
    ],
    { chain: null, isTTY: false },
  );
  assert.equal(r.code, 0, r.all);
  assert.match(r.all, /valid: yes/i, r.all);
  const m = r.all
    .split("\n")
    .filter((l) => /median/i.test(l))
    .map((l) => /\b(-?\d+) mm\b/.exec(l))
    .find((x) => x !== null);
  assert.ok(m, r.all);
  return Number(m[1]);
}

describe("review: PARITY of the recorder depth feed and depth-anchors on the same six files", () => {
  it("the six real CWIS files 05..10Z (2026-12-02): identical anchor (150 mm)", async () => {
    const bodies = Object.fromEntries([5, 6, 7, 8, 9, 10].map((h) => [h, realSwob(h)]));
    const tool = await toolAnchor(bodies, "real");
    const feed = await recorderAnchor(bodies);
    assert.equal(feed, tool);
    assert.equal(tool, 150);
  });
  it("real-shaped files with varied values (15.2, 15.9, 14.8, MSNG, 16.4, 15.0 cm): identical anchor", async () => {
    const v = { 5: "15.2", 6: "15.9", 7: "14.8", 8: "MSNG", 9: "16.4", 10: "15.0" } as Record<
      number,
      string
    >;
    const bodies = Object.fromEntries(
      [5, 6, 7, 8, 9, 10].map((h) => [h, swobXml(H(h), { value: v[h]! })]),
    );
    const tool = await toolAnchor(bodies, "varied");
    const feed = await recorderAnchor(bodies);
    assert.equal(feed, tool);
    // 06..10Z valid: 159, 148, 164, 150 → sorted 148, 150, 159, 164 → lower median 150
    assert.equal(tool, 150);
  });
});
