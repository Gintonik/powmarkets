// docs/oracle.md §20.30: the loader rules for a DEPTH_GAIN entry on network `avalanche-canada`.
//  - endpoint exactly https://weather.prod.avalanche.ca/stations/<id>/measurements?fromDate=FROM_ISO&toDate=TO_ISO
//    (avalancheCanadaEndpointFor), allowed_hosts exactly [weather.prod.avalanche.ca]; station_id ^[1-9][0-9]{0,3}$ in
//    quotes; data_tz not allowed; tz one of the service's zones; units cm; day.ends_at <= 09:00;
//  - attribution: name starts with "Avalanche Canada ", publisher exactly "Avalanche Canada", url starts with
//    https://avalanche.ca/;
//  - consent gate: an entry with status recording or enabled needs consent {date, ref} (frozen in the lock); retired
//    does not; consent is refused on a network that is not a consent network;
//  - one live entry per station (whatever the settlement kind); a retired twin is fine;
//  - auto (§20.14.1): engine avalanche-canada-hs@1, field snowHeight; publish_lag_min within R2;
// Base: swobDoc() + the entries of test/helpers/avalanche-canada.ts (90 manual, 590 auto). Each refusal changes one thing.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { parserFor } from "../../src/adapter.ts";
import {
  AVALANCHE_CANADA_TZ,
  CONSENT_NETWORKS,
  NETWORKS,
  loadSources,
  needsConsent,
} from "../../src/sources.ts";
import { lockFor, writeDepthSources, type Doc, type Lock, type Obj } from "../helpers/depth.ts";
import {
  AV_AUTO_ID,
  AV_HYBRID_ID,
  AV_ID,
  CONSENT,
  HOST,
  PARSER,
  PUBLISHER,
  avAutoEntry,
  avDoc,
  avEntry,
  avHybridEntry,
  endpointOf,
} from "../helpers/avalanche-canada.ts";
import { installOfflineFetch } from "../helpers/readers.ts";
import { makeTmpDir } from "../helpers/tmp.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

const dir = makeTmpDir("sources-avalanche-canada");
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
const CONSENT_MSG =
  "avalanche-canada needs the owner's recorded consent (consent: {date, ref}) before it is enabled or recorded (§20.30)";
const one = (edit: (e: Obj) => void = () => {}): Doc => {
  const e = avEntry();
  edit(e);
  return avDoc([e]);
};
const oneAuto = (edit: (e: Obj) => void = () => {}): Doc => {
  const e = avAutoEntry();
  edit(e);
  return avDoc([e]);
};
const st = (e: Obj) => e["station"] as Obj;

describe("§20.30: avalanche-canada DEPTH_GAIN entries load", () => {
  it("manual 90: network avalanche-canada, station 20, units cm, tz America/Vancouver, consent kept", () => {
    const e = load(one()).get(AV_ID);
    assert.ok(e, "entry 90 loaded");
    const s = e.station as unknown as Obj;
    assert.equal(s["network"], "avalanche-canada");
    assert.equal(s["station_id"], "20");
    assert.equal(e.units, "cm");
    assert.equal(e.tz, "America/Vancouver");
    assert.equal(e.endpoint, endpointOf(20));
    assert.deepEqual(e.allowed_hosts, [HOST]);
    assert.deepEqual((e as unknown as Obj)["consent"], CONSENT);
  });
  it("auto 590 loads with engine avalanche-canada-hs@1 and field snowHeight; its parser's requests are the round URL", () => {
    const a = load(avDoc()).get(AV_AUTO_ID);
    assert.ok(a, "entry 590 loaded");
    assert.equal(a.settlement, "auto");
    assert.deepEqual(a.parser, PARSER);
    const p = parserFor(a);
    assert.ok(p);
    const slot = Date.UTC(2026, 11, 5, 19);
    assert.deepEqual(
      p.requests(a, "2026-11-21", "2026-12-05", slot).map((r) => r.url),
      [
        "https://weather.prod.avalanche.ca/stations/20/measurements?fromDate=2026-12-04T07:00:00Z&toDate=2026-12-05T19:00:00Z",
      ],
    );
  });
  it("the hybrid (auto + hand_fallback) loads", () => {
    assert.ok(load(avDoc([avHybridEntry()])).get(AV_HYBRID_ID));
  });
  it("the other depth entries (40, 42, 46) still load beside them", () => {
    const m = load(avDoc());
    assert.ok(m.get(40) && m.get(42) && m.get(46));
  });
  it("every zone of the service's station list is accepted for tz and day.tz; a retired entry needs no consent", () => {
    for (const tz of AVALANCHE_CANADA_TZ)
      assert.ok(
        load(
          one((e) => {
            e["tz"] = tz;
            e["day"] = { tz, ends_at: "08:00", label: "end" };
          }),
        ).get(AV_ID),
        tz,
      );
    assert.ok(
      load(
        one((e) => {
          e["status"] = "retired";
          Reflect.deleteProperty(e, "consent");
        }),
      ).get(AV_ID),
    );
  });
  it("station ids 1, 20, 159, 9999 load; the id is part of the endpoint", () => {
    for (const sid of ["1", "20", "159", "9999"])
      assert.ok(load(avDoc([avEntry({ sid })])).get(AV_ID), sid);
  });
});

describe("§20.30: the network table pins host, engine and field", () => {
  it("NETWORKS['avalanche-canada'] is the host, avalanche-canada-hs@1 and snowHeight", () => {
    assert.deepEqual(NETWORKS["avalanche-canada"], {
      host: HOST,
      engine: "avalanche-canada-hs@1",
      field: "snowHeight",
    });
  });
  it("it is a consent network (needsConsent), listed in CONSENT_NETWORKS", () => {
    assert.ok(needsConsent("avalanche-canada"));
    assert.ok(CONSENT_NETWORKS.includes("avalanche-canada"));
  });
  it("an auto entry with another engine, a bad extract field, or another host is refused", () => {
    refused(
      oneAuto((e) => {
        e["parser"] = { engine: "arpav-hs@1", extract: { field: "snowHeight" } };
      }),
      ["needs the engine avalanche-canada-hs@1"],
    );
    refused(
      oneAuto((e) => {
        e["parser"] = { engine: "avalanche-canada-hs@1", extract: { field: "newSnow" } };
      }),
      [/extract|field/],
    );
    refused(
      oneAuto((e) => {
        e["allowed_hosts"] = ["data.avalanche.example.org"];
        e["endpoint"] = endpointOf(20).replace(HOST, "data.avalanche.example.org");
      }),
      ["pinned to host weather.prod.avalanche.ca"],
    );
  });
});

describe("§20.30: refusals, one change each", () => {
  it("endpoint: not exactly the template (a window, another id, http, a path)", () => {
    for (const bad of [
      endpointOf(20).replace("FROM_ISO", "2026-12-04T11:00:00Z"),
      endpointOf(21),
      endpointOf(20).replace("https:", "http:"),
      endpointOf(20).replace("/measurements", "/measurement"),
      `${endpointOf(20)}&x=1`,
      "https://weather.prod.avalanche.ca/stations",
      `https://weather.prod.avalanche.ca/stations/20/measurements`,
    ])
      refused(
        one((e) => {
          e["endpoint"] = bad;
        }),
        [/endpoint/],
      );
  });
  it("allowed_hosts: the site and the web API of Avalanche Canada are never fetched (named in the refusal)", () => {
    for (const h of ["avalanche.ca", "www.avalanche.ca", "api.avalanche.ca"])
      refused(
        one((e) => {
          e["allowed_hosts"] = [HOST, h];
        }),
        ["never fetched", h],
      );
  });
  it("allowed_hosts: not exactly [weather.prod.avalanche.ca]", () => {
    for (const hosts of [[], [HOST, "avalanche.ca"], ["avalanche.ca"]])
      refused(
        one((e) => {
          e["allowed_hosts"] = hosts;
        }),
        [/allowed_hosts/],
      );
  });
  it("station_id: leading zero, 0, 5 digits, letters, a number instead of text", () => {
    for (const sid of ["020", "0", "10000", "2x", "", " 20"])
      refused(
        one((e) => {
          st(e)["station_id"] = sid; // the endpoint stays valid: the id rule is what refuses
        }),
        [/station_id/],
      );
    refused(
      one((e) => {
        st(e)["station_id"] = 20;
      }),
      [/station_id/],
    );
  });
  it("data_tz is not allowed", () => {
    refused(
      one((e) => {
        st(e)["data_tz"] = "Etc/GMT+8";
      }),
      ["data_tz", "avalanche-canada"],
    );
  });
  it("name, publisher, url: attribution is exact", () => {
    refused(
      one((e) => {
        e["name"] = "Blowdown Mid (20)";
      }),
      ['"Avalanche Canada "', "§20.30"],
    );
    refused(
      one((e) => {
        e["name"] = "Avalanche Canada";
      }),
      ['"Avalanche Canada "'],
    );
    for (const p of ["avalanche canada", "Avalanche Canada ", "BC MoTI", `${PUBLISHER}.`])
      refused(
        one((e) => {
          e["publisher"] = p;
        }),
        [`"${PUBLISHER}"`],
      );
    for (const u of ["https://www.avalanche.ca/x", "https://example.org/", "http://avalanche.ca/"])
      refused(
        one((e) => {
          e["url"] = u;
        }),
        [/url/],
      );
  });
  it("units must be cm; tz and day.tz must be a zone of the service's list; ends_at 03:00..08:00", () => {
    refused(
      one((e) => {
        e["units"] = "in";
      }),
      ["units", "cm"],
    );
    refused(
      one((e) => {
        e["tz"] = "America/Denver";
        e["day"] = { tz: "America/Denver", ends_at: "08:00", label: "end" };
      }),
      ["tz", "avalanche-canada"],
    );
    refused(
      one((e) => {
        e["day"] = { tz: "America/Vancouver", ends_at: "09:30", label: "end" };
      }),
      ["ends_at", "08:00"],
    );
    refused(
      one((e) => {
        e["day"] = { tz: "America/Vancouver", ends_at: "08:01", label: "end" };
      }),
      ["ends_at", "08:00", "previous day"],
    );
    for (const at of ["00:00", "00:30"])
      refused(
        one((e) => {
          e["day"] = { tz: "America/Vancouver", ends_at: at, label: "end" };
        }),
        ["ends_at", "03:00", "08:00"],
      );
    for (const at of ["08:00", "07:30", "06:00", "03:00"])
      assert.ok(
        load(
          one((e) => {
            e["day"] = { tz: "America/Vancouver", ends_at: at, label: "end" };
          }),
        ).get(AV_ID),
        at,
      );
  });
  it("auto: publish_lag_min is required and within 120..2160", () => {
    refused(
      oneAuto((e) => {
        Reflect.deleteProperty(e, "publish_lag_min");
      }),
      ["publish_lag_min"],
    );
    refused(
      oneAuto((e) => {
        e["publish_lag_min"] = 60;
      }),
      ["publish_lag_min"],
    );
  });
});

describe("§20.30: the consent gate", () => {
  it("enabled, recording and an auto twin without consent are refused with the exact wording", () => {
    for (const status of ["enabled", "recording"])
      refused(
        one((e) => {
          e["status"] = status;
          Reflect.deleteProperty(e, "consent");
        }),
        [CONSENT_MSG],
      );
    refused(
      oneAuto((e) => {
        Reflect.deleteProperty(e, "consent");
      }),
      [CONSENT_MSG],
    );
  });
  it("consent must be {date, ref}: a bad date, an extra key, an empty ref are refused", () => {
    for (const c of [
      { date: "2026-02-30", ref: "x" },
      { date: "05.12.2026", ref: "x" },
      { date: "2026-12-05" },
      { date: "2026-12-05", ref: "x", by: "y" },
    ])
      refused(
        one((e) => {
          e["consent"] = c;
        }),
        [/consent/],
      );
  });
  it("consent on a network that is not a consent network is refused (bc-asws, eccc-swob); the lock freezes it", () => {
    const d = avDoc();
    const swob = d.sources.find((s) => s["id"] === 46);
    assert.ok(swob);
    swob["consent"] = CONSENT;
    refused(d, ["consent", "avalanche-canada"]);
    // the recorded consent is part of the lock hash: changing it without a new lock is refused
    const doc = avDoc([avAutoEntry()]);
    const lock = lockFor(doc);
    const e2 = avAutoEntry();
    e2["consent"] = { date: "2026-12-06", ref: "granted to the owner, 2026-12-05" };
    refused(avDoc([e2]), [/lock/i], lock);
  });
});

describe("§20.30: one live entry per station", () => {
  it("a manual and an auto entry on station 20 are refused whatever the order", () => {
    refused(avDoc([avEntry(), avAutoEntry()]), ["already used", "whatever the settlement kind"]);
    refused(avDoc([avAutoEntry(), avEntry()]), ["already used"]);
    refused(avDoc([avAutoEntry(), avHybridEntry()]), ["already used"]);
  });
  it("a retired twin, or another station, is fine", () => {
    assert.ok(load(avDoc([avEntry({ status: "retired", consent: null }), avAutoEntry()])));
    const m = load(avDoc([avEntry(), avAutoEntry({ id: 592, sid: "21" })]));
    assert.ok(m.get(AV_ID) && m.get(592));
  });
});

describe("§20.30: at most 10 live entries (the consent covers 5-10 stations)", () => {
  const many = (n: number, o: { status?: string } = {}): Obj[] =>
    Array.from({ length: n }, (_, i) =>
      avAutoEntry({
        id: 600 + i,
        sid: String(30 + i),
        ...(o.status === undefined ? {} : { status: o.status }),
      }),
    );
  it("10 non-retired entries load", () => {
    assert.equal(load(avDoc(many(10))).size >= 10, true);
  });
  it("the 11th is refused, whatever its settlement kind, and the message names the cap", () => {
    const msg = refused(avDoc(many(11)), ["11", "at most 10", "avalanche-canada"]);
    assert.ok(msg.includes("§20.30"), msg);
    refused(avDoc([...many(10), avEntry({ id: 700, sid: "99" })]), ["at most 10"]);
  });
  it("retired entries do not count; a recording entry does", () => {
    const retired = Array.from({ length: 3 }, (_, i) =>
      avAutoEntry({ id: 700 + i, sid: String(70 + i), status: "retired", consent: null }),
    );
    assert.ok(load(avDoc([...retired, ...many(10)])));
    refused(avDoc([...many(10), avAutoEntry({ id: 710, sid: "80", status: "recording" })]), [
      "at most 10",
    ]);
  });
});
