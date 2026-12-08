// docs/oracle.md §20.22: the loader rules for a DEPTH_GAIN entry on network `meteofrance-obs`.
//  - endpoint exactly meteofranceObsEndpointFor(station_id) (the §20.22 URL with DATE_ISO); allowed_hosts exactly
//    [public-api.meteofrance.fr];
//  - station.station_id = the 8-digit Météo-France id as text (^[0-9]{8}$, leading zeros kept);
//  - data_tz not allowed (UTC from the body); tz Europe/Paris; day.ends_at ≤ 08:00;
//  - attribution: name starts "Météo-France ", publisher exactly "Météo-France", url starts
//    "https://meteo.data.gouv.fr/";
//  - auto entries: engine meteofrance-obs@1, field sss (anything else refused); hybrid (hand_fallback: true, §20.15)
//    accepted; requests derive from the slot: the five URLs of the anchor of the slot's local day;
//  - no meteofrance-obs entry in the real sources.yaml in this change.
// Base: swobDoc() + the entries of test/helpers/meteofrance-obs.ts (70 manual, 570 auto). Each refusal changes one
// thing. Written from the spec only. ASSUMED: `units: m` for this network (the spec gives sss in metres but does not
// name the entry's `units` value).
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { parserFor } from "../../src/adapter.ts";
import { loadSources, lockHash } from "../../src/sources.ts";
import { lockFor, writeDepthSources, type Doc, type Lock, type Obj } from "../helpers/depth.ts";
import {
  MF_AUTO_ID,
  MF_HOST,
  MF_ID,
  MF_PARSER,
  anchorUrls,
  mfAutoEntry,
  mfDoc,
  mfEndpoint,
  mfEntry,
  utc,
} from "../helpers/meteofrance-obs.ts";
import { ORACLE_ROOT } from "../helpers/paths.ts";
import { installOfflineFetch } from "../helpers/readers.ts";
import { makeTmpDir } from "../helpers/tmp.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

const dir = makeTmpDir("sources-mf");
function load(doc: Doc, lock: Lock = lockFor(doc)) {
  const f = writeDepthSources(dir, doc, lock);
  return loadSources(f.sources, f.lock);
}
let controlLoaded = false;
/** Every refusal below is meaningful only if the unchanged entries (70, 570, hybrid 570) load: checked first. */
function control(): void {
  if (controlLoaded) return;
  const m = load(mfDoc());
  assert.ok(m.get(MF_ID) && m.get(MF_AUTO_ID), "control: entries 70 and 570 load unchanged");
  assert.ok(
    load(mfDoc([mfAutoEntry({ hybrid: true })])).get(MF_AUTO_ID),
    "control: hybrid 570 loads",
  );
  controlLoaded = true;
}
function refused(doc: Doc, frags: (string | RegExp)[], lock: Lock = lockFor(doc)): string {
  control();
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
  const e = mfEntry();
  edit(e);
  return mfDoc([e]);
};
const auto = (edit: (e: Obj) => void = () => {}): Doc => {
  const e = mfAutoEntry();
  edit(e);
  return mfDoc([e]);
};
const st = (e: Obj) => e["station"] as Obj;

// ---------------------------------------------------------------- loads

describe("§20.22: a meteofrance-obs DEPTH_GAIN entry loads", () => {
  it("manual entry 70: network meteofrance-obs, station_id 74056405 (text), tz Europe/Paris", () => {
    const e = load(one()).get(MF_ID);
    assert.ok(e, "entry 70 loaded");
    const s = e.station as unknown as Obj;
    assert.equal(s["network"], "meteofrance-obs");
    assert.equal(s["station_id"], "74056405");
    assert.equal(e.tz, "Europe/Paris");
    assert.equal(e.endpoint, mfEndpoint());
    assert.deepEqual(e.allowed_hosts, [MF_HOST]);
  });
  it("manual 70 and auto 570 load together; 570 is settlement auto with meteofrance-obs@1 / sss", () => {
    const m = load(mfDoc());
    assert.ok(m.get(MF_ID));
    const a = m.get(MF_AUTO_ID);
    assert.equal(a?.settlement, "auto");
    assert.deepEqual(a.parser, MF_PARSER);
  });
  it("hybrid (§20.15): the auto entry with hand_fallback: true loads", () => {
    const e = load(mfDoc([mfAutoEntry({ hybrid: true })])).get(MF_AUTO_ID);
    assert.ok(e, "hybrid entry loaded");
    assert.equal((e as unknown as Obj)["hand_fallback"], true);
  });
  it("hand_fallback on the MANUAL entry is still refused (§20.15: only with settlement auto)", () => {
    refused(
      one((e) => (e["hand_fallback"] = true)),
      [SRC, /hand_fallback/],
    );
  });
  it("the other depth entries (40, 42, 46) still load beside them", () => {
    const m = load(mfDoc());
    assert.ok(m.get(40) && m.get(42) && m.get(46));
  });
  it("a station id with a leading zero (05046401) loads with its own endpoint", () => {
    const d = one((e) => {
      st(e)["station_id"] = "05046401";
      e["endpoint"] = mfEndpoint("05046401");
    });
    assert.equal((load(d).get(MF_ID)!.station as unknown as Obj)["station_id"], "05046401");
  });
});

// ---------------------------------------------------------------- station id

describe("§20.22 station.station_id: ^[0-9]{8}$ as text", () => {
  for (const v of [
    "7405640",
    "740564050",
    "7405640A",
    "74 56405",
    "",
    "0x740564",
    "７４０５６４０５",
  ] as const)
    it(`station_id ${JSON.stringify(v)} is refused`, () => {
      refused(
        one((e) => {
          st(e)["station_id"] = v;
          e["endpoint"] = mfEndpoint("74056405");
        }),
        [SRC, "station_id"],
      );
    });
  it("station_id as a number (74056405, unquoted in YAML) is refused", () => {
    refused(
      one((e) => (st(e)["station_id"] = 74056405)),
      [SRC, "station_id"],
    );
  });
  it("changing station_id under the old lock is refused", () => {
    const d = one();
    const lock = lockFor(d);
    const e = d.sources.find((x) => x["id"] === MF_ID)!;
    st(e)["station_id"] = "73296406";
    e["endpoint"] = mfEndpoint("73296406");
    refused(d, [SRC], lock);
  });
});

// ---------------------------------------------------------------- endpoint, host

describe("§20.22 endpoint exactly meteofranceObsEndpointFor(station_id); allowed_hosts exactly [public-api.meteofrance.fr]", () => {
  const ep = mfEndpoint();
  for (const [label, endpoint] of [
    ["another station (73296406 while station_id is 74056405)", mfEndpoint("73296406")],
    [
      "parameters in another order",
      ep.replace("id_station=74056405&format=json", "format=json&id_station=74056405"),
    ],
    ["date filled in (no DATE_ISO token)", ep.replace("DATE_ISO", "2026-12-04T10:00:00Z")],
    ["no date parameter", ep.replace("&date=DATE_ISO", "")],
    ["format=csv", ep.replace("format=json", "format=csv")],
    [
      "the 6-minute product (infrahoraire-6m)",
      ep.replace("station/horaire", "station/infrahoraire-6m"),
    ],
    ["API v1", ep.replace("/v2/", "/v1/")],
    ["with ?apikey= (never in a URL)", `${ep}&apikey=KEY`],
    ["with apikey first", ep.replace("?id_station", "?apikey=KEY&id_station")],
    ["http://", ep.replace("https://", "http://")],
    [
      "another host (portail-api.meteofrance.fr)",
      ep.replace(MF_HOST, "portail-api.meteofrance.fr"),
    ],
    ["the host upper case", ep.replace(MF_HOST, "PUBLIC-API.METEOFRANCE.FR")],
    ["a port (:443)", ep.replace(MF_HOST, `${MF_HOST}:443`)],
    ["a trailing fragment", `${ep}#x`],
    ["a lower-case token (date_iso)", ep.replace("DATE_ISO", "date_iso")],
  ] as const)
    it(`endpoint with ${label} is refused`, () => {
      refused(
        one((e) => (e["endpoint"] = endpoint)),
        [SRC],
      );
    });
  for (const hosts of [
    ["portail-api.meteofrance.fr"],
    [MF_HOST, "portail-api.meteofrance.fr"],
    [MF_HOST, MF_HOST],
    ["PUBLIC-API.METEOFRANCE.FR"],
    [],
    ["meteofrance.fr"],
  ])
    it(`allowed_hosts ${JSON.stringify(hosts)} is refused`, () => {
      refused(
        one((e) => (e["allowed_hosts"] = hosts)),
        [SRC],
      );
    });
});

// ---------------------------------------------------------------- time zone, day

describe("§20.22 time zone: UTC from the body, data_tz not allowed; tz Europe/Paris; ends_at ≤ 08:00", () => {
  for (const tz of ["Etc/GMT+0", "UTC", "Etc/GMT-1", "Europe/Paris"])
    it(`station.data_tz ${tz} is refused`, () => {
      refused(
        one((e) => (st(e)["data_tz"] = tz)),
        [SRC, "data_tz"],
      );
    });
  const withEnd = (t: string) =>
    one((e) => {
      e["day"] = { tz: "Europe/Paris", ends_at: t, label: "end" };
    });
  for (const t of ["08:00", "07:00", "06:00", "05:00"])
    it(`ends_at ${t} loads`, () => {
      assert.equal(load(withEnd(t)).get(MF_ID)!.day.ends_at, t);
    });
  for (const t of ["08:01", "08:30", "09:00", "10:00", "12:00", "23:00"])
    it(`ends_at ${t} is refused, naming ends_at`, () => {
      refused(withEnd(t), [SRC, "ends_at"]);
    });
  it("ends_at 10:00 on the auto entry is refused too", () => {
    refused(
      auto((e) => (e["day"] = { tz: "Europe/Paris", ends_at: "10:00", label: "end" })),
      [SRC_AUTO, "ends_at"],
    );
  });
  it("tz Europe/Zurich (with a matching day.tz) is refused: the entry's tz is Europe/Paris", () => {
    refused(
      one((e) => {
        e["tz"] = "Europe/Zurich";
        e["day"] = { tz: "Europe/Zurich", ends_at: "08:00", label: "end" };
      }),
      [SRC],
    );
  });
});

// ---------------------------------------------------------------- attribution

describe("§20.22 attribution: name, publisher, url", () => {
  for (const name of [
    "Aiguilles Rouges Nivôse",
    "Meteo-France Aiguilles Rouges Nivôse",
    "Météo France Aiguilles Rouges Nivôse",
    "météo-France Aiguilles Rouges Nivôse",
    "Météo-FranceAiguilles Rouges Nivôse",
    " Météo-France Aiguilles Rouges Nivôse",
    "Aiguilles Rouges (Météo-France)",
    "Météo-France Aiguilles Rouges Nivôse", // decomposed accents (not NFC)
  ])
    it(`name ${JSON.stringify(name)} is refused`, () => {
      refused(
        one((e) => (e["name"] = name)),
        [SRC, "name"],
      );
    });
  it("the auto entry with a name without the prefix is refused too", () => {
    refused(
      auto((e) => (e["name"] = "Aiguilles Rouges Nivôse")),
      [SRC_AUTO, "name"],
    );
  });
  for (const publisher of [
    "Meteo-France",
    "Météo-France (DPObs)",
    "Météo France",
    "météo-france",
    "Météo-France ",
    "Source : Météo-France",
  ])
    it(`publisher ${JSON.stringify(publisher)} is refused`, () => {
      refused(
        one((e) => (e["publisher"] = publisher)),
        [SRC, "publisher"],
      );
    });
  for (const url of [
    "https://meteo.data.gouv.fr",
    "http://meteo.data.gouv.fr/datasets/x",
    "https://www.data.gouv.fr/datasets/x",
    "https://public-api.meteofrance.fr/public/DPObs/v2/station/horaire?id_station=74056405&format=json",
    "https://meteofrance.com/",
    "https://meteo.data.gouv.fr.example.org/datasets/x",
  ])
    it(`url ${url} is refused`, () => {
      refused(
        one((e) => (e["url"] = url)),
        [SRC, "url"],
      );
    });
  it("changing the name under the old lock is refused (credited in records)", () => {
    const d = one();
    const lock = lockFor(d);
    d.sources.find((x) => x["id"] === MF_ID)!["name"] = "Météo-France Le Chevril Nivôse";
    refused(d, [SRC], lock);
  });
});

// ---------------------------------------------------------------- auto: engine, field, requests

describe("§20.22 auto entry: engine meteofrance-obs@1, field sss; requests from the slot", () => {
  it("another engine (swob-ml-depth@1) is refused", () => {
    refused(
      auto((e) => (e["parser"] = { engine: "swob-ml-depth@1", extract: { field: "sss" } })),
      [SRC_AUTO],
    );
  });
  it("the station-format parser id (depth-meteofrance-obs@1) as the settlement engine is refused", () => {
    refused(
      auto((e) => (e["parser"] = { engine: "depth-meteofrance-obs@1", extract: { field: "sss" } })),
      [SRC_AUTO],
    );
  });
  for (const field of ["SSS", "sss24", "neige", "t", ""])
    it(`field ${JSON.stringify(field)} is refused`, () => {
      refused(
        auto((e) => (e["parser"] = { engine: "meteofrance-obs@1", extract: { field } })),
        [SRC_AUTO],
      );
    });
  it("an eccc-swob entry may not use meteofrance-obs@1", () => {
    const d = mfDoc([]);
    const s46 = structuredClone(d.sources.find((x) => x["id"] === 46)!);
    s46["id"] = 646;
    s46["key"] = "swob-646";
    s46["settlement"] = "auto";
    s46["parser"] = structuredClone(MF_PARSER);
    s46["publish_lag_min"] = 180;
    s46["endpoint"] =
      "https://dd.weather.gc.ca/today/observations/swob-ml/YYYYMMDD/CWIS/YYYY-MM-DD-HH00-CWIS-AUTO-swob.xml";
    d.sources.push(s46);
    refused(d, [/source 646\b/]);
  });

  const src = () => load(mfDoc()).get(MF_AUTO_ID)!;
  const reqs = (slot: number) => {
    const s = src();
    const p = parserFor(s);
    assert.ok(p, "auto entry has a parser");
    const d = (ms: number) => new Date(ms).toISOString().slice(0, 10);
    return p.requests(s, d(slot - 14 * 86_400_000), d(slot), slot).map((r) => r.url);
  };
  for (const [label, slot, anchor] of [
    [
      "the 11:00 CET slot on 2026-12-10 (10:00Z): anchor 07:00Z",
      utc(2026, 12, 10, 10),
      utc(2026, 12, 10, 7),
    ],
    [
      "the 11:00 CEST slot on 2027-03-28 (09:00Z, DST day): anchor 06:00Z",
      utc(2027, 3, 28, 9),
      utc(2027, 3, 28, 6),
    ],
    [
      "the 11:00 CET slot on 2026-10-25 (10:00Z, DST day): anchor 07:00Z",
      utc(2026, 10, 25, 10),
      utc(2026, 10, 25, 7),
    ],
  ] as const)
    it(`${label}: exactly the five URLs, oldest first`, () => {
      assert.deepEqual(reqs(slot), anchorUrls(anchor));
    });
  it("the 13:00 slot asks for nothing outside that day's five URLs", () => {
    const five = new Set(anchorUrls(utc(2026, 12, 10, 7)));
    for (const u of reqs(utc(2026, 12, 10, 12))) assert.ok(five.has(u), u);
  });
  it("no request ever carries an apikey (URL) or a header field in the request object", () => {
    const s = src();
    const p = parserFor(s)!;
    for (const r of p.requests(s, "2026-11-26", "2026-12-10", utc(2026, 12, 10, 10))) {
      assert.doesNotMatch(r.url, /apikey/i);
      assert.deepEqual(
        Object.keys(r).filter((k) => !["url", "accept"].includes(k)),
        [],
        "a FetchRequest carries only url/accept (the key is the fetcher's, never the request's)",
      );
    }
  });
});

// ---------------------------------------------------------------- lock

describe("§20.22 the endpoint and attribution are frozen (in the lock)", () => {
  it("lockHash changes with publisher and url", () => {
    const a = mfEntry();
    const b = mfEntry();
    b["publisher"] = "x";
    const c = mfEntry();
    c["url"] = "https://meteo.data.gouv.fr/other";
    assert.notEqual(lockHash(a), lockHash(b));
    assert.notEqual(lockHash(a), lockHash(c));
  });
});

// ---------------------------------------------------------------- one entry per station and settlement kind

describe("§20.22 one non-retired entry per station and settlement kind (audit 13)", () => {
  it("a second manual entry on the same station is refused, naming both sources", () => {
    refused(mfDoc([mfEntry(), mfAutoEntry(), mfEntry({ id: 71 })]), [
      "source 71:",
      "already used by source 70",
      "meteofrance-obs",
    ]);
  });
  it("a second auto entry on the same station is refused", () => {
    refused(mfDoc([mfEntry(), mfAutoEntry(), mfAutoEntry({ id: 571 })]), [
      "source 571:",
      "already used by source 570",
    ]);
  });
  it("the manual entry and its auto twin share a station; a retired duplicate and another station load", () => {
    const retired = mfEntry({ id: 72, status: "retired" });
    const other = mfEntry({ id: 73, station: "74056406" });
    const m = load(mfDoc([mfEntry(), mfAutoEntry(), retired, other]));
    assert.ok(m.get(70) && m.get(570) && m.get(72) && m.get(73));
  });
});

// ---------------------------------------------------------------- real sources.yaml

describe("§20.22 the real sources.yaml (no meteofrance-obs entry in this change)", () => {
  it("loads, and holds no meteofrance-obs entry and no entry on public-api.meteofrance.fr", () => {
    const real = loadSources(
      join(ORACLE_ROOT, "sources.yaml"),
      join(ORACLE_ROOT, "sources.lock.json"),
    );
    for (const [id, e] of real) {
      const s = e.station as unknown as Obj | undefined;
      assert.notEqual(s?.["network"], "meteofrance-obs", `source ${String(id)}`);
      assert.ok(!e.allowed_hosts.includes(MF_HOST), `source ${String(id)}`);
    }
  });
});
