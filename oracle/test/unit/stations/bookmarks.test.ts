// docs/oracle.md §21.2 bookmarks, §21.4 validation and refusal reasons, D57 caps, D58 links, O43, O44, §21.8 item 3
// (`settle` status), §21.12 "Schema" list: oracle/src/stations.ts `checkBookmark(bytes, ctx)`. Written from the
// spec only.
//
// ASSUMED INTERFACE:
//   checkBookmark(bytes: Uint8Array, ctx) -> { ok: true; bookmark; sha256 } | { ok: false; reason; detail }
//   ctx = { file, formats (loadFormats), sourceIds, retired, regions (names), accepted (bookmarks already
//           accepted in this set, file-name order), settleHashes (enabled source id -> bookmark_sha256) }
//   `reason` is one of the §21.4 sync-stations reasons. Where §21.4 lets two reasons fit one case (a data_url on
//   another host is both `url` rule 7 and `data_url`), the test accepts either.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { checkBookmark, loadFormats } from "../../../src/stations.ts";
import {
  REGION_NAMES,
  SNOTEL_DATA_URL,
  SNOTEL_PAGE_URL,
  bookmarkText,
  bytesOf,
  haversineKm,
  jmaBookmark,
  jmaFormat,
  manyBookmarks,
  nimeFormat,
  slfFormat,
  snotelFormat,
  round2,
  sha256,
  slfBookmark,
  snotelBookmark,
  writeFormats,
  type Ctx,
  type Obj,
} from "../../helpers/stations.ts";

const FORMATS = loadFormats(writeFormats([snotelFormat(), slfFormat(), nimeFormat(), jmaFormat()]));

function ctx(over: Partial<Ctx> = {}): Ctx {
  return {
    file: "900001.json",
    formats: FORMATS,
    sourceIds: new Set([100, 101, 117, 200, 201, 412]),
    retired: new Set<number>(),
    regions: REGION_NAMES,
    accepted: [],
    settleHashes: new Map(),
    ...over,
  };
}
type Verdict =
  { ok: true; bookmark: Obj; sha256: string } | { ok: false; reason: string; detail: string };
const check = (text: string | Uint8Array, c: Partial<Ctx> = {}): Verdict => {
  const bytes = typeof text === "string" ? bytesOf(text) : text;
  const cx = ctx(c);
  return checkBookmark(bytes, cx as never) as unknown as Verdict;
};

function ok(text: string, c: Partial<Ctx> = {}): Obj {
  const v = check(text, c);
  assert.ok(v.ok, `refused: ${v.ok ? "" : `${v.reason}: ${v.detail}`}`);
  assert.equal(v.sha256, sha256(text));
  return v.bookmark;
}
function refused(text: string | Uint8Array, reasons: string[], c: Partial<Ctx> = {}): void {
  const v = check(text, c);
  assert.ok(!v.ok, `accepted, expected ${reasons.join("|")}`);
  assert.ok(
    reasons.includes(v.reason),
    `reason ${v.reason} (${v.detail}), expected ${reasons.join("|")}`,
  );
  assert.equal(typeof v.detail, "string");
}
const bm = (over: Obj = {}) => bookmarkText(snotelBookmark(over));
const withoutKey = (k: string) => {
  const o = Object.fromEntries(Object.entries(snotelBookmark()).filter(([key]) => key !== k));
  return bookmarkText(o);
};

describe("checkBookmark: valid bookmarks", () => {
  it("the SNOTEL example is accepted with the sha256 of its exact bytes", () => {
    const b = ok(bm());
    assert.equal(b.bookmark_id, 900001);
    assert.equal(b.station_id, "766:UT:SNTL");
  });
  it("the SLF IMIS example (offset payload, data_tz null, page_url null) is accepted", () => {
    ok(bookmarkText(slfBookmark()), { file: "900101.json" });
  });
  it("a network name matched case-insensitively", () => {
    ok(bm({ network: "nrcs snotel" }));
  });
  it("§21.12a item 12: a JMA AMeDAS bookmark (data_url keeps {block3h}) is accepted", () => {
    ok(bookmarkText(jmaBookmark()), { file: "900301.json" });
  });
  it("§21.12a item 12: a JMA data_url with one block already expanded is not the template expansion", () => {
    refused(
      bookmarkText(
        jmaBookmark({
          data_url: "https://www.jma.go.jp/bosai/amedas/data/point/12471/20261201_21.json",
        }),
      ),
      ["data_url"],
      { file: "900301.json" },
    );
  });
  it("from_pick null and a page_url null are accepted", () => {
    ok(bm({ from_pick: null, page_url: null }));
  });
  it("D58: a page_url that is another official page on page_hosts is accepted", () => {
    ok(
      bm({
        page_url:
          "https://www.nrcs.usda.gov/resources/data-and-reports/snow-and-climate-monitoring",
      }),
    );
  });
  it("boundaries: id 900000 and 999999, elevation -500 and 9000, lat/lon extremes with 6 decimals", () => {
    ok(bm({ bookmark_id: 900000 }), { file: "900000.json" });
    ok(bm({ bookmark_id: 999999 }), { file: "999999.json" });
    ok(bm({ elevation_m: -500 }));
    ok(bm({ elevation_m: 9000 }));
    ok(bm({ lat: 40.569081, lon: -111.658481 }));
  });
  it("distance within 0.05 km of the recomputed haversine is accepted", () => {
    const b = snotelBookmark();
    const d = haversineKm(
      b.lat as number,
      b.lon as number,
      b.resort_lat as number,
      b.resort_lon as number,
    );
    ok(bm({ distance_km: round2(d + 0.04) }));
    ok(bm({ distance_km: round2(d - 0.04) }));
  });
});

describe("checkBookmark refusals: name (file)", () => {
  for (const file of [
    "900001.json.bak",
    "800001.json",
    "9000010.json",
    "90000.json",
    "abc.json",
    "900001.JSON",
    ".900001.json",
  ])
    it(`file name ${file}`, () => {
      refused(bm(), ["name", "id"], { file });
    });
  it("more than 4 KiB", () => {
    const text = bm({ name: "Snowbird SNOTEL" }).replace("{\n", `{\n${" ".repeat(4097)}\n`);
    assert.ok(Buffer.byteLength(text) > 4096);
    refused(text, ["name"]);
  });
});

describe("checkBookmark refusals: json", () => {
  it("not JSON", () => {
    refused('{"v":1,', ["json"]);
  });
  it("a UTF-8 BOM", () => {
    refused("﻿" + bm(), ["json", "schema"]);
  });
  it("CRLF line ends", () => {
    refused(bm().replace(/\n/g, "\r\n"), ["json", "schema"]);
  });
  it("invalid UTF-8", () => {
    const b = bytesOf(bm());
    const bad = new Uint8Array([...b.slice(0, 20), 0xc3, 0x28, ...b.slice(20)]);
    refused(bad, ["json", "schema"]);
  });
  it("an array instead of an object", () => {
    refused(`[${bm()}]`, ["json", "schema"]);
  });
});

describe("checkBookmark refusals: schema (§21.12 every key missing, extra, wrong type, out of range)", () => {
  const KEYS = Object.keys(snotelBookmark());
  for (const k of KEYS)
    it(`missing ${k}`, () => {
      refused(withoutKey(k), ["schema"]);
    });
  for (const k of [
    "hosts",
    "engine",
    "extract",
    "report",
    "units",
    "schedule",
    "allowed_hosts",
    "endpoint",
    "comment",
  ])
    it(`extra key ${k} (O43: a bookmark cannot carry a host, engine, rule, unit or cadence)`, () => {
      refused(bm({ [k]: k === "hosts" ? ["evil.example.com"] : "x" }), ["schema"]);
    });
  it("a duplicate key", () => {
    const text = bm().replace(
      '"name": "Snowbird SNOTEL",',
      '"name": "Snowbird SNOTEL",\n  "name": "Other",',
    );
    refused(text, ["schema", "json"]);
  });
  const wrong: [string, Obj][] = [
    ["v 2", { v: 2 }],
    ["v as text", { v: "1" }],
    ["bookmark_id as text", { bookmark_id: "900001" }],
    ["bookmark_id fractional", { bookmark_id: 900001.5 }],
    ["format not a string", { format: 1 }],
    ["name of 65 characters", { name: "N".repeat(65) }],
    ["name with <", { name: "Snowbird <script>" }],
    ["name with a quote", { name: 'Snowbird "SNOTEL"' }],
    ["name with a backtick", { name: "Snowbird `x`" }],
    ["name with a backslash", { name: "Snowbird \\ x" }],
    ["name with a control character", { name: "Snowbird\u0007" }],
    ["name with a zero-width joiner (Cf)", { name: "Snow‍bird" }],
    ["name with a line separator (Zl)", { name: "Snow bird" }],
    ["name with a private-use character (Co)", { name: "Snowbird" }],
    ["name not NFC", { name: "Snowbird Café" }],
    ["name not trimmed", { name: " Snowbird" }],
    ["empty name", { name: "" }],
    ["resort of 65 characters", { resort: "R".repeat(65) }],
    ["resort with >", { resort: "Snowbird >" }],
    ["lat 90.000001", { lat: 90.000001 }],
    ["lat -91", { lat: -91 }],
    ["lon 180.5", { lon: 180.5 }],
    ["lat as text", { lat: "40.56908" }],
    ["lat with 7 decimals", { lat: 40.5690812 }],
    ["resort_lat out of range", { resort_lat: 91 }],
    ["elevation_m 9001", { elevation_m: 9001 }],
    ["elevation_m -501", { elevation_m: -501 }],
    ["elevation_m fractional", { elevation_m: 2804.5 }],
    ["distance_km as text", { distance_km: "1.34" }],
    [
      "metadata.method pick",
      {
        metadata: {
          method: "pick",
          url: SNOTEL_PAGE_URL.replace("{id}", "766:UT:SNTL"),
          checked_at: "2026-12-01T10:00:00Z",
        },
      },
    ],
    [
      "metadata extra key",
      {
        metadata: {
          method: "manual",
          url: SNOTEL_PAGE_URL.replace("{id}", "766:UT:SNTL"),
          checked_at: "2026-12-01T10:00:00Z",
          by: "x",
        },
      },
    ],
    [
      "metadata.checked_at without seconds",
      {
        metadata: {
          method: "manual",
          url: SNOTEL_PAGE_URL.replace("{id}", "766:UT:SNTL"),
          checked_at: "2026-12-01T10:00Z",
        },
      },
    ],
    ["metadata null", { metadata: null }],
    ["status other", { status: "verified" }],
    [
      "from_pick n 4",
      {
        from_pick: {
          storm_id: "ROCKIES-20261203-snowbird",
          run_time_utc: "2026-12-01T04:00:00Z",
          n: 4,
        },
      },
    ],
    [
      "from_pick n 0",
      {
        from_pick: {
          storm_id: "ROCKIES-20261203-snowbird",
          run_time_utc: "2026-12-01T04:00:00Z",
          n: 0,
        },
      },
    ],
    [
      "from_pick extra key",
      {
        from_pick: {
          storm_id: "ROCKIES-20261203-snowbird",
          run_time_utc: "2026-12-01T04:00:00Z",
          n: 1,
          url: "https://x.gov/",
        },
      },
    ],
    ["created_at with milliseconds", { created_at: "2026-12-01T10:05:00.000Z" }],
    ["created_at with an offset", { created_at: "2026-12-01T10:05:00+00:00" }],
    ["created_at not a date", { created_at: "2026-13-01T10:05:00Z" }],
    ["name null", { name: null }],
    ["station_id null", { station_id: null }],
  ];
  for (const [what, over] of wrong)
    it(what, () => {
      refused(bm(over), ["schema"]);
    });
  it("a number with an exponent", () => {
    refused(bm().replace('"elevation_m": 2804', '"elevation_m": 2.804e3'), ["schema"]);
  });
  it("-0", () => {
    refused(bm().replace('"elevation_m": 2804', '"elevation_m": -0'), ["schema"]);
  });
});

describe("checkBookmark refusals: id", () => {
  it("bookmark_id differs from the file name", () => {
    refused(bm(), ["id"], { file: "900002.json" });
  });
  it("a retired id (never reused)", () => {
    refused(bm(), ["id"], { retired: new Set([900001]) });
  });
  it("a sources.yaml id", () => {
    refused(bm({ bookmark_id: 900412 }), ["id"], {
      file: "900412.json",
      sourceIds: new Set([900412]),
    });
  });
  it("an id already accepted in this set (duplicate id)", () => {
    const first = ok(bm());
    refused(
      bm({ station_id: "1308:UT:SNTL", data_url: SNOTEL_DATA_URL.replace("{id}", "1308:UT:SNTL") }),
      ["id"],
      {
        accepted: [first],
      },
    );
  });
  it("id 899999 is below the bookmark range", () => {
    refused(bm({ bookmark_id: 899999 }), ["name", "id", "schema"], { file: "899999.json" });
  });
});

describe("checkBookmark refusals: format, network, station_id", () => {
  it("an unknown format", () => {
    refused(bm({ format: "mesowest@1" }), ["format"]);
  });
  it("a known format with the wrong rev", () => {
    refused(bm({ format: "snotel@2" }), ["format"]);
  });
  it("a network not in the format's list", () => {
    refused(bm({ network: "SLF IMIS" }), ["network"]);
  });
  it("a station id that does not match the format's pattern", () => {
    for (const id of ["766:UT:SNOW", "766", "766:ut:SNTL", "766:UT:SNTL/../x", "123456:UT:SNTL"])
      refused(bm({ station_id: id, data_url: SNOTEL_DATA_URL.replace("{id}", id) }), [
        "station_id",
      ]);
  });
});

describe("checkBookmark refusals: URLs (O44, D58)", () => {
  it("§21.12: data_url one character off the expansion", () => {
    const exact = SNOTEL_DATA_URL.replace("{id}", "766:UT:SNTL");
    refused(bm({ data_url: exact.replace("SNWD::value", "SNWD::valuf") }), ["data_url"]);
    refused(bm({ data_url: exact + "&" }), ["data_url"]);
    refused(bm({ data_url: exact.slice(0, -1) }), ["data_url"]);
  });
  it("data_url for another station id", () => {
    refused(bm({ data_url: SNOTEL_DATA_URL.replace("{id}", "1308:UT:SNTL") }), ["data_url"]);
  });
  it("data_url on a host outside the format's hosts", () => {
    refused(bm({ data_url: "https://evil.example.com/awdbRestApi?stationTriplets=766:UT:SNTL" }), [
      "url",
      "host",
      "data_url",
    ]);
  });
  it("data_url with user:pass@ (rule 3)", () => {
    refused(
      bm({
        data_url: SNOTEL_DATA_URL.replace("{id}", "766:UT:SNTL").replace(
          "https://",
          "https://u:p@",
        ),
      }),
      ["url", "data_url"],
    );
  });
  it("D58: a page_url on a host PowScout supplied (not page_hosts)", () => {
    refused(bm({ page_url: "https://example.org/station/766" }), ["url", "host"]);
  });
  it("page_url with an IP literal, localhost, http or a fragment", () => {
    for (const u of [
      "https://127.0.0.1/station",
      "https://localhost/station",
      "http://www.nrcs.usda.gov/station",
      "https://www.nrcs.usda.gov/station#766",
    ])
      refused(bm({ page_url: u }), ["url", "host"]);
  });
  it("§21.12a item 3: metadata.url on page_hosts (not hosts) is accepted", () => {
    ok(
      bm({
        metadata: {
          method: "manual",
          url: "https://www.nrcs.usda.gov/snotel/766",
          checked_at: "2026-12-01T10:00:00Z",
        },
      }),
    );
  });
  it("metadata.url outside the format's hosts and page_hosts", () => {
    refused(
      bm({
        metadata: {
          method: "manual",
          url: "https://example.org/snotel/766",
          checked_at: "2026-12-01T10:00:00Z",
        },
      }),
      ["url", "host"],
    );
  });
  it("a page_url with a non-ASCII look-alike host", () => {
    refused(bm({ page_url: "https://www.nrcs.usdа.gov/station" }), ["url", "host"]);
  });
});

describe("checkBookmark refusals: tz, region, distance", () => {
  it("data_tz null on a station_fixed format", () => {
    refused(bm({ data_tz: null }), ["tz"]);
  });
  it("data_tz not a fixed-offset zone", () => {
    refused(bm({ data_tz: "America/Denver" }), ["tz"]);
  });
  it("data_tz set on a format that is not station_fixed", () => {
    refused(bookmarkText(slfBookmark({ data_tz: "Etc/GMT-1" })), ["tz"], { file: "900101.json" });
  });
  it("anchor_tz not in the format's list", () => {
    refused(bm({ anchor_tz: "Europe/Zurich" }), ["tz"]);
  });
  // §20.12 supersedes §21.12a item 2: region is a free label; a name outside regions.yaml loads.
  it("§20.12: a region not in config/regions.yaml is an open label and is accepted (Utah, ROCKIES, Quebec)", () => {
    ok(bm({ region: "Utah" }));
    ok(bm({ region: "ROCKIES" }));
    ok(bm({ region: "Quebec" }));
    ok(bm({ region: "Québec" }));
    ok(bm({ region: "R".repeat(64) }));
  });
  it("§20.12 + §21.4 text rules: an open region label is still checked (65 chars, control, <, empty)", () => {
    refused(bm({ region: "R".repeat(65) }), ["schema", "region"]);
    refused(bm({ region: "Que\u0007bec" }), ["schema", "region"]);
    refused(bm({ region: "Que<b>bec" }), ["schema", "region"]);
    refused(bm({ region: "" }), ["schema", "region"]);
  });
  it("distance_km off the recomputed value by more than 0.05 km", () => {
    const b = snotelBookmark();
    const d = haversineKm(
      b.lat as number,
      b.lon as number,
      b.resort_lat as number,
      b.resort_lon as number,
    );
    refused(bm({ distance_km: round2(d + 0.07) }), ["distance"]);
    refused(bm({ distance_km: round2(d - 0.07) }), ["distance"]);
  });
  it("D57: more than 30 km from the resort", () => {
    const lat = 40.581 + 0.28; // ~31 km north
    const d = round2(haversineKm(lat, -111.657, 40.581, -111.657));
    assert.ok(d > 30 && d < 32, String(d));
    refused(bm({ lat, lon: -111.657, distance_km: d }), ["distance"]);
  });
  it("D57: 29.9 km is accepted", () => {
    const lat = 40.581 + 0.2689;
    const d = round2(haversineKm(lat, -111.657, 40.581, -111.657));
    assert.ok(d > 29.8 && d <= 30, String(d));
    ok(bm({ lat, lon: -111.657, distance_km: d }));
  });
});

describe("checkBookmark refusals: duplicate and cap (D57)", () => {
  it("the same format and station twice", () => {
    const first = ok(bm());
    refused(bm({ bookmark_id: 900002, name: "Snowbird again" }), ["duplicate"], {
      file: "900002.json",
      accepted: [first],
    });
  });
  it("§21.12: a 4th bookmark for one resort", () => {
    const three = manyBookmarks(3);
    const accepted = three.map((b) =>
      ok(bookmarkText(b), { file: `${String(b.bookmark_id)}.json` }),
    );
    const fourth = manyBookmarks(4)[3]!;
    fourth.resort = three[0]!.resort;
    fourth.resort_lat = three[0]!.resort_lat;
    fourth.resort_lon = three[0]!.resort_lon;
    fourth.distance_km = round2(
      haversineKm(
        fourth.lat as number,
        fourth.lon as number,
        fourth.resort_lat as number,
        fourth.resort_lon as number,
      ),
    );
    refused(bookmarkText(fourth), ["duplicate"], { file: "900004.json", accepted });
  });
  it("a 3rd bookmark for one resort is accepted", () => {
    const [a, b, c] = manyBookmarks(3);
    const accepted = [a!, b!].map((x) =>
      ok(bookmarkText(x), { file: `${String(x.bookmark_id)}.json` }),
    );
    ok(bookmarkText(c!), { file: "900003.json", accepted });
  });
  it("§21.12: the 201st bookmark is refused with cap; the 200th is accepted", () => {
    const all = manyBookmarks(201);
    const accepted: Obj[] = [];
    for (const b of all.slice(0, 199))
      accepted.push(ok(bookmarkText(b), { file: `${String(b.bookmark_id)}.json`, accepted }));
    const b200 = all[199]!;
    accepted.push(ok(bookmarkText(b200), { file: `${String(b200.bookmark_id)}.json`, accepted }));
    const b201 = all[200]!;
    refused(bookmarkText(b201), ["cap"], { file: `${String(b201.bookmark_id)}.json`, accepted });
  });
});

describe("checkBookmark refusals: status (§21.8 item 3)", () => {
  it("settle without a matching sources.yaml hash", () => {
    refused(bm({ status: "settle", source_id: 412 }), ["status"]);
  });
  it("settle whose source has another bookmark_sha256", () => {
    refused(bm({ status: "settle", source_id: 412 }), ["status"], {
      settleHashes: new Map([[412, "ab".repeat(32)]]),
    });
  });
  it("settle with source_id null", () => {
    refused(bm({ status: "settle", source_id: null }), ["status", "schema"]);
  });
  it("display with a source_id", () => {
    refused(bm({ status: "display", source_id: 412 }), ["status", "schema"]);
  });
  it("settle on a settle_ok: false format is refused even with a matching hash", () => {
    const text = bm({ status: "settle", source_id: 412 });
    refused(text, ["status"], { settleHashes: new Map([[412, sha256(text)]]) });
  });
  it("settle on a settle_ok format with the exact hash of the file's bytes is accepted", () => {
    const formats = loadFormats(writeFormats([nimeFormat({ settle_ok: true })]));
    const lat = 46.029272;
    const lon = 7.752433;
    const text = bookmarkText({
      v: 1,
      bookmark_id: 900201,
      format: "meteoswiss-nime@1",
      station_id: "ZER",
      name: "MeteoSwiss Zermatt ZER",
      network: "MeteoSwiss",
      data_url: "https://data.geo.admin.ch/ch.meteoschweiz.ogd-nime/zer/ogd-nime_zer_d_recent.csv",
      page_url: null,
      lat,
      lon,
      elevation_m: 1638,
      resort: "Zermatt",
      region: "Alps",
      resort_lat: 46.0212,
      resort_lon: 7.7493,
      distance_km: round2(haversineKm(lat, lon, 46.0212, 7.7493)),
      data_tz: null,
      anchor_tz: "Europe/Zurich",
      metadata: {
        method: "manual",
        url: "https://data.geo.admin.ch/ch.meteoschweiz.ogd-nime/ogd-nime_meta_stations.csv",
        checked_at: "2026-12-01T10:00:00Z",
      },
      status: "settle",
      source_id: 412,
      from_pick: null,
      created_at: "2026-12-01T10:05:00Z",
    });
    ok(text, { file: "900201.json", formats, settleHashes: new Map([[412, sha256(text)]]) });
    refused(text, ["status"], { file: "900201.json", formats, settleHashes: new Map() });
  });
});

/** Audit M1: no C0 control except LF, no DEL and no C1 control (U+0080–U+009F) in printed text. */
function assertNoControls(text: string, what: string): void {
  const bad = Array.from(text).filter((c) => {
    const n = c.codePointAt(0)!;
    return (n < 0x20 && n !== 0x0a) || n === 0x7f || (n >= 0x80 && n <= 0x9f);
  });
  assert.deepEqual(
    bad.map((c) => `U+${c.codePointAt(0)!.toString(16).padStart(4, "0")}`),
    [],
    `${what} holds raw control characters: ${JSON.stringify(text)}`,
  );
}

describe("audit M1: terminal escape sequences in format or anchor_tz", () => {
  // §21.4 does not say whether a malformed `format` / `anchor_tz` string is a `schema` refusal or a `format` / `tz`
  // one; either is accepted, the point is the refusal and the clean detail.
  const cases: [string, Obj, string][] = [
    ["format with an OSC title sequence", { format: "snotel@1\u001b]0;pwned\u0007" }, "format"],
    ["format with a CSI colour sequence", { format: "\u001b[31msnotel@1\u001b[0m" }, "format"],
    ["format with a C1 CSI", { format: "snotel@1\u009b2J" }, "format"],
    ["format with DEL", { format: "snotel@1\u007f" }, "format"],
    [
      "anchor_tz with an OSC sequence",
      { anchor_tz: "America/Denver\u001b]8;;https://evil.example/\u001b\\" },
      "tz",
    ],
    ["anchor_tz with a CSI clear-screen", { anchor_tz: "\u001b[2JAmerica/Denver" }, "tz"],
    ["anchor_tz with a C1 OSC", { anchor_tz: "America/Denver\u009d0;x\u009c" }, "tz"],
  ];
  for (const [what, over, reason] of cases)
    it(`${what} → ${reason}, and the verdict detail carries no raw control character`, () => {
      const v = check(bm(over));
      assert.ok(!v.ok, "accepted");
      assert.ok([reason, "schema"].includes(v.reason), `reason ${v.reason}: ${v.detail}`);
      assertNoControls(v.detail, "detail");
      assertNoControls(`refused 900001.json: ${v.reason}: ${v.detail}`, "verdict line");
    });
});

describe("audit M1: a UTF-8 (Japanese) station name is not a control sequence", () => {
  it("jma-amedas bookmark named 層雲峡 (Sounkyo) is accepted and the name kept exactly", () => {
    const name = "層雲峡 (Sounkyo)".normalize("NFC");
    const b = ok(bookmarkText(jmaBookmark({ name, resort: "黒岳 Kurodake" })), {
      file: "900301.json",
    });
    assert.equal(b.name, name);
    assert.equal(b.resort, "黒岳 Kurodake");
  });
});
