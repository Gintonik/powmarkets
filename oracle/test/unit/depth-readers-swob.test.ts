// docs/oracle.md §20.11: depth-readers.ts `swobDepth`, the MSC SWOB-ML hourly snow-depth reader.
// One XML file per station-hour; value element `avg_snw_dpth_pst5mts`, unit `cm` (the unit attribute is checked),
// timestamped by the file's own `date_tm` (UTC); `MSNG` or a non-numeric value is missing; a quality flag other than
// the documented good value is invalid; −5..0 cm count as 0 (§20.3 item 1: −50..0 mm), lower is invalid; each
// reading floored once to whole mm (§3.7). The file's own station identifiers (tc_id / stn_id / msc_id as present)
// are checked against the source's, refusing any mismatch. Written from the spec only.
//
// ASSUMED INTERFACE (§20.11 names the function, not its arguments): like snotelHourlyCsv / jmaAmedasPoint,
//   swobDepth(xml: string, expect: { stationId: string /* ICAO, e.g. CWIS */; mscId?: string; hour: "YYYYMMDD_HH" }): DepthParse
//   and a refused body throws an Error ("depth reader: ..." by the module's convention).
// Real files: test/fixtures/depth/swob-cwis (see test/helpers/swob.ts for what they contain).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { CWIS, realSwob, swobXml } from "../helpers/swob.ts";

type Reading = { at_ms: number; mm: number };
type Parse = { readings: Reading[]; through_ms: number | null; stamps: number[] };
// Review (2026-12-02): the caller also passes the hour the file is saved or fetched as, `hour: "YYYYMMDD_HH"` (UTC),
// and the reader refuses a date_tm outside it. The tests pass the hour of the file's own (first) date_tm unless a
// test sets it.
type Expect = { stationId: string; mscId?: string; hour?: string };
type FullExpect = { stationId: string; mscId?: string; hour: string };
type Readers = { swobDepth: (xml: string, expect: FullExpect) => Parse };
type DepthMod = {
  anchorValue: (r: Reading[], a: number, max: number) => { mm: number } | { none: string };
};
const readers = async (): Promise<Readers> => await import("../../src/depth-readers.ts");
const depth = async (): Promise<DepthMod> => await import("../../src/depth.ts");

const H = (h: number, d = 2) => Date.UTC(2026, 11, d, h);
/** `expect` with `hour` defaulting to the YYYYMMDD_HH of the first date_tm in `xml` (else 20261202_08). */
function full(xml: string, expect: Expect): FullExpect {
  if (expect.hour !== undefined) return { ...expect, hour: expect.hour };
  const m = /name="date_tm" uom="datetime" value="(\d{4})-(\d{2})-(\d{2})T(\d{2})/.exec(xml);
  return { ...expect, hour: m ? `${m[1]!}${m[2]!}${m[3]!}_${m[4]!}` : "20261202_08" };
}
const read = async (xml: string, expect: Expect = CWIS): Promise<Parse> =>
  (await readers()).swobDepth(xml, full(xml, expect));
const mms = (p: Parse) => p.readings.map((r) => r.mm);

/** Refused: throws an Error (never a RangeError from a blown stack, never a result). */
async function refuses(xml: string, expect: Expect = CWIS): Promise<Error> {
  const { swobDepth } = await readers();
  let caught: unknown = null;
  try {
    const r = swobDepth(xml, full(xml, expect));
    assert.fail(`not refused: ${JSON.stringify(r).slice(0, 300)}`);
  } catch (e) {
    caught = e;
  }
  assert.ok(caught instanceof Error, String(caught));
  assert.ok(!(caught instanceof RangeError), `stack or range failure: ${caught.message}`);
  assert.ok(!/AssertionError/.test(caught.name), caught.message);
  return caught;
}

describe("swobDepth on the real CWIS files (2026-12-02 03:00Z … 10:00Z)", () => {
  for (const h of [3, 4, 5, 6, 7, 8, 9, 10])
    it(`${String(h).padStart(2, "0")}:00Z: one valid reading, 15 cm → 150 mm at date_tm; through_ms = date_tm`, async () => {
      const p = await read(realSwob(h));
      assert.deepEqual(p.readings, [{ at_ms: H(h), mm: 150 }]);
      assert.equal(p.through_ms, H(h));
      assert.deepEqual(p.stamps, [H(h)]);
    });
  it("an 08:00Z anchor from the 06..10Z files: 150, 150, 150, 150, 150 → 150 mm", async () => {
    const rs = (await Promise.all([6, 7, 8, 9, 10].map((h) => read(realSwob(h))))).flatMap(
      (p) => p.readings,
    );
    const a = (await depth()).anchorValue(rs, H(8), 4000);
    assert.ok("mm" in a, JSON.stringify(a));
    assert.equal(a.mm, 150);
  });
});

describe("swobDepth: the time is the file's own date_tm (UTC)", () => {
  it("a re-stamped file (2026-12-10 13:00Z) reads at 13:00Z", async () => {
    const p = await read(swobXml(H(13, 10)));
    assert.deepEqual(p.readings, [{ at_ms: H(13, 10), mm: 150 }]);
  });
  it("date_tm wins over the samplingTime element when they differ", async () => {
    const x = swobXml(H(8)).replace(
      "<gml:timePosition>2026-12-02T08:00:00.000Z</gml:timePosition>",
      "<gml:timePosition>2026-12-02T07:00:00.000Z</gml:timePosition>",
    );
    assert.notEqual(x, swobXml(H(8)));
    const p = await read(x);
    assert.deepEqual(
      p.readings.map((r) => r.at_ms),
      [H(8)],
    );
  });
  it("a file without date_tm is refused", async () => {
    const x = swobXml(H(8)).replace(
      '<element name="date_tm" uom="datetime" value="2026-12-02T08:00:00.000Z"/>',
      "",
    );
    assert.ok(!x.includes('name="date_tm"'));
    await refuses(x);
  });
  for (const v of [
    "2026-12-02 08:00",
    "2026-12-02T08:00:00",
    "not a time",
    "2026-13-02T08:00:00.000Z",
    "",
  ])
    it(`a date_tm of ${JSON.stringify(v)} is refused`, async () => {
      await refuses(swobXml(H(8)).replace('value="2026-12-02T08:00:00.000Z"/>', `value="${v}"/>`));
    });
});

describe("swobDepth: values, cm → whole mm floored once", () => {
  for (const [v, mm] of [
    ["15", 150],
    ["15.3", 153],
    ["15.37", 153],
    ["0.05", 0],
    ["0", 0],
    ["120", 1200],
    ["399.99", 3999],
  ] as const)
    it(`${v} cm → ${mm} mm`, async () => {
      assert.deepEqual(mms(await read(swobXml(H(8), { value: v }))), [mm]);
    });
  it('value "MSNG" is missing: no reading, but the hour is still present (through_ms)', async () => {
    const p = await read(swobXml(H(8), { value: "MSNG" }));
    assert.deepEqual(p.readings, []);
    assert.equal(p.through_ms, H(8));
  });
  // Review/audit ruling (2026-12-02, supersedes the §20.11 "non-numeric is missing" wording for these): only MSNG is
  // missing; any other value that is not a plain decimal number is a parse error (the file is refused).
  // re-check ruling: values are never trimmed (another XML reader would not trim them either)
  for (const v of [
    ".5",
    "1.",
    "1e1",
    "abc",
    "",
    "15cm",
    "NaN",
    "Infinity",
    "+15",
    "0x0F",
    " 15",
    "15 ",
    "	15",
    " 15",
  ])
    it(`value ${JSON.stringify(v)} is a parse error (refused, not missing)`, async () => {
      await refuses(swobXml(H(8), { value: v }));
    });
  for (const [v, mm] of [
    ["0.5", 5],
    ["15.0", 150],
  ] as const)
    it(`a plain decimal ${v} still reads (${String(mm)} mm)`, async () => {
      assert.deepEqual(mms(await read(swobXml(H(8), { value: v }))), [mm]);
    });
  it("a file without the depth element has no reading (the hour is still present)", async () => {
    const p = await read(swobXml(H(8), { depthElement: "" }));
    assert.deepEqual(p.readings, []);
    assert.equal(p.through_ms, H(8));
  });
});

describe("swobDepth: the quality flag (qa_summary)", () => {
  it('qa_summary "100" (the documented good value, as in every real file) is valid', async () => {
    assert.deepEqual(mms(await read(swobXml(H(8), { qa: "100" }))), [150]);
  });
  for (const qa of ["0", "-1", "-10", "10", "15", "20", "99", "", "good"])
    it(`qa_summary ${JSON.stringify(qa)} is invalid: no reading, the hour still present`, async () => {
      const p = await read(swobXml(H(8), { qa }));
      assert.deepEqual(p.readings, []);
      assert.equal(p.through_ms, H(8));
    });
});

describe("swobDepth: −5..0 cm count as 0, lower is invalid (§20.3 item 1, through anchorValue)", () => {
  /** The readings of five files 06..10Z at `cm` each, and the 08:00Z anchor. */
  const anchorAt = async (cm: string) => {
    const rs = (
      await Promise.all([6, 7, 8, 9, 10].map((h) => read(swobXml(H(h), { value: cm }))))
    ).flatMap((p) => p.readings);
    return { rs, a: (await depth()).anchorValue(rs, H(8), 4000) };
  };
  for (const cm of ["-0.5", "-3", "-5", "-4.99"])
    it(`${cm} cm → 0 mm`, async () => {
      const { a } = await anchorAt(cm);
      assert.ok("mm" in a, JSON.stringify(a));
      assert.equal(a.mm, 0);
    });
  for (const cm of ["-5.1", "-6", "-100"])
    it(`${cm} cm is invalid: no anchor from five such readings`, async () => {
      const { a } = await anchorAt(cm);
      assert.ok(!("mm" in a), JSON.stringify(a));
    });
  it("depth over max_hs_mm is no depth either (401 cm > 4000 mm)", async () => {
    const { a } = await anchorAt("401");
    assert.ok(!("mm" in a), JSON.stringify(a));
  });
});

describe("swobDepth: the unit attribute must be cm", () => {
  for (const u of ["mm", "m", "in", "CM", "", "unitless"])
    it(`uom ${JSON.stringify(u)} is refused`, async () => {
      await refuses(swobXml(H(8), { uom: u }));
    });
  it("a depth element without a uom attribute is refused", async () => {
    await refuses(swobXml(H(8), { uom: null }));
  });
  it("a wrong unit is refused even when the value is MSNG", async () => {
    await refuses(swobXml(H(8), { uom: "mm", value: "MSNG" }));
  });
});

describe("swobDepth: the file's station identifiers must match the source", () => {
  it("control: the real file passes for CWIS / 7041312", async () => {
    assert.deepEqual(mms(await read(realSwob(8), CWIS)), [150]);
  });
  it("another station's msc_id in the file (7041313) is refused", async () => {
    await refuses(swobXml(H(8), { mscId: "7041313" }));
  });
  it("the source's msc_id differs from the file's (expect 7041313) is refused", async () => {
    await refuses(realSwob(8), { stationId: "CWIS", mscId: "7041313" });
  });
  it("another station's tc_id in the file (WIT for CWIS) is refused", async () => {
    await refuses(swobXml(H(8), { tcId: "WIT" }));
  });
  it("the source's ICAO id differs from the file's tc_id (expect CWIT, file WIS) is refused", async () => {
    await refuses(realSwob(8), { stationId: "CWIT", mscId: "7041312" });
  });
  it("a file whose stn_id (when present) names another station is refused", async () => {
    const x = swobXml(H(8)).replace(
      '<element name="msc_id"',
      '<element name="stn_id" uom="unitless" value="CWIT"/><element name="msc_id"',
    );
    await refuses(x);
  });
  it("a file with neither tc_id nor msc_id (nothing to check) is refused", async () => {
    await refuses(swobXml(H(8), { tcId: null, mscId: null }));
  });
});

describe("swobDepth: hostile or malformed XML is refused safely", () => {
  const XML_DECL = '<?xml version="1.0" encoding="UTF-8" standalone="no"?>';
  it("a DOCTYPE with an internal entity used as the value is refused (no entity expansion)", async () => {
    const x = swobXml(H(8))
      .replace(XML_DECL, `${XML_DECL}<!DOCTYPE om:ObservationCollection [<!ENTITY d "99">]>`)
      .replace(
        '<element name="avg_snw_dpth_pst5mts" uom="cm" value="15">',
        '<element name="avg_snw_dpth_pst5mts" uom="cm" value="&d;">',
      );
    assert.ok(x.includes("<!DOCTYPE"));
    await refuses(x);
  });
  it("a DOCTYPE alone (even unused) is refused", async () => {
    await refuses(
      swobXml(H(8)).replace(XML_DECL, `${XML_DECL}<!DOCTYPE om:ObservationCollection>`),
    );
  });
  it("an external entity (SYSTEM file:///etc/passwd) is refused", async () => {
    const x = swobXml(H(8))
      .replace(XML_DECL, `${XML_DECL}<!DOCTYPE x [<!ENTITY e SYSTEM "file:///etc/passwd">]>`)
      .replace('value="CHARLEVOIX (MRC)"', 'value="&e;"');
    await refuses(x);
  });
  it("billion laughs is refused quickly (< 2 s)", async () => {
    const ents = ['<!ENTITY l0 "lol">'];
    for (let i = 1; i <= 10; i++) ents.push(`<!ENTITY l${i} "${`&l${i - 1};`.repeat(10)}">`);
    const x = swobXml(H(8))
      .replace(XML_DECL, `${XML_DECL}<!DOCTYPE x [${ents.join("")}]>`)
      .replace('value="CHARLEVOIX (MRC)"', 'value="&l10;"');
    const t = performance.now();
    await refuses(x);
    assert.ok(performance.now() - t < 2000, `took ${String(performance.now() - t)} ms`);
  });
  it("a 20 MiB body (padded station name) is refused quickly (< 2 s); real files are about 8 KB", async () => {
    const x = swobXml(H(8)).replace(
      'value="CHARLEVOIX (MRC)"',
      `value="CHARLEVOIX (MRC)${"x".repeat(20 * 1024 * 1024)}"`,
    );
    const t = performance.now();
    await refuses(x);
    assert.ok(performance.now() - t < 2000, `took ${String(performance.now() - t)} ms`);
  });
  it("200 000 nested elements are refused without a stack overflow", async () => {
    const deep = `${"<a>".repeat(200_000)}${"</a>".repeat(200_000)}`;
    await refuses(swobXml(H(8)).replace("<om:member>", `${deep}<om:member>`));
  });
  it("two depth elements in one file (two different values) are refused", async () => {
    const two =
      '<element name="avg_snw_dpth_pst5mts" uom="cm" value="15"><qualifier name="qa_summary" uom="unitless" value="100"/></element>' +
      '<element name="avg_snw_dpth_pst5mts" uom="cm" value="90"><qualifier name="qa_summary" uom="unitless" value="100"/></element>';
    await refuses(swobXml(H(8), { depthElement: two }));
  });
  it("two date_tm elements (different hours) are refused", async () => {
    const x = swobXml(H(8)).replace(
      '<element name="stn_nam"',
      '<element name="date_tm" uom="datetime" value="2026-12-02T09:00:00.000Z"/><element name="stn_nam"',
    );
    await refuses(x);
  });
  for (const [label, body] of [
    ["an empty body", ""],
    ["JSON", '{"avg_snw_dpth_pst5mts": 15}'],
    ["an HTML error page", "<html><body><h1>404 Not Found</h1></body></html>"],
    ["a truncated file", realSwob(8).slice(0, 3000)],
    ["a NUL byte inside", realSwob(8).replace("CHARLEVOIX", "CHARLE\u0000VOIX")],
  ] as const)
    it(`${label} is refused`, async () => {
      await refuses(body);
    });
});

// ---------------------------------------------------------------- review / audit regressions

describe("review: XML strictness and size", () => {
  it("a closing tag with attributes is refused", async () => {
    const x = swobXml(H(8)).replace(
      '<qualifier name="qa_summary" uom="unitless" value="100"/></element><element name="rnfl_amt_pst1hr"',
      '<qualifier name="qa_summary" uom="unitless" value="100"/></element x="1"><element name="rnfl_amt_pst1hr"',
    );
    assert.ok(
      x.includes('</element x="1">'),
      "the depth element is not followed by rnfl_amt_pst1hr",
    );
    await refuses(x);
  });
  /**
   * The real 08Z file with `ch` repeated inside the station-name attribute (stn_nam) until its UTF-8 size reaches
   * `bytes` (comments are refused outright, so the padding sits in an ordinary attribute value).
   */
  const padded = (bytes: number, ch: string) => {
    const base = swobXml(H(8));
    const per = Buffer.byteLength(ch, "utf8");
    const n = Math.ceil((bytes - Buffer.byteLength(base, "utf8")) / per);
    const x = base.replace('value="CHARLEVOIX (MRC)"', `value="CHARLEVOIX (MRC)${ch.repeat(n)}"`);
    assert.notEqual(x, base);
    return x;
  };
  it("multi-byte input just over 256 KiB in bytes but under it in characters is refused", async () => {
    const x = padded(256 * 1024 + 1, "é");
    assert.ok(Buffer.byteLength(x, "utf8") > 256 * 1024, String(Buffer.byteLength(x, "utf8")));
    assert.ok(x.length < 256 * 1024, String(x.length));
    await refuses(x);
  });
  it("control: the same multi-byte padding well under 256 KiB in bytes still reads", async () => {
    const x = padded(200 * 1024, "é");
    assert.ok(Buffer.byteLength(x, "utf8") < 256 * 1024);
    assert.deepEqual(mms(await read(x)), [150]);
  });
});

describe("review: station ids (msc_id may hold letters; ICAO is ^[A-Z]{4}$)", () => {
  it("a file and source msc_id 702S006 match (accepted)", async () => {
    const p = await read(swobXml(H(8), { mscId: "702S006" }), {
      stationId: "CWIS",
      mscId: "702S006",
    });
    assert.deepEqual(mms(p), [150]);
  });
  for (const id of ["cwis", "CWI5", "CWISX", "WIS"])
    it(`expect stationId ${JSON.stringify(id)} is refused`, async () => {
      await refuses(realSwob(8), { stationId: id, mscId: "7041312" });
    });
});

describe("review: the file's date_tm must be in the hour it is saved or fetched as", () => {
  it("hour 20261202_08 on a file whose date_tm is 10:00Z is refused", async () => {
    await refuses(swobXml(H(10)), { ...CWIS, hour: "20261202_08" });
  });
  it("the right day but another date (20261201_10 for 2026-12-02 10:00Z) is refused", async () => {
    await refuses(swobXml(H(10)), { ...CWIS, hour: "20261201_10" });
  });
  it("control: hour 20261202_10 on that file reads 150 mm", async () => {
    assert.deepEqual(mms(await read(swobXml(H(10)), { ...CWIS, hour: "20261202_10" })), [150]);
  });
  for (const h of ["2026120208", "20261202_8", "2026-12-02_08", ""])
    it(`a malformed hour ${JSON.stringify(h)} is refused`, async () => {
      await refuses(swobXml(H(8)), { ...CWIS, hour: h });
    });
});

describe("§20.11 (updated): qa_summary presence", () => {
  it("a depth element without a qa_summary qualifier gives no reading (the hour is still present)", async () => {
    const p = await read(swobXml(H(8), { qa: null }));
    assert.deepEqual(p.readings, []);
    assert.equal(p.through_ms, H(8));
  });
  it("two qa_summary qualifiers on the depth element refuse the file", async () => {
    const two =
      '<element name="avg_snw_dpth_pst5mts" uom="cm" value="15"><qualifier name="qa_summary" uom="unitless" value="100"/>' +
      '<qualifier name="qa_summary" uom="unitless" value="100"/></element>';
    await refuses(swobXml(H(8), { depthElement: two }));
  });
  it("single-quoted attributes refuse the file", async () => {
    await refuses(
      swobXml(H(8)).replace('name="tc_id" uom="unitless"', "name='tc_id' uom='unitless'"),
    );
  });
  it("a control character (BEL) outside tab, CR and LF refuses the file", async () => {
    await refuses(swobXml(H(8)).replace("CHARLEVOIX", "CHARLE\u0007VOIX"));
  });
});
