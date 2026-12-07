// docs/oracle.md §20.10 phase 1 (sources.yaml for hand-settled v4 markets) and §20.4 networks:
// `metric: DEPTH_GAIN` only for `kind: station` + `settlement: manual`, with day.tz == tz, label end,
// units in|cm, max_hs_mm 1..20000, max_daily_mm 1000; auto is governed by §20.14.1 (sources-depth-auto.test.ts);
// backup_id refused; networks nrcs-snotel (wcc.sc.egov.usda.gov) and jma-amedas (www.jma.go.jp)
// only for DEPTH_GAIN; the lock covers the new fields. Base document: the admin fixture plus
// fixtures/admin/depth-sources.yaml (entry 40). Each refusal changes one thing in a valid document.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { loadSources, lockHash } from "../../src/sources.ts";
import {
  DEPTH_ID,
  depthDoc,
  depthEntry,
  lockFor,
  writeDepthSources,
  type Doc,
  type Lock,
  type Obj,
} from "../helpers/depth.ts";
import { makeTmpDir } from "../helpers/tmp.ts";

const dir = makeTmpDir("sources-depth");
const sub = (o: Obj, k: string) => o[k] as Obj;
const drop = (o: Obj, k: string): boolean => Reflect.deleteProperty(o, k);

function changed(fn: (d: Doc) => void): Doc {
  const d = depthDoc();
  fn(d);
  return d;
}
const set =
  (k: string, v: unknown, id = DEPTH_ID) =>
  (d: Doc) => {
    depthEntry(d, id)[k] = v;
  };
function ok(doc: Doc, lock: Lock = lockFor(doc)) {
  const f = writeDepthSources(dir, doc, lock);
  return loadSources(f.sources, f.lock);
}
function bad(frags: (string | RegExp)[], doc: Doc, lock: Lock = lockFor(doc)): void {
  const f = writeDepthSources(dir, doc, lock);
  assert.throws(
    () => loadSources(f.sources, f.lock),
    (e: unknown) => {
      assert.ok(e instanceof Error, `expected an Error, got ${String(e)}`);
      assert.ok(e.message.startsWith("config: "), `not a config refusal: ${e.message}`);
      for (const fr of frags)
        assert.ok(
          typeof fr === "string"
            ? /^source \d+$/.test(fr)
              ? new RegExp(`${fr}\\b`).test(e.message)
              : e.message.includes(fr)
            : fr.test(e.message),
          `message should contain ${String(fr)}: ${e.message}`,
        );
      return true;
    },
  );
}
const SRC = `source ${DEPTH_ID}`;

describe("DEPTH_GAIN: the valid fixture entry (§20.10)", () => {
  it("loads with metric, day, units, max_hs_mm, max_daily_mm and the nrcs-snotel station", () => {
    const e = ok(depthDoc()).get(DEPTH_ID)!;
    assert.ok(e, "entry 40 loaded");
    const x = e as unknown as Obj;
    assert.equal(x["metric"], "DEPTH_GAIN");
    assert.equal(e.kind, "station");
    assert.equal(e.settlement, "manual");
    assert.equal(e.tz, "America/Anchorage");
    assert.deepEqual(e.day, { tz: "America/Anchorage", ends_at: "08:00", label: "end" });
    assert.equal(x["units"], "in");
    assert.equal(x["max_hs_mm"], 6000);
    assert.equal(x["max_daily_mm"], 1000);
    assert.equal(e.station!.network, "nrcs-snotel");
    assert.equal(e.station!.name, "NRCS SNOTEL Example Mid");
    assert.equal(e.station!.elevation_m, 457);
    assert.equal(e.backup_id ?? null, null);
    assert.equal(e.parser, undefined);
  });
  it("the HN_SUM entries of the admin fixture still load beside it", () => {
    const m = ok(depthDoc());
    for (const id of [1, 7, 8, 30, 31]) assert.ok(m.has(id), String(id));
    assert.equal((m.get(7) as unknown as Obj)["metric"], "HN_SUM");
  });
  it("units cm is accepted", () => {
    assert.equal((ok(changed(set("units", "cm"))).get(DEPTH_ID) as unknown as Obj)["units"], "cm");
  });
  for (const v of [1, 20000]) {
    it(`max_hs_mm ${v} is accepted`, () => {
      assert.equal(
        (ok(changed(set("max_hs_mm", v))).get(DEPTH_ID) as unknown as Obj)["max_hs_mm"],
        v,
      );
    });
  }
  it("other day boundaries are accepted (06:30)", () => {
    const d = changed((x) => (sub(depthEntry(x), "day")["ends_at"] = "06:30"));
    assert.equal(ok(d).get(DEPTH_ID)!.day.ends_at, "06:30");
  });
  it("a jma-amedas DEPTH_GAIN station on www.jma.go.jp (Asia/Tokyo, cm) loads", () => {
    const d = changed((x) => {
      const e = depthEntry(x);
      e["tz"] = "Asia/Tokyo";
      e["day"] = { tz: "Asia/Tokyo", ends_at: "09:00", label: "end" };
      e["units"] = "cm";
      e["url"] = "https://www.jma.go.jp/bosai/amedas/#amdno=99999";
      e["endpoint"] = "https://www.jma.go.jp/bosai/amedas/data/point/99999/20261210_09.json";
      e["allowed_hosts"] = ["www.jma.go.jp"];
      e["resort"] = "Niseko";
      sub(e, "station")["network"] = "jma-amedas";
      sub(e, "station")["station_id"] = "99999";
      // §21.12a item 13: data_tz belongs to nrcs-snotel stations only
      Reflect.deleteProperty(sub(e, "station"), "data_tz");
    });
    const e = ok(d).get(DEPTH_ID)!;
    assert.equal(e.station!.network, "jma-amedas");
  });
});

describe("DEPTH_GAIN: refusals (§20.10)", () => {
  // §20.14.1 (2026-12-03) removed the phase-1 refusal "DEPTH_GAIN auto is not built yet". The same edit of
  // entry 40 (auto + parser + fetch_at, no publish_lag_min) is still refused, now for the §20.14.1 reasons
  // (fetch_at forbidden, R3; publish_lag_min required, R2; the SNOTEL endpoint form, R12) and never with the old
  // text. The full set of auto rules is in sources-depth-auto.test.ts.
  it("settlement auto with fetch_at and no publish_lag_min is refused by the §20.14.1 rules (not 'not built yet')", () => {
    const d = changed((d) => {
      const e = depthEntry(d);
      e["settlement"] = "auto";
      e["fetch_at"] = ["17:30Z"];
      e["parser"] = { engine: "snotel-hourly-depth@1", extract: { field: "SNWD" } };
    });
    bad([SRC, /fetch_at|publish_lag_min|endpoint/], d);
    const f = writeDepthSources(dir, d, lockFor(d));
    assert.throws(
      () => loadSources(f.sources, f.lock),
      (e: unknown) => e instanceof Error && !e.message.includes("not built yet"),
    );
  });
  it("kind resort_report with DEPTH_GAIN is refused (entry 30 made DEPTH_GAIN)", () => {
    bad(
      ["source 30", /DEPTH_GAIN|kind|metric/],
      changed((d) => {
        const e = depthEntry(d, 30);
        e["metric"] = "DEPTH_GAIN";
        e["day"] = { tz: "Africa/Abidjan", ends_at: "00:00", label: "end" };
        e["max_hs_mm"] = 6000;
        e["max_daily_mm"] = 1000;
      }),
    );
  });
  it("backup_id on a DEPTH_GAIN entry is refused (a second DEPTH_GAIN entry as the backup)", () => {
    bad(
      [SRC, "backup_id"],
      changed((d) => {
        const twin = structuredClone(depthEntry(d));
        twin["id"] = 41;
        twin["key"] = "snotel-example-upper";
        twin["name"] = "NRCS SNOTEL Example Upper (AK), hourly snow depth SNWD";
        sub(twin, "station")["station_id"] = "9998:AK:SNTL";
        sub(twin, "station")["name"] = "NRCS SNOTEL Example Upper";
        d.sources.push(twin);
        depthEntry(d)["backup_id"] = 41;
      }),
    );
  });
  it("backup_id pointing at an HN_SUM entry is refused", () => {
    bad([SRC, "backup_id"], changed(set("backup_id", 8)));
  });
  it("a second DEPTH_GAIN entry without backup_id loads (the twin alone is fine)", () => {
    const d = changed((x) => {
      const twin = structuredClone(depthEntry(x));
      twin["id"] = 41;
      twin["key"] = "snotel-example-upper";
      twin["name"] = "NRCS SNOTEL Example Upper (AK), hourly snow depth SNWD";
      sub(twin, "station")["station_id"] = "9998:AK:SNTL";
      sub(twin, "station")["name"] = "NRCS SNOTEL Example Upper";
      x.sources.push(twin);
    });
    assert.ok(ok(d).has(41));
  });
  it("an HN_SUM entry naming a DEPTH_GAIN entry as backup is refused", () => {
    bad(["source 7", "backup_id"], changed(set("backup_id", DEPTH_ID, 7)));
  });

  it("day.tz different from tz is refused", () => {
    bad(
      [SRC, "day"],
      changed((d) => (sub(depthEntry(d), "day")["tz"] = "UTC")),
    );
  });
  it("day.label start is refused", () => {
    bad(
      [SRC, /day|label/],
      changed((d) => (sub(depthEntry(d), "day")["label"] = "start")),
    );
  });
  for (const v of ["8:00", "24:00", "08:60"]) {
    it(`day.ends_at ${JSON.stringify(v)} is refused`, () => {
      bad(
        [SRC, /day|ends_at/],
        changed((d) => (sub(depthEntry(d), "day")["ends_at"] = v)),
      );
    });
  }
  for (const u of ["mm", "m", "IN", "inch", ""]) {
    it(`units ${JSON.stringify(u)} is refused`, () => {
      bad([SRC, "units"], changed(set("units", u)));
    });
  }
  it("a missing max_hs_mm is refused", () => {
    bad(
      [SRC, "max_hs_mm"],
      changed((d) => drop(depthEntry(d), "max_hs_mm")),
    );
  });
  for (const v of [0, -1, 20001, 1500.5, "6000", null, true]) {
    it(`max_hs_mm ${JSON.stringify(v)} is refused`, () => {
      bad([SRC, "max_hs_mm"], changed(set("max_hs_mm", v)));
    });
  }
  for (const v of [999, 1001, 2000, 500]) {
    it(`max_daily_mm ${v} is refused (DEPTH_GAIN needs 1000)`, () => {
      bad([SRC, "max_daily_mm"], changed(set("max_daily_mm", v)));
    });
  }
  it("max_hs_mm on an HN_SUM entry is refused", () => {
    bad(["source 7", "max_hs_mm"], changed(set("max_hs_mm", 6000, 7)));
  });
  for (const m of ["DEPTH", "depth_gain", "DEPTHGAIN", "HS"]) {
    it(`metric ${JSON.stringify(m)} is refused`, () => {
      bad([SRC, "metric"], changed(set("metric", m)));
    });
  }
  it("a missing station block is refused", () => {
    bad(
      [SRC, "station"],
      changed((d) => drop(depthEntry(d), "station")),
    );
  });
  it("a missing station.elevation_m is refused", () => {
    bad(
      [SRC, "elevation_m"],
      changed((d) => drop(sub(depthEntry(d), "station"), "elevation_m")),
    );
  });
});

describe("networks nrcs-snotel and jma-amedas (§20.4): DEPTH_GAIN only, pinned host", () => {
  it("nrcs-snotel on another host is refused", () => {
    bad(
      [SRC],
      changed((d) => {
        const e = depthEntry(d);
        e["endpoint"] = "https://example.org/snotel.csv";
        e["allowed_hosts"] = ["example.org"];
      }),
    );
  });
  it("jma-amedas on wcc.sc.egov.usda.gov (nrcs-snotel's host) is refused", () => {
    bad(
      [SRC],
      changed((d) => (sub(depthEntry(d), "station")["network"] = "jma-amedas")),
    );
  });
  for (const [network, host, engine, field] of [
    ["nrcs-snotel", "wcc.sc.egov.usda.gov", "snotel-hourly-depth@1", "SNWD"],
    ["jma-amedas", "www.jma.go.jp", "jma-amedas-point@1", "snow"],
  ] as const) {
    it(`${network} on a manual HN_SUM station (entry 7) is refused`, () => {
      bad(
        ["source 7", /network|metric|DEPTH_GAIN/],
        changed((d) => {
          const e = depthEntry(d, 7);
          sub(e, "station")["network"] = network;
          e["url"] = `https://${host}/station/page`;
          e["endpoint"] = `https://${host}/station/data`;
          e["allowed_hosts"] = [host];
        }),
      );
    });
    it(`${network} on an auto HN_SUM station with its own engine (${engine}, ${field}) is refused`, () => {
      bad(
        ["source 7", /network|metric|DEPTH_GAIN|engine/],
        changed((d) => {
          const e = depthEntry(d, 7);
          drop(e, "backup_id");
          e["settlement"] = "auto";
          e["fetch_at"] = ["08:30Z"];
          sub(e, "station")["network"] = network;
          e["url"] = `https://${host}/station/page`;
          e["endpoint"] = `https://${host}/station/data`;
          e["allowed_hosts"] = [host];
          e["parser"] = { engine, extract: { field } };
        }),
      );
    });
  }
  it("an HN_SUM network (meteoswiss) is not turned into a DEPTH_GAIN network by its host: nrcs-snotel entry with network meteoswiss is refused", () => {
    bad(
      [SRC],
      changed((d) => (sub(depthEntry(d), "station")["network"] = "meteoswiss")),
    );
  });
});

describe("the lock covers the DEPTH_GAIN fields (§20.10, §3.9 frozen fields, O13)", () => {
  const e = () => depthEntry(depthDoc());
  for (const [label, fn] of [
    ["metric", (x: Obj) => (x["metric"] = "HN_SUM")],
    ["max_hs_mm", (x: Obj) => (x["max_hs_mm"] = 5000)],
    ["units", (x: Obj) => (x["units"] = "cm")],
    ["day.ends_at", (x: Obj) => (sub(x, "day")["ends_at"] = "07:00")],
    ["station.network", (x: Obj) => (sub(x, "station")["network"] = "jma-amedas")],
    ["station.elevation_m", (x: Obj) => (sub(x, "station")["elevation_m"] = 460)],
    ["station.name", (x: Obj) => (sub(x, "station")["name"] = "NRCS SNOTEL Example Mid 2")],
  ] as const) {
    it(`lockHash changes when ${label} changes`, () => {
      const a = e();
      const b = structuredClone(a);
      fn(b);
      assert.notEqual(lockHash(b), lockHash(a));
    });
  }
  for (const [label, fn] of [
    ["max_hs_mm", set("max_hs_mm", 5000)],
    ["units", set("units", "cm")],
    ["day.ends_at", (d: Doc) => (sub(depthEntry(d), "day")["ends_at"] = "07:00")],
    ["station.elevation_m", (d: Doc) => (sub(depthEntry(d), "station")["elevation_m"] = 460)],
  ] as const) {
    it(`changing ${label} on the locked entry is refused (frozen)`, () => {
      bad([SRC, "frozen"], changed(fn), lockFor(depthDoc()));
    });
  }
  it("the lock for a DEPTH_GAIN (manual) entry has parser_hash null; a non-null one is refused", () => {
    const d = depthDoc();
    const lock = lockFor(d);
    assert.equal(lock.entries[String(DEPTH_ID)]!.parser_hash, null);
    lock.entries[String(DEPTH_ID)]!.parser_hash = "0".repeat(64);
    bad([SRC, "parser_hash"], d, lock);
  });
  it("an enabled DEPTH_GAIN entry missing from the lock is refused", () => {
    const d = depthDoc();
    const lock = lockFor(d);
    Reflect.deleteProperty(lock.entries, String(DEPTH_ID));
    bad([SRC], d, lock);
  });
});
