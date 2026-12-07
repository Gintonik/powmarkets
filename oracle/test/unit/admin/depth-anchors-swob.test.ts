// docs/oracle.md §20.11 and §20.10: `depth-anchors` on an eccc-swob source. Evidence = saved hourly SWOB-ML files
// with capture-stamp names `<capture>_<YYYYMMDD>_<HH>.xml` (capture YYYYMMDDTHHMMSSZ, HH the file's UTC hour); all files of
// one capture form ONE snapshot; the §20.3 anchor rule unchanged (±120 min, through_ms ≥ a + 120 min, n ≥ 3, half
// within 100 mm, lower median); the FIRST qualifying snapshot wins, rows dated after their capture are dropped.
// Source 46 (fixtures/admin/depth-sources-swob.yaml): CWIS, America/Toronto (EST = UTC−5), cm, data_tz Etc/GMT+0.
// Real files: test/fixtures/depth/swob-cwis (15 cm in every hour 03..10Z of 2026-12-02). Written from the spec only.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AdminIo } from "../../../src/admin/shared.ts";
import { runTool, type RunResult } from "../../helpers/admin.ts";
import { SWOB_ID, depthEntry, swobDoc, writeDepthSources } from "../../helpers/depth.ts";
import { realSwob, swobXml, type SwobOpts } from "../../helpers/swob.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";

const tool = async (): Promise<(io: AdminIo) => Promise<number>> =>
  (
    (await import("../../../src/admin/depth-anchors.ts")) as unknown as {
      runDepthAnchors: (io: AdminIo) => Promise<number>;
    }
  ).runDepthAnchors;

const dir = makeTmpDir("depth-anchors-swob");
const files = writeDepthSources(dir, swobDoc());
const H = (h: number, d = 2) => Date.UTC(2026, 11, d, h);
const pad = (n: number) => String(n).padStart(2, "0");

let nDir = 0;
/** Writes one capture's files `<stamp>_<HH>.xml` into a fresh folder; body per hour (real file or synthetic). */
function capture(stamp: string, bodies: Record<number, string>, into?: string): string[] {
  const d = into ?? join(dir, `ev-${String(nDir++)}`);
  mkdirSync(d, { recursive: true });
  return Object.entries(bodies).map(([h, body]) => {
    const f = join(d, `${stamp}_20261202_${pad(Number(h))}.xml`);
    writeFileSync(f, body);
    return f;
  });
}
const real = (hours: number[]) => Object.fromEntries(hours.map((h) => [h, realSwob(h)]));
const synth = (hours: number[], o: SwobOpts | ((h: number) => SwobOpts)) =>
  Object.fromEntries(hours.map((h) => [h, swobXml(H(h), typeof o === "function" ? o(h) : o)]));

async function anchors(
  evidence: string[],
  at: string[],
  sources = files.sources,
): Promise<RunResult> {
  const argv = [
    "--sources",
    sources,
    "--source",
    String(SWOB_ID),
    ...evidence.flatMap((e) => ["--evidence", e]),
    ...at.flatMap((a) => ["--at", a]),
  ];
  return runTool(await tool(), argv, { chain: null, isTTY: false });
}
function ok(r: RunResult): string {
  assert.equal(r.code, 0, r.all);
  assert.equal(r.chainCreated, false, "no chain");
  assert.equal(r.fetchCalls.length, 0, "no network");
  return r.all;
}
function refused(r: RunResult): void {
  assert.equal(r.code, 2, r.all);
  assert.match(r.all, /refused:/, r.all);
}
const medianLines = (out: string) => out.split("\n").filter((l) => /median/i.test(l));
const hasMedian = (out: string, mm: number) =>
  medianLines(out).some((l) => new RegExp(`\\b${String(mm)} mm`).test(l));
const noMedian = (out: string) => !medianLines(out).some((l) => /\d+ mm/.test(l));

// 2026-12-02 03:00 America/Toronto (EST) = 08:00Z: window 06:00Z–10:00Z.
const A08Z = "2026-12-02 03:00";

describe("depth-anchors on the real CWIS files (one round captured 2026-12-02 10:23Z)", () => {
  const round = capture("20261202T102300Z", real([5, 6, 7, 8, 9, 10]));
  it("03:00 EST (08:00Z, files 06..10Z): 150 mm (15 cm), valid: yes", async () => {
    const out = ok(await anchors(round, [A08Z]));
    assert.ok(out.includes(A08Z), out);
    assert.ok(hasMedian(out, 150), out);
    assert.match(out, /valid: yes/i, out);
  });
  it("02:00 EST (07:00Z, files 05..09Z): 150 mm, valid", async () => {
    const out = ok(await anchors(round, ["2026-12-02 02:00"]));
    assert.ok(hasMedian(out, 150), out);
    assert.match(out, /valid: yes/i, out);
  });
  it("04:00 EST (09:00Z) needs a reading at 11:00Z: incomplete, no median value", async () => {
    const out = ok(await anchors(round, ["2026-12-02 04:00"]));
    assert.match(out, /valid: no/i, out);
    assert.match(out, /\bincomplete\b/i, out);
    assert.ok(noMedian(out), out);
  });
  it("the order of --evidence does not matter", async () => {
    const a = ok(await anchors(round, [A08Z]));
    const b = ok(await anchors([...round].reverse(), [A08Z]));
    assert.deepEqual(medianLines(a), medianLines(b));
  });
});

describe("depth-anchors (eccc-swob): one capture = one snapshot; the first qualifying snapshot wins", () => {
  it("a file dated after its capture is dropped (10:00Z file in a 09:59Z capture): incomplete", async () => {
    const ev = capture("20261202T095900Z", real([5, 6, 7, 8, 9, 10]));
    const out = ok(await anchors(ev, [A08Z]));
    assert.match(out, /valid: no/i, out);
    assert.match(out, /\bincomplete\b/i, out);
    assert.ok(noMedian(out), out);
  });
  it("files of different captures are never combined: 06..09Z in one capture, 10Z in a later one → not valid", async () => {
    const d = join(dir, "split");
    const a = capture("20261202T093700Z", real([4, 5, 6, 7, 8, 9]), d);
    const b = capture("20261202T100700Z", real([10]), d);
    const out = ok(await anchors([...a, ...b], [A08Z]));
    assert.match(out, /valid: no/i, out);
    assert.ok(noMedian(out), out);
  });
  it("an earlier capture that does not reach 10:00Z does not pin; the next complete capture does (160 mm)", async () => {
    const d = join(dir, "first-qualifying");
    // 09:37Z round: 04..09Z only (the current hour 10Z did not exist yet); 15 cm → would give 150 if it counted.
    const early = capture("20261202T093700Z", real([4, 5, 6, 7, 8, 9]), d);
    // 10:07Z round: 05..10Z at 16 cm.
    const mid = capture("20261202T100700Z", synth([5, 6, 7, 8, 9, 10], { value: "16" }), d);
    // 10:37Z round: 05..10Z at 15 cm (the real files): qualifies too, but later → a revision, not the value.
    const late = capture("20261202T103700Z", real([5, 6, 7, 8, 9, 10]), d);
    for (const order of [
      [...early, ...mid, ...late],
      [...late, ...mid, ...early],
    ]) {
      const out = ok(await anchors(order, [A08Z]));
      assert.match(out, /valid: yes/i, out);
      assert.ok(hasMedian(out, 160), out);
      assert.ok(!hasMedian(out, 150), out);
      assert.match(out, /conflict|revision/i, out);
    }
  });
  it("identical repeated files in two captures are no conflict", async () => {
    const d = join(dir, "same");
    const a = capture("20261202T100700Z", real([5, 6, 7, 8, 9, 10]), d);
    const b = capture("20261202T103700Z", real([5, 6, 7, 8, 9, 10]), d);
    const out = ok(await anchors([...a, ...b], [A08Z]));
    assert.ok(hasMedian(out, 150), out);
    assert.doesNotMatch(out, /conflict/i, out);
  });
});

describe("depth-anchors (eccc-swob): missing and flagged hours", () => {
  it("06Z MSNG and 07Z flagged (qa_summary 20): 3 valid of 5 → 150 mm, valid", async () => {
    const ev = capture(
      "20261202T100700Z",
      synth([5, 6, 7, 8, 9, 10], (h) =>
        h === 6 ? { value: "MSNG" } : h === 7 ? { qa: "20" } : {},
      ),
    );
    const out = ok(await anchors(ev, [A08Z]));
    assert.ok(hasMedian(out, 150), out);
    assert.match(out, /valid: yes/i, out);
  });
  it("three of five hours MSNG: 2 valid → few, not valid", async () => {
    const ev = capture(
      "20261202T100700Z",
      synth([5, 6, 7, 8, 9, 10], (h) => (h >= 6 && h <= 8 ? { value: "MSNG" } : {})),
    );
    const out = ok(await anchors(ev, [A08Z]));
    assert.match(out, /\bfew\b|valid: no/i, out);
    assert.ok(noMedian(out), out);
  });
  it("an MSNG file at 10Z still counts as reaching 10:00Z (through_ms is any timestamp present)", async () => {
    const ev = capture(
      "20261202T100700Z",
      synth([5, 6, 7, 8, 9, 10], (h) => (h === 10 ? { value: "MSNG" } : {})),
    );
    const out = ok(await anchors(ev, [A08Z]));
    assert.match(out, /valid: yes/i, out);
    assert.ok(hasMedian(out, 150), out);
  });
  it("−3 cm readings count as 0: anchor 0 mm, valid", async () => {
    const ev = capture("20261202T100700Z", synth([5, 6, 7, 8, 9, 10], { value: "-3" }));
    const out = ok(await anchors(ev, [A08Z]));
    assert.ok(hasMedian(out, 0), out);
    assert.match(out, /valid: yes/i, out);
  });
});

describe("depth-anchors (eccc-swob) refusals", () => {
  it("a file of another station (msc_id 7041313) is refused (exit 2)", async () => {
    const ev = capture(
      "20261202T100700Z",
      synth([5, 6, 7, 8, 9, 10], (h) => (h === 8 ? { mscId: "7041313" } : {})),
    );
    refused(await anchors(ev, [A08Z]));
  });
  it("a file in another unit (uom mm) is refused (exit 2)", async () => {
    const ev = capture(
      "20261202T100700Z",
      synth([5, 6, 7, 8, 9, 10], (h) => (h === 9 ? { uom: "mm", value: "150" } : {})),
    );
    refused(await anchors(ev, [A08Z]));
  });
  it("a file with a DOCTYPE is refused (exit 2)", async () => {
    const bodies = real([5, 6, 7, 8, 9, 10]);
    bodies[8] = bodies[8]!.replace("?>", '?><!DOCTYPE x [<!ENTITY a "1">]>');
    refused(await anchors(capture("20261202T100700Z", bodies), [A08Z]));
  });
  it("a file without a capture stamp (the Datamart's own name) is refused (exit 2)", async () => {
    const d = join(dir, "nostamp");
    mkdirSync(d, { recursive: true });
    const f = join(d, "2026-12-02-0800-CWIS-AUTO-swob.xml");
    writeFileSync(f, realSwob(8));
    refused(await anchors([f], [A08Z]));
  });
  it("an eccc-swob entry without station.data_tz: the sources file is refused", async () => {
    const doc = swobDoc();
    Reflect.deleteProperty(depthEntry(doc, SWOB_ID)["station"] as object, "data_tz");
    const f = writeDepthSources(dir, doc);
    const r = await anchors(
      capture("20261202T102300Z", real([5, 6, 7, 8, 9, 10])),
      [A08Z],
      f.sources,
    );
    assert.notEqual(r.code, 0, r.all);
    assert.match(r.all, /data_tz/);
  });
});

// ---------------------------------------------------------------- review / audit regressions

describe("review: a capture missing hours inside the anchor window is incomplete", () => {
  it("06Z = 100 cm, 07Z = 100 cm, 10Z = 150 cm, 08Z and 09Z missing → incomplete, never 1000 mm", async () => {
    // Without the rule the three readings would give n = 3, lower median 1000, two of three within 100 mm: a value.
    const ev = capture("20261202T100700Z", {
      6: swobXml(H(6), { value: "100" }),
      7: swobXml(H(7), { value: "100" }),
      10: swobXml(H(10), { value: "150" }),
    });
    const out = ok(await anchors(ev, [A08Z]));
    assert.match(out, /valid: no/i, out);
    assert.match(out, /\bincomplete\b/i, out);
    assert.ok(noMedian(out), out);
    assert.ok(!hasMedian(out, 1000), out);
  });
});

describe("review: file names must agree with the files", () => {
  it("a _20261202_08.xml whose date_tm is 10:00Z is refused (exit 2)", async () => {
    const bodies = real([5, 6, 7, 9, 10]);
    const ev = capture("20261202T100700Z", { ...bodies, 8: swobXml(H(10)) });
    refused(await anchors(ev, [A08Z]));
  });
  it("two files of the same hour in one capture (same name in two folders) are refused (exit 2)", async () => {
    const a = capture("20261202T100700Z", real([5, 6, 7, 8, 9, 10]), join(dir, "dup-a"));
    const b = capture("20261202T100700Z", real([8]), join(dir, "dup-b"));
    refused(await anchors([...a, ...b], [A08Z]));
  });
  it("two files of the same hour in one capture with different values are refused too", async () => {
    const a = capture("20261202T100700Z", real([5, 6, 7, 8, 9, 10]), join(dir, "dup-c"));
    const b = capture(
      "20261202T100700Z",
      { 8: swobXml(H(8), { value: "90" }) },
      join(dir, "dup-d"),
    );
    refused(await anchors([...a, ...b], [A08Z]));
  });
});

describe("§20.11 (updated): the old evidence name <capture>_<HH>.xml is refused", () => {
  it("20261202T100700Z_08.xml (no date) is refused (exit 2)", async () => {
    const d = join(dir, "oldname");
    mkdirSync(d, { recursive: true });
    const ev = [5, 6, 7, 8, 9, 10].map((h) => {
      const f = join(d, `20261202T100700Z_${pad(h)}.xml`);
      writeFileSync(f, realSwob(h));
      return f;
    });
    refused(await anchors(ev, [A08Z]));
  });
});
