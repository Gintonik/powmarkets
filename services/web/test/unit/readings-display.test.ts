// D39 (docs/oracle.md §13.3a): the keyless display recorder writes the same §13.3 feed for hand-settled
// (manual) sources into its own directory. pow-web reads both directories, refuses a source listed in
// both, reads every entry defensively (lstat, regular files only, no symlinks, no FIFOs, size cap), and
// counts "reported" days (never "locked") for recorder files.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  createReadingsReader,
  neverReportedDay,
  parseFeedFile,
  snowSoFar,
} from "../../src/readings.ts";
import { createLogger } from "../../../common/src/log.ts";
import { captureLog } from "../../../common/test/helpers/misc.ts";
import { makeTmpDir } from "../../../common/test/helpers/tmp.ts";
import { pdas } from "../../../common/test/helpers/program.ts";

const M0 = pdas.market(0n)[0].toBase58();
const NOW = Date.UTC(2026, 11, 5, 18) / 1000; // 2026-12-05T18:00Z, inside the window
const iso = (s: number) => new Date(s * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
const WINDOW = [{ date: "2026-12-04" }, { date: "2026-12-05" }, { date: "2026-12-06" }];

interface Day {
  day: string;
  mm: number | null;
  agreeing_checkers: number;
  status: string;
}
interface Pins {
  market_id: string;
  days: Day[];
  total_mm_reported?: number;
  total_mm_agreed?: number;
  notes: string[];
}
interface Rec {
  latest: { day: string; checkers_agreeing: number; [k: string]: unknown };
  pins_by_market: Record<string, Pins>;
  [k: string]: unknown;
}
const pin0 = (f: Rec): Pins => f.pins_by_market[M0] as Pins;
const day0 = (f: Rec): Day => pin0(f).days[0] as Day;
/** Shaped like the live recorder file for source 100 (Alta) on pow-dev. */
function rec(mut: (f: Rec) => void = () => undefined): Rec {
  const f: Rec = {
    v: 1,
    display_only: true,
    source_id: 100,
    generated_at: iso(NOW - 60),
    latest: {
      day: "2026-12-05",
      mm: 150,
      value_text: "15 cm",
      period: "day",
      stamp_as_printed: null,
      stamp_utc: null,
      fetched_at: iso(NOW - 120),
      parse_ok: true,
      checkers_agreeing: 0,
    },
    last_error_kind: null,
    last_checked_at: iso(NOW - 120),
    typical_update_local: null,
    tz: "America/Denver",
    pins_by_market: {
      [M0]: {
        market_id: "0",
        days: [
          { day: "2026-12-04", mm: 80, agreeing_checkers: 0, status: "reported" },
          { day: "2026-12-05", mm: 150, agreeing_checkers: 0, status: "reported" },
          { day: "2026-12-06", mm: null, agreeing_checkers: 0, status: "pending" },
        ],
        total_mm_reported: 230,
        notes: ["display only; this market settles by hand"],
      },
    },
    powscout: null,
  };
  mut(f);
  return f;
}
const market = (phase = "open") => ({
  phase,
  source_id: 100,
  address: M0,
  market_id: "0",
  window_days: WINDOW,
});

describe("recorder feed files (schema)", () => {
  it("the live shape parses: period day, null stamps, 0 checkers, total_mm_reported", () => {
    const f = parseFeedFile(rec(), 100, "recorder");
    assert.ok(f);
    assert.equal(f.kind, "recorder");
    assert.equal(f.latest?.stamp_utc, null);
    assert.equal(f.latest.stamp_as_printed, null);
    assert.equal(f.pins_by_market.get(M0)?.total_mm, 230);
  });
  it("a recorder file is not a checkers file (0 agreeing checkers is refused there)", () => {
    assert.equal(parseFeedFile(rec(), 100, "checkers"), null);
  });
  it("a recorder day can never be locked, nor carry agreeing checkers", () => {
    const locked = parseFeedFile(
      rec((f) => (day0(f).status = "locked")),
      100,
      "recorder",
    );
    assert.equal(locked?.pins_by_market.size, 0);
    const agreeing = parseFeedFile(
      rec((f) => (day0(f).agreeing_checkers = 2)),
      100,
      "recorder",
    );
    assert.equal(agreeing?.pins_by_market.size, 0);
    assert.equal(
      parseFeedFile(
        rec((f) => (f.latest.checkers_agreeing = 1)),
        100,
        "recorder",
      ),
      null,
    );
  });
  it("total_mm_reported is required in a recorder file", () => {
    const f = parseFeedFile(
      rec((f) => {
        const p = pin0(f);
        p.total_mm_agreed = p.total_mm_reported;
        delete p.total_mm_reported;
      }),
      100,
      "recorder",
    );
    assert.equal(f?.pins_by_market.size, 0);
  });
  it("a checkers file never carries a 'reported' day", () => {
    const f = parseFeedFile(
      rec((f) => {
        f.latest.checkers_agreeing = 2;
        const p = pin0(f);
        p.total_mm_agreed = 0;
        delete p.total_mm_reported;
      }),
      100,
      "checkers",
    );
    assert.ok(f);
    assert.equal(f.pins_by_market.size, 0);
  });
});

describe("snowSoFar from a recorder file", () => {
  const parsed = () => parseFeedFile(rec(), 100, "recorder");
  it("reported days count toward the total; flagged as settled by hand; nothing 'not locked'", () => {
    const s = snowSoFar(market() as never, "Alta", parsed(), NOW);
    assert.equal(s.status, "reported");
    assert.equal(s.window_total_mm, 230);
    assert.equal(s.days_reported, 2);
    assert.equal(s.settles_by_hand, true);
    assert.equal(s.latest?.not_locked, false);
    assert.equal(s.latest.page_updated_at, null);
    assert.equal(s.latest.stamp_as_printed, null);
  });
  it("never 'live' when the page prints no time (fetched_at says nothing about the value's age)", () => {
    assert.equal(snowSoFar(market() as never, "Alta", parsed(), NOW).is_live, false);
    const stamped = parseFeedFile(
      rec((f) => (f.latest.stamp_utc = iso(NOW - 3_600))),
      100,
      "recorder",
    );
    assert.equal(snowSoFar(market() as never, "Alta", stamped, NOW).is_live, true);
  });
  it("the fixed 'settles by hand' note is required in a recorder entry", () => {
    const f = parseFeedFile(
      rec((f) => (pin0(f).notes = [])),
      100,
      "recorder",
    );
    assert.equal(f?.pins_by_market.size, 0);
  });
  // docs/oracle.md §20.14.11 R8 (2026-12-03): the recorder also covers automatic DEPTH_GAIN markets, with the fixed
  // note "display only; this market settles automatically"; pow-web accepts it and does NOT flag "settled by hand".
  it("R8: the 'settles automatically' note is accepted; settles_by_hand is false; the reported days still count", () => {
    const f = parseFeedFile(
      rec((f) => (pin0(f).notes = ["display only; this market settles automatically"])),
      100,
      "recorder",
    );
    assert.ok(f);
    assert.equal(f.pins_by_market.size, 1);
    const s = snowSoFar(market() as never, "Alta", f, NOW);
    assert.equal(s.status, "reported");
    assert.equal(s.window_total_mm, 230);
    assert.equal(s.days_reported, 2);
    assert.equal(s.settles_by_hand, false);
  });
  it("R8: a near-miss note ('settles automaticaly', 'settles automatically.' or another casing) is refused like no note", () => {
    for (const n of [
      "display only; this market settles automaticaly",
      "display only; this market settles automatically.",
      "Display only; this market settles automatically",
    ]) {
      const f = parseFeedFile(
        rec((f) => (pin0(f).notes = [n])),
        100,
        "recorder",
      );
      assert.equal(f?.pins_by_market.size, 0, n);
    }
  });
  it("pins under another market's address are ignored", () => {
    const f = parseFeedFile(
      rec((f) => {
        f.pins_by_market = { [pdas.market(1n)[0].toBase58()]: pin0(f) };
        f.latest.day = "2026-12-01";
      }),
      100,
      "recorder",
    );
    const s = snowSoFar(market() as never, "Alta", f, NOW);
    assert.equal(s.days_reported, 0);
    assert.equal(s.status, "waiting_first_report");
  });
  it("called off: the first window day without a reported value", () => {
    const f = parseFeedFile(rec(), 100, "recorder");
    assert.equal(neverReportedDay(market("called_off"), f), "2026-12-06");
  });
  it("checkers files are unchanged: settles_by_hand is false", () => {
    const s = snowSoFar(market() as never, "Alta", null, NOW);
    assert.equal(s.settles_by_hand, false);
  });
});

describe("snow-so-far bar data (2026-12-02): per-day numbers and the depth on the ground", () => {
  it("days: the counted window days with their numbers, in window order; pending and outside days left out", () => {
    const f = parseFeedFile(
      rec((f) => {
        pin0(f).days = [
          { day: "2026-12-05", mm: 150, agreeing_checkers: 0, status: "reported" },
          { day: "2026-12-04", mm: 80, agreeing_checkers: 0, status: "reported" },
          { day: "2026-12-06", mm: null, agreeing_checkers: 0, status: "pending" },
          { day: "2026-12-01", mm: 40, agreeing_checkers: 0, status: "reported" },
        ];
      }),
      100,
      "recorder",
    );
    assert.deepEqual(snowSoFar(market() as never, "Alta", f, NOW).days, [
      { day: "2026-12-04", mm: 80 },
      { day: "2026-12-05", mm: 150 },
    ]);
    assert.deepEqual(snowSoFar(market() as never, "Alta", null, NOW).days, []);
  });
  it("depth_now_mm: the depth feed's latest reading while it is fresh (36 h); null otherwise", () => {
    const depth = (d: unknown) =>
      parseFeedFile(
        rec((f) => {
          f.metric = "DEPTH_GAIN";
          f.depth_now = d;
        }),
        100,
        "recorder",
      );
    assert.equal(
      snowSoFar(market() as never, "Alta", depth({ mm: 710, at: iso(NOW - 3_600) }), NOW)
        .depth_now_mm,
      710,
    );
    assert.equal(
      snowSoFar(market() as never, "Alta", depth({ mm: 710, at: iso(NOW - 3_600) }), NOW)
        .depth_now_at,
      NOW - 3_600,
    );
    assert.equal(
      snowSoFar(market() as never, "Alta", depth({ mm: 710, at: iso(NOW - 37 * 3_600) }), NOW)
        .depth_now_at,
      null,
    );
    assert.equal(
      snowSoFar(market() as never, "Alta", depth({ mm: 710, at: iso(NOW - 37 * 3_600) }), NOW)
        .depth_now_mm,
      null,
    );
    assert.equal(snowSoFar(market() as never, "Alta", depth(null), NOW).depth_now_mm, null);
    assert.equal(
      snowSoFar(market() as never, "Alta", parseFeedFile(rec(), 100, "recorder"), NOW).depth_now_mm,
      null,
    );
  });
  it("a malformed depth_now never drops the file: the depth is just unknown", () => {
    for (const bad of [
      { mm: -1, at: iso(NOW) },
      { mm: 1.5, at: iso(NOW) },
      { mm: 710, at: "yesterday" },
      { mm: 50_001, at: iso(NOW) },
      "710",
    ]) {
      const f = parseFeedFile(
        rec((f) => (f.depth_now = bad)),
        100,
        "recorder",
      );
      assert.ok(f, JSON.stringify(bad));
      assert.equal(snowSoFar(market() as never, "Alta", f, NOW).depth_now_mm, null);
      assert.equal(snowSoFar(market() as never, "Alta", f, NOW).window_total_mm, 230);
    }
  });
});

describe("createReadingsReader over two directories", () => {
  function setup() {
    const root = makeTmpDir("web-feed2");
    const checkers = join(root, "checkers");
    const recorder = join(root, "recorder");
    mkdirSync(checkers);
    mkdirSync(recorder);
    const log = captureLog();
    const r = createReadingsReader(
      [
        { dir: checkers, kind: "checkers" },
        { dir: recorder, kind: "recorder" },
      ],
      { now: () => NOW * 1000, logger: createLogger({ write: log.write }) },
    );
    return { root, checkers, recorder, log, r };
  }
  const warned = (log: ReturnType<typeof captureLog>, msg: string) =>
    log.records().some((l) => l.level === "warn" && JSON.stringify(l).includes(msg));

  it("reads the recorder's files as recorder data; index.json and other names are ignored", () => {
    const s = setup();
    writeFileSync(join(s.recorder, "100.json"), JSON.stringify(rec()));
    writeFileSync(join(s.recorder, "index.json"), "{ not even json");
    writeFileSync(join(s.recorder, "100.json.tmp"), "junk");
    s.r.refresh();
    assert.equal(s.r.current(100)?.kind, "recorder");
    assert.equal(s.log.records().filter((l) => l.level === "warn").length, 0);
  });
  it("a source listed in both directories is shown as having no feed, with one warn", () => {
    const s = setup();
    writeFileSync(join(s.recorder, "100.json"), JSON.stringify(rec()));
    writeFileSync(
      join(s.checkers, "100.json"),
      JSON.stringify(rec((f) => (f.latest.checkers_agreeing = 2))),
    );
    s.r.refresh();
    s.r.refresh();
    assert.equal(s.r.current(100), null);
    assert.equal(
      s.log.records().filter((l) => JSON.stringify(l).includes("feed_source_in_both_dirs")).length,
      1,
    );
  });
  it("a source ruled ambiguous does not come back from a cached copy", () => {
    const s = setup();
    writeFileSync(join(s.recorder, "100.json"), JSON.stringify(rec()));
    s.r.refresh();
    writeFileSync(
      join(s.checkers, "100.json"),
      JSON.stringify(rec((f) => (f.latest.checkers_agreeing = 2))),
    );
    s.r.refresh();
    rmSync(join(s.recorder, "100.json"));
    rmSync(join(s.checkers, "100.json"));
    s.r.refresh();
    assert.equal(s.r.current(100), null);
  });
  it("a symlink warns once, not on every poll", () => {
    const s = setup();
    symlinkSync(join(s.root, "nowhere.json"), join(s.recorder, "100.json"));
    for (let i = 0; i < 5; i++) s.r.refresh();
    assert.equal(
      s.log.records().filter((l) => JSON.stringify(l).includes("not_regular")).length,
      1,
    );
  });
  it("a symlink is never followed", () => {
    const s = setup();
    const outside = join(s.root, "outside.json");
    writeFileSync(outside, JSON.stringify(rec()));
    symlinkSync(outside, join(s.recorder, "100.json"));
    s.r.refresh();
    assert.equal(s.r.current(100), null);
    assert.ok(warned(s.log, "not_regular"));
  });
  it("a directory or a FIFO named <id>.json is skipped without blocking", () => {
    const s = setup();
    mkdirSync(join(s.recorder, "100.json"));
    execFileSync("mkfifo", [join(s.recorder, "101.json")]);
    s.r.refresh();
    assert.equal(s.r.current(100), null);
    assert.equal(s.r.current(101), null);
  });
  it("a recorder file over 256 KiB is refused", () => {
    const s = setup();
    const body = JSON.stringify(rec());
    writeFileSync(join(s.recorder, "100.json"), body + " ".repeat(256 * 1024 + 1 - body.length));
    s.r.refresh();
    assert.equal(s.r.current(100), null);
    assert.ok(warned(s.log, "too_large"));
  });
  it("one missing directory does not hide the other", () => {
    const s = setup();
    const r = createReadingsReader(
      [
        { dir: join(s.root, "nope"), kind: "checkers" },
        { dir: s.recorder, kind: "recorder" },
      ],
      { now: () => NOW * 1000 },
    );
    writeFileSync(join(s.recorder, "100.json"), JSON.stringify(rec()));
    assert.doesNotThrow(() => {
      r.refresh();
    });
    assert.equal(r.current(100)?.kind, "recorder");
  });
});
