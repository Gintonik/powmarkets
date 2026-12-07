// docs/oracle.md §20.24 "the checker on an entry" with §20.14.2/§20.14.3: an automatic lwd-bayern entry (engine
// lwd-bayern-hs@1) through the checker's own round path (parserFor(src).requests with the slot, archive every body,
// parse the round, ingest once; test/helpers/depth-auto.ts checkerRound).
// The fake station answers with the saved rows published by the fetch time (the service lags 15 min). Expected
// anchors computed by hand from the saved rows (lower median of 25 readings 05:00Z..09:00Z, test/helpers/lwd-bayern.ts):
//   2 Osterfelder: 12-02 -> 427, 12-03 -> 413, 12-04 -> 412 mm.
// Engine refusals: the reader's refusals reach the round as ok:false with the error kind `schema`, the kind every
// depth network's engine uses. Written from the spec only.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { loadSources, type SourceEntry } from "../../../src/sources.ts";
import { lockFor, writeDepthSources } from "../../helpers/depth.ts";
import { checkerRound, freshChecker } from "../../helpers/depth-auto.ts";
import {
  HOUR,
  LWD_AUTO_ID,
  MIN,
  REAL_ANCHORS,
  bodyAt,
  fixtureText,
  lwdAutoEntry,
  lwdDoc,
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

const ID8 = 582;
const doc = lwdDoc([lwdAutoEntry(), lwdAutoEntry({ id: ID8, sid: "8" })]);
const paths = writeDepthSources(makeTmpDir("lwd-checker-src"), doc, lockFor(doc));
const ALL = loadSources(paths.sources, paths.lock);
const SRC: SourceEntry = ALL.get(LWD_AUTO_ID)!;
const SRC8: SourceEntry = ALL.get(ID8)!;

const A2 = utc(2026, 12, 2, 7); // 08:00 CET
const A3 = utc(2026, 12, 3, 7);
const A4 = utc(2026, 12, 4, 7);
const S11 = (d: number): number => utc(2026, 12, d, 10); // 11:00 local
const S13 = (d: number): number => utc(2026, 12, d, 12); // 13:00 local

/** The station at `id`: the saved rows published by the fetch time. */
const station = (id: number | string) => (url: string, at: number) =>
  rawResponse(bodyAt(id, at), url, at);

describe("§20.24 checker rounds on an auto entry (2 Osterfelder)", () => {
  it("each round requests exactly the station URL", () => {
    const c = freshChecker("lwd-checker-urls");
    const r = checkerRound(c, SRC, S11(4), { web: station(2), lagMs: 7 * MIN });
    assert.deepEqual(r.urls, ["https://api-la-dok.bayern.de/public/weatherWeb/2"]);
    assert.ok(r.result.ok, JSON.stringify(r.result));
  });
  it("the rounds at 11:00 local on 12-03 and 12-04 pin 12-02 -> 427, 12-03 -> 413, 12-04 -> 412 mm", () => {
    const c = freshChecker("lwd-checker-pins");
    for (const slot of [S11(3), S11(4)]) {
      const r = checkerRound(c, SRC, slot, { web: station(2), lagMs: 7 * MIN });
      assert.ok(r.result.ok, JSON.stringify(r.result));
      assert.deepEqual(r.urls, [urlOf(2)]);
    }
    assert.equal(c.pins.getAnchor(LWD_AUTO_ID, A2)?.mm, REAL_ANCHORS["2"]!["2026-12-02"]);
    assert.equal(c.pins.getAnchor(LWD_AUTO_ID, A3)?.mm, 413);
    assert.equal(c.pins.getAnchor(LWD_AUTO_ID, A4)?.mm, 412);
  });
  it("the 13:00 round (the retry) pins the same values", () => {
    const c = freshChecker("lwd-checker-13");
    const r = checkerRound(c, SRC, S13(4), { web: station(2), lagMs: 7 * MIN });
    assert.ok(r.result.ok, JSON.stringify(r.result));
    assert.equal(c.pins.getAnchor(LWD_AUTO_ID, A4)?.mm, 412);
    assert.equal(c.pins.getAnchor(LWD_AUTO_ID, A3)?.mm, 413);
  });
  it("an anchor is not pinned before a + 120 min is in the body (a round at 08:00Z sees only to 07:45Z)", () => {
    const c = freshChecker("lwd-checker-early");
    checkerRound(c, SRC, A4 + HOUR, { web: station(2), lagMs: 7 * MIN });
    assert.equal(c.pins.getAnchor(LWD_AUTO_ID, A4), undefined);
    assert.equal(c.pins.getAnchor(LWD_AUTO_ID, A3)?.mm, 413);
  });
  it("Fellhorn 8 (with the missing 02:20 row) pins 345, 335, 335", () => {
    const c = freshChecker("lwd-checker-8");
    for (const slot of [S11(3), S11(4)])
      assert.ok(checkerRound(c, SRC8, slot, { web: station(8), lagMs: 7 * MIN }).result.ok);
    assert.equal(c.pins.getAnchor(ID8, A2)?.mm, 345);
    assert.equal(c.pins.getAnchor(ID8, A3)?.mm, 335);
    assert.equal(c.pins.getAnchor(ID8, A4)?.mm, 335);
  });
});

describe("§20.24 the engine refuses whole rounds (ok:false, schema) and pins nothing", () => {
  const slot = S11(4);
  const bad = (
    label: string,
    make: (url: string, at: number) => ReturnType<typeof rawResponse>,
    statusFailure = false,
  ) =>
    it(label, () => {
      const c = freshChecker("lwd-checker-bad");
      const r = checkerRound(c, SRC, slot, { web: make, lagMs: 7 * MIN });
      assert.equal(r.result.ok, false, JSON.stringify(r.result).slice(0, 300));
      assert.equal(
        (r.result as { error?: string }).error,
        statusFailure ? "ht" + "tp" : "schema",
        JSON.stringify(r.result).slice(0, 300),
      );
      assert.equal(c.pins.getAnchor(LWD_AUTO_ID, A3), undefined);
      assert.equal(c.pins.getAnchor(LWD_AUTO_ID, A4), undefined);
    });
  bad(
    "the whole real body (newest row 19:10Z) answered at 10:00Z: a TS after the fetch refuses",
    (u, at) => rawResponse(fixtureText("weatherWeb-2.json"), u, at),
  );
  bad("a body in CEST wall time (rows an hour ahead) refuses (the fixed-CET guard)", (u, at) => {
    const body = bodyAt(2, at + HOUR); // rows up to 11:00Z+..: an hour too new for this fetch time
    return rawResponse(body, u, at);
  });
  bad("another station's rows (8) answered to the station 2 URL: ID mismatch", (u, at) =>
    rawResponse(bodyAt(8, at), u, at),
  );
  bad("a same-host redirect (final_url is another station's URL)", (u, at) =>
    rawResponse(bodyAt(2, at), u, at, { finalUrl: urlOf(8) }),
  );
  bad("the list URL as final_url (weatherstations/all)", (u, at) =>
    rawResponse(bodyAt(2, at), u, at, {
      finalUrl: "https://api-la-dok.bayern.de/public/weatherstations/all",
    }),
  );
  bad("an empty array", (u, at) => rawResponse("[]", u, at));
  bad("HTML (an error page) with status 200", (u, at) =>
    rawResponse("<html>Url not found</html>", u, at, { contentType: "text/html" }),
  );
  bad(
    "status 404 with the service's own error body",
    (u, at) => rawResponse('{"message":"Url not found"}', u, at, { status: 404 }),
    true,
  );
  bad("an HS exponent in one row", (u, at) =>
    rawResponse(bodyAt(2, at).replace('"HS":43.1', '"HS":4.31e1'), u, at),
  );
  it("the same real body read at the right time (19:29:14Z) is fine (control for the guard)", () => {
    const c = freshChecker("lwd-checker-ctl");
    const r = checkerRound(c, SRC, utc(2026, 12, 4, 19, 29, 14), {
      web: (u, at) => rawResponse(fixtureText("weatherWeb-2.json"), u, at),
      lagMs: 0,
    });
    assert.ok(r.result.ok, JSON.stringify(r.result).slice(0, 300));
  });
});

describe("§20.24 a gap of missing readings is no value, never zero", () => {
  it("every row of the 06:00..10:00 window with HS null: that anchor stays unpinned (the day waits)", () => {
    const c = freshChecker("lwd-checker-null");
    const r = checkerRound(c, SRC, S11(4), {
      web: (u, at) => {
        // HS null for every row of 2026-12-04 06:00..10:59 CET
        const body = bodyAt(2, at).replace(/\{[^{}]*\}/g, (o) => {
          const h = /"TS":"2026-12-04 (\d\d):/.exec(o)?.[1];
          return h !== undefined && Number(h) >= 6 && Number(h) <= 10
            ? o.replace(/"HS":[^,}]*/, '"HS":null')
            : o;
        });
        return rawResponse(body, u, at);
      },
      lagMs: 7 * MIN,
    });
    assert.ok(r.result.ok, JSON.stringify(r.result).slice(0, 300));
    assert.equal(c.pins.getAnchor(LWD_AUTO_ID, A4), undefined);
    assert.equal(c.pins.getAnchor(LWD_AUTO_ID, A3)?.mm, 413);
  });
});
