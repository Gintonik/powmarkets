// docs/oracle.md §20.24: the loader rules for a DEPTH_GAIN entry on network `lwd-bayern`.
//  - endpoint exactly https://api-la-dok.bayern.de/public/weatherWeb/<id> (lwdBayernEndpointFor), allowed_hosts exactly
//    [api-la-dok.bayern.de]; station_id ^[1-9][0-9]{0,2}$; data_tz not allowed; tz Europe/Berlin; units cm;
//    day.ends_at <= 09:00;
//  - attribution: name starts with "Lawinenwarndienst Bayern ", publisher exactly "Lawinenwarndienst Bayern", url
//    starts with https://lawinenwarndienst.bayern.de/;
//  - consent gate: an entry with status recording or enabled needs consent {date, ref} (frozen in the lock); retired
//    does not; consent is also allowed on nwac but on no other network;
//  - auto (§20.14.1): engine lwd-bayern-hs@1, field HS; publish_lag_min within R2; one request per round, the fixed URL;
//  - no lwd-bayern entry in the real sources.yaml in this change.
// Base: swobDoc() + the entries of test/helpers/lwd-bayern.ts (80 manual, 580 auto). Each refusal changes one thing.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { parserFor } from "../../src/adapter.ts";
import { loadSources, lockHash } from "../../src/sources.ts";
import { lockFor, writeDepthSources, type Doc, type Lock, type Obj } from "../helpers/depth.ts";
import {
  CONSENT,
  HOST,
  LWD_AUTO_ID,
  LWD_HYBRID_ID,
  LWD_ID,
  PARSER,
  PUBLISHER,
  lwdAutoEntry,
  lwdDoc,
  lwdEntry,
  lwdHybridEntry,
  urlOf,
  utc,
} from "../helpers/lwd-bayern.ts";
import { ORACLE_ROOT } from "../helpers/paths.ts";
import { installOfflineFetch } from "../helpers/readers.ts";
import { makeTmpDir } from "../helpers/tmp.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

const dir = makeTmpDir("sources-lwd-bayern");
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
const SRC = /source 80\b/;
const SRC_AUTO = /source 580\b/;
const CONSENT_MSG =
  "lwd-bayern needs the owner's recorded consent (consent: {date, ref}) before it is enabled or recorded (§20.24)";
const one = (edit: (e: Obj) => void = () => {}): Doc => {
  const e = lwdEntry();
  edit(e);
  return lwdDoc([e]);
};
const oneAuto = (edit: (e: Obj) => void = () => {}): Doc => {
  const e = lwdAutoEntry();
  edit(e);
  return lwdDoc([e]);
};
const st = (e: Obj) => e["station"] as Obj;

// ---------------------------------------------------------------- loads

describe("§20.24: lwd-bayern DEPTH_GAIN entries load", () => {
  it("manual 80: network lwd-bayern, station 2, units cm, tz Europe/Berlin, consent kept", () => {
    const e = load(one()).get(LWD_ID);
    assert.ok(e, "entry 80 loaded");
    const s = e.station as unknown as Obj;
    assert.equal(s["network"], "lwd-bayern");
    assert.equal(s["station_id"], "2");
    assert.equal((e as unknown as Obj)["units"], "cm");
    assert.equal(e.tz, "Europe/Berlin");
    assert.equal(e.endpoint, urlOf(2));
    assert.deepEqual(e.allowed_hosts, [HOST]);
    assert.deepEqual((e as unknown as Obj)["consent"], CONSENT);
  });
  it("auto 580 loads (on its own: one source per station); 580 is auto with lwd-bayern-hs@1 / HS", () => {
    const m = load(lwdDoc());
    const a = m.get(LWD_AUTO_ID);
    assert.ok(a, "entry 580 loaded");
    assert.equal(a.settlement, "auto");
    assert.deepEqual(a.parser, PARSER);
  });
  it("the other depth entries (40, 42, 46) still load beside them", () => {
    const m = load(lwdDoc());
    assert.ok(m.get(40) && m.get(42) && m.get(46));
  });
  for (const [sid, id] of [
    ["8", 82],
    ["14", 84],
  ] as const)
    it(`station ${sid} (Fellhorn / Schneibsteinhaus) loads too`, () => {
      const e = load(lwdDoc([lwdEntry({ id, sid })])).get(id);
      assert.equal((e!.station as unknown as Obj)["station_id"], sid);
    });
});

// ---------------------------------------------------------------- endpoint and host

describe("§20.24 endpoint: exactly the station's URL (lwdBayernEndpointFor), no query", () => {
  const variants: [string, (u: string) => string][] = [
    ["another station's id (8)", (u) => u.replace(/\/2$/, "/8")],
    ["a trailing slash", (u) => `${u}/`],
    ["a query string", (u) => `${u}?x=1`],
    ["a fragment", (u) => `${u}#a`],
    ["the scheme http:", (u) => u.replace("https://", "http://")],
    ["another host (www.)", (u) => u.replace("https://api-la-dok", "https://www.api-la-dok")],
    ["the site host", (u) => u.replace("api-la-dok", "lawinenwarndienst")],
    ["another path (weatherstations)", (u) => u.replace("weatherWeb", "weatherstations")],
    ["the list path (all)", (u) => u.replace("weatherWeb/2", "weatherstations/all")],
    ["a leading-zero id", (u) => u.replace(/\/2$/, "/02")],
    ["a port", (u) => u.replace(".de/", ".de:443/")],
    ["a placeholder", (u) => u.replace(/\/2$/, "/FROM_DATE")],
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
        e["endpoint"] = urlOf(8);
      }),
      [SRC_AUTO],
    );
  });
  for (const hosts of [
    ["www.api-la-dok.bayern.de"],
    [HOST, "lawinenwarndienst.bayern.de"],
    ["API-LA-DOK.BAYERN.DE"],
    [],
    ["lawinenwarndienst.bayern.de"],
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

// ---------------------------------------------------------------- station id, data_tz, tz, units, day

describe("§20.24 station.station_id: the service's id ^[1-9][0-9]{0,2}$", () => {
  for (const sid of ["1", "2", "14", "20", "99", "999"])
    it(`${sid} is accepted`, () => {
      const d = one((e) => {
        st(e)["station_id"] = sid;
        e["endpoint"] = urlOf(sid);
      });
      assert.equal((load(d).get(LWD_ID)!.station as unknown as Obj)["station_id"], sid);
    });
  for (const sid of ["0", "02", "1000", "a", "1a", " 2", "2 ", "-1", "2.0", ""])
    it(`${JSON.stringify(sid)} is refused`, () => {
      refused(
        one((e) => {
          st(e)["station_id"] = sid;
          e["endpoint"] = `https://${HOST}/public/weatherWeb/${sid}`;
        }),
        [SRC],
      );
    });
  it("a station id as a YAML number (2) is refused", () => {
    refused(
      one((e) => {
        st(e)["station_id"] = 2;
      }),
      [SRC],
    );
  });
  it("changing the station id under the old lock is refused", () => {
    const d = one();
    const lock = lockFor(d);
    const e = d.sources.find((x) => x["id"] === LWD_ID)!;
    st(e)["station_id"] = "8";
    e["endpoint"] = urlOf(8);
    refused(d, [SRC], lock);
  });
});

describe("§20.24 time zone, units, day end", () => {
  for (const tz of ["Etc/GMT-1", "Europe/Berlin", "UTC", "Etc/GMT+0"])
    it(`station.data_tz ${tz} is refused (the clock is fixed in the reader)`, () => {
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
  for (const tz of ["Europe/Vienna", "Europe/Zurich", "Europe/Rome", "UTC"])
    it(`tz ${tz} (not Europe/Berlin) is refused`, () => {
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
  for (const t of ["07:00", "08:00", "09:00"])
    it(`day.ends_at ${t} is accepted (the 13:00 slot reaches anchor + 120 min)`, () => {
      assert.ok(
        load(
          one((e) => {
            (e["day"] as Obj)["ends_at"] = t;
          }),
        ).get(LWD_ID),
      );
    });
  for (const t of ["09:01", "10:00", "12:00", "23:00"])
    it(`day.ends_at ${t} is refused (later than 09:00)`, () => {
      refused(
        one((e) => {
          (e["day"] as Obj)["ends_at"] = t;
        }),
        [SRC, "09:00"],
      );
    });
});

// ---------------------------------------------------------------- attribution

describe("§20.24 attribution: name, publisher, url", () => {
  it("control: the entry's name, publisher and url load as written", () => {
    const e = load(one()).get(LWD_ID)!;
    assert.equal(e.name, "Lawinenwarndienst Bayern Osterfelder (2)");
    assert.equal((e as unknown as Obj)["publisher"], PUBLISHER);
    assert.ok(e.url.startsWith("https://lawinenwarndienst.bayern.de/"), e.url);
  });
  for (const name of [
    "Osterfelder",
    "Lawinenwarndienst Osterfelder",
    "Lawinenwarndienst Bayern",
    "lawinenwarndienst Bayern Osterfelder",
    "Lawinenwarndienst bayern Osterfelder",
    "LWD Bayern Osterfelder",
    "Lawinenwarndienst-Bayern Osterfelder",
    "Lawinenwarndienst BayernOsterfelder",
    " Lawinenwarndienst Bayern Osterfelder",
    "Osterfelder Lawinenwarndienst Bayern",
  ])
    it(`name ${JSON.stringify(name)} is refused`, () => {
      refused(
        one((e) => {
          e["name"] = name;
        }),
        [SRC],
      );
    });
  it('the auto entry with a name without "Lawinenwarndienst Bayern " is refused too', () => {
    refused(
      oneAuto((e) => {
        e["name"] = "Osterfelder";
      }),
      [SRC_AUTO],
    );
  });
  for (const publisher of [
    "Lawinenwarndienst Bayern ",
    "lawinenwarndienst bayern",
    "Lawinenwarndienst Bayern (LfU)",
    "Bayerisches Landesamt für Umwelt",
    "LfU",
    "Lawinenwarndienst",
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
    "http://lawinenwarndienst.bayern.de/webclient/weather-station/2",
    "https://lawinenwarndienst.bayern.de",
    "https://www.lawinenwarndienst.bayern.de/",
    "https://lawinenwarndienst.bayern.de.example.org/",
    "https://api-la-dok.bayern.de/public/weatherWeb/2",
    "https://www.lfu.bayern.de/",
    "https://example.org/https://lawinenwarndienst.bayern.de/",
  ])
    it(`url ${url} is refused`, () => {
      refused(
        one((e) => {
          e["url"] = url;
        }),
        [SRC],
      );
    });
  it("url https://lawinenwarndienst.bayern.de/ (the site's root) is accepted", () => {
    const e = load(
      one((x) => {
        x["url"] = "https://lawinenwarndienst.bayern.de/";
      }),
    ).get(LWD_ID)!;
    assert.equal(e.url, "https://lawinenwarndienst.bayern.de/");
  });
  it("changing the name under the old lock is refused (the name is credited in records)", () => {
    const d = one();
    const lock = lockFor(d);
    d.sources.find((x) => x["id"] === LWD_ID)!["name"] = "Lawinenwarndienst Bayern Other (2)";
    refused(d, [SRC], lock);
  });
});

// ---------------------------------------------------------------- consent gate

describe("§20.24 consent gate in the loader", () => {
  it("an enabled lwd-bayern entry without consent is refused with the spec message", () => {
    refused(lwdDoc([lwdEntry({ consent: null })]), [SRC, CONSENT_MSG]);
  });
  it("an enabled AUTO lwd-bayern entry without consent is refused with the spec message", () => {
    refused(lwdDoc([lwdAutoEntry({ consent: null })]), [SRC_AUTO, CONSENT_MSG]);
  });
  it("consent: null is refused like no consent", () => {
    refused(
      one((e) => {
        e["consent"] = null;
      }),
      [SRC, "consent"],
    );
  });
  it("a RECORDING entry without consent is refused with the spec message", () => {
    refused(lwdDoc([lwdEntry({ consent: null, status: "recording" })]), [SRC, CONSENT_MSG]);
  });
  it("a RECORDING auto entry without consent is refused with the spec message", () => {
    const e = lwdAutoEntry({ consent: null, status: "recording" });
    refused(lwdDoc([e]), [SRC_AUTO, CONSENT_MSG]);
  });
  it("a recording entry WITH consent loads (control)", () => {
    assert.ok(load(lwdDoc([lwdEntry({ status: "recording" })])).get(LWD_ID));
  });
  it("a RETIRED entry without consent loads (it no longer fetches)", () => {
    const e = load(lwdDoc([lwdEntry({ consent: null, status: "retired" })])).get(LWD_ID);
    assert.equal(e?.status, "retired");
  });
  for (const [label, consent] of [
    ["no date", { ref: "granted by phone" }],
    ["no ref", { date: "2026-12-04" }],
    ["an impossible date", { date: "2026-02-30", ref: "x" }],
    ["a date with time", { date: "2026-12-04T10:00:00Z", ref: "x" }],
    ["an empty ref", { date: "2026-12-04", ref: "" }],
    ["a 201-character ref", { date: "2026-12-04", ref: "x".repeat(201) }],
    ["an extra key", { date: "2026-12-04", ref: "x", by: "owner" }],
    ["consent a string", "yes"],
    ["consent true", true],
    ["consent an empty object", {}],
  ] as const)
    it(`consent with ${label} is refused`, () => {
      refused(
        one((e) => {
          e["consent"] = structuredClone(consent);
        }),
        [SRC, "consent"],
      );
    });
  it("a 200-character ref is accepted", () => {
    const e = load(
      one((x) => {
        x["consent"] = { date: CONSENT.date, ref: "r".repeat(200) };
      }),
    ).get(LWD_ID)!;
    assert.equal(((e as unknown as Obj)["consent"] as Obj)["ref"], "r".repeat(200));
  });
  it("consent on an entry of another network (SWOB 46) is still refused", () => {
    const d = lwdDoc([]);
    d.sources.find((x) => x["id"] === 46)!["consent"] = structuredClone(CONSENT);
    refused(d, [/source 46\b/, "consent"]);
  });
});

describe("§20.24 consent is frozen: it is in the lock", () => {
  it("the lock hash of an entry changes with consent.ref and consent.date", () => {
    const a = lwdEntry();
    const b = lwdEntry({ consent: { date: CONSENT.date, ref: "another place" } });
    const c = lwdEntry({ consent: { date: "2026-12-11", ref: CONSENT.ref } });
    const n = lwdEntry({ consent: null });
    assert.notEqual(lockHash(a), lockHash(b));
    assert.notEqual(lockHash(a), lockHash(c));
    assert.notEqual(lockHash(a), lockHash(n));
  });
  it("changing consent.ref or consent.date under the old lock is refused", () => {
    for (const [k, v] of [
      ["ref", "changed later"],
      ["date", "2026-12-11"],
    ] as const) {
      const d = one();
      const lock = lockFor(d);
      (d.sources.find((x) => x["id"] === LWD_ID)!["consent"] as Obj)[k] = v;
      refused(d, [SRC], lock);
    }
  });
});

// ---------------------------------------------------------------- one live entry per station and client

describe("§20.24 a consent network has one non-retired entry per station, whatever the settlement kind", () => {
  it("two auto entries on station 2 are refused (the checker cap is per source, so it must mean per station)", () => {
    refused(lwdDoc([lwdAutoEntry(), lwdAutoEntry({ id: 590 })]), [
      /source 590\b/,
      "already used by source 580",
    ]);
  });
  it("two manual entries on station 2 are refused", () => {
    refused(lwdDoc([lwdEntry(), lwdEntry({ id: 90 })]), [
      /source 90\b/,
      "already used by source 80",
    ]);
  });
  it("a recording entry and an enabled one on the same station are refused too", () => {
    refused(lwdDoc([lwdAutoEntry(), lwdAutoEntry({ id: 590, status: "recording" })]), [
      /source 590\b/,
    ]);
  });
  it("a manual entry and its auto twin on one station are refused (the recorder fetches both: the consent allows one source)", () => {
    refused(lwdDoc([lwdEntry(), lwdAutoEntry()]), [
      "source 580:",
      "already used by source 80",
      "whatever the settlement kind",
    ]);
    refused(lwdDoc([lwdAutoEntry(), lwdEntry()]), ["already used by source 580"]);
  });
  it("a retired entry does not count; another station is fine", () => {
    assert.ok(
      load(lwdDoc([lwdAutoEntry(), lwdAutoEntry({ id: 590, status: "retired" })])).get(590),
    );
    assert.ok(load(lwdDoc([lwdAutoEntry(), lwdAutoEntry({ id: 591, sid: "8" })])).get(591));
  });
});

// ---------------------------------------------------------------- auto

describe("§20.24 auto entry (§20.14.1): engine and field pinned, lag within R2", () => {
  for (const [label, parser] of [
    ["engine snotel-hourly-depth@1", { engine: "snotel-hourly-depth@1", extract: { field: "HS" } }],
    ["engine nwac-snow-depth@1", { engine: "nwac-snow-depth@1", extract: { field: "HS" } }],
    ["engine suedtirol-hs@1", { engine: "suedtirol-hs@1", extract: { field: "HS" } }],
    [
      "the display parser depth-lwd-bayern@1",
      { engine: "depth-lwd-bayern@1", extract: { field: "HS" } },
    ],
    ["field HN", { engine: "lwd-bayern-hs@1", extract: { field: "HN" } }],
    ["field hs", { engine: "lwd-bayern-hs@1", extract: { field: "hs" } }],
    ["an extra extract key", { engine: "lwd-bayern-hs@1", extract: { field: "HS", unit: "cm" } }],
  ] as const)
    it(`${label} is refused`, () => {
      refused(
        oneAuto((e) => {
          e["parser"] = structuredClone(parser);
        }),
        [SRC_AUTO],
      );
    });
  it("lwd-bayern-hs@1 on another network's entry (SWOB 46 twin) is refused", () => {
    const d = lwdDoc([]);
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
        load(oneAuto((e) => (e["publish_lag_min"] = lag))).get(LWD_AUTO_ID)!.publish_lag_min,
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

describe("§20.24 auto entry: one request per round, the fixed station URL", () => {
  it("every slot gives exactly [the station URL]", () => {
    const s = load(lwdDoc()).get(LWD_AUTO_ID)!;
    const p = parserFor(s);
    assert.ok(p, "auto entry has a parser");
    for (const slot of [
      utc(2026, 12, 4, 10),
      utc(2026, 12, 4, 12),
      utc(2026, 12, 3, 23),
      utc(2027, 3, 28, 10),
    ]) {
      const iso = (ms: number) => new Date(ms).toISOString().slice(0, 10);
      assert.deepEqual(
        p.requests(s, iso(slot - 14 * 86_400_000), iso(slot), slot).map((r) => r.url),
        [urlOf(2)],
      );
    }
  });
});

// ---------------------------------------------------------------- hybrid (§20.15)

describe("§20.24 hand_fallback (§20.15) on lwd-bayern", () => {
  it("an auto entry with hand_fallback: true loads (hybrid accepted)", () => {
    const e = load(lwdDoc([lwdHybridEntry()])).get(LWD_HYBRID_ID);
    assert.ok(e, "entry 581 loaded");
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

describe("§20.24 the real sources.yaml", () => {
  it("loads, and every lwd-bayern entry in it (none in this change) follows the rules", () => {
    const real = loadSources(
      join(ORACLE_ROOT, "sources.yaml"),
      join(ORACLE_ROOT, "sources.lock.json"),
    );
    for (const [id, e] of real) {
      const s = e.station as unknown as Obj | undefined;
      if (s?.["network"] !== "lwd-bayern") continue;
      assert.deepEqual(e.allowed_hosts, [HOST], `source ${String(id)}`);
      assert.equal((e as unknown as Obj)["publisher"], PUBLISHER, `source ${String(id)}`);
      assert.ok(e.name.startsWith("Lawinenwarndienst Bayern "), `source ${String(id)}`);
      assert.ok((e as unknown as Obj)["consent"] !== undefined, `source ${String(id)} has consent`);
    }
  });
});
