// docs/oracle.md §20.20: the loader rules for a DEPTH_GAIN entry on network `geosphere-tawes`.
//  - endpoint exactly tawesEndpointFor(station_id) (the §20.20 URL with FROM_ISO / TO_ISO); allowed_hosts exactly
//    [dataset.api.hub.geosphere.at];
//  - station.station_id = the TAWES id as decimal text, ^[1-9][0-9]{3,6}$;
//  - data_tz not allowed (refused at load); units cm;
//  - attribution: name starts with "GeoSphere TAWES ", publisher exactly "GeoSphere Austria", url starts with
//    "https://data.hub.geosphere.at/";
//  - auto entries (§20.14.1): engine geosphere-tawes-depth@1, field SCHNEE; publish_lag_min within R2;
//  - hand_fallback allowed on an auto entry (§20.15, devnet hybrid);
//  - at most 30 enabled or recording geosphere / geosphere-tawes entries together, counted across sources.yaml (retired not counted);
//  - no consent gate (open CC BY 4.0 licence).
// Base: swobDoc() + the TAWES entries of test/helpers/tawes.ts (70 manual, 570 auto). Each refusal changes one
// thing. Written from the spec only.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { loadSources } from "../../src/sources.ts";
import { lockFor, writeDepthSources, type Doc, type Lock, type Obj } from "../helpers/depth.ts";
import { ORACLE_ROOT } from "../helpers/paths.ts";
import { installOfflineFetch } from "../helpers/readers.ts";
import {
  HOST,
  TAWES_AUTO_ID,
  TAWES_ID,
  TAWES_PARSER,
  tawesAutoEntry,
  tawesDoc,
  tawesEndpoint,
  tawesEndpointForFn,
  tawesEntry,
} from "../helpers/tawes.ts";
import { obergurglEntry } from "../helpers/readers-r2a.ts";
import { makeTmpDir } from "../helpers/tmp.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

const dir = makeTmpDir("sources-tawes");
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
const AUTO = /source 570\b/;
const one = (edit: (e: Obj) => void = () => {}): Doc => {
  const e = tawesEntry();
  edit(e);
  return tawesDoc([e]);
};
const auto = (edit: (e: Obj) => void = () => {}): Doc => {
  const e = tawesAutoEntry();
  edit(e);
  return tawesDoc([e]);
};
const st = (e: Obj) => e["station"] as Obj;

// ---------------------------------------------------------------- loads

describe("§20.20: geosphere-tawes DEPTH_GAIN entries load (no consent needed)", () => {
  it("manual 70: network geosphere-tawes, station 8989044, units cm, tz Europe/Vienna, the exact endpoint", () => {
    const e = load(one()).get(TAWES_ID);
    assert.ok(e, "entry 70 loaded");
    assert.equal(e.station?.network, "geosphere-tawes");
    assert.equal(e.station.station_id, "8989044");
    assert.equal(e.units, "cm");
    assert.equal(e.tz, "Europe/Vienna");
    assert.equal(e.endpoint, tawesEndpoint("8989044"));
    assert.deepEqual(e.allowed_hosts, [HOST]);
    assert.equal((e as unknown as Obj)["consent"], undefined);
  });
  it("manual 70 and auto 570 load together; 570 is settlement auto with engine geosphere-tawes-depth@1 / SCHNEE", () => {
    const m = load(tawesDoc());
    assert.ok(m.get(TAWES_ID));
    const a = m.get(TAWES_AUTO_ID)!;
    assert.equal(a.settlement, "auto");
    assert.deepEqual(a.parser, TAWES_PARSER);
    assert.equal(a.publish_lag_min, 180);
  });
  it("the other depth entries (40, 42, 46) still load beside them", () => {
    const m = load(tawesDoc());
    assert.ok(m.get(40) && m.get(42) && m.get(46));
  });
  it("a recording entry loads (no consent gate for TAWES)", () => {
    assert.equal(
      load(tawesDoc([tawesEntry({ status: "recording" })])).get(TAWES_ID)?.status,
      "recording",
    );
  });
  it("the entry's endpoint equals tawesEndpointFor(station_id)", async () => {
    const f = await tawesEndpointForFn();
    assert.equal(load(one()).get(TAWES_ID)!.endpoint, f("8989044"));
  });
});

// ---------------------------------------------------------------- attribution

describe('§20.20 Attribution: name "GeoSphere TAWES ...", publisher "GeoSphere Austria", url on data.hub.geosphere.at', () => {
  for (const name of [
    "Hahnenkamm/Sonnenrast",
    "TAWES Hahnenkamm/Sonnenrast",
    "GeoSphere Hahnenkamm/Sonnenrast",
    "Geosphere TAWES Hahnenkamm/Sonnenrast",
    "GeoSphere Tawes Hahnenkamm/Sonnenrast",
    "GeoSphere TAWESHahnenkamm/Sonnenrast",
    "GeoSphere-TAWES Hahnenkamm/Sonnenrast",
    " GeoSphere TAWES Hahnenkamm/Sonnenrast",
    "GeoSphere TAWES",
    "ZAMG TAWES Hahnenkamm/Sonnenrast",
  ])
    it(`name ${JSON.stringify(name)} is refused`, () => {
      refused(
        one((e) => {
          e["name"] = name;
        }),
        [SRC, "name"],
      );
    });
  it("the auto entry with a wrong name is refused too", () => {
    refused(
      auto((e) => {
        e["name"] = "Hahnenkamm TAWES";
      }),
      [AUTO, "name"],
    );
  });
  for (const publisher of [
    "GeoSphere Austria (ZAMG)",
    "geosphere austria",
    "GeoSphere",
    "ZAMG",
    " GeoSphere Austria",
    "GeoSphere Austria ",
    "GeoSphere Austria, data.hub.geosphere.at",
  ])
    it(`publisher ${JSON.stringify(publisher)} is refused`, () => {
      refused(
        one((e) => {
          e["publisher"] = publisher;
        }),
        [SRC, "publisher"],
      );
    });
  for (const url of [
    "https://data.hub.geosphere.at/dataset/tawes-v1-10min",
    "https://data.hub.geosphere.at/",
  ])
    it(`url ${url} loads`, () => {
      assert.equal(
        load(
          one((e) => {
            e["url"] = url;
          }),
        ).get(TAWES_ID)!.url,
        url,
      );
    });
  for (const url of [
    "http://data.hub.geosphere.at/dataset/tawes-v1-10min",
    "https://dataset.api.hub.geosphere.at/v1/docs/",
    "https://data.hub.geosphere.at.example.org/dataset/",
    "https://www.data.hub.geosphere.at/dataset/",
    "https://geosphere.at/",
    "https://data.hub.geosphere.at",
    "https://www.kitzski.at/",
  ])
    it(`url ${url} is refused`, () => {
      refused(
        one((e) => {
          e["url"] = url;
        }),
        [SRC, "url"],
      );
    });
});

// ---------------------------------------------------------------- station id

describe("§20.20 station.station_id: decimal text ^[1-9][0-9]{3,6}$, bound to the endpoint", () => {
  const withId = (id: unknown) =>
    one((e) => {
      st(e)["station_id"] = id;
      e["endpoint"] = tawesEndpoint(String(id));
    });
  for (const id of ["1000", "11311", "8989044", "9999999"])
    it(`station_id ${id} loads`, () => {
      assert.equal(load(withId(id)).get(TAWES_ID)!.station?.station_id, id);
    });
  for (const id of ["999", "10000000", "011311", "0", "", "11311a", "11 311", "-11311", "11311.0"])
    it(`station_id ${JSON.stringify(id)} is refused`, () => {
      refused(withId(id), [SRC]);
    });
  it("station_id as a YAML number (11311, not text) is refused", () => {
    refused(withId(11311), [SRC]);
  });
  it("an endpoint for another station (11311 while station_id is 8989044) is refused", () => {
    refused(
      one((e) => {
        e["endpoint"] = tawesEndpoint("11311");
      }),
      [SRC],
    );
  });
  it("changing station_id under the old lock is refused", () => {
    const d = one();
    const lock = lockFor(d);
    const e = d.sources.find((x) => x["id"] === TAWES_ID)!;
    st(e)["station_id"] = "11311";
    e["endpoint"] = tawesEndpoint("11311");
    refused(d, [SRC], lock);
  });
});

// ---------------------------------------------------------------- endpoint, hosts, data_tz, units

describe("§20.20 endpoint exactly the template; allowed_hosts exactly [dataset.api.hub.geosphere.at]", () => {
  const ep = tawesEndpoint("8989044");
  for (const [label, url] of [
    ["http instead of https", ep.replace("https://", "http://")],
    ["another host (data.hub.geosphere.at)", ep.replace(HOST, "data.hub.geosphere.at")],
    ["the current (not historical) path", ep.replace("/historical/", "/current/")],
    ["another resource (tawes-v1-1h)", ep.replace("tawes-v1-10min", "tawes-v1-1h")],
    ["another parameter list (SCHNEE,TL)", ep.replace("parameters=SCHNEE", "parameters=SCHNEE,TL")],
    ["geojson output", ep.replace("output_format=csv", "output_format=geojson")],
    [
      "the parameters in another order",
      ep.replace("parameters=SCHNEE&station_ids=8989044", "station_ids=8989044&parameters=SCHNEE"),
    ],
    [
      "fixed times instead of FROM_ISO/TO_ISO",
      ep.replace("FROM_ISO", "2026-12-03T03:00").replace("TO_ISO", "2026-12-04T11:00"),
    ],
    ["an extra parameter", `${ep}&foo=1`],
    ["lower-case tokens", ep.replace("FROM_ISO", "from_iso").replace("TO_ISO", "to_iso")],
  ] as const)
    it(`endpoint with ${label} is refused`, () => {
      refused(
        one((e) => {
          e["endpoint"] = url;
        }),
        [SRC],
      );
    });
  for (const hosts of [
    ["data.hub.geosphere.at"],
    [HOST, "data.hub.geosphere.at"],
    ["DATASET.API.HUB.GEOSPHERE.AT"],
    [],
    ["api.hub.geosphere.at"],
  ])
    it(`allowed_hosts ${JSON.stringify(hosts)} is refused`, () => {
      refused(
        one((e) => {
          e["allowed_hosts"] = hosts;
        }),
        [SRC],
      );
    });
  for (const tz of ["Etc/GMT+0", "UTC", "Europe/Vienna", "Etc/GMT-1"])
    it(`station.data_tz ${tz} is refused (not allowed for geosphere-tawes)`, () => {
      refused(
        one((e) => {
          st(e)["data_tz"] = tz;
        }),
        [SRC, "data_tz"],
      );
    });
  for (const units of ["in", "mm"])
    it(`units ${units} is refused (cm only)`, () => {
      refused(
        one((e) => {
          e["units"] = units;
        }),
        [SRC],
      );
    });
});

// ---------------------------------------------------------------- auto: engine, field, lag, hybrid

describe("§20.20 + §20.14.1 auto entry: engine geosphere-tawes-depth@1, field SCHNEE", () => {
  for (const [label, parser] of [
    ["the nwac engine", { engine: "nwac-snow-depth@1", extract: { field: "snow_depth" } }],
    [
      "the daily geosphere-klima@1 engine",
      { engine: "geosphere-klima@1", extract: { field: "SCHNEE" } },
    ],
    [
      "the station-format parser id",
      { engine: "depth-geosphere-tawes@1", extract: { field: "SCHNEE" } },
    ],
    ["field HS", { engine: "geosphere-tawes-depth@1", extract: { field: "HS" } }],
    ["field schnee", { engine: "geosphere-tawes-depth@1", extract: { field: "schnee" } }],
    [
      "an extra extract key",
      { engine: "geosphere-tawes-depth@1", extract: { field: "SCHNEE", unit: "cm" } },
    ],
  ] as const)
    it(`${label} is refused`, () => {
      refused(
        auto((e) => {
          e["parser"] = structuredClone(parser);
        }),
        [AUTO],
      );
    });
  for (const lag of [120, 180, 2160])
    it(`publish_lag_min ${String(lag)} loads`, () => {
      assert.equal(
        load(
          auto((e) => {
            e["publish_lag_min"] = lag;
          }),
        ).get(TAWES_AUTO_ID)!.publish_lag_min,
        lag,
      );
    });
  for (const lag of [119, 2161])
    it(`publish_lag_min ${String(lag)} is refused (R2)`, () => {
      refused(
        auto((e) => {
          e["publish_lag_min"] = lag;
        }),
        [AUTO],
      );
    });
  it("fetch_at is refused on the auto entry (R3)", () => {
    refused(
      auto((e) => {
        e["fetch_at"] = ["09:00Z"];
      }),
      [AUTO],
    );
  });
});

describe("§20.20 + §20.15: hybrid (hand_fallback) on a geosphere-tawes auto entry", () => {
  it("auto 570 with hand_fallback: true loads as a hybrid", () => {
    const e = load(
      auto((x) => {
        x["hand_fallback"] = true;
      }),
    ).get(TAWES_AUTO_ID)!;
    assert.equal(e.settlement, "auto");
    assert.equal(e.hand_fallback, true);
  });
  it("manual 70 with hand_fallback: true is refused (auto only)", () => {
    refused(
      one((x) => {
        x["hand_fallback"] = true;
      }),
      [SRC, /hand_fallback/],
    );
  });
});

// ---------------------------------------------------------------- the 30-entry cap

describe("§20.20 at most 30 enabled or recording geosphere / geosphere-tawes entries together across sources.yaml", () => {
  /** n entries 600.. with distinct station ids 11001.., each valid on its own. */
  function many(n: number, o: { status?: string; auto?: boolean; from?: number } = {}): Obj[] {
    const out: Obj[] = [];
    for (let i = 0; i < n; i++) {
      const id = (o.from ?? 600) + i;
      const sid = String(11001 + id - 600);
      const e =
        o.auto === true
          ? tawesAutoEntry({ id, stationId: sid })
          : tawesEntry({ id, stationId: sid });
      if (o.status !== undefined) e["status"] = o.status;
      out.push(e);
    }
    return out;
  }
  const CAP = /30/;
  it("30 enabled entries load", () => {
    const m = load(tawesDoc(many(30)));
    assert.equal(
      [...m.values()].filter((e) => e.station?.network === "geosphere-tawes").length,
      30,
    );
  });
  it("31 enabled entries are refused, naming the cap and the network", () => {
    refused(tawesDoc(many(31)), [CAP, "geosphere-tawes"]);
  });
  it("29 manual + 2 auto (31) are refused: every settlement mode counts", () => {
    refused(tawesDoc([...many(29), ...many(2, { auto: true, from: 700 })]), [CAP]);
  });
  it("30 enabled + 1 recording (31) are refused: recording counts", () => {
    refused(tawesDoc([...many(30), ...many(1, { status: "recording", from: 700 })]), [CAP]);
  });
  it("15 enabled + 16 recording (31) are refused", () => {
    refused(tawesDoc([...many(15), ...many(16, { status: "recording", from: 700 })]), [CAP]);
  });
  it("30 enabled + 3 retired load: retired entries do not count", () => {
    const m = load(tawesDoc([...many(30), ...many(3, { status: "retired", from: 700 })]));
    assert.equal(m.get(702)?.status, "retired");
  });
  it("20 daily `geosphere` + 11 geosphere-tawes (31) are refused; 20 + 10 (30) load: the daily network counts", () => {
    const daily = (n: number): Obj[] =>
      Array.from({ length: n }, (_v, i) => {
        const e = obergurglEntry({
          id: 800 + i,
          key: `geosphere-daily-${String(i)}`,
          station: { ...obergurglEntry().station!, station_id: String(100 + i) },
        }) as unknown as Obj;
        return e;
      });
    refused(tawesDoc([...daily(20), ...many(11)]), [CAP, "geosphere"]);
    const m = load(tawesDoc([...daily(20), ...many(10)]));
    assert.equal(
      [...m.values()].filter(
        (e) => e.station?.network === "geosphere" || e.station?.network === "geosphere-tawes",
      ).length,
      30,
    );
  });
  it("29 enabled + 1 recording (30) load", () => {
    assert.equal(
      load(tawesDoc([...many(29), ...many(1, { status: "recording", from: 700 })])).get(700)
        ?.status,
      "recording",
    );
  });
  it("GEOSPHERE_MAX_ENTRIES is 30", async () => {
    const m = await import("../../src/sources.ts");
    assert.equal(m.GEOSPHERE_MAX_ENTRIES, 30);
  });
});

// ---------------------------------------------------------------- the real config

describe("§20.20 the real sources.yaml and display.yaml", () => {
  const real = loadSources(
    join(ORACLE_ROOT, "sources.yaml"),
    join(ORACLE_ROOT, "sources.lock.json"),
  );
  const tawes = [...real.values()].filter((e) => e.station?.network === "geosphere-tawes");
  it("loads; every geosphere-tawes entry has the pinned host and attribution; at most 30 enabled/recording", () => {
    for (const e of tawes) {
      assert.deepEqual(e.allowed_hosts, [HOST], `source ${String(e.id)}`);
      assert.ok(e.name.startsWith("GeoSphere TAWES "), `source ${String(e.id)}`);
      assert.equal((e as unknown as Obj)["publisher"], "GeoSphere Austria");
    }
    assert.ok(tawes.filter((e) => e.status === "enabled" || e.status === "recording").length <= 30);
  });
  it("every geosphere-tawes source's display station_note ends with the credit and is at most 150 characters", () => {
    const disp = parseYaml(readFileSync(join(ORACLE_ROOT, "display.yaml"), "utf8")) as {
      sources: Record<string, Obj>;
    };
    for (const e of tawes) {
      const d = disp.sources[String(e.id)];
      if (d === undefined) continue;
      const raw = d["station_note"];
      const note = typeof raw === "string" ? raw : "";
      assert.ok(
        note.endsWith("Data: GeoSphere Austria (CC BY 4.0)."),
        `source ${String(e.id)}: ${note}`,
      );
      assert.ok(note.length <= 150, `source ${String(e.id)}: ${String(note.length)} characters`);
    }
  });
});
