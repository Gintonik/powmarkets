// docs/oracle.md §20.12 "Open world, looser placement", inbox side:
// - `region` is a free label (1–64 printable characters, no control characters, trimmed); a name in
//   config/regions.yaml is a known region, any other name an open label;
// - `storm_id` stays <CODE>-<YYYYMMDD>-<short> (CODE [A-Z0-9]{2,16}, a real date); any well-formed code
//   is accepted for any region; a known region with a code other than its own only warns
//   `storm_id code <CODE> differs from region <name> code <code>`;
// - seasons warn `region <name> is outside its usual season (<from>–<to>)`, never refuse; the inbox
//   prints `warning: <message>`.
// Written from the spec only.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { parsePowscout } from "../../../src/inbox/powscout.ts";
import { runCli, type CliIo } from "../../../src/inbox/cli.ts";
import { openInboxStore } from "../../../src/inbox/store.ts";
import type { InboxAlert, Notifier } from "../../../src/inbox/notify.ts";
import {
  DAY,
  HOUR,
  REGIONS,
  SEASONED_REGIONS,
  assertErrorAtOneOf,
  assertNoSeasonWarning,
  assertOk,
  assertRejected,
  assertWarned,
  blockText,
  codeWarning,
  ctx,
  edit,
  lineOf,
  localMinute,
  pickAt,
  pickFields,
  report,
  utcMinute,
  warningsOf,
  type Fields,
  type PickPlace,
} from "../../helpers/powscout.ts";
import { REGIONS_YAML } from "../../helpers/paths.ts";
import { acceptedId, startTestServer, submitForm } from "../../helpers/http.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";

const parse = (text: string, over: Parameters<typeof ctx>[0] = {}) =>
  parsePowscout(text, ctx(over));

const START = "2026-12-08T06:00Z";

const QUEBEC: PickPlace = {
  region: "Quebec",
  code: "QUEBEC",
  resort: "Tremblant",
  country: "CA",
  latlon: "46.20900, -74.58500",
  tz: "America/Toronto",
};
const PYRENEES: PickPlace = {
  region: "Pyrenees",
  code: "PYR",
  resort: "Baqueira Beret",
  country: "ES",
  latlon: "42.70000, 0.93000",
  tz: "Europe/Madrid",
};
const CARPATHIANS: PickPlace = {
  region: "Carpathians",
  code: "CARP",
  resort: "Jasna",
  country: "SK",
  latlon: "48.96000, 19.58000",
  tz: "Europe/Bratislava",
};
const KOREA: PickPlace = {
  region: "Korea",
  code: "KOREA",
  resort: "Yongpyong",
  country: "KR",
  latlon: "37.64000, 128.68000",
  tz: "Asia/Seoul",
};
const CHILE: PickPlace = {
  region: "Chile",
  code: "ANDES",
  resort: "Valle Nevado",
  country: "CL",
  latlon: "-33.35000, -70.25000",
  tz: "America/Santiago",
};
const HOKKAIDO: PickPlace = {
  region: "Hokkaido",
  code: "HOKKAIDO",
  resort: "Niseko",
  country: "JP",
  latlon: "42.86000, 140.70000",
  tz: "Asia/Tokyo",
};

/** A valid PICK at `place` starting at `startUtc`, with `storm_id` overridable. */
function pickOf(place: PickPlace, startUtc = START, short = "s1"): { fields: Fields; now: number } {
  const start = Date.parse(startUtc);
  const end = start + 2 * DAY;
  const run = start - 12 * HOUR;
  const fields = edit(pickFields(), {
    run_time_utc: utcMinute(run),
    storm_id: `${place.code}-${startUtc.slice(0, 10).replace(/-/g, "")}-${short}`,
    region: place.region,
    resort: place.resort,
    country: place.country,
    resort_lat_lon: place.latlon,
    resort_timezone: place.tz,
    storm_window_local: `${localMinute(place.tz, start)}/${localMinute(place.tz, end)}`,
    storm_window_utc: `${utcMinute(start)}/${utcMinute(end)}`,
  });
  return { fields, now: run + HOUR };
}

// ---------------------------------------------------------------------------------------------
describe("§20.12 open-label regions in a PICK", () => {
  it('region "Quebec" with storm_id QUEBEC-20261208-tremblant is accepted (shipped regions)', () => {
    const { fields, now } = pickOf(QUEBEC, START, "tremblant");
    assert.ok(fields.some(([k, v]) => k === "storm_id" && v === "QUEBEC-20261208-tremblant"));
    const r = parse(report(fields), { now, regions: SEASONED_REGIONS });
    assertOk(r);
    assert.equal(r.reports.length, 1);
    const b = r.reports[0]!.blocks[0]!;
    assert.equal(b.fields["region"], "Quebec");
    assert.equal(b.fields["storm_id"], "QUEBEC-20261208-tremblant");
    assert.deepEqual(warningsOf(r), [], "an open label with its own code needs no warning");
  });

  it("the same Quebec PICK is accepted with the regions.yaml file itself", async () => {
    const { loadRegions } = await import("../../../src/inbox/regions.ts");
    const { fields, now } = pickOf(QUEBEC, START, "tremblant");
    assertOk(parse(report(fields), { now, regions: loadRegions(REGIONS_YAML) }));
  });

  it("one submission of 4 PICKs with new codes PYR, CARP, KOREA, ANDES and open labels: all accepted", () => {
    const picks = [PYRENEES, CARPATHIANS, KOREA, CHILE].map((p) => pickOf(p));
    const now = picks[0]!.now;
    const text = report(...picks.map((p) => p.fields));
    const r = parse(text, { now, regions: SEASONED_REGIONS });
    assertOk(r);
    const blocks = r.reports.flatMap((x) => x.blocks);
    assert.deepEqual(
      blocks.map((b) => [b.type, b.fields["storm_id"], b.fields["region"]]),
      [
        ["PICK", "PYR-20261208-s1", "Pyrenees"],
        ["PICK", "CARP-20261208-s1", "Carpathians"],
        ["PICK", "KOREA-20261208-s1", "Korea"],
        ["PICK", "ANDES-20261208-s1", "Chile"],
      ],
    );
    assert.deepEqual(warningsOf(r), [], "open labels: no season and no code warning");
  });

  it('region "Hokkaido" (an open label, not the known Japan) is accepted with any well-formed code', () => {
    for (const code of ["HOKKAIDO", "JAPAN", "NISEKO1"]) {
      const { fields, now } = pickOf({ ...HOKKAIDO, code });
      const r = parse(report(fields), { now, regions: SEASONED_REGIONS });
      assertOk(r);
      assert.deepEqual(warningsOf(r), [], `${code}: an open label never gets the code warning`);
    }
  });

  it("an open label in July gets no season warning (it has no season)", () => {
    const { fields, now } = pickOf(QUEBEC, "2027-07-15T06:00Z");
    assertNoSeasonWarning(parse(report(fields), { now, regions: SEASONED_REGIONS }));
  });

  for (const [label, region] of [
    ["1 character", "Q"],
    ["64 characters", "R".repeat(64)],
    ["non-ASCII letters", "Québec"],
    ["spaces and punctuation", "Sierra Nevada (Spain)"],
    ["digits", "Zone 51"],
  ] as const) {
    it(`a region label of ${label} is accepted`, () => {
      const { fields, now } = pickOf({ ...QUEBEC, region });
      const r = parse(report(fields), { now, regions: SEASONED_REGIONS });
      assertOk(r);
      assert.equal(r.reports[0]!.blocks[0]!.fields["region"], region);
    });
  }

  for (const [label, region] of [
    ["65 characters", "R".repeat(65)],
    ["a control character (U+0007)", "Que\u0007bec"],
    ["a tab", "Que\tbec"],
    ["DEL (U+007F)", "Que\u007fbec"],
    ["a C1 control (U+0085)", "Que\u0085bec"],
  ] as const) {
    it(`a region label with ${label} is refused`, () => {
      const { fields, now } = pickOf({ ...QUEBEC, region });
      const text = report(fields);
      const r = parse(text, { now, regions: SEASONED_REGIONS });
      assertRejected(r);
      assert.ok(
        r.errors.some((e) => e.line === lineOf(text, "region: ") || e.key === "region"),
        JSON.stringify(r.errors),
      );
    });
  }

  it("an empty region is refused (region is required in a PICK)", () => {
    const { fields, now } = pickOf(QUEBEC);
    const text = report(edit(fields, { region: "" }));
    assertRejected(parse(text, { now, regions: SEASONED_REGIONS }));
  });
});

// ---------------------------------------------------------------------------------------------
describe("§20.12 storm_id: any well-formed code; a known region's other code only warns", () => {
  it("a known region with another known region's code: accepted with the code warning", () => {
    const text = report(edit(pickFields(), { region: "Balkans" })); // storm_id ALPS-…
    assertWarned(parse(text), codeWarning("ALPS", "Balkans", "BALKANS"));
    assert.equal(
      codeWarning("ALPS", "Balkans", "BALKANS"),
      "storm_id code ALPS differs from region Balkans code BALKANS",
    );
  });

  it('region "Pyrenees" known as PYRENEES + PYR-20261210-x: accepted with the code warning', () => {
    const regions = [...SEASONED_REGIONS, { name: "Pyrenees", code: "PYRENEES" }];
    const { fields, now } = pickOf(PYRENEES, "2026-12-10T06:00Z", "x");
    const r = parse(report(fields), { now, regions });
    assertWarned(r, "storm_id code PYR differs from region Pyrenees code PYRENEES");
    assert.equal(r.reports[0]!.blocks[0]!.fields["storm_id"], "PYR-20261210-x");
  });

  it("a known region with its own code gets no code warning", () => {
    const r = parse(report(pickFields()));
    assertOk(r);
    assert.deepEqual(
      warningsOf(r).filter((m) => m.startsWith("storm_id code")),
      [],
    );
  });

  it("the code warning is per block: one PICK warns, the other does not", () => {
    const good = pickFields();
    const off = edit(pickFields(), { region: "Balkans", rank: "2" });
    const r = parse(report(good, off));
    assertOk(r);
    assert.deepEqual(
      warningsOf(r).filter((m) => m.startsWith("storm_id code")),
      [codeWarning("ALPS", "Balkans", "BALKANS")],
    );
  });

  it("a MARKET_READING or AFTER_STORM with a new code is accepted", () => {
    const { fields: pick, now } = pickOf(CARPATHIANS);
    const reading: Fields = [
      ["type", "MARKET_READING"],
      ["run_time_utc", pick.find(([k]) => k === "run_time_utc")![1]],
      ["storm_id", "CARP-20261208-s1"],
      ["resort", "Jasna"],
      ["settlement_source_url", "https://www.jasna.sk/en/snow-report"],
      ["settlement_field_label", "New snow"],
      ["settlement_value_now", "12 cm @ 2026-12-07T19:30+01:00 | 2026-12-07T18:30Z"],
      ["settlement_period", "24h"],
    ];
    assertOk(parse(report(pick, reading), { now, regions: SEASONED_REGIONS }));
  });

  for (const code of ["AB", "A".repeat(16), "2ALPS", "K2", "QUEBEC"]) {
    it(`code ${code} is well formed and accepted`, () => {
      const { fields, now } = pickOf({ ...QUEBEC, code });
      assertOk(parse(report(fields), { now, regions: SEASONED_REGIONS }));
    });
  }

  for (const [label, sid] of [
    ["a 1-character code", "Q-20261208-s1"],
    ["a 17-character code", `${"Q".repeat(17)}-20261208-s1`],
    ["a lower-case code", "quebec-20261208-s1"],
    ["a mixed-case code", "Quebec-20261208-s1"],
    ["a code with a hyphen", "QUE-BEC-20261208-s1"],
    ["a code with an underscore", "QUE_BEC-20261208-s1"],
    ["a non-ASCII code", "QUÉBEC-20261208-s1"],
    ["an unreal date", "QUEBEC-20261131-s1"],
    ["a short date", "QUEBEC-2026128-s1"],
    ["no short part", "QUEBEC-20261208-"],
    ["an upper-case short part", "QUEBEC-20261208-S1"],
    ["a short part of 17 characters", `QUEBEC-20261208-${"a".repeat(17)}`],
  ] as const) {
    it(`a storm_id with ${label} is still refused`, () => {
      const { fields, now } = pickOf(QUEBEC);
      const text = report(edit(fields, { storm_id: sid }));
      assertErrorAtOneOf(
        parse(text, { now, regions: SEASONED_REGIONS }),
        lineOf(text, "storm_id: "),
        ["storm_id"],
      );
    });
  }

  it("the per-storm uniqueness still keys on the whole storm_id: (storm_id, rank) repeated is refused", () => {
    const { fields, now } = pickOf(QUEBEC);
    assertRejected(parse(report(fields, fields), { now, regions: SEASONED_REGIONS }));
  });
});

// ---------------------------------------------------------------------------------------------
describe('§20.12 A.10 station_N_updates is free text: "daily" is accepted', () => {
  const v3 = (...blocks: Fields[]) =>
    ["POWSCOUT REPORT v3", blocks.map(blockText).join("\n\n"), "END"].join("\n");
  const pick3 = (updates: string): Fields => [
    ["type", "PICK"],
    ["run_time_utc", "2026-12-01T04:00Z"],
    ["storm_id", "ALPS-20261204-zermatt"],
    ["rank", "1"],
    ["region", "Alps"],
    ["resort", "Zermatt"],
    ["country", "CH"],
    ["resort_lat_lon", "45.9763, 7.6586"],
    ["resort_timezone", "Europe/Zurich"],
    ["resort_top_m", "3883"],
    ["storm_window_local", "2026-12-04T00:00+01:00/2026-12-07T00:00+01:00"],
    ["storm_window_utc", "2026-12-03T23:00Z/2026-12-06T23:00Z"],
    ["models_cm", "ICON-EU=45, IFS=38, GFS=30, GEM=unknown"],
    ["fair_line_cm", "35"],
    ["confidence", "medium - models agree on timing, ICON wetter"],
    ["station_1_name", "Gornergrat"],
    ["station_1_network", "SLF IMIS"],
    ["station_1_id", "ZER2"],
    ["station_1_url", "https://example.org/station/ZER2"],
    ["station_1_elevation_m", "2700"],
    ["station_1_lat_lon", "45.9840, 7.7850"],
    ["station_1_distance_km", "1.5"],
    ["station_1_updates", updates],
    ["station_1_measures", "depth"],
  ];

  it("the reference v3 PICK (every 30 min) is accepted (control)", () => {
    assertOk(parse(v3(pick3("every 30 min"))));
  });

  for (const v of ["daily", "Daily", "daily at 07:00 local", "hourly"]) {
    it(`station_1_updates: ${v} is accepted`, () => {
      const r = parse(v3(pick3(v)));
      assertOk(r);
      assert.equal(r.reports[0]!.blocks[0]!.fields["station_1_updates"], v);
    });
  }
});

// ---------------------------------------------------------------------------------------------
class Rec implements Notifier {
  sent: InboxAlert[] = [];
  notify(alert: InboxAlert): Promise<void> {
    this.sent.push(alert);
    return Promise.resolve();
  }
}

function cli() {
  const db = join(makeTmpDir("inbox-open"), "inbox.sqlite");
  const out: string[] = [];
  const err: string[] = [];
  const io = (now: number, stdin?: string): CliIo => ({
    env: { INBOX_DB: db, INBOX_REGIONS: REGIONS_YAML, INBOX_NOTIFIER: "log" },
    ...(stdin === undefined ? {} : { stdin }),
    now: () => now,
    notifier: new Rec(),
    out: (s) => out.push(s),
    err: (s) => err.push(s),
  });
  const lines = () => [...out, ...err].join("\n").split("\n");
  return { db, io, lines, text: () => [...out, ...err].join("\n") };
}

describe("§20.12 inbox CLI: warnings are printed, never refusals", () => {
  it("an out-of-season PICK (Andes in December) is accepted, exit 0, and prints the exact warning line", async () => {
    const c = cli();
    const { text, now } = pickAt(
      {
        region: "Andes",
        code: "ANDES",
        resort: "Valle Nevado",
        country: "CL",
        latlon: "-33.35000, -70.25000",
        tz: "America/Santiago",
      },
      "2026-12-03T06:00Z",
    );
    const code = await runCli(["submit", "--relayed", "--note", "test relay"], c.io(now, text));
    assert.equal(code, 0, c.text());
    assert.match(c.text(), /received, id \d+, 1 blocks/);
    assert.ok(
      c.lines().includes("warning: region Andes is outside its usual season (05-01–10-31)"),
      c.text(),
    );
    const s = openInboxStore(c.db);
    try {
      assert.equal(s.listSubmissions()[0]!.status, "accepted");
    } finally {
      s.close();
    }
  });

  it("an in-season PICK prints no season warning", async () => {
    const c = cli();
    const { text, now } = pickAt(
      {
        region: "Alps",
        code: "ALPS",
        resort: "Zermatt",
        country: "CH",
        latlon: "46.02000, 7.75000",
        tz: "Europe/Zurich",
      },
      "2026-12-03T06:00Z",
    );
    assert.equal(
      await runCli(["submit", "--relayed", "--note", "t"], c.io(now, text)),
      0,
      c.text(),
    );
    assert.ok(!c.text().includes("outside its usual season"), c.text());
  });

  it("a known region with another code is accepted and prints the code warning", async () => {
    const c = cli();
    const { text, now } = pickAt(
      {
        region: "Japan",
        code: "HOKKAIDO",
        resort: "Niseko",
        country: "JP",
        latlon: "42.86000, 140.70000",
        tz: "Asia/Tokyo",
      },
      "2026-12-08T06:00Z",
    );
    assert.equal(
      await runCli(["submit", "--relayed", "--note", "t"], c.io(now, text)),
      0,
      c.text(),
    );
    assert.ok(
      c.lines().includes("warning: storm_id code HOKKAIDO differs from region Japan code JAPAN"),
      c.text(),
    );
  });

  it("an open-label Quebec PICK is accepted by the CLI with the shipped regions.yaml", async () => {
    const c = cli();
    const { fields, now } = pickOf(QUEBEC, START, "tremblant");
    assert.equal(
      await runCli(["submit", "--relayed", "--note", "t"], c.io(now, report(fields))),
      0,
      c.text(),
    );
    assert.ok(!c.text().includes("warning:"), c.text());
  });

  for (const [sid, place, start, short] of [
    ["PYR-20261203-a1", PYRENEES, "2026-12-03T06:00Z", "a1"],
    ["QUEBEC-20261208-tremblant", QUEBEC, START, "tremblant"],
    ["CARP-20261208-s1", CARPATHIANS, START, "s1"],
  ] as const) {
    it(`link accepts the well-formed storm id ${sid} (any code, §20.12)`, async () => {
      const c = cli();
      // A.7 (2026-12-02): link needs a stored PICK with exactly this storm_id and resort.
      const { fields, now } = pickOf({ ...place, resort: "Somewhere" }, start, short);
      assert.ok(fields.some(([k, v]) => k === "storm_id" && v === sid));
      assert.equal(
        await runCli(["submit", "--relayed", "--note", "t"], c.io(now, report(fields))),
        0,
        c.text(),
      );
      assert.equal(await runCli(["link", sid, "Somewhere", "42"], c.io(now)), 0, c.text());
      const s = openInboxStore(c.db);
      try {
        assert.equal(s.marketFor(sid, "Somewhere"), 42n);
      } finally {
        s.close();
      }
    });
  }

  for (const sid of ["Q-20261208-s1", "quebec-20261208-s1", "QUEBEC-20261131-s1"]) {
    it(`link still refuses the malformed storm id ${sid} (exit 2)`, async () => {
      const c = cli();
      assert.equal(await runCli(["link", sid, "Somewhere", "42"], c.io(Date.now())), 2);
    });
  }
});

// ---------------------------------------------------------------------------------------------
// Review 2026-12-02: the HTML form reply lists the warnings, HTML-escaped.
describe("§20.12 the HTML form reply lists the warnings (escaped)", () => {
  it("a known region with another code: the reply shows the code warning", async (t) => {
    const ts = await startTestServer();
    t.after(() => ts.close());
    const r = await submitForm(ts, report(edit(pickFields(), { region: "Balkans" })));
    assert.equal(r.status, 200, r.body.slice(0, 500));
    acceptedId(r);
    assert.ok(
      r.body.includes("storm_id code ALPS differs from region Balkans code BALKANS"),
      r.body.slice(0, 2000),
    );
  });
  it("a region name with <script> is escaped in the reply's warning", async (t) => {
    const evil = "<script>alert(1)</script>";
    const ts = await startTestServer({ regions: [...REGIONS, { name: evil, code: "XSS" }] });
    t.after(() => ts.close());
    const r = await submitForm(ts, report(edit(pickFields(), { region: evil })));
    assert.ok(!r.body.includes("<script>alert(1)"), "raw <script> in the reply");
    assert.equal(r.status, 200, r.body.slice(0, 500));
    acceptedId(r);
    assert.ok(
      r.body.includes(
        "storm_id code ALPS differs from region &lt;script&gt;alert(1)&lt;/script&gt; code XSS",
      ),
      r.body.slice(0, 2000),
    );
  });
  it("an open-label PICK without warnings: the reply has no warning", async (t) => {
    const ts = await startTestServer();
    t.after(() => ts.close());
    ts.clock.t = pickOf(QUEBEC).now;
    const r = await submitForm(ts, report(pickOf(QUEBEC).fields));
    assert.equal(r.status, 200, r.body.slice(0, 500));
    acceptedId(r);
    assert.doesNotMatch(r.body, /warning/i);
  });
});

// Review 2026-12-02: a label that looks like a known region (mixed script) warns.
describe("§20.12 look-alike region labels warn", () => {
  const CYR = "Аlps"; // Cyrillic capital A + "lps"
  it("guard: the label is not the ASCII Alps", () => {
    assert.notEqual(CYR, "Alps");
    assert.equal(CYR.normalize("NFKC"), CYR);
  });
  it('region "Аlps" (Cyrillic А) is accepted with a warning naming the label and Alps', () => {
    const r = parse(report(edit(pickFields(), { region: CYR })));
    assertOk(r);
    const w = warningsOf(r).filter(
      (m) => m.includes(CYR) && /\bAlps\b/.test(m.replaceAll(CYR, "")),
    );
    assert.equal(w.length, 1, JSON.stringify(warningsOf(r)));
  });
  it("a plain new label (Quebec) gives no warning at all", () => {
    const { fields, now } = pickOf(QUEBEC);
    assert.deepEqual(warningsOf(parse(report(fields), { now, regions: SEASONED_REGIONS })), []);
  });
  it("the known name itself (Alps) gives no look-alike warning", () => {
    assert.deepEqual(warningsOf(parse(report(pickFields()))), []);
  });
});
