// docs/oracle.md §20.19: the loader rules for a DEPTH_GAIN entry on network `slf-imis`.
//  - endpoint exactly https://measurement-api.slf.ch/public/api/imis/station/<station_id>/measurements?period_in_days=3
//    (slfImisEndpointFor(code)); allowed_hosts exactly [measurement-api.slf.ch];
//  - station.station_id = the IMIS code, ^[A-Z]{3,4}[0-9]$; data_tz not allowed (UTC times; `tz` gives the anchors);
//  - attribution: name starts with "SLF IMIS ", publisher exactly "WSL Institute for Snow and Avalanche Research SLF",
//    url starts with https://www.slf.ch/;
//  - units cm; publish_lag_min within R2 (120..2160); auto: engine slf-imis-depth@1, field HS (the §20.4 pin);
//  - hand_fallback allowed on an auto entry (§20.15); no consent, no slots, no request cap: one request per round,
//    the endpoint itself, for every slot (normal hourly rounds);
//  - real sources.yaml: every slf-imis entry follows the rules; the display block's station_note ends with the SLF
//    credit and is ≤ 150 characters.
// Base: swobDoc() + the slf-imis entries of test/helpers/slf-imis.ts (70 manual WFJ2, 570 auto WFJ2). Each refusal
// changes one thing. Written from the spec only.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { parserFor } from "../../src/adapter.ts";
import { loadSources } from "../../src/sources.ts";
import { lockFor, writeDepthSources, type Doc, type Lock, type Obj } from "../helpers/depth.ts";
import { ORACLE_ROOT } from "../helpers/paths.ts";
import { installOfflineFetch } from "../helpers/readers.ts";
import {
  CREDIT,
  HOST,
  PUBLISHER,
  SLF_AUTO_ID,
  SLF_GOR2_ID,
  SLF_HYBRID_ID,
  SLF_ID,
  SLF_PARSER,
  slfAutoEntry,
  slfDoc,
  slfEntry,
  slfUrl,
  utc,
} from "../helpers/slf-imis.ts";
import { makeTmpDir } from "../helpers/tmp.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

const dir = makeTmpDir("sources-slf-imis");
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
/** A doc with only the manual entry 70 (WFJ2), after `edit`. */
const one = (edit: (e: Obj) => void = () => {}): Doc => {
  const e = slfEntry();
  edit(e);
  return slfDoc([e]);
};
/** A doc with only the auto entry 570 (WFJ2), after `edit`. */
const oneAuto = (edit: (e: Obj) => void = () => {}): Doc => {
  const e = slfAutoEntry();
  edit(e);
  return slfDoc([e]);
};
const st = (e: Obj) => e["station"] as Obj;

// ---------------------------------------------------------------- loads

describe("§20.19: slf-imis DEPTH_GAIN entries load", () => {
  it("manual 70: network slf-imis, station_id WFJ2, units cm, tz Europe/Zurich, the exact endpoint and host", () => {
    const e = load(one()).get(SLF_ID);
    assert.ok(e, "entry 70 loaded");
    const s = e.station as unknown as Obj;
    assert.equal(s["network"], "slf-imis");
    assert.equal(s["station_id"], "WFJ2");
    assert.equal((e as unknown as Obj)["units"], "cm");
    assert.equal(e.tz, "Europe/Zurich");
    assert.equal(e.endpoint, slfUrl("WFJ2"));
    assert.deepEqual(e.allowed_hosts, [HOST]);
    assert.equal(e.publisher, PUBLISHER);
  });
  it("manual 70 and auto 570 load together (no consent key needed); 570 is settlement auto", () => {
    const m = load(slfDoc());
    assert.ok(m.get(SLF_ID));
    assert.equal(m.get(SLF_AUTO_ID)?.settlement, "auto");
    assert.equal((m.get(SLF_AUTO_ID) as unknown as Obj)["consent"], undefined);
  });
  it("a second station (GOR2, Zermatt) loads beside them; the other depth entries (40, 42, 46) still load", () => {
    const m = load(slfDoc([slfEntry(), slfAutoEntry(), slfEntry({ code: "GOR2" })]));
    assert.equal(m.get(SLF_GOR2_ID)?.endpoint, slfUrl("GOR2"));
    assert.ok(m.get(40) && m.get(42) && m.get(46));
  });
  it("a recording slf-imis entry loads", () => {
    assert.equal(
      load(slfDoc([slfEntry({ status: "recording" })])).get(SLF_ID)?.status,
      "recording",
    );
  });
  for (const tz of ["Europe/Rome", "Europe/Vienna", "Europe/Paris"])
    it(`tz ${tz} (a market across the border) loads`, () => {
      const e = load(
        one((x) => {
          x["tz"] = tz;
          x["day"] = { tz, ends_at: "08:00", label: "end" };
        }),
      ).get(SLF_ID);
      assert.equal(e?.tz, tz);
    });
});

// ---------------------------------------------------------------- endpoint and host

describe("§20.19 endpoint: exactly the URL with the entry's station_id", () => {
  for (const [label, url] of [
    ["period_in_days=1", slfUrl("WFJ2").replace("=3", "=1")],
    ["period_in_days=7", slfUrl("WFJ2").replace("=3", "=7")],
    ["no period", slfUrl("WFJ2").replace("?period_in_days=3", "")],
    ["another station (GOR2) while station_id is WFJ2", slfUrl("GOR2")],
    ["the code in lower case", slfUrl("WFJ2").replace("WFJ2", "wfj2")],
    ["http instead of https", slfUrl("WFJ2").replace("https:", "http:")],
    [
      "the /daily-snow path (modelled HS and HN)",
      "https://measurement-api.slf.ch/public/api/imis/station/WFJ2/daily-snow",
    ],
    [
      "the all-stations /measurements",
      "https://measurement-api.slf.ch/public/api/imis/measurements",
    ],
    ["an extra query parameter", `${slfUrl("WFJ2")}&format=json`],
    [
      "a trailing slash before the query",
      slfUrl("WFJ2").replace("measurements?", "measurements/?"),
    ],
    ["another host (www.slf.ch)", slfUrl("WFJ2").replace("measurement-api.slf.ch", "www.slf.ch")],
    ["an explicit :443", slfUrl("WFJ2").replace("slf.ch/", "slf.ch:443/")],
  ] as const)
    it(`${label} is refused`, () => {
      refused(
        one((e) => {
          e["endpoint"] = url;
        }),
        [SRC],
      );
    });
  it("the auto entry with another station's endpoint is refused too", () => {
    refused(
      oneAuto((e) => {
        e["endpoint"] = slfUrl("GOR2");
      }),
      [SRC_AUTO],
    );
  });
});

describe("§20.19 allowed_hosts exactly [measurement-api.slf.ch]", () => {
  for (const hosts of [
    [],
    ["www.slf.ch"],
    ["slf.ch"],
    ["measurement-api.slf.ch", "www.slf.ch"],
    ["MEASUREMENT-API.SLF.CH"],
    ["measurement-api.slf.ch."],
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

// ---------------------------------------------------------------- station id, data_tz, units

describe("§20.19 station.station_id: the IMIS code ^[A-Z]{3,4}[0-9]$", () => {
  const withCode = (code: string) =>
    one((e) => {
      st(e)["station_id"] = code;
      e["endpoint"] = slfUrl(code);
    });
  for (const code of ["WFJ2", "GOR2", "DAV2", "ABC1", "STN0", "FOU2"])
    it(`${code} loads`, () => {
      assert.equal(
        (load(withCode(code)).get(SLF_ID)!.station as unknown as Obj)["station_id"],
        code,
      );
    });
  for (const code of [
    "wfj2",
    "WFJ",
    "WFJ22",
    "WF2",
    "WFJJJ2",
    "1WFJ",
    "WFJ-2",
    "W1J2",
    "WFJ2 ",
    "",
    "ÄFJ2",
  ])
    it(`${JSON.stringify(code)} is refused`, () => {
      refused(withCode(code), [SRC]);
    });
  it("changing station_id (and its endpoint) under the old lock is refused", () => {
    const d = one();
    const lock = lockFor(d);
    const e = d.sources.find((x) => x["id"] === SLF_ID)!;
    st(e)["station_id"] = "GOR2";
    e["endpoint"] = slfUrl("GOR2");
    refused(d, [SRC], lock);
  });
});

describe("§20.19 data_tz is not allowed; units cm", () => {
  for (const tz of ["Etc/GMT+0", "UTC", "Etc/GMT-1", "Europe/Zurich"])
    it(`station.data_tz ${tz} is refused, naming data_tz`, () => {
      refused(
        one((e) => {
          st(e)["data_tz"] = tz;
        }),
        [SRC, "data_tz"],
      );
    });
  for (const u of ["mm", "in"])
    it(`units ${u} is refused`, () => {
      refused(
        one((e) => {
          e["units"] = u;
        }),
        [SRC],
      );
    });
});

// ---------------------------------------------------------------- attribution

describe('§20.19 attribution: name "SLF IMIS ", publisher exact, url on https://www.slf.ch/', () => {
  it('"SLF IMIS Weissfluhjoch (WFJ2)" loads (control)', () => {
    assert.equal(load(one()).get(SLF_ID)?.name, "SLF IMIS Weissfluhjoch (WFJ2)");
  });
  for (const name of [
    "Weissfluhjoch (WFJ2)",
    "SLF Weissfluhjoch (WFJ2)",
    "IMIS Weissfluhjoch (WFJ2)",
    "SLF IMISWeissfluhjoch",
    "SLF-IMIS Weissfluhjoch",
    "slf imis Weissfluhjoch",
    "Slf Imis Weissfluhjoch",
    "Weissfluhjoch SLF IMIS",
  ])
    it(`name ${JSON.stringify(name)} is refused`, () => {
      refused(
        one((e) => {
          e["name"] = name;
        }),
        [SRC, "name"],
      );
    });
  it('the auto entry with a name without "SLF IMIS " is refused too', () => {
    refused(
      oneAuto((e) => {
        e["name"] = "Weissfluhjoch (WFJ2)";
      }),
      [SRC_AUTO, "name"],
    );
  });
  for (const pub of [
    "SLF",
    "WSL Institute for Snow and Avalanche Research",
    "wsl institute for snow and avalanche research slf",
    "WSL-Institut für Schnee- und Lawinenforschung SLF",
    "WSL Institute for Snow and Avalanche Research SLF (slf.ch)",
    "Swiss Federal Institute WSL",
  ])
    it(`publisher ${JSON.stringify(pub)} is refused`, () => {
      refused(
        one((e) => {
          e["publisher"] = pub;
        }),
        [SRC, "publisher"],
      );
    });
  for (const url of [
    "https://www.slf.ch/",
    "https://www.slf.ch/en/",
    "https://www.slf.ch/de/lawinenbulletin-und-schneesituation/messwerte.html",
  ])
    it(`url ${url} loads`, () => {
      assert.equal(
        load(
          one((e) => {
            e["url"] = url;
          }),
        ).get(SLF_ID)?.url,
        url,
      );
    });
  for (const url of [
    "http://www.slf.ch/en/",
    "https://slf.ch/en/",
    "https://www.slf.ch",
    "https://measurement-api.slf.ch/public/api/imis/station/WFJ2/measurements?period_in_days=3",
    "https://www.slf.ch.example.org/en/",
    "https://example.org/https://www.slf.ch/",
    "https://WWW.SLF.CH/en/",
  ])
    it(`url ${url} is refused`, () => {
      refused(
        one((e) => {
          e["url"] = url;
        }),
        [SRC, "url"],
      );
    });
  it("changing the name under the old lock is refused (the credited name is frozen)", () => {
    const d = one();
    const lock = lockFor(d);
    d.sources.find((x) => x["id"] === SLF_ID)!["name"] = "SLF IMIS Weissfluhjoch";
    refused(d, [SRC], lock);
  });
});

// ---------------------------------------------------------------- day, lag

describe("§20.19 network limits: any §20 anchor, publish_lag_min within R2", () => {
  for (const t of ["08:00", "07:00", "09:00", "10:00"])
    it(`day.ends_at ${t} loads (no nwac-style ≤ 09:00 limit)`, () => {
      const e = load(
        oneAuto((x) => {
          x["day"] = { tz: "Europe/Zurich", ends_at: t, label: "end" };
        }),
      ).get(SLF_AUTO_ID);
      assert.equal(e?.day.ends_at, t);
    });
  for (const lag of [120, 180, 2160])
    it(`publish_lag_min ${String(lag)} loads`, () => {
      const e = load(
        oneAuto((x) => {
          x["publish_lag_min"] = lag;
        }),
      ).get(SLF_AUTO_ID) as unknown as Obj;
      assert.equal(e["publish_lag_min"], lag);
    });
  for (const lag of [119, 2161, 0])
    it(`publish_lag_min ${String(lag)} is refused`, () => {
      refused(
        oneAuto((x) => {
          x["publish_lag_min"] = lag;
        }),
        [SRC_AUTO, "publish_lag_min"],
      );
    });
});

// ---------------------------------------------------------------- parser pin

describe("§20.19 / §20.4 auto: engine slf-imis-depth@1, field HS (the pin)", () => {
  it("570 carries exactly the pinned parser", () => {
    const e = load(oneAuto()).get(SLF_AUTO_ID)!;
    assert.deepEqual(e.parser, SLF_PARSER);
  });
  for (const [label, parser] of [
    [
      "engine snotel-hourly-depth@1",
      { engine: "snotel-hourly-depth@1", extract: { field: "SNWD" } },
    ],
    ["engine nwac-snow-depth@1", { engine: "nwac-snow-depth@1", extract: { field: "snow_depth" } }],
    [
      "the display parser depth-slf-imis@1",
      { engine: "depth-slf-imis@1", extract: { field: "HS" } },
    ],
    [
      "field HN_1D (modelled new snow)",
      { engine: "slf-imis-depth@1", extract: { field: "HN_1D" } },
    ],
    ["field hs (case)", { engine: "slf-imis-depth@1", extract: { field: "hs" } }],
    ["an extra extract key", { engine: "slf-imis-depth@1", extract: { field: "HS", unit: "cm" } }],
    ["json-path@1", { engine: "json-path@1", extract: { value: "$[-1].HS" } }],
  ] as const)
    it(`${label} is refused`, () => {
      refused(
        oneAuto((e) => {
          e["parser"] = structuredClone(parser);
        }),
        [SRC_AUTO],
      );
    });
  it("an auto entry without a parser block is refused", () => {
    const doc = oneAuto();
    const lock = lockFor(doc); // hashed with the parser; the loader must refuse the entry without it
    Reflect.deleteProperty(
      doc.sources.find((x) => x["id"] === SLF_AUTO_ID)!,
      "parser",
    );
    refused(doc, [SRC_AUTO], lock);
  });
});

// ---------------------------------------------------------------- hybrid

describe("§20.15 hand_fallback on slf-imis", () => {
  it("an auto slf-imis entry with hand_fallback: true loads as a hybrid", () => {
    const e = load(slfDoc([slfAutoEntry({ hybrid: true })])).get(SLF_HYBRID_ID)!;
    assert.equal(e.settlement, "auto");
    assert.equal(e.hand_fallback, true);
  });
  it("hand_fallback on a manual slf-imis entry is refused", () => {
    refused(
      one((e) => {
        e["hand_fallback"] = true;
      }),
      [SRC, "hand_fallback"],
    );
  });
});

// ---------------------------------------------------------------- rounds

describe("§20.19 rounds: one request per round, the endpoint itself, for any slot (no slots, no window)", () => {
  const src = () => load(oneAuto()).get(SLF_AUTO_ID)!;
  const reqs = (slot: number) => {
    const s = src();
    const p = parserFor(s);
    assert.ok(p, "auto entry has a parser");
    const iso = (ms: number) => new Date(ms).toISOString().slice(0, 10);
    return p.requests(s, iso(slot - 14 * 86_400_000), iso(slot), slot).map((r) => r.url);
  };
  for (const [label, slot] of [
    ["an hourly slot (2026-12-10 07:00Z)", utc(2026, 12, 10, 7)],
    ["a burst slot (a + 120 min + 15 min)", utc(2026, 12, 10, 9, 15)],
    ["late in the day (23:00Z)", utc(2026, 12, 10, 23)],
    ["a DST day (2027-03-28 01:00Z)", utc(2027, 3, 28, 1)],
  ] as const)
    it(`${label}: exactly [${slfUrl("WFJ2")}]`, () => {
      assert.deepEqual(reqs(slot), [slfUrl("WFJ2")]);
    });
});

// ---------------------------------------------------------------- real config

describe("§20.19 the real sources.yaml and display.yaml", () => {
  const real = loadSources(
    join(ORACLE_ROOT, "sources.yaml"),
    join(ORACLE_ROOT, "sources.lock.json"),
  );
  const slf = [...real.values()].filter(
    (e) => (e.station as unknown as Obj | undefined)?.["network"] === "slf-imis",
  );
  it("every slf-imis entry in sources.yaml follows the attribution, host and endpoint rules", () => {
    for (const e of slf) {
      const code = String((e.station as unknown as Obj)["station_id"]);
      assert.ok(e.name.startsWith("SLF IMIS "), `source ${String(e.id)} name`);
      assert.equal(e.publisher, PUBLISHER, `source ${String(e.id)}`);
      assert.ok(e.url.startsWith("https://www.slf.ch/"), `source ${String(e.id)} url`);
      assert.deepEqual(e.allowed_hosts, [HOST], `source ${String(e.id)}`);
      assert.equal(e.endpoint, slfUrl(code), `source ${String(e.id)}`);
    }
  });
  it(`every display block of an slf-imis source has a station_note ending "${CREDIT}", ≤ 150 characters`, () => {
    const p = join(ORACLE_ROOT, "display.yaml");
    if (!existsSync(p) || slf.length === 0) return;
    const doc = parseYaml(readFileSync(p, "utf8")) as { sources?: Record<string, Obj> };
    for (const e of slf) {
      const d = doc.sources?.[String(e.id)];
      if (d === undefined) continue;
      const note = d["station_note"];
      assert.equal(typeof note, "string", `source ${String(e.id)} has no station_note`);
      assert.ok((note as string).endsWith(CREDIT), `source ${String(e.id)}: ${String(note)}`);
      assert.ok(Array.from(note as string).length <= 150, `source ${String(e.id)}: too long`);
    }
  });
});
