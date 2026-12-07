// docs/oracle.md §20.26 / §20.27: an automatic bc-asws and swob-bc-tran entry through the checker's own round path
// (parserFor(src).requests with the slot, archive every body, parse, ingest once), the display recorder's depth feed
// (one request per tick for several bc-asws sources), the evidence extract and depth-anchors.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { RawResponse } from "../../src/adapter.ts";
import { createRecorder } from "../../src/display-recorder.ts";
import { loadSources } from "../../src/sources.ts";
import { depthFileName } from "../../src/signer/evidence.ts";
import type { AdminIo } from "../../src/admin/shared.ts";
import { runTool } from "../helpers/admin.ts";
import { lockFor, writeDepthSources, type Obj } from "../helpers/depth.ts";
import { checkerRound, freshChecker } from "../helpers/depth-auto.ts";
import { fakeFetcher } from "../helpers/display-recorder.ts";
import {
  ASWS_ENDPOINT,
  SEASONS,
  TAIL,
  TAIL_FETCHED,
  aswsAutoEntry,
  aswsEntry,
  aswsText,
  bcDoc,
  rawResponse,
  tranAutoEntry,
  tranName,
  tranPublished,
  tranText,
  utc,
  HOUR,
  MIN,
} from "../helpers/bc.ts";
import { installOfflineFetch } from "../helpers/readers.ts";
import { makeTmpDir } from "../helpers/tmp.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

const doc = bcDoc([
  aswsAutoEntry({ id: 921 }),
  aswsAutoEntry({ id: 922, sid: "2F10P" }),
  aswsEntry({ id: 923 }),
  aswsEntry({ id: 924, sid: "2F10P" }),
  tranAutoEntry({ id: 925 }),
]);
const files = writeDepthSources(makeTmpDir("bc-src"), doc, lockFor(doc));
const ALL = loadSources(files.sources, files.lock);
const WHISTLER = ALL.get(921)!;

describe("§20.26 checker rounds on an auto bc-asws entry (3A20P)", () => {
  // From 2026 (tz 2026e) British Columbia keeps UTC-7 all year: 08:00 local = 15:00Z, the anchor window 06:00-10:00 is
  // 13Z..17Z and an anchor needs its cell at 17Z (anchor + 120 min). Anchors of 2023-24 .. 2025-26 stay at 16Z (UTC-8).
  it("each round requests exactly the endpoint; the real 2026-12-04 body pins 12-02 9, 12-03 23, 12-04 22 cm (anchors 15:00Z = 08:00 MST)", () => {
    const c = freshChecker("bc-checker-real");
    const slot = utc(2026, 12, 4, 19);
    const r = checkerRound(c, WHISTLER, slot, {
      web: (u) => rawResponse(aswsText(TAIL), u, TAIL_FETCHED),
    });
    assert.deepEqual(r.urls, [ASWS_ENDPOINT]);
    assert.ok(r.result.ok, JSON.stringify(r.result).slice(0, 300));
    assert.equal(c.pins.getAnchor(921, utc(2026, 12, 2, 15))?.mm, 90);
    assert.equal(c.pins.getAnchor(921, utc(2026, 12, 3, 15))?.mm, 230);
    assert.equal(c.pins.getAnchor(921, utc(2026, 12, 4, 15))?.mm, 220);
    // the 16:00Z keys of tz 2025b (UTC-8) are not pinned any more
    assert.equal(c.pins.getAnchor(921, utc(2026, 12, 4, 16)), undefined);
  });
  it("two entries on the one body: Silver Star 2F10P reads its own column (12-04 13Z..17Z -> 53,53,53,52,52 cm -> 530)", () => {
    const c = freshChecker("bc-checker-two");
    const slot = utc(2026, 12, 4, 19);
    for (const id of [921, 922])
      checkerRound(c, ALL.get(id)!, slot, {
        web: (u) => rawResponse(aswsText(TAIL), u, TAIL_FETCHED),
      });
    assert.equal(c.pins.getAnchor(922, utc(2026, 12, 4, 15))?.mm, 530);
    assert.equal(c.pins.getAnchor(921, utc(2026, 12, 4, 15))?.mm, 220);
  });
  for (const [season, def] of Object.entries(SEASONS)) {
    it(`${season} extract: the day rise around ${def.d.join("-")} is derived from the pinned anchors (Callaghan)`, () => {
      const c = freshChecker(`bc-checker-${season}`);
      const [y, mo, d] = def.d;
      const slot = utc(y, mo, d + 2, 1);
      const r = checkerRound(c, WHISTLER, slot, {
        web: (u) => rawResponse(aswsText(def.file), u, slot + 5_000),
      });
      assert.ok(r.result.ok, JSON.stringify(r.result).slice(0, 300));
      const want = {
        "2023-24": [500, 550, 1080],
        "2024-25": [1020, 1000, 1330],
        "2025-26": [930, 1090, 1510],
      }[season]!;
      [-1, 0, 1].forEach((off, i) => {
        assert.equal(
          c.pins.getAnchor(921, utc(y, mo, d + off, 16))?.mm,
          want[i],
          `${season} ${String(off)}`,
        );
      });
    });
  }
  it("an anchor is not pinned before the station's own cell at anchor + 120 min is there", () => {
    const c = freshChecker("bc-checker-early");
    // the body of 17:41Z: the 17:00Z row is only partly in (3A20P blank in rows >= 17:00), the 12-04 anchor (15:00Z) needs 17:00Z
    const cut = aswsText(TAIL)
      .split("\r\n")
      .filter((l) => !/^2026-12-04 (1[7-9]):00/.test(l))
      .join("\r\n");
    const r = checkerRound(c, WHISTLER, utc(2026, 12, 4, 17), {
      web: (u) => rawResponse(cut, u, utc(2026, 12, 4, 17, 41)),
    });
    assert.ok(r.result.ok);
    assert.equal(c.pins.getAnchor(921, utc(2026, 12, 4, 15)), undefined);
    assert.equal(c.pins.getAnchor(921, utc(2026, 12, 3, 15))?.mm, 230);
  });
  const bad: [string, (u: string, at: number) => RawResponse][] = [
    [
      "a ragged body",
      (u, at) =>
        rawResponse(aswsText(TAIL).replace("2026-12-04 15:00,", "2026-12-04 15:00,1,"), u, at),
    ],
    [
      "a station absent from the file",
      (u, at) => rawResponse(aswsText(TAIL).replace("3A20P Callaghan Creek", "9Z99P Other"), u, at),
    ],
    [
      "a redirect (final_url differs)",
      (u, at) => ({ ...rawResponse(aswsText(TAIL), u, at), final_url: u + "?x=1" }),
    ],
    ["a JSON content type", (u, at) => rawResponse(aswsText(TAIL), u, at, "application/json")],
  ];
  for (const [label, web] of bad)
    it(`${label}: the round fails whole (ok:false, schema), nothing is pinned`, () => {
      const c = freshChecker("bc-checker-bad");
      const r = checkerRound(c, WHISTLER, utc(2026, 12, 4, 19), { web: (u, at) => web(u, at) });
      assert.equal(r.result.ok, false);
      assert.equal((r.result as { error?: string }).error, "schema", JSON.stringify(r.result));
      assert.equal(c.pins.getAnchor(921, utc(2026, 12, 4, 15)), undefined);
    });
});

describe("§20.27 checker rounds on an auto swob-bc-tran entry (Southridge 31321)", () => {
  const src = ALL.get(925)!;
  // tz 2026e: 08:00 MST = 15:00Z, the anchor window is 13Z..17Z. A round at 18:07Z asks 13Z..18Z; 18Z is not published yet
  // (its file is complete at about 18:43): 404 allowed, and the anchor needs no hour later than 17Z (anchor + 120 min).
  it("a round at 12-04 18:07Z asks 13Z..18Z (18Z not yet published: 404 allowed) and pins the 12-04 anchor (13Z..17Z: 72,72,71,71,71) at 710 mm", () => {
    const c = freshChecker("bc-tran-checker");
    const slot = utc(2026, 12, 4, 18, 7);
    const web = (u: string, at: number): RawResponse => {
      const m = /\/(\d{4})-(\d\d)-(\d\d)-(\d\d)00-bc-tran-31321-AUTO-swob\.xml$/.exec(u)!;
      const name = tranName("31321", Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4]));
      if (!tranPublished(utc(Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])), at))
        return rawResponse("Not Found", u, at, "text/html", 404);
      try {
        return rawResponse(tranText(name), u, at, "application/xml");
      } catch {
        return rawResponse("Not Found", u, at, "text/html", 404);
      }
    };
    const r = checkerRound(c, src, slot, { web });
    assert.deepEqual(
      r.urls.map((u) => /-(\d\d)00-bc-tran/.exec(u)![1]),
      ["13", "14", "15", "16", "17", "18"],
    );
    assert.ok(r.result.ok, JSON.stringify(r.result).slice(0, 300));
    assert.equal(c.pins.getAnchor(925, utc(2026, 12, 4, 15))?.mm, 710);
  });
});

describe("§20.26 display recorder: one request per tick for several bc-asws sources", () => {
  const start = utc(2026, 12, 4, 19, 41);
  function rig(redirect = false) {
    const clock = { now: start };
    const feedDir = join(makeTmpDir("bc-display-out"), "feed");
    const fetcher = fakeFetcher(
      () => clock.now,
      (u): RawResponse => {
        const r = rawResponse(aswsText(TAIL), u, clock.now);
        return redirect ? { ...r, final_url: u + "?x=1" } : r;
      },
    );
    const sources = new Map([
      [923, ALL.get(923)!],
      [924, ALL.get(924)!],
    ]);
    const rec = createRecorder({
      stateDir: makeTmpDir("bc-display-state"),
      feedDir,
      sources,
      parsers: new Map(),
      display: new Map(
        [...sources].map(([id, s]) => [id, { name: s.resort, place: s.resort, region: s.region }]),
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
      feed: (id: number) =>
        JSON.parse(readFileSync(join(feedDir, `${String(id)}.json`), "utf8")) as Obj,
      close: () => {
        rec.close();
      },
    };
  }
  it("two sources, 3 hours: one request per hour (not two), always the endpoint, allowed_hosts [www.env.gov.bc.ca]", async () => {
    const r = rig();
    await r.runTo(start + 3 * HOUR);
    const perHour = new Map<number, number>();
    for (const c of r.calls) {
      assert.equal(c.url, ASWS_ENDPOINT);
      assert.deepEqual(c.allowedHosts, ["www.env.gov.bc.ca"]);
      const h = Math.floor(c.at / HOUR) * HOUR;
      perHour.set(h, (perHour.get(h) ?? 0) + 1);
    }
    for (const [h, n] of perHour) assert.equal(n, 1, new Date(h).toISOString());
    assert.ok(r.calls.length >= 3);
    r.close();
  });
  it("each source shows its own column: depth_now 220 mm (3A20P) and 510 mm (2F10P, 19:00Z 51 cm)", async () => {
    const r = rig();
    await r.runTo(start + 5 * MIN);
    assert.deepEqual(r.feed(923)["depth_now"], { mm: 220, at: "2026-12-04T18:00:00Z" });
    assert.deepEqual(r.feed(924)["depth_now"], { mm: 510, at: "2026-12-04T19:00:00Z" });
    r.close();
  });
  it("a redirected response shows nothing", async () => {
    const r = rig(true);
    await r.runTo(start + 5 * MIN);
    const f = r.feed(923);
    assert.ok(f["depth_now"] === undefined || f["depth_now"] === null);
    r.close();
  });
});

describe("§20.26 evidence names and depth-anchors", () => {
  it("depthFileName of a bc-asws entry names the station; a bc-tran one the UTC hour", () => {
    assert.equal(depthFileName(WHISTLER, ASWS_ENDPOINT), "bc-asws-3A20P.csv");
    assert.equal(
      depthFileName(
        ALL.get(925)!,
        "https://dd.weather.gc.ca/today/observations/swob-ml/partners/bc-tran/20261204/31321/2026-12-04-1800-bc-tran-31321-AUTO-swob.xml",
      ),
      "20261204_18.xml",
    );
  });
  it("depth-anchors reads the full body and the extract of the same capture to the same anchor (3A20P 12-04 08:00 MST (UTC-7) = 220 mm)", async () => {
    const { bcAswsExtract } = await import("../../src/depth-readers.ts");
    const dir = makeTmpDir("bc-anchors");
    const { writeFileSync } = await import("node:fs");
    const full = join(dir, "20261204T194112Z_bc-asws-SD.csv");
    const ext = join(dir, "20261204T194112Z_bc-asws-3A20P.csv");
    writeFileSync(full, aswsText(TAIL));
    writeFileSync(
      ext,
      bcAswsExtract(aswsText(TAIL), { stationId: "3A20P", capturedMs: TAIL_FETCHED }),
    );
    const tool = (
      (await import("../../src/admin/depth-anchors.ts")) as unknown as {
        runDepthAnchors: (io: AdminIo) => Promise<number>;
      }
    ).runDepthAnchors;
    for (const f of [full, ext]) {
      const r = await runTool(
        tool,
        [
          "--sources",
          files.sources,
          "--source",
          "921",
          "--evidence",
          f,
          "--at",
          "2026-12-04 08:00",
        ],
        { chain: null, isTTY: false },
      );
      assert.equal(r.code, 0, r.all);
      assert.ok(r.all.includes("lower median: 220 mm"), r.all);
    }
  });
});
