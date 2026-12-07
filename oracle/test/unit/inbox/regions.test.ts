// docs/oracle.md §13 (regions are an open list), §14.4 (regions.ts, config/regions.yaml).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadRegions } from "../../../src/inbox/regions.ts";
import { RefusalError } from "../../../src/inbox/refusal.ts";
import { REGIONS } from "../../helpers/powscout.ts";
import { REGIONS_YAML } from "../../helpers/paths.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";

const dir = makeTmpDir("regions");
let n = 0;
function yamlFile(text: string): string {
  const p = join(dir, `r${n++}.yaml`);
  writeFileSync(p, text);
  chmodSync(p, 0o644);
  return p;
}
function entries(list: readonly { name: string; code: string }[]): string {
  return (
    "regions:\n" +
    list
      .map((r) => `  - name: ${JSON.stringify(r.name)}\n    code: ${JSON.stringify(r.code)}`)
      .join("\n") +
    "\n"
  );
}
function refused(fn: () => unknown): void {
  assert.throws(fn, (e: unknown) => {
    assert.ok(e instanceof RefusalError, `expected RefusalError, got ${String(e)}`);
    assert.equal(e.code, "regions");
    assert.equal(e.exitCode, 2);
    return true;
  });
}

describe("config/regions.yaml", () => {
  it("holds the 10 regions of SPEC §6.5 with the §14.4 codes, in order, plus the owner's additions", () => {
    const got = loadRegions(REGIONS_YAML).map((r) => ({ name: r.name, code: r.code }));
    const spec = new Set(REGIONS.map((r) => r.name));
    assert.deepEqual(
      got.filter((r) => spec.has(r.name)),
      REGIONS.map((r) => ({ name: r.name, code: r.code })),
    );
    // owner additions (2026-12-02); their seasons are checked in regions-eastna.test.ts
    assert.deepEqual(
      got.filter((r) => !spec.has(r.name)).map((r) => r.code),
      ["PYRENEES", "CARPATHIANS", "CALIFORNIA", "EASTNA"],
    );
  });
});

describe("loadRegions", () => {
  it("loads a list written by hand", () => {
    const got = loadRegions(yamlFile(entries(REGIONS)));
    assert.equal(got.length, 10);
  });

  it("an added region is loaded (open list)", () => {
    const got = loadRegions(
      yamlFile(entries([...REGIONS, { name: "Pyrenees", code: "PYRENEES" }])),
    );
    assert.equal(got.length, 11);
    assert.deepEqual(got.map((r) => ({ name: r.name, code: r.code }))[10], {
      name: "Pyrenees",
      code: "PYRENEES",
    });
  });

  it("accepts a code with digits after the first letter", () => {
    assert.equal(loadRegions(yamlFile(entries([{ name: "Alps 2", code: "ALPS2" }]))).length, 1);
  });

  it("refuses a duplicate code", () => {
    refused(() =>
      loadRegions(yamlFile(entries([...REGIONS, { name: "Alps South", code: "ALPS" }]))),
    );
  });

  it("refuses a duplicate name", () => {
    refused(() => loadRegions(yamlFile(entries([...REGIONS, { name: "Alps", code: "ALPS2" }]))));
  });

  for (const code of [
    "alps",
    "AL-PS",
    "AL PS",
    "",
    "1ALPS",
    "A",
    "ALPS_SOUTH",
    "ÄLPS",
    "ABCDEFGHIJKLMNOPQ",
  ]) {
    it(`refuses the bad code ${JSON.stringify(code)}`, () => {
      refused(() => loadRegions(yamlFile(entries([{ name: "Somewhere", code }]))));
    });
  }

  it("refuses an empty name", () => {
    refused(() => loadRegions(yamlFile(entries([{ name: "", code: "SOMEWHERE" }]))));
  });

  it("refuses an entry without a name", () => {
    refused(() => loadRegions(yamlFile("regions:\n  - code: ALPS\n")));
  });

  it("refuses an entry without a code", () => {
    refused(() => loadRegions(yamlFile("regions:\n  - name: Alps\n")));
  });

  it("refuses a non-string code", () => {
    refused(() => loadRegions(yamlFile("regions:\n  - name: Alps\n    code: 5\n")));
  });

  it("refuses an empty list", () => {
    refused(() => loadRegions(yamlFile("regions: []\n")));
  });

  it("refuses a file without a `regions` list", () => {
    refused(() => loadRegions(yamlFile("- name: Alps\n  code: ALPS\n")));
  });

  it("refuses malformed YAML", () => {
    refused(() => loadRegions(yamlFile("regions:\n  - name: [Alps\n    code: ALPS\n")));
  });

  it("refuses a missing file", () => {
    refused(() => loadRegions(join(dir, "missing.yaml")));
  });
});

// ---------------------------------------------------------------------------------------------
// v0.9 (D31): `season: { from: "MM-DD", to: "MM-DD" }`, UTC dates, inclusive; from > to wraps;
// from == to is one day; 02-29, invalid dates and unknown keys inside `season` are load errors;
// no `season` key = in season all year.
type Loaded = { name: string; code: string; season?: { from: string; to: string } };
const seasonOf = (r: unknown) => (r as Loaded).season;
function withSeason(season: string): string {
  return `regions:\n  - name: Somewhere\n    code: SOMEWHERE\n    season: ${season}\n`;
}
const fromTo = (from: string, to: string) =>
  withSeason(`{ from: ${JSON.stringify(from)}, to: ${JSON.stringify(to)} }`);

describe("config/regions.yaml seasons (v0.9, D31)", () => {
  it("north 11-01–04-30 for eight regions, south 05-01–10-31 for Andes and New Zealand", () => {
    const spec = new Set(REGIONS.map((r) => r.name));
    const got = loadRegions(REGIONS_YAML).filter((r) => spec.has(r.name));
    assert.equal(got.length, 10);
    for (const r of got) {
      const south = r.name === "Andes" || r.name === "New Zealand";
      assert.deepEqual(
        seasonOf(r),
        south ? { from: "05-01", to: "10-31" } : { from: "11-01", to: "04-30" },
        r.name,
      );
    }
  });
});

describe("loadRegions: season", () => {
  it("loads a season as { from, to }", () => {
    const [r] = loadRegions(yamlFile(fromTo("11-01", "04-30")));
    assert.deepEqual(seasonOf(r), { from: "11-01", to: "04-30" });
  });

  it("a region without `season` has no season (in season all year)", () => {
    const got = loadRegions(
      yamlFile(
        'regions:\n  - name: Alps\n    code: ALPS\n    season: { from: "11-01", to: "04-30" }\n' +
          "  - name: Pyrenees\n    code: PYRENEES\n",
      ),
    );
    assert.equal(seasonOf(got[1]), undefined);
    assert.deepEqual(seasonOf(got[0]), { from: "11-01", to: "04-30" });
  });

  it("accepts the block style too", () => {
    const [r] = loadRegions(
      yamlFile(
        'regions:\n  - name: Andes\n    code: ANDES\n    season:\n      from: "05-01"\n      to: "10-31"\n',
      ),
    );
    assert.deepEqual(seasonOf(r), { from: "05-01", to: "10-31" });
  });

  for (const [from, to] of [
    ["03-15", "03-15"],
    ["01-01", "12-31"],
    ["12-31", "01-01"],
    ["02-28", "03-01"],
    ["01-31", "04-30"],
    ["06-30", "09-30"],
    ["11-30", "12-31"],
  ] as const) {
    it(`accepts ${from}–${to}`, () => {
      const [r] = loadRegions(yamlFile(fromTo(from, to)));
      assert.deepEqual(seasonOf(r), { from, to });
    });
  }

  for (const bad of [
    "13-01",
    "00-10",
    "02-29",
    "02-30",
    "04-31",
    "06-31",
    "09-31",
    "11-31",
    "11-00",
    "11-32",
    "1-01",
    "11-1",
    "11/01",
    "1101",
    "11-01-2026",
    "",
    " 11-01",
    "11-01 ",
    "Nov-01",
    "１１-０１",
  ]) {
    it(`refuses from ${JSON.stringify(bad)}`, () => {
      refused(() => loadRegions(yamlFile(fromTo(bad, "04-30"))));
    });
    it(`refuses to ${JSON.stringify(bad)}`, () => {
      refused(() => loadRegions(yamlFile(fromTo("11-01", bad))));
    });
  }

  for (const [label, season] of [
    ["an unknown key inside season", '{ from: "11-01", to: "04-30", tz: "UTC" }'],
    ["a missing `to`", '{ from: "11-01" }'],
    ["a missing `from`", '{ to: "04-30" }'],
    ["an empty season map", "{}"],
    ["season as a string", '"11-01–04-30"'],
    ["season as a list", '["11-01", "04-30"]'],
    ["numeric dates", "{ from: 1101, to: 430 }"],
  ] as const) {
    it(`refuses ${label}`, () => {
      refused(() => loadRegions(yamlFile(withSeason(season))));
    });
  }
});

describe("loadRegions: only name, code and season (review)", () => {
  for (const key of ["seasons", "Season", "season_", "note", "Name"]) {
    it(`an extra key ${key} on a region item is refused, naming it`, () => {
      const p = yamlFile(
        `regions:\n  - name: Alps\n    code: ALPS\n    ${key}: { from: "11-01", to: "04-30" }\n`,
      );
      assert.throws(
        () => loadRegions(p),
        (e: unknown) => {
          assert.ok(e instanceof RefusalError, `expected RefusalError, got ${String(e)}`);
          assert.equal(e.code, "regions");
          assert.equal(e.exitCode, 2);
          assert.ok(e.message.includes(key), `message should name ${key}: ${e.message}`);
          return true;
        },
      );
    });
  }
});
