// docs/oracle.md §20.14.3 anchor pins (with §20.3 items 2–4, §20.5, O2, O11, O37, O38), §20.14.2 rounds and the
// engine's `days: []` rule. Black-box through the real path: fake station bodies → archive (slot_ms, clock_ok) →
// the released depth engine (parserFor) → ONE pins.ingest per round; the tables named by the spec are read back
// from pins.sqlite. Source 511 is the automatic twin of 411 (JMA 12471 Sounkyo, Asia/Tokyo, 08:00 boundary, cm, so
// mm = cm × 10); 510 the SNOTEL 1103 twin (inches, AKST data); 546 the SWOB CWIS twin.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  AUTO_JMA,
  AUTO_SNOTEL,
  AUTO_SWOB,
  DAY,
  HOUR,
  MIN,
  anchorRows,
  burst,
  checkerRound,
  entry,
  freshChecker,
  isoMin,
  respond,
  roundUrls,
  sha,
  sqlAll,
  steps,
  tableColumns,
  utc,
  type Truth,
} from "../../helpers/depth-auto.ts";
import { DatabaseSync } from "node:sqlite";
import { openPinStore } from "../../../src/pins.ts";
import { openArchive } from "../../../src/archive.ts";
import { parserFor } from "../../../src/adapter.ts";
import type { SourceEntry } from "../../../src/sources.ts";

const JMA = (): SourceEntry => entry(AUTO_JMA);
// 2026-12-10 08:00 JST = 12-09 23:00Z; the next boundaries every 24 h
const A0 = utc(2026, 12, 9, 23);
const A1 = A0 + DAY;
const A2 = A0 + 2 * DAY;
const flat =
  (cm: number): Truth =>
  () =>
    cm;
const byAnchor = (vals: [number, number][]): Truth =>
  steps(vals.map(([a, cm]) => [a - 3 * HOUR, cm]));

describe("§20.14.3 tables in pins.sqlite", () => {
  it("anchor_pins, anchor_revisions, depth_seen and pins.start_mm/end_mm exist with the spec's columns", () => {
    const c = freshChecker();
    checkerRound(c, JMA(), burst(A0), { truth: flat(50) });
    const cols = (t: string) => new Set(tableColumns(c.stateDir, t));
    for (const k of [
      "source_id",
      "anchor_ms",
      "mm",
      "n_valid",
      "used",
      "capture_ms",
      "fetch_id",
      "body_sha256",
      "bodies",
      "parser_id",
      "slot_ms",
      "confirmed_slot_ms",
      "after_gap",
      "pinned_at_ms",
    ])
      assert.ok(cols("anchor_pins").has(k), `anchor_pins.${k}`);
    for (const k of ["id", "source_id", "anchor_ms", "mm", "fetch_id"])
      assert.ok(cols("anchor_revisions").has(k), `anchor_revisions.${k}`);
    for (const k of ["source_id", "at_ms", "mm", "fetch_id"])
      assert.ok(cols("depth_seen").has(k), `depth_seen.${k}`);
    for (const k of ["start_mm", "end_mm"]) assert.ok(cols("pins").has(k), `pins.${k}`);
  });
  it("an existing pins.sqlite without start_mm/end_mm gains them on open (ALTER TABLE, old rows NULL)", () => {
    const c = freshChecker();
    c.pins.close();
    // drop back to the pre-§20.14 shape: recreate pins without the two columns, keeping one HN row
    const db = new DatabaseSync(`${c.stateDir}/pins.sqlite`);
    const cols = (db.prepare("PRAGMA table_info(pins)").all() as { name: string }[])
      .map((r) => r.name)
      .filter((n) => n !== "start_mm" && n !== "end_mm");
    db.exec(
      `CREATE TABLE pins_old AS SELECT ${cols.join(",")} FROM pins; DROP TABLE pins; ALTER TABLE pins_old RENAME TO pins;`,
    );
    db.close();
    const store = openPinStore(c.stateDir, { signerIndex: 0, now: () => 0 });
    store.close();
    assert.ok(tableColumns(c.stateDir, "pins").includes("start_mm"));
    assert.ok(tableColumns(c.stateDir, "pins").includes("end_mm"));
  });
});

describe("§20.14.2 engine: a depth parse never carries days (no HN pin path)", () => {
  for (const id of [AUTO_SNOTEL, AUTO_JMA, AUTO_SWOB])
    it(`source ${id}: ok parse has days [] and a depth round`, () => {
      const src = entry(id);
      const a =
        id === AUTO_JMA ? A0 : id === AUTO_SNOTEL ? utc(2026, 12, 10, 17) : utc(2026, 12, 10, 13);
      const c = freshChecker();
      const r = checkerRound(c, src, burst(a), { truth: flat(20) });
      assert.equal(r.result.ok, true, JSON.stringify(r.result));
      assert.deepEqual(r.result.days, []);
      assert.ok(r.result.depth !== undefined);
      // the only pins rows of a depth source are derived day pins (with start_mm and end_mm)
      for (const p of c.pins.list(src.id))
        assert.ok(p.start_mm !== undefined && p.end_mm !== undefined, p.day);
    });
  it("requests derive from the slot, not the wall clock: two calls for one slot give the same URLs", () => {
    const src = JMA();
    assert.deepEqual(roundUrls(src, burst(A0)), roundUrls(src, burst(A0)));
    assert.notDeepEqual(roundUrls(src, burst(A0)), roundUrls(src, burst(A0) + 3 * HOUR));
  });
  it("requests without a slot throw for a depth engine (slotMs required)", () => {
    const p = parserFor(JMA())!;
    assert.throws(() => p.requests(JMA(), "2026-12-01", "2026-12-10"));
  });
  it("JMA: 3 requests, the slot's JST 3-hour block and the two before it, oldest first (R5)", () => {
    // slot 10:00 JST → blocks 03, 06, 09 of 2026-12-10
    assert.deepEqual(
      roundUrls(JMA(), burst(A0)).map((u) => u.slice(-16)),
      ["20261210_03.json", "20261210_06.json", "20261210_09.json"],
    );
  });
  it("SNOTEL: exactly 1 request, the endpoint", () => {
    const src = entry(AUTO_SNOTEL);
    assert.deepEqual(roundUrls(src, burst(utc(2026, 12, 10, 17))), [src.endpoint]);
  });
  it("SWOB: 6 requests, current UTC hour back to -5 h, oldest first", () => {
    const urls = roundUrls(entry(AUTO_SWOB), utc(2026, 12, 10, 15, 15));
    assert.equal(urls.length, 6);
    assert.match(urls[0]!, /2026-12-10-1000-CWIS/);
    assert.match(urls[5]!, /2026-12-10-1500-CWIS/);
  });
});

describe("§20.14.3 anchor pins: the first qualifying snapshot that yields a depth (O38)", () => {
  it("a round whose rows stop before a + 120 min pins nothing for a; the round at a + 120 min pins it", () => {
    const c = freshChecker();
    checkerRound(c, JMA(), A0 + 60 * MIN, { truth: flat(50) });
    assert.equal(c.pins.getAnchor(AUTO_JMA, A0), undefined);
    const r = checkerRound(c, JMA(), burst(A0), { truth: flat(50) });
    const p = c.pins.getAnchor(AUTO_JMA, A0);
    assert.ok(p, "pinned");
    assert.equal(p.mm, 500);
    assert.equal(p.n_valid, 5);
    assert.deepEqual(
      p.used,
      [-2, -1, 0, 1, 2].map((h) => [A0 + h * HOUR, 500]),
    );
    assert.equal(p.slot_ms, burst(A0));
    assert.equal(p.confirmed_slot_ms, burst(A0), "series feeds pin on first sight");
    assert.equal(p.fetch_id, r.ids[0]);
    assert.equal(
      p.capture_ms,
      Math.floor((burst(A0) + 5_000 + 2_000) / 1000) * 1000,
      "capture = latest fetched_at, floored to the second",
    );
    // the same row in the table the spec names
    const rows = anchorRows(c.stateDir, AUTO_JMA);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!["mm"], 500);
    assert.deepEqual(JSON.parse(String(rows[0]!["used"])), p.used);
  });
  it("candidate boundaries come from the snapshot: one SNOTEL body (48 h) pins every boundary it fully covers", () => {
    const src = entry(AUTO_SNOTEL);
    const a = utc(2026, 12, 10, 17); // 08:00 AKST
    const c = freshChecker();
    checkerRound(c, src, burst(a), { truth: flat(30) });
    const got = c.pins.listAnchors(AUTO_SNOTEL).map((p) => p.anchor_ms);
    assert.deepEqual(got, [a - DAY, a], "both boundaries inside the 48 h body, none outside");
    assert.ok(
      c.pins.listAnchors(AUTO_SNOTEL).every((p) => p.mm === 762),
      "30 in = 762 mm",
    );
  });
  it("a qualifying snapshot that yields no depth (few) pins nothing; a later backfilled one pins (§20.3 item 3)", () => {
    const c = freshChecker();
    const sparse: Truth = (t) => (t === A0 || t === A0 + HOUR ? 50 : null);
    checkerRound(c, JMA(), burst(A0), { truth: sparse });
    assert.equal(c.pins.getAnchor(AUTO_JMA, A0), undefined);
    checkerRound(c, JMA(), burst(A0, 1), { truth: flat(52) });
    assert.equal(c.pins.getAnchor(AUTO_JMA, A0)?.mm, 520);
    assert.equal(c.pins.getAnchor(AUTO_JMA, A0)?.slot_ms, burst(A0, 1));
  });
  it("spread readings (fewer than half within 100 mm of the median) pin nothing", () => {
    const c = freshChecker();
    const vals = new Map([
      [A0 - 2 * HOUR, 10],
      [A0 - HOUR, 30],
      [A0, 50],
      [A0 + HOUR, 70],
      [A0 + 2 * HOUR, 90],
    ]);
    checkerRound(c, JMA(), burst(A0), { truth: (t) => vals.get(t) ?? 50 });
    assert.equal(c.pins.getAnchor(AUTO_JMA, A0), undefined);
  });
  it("a reading above max_hs_mm is invalid (that reading only): 4 good + 1 over the limit still pins", () => {
    const c = freshChecker();
    const max = JMA().max_hs_mm! / 10;
    checkerRound(c, JMA(), burst(A0), { truth: (t) => (t === A0 ? max + 1 : 50) });
    const p = c.pins.getAnchor(AUTO_JMA, A0);
    assert.equal(p?.mm, 500);
    assert.equal(p.n_valid, 4);
  });
  it("once pinned an anchor never changes; a later different value is one anchor_revisions row + one source_revision alert", () => {
    const c = freshChecker();
    checkerRound(c, JMA(), burst(A0), { truth: flat(50) });
    const r2 = checkerRound(c, JMA(), burst(A0, 1), { truth: flat(60) });
    checkerRound(c, JMA(), burst(A0, 2), { truth: flat(60) });
    assert.equal(c.pins.getAnchor(AUTO_JMA, A0)?.mm, 500, "first value counts (O2)");
    const revs = c.pins.anchorRevisions(AUTO_JMA);
    assert.deepEqual(
      revs.map((r) => [r.anchor_ms, r.mm]),
      [[A0, 600]],
    );
    assert.equal(revs[0]!.fetch_id, r2.ids[0]);
    const subj = `source_revision:0:${AUTO_JMA}:${isoMin(A0)}:600`;
    assert.equal(
      c.pins.alerts().filter((a) => a.subject === subj).length,
      1,
      JSON.stringify(c.pins.alerts()),
    );
    assert.equal(
      sqlAll(c.stateDir, "SELECT * FROM anchor_revisions").length,
      1,
      "UNIQUE(source_id, anchor_ms, mm)",
    );
  });
  it("clock_ok false: nothing pinned (and nothing ingested from that round)", () => {
    const c = freshChecker();
    checkerRound(c, JMA(), burst(A0), { truth: flat(50), clockOk: false });
    assert.equal(c.pins.listAnchors(AUTO_JMA).length, 0);
  });
  it("a round with one bad file fails whole: nothing pinned (no partial snapshot)", () => {
    const c = freshChecker();
    const src = JMA();
    const r = checkerRound(c, src, burst(A0), {
      web: (u, at) => {
        const ok = respond(src, flat(50), u, at);
        if (!u.endsWith("_06.json")) return ok;
        const body = new Uint8Array(Buffer.from("{not json", "utf8"));
        return { ...ok, body, body_sha256: sha(body) };
      },
    });
    assert.equal(r.result.ok, false);
    assert.equal(c.pins.listAnchors(AUTO_JMA).length, 0);
  });
  it("a round with a non-200 response fails whole", () => {
    const c = freshChecker();
    const src = JMA();
    const r = checkerRound(c, src, burst(A0), {
      web: (u, at) => ({
        ...respond(src, flat(50), u, at),
        ...(u.endsWith("_03.json") ? { status: 500 } : {}),
      }),
    });
    assert.equal(r.result.ok, false);
    assert.equal(c.pins.listAnchors(AUTO_JMA).length, 0);
  });
  it("re-ingesting the same fetch id is a duplicate and never re-pins (O2)", () => {
    const c = freshChecker();
    const r = checkerRound(c, JMA(), burst(A0), { truth: flat(50) });
    const again = c.pins.ingest(JMA(), c.archive, r.ids[0]!, {
      clockOk: true,
      with: r.ids.slice(1),
    });
    assert.equal(again.skipped, "duplicate");
    assert.equal(c.pins.listAnchors(AUTO_JMA).length, 1);
  });
});

describe("§20.14.3 rounds per network", () => {
  it("JMA: a boundary whose window spans 3 blocks (07:00 boundary → 05:00–09:00 JST) pins from the 3-block round", () => {
    const src: SourceEntry = { ...JMA(), day: { ...JMA().day, ends_at: "07:00" } };
    const a = utc(2026, 12, 9, 22); // 07:00 JST
    const c = freshChecker();
    const r = checkerRound(c, src, burst(a), { truth: flat(40) });
    assert.equal(r.urls.length, 3);
    const p = c.pins.getAnchor(AUTO_JMA, a);
    assert.equal(p?.mm, 400);
    assert.equal(p.n_valid, 5);
    assert.equal(p.bodies.length, 3, "all three blocks are the pin's bodies");
  });
  it("SWOB: a 404 on the newest hour is archived and left out; the anchor pins once its hours are complete", () => {
    const src = entry(AUTO_SWOB);
    const a = utc(2026, 12, 10, 13); // 08:00 EST
    const c = freshChecker();
    // slot 15:00Z: hour 15 not published yet (404) → hours 11..15 incomplete → no pin, but the round is ok
    const r1 = checkerRound(c, src, burst(a), {
      truth: (t) => (t >= a + 2 * HOUR ? undefined : 30),
    });
    assert.equal(r1.result.ok, true, JSON.stringify(r1.result));
    assert.equal(r1.ids.length, 6, "the 404 row is archived too");
    assert.equal(c.archive.getFetch(r1.ids[5]!)?.status, 404);
    assert.equal(r1.result.depth?.files.length, 5);
    assert.equal(c.pins.getAnchor(AUTO_SWOB, a), undefined);
    // slot 15:15Z: hour 15 published → pin
    checkerRound(c, src, burst(a, 1), { truth: flat(30) });
    assert.equal(c.pins.getAnchor(AUTO_SWOB, a)?.mm, 300);
  });
  it("SWOB: a 404 on any other hour fails the round", () => {
    const src = entry(AUTO_SWOB);
    const a = utc(2026, 12, 10, 13);
    const c = freshChecker();
    const r = checkerRound(c, src, burst(a, 1), { truth: (t) => (t === a ? undefined : 30) });
    assert.equal(r.result.ok, false);
    assert.equal(c.pins.listAnchors(AUTO_SWOB).length, 0);
  });
  it("SNOTEL across the Anchorage DST change: anchors at 08:00 local (17:00Z, then 16:00Z), data in fixed AKST", () => {
    const src = entry(AUTO_SNOTEL);
    const a0 = utc(2027, 3, 13, 17); // 08:00 AKST
    const a1 = utc(2027, 3, 14, 16); // 08:00 AKDT
    const c = freshChecker();
    checkerRound(c, src, burst(a1), {
      truth: steps([
        [0, 30],
        [a1 - 3 * HOUR, 32],
      ]),
    });
    assert.equal(c.pins.getAnchor(AUTO_SNOTEL, a0)?.mm, 762);
    assert.equal(c.pins.getAnchor(AUTO_SNOTEL, a1)?.mm, 812, "32 in = 812.8 → 812");
    const day = c.pins.get(AUTO_SNOTEL, "2027-03-14");
    assert.deepEqual([day?.mm, day?.start_mm, day?.end_mm], [50, 762, 812]);
  });
});

describe("§20.14.3 derived day pins (O37): same transaction as the anchor that completes them", () => {
  it("rise 360 mm: pins(day = label end, mm 360, start 500, end 860), slot/confirmed = max, fetch_id = completing round", () => {
    const c = freshChecker();
    const truth = byAnchor([
      [A0, 50],
      [A1, 86],
    ]);
    const r0 = checkerRound(c, JMA(), burst(A0), { truth });
    assert.equal(c.pins.get(AUTO_JMA, "2026-12-11"), undefined, "one anchor is not a day");
    const r1 = checkerRound(c, JMA(), burst(A1, 2), { truth });
    const p = c.pins.get(AUTO_JMA, "2026-12-11");
    assert.ok(p, "day pin");
    assert.equal(p.mm, 360);
    assert.equal(p.start_mm, 500);
    assert.equal(p.end_mm, 860);
    assert.equal(p.slot_ms, burst(A1, 2));
    assert.equal(p.confirmed_slot_ms, burst(A1, 2));
    assert.equal(p.fetch_id, r1.ids[0]);
    assert.ok(
      r1.ing.pinned.some((x) => x.day === "2026-12-11"),
      "returned by the ingest that completed it",
    );
    const b0 = c.pins.getAnchor(AUTO_JMA, A0)!.bodies;
    const b1 = c.pins.getAnchor(AUTO_JMA, A1)!.bodies;
    assert.deepEqual(
      p.bodies,
      [...new Set([...b0, ...b1])].sort(),
      "union of both anchors' bodies, sorted",
    );
    assert.ok(r0.ids.length === 3);
  });
  it("the end anchor pinned first and the start anchor later (backfill) still makes the day, when the start pins", () => {
    const c = freshChecker();
    const truth = byAnchor([
      [A0, 50],
      [A1, 80],
    ]);
    checkerRound(c, JMA(), burst(A1), { truth });
    assert.equal(c.pins.get(AUTO_JMA, "2026-12-11"), undefined);
    // a SNOTEL-like late body covering A0 is not possible for JMA's 3 blocks; replay an A0 round late instead
    checkerRound(c, JMA(), burst(A0), { truth });
    assert.equal(c.pins.get(AUTO_JMA, "2026-12-11")?.mm, 300);
  });
  const dayCases: [string, number, number, number | null][] = [
    ["fall → 0 (never negative)", 86, 50, 0],
    ["flat → 0", 50, 50, 0],
    ["rise 10 mm (under the 20 mm floor) → 0", 50, 51, 0],
    ["rise 20 mm → 20", 50, 52, 20],
    ["rise 1000 mm → 1000 (counts)", 50, 150, 1000],
    ["rise 1010 mm → no day pin (depth_cap)", 50, 151, null],
  ];
  for (const [label, s, e, want] of dayCases)
    it(label, () => {
      const c = freshChecker();
      const truth = byAnchor([
        [A0, s],
        [A1, e],
      ]);
      checkerRound(c, JMA(), burst(A0), { truth });
      const r = checkerRound(c, JMA(), burst(A1), { truth });
      const p = c.pins.get(AUTO_JMA, "2026-12-11");
      if (want === null) {
        assert.equal(p, undefined, "no value, never 0 (O3)");
        assert.equal(c.pins.getAnchor(AUTO_JMA, A1)?.mm, e * 10, "the anchor itself is pinned");
        assert.ok(
          r.ing.alerts.some(
            (a) => a.kind === "depth_cap" && a.subject.startsWith(`depth_cap:a:${AUTO_JMA}:`),
          ),
          JSON.stringify(r.ing.alerts),
        );
      } else {
        assert.equal(p?.mm, want);
        assert.equal(p.start_mm, s * 10);
        assert.equal(p.end_mm, e * 10);
      }
    });
  it("SNOTEL: 1 in rise = 25 mm counts (≥ 20)", () => {
    const src = entry(AUTO_SNOTEL);
    const a = utc(2026, 12, 10, 17);
    const c = freshChecker();
    checkerRound(c, src, burst(a), {
      truth: steps([
        [0, 30],
        [a - 3 * HOUR, 31],
      ]),
    });
    assert.equal(c.pins.get(AUTO_SNOTEL, "2026-12-10")?.mm, 25);
  });
  it("a missing middle anchor: neither neighbouring day gets a pin (no two-day bridge)", () => {
    const c = freshChecker();
    const truth = byAnchor([
      [A0, 50],
      [A1, 60],
      [A2, 80],
    ]);
    checkerRound(c, JMA(), burst(A0), { truth });
    checkerRound(c, JMA(), burst(A1), {
      truth: (t) => (Math.abs(t - A1) <= 2 * HOUR ? null : truth(t)),
    });
    checkerRound(c, JMA(), burst(A2), { truth });
    assert.equal(c.pins.getAnchor(AUTO_JMA, A1), undefined);
    assert.equal(c.pins.get(AUTO_JMA, "2026-12-11"), undefined);
    assert.equal(c.pins.get(AUTO_JMA, "2026-12-12"), undefined);
  });
  it("R9: anchors and day pins are per source, made with no market at all", () => {
    const c = freshChecker();
    const truth = byAnchor([
      [A0, 50],
      [A1, 70],
    ]);
    checkerRound(c, JMA(), burst(A0), { truth });
    checkerRound(c, JMA(), burst(A1), { truth });
    assert.equal(c.pins.get(AUTO_JMA, "2026-12-11")?.mm, 200);
    assert.equal(c.pins.listAnchors(AUTO_SNOTEL).length, 0, "another source sees nothing");
  });
});

describe("§20.14.3 restart after a crash (R13): pins.reingestDepth", () => {
  /** Archive a round (rows + parse) but crash before ingest. */
  function crashedRound(
    c: ReturnType<typeof freshChecker>,
    src: SourceEntry,
    slot: number,
    truth: Truth,
    parse = true,
  ) {
    const p = parserFor(src)!;
    const urls = roundUrls(src, slot);
    const res = urls.map((u, i) => respond(src, truth, u, slot + 5_000 + i * 1000));
    const ids = res.map((r) =>
      c.archive.recordFetch({ source_id: src.id, response: r, slot_ms: slot, clock_ok: true }),
    );
    if (parse) c.archive.setParse(ids[0]!, p.parse(src, res), null);
    return ids;
  }
  const truth = byAnchor([
    [A0, 50],
    [A1, 86],
  ]);
  it("rounds archived but not ingested are ingested at restart, oldest slot first; the pins equal an uninterrupted run", () => {
    const ref = freshChecker("depth-ref");
    checkerRound(ref, JMA(), burst(A0), { truth });
    checkerRound(ref, JMA(), burst(A1), { truth });

    const c = freshChecker("depth-crash");
    crashedRound(c, JMA(), burst(A1), truth); // newer round archived first is still ingested after the older one
    crashedRound(c, JMA(), burst(A0), truth);
    c.pins.close();
    c.archive.close();
    const archive = openArchive(c.stateDir);
    const pins = openPinStore(c.stateDir, { signerIndex: 0, now: () => 0 });
    const out = pins.reingestDepth(JMA(), archive);
    assert.equal(out.ingested.length, 2);
    assert.deepEqual(
      pins.listAnchors(AUTO_JMA).map((p) => [p.anchor_ms, p.mm, p.slot_ms]),
      ref.pins.listAnchors(AUTO_JMA).map((p) => [p.anchor_ms, p.mm, p.slot_ms]),
    );
    assert.deepEqual(
      [
        pins.get(AUTO_JMA, "2026-12-11")?.mm,
        pins.get(AUTO_JMA, "2026-12-11")?.start_mm,
        pins.get(AUTO_JMA, "2026-12-11")?.end_mm,
      ],
      [360, 500, 860],
    );
    // a second restart finds nothing to do
    assert.deepEqual(pins.reingestDepth(JMA(), archive).ingested, []);
  });
  it("a round whose parse is missing is re-parsed from its archived bodies", () => {
    const c = freshChecker();
    crashedRound(c, JMA(), burst(A0), truth, false);
    const out = c.pins.reingestDepth(JMA(), c.archive);
    assert.equal(out.ingested.length, 1);
    assert.equal(c.pins.getAnchor(AUTO_JMA, A0)?.mm, 500);
  });
  it("a round with a pruned body is skipped and listed, never used partially", () => {
    const c = freshChecker();
    const ids = crashedRound(c, JMA(), burst(A0), truth, false);
    const sha = c.archive.getFetch(ids[1]!)!.body_sha256;
    assert.ok(c.archive.deleteBody(sha, burst(A0) + DAY, () => true));
    const out = c.pins.reingestDepth(JMA(), c.archive);
    assert.deepEqual(out.ingested, []);
    assert.equal(out.skipped.length, 1);
    assert.equal(out.skipped[0]!.slot_ms, burst(A0));
    assert.equal(c.pins.listAnchors(AUTO_JMA).length, 0);
  });
  it("an anchor already pinned is never re-pinned by re-ingest (a different later value is only a revision)", () => {
    const c = freshChecker();
    checkerRound(c, JMA(), burst(A0), { truth: flat(50) });
    crashedRound(c, JMA(), burst(A0, 1), flat(55));
    c.pins.reingestDepth(JMA(), c.archive);
    assert.equal(c.pins.getAnchor(AUTO_JMA, A0)?.mm, 500);
    assert.deepEqual(
      c.pins.anchorRevisions(AUTO_JMA).map((r) => r.mm),
      [550],
    );
  });
});
