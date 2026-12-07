// docs/oracle.md §20.26 (BC ASWS SD.csv) and §20.27 (SWOB partner bc-tran): the readers, from real saved samples.
// Anchors by hand (lower median of the readings 14:00Z..18:00Z = 06:00..10:00 PST):
//   real 2026-12-04 body, 3A20P: 12-02 -> 90 cm, 12-03 -> 23 cm (23,23,24,23,23), 12-04 -> 22 cm (21,22,22,22,22)
//   past seasons (column extracts of SD_Archive.csv), 3A20P Callaghan / 2F10P Silver Star, mm at 16:00Z:
//     2023-24 d=01-05: Callaghan 500, 550, 1080; Silver Star 880, 980, 1070
//     2024-25 d=03-07: Callaghan 1020, 1000, 1330; Silver Star 1540, 1520, 1510
//     2025-26 d=02-22: Callaghan 930, 1090, 1510; Silver Star 1340, 1330, 1340   (anchors d-1, d, d+1)
//   bc-tran Southridge 31321: 12-03 and 12-04 both 71 cm (72,71,71,71,70) -> 710 mm
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  BC_ASWS_MAX_BYTES,
  bcAswsDepth,
  bcAswsExtract,
  bcAswsMm,
  swobBcTranDepth,
  swobDepth,
} from "../../../src/depth-readers.ts";
import {
  buildSnapshots,
  resolveAnchor,
  swobHourId,
  type SnapshotFile,
} from "../../../src/depth-snapshots.ts";
import { installOfflineFetch } from "../../helpers/readers.ts";
import {
  SEASONS,
  TAIL,
  TAIL_FETCHED,
  aswsText,
  column,
  tranName,
  tranText,
  utc,
} from "../../helpers/bc.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

const tail = aswsText(TAIL);
const FAR = utc(2030, 1, 1);
const asws = (text: string, id = "3A20P", capturedMs = FAR) =>
  bcAswsDepth(text, { stationId: id, capturedMs });
const anchorMm = (text: string, id: string, anchorMs: number, captured: number): number | null => {
  const p = asws(text, id, captured);
  const f: SnapshotFile = { name: "bc-asws.csv", stamp: "20261204T194112Z", captured, parse: p };
  const r = resolveAnchor(buildSnapshots([f]).snapshots, anchorMs, 4000);
  return r.pinned?.r.mm ?? null;
};

describe("§20.26 bcAswsMm: centimetre token to whole mm by digits", () => {
  for (const [tok, mm] of [
    ["22.0", 220],
    ["22", 220],
    ["22.57", 225],
    ["0.04", 0],
    ["188", 1880],
    ["10.7", 107],
    ["-0.4", -4],
    ["-5.1", -51],
    ["-0", 0],
    ["9999.9", 99999],
  ] as const)
    it(`${tok} -> ${String(mm)}`, () => {
      assert.equal(bcAswsMm(tok), mm);
    });
  for (const bad of ["", "1e2", "NaN", "abc", "1,5", "12345", "1.2345", " 5", "+5", "--5"])
    it(`refuses ${JSON.stringify(bad)}`, () => {
      assert.throws(() => bcAswsMm(bad), /depth reader/);
    });
});

describe("§20.26 the real 2026-12-04 body (141 stations)", () => {
  it("reads the 3A20P column: 96 h window, through = the station's newest non-blank cell (18:00Z, not the file's 19:00Z row)", () => {
    const p = asws(tail);
    assert.equal(p.stamps[0], utc(2026, 11, 30, 19));
    assert.equal(p.through_ms, utc(2026, 12, 4, 18));
    assert.equal(p.stamps.at(-1), utc(2026, 12, 4, 18));
    assert.equal(p.readings.length, p.stamps.length); // no blank inside the window for this station
    assert.deepEqual(p.readings.at(-1), { at_ms: utc(2026, 12, 4, 18), mm: 220 });
    // every reading is the real cell x 10 (independent split)
    const col = column(tail, "3A20P");
    for (const r of p.readings) assert.equal(r.mm, Number(col.get(r.at_ms)) * 10);
  });
  it("anchors at 16:00Z: 12-02 9 cm, 12-03 23 cm, 12-04 22 cm", () => {
    assert.equal(anchorMm(tail, "3A20P", utc(2026, 12, 2, 16), TAIL_FETCHED), 90);
    assert.equal(anchorMm(tail, "3A20P", utc(2026, 12, 3, 16), TAIL_FETCHED), 230);
    assert.equal(anchorMm(tail, "3A20P", utc(2026, 12, 4, 16), TAIL_FETCHED), 220);
  });
  it("2F05P has a blank at 12-03 18:00Z: its time is a stamp without a reading", () => {
    const p = asws(tail, "2F05P");
    assert.ok(p.stamps.includes(utc(2026, 12, 3, 18)));
    assert.ok(!p.readings.some((r) => r.at_ms === utc(2026, 12, 3, 18)));
  });
  it("a station whose newest cell is old does not reach later anchors: blank the last 3 cells of 3A20P", () => {
    const col = column(tail, "3A20P");
    assert.ok(col.size > 0);
    const lines = tail.split("\r\n");
    const head = lines[0]!.split(",");
    const c = head.findIndex((h) => h.startsWith("3A20P "));
    const cut = lines.map((l, i) => {
      if (i === 0 || !/^2026-12-04 1[6-8]:00/.test(l)) return l;
      const cells = l.split(",");
      cells[c] = "";
      return cells.join(",");
    });
    const p = asws(cut.join("\r\n"));
    assert.equal(p.through_ms, utc(2026, 12, 4, 15));
    assert.equal(anchorMm(cut.join("\r\n"), "3A20P", utc(2026, 12, 4, 16), TAIL_FETCHED), null);
  });
  it("a bad token in ANOTHER station's column never refuses this entry; one in its own window cells does", () => {
    const lines = tail.split("\r\n");
    const head = lines[0]!.split(",");
    const other = head.findIndex((h) => h.startsWith("2F10P "));
    const own = head.findIndex((h) => h.startsWith("3A20P "));
    const poke = (col: number, rowStart: string): string =>
      lines
        .map((l) => {
          if (!l.startsWith(rowStart)) return l;
          const cells = l.split(",");
          cells[col] = "1e2";
          return cells.join(",");
        })
        .join("\r\n");
    assert.doesNotThrow(() => asws(poke(other, "2026-12-04 15:00")));
    assert.throws(() => asws(poke(own, "2026-12-04 15:00")), /depth cell/);
    // older than the 96 h window: not read
    assert.doesNotThrow(() => asws(poke(own, "2026-11-30 05:00")));
  });
  it("the same body with LF line ends and without the last newline reads the same", () => {
    const lf = tail.replaceAll("\r\n", "\n").replace(/\n$/, "");
    assert.deepEqual(asws(lf), asws(tail));
  });
});

describe("§20.26 three past seasons (column extracts of SD_Archive.csv)", () => {
  const want: Record<string, { c: number[]; s: number[] }> = {
    "2023-24": { c: [500, 550, 1080], s: [880, 980, 1070] },
    "2024-25": { c: [1020, 1000, 1330], s: [1540, 1520, 1510] },
    "2025-26": { c: [930, 1090, 1510], s: [1340, 1330, 1340] },
  };
  for (const [season, def] of Object.entries(SEASONS)) {
    it(`${season}: Callaghan and Silver Star anchors around ${def.d.join("-")}`, () => {
      const text = aswsText(def.file);
      const [y, mo, d] = def.d;
      for (const [k, id] of [
        ["c", "3A20P"],
        ["s", "2F10P"],
      ] as const)
        [-1, 0, 1].forEach((off, i) => {
          const a = utc(y, mo, d + off, 16);
          assert.equal(
            anchorMm(text, id, a, utc(y, mo, d + 2, 1)),
            want[season]![k][i],
            `${id} ${season} ${String(off)}`,
          );
        });
    });
  }
  it("2C09Q is blank in these files: no readings, through null", () => {
    const p = asws(aswsText(SEASONS["2023-24"].file), "2C09Q");
    assert.equal(p.readings.length, 0);
    assert.equal(p.through_ms, null);
    assert.deepEqual(p.stamps, []);
  });
  it("integer tokens (no decimal) read exactly: 2025-26 3A20P 02-22 16:00Z = 109 cm -> 1090", () => {
    const p = asws(aswsText(SEASONS["2025-26"].file));
    assert.equal(p.readings.find((r) => r.at_ms === utc(2026, 2, 22, 16))?.mm, 1090);
  });
});

describe("§20.26 refusals (each edit on the real body fails the whole response)", () => {
  const lines = tail.split("\r\n");
  const edit = (f: (ls: string[]) => string[], eol = "\r\n"): string => f([...lines]).join(eol);
  const cases: [string, string][] = [
    ["a ragged row", edit((l) => ((l[10] = l[10]! + ",1.0"), l))],
    [
      "a double quote",
      edit((l) => ((l[0] = l[0]!.replace("Yellowhead Lake", '"Yellowhead Lake"')), l)),
    ],
    ["a bad time", edit((l) => ((l[10] = "2026-13-01 00:00" + l[10]!.slice(16)), l))],
    ["an off-grid time", edit((l) => ((l[10] = l[10]!.replace(":00,", ":30,")), l))],
    ["a repeated time", edit((l) => (l.splice(11, 0, l[10]!), l))],
    ["unordered times", edit((l) => (([l[10], l[11]] = [l[11]!, l[10]!]), l))],
    [
      "a wrong first header cell",
      edit((l) => ((l[0] = l[0]!.replace("DATE(UTC)", "DATE(PST)")), l)),
    ],
    [
      "a header cell without an id",
      edit((l) => ((l[0] = l[0]!.replace("1A02P McBride Upper", "McBride")), l)),
    ],
    [
      "a repeated header id",
      edit((l) => ((l[0] = l[0]!.replace("1A02P McBride Upper", "1A01P Other")), l)),
    ],
    ["an empty line inside", edit((l) => (l.splice(5, 0, ""), l))],
    ["no data row", lines[0]! + "\r\n"],
    ["an empty body", ""],
  ];
  for (const [label, text] of cases)
    it(`${label} -> refused`, () => {
      assert.throws(() => asws(text), /depth reader/);
    });
  it("a station without a column (SWE-only 2A06P) -> refused", () => {
    assert.throws(() => asws(tail, "2A06P"), /no column for station 2A06P/);
  });
  it("a station id that is not an ASWS id -> refused", () => {
    assert.throws(() => asws(tail, "3a20p"), /not like 3A20P/);
  });
  it("a stray carriage return -> refused", () => {
    assert.throws(
      () => asws(tail.replace("2026-12-04 15:00", "2026-12-04\r15:00")),
      /depth reader/,
    );
  });
  it("a body over 8 MiB is refused unread", () => {
    assert.throws(() => asws(tail + "x".repeat(BC_ASWS_MAX_BYTES)), /larger than 8 MiB/);
  });
  it("an error text echoes at most about 40 characters of a bad token", () => {
    try {
      bcAswsMm("9".repeat(200));
      assert.fail("no throw");
    } catch (e) {
      assert.ok((e as Error).message.length < 160);
    }
  });
});

describe("§20.26 the evidence extract", () => {
  for (const [name, id] of [
    [TAIL, "3A20P"],
    [TAIL, "2F05P"],
    [SEASONS["2024-25"].file, "2F10P"],
  ] as const)
    it(`${name} ${id}: extract = header + own column, the same parse as the full body`, () => {
      const text = aswsText(name);
      const x = bcAswsExtract(text, { stationId: id, capturedMs: FAR });
      assert.ok(x.endsWith("\r\n"));
      const xl = x.split("\r\n");
      assert.equal(xl[0]!.split(",").length, 2);
      assert.ok(xl[0]!.startsWith("DATE(UTC)," + id + " "));
      assert.ok(x.length < text.length);
      assert.deepEqual(asws(x, id), asws(text, id));
    });
});

// ------------------------------------------------------------------------------------------------ bc-tran

describe("§20.27 swobBcTranDepth on the real partner files", () => {
  const f = (id: string, h: number, d = 4): string => tranText(tranName(id, 2026, 12, d, h));
  const hour = (d: number, h: number): string => `202612${String(d).padStart(2, "0")}_${String(h)}`;
  it("Southridge 31321 18:00Z 12-04: 70 cm -> 700 mm at 18:00Z, through 18:00Z", () => {
    const p = swobBcTranDepth(f("31321", 18), { stationId: "31321", hour: "20261204_18" });
    assert.deepEqual(p.readings, [{ at_ms: utc(2026, 12, 4, 18), mm: 700 }]);
    assert.equal(p.through_ms, utc(2026, 12, 4, 18));
    assert.deepEqual(p.stamps, [utc(2026, 12, 4, 18)]);
  });
  it("Little Dragon Snow 37223: 290 mm; Strawberry Pass 32221: 330 mm", () => {
    assert.equal(
      swobBcTranDepth(f("37223", 18), { stationId: "37223", hour: "20261204_18" }).readings[0]?.mm,
      290,
    );
    assert.equal(
      swobBcTranDepth(f("32221", 18), { stationId: "32221", hour: "20261204_18" }).readings[0]?.mm,
      330,
    );
  });
  it("Panorama 37291 reports MSNG: no reading, the time still counts", () => {
    const p = swobBcTranDepth(f("37291", 18), { stationId: "37291", hour: "20261204_18" });
    assert.deepEqual(p.readings, []);
    assert.equal(p.through_ms, utc(2026, 12, 4, 18));
  });
  it("anchors 12-03 and 12-04 16:00Z of Southridge are 710 mm (hour completeness holds)", () => {
    for (const d of [3, 4]) {
      const files: SnapshotFile[] = [14, 15, 16, 17, 18].map((h) => ({
        name: `${hour(d, h)}.xml`,
        stamp: "20261204T190000Z",
        captured: utc(2026, 12, 4, 19),
        parse: swobBcTranDepth(f("31321", h, d), { stationId: "31321", hour: hour(d, h) }),
      }));
      const r = resolveAnchor(buildSnapshots(files).snapshots, utc(2026, 12, d, 16), 4000, {
        swobHours: true,
      });
      assert.equal(r.pinned?.r.mm, 710, `12-0${String(d)}`);
    }
  });
  it("swobHourId reads a bc-tran file name and still an ICAO one", () => {
    const base = "https://dd.weather.gc.ca/today/observations/swob-ml/";
    assert.equal(
      swobHourId(`${base}partners/bc-tran/20261204/31321/${tranName("31321", 2026, 12, 4, 18)}`),
      "20261204_18",
    );
    assert.equal(
      swobHourId(`${base}20261202/CWIS/2026-12-02-0800-CWIS-AUTO-swob.xml`),
      "20261202_08",
    );
    assert.equal(swobHourId(`${base}x/2026-12-02-0800-bc-tran-3132-AUTO-swob.xml`), null);
  });
  const x = f("31321", 18);
  const opt = { stationId: "31321", hour: "20261204_18" };
  const refuse = (label: string, text: string, o = opt): void => {
    it(`${label} -> refused`, () => {
      assert.throws(() => swobBcTranDepth(text, o), /depth reader/);
    });
  };
  refuse("another station id asked for", x, { stationId: "31322", hour: "20261204_18" });
  refuse(
    "a stn_id of another station",
    x.replace(
      'name="stn_id" uom="unitless" value="31321"',
      'name="stn_id" uom="unitless" value="31322"',
    ),
  );
  refuse("a missing stn_id", x.replace(/<element name="stn_id"[^>]*\/>/, ""));
  refuse("a msc_id of another station", x.replace("BC_TRAN_31321", "BC_TRAN_31322"));
  refuse("a missing msc_id", x.replace(/<element name="msc_id"[^>]*\/>/, ""));
  refuse("another data provider", x.replace('value="BC-TRAN"', 'value="BC-WMB"'));
  refuse("a date_tm in another hour", x, { stationId: "31321", hour: "20261204_17" });
  refuse(
    "a depth unit other than cm",
    x.replace('name="snw_dpth" uom="cm"', 'name="snw_dpth" uom="mm"'),
  );
  refuse(
    "a depth value that is not a decimal",
    x.replace('name="snw_dpth" uom="cm" value="70"', 'name="snw_dpth" uom="cm" value="7o"'),
  );
  refuse(
    "a repeated snw_dpth element",
    x.replace("</elements>", x.match(/<element name="snw_dpth".*?<\/element>/)![0] + "</elements>"),
  );
  refuse("a DOCTYPE", x.replace("<om:Observation", "<!DOCTYPE a><om:Observation"));
  it("a qa_summary other than 100 gives no reading", () => {
    const p = swobBcTranDepth(
      x.replace(
        'name="snw_dpth" uom="cm" value="70"><qualifier name="qa_summary" uom="unitless" value="100"',
        'name="snw_dpth" uom="cm" value="70"><qualifier name="qa_summary" uom="unitless" value="0"',
      ),
      opt,
    );
    assert.deepEqual(p.readings, []);
  });
  it("a missing depth element gives no reading", () => {
    const p = swobBcTranDepth(x.replace(/<element name="snw_dpth".*?<\/element>/, ""), opt);
    assert.deepEqual(p.readings, []);
  });
  it("a negative depth reads as a negative mm (cut by §20.3 item 1 later)", () => {
    const p = swobBcTranDepth(
      x.replace('name="snw_dpth" uom="cm" value="70"', 'name="snw_dpth" uom="cm" value="-0.4"'),
      opt,
    );
    assert.equal(p.readings[0]?.mm, -4);
  });
  it("the eccc-swob reader refuses a bc-tran file (a different network)", () => {
    assert.throws(
      () => swobDepth(x, { stationId: "CWIS", mscId: "7041312", hour: "20261204_18" }),
      /depth reader/,
    );
  });
});
