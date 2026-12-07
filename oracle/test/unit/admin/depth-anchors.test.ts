// docs/oracle.md §20.10 phase 2: the depth-anchors admin tool. `--source <id> --evidence <file>...
// --at "YYYY-MM-DD HH:MM"` (local in the source's tz, repeatable) prints each anchor's readings used, the
// lower median and validity; no network. Readings repeated across files are deduplicated (identical
// values are fine); a conflicting value for the same timestamp: the FIRST saved file counts (capture time
// at the start of the file name), and the conflict is reported. Sources: fixture entries 40 (SNOTEL-like,
// AKST, in) and 42 (JMA-like, JST, cm) of fixtures/admin/depth-sources.yaml; evidence: the real samples
// in fixtures/depth plus synthetic conflict files written here.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AdminIo } from "../../../src/admin/shared.ts";
import { runTool, type RunResult } from "../../helpers/admin.ts";
import {
  depthDoc,
  depthEntry,
  fixedLocal,
  utahDoc,
  writeDepthSources,
} from "../../helpers/depth.ts";
import { snotelCsv } from "../../helpers/stations.ts";
import { FIXTURES } from "../../helpers/paths.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";

// The spec does not say whether the tool is async; runTool awaits either.
const tool = async (): Promise<(io: AdminIo) => Promise<number>> =>
  (
    (await import("../../../src/admin/depth-anchors.ts")) as unknown as {
      runDepthAnchors: (io: AdminIo) => Promise<number>;
    }
  ).runDepthAnchors;

const dir = makeTmpDir("depth-anchors");
const files = writeDepthSources(dir);
const SNOTEL = join(FIXTURES, "depth", "snotel-1103");
const JMA = join(FIXTURES, "depth", "jma-12471");
const S1 = join(SNOTEL, "20261201T124912Z.body");
const S2 = join(SNOTEL, "20261201T131915Z.body");
const J18 = join(JMA, "20261201T124912Z_20261201_18.body");
const J21a = join(JMA, "20261201T124912Z_20261201_21.body");
const J21b = join(JMA, "20261201T131915Z_20261201_21.body");
const J21c = join(JMA, "20261201T134030Z_20261201_21.body");
const J18b = join(JMA, "20261201T131915Z_20261201_18.body");
const J18c = join(JMA, "20261201T134030Z_20261201_18.body");

async function anchors(source: number, evidence: string[], at: string[]): Promise<RunResult> {
  const argv = [
    "--sources",
    files.sources,
    "--source",
    String(source),
    ...evidence.flatMap((e) => ["--evidence", e]),
    ...at.flatMap((a) => ["--at", a]),
  ];
  return runTool(await tool(), argv, { chain: null, isTTY: false });
}
/** Exit 0, no chain and no network. */
function ok(r: RunResult): string {
  assert.equal(r.code, 0, r.all);
  assert.equal(r.chainCreated, false, "no chain");
  assert.equal(r.fetchCalls.length, 0, "no network");
  return r.all;
}
const medianLines = (out: string) => out.split("\n").filter((l) => /median/i.test(l));
/** No valid depth for the anchor (the spec's none: few | spread, or evidence too short). */
const NOT_VALID = /\bfew\b|\bspread\b|valid: no|not valid/i;

describe("depth-anchors on the real SNOTEL samples (source 40, AKST, inches)", () => {
  it("2026-11-30 08:00: median 609 mm (24 in), valid; 2026-11-29 08:00: 635 mm", async () => {
    const out = ok(await anchors(40, [S1, S2], ["2026-11-30 08:00", "2026-11-29 08:00"]));
    assert.ok(out.includes("2026-11-30 08:00"), out);
    assert.ok(out.includes("2026-11-29 08:00"), out);
    assert.ok(
      medianLines(out).some((l) => l.includes("609")),
      out,
    );
    assert.ok(
      medianLines(out).some((l) => l.includes("635")),
      out,
    );
    assert.doesNotMatch(out, /conflict/i, "identical repeated rows are no conflict");
  });
  it("evidence ending before a + 120 min (2026-12-01 08:00, after the data) gives no valid anchor", async () => {
    const out = ok(await anchors(40, [S1, S2], ["2026-12-01 08:00"]));
    assert.match(out, NOT_VALID, out);
    assert.ok(!medianLines(out).some((l) => /\d+ mm/.test(l)), "no median value printed");
  });
  it("two valid readings in the window (gaps in the series) → few, not valid", async () => {
    const gap = join(dir, "gap");
    mkdirSync(gap, { recursive: true });
    const f = join(gap, "20261202T000000Z.body");
    writeFileSync(
      f,
      // Real-shaped SNOTEL comment block (element SNWD in inches, site 1103), as in the fixtures.
      [
        "#------------------------------------------------- WARNING --------------------------------------------",
        "#",
        "# Data for the following site(s) are contained in this file:",
        "#",
        "#\tSNOTEL 1103: Mt. Alyeska, AK",
        "#",
        "# Element Name  Value Type  Function Type  Function Duration  Base Data  Measurement Units  Sensor Depth  Element Code  Description       ",
        "# Snow Depth    Value       None           Instantaneous      N/A        Inches             N/A           SNWD          Total snow depth  ",
        "#",
        "# Mt. Alyeska (1103) ",
        "# Alaska  SNOTEL Site - 1500 ft",
        "#",
        "Date,Snow Depth (in)",
        "",
      ].join("\n") +
        [
          "2026-12-01 05:00,25",
          "2026-12-01 06:00,25",
          "2026-12-01 07:00,",
          "2026-12-01 08:00,",
          "2026-12-01 09:00,",
          "2026-12-01 10:00,25",
          "2026-12-01 11:00,25",
          "2026-12-01 12:00,25",
        ].join("\n") +
        "\n",
    );
    const out = ok(await anchors(40, [f], ["2026-12-01 08:00"]));
    assert.match(out, NOT_VALID, out);
  });
  it("the order of --evidence does not change the result", async () => {
    const a = ok(await anchors(40, [S1, S2], ["2026-11-30 08:00"]));
    const b = ok(await anchors(40, [S2, S1], ["2026-11-30 08:00"]));
    assert.deepEqual(medianLines(a), medianLines(b));
  });
});

describe("depth-anchors on the real JMA samples (source 42, JST, cm)", () => {
  it("2026-12-01 20:00 (18:00–22:00): 190, 200, 190, 190, 200 → median 190 mm, valid", async () => {
    const out = ok(await anchors(42, [J18, J21a, J18b, J21b, J18c, J21c], ["2026-12-01 20:00"]));
    assert.ok(
      medianLines(out).some((l) => l.includes("190")),
      out,
    );
    assert.doesNotMatch(out, NOT_VALID, out);
  });
  it("repeated timestamps across files count once: 2026-12-01 20:30 has 21:00 and 22:00 only → few", async () => {
    // Window 18:30–22:30 (the evidence reaches 22:30). Without deduplication 21:00 (×3) and 22:00 (×2)
    // would give n = 5 and a valid 190.
    const out = ok(await anchors(42, [J21a, J21b, J21c], ["2026-12-01 20:30"]));
    assert.match(out, NOT_VALID, out);
    assert.doesNotMatch(out, /conflict/i, "identical values are no conflict");
  });
});

/** JMA point JSON for station 12471 (pref 12, obs 471): JST key `YYYYMMDDHHmm00` → snow cm (null = no snow key). */
const jma = (rows: [string, number | null][]) =>
  JSON.stringify(
    Object.fromEntries(
      rows.map(([k, cm]) => [
        `${k}00`,
        cm === null
          ? { prefNumber: 12, observationNumber: 471, temp: [-3.1, 0] }
          : { prefNumber: 12, observationNumber: 471, snow: [cm, 0] },
      ]),
    ),
  );

describe("depth-anchors: a conflicting value for one timestamp (first saved file counts)", () => {
  // Anchor 22:00 JST: window 20:00–24:00 needs blocks 20261201_18, 20261201_21 and 20261202_00; each capture
  // holds all three (§20.10 snapshots, JMA block rule).
  const cdir = join(dir, "conflict");
  mkdirSync(cdir, { recursive: true });
  const capture = (stamp: string, at2200: number) => {
    const files = [
      [`${stamp}_20261201_18.body`, jma([["202612012000", 19]])],
      [
        `${stamp}_20261201_21.body`,
        jma([
          ["202612012100", 19],
          ["202612012200", at2200],
          ["202612012300", at2200],
        ]),
      ],
      [`${stamp}_20261202_00.body`, jma([["202612020000", at2200]])],
    ] as const;
    return files.map(([n, body]) => {
      const f = join(cdir, n);
      writeFileSync(f, body);
      return f;
    });
  };
  const early = capture("20261202T000000Z", 20);
  const late = capture("20261202T010000Z", 30);
  it("the earlier capture wins whatever the argument order; the conflict is reported", async () => {
    for (const order of [
      [...late, ...early],
      [...early, ...late],
    ]) {
      const out = ok(await anchors(42, order, ["2026-12-01 22:00"]));
      // early: 190, 190, 200, 200, 200 → 200; late would give 190, 190, 300, 300, 300 → 300.
      assert.match(out, /valid: yes/i, out);
      assert.ok(
        medianLines(out).some((l) => /\b200 mm/.test(l)),
        out,
      );
      assert.ok(!medianLines(out).some((l) => /\b300\b/.test(l)), out);
      assert.match(out, /conflict|revision/i, out);
    }
  });
});

describe("depth-anchors: evidence must reach a + 120 min (§20.3 item 2, reason incomplete)", () => {
  const idir = join(dir, "incomplete");
  mkdirSync(idir, { recursive: true });
  /**
   * One capture of the two blocks an 08:00 JST anchor needs: _06 (06:00–08:00) and _09 (09:00 plus a last
   * key without snow at `lastKey`, which sets the end of the evidence). 200 mm throughout.
   */
  const capture = (stamp: string, lastKey: string) => {
    const a = join(idir, `${stamp}_20261201_06.body`);
    const b = join(idir, `${stamp}_20261201_09.body`);
    writeFileSync(
      a,
      jma([
        ["202612010600", 20],
        ["202612010700", 20],
        ["202612010800", 20],
      ]),
    );
    writeFileSync(
      b,
      jma([
        ["202612010900", 20],
        [lastKey, null],
      ]),
    );
    return [a, b];
  };
  it("evidence ending at a + 119 min (09:59 for 08:00) → valid: no, incomplete; no median value", async () => {
    const out = ok(
      await anchors(42, capture("20261201T020000Z", "202612010959"), ["2026-12-01 08:00"]),
    );
    assert.match(out, /valid: no/i, out);
    assert.match(out, /\bincomplete\b/i, out);
    assert.doesNotMatch(out, /valid: yes/i, out);
    assert.ok(!medianLines(out).some((l) => /\d+ mm/.test(l)), out);
  });
  it("evidence reaching exactly a + 120 min (10:00) → valid: yes, median 200 mm", async () => {
    const out = ok(
      await anchors(42, capture("20261201T020100Z", "202612011000"), ["2026-12-01 08:00"]),
    );
    assert.match(out, /valid: yes/i, out);
    assert.doesNotMatch(out, /\bincomplete\b/i, out);
    assert.ok(
      medianLines(out).some((l) => /\b200 mm/.test(l)),
      out,
    );
  });
  it("the real SNOTEL samples end before 2026-12-01 10:00 AKST: anchor 08:00 → valid: no, incomplete", async () => {
    const out = ok(await anchors(40, [S1, S2], ["2026-12-01 08:00"]));
    assert.match(out, /valid: no/i, out);
    assert.match(out, /\bincomplete\b/i, out);
  });
  it("review regression: a capture missing one needed JMA block (_09) → incomplete, even when its readings reach a + 120 min", async () => {
    // One _06 file that (unusually) holds 06:00–10:00: enough readings and time, but block _09 is missing.
    const f = join(idir, "20261201T020200Z_20261201_06.body");
    writeFileSync(
      f,
      jma([
        ["202612010600", 20],
        ["202612010700", 20],
        ["202612010800", 20],
        ["202612010900", 20],
        ["202612011000", 20],
      ]),
    );
    const out = ok(await anchors(42, [f], ["2026-12-01 08:00"]));
    assert.match(out, /valid: no/i, out);
    assert.match(out, /\bincomplete\b/i, out);
    assert.ok(!medianLines(out).some((l) => /\d+ mm/.test(l)), out);
  });
});

describe("depth-anchors refusals", () => {
  it("an unknown source is refused (exit 2)", async () => {
    const r = await anchors(99, [S1], ["2026-11-30 08:00"]);
    assert.equal(r.code, 2, r.all);
    assert.match(r.all, /refused:/);
  });
  it("an HN_SUM source is refused (exit 2)", async () => {
    const r = await anchors(7, [S1], ["2026-11-30 08:00"]);
    assert.equal(r.code, 2, r.all);
  });
  it("a malformed --at is refused (exit 2)", async () => {
    for (const at of ["2026-11-30", "2026-11-30 8:00", "2026-11-30T08:00", "2026-13-01 08:00"]) {
      const r = await anchors(40, [S1], [at]);
      assert.equal(r.code, 2, `${at}: ${r.all}`);
    }
  });
  it("no --evidence or a missing file is refused (exit 2)", async () => {
    assert.equal((await anchors(40, [], ["2026-11-30 08:00"])).code, 2);
    assert.equal((await anchors(40, [join(dir, "nope.body")], ["2026-11-30 08:00"])).code, 2);
  });
  it("no --at is refused (exit 2)", async () => {
    assert.equal((await anchors(40, [S1], [])).code, 2);
  });
});

// ---------------------------------------------------------------- §21.12a item 13 (data_tz)

describe("§21.12a item 13: depth-anchors reads SNOTEL rows in station.data_tz, never in tz", () => {
  // Source 44: tz America/Denver (MST = UTC−7), data_tz Etc/GMT+8. Rows are hourly in UTC−8, 2026-11-30 00:00 …
  // 2026-12-01 10:00; every row 20 in except 2026-12-01 08:00 and later (UTC−8) = 30 in.
  // Anchor 2026-12-01 08:00 MST = 15:00Z, window 13:00–17:00Z = 05:00–09:00 in UTC−8: 20,20,20,30,30 → lower median
  // 20 in = 508 mm. Read as UTC−7 (the standard time of tz) the window would be 06:00–10:00: 20,20,30,30,30 → 762.
  const utahFiles = writeDepthSources(dir, utahDoc());
  const H = 3_600_000;
  const rows: { date: string; inches: number | null }[] = [];
  for (let t = Date.UTC(2026, 10, 30, 8); t <= Date.UTC(2026, 11, 1, 18); t += H) {
    const local = fixedLocal(t, -8);
    rows.push({ date: local, inches: local >= "2026-12-01 08:00" ? 30 : 20 });
  }
  const evDir = join(dir, "utah");
  mkdirSync(evDir, { recursive: true });
  const ev = join(evDir, "20261201T180700Z.body");
  writeFileSync(ev, snotelCsv("766", "Snowbird, UT", rows));
  const run44 = async (at: string[], sources = utahFiles.sources): Promise<RunResult> =>
    runTool(
      await tool(),
      ["--sources", sources, "--source", "44", "--evidence", ev, ...at.flatMap((a) => ["--at", a])],
      { chain: null, isTTY: false },
    );

  it("2026-12-01 08:00 (America/Denver): median 508 mm (20 in), never 762", async () => {
    const out = ok(await run44(["2026-12-01 08:00"]));
    assert.ok(
      medianLines(out).some((l) => l.includes("508")),
      out,
    );
    assert.ok(!medianLines(out).some((l) => l.includes("762")), out);
  });
  it("2026-11-30 08:00: 508 mm", async () => {
    const out = ok(await run44(["2026-11-30 08:00"]));
    assert.ok(
      medianLines(out).some((l) => l.includes("508")),
      out,
    );
  });
  it("entry 40 without station.data_tz: the sources file is refused (no zone derived from tz)", async () => {
    const doc = depthDoc();
    Reflect.deleteProperty(depthEntry(doc, 40)["station"] as object, "data_tz");
    const f = writeDepthSources(dir, doc);
    const r = await anchors40(f.sources);
    assert.notEqual(r.code, 0, r.all);
    assert.match(r.all, /data_tz/);
  });
  async function anchors40(sources: string): Promise<RunResult> {
    return runTool(
      await tool(),
      ["--sources", sources, "--source", "40", "--evidence", S1, "--at", "2026-11-30 08:00"],
      { chain: null, isTTY: false },
    );
  }
});
