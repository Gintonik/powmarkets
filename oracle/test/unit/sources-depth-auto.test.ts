// docs/oracle.md §20.14.1 (automatic DEPTH_GAIN): what `settlement: auto` + `DEPTH_GAIN` needs
// in sources.yaml. An auto entry needs everything a manual one needs (§20.10 phase 1, §20.11, §20.12) plus:
//  - parser {engine, extract: {field}} pinned per network (R1): nrcs-snotel → snotel-hourly-depth@1 / SNWD,
//    jma-amedas → jma-amedas-point@1 / snow, eccc-swob → swob-ml-depth@1 / avg_snw_dpth_pst5mts; anything else refused;
//  - endpoint in the exact recorder form (R12): SNOTEL the §21.12a item 12 hourly `-48,0` SNWD path with
//    <station_id>; JMA https://www.jma.go.jp/bosai/amedas/data/point/<station_id>/YYYYMMDD_HH.json; SWOB the §20.11 form;
//  - publish_lag_min required, integer 120 ≤ x ≤ 2160 (R2);
//  - fetch_at forbidden (R3); backup_id refused; report block forbidden;
//  - lock: parser_hash covers the pinned parser; a manual entry never becomes auto (D38, new source id).
// Base: helpers/depth-auto.ts autoDoc() (the real 410/411 and their auto twins 510/511; the SWOB fixture 46 and its
// twin 546). Each refusal changes one thing in a valid document. Written from the spec only.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { loadSources } from "../../src/sources.ts";
import { lockFor, writeDepthSources, type Doc, type Lock, type Obj } from "../helpers/depth.ts";
import {
  AUTO_JMA,
  AUTO_SNOTEL,
  AUTO_SWOB,
  JMA_ENDPOINT,
  PARSERS,
  REAL_SNOTEL,
  SNOTEL_ENDPOINT,
  SWOB_ENDPOINT,
  autoDoc,
} from "../helpers/depth-auto.ts";
import { makeTmpDir } from "../helpers/tmp.ts";

const dir = makeTmpDir("sources-depth-auto");
const get = (d: Doc, id: number): Obj => {
  const e = d.sources.find((x) => x["id"] === id);
  if (e === undefined) throw new Error(`no ${id}`);
  return e;
};
const sub = (o: Obj, k: string) => o[k] as Obj;
function changed(fn: (d: Doc) => void): Doc {
  const d = autoDoc();
  fn(d);
  return d;
}
function ok(doc: Doc, lock: Lock = lockFor(doc)) {
  const f = writeDepthSources(dir, doc, lock);
  return loadSources(f.sources, f.lock);
}
function bad(id: number, frags: (string | RegExp)[], doc: Doc, lock: Lock = lockFor(doc)): void {
  const f = writeDepthSources(dir, doc, lock);
  assert.throws(
    () => loadSources(f.sources, f.lock),
    (e: unknown) => {
      assert.ok(e instanceof Error, `expected an Error, got ${String(e)}`);
      assert.ok(e.message.startsWith("config: "), `not a config refusal: ${e.message}`);
      assert.ok(
        new RegExp(`source ${id}\\b`).test(e.message),
        `should name source ${id}: ${e.message}`,
      );
      assert.ok(!e.message.includes("not built yet"), `the phase-1 refusal is gone: ${e.message}`);
      for (const fr of frags)
        assert.ok(
          typeof fr === "string" ? e.message.includes(fr) : fr.test(e.message),
          `message should contain ${String(fr)}: ${e.message}`,
        );
      return true;
    },
  );
}

const AUTOS: [number, string][] = [
  [AUTO_SNOTEL, "nrcs-snotel"],
  [AUTO_JMA, "jma-amedas"],
  [AUTO_SWOB, "eccc-swob"],
];

describe("§20.14.1: valid auto DEPTH_GAIN entries load", () => {
  it("510 (SNOTEL), 511 (JMA) and 546 (SWOB) load beside their manual twins", () => {
    const m = ok(autoDoc());
    for (const [id, net] of AUTOS) {
      const e = m.get(id);
      assert.ok(e, `entry ${id} loaded`);
      assert.equal(e.settlement, "auto");
      assert.equal(e.metric, "DEPTH_GAIN");
      assert.equal(e.kind, "station");
      assert.equal(e.station?.network, net);
      assert.deepEqual(e.parser, PARSERS[net]);
      assert.equal(e.publish_lag_min, 150);
      assert.equal(e.fetch_at, undefined);
      assert.equal(e.backup_id ?? null, null);
      assert.equal(e.report, undefined);
    }
    assert.equal(m.get(REAL_SNOTEL)?.settlement, "manual", "the hand entry stays manual");
  });
  it("the endpoints are the exact recorder forms (R12)", () => {
    const m = ok(autoDoc());
    assert.equal(m.get(AUTO_SNOTEL)?.endpoint, SNOTEL_ENDPOINT);
    assert.equal(m.get(AUTO_JMA)?.endpoint, JMA_ENDPOINT);
    assert.equal(m.get(AUTO_SWOB)?.endpoint, SWOB_ENDPOINT);
  });
  for (const lag of [120, 121, 2159, 2160])
    it(`publish_lag_min ${lag} is accepted (R2: 120..2160)`, () => {
      const m = ok(changed((d) => (get(d, AUTO_JMA)["publish_lag_min"] = lag)));
      assert.equal(m.get(AUTO_JMA)?.publish_lag_min, lag);
    });
  it("the lock's parser_hash of an auto depth entry is sha256 of the canonical parser block", () => {
    const d = autoDoc();
    const lock = lockFor(d);
    for (const [id, net] of AUTOS) {
      const ph = lock.entries[String(id)]!.parser_hash;
      assert.match(String(ph), /^[0-9a-f]{64}$/);
      const p = PARSERS[net]!;
      const canon = `{"engine":${JSON.stringify(p.engine)},"extract":{"field":${JSON.stringify(p.extract.field)}}}`;
      assert.equal(ph, createHash("sha256").update(canon, "utf8").digest("hex"));
    }
    ok(d, lock);
  });
});

describe("§20.14.1 R1: engine and field pinned per network", () => {
  const engines = Object.values(PARSERS).map((p) => p.engine);
  for (const [id, net] of AUTOS) {
    for (const other of engines.filter((x) => x !== PARSERS[net]!.engine))
      it(`${net} (${id}) with engine ${other} is refused`, () => {
        bad(
          id,
          [],
          changed((d) => {
            sub(get(d, id), "parser")["engine"] = other;
          }),
        );
      });
    it(`${net} (${id}) with another field is refused`, () => {
      bad(
        id,
        [],
        changed((d) => {
          sub(sub(get(d, id), "parser"), "extract")["field"] = "HS";
        }),
      );
    });
    it(`${net} (${id}) with an extra extract key is refused`, () => {
      bad(
        id,
        [],
        changed((d) => {
          sub(sub(get(d, id), "parser"), "extract")["unit"] = "cm";
        }),
      );
    });
    it(`${net} (${id}) without a parser block is refused`, () => {
      bad(
        id,
        [/parser/],
        changed((d) => {
          delete get(d, id)["parser"];
        }),
        lockFor(autoDoc()),
      );
    });
    it(`${net} (${id}) with a generic engine (json-path@1) is refused`, () => {
      bad(
        id,
        [],
        changed((d) => {
          get(d, id)["parser"] = {
            engine: "json-path@1",
            extract: { value: { path: "$.x", type: "string" } },
          };
        }),
      );
    });
  }
  it("a DEPTH_GAIN auto entry on an HN_SUM network (meteoswiss) is refused", () => {
    bad(
      AUTO_JMA,
      [],
      changed((d) => {
        const e = get(d, AUTO_JMA);
        sub(e, "station")["network"] = "meteoswiss";
        e["allowed_hosts"] = ["data.geo.admin.ch"];
        e["endpoint"] =
          "https://data.geo.admin.ch/ch.meteoschweiz.ogd-smn/zer/ogd-smn_zer_t_now.csv";
        e["parser"] = { engine: "meteoswiss-nime@1", extract: { field: "hns000d0" } };
      }),
    );
  });
});

describe("§20.14.1 R12: exact endpoint forms", () => {
  const variants: [number, string, string][] = [
    [
      AUTO_SNOTEL,
      "another station in the path",
      SNOTEL_ENDPOINT.replace("1103:AK:SNTL", "1070:AK:SNTL"),
    ],
    [AUTO_SNOTEL, "a 24 h range (-24,0)", SNOTEL_ENDPOINT.replace("-48,0", "-24,0")],
    [AUTO_SNOTEL, "another element (WTEQ)", SNOTEL_ENDPOINT.replace("SNWD::value", "WTEQ::value")],
    [AUTO_SNOTEL, "daily instead of hourly", SNOTEL_ENDPOINT.replace("/hourly/", "/daily/")],
    [
      AUTO_SNOTEL,
      "the AWDB REST endpoint",
      "https://wcc.sc.egov.usda.gov/awdbRestApi/services/v1/data",
    ],
    [AUTO_SNOTEL, "http instead of https", SNOTEL_ENDPOINT.replace("https://", "http://")],
    [AUTO_SNOTEL, "a query string appended", `${SNOTEL_ENDPOINT}?x=1`],
    [AUTO_JMA, "another station in the path", JMA_ENDPOINT.replace("/12471/", "/12472/")],
    [AUTO_JMA, "no block token", JMA_ENDPOINT.replace("YYYYMMDD_HH", "20261203_09")],
    [
      AUTO_JMA,
      "the token twice",
      JMA_ENDPOINT.replace("YYYYMMDD_HH.json", "YYYYMMDD_HH/YYYYMMDD_HH.json"),
    ],
    [
      AUTO_JMA,
      "the www.data.jma.go.jp host",
      JMA_ENDPOINT.replace("www.jma.go.jp", "www.data.jma.go.jp"),
    ],
    [AUTO_JMA, "the map JSON instead of point", JMA_ENDPOINT.replace("/point/12471/", "/map/")],
    [AUTO_SWOB, "another ICAO", SWOB_ENDPOINT.replaceAll("CWIS", "CWIT")],
    [AUTO_SWOB, "no HH00 token", SWOB_ENDPOINT.replace("HH00", "1300")],
  ];
  for (const [id, label, url] of variants)
    it(`source ${id}: ${label} is refused`, () => {
      bad(
        id,
        [],
        changed((d) => {
          get(d, id)["endpoint"] = url;
        }),
      );
    });
});

describe("§20.14.1 R2: publish_lag_min required, integer 120..2160, from the anchor", () => {
  for (const [id] of AUTOS) {
    it(`source ${id}: missing publish_lag_min is refused`, () => {
      bad(
        id,
        [/publish_lag_min/],
        changed((d) => {
          delete get(d, id)["publish_lag_min"];
        }),
      );
    });
  }
  for (const v of [0, 90, 119, 2161, 150.5, -150, "150", null] as const)
    it(`publish_lag_min ${JSON.stringify(v)} is refused`, () => {
      bad(
        AUTO_JMA,
        [/publish_lag_min/],
        changed((d) => {
          get(d, AUTO_JMA)["publish_lag_min"] = v;
        }),
      );
    });
});

describe("§20.14.1 R3 and v4: fetch_at, backup_id and report are forbidden", () => {
  for (const [id] of AUTOS) {
    it(`source ${id}: fetch_at is refused (the depth schedule replaces it)`, () => {
      bad(
        id,
        [/fetch_at/],
        changed((d) => {
          get(d, id)["fetch_at"] = ["17:30Z"];
        }),
      );
    });
    it(`source ${id}: a report block is refused`, () => {
      bad(
        id,
        [/report/],
        changed((d) => {
          get(d, id)["report"] = { field: "value", tz: "UTC" };
        }),
      );
    });
  }
  it("backup_id naming another auto DEPTH_GAIN entry is refused (v4 has no backup)", () => {
    bad(
      AUTO_SNOTEL,
      [/backup/],
      changed((d) => {
        get(d, AUTO_SNOTEL)["backup_id"] = AUTO_JMA;
      }),
    );
  });
  it("backup_id: null is not a backup (loads)", () => {
    const m = ok(changed((d) => (get(d, AUTO_SNOTEL)["backup_id"] = null)));
    assert.equal(m.get(AUTO_SNOTEL)?.backup_id ?? null, null);
  });
});

describe("§20.14.1: an auto entry needs everything a manual one needs", () => {
  const cases: [string, number, (e: Obj) => void][] = [
    ["kind resort_report", AUTO_JMA, (e) => (e["kind"] = "resort_report")],
    ["named_by_resort true", AUTO_JMA, (e) => (e["named_by_resort"] = true)],
    ["history false", AUTO_JMA, (e) => (e["history"] = false)],
    ["day.tz ≠ tz", AUTO_JMA, (e) => (sub(e, "day")["tz"] = "Asia/Seoul")],
    ["day.label start", AUTO_JMA, (e) => (sub(e, "day")["label"] = "start")],
    ["no max_hs_mm", AUTO_JMA, (e) => delete e["max_hs_mm"]],
    ["max_daily_mm 999", AUTO_JMA, (e) => (e["max_daily_mm"] = 999)],
    ["SNOTEL without station.data_tz", AUTO_SNOTEL, (e) => delete sub(e, "station")["data_tz"]],
    ["SWOB without station.msc_id", AUTO_SWOB, (e) => delete sub(e, "station")["msc_id"]],
    ["SWOB without station.data_tz", AUTO_SWOB, (e) => delete sub(e, "station")["data_tz"]],
    ["station 40 km away (placement, §20.12)", AUTO_JMA, (e) => (sub(e, "station")["lat"] = 44.1)],
    ["no station block", AUTO_JMA, (e) => delete e["station"]],
  ];
  for (const [label, id, fn] of cases)
    it(`${label} is refused`, () => {
      bad(
        id,
        [],
        changed((d) => {
          fn(get(d, id));
        }),
      );
    });
});

describe("§20.14.1 lock: parser_hash covers the parser; manual never becomes auto (D38)", () => {
  it("an auto depth entry locked with parser_hash null is refused", () => {
    const d = autoDoc();
    const lock = lockFor(d);
    lock.entries[String(AUTO_JMA)]!.parser_hash = null;
    bad(AUTO_JMA, [/parser_hash|lock|frozen/], d, lock);
  });
  it("changing the parser block under the old lock is refused", () => {
    const d = autoDoc();
    const lock = lockFor(d);
    sub(sub(get(d, AUTO_JMA), "parser"), "extract")["field"] = "snow1h";
    bad(AUTO_JMA, [], d, lock);
  });
  it("changing publish_lag_min under the old lock is refused (frozen)", () => {
    const d = autoDoc();
    const lock = lockFor(d);
    get(d, AUTO_JMA)["publish_lag_min"] = 180;
    bad(AUTO_JMA, [/frozen|lock/], d, lock);
  });
  it("the manual 410 turned auto under its old (manual) lock is refused: settlement is frozen per id", () => {
    const d = autoDoc();
    const lock = lockFor(d); // 410 locked as manual (parser_hash null)
    const e = get(d, REAL_SNOTEL);
    e["settlement"] = "auto";
    e["parser"] = structuredClone(PARSERS["nrcs-snotel"]);
    e["publish_lag_min"] = 150;
    delete e["notes"];
    bad(REAL_SNOTEL, [], d, lock);
  });
});

// Review 2026-12-03: an auto DEPTH_GAIN station_id has the network's form (SNOTEL `^\d{1,6}:[A-Z]{2}:SNTL$`, JMA 4-6
// digits; the endpoint embeds it), and allowed_hosts is exactly the network's pinned host.
describe("review: auto DEPTH_GAIN station_id formats", () => {
  const snotel = (id: string) =>
    changed((d) => {
      const e = get(d, AUTO_SNOTEL);
      sub(e, "station")["station_id"] = id;
      e["endpoint"] = SNOTEL_ENDPOINT.replace("1103:AK:SNTL", id);
    });
  const jma = (id: string) =>
    changed((d) => {
      const e = get(d, AUTO_JMA);
      sub(e, "station")["station_id"] = id;
      e["endpoint"] = JMA_ENDPOINT.replace("/12471/", `/${id}/`);
    });
  for (const id of ["1103:AK:SNTL", "1:UT:SNTL", "123456:CO:SNTL"])
    it(`SNOTEL ${id} loads`, () => {
      assert.equal(ok(snotel(id)).get(AUTO_SNOTEL)?.station?.station_id, id);
    });
  for (const id of [
    "1234567:AK:SNTL",
    "1103:ak:SNTL",
    "1103:AKK:SNTL",
    "1103:AK:SCAN",
    "1103",
    ":AK:SNTL",
    "01103:AK:SNTL ",
    "1103:A1:SNTL",
  ])
    it(`SNOTEL ${JSON.stringify(id)} is refused`, () => {
      bad(AUTO_SNOTEL, [], snotel(id));
    });
  for (const id of ["1247", "12471", "124710"])
    it(`JMA ${id} loads`, () => {
      assert.equal(ok(jma(id)).get(AUTO_JMA)?.station?.station_id, id);
    });
  for (const id of ["123", "1234567", "12a71", "12471 ", "-1247"])
    it(`JMA ${JSON.stringify(id)} is refused`, () => {
      bad(AUTO_JMA, [], jma(id));
    });
});

describe("review: allowed_hosts is exactly the network's pinned host", () => {
  const hosts: [number, string][] = [
    [AUTO_SNOTEL, "wcc.sc.egov.usda.gov"],
    [AUTO_JMA, "www.jma.go.jp"],
    [AUTO_SWOB, "dd.weather.gc.ca"],
  ];
  for (const [id, host] of hosts) {
    it(`source ${id}: [${host}] loads`, () => {
      assert.deepEqual(ok(autoDoc()).get(id)?.allowed_hosts, [host]);
    });
    for (const [label, v] of [
      ["an extra host", [host, "example.org"]],
      ["the host twice", [host, host]],
      ["another host only", ["example.org"]],
      ["upper case", [host.toUpperCase()]],
      ["empty", []],
    ] as const)
      it(`source ${id}: ${label} is refused`, () => {
        bad(
          id,
          [],
          changed((d) => {
            get(d, id)["allowed_hosts"] = v;
          }),
        );
      });
  }
});
