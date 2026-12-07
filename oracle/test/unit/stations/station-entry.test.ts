// docs/oracle.md §21.4 `stationEntry(format, bookmark)` (the display-only SourceEntry the engine needs), O43 (hosts
// from formats only), §21.8 evidence hash (`setup.txt`, format/bookmark sha256 of the exact file bytes, for
// promotion) and §21.1 "Per format: the recorded fixture parses to its expected values". Written from the spec only.
//
// ASSUMED INTERFACE:
//   stationEntry(format, bookmark) -> SourceEntry  (named in §21.4)
//   setupText({ format: "<name>@<rev>", format_sha256, bookmark_sha256 }) -> string   (assumed name, stations.ts)
//   stationParserFor(entry) -> Parser: the display path's parser for a station entry (depth engines included).
//   The per-format fixture folder layout `oracle/test/fixtures/formats/<name>/` is not fixed by §21.1; assumed:
//     bookmark.json  a bookmark of that format
//     expected.json  { "body": "<file in the folder>", "content_type": "...", "fetched_at": "...Z",
//                      "result": <the ParseResult the format's parser must return> }
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { parserFor } from "../../../src/adapter.ts";
import {
  checkBookmark,
  loadFormats,
  setupText,
  stationEntry,
  stationParserFor,
} from "../../../src/stations.ts";
import { ORACLE_ROOT } from "../../helpers/paths.ts";
import { MS_FIXTURES, installOfflineFetch, rawResponse } from "../../helpers/readers.ts";
import {
  REGION_NAMES,
  SNOTEL_DATA_URL,
  bookmarkText,
  bytesOf,
  formatYaml,
  sha256,
  nimeFormat,
  snotelBookmark,
  snotelFormat,
  writeFormats,
} from "../../helpers/stations.ts";

installOfflineFetch();

const FORMATS = loadFormats(writeFormats()) as unknown as Map<string, Record<string, unknown>>;
const SNOTEL = FORMATS.get("snotel@1")!;

describe("stationEntry (§21.4)", () => {
  const b = snotelBookmark();
  const e = stationEntry(SNOTEL as never, b as never) as unknown as Record<string, unknown>;

  it("endpoint is the format's data_url expanded with the station id", () => {
    assert.equal(e.endpoint, SNOTEL_DATA_URL.replace("{id}", "766:UT:SNTL"));
  });
  it("O43: allowed_hosts are exactly the format's hosts", () => {
    assert.deepEqual(e.allowed_hosts, ["wcc.sc.egov.usda.gov"]);
  });
  it("units, markers and max_daily_mm (= max_mm) come from the format", () => {
    assert.equal(e.units, "in");
    assert.deepEqual(e.markers, { zero: [], trace: [], missing: [""], not_final: [] });
    assert.equal(e.max_daily_mm, 8000);
  });
  it("the station block carries the bookmark's station", () => {
    const st = e.station as Record<string, unknown>;
    assert.equal(st.station_id, "766:UT:SNTL");
    assert.equal(st.lat, 40.56908);
    assert.equal(st.lon, -111.65848);
    assert.equal(st.elevation_m, 2804);
  });
  it("O43: a bookmark's data_url, page_url or extra fields never change the endpoint or the hosts", () => {
    const tampered = {
      ...b,
      data_url: "https://evil.example.com/x",
      page_url: "https://evil.example.com/p",
      hosts: ["evil.example.com"],
    };
    const t = stationEntry(SNOTEL as never, tampered as never) as unknown as Record<
      string,
      unknown
    >;
    assert.equal(t.endpoint, e.endpoint);
    assert.deepEqual(t.allowed_hosts, e.allowed_hosts);
  });
  it("a network code format: its parser reads the real ZER recording and refuses another station's file", () => {
    const formats = loadFormats(writeFormats([nimeFormat()])) as unknown as Map<
      string,
      Record<string, unknown>
    >;
    const nb = {
      ...snotelBookmark(),
      format: "meteoswiss-nime@1",
      station_id: "ZER",
      network: "MeteoSwiss",
      data_url: "https://data.geo.admin.ch/ch.meteoschweiz.ogd-nime/zer/ogd-nime_zer_d_recent.csv",
      page_url: null,
      data_tz: null,
      anchor_tz: "Europe/Zurich",
    };
    const ne = stationEntry(
      formats.get("meteoswiss-nime@1") as never,
      nb as never,
    ) as unknown as Record<string, unknown>;
    assert.equal(
      ne.endpoint,
      "https://data.geo.admin.ch/ch.meteoschweiz.ogd-nime/zer/ogd-nime_zer_d_recent.csv",
    );
    const p = parserFor(ne as never);
    assert.ok(p, "no parser for a station entry");
    const body = readFileSync(join(MS_FIXTURES, "ogd-nime_zer_d_recent.csv"), "latin1");
    const good = p.parse(ne as never, [rawResponse(body)]);
    assert.ok(good.ok, JSON.stringify(good));
    const other = p.parse(ne as never, [rawResponse(body.replace(/^ZER;/gm, "DAV;"))]);
    assert.ok(!other.ok, "another station's file was read");
  });
  it("{id_lower} expands to the lower-case id", () => {
    const formats = loadFormats(writeFormats([nimeFormat()])) as unknown as Map<
      string,
      Record<string, unknown>
    >;
    const ne = stationEntry(
      formats.get("meteoswiss-nime@1") as never,
      { ...snotelBookmark(), station_id: "DAV" } as never,
    ) as unknown as Record<string, unknown>;
    assert.equal(
      ne.endpoint,
      "https://data.geo.admin.ch/ch.meteoschweiz.ogd-nime/dav/ogd-nime_dav_d_recent.csv",
    );
  });
  it("is deterministic and depends only on (format, bookmark)", () => {
    const again = stationEntry(SNOTEL as never, snotelBookmark() as never);
    assert.deepEqual(again, e);
  });
});

describe("§21.8 evidence hash (promotion)", () => {
  const formatText = formatYaml(snotelFormat());
  const bmText = bookmarkText(snotelBookmark());

  it("setup.txt is exactly POWSTATION/1 with format, format_sha256 and bookmark_sha256", () => {
    const t = setupText({
      format: "snotel@1",
      format_sha256: sha256(formatText),
      bookmark_sha256: sha256(bmText),
    });
    assert.equal(
      t,
      `POWSTATION/1\nformat=snotel@1\nformat_sha256=${sha256(formatText)}\nbookmark_sha256=${sha256(bmText)}\n`,
    );
  });
  it("checkBookmark's sha256 is the sha256 of the exact file bytes (whitespace counts)", () => {
    const c = {
      file: "900001.json",
      formats: FORMATS,
      sourceIds: new Set<number>(),
      retired: new Set<number>(),
      regions: REGION_NAMES,
      accepted: [],
      settleHashes: new Map(),
    };
    const a = checkBookmark(bytesOf(bmText), c as never) as unknown as {
      ok: boolean;
      sha256: string;
    };
    const compact = JSON.stringify(snotelBookmark());
    const b = checkBookmark(bytesOf(compact), c as never) as unknown as {
      ok: boolean;
      sha256: string;
    };
    assert.ok(a.ok && b.ok);
    assert.equal(a.sha256, sha256(bmText));
    assert.equal(b.sha256, sha256(compact));
    assert.notEqual(a.sha256, b.sha256);
  });
  it("any change to the format or the bookmark changes setup.txt (and so its hash)", () => {
    const base = setupText({
      format: "snotel@1",
      format_sha256: sha256(formatText),
      bookmark_sha256: sha256(bmText),
    });
    const f2 = setupText({
      format: "snotel@2",
      format_sha256: sha256(formatText),
      bookmark_sha256: sha256(bmText),
    });
    const b2 = setupText({
      format: "snotel@1",
      format_sha256: sha256(formatText),
      bookmark_sha256: sha256(bmText + " "),
    });
    assert.notEqual(sha256(base), sha256(f2));
    assert.notEqual(sha256(base), sha256(b2));
  });
});

describe("§21.1 per format: the recorded fixture parses to its expected values", () => {
  const formatsDir = join(ORACLE_ROOT, "station-formats");
  const fixturesDir = join(ORACLE_ROOT, "test/fixtures/formats");
  it("oracle/station-formats/ exists and every format in it loads", () => {
    assert.ok(existsSync(formatsDir), `${formatsDir} is missing`);
    const m = loadFormats(formatsDir) as unknown as Map<string, unknown>;
    const files = readdirSync(formatsDir).filter((f) => f.endsWith(".yaml"));
    assert.equal(m.size, files.length);
  });
  const names = existsSync(formatsDir)
    ? readdirSync(formatsDir)
        .filter((f) => f.endsWith(".yaml"))
        .map((f) => f.slice(0, -5))
    : [];
  for (const name of names)
    it(`${name}: fixture body parses to expected.json through stationEntry + stationParserFor`, () => {
      const dir = join(fixturesDir, name);
      assert.ok(existsSync(join(dir, "expected.json")), `${dir}/expected.json is missing`);
      const formats = loadFormats(formatsDir) as unknown as Map<string, Record<string, unknown>>;
      const fmt = [...formats.values()].find((f) => f.name === name)!;
      const bm = JSON.parse(readFileSync(join(dir, "bookmark.json"), "utf8")) as Record<
        string,
        unknown
      >;
      const exp = JSON.parse(readFileSync(join(dir, "expected.json"), "utf8")) as {
        body: string;
        content_type: string;
        fetched_at: string;
        url?: string;
        result: unknown;
      };
      const e = stationEntry(fmt as never, bm as never) as unknown as { endpoint: string };
      // the display path's parser (audit M2: the settlement registry's parserFor never builds a depth engine)
      const p = stationParserFor(e as never);
      const body = new Uint8Array(readFileSync(join(dir, exp.body)));
      const r = p.parse(e as never, [
        {
          url: exp.url ?? e.endpoint,
          final_url: exp.url ?? e.endpoint,
          status: 200,
          headers: { "content-type": exp.content_type },
          body,
          body_sha256: sha256(body),
          fetched_at_ms: Date.parse(exp.fetched_at),
        },
      ]);
      assert.deepEqual(r, exp.result);
    });
});
