// docs/oracle.md §21.1 formats (`oracle/station-formats/<name>.yaml`) and D55 (formats ship with the
// software, never hot-loaded): oracle/src/stations.ts `loadFormats(dir)`. Written from the spec only.
//
// ASSUMED INTERFACE: loadFormats(dir: string): Map<string, StationFormat> keyed by "<name>@<rev>"; any bad file
//   refuses the whole load by throwing an Error whose message names the file. A StationFormat carries at least
//   the YAML keys as read.
// §21.12a item 4: `decimal_comma` (default false), `encoding` (default utf-8) and `markers` (default none) are
//   optional. Item 9: `metadata` is null or {url: <template>, engine, extract} yielding name, lat, lon, elevation_m.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadFormats } from "../../../src/stations.ts";
import {
  formatYaml,
  SLF_META,
  jmaFormat,
  nimeFormat,
  slfFormat,
  slfMetaFormat,
  snotelFormat,
  writeFormats,
  type Obj,
} from "../../helpers/stations.ts";

const SNOTEL_HTTP =
  "http://wcc.sc.egov.usda.gov/awdbRestApi/services/v1/data?stationTriplets={id}&elements=SNWD";

type FormatMap = Map<string, Record<string, unknown>>;
const load = (dir: string) => loadFormats(dir) as unknown as FormatMap;

function refuses(formats: Parameters<typeof writeFormats>[0], why?: RegExp): void {
  const dir = writeFormats(formats);
  assert.throws(
    () => load(dir),
    (e: unknown) => {
      assert.ok(e instanceof Error, String(e));
      if (why) assert.match(e.message, why);
      return true;
    },
  );
}
const one = (over: Obj, base: (o?: Obj) => Obj = snotelFormat) => [base(over)];
const without = (k: string, base: (o?: Obj) => Obj = snotelFormat): Obj => {
  return Object.fromEntries(Object.entries(base()).filter(([key]) => key !== k));
};

describe("loadFormats: the three realistic formats load", () => {
  it("keys the map by <name>@<rev> and keeps the hosts", () => {
    const m = load(writeFormats());
    assert.deepEqual([...m.keys()].sort(), ["meteoswiss-nime@1", "slf-imis@1", "snotel@1"]);
    const s = m.get("snotel@1")!;
    assert.deepEqual(s.hosts, ["wcc.sc.egov.usda.gov"]);
    assert.equal(s.measures, "depth");
  });
  it("§21.12a item 12: the depth formats reuse the settlement readers (snotel CSV, jma-amedas with {block3h})", () => {
    const m = load(writeFormats([snotelFormat(), jmaFormat()]));
    assert.equal(m.get("snotel@1")!.engine, "depth-nrcs-snotel@1");
    assert.equal(
      m.get("jma-amedas@1")!.data_url,
      "https://www.jma.go.jp/bosai/amedas/data/point/{id}/{block3h}.json",
    );
  });
  it("an empty directory is an empty map", () => {
    assert.equal(load(writeFormats([])).size, 0);
  });
});

describe("loadFormats refusals: file", () => {
  it("a file over 16 KiB", () => {
    const f = snotelFormat({ title: "US SNOTEL" });
    const text = formatYaml(f) + `# ${"x".repeat(16 * 1024)}\n`;
    refuses([{ file: "snotel.yaml", text }], /snotel/);
  });
  it("exactly 16 KiB with a comment pad loads", () => {
    const base = formatYaml(snotelFormat());
    const pad = 16 * 1024 - Buffer.byteLength(base) - 3;
    const text = base + `# ${"x".repeat(pad)}\n`;
    assert.equal(Buffer.byteLength(text), 16 * 1024);
    assert.equal(load(writeFormats([{ file: "snotel.yaml", text }])).size, 1);
  });
  it("non-plain YAML: an anchor and alias", () => {
    const text = formatYaml(snotelFormat())
      .replace("hosts:\n  - wcc.sc.egov.usda.gov", "hosts: &h\n  - wcc.sc.egov.usda.gov")
      .replace("page_hosts:\n  - wcc.sc.egov.usda.gov\n  - www.nrcs.usda.gov", "page_hosts: *h");
    assert.match(text, /&h/);
    refuses([{ file: "snotel.yaml", text }]);
  });
  it("non-plain YAML: a tag", () => {
    const text = formatYaml(snotelFormat()).replace("rev: 1", "rev: !!int 1");
    refuses([{ file: "snotel.yaml", text }]);
  });
  it("non-plain YAML: a merge key", () => {
    const text = formatYaml(snotelFormat()) + "<<: { settle_ok: false }\n";
    refuses([{ file: "snotel.yaml", text }]);
  });
  it("invalid UTF-8", () => {
    const dir = writeFormats([]);
    const buf = Buffer.concat([
      Buffer.from(formatYaml(snotelFormat({ title: "US SNOTEL" }))),
      Buffer.from([0xff, 0xfe]),
    ]);
    writeFileSync(join(dir, "snotel.yaml"), buf);
    assert.throws(() => load(dir));
  });
  it("name differs from the file name", () => {
    refuses([{ file: "snotel-hourly.yaml", text: formatYaml(snotelFormat()) }], /snotel/);
  });
});

describe("loadFormats refusals: keys", () => {
  const required = [
    "version",
    "name",
    "rev",
    "title",
    "networks",
    "measures",
    "engine",
    "extract",
    "station_id",
    "hosts",
    "data_url",
    "page_hosts",
    "metadata",
    "units",
    "max_mm",
    "time",
    "anchor_tz",
    "schedule",
    "settle_ok",
  ];
  for (const k of required)
    it(`missing ${k}`, () => {
      refuses([without(k)]);
    });
  it("missing report on a depth format with a generic engine", () => {
    refuses([without("report", slfFormat)]);
  });
  it("missing day on a new_snow format", () => {
    refuses([without("day", nimeFormat)]);
  });
  it("a day block on a depth format", () => {
    refuses(one({ day: { tz: "UTC", ends_at: "06:00", label: "start" } }));
  });
  for (const extra of ["cadence", "unit", "notes", "host"])
    it(`unknown key ${extra}`, () => {
      refuses(one({ [extra]: "x" }));
    });
  it("§21.12a item 4: decimal_comma, encoding and markers may be absent", () => {
    const f = snotelFormat();
    delete f.decimal_comma;
    delete f.encoding;
    delete f.markers;
    assert.equal(load(writeFormats([f])).size, 1);
  });
  it("§21.12a item 9: a metadata block {url, engine, extract} loads", () => {
    assert.equal(load(writeFormats([slfMetaFormat()])).size, 1);
  });
  const metaBad: [string, Obj][] = [
    [
      "metadata url host not in hosts or page_hosts",
      { ...SLF_META, url: "https://example.org/stations/{id_upper}" },
    ],
    [
      "metadata url http",
      { ...SLF_META, url: "http://measurement-api.slf.ch/public/api/imis/stations/{id_upper}" },
    ],
    ["metadata engine not registered", { ...SLF_META, engine: "headless-browser@1" }],
    [
      "metadata extract without elevation_m",
      {
        ...SLF_META,
        extract: {
          name: SLF_META.extract.name,
          lat: SLF_META.extract.lat,
          lon: SLF_META.extract.lon,
        },
      },
    ],
    [
      "metadata extract with a bad path",
      { ...SLF_META, extract: { ...SLF_META.extract, lat: { path: "lat", type: "number" } } },
    ],
    ["metadata extra key", { ...SLF_META, cache: true }],
  ];
  for (const [what, meta] of metaBad)
    it(`refuses: ${what}`, () => {
      refuses([slfFormat({ metadata: meta })]);
    });
  it("page_url may be absent (optional) or null", () => {
    const f = snotelFormat();
    delete f.page_url;
    assert.equal(load(writeFormats([f])).size, 1);
    assert.equal(load(writeFormats([snotelFormat({ page_url: null })])).size, 1);
  });
});

describe("loadFormats refusals: values", () => {
  const bad: [string, Obj, ((o?: Obj) => Obj)?][] = [
    ["version 2", { version: 2 }],
    ["version as text", { version: "1" }],
    ["name with upper case", { name: "Snotel-awdb" }],
    ["name of one character", { name: "s" }],
    ["rev 0", { rev: 0 }],
    ["rev 1.5", { rev: 1.5 }],
    ["rev as text", { rev: "1" }],
    ["title of 101 characters", { title: "T".repeat(101) }],
    ["title with <", { title: "SNOTEL <b>" }],
    ["title with a control character", { title: "SNOTEL\u0007" }],
    ["title with a zero-width space (Cf)", { title: "SNO​TEL" }],
    ["title not trimmed", { title: " SNOTEL" }],
    ["empty title", { title: "" }],
    ["no networks", { networks: [] }],
    ["nine networks", { networks: ["a", "b", "c", "d", "e", "f", "g", "h", "i"] }],
    ["a network of 65 characters", { networks: ["N".repeat(65)] }],
    ["measures swe", { measures: "swe" }],
    ["an unregistered engine", { engine: "acis-snow@1" }],
    ["an unknown engine", { engine: "headless-browser@1" }],
    ["an extract the engine refuses", { extract: { value: "$[0]" } }],
    [
      "{id} where the engine does not compare a station id (json_after)",
      {
        extract: {
          ...(slfFormat().extract as Obj),
          json_after: "{id}",
        },
      },
      slfFormat,
    ],
    ["station_id pattern not anchored", { station_id: { pattern: "[0-9]+:UT:SNTL", max_len: 16 } }],
    [
      "station_id pattern matching any character",
      { station_id: { pattern: "^.{1,16}$", max_len: 16 } },
    ],
    ["station_id pattern allowing /", { station_id: { pattern: "^[0-9/]{1,8}$", max_len: 8 } }],
    ["station_id max_len 33", { station_id: { pattern: "^[A-Z]{1,33}$", max_len: 33 } }],
    ["station_id extra key", { station_id: { pattern: "^[A-Z]{3}$", max_len: 3, flags: "i" } }],
    ["no hosts", { hosts: [] }],
    ["four hosts", { hosts: ["a.gov", "b.gov", "c.gov", "wcc.sc.egov.usda.gov"] }],
    ["host as IP literal", { hosts: ["127.0.0.1"] }],
    ["host localhost", { hosts: ["localhost"] }],
    ["host *.local", { hosts: ["wx.local"] }],
    ["host with xn--", { hosts: ["xn--wcc-xyz.gov"] }],
    ["host in upper case", { hosts: ["WCC.sc.egov.usda.gov"] }],
    ["host with a port", { hosts: ["wcc.sc.egov.usda.gov:443"] }],
    ["data_url on another host", { data_url: "https://evil.example.com/data?id={id}" }],
    ["data_url http", { data_url: SNOTEL_HTTP }],
    ["data_url with a port", { data_url: "https://wcc.sc.egov.usda.gov:8443/data?id={id}" }],
    ["data_url with userinfo", { data_url: "https://u:p@wcc.sc.egov.usda.gov/data?id={id}" }],
    ["data_url with a fragment", { data_url: "https://wcc.sc.egov.usda.gov/data#{id}" }],
    [
      "data_url with an unknown placeholder",
      { data_url: "https://wcc.sc.egov.usda.gov/data?id={station}" },
    ],
    ["data_url with no placeholder", { data_url: "https://wcc.sc.egov.usda.gov/data?id=766" }],
    ["data_url with {id} in the host", { data_url: "https://{id}.sc.egov.usda.gov/data" }],
    ["page_url on a host not in page_hosts", { page_url: "https://www.example.org/station/{id}" }],
    ["page_hosts with an IP literal", { page_hosts: ["10.0.0.1"] }],
    ["units m", { units: "m" }],
    ["max_mm 8001 on a depth format", { max_mm: 8001 }],
    ["max_mm 2001 on a new_snow format", { max_mm: 2001 }, nimeFormat],
    ["max_mm as text", { max_mm: "8000" }],
    ["time.payload local", { time: { payload: "local" } }],
    ["network_fixed without network_tz", { time: { payload: "network_fixed" } }],
    ["time extra key", { time: { payload: "station_fixed", dst: true } }],
    ["anchor_tz with an unknown zone", { anchor_tz: ["Mars/Olympus_Mons"] }],
    ["anchor_tz empty", { anchor_tz: [] }],
    [
      "schedule with five fetch_at entries",
      { schedule: { fetch_at: ["01:00Z", "02:00Z", "03:00Z", "04:00Z", "05:00Z"] } },
    ],
    ["schedule fetch_at without Z", { schedule: { fetch_at: ["08:30"] } }],
    ["schedule every_min 29", { schedule: { every_min: 29 } }],
    ["schedule every_min 361", { schedule: { every_min: 361 } }],
    ["schedule with both keys", { schedule: { every_min: 60, fetch_at: ["08:30Z"] } }],
    ["settle_ok true on a generic engine", { settle_ok: true }, slfFormat],
    [
      "an unknown placeholder {block6h}",
      { data_url: "https://www.jma.go.jp/bosai/amedas/data/point/{id}/{block6h}.json" },
      jmaFormat,
    ],
    [
      "{block3h} without {id}",
      { data_url: "https://www.jma.go.jp/bosai/amedas/data/point/12471/{block3h}.json" },
      jmaFormat,
    ],
    ["settle_ok as text", { settle_ok: "false" }],
  ];
  for (const [what, over, base] of bad)
    it(what, () => {
      refuses(one(over, base ?? snotelFormat));
    });

  it("boundaries that load: every_min 30 and 360, four fetch_at, max_mm 8000 / 2000, rev 7, three hosts", () => {
    for (const f of [
      snotelFormat({ schedule: { every_min: 30 } }),
      snotelFormat({ schedule: { every_min: 360 } }),
      snotelFormat({ schedule: { fetch_at: ["00:15Z", "06:15Z", "12:15Z", "18:15Z"] } }),
      snotelFormat({ rev: 7 }),
      snotelFormat({
        hosts: ["wcc.sc.egov.usda.gov", "www.nrcs.usda.gov", "nwcc-apps.sc.egov.usda.gov"],
      }),
      nimeFormat({ max_mm: 2000 }),
    ])
      assert.equal(load(writeFormats([f])).size, 1, JSON.stringify(f.schedule ?? f.rev));
  });

  it("a network name may appear in only one format (case-insensitive, trimmed)", () => {
    refuses([snotelFormat(), slfFormat({ networks: ["SLF IMIS", "snotel"] })]);
    refuses([snotelFormat(), slfFormat({ networks: ["  nrcs snotel  "] })]);
  });
  it("one bad file refuses the whole directory (formats are never partly loaded)", () => {
    refuses([snotelFormat(), slfFormat({ units: "furlongs" })], /slf-imis/);
  });
});
