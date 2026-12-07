// docs/oracle.md §20.10 phase 2 and §20.4: oracle/src/depth-readers.ts. snotelHourlyCsv(text, tz):
// `#` comment lines, one header line, rows `YYYY-MM-DD HH:MM,<value>` in the station's local STANDARD
// time (fixed offset, no DST: Alaska is UTC−9 all year), inches, each reading floored once to mm
// (1 in → 25 mm), empty = missing. jmaAmedasPoint(json): keys YYYYMMDDHHmmss in JST, `snow: [cm, flag]`,
// flag 0 = valid, anything else or null = invalid, entries without `snow` ignored. Real public samples
// in test/fixtures/depth (NRCS SNOTEL Mt. Alyeska 1103, JMA AMeDAS 12471 Sounkyo; file names start with
// the capture time). Expected values are read off the files by hand.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { FIXTURES } from "../helpers/paths.ts";

type Reading = { at_ms: number; mm?: number; invalid?: string };
type Readers = {
  snotelHourlyCsv: (text: string, tz: string) => unknown;
  jmaAmedasPoint: (json: string) => unknown;
};
type DepthMod = {
  anchorValue: (r: Reading[], a: number, max: number) => { mm: number } | { none: string };
};
const readers = async (): Promise<Readers> => await import("../../src/depth-readers.ts");
const depth = async (): Promise<DepthMod> =>
  (await import("../../src/depth.ts")) as unknown as DepthMod;

const DIR = join(FIXTURES, "depth");
const SNOTEL_1 = readFileSync(join(DIR, "snotel-1103", "20261201T124912Z.body"), "utf8");
const SNOTEL_2 = readFileSync(join(DIR, "snotel-1103", "20261201T131915Z.body"), "utf8");
const JMA_18 = readFileSync(join(DIR, "jma-12471", "20261201T124912Z_20261201_18.body"), "utf8");
const JMA_21 = readFileSync(join(DIR, "jma-12471", "20261201T134030Z_20261201_21.body"), "utf8");

/** The readings of a result (an array, or `{readings}` as in §20.4's ParseResult). */
function readingsOf(r: unknown): Reading[] {
  if (Array.isArray(r)) return r as Reading[];
  const x = (r as { readings?: unknown }).readings;
  assert.ok(Array.isArray(x), `no readings in ${JSON.stringify(r)}`);
  return x as Reading[];
}
const valid = (rs: Reading[]) => rs.filter((r) => typeof r.mm === "number");
const mmAt = (rs: Reading[], ms: number) => valid(rs).filter((r) => r.at_ms === ms);
const akst = (y: number, mo: number, d: number, h: number) => Date.UTC(y, mo - 1, d, h + 9);
const jst = (y: number, mo: number, d: number, h: number) => Date.UTC(y, mo - 1, d, h - 9);
// §21.12a item 13: the reader takes the station data zone (NRCS dataTimeZone -9.0 = Etc/GMT+9), never a tz.
const snotel = async (text: string, tz = "Etc/GMT+9") =>
  readingsOf((await readers()).snotelHourlyCsv(text, tz));
const jma = async (json: string) => readingsOf((await readers()).jmaAmedasPoint(json));

describe("snotelHourlyCsv on a real Mt. Alyeska (1103) sample", () => {
  it("52 hourly rows, 2026-11-29 00:00 … 2026-12-01 03:00 AKST, all valid", async () => {
    const rs = await snotel(SNOTEL_1);
    assert.equal(valid(rs).length, 52);
    const times = valid(rs).map((r) => r.at_ms);
    assert.equal(Math.min(...times), akst(2026, 11, 29, 0));
    assert.equal(Math.max(...times), akst(2026, 12, 1, 3));
    assert.equal(new Set(times).size, 52, "one reading per hour");
  });
  it("AKST is UTC−9: 2026-11-29 00:00 local = 09:00Z", async () => {
    const rs = await snotel(SNOTEL_1);
    assert.deepEqual(
      mmAt(rs, Date.UTC(2026, 10, 29, 9)).map((r) => r.mm),
      [660],
    );
  });
  it("inches floored once per reading: 26 in → 660, 25 in → 635, 24 in → 609", async () => {
    const rs = await snotel(SNOTEL_1);
    assert.deepEqual(
      mmAt(rs, akst(2026, 11, 29, 2)).map((r) => r.mm),
      [660],
    );
    assert.deepEqual(
      mmAt(rs, akst(2026, 11, 29, 3)).map((r) => r.mm),
      [635],
    );
    assert.deepEqual(
      mmAt(rs, akst(2026, 11, 30, 8)).map((r) => r.mm),
      [609],
    );
    assert.deepEqual(
      mmAt(rs, akst(2026, 11, 30, 20)).map((r) => r.mm),
      [635],
    );
  });
  it("the later capture has one more hour (04:00) and the same earlier values", async () => {
    const a = valid(await snotel(SNOTEL_1));
    const b = valid(await snotel(SNOTEL_2));
    assert.equal(b.length, 53);
    for (const r of a)
      assert.deepEqual(
        mmAt(b, r.at_ms).map((x) => x.mm),
        [r.mm],
      );
    assert.deepEqual(
      mmAt(b, akst(2026, 12, 1, 4)).map((r) => r.mm),
      [635],
    );
  });
  it("anchors from the real sample: 11-29 08:00 → 635, 11-30 08:00 → 609, 11-30 20:00 → 635", async () => {
    const rs = await snotel(SNOTEL_1);
    const { anchorValue } = await depth();
    assert.equal((anchorValue(rs, akst(2026, 11, 29, 8), 6000) as { mm: number }).mm, 635);
    assert.equal((anchorValue(rs, akst(2026, 11, 30, 8), 6000) as { mm: number }).mm, 609);
    // 18:00 … 22:00: 24, 24, 25, 25, 25 in → 609, 609, 635, 635, 635 → lower median 635.
    assert.equal((anchorValue(rs, akst(2026, 11, 30, 20), 6000) as { mm: number }).mm, 635);
  });
});

describe("snotelHourlyCsv: format rules (synthetic rows)", () => {
  const HEAD = "# NRCS sample\n#\nDate,Snow Depth (in)\n";
  it("fixed standard time in July too: 2026-07-01 08:00 → 17:00Z (no AKDT)", async () => {
    const rs = await snotel(`${HEAD}2026-07-01 08:00,10\n`);
    assert.deepEqual(
      valid(rs).map((r) => r.at_ms),
      [Date.UTC(2026, 6, 1, 17)],
    );
  });
  it("across the US DST change (2027-03-14) the offset stays −9", async () => {
    const rs = await snotel(
      `${HEAD}2027-03-14 01:00,10\n2027-03-14 02:00,10\n2027-03-14 03:00,10\n`,
    );
    assert.deepEqual(
      valid(rs).map((r) => r.at_ms),
      [10, 11, 12].map((h) => Date.UTC(2027, 2, 14, h)),
    );
  });
  for (const [v, mm] of [
    ["1", 25],
    ["0", 0],
    ["24.5", 622],
    ["0.1", 2],
    ["100", 2540],
  ] as const) {
    it(`${v} in → ${mm} mm (floor of × 25.4, once)`, async () => {
      const rs = await snotel(`${HEAD}2026-12-01 08:00,${v}\n`);
      assert.deepEqual(
        valid(rs).map((r) => r.mm),
        [mm],
      );
    });
  }
  it("an empty value is missing (no valid reading at that hour)", async () => {
    const rs = await snotel(`${HEAD}2026-12-01 07:00,24\n2026-12-01 08:00,\n2026-12-01 09:00,24\n`);
    assert.deepEqual(mmAt(rs, akst(2026, 12, 1, 8)), []);
    assert.equal(valid(rs).length, 2);
  });
  it("comment lines are skipped; the header line is not a reading", async () => {
    const rs = await snotel(`${HEAD}# mid comment\n2026-12-01 08:00,24\n`);
    assert.equal(valid(rs).length, 1);
  });
});

describe("jmaAmedasPoint on a real AMeDAS 12471 sample", () => {
  it("only entries with snow count: 18:00, 19:00, 20:00 JST of 18 keys", async () => {
    const rs = valid(await jma(JMA_18));
    assert.deepEqual(
      rs.map((r) => r.at_ms).sort((a, b) => a - b),
      [18, 19, 20].map((h) => jst(2026, 12, 1, h)),
    );
  });
  it("keys are JST (UTC+9): 20261201180000 → 09:00Z; [19, 0] → 190 mm, [20, 0] → 200 mm", async () => {
    const rs = await jma(JMA_18);
    assert.deepEqual(
      mmAt(rs, Date.UTC(2026, 11, 1, 9)).map((r) => r.mm),
      [190],
    );
    assert.deepEqual(
      mmAt(rs, jst(2026, 12, 1, 19)).map((r) => r.mm),
      [200],
    );
    assert.deepEqual(
      mmAt(rs, jst(2026, 12, 1, 20)).map((r) => r.mm),
      [190],
    );
  });
  it("the 21 block: 21:00 → 190, 22:00 → 200", async () => {
    const rs = await jma(JMA_21);
    assert.equal(valid(rs).length, 2);
    assert.deepEqual(
      mmAt(rs, jst(2026, 12, 1, 22)).map((r) => r.mm),
      [200],
    );
  });
});

describe("jmaAmedasPoint: flags and shapes (synthetic)", () => {
  const one = (snow: unknown) =>
    JSON.stringify({ "20261201080000": { prefNumber: 12, snow, temp: [1.2, 0] } });
  it("flag 0 is valid", async () => {
    assert.deepEqual(
      valid(await jma(one([150, 0]))).map((r) => r.mm),
      [1500],
    );
  });
  for (const [label, snow] of [
    ["flag 1", [150, 1]],
    ["flag 5", [150, 5]],
    ["flag null", [150, null]],
    ["value null", [null, 0]],
    ["snow null", null],
  ] as const) {
    it(`${label} is not a valid reading`, async () => {
      assert.equal(valid(await jma(one(snow))).length, 0);
    });
  }
  it("decimal cm floor once: 19.5 cm → 195 mm, 0.05 cm → 0 mm", async () => {
    const t = JSON.stringify({
      "20261201070000": { snow: [19.5, 0] },
      "20261201080000": { snow: [0.05, 0] },
    });
    const rs = await jma(t);
    assert.deepEqual(
      mmAt(rs, jst(2026, 12, 1, 7)).map((r) => r.mm),
      [195],
    );
    assert.deepEqual(
      mmAt(rs, jst(2026, 12, 1, 8)).map((r) => r.mm),
      [0],
    );
  });
  it("an entry without snow is ignored, not a missing reading with a value", async () => {
    const t = JSON.stringify({ "20261201080000": { temp: [1, 0] } });
    assert.equal(valid(await jma(t)).length, 0);
  });
  it("a JST midnight key maps to 15:00Z of the previous UTC day", async () => {
    const t = JSON.stringify({ "20261202000000": { snow: [20, 0] } });
    assert.deepEqual(
      valid(await jma(t)).map((r) => r.at_ms),
      [Date.UTC(2026, 11, 1, 15)],
    );
  });
});
