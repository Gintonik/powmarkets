// docs/oracle.md §20.13 "Storm board": `npx tsx src/admin/storm-board.ts [--db <path>] [--checks <yaml>]
// [--sources …] [--now <iso>] [--days 10]` turns the inbox snapshot (only `blocks` and `market_links`)
// and the checks file into a markdown note on stdout. Read-only, no network, writes nothing.
// Written from the spec only (and §14.4 / src/inbox/store.ts to build fixtures with the real store).
//
// Assumptions where the spec does not fix a detail (say so in review if they are wrong):
// - A load error (bad checks file, missing table, missing DB) exits non-zero, prints no board on stdout
//   and names the problem (key, value or table) on stderr.
// - "number of updates" = distinct run_time_utc (run_ms) of the storm's PICKs, printed `updates N`
//   (after review; a resend of the same run counts once).
// - Times are printed in UTC as `YYYY-MM-DD[T ]HH:MM` (seconds and a trailing Z allowed).
// - "first → now" is printed on one line with `→` or `->`.
// - The pure function is `buildBoard({ store, checks?, now, days? }): string` exported by
//   src/admin/storm-board.ts, where `store` offers the inbox store's read calls (`listBlocks`,
//   `currentPick`, `marketFor`) and `checks` is what the exported `parseChecks(yamlText)` returns.
//   (First assumed as `{ blocks, links, … }`; adapted to the signature the dev exported.)
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { openInboxStore, type InboxStore } from "../../../src/inbox/store.ts";
import {
  DAY,
  HOUR,
  MINUTE,
  InboxFixture,
  NO_NETWORK,
  SB_FIXTURES,
  STORM_BOARD,
  entryLines,
  fileState,
  firstLine,
  listing,
  okBoard,
  pick,
  runBoard,
  sbTmpDir,
  sectionOf,
  show,
  tablesOf,
  withReadOnly,
  type Fields,
  type Link,
  type RunResult,
  updateCounts,
} from "../../helpers/storm-board.ts";

const NOW_ISO = "2026-12-02T12:00:00Z";
const NOW = Date.parse(NOW_ISO);
const T = (iso: string) => Date.parse(iso);
const U64_MAX = 18_446_744_073_709_551_615n;

const ALPS = "ALPS-20261204-a1";
const PYR = "PYR-20261206-p1";
const HOKK = "HOKK-20261205-h1";
const KEEP = "ROCKIES-20261128-keep"; // window ends 1 min after now − 2 days
const EDGE = "ROCKIES-20261128-edge"; // window ends exactly at now − 2 days
const OLD = "ALPS-20261126-old"; // window ended 5 days ago
const SHOWN = [KEEP, ALPS, HOKK, PYR]; // by window start
const ALL = [...SHOWN, EDGE, OLD];

const CHECKS = join(SB_FIXTURES, "checks-valid.yaml");

const ST = {
  rosa: {
    name: "Plateau Rosa",
    network: "ARPA VdA",
    id: "VDA-1093",
    distance_km: "4.25",
    elevation_m: "3480",
    updates: "every 30 min",
  },
  gor: {
    name: "Gornergrat",
    network: "MeteoSwiss",
    id: "GOR",
    distance_km: "6.1",
    elevation_m: "3129",
    updates: "every 10 min",
  },
  thuile: {
    name: "La Thuile Village",
    network: "ARPA VdA",
    id: "VDA-2001",
    distance_km: "3.5",
    elevation_m: "2200",
    updates: "daily 08:00",
  },
  bonaigua: {
    name: "Bonaigua",
    network: "Meteocat XEMA",
    id: "Z5",
    distance_km: "2.8",
    elevation_m: "2266",
    updates: "half-hourly",
  },
  kutchan: {
    name: "Kutchan",
    network: "JMA AMeDAS",
    id: "14163",
    distance_km: "9.7",
    elevation_m: "176",
    updates: "hourly AMeDAS",
  },
};

interface Board {
  snap: string; // the two-table copy the CLI reads
  live: string; // the full live inbox file (for the pure-function tests, through the store)
  links: Link[];
}

/** The main fixture: 6 storms, ALPS updated 3 times, one market link at u64::MAX. */
function buildMain(): Board {
  const f = new InboxFixture("sb-main");
  const old = (id: string, resort: string, end: number) => {
    const start = end - 48 * HOUR;
    f.submit(
      start - 11 * HOUR,
      pick({ storm_id: id, rank: 1, region: "Rockies", resort, run: start - 12 * HOUR, start }),
    );
  };
  // inserted out of board order on purpose
  old(OLD, "Verbier", NOW - 5 * DAY);
  f.submit(
    T("2026-12-01T10:00Z"),
    pick({
      storm_id: PYR,
      rank: 1,
      region: "Pyrenees",
      resort: "Baqueira",
      run: T("2026-12-01T09:00Z"),
      start: T("2026-12-06T06:00Z"),
      fair: "38 cm",
      models: "AROME=44, IFS=35",
      chance20: "77%",
      station: ST.bonaigua,
    }),
  );
  f.submit(
    T("2026-12-02T00:00Z"),
    pick({
      storm_id: HOKK,
      rank: 1,
      region: "Hokkaido",
      resort: "Niseko",
      run: T("2026-12-01T23:00Z"),
      start: T("2026-12-05T00:00Z"),
      fair: "60 cm",
      models: "MSM=72, GSM=61",
      chance20: "97%",
      station: ST.kutchan,
    }),
  );
  old(EDGE, "Snowbird", NOW - 2 * DAY);
  // ALPS: three runs
  f.submit(
    T("2026-12-01T05:00Z"),
    pick({
      storm_id: ALPS,
      rank: 1,
      region: "Alps",
      resort: "Cervinia",
      run: T("2026-12-01T04:00Z"),
      start: T("2026-12-04T06:00Z"),
      fair: "45 cm",
      models: "OLDMODEL=11",
      chance20: "88%",
      station: ST.rosa,
    }),
    pick({
      storm_id: ALPS,
      rank: 2,
      region: "Alps",
      resort: "Zermatt",
      run: T("2026-12-01T04:00Z"),
      start: T("2026-12-04T06:00Z"),
      fair: "30 cm",
      models: "OLDMODEL=22",
      chance20: "70%",
      station: ST.gor,
    }),
  );
  f.submit(
    T("2026-12-01T17:00Z"),
    pick({
      storm_id: ALPS,
      rank: 1,
      region: "Alps",
      resort: "Cervinia",
      run: T("2026-12-01T16:00Z"),
      start: T("2026-12-04T06:00Z"),
      fair: "49 cm",
      models: "MIDMODEL=33",
      chance20: "90%",
      station: ST.rosa,
    }),
    pick({
      storm_id: ALPS,
      rank: 2,
      region: "Alps",
      resort: "Zermatt",
      run: T("2026-12-01T16:00Z"),
      start: T("2026-12-04T06:00Z"),
      fair: "33 cm",
      models: "MIDMODEL=44",
      chance20: "75%",
      station: ST.gor,
    }),
  );
  f.submit(
    T("2026-12-02T05:00Z"),
    pick({
      storm_id: ALPS,
      rank: 1,
      region: "Alps",
      resort: "Cervinia",
      run: T("2026-12-02T04:00Z"),
      start: T("2026-12-04T12:00Z"),
      fair: "52 cm",
      models: "ICON-EU=71, IFS=66",
      chance20: "93%",
      station: ST.rosa,
    }),
    pick({
      storm_id: ALPS,
      rank: 2,
      region: "Alps",
      resort: "Zermatt",
      run: T("2026-12-02T04:00Z"),
      start: T("2026-12-04T12:00Z"),
      fair: "36 cm",
      models: "ICON-CH=40, IFS=38",
      chance20: "81%",
      station: ST.gor,
    }),
    pick({
      storm_id: ALPS,
      rank: 3,
      region: "Alps",
      resort: "La Thuile",
      run: T("2026-12-02T04:00Z"),
      start: T("2026-12-04T12:00Z"),
      fair: "27 cm",
      models: "AROME=29, IFS=25",
      chance20: "64%",
      station: ST.thuile,
    }),
  );
  const keepStart = NOW - 2 * DAY + MINUTE - 48 * HOUR;
  f.submit(
    keepStart - 11 * HOUR,
    pick({
      storm_id: KEEP,
      rank: 1,
      region: "Rockies",
      resort: "Alta",
      run: keepStart - 12 * HOUR,
      start: keepStart,
    }),
  );
  f.link(ALPS, "Cervinia", U64_MAX, T("2026-12-02T10:00Z"));
  const links = [...f.links];
  return { snap: f.snapshot(), live: f.livePath, links };
}

let main: Board;
const runs = new Map<string, RunResult>();
/** Cached CLI run on the main fixture. */
function mainRun(args: string[]): RunResult {
  const key = args.join("\u0000");
  let r = runs.get(key);
  if (r === undefined) {
    r = runBoard(["--db", main.snap, "--now", NOW_ISO, ...args]);
    runs.set(key, r);
  }
  return r;
}
const withChecks = () => okBoard(mainRun(["--checks", CHECKS]));
const noChecks = () => okBoard(mainRun([]));

/** UTC minute as the board may print it. */
function utcRe(iso: string): RegExp {
  const [d, hm] = [iso.slice(0, 10), iso.slice(11, 16)];
  return new RegExp(`${d}[T ]${hm}`);
}
function has(text: string, s: string, why = ""): void {
  assert.ok(text.includes(s), `expected ${JSON.stringify(s)} ${why}in:\n${text}`);
}
function hasNot(text: string, s: string, why = ""): void {
  assert.ok(!text.includes(s), `did not expect ${JSON.stringify(s)} ${why}in:\n${text}`);
}
const word = (n: string) => new RegExp(`(^|[^0-9.])${n.replace(/\./g, "\\.")}([^0-9.]|$)`);

/** The board refused: non-zero, no board on stdout, the problem on stderr. */
function assertLoadError(r: RunResult, mention: RegExp): void {
  assert.notEqual(r.status, 0, `expected a load error\n${show(r)}`);
  assert.equal(r.signal, null, show(r));
  assert.ok(!r.stderr.includes("NETWORK-ATTEMPT"), show(r));
  for (const id of ALL) assert.ok(!r.stdout.includes(id), `no board on a load error\n${show(r)}`);
  assert.match(r.stderr, mention, show(r));
}

before(() => {
  main = buildMain();
});

// ---------------------------------------------------------------------------------------------

describe("storm-board rows (§20.13 Rows)", () => {
  it("the fixture snapshot holds only blocks and market_links", () => {
    assert.deepEqual(tablesOf(main.snap), ["blocks", "market_links"]);
  });

  it("one entry per storm_id, however many PICK updates", () => {
    const out = withChecks();
    for (const id of SHOWN) {
      assert.equal(
        entryLines(out, id).length,
        1,
        `${id}: expected exactly one row/heading\n${out}`,
      );
    }
  });

  it("ordered by window start (not by insertion or first seen)", () => {
    const out = withChecks();
    const at = SHOWN.map((id) => firstLine(out, id));
    for (const [i, id] of SHOWN.entries()) assert.ok(at[i]! >= 0, `${id} missing\n${out}`);
    assert.deepEqual(
      [...at].sort((a, b) => a - b),
      at,
      `order should be ${SHOWN.join(", ")}\n${out}`,
    );
  });

  it("drops storms whose window ended at or before now − 2 days; keeps one ending 1 min later", () => {
    const out = withChecks();
    hasNot(out, OLD);
    hasNot(out, "Verbier");
    hasNot(out, EDGE, "(window end == now − 2 days is not 'after') ");
    hasNot(out, "Snowbird");
    has(out, KEEP);
    has(out, "Alta");
  });

  it("the latest run_time_utc wins per rank; older runs' values are not shown as current", () => {
    const s = sectionOf(withChecks(), ALPS, SHOWN);
    has(s, "ICON-EU=71, IFS=66");
    has(s, "ICON-CH=40, IFS=38");
    for (const stale of [
      "OLDMODEL=11",
      "OLDMODEL=22",
      "MIDMODEL=33",
      "MIDMODEL=44",
      "88%",
      "90%",
      "70%",
      "75%",
    ]) {
      hasNot(s, stale, "(superseded pick) ");
    }
  });

  it("number of updates = distinct runs (run_time_utc): ALPS 3 runs → 3, one run → 1", () => {
    const out = withChecks();
    assert.deepEqual(updateCounts(sectionOf(out, ALPS, SHOWN)), [3], out);
    assert.deepEqual(updateCounts(sectionOf(out, HOKK, SHOWN)), [1], out);
    assert.deepEqual(updateCounts(sectionOf(out, PYR, SHOWN)), [1], out);
  });

  it("first seen and last update are the earliest and latest received_at, in UTC", () => {
    const s = sectionOf(withChecks(), ALPS, SHOWN);
    assert.match(s, utcRe("2026-12-01T05:00Z"), s);
    assert.match(s, utcRe("2026-12-02T05:00Z"), s);
    // the child runs with TZ=Asia/Tokyo: a local-time rendering would show 14:00
    assert.doesNotMatch(s, /2026-12-01[T ]14:00/, s);
  });

  it("window (UTC) is the current pick's storm_window_utc", () => {
    const s = sectionOf(withChecks(), ALPS, SHOWN);
    assert.match(s, utcRe("2026-12-04T12:00Z"), s);
    assert.match(s, utcRe("2026-12-06T12:00Z"), s);
    const p = sectionOf(withChecks(), PYR, SHOWN);
    assert.match(p, utcRe("2026-12-06T06:00Z"), p);
    assert.match(p, utcRe("2026-12-08T06:00Z"), p);
  });

  it("ranks 1–3 each show resort, models_cm, fair_line_cm, chance_20cm and station_1", () => {
    const s = sectionOf(withChecks(), ALPS, SHOWN);
    const ranks = [
      { resort: "Cervinia", models: "ICON-EU=71, IFS=66", fair: "52", chance: "93", st: ST.rosa },
      { resort: "Zermatt", models: "ICON-CH=40, IFS=38", fair: "36", chance: "81", st: ST.gor },
      { resort: "La Thuile", models: "AROME=29, IFS=25", fair: "27", chance: "64", st: ST.thuile },
    ];
    for (const r of ranks) {
      has(s, r.resort);
      has(s, r.models);
      assert.match(s, word(r.fair), `fair_line ${r.fair}\n${s}`);
      assert.match(s, word(r.chance), `chance_20cm ${r.chance}\n${s}`);
      has(s, r.st.name);
      has(s, r.st.network);
      has(s, r.st.id);
      assert.match(s, word(r.st.distance_km), `distance_km ${r.st.distance_km}\n${s}`);
      assert.match(s, word(r.st.elevation_m), `elevation_m ${r.st.elevation_m}\n${s}`);
      has(s, r.st.updates);
    }
    // rank order inside the row
    assert.ok(
      s.indexOf("Cervinia") < s.indexOf("Zermatt") && s.indexOf("Zermatt") < s.indexOf("La Thuile"),
      s,
    );
  });

  it("changes since the first report: fair_line_cm 45 → 52 and window start 06:00 → 12:00", () => {
    const s = sectionOf(withChecks(), ALPS, SHOWN);
    assert.match(
      s,
      /(^|[^0-9])45(\s*cm)?\s*(→|->)\s*52([^0-9]|$)/m,
      `fair_line_cm first → now\n${s}`,
    );
    assert.match(
      s,
      /2026-12-04[T ]06:00\S*\s*(→|->)\s*2026-12-04[T ]12:00/,
      `window start first → now\n${s}`,
    );
  });

  it("a linked market is shown with its exact u64 id; unlinked storms show none", () => {
    const out = withChecks();
    has(sectionOf(out, ALPS, SHOWN), "18446744073709551615");
    for (const id of [HOKK, PYR, KEEP]) hasNot(sectionOf(out, id, SHOWN), "18446744073709551615");
  });

  it("open region labels and new storm codes: PYR-… (Pyrenees) and HOKK-… (Hokkaido)", () => {
    const out = withChecks();
    const p = sectionOf(out, PYR, SHOWN);
    has(p, "Pyrenees");
    has(p, "Baqueira");
    has(p, "Meteocat XEMA");
    assert.match(p, word("38"), p);
    const h = sectionOf(out, HOKK, SHOWN);
    has(h, "Hokkaido");
    has(h, "Niseko");
    has(h, "JMA AMeDAS");
    has(h, "14163");
    has(sectionOf(out, ALPS, SHOWN), "Alps");
  });

  it("accepts --days 10 (the default) without changing the rows", () => {
    const out = okBoard(mainRun(["--checks", CHECKS, "--days", "10"]));
    for (const id of SHOWN) has(out, id);
    hasNot(out, OLD);
  });

  it("is deterministic: two runs give the same bytes", () => {
    const a = okBoard(runBoard(["--db", main.snap, "--now", NOW_ISO, "--checks", CHECKS]));
    assert.equal(a, withChecks());
  });
});

// ---------------------------------------------------------------------------------------------

describe("storm-board: out-of-order runs", () => {
  it("a late-received older run does not replace the current pick, but is the last receipt", () => {
    const id = "ALPS-20261205-ooo";
    const f = new InboxFixture("sb-ooo");
    const start = T("2026-12-05T06:00Z");
    f.submit(
      T("2026-12-01T05:00Z"),
      pick({
        storm_id: id,
        rank: 1,
        region: "Alps",
        resort: "Cervinia",
        run: T("2026-12-01T04:00Z"),
        start,
        fair: "45 cm",
        models: "FIRST=1",
      }),
    );
    f.submit(
      T("2026-12-02T05:00Z"),
      pick({
        storm_id: id,
        rank: 1,
        region: "Alps",
        resort: "Cervinia",
        run: T("2026-12-02T04:00Z"),
        start,
        fair: "52 cm",
        models: "NEWEST=3",
      }),
    );
    // received last, but its run_time is older than the newest run
    f.submit(
      T("2026-12-02T09:00Z"),
      pick({
        storm_id: id,
        rank: 1,
        region: "Alps",
        resort: "Cervinia",
        run: T("2026-12-01T10:00Z"),
        start,
        fair: "41 cm",
        models: "STALE=2",
      }),
    );
    const out = okBoard(runBoard(["--db", f.snapshot(), "--now", NOW_ISO]));
    has(out, "NEWEST=3");
    hasNot(out, "STALE=2");
    hasNot(out, "FIRST=1");
    assert.match(out, /(^|[^0-9])45(\s*cm)?\s*(→|->)\s*52([^0-9]|$)/m, out);
    assert.match(out, utcRe("2026-12-02T09:00Z"), `last update = latest received_at\n${out}`);
    assert.match(out, utcRe("2026-12-01T05:00Z"), `first seen = earliest received_at\n${out}`);
  });
});

// ---------------------------------------------------------------------------------------------

describe("storm-board checks file (§20.13 Checks file)", () => {
  it("merges each resort's checks: station, rule, reader, odds, blockers, checked_at", () => {
    const s = sectionOf(withChecks(), ALPS, SHOWN);
    for (const t of [
      "CHK-ODDS-CERVINIA",
      "CHK-BLOCK-CERVINIA",
      "pass",
      "ready",
      "CHK-ODDS-ZERMATT",
      "CHK-BLOCK-ZERMATT",
      "waiver-needed",
      "building",
      "CHK-ODDS-LATHUILE",
      "CHK-BLOCK-LATHUILE",
      "no-data",
      "missing",
    ])
      has(s, t);
    assert.match(s, utcRe("2026-12-02T08:30Z"), s);
    assert.match(s, utcRe("2026-12-02T09:15Z"), s);
    // each resort's checks go with that resort, not another
    assert.ok(s.indexOf("CHK-ODDS-CERVINIA") < s.indexOf("CHK-ODDS-ZERMATT"), s);
    assert.ok(s.indexOf("CHK-ODDS-ZERMATT") < s.indexOf("CHK-ODDS-LATHUILE"), s);
  });

  it("checks of one storm never show under another", () => {
    const out = withChecks();
    for (const id of [HOKK, PYR, KEEP]) hasNot(sectionOf(out, id, SHOWN), "CHK-");
  });

  it("no checks entry: 'not checked yet'; first seen > 24 h ago without checks: OVERDUE", () => {
    const out = withChecks();
    const a = sectionOf(out, ALPS, SHOWN);
    assert.doesNotMatch(a, /not checked yet/i, a);
    assert.doesNotMatch(a, /OVERDUE/, a);
    const h = sectionOf(out, HOKK, SHOWN); // first seen 12 h ago
    assert.match(h, /not checked yet/i, h);
    assert.doesNotMatch(h, /OVERDUE/, h);
    const p = sectionOf(out, PYR, SHOWN); // first seen 26 h ago
    assert.match(p, /not checked yet/i, p);
    assert.match(p, /OVERDUE/, p);
  });

  it("without --checks every storm is 'not checked yet'; those first seen > 24 h ago are OVERDUE", () => {
    const out = noChecks();
    for (const id of SHOWN) assert.match(sectionOf(out, id, SHOWN), /not checked yet/i, id);
    assert.match(sectionOf(out, ALPS, SHOWN), /OVERDUE/); // first seen 31 h ago
    assert.match(sectionOf(out, PYR, SHOWN), /OVERDUE/);
    assert.doesNotMatch(sectionOf(out, HOKK, SHOWN), /OVERDUE/);
    hasNot(out, "CHK-");
  });

  it("OVERDUE boundary: exactly 24 h is not overdue, 24 h + 1 min is", () => {
    const at24 = "ALPS-20261205-b24";
    const over = "ALPS-20261206-b25";
    const f = new InboxFixture("sb-overdue");
    f.submit(
      NOW - 24 * HOUR,
      pick({
        storm_id: at24,
        rank: 1,
        region: "Alps",
        resort: "Cervinia",
        run: NOW - 25 * HOUR,
        start: T("2026-12-05T06:00Z"),
      }),
    );
    f.submit(
      NOW - 24 * HOUR - MINUTE,
      pick({
        storm_id: over,
        rank: 1,
        region: "Alps",
        resort: "Zermatt",
        run: NOW - 25 * HOUR,
        start: T("2026-12-06T06:00Z"),
      }),
    );
    const out = okBoard(runBoard(["--db", f.snapshot(), "--now", NOW_ISO]));
    const ids = [at24, over];
    const a = sectionOf(out, at24, ids);
    assert.match(a, /not checked yet/i, a);
    assert.doesNotMatch(a, /OVERDUE/, a);
    assert.match(sectionOf(out, over, ids), /OVERDUE/);
  });

  const bad: [string, RegExp][] = [
    ["checks-unknown-key.yaml", /notes/],
    ["checks-unknown-station-key.yaml", /url/],
    ["checks-bad-rule.yaml", /maybe|rule/],
    ["checks-bad-reader.yaml", /done|reader/],
  ];
  for (const [file, mention] of bad) {
    it(`malformed checks file is a load error: ${file}`, () => {
      assertLoadError(
        runBoard(["--db", main.snap, "--now", NOW_ISO, "--checks", join(SB_FIXTURES, file)]),
        mention,
      );
    });
  }

  it("a checks path that does not exist is a load error", () => {
    const missing = join(sbTmpDir("sb-nochecks"), "storm-checks.yaml");
    assertLoadError(
      runBoard(["--db", main.snap, "--now", NOW_ISO, "--checks", missing]),
      /storm-checks\.yaml|no such|not found|ENOENT/i,
    );
    assert.equal(existsSync(missing), false, "the tool must not create the checks file");
  });
});

// ---------------------------------------------------------------------------------------------

describe("storm-board safety: inbox text is untrusted (§20.13 Safety)", () => {
  const EVIL = "ALPS-20261205-evil";
  const Z500 = "Z".repeat(500);
  const hostile: Fields = {
    region: "Alps\u0000\u0007\u001b[2J|REGIONTAIL",
    resort: "AAA|BBB\n# FAKEHEAD\r\nCCC",
    models_cm: Z500,
    fair_line_cm: "45 cm [click me](javascript:alert(1))",
    chance_20cm: "![img](http://evil.example/x.png) 90%",
    station_1_name: "<script>alert(1)</script> <https://evil.example/auto>",
    station_1_network: "\u0085C1\u009bNET\u007fDEL",
    station_1_id: "ID https://evil.example/x?y=1&z=[a](b)",
    station_1_distance_km: "4.2 | DISTTAIL",
    station_1_elevation_m: "3480\n| injected | row |",
    station_1_updates:
      "hourly\tTAB\u000bVT\u000cFF see HTTPS://EVIL.EXAMPLE/UP and ftp://evil.example/f",
    settlement_source_url: "https://evil.example/settle",
    station_1_url: "https://evil.example/station",
    station_1_data_url: "https://evil.example/data.csv",
    resort_report_url: "https://evil.example/report",
    notes: "mailto:x@evil.example data:text/html,<b>x</b> https://evil.example/n",
  };
  let out: string;
  before(() => {
    const f = new InboxFixture("sb-evil");
    f.submit(
      NOW - 2 * HOUR,
      pick({
        storm_id: EVIL,
        rank: 1,
        region: "Alps",
        resort: "x",
        run: NOW - 3 * HOUR,
        start: T("2026-12-05T06:00Z"),
        extra: hostile,
      }),
      pick({
        storm_id: EVIL,
        rank: 2,
        region: "Alps",
        resort: "Plain Resort",
        run: NOW - 3 * HOUR,
        start: T("2026-12-05T06:00Z"),
        extra: { station_1_name: `S${"y".repeat(499)}` },
      }),
    );
    f.link(EVIL, hostile["resort"]!, 7n, NOW - HOUR);
    out = okBoard(runBoard(["--db", f.snapshot(), "--now", NOW_ISO]));
  });

  it("still renders the storm", () => {
    has(out, EVIL);
    has(out, "Plain Resort");
  });

  it("`|` from inbox text is replaced (no table cell injection)", () => {
    hasNot(out, "AAA|BBB");
    has(out, "AAA");
    has(out, "BBB");
    hasNot(out, "|REGIONTAIL");
    hasNot(out, "| DISTTAIL");
    assert.ok(
      !out.split("\n").some((l) => /^\s*\|\s*injected\s*\|/.test(l)),
      `injected table row\n${out}`,
    );
  });

  it("newlines in inbox text cannot start a heading or a new line", () => {
    assert.ok(
      !out.split("\n").some((l) => /^\s*#+\s*FAKEHEAD/.test(l)),
      `injected heading\n${out}`,
    );
    assert.ok(
      !out.split("\n").some((l) => /^\s*CCC/.test(l)),
      `CCC should stay on the resort's line\n${out}`,
    );
    hasNot(out, "\r");
  });

  it("no control characters (C0 except newline, DEL, C1) reach the output", () => {
    const bad: number[] = [];
    for (let i = 0; i < out.length; i++) {
      const u = out.charCodeAt(i);
      if ((u <= 0x1f && u !== 0x0a) || (u >= 0x7f && u <= 0x9f)) bad.push(u);
    }
    assert.deepEqual(
      bad.map((u) => u.toString(16)),
      [],
      "control characters in output",
    );
  });

  it("each inbox text is clipped to 120 characters", () => {
    const zRuns = out.match(/Z+/g) ?? [];
    assert.ok(zRuns.length > 0, `the clipped models_cm should still show\n${out}`);
    assert.ok(
      Math.max(...zRuns.map((r) => r.length)) <= 120,
      `a 500-character text printed longer than 120\n${out}`,
    );
    const yRuns = out.match(/y{20,}/g) ?? [];
    assert.ok(yRuns.length > 0, `the clipped station name should still show\n${out}`);
    assert.ok(
      Math.max(...yRuns.map((r) => r.length)) <= 119,
      `station_1_name longer than 120\n${out}`,
    );
  });

  it("markdown and HTML in inbox text never become links, images or tags", () => {
    hasNot(out, "](");
    hasNot(out, "<script");
    assert.doesNotMatch(out, /<(https?|ftp|mailto):/i);
    assert.doesNotMatch(out, /!\[img\]\(/);
  });

  it("no URL is printed, whatever the field or scheme", () => {
    assert.doesNotMatch(out, /:\/\//, `a URL scheme separator is printed\n${out}`);
    assert.doesNotMatch(out, /evil\.example/i, `a hostile host is printed\n${out}`);
    assert.doesNotMatch(out, /javascript:|data:text|mailto:/i, out);
  });

  it("the normal board prints no URL either (settlement, station, data, report, notes)", () => {
    const o = withChecks();
    assert.doesNotMatch(o, /:\/\//, o);
    for (const host of ["cervinia.it", "stations.example.org", "powscout.example.net"])
      hasNot(o, host);
  });
});

// ---------------------------------------------------------------------------------------------

describe("storm-board database (§20.13 Database)", () => {
  it("works on a DB that holds only blocks and market_links", () => {
    assert.deepEqual(tablesOf(main.snap), ["blocks", "market_links"]);
    has(withChecks(), ALPS);
  });

  it("a missing market_links table is a clear error", () => {
    const f = new InboxFixture("sb-no-links");
    f.submit(
      NOW - HOUR,
      pick({
        storm_id: HOKK,
        rank: 1,
        region: "Hokkaido",
        resort: "Niseko",
        run: NOW - 2 * HOUR,
        start: T("2026-12-05T00:00Z"),
      }),
    );
    const db = f.snapshot(undefined, ["blocks"]);
    assert.deepEqual(tablesOf(db), ["blocks"]);
    assertLoadError(runBoard(["--db", db, "--now", NOW_ISO]), /market_links/);
  });

  it("a missing blocks table is a clear error", () => {
    const f = new InboxFixture("sb-no-blocks");
    f.link(HOKK, "Niseko", 5n, NOW);
    const db = f.snapshot(undefined, ["market_links"]);
    assert.deepEqual(tablesOf(db), ["market_links"]);
    assertLoadError(runBoard(["--db", db, "--now", NOW_ISO]), /blocks/);
  });

  it("a --db path that does not exist is an error and no file is created", () => {
    const dir = sbTmpDir("sb-nodb");
    const db = join(dir, "inbox.sqlite");
    assertLoadError(
      runBoard(["--db", db, "--now", NOW_ISO]),
      /inbox\.sqlite|no such|not found|ENOENT|unable to open|cannot open/i,
    );
    assert.deepEqual(listing(dir), [], "the tool must not create the DB or side files");
  });

  it("the default --db is $HOME/inbox-snapshot/inbox.sqlite", () => {
    const home = sbTmpDir("sb-home-default");
    const f = new InboxFixture("sb-default");
    f.submit(
      NOW - HOUR,
      pick({
        storm_id: HOKK,
        rank: 1,
        region: "Hokkaido",
        resort: "Niseko",
        run: NOW - 2 * HOUR,
        start: T("2026-12-05T00:00Z"),
      }),
    );
    const snap = f.snapshot(join(home, "inbox-snapshot", "inbox.sqlite"));
    const before = fileState(snap);
    const out = okBoard(runBoard(["--now", NOW_ISO], { home }));
    has(out, HOKK);
    has(out, "Niseko");
    assert.deepEqual(fileState(snap), before);
    assert.deepEqual(listing(join(home, "inbox-snapshot")), ["inbox.sqlite"]);
  });

  it("without --db and no snapshot under $HOME: an error naming the path; nothing is created", () => {
    const home = sbTmpDir("sb-home-empty");
    assertLoadError(runBoard(["--now", NOW_ISO], { home }), /inbox-snapshot/);
    assert.deepEqual(listing(home), [], "the tool must not create ~/inbox-snapshot");
  });
});

// ---------------------------------------------------------------------------------------------

describe("storm-board is read-only (§20.13 Command, Database)", () => {
  it("DB bytes and mtime unchanged; no -wal, -shm or -journal file; working dir untouched", () => {
    const f = new InboxFixture("sb-ro");
    f.submit(
      NOW - HOUR,
      pick({
        storm_id: HOKK,
        rank: 1,
        region: "Hokkaido",
        resort: "Niseko",
        run: NOW - 2 * HOUR,
        start: T("2026-12-05T00:00Z"),
      }),
    );
    f.link(HOKK, "Niseko", 9n, NOW);
    const db = f.snapshot();
    const dbDir = join(db, "..");
    const cwd = sbTmpDir("sb-cwd");
    const home = sbTmpDir("sb-ro-home");
    const before = fileState(db);
    const dirBefore = listing(dbDir);
    const out = okBoard(
      runBoard(["--db", db, "--now", NOW_ISO, "--checks", CHECKS], { cwd, home }),
    );
    has(out, HOKK);
    assert.deepEqual(fileState(db), before, "the DB file changed");
    assert.deepEqual(listing(dbDir), dirBefore, "files appeared next to the DB");
    for (const side of ["-wal", "-shm", "-journal"])
      assert.equal(existsSync(db + side), false, side);
    assert.deepEqual(listing(cwd), [], "the tool wrote into its working directory");
    assert.deepEqual(listing(home), [], "the tool wrote into HOME");
  });

  it("works when the DB file is 0444 and its directory 0555 (opened read-only)", () => {
    const f = new InboxFixture("sb-ro-perm");
    f.submit(
      NOW - HOUR,
      pick({
        storm_id: PYR,
        rank: 1,
        region: "Pyrenees",
        resort: "Baqueira",
        run: NOW - 2 * HOUR,
        start: T("2026-12-06T06:00Z"),
      }),
    );
    const db = f.snapshot();
    const before = fileState(db);
    const out = withReadOnly(db, () => okBoard(runBoard(["--db", db, "--now", NOW_ISO])));
    has(out, PYR);
    assert.deepEqual(fileState(db), before);
  });

  it("the checks file is not modified", () => {
    const before = fileState(CHECKS);
    withChecks();
    okBoard(runBoard(["--db", main.snap, "--now", NOW_ISO, "--checks", CHECKS]));
    assert.deepEqual(fileState(CHECKS), before);
  });
});

// ---------------------------------------------------------------------------------------------

describe("storm-board static checks", () => {
  const src = () => readFileSync(STORM_BOARD, "utf8");
  const code = () =>
    src()
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/(^|[^:])\/\/.*$/gm, "$1");

  it("imports no network module and calls no fetch", () => {
    const c = code();
    assert.doesNotMatch(
      c,
      /from\s+["'](node:)?(http|https|http2|net|tls|dgram|dns)(\/promises)?["']/,
    );
    assert.doesNotMatch(c, /require\(\s*["'](node:)?(http|https|http2|net|tls|dgram|dns)["']\s*\)/);
    assert.doesNotMatch(c, /["'](undici|axios|node-fetch|ws|got)["']/);
    assert.doesNotMatch(c, /\bfetch\s*\(/);
    assert.doesNotMatch(c, /\bWebSocket\b|\bXMLHttpRequest\b/);
    assert.doesNotMatch(
      c,
      /services\/|\.\/solana(\.ts)?["']|@solana/,
      "no chain or RPC code in a read-only report tool",
    );
  });

  it("opens SQLite read-only with query_only, never through the inbox store", () => {
    const c = code();
    assert.match(
      c,
      /readOnly\s*:\s*true|readonly\s*:\s*true/,
      "DatabaseSync(path, { readOnly: true })",
    );
    assert.match(c, /query_only\s*=\s*(ON|1|true)/i, "PRAGMA query_only = ON");
    assert.doesNotMatch(c, /\bopenInboxStore\b/, "the store's open creates its schema");
    // a type-only import of the store's interfaces is fine; a value import is not
    for (const m of c.matchAll(
      /^\s*import\s+(type\s+)?[^;]*?from\s+["'][^"']*inbox\/store(\.ts)?["']/gm,
    )) {
      assert.ok(m[1] !== undefined, `value import from the inbox store: ${m[0]}`);
    }
  });

  it("runs only SELECTs, and only on blocks and market_links", () => {
    const c = code();
    assert.doesNotMatch(
      c,
      /\b(INSERT|REPLACE)\s+INTO\b|\bUPDATE\s+\w+\s+SET\b|\bDELETE\s+FROM\b|\b(CREATE|DROP|ALTER)\s+(TABLE|INDEX|VIEW|TRIGGER)\b|["'`]\s*VACUUM\b|\bATTACH\b/i,
    );
    assert.doesNotMatch(
      c,
      /PRAGMA[^;"'`]*\b(journal_mode|wal_checkpoint|locking_mode)\b|\bwal_checkpoint\b/i,
      "no journal changes on a read-only file",
    );
    const tables = [...c.matchAll(/\b(?:FROM|JOIN)\s+["`]?([A-Za-z_][\w.]*)/g)].map((m) => m[1]!);
    const sqlTables = tables.filter((t) => !/^(node|yaml|\.)/.test(t));
    for (const t of sqlTables) {
      assert.ok(
        ["blocks", "market_links", "sqlite_master", "sqlite_schema", "pragma_table_info"].includes(
          t,
        ),
        `query on ${t}`,
      );
    }
    assert.doesNotMatch(
      c,
      /\b(submissions|heartbeats|nonces_used)\b/,
      "tables that never leave the service",
    );
  });

  it("writes nothing: no fs write calls", () => {
    assert.doesNotMatch(
      code(),
      /\b(writeFileSync|writeFile|appendFileSync|appendFile|createWriteStream|mkdirSync|mkdir|renameSync|copyFileSync|unlinkSync|rmSync)\s*\(/,
    );
  });
});

describe("storm-board no network at runtime", () => {
  it("the test's network guard really stops a fetch (sanity)", () => {
    const r = spawnSync(
      process.execPath,
      [`--import=${pathToFileURL(NO_NETWORK).href}`, "-e", "fetch('https://example.org/')"],
      {
        encoding: "utf8",
        timeout: 30_000,
        env: { PATH: process.env["PATH"] ?? "" },
      },
    );
    assert.equal(r.status, 97, show(r));
    assert.match(r.stderr, /NETWORK-ATTEMPT fetch/);
  });

  it("every board run above ran under the guard (no NETWORK-ATTEMPT)", () => {
    for (const r of runs.values()) assert.ok(!r.stderr.includes("NETWORK-ATTEMPT"), show(r));
    assert.ok(runs.size > 0);
  });
});

// ---------------------------------------------------------------------------------------------

describe("buildBoard (pure export, see header)", () => {
  interface BoardStore {
    listBlocks: InboxStore["listBlocks"];
    currentPick: InboxStore["currentPick"];
    marketFor: InboxStore["marketFor"];
  }
  type BuildBoard = (i: {
    store: BoardStore;
    checks?: unknown;
    now: number;
    days?: number;
  }) => string;
  let buildBoard: BuildBoard;
  let parseChecks: (text: string) => unknown;
  let store: InboxStore;
  before(async () => {
    const mod = (await import(pathToFileURL(STORM_BOARD).href)) as {
      buildBoard?: BuildBoard;
      parseChecks?: (text: string) => unknown;
    };
    assert.equal(
      typeof mod.buildBoard,
      "function",
      "src/admin/storm-board.ts should export buildBoard",
    );
    assert.equal(
      typeof mod.parseChecks,
      "function",
      "src/admin/storm-board.ts should export parseChecks",
    );
    buildBoard = mod.buildBoard!;
    parseChecks = mod.parseChecks!;
    store = openInboxStore(main.live);
  });
  after(() => {
    store.close();
  });

  it("orders by window start and drops old storms", () => {
    const out = buildBoard({ store, now: NOW, days: 10 });
    const at = SHOWN.map((id) => firstLine(out, id));
    assert.ok(
      at.every((i) => i >= 0),
      out,
    );
    assert.deepEqual(
      [...at].sort((a, b) => a - b),
      at,
      out,
    );
    hasNot(out, OLD);
    hasNot(out, EDGE);
  });

  it("uses `now` as given (same input, same output; a later now drops more)", () => {
    const a = buildBoard({ store, now: NOW, days: 10 });
    assert.equal(a, buildBoard({ store, now: NOW, days: 10 }));
    has(a, KEEP);
    const later = buildBoard({ store, now: NOW + 2 * MINUTE, days: 10 });
    hasNot(later, KEEP, "(ends 1 min after now − 2 days at NOW, so not after a later now) ");
  });

  it("merges parsed checks", () => {
    const checks = parseChecks(readFileSync(CHECKS, "utf8"));
    const out = buildBoard({ store, checks, now: NOW, days: 10 });
    has(sectionOf(out, ALPS, SHOWN), "CHK-ODDS-CERVINIA");
    assert.doesNotMatch(sectionOf(out, ALPS, SHOWN), /OVERDUE/);
  });

  it("parseChecks refuses each malformed fixture", () => {
    for (const f of [
      "checks-unknown-key.yaml",
      "checks-unknown-station-key.yaml",
      "checks-bad-rule.yaml",
      "checks-bad-reader.yaml",
    ]) {
      assert.throws(() => parseChecks(readFileSync(join(SB_FIXTURES, f), "utf8")), Error, f);
    }
  });

  it("the CLI prints what buildBoard returns for the same data", () => {
    const out = buildBoard({ store, now: NOW, days: 10 });
    assert.equal(noChecks().trimEnd(), out.trimEnd());
    const withC = buildBoard({
      store,
      checks: parseChecks(readFileSync(CHECKS, "utf8")),
      now: NOW,
      days: 10,
    });
    assert.equal(withChecks().trimEnd(), withC.trimEnd());
  });
});
