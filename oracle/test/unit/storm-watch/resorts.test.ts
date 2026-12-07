// docs/components/storm-watch.md S1 tests: oracle/tools/storm-watch/resorts.ts prints the resorts we can settle
// (enabled entries of sources.yaml, grouped by `resort`) as JSON for scripts/storm-watch.py.
//
// Names chosen here where the spec leaves them open:
//   oracle/tools/storm-watch/resorts.ts (imports only ../../src/sources.ts and node: modules)
//     export interface WatchResort {
//       resort: string; region: string; lat: number | null; lon: number | null; tz: string;
//       source_ids: number[];   // ascending
//       auto: boolean;
//     }
//     /** Pure: the enabled entries grouped by `resort`; lat/lon/tz/region from the lowest id. */
//     export function resortsFromSources(entries: ReadonlyMap<number, SourceEntry>): WatchResort[];
//     CLI, run only under `if (import.meta.main)`:
//       node oracle/tools/storm-watch/resorts.ts --sources <path>     (lock: sources.lock.json beside it)
//       stdout: the JSON array (one line or pretty, plus "\n"), exit 0. A loadSources refusal: the loader's
//       message on stderr, nothing on stdout, exit 1.
//   The order of the array is not specified; these tests sort by `resort`.
//
// Fixture: test/fixtures/pricing/sources.yaml (copied, then edited in code and locked with lockOf):
//   Alyeska   410 enabled manual, 413 enabled made auto (one auto station is enough), 420 retired (left out)
//   Kurodake  411 (day.tz Asia/Tokyo), 422 (Asia/Kolkata), 423 (Asia/Tokyo), and 405: a copy of 422 (Asia/Kolkata)
//             moved 0.01 deg north, written LAST in the file. 405 is the lowest id, so lat/lon and tz are 405's
//             (not 411's, the first Kurodake entry in the file).
//   Alta      421 resort_report made auto: `auto` needs kind station, so false. 419: a manual copy of 421 with
//             tz America/Boise and day.tz UTC (like the Swiss reports in oracle/sources.yaml, e.g. 204: tz
//             Europe/Zurich, day.tz UTC; the loader requires day.tz = tz only for DEPTH_GAIN). Decision 15: Alta's
//             tz is 419's `tz` (not its day.tz UTC, not 421's tz America/Denver).
//   Snowbird  430 enabled manual, 431 a retired auto copy: a retired entry does not make it auto.
//   Ghost Peak 440 recording only, Old Hill 441 retired only: both left out.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { loadSources, type SourceEntry } from "../../../src/sources.ts";
import { autoDoc, lockOf } from "../../helpers/auto-sources.ts";
import { FIXTURES, REPO_ROOT } from "../../helpers/paths.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";

type Obj = Record<string, unknown>;
type Doc = { version: number; sources: Obj[] };

interface WatchResort {
  resort: string;
  region: string;
  lat: number | null;
  lon: number | null;
  tz: string;
  source_ids: number[];
  auto: boolean;
}
interface ResortsModule {
  resortsFromSources: (entries: ReadonlyMap<number, SourceEntry>) => WatchResort[];
}
const TOOL_REL = "oracle/tools/storm-watch/resorts.ts";
const tool = (): Promise<ResortsModule> => import("../../../tools/storm-watch/resorts.ts");

const BASE = parseYaml(readFileSync(join(FIXTURES, "pricing", "sources.yaml"), "utf8")) as Doc;

function entry(doc: Doc, id: number): Obj {
  const e = doc.sources.find((x) => x["id"] === id);
  assert.ok(e, `no entry ${id}`);
  return e;
}

function buildDoc(): Doc {
  const doc = structuredClone(BASE);
  const k405 = structuredClone(entry(doc, 422));
  k405["id"] = 405;
  k405["key"] = "storm-watch-kurodake-lowest";
  k405["resort_lat"] = 43.7362;
  (k405["station"] as Obj)["lat"] = 43.7633;
  const a419 = structuredClone(entry(doc, 421));
  a419["id"] = 419;
  a419["key"] = "storm-watch-alta-day-tz";
  a419["tz"] = "America/Boise";
  a419["day"] = { ...(a419["day"] as Obj), tz: "UTC" };
  const s431 = structuredClone(entry(doc, 430));
  s431["id"] = 431;
  s431["key"] = "storm-watch-snowbird-retired-auto";
  s431["status"] = "retired";
  const g440 = structuredClone(entry(doc, 410));
  g440["id"] = 440;
  g440["key"] = "storm-watch-ghost-recording";
  g440["status"] = "recording";
  g440["resort"] = "Ghost Peak";
  const o441 = structuredClone(entry(doc, 420));
  o441["id"] = 441;
  o441["key"] = "storm-watch-old-hill-retired";
  o441["resort"] = "Old Hill";
  doc.sources.push(s431, g440, o441, a419, k405); // 405 last in the file
  return autoDoc(doc, [413, 421, 431]);
}

/** Writes `doc` as sources.yaml + a matching sources.lock.json in a fresh dir; returns the yaml path. */
function writeDoc(doc: Doc, label = "storm-watch-resorts"): string {
  const dir = makeTmpDir(label);
  const p = join(dir, "sources.yaml");
  writeFileSync(p, stringifyYaml(doc));
  writeFileSync(join(dir, "sources.lock.json"), JSON.stringify(lockOf(doc)));
  return p;
}
const lockBeside = (p: string): string => join(p, "..", "sources.lock.json");

const byName = (a: WatchResort[]): WatchResort[] =>
  [...a].sort((x, y) => (x.resort < y.resort ? -1 : x.resort > y.resort ? 1 : 0));

const EXPECTED: WatchResort[] = [
  {
    resort: "Alta",
    region: "Rockies",
    // 419 and 421 are resort reports without resort_lat/resort_lon (see withoutAltaCoords)
    lat: null,
    lon: null,
    tz: "America/Boise", // 419's tz (Decision 15); its day.tz is UTC, 421's tz America/Denver
    source_ids: [419, 421],
    auto: false,
  },
  {
    resort: "Alyeska",
    region: "Alaska",
    lat: 60.9705,
    lon: -149.098,
    tz: "America/Anchorage",
    source_ids: [410, 413],
    auto: true,
  },
  {
    resort: "Kurodake",
    region: "Japan",
    lat: 43.7362,
    lon: 142.9551,
    tz: "Asia/Kolkata",
    source_ids: [405, 411, 422, 423],
    auto: false,
  },
  {
    resort: "Snowbird",
    region: "Utah",
    lat: 40.581,
    lon: -111.657,
    tz: "America/Denver",
    source_ids: [430],
    auto: false,
  },
];

/** Alta has no coordinates in any entry; the spec does not say what is printed then, so it is not checked. */
const withoutAltaCoords = (a: WatchResort[]): unknown[] =>
  byName(a).map((r) => (r.resort === "Alta" ? { ...r, lat: "?", lon: "?" } : r));

/** The loader's refusal message for `p` (the fixture must be refused). */
function loaderMessage(p: string): string {
  try {
    loadSources(p, lockBeside(p));
  } catch (e) {
    return (e as Error).message;
  }
  return assert.fail("fixture: the loader accepts this file");
}

function runTool(sourcesPath: string): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync(process.execPath, [TOOL_REL, "--sources", sourcesPath], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    timeout: 60_000,
    stdio: ["ignore", "pipe", "pipe"],
  });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

function assertRefused(p: string): void {
  const why = loaderMessage(p);
  const r = runTool(p);
  assert.equal(r.status, 1, r.stderr);
  assert.equal(r.stdout, "", "nothing on stdout");
  assert.ok(r.stderr.includes(why), `the cron log says why: ${why}\n--- stderr:\n${r.stderr}`);
}

describe("storm-watch resorts: the fixture", () => {
  it("loads with loadSources (so any failure below is the tool's)", () => {
    const p = writeDoc(buildDoc());
    const m = loadSources(p, lockBeside(p));
    assert.equal(m.get(405)?.day.tz, "Asia/Kolkata");
    assert.equal(m.get(411)?.day.tz, "Asia/Tokyo");
    assert.equal(m.get(419)?.day.tz, "UTC");
    assert.equal(m.get(419)?.tz, "America/Boise");
    assert.equal(m.get(421)?.tz, "America/Denver");
    assert.equal(m.get(413)?.settlement, "auto");
    assert.equal(m.get(421)?.settlement, "auto");
    assert.equal(m.get(421)?.kind, "resort_report");
    assert.equal(m.get(431)?.settlement, "auto");
    assert.equal(m.get(431)?.status, "retired");
    assert.equal(m.get(440)?.status, "recording");
  });
});

describe("storm-watch resorts: resortsFromSources (pure)", () => {
  const entries = (): ReadonlyMap<number, SourceEntry> => {
    const p = writeDoc(buildDoc());
    return loadSources(p, lockBeside(p));
  };

  it("groups enabled entries by resort; disabled entries and disabled-only resorts left out", async () => {
    const got = byName((await tool()).resortsFromSources(entries()));
    assert.deepEqual(
      got.map((r) => r.resort),
      ["Alta", "Alyeska", "Kurodake", "Snowbird"],
    );
    assert.deepEqual(
      got.map((r) => r.source_ids),
      [[419, 421], [410, 413], [405, 411, 422, 423], [430]],
      "ascending ids; 420 and 431 (retired) and 440 (recording) left out",
    );
  });

  it("exactly the spec's keys", async () => {
    for (const r of (await tool()).resortsFromSources(entries()))
      assert.deepEqual(Object.keys(r).sort(), [
        "auto",
        "lat",
        "lon",
        "region",
        "resort",
        "source_ids",
        "tz",
      ]);
  });

  it("lat/lon and tz come from the lowest id, not the first in the file", async () => {
    const k = (await tool()).resortsFromSources(entries()).find((r) => r.resort === "Kurodake");
    assert.ok(k);
    assert.equal(k.lat, 43.7362);
    assert.equal(k.lon, 142.9551);
    assert.equal(k.tz, "Asia/Kolkata", "405's tz, not 411's (Asia/Tokyo)");
  });

  it("Decision 15: tz is the lowest id's tz (the resort's own zone), not its day.tz", async () => {
    const a = (await tool()).resortsFromSources(entries()).find((r) => r.resort === "Alta");
    assert.ok(a);
    assert.equal(
      a.tz,
      "America/Boise",
      "419's tz; not its day.tz (UTC), not 421's tz (America/Denver)",
    );
  });

  it("auto: an enabled kind: station entry with settlement: auto", async () => {
    const got = (await tool()).resortsFromSources(entries());
    const auto = Object.fromEntries(got.map((r) => [r.resort, r.auto]));
    assert.deepEqual(auto, {
      Alyeska: true, // 413 auto, 410 manual: any one is enough
      Alta: false, // 421 is auto but a resort report
      Kurodake: false,
      Snowbird: false, // 431 is auto but retired
    });
  });

  it("the whole result", async () => {
    const got = (await tool()).resortsFromSources(entries());
    assert.deepEqual(withoutAltaCoords(got), withoutAltaCoords(EXPECTED));
  });

  it("no enabled entries: an empty list", async () => {
    const doc = buildDoc();
    doc.sources = doc.sources.filter((e) => e["status"] !== "enabled");
    const p = writeDoc(doc);
    assert.deepEqual((await tool()).resortsFromSources(loadSources(p, lockBeside(p))), []);
  });
});

describe("storm-watch resorts: CLI", () => {
  it("prints the JSON array, exit 0 (run from the repository root as the job does)", async () => {
    const p = writeDoc(buildDoc());
    const r = runTool(p);
    assert.equal(r.status, 0, r.stderr);
    const got = JSON.parse(r.stdout) as WatchResort[];
    assert.ok(Array.isArray(got));
    assert.deepEqual(withoutAltaCoords(got), withoutAltaCoords(EXPECTED));
    const pure = (await tool()).resortsFromSources(loadSources(p, lockBeside(p)));
    assert.deepEqual(byName(got), byName(JSON.parse(JSON.stringify(pure)) as WatchResort[]));
  });

  it("a frozen field changed after locking: loader refusal, exit 1", () => {
    const doc = buildDoc();
    const p = writeDoc(doc);
    const tampered = structuredClone(doc);
    entry(tampered, 410)["name"] = "tampered after locking";
    writeFileSync(p, stringifyYaml(tampered));
    assertRefused(p);
  });

  it("no lock beside the sources: loader refusal, exit 1", () => {
    const p = writeDoc(buildDoc());
    rmSync(lockBeside(p));
    assertRefused(p);
  });

  it("a sources file that is not valid YAML: loader refusal, exit 1", () => {
    const p = writeDoc(buildDoc());
    writeFileSync(p, "version: 1\nsources: [\n");
    assertRefused(p);
  });

  it("importing the module does not run the CLI", async () => {
    const m = await tool();
    assert.equal(typeof m.resortsFromSources, "function");
  });
});
