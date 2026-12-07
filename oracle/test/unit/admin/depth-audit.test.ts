// Regression tests for the depth phase-2 audit (docs/oracle.md §20.3 items 1–3, §20.4, §20.10):
// 1. the SNOTEL body must be the source's station and its snow-depth element in inches (a cm body, a
//    SWE/WTEQ body or another site is refused); a JMA point file of another station is refused;
// 2. depth-anchors works per SNAPSHOT (files sharing a capture stamp YYYYMMDDTHHMMSSZ, in capture
//    order): rows after the capture time are dropped and reported, each snapshot must itself reach
//    a + 120 min, the first qualifying snapshot wins and a later differing one is a revision, and a
//    file without a capture stamp is refused.
// Sources: fixture 40 (SNOTEL-like, station 1103:AK:SNTL, AKST, in) and 42 (JMA-like, 12471, JST, cm).
// SNOTEL variants are real-shaped: the fixture body with only the header or site lines changed.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AdminIo } from "../../../src/admin/shared.ts";
import { runTool, type RunResult } from "../../helpers/admin.ts";
import { writeDepthSources } from "../../helpers/depth.ts";
import { FIXTURES } from "../../helpers/paths.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";

type Readers = { snotelHourlyCsv: (text: string, tz: string) => unknown };
const readers = async (): Promise<Readers> => await import("../../../src/depth-readers.ts");
const tool = async (): Promise<(io: AdminIo) => Promise<number>> =>
  (
    (await import("../../../src/admin/depth-anchors.ts")) as unknown as {
      runDepthAnchors: (io: AdminIo) => Promise<number>;
    }
  ).runDepthAnchors;

const dir = makeTmpDir("depth-audit");
const files = writeDepthSources(dir);
let n = 0;
/** Writes `body` as <fresh subdir>/<name> and returns the path. */
function save(name: string, body: string): string {
  const d = join(dir, `f${n++}`);
  mkdirSync(d, { recursive: true });
  const p = join(d, name);
  writeFileSync(p, body);
  return p;
}
async function anchors(source: number, evidence: string[], at: string[]): Promise<RunResult> {
  return runTool(
    await tool(),
    [
      "--sources",
      files.sources,
      "--source",
      String(source),
      ...evidence.flatMap((e) => ["--evidence", e]),
      ...at.flatMap((a) => ["--at", a]),
    ],
    { chain: null, isTTY: false },
  );
}
function ok(r: RunResult): string {
  assert.equal(r.code, 0, r.all);
  assert.equal(r.chainCreated, false);
  assert.equal(r.fetchCalls.length, 0);
  return r.all;
}
function refused(r: RunResult): string {
  assert.equal(r.code, 2, r.all);
  assert.match(r.all, /refused:/, r.all);
  assert.doesNotMatch(r.all, /valid: yes/i, "no anchor printed as valid");
  return r.all;
}
const medianLines = (out: string) => out.split("\n").filter((l) => /median/i.test(l));

// ---------------------------------------------------------------- 1. SNOTEL body identity

const SNOTEL = readFileSync(
  join(FIXTURES, "depth", "snotel-1103", "20261201T124912Z.body"),
  "utf8",
);
const CM = SNOTEL.replace("Date,Snow Depth (in)", "Date,Snow Depth (cm)").replace(
  /Inches(\s+N\/A\s+SNWD)/,
  "Centimeters$1",
);
const SWE = SNOTEL.replace("Date,Snow Depth (in)", "Date,Snow Water Equivalent (in)")
  .replace(/# Snow Depth {4}/, "# Snow Water Equivalent ")
  .replace("SNWD          Total snow depth", "WTEQ          Snow water equivalent");
const OTHER_SITE = SNOTEL.replaceAll(
  "SNOTEL 1103: Mt. Alyeska, AK",
  "SNOTEL 1070: Other Site, AK",
).replaceAll("Mt. Alyeska (1103)", "Other Site (1070)");

describe("audit 1: the SNOTEL body must be this station's snow depth in inches", () => {
  it("guard: the variants differ from the real body only where intended", () => {
    assert.notEqual(CM, SNOTEL);
    assert.ok(CM.includes("Date,Snow Depth (cm)"));
    assert.notEqual(SWE, SNOTEL);
    assert.ok(SWE.includes("Snow Water Equivalent") && SWE.includes("WTEQ"));
    assert.ok(!SWE.includes("Date,Snow Depth (in)"));
    assert.ok(!OTHER_SITE.includes("1103"));
  });
  for (const [label, body] of [
    ["a `Date,Snow Depth (cm)` body", CM],
    ["a SWE (WTEQ, Snow Water Equivalent) body", SWE],
  ] as const) {
    it(`snotelHourlyCsv refuses ${label} (throws or returns no readings)`, async () => {
      const { snotelHourlyCsv } = await readers();
      let r: unknown;
      try {
        r = snotelHourlyCsv(body, "America/Anchorage");
      } catch (e) {
        assert.ok(e instanceof Error);
        return;
      }
      const x = r as { ok?: boolean; readings?: { mm?: number }[] };
      const valid = (x.readings ?? []).filter((v) => typeof v.mm === "number");
      assert.ok(x.ok === false || valid.length === 0, `accepted: ${valid.length} readings`);
    });
    it(`depth-anchors refuses ${label} for source 40`, async () => {
      refused(await anchors(40, [save("20261201T124912Z.body", body)], ["2026-11-30 08:00"]));
    });
  }
  it("depth-anchors refuses a body whose site is another station (1070, not 1103)", async () => {
    refused(await anchors(40, [save("20261201T124912Z.body", OTHER_SITE)], ["2026-11-30 08:00"]));
  });
  it("the real 1103 body is accepted for source 40 (control)", async () => {
    const out = ok(
      await anchors(40, [save("20261201T124912Z.body", SNOTEL)], ["2026-11-30 08:00"]),
    );
    assert.ok(
      medianLines(out).some((l) => /\b609 mm/.test(l)),
      out,
    );
  });
});

describe("audit 1b: a JMA point file of another station is refused entirely", () => {
  const REAL = readFileSync(
    join(FIXTURES, "depth", "jma-12471", "20261201T134030Z_20261201_18.body"),
    "utf8",
  );
  it("guard: the real file is pref 12, obs 471 throughout", () => {
    const d = JSON.parse(REAL) as Record<string, { prefNumber: number; observationNumber: number }>;
    for (const v of Object.values(d)) {
      assert.equal(v.prefNumber, 12);
      assert.equal(v.observationNumber, 471);
    }
  });
  for (const [label, fn] of [
    [
      "observationNumber 472 everywhere",
      (s: string) => s.replaceAll('"observationNumber":471', '"observationNumber":472'),
    ],
    ["prefNumber 13 everywhere", (s: string) => s.replaceAll('"prefNumber":12', '"prefNumber":13')],
    [
      "one entry of another station among good ones",
      (s: string) => s.replace('"observationNumber":471', '"observationNumber":472'),
    ],
  ] as const) {
    it(`${label} → refused (no reading of the file is used)`, async () => {
      const body = fn(REAL);
      assert.notEqual(body, REAL);
      refused(
        await anchors(42, [save("20261201T134030Z_20261201_18.body", body)], ["2026-12-01 20:00"]),
      );
    });
  }
});

// ---------------------------------------------------------------- 2. snapshots

const HEAD = [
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
].join("\n");
const snotelBody = (rows: [string, number][]) =>
  `${HEAD}\n${rows.map(([t, v]) => `2026-12-01 ${t},${v}`).join("\n")}\n`;
type JmaEntry = { snow?: [number | null, number | null] };
const jmaBody = (e: Record<string, JmaEntry>) =>
  JSON.stringify(
    Object.fromEntries(
      Object.entries(e).map(([hhmm, v]) => [
        `20261201${hhmm}00`,
        { prefNumber: 12, observationNumber: 471, ...v, temp: [-3.1, 0] },
      ]),
    ),
  );

describe("audit 2: depth-anchors works per snapshot (capture stamp, capture order)", () => {
  it("rows dated after the snapshot's capture time are dropped and reported (08:00 anchor → incomplete)", async () => {
    // Captured 2026-12-01T17:00:00Z = 08:00 AKST; rows 05:00–11:00 AKST; 09:00–11:00 are after it.
    const f = save(
      "20261201T170000Z.body",
      snotelBody([
        ["05:00", 25],
        ["06:00", 25],
        ["07:00", 25],
        ["08:00", 25],
        ["09:00", 25],
        ["10:00", 25],
        ["11:00", 25],
      ]),
    );
    const out = ok(await anchors(40, [f], ["2026-12-01 08:00"]));
    assert.match(out, /valid: no/i, out);
    assert.match(out, /\bincomplete\b/i, out);
    assert.match(out, /after (its|the) capture|dropped|future/i, `the drop is reported:\n${out}`);
  });
  it("control: the same rows captured at 20:00Z (11:00 AKST) give a valid 635 mm", async () => {
    const f = save(
      "20261201T200000Z.body",
      snotelBody([
        ["05:00", 25],
        ["06:00", 25],
        ["07:00", 25],
        ["08:00", 25],
        ["09:00", 25],
        ["10:00", 25],
        ["11:00", 25],
      ]),
    );
    const out = ok(await anchors(40, [f], ["2026-12-01 08:00"]));
    assert.match(out, /valid: yes/i, out);
    assert.ok(
      medianLines(out).some((l) => /\b635 mm/.test(l)),
      out,
    );
  });
  it("snapshot A holds 06:00–08:00 only, snapshot B only 11:00: the 08:00 anchor is not valid (never merged; reason few or incomplete)", async () => {
    const a = save(
      "20261201T000000Z_20261201_06.body",
      jmaBody({ "0600": { snow: [20, 0] }, "0700": { snow: [20, 0] }, "0800": { snow: [20, 0] } }),
    );
    const b = save("20261201T030000Z_20261201_09.body", jmaBody({ "1100": { snow: [20, 0] } }));
    for (const order of [
      [a, b],
      [b, a],
    ]) {
      const out = ok(await anchors(42, order, ["2026-12-01 08:00"]));
      assert.match(out, /valid: no/i, out);
      assert.match(out, /\b(few|incomplete)\b/i, out);
      assert.ok(!medianLines(out).some((l) => /\d+ mm/.test(l)), "no anchor value");
      assert.doesNotMatch(out, /valid: yes/i, out);
    }
  });
  it("JMA: one capture stamp with two blocks (_06 and _09) covering 06:00–10:00 gives a valid anchor", async () => {
    const stamp = "20261201T020000Z"; // 11:00 JST
    const a = save(
      `${stamp}_20261201_06.body`,
      jmaBody({ "0600": { snow: [20, 0] }, "0700": { snow: [20, 0] }, "0800": { snow: [21, 0] } }),
    );
    const b = join(a, "..", `${stamp}_20261201_09.body`);
    writeFileSync(
      b,
      jmaBody({ "0900": { snow: [21, 0] }, "1000": { snow: [22, 0] }, "1100": { snow: [22, 0] } }),
    );
    // 06:00–10:00: 200, 200, 210, 210, 220 → lower median 210.
    const out = ok(await anchors(42, [b, a], ["2026-12-01 08:00"]));
    assert.match(out, /valid: yes/i, out);
    assert.ok(
      medianLines(out).some((l) => /\b210 mm/.test(l)),
      out,
    );
  });
  /**
   * One complete capture for an 08:00 JST anchor: blocks _06 (06:00–08:00) and _09 (09:00–11:00) under the
   * same capture stamp (the JMA block rule needs both), every reading `cm`. Returns both paths.
   */
  const captureBoth = (stamp: string, cm: number): string[] => {
    const hours = (hs: string[]) =>
      jmaBody(Object.fromEntries(hs.map((t) => [t, { snow: [cm, 0] }])));
    const a = save(`${stamp}_20261201_06.body`, hours(["0600", "0700", "0800"]));
    const b = join(a, "..", `${stamp}_20261201_09.body`);
    writeFileSync(b, hours(["0900", "1000", "1100"]));
    return [a, b];
  };
  it("the first qualifying snapshot wins; a later differing one is reported as a revision", async () => {
    const first = captureBoth("20261201T020000Z", 20);
    const later = captureBoth("20261201T030000Z", 25);
    for (const order of [
      [...later, ...first],
      [...first, ...later],
    ]) {
      const out = ok(await anchors(42, order, ["2026-12-01 08:00"]));
      assert.match(out, /valid: yes/i, out);
      assert.ok(
        medianLines(out).some((l) => /\b200 mm/.test(l)),
        out,
      );
      assert.ok(!medianLines(out).some((l) => /\b250 mm/.test(l) && !/revision/i.test(l)), out);
      assert.match(out, /revision/i, out);
    }
  });
  it("a later snapshot with the same value is no revision", async () => {
    const out = ok(
      await anchors(
        42,
        [...captureBoth("20261201T020000Z", 20), ...captureBoth("20261201T030000Z", 20)],
        ["2026-12-01 08:00"],
      ),
    );
    assert.match(out, /valid: yes/i, out);
    assert.doesNotMatch(out, /revision/i, out);
  });
  for (const name of [
    "snotel.body",
    "capture.csv",
    "2026-12-01T170000Z.body",
    "20261201T1700Z.body",
    "x20261201T170000Z.body",
  ]) {
    it(`a file without a capture stamp in its name (${name}) is refused`, async () => {
      const f = save(
        name,
        snotelBody([
          ["06:00", 25],
          ["07:00", 25],
          ["08:00", 25],
          ["09:00", 25],
          ["10:00", 25],
        ]),
      );
      refused(await anchors(40, [f], ["2026-12-01 08:00"]));
    });
  }
});
