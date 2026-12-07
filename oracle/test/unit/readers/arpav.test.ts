// docs/oracle.md §20.25: the ARPAV reader `arpavDepth(text, { stationId, url, fetchedAtMs })` and `arpavMm`. Real samples
// of Monte Piana (394) and Monti Alti di Ornella (382), fetched 2026-12-04 19:28Z, and synthetic bodies in the real
// byte style. Written from the spec only.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { anchorValue } from "../../../src/depth.ts";
import { installOfflineFetch } from "../../helpers/readers.ts";
import {
  FILE_MP,
  FILE_ORN,
  HOUR,
  MIN,
  MP,
  MP_FETCHED_AT,
  ORN,
  ORN_FETCHED_AT,
  SNOW,
  arpavMmFn,
  arpavReader,
  bodyOf,
  endpointOf,
  fixtureText,
  instantOf,
  localOf,
  mmOf,
  parsedRows,
  rowText,
  series,
  snowRows,
  utc,
} from "../../helpers/arpav.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

const read = await arpavReader();
const mmOfToken = await arpavMmFn();
const MP_TEXT = fixtureText(FILE_MP);
const ORN_TEXT = fixtureText(FILE_ORN);

// a clean synthetic winter day: 2026-12-03 00:00 .. 12:00 local, every half hour, 30 cm
const D3 = utc(2026, 12, 2, 23); // 2026-12-03 00:00 local (UTC+1) = 2026-12-02T23:00Z
const NOW = utc(2026, 12, 3, 12);
const good = (v: (t: number) => string | null | undefined = () => "30"): string =>
  series(D3, NOW - HOUR, v, { updated: "2026-12-03T12:25:00" });
const refuses = (text: string, o?: Parameters<typeof read>[1], re?: RegExp): void => {
  assert.throws(
    () => read(text, { fetchedAtMs: NOW, ...o }),
    re ?? /depth reader/,
    "expected a refusal",
  );
};

describe("§20.25 the real bodies", () => {
  it("Monte Piana: 136 snow-depth rows, ascending, each mm = cm x 10 from the raw string; other sensors ignored", () => {
    const p = read(MP_TEXT, { stationId: MP, fetchedAtMs: MP_FETCHED_AT });
    const rows = snowRows(MP_TEXT);
    assert.equal(rows.length, 136);
    assert.ok(parsedRows(MP_TEXT).length > 2000);
    assert.equal(p.readings.length, 136);
    assert.deepEqual(
      p.readings,
      rows.map((r) => ({ at_ms: instantOf(r.dataora), mm: mmOf(r.valore ?? "0") })),
    );
    assert.equal(p.readings[0]?.at_ms, utc(2026, 12, 1, 23, 30)); // 2026-12-02T00:30 local
    assert.equal(p.readings[0].mm, 270);
    assert.equal(p.through_ms, utc(2026, 12, 4, 19)); // 20:00 local
    assert.equal(p.readings.at(-1)?.mm, 260);
    assert.equal(p.stamps.length, 136);
    for (let i = 1; i < p.stamps.length; i++)
      assert.equal(p.stamps[i]! - p.stamps[i - 1]!, 30 * MIN);
  });
  it("Ornella (382): its own rows, read for its own station id", () => {
    const p = read(ORN_TEXT, { stationId: ORN, fetchedAtMs: ORN_FETCHED_AT });
    assert.equal(p.readings.length, 136);
    assert.equal(p.readings[0]?.mm, 340);
    assert.equal(p.through_ms, utc(2026, 12, 4, 19));
  });
  it("the §20.3 anchor at 08:00 Europe/Rome (07:00Z) of 2026-12-03 = the lower median of the 9 readings, computed here", () => {
    const p = read(MP_TEXT, { stationId: MP, fetchedAtMs: MP_FETCHED_AT });
    const anchor = utc(2026, 12, 3, 7);
    const vals = snowRows(MP_TEXT)
      .filter((r) => Math.abs(instantOf(r.dataora) - anchor) <= 120 * MIN)
      .map((r) => mmOf(r.valore ?? "0"))
      .sort((a, b) => a - b);
    assert.equal(vals.length, 9);
    const a = anchorValue(p.readings, anchor, 4000);
    assert.ok("mm" in a, JSON.stringify(a));
    assert.equal(a.mm, vals[4]);
  });
  it("without a fetch time (offline replay) the real body reads the same", () => {
    const a = read(MP_TEXT, { stationId: MP, fetchedAtMs: null, url: null });
    const b = read(MP_TEXT, { stationId: MP, fetchedAtMs: MP_FETCHED_AT });
    assert.deepEqual(a, b);
  });
});

describe("§20.25 mm conversion on the raw string (arpavMm)", () => {
  it("whole and decimal centimetres: cut toward zero, never rounded", () => {
    for (const [t, mm] of [
      ["27", 270],
      ["0", 0],
      ["26.8", 268],
      ["26.99", 269],
      ["26.799999999999997", 267],
      ["0.05", 0],
      ["1234", 12340],
    ] as const)
      assert.equal(mmOfToken(t), mm, t);
  });
  it("negative: the magnitude is cut toward zero, then the sign; never -0", () => {
    assert.equal(mmOfToken("-2.37"), -23);
    assert.equal(mmOfToken("-1"), -10);
    assert.ok(Object.is(mmOfToken("-0.05"), 0), "-0.05 is +0");
    assert.ok(Object.is(mmOfToken("-0"), 0), "-0 is +0");
  });
  it("5 or more integer digits is an invalid reading (null), not a refusal", () => {
    assert.equal(mmOfToken("12345"), null);
    assert.equal(mmOfToken("-99999.5"), null);
    assert.equal(mmOfToken("9999"), 99990);
  });
  it("anything else is refused", () => {
    for (const t of [
      "",
      " 1",
      "1e1",
      "2.5E1",
      "NaN",
      "abc",
      "+3",
      ".5",
      "5.",
      "1,5",
      "--1",
      "0x10",
    ])
      assert.throws(() => mmOfToken(t), /depth reader/, JSON.stringify(t));
  });
});

describe("§20.25 values in a synthetic body", () => {
  it("null = a time with no reading: not a reading, but counted in stamps and through_ms; never 0", () => {
    const p = read(
      good((t) => (t === NOW - HOUR ? null : "30")),
      { fetchedAtMs: NOW },
    );
    assert.ok(!p.readings.some((r) => r.at_ms === NOW - HOUR));
    assert.equal(p.through_ms, NOW - HOUR);
    assert.ok(p.stamps.includes(NOW - HOUR));
    assert.ok(p.readings.every((r) => r.mm === 300));
  });
  it("negative summer-style noise is a negative mm (the §20.3 rules read -50..0 as 0, below -50 invalid)", () => {
    const p = read(
      good((t) => (t === D3 ? "-0.4" : t === D3 + 30 * MIN ? "-7.99" : "30")),
      {
        fetchedAtMs: NOW,
      },
    );
    assert.equal(p.readings[0]?.mm, -4);
    assert.equal(p.readings[1]?.mm, -79);
    const a = anchorValue(p.readings, D3 + 15 * MIN, 4000);
    assert.ok(a.used.every((r) => r.mm >= 0));
  });
  it("5 integer digits is skipped as an invalid reading, the body still reads", () => {
    const p = read(
      good((t) => (t === D3 ? "10000" : "30")),
      { fetchedAtMs: NOW },
    );
    assert.ok(!p.readings.some((r) => r.at_ms === D3));
    assert.ok(p.stamps.includes(D3));
  });
  it("a value above max_hs is the reader's business only as a number: 4 digits read as is", () => {
    const p = read(
      good(() => "9999"),
      { fetchedAtMs: NOW },
    );
    assert.equal(p.readings[0]?.mm, 99990);
  });
  it("valore as a JSON NUMBER, an empty string, an exponent or text refuses the whole body", () => {
    const t = D3 + 60 * MIN;
    const rows = (v: (t0: number) => string): string =>
      bodyOf([
        rowText(localOf(D3), "30", { updated: "2026-12-03T12:25:00" }),
        rowText(localOf(t), null, { rawValue: v(t), updated: "2026-12-03T12:25:00" }),
      ]);
    for (const raw of [
      "30",
      "30.5",
      '""',
      '"2.5e1"',
      '"abc"',
      '"NaN"',
      "true",
      '" 3"',
      '"3 "',
      "[]",
      "{}",
    ])
      refuses(rows(() => raw));
  });
});

describe("§20.25 filtering and the body shape", () => {
  it("rows of other sensors are not read (their valore may be anything), but need a codice", () => {
    const a = rowText(localOf(D3), "30", { updated: "2026-12-03T12:25:00" });
    const w = rowText(localOf(D3), "abc", {
      sensor: "Velocità vento a 10m",
      tipo: "VVENTO10M",
      unit: "m/s",
    });
    const p = read(bodyOf([w, a]), { fetchedAtMs: NOW });
    assert.equal(p.readings.length, 1);
  });
  it("only the exact sensor name counts: 'altezza neve' or 'Altezza neve ' rows are other sensors, so no snow-depth row -> refused", () => {
    for (const s of ["altezza neve", "Altezza neve ", "Altezza neve 2", "Neve"])
      refuses(bodyOf([rowText(localOf(D3), "30", { sensor: s })]));
  });
  it("no snow-depth rows at all (a station that dropped out) is refused, not 0", () => {
    refuses(
      bodyOf([rowText(localOf(D3), "5", { sensor: "Temperatura aria a 8m", tipo: "TARIA8M" })]),
    );
    refuses(bodyOf([]));
  });
  it("success must be the literal true; the top-level keys are exactly success, data, meta", () => {
    const r = rowText(localOf(D3), "30", { updated: "2026-12-03T12:25:00" });
    refuses(bodyOf([r], { head: "false" }));
    refuses(bodyOf([r], { head: '"true"' }));
    refuses(`{"success":true,"data":[${r}]}`);
    refuses(`{"success":true,"data":[${r}],"meta":{},"extra":1}`);
    refuses(`{"success":true,"data":[${r}],"meta":[]}`);
    refuses(`{"success":true,"data":{},"meta":{}}`);
    refuses(`[${r}]`);
  });
  it("a snow-depth row needs exactly the 9 keys, tipo NIVOM, unit cm", () => {
    const u = { updated: "2026-12-03T12:25:00" };
    refuses(bodyOf([rowText(localOf(D3), "30", { ...u, extra: ',"x":1' })]));
    for (const k of [
      "aggiornamento",
      "codice",
      "dataora",
      "nome_stazione",
      "precisionefalda",
      "tipo",
      "unitnm",
      "valore",
    ])
      refuses(bodyOf([rowText(localOf(D3), "30", { ...u, drop: [k] })]));
    refuses(bodyOf([rowText(localOf(D3), "30", { ...u, tipo: "NIVO" })]));
    refuses(bodyOf([rowText(localOf(D3), "30", { ...u, unit: "mm" })]));
    refuses(bodyOf([rowText(localOf(D3), "30", { ...u, unit: "m" })]));
  });
  it("a duplicate key in a row, malformed JSON, trailing text, a BOM-less non-JSON body are refused", () => {
    const r = rowText(localOf(D3), "30", { updated: "2026-12-03T12:25:00" });
    refuses(bodyOf([r.replace('"tipo":"NIVOM"', '"tipo":"NIVOM","tipo":"NIVOM"')]));
    refuses(bodyOf([r]).slice(0, -3));
    refuses(`${bodyOf([r])} x`);
    refuses("<html>error</html>");
    refuses("");
  });
});

describe("§20.25 station binding", () => {
  it("every row of every sensor has the same codice: a mixed body is refused", () => {
    const u = { updated: "2026-12-03T12:25:00" };
    refuses(
      bodyOf([
        rowText(localOf(D3), "30", u),
        rowText(localOf(D3 + 30 * MIN), "30", { ...u, codice: 395 }),
      ]),
    );
    refuses(
      bodyOf([
        rowText(localOf(D3), "5", {
          sensor: "Temperatura aria a 8m",
          tipo: "TARIA8M",
          codice: 395,
        }),
        rowText(localOf(D3), "30", u),
      ]),
    );
    refuses(bodyOf([rowText(localOf(D3), "30", { ...u, rawValue: '"30"', codice: 394.5 })]));
    refuses(bodyOf([rowText(localOf(D3), "30", u).replace('"codice":394', '"codice":"394"')]));
  });
  it("the snow-depth rows share one nome_stazione", () => {
    const u = { updated: "2026-12-03T12:25:00" };
    refuses(
      bodyOf([
        rowText(localOf(D3), "30", u),
        rowText(localOf(D3 + 30 * MIN), "30", { ...u, station: "Monte Pianaa" }),
      ]),
    );
  });
  it("the request URL must be exactly the endpoint of this station (another codseqst, a window query, http, a path)", () => {
    const ok = endpointOf(MP);
    assert.doesNotThrow(() => read(good(), { fetchedAtMs: NOW, url: ok }));
    for (const u of [
      endpointOf(ORN),
      `${ok}&x=1`,
      ok.replace("https:", "http:"),
      ok.replace("REST/v1", "REST/v2"),
      ok.replace("meteo_meteogrammi_tabella", "meteo_meteogrammi"),
      `${ok}0`,
      ok.replace("codseqst=", "codseqst=0"),
      "",
    ])
      refuses(good(), { url: u }, /depth reader/);
  });
  it("a station id that is not 9 digits starting with 3 is refused", () => {
    for (const id of ["", "30000197", "4000019720", "30000197a", "300001972 "])
      assert.throws(
        () => read(good(), { fetchedAtMs: NOW, stationId: id, url: null }),
        /depth reader/,
        id,
      );
  });
});

describe("§20.25 times: local wall clock read as UTC+01:00, winter only", () => {
  it("dataora must be YYYY-MM-DDTHH:MM:SS (no label, no Z, no offset), seconds 00, minutes 00 or 30", () => {
    const u = { updated: "2026-12-03T12:25:00" };
    for (const bad of [
      "2026-12-03T00:30:00Z",
      "2026-12-03T00:30:00+01:00",
      "2026-12-03T00:30:00CET",
      "2026-12-03 00:30:00",
      "2026-12-03T00:30",
      "2026-12-03T00:30:01",
      "2026-12-03T00:15:00",
      "2026-12-03T00:45:00",
      "2026-12-03T00:31:00",
      "2026-12-03T24:00:00",
      "2026-02-30T00:30:00",
      "2026-13-03T00:30:00",
      "26-12-03T00:30:00",
    ])
      refuses(bodyOf([rowText(bad, "30", u)]));
  });
  it("times strictly ascending and unique", () => {
    const u = { updated: "2026-12-03T12:25:00" };
    const a = rowText("2026-12-03T01:00:00", "30", u);
    const b = rowText("2026-12-03T01:30:00", "30", u);
    refuses(bodyOf([a, a]));
    refuses(bodyOf([b, a]));
    assert.doesNotThrow(() => read(bodyOf([a, b]), { fetchedAtMs: NOW }));
  });
  it("aggiornamento must be a real local time too", () => {
    for (const bad of ["", "2026-12-03", "2026-12-03T12:25:00Z", "2026-02-30T12:25:00", "x"])
      refuses(bodyOf([rowText(localOf(D3), "30", { updated: bad })]));
  });
  it("a body in daylight-saving time (July) is refused: the convention is unverified there", () => {
    const from = utc(2026, 7, 1, 22);
    const to = utc(2026, 7, 2, 10);
    refuses(
      series(from, to, () => "30", { updated: "2026-07-02T12:25:00" }),
      { fetchedAtMs: utc(2026, 7, 2, 11) },
      /zone|standard/,
    );
  });
  it("the days around the autumn change (2026-10-25) and the spring change (2027-03-28) are refused (+/- 2 h rule), the days clear of them read", () => {
    // autumn 2026: summer time ends Sunday 25 Oct 01:00Z; a row at 02:30 local, read as UTC+1, is 01:30Z, and 2 h before it is still summer
    const row = (local: string, up: string) => bodyOf([rowText(local, "30", { updated: up })]);
    refuses(row("2026-10-25T02:30:00", "2026-10-25T03:00:00"), {
      fetchedAtMs: utc(2026, 10, 25, 2),
    });
    refuses(row("2026-10-25T03:30:00", "2026-10-25T04:00:00"), {
      fetchedAtMs: utc(2026, 10, 25, 3),
    });
    refuses(row("2026-10-24T12:00:00", "2026-10-24T12:25:00"), {
      fetchedAtMs: utc(2026, 10, 24, 12),
    });
    assert.doesNotThrow(() =>
      read(row("2026-10-25T05:00:00", "2026-10-25T05:25:00"), {
        fetchedAtMs: utc(2026, 10, 25, 5),
      }),
    );
    // spring 2027: summer time starts Sunday 28 Mar 01:00Z
    refuses(row("2027-03-28T01:00:00", "2027-03-28T01:25:00"), {
      fetchedAtMs: utc(2027, 3, 28, 1),
    });
    refuses(row("2027-03-28T00:30:00", "2027-03-28T00:55:00"), {
      fetchedAtMs: utc(2027, 3, 28, 0, 30),
    });
    assert.doesNotThrow(() =>
      read(row("2027-03-27T23:30:00", "2027-03-27T23:55:00"), {
        fetchedAtMs: utc(2027, 3, 27, 23, 30),
      }),
    );
    assert.doesNotThrow(() =>
      read(row("2027-03-27T20:00:00", "2027-03-27T20:25:00"), {
        fetchedAtMs: utc(2027, 3, 27, 20),
      }),
    );
  });
  it("a body that has any row in daylight saving is refused whole, even if the rest is winter", () => {
    const u = { updated: "2026-12-03T12:25:00" };
    refuses(
      bodyOf([rowText("2026-07-03T00:30:00", "30", u), rowText("2026-12-03T00:30:00", "30", u)]),
    );
  });
  it("nothing later than the fetch time + 10 min: a row or aggiornamento in the future (a one-hour convention error) is refused", () => {
    const t = NOW - HOUR; // newest dataora 11:00Z-ish
    const ok = series(D3, t, () => "30", { updated: localOf(NOW + 9 * MIN) });
    assert.doesNotThrow(() => read(ok, { fetchedAtMs: NOW }));
    refuses(
      series(D3, t, () => "30", { updated: localOf(NOW + 11 * MIN) }),
      { fetchedAtMs: NOW },
      /clock|future|later/,
    );
    refuses(
      series(D3, NOW + 31 * MIN, () => "30", { updated: localOf(NOW) }),
      { fetchedAtMs: NOW },
      /clock|future|later/,
    );
    // read as 'now' one hour late (civil time mistaken for solar): aggiornamento 25 min ahead
    refuses(
      series(D3, t, () => "30", { updated: localOf(NOW + 25 * MIN) }),
      { fetchedAtMs: NOW },
      /clock|future|later/,
    );
  });
  it("with no fetch time (offline) the future rule is not applied", () => {
    assert.doesNotThrow(() =>
      read(
        series(D3, NOW, () => "30", { updated: "2026-12-03T23:00:00" }),
        { fetchedAtMs: null, url: null },
      ),
    );
  });
});

describe("§20.25 limits", () => {
  it("a body over 2 MiB is refused unread; one just under is read", () => {
    const pad = (n: number): string =>
      bodyOf([
        rowText(localOf(D3), "30", { updated: "2026-12-03T12:25:00", station: "x".repeat(n) }),
      ]);
    assert.doesNotThrow(() => read(pad(2_000_000), { fetchedAtMs: NOW }));
    refuses(pad(2_100_000));
  });
  it("more than 12 000 elements is refused", () => {
    const row = '{"codice":394,"nome_sensore":"Radiazione solare globale"}';
    const snow = rowText(localOf(D3), "30", { updated: "2026-12-03T12:25:00" });
    assert.doesNotThrow(() =>
      read(bodyOf([snow, ...Array.from({ length: 11_999 }, () => row)]), { fetchedAtMs: NOW }),
    );
    refuses(bodyOf([snow, ...Array.from({ length: 12_000 }, () => row)]));
  });
  it("an error message echoes at most 40 characters of a bad token", () => {
    const long = "9".repeat(5000);
    try {
      read(
        bodyOf([
          rowText(localOf(D3), "30", { rawValue: `"${long}x"`, updated: "2026-12-03T12:25:00" }),
        ]),
        { fetchedAtMs: NOW },
      );
      assert.fail("expected a refusal");
    } catch (e) {
      assert.ok((e as Error).message.length < 400, (e as Error).message.length.toString());
    }
  });
  it(`the sensor name constant is "${SNOW}"`, () => {
    assert.equal(SNOW, "Altezza neve");
  });
});

describe("§20.25 binding to the entry's station number (arpav_codice) and the meta block", () => {
  it("the real Ornella body (codice 382) is refused for a Monte Piana entry (codice 394), and the reverse", () => {
    assert.throws(
      () => read(ORN_TEXT, { stationId: MP, codice: 394, fetchedAtMs: ORN_FETCHED_AT }),
      /arpav_codice/,
    );
    assert.throws(
      () => read(MP_TEXT, { stationId: ORN, codice: 382, fetchedAtMs: MP_FETCHED_AT }),
      /arpav_codice/,
    );
  });
  it("without an expected codice (station setup, display only) the rows only have to agree", () => {
    assert.doesNotThrow(() =>
      read(ORN_TEXT, { stationId: ORN, codice: null, fetchedAtMs: ORN_FETCHED_AT }),
    );
  });
  it("an expected codice that is not a positive integer of at most 6 digits is refused", () => {
    for (const c of [0, -394, 394.5, 1_234_567, Number.NaN])
      assert.throws(() => read(good(), { fetchedAtMs: NOW, codice: c }), /codice/, String(c));
  });
  it("meta must be exactly {total: the element count, filters: [[codseqst]]}", () => {
    const r = rowText(localOf(D3), "30", { updated: "2026-12-03T12:25:00" });
    const with_ = (meta: string): string => bodyOf([r], { meta });
    assert.doesNotThrow(() =>
      read(with_('{"total":1,"filters":[["codseqst"]]}'), { fetchedAtMs: NOW }),
    );
    for (const m of [
      '{"total":1,"filters":[]}',
      '{"total":1,"filters":[["other"]]}',
      '{"total":1,"filters":[["codseqst","x"]]}',
      '{"total":1,"filters":[["codseqst"],["codseqst"]]}',
      '{"total":1,"filters":"codseqst"}',
      '{"total":2,"filters":[["codseqst"]]}',
      '{"total":"1","filters":[["codseqst"]]}',
      '{"total":1}',
      "{}",
      '{"total":1,"filters":[["codseqst"]],"x":1}',
    ])
      refuses(with_(m));
  });
  it("a 2 MiB body of empty objects is refused quickly, before the tree is built", () => {
    const text = `{"success":true,"data":[${"{},".repeat(690_000)}{}],"meta":{}}`;
    assert.ok(text.length < 2_097_152);
    const t0 = performance.now();
    assert.throws(() => read(text, { fetchedAtMs: NOW }), /too many/);
    assert.ok(performance.now() - t0 < 50, `${String(performance.now() - t0)} ms`);
  });
});
