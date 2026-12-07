// D39, display-recorder.ts and the feed's reported mode (docs/oracle.md §13.3a, §13.3, §3.5 D23/D24, O23, O24).
// Real resort recordings (Snowbird, Whistler, Alta) and the real MeteoSwiss ZER file are replayed through
// display-parser configs and a fake fetcher; the feed shows the reported values with status "reported",
// agreeing_checkers 0, total_mm_reported and the hand-settlement note; nothing ever reaches a pin store.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { RawResponse } from "../../../src/adapter.ts";
import { openArchive } from "../../../src/archive.ts";
import { loadDisplayParsers } from "../../../src/display-parsers.ts";
import {
  DISPLAY_NOTE,
  createRecorder,
  type Recorder,
  type RecorderMarket,
} from "../../../src/display-recorder.ts";
import {
  sourceFeedText,
  writeFeed,
  type FeedSourceInput,
  type SignerView,
} from "../../../src/feed.ts";
import type { SourceEntry } from "../../../src/sources.ts";
import {
  DAY,
  HOUR,
  WHISTLER_REC,
  altaSnapshot,
  sec,
  snowbirdSnapshot,
  utc,
  whistlerSnapshot,
  zerSnapshot,
} from "../../helpers/checker.ts";
import {
  AUTO,
  fakeFetcher,
  manualSources,
  parsersYaml,
  writeParsers,
  type FakeFetcher,
} from "../../helpers/display-recorder.ts";
import { installOfflineFetch } from "../../helpers/readers.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

type Serve = (url: string) => RawResponse | { error: "robots" | "timeout" | "network" };
interface Rig {
  clock: { now: number };
  rec: Recorder;
  fetcher: FakeFetcher;
  stateDir: string;
  feedDir: string;
  serve: { fn: Serve };
  feed(id: number): Record<string, unknown>;
  market(
    id: number,
    m?: string,
  ): { market_id: string; days: unknown[]; total_mm_reported: number; notes: string[] };
}
const ALL = ["100", "101", "117", "200"];
function rig(ids: number[], markets: RecorderMarket[], start: number, quotaBytes?: number): Rig {
  const keep = new Set(ids.map(String));
  const over = Object.fromEntries(ALL.filter((k) => !keep.has(k)).map((k) => [k, null]));
  const sources = manualSources();
  const parsers = loadDisplayParsers(writeParsers(parsersYaml(over)), { sources });
  const clock = { now: start };
  const serve: { fn: Serve } = { fn: () => ({ error: "network" }) };
  const fetcher = fakeFetcher(
    () => clock.now,
    (u) => serve.fn(u),
  );
  const stateDir = makeTmpDir("pow-drec");
  const feedDir = join(makeTmpDir("pow-drec-feed"), "feed");
  const display = new Map(
    [...sources.values()].map((s) => [s.id, { name: s.resort, place: s.resort, region: s.region }]),
  );
  const rec = createRecorder({
    stateDir,
    feedDir,
    sources,
    parsers,
    display,
    markets: () => markets,
    fetcher,
    now: () => clock.now,
    ...(quotaBytes === undefined ? {} : { quotaBytes }),
  });
  const r: Rig = {
    clock,
    rec,
    fetcher,
    stateDir,
    feedDir,
    serve,
    feed: (id) =>
      JSON.parse(readFileSync(join(feedDir, `${id}.json`), "utf8")) as Record<string, unknown>,
    market: (id, m = "MktA") =>
      (r.feed(id).pins_by_market as Record<string, ReturnType<Rig["market"]>>)[m]!,
  };
  return r;
}
const mk = (
  source_id: number,
  ws: number,
  we: number,
  over: Partial<RecorderMarket> = {},
): RecorderMarket => ({
  market: "MktA",
  market_id: 7n,
  status: "Trading",
  window_start: sec(ws),
  window_end: sec(we),
  final_seen_at_ms: null,
  notes: [],
  source_id,
  ...over,
});
const rep = (day: string, mm: number) => ({ day, mm, agreeing_checkers: 0, status: "reported" });
const pend = (day: string) => ({ day, mm: null, agreeing_checkers: 0, status: "pending" });

describe("display recorder: Snowbird replay (rolling report)", () => {
  // Days (label end, 05:30 Denver): 1 Dec = [30 Nov 12:30Z, 1 Dec 12:30Z), 2 Dec = [… , 2 Dec 12:30Z).
  const M = mk(101, utc(2026, 11, 30, 12, 30), utc(2026, 12, 2, 12, 30));

  it("the feed shows the reported value, status reported, 0 agreeing, the note; no pins", async () => {
    const r = rig([101], [M], utc(2026, 12, 1, 12, 45));
    r.serve.fn = () => snowbirdSnapshot("2026-12-01 05:30:00", "3", 0);
    const t1 = await r.rec.tick();
    assert.equal(t1.fetched.length, 1);
    assert.equal(t1.fetched[0]!.source_id, 101);
    assert.equal(t1.fetched[0]!.ok, true);
    assert.equal(typeof t1.fetched[0]!.fetch_id, "number");
    assert.deepEqual(t1.feeds, [101]);
    assert.deepEqual(r.fetcher.calls, [
      {
        url: AUTO.snowbird().endpoint,
        allowedHosts: ["api.snowbird.com", "www.snowbird.com"],
        at: utc(2026, 12, 1, 12, 45),
      },
    ]);
    const f = r.feed(101);
    assert.deepEqual(f.latest, {
      day: "2026-12-01",
      mm: 76,
      value_text: "7 cm",
      period: "24h",
      stamp_as_printed: "2026-12-01 05:30:00",
      stamp_utc: null,
      fetched_at: "2026-12-01T12:45:00Z",
      parse_ok: true,
      checkers_agreeing: 0,
    });
    assert.equal(f.display_only, true);
    assert.equal(f.last_error_kind, null);
    const m = r.market(101);
    assert.deepEqual(Object.keys(m), ["market_id", "days", "total_mm_reported", "notes"]);
    assert.deepEqual(m, {
      market_id: "7",
      days: [rep("2026-12-01", 76), pend("2026-12-02")],
      total_mm_reported: 76,
      notes: [DISPLAY_NOTE],
    });
    assert.equal(DISPLAY_NOTE, "display only; this market settles by hand");
    assert.ok(!existsSync(join(r.stateDir, "pins.sqlite")), "no pin store is ever created (O24)");
    const idx = JSON.parse(readFileSync(join(r.feedDir, "index.json"), "utf8")) as {
      sources: { source_id: number }[];
    };
    assert.deepEqual(
      idx.sources.map((s) => s.source_id),
      [101],
    );
    r.rec.close();
  });

  it("D24 cadence: no fetch before the next slot; the next morning adds a day; the latest value is shown", async () => {
    const r = rig([101], [M], utc(2026, 12, 1, 12, 45));
    r.serve.fn = () => snowbirdSnapshot("2026-12-01 05:30:00", "3", 0);
    await r.rec.tick();
    r.clock.now = utc(2026, 12, 1, 12, 59);
    assert.deepEqual((await r.rec.tick()).fetched, [], "the next hourly slot is 13:00Z");
    r.clock.now = utc(2026, 12, 1, 13, 0);
    r.serve.fn = () => snowbirdSnapshot("2026-12-01 05:30:00", "4", 0); // the resort edits its number
    assert.equal((await r.rec.tick()).fetched.length, 1);
    assert.deepEqual(
      r.market(101).days,
      [rep("2026-12-01", 101), pend("2026-12-02")],
      "most recent value shown",
    );
    r.clock.now = utc(2026, 12, 2, 12, 45);
    r.serve.fn = () => snowbirdSnapshot("2026-12-02 05:30:00", "2", 0);
    await r.rec.tick();
    const m = r.market(101);
    assert.deepEqual(m.days, [rep("2026-12-01", 101), rep("2026-12-02", 50)]);
    assert.equal(m.total_mm_reported, 151);
    assert.equal((r.feed(101).latest as { day: string }).day, "2026-12-02");
    assert.ok(!existsSync(join(r.stateDir, "pins.sqlite")));
    r.rec.close();
  });

  it("a fetch error archives nothing and shows up as last_error_kind", async () => {
    const r = rig([101], [M], utc(2026, 12, 1, 12, 45));
    r.serve.fn = () => ({ error: "robots" });
    const t = await r.rec.tick();
    assert.deepEqual(t.fetched, [{ source_id: 101, fetch_id: null, ok: false }]);
    assert.equal(r.feed(101).last_error_kind, "robots");
    assert.equal(r.feed(101).latest, null);
    const a = openArchive(r.stateDir);
    assert.deepEqual(a.listFetches(101), []);
    a.close();
    r.rec.close();
  });

  it("market notes follow the display note; at most 10 in all", async () => {
    const notes = Array.from({ length: 12 }, (_, i) => `n${i}`);
    const r = rig(
      [101],
      [mk(101, utc(2026, 11, 30, 12, 30), utc(2026, 12, 2, 12, 30), { notes })],
      utc(2026, 12, 1, 12, 45),
    );
    r.serve.fn = () => snowbirdSnapshot("2026-12-01 05:30:00", "3", 0);
    await r.rec.tick();
    assert.deepEqual(r.market(101).notes, [DISPLAY_NOTE, ...notes.slice(3)]);
    r.rec.close();
  });
});

describe("display recorder: Whistler (intraday) and Alta (series)", () => {
  // tz 2026e: Vancouver is UTC-7 all year from Nov 2026, so the 04:00 day end is 11:00Z.
  const W = mk(117, utc(2026, 11, 29, 11), utc(2026, 11, 30, 11));

  it("only the recorded 2 PM rewrite (PST stamp, a schema error under 2026e): nothing reported, latest null", async () => {
    const r = rig([117], [W], utc(2026, 11, 30, 23, 23));
    r.serve.fn = () => WHISTLER_REC();
    await r.rec.tick();
    const f = r.feed(117);
    assert.equal(f.latest, null);
    assert.deepEqual(r.market(117).days, [pend("2026-11-30")]);
    assert.equal(r.market(117).total_mm_reported, 0);
    r.rec.close();
  });

  it("a PST-stamped morning page is never shown", async () => {
    const r = rig([117], [W], utc(2026, 11, 30, 10, 55));
    r.serve.fn = () => whistlerSnapshot("November 30, 2026 at 3:54 AM PST", "1", 0);
    await r.rec.tick();
    assert.equal(r.feed(117).latest, null);
    assert.deepEqual(r.market(117).days, [pend("2026-11-30")]);
    r.rec.close();
  });

  it("only an MST 2 PM rewrite: nothing reported, latest null", async () => {
    const r = rig([117], [W], utc(2026, 11, 30, 21, 23));
    r.serve.fn = () => whistlerSnapshot("November 30, 2026 at 2:01 PM MST", "1", 0);
    await r.rec.tick();
    const f = r.feed(117);
    assert.equal(f.latest, null);
    assert.equal(f.last_error_kind, null);
    assert.deepEqual(r.market(117).days, [pend("2026-11-30")]);
    assert.equal(r.market(117).total_mm_reported, 0);
    r.rec.close();
  });

  for (const zone of ["MST", "PDT"]) {
    it(`the morning report (${zone}) is shown and survives the afternoon rewrite`, async () => {
      const r = rig([117], [W], utc(2026, 11, 30, 10, 55));
      r.serve.fn = () => whistlerSnapshot(`November 30, 2026 at 3:54 AM ${zone}`, "1", 0);
      await r.rec.tick();
      r.clock.now = utc(2026, 11, 30, 21, 23);
      r.serve.fn = () => whistlerSnapshot(`November 30, 2026 at 2:01 PM ${zone}`, "1", 0);
      assert.equal((await r.rec.tick()).fetched.length, 1);
      assert.deepEqual(r.market(117).days, [rep("2026-11-30", 25)]);
      assert.equal((r.feed(117).latest as { mm: number }).mm, 25);
      r.rec.close();
    });
  }

  it("Alta's dated rows are reported per day (period day, no stamp)", async () => {
    // Alta days (label start, 00:00 Denver): 27–29 Nov = [27 Nov 07:00Z, 30 Nov 07:00Z).
    const r = rig(
      [100],
      [mk(100, utc(2026, 11, 27, 7), utc(2026, 11, 30, 7))],
      utc(2026, 11, 30, 23, 23),
    );
    r.serve.fn = () => altaSnapshot(0);
    await r.rec.tick();
    const m = r.market(100);
    assert.deepEqual(m.days, [rep("2026-11-27", 0), rep("2026-11-28", 101), rep("2026-11-29", 0)]);
    assert.equal(m.total_mm_reported, 101);
    const l = r.feed(100).latest as Record<string, unknown>;
    assert.deepEqual(
      [l.day, l.mm, l.period, l.stamp_as_printed, l.value_text],
      ["2026-11-29", 0, "day", null, "0 cm"],
    );
    r.rec.close();
  });
});

describe("display recorder: station feed on fetch_at (ZER)", () => {
  const M = mk(200, utc(2026, 11, 17, 6), utc(2026, 11, 21, 6));
  it("fetch_at slots only while the expected day is there; hourly retry while it is missing", async () => {
    const r = rig([200], [M], utc(2026, 11, 20, 8, 30));
    r.serve.fn = () => zerSnapshot("18.11.2026", 0); // 19 Nov not published yet
    await r.rec.tick();
    r.clock.now = utc(2026, 11, 20, 9, 29);
    assert.deepEqual((await r.rec.tick()).fetched, []);
    r.clock.now = utc(2026, 11, 20, 9, 30);
    r.serve.fn = () => zerSnapshot("19.11.2026", 0);
    assert.equal((await r.rec.tick()).fetched.length, 1, "retry at 09:30Z");
    r.clock.now = utc(2026, 11, 20, 12, 29);
    assert.deepEqual((await r.rec.tick()).fetched, [], "no retry once 19 Nov is there");
    r.clock.now = utc(2026, 11, 20, 12, 30);
    assert.equal((await r.rec.tick()).fetched.length, 1, "the 12:30Z fetch_at slot");
    const m = r.market(200);
    assert.deepEqual(m.days, [
      rep("2026-11-17", 10),
      rep("2026-11-18", 20),
      rep("2026-11-19", 100),
      pend("2026-11-20"),
    ]);
    assert.equal(m.total_mm_reported, 130);
    assert.ok(r.fetcher.calls.every((c) => c.allowedHosts.join() === "data.geo.admin.ch"));
    r.rec.close();
  });
});

describe("display recorder: O23 both ways, retention and quota (D23)", () => {
  it("createRecorder refuses a parser for an automatic source", () => {
    const sources = manualSources();
    const parsers = loadDisplayParsers(writeParsers(parsersYaml()), { sources });
    const mixed = new Map<number, SourceEntry>(sources);
    mixed.set(101, { ...AUTO.snowbird(), status: "enabled" });
    assert.throws(() =>
      createRecorder({
        stateDir: makeTmpDir("pow-drec"),
        feedDir: makeTmpDir("pow-drec-feed"),
        sources: mixed,
        parsers,
        display: new Map(),
        markets: () => [],
        fetcher: fakeFetcher(
          () => 0,
          () => ({ error: "network" }),
        ),
        now: () => 0,
      }),
    );
  });

  it("own archive: bodies kept 14 d − 1 ms, deleted at 14 d (no market link)", async () => {
    const T = utc(2026, 12, 1, 12, 45);
    const M = mk(101, utc(2026, 11, 30, 12, 30), utc(2026, 12, 2, 12, 30)); // still open: no link anyway
    const r = rig([101], [M], T);
    r.serve.fn = () => snowbirdSnapshot("2026-12-01 05:30:00", "3", 0);
    const t = await r.rec.tick();
    const a = openArchive(r.stateDir);
    const sha = a.getFetch(t.fetched[0]!.fetch_id!)!.body_sha256;
    r.clock.now = T + 14 * DAY - 1;
    assert.deepEqual((await r.rec.prune()).deleted, []);
    r.clock.now = T + 14 * DAY;
    const p = await r.rec.prune();
    assert.equal(p.aborted, null);
    assert.deepEqual(p.deleted, [sha]);
    assert.equal(a.readBody(sha), null);
    assert.equal(a.listFetches(101).length, 1, "the fetch row stays");
    a.close();
    r.rec.close();
  });

  it("quota: the oldest body goes first, one alert", async () => {
    const T = utc(2026, 12, 1, 12, 45);
    const r = rig([101], [], T, 1);
    r.serve.fn = () => snowbirdSnapshot("2026-12-01 05:30:00", "3", 0);
    const t1 = await r.rec.tick();
    r.clock.now = T + HOUR;
    r.serve.fn = () => snowbirdSnapshot("2026-12-01 05:30:00", "4", 0);
    const t2 = await r.rec.tick();
    const a = openArchive(r.stateDir);
    const [s1, s2] = [t1, t2].map((t) => a.getFetch(t.fetched[0]!.fetch_id!)!.body_sha256);
    const p = await r.rec.prune();
    assert.deepEqual(p.deleted, [s1, s2]);
    assert.equal(p.alerts.length, 1);
    assert.match(p.alerts[0]!.subject, /^archive_quota:/);
    a.close();
    r.rec.close();
  });
});

describe("feed.ts reported mode (§13.3a)", () => {
  const src = (): SourceEntry => manualSources().get(101)!;
  const view = (pins: Record<string, number> = {}): SignerView => ({
    index: 0,
    latest: {
      day: "2026-12-01",
      mm: 76,
      unit: "mm",
      digits_text: "76",
      period: "24h",
      stamp_as_printed: "2026-12-01 05:30:00",
      stamp_utc_ms: null,
      fetched_at_ms: utc(2026, 12, 1, 12, 45),
      parse_ok: true,
    },
    last_success_at_ms: utc(2026, 12, 1, 12, 45),
    last_failure: null,
    last_checked_at_ms: utc(2026, 12, 1, 12, 45),
    pins: new Map([["MktA", new Map(Object.entries(pins))]]),
  });
  const input = (
    reported: Record<string, number>,
    over: Partial<FeedSourceInput> = {},
  ): FeedSourceInput => ({
    source: src(),
    display: { name: "Snowbird", place: "Snowbird", region: "Rockies" },
    learned: null,
    signers: [view({ "2026-12-01": 999 })],
    markets: [mk(101, utc(2026, 11, 30, 12, 30), utc(2026, 12, 2, 12, 30))],
    powscout: null,
    reported: new Map(Object.entries(reported)),
    ...over,
  });
  const days = (i: FeedSourceInput, now: number) =>
    (JSON.parse(sourceFeedText(i, now)) as { pins_by_market: Record<string, { days: unknown[] }> })
      .pins_by_market.MktA!.days;

  it("days: reported, else pending/missing at day_end + 36 h; never locked; signer pins ignored", () => {
    const end2 = utc(2026, 12, 2, 12, 30);
    const i = input({ "2026-12-01": 76 });
    assert.deepEqual(days(i, end2 + 36 * HOUR - 1), [rep("2026-12-01", 76), pend("2026-12-02")]);
    assert.deepEqual(days(i, end2 + 36 * HOUR), [
      rep("2026-12-01", 76),
      { day: "2026-12-02", mm: null, agreeing_checkers: 0, status: "missing" },
    ]);
    const f = JSON.parse(sourceFeedText(i, end2)) as { latest: { checkers_agreeing: number } };
    assert.equal(f.latest.checkers_agreeing, 0);
  });

  it("the note is never dropped by the size cap", () => {
    const many = Array.from({ length: 140 }, (_, i) =>
      mk(101, utc(2026, 11, 30, 12, 30), utc(2026, 12, 2, 12, 30), {
        market: `M${String(i).padStart(4, "0")}`,
        notes: Array.from({ length: 12 }, (_, j) => `m${i}-${j}-`.padEnd(200, "z")),
      }),
    );
    const text = sourceFeedText(input({}, { markets: many }), utc(2026, 12, 2, 0));
    assert.ok(Buffer.byteLength(text) <= 262_144);
    const pm = (JSON.parse(text) as { pins_by_market: Record<string, { notes: string[] }> })
      .pins_by_market;
    assert.equal(Object.keys(pm).length, 140);
    for (const m of Object.values(pm)) assert.equal(m.notes[0], DISPLAY_NOTE);
  });

  it("writeFeed: reported mode only for manual enabled sources", () => {
    const dir = makeTmpDir("pow-feed-rep");
    writeFeed(
      dir,
      [input({}), input({}, { source: { ...AUTO.snowbird(), id: 55, status: "enabled" } })],
      utc(2026, 12, 2, 0),
    );
    assert.deepEqual(readdirSync(dir).sort(), ["101.json", "index.json"]);
  });
});

describe("display recorder: §4.8 one source failing never stops the others", () => {
  for (const how of ["throws", "rejects"] as const)
    it(`a fetcher that ${how} for Whistler still lets Snowbird's feed be written`, async () => {
      const r = rig([101, 117], [], utc(2026, 12, 1, 12, 45));
      const sb = snowbirdSnapshot("2026-12-01 05:30:00", "3", 0);
      const inner = r.fetcher.get.bind(r.fetcher);
      r.fetcher.get = (req, hosts) => {
        if (req.url.includes("whistlerblackcomb")) {
          if (how === "throws") throw new Error("boom");
          return Promise.reject(new Error("boom"));
        }
        return inner(req, hosts);
      };
      r.serve.fn = () => sb;
      const t = await r.rec.tick();
      assert.ok(t.fetched.some((f) => f.source_id === 117 && !f.ok && f.fetch_id === null));
      assert.ok(t.fetched.some((f) => f.source_id === 101 && f.ok));
      assert.ok(t.feeds.includes(101));
      assert.equal((r.feed(101).latest as { mm: number }).mm, 76);
      r.rec.close();
    });
});
