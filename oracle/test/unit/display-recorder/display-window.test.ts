// D39 part 2: a display-only report.stamp_window in display-parsers.yaml (TEST-CONTRACT "C: display recorder,
// part 2"; docs/oracle.md §13.3a, R2b review stamp-window rule). The override must pass the auto rule against the
// source's day.ends_at; without it the frozen window must pass; the override never reaches sources.yaml, the lock
// or loadSources output; the recorder then dates stamps with the override.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { effectiveEntry, loadDisplayParsers } from "../../../src/display-parsers.ts";
import { createRecorder } from "../../../src/display-recorder.ts";
import { loadSources, type SourceEntry } from "../../../src/sources.ts";
import { sec, snowbirdSnapshot, utc } from "../../helpers/checker.ts";
import {
  AUTO,
  fakeFetcher,
  manualOf,
  manualSources,
  parserBlock,
  parsersYaml,
  writeParsers,
} from "../../helpers/display-recorder.ts";
import { ORACLE_ROOT } from "../../helpers/paths.ts";
import { installOfflineFetch } from "../../helpers/readers.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

// Snowbird: day ends 05:30 local → allowed window from ≥ 04:30, to ≤ 13:30.
const sbWith = (stamp_window?: [string, string]): Record<string, unknown> => {
  const b = parserBlock(AUTO.snowbird());
  if (stamp_window) b.report = { field: "value", stamp: "stamp", stamp_window };
  return b;
};
const only101 = (b: Record<string, unknown>): string =>
  parsersYaml({ "100": null, "117": null, "200": null, "101": b });
const load = (text: string, sources = manualSources()) =>
  loadDisplayParsers(writeParsers(text), { sources });
function refused(text: string, sources = manualSources()): void {
  assert.throws(
    () => load(text, sources),
    (e: unknown) => {
      assert.ok(e instanceof Error);
      assert.match(e.message, /^config: display-parsers/);
      assert.match(e.message, /stamp_window/);
      return true;
    },
  );
}
/** Snowbird manual with a frozen window that fails the auto rule (allowed for manual entries). */
const badFrozen = (): Map<number, SourceEntry> => {
  const s = manualSources();
  const sb = manualOf(AUTO.snowbird());
  sb.report = { ...sb.report, stamp_window: ["02:00", "11:00"] };
  s.set(101, sb);
  return s;
};

describe("display stamp_window override", () => {
  it("an override inside the rule is used by effectiveEntry; the frozen one stays in the source", () => {
    const sources = manualSources();
    const m = load(only101(sbWith(["06:00", "11:00"])), sources);
    const e = effectiveEntry(sources.get(101)!, m.get(101)!);
    assert.deepEqual(e.report?.stamp_window, ["06:00", "11:00"]);
    assert.deepEqual(sources.get(101)!.report?.stamp_window, ["04:30", "11:00"]);
  });

  it("edges: from = ends_at − 60 min and to = ends_at + 8 h are accepted; 1 min beyond is refused", () => {
    load(only101(sbWith(["04:30", "13:30"])));
    refused(only101(sbWith(["04:29", "11:00"])));
    refused(only101(sbWith(["04:30", "13:31"])));
    refused(only101(sbWith(["09:00", "09:00"])));
    refused(only101(sbWith(["10:00", "06:00"])));
  });

  it("not HH:MM pairs → refused", () => {
    for (const w of [["5:00", "11:00"], ["05:00"], ["05:00", "11:00", "12:00"], ["05:00", "24:00"]])
      assert.throws(() =>
        load(only101({ ...sbWith(), report: { field: "value", stamp: "stamp", stamp_window: w } })),
      );
  });

  it("no override: a frozen window that fails the rule is refused; with a good override it loads", () => {
    refused(only101(sbWith()), badFrozen());
    const m = load(only101(sbWith(["05:00", "11:00"])), badFrozen());
    assert.deepEqual(effectiveEntry(badFrozen().get(101)!, m.get(101)!).report?.stamp_window, [
      "05:00",
      "11:00",
    ]);
  });

  it("no override and a good frozen window: the frozen one is used", () => {
    const sources = manualSources();
    const m = load(only101(sbWith()), sources);
    assert.equal(m.get(101)!.report?.stamp_window, undefined);
    assert.deepEqual(effectiveEntry(sources.get(101)!, m.get(101)!).report?.stamp_window, [
      "04:30",
      "11:00",
    ]);
  });

  it("the override never alters loadSources output, sources.yaml or the lock (live files)", () => {
    const yamlPath = join(ORACLE_ROOT, "sources.yaml");
    const lockPath = join(ORACLE_ROOT, "sources.lock.json");
    const yamlBefore = readFileSync(yamlPath);
    const lockBefore = readFileSync(lockPath);
    const before = loadSources(yamlPath, lockPath);
    const live = loadSources(yamlPath, lockPath);
    assert.equal(live.get(101)?.settlement, "manual");
    const frozen = structuredClone(live.get(101)!.report);
    load(only101(sbWith(["06:00", "11:00"])), live);
    assert.deepEqual(live.get(101)!.report, frozen, "the map passed in is not mutated");
    assert.deepEqual(loadSources(yamlPath, lockPath), before);
    assert.deepEqual(readFileSync(yamlPath), yamlBefore);
    assert.deepEqual(readFileSync(lockPath), lockBefore);
  });

  it("the recorder dates stamps with the override (05:30 is outside 06:00–11:00: nothing reported)", async () => {
    const sources = manualSources();
    const run = async (b: Record<string, unknown>): Promise<unknown[]> => {
      const parsers = load(only101(b), sources);
      const feedDir = join(makeTmpDir("pow-dwin"), "feed");
      const now = utc(2026, 12, 1, 12, 45);
      const rec = createRecorder({
        stateDir: makeTmpDir("pow-dwin-state"),
        feedDir,
        sources,
        parsers,
        display: new Map(),
        markets: () => [
          {
            market: "MktA",
            market_id: 7n,
            status: "Trading",
            window_start: sec(utc(2026, 11, 30, 12, 30)),
            window_end: sec(utc(2026, 12, 1, 12, 30)),
            final_seen_at_ms: null,
            notes: [],
            source_id: 101,
          },
        ],
        fetcher: fakeFetcher(
          () => now,
          () => snowbirdSnapshot("2026-12-01 05:30:00", "3", 0),
        ),
        now: () => now,
      });
      await rec.tick();
      rec.close();
      const f = JSON.parse(readFileSync(join(feedDir, "101.json"), "utf8")) as {
        pins_by_market: { MktA: { days: unknown[] } };
      };
      return f.pins_by_market.MktA.days;
    };
    assert.deepEqual(await run(sbWith()), [
      { day: "2026-12-01", mm: 76, agreeing_checkers: 0, status: "reported" },
    ]);
    assert.deepEqual(await run(sbWith(["06:00", "11:00"])), [
      { day: "2026-12-01", mm: null, agreeing_checkers: 0, status: "pending" },
    ]);
  });
});
