// docs/oracle.md §20.21: the loader rules for a DEPTH_GAIN entry on network `suedtirol-meteo`.
//  - endpoint exactly the §20.21 template with FROM_DATE / TO_DATE (suedtirolEndpointFor(scode)); allowed_hosts
//    exactly [geoservices.buergernetz.bz.it];
//  - station.station_id = the province's code ^[0-9]{5}[A-Z]{2}$; data_tz not allowed; tz Europe/Rome; units cm;
//  - attribution: name starts with "Südtirol Meteo ", publisher exactly "Provincia autonoma di Bolzano - Ufficio
//    Idrografico", url starts with https://meteo.provincia.bz.it/;
//  - auto (§20.14.1): engine suedtirol-hs@1, field HS; publish_lag_min within R2 (120..2160); the request derives
//    from the slot; hand_fallback (§20.15) accepted on the auto entry;
//  - no suedtirol-meteo entry in the real sources.yaml in this change.
// Base: swobDoc() + the entries of test/helpers/suedtirol.ts (70 manual, 570 auto). Each refusal changes one thing.
// Written from the spec only.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { parserFor } from "../../src/adapter.ts";
import { loadSources } from "../../src/sources.ts";
import { lockFor, writeDepthSources, type Doc, type Lock, type Obj } from "../helpers/depth.ts";
import {
  HOST,
  PARSER,
  PUBLISHER,
  SUED_AUTO_ID,
  SUED_HYBRID_ID,
  SUED_ID,
  endpointOf,
  suedtirolAutoEntry,
  suedtirolDoc,
  suedtirolEndpointFn,
  suedtirolEntry,
  suedtirolHybridEntry,
  urlAt,
  utc,
} from "../helpers/suedtirol.ts";
import { ORACLE_ROOT } from "../helpers/paths.ts";
import { installOfflineFetch } from "../helpers/readers.ts";
import { makeTmpDir } from "../helpers/tmp.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

const dir = makeTmpDir("sources-suedtirol");
function load(doc: Doc, lock: Lock = lockFor(doc)) {
  const f = writeDepthSources(dir, doc, lock);
  return loadSources(f.sources, f.lock);
}
function refused(doc: Doc, frags: (string | RegExp)[], lock: Lock = lockFor(doc)): string {
  const f = writeDepthSources(dir, doc, lock);
  let msg = "";
  assert.throws(
    () => loadSources(f.sources, f.lock),
    (e: unknown) => {
      assert.ok(e instanceof Error, String(e));
      assert.ok(e.message.startsWith("config: "), `not a config refusal: ${e.message}`);
      for (const fr of frags)
        assert.ok(
          typeof fr === "string" ? e.message.includes(fr) : fr.test(e.message),
          `message should contain ${String(fr)}: ${e.message}`,
        );
      msg = e.message;
      return true;
    },
  );
  return msg;
}
const SRC = /source 70\b/;
const SRC_AUTO = /source 570\b/;
/** A doc with only the manual entry 70, after `edit`. */
const one = (edit: (e: Obj) => void = () => {}): Doc => {
  const e = suedtirolEntry();
  edit(e);
  return suedtirolDoc([e]);
};
/** A doc with only the auto entry 570, after `edit`. */
const oneAuto = (edit: (e: Obj) => void = () => {}): Doc => {
  const e = suedtirolAutoEntry();
  edit(e);
  return suedtirolDoc([e]);
};
const st = (e: Obj) => e["station"] as Obj;

// ---------------------------------------------------------------- loads

describe("§20.21: suedtirol-meteo DEPTH_GAIN entries load", () => {
  it("manual 70: network suedtirol-meteo, station 61690SF, units cm, tz Europe/Rome", () => {
    const e = load(one()).get(SUED_ID);
    assert.ok(e, "entry 70 loaded");
    const s = e.station as unknown as Obj;
    assert.equal(s["network"], "suedtirol-meteo");
    assert.equal(s["station_id"], "61690SF");
    assert.equal((e as unknown as Obj)["units"], "cm");
    assert.equal(e.tz, "Europe/Rome");
    assert.equal(e.endpoint, endpointOf("61690SF"));
    assert.deepEqual(e.allowed_hosts, [HOST]);
  });
  it("manual 70 and auto 570 load together; 570 is auto with suedtirol-hs@1 / HS", () => {
    const m = load(suedtirolDoc());
    assert.ok(m.get(SUED_ID));
    const a = m.get(SUED_AUTO_ID);
    assert.ok(a, "entry 570 loaded");
    assert.equal(a.settlement, "auto");
    assert.deepEqual(a.parser, PARSER);
  });
  it("the other depth entries (40, 42, 46) still load beside them", () => {
    const m = load(suedtirolDoc());
    assert.ok(m.get(40) && m.get(42) && m.get(46));
  });
  it("a second station (74200MS, Seiser Alm Zallinger) loads too", () => {
    const e = suedtirolEntry({ id: 72, scode: "74200MS" });
    assert.equal(
      (load(suedtirolDoc([e])).get(72)!.station as unknown as Obj)["station_id"],
      "74200MS",
    );
  });
});

// ---------------------------------------------------------------- endpoint and host

describe("§20.21 endpoint: exactly the template with FROM_DATE and TO_DATE (suedtirolEndpointFor)", () => {
  it("suedtirolEndpointFor(scode) is the exact template", async () => {
    const f = await suedtirolEndpointFn();
    assert.equal(
      f("61690SF"),
      "https://geoservices.buergernetz.bz.it/services/meteo/v1/timeseries?station_code=61690SF&sensor_code=HS&date_from=FROM_DATE&date_to=TO_DATE",
    );
    assert.equal(f("74200MS"), endpointOf("74200MS"));
  });
  const variants: [string, (u: string) => string][] = [
    ["another station's code (74200MS)", (u) => u.replace("61690SF", "74200MS")],
    ["sensor_code HN", (u) => u.replace("sensor_code=HS", "sensor_code=HN")],
    [
      "parameters in another order",
      (u) =>
        u.replace("date_from=FROM_DATE&date_to=TO_DATE", "date_to=TO_DATE&date_from=FROM_DATE"),
    ],
    [
      "fixed dates instead of placeholders",
      (u) => u.replace("FROM_DATE", "20261203").replace("TO_DATE", "20261205"),
    ],
    [
      "FROM_ISO / TO_ISO placeholders",
      (u) => u.replace("FROM_DATE", "FROM_ISO").replace("TO_DATE", "TO_ISO"),
    ],
    ["an extra parameter", (u) => `${u}&format=json`],
    ["the scheme http:", (u) => u.replace("https://", "http://")],
    ["another host (www.)", (u) => u.replace("https://geoservices.", "https://www.geoservices.")],
    ["another path (v2)", (u) => u.replace("/v1/", "/v2/")],
    ["a lower-case station code", (u) => u.replace("61690SF", "61690sf")],
  ];
  for (const [label, edit] of variants)
    it(`an endpoint with ${label} is refused`, () => {
      refused(
        one((e) => {
          e["endpoint"] = edit(String(e["endpoint"]));
        }),
        [SRC],
      );
    });
  it("an auto entry with another station's endpoint is refused", () => {
    refused(
      oneAuto((e) => {
        e["endpoint"] = endpointOf("74200MS");
      }),
      [SRC_AUTO],
    );
  });
  for (const hosts of [
    ["www.geoservices.buergernetz.bz.it"],
    [HOST, "meteo.provincia.bz.it"],
    ["GEOSERVICES.BUERGERNETZ.BZ.IT"],
    [],
    ["meteo.provincia.bz.it"],
  ])
    it(`allowed_hosts ${JSON.stringify(hosts)} is refused`, () => {
      refused(
        one((e) => {
          e["allowed_hosts"] = hosts;
        }),
        [SRC],
      );
    });
});

// ---------------------------------------------------------------- station code, data_tz, tz, units

describe("§20.21 station.station_id: the province's code ^[0-9]{5}[A-Z]{2}$", () => {
  for (const code of ["61690SF", "74200MS", "00700WS", "99999ZZ"])
    it(`${code} is accepted`, () => {
      const d = one((e) => {
        st(e)["station_id"] = code;
        e["endpoint"] = endpointOf(code);
      });
      assert.equal((load(d).get(SUED_ID)!.station as unknown as Obj)["station_id"], code);
    });
  for (const code of [
    "6169SF",
    "616900SF",
    "61690sf",
    "61690S",
    "61690SFX",
    "61690 SF",
    "61690",
    "SF61690",
    "6169OSF",
    "",
  ])
    it(`${JSON.stringify(code)} is refused`, () => {
      refused(
        one((e) => {
          st(e)["station_id"] = code;
          e["endpoint"] =
            `https://${HOST}/services/meteo/v1/timeseries?station_code=${code}&sensor_code=HS&date_from=FROM_DATE&date_to=TO_DATE`;
        }),
        [SRC],
      );
    });
  it("a station code as a YAML number (61690) is refused", () => {
    refused(
      one((e) => {
        st(e)["station_id"] = 61690;
      }),
      [SRC],
    );
  });
  it("changing the station code under the old lock is refused", () => {
    const d = one();
    const lock = lockFor(d);
    const e = d.sources.find((x) => x["id"] === SUED_ID)!;
    st(e)["station_id"] = "74200MS";
    e["endpoint"] = endpointOf("74200MS");
    refused(d, [SRC], lock);
  });
});

describe("§20.21 time zone and units", () => {
  for (const tz of ["Etc/GMT-1", "Europe/Rome", "UTC", "Etc/GMT+0"])
    it(`station.data_tz ${tz} is refused (the body carries its own offsets)`, () => {
      refused(
        one((e) => {
          st(e)["data_tz"] = tz;
        }),
        [SRC, "data_tz"],
      );
    });
  it("station.data_tz on the auto entry is refused too", () => {
    refused(
      oneAuto((e) => {
        st(e)["data_tz"] = "Etc/GMT-1";
      }),
      [SRC_AUTO, "data_tz"],
    );
  });
  for (const tz of ["Europe/Vienna", "Europe/Zurich", "UTC"])
    it(`tz ${tz} (not Europe/Rome) is refused`, () => {
      refused(
        one((e) => {
          e["tz"] = tz;
          e["day"] = { tz, ends_at: "08:00", label: "end" };
        }),
        [SRC],
      );
    });
  for (const u of ["mm", "in"])
    it(`units ${u} (not cm) is refused`, () => {
      refused(
        one((e) => {
          e["units"] = u;
        }),
        [SRC],
      );
    });
});

// ---------------------------------------------------------------- attribution

describe("§20.21 attribution: name, publisher, url", () => {
  it("control: the entry's name, publisher and url load as written", () => {
    const e = load(one()).get(SUED_ID)!;
    assert.equal(e.name, "Südtirol Meteo Piz La Ila");
    assert.equal((e as unknown as Obj)["publisher"], PUBLISHER);
    assert.ok(e.url.startsWith("https://meteo.provincia.bz.it/"), e.url);
  });
  for (const name of [
    "Piz La Ila",
    "Suedtirol Meteo Piz La Ila",
    "Sudtirol Meteo Piz La Ila",
    "südtirol Meteo Piz La Ila",
    "Südtirol meteo Piz La Ila",
    "Südtirol-Meteo Piz La Ila",
    "Südtirol MeteoPiz La Ila",
    " Südtirol Meteo Piz La Ila",
    "Südtirol Meteo Piz La Ila", // NFD
    "Piz La Ila Südtirol Meteo",
  ])
    it(`name ${JSON.stringify(name)} is refused`, () => {
      refused(
        one((e) => {
          e["name"] = name;
        }),
        [SRC],
      );
    });
  it('the auto entry with a name without "Südtirol Meteo " is refused too', () => {
    refused(
      oneAuto((e) => {
        e["name"] = "Piz La Ila";
      }),
      [SRC_AUTO],
    );
  });
  for (const publisher of [
    "Provincia Autonoma di Bolzano - Ufficio Idrografico",
    "Provincia autonoma di Bolzano – Ufficio Idrografico", // en dash
    "Provincia autonoma di Bolzano - Ufficio Idrografico ",
    "Provincia autonoma di Bolzano",
    "Autonome Provinz Bozen - Hydrographisches Amt",
    "Provincia autonoma di Bolzano - Ufficio Idrografico (CC0)",
  ])
    it(`publisher ${JSON.stringify(publisher)} is refused`, () => {
      refused(
        one((e) => {
          e["publisher"] = publisher;
        }),
        [SRC],
      );
    });
  for (const url of [
    "http://meteo.provincia.bz.it/stazioni-meteo-montagna.asp",
    "https://meteo.provincia.bz.it",
    "https://www.meteo.provincia.bz.it/stazioni-meteo-montagna.asp",
    "https://meteo.provincia.bz.it.example.org/",
    "https://geoservices.buergernetz.bz.it/services/meteo/v1/timeseries",
    "https://data.civis.bz.it/dataset/misure-meteo-e-idrografiche",
    "https://example.org/https://meteo.provincia.bz.it/",
  ])
    it(`url ${url} is refused`, () => {
      refused(
        one((e) => {
          e["url"] = url;
        }),
        [SRC],
      );
    });
  it("url https://meteo.provincia.bz.it/ (the site's root) is accepted", () => {
    const e = load(
      one((x) => {
        x["url"] = "https://meteo.provincia.bz.it/";
      }),
    ).get(SUED_ID)!;
    assert.equal(e.url, "https://meteo.provincia.bz.it/");
  });
});

// ---------------------------------------------------------------- auto

describe("§20.21 auto entry (§20.14.1): engine and field pinned, lag within R2", () => {
  for (const [label, parser] of [
    ["engine snotel-hourly-depth@1", { engine: "snotel-hourly-depth@1", extract: { field: "HS" } }],
    ["engine nwac-snow-depth@1", { engine: "nwac-snow-depth@1", extract: { field: "HS" } }],
    [
      "the display parser depth-suedtirol-meteo@1",
      { engine: "depth-suedtirol-meteo@1", extract: { field: "HS" } },
    ],
    ["field HN", { engine: "suedtirol-hs@1", extract: { field: "HN" } }],
    ["field hs", { engine: "suedtirol-hs@1", extract: { field: "hs" } }],
    ["an extra extract key", { engine: "suedtirol-hs@1", extract: { field: "HS", unit: "cm" } }],
  ] as const)
    it(`${label} is refused`, () => {
      refused(
        oneAuto((e) => {
          e["parser"] = structuredClone(parser);
        }),
        [SRC_AUTO],
      );
    });
  it("suedtirol-hs@1 on another network's entry (SWOB 46 twin) is refused", () => {
    const d = suedtirolDoc([]);
    const s46 = structuredClone(d.sources.find((x) => x["id"] === 46)!);
    Object.assign(s46, {
      id: 546,
      key: "swob-546",
      settlement: "auto",
      parser: structuredClone(PARSER),
      publish_lag_min: 180,
    });
    d.sources.push(s46);
    refused(d, [/source 546\b/]);
  });
  for (const lag of [120, 180, 2160])
    it(`publish_lag_min ${String(lag)} is accepted`, () => {
      assert.equal(
        load(oneAuto((e) => (e["publish_lag_min"] = lag))).get(SUED_AUTO_ID)!.publish_lag_min,
        lag,
      );
    });
  for (const lag of [119, 2161, 90])
    it(`publish_lag_min ${String(lag)} is refused`, () => {
      refused(
        oneAuto((e) => (e["publish_lag_min"] = lag)),
        [SRC_AUTO],
      );
    });
  it("fetch_at on the auto entry is refused (R3)", () => {
    refused(
      oneAuto((e) => (e["fetch_at"] = ["09:00Z"])),
      [SRC_AUTO],
    );
  });
});

describe("§20.21 auto entry: one request per round, the §20.21 URL of the slot", () => {
  const src = () => load(suedtirolDoc()).get(SUED_AUTO_ID)!;
  const reqs = (slot: number) => {
    const s = src();
    const p = parserFor(s);
    assert.ok(p, "auto entry has a parser");
    const iso = (ms: number) => new Date(ms).toISOString().slice(0, 10);
    return p.requests(s, iso(slot - 14 * 86_400_000), iso(slot), slot).map((r) => r.url);
  };
  for (const [label, slot, want] of [
    [
      "slot 2026-12-04 09:00Z (08:00 anchor + 120 min)",
      utc(2026, 12, 4, 9),
      "https://geoservices.buergernetz.bz.it/services/meteo/v1/timeseries?station_code=61690SF&sensor_code=HS&date_from=20261203&date_to=20261205",
    ],
    [
      "slot 2026-12-04 03:00Z",
      utc(2026, 12, 4, 3),
      "https://geoservices.buergernetz.bz.it/services/meteo/v1/timeseries?station_code=61690SF&sensor_code=HS&date_from=20261202&date_to=20261205",
    ],
    [
      "slot 2026-12-03 23:00Z (just after local midnight)",
      utc(2026, 12, 3, 23),
      "https://geoservices.buergernetz.bz.it/services/meteo/v1/timeseries?station_code=61690SF&sensor_code=HS&date_from=20261202&date_to=20261205",
    ],
    [
      "slot 2027-03-28 09:00Z (DST day)",
      utc(2027, 3, 28, 9),
      "https://geoservices.buergernetz.bz.it/services/meteo/v1/timeseries?station_code=61690SF&sensor_code=HS&date_from=20270327&date_to=20270329",
    ],
  ] as const)
    it(`${label}: exactly [the §20.21 URL]`, () => {
      assert.deepEqual(reqs(slot), [want]);
      assert.equal(urlAt("61690SF", slot), want);
    });
});

// ---------------------------------------------------------------- hybrid (§20.15)

describe("§20.21 hand_fallback (§20.15) on suedtirol-meteo", () => {
  it("an auto entry with hand_fallback: true loads (hybrid accepted)", () => {
    const e = load(suedtirolDoc([suedtirolEntry(), suedtirolHybridEntry()])).get(SUED_HYBRID_ID);
    assert.ok(e, "entry 571 loaded");
    assert.equal(e.settlement, "auto");
    assert.equal(e.hand_fallback, true);
  });
  it("hand_fallback on the manual entry is refused", () => {
    refused(
      one((e) => {
        e["hand_fallback"] = true;
      }),
      [SRC, /hand_fallback/],
    );
  });
});

// ---------------------------------------------------------------- real sources.yaml

describe("§20.21 the real sources.yaml", () => {
  it("loads, and every suedtirol-meteo entry in it (none in this change) follows the rules", () => {
    const real = loadSources(
      join(ORACLE_ROOT, "sources.yaml"),
      join(ORACLE_ROOT, "sources.lock.json"),
    );
    for (const [id, e] of real) {
      const s = e.station as unknown as Obj | undefined;
      if (s?.["network"] !== "suedtirol-meteo") continue;
      assert.deepEqual(e.allowed_hosts, [HOST], `source ${String(id)}`);
      assert.equal((e as unknown as Obj)["publisher"], PUBLISHER, `source ${String(id)}`);
      assert.ok(e.name.startsWith("Südtirol Meteo "), `source ${String(id)}`);
    }
  });
});
