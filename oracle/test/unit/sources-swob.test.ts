// docs/oracle.md §20.11 "Sources": a DEPTH_GAIN manual entry on network `eccc-swob` (host dd.weather.gc.ca) needs
// station: {name, network: eccc-swob, station_id (ICAO), msc_id, lat, lon, elevation_m, distance_km,
// data_tz: "Etc/GMT+0"}; data_tz required as for SNOTEL (§21.12a item 13), here always UTC because the SWOB file
// times (date_tm) are UTC. The lock covers the new fields (O13). Base: depthDoc() plus entry 46 of
// fixtures/admin/depth-sources-swob.yaml (helpers/depth.ts swobDoc). Each refusal changes one thing.
// Written from the spec only.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { loadSources } from "../../src/sources.ts";
import {
  SWOB_ID,
  depthEntry,
  lockFor,
  swobDoc,
  writeDepthSources,
  type Doc,
  type Lock,
  type Obj,
} from "../helpers/depth.ts";
import { ORACLE_ROOT } from "../helpers/paths.ts";
import { makeTmpDir } from "../helpers/tmp.ts";

const dir = makeTmpDir("sources-swob");
const station = (d: Doc) => depthEntry(d, SWOB_ID)["station"] as Obj;

function load(doc: Doc, lock: Lock = lockFor(doc)) {
  const f = writeDepthSources(dir, doc, lock);
  return loadSources(f.sources, f.lock);
}
function refused(doc: Doc, frags: (string | RegExp)[], lock: Lock = lockFor(doc)): void {
  const f = writeDepthSources(dir, doc, lock);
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
      return true;
    },
  );
}
const SRC = /source 46\b/;

describe("§20.11: the eccc-swob DEPTH_GAIN fixture entry (46, CWIS) loads", () => {
  it("station network eccc-swob, station_id CWIS, msc_id 7041312, data_tz Etc/GMT+0, units cm", () => {
    const e = load(swobDoc()).get(SWOB_ID)!;
    assert.ok(e, "entry 46 loaded");
    const st = e.station as unknown as Obj;
    assert.equal(st["network"], "eccc-swob");
    assert.equal(st["station_id"], "CWIS");
    assert.equal(st["msc_id"], "7041312");
    assert.equal(st["data_tz"], "Etc/GMT+0");
    assert.equal((e as unknown as Obj)["metric"], "DEPTH_GAIN");
    assert.equal((e as unknown as Obj)["units"], "cm");
    assert.equal(e.tz, "America/Toronto");
  });
});

describe("§20.11: data_tz is required and must be Etc/GMT+0 (UTC) on eccc-swob", () => {
  it("without data_tz: refused, naming the source and data_tz (no zone derived from tz)", () => {
    const d = swobDoc();
    Reflect.deleteProperty(station(d), "data_tz");
    refused(d, [SRC, "data_tz"]);
  });
  for (const v of [
    "Etc/GMT+5",
    "Etc/GMT-1",
    "Etc/GMT+4",
    "America/Toronto",
    "UTC-5",
    "etc/gmt+0",
    " Etc/GMT+0",
    "",
    0,
    null,
  ] as const)
    it(`data_tz ${JSON.stringify(v)} is refused`, () => {
      const d = swobDoc();
      station(d)["data_tz"] = v;
      refused(d, [SRC, "data_tz"]);
    });
});

describe("§20.11: msc_id is required on eccc-swob", () => {
  it("without msc_id: refused, naming the source and msc_id", () => {
    const d = swobDoc();
    Reflect.deleteProperty(station(d), "msc_id");
    refused(d, [SRC, "msc_id"]);
  });
  for (const v of ["", " ", null] as const)
    it(`msc_id ${JSON.stringify(v)} is refused`, () => {
      const d = swobDoc();
      station(d)["msc_id"] = v;
      refused(d, [SRC, "msc_id"]);
    });
});

describe("§20.11: station_id is the 4-letter ICAO-style id; the network is pinned to dd.weather.gc.ca", () => {
  for (const v of ["WIS", "CWIS1", "7041312", ""] as const)
    it(`station_id ${JSON.stringify(v)} is refused`, () => {
      const d = swobDoc();
      station(d)["station_id"] = v;
      refused(d, [SRC]);
    });
  it("another host (api.weather.gc.ca, robots-disallowed) is refused", () => {
    const d = swobDoc();
    const e = depthEntry(d, SWOB_ID);
    e["allowed_hosts"] = ["api.weather.gc.ca"];
    e["endpoint"] = "https://api.weather.gc.ca/collections/swob-realtime/items";
    refused(d, [SRC]);
  });
  // §20.14.1: the phase-1 refusal is gone; an auto SWOB entry with fetch_at and without publish_lag_min is still
  // refused, for the §20.14.1 reasons (R2, R3), never "not built yet".
  it("settlement auto on eccc-swob with fetch_at and no publish_lag_min is refused by the §20.14.1 rules", () => {
    const d = swobDoc();
    const e = depthEntry(d, SWOB_ID);
    e["settlement"] = "auto";
    e["fetch_at"] = ["13:30Z"];
    e["parser"] = { engine: "swob-ml-depth@1", extract: { field: "avg_snw_dpth_pst5mts" } };
    refused(d, [SRC, /fetch_at|publish_lag_min/]);
    const f = writeDepthSources(dir, d, lockFor(d));
    assert.throws(
      () => loadSources(f.sources, f.lock),
      (x: unknown) => x instanceof Error && !x.message.includes("not built yet"),
    );
  });
  it("the same entry with publish_lag_min 150 and without fetch_at loads as auto (§20.14.1)", () => {
    const d = swobDoc();
    const e = depthEntry(d, SWOB_ID);
    e["settlement"] = "auto";
    e["publish_lag_min"] = 150;
    e["parser"] = { engine: "swob-ml-depth@1", extract: { field: "avg_snw_dpth_pst5mts" } };
    const got = load(d).get(SWOB_ID)!;
    assert.equal(got.settlement, "auto");
    assert.equal(got.publish_lag_min, 150);
  });
});

describe("§20.11 / O13: the lock covers msc_id and data_tz", () => {
  it("changing msc_id under the old lock is refused", () => {
    const d = swobDoc();
    const lock = lockFor(d);
    station(d)["msc_id"] = "7041313";
    refused(d, [SRC], lock);
  });
  it("changing station_id under the old lock is refused", () => {
    const d = swobDoc();
    const lock = lockFor(d);
    station(d)["station_id"] = "CWIT";
    refused(d, [SRC], lock);
  });
});

describe("§20.11: the other depth networks are unchanged by eccc-swob", () => {
  it("msc_id on an nrcs-snotel entry (40) is refused", () => {
    const d = swobDoc();
    (depthEntry(d, 40)["station"] as Obj)["msc_id"] = "7041312";
    refused(d, [/source 40\b/, "msc_id"]);
  });
  it("entries 40 and 42 still load beside 46", () => {
    const m = load(swobDoc());
    assert.ok(m.get(40) && m.get(42) && m.get(SWOB_ID));
  });
});

describe("§20.11: the real sources.yaml", () => {
  it("every eccc-swob DEPTH_GAIN entry (if any) has data_tz Etc/GMT+0, a 7-character msc_id and a ^[A-Z]{4}$ station_id", () => {
    const real = loadSources(
      join(ORACLE_ROOT, "sources.yaml"),
      join(ORACLE_ROOT, "sources.lock.json"),
    );
    for (const [id, e] of real) {
      const st = e.station as unknown as Obj | undefined;
      if (st?.["network"] !== "eccc-swob") continue;
      assert.equal(st["data_tz"], "Etc/GMT+0", `source ${String(id)}`);
      assert.match(String(st["msc_id"]), /^[0-9A-Z]{7}$/, `source ${String(id)}`);
      assert.match(String(st["station_id"]), /^[A-Z]{4}$/, `source ${String(id)}`);
    }
  });
});

// ---------------------------------------------------------------- review / audit regressions

describe("review: the eccc-swob endpoint must be the §20.11 hourly URL of this station", () => {
  const GOOD =
    "https://dd.weather.gc.ca/today/observations/swob-ml/YYYYMMDD/CWIS/YYYY-MM-DD-HH00-CWIS-AUTO-swob.xml";
  const withEndpoint = (url: string, hosts = ["dd.weather.gc.ca"]) => {
    const d = swobDoc();
    const e = depthEntry(d, SWOB_ID);
    e["endpoint"] = url;
    e["allowed_hosts"] = hosts;
    return d;
  };
  it("control: the fixture endpoint loads", () => {
    assert.equal(load(withEndpoint(GOOD)).get(SWOB_ID)!.endpoint, GOOD);
  });
  for (const [label, url, hosts] of [
    ["missing YYYYMMDD", GOOD.replace("/YYYYMMDD/", "/20261202/"), undefined],
    ["missing YYYY-MM-DD", GOOD.replace("YYYY-MM-DD-HH00", "2026-12-02-HH00"), undefined],
    ["missing HH00", GOOD.replace("-HH00-", "-0800-"), undefined],
    [
      "the wrong host",
      GOOD.replace("dd.weather.gc.ca", "hpfx.collab.science.gc.ca"),
      ["hpfx.collab.science.gc.ca"],
    ],
    [
      "the wrong host (allowed_hosts unchanged)",
      GOOD.replace("dd.weather.gc.ca", "dd.alpha.weather.gc.ca"),
      undefined,
    ],
    ["another station in the folder (CWIT)", GOOD.replace("/CWIS/", "/CWIT/"), undefined],
    [
      "another station in the file name (CWIT)",
      GOOD.replace("-CWIS-AUTO", "-CWIT-AUTO"),
      undefined,
    ],
    ["another station in both places (CWIT)", GOOD.replaceAll("CWIS", "CWIT"), undefined],
  ] as const)
    it(`an endpoint with ${label} is refused`, () => {
      refused(withEndpoint(url, hosts ? [...hosts] : undefined), [SRC]);
    });
});

describe("review: msc_id is the MSC id (7 characters, digits and capital letters)", () => {
  it("702S006 is accepted", () => {
    const d = swobDoc();
    station(d)["msc_id"] = "702S006";
    assert.equal((load(d).get(SWOB_ID)!.station as unknown as Obj)["msc_id"], "702S006");
  });
  for (const v of ["70413", "7041312X", "702s006", "7041312 "] as const)
    it(`msc_id ${JSON.stringify(v)} is refused`, () => {
      const d = swobDoc();
      station(d)["msc_id"] = v;
      refused(d, [SRC, "msc_id"]);
    });
});

describe("review: station_id is ^[A-Z]{4}$ only", () => {
  for (const v of ["cwis", "CWI5", "CW1S", "C-IS", "CWISX"] as const)
    it(`station_id ${JSON.stringify(v)} is refused`, () => {
      const d = swobDoc();
      station(d)["station_id"] = v;
      refused(d, [SRC]);
    });
});
