// docs/pricing.md §11.14 A14 regression tests: SNOTEL CSV times are read with the offset of
// `station.data_tz` (Etc/GMT±n), never with day.tz's standard offset; anchors stay at day.ends_at in
// day.tz. Utah-like fixture source 430 (data_tz Etc/GMT+8, day.tz America/Denver = MST, UTC−7): the 08:00
// MST anchor is the CSV's 07:00 row, and the 06:00–10:00 MST window is CSV 05:00–09:00. Alaska
// (Etc/GMT+9) is unchanged. Parity with oracle/src/depth-readers.ts; attach replays with data_tz.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { snotelHourlyCsv as depthSnotel } from "../../../src/depth-readers.ts";
import {
  PRICING_FIXTURES,
  REAL,
  SRC,
  alyeska,
  assertPricing,
  assertRefused,
  jsonText,
  makeEnv,
  marketRecord,
  pricingFile,
  refPricing,
  runCli,
  snotelCsv,
  runPrice,
  station,
  wsMs,
  weMs,
  type Reading,
  type Scenario,
} from "../../helpers/pricing.ts";

const UT = SRC[430]!;
const valid = (rs: readonly Reading[]): [number, number][] =>
  rs.filter((r) => r.mm !== null).map((r) => [r.at, r.mm!]);
const csv = (rows: string[]) => `#x\nDate,Snow Depth (in)\n${rows.join("\n")}\n`;
/** 08:00 MST on 2026-11-30 = 15:00Z. */
const A_UT = Date.UTC(2026, 10, 30, 15);

describe("A14: Utah-like source (data_tz Etc/GMT+8, day.tz America/Denver)", () => {
  it("reader: the CSV 07:00 row is 15:00Z = the 08:00 MST anchor", async () => {
    const s = await station();
    const rs = s.snotelHourlyCsv(csv(["2026-11-30 07:00,40"]), "in", -480);
    assert.deepEqual(valid(rs), [[A_UT, 1016]]);
  });
  it("anchor window 06:00–10:00 MST = CSV 05:00..09:00 at UTC−8 (CSV 04:00 and 10:00 outside)", async () => {
    const s = await station();
    const rows = (hs: number[]) =>
      csv(hs.map((h) => `2026-11-30 ${String(h).padStart(2, "0")}:00,40`));
    // CSV 05..09 present, 04 and 10 missing: 5 readings at UTC−8; with day.tz's UTC−7 only 4 (06..09)
    const text = rows([5, 6, 7, 8, 9]);
    assert.deepEqual(
      { ...s.anchorValue(s.snotelHourlyCsv(text, "in", -480), A_UT, 6000) },
      {
        mm: 1016,
        n_valid: 5,
      },
    );
    assert.deepEqual(
      { ...s.anchorValue(s.snotelHourlyCsv(text, "in", -420), A_UT, 6000) },
      {
        mm: 1016,
        n_valid: 4,
      },
    );
    // CSV 09:00 (= 10:00 MST) is the window's last reading at UTC−8, outside at UTC−9
    const edge = rows([5, 6, 9]);
    assert.deepEqual(
      { ...s.anchorValue(s.snotelHourlyCsv(edge, "in", -480), A_UT, 6000) },
      {
        mm: 1016,
        n_valid: 3,
      },
    );
    assert.deepEqual(
      { ...s.anchorValue(s.snotelHourlyCsv(edge, "in", -540), A_UT, 6000) },
      {
        why: "few",
        n_valid: 2,
      },
    );
    // CSV 10:00 (= 11:00 MST) is outside
    assert.deepEqual(
      { ...s.anchorValue(s.snotelHourlyCsv(rows([10]), "in", -480), A_UT, 6000) },
      {
        why: "few",
        n_valid: 0,
      },
    );
  });
  it("price: anchors at 08:00 MST, each with exactly the 5 readings of CSV 05:00..09:00", async () => {
    // values only on UTC hours 13..17 (CSV 05..09 at UTC−8, MST 06..10); every other hour missing
    const sc = utah((at) => {
      const h = new Date(at).getUTCHours();
      return h >= 13 && h <= 17 ? String(40 + (h % 2)) : "";
    });
    const e = makeEnv();
    const ref = await refPricing(sc, e.tableBytes);
    const r = await runPrice(e, sc);
    assert.equal(r.code, ref.exit, r.all);
    const j = pricingFile(e).json;
    assertPricing(j, ref.file);
    assert.ok(j.station_check.anchors.length >= 13);
    for (const a of j.station_check.anchors) {
      assert.equal(new Date(Number(a.at) * 1000).getUTCHours(), 15, a.local);
      assert.ok(a.local.endsWith(" 08:00"));
      assert.equal(a.n_valid, 5, a.local);
    }
    assert.equal(ref.exit, 0);
  });
});

/** A 3-day Utah window (2026-12-02 08:00 MST = 15:00Z) with the given SNOTEL values. */
function utah(snotel: (atMs: number) => string): Scenario {
  return alyeska({
    source: UT,
    wsLocal: "2026-12-02 08:00",
    weLocal: "2026-12-05 08:00",
    snotel,
  });
}

describe("A14: Alaska (Etc/GMT+9) unchanged", () => {
  it("reader: AK 08:00 row → 17:00Z; price anchors at 17:00Z with 5 readings", async () => {
    const s = await station();
    assert.deepEqual(valid(s.snotelHourlyCsv(csv(["2026-11-30 08:00,30"]), "in", -540)), [
      [Date.UTC(2026, 10, 30, 17), 762],
    ]);
    const e = makeEnv();
    assert.equal((await runPrice(e, alyeska())).code, 0);
    for (const a of pricingFile(e).json.station_check.anchors) {
      assert.equal(new Date(Number(a.at) * 1000).getUTCHours(), 17);
      assert.equal(a.n_valid, 5);
    }
  });
});

describe("A14: readers parity with depth-readers.ts snotelHourlyCsv(text, dataTz, {stationId})", () => {
  it("real SNOTEL 1103 fixture, Etc/GMT+9", async () => {
    const s = await station();
    const text = readFileSync(join(REAL, "snotel-1103-hourly.csv"), "utf8");
    const theirs = depthSnotel(text, "Etc/GMT+9", { stationId: "1103:AK:SNTL" }).readings;
    assert.deepEqual(
      valid(s.snotelHourlyCsv(text, "in", -540)),
      theirs.map((r) => [r.at_ms, r.mm]),
    );
  });
  it("Utah-like fixture (snotel-766-utah-synthetic.csv), Etc/GMT+8", async () => {
    const s = await station();
    const text = readFileSync(join(PRICING_FIXTURES, "snotel-766-utah-synthetic.csv"), "utf8");
    const theirs = depthSnotel(text, "Etc/GMT+8", { stationId: "766:UT:SNTL" }).readings;
    assert.ok(theirs.length > 300);
    assert.deepEqual(
      valid(s.snotelHourlyCsv(text, "in", -480)),
      theirs.map((r) => [r.at_ms, r.mm]),
    );
    // and the first row "2026-11-17 00:00" is 08:00Z
    assert.equal(theirs[0]!.at_ms, Date.UTC(2026, 10, 17, 8));
  });
});

describe("A14: attach replays the station check with data_tz", () => {
  it("a Utah pricing whose station_check was made with UTC−7 or UTC−9 does not re-derive; UTC−8 attaches", async () => {
    // CSV 04:00 and 05:00 missing, CSV 10:00 deeper: UTC−8 sees 4 readings, UTC−7 5, UTC−9 3
    const sc = utah((at) => {
      const h = new Date(at).getUTCHours();
      return h === 12 || h === 13 ? "" : h === 18 ? "60" : "40";
    });
    const e = makeEnv();
    const r = await runPrice(e, sc);
    assert.equal(r.code, 0, r.all);
    const p = pricingFile(e);
    // the same served CSV (written at UTC−8) read with another offset
    const body = snotelCsv(sc);
    const check = async (offsetH: number) =>
      (
        await refPricing(
          {
            ...sc,
            source: { ...UT, dataOffsetH: offsetH },
            respond: (n) => (n === "snotel" ? new Response(body) : undefined),
          },
          e.tableBytes,
        )
      ).file.station_check;
    const right = await check(8);
    const wrongs = [await check(7), await check(9)];
    for (const w of wrongs) assert.notDeepEqual(w, right, "helper: offsets differ");
    mkdirSync(join(e.records, "markets"), { recursive: true });
    const recordPath = join(e.records, "markets", "2.json");
    const record = marketRecord({
      id: 2,
      sourceId: 430,
      ws: wsMs(sc),
      we: weMs(sc),
      writtenAt: "2026-12-01T15:00:00.000Z",
    });
    const run = () =>
      runCli(
        [
          "attach",
          "--market",
          "2",
          "--pricing",
          p.path,
          "--records",
          e.records,
          "--table",
          e.table,
          "--sources",
          e.sources,
        ],
        { nowMs: Date.UTC(2026, 11, 1, 15, 2, 11) },
      );
    writeFileSync(recordPath, jsonText(record));
    // a station check made with the wrong offset (day.tz's UTC−7, or Alaska's UTC−9) is refused
    for (const w of wrongs) {
      writeFileSync(p.path, jsonText({ ...p.json, station_check: w }));
      assertRefused(await run(), "pricing file does not re-derive: ");
    }
    // the station check made with data_tz (UTC−8) attaches
    writeFileSync(p.path, jsonText({ ...p.json, station_check: right }));
    const ok = await run();
    assert.equal(ok.code, 0, ok.all);
  });
});
