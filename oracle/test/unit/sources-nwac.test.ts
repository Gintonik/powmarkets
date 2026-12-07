// docs/oracle.md §20.18: the loader rules for a DEPTH_GAIN entry on network `nwac`.
//  - station.nwac_id required: the integer NWAC uses (stid), 1–9999, no leading zeros;
//  - allowed_hosts exactly [nwac.us]; data_tz not allowed (times are UTC ms; `tz` gives the anchors);
//  - consent gate (frozen source key, in the lock): consent: {date: "YYYY-MM-DD", ref: "<text 1-200>"}; an enabled
//    nwac entry without it is refused with "nwac needs the owner's recorded written consent (consent: {date, ref})
//    before it is enabled or recorded (§20.18)";
//  - auto entries (§20.14.1) take the nwac engine; their requests derive from the slot (to = slot floored to the
//    hour, from = to − 32 h);
//  - no nwac entry without consent in the real sources.yaml.
// Base: swobDoc() + the nwac entries of test/helpers/nwac.ts (60 manual, 560 auto). Each refusal changes one thing.
// Written from the spec only. ASSUMED: the entry shape in helpers/nwac.ts (station_id "27" kept beside nwac_id 27;
// endpoint = the §20.18 URL with FROM_ISO/TO_ISO tokens; auto engine and field as NWAC_PARSER there).
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { parserFor } from "../../src/adapter.ts";
import { loadSources, lockHash } from "../../src/sources.ts";
import { lockFor, writeDepthSources, type Doc, type Lock, type Obj } from "../helpers/depth.ts";
import {
  CONSENT,
  NWAC_AUTO_ID,
  NWAC_ID,
  nwacAutoEntry,
  nwacDoc,
  nwacEntry,
  nwacUrlAt,
  utc,
} from "../helpers/nwac.ts";
import { ORACLE_ROOT } from "../helpers/paths.ts";
import { installOfflineFetch } from "../helpers/readers.ts";
import { makeTmpDir } from "../helpers/tmp.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

const dir = makeTmpDir("sources-nwac");
const CONSENT_MSG =
  "nwac needs the owner's recorded written consent (consent: {date, ref}) before it is enabled or recorded (§20.18)";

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
const SRC = /source 60\b/;
/** A doc with only the manual entry 60, after `edit`. */
const one = (edit: (e: Obj) => void = () => {}): Doc => {
  const e = nwacEntry();
  edit(e);
  return nwacDoc([e]);
};
const st = (e: Obj) => e["station"] as Obj;

// ---------------------------------------------------------------- loads

describe("§20.18: an nwac DEPTH_GAIN entry with consent loads", () => {
  it("manual entry 60: network nwac, nwac_id 27, units in, tz America/Los_Angeles, consent kept", () => {
    const e = load(one()).get(NWAC_ID);
    assert.ok(e, "entry 60 loaded");
    const s = e.station as unknown as Obj;
    assert.equal(s["network"], "nwac");
    assert.equal(s["nwac_id"], 27);
    assert.equal((e as unknown as Obj)["metric"], "DEPTH_GAIN");
    assert.equal((e as unknown as Obj)["units"], "in");
    assert.equal(e.tz, "America/Los_Angeles");
    assert.deepEqual((e as unknown as Obj)["consent"], CONSENT);
  });
  it("manual 60 and auto 560 load together; 560 is settlement auto", () => {
    const m = load(nwacDoc());
    assert.ok(m.get(NWAC_ID));
    assert.equal(m.get(NWAC_AUTO_ID)?.settlement, "auto");
  });
  it("the other depth entries (40, 42, 46) still load beside them", () => {
    const m = load(nwacDoc());
    assert.ok(m.get(40) && m.get(42) && m.get(46));
  });
});

// ---------------------------------------------------------------- attribution

describe('§20.18 Attribution: name starts with "NWAC ", url on nwac.us', () => {
  it('"NWAC Crystal - Green Valley" loads (control; also the auto twin 560)', () => {
    const m = load(nwacDoc());
    assert.equal(m.get(NWAC_ID)?.name, "NWAC Crystal - Green Valley");
    assert.equal(m.get(NWAC_AUTO_ID)?.name, "NWAC Crystal - Green Valley");
  });
  for (const name of [
    "Crystal - Green Valley",
    "Northwest Avalanche Center Crystal - Green Valley",
    "nwac Crystal - Green Valley",
    "Nwac Crystal - Green Valley",
    "NWACCrystal - Green Valley",
    "NWAC-Crystal - Green Valley",
    " NWAC Crystal - Green Valley",
    "Crystal NWAC Green Valley",
  ])
    it(`name ${JSON.stringify(name)} is refused`, () => {
      refused(
        one((e) => {
          e["name"] = name;
        }),
        [SRC, "name"],
      );
    });
  it('the auto entry with a name without "NWAC " is refused too', () => {
    const e = nwacAutoEntry();
    e["name"] = "Crystal - Green Valley";
    refused(nwacDoc([e]), [/source 560\b/, "name"]);
  });
  for (const url of [
    "https://www.crystalmountainresort.com/the-mountain/mountain-report",
    "https://example.org/nwac.us/weather/",
    "https://nwac.us.example.org/weather/",
  ])
    it(`url ${url} (not on nwac.us) is refused`, () => {
      refused(
        one((e) => {
          e["url"] = url;
        }),
        [SRC, "url"],
      );
    });
  it("changing the name under the old lock is refused (the name is credited in records)", () => {
    const d = one();
    const lock = lockFor(d);
    d.sources.find((x) => x["id"] === NWAC_ID)!["name"] = "NWAC Crystal - Campbell Basin";
    refused(d, [SRC], lock);
  });
});

// ---------------------------------------------------------------- consent gate

describe("§20.18 consent gate in the loader", () => {
  it("an enabled nwac entry without consent is refused with the spec message", () => {
    refused(nwacDoc([nwacEntry({ consent: null })]), [SRC, CONSENT_MSG]);
  });
  it("an enabled AUTO nwac entry without consent is refused with the spec message", () => {
    refused(nwacDoc([nwacAutoEntry({ consent: null })]), [/source 560\b/, CONSENT_MSG]);
  });
  it("consent: null is refused like no consent", () => {
    refused(
      one((e) => {
        e["consent"] = null;
      }),
      [SRC, "consent"],
    );
  });
  // §20.18 "Consent applies to every status that fetches": recording and enabled need consent; retired does not.
  it("a RECORDING nwac entry without consent is refused with the spec message", () => {
    refused(nwacDoc([nwacEntry({ consent: null, status: "recording" })]), [SRC, CONSENT_MSG]);
  });
  it("a RECORDING auto nwac entry without consent is refused with the spec message", () => {
    const e = nwacAutoEntry({ consent: null });
    e["status"] = "recording";
    refused(nwacDoc([e]), [/source 560\b/, CONSENT_MSG]);
  });
  it("a recording nwac entry WITH consent loads (control)", () => {
    const e = load(nwacDoc([nwacEntry({ status: "recording" })])).get(NWAC_ID);
    assert.equal(e?.status, "recording");
  });
  it("a RETIRED nwac entry without consent loads (it no longer fetches)", () => {
    const e = load(nwacDoc([nwacEntry({ consent: null, status: "retired" })])).get(NWAC_ID);
    assert.ok(e, "retired entry 60 loaded");
    assert.equal(e.status, "retired");
  });
  for (const [label, consent] of [
    ["date in another form (2026/12/10)", { date: "2026/12/10", ref: CONSENT.ref }],
    ["date not a real day (2026-13-01)", { date: "2026-13-01", ref: CONSENT.ref }],
    ["date not a real day (2026-02-30)", { date: "2026-02-30", ref: CONSENT.ref }],
    ["date as a number (20261210)", { date: 20261210, ref: CONSENT.ref }],
    ["date empty", { date: "", ref: CONSENT.ref }],
    ["no date", { ref: CONSENT.ref }],
    ["ref empty", { date: CONSENT.date, ref: "" }],
    ["ref 201 characters", { date: CONSENT.date, ref: "x".repeat(201) }],
    ["ref a number", { date: CONSENT.date, ref: 42 }],
    ["no ref", { date: CONSENT.date }],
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
  for (const [label, ref] of [
    ["1 character", "x"],
    ["200 characters", "y".repeat(200)],
  ] as const)
    it(`ref of ${label} is accepted`, () => {
      const e = load(
        one((x) => {
          x["consent"] = { date: CONSENT.date, ref };
        }),
      ).get(NWAC_ID)!;
      assert.equal(((e as unknown as Obj)["consent"] as Obj)["ref"], ref);
    });
});

describe("§20.18 consent is frozen: it is in the lock", () => {
  it("the lock hash of an entry changes with consent.ref and consent.date", () => {
    const a = nwacEntry();
    const b = nwacEntry({ consent: { date: CONSENT.date, ref: "another place" } });
    const c = nwacEntry({ consent: { date: "2026-12-11", ref: CONSENT.ref } });
    const n = nwacEntry({ consent: null });
    assert.notEqual(lockHash(a), lockHash(b));
    assert.notEqual(lockHash(a), lockHash(c));
    assert.notEqual(lockHash(a), lockHash(n));
  });
  it("changing consent.ref under the old lock is refused", () => {
    const d = one();
    const lock = lockFor(d);
    (d.sources.find((x) => x["id"] === NWAC_ID)!["consent"] as Obj)["ref"] = "changed later";
    refused(d, [SRC], lock);
  });
  it("changing consent.date under the old lock is refused", () => {
    const d = one();
    const lock = lockFor(d);
    (d.sources.find((x) => x["id"] === NWAC_ID)!["consent"] as Obj)["date"] = "2026-12-11";
    refused(d, [SRC], lock);
  });
  it("removing consent under the old lock is refused", () => {
    const d = one();
    const lock = lockFor(d);
    Reflect.deleteProperty(
      d.sources.find((x) => x["id"] === NWAC_ID)!,
      "consent",
    );
    refused(d, [SRC], lock);
  });
});

// ---------------------------------------------------------------- station id, hosts, data_tz

describe("§20.18 station.nwac_id: required, integer 1–9999, no leading zeros", () => {
  it("without nwac_id: refused, naming nwac_id", () => {
    refused(
      one((e) => {
        Reflect.deleteProperty(st(e), "nwac_id");
      }),
      [SRC, "nwac_id"],
    );
  });
  for (const v of [0, -1, 10000, 27.5, "027", "", null, "nwac:27"] as const)
    it(`nwac_id ${JSON.stringify(v)} is refused`, () => {
      refused(
        one((e) => {
          st(e)["nwac_id"] = v;
        }),
        [SRC, "nwac_id"],
      );
    });
  for (const v of [1, 9999] as const)
    it(`nwac_id ${String(v)} is accepted`, () => {
      const d = one((e) => {
        st(e)["nwac_id"] = v;
        st(e)["station_id"] = String(v);
        e["endpoint"] = String(e["endpoint"]).replace("nwac%3A27", `nwac%3A${String(v)}`);
      });
      assert.equal((load(d).get(NWAC_ID)!.station as unknown as Obj)["nwac_id"], v);
    });
  it("changing nwac_id under the old lock is refused", () => {
    const d = one();
    const lock = lockFor(d);
    st(d.sources.find((x) => x["id"] === NWAC_ID)!)["nwac_id"] = 54;
    refused(d, [SRC], lock);
  });
  it("nwac_id on an eccc-swob entry (46) is refused", () => {
    const d = one();
    st(d.sources.find((x) => x["id"] === 46)!)["nwac_id"] = 27;
    refused(d, [/source 46\b/, "nwac_id"]);
  });
});

describe("§20.18 url must be https://nwac.us/weather/stations/<slug>", () => {
  it("control: https://nwac.us/weather/stations/crystal-green-valley loads", () => {
    assert.equal(
      load(one()).get(NWAC_ID)!.url,
      "https://nwac.us/weather/stations/crystal-green-valley",
    );
  });
  for (const url of [
    "http://nwac.us/weather/stations/crystal-green-valley",
    "https://nwac.us/weather/",
    "https://nwac.us/weather/stations/",
    "https://nwac.us/weather/station/crystal-green-valley",
    "https://nwac.us/stations/crystal-green-valley",
    "https://nwac.us/weather/stations/crystal-green-valley?station=27",
    "https://nwac.us/weather/graph-data?stations=nwac%3A27",
    "https://www.nwac.us/weather/stations/crystal-green-valley",
    "https://nwac.us",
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

describe("§20.18 day.ends_at ≤ 09:00 for nwac", () => {
  const withEnd = (t: string) =>
    one((e) => {
      e["day"] = { tz: "America/Los_Angeles", ends_at: t, label: "end" };
    });
  for (const t of ["09:00", "08:00", "07:30"])
    it(`ends_at ${t} loads`, () => {
      assert.equal(load(withEnd(t)).get(NWAC_ID)!.day.ends_at, t);
    });
  for (const t of ["09:01", "09:30", "10:00", "12:00"])
    it(`ends_at ${t} is refused, naming ends_at`, () => {
      refused(withEnd(t), [SRC, "ends_at"]);
    });
  it("ends_at 10:00 on an auto nwac entry is refused too", () => {
    const e = nwacAutoEntry();
    e["day"] = { tz: "America/Los_Angeles", ends_at: "10:00", label: "end" };
    refused(nwacDoc([e]), [/source 560\b/, "ends_at"]);
  });
});

describe("§20.18 allowed_hosts exactly [nwac.us]; data_tz not allowed", () => {
  for (const hosts of [["www.nwac.us"], ["nwac.us", "www.nwac.us"], ["NWAC.US"], [], ["nwac.org"]])
    it(`allowed_hosts ${JSON.stringify(hosts)} is refused`, () => {
      refused(
        one((e) => {
          e["allowed_hosts"] = hosts;
        }),
        [SRC],
      );
    });
  for (const tz of ["Etc/GMT+0", "Etc/GMT+8", "America/Los_Angeles"])
    it(`station.data_tz ${tz} is refused on nwac`, () => {
      refused(
        one((e) => {
          st(e)["data_tz"] = tz;
        }),
        [SRC, "data_tz"],
      );
    });
  it("an endpoint on another host is refused", () => {
    refused(
      one((e) => {
        e["endpoint"] = String(e["endpoint"]).replace("https://nwac.us/", "https://www.nwac.us/");
      }),
      [SRC],
    );
  });
  it("an endpoint for another station (nwac%3A54 while nwac_id is 27) is refused", () => {
    refused(
      one((e) => {
        e["endpoint"] = String(e["endpoint"]).replace("nwac%3A27", "nwac%3A54");
      }),
      [SRC],
    );
  });
});

// ---------------------------------------------------------------- auto: requests from the slot

describe("§20.18 auto entry: one request per round, URL from the slot (to = floored slot, from = to − 32 h)", () => {
  const src = () => load(nwacDoc()).get(NWAC_AUTO_ID)!;
  const reqs = (slot: number) => {
    const p = parserFor(src());
    assert.ok(p, "auto entry has a parser");
    const iso = (ms: number) => new Date(ms).toISOString().slice(0, 10);
    return p.requests(src(), iso(slot - 14 * 86_400_000), iso(slot), slot).map((r) => r.url);
  };
  for (const [label, slot] of [
    ["the 11:00 PST slot on 2026-12-10 (19:00Z)", utc(2026, 12, 10, 19)],
    ["the 13:00 PST slot on 2026-12-10 (21:00Z)", utc(2026, 12, 10, 21)],
    ["the 11:00 PDT slot on 2027-03-14 (18:00Z, DST day)", utc(2027, 3, 14, 18)],
    ["a slot off the hour (19:07:30Z) floors to 19:00Z", utc(2026, 12, 10, 19, 7, 30)],
  ] as const)
    it(`${label}: exactly [§20.18 URL]`, () => {
      assert.deepEqual(reqs(slot), [nwacUrlAt(27, slot)]);
    });
  it("the 11:00 slot's `to` is 11:00 America/Los_Angeles in UTC (2026-12-10T19:00:00.000Z)", () => {
    const u = reqs(utc(2026, 12, 10, 19))[0]!;
    assert.ok(u.includes("&to=2026-12-10T19%3A00%3A00.000Z&"), u);
    assert.ok(u.includes("&from=2026-12-09T11%3A00%3A00.000Z&"), u);
  });
  it("an auto nwac entry with another engine is refused", () => {
    const e = nwacAutoEntry();
    e["parser"] = { engine: "snotel-hourly-depth@1", extract: { field: "SNWD" } };
    refused(nwacDoc([e]), [/source 560\b/]);
  });
  it("an auto nwac entry with another field is refused", () => {
    const e = nwacAutoEntry();
    e["parser"] = { engine: "nwac-snow-depth@1", extract: { field: "snow_depth_24h" } };
    refused(nwacDoc([e]), [/source 560\b/]);
  });
});

// ---------------------------------------------------------------- real sources.yaml

describe("§20.18 the real sources.yaml", () => {
  it("loads, and every nwac entry in it (none in this change) carries consent", () => {
    const real = loadSources(
      join(ORACLE_ROOT, "sources.yaml"),
      join(ORACLE_ROOT, "sources.lock.json"),
    );
    for (const [id, e] of real) {
      const s = e.station as unknown as Obj | undefined;
      if (s?.["network"] !== "nwac") continue;
      assert.ok((e as unknown as Obj)["consent"], `source ${String(id)} is nwac without consent`);
      assert.deepEqual(e.allowed_hosts, ["nwac.us"], `source ${String(id)}`);
    }
  });
});
