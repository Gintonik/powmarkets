// docs/oracle.md §20.20 with §20.14.2: the settlement engine `geosphere-tawes-depth@1` (field SCHNEE) on an auto
// geosphere-tawes entry loaded by the real loader.
//  - requests(src, from, to, slotMs): ONE request per round, the §20.20 URL of the slot (TO = slot floored to the
//    hour, FROM = TO - 32 h); deterministic, so all checkers ask for the same URL;
//  - parse: the real body -> one depth snapshot with every row (whole mm), `days` always empty;
//  - any refused body (header, offset, grid, order, duplicate, token, header only, wrong station) fails the whole
//    round with a non-http error (the signer's parser_drift); §20.20 names `format` / `parser_drift`, the engines
//    report every reader throw as `schema` (house rule for all readers);
//  - HTTP 429 (rate limit) is a failed round of kind `http` (NOT parser drift), as any non-200;
//  - rows dated after the capture are dropped (R4), the round still parses.
// Written from the spec only. No network: globalThis.fetch is stubbed.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { isParserDrift, parserFor, type ParseResult } from "../../../src/adapter.ts";
import { loadSources, type SourceEntry } from "../../../src/sources.ts";
import { lockFor, writeDepthSources } from "../../helpers/depth.ts";
import { installOfflineFetch } from "../../helpers/readers.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";
import {
  DAY,
  REAL_11311_TEXT,
  REAL_8989044_TEXT,
  TAWES_AUTO_ID,
  bodyForUrl,
  cmTextToMm,
  fixture,
  rawResponse,
  rowsOf,
  tawesAutoEntry,
  tawesBody,
  tawesDoc,
  tawesUrlAt,
  utc,
} from "../../helpers/tawes.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

const ID_11311 = 571;
const doc = tawesDoc([tawesAutoEntry(), tawesAutoEntry({ id: ID_11311, stationId: "11311" })]);
const paths = writeDepthSources(makeTmpDir("tawes-engine-src"), doc, lockFor(doc));
const ALL = loadSources(paths.sources, paths.lock);
const SRC = (id = TAWES_AUTO_ID): SourceEntry => {
  const e = ALL.get(id);
  assert.ok(e, `entry ${String(id)} loaded`);
  return e;
};
const parser = (id = TAWES_AUTO_ID) => {
  const p = parserFor(SRC(id));
  assert.ok(p, "auto entry has a parser");
  return p;
};
const iso = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const reqs = (slot: number, id = TAWES_AUTO_ID) =>
  parser(id)
    .requests(SRC(id), iso(slot - 14 * DAY), iso(slot), slot)
    .map((r) => r.url);

const RESEARCH = Date.parse("2026-12-04T11:44:19Z");
const parse11311 = (
  text: string,
  o: { status?: number; at?: number; ct?: string } = {},
): ParseResult => {
  const url = tawesUrlAt("11311", RESEARCH);
  return parser(ID_11311).parse(SRC(ID_11311), [
    rawResponse(text, url, o.at ?? RESEARCH, o.status ?? 200, o.ct),
  ]);
};
/** A whole-round failure that is not `http` (the signer's parser_drift). */
function drift(r: ParseResult, label: string): void {
  if (r.ok) assert.fail(`${label}: not refused: ${JSON.stringify(r).slice(0, 200)}`);
  assert.notEqual(r.error, "http", label);
  assert.ok(isParserDrift(r), label);
}

describe("§20.20 engine: the parser block and the round's requests", () => {
  it("parser id starts with geosphere-tawes-depth@1", () => {
    assert.match(parser().id, /^geosphere-tawes-depth@1#[0-9a-f]{12}$/);
  });
  for (const [label, slot] of [
    ["the research slot 2026-12-04 11:44:19Z", RESEARCH],
    ["an hourly slot 2026-12-10 09:00Z", utc(2026, 12, 10, 9)],
    ["a burst slot a + 120 min + 15 min (09:15Z)", utc(2026, 12, 10, 9, 15)],
    ["the recorder-like slot :07 (10:07Z)", utc(2026, 12, 10, 10, 7)],
    ["the Vienna DST day 2027-03-28 09:00Z", utc(2027, 3, 28, 9)],
    ["the end of DST 2027-10-31 07:30Z", utc(2027, 10, 31, 7, 30)],
  ] as const)
    it(`${label}: exactly one request, the §20.20 URL of the slot`, () => {
      assert.deepEqual(reqs(slot), [tawesUrlAt("8989044", slot)]);
    });
  it("station 11311's entry asks for station 11311 (exactly the saved window at the research slot)", () => {
    assert.deepEqual(reqs(RESEARCH, ID_11311), [
      "https://dataset.api.hub.geosphere.at/v1/station/historical/tawes-v1-10min?parameters=SCHNEE&station_ids=11311&start=2026-12-03T03:00&end=2026-12-04T11:00&output_format=csv",
    ]);
  });
  it("requests without a slot are refused (URLs derive from the slot only)", () => {
    assert.throws(() => parser().requests(SRC(), "2026-12-01", "2026-12-04"));
  });
});

describe("§20.20 engine: parse of the real bodies", () => {
  it("11311 at the research capture: ok, days [], one snapshot with all 193 rows in whole mm", () => {
    const r = parse11311(REAL_11311_TEXT);
    assert.ok(r.ok, JSON.stringify(r));
    assert.deepEqual(r.days, []);
    assert.ok(r.depth, "a depth round");
    const real = rowsOf(REAL_11311_TEXT);
    assert.deepEqual(
      r.depth.rows,
      real.map(([t, , v]) => [t, cmTextToMm(v)]),
    );
    assert.equal(r.depth.capture_ms, RESEARCH);
    assert.equal(r.depth.dropped, 0);
  });
  it("8989044 body through its own entry: 313 rows, 210 and 200 mm", () => {
    const url = tawesUrlAt("8989044", RESEARCH);
    const r = parser().parse(SRC(), [rawResponse(REAL_8989044_TEXT, url, RESEARCH)]);
    assert.ok(r.ok && r.depth, JSON.stringify(r).slice(0, 300));
    assert.equal(r.depth.rows.length, 313);
    assert.deepEqual([...new Set(r.depth.rows.map(([, mm]) => mm))].sort(), [200, 210]);
  });
  it("empty values (derived body) are left out of the rows, never 0; the round is ok", () => {
    const r = parse11311(fixture("derived-11311-empty-values.csv"));
    assert.ok(r.ok && r.depth, JSON.stringify(r).slice(0, 300));
    assert.equal(r.depth.rows.length, 189);
    for (const t of [
      utc(2026, 12, 4, 6, 50),
      utc(2026, 12, 4, 7),
      utc(2026, 12, 4, 7, 10),
      utc(2026, 12, 4, 7, 20),
    ])
      assert.ok(!r.depth.rows.some(([at]) => at === t), new Date(t).toISOString());
  });
  it("rows after the capture are dropped (R4): captured 10:49:59Z, the 10:50 and 11:00 rows are not in the snapshot", () => {
    const r = parse11311(REAL_11311_TEXT, { at: utc(2026, 12, 4, 10, 49, 59) });
    assert.ok(r.ok && r.depth, JSON.stringify(r).slice(0, 300));
    assert.equal(r.depth.rows.at(-1)![0], utc(2026, 12, 4, 10, 40));
    assert.equal(r.depth.dropped, 2);
  });
});

describe("§20.20 engine: refused bodies fail the whole round (not http)", () => {
  for (const f of [
    "derived-11311-header-only.csv",
    "derived-11311-wrong-station.csv",
    "derived-11311-offset-0100.csv",
    "derived-11311-exponent.csv",
    "derived-11311-text-value.csv",
    "derived-11311-duplicate.csv",
    "derived-11311-unordered.csv",
    "derived-11311-off-grid.csv",
  ])
    it(f, () => {
      drift(parse11311(fixture(f)), f);
    });
  it("the 8989044 body on the 11311 entry (another station)", () => {
    drift(parse11311(REAL_8989044_TEXT), "8989044 on 11311");
  });
  it("seconds in one time", () => {
    drift(
      parse11311(REAL_11311_TEXT.replace("2026-12-04T07:00+00:00", "2026-12-04T07:00:00+00:00")),
      "seconds",
    );
  });
});

describe("§20.20 engine: HTTP 429 is a failed round of kind http, never parser drift", () => {
  for (const [status, body] of [
    [429, '{"message":"Too Many Requests"}'],
    [429, ""],
    [503, "<html>503</html>"],
    [404, '{"detail":"Not Found"}'],
  ] as const)
    it(`HTTP ${String(status)} -> {ok: false, error: "http"}`, () => {
      const r = parse11311(body, { status });
      assert.ok(!r.ok && r.error === "http", JSON.stringify(r).slice(0, 200));
      assert.equal(isParserDrift(r), false);
    });
  it("HTTP 429 with a perfectly good body is still a failed round (http)", () => {
    const r = parse11311(REAL_11311_TEXT, { status: 429 });
    assert.ok(!r.ok && r.error === "http", JSON.stringify(r).slice(0, 200));
  });
});

describe("§20.20 engine: content type", () => {
  it("the API's real `text/csv; charset=utf-8` is accepted", () => {
    assert.ok(parse11311(REAL_11311_TEXT, { ct: "text/csv; charset=utf-8" }).ok);
  });
  it("an HTML body with 200 is refused (not http)", () => {
    drift(parse11311("<html><body>maintenance</body></html>", { ct: "text/html" }), "html");
  });
});

describe("§20.20 engine: a body built for a window holds the real rows (control for the checker tests)", () => {
  it("bodyForUrl of the research slot is byte-identical to the saved 11311 body", () => {
    assert.equal(bodyForUrl(tawesUrlAt("11311", RESEARCH)), REAL_11311_TEXT);
    assert.equal(tawesBody("11311", []), "time,station,SCHNEE\n");
  });
});
