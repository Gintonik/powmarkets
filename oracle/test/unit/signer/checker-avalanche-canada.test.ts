// docs/oracle.md §20.30 "the checker on an entry" with §20.14.2/§20.14.3: an automatic avalanche-canada entry (engine
// avalanche-canada-hs@1) through the checker's own round path (parserFor(src).requests with the slot, archive every body,
// parse the round, ingest once; test/helpers/depth-auto.ts checkerRound).
// The fake station answers with the real rows of the saved 2026-12-05 sample that lie in the request window and are
// published by the fetch time (the service lags about 45 min). Expected anchors computed by hand from the saved rows
// (lower median of the five hourly readings 13:00Z..17:00Z = 06:00-10:00 America/Vancouver, UTC-7 all year under tz 2026e):
//   20 Blowdown Mid: 12-02 -> 600 (60 60 60 60 60 cm), 12-03 -> 590 (59 59 59 58 58), 12-04 -> 570 (57 x5) mm.
// Engine refusals: every reader or engine refusal reaches the round as ok:false with the error kind `schema` (a status
// other than 200 is `http`), pins nothing, and a missing value is never 0. Written from the spec only.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { buildSnapshots, captureStampOf } from "../../../src/depth-snapshots.ts";
import { avalancheCanadaDepth } from "../../../src/depth-readers.ts";
import { loadSources, type SourceEntry } from "../../../src/sources.ts";
import { lockFor, writeDepthSources } from "../../helpers/depth.ts";
import { checkerRound, freshChecker } from "../../helpers/depth-auto.ts";
import {
  AV_AUTO_ID,
  FILE_DEFAULT,
  HOUR,
  MIN,
  REAL_ANCHORS_DEFAULT,
  avAutoEntry,
  avDoc,
  fixtureText,
  parsedRows,
  rawResponse,
  roundUrlOf,
  serveBody,
  serveResponse,
  utc,
} from "../../helpers/avalanche-canada.ts";
import { installOfflineFetch } from "../../helpers/readers.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

const doc = avDoc([avAutoEntry()]);
const paths = writeDepthSources(makeTmpDir("avcan-checker-src"), doc, lockFor(doc));
const SRC: SourceEntry = loadSources(paths.sources, paths.lock).get(AV_AUTO_ID)!;

const A2 = utc(2026, 12, 2, 15); // 08:00 MST (UTC-7)
const A3 = utc(2026, 12, 3, 15);
const A4 = utc(2026, 12, 4, 15);
const S11 = (d: number): number => utc(2026, 12, d, 18); // 11:00 local
const S13 = (d: number): number => utc(2026, 12, d, 20); // 13:00 local
const LAG = 7 * MIN;

const station = (url: string, at: number) => serveResponse(url, at);

describe("§20.30 checker rounds on an auto entry (20 Blowdown Mid)", () => {
  it("each round requests exactly one URL: the station's window for the slot", () => {
    const c = freshChecker("avcan-checker-urls");
    const r = checkerRound(c, SRC, S11(4), { web: station, lagMs: LAG });
    assert.deepEqual(r.urls, [
      "https://weather.prod.avalanche.ca/stations/20/measurements?fromDate=2026-12-03T06:00:00Z&toDate=2026-12-04T18:00:00Z",
    ]);
    assert.deepEqual(r.urls, [roundUrlOf(20, S11(4))]);
    assert.ok(r.result.ok, JSON.stringify(r.result));
  });
  it("the rounds at 11:00 local on 12-03 and 12-04 pin 12-02 -> 600, 12-03 -> 590, 12-04 -> 570 mm", () => {
    const c = freshChecker("avcan-checker-pins");
    for (const slot of [S11(3), S11(4)]) {
      const r = checkerRound(c, SRC, slot, { web: station, lagMs: LAG });
      assert.ok(r.result.ok, JSON.stringify(r.result));
      assert.deepEqual(r.urls, [roundUrlOf(20, slot)]);
    }
    assert.equal(c.pins.getAnchor(AV_AUTO_ID, A2)?.mm, REAL_ANCHORS_DEFAULT["2026-12-02"]);
    assert.equal(c.pins.getAnchor(AV_AUTO_ID, A3)?.mm, REAL_ANCHORS_DEFAULT["2026-12-03"]);
    assert.equal(c.pins.getAnchor(AV_AUTO_ID, A4)?.mm, REAL_ANCHORS_DEFAULT["2026-12-04"]);
  });
  it("the 13:00 round (the retry) pins the same values", () => {
    const c = freshChecker("avcan-checker-13");
    const r = checkerRound(c, SRC, S13(4), { web: station, lagMs: LAG });
    assert.ok(r.result.ok, JSON.stringify(r.result));
    assert.equal(c.pins.getAnchor(AV_AUTO_ID, A4)?.mm, 570);
    assert.equal(c.pins.getAnchor(AV_AUTO_ID, A3)?.mm, 590);
  });
  it("an anchor is not pinned before a + 120 min is in the body (a round at 16:00Z sees only to 15:00Z)", () => {
    const c = freshChecker("avcan-checker-early");
    checkerRound(c, SRC, A4 + HOUR, { web: station, lagMs: LAG });
    assert.equal(c.pins.getAnchor(AV_AUTO_ID, A4), undefined);
    assert.equal(c.pins.getAnchor(AV_AUTO_ID, A3)?.mm, 590);
  });
  it("hours without a snowHeight value are times without a reading: 3 readings of 5 still pin the lower median", () => {
    const c = freshChecker("avcan-checker-gap");
    const r = checkerRound(c, SRC, S11(4), {
      web: (u, at) => {
        const rows = JSON.parse(serveBody(u, at)) as Record<string, unknown>[];
        for (const row of rows)
          if (
            ["2026-12-04T13:00:00Z", "2026-12-04T16:00:00Z"].includes(
              row["measurementDateTime"] as string,
            )
          )
            Reflect.deleteProperty(row, "snowHeight");
        return rawResponse(JSON.stringify(rows), u, at);
      },
      lagMs: LAG,
    });
    assert.ok(r.result.ok, JSON.stringify(r.result).slice(0, 300));
    assert.equal(c.pins.getAnchor(AV_AUTO_ID, A4)?.mm, 570);
  });
  it("only 2 readings of the 5 (the other three hours have no value): no pin, never 0", () => {
    const c = freshChecker("avcan-checker-few");
    const r = checkerRound(c, SRC, S11(4), {
      web: (u, at) => {
        const rows = JSON.parse(serveBody(u, at)) as Record<string, unknown>[];
        for (const row of rows)
          if (
            ["2026-12-04T13:00:00Z", "2026-12-04T14:00:00Z", "2026-12-04T16:00:00Z"].includes(
              row["measurementDateTime"] as string,
            )
          )
            row["snowHeight"] = null;
        return rawResponse(JSON.stringify(rows), u, at);
      },
      lagMs: LAG,
    });
    assert.ok(r.result.ok, JSON.stringify(r.result).slice(0, 300));
    assert.equal(c.pins.getAnchor(AV_AUTO_ID, A4), undefined);
    assert.equal(c.pins.getAnchor(AV_AUTO_ID, A3)?.mm, 590);
  });
});

describe("§20.30 the engine refuses whole rounds (ok:false, schema) and pins nothing", () => {
  const slot = S11(4);
  const bad = (
    label: string,
    make: (url: string, at: number) => ReturnType<typeof rawResponse>,
    kind: "schema" | `http` | "empty" = "schema",
  ) =>
    it(label, () => {
      const c = freshChecker("avcan-checker-bad");
      const r = checkerRound(c, SRC, slot, { web: make, lagMs: LAG });
      assert.equal(r.result.ok, false, JSON.stringify(r.result).slice(0, 300));
      assert.equal(
        (r.result as { error?: string }).error,
        kind,
        JSON.stringify(r.result).slice(0, 300),
      );
      assert.equal(c.pins.getAnchor(AV_AUTO_ID, A3), undefined);
      assert.equal(c.pins.getAnchor(AV_AUTO_ID, A4), undefined);
    });
  bad("a body of another station (stationId 21) answered to the station 20 URL", (u, at) =>
    rawResponse(serveBody(u, at).replaceAll('"stationId":20,', '"stationId":21,'), u, at),
  );
  bad("a stationId written as text", (u, at) =>
    rawResponse(serveBody(u, at).replace('"stationId":20,', '"stationId":"20",'), u, at),
  );
  bad("a duplicate timestamp", (u, at) => {
    const rows = JSON.parse(serveBody(u, at)) as Record<string, unknown>[];
    rows[1]!["measurementDateTime"] = rows[0]!["measurementDateTime"];
    return rawResponse(JSON.stringify(rows), u, at);
  });
  bad("a bad timestamp (no Z)", (u, at) =>
    rawResponse(serveBody(u, at).replace("T17:00:00Z", "T17:00:00"), u, at),
  );
  bad("a text value in snowHeight", (u, at) =>
    rawResponse(serveBody(u, at).replace('"snowHeight":57', '"snowHeight":"57"'), u, at),
  );
  bad("an exponent in snowHeight", (u, at) =>
    rawResponse(serveBody(u, at).replace('"snowHeight":57', '"snowHeight":5.7e1'), u, at),
  );
  bad(
    "the whole 7-day sample answered to a 36-hour window: rows outside the window refuse",
    (u, at) => rawResponse(fixtureText(FILE_DEFAULT), u, at),
  );
  bad("a same-host redirect (final_url is another station's URL)", (u, at) =>
    rawResponse(serveBody(u, at), u, at, { finalUrl: roundUrlOf(21, slot) }),
  );
  bad("a redirect to the station list (final_url /stations)", (u, at) =>
    rawResponse(serveBody(u, at), u, at, {
      finalUrl: "https://weather.prod.avalanche.ca/stations",
    }),
  );
  bad("a redirect that only changes the window (final_url differs in toDate)", (u, at) =>
    rawResponse(serveBody(u, at), u, at, { finalUrl: roundUrlOf(20, slot + HOUR) }),
  );
  bad("content-type text/plain (not application/json) is refused", (u, at) =>
    rawResponse(serveBody(u, at), u, at, { contentType: "text/plain" }),
  );
  bad("content-type text/html (an error page) with status 200", (u, at) =>
    rawResponse("<html>error</html>", u, at, { contentType: "text/html" }),
  );
  bad("application/json with HTML in it", (u, at) => rawResponse("<html>error</html>", u, at));
  bad("an empty array", (u, at) => rawResponse("[]", u, at));
  bad("an object instead of the array", (u, at) =>
    rawResponse(`{"measurements":${serveBody(u, at)}}`, u, at),
  );
  bad("a body over 256 KiB", (u, at) =>
    rawResponse(`${serveBody(u, at).slice(0, -1)}${" ".repeat(270_000)}]`, u, at),
  );
  bad("an empty body", (u, at) => rawResponse("", u, at), "empty");
  bad("a body that is not UTF-8", (u, at) => rawResponse(Buffer.from([0x5b, 0xff, 0x5d]), u, at));
  bad(
    "status 404",
    (u, at) => rawResponse('{"message":"not found"}', u, at, { status: 404 }),
    `http`,
  );
  bad("status 429 (rate limited)", (u, at) => rawResponse("{}", u, at, { status: 429 }), `http`);
  it("the same body answered correctly is fine (control for the refusals)", () => {
    const c = freshChecker("avcan-checker-ctl");
    const r = checkerRound(c, SRC, slot, { web: station, lagMs: LAG });
    assert.ok(r.result.ok, JSON.stringify(r.result).slice(0, 300));
  });
});

describe("§20.30 rows after the capture are dropped by the snapshot builder, never read as a value", () => {
  it("a body with rows after its capture: they are counted dropped and are not in the round's rows or times", () => {
    const text = fixtureText(FILE_DEFAULT);
    const parse = avalancheCanadaDepth(text, { stationId: "20", url: null });
    const captured = utc(2026, 12, 4, 19, 0, 7);
    const sn = buildSnapshots([
      {
        name: "avalanche-canada-20.json",
        stamp: captureStampOf(captured),
        captured,
        parse,
      },
    ]).snapshots[0]!;
    const after = parsedRows(FILE_DEFAULT).filter(
      (r) => Date.parse(r["measurementDateTime"] as string) > captured,
    ).length;
    assert.ok(after > 0);
    assert.equal(sn.dropped, after);
    assert.ok([...sn.rows.keys()].every((t) => t <= captured));
    assert.ok([...sn.times].every((t) => t <= captured));
  });
});

describe("§20.30 a gap of missing readings is no value, never zero", () => {
  it("every row of the 13:00Z..17:00Z window with snowHeight null: that anchor stays unpinned (the day waits)", () => {
    const c = freshChecker("avcan-checker-null");
    const r = checkerRound(c, SRC, S11(4), {
      web: (u, at) => {
        const rows = JSON.parse(serveBody(u, at)) as Record<string, unknown>[];
        for (const row of rows) {
          const t = Date.parse(row["measurementDateTime"] as string);
          if (t >= utc(2026, 12, 4, 13) && t <= utc(2026, 12, 4, 17)) row["snowHeight"] = null;
        }
        return rawResponse(JSON.stringify(rows), u, at);
      },
      lagMs: LAG,
    });
    assert.ok(r.result.ok, JSON.stringify(r.result).slice(0, 300));
    assert.equal(c.pins.getAnchor(AV_AUTO_ID, A4), undefined);
    assert.equal(c.pins.getAnchor(AV_AUTO_ID, A3)?.mm, 590);
  });
});
