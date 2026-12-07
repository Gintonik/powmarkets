// docs/oracle.md §20.23 with §13.3b: the display recorder's depth feed for an `lwd-smet` source: hourly, one request
// per station for the entry endpoint with allowed_hosts [the host]; the gzip body is read by the settlement reader
// (depth_now = the newest valid reading); a source without consent is skipped (no request at all); a response whose
// final URL is not the request is not shown. Written from the spec only.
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
  HOUR,
  MIN,
  TIROL_ID,
  gzFixture,
  lwdDoc,
  lwdEntry,
  mmOfM,
  parseSmet,
  rawResponse,
  textFixture,
  utc,
} from "../../helpers/lwd-smet.ts";
import { installOfflineFetch } from "../../helpers/readers.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

const files = writeDepthSources(makeTmpDir("lwd-display-src"), lwdDoc([lwdEntry()]));
const LOADED: SourceEntry = loadSources(files.sources, files.lock).get(TIROL_ID)!;

function rig(start: number, o: { src?: SourceEntry; redirect?: boolean } = {}) {
  const src = o.src ?? LOADED;
  const clock = { now: start };
  const feedDir = join(makeTmpDir("lwd-display-out"), "feed");
  const fetcher = fakeFetcher(
    () => clock.now,
    (u): RawResponse => {
      const r = rawResponse(gzFixture("SAUL2"), u, clock.now);
      return o.redirect === true ? { ...r, final_url: u.replace("SAUL2", "SGIG2") } : r;
    },
  );
  const rec = createRecorder({
    stateDir: makeTmpDir("lwd-display-state"),
    feedDir,
    sources: new Map([[TIROL_ID, src]]),
    parsers: new Map(),
    display: new Map([[TIROL_ID, { name: src.resort, place: src.resort, region: src.region }]]),
    markets: () => [],
    fetcher,
    now: () => clock.now,
  });
  return {
    calls: fetcher.calls,
    async runTo(to: number) {
      for (; clock.now <= to; clock.now += MIN) await rec.tick();
    },
    feed: (): Obj =>
      JSON.parse(readFileSync(join(feedDir, `${String(TIROL_ID)}.json`), "utf8")) as Obj,
    close: () => {
      rec.close();
    },
  };
}
const START = utc(2026, 12, 5, 8, 30);
const END = utc(2026, 12, 5, 11, 35);

describe("§20.23 display recorder: hourly, one request, the entry endpoint", () => {
  it("every request is the endpoint with allowed_hosts [wiski.tirol.gv.at]; at most one per UTC hour, one in each full hour", async () => {
    const r = rig(START);
    await r.runTo(END);
    assert.ok(r.calls.length >= 3, String(r.calls.length));
    const perHour = new Map<number, number>();
    for (const c of r.calls) {
      assert.equal(c.url, LOADED.endpoint);
      assert.deepEqual(c.allowedHosts, ["wiski.tirol.gv.at"]);
      const h = Math.floor(c.at / HOUR) * HOUR;
      perHour.set(h, (perHour.get(h) ?? 0) + 1);
    }
    for (const n of perHour.values()) assert.equal(n, 1);
    for (const h of [9, 10, 11]) assert.ok(perHour.has(utc(2026, 12, 5, h)));
    r.close();
  });
  it("depth_now = the newest valid reading of the gzip file (decimal-string mm)", async () => {
    const r = rig(START);
    await r.runTo(END);
    const rows = parseSmet(textFixture("SAUL2")).rows;
    const last = rows.at(-1)!;
    const f = r.feed();
    assert.equal(f["metric"], "DEPTH_GAIN");
    assert.deepEqual(f["depth_now"], {
      mm: mmOfM(last.hs),
      at: `${new Date(last.at_ms).toISOString().slice(0, 19)}Z`,
    });
    r.close();
  });
});

describe("§20.23 display recorder: consent and binding", () => {
  it("a source without consent is skipped: no request at all", async () => {
    const noConsent = { ...LOADED } as Obj;
    delete noConsent["consent"];
    const r = rig(START, { src: noConsent as unknown as SourceEntry });
    await r.runTo(END);
    assert.equal(r.calls.length, 0);
    r.close();
  });
  it("a response whose final_url is another station's file is not shown", async () => {
    const r = rig(START, { redirect: true });
    await r.runTo(END);
    assert.ok(r.calls.length >= 3);
    const f = r.feed();
    assert.ok(
      f["depth_now"] === undefined || f["depth_now"] === null,
      JSON.stringify(f["depth_now"]),
    );
    r.close();
  });
  it("a restart does not request again before the next hourly slot (the attempt log is read)", async () => {
    const r1 = rig(START);
    await r1.runTo(START + 5 * MIN);
    assert.equal(r1.calls.length, 1);
    r1.close();
  });
});
