// docs/oracle.md §20.12 "Station placement (both DEPTH_GAIN and D21 station sources)":
// - distance: computed great-circle ≤ 25 km from the resort point (was 10 km depth, 5 km D21); the
//   declared distance_km must still agree within 0.05 km;
// - elevation: depth resort_base_m − 300 ≤ elevation_m ≤ resort_top_m + 300; D21 the same band (spec change 2026-12-03,
//   was base − 300 ≤ e ≤ top);
// - outside the band or beyond 25 km: refused unless the entry carries
//   `placement_waiver: { by: owner, date: "YYYY-MM-DD", reason: <1–200 chars> }`, a frozen field
//   covered by the lock.
// Written from the spec only. Base documents: the admin fixture + depth entries (helpers/depth.ts);
// depth entry 42 (jma-amedas, base 600, top 1984) and HN_SUM D21 entry 7 (meteoswiss, base 1620,
// top 3883) of the same document. Each refusal changes one thing in a valid document.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parse as parseYaml } from "yaml";
import { loadSources, lockHash } from "../../src/sources.ts";
import {
  depthDoc,
  depthEntry,
  lockFor,
  writeDepthSources,
  type Doc,
  type Lock,
  type Obj,
} from "../helpers/depth.ts";
import { makeTmpDir } from "../helpers/tmp.ts";

const dir = makeTmpDir("sources-placement");
const sub = (o: Obj, k: string) => o[k] as Obj;

const DEPTH = 42; // DEPTH_GAIN, base 600, top 1984
const D21 = 7; // HN_SUM station, base 1620, top 3883

function changed(...fns: ((d: Doc) => void)[]): Doc {
  const d = depthDoc();
  for (const fn of fns) fn(d);
  return d;
}
function ok(doc: Doc, lock: Lock = lockFor(doc)) {
  const f = writeDepthSources(dir, doc, lock);
  return loadSources(f.sources, f.lock);
}
function bad(frags: string[], doc: Doc, lock: Lock = lockFor(doc)): string {
  const f = writeDepthSources(dir, doc, lock);
  let msg = "";
  assert.throws(
    () => loadSources(f.sources, f.lock),
    (e: unknown) => {
      assert.ok(e instanceof Error, `expected an Error, got ${String(e)}`);
      assert.ok(e.message.startsWith("config: "), `not a config refusal: ${e.message}`);
      for (const fr of frags) {
        const hit = /^source \d+$/.test(fr)
          ? new RegExp(`${fr}\\b`).test(e.message)
          : e.message.includes(fr);
        assert.ok(hit, `message should contain ${fr}: ${e.message}`);
      }
      msg = e.message;
      return true;
    },
  );
  return msg;
}

const R = 6371.0088;
/** Great-circle distance (haversine, mean Earth radius), written here independently of src. */
function haversine(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const rad = Math.PI / 180;
  const a =
    Math.sin(((lat2 - lat1) * rad) / 2) ** 2 +
    Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(((lon2 - lon1) * rad) / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}
/** Put entry `id`'s station `km` due north of its resort point, with a correct declared distance. */
const north = (id: number, km: number) => (d: Doc) => {
  const e = depthEntry(d, id);
  const st = sub(e, "station");
  st["lat"] = Number(((e["resort_lat"] as number) + (km / R) * (180 / Math.PI)).toFixed(5));
  st["lon"] = e["resort_lon"];
  st["distance_km"] = Number(
    haversine(
      e["resort_lat"] as number,
      e["resort_lon"] as number,
      st["lat"] as number,
      st["lon"] as number,
    ).toFixed(3),
  );
};
const elevation = (id: number, m: number) => (d: Doc) => {
  sub(depthEntry(d, id), "station")["elevation_m"] = m;
};
const base = (id: number) => depthEntry(depthDoc(), id)["resort_base_m"] as number;
const top = (id: number) => depthEntry(depthDoc(), id)["resort_top_m"] as number;

const WAIVER = {
  by: "owner",
  date: "2026-12-02",
  reason: "Only machine-readable depth station in the valley; approved after review",
  rules: ["distance", "elevation"],
};
const waive =
  (id: number, w: unknown = WAIVER) =>
  (d: Doc) => {
    depthEntry(d, id)["placement_waiver"] = w;
  };

describe("§20.12 guard: the fixture entries are as this file assumes", () => {
  it("entry 42 is DEPTH_GAIN with base 600 / top 1984; entry 7 is a D21 HN_SUM station with base 1620 / top 3883", () => {
    const d = depthDoc();
    assert.equal(depthEntry(d, DEPTH)["metric"], "DEPTH_GAIN");
    assert.equal(base(DEPTH), 600);
    assert.equal(top(DEPTH), 1984);
    assert.equal(depthEntry(d, D21)["metric"], "HN_SUM");
    assert.equal(depthEntry(d, D21)["named_by_resort"], false);
    assert.equal(base(D21), 1620);
    assert.equal(top(D21), 3883);
    assert.ok(ok(d).has(DEPTH) && ok(d).has(D21));
  });
  it("north(24.9) gives a computed distance of 24.9 km (± 0.001), north(25.1) 25.1 km", () => {
    for (const km of [24.9, 25.1]) {
      const d = changed(north(DEPTH, km));
      const st = sub(depthEntry(d, DEPTH), "station");
      assert.ok(Math.abs((st["distance_km"] as number) - km) < 0.002, String(st["distance_km"]));
    }
  });
});

for (const [label, id] of [
  ["DEPTH_GAIN (entry 42)", DEPTH],
  ["D21 HN_SUM (entry 7)", D21],
] as const) {
  describe(`§20.12 distance, ${label}`, () => {
    it("10.5 km (beyond the old 10 km and 5 km limits) is accepted", () => {
      assert.ok(ok(changed(north(id, 10.5))).has(id));
    });
    it("24.9 km is accepted", () => {
      assert.ok(ok(changed(north(id, 24.9))).has(id));
    });
    it("25.1 km is refused without a waiver (names the source and the distance)", () => {
      bad([`source ${id}`, "distance"], changed(north(id, 25.1)));
    });
    it("25.1 km loads with an owner placement_waiver, and the entry carries it", () => {
      const e = ok(changed(north(id, 25.1), waive(id))).get(id)! as unknown as Obj;
      assert.deepEqual(e["placement_waiver"], WAIVER);
    });
    it("80 km loads with a waiver", () => {
      assert.ok(ok(changed(north(id, 80), waive(id))).has(id));
    });
    it("a waiver does not excuse a declared distance_km 0.06 km off the computed one", () => {
      bad(
        [`source ${id}`, "distance_km"],
        changed(north(id, 30), waive(id), (d) => {
          const st = sub(depthEntry(d, id), "station");
          st["distance_km"] = Number(((st["distance_km"] as number) + 0.06).toFixed(3));
        }),
      );
    });
    it("within the rule, a waiver is allowed and does not change what loads", () => {
      const e = ok(changed(waive(id))).get(id)!;
      assert.equal(e.station!.elevation_m, ok(depthDoc()).get(id)!.station!.elevation_m);
    });
  });
}

describe("§20.12 elevation band, DEPTH_GAIN (base − 300 .. top + 300)", () => {
  it("base − 300 (300 m) loads", () => {
    assert.ok(ok(changed(elevation(DEPTH, base(DEPTH) - 300))).has(DEPTH));
  });
  it("base − 200 (below the old base − 150 limit) loads", () => {
    assert.ok(ok(changed(elevation(DEPTH, base(DEPTH) - 200))).has(DEPTH));
  });
  it("base − 301 is refused without a waiver (names the elevation)", () => {
    bad([`source ${DEPTH}`, "elevation"], changed(elevation(DEPTH, base(DEPTH) - 301)));
  });
  it("base − 301 loads with a waiver", () => {
    assert.ok(ok(changed(elevation(DEPTH, base(DEPTH) - 301), waive(DEPTH))).has(DEPTH));
  });
  it("top + 300 loads, top + 301 is refused, and loads with a waiver", () => {
    assert.ok(ok(changed(elevation(DEPTH, top(DEPTH) + 300))).has(DEPTH));
    bad([`source ${DEPTH}`, "elevation"], changed(elevation(DEPTH, top(DEPTH) + 301)));
    assert.ok(ok(changed(elevation(DEPTH, top(DEPTH) + 301), waive(DEPTH))).has(DEPTH));
  });
  it("one waiver covers both distance and elevation outside the rule", () => {
    assert.ok(
      ok(changed(north(DEPTH, 40), elevation(DEPTH, base(DEPTH) - 400), waive(DEPTH))).has(DEPTH),
    );
  });
});

// §20.12 (spec change 2026-12-03): the D21 HN-station band is base − 300 .. top + 300, like depth stations.
describe("§20.12 elevation band, D21 (base − 300 .. top + 300)", () => {
  it("base − 300, top, top + 1 and top + 300 load", () => {
    assert.ok(ok(changed(elevation(D21, base(D21) - 300))).has(D21));
    assert.ok(ok(changed(elevation(D21, top(D21)))).has(D21));
    assert.ok(ok(changed(elevation(D21, top(D21) + 1))).has(D21));
    assert.ok(ok(changed(elevation(D21, top(D21) + 300))).has(D21));
  });
  it("base − 301 and top + 301 are refused without a waiver", () => {
    bad([`source ${D21}`, "elevation"], changed(elevation(D21, base(D21) - 301)));
    bad([`source ${D21}`, "elevation"], changed(elevation(D21, top(D21) + 301)));
  });
  it("base − 301 and top + 301 load with a waiver", () => {
    assert.ok(ok(changed(elevation(D21, base(D21) - 301), waive(D21))).has(D21));
    assert.ok(ok(changed(elevation(D21, top(D21) + 301), waive(D21))).has(D21));
  });
});

describe("§20.12 placement_waiver shape: malformed waivers are refused", () => {
  const reason = (s: string) => ({ ...WAIVER, reason: s });
  const without = (k: string) =>
    Object.fromEntries(Object.entries(WAIVER).filter(([key]) => key !== k));
  const cases: [string, unknown][] = [
    ["by: admin", { ...WAIVER, by: "admin" }],
    ["by: Owner", { ...WAIVER, by: "Owner" }],
    ["by missing", without("by")],
    ["date missing", without("date")],
    ["reason missing", without("reason")],
    ["an extra key", { ...WAIVER, approved: true }],
    ["date 2026-13-01", { ...WAIVER, date: "2026-13-01" }],
    ["date 2027-02-29 (not a real date)", { ...WAIVER, date: "2027-02-29" }],
    ["date 2026-12-2", { ...WAIVER, date: "2026-12-2" }],
    ["date 02.12.2026", { ...WAIVER, date: "02.12.2026" }],
    ["date with a time", { ...WAIVER, date: "2026-12-02T10:00:00Z" }],
    ["date as a number", { ...WAIVER, date: 20261202 }],
    ["an empty reason", reason("")],
    ["a reason of 201 characters", reason("r".repeat(201))],
    ["a reason with a control character", reason("ok\u0007yes")],
    ["a reason that is not text", { ...WAIVER, reason: 42 }],
    ["a string instead of an object", "approved"],
    ["a list", [WAIVER]],
    ["null", null],
    ["true", true],
  ];
  for (const [label, w] of cases) {
    it(`${label} is refused (names placement_waiver)`, () => {
      bad([`source ${DEPTH}`, "placement_waiver"], changed(north(DEPTH, 30), waive(DEPTH, w)));
    });
  }
  it("a malformed waiver is refused even where no waiver is needed", () => {
    bad([`source ${DEPTH}`, "placement_waiver"], changed(waive(DEPTH, { ...WAIVER, by: "admin" })));
  });
  for (const [label, r] of [
    ["1 character", "y"],
    ["200 characters", "r".repeat(200)],
    ["non-ASCII letters", "Le propriétaire a dit oui"],
  ] as const) {
    it(`a reason of ${label} is accepted`, () => {
      const e = ok(changed(north(DEPTH, 30), waive(DEPTH, reason(r)))).get(
        DEPTH,
      )! as unknown as Obj;
      assert.equal((e["placement_waiver"] as Obj)["reason"], r);
    });
  }
  it("date 2024-02-29 (a real past leap day) is accepted", () => {
    assert.ok(
      ok(changed(north(DEPTH, 30), waive(DEPTH, { ...WAIVER, date: "2024-02-29" }))).has(DEPTH),
    );
  });
});

describe("§20.12 placement_waiver is frozen: covered by the lock", () => {
  const e0 = () => depthEntry(depthDoc(), DEPTH);
  it("lockHash changes when a waiver is added", () => {
    assert.notEqual(lockHash({ ...e0(), placement_waiver: WAIVER }), lockHash(e0()));
  });
  for (const [k, v] of [
    ["by", "owner "],
    ["date", "2026-12-03"],
    ["reason", `${WAIVER.reason}.`],
  ] as const) {
    it(`lockHash changes when the waiver's ${k} changes`, () => {
      assert.notEqual(
        lockHash({ ...e0(), placement_waiver: { ...WAIVER, [k]: v } }),
        lockHash({ ...e0(), placement_waiver: WAIVER }),
      );
    });
  }
  it("lockHash of a waiver does not depend on its key order", () => {
    assert.equal(
      lockHash({
        ...e0(),
        placement_waiver: {
          reason: WAIVER.reason,
          date: WAIVER.date,
          by: "owner",
          rules: WAIVER.rules,
        },
      }),
      lockHash({ ...e0(), placement_waiver: WAIVER }),
    );
  });
  it("adding a waiver to an entry locked without one is refused (frozen)", () => {
    const withW = changed(waive(DEPTH));
    bad([`source ${DEPTH}`, "frozen"], withW, lockFor(depthDoc()));
  });
  it("removing a locked waiver is refused (frozen)", () => {
    const locked = changed(north(DEPTH, 30), waive(DEPTH));
    bad([`source ${DEPTH}`], changed(north(DEPTH, 30)), lockFor(locked));
  });
  it("editing a locked waiver's reason is refused (frozen)", () => {
    const locked = changed(north(DEPTH, 30), waive(DEPTH));
    const edited = changed(north(DEPTH, 30), waive(DEPTH, { ...WAIVER, reason: "changed later" }));
    bad([`source ${DEPTH}`, "frozen"], edited, lockFor(locked));
  });
  it("re-locked with the waiver, the entry loads", () => {
    const d = changed(north(DEPTH, 30), waive(DEPTH));
    assert.ok(ok(d, lockFor(d)).has(DEPTH));
  });
});

// ---------------------------------------------------------------------------------------------
// §20.12 "Waiver scope and ceiling (audit ruling, 2026-12-02)": `rules` names exactly which check is
// waived (the other still applies); a waived check has a hard ceiling (distance ≤ 100 km, elevation
// resort_base_m − 1000 .. resort_top_m + 1000); `date` not after the loader's current UTC date; no
// waiver on a named_by_resort: true entry.

const DIST = { ...WAIVER, rules: ["distance"] };
const ELEV = { ...WAIVER, rules: ["elevation"] };

describe("§20.12 waiver rules: only the named check is waived", () => {
  for (const [label, id] of [
    ["DEPTH_GAIN (entry 42)", DEPTH],
    ["D21 (entry 7)", D21],
  ] as const) {
    it(`${label}: a [distance] waiver lets 30 km load`, () => {
      assert.ok(ok(changed(north(id, 30), waive(id, DIST))).has(id));
    });
    it(`${label}: a [distance] waiver does not excuse an elevation outside the band`, () => {
      bad([`source ${id}`, "elevation"], changed(elevation(id, base(id) - 301), waive(id, DIST)));
      bad(
        [`source ${id}`, "elevation"],
        changed(north(id, 30), elevation(id, base(id) - 301), waive(id, DIST)),
      );
    });
    it(`${label}: an [elevation] waiver lets base − 301 load`, () => {
      assert.ok(ok(changed(elevation(id, base(id) - 301), waive(id, ELEV))).has(id));
    });
    it(`${label}: an [elevation] waiver does not excuse 25.1 km`, () => {
      bad([`source ${id}`, "distance"], changed(north(id, 25.1), waive(id, ELEV)));
    });
    it(`${label}: [elevation, distance] (either order) waives both`, () => {
      const both = { ...WAIVER, rules: ["elevation", "distance"] };
      assert.ok(ok(changed(north(id, 30), elevation(id, base(id) - 301), waive(id, both))).has(id));
    });
  }
});

describe("§20.12 waiver ceiling: distance ≤ 100 km, elevation base − 1000 .. top + 1000", () => {
  for (const [label, id] of [
    ["DEPTH_GAIN (entry 42)", DEPTH],
    ["D21 (entry 7)", D21],
  ] as const) {
    it(`${label}: with a [distance] waiver 100 km loads, 100.1 km is refused`, () => {
      assert.ok(ok(changed(north(id, 99.99), waive(id, DIST))).has(id));
      assert.ok(ok(changed(north(id, 100), waive(id, DIST))).has(id));
      bad([`source ${id}`, "distance"], changed(north(id, 100.1), waive(id, DIST)));
    });
    it(`${label}: with an [elevation] waiver top + 1000 loads, top + 1001 is refused`, () => {
      assert.ok(ok(changed(elevation(id, top(id) + 1000), waive(id, ELEV))).has(id));
      bad([`source ${id}`, "elevation"], changed(elevation(id, top(id) + 1001), waive(id, ELEV)));
    });
  }
  // entry 42's base − 1000 is below sea level (−400), outside elevation_m's own range; entry 7 is 1620.
  it("D21 (entry 7): with an [elevation] waiver base − 1000 (620 m) loads, base − 1001 is refused", () => {
    assert.equal(base(D21) - 1000, 620);
    assert.ok(ok(changed(elevation(D21, base(D21) - 1000), waive(D21, ELEV))).has(D21));
    bad(
      [`source ${D21}`, "elevation"],
      changed(elevation(D21, base(D21) - 1001), waive(D21, ELEV)),
    );
  });
});

describe("§20.12 waiver date and placement", () => {
  const today = new Date().toISOString().slice(0, 10);
  const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
  it("a waiver dated today (UTC) is accepted", () => {
    assert.ok(ok(changed(north(DEPTH, 30), waive(DEPTH, { ...WAIVER, date: today }))).has(DEPTH));
  });
  for (const date of [tomorrow, "2099-01-01"]) {
    it(`a future date ${date} is refused`, () => {
      bad(
        [`source ${DEPTH}`, "placement_waiver"],
        changed(north(DEPTH, 30), waive(DEPTH, { ...WAIVER, date })),
      );
    });
  }
  it("a waiver on a named_by_resort: true entry (entry 1) is refused", () => {
    assert.notEqual(
      depthEntry(depthDoc(), 1)["named_by_resort"],
      false,
      "guard: entry 1 is named by the resort",
    );
    bad(["source 1", "placement_waiver"], changed(waive(1)));
  });
});

describe("§20.12 waiver rules: shape", () => {
  const withRules = (rules: unknown) => ({ ...WAIVER, rules });
  const noRules = Object.fromEntries(Object.entries(WAIVER).filter(([k]) => k !== "rules"));
  for (const [label, w] of [
    ["missing", noRules],
    ["empty", withRules([])],
    ["duplicated", withRules(["distance", "distance"])],
    ["duplicated among two", withRules(["distance", "elevation", "distance"])],
    ["unknown (height)", withRules(["height"])],
    ["unknown beside a known one", withRules(["distance", "region"])],
    ["upper case", withRules(["Distance"])],
    ["a string, not a list", withRules("distance")],
    ["null", withRules(null)],
  ] as [string, unknown][]) {
    it(`rules ${label} is refused`, () => {
      bad([`source ${DEPTH}`, "placement_waiver"], changed(north(DEPTH, 30), waive(DEPTH, w)));
    });
  }
  it("rules is covered by the lock: [distance] → [distance, elevation] after locking is refused (frozen)", () => {
    const locked = changed(north(DEPTH, 30), waive(DEPTH, DIST));
    bad([`source ${DEPTH}`, "frozen"], changed(north(DEPTH, 30), waive(DEPTH)), lockFor(locked));
  });
});

describe("§20.12 the shipped lock is unchanged for entries without a waiver", () => {
  const ORACLE = new URL("../../", import.meta.url);
  const shipped = parseYaml(readFileSync(new URL("sources.yaml", ORACLE), "utf8")) as Doc;
  const lock = JSON.parse(readFileSync(new URL("sources.lock.json", ORACLE), "utf8")) as Lock;
  it("pinned: entry 100's lockHash is the committed 3ec20b50…fedad", () => {
    const e = depthEntry(shipped, 100);
    assert.equal(e["placement_waiver"], undefined);
    assert.equal(lockHash(e), "3ec20b502c441256d26c6470c819e9e92746b528a658ccef5ecd8c01d51fedad");
  });
  it("every locked entry of oracle/sources.yaml without a waiver hashes to its committed lock", () => {
    let n = 0;
    for (const [id, v] of Object.entries(lock.entries)) {
      const e = depthEntry(shipped, Number(id));
      if (e["placement_waiver"] !== undefined) continue;
      assert.equal(lockHash(e), v.sha256, `entry ${id}`);
      n++;
    }
    assert.ok(n > 0);
  });
});
