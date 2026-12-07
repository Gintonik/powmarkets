// docs/oracle.md §20.25: the loader rules for a DEPTH_GAIN entry on network `arpav` (consent-gated like nwac).
//  - endpoint exactly arpavEndpointFor(codseqst) (no window, no template tokens); allowed_hosts exactly
//    [api.arpa.veneto.it]; station_id = codseqst ^3[0-9]{8}$; data_tz not allowed; tz Europe/Rome; units cm;
//  - attribution: name starts with "ARPAV ", publisher exactly "ARPAV – Centro Valanghe di Arabba", url starts with
//    https://www.arpa.veneto.it/;
//  - consent: required for any status but retired (message in the spec), frozen in the lock, refused on other networks;
//  - day.ends_at <= 09:00; auto: engine arpav-hs@1, field "Altezza neve"; hand_fallback accepted;
//  - no arpav entry in the real sources.yaml in this change.
// Base: swobDoc() + the entries of test/helpers/arpav.ts (80 manual, 580 auto). Written from the spec only.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { parserFor } from "../../src/adapter.ts";
import { DEPTH_ONLY_NETWORKS, loadSources, lockHash } from "../../src/sources.ts";
import { lockFor, writeDepthSources, type Doc, type Lock, type Obj } from "../helpers/depth.ts";
import {
  ARPAV_AUTO_ID,
  ARPAV_HYBRID_ID,
  ARPAV_ID,
  ARPAV_ORN_ID,
  CONSENT,
  HOST,
  MP,
  ORN,
  PARSER,
  PUBLISHER,
  arpavAutoEntry,
  arpavDoc,
  arpavEntry,
  arpavHybridEntry,
  endpointOf,
} from "../helpers/arpav.ts";
import { ORACLE_ROOT } from "../helpers/paths.ts";
import { installOfflineFetch } from "../helpers/readers.ts";
import { makeTmpDir } from "../helpers/tmp.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

const dir = makeTmpDir("sources-arpav");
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
const one = (edit: (e: Obj) => void = () => {}): Doc => {
  const e = arpavEntry();
  edit(e);
  return arpavDoc([e]);
};
const oneAuto = (edit: (e: Obj) => void = () => {}): Doc => {
  const e = arpavAutoEntry();
  edit(e);
  return arpavDoc([e]);
};
const st = (e: Obj) => e["station"] as Obj;
const NEEDS_CONSENT = "refused: arpav needs the owner's recorded consent (consent: {date, ref})";

describe("§20.25: arpav DEPTH_GAIN entries load", () => {
  it("manual 80: network arpav, station 300001972, units cm, tz Europe/Rome, consent kept, endpoint the plain URL", () => {
    const e = load(one()).get(ARPAV_ID);
    assert.ok(e, "entry 80 loaded");
    const s = e.station as unknown as Obj;
    assert.equal(s["network"], "arpav");
    assert.equal(s["station_id"], MP);
    assert.equal(e.units, "cm");
    assert.equal(e.tz, "Europe/Rome");
    assert.equal(e.endpoint, endpointOf(MP));
    assert.equal(
      e.endpoint,
      "https://api.arpa.veneto.it/REST/v1/meteo_meteogrammi_tabella?codseqst=300001972",
    );
    assert.deepEqual(e.allowed_hosts, [HOST]);
    assert.deepEqual(e.consent, CONSENT);
    assert.equal(e.publisher, PUBLISHER);
  });
  it("auto 580 loads (on its own: one source per station); 580 is auto with arpav-hs@1 / Altezza neve", () => {
    const m = load(arpavDoc());
    const a = m.get(ARPAV_AUTO_ID);
    assert.ok(a, "entry 580 loaded");
    assert.equal(a.settlement, "auto");
    assert.deepEqual(a.parser, PARSER);
    assert.ok(parserFor(a), "a parser is made for the auto entry");
  });
  it("the other depth entries (40, 42, 46) still load beside them", () => {
    const m = load(arpavDoc());
    assert.ok(m.get(40) && m.get(42) && m.get(46));
  });
  it("a second station (300001960, Monti Alti di Ornella, Arabba) loads too", () => {
    const e = arpavEntry({ codseqst: ORN });
    assert.equal(
      (load(arpavDoc([e])).get(ARPAV_ORN_ID)!.station as unknown as Obj)["station_id"],
      ORN,
    );
  });
  it("hybrid (hand_fallback, §20.15) loads on the auto entry", () => {
    const m = load(arpavDoc([arpavHybridEntry()]));
    assert.equal((m.get(ARPAV_HYBRID_ID) as unknown as Obj)["hand_fallback"], true);
  });
  it("the network is in the depth-only list the pricing completeness test reads", () => {
    assert.ok((DEPTH_ONLY_NETWORKS as readonly string[]).includes("arpav"));
  });
});

describe("§20.25 consent gate in the loader (the same list as nwac)", () => {
  it("an enabled arpav entry without consent is refused with the spec message", () => {
    refused(
      one((e) => delete e["consent"]),
      [SRC, NEEDS_CONSENT, "(§20.25)"],
    );
  });
  it("an enabled AUTO arpav entry without consent is refused", () => {
    refused(
      oneAuto((e) => delete e["consent"]),
      [SRC_AUTO, NEEDS_CONSENT],
    );
  });
  it("a recording arpav entry without consent is refused; with consent it loads", () => {
    refused(arpavDoc([arpavEntry({ status: "recording", consent: null })]), [NEEDS_CONSENT]);
    assert.ok(load(arpavDoc([arpavEntry({ status: "recording" })])).get(ARPAV_ID));
  });
  it("a retired arpav entry without consent loads (it no longer fetches)", () => {
    assert.ok(load(arpavDoc([arpavEntry({ status: "retired", consent: null })])).get(ARPAV_ID));
  });
  it("consent is frozen: its hash changes with date and ref, and an edit under the old lock is refused", () => {
    const a = arpavEntry();
    const b = arpavEntry();
    (b["consent"] as Obj)["ref"] = "other";
    const c = arpavEntry();
    (c["consent"] as Obj)["date"] = "2026-12-05";
    assert.notEqual(lockHash(a), lockHash(b));
    assert.notEqual(lockHash(a), lockHash(c));
    assert.notEqual(lockHash(a), lockHash(arpavEntry({ consent: null })));
    refused(arpavDoc([b]), [/lock|changed|frozen/i], lockFor(arpavDoc([a])));
  });
  it("consent: date must be a real YYYY-MM-DD, ref 1-200 characters", () => {
    refused(
      one((e) => ((e["consent"] as Obj)["date"] = "2026-02-30")),
      ["consent.date"],
    );
    refused(
      one((e) => ((e["consent"] as Obj)["ref"] = "")),
      ["consent.ref"],
    );
    refused(
      one((e) => ((e["consent"] as Obj)["ref"] = "x".repeat(201))),
      ["consent.ref"],
    );
    refused(
      one((e) => ((e["consent"] as Obj)["extra"] = 1)),
      ["consent"],
    );
  });
  it("consent on a network that does not use it (eccc-swob 46) is refused", () => {
    const d = arpavDoc([arpavEntry()]);
    const swob = d.sources.find((x) => x["id"] === 46)!;
    swob["consent"] = structuredClone(CONSENT);
    refused(d, ["consent", /only allowed for network/]);
  });
});

describe("§20.25 station.arpav_codice (frozen, in the lock) and one live source per station", () => {
  it("required for arpav: an integer 1..999999; only allowed for arpav", () => {
    refused(
      one((e) => delete st(e)["arpav_codice"]),
      [SRC, "arpav_codice"],
    );
    for (const v of [0, -1, 394.5, 1_000_000, "394", null])
      refused(
        one((e) => (st(e)["arpav_codice"] = v)),
        [SRC, "arpav_codice"],
      );
    const d = arpavDoc([arpavEntry()]);
    (d.sources.find((x) => x["id"] === 46)!["station"] as Obj)["arpav_codice"] = 394;
    refused(d, ["arpav_codice", "only allowed for network arpav"]);
  });
  it("is in the lock: changing it under the old lock is refused", () => {
    const lock = lockFor(arpavDoc([arpavEntry()]));
    refused(
      one((e) => (st(e)["arpav_codice"] = 395)),
      [/lock|changed|frozen/i],
      lock,
    );
  });
  it("two non-retired manual entries, or two auto entries, on one station are refused (the cap is per source)", () => {
    refused(arpavDoc([arpavEntry(), arpavEntry({ id: 90 })]), [
      "source 90",
      "already used by source 80",
      "one non-retired source per station, whatever the settlement kind",
    ]);
    refused(arpavDoc([arpavAutoEntry(), arpavAutoEntry({ id: 590 })]), [
      "source 590",
      "already used by source 580",
    ]);
  });
  it("a manual entry and its auto twin on one station are refused (the recorder fetches both: the consent allows one source)", () => {
    refused(arpavDoc([arpavEntry(), arpavAutoEntry()]), [
      `source ${String(ARPAV_AUTO_ID)}`,
      "already used by source 80",
      "whatever the settlement kind",
    ]);
    refused(arpavDoc([arpavAutoEntry(), arpavEntry()]), ["already used by source 580"]);
  });
  it("a retired twin, or another station, is fine", () => {
    assert.ok(
      load(arpavDoc([arpavEntry(), arpavEntry({ id: 90, consent: null, status: "retired" })])).get(
        ARPAV_ID,
      ),
    );
    assert.ok(load(arpavDoc([arpavEntry(), arpavEntry({ id: 82, codseqst: ORN })])).get(82));
  });
});

describe("§20.25 station id, endpoint, hosts, data_tz", () => {
  it("station_id must be 9 digits starting with 3", () => {
    for (const id of [
      "30000197",
      "3000019720",
      "400001972",
      "30000197a",
      "",
      " 300001972",
      "WFJ2",
      "61690SF",
    ])
      refused(
        one((e) => {
          st(e)["station_id"] = id;
          e["endpoint"] = endpointOf(id);
        }),
        [SRC, /station_id|endpoint/],
      );
  });
  it("the endpoint must be exactly the table URL of the station: another station, a query, http, a template token", () => {
    for (const ep of [
      endpointOf(ORN),
      `${endpointOf(MP)}&orario=0`,
      endpointOf(MP).replace("https:", "http:"),
      endpointOf(MP).replace("api.arpa.veneto.it", "www.arpa.veneto.it"),
      "https://api.arpa.veneto.it/REST/v1/meteo_meteogrammi?orario=0&rete=MGRAMMI&coordcd=20002",
      `${endpointOf(MP)}#x`,
      endpointOf("FROM_DATE"),
    ])
      refused(
        one((e) => (e["endpoint"] = ep)),
        [SRC, "endpoint"],
      );
  });
  it("allowed_hosts exactly [api.arpa.veneto.it]", () => {
    for (const hosts of [
      [],
      [HOST, "www.arpa.veneto.it"],
      ["www.arpa.veneto.it"],
      ["arpa.veneto.it"],
    ])
      refused(
        one((e) => (e["allowed_hosts"] = hosts)),
        [SRC, "allowed_hosts"],
      );
  });
  it("data_tz is not allowed for arpav", () => {
    refused(
      one((e) => (st(e)["data_tz"] = "Etc/GMT-1")),
      [SRC, "data_tz", "arpav"],
    );
  });
  it("tz and day.tz must be Europe/Rome; units cm", () => {
    refused(
      one((e) => {
        e["tz"] = "Asia/Tokyo";
        (e["day"] as Obj)["tz"] = "Asia/Tokyo";
      }),
      ["Europe/Rome"],
    );
    refused(
      one((e) => (e["units"] = "in")),
      ["units", "cm"],
    );
  });
});

describe("§20.25 attribution and slot limit", () => {
  it('name must start with "ARPAV "', () => {
    refused(
      one((e) => (e["name"] = "Monte Piana")),
      [SRC, "ARPAV "],
    );
    refused(
      one((e) => (e["name"] = "ARPAV")),
      [SRC, "ARPAV "],
    );
    refused(
      oneAuto((e) => (e["name"] = "Arpav Monte Piana")),
      [SRC_AUTO, "ARPAV "],
    );
  });
  it("publisher must be exactly the en-dash credit", () => {
    for (const p of [
      "ARPAV - Centro Valanghe di Arabba",
      "ARPAV",
      "ARPAV – Centro Valanghe di Arabba ",
      "ARPA Veneto",
    ])
      refused(
        one((e) => (e["publisher"] = p)),
        [SRC, "publisher"],
      );
  });
  it("url must start with https://www.arpa.veneto.it/", () => {
    refused(
      one((e) => (e["url"] = "https://api.arpa.veneto.it/")),
      [SRC, "url"],
    );
    refused(
      one((e) => (e["url"] = "https://example.org/")),
      [SRC, "url"],
    );
    assert.ok(
      load(one((e) => (e["url"] = "https://www.arpa.veneto.it/dati-ambientali"))).get(ARPAV_ID),
    );
  });
  it("changing the name under the old lock is refused (the credit is frozen)", () => {
    const a = one();
    const lock = lockFor(a);
    const b = one((e) => (e["name"] = "ARPAV Monte Piana (renamed)"));
    refused(b, [/lock|changed|frozen/i], lock);
  });
  it("day.ends_at must be 09:00 or earlier (the 13:00 slot must reach anchor + 120 min)", () => {
    assert.ok(load(one((e) => ((e["day"] as Obj)["ends_at"] = "09:00"))).get(ARPAV_ID));
    refused(
      one((e) => ((e["day"] as Obj)["ends_at"] = "10:00")),
      [SRC, "ends_at", "09:00"],
    );
    refused(
      oneAuto((e) => ((e["day"] as Obj)["ends_at"] = "09:30")),
      [SRC_AUTO, "ends_at"],
    );
  });
});

describe("§20.25 auto entry: pinned engine and field", () => {
  it("another engine, another field, or no parser is refused", () => {
    refused(
      oneAuto((e) => (e["parser"] = { engine: "suedtirol-hs@1", extract: { field: "HS" } })),
      [SRC_AUTO, "arpav-hs@1"],
    );
    refused(
      oneAuto((e) => (e["parser"] = { engine: "arpav-hs@1", extract: { field: "HS" } })),
      [SRC_AUTO, "Altezza neve"],
    );
  });
  it("publish_lag_min within R2 (120..2160)", () => {
    assert.ok(load(oneAuto((e) => (e["publish_lag_min"] = 120))).get(ARPAV_AUTO_ID));
    refused(
      oneAuto((e) => (e["publish_lag_min"] = 60)),
      [SRC_AUTO, "publish_lag_min"],
    );
  });
});

describe("§20.25 the real sources.yaml", () => {
  it("has no arpav entry in this change (and loads)", () => {
    const text = readFileSync(join(ORACLE_ROOT, "sources.yaml"), "utf8");
    const doc = parseYaml(text) as { sources: { station?: { network?: string } }[] };
    assert.deepEqual(
      doc.sources.filter((s) => s.station?.network === "arpav"),
      [],
    );
  });
});
