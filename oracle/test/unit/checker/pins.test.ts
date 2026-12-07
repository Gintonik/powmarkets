// Milestone C, pins.ts: "first complete report counts", judged on our own archive (docs/oracle.md §4.1). The
// first snapshot showing a final dated value at or after day_end + publish_lag (series) or inside the stamp
// window (rolling) pins the day; pins never change (O2); later different values are revisions with one
// source_revision alert per value; missing, undated, intraday and not_final never pin (O3); a pin is written only
// for an archived body (O11); after_gap (§3.5); the D20 date-only rules: learned window and the stale guard
// (§3.4 item 3a); Alta's 09:00 rule (§16); O23 (manual entries). Snapshots are the real recordings replayed.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { parserFor, type ParseResult, type RawResponse } from "../../../src/adapter.ts";
import { bodyPath, type Archive } from "../../../src/archive.ts";
import { openPinStore, type IngestResult, type PinStore } from "../../../src/pins.ts";
import type { UpdateWindow } from "../../../src/schedule.ts";
import type { SourceEntry } from "../../../src/sources.ts";
import {
  HOUR,
  MINUTE,
  WHISTLER_REC,
  again,
  alta,
  altaSnapshot,
  dateOnlyResort,
  dateOnlySnapshot,
  freshArchive,
  snap,
  snowbird,
  snowbirdSnapshot,
  utc,
  whistler,
  whistlerSnapshot,
  zer,
  zerSnapshot,
} from "../../helpers/checker.ts";
import { installOfflineFetch, sha256hex } from "../../helpers/readers.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

const END = (d: number): number => utc(2026, 11, d + 1, 6); // ZER day_end of 2026-11-<d>
const LAG = 150 * MINUTE;

interface Rig {
  stateDir: string;
  archive: Archive;
  store: PinStore;
  clock: { now: number };
  /** Archive + parse + ingest; the wall clock is the fetch time unless `at` is given. */
  take(
    src: SourceEntry,
    raw: RawResponse,
    ctx?: { clockOk?: boolean; learned?: UpdateWindow | null; at?: number },
  ): IngestResult & { id: number };
  /** Archive a response with a hand-made stored parse result, then ingest. */
  stored(
    src: SourceEntry,
    raw: RawResponse,
    result: ParseResult,
    learned?: UpdateWindow,
  ): IngestResult;
  reopen(): void;
}
function rig(index = 0): Rig {
  const { stateDir, archive } = freshArchive();
  const clock = { now: 0 };
  const r: Rig = {
    stateDir,
    archive,
    store: openPinStore(stateDir, { signerIndex: index, now: () => clock.now }),
    clock,
    take(src, raw, ctx = {}) {
      clock.now = ctx.at ?? raw.fetched_at_ms;
      const { id } = snap(archive, src, raw);
      const res = r.store.ingest(src, archive, id, {
        clockOk: ctx.clockOk ?? true,
        learned: ctx.learned ?? null,
      });
      return { ...res, id };
    },
    stored(src, raw, result, learned) {
      clock.now = raw.fetched_at_ms;
      const id = archive.recordFetch({ source_id: src.id, response: raw });
      archive.setParse(id, result, result.ok && result.stamp ? result.stamp : null);
      return r.store.ingest(src, archive, id, { clockOk: true, learned: learned ?? null });
    },
    reopen() {
      r.store.close();
      r.store = openPinStore(stateDir, { signerIndex: index, now: () => clock.now });
    },
  };
  return r;
}
const days = (res: IngestResult): string[] => res.pinned.map((p) => p.day);

describe("pins: series feeds (MeteoSwiss ZER, real file)", () => {
  it("the first snapshot showing a dated value pins it, with every pin field", () => {
    const r = rig();
    const raw = zerSnapshot("19.11.2026", END(19) + LAG);
    const res = r.take(zer(), raw, { at: END(19) + LAG + 5000 });
    assert.equal(res.skipped, null);
    const p = r.store.get(200, "2026-11-19");
    assert.deepEqual(p, {
      source_id: 200,
      day: "2026-11-19",
      mm: 100,
      fetch_id: res.id,
      body_sha256: raw.body_sha256,
      parser_id: parserFor(zer())!.id,
      pinned_at_ms: END(19) + LAG + 5000,
      after_gap: false,
      slot_ms: END(19) + LAG,
      confirmed_slot_ms: END(19) + LAG, // §19.1b: a series feed pins on first sight
      bodies: [raw.body_sha256],
    });
    assert.ok(days(res).includes("2026-11-19"));
    assert.equal(r.store.get(200, "2026-11-18")?.mm, 20);
    assert.equal(r.store.get(200, "2026-01-01")?.mm, 0, "older rows of the file pin too");
    const list = r.store.list(200);
    assert.deepEqual(
      list.map((x) => x.day),
      [...list.map((x) => x.day)].sort(),
    );
  });

  it("publish_lag: 1 ms before day_end + lag → held (lag); exactly at it → pinned", () => {
    const r = rig();
    const early = r.take(zer(), zerSnapshot("19.11.2026", END(19) + LAG - 1));
    assert.equal(r.store.get(200, "2026-11-19"), undefined);
    assert.deepEqual(early.held, [{ day: "2026-11-19", reason: "lag" }]);
    assert.equal(r.store.get(200, "2026-11-18")?.mm, 20);
    const onTime = r.take(zer(), zerSnapshot("19.11.2026", END(19) + LAG));
    assert.deepEqual(days(onTime), ["2026-11-19"]);
    assert.deepEqual(onTime.held, []);
  });

  it("a blank cell is missing: not pinned, not held, never 0 (O3)", () => {
    const r = rig();
    const res = r.take(zer(), zerSnapshot("19.11.2026", END(19) + LAG, { "18.11.2026": "" }));
    assert.equal(r.store.get(200, "2026-11-18"), undefined);
    assert.ok(!res.held.some((h) => h.day === "2026-11-18"));
    const later = r.take(zer(), zerSnapshot("20.11.2026", END(20) + LAG));
    assert.ok(days(later).includes("2026-11-18"), "the first snapshot showing the value pins it");
  });

  it("a later different value is a revision: pin unchanged, one alert per value (O2)", () => {
    const r = rig(1);
    r.take(zer(), zerSnapshot("19.11.2026", END(19) + LAG));
    const e1 = r.take(zer(), zerSnapshot("20.11.2026", END(20) + LAG, { "19.11.2026": "12" }));
    assert.equal(r.store.get(200, "2026-11-19")?.mm, 100);
    assert.deepEqual(e1.revisions, [
      { source_id: 200, day: "2026-11-19", mm: 120, stamp: null, fetch_id: e1.id },
    ]);
    assert.deepEqual(e1.alerts, [
      {
        kind: "source_revision",
        subject: "source_revision:1:200:2026-11-19:120",
        source_id: 200,
        day: "2026-11-19",
        mm: 120,
      },
    ]);
    const e2 = r.take(
      zer(),
      zerSnapshot("20.11.2026", END(20) + LAG + HOUR, { "19.11.2026": "12" }),
    );
    assert.deepEqual(e2.revisions, []);
    assert.deepEqual(e2.alerts, []);
    const e3 = r.take(zer(), zerSnapshot("21.11.2026", END(21) + LAG, { "19.11.2026": "11" }));
    assert.deepEqual(
      e3.revisions.map((x) => x.mm),
      [110],
    );
    const e4 = r.take(zer(), zerSnapshot("21.11.2026", END(21) + LAG + HOUR));
    assert.deepEqual(e4.revisions, [], "back to the pinned value is not a revision");
    assert.deepEqual(
      r.store.revisions(200).map((x) => [x.day, x.mm]),
      [
        ["2026-11-19", 120],
        ["2026-11-19", 110],
      ],
    );
    assert.deepEqual(
      r.store.alerts().map((a) => a.subject),
      ["source_revision:1:200:2026-11-19:120", "source_revision:1:200:2026-11-19:110"],
    );
    assert.equal(r.store.get(200, "2026-11-19")?.mm, 100);
  });

  it("a restart never re-pins: same pins, the same fetch id is a duplicate, alerts not repeated", () => {
    const r = rig();
    const first = r.take(zer(), zerSnapshot("19.11.2026", END(19) + LAG));
    r.take(zer(), zerSnapshot("20.11.2026", END(20) + LAG, { "19.11.2026": "12" }));
    const before = r.store.list(200);
    const revs = r.store.revisions(200);
    const alerts = r.store.alerts();
    r.reopen();
    assert.deepEqual(r.store.list(200), before);
    assert.deepEqual(r.store.revisions(200), revs);
    assert.deepEqual(r.store.alerts(), alerts);
    r.clock.now = END(22);
    const dup = r.store.ingest(zer(), r.archive, first.id, { clockOk: true });
    assert.equal(dup.skipped, "duplicate");
    assert.deepEqual([dup.pinned, dup.revisions, dup.alerts, dup.held], [[], [], [], []]);
    const again = r.take(zer(), zerSnapshot("20.11.2026", END(22), { "19.11.2026": "12" }));
    assert.deepEqual(again.alerts, []);
    assert.deepEqual(r.store.list(200), before);
  });

  it("the pin store file is 0600", () => {
    const r = rig();
    r.take(zer(), zerSnapshot("19.11.2026", END(19) + LAG));
    assert.equal(statSync(join(r.stateDir, "pins.sqlite")).mode & 0o777, 0o600);
  });

  it("after_gap: a pin after a gap is marked; a pin before it is not", () => {
    const r = rig();
    r.take(zer(), zerSnapshot("17.11.2026", END(17) + LAG));
    r.archive.markGap({
      source_id: 200,
      from_ms: END(17) + LAG + 1,
      to_ms: END(19),
      reason: "fetch_failed",
    });
    r.take(zer(), zerSnapshot("19.11.2026", END(19) + LAG));
    assert.equal(r.store.get(200, "2026-11-17")?.after_gap, false);
    assert.equal(r.store.get(200, "2026-11-18")?.after_gap, true);
    assert.equal(r.store.get(200, "2026-11-19")?.after_gap, true);
    r.take(zer(), zerSnapshot("20.11.2026", END(20) + LAG));
    assert.equal(r.store.get(200, "2026-11-20")?.after_gap, false);
  });
});

describe("pins: skipped and refused ingests", () => {
  it("clock check failing → clock_skew, nothing pinned, and the fetch never pins later (§4.8)", () => {
    const r = rig();
    const res = r.take(zer(), zerSnapshot("19.11.2026", END(19) + LAG), { clockOk: false });
    assert.equal(res.skipped, "clock_skew");
    assert.deepEqual(r.store.list(200), []);
    const re = r.store.ingest(zer(), r.archive, res.id, { clockOk: true });
    assert.equal(re.skipped, "duplicate");
    assert.deepEqual(r.store.list(200), []);
  });

  it("a failed parse (HTTP 503, renamed header) pins nothing and records no revision (O4)", () => {
    const r = rig();
    r.take(zer(), zerSnapshot("19.11.2026", END(19) + LAG));
    const down = r.take(zer(), { ...zerSnapshot("20.11.2026", END(20) + LAG), status: 503 });
    assert.equal(down.skipped, "parse_failed");
    const raw = zerSnapshot("20.11.2026", END(20) + LAG, { "19.11.2026": "12" });
    const text = Buffer.from(raw.body).toString("latin1").replace("hns000d0", "hns000d1");
    const body = new Uint8Array(Buffer.from(text, "latin1"));
    const drift = r.take(zer(), { ...raw, body, body_sha256: sha256hex(body) });
    assert.equal(drift.skipped, "parse_failed");
    assert.deepEqual(r.store.revisions(200), []);
    assert.equal(r.store.get(200, "2026-11-20"), undefined);
  });

  it("a manual entry is ignored (O23): skipped, nothing written", () => {
    const r = rig();
    const raw = zerSnapshot("19.11.2026", END(19) + LAG);
    const id = r.archive.recordFetch({ source_id: 200, response: raw });
    r.archive.setParse(id, parserFor(zer())!.parse(zer(), [raw]));
    const manual = { ...zer(), settlement: "manual" as const };
    delete (manual as Partial<SourceEntry>).parser;
    r.clock.now = END(19) + LAG;
    const res = r.store.ingest(manual, r.archive, id, { clockOk: true });
    assert.equal(res.skipped, "manual");
    assert.deepEqual(r.store.list(200), []);
    assert.equal(r.store.ingest(zer(), r.archive, id, { clockOk: true }).skipped, null);
  });

  it("throws on an unknown id, another source's row, an unparsed row", () => {
    const r = rig();
    assert.throws(() => r.store.ingest(zer(), r.archive, 99, { clockOk: true }));
    const raw = zerSnapshot("19.11.2026", END(19) + LAG);
    const id = r.archive.recordFetch({ source_id: 200, response: raw });
    assert.throws(() => r.store.ingest(zer(), r.archive, id, { clockOk: true }), "unparsed row");
    r.archive.setParse(id, parserFor(zer())!.parse(zer(), [raw]));
    assert.throws(() => r.store.ingest(zer({ id: 201 }), r.archive, id, { clockOk: true }));
    assert.deepEqual(r.store.list(200), []);
    assert.deepEqual(r.store.list(201), []);
  });

  it("O11: a body that is not in the archive is never pinned (throws, nothing written)", () => {
    const r = rig();
    const raw = zerSnapshot("19.11.2026", END(19) + LAG);
    const id = r.archive.recordFetch({ source_id: 200, response: raw });
    r.archive.setParse(id, parserFor(zer())!.parse(zer(), [raw]));
    unlinkSync(bodyPath(r.stateDir, raw.body_sha256));
    r.clock.now = END(19) + LAG;
    assert.throws(() => r.store.ingest(zer(), r.archive, id, { clockOk: true }));
    assert.deepEqual(r.store.list(200), []);
  });
});

describe("pins: stored results that never pin (O3)", () => {
  const D = "2026-11-19";
  const raw = (): RawResponse => zerSnapshot("19.11.2026", END(19) + LAG);
  it("not_final → held not_final; the first final value later pins", () => {
    const r = rig();
    const res = r.stored(zer(), raw(), { ok: true, days: [{ day: D, mm: 80, final: false }] });
    assert.deepEqual(res.held, [{ day: D, reason: "not_final" }]);
    assert.equal(r.store.get(200, D), undefined);
    const raw2 = zerSnapshot("19.11.2026", END(19) + LAG + HOUR);
    const res2 = r.stored(zer(), raw2, { ok: true, days: [{ day: D, mm: 90, final: true }] });
    assert.deepEqual(days(res2), [D]);
    assert.equal(r.store.get(200, D)?.mm, 90);
  });
  it("undated and intraday results carry no days and pin nothing", () => {
    const r = rig();
    const s = snowbird({ status: "enabled" });
    const raw1 = snowbirdSnapshot("2026-12-01 05:30:00", "1", utc(2026, 12, 1, 12, 45));
    const u = r.stored(s, raw1, { ok: true, days: [], undated: true, stamp: "12/01 5:30" });
    const i = r.stored(s, raw1, {
      ok: true,
      days: [],
      intraday: true,
      stamp: "2026-12-01 13:30:00",
    });
    for (const res of [u, i]) {
      assert.equal(res.skipped, null);
      assert.deepEqual([res.pinned, res.held, res.revisions], [[], [], []]);
    }
    assert.deepEqual(r.store.list(101), []);
  });
  it("a missing value for a pinned day is not a revision", () => {
    const r = rig();
    r.take(zer(), raw());
    const res = r.stored(zer(), zerSnapshot("19.11.2026", END(19) + LAG + HOUR), {
      ok: true,
      days: [{ day: D, missing: true, reason: "blank" }],
    });
    assert.deepEqual(res.revisions, []);
    assert.equal(r.store.get(200, D)?.mm, 100);
  });
  it("a not_final value for a pinned day is not a revision", () => {
    const r = rig();
    r.take(zer(), raw());
    const res = r.stored(zer(), zerSnapshot("19.11.2026", END(19) + LAG + HOUR), {
      ok: true,
      days: [{ day: D, mm: 5, final: false }],
    });
    assert.deepEqual(res.revisions, []);
  });
});

describe("pins: Alta's dated rows, pinned from 09:00 local the next day (§3.4, §16)", () => {
  // Day D (label start, 00:00 America/Denver) ends D+1 00:00 MST; publish_lag_min 540 → D+1 09:00 MST.
  it("29 Nov first seen at 08:59 local 30 Nov is not pinned; at 09:00 it is", () => {
    const r = rig();
    const a = alta({ status: "enabled" });
    const early = r.take(a, altaSnapshot(utc(2026, 11, 30, 15, 59)));
    assert.equal(r.store.get(100, "2026-11-29"), undefined);
    assert.deepEqual(early.held, [{ day: "2026-11-29", reason: "lag" }]);
    assert.equal(r.store.get(100, "2026-11-28")?.mm, 101, "28 Nov: 4 in → 101 mm, pinned");
    const edge = r.take(a, altaSnapshot(utc(2026, 11, 30, 15, 59, 59) + 999));
    assert.deepEqual(edge.held, [{ day: "2026-11-29", reason: "lag" }]);
    const nine = r.take(a, altaSnapshot(utc(2026, 11, 30, 16)));
    assert.deepEqual(days(nine), ["2026-11-29"]);
    assert.equal(r.store.get(100, "2026-11-29")?.mm, 0);
  });
});

describe("pins: rolling full-stamp reports (Snowbird, Whistler), with §4.8 confirmation", () => {
  it("a morning stamp pins once seen again ≥ 10 min later, with the first snapshot's slot (no lag rule)", () => {
    const r = rig();
    const s = snowbird({ status: "enabled" });
    const first = snowbirdSnapshot("2026-12-01 05:30:00", "3", utc(2026, 12, 1, 12, 31));
    const one = r.take(s, first);
    assert.deepEqual(one.pinned, []);
    assert.deepEqual(one.held, [{ day: "2026-12-01", reason: "unconfirmed" }]);
    const two = r.take(s, again(first));
    assert.deepEqual(days(two), ["2026-12-01"]);
    const p = r.store.get(101, "2026-12-01")!;
    assert.equal(p.mm, 76);
    assert.equal(p.fetch_id, one.id);
    assert.equal(p.slot_ms, utc(2026, 12, 1, 12, 31));
    assert.equal(p.pinned_at_ms, utc(2026, 12, 1, 12, 46));
  });

  it("5 min apart is not enough; a run spanning exactly 10 min confirms", () => {
    const r = rig();
    const s = snowbird({ status: "enabled" });
    const first = snowbirdSnapshot("2026-12-01 05:30:00", "3", utc(2026, 12, 1, 12, 31));
    r.take(s, first);
    assert.deepEqual(r.take(s, again(first, 5 * MINUTE)).pinned, []);
    assert.deepEqual(days(r.take(s, again(first, 10 * MINUTE))), ["2026-12-01"]);
    assert.equal(r.store.get(101, "2026-12-01")?.slot_ms, utc(2026, 12, 1, 12, 31));
  });

  it("the same stamp with another value later is a revision carrying that stamp", () => {
    const r = rig(2);
    const s = snowbird({ status: "enabled" });
    const first = snowbirdSnapshot("2026-12-01 05:30:00", "3", utc(2026, 12, 1, 12, 31));
    r.take(s, first);
    r.take(s, again(first));
    const res = r.take(s, snowbirdSnapshot("2026-12-01 05:30:00", "4", utc(2026, 12, 1, 13, 31)));
    assert.deepEqual(res.revisions, [
      {
        source_id: 101,
        day: "2026-12-01",
        mm: 101,
        stamp: "2026-12-01 05:30:00",
        fetch_id: res.id,
      },
    ]);
    assert.equal(res.alerts[0]?.subject, "source_revision:2:101:2026-12-01:101");
    assert.equal(r.store.get(101, "2026-12-01")?.mm, 76);
  });

  // tz 2026e: British Columbia keeps UTC-7 all year from 2026, so America/Vancouver is MST (ICU prints PDT) on
  // 30 Nov 2026 and the day ends 04:00 = 11:00Z. The recorded Vail pages print "PST": a schema error, fail-closed.
  it("Whistler: the real recording (PST stamp while Vancouver is UTC-7) is a schema error and never pins", () => {
    const r = rig();
    const res = r.take(whistler({ status: "enabled" }), WHISTLER_REC());
    assert.equal(res.skipped, "parse_failed");
    assert.deepEqual([res.pinned, res.held, res.revisions, res.alerts], [[], [], [], []]);
    assert.deepEqual(r.store.list(117), []);
  });

  it("Whistler: a PST-stamped morning page never pins, however often it is seen", () => {
    const r = rig();
    const w = whistler({ status: "enabled" });
    const am = whistlerSnapshot("November 30, 2026 at 3:54 AM PST", "1", utc(2026, 11, 30, 10, 55));
    for (const raw of [am, again(am), again(am, 30 * MINUTE)]) {
      const res = r.take(w, raw);
      assert.equal(res.skipped, "parse_failed");
      assert.deepEqual([res.pinned, res.held], [[], []]);
    }
    assert.deepEqual(r.store.list(117), []);
  });

  for (const zone of ["MST", "PDT"]) {
    it(`Whistler: 03:54 AM ${zone} stamp seen at 03:55 and 04:10 pins 30 Nov; the 2 PM rewrite changes nothing`, () => {
      const r = rig();
      const w = whistler({ status: "enabled" });
      const am = whistlerSnapshot(
        `November 30, 2026 at 3:54 AM ${zone}`,
        "1",
        utc(2026, 11, 30, 10, 55),
      );
      r.take(w, am);
      assert.deepEqual(days(r.take(w, again(am))), ["2026-11-30"]);
      const pm = r.take(
        w,
        whistlerSnapshot(`November 30, 2026 at 2:01 PM ${zone}`, "3", utc(2026, 11, 30, 21, 2)),
      );
      assert.deepEqual([pm.pinned, pm.revisions, pm.alerts], [[], [], []]);
      assert.equal(r.store.get(117, "2026-11-30")?.mm, 25);
    });
  }

  it("Whistler: a page whose morning report was never captured stays unpinned all day", () => {
    const r = rig();
    const w = whistler({ status: "enabled" });
    for (const h of [20, 21, 22]) {
      // 1:01, 2:01, 3:01 PM MST, each fetched 29 min later (13:30, 14:30, 15:30 MST).
      const stamp = `November 30, 2026 at ${h - 19}:01 PM MST`;
      const res = r.take(w, whistlerSnapshot(stamp, "1", utc(2026, 11, 30, h, 30)));
      assert.equal(res.skipped, null);
      assert.deepEqual([res.pinned, res.held], [[], []]);
    }
    assert.deepEqual(r.store.list(117), []);
  });
});

describe("pins: D20 date-only stamps (§3.4 item 3a), with §4.8 confirmation", () => {
  // America/Denver (MST = UTC−7 in December). Learned window median 06:30 local → [05:30, 07:30).
  const W: UpdateWindow = { median_min: 390, from_min: 330, to_min: 450 };
  const at = (day: number, hh: number, mm: number, ss = 0): number =>
    utc(2026, 12, day, hh + 7, mm, ss);
  const src = (): SourceEntry => dateOnlyResort();
  const T = (r: Rig, printed: string, cm: string, t: number): IngestResult & { id: number } =>
    r.take(src(), dateOnlySnapshot(printed, cm, t), { learned: W });

  it("without a learned window nothing pins (held no_window)", () => {
    const r = rig();
    const res = r.take(src(), dateOnlySnapshot("December 1, 2026", "5", at(1, 6, 0)));
    assert.deepEqual(res.held, [{ day: "2026-12-01", reason: "no_window" }]);
    assert.deepEqual(r.store.list(900), []);
  });

  it("date L before the window opens on L → held; the run starts at the opening", () => {
    const r = rig();
    const before = T(r, "December 1, 2026", "5", at(1, 5, 29, 59));
    assert.deepEqual(before.held, [{ day: "2026-12-01", reason: "before_window" }]);
    const open = T(r, "December 1, 2026", "5", at(1, 5, 30));
    assert.deepEqual(open.held, [{ day: "2026-12-01", reason: "unconfirmed" }]);
    assert.deepEqual(days(T(r, "December 1, 2026", "5", at(1, 5, 45))), ["2026-12-01"]);
    assert.equal(r.store.get(900, "2026-12-01")?.mm, 50);
    assert.equal(
      r.store.get(900, "2026-12-01")?.slot_ms,
      at(1, 5, 30),
      "not the before-window snapshot",
    );
  });

  it("snapshots the next morning (inside the window) still showing date L pin L", () => {
    const r = rig();
    T(r, "December 1, 2026", "5", at(2, 5, 30));
    assert.deepEqual(days(T(r, "December 1, 2026", "5", at(2, 5, 45))), ["2026-12-01"]);
  });

  it("stale guard: a non-zero value repeated under a new date is not pinned; one stale_value alert", () => {
    const r = rig();
    T(r, "December 1, 2026", "5", at(1, 5, 45));
    T(r, "December 1, 2026", "5", at(1, 6, 0));
    assert.equal(r.store.get(900, "2026-12-01")?.mm, 50);
    T(r, "December 1, 2026", "5", at(2, 5, 0));
    const s1 = T(r, "December 2, 2026", "5", at(2, 6, 0));
    assert.deepEqual(s1.held, [{ day: "2026-12-02", reason: "stale" }]);
    assert.deepEqual(s1.alerts, [
      {
        kind: "stale_value",
        subject: "stale_value:0:900:2026-12-02",
        source_id: 900,
        day: "2026-12-02",
      },
    ]);
    const s2 = T(r, "December 2, 2026", "5", at(2, 6, 15));
    assert.deepEqual(s2.held, [{ day: "2026-12-02", reason: "stale" }]);
    assert.deepEqual(s2.alerts, [], "one alert per source and day");
    assert.equal(r.store.get(900, "2026-12-02"), undefined);
    assert.deepEqual(T(r, "December 2, 2026", "8", at(2, 6, 30)).pinned, []);
    assert.deepEqual(days(T(r, "December 2, 2026", "8", at(2, 6, 45))), ["2026-12-02"]);
    assert.equal(r.store.get(900, "2026-12-02")?.mm, 80);
    assert.equal(r.store.get(900, "2026-12-02")?.slot_ms, at(2, 6, 30));
    assert.deepEqual(
      r.store.alerts().map((a) => a.subject),
      ["stale_value:0:900:2026-12-02"],
    );
  });

  it("the guard compares with the last value seen under an earlier date (pinned or not)", () => {
    const a = rig();
    T(a, "December 1, 2026", "5", at(1, 5, 45));
    T(a, "December 1, 2026", "5", at(1, 6, 0));
    T(a, "December 1, 2026", "7", at(1, 9, 0)); // revision
    assert.deepEqual(T(a, "December 2, 2026", "7", at(2, 6, 0)).held, [
      { day: "2026-12-02", reason: "stale" },
    ]);
    const b = rig();
    T(b, "December 1, 2026", "5", at(1, 5, 45));
    T(b, "December 1, 2026", "5", at(1, 6, 0));
    T(b, "December 1, 2026", "7", at(1, 9, 0));
    T(b, "December 2, 2026", "5", at(2, 6, 0));
    assert.deepEqual(days(T(b, "December 2, 2026", "5", at(2, 6, 15))), ["2026-12-02"]);
  });

  it("a repeated 0 pins normally", () => {
    const r = rig();
    T(r, "December 1, 2026", "0", at(1, 5, 45));
    T(r, "December 1, 2026", "0", at(1, 6, 0));
    T(r, "December 2, 2026", "0", at(2, 5, 45));
    assert.deepEqual(days(T(r, "December 2, 2026", "0", at(2, 6, 0))), ["2026-12-02"]);
    assert.equal(r.store.get(900, "2026-12-02")?.mm, 0);
    assert.deepEqual(r.store.alerts(), []);
  });

  it("a stale sighting before the window is only recorded (no stale alert for an unpinnable snapshot)", () => {
    const r = rig();
    T(r, "December 1, 2026", "5", at(1, 5, 45));
    T(r, "December 1, 2026", "5", at(1, 6, 0));
    const pre = T(r, "December 2, 2026", "5", at(2, 5, 0));
    assert.deepEqual(pre.held, [{ day: "2026-12-02", reason: "before_window" }]);
    assert.deepEqual(pre.alerts, []);
  });
});

describe("pins: series rows (raw_data_hash → series_text, O11)", () => {
  const row = {
    raw_data_hash: "ab".repeat(32),
    market: "M1",
    series_text: "POWOBS/1\n",
    fetch_ids: [3, 7],
  };
  it("putSeries is idempotent and survives a restart", () => {
    const r = rig();
    r.store.putSeries(row);
    r.store.putSeries(row);
    r.reopen();
    assert.deepEqual(r.store.getSeries(row.raw_data_hash), [row]);
    assert.deepEqual(r.store.getSeries("cd".repeat(32)), []);
  });
  it("the same hash and market with other text or ids throws", () => {
    const r = rig();
    r.store.putSeries(row);
    assert.throws(() => {
      r.store.putSeries({ ...row, series_text: "POWOBS/2\n" });
    });
    assert.throws(() => {
      r.store.putSeries({ ...row, fetch_ids: [3] });
    });
    assert.deepEqual(r.store.getSeries(row.raw_data_hash), [row]);
  });
});

describe("pins: §4.8 review regressions", () => {
  it("a fetch whose clock check failed at fetch time never pins, even when ingested with clockOk", () => {
    const r = rig();
    const raw = zerSnapshot("19.11.2026", END(19) + LAG);
    r.clock.now = raw.fetched_at_ms;
    const { id } = snap(r.archive, zer(), raw, { clock_ok: false });
    assert.equal(r.archive.getFetch(id)?.clock_ok, false);
    assert.equal(r.store.ingest(zer(), r.archive, id, { clockOk: true }).skipped, "clock_skew");
    assert.equal(r.store.ingest(zer(), r.archive, id, { clockOk: true }).skipped, "duplicate");
    assert.deepEqual(r.store.list(200), []);
  });

  it("the pin carries the fetch row's slot instant, not the fetch or ingest time", () => {
    const r = rig();
    const raw = zerSnapshot("19.11.2026", END(19) + LAG + 25_000); // fetched 25 s after the slot
    r.clock.now = raw.fetched_at_ms + 15_000;
    const { id } = snap(r.archive, zer(), raw, { slot_ms: END(19) + LAG });
    r.store.ingest(zer(), r.archive, id, { clockOk: true });
    const p = r.store.get(200, "2026-11-19")!;
    assert.equal(p.slot_ms, END(19) + LAG);
    assert.equal(p.pinned_at_ms, END(19) + LAG + 40_000);
  });

  it('a placeholder never pins: "0" then 25 under the same stamp pins 25 (first 25 snapshot)', () => {
    const r = rig();
    const s = snowbird({ status: "enabled" });
    const t = utc(2026, 12, 1, 12, 31);
    r.take(s, snowbirdSnapshot("2026-12-01 05:30:00", "0", t));
    r.take(s, snowbirdSnapshot("2026-12-01 05:30:00", "1", t + 15 * MINUTE));
    assert.equal(r.store.get(101, "2026-12-01"), undefined, "0 was never confirmed");
    const res = r.take(s, snowbirdSnapshot("2026-12-01 05:30:00", "1", t + 30 * MINUTE));
    assert.deepEqual(days(res), ["2026-12-01"]);
    assert.equal(r.store.get(101, "2026-12-01")?.mm, 25);
    assert.equal(r.store.get(101, "2026-12-01")?.slot_ms, t + 15 * MINUTE);
    assert.deepEqual(r.store.revisions(101), []);
  });

  it("an unconfirmed value interrupted by another value starts over", () => {
    const r = rig();
    const s = snowbird({ status: "enabled" });
    const t = utc(2026, 12, 1, 12, 31);
    r.take(s, snowbirdSnapshot("2026-12-01 05:30:00", "1", t));
    r.take(s, snowbirdSnapshot("2026-12-01 05:30:00", "2", t + 15 * MINUTE));
    const third = r.take(s, snowbirdSnapshot("2026-12-01 05:30:00", "1", t + 30 * MINUTE));
    assert.deepEqual(third.pinned, [], "1, 2, 1 is not two consecutive equal snapshots");
    assert.deepEqual(
      days(r.take(s, snowbirdSnapshot("2026-12-01 05:30:00", "1", t + 45 * MINUTE))),
      ["2026-12-01"],
    );
    assert.equal(r.store.get(101, "2026-12-01")?.slot_ms, t + 30 * MINUTE);
  });

  it("a series feed (station file) still pins on first sight", () => {
    const r = rig();
    assert.ok(days(r.take(zer(), zerSnapshot("19.11.2026", END(19) + LAG))).includes("2026-11-19"));
  });

  it("intraday or undated parses never pin, whatever days they carry", () => {
    const r = rig();
    const s = snowbird({ status: "enabled" });
    const v = { day: "2026-12-01", mm: 25, final: true, stamp: "2026-12-01 13:30:00" };
    for (const flag of [{ intraday: true as const }, { undated: true as const }]) {
      const raw = snowbirdSnapshot("2026-12-01 05:30:00", "1", utc(2026, 12, 1, 20, 31));
      r.stored(s, raw, { ok: true, days: [v], stamp: v.stamp, ...flag });
      r.stored(
        s,
        { ...raw, fetched_at_ms: raw.fetched_at_ms + HOUR },
        { ok: true, days: [v], stamp: v.stamp, ...flag },
      );
    }
    assert.deepEqual(r.store.list(101), []);
    const z = rig();
    const raw = zerSnapshot("19.11.2026", END(19) + LAG);
    const res = z.stored(zer(), raw, {
      ok: true,
      days: [{ day: "2026-11-19", mm: 100, final: true }],
      undated: true,
    });
    assert.deepEqual([res.pinned, res.revisions], [[], []]);
  });

  it("a multi-response pin references every contributing body (ctx.with)", () => {
    const r = rig();
    const a = zerSnapshot("18.11.2026", END(19) + LAG);
    const b = zerSnapshot("19.11.2026", END(19) + LAG);
    r.clock.now = END(19) + LAG;
    const idA = r.archive.recordFetch({
      source_id: 200,
      response: a,
      slot_ms: END(19) + LAG,
      clock_ok: true,
    });
    const idB = r.archive.recordFetch({
      source_id: 200,
      response: b,
      slot_ms: END(19) + LAG,
      clock_ok: true,
    });
    r.archive.setParse(idB, { ok: true, days: [{ day: "2026-11-19", mm: 100, final: true }] });
    r.store.ingest(zer(), r.archive, idB, { clockOk: true, with: [idA] });
    const p = r.store.get(200, "2026-11-19")!;
    assert.deepEqual(p.bodies, [a.body_sha256, b.body_sha256], "ascending fetch id order");
    assert.equal(p.body_sha256, a.body_sha256);
    const c = rig();
    const idC = c.archive.recordFetch({
      source_id: 200,
      response: b,
      slot_ms: END(19) + LAG,
      clock_ok: true,
    });
    c.archive.setParse(idC, { ok: true, days: [{ day: "2026-11-19", mm: 100, final: true }] });
    assert.throws(() => c.store.ingest(zer(), c.archive, idC, { clockOk: true, with: [99] }));
    assert.deepEqual(c.store.list(200), []);
  });

  it("date-only window across midnight (circular median 00:05): a page changing at 00:15 pins the same day", () => {
    // Learned from changes at 23:55, 00:05, 00:15 → median 00:05, window [23:05, 01:05): date L opens on L−1.
    const W: UpdateWindow = { median_min: 5, from_min: 1385, to_min: 65 };
    const r = rig();
    const src = dateOnlyResort();
    const at = (day: number, hh: number, mm: number): number => utc(2026, 12, day, hh + 7, mm);
    const one = r.take(src, dateOnlySnapshot("December 2, 2026", "5", at(2, 0, 15)), {
      learned: W,
    });
    assert.deepEqual(one.held, [{ day: "2026-12-02", reason: "unconfirmed" }], "not before_window");
    assert.deepEqual(
      days(r.take(src, dateOnlySnapshot("December 2, 2026", "5", at(2, 0, 30)), { learned: W })),
      ["2026-12-02"],
    );
    assert.equal(r.store.get(900, "2026-12-02")?.slot_ms, at(2, 0, 15));
  });

  it("seriesMarkets lists the markets of stored series rows", () => {
    const r = rig();
    for (const m of ["MktB", "MktA", "MktB"])
      r.store.putSeries({
        raw_data_hash: (m === "MktA" ? "aa" : "bb").repeat(32),
        market: m,
        series_text: "x\n",
        fetch_ids: [],
      });
    assert.deepEqual(r.store.seriesMarkets(), ["MktA", "MktB"]);
  });
});

describe("pins: §4.8 re-check, confirmation needs clean consecutive slots inside the learned window", () => {
  // Snowbird (America/Denver, MST = UTC−7). A page stamp inside the stamp window; the values change around 07:00.
  const S = (): SourceEntry => snowbird({ status: "enabled" });
  const at = (hh: number, mm: number): number => utc(2026, 12, 1, hh + 7, mm);
  const page = (inches: string, t: number): RawResponse =>
    snowbirdSnapshot("2026-12-01 05:30:00", inches, t);
  /** Learned window median 07:15 → [06:15, 08:15) local. */
  const W715: UpdateWindow = { median_min: 435, from_min: 375, to_min: 495 };

  it('"0" at 07:00, a failed fetch at 07:15, "0" at 07:30: no pin; then 25 twice in clean slots pins 25', () => {
    const r = rig();
    r.take(S(), page("0", at(7, 0)), { learned: W715 });
    const failed = r.take(S(), { ...page("0", at(7, 15)), status: 503 }, { learned: W715 });
    assert.equal(failed.skipped, "parse_failed");
    const third = r.take(S(), page("0", at(7, 30)), { learned: W715 });
    assert.deepEqual(third.pinned, [], "07:00 and 07:30 are not consecutive slots (07:15 failed)");
    assert.equal(r.store.get(101, "2026-12-01"), undefined);
    r.take(S(), page("1", at(7, 45)), { learned: W715 });
    assert.deepEqual(days(r.take(S(), page("1", at(8, 0)), { learned: W715 })), ["2026-12-01"]);
    assert.equal(r.store.get(101, "2026-12-01")?.mm, 25);
    assert.equal(r.store.get(101, "2026-12-01")?.slot_ms, at(7, 45));
  });

  it("a missing slot (an archive gap) between two equal snapshots breaks the run", () => {
    const r = rig();
    r.take(S(), page("1", at(7, 0)), { learned: W715 });
    r.archive.markGap({
      source_id: 101,
      from_ms: at(7, 5),
      to_ms: at(7, 25),
      reason: "fetch_failed",
    });
    assert.deepEqual(r.take(S(), page("1", at(7, 30)), { learned: W715 }).pinned, []);
    assert.deepEqual(days(r.take(S(), page("1", at(7, 45)), { learned: W715 })), ["2026-12-01"]);
    assert.equal(r.store.get(101, "2026-12-01")?.slot_ms, at(7, 30));
  });

  it("two hourly snapshots outside the learned window (06:00, 07:00) do not confirm", () => {
    const r = rig();
    const W: UpdateWindow = { median_min: 510, from_min: 450, to_min: 570 }; // [07:30, 09:30)
    const a = r.take(S(), page("1", at(6, 0)), { learned: W });
    const b = r.take(S(), page("1", at(7, 0)), { learned: W });
    assert.deepEqual([a.pinned, b.pinned], [[], []]);
    assert.deepEqual(b.held, [{ day: "2026-12-01", reason: "unconfirmed" }]);
    // One outside (07:15) and one inside (07:30) do not confirm either.
    r.take(S(), page("1", at(7, 15)), { learned: W });
    assert.deepEqual(r.take(S(), page("1", at(7, 30)), { learned: W }).pinned, []);
    // Consecutive in-window snapshots do.
    assert.deepEqual(days(r.take(S(), page("1", at(7, 45)), { learned: W })), ["2026-12-01"]);
    assert.equal(r.store.get(101, "2026-12-01")?.slot_ms, at(7, 30));
  });

  it("without a learned window the same two hourly snapshots confirm", () => {
    const r = rig();
    r.take(S(), page("1", at(6, 0)));
    assert.deepEqual(days(r.take(S(), page("1", at(7, 0)))), ["2026-12-01"]);
    assert.equal(r.store.get(101, "2026-12-01")?.slot_ms, at(6, 0));
  });

  it("consecutive in-window snapshots confirm (07:00, 07:15 inside 06:15–08:15)", () => {
    const r = rig();
    r.take(S(), page("1", at(7, 0)), { learned: W715 });
    assert.deepEqual(days(r.take(S(), page("1", at(7, 15)), { learned: W715 })), ["2026-12-01"]);
    assert.equal(r.store.get(101, "2026-12-01")?.slot_ms, at(7, 0));
  });
});
