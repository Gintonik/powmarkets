// Milestone C, feed.ts: the display feed (docs/oracle.md §13.3, §16 "Feed", O18, O23). Exact JSON shape (no extra
// keys), the latest-value vote, locked/disagree/pending/missing at their boundaries (day_end + 36 h ± 1 ms),
// markets kept while open or final within 14 days, the 40/200-character and 10-note limits, the 256 KiB cap
// trimmed in the stated order, the last_error_kind mapping, and the atomic write (temp, fsync, rename; a crash
// before the rename leaves the old file intact). Display only: nothing here is read back by the oracle.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  FEED_FINAL_KEEP_MS,
  FEED_MAX_BYTES,
  FEED_MISSING_AFTER_MS,
  FEED_NOTES_PER_MARKET,
  FEED_NOTE_MAX,
  FEED_TEXT_MAX,
  errorKind,
  indexText,
  sourceFeedText,
  writeFeed,
  type FeedMarket,
  type FeedSourceInput,
  type SignerLatest,
  type SignerView,
} from "../../../src/feed.ts";
import type { SourceEntry } from "../../../src/sources.ts";
import { HOUR, alta, sec, snowbird, utc } from "../../helpers/checker.ts";
import { installOfflineFetch } from "../../helpers/readers.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

const NOW = utc(2026, 12, 3, 12);
// Snowbird days (label end, 05:30 America/Denver): 1 Dec ends 12:30Z on 1 Dec, … 3 Dec ends 12:30Z on 3 Dec.
const WS = sec(utc(2026, 11, 30, 12, 30));
const WE = sec(utc(2026, 12, 3, 12, 30));
const dayEnd = (d: number): number => utc(2026, 12, d, 12, 30);

const SRC = (): SourceEntry => snowbird({ status: "enabled" });
const latest = (over: Partial<SignerLatest> = {}): SignerLatest => ({
  day: "2026-12-01",
  mm: 76,
  unit: "in",
  digits_text: "3",
  period: "24h",
  stamp_as_printed: "2026-12-01 05:30:00",
  stamp_utc_ms: utc(2026, 12, 1, 12, 30),
  fetched_at_ms: utc(2026, 12, 1, 12, 45),
  parse_ok: true,
  ...over,
});
type Pins = Record<string, Record<string, number>>;
const toMap = (p: Pins): Map<string, Map<string, number>> =>
  new Map(Object.entries(p).map(([m, d]) => [m, new Map(Object.entries(d))]));
const signer = (index: number, pins: Pins = {}, over: Partial<SignerView> = {}): SignerView => ({
  index,
  latest: latest(),
  last_success_at_ms: utc(2026, 12, 3, 11),
  last_failure: null,
  last_checked_at_ms: utc(2026, 12, 3, 11),
  pins: toMap(pins),
  ...over,
});
const mkt = (over: Partial<FeedMarket> = {}): FeedMarket => ({
  market: "Mkt1",
  market_id: 123n,
  status: "Trading",
  window_start: WS,
  window_end: WE,
  final_seen_at_ms: null,
  notes: [],
  ...over,
});
const input = (over: Partial<FeedSourceInput> = {}): FeedSourceInput => ({
  source: SRC(),
  display: { name: "Snowbird", place: "Little Cottonwood Canyon", region: "Rockies" },
  learned: { median_min: 345 },
  signers: [signer(0), signer(1), signer(2)],
  markets: [],
  powscout: null,
  ...over,
});
const feed = (i: FeedSourceInput, now = NOW): Record<string, unknown> =>
  JSON.parse(sourceFeedText(i, now)) as Record<string, unknown>;
type Day = { day: string; mm: number | null; agreeing_checkers: number; status: string };
const marketDays = (f: Record<string, unknown>, m = "Mkt1"): Day[] =>
  ((f.pins_by_market as Record<string, { days: Day[] }>)[m] as { days: Day[] }).days;

describe("feed: constants", () => {
  it("256 KiB, 40, 200, 10, 14 d, 36 h", () => {
    assert.equal(FEED_MAX_BYTES, 262_144);
    assert.equal(FEED_TEXT_MAX, 40);
    assert.equal(FEED_NOTE_MAX, 200);
    assert.equal(FEED_NOTES_PER_MARKET, 10);
    assert.equal(FEED_FINAL_KEEP_MS, 1_209_600_000);
    assert.equal(FEED_MISSING_AFTER_MS, 129_600_000);
  });
});

describe("feed: the exact §13.3 shape", () => {
  it("golden: every key, in order, no whitespace, no final newline", () => {
    const i = input({
      signers: [
        signer(0, { Mkt1: { "2026-12-01": 76, "2026-12-02": 50, "2026-12-03": 25 } }),
        signer(1, { Mkt1: { "2026-12-01": 76, "2026-12-02": 51 } }),
        signer(2, { Mkt1: { "2026-12-01": 76 } }),
      ],
      markets: [mkt({ notes: ["day 2026-12-02 from backup source 8"] })],
      powscout: { value_mm: 254, value_text: "25 cm", at_ms: utc(2026, 12, 3, 10) },
    });
    const expected = {
      v: 1,
      display_only: true,
      source_id: 101,
      generated_at: "2026-12-03T12:00:00Z",
      latest: {
        day: "2026-12-01",
        mm: 76,
        value_text: "7 cm (3 in)",
        period: "24h",
        stamp_as_printed: "2026-12-01 05:30:00",
        stamp_utc: "2026-12-01T12:30:00Z",
        fetched_at: "2026-12-01T12:45:00Z",
        parse_ok: true,
        checkers_agreeing: 3,
      },
      last_error_kind: null,
      last_checked_at: "2026-12-03T11:00:00Z",
      typical_update_local: "05:45",
      tz: "America/Denver",
      pins_by_market: {
        Mkt1: {
          market_id: "123",
          days: [
            { day: "2026-12-01", mm: 76, agreeing_checkers: 3, status: "locked" },
            { day: "2026-12-02", mm: null, agreeing_checkers: 1, status: "disagree" },
            { day: "2026-12-03", mm: null, agreeing_checkers: 1, status: "pending" },
          ],
          total_mm_agreed: 76,
          notes: ["day 2026-12-02 from backup source 8"],
        },
      },
      powscout: { value_mm: 254, value_text: "25 cm", at: "2026-12-03T10:00:00Z" },
    };
    assert.equal(sourceFeedText(i, NOW), JSON.stringify(expected));
  });

  it("times are UTC, seconds truncated, with a Z", () => {
    const f = feed(
      input({ signers: [signer(0, {}, { last_checked_at_ms: utc(2026, 12, 3, 11) + 59_999 })] }),
      NOW + 999,
    );
    assert.equal(f.generated_at, "2026-12-03T12:00:00Z");
    assert.equal(f.last_checked_at, "2026-12-03T11:00:59Z");
  });

  it("nulls: no latest, no learned window, nobody checked, no powscout", () => {
    const f = feed(
      input({
        learned: null,
        signers: [0, 1, 2].map((i) =>
          signer(i, {}, { latest: null, last_checked_at_ms: null, last_success_at_ms: null }),
        ),
      }),
    );
    assert.equal(f.latest, null);
    assert.equal(f.typical_update_local, null);
    assert.equal(f.last_checked_at, null);
    assert.equal(f.powscout, null);
    assert.deepEqual(f.pins_by_market, {});
    assert.deepEqual(Object.keys(f), [
      "v",
      "display_only",
      "source_id",
      "generated_at",
      "latest",
      "last_error_kind",
      "last_checked_at",
      "typical_update_local",
      "tz",
      "pins_by_market",
      "powscout",
    ]);
  });

  it("typical_update_local is HH:MM, zero-padded", () => {
    assert.equal(feed(input({ learned: { median_min: 5 } })).typical_update_local, "00:05");
    assert.equal(feed(input({ learned: { median_min: 1439 } })).typical_update_local, "23:59");
  });

  it("a series value (Alta) has null stamps", () => {
    const f = feed(
      input({
        source: alta({ status: "enabled" }),
        signers: [0, 1, 2].map((i) =>
          signer(
            i,
            {},
            {
              latest: latest({
                day: "2026-11-29",
                mm: 101,
                digits_text: "4",
                period: "day",
                stamp_as_printed: null,
                stamp_utc_ms: null,
              }),
            },
          ),
        ),
      }),
    );
    const l = f.latest as Record<string, unknown>;
    assert.equal(l.stamp_as_printed, null);
    assert.equal(l.stamp_utc, null);
    assert.equal(l.period, "day");
    assert.equal(l.value_text, "10 cm (4 in)");
  });
});

describe("feed: latest (most signers; tie → lowest index)", () => {
  const A = latest();
  const B = latest({ mm: 101, digits_text: "4" });
  const C = latest({ day: "2026-12-02", mm: 0, digits_text: "0" });
  const pick = (ls: (SignerLatest | null)[]): Record<string, unknown> | null =>
    feed(input({ signers: ls.map((l, i) => signer(i, {}, { latest: l })) })).latest as Record<
      string,
      unknown
    > | null;

  it("(A, A, B) → A, 2 agreeing", () => {
    const l = pick([A, B, A])!;
    assert.equal(l.mm, 76);
    assert.equal(l.checkers_agreeing, 2);
  });
  it("(A, B, C) → signer 0's, 1 agreeing", () => {
    const l = pick([B, A, C])!;
    assert.equal(l.mm, 101);
    assert.equal(l.checkers_agreeing, 1);
  });
  it("(null, B, C) → signer 1's", () => {
    assert.equal(pick([null, C, B])!.day, "2026-12-02");
  });
  it("the fields come from the lowest index holding the winner", () => {
    const l = pick([
      B,
      latest({ fetched_at_ms: utc(2026, 12, 1, 13) }),
      latest({ fetched_at_ms: utc(2026, 12, 1, 14) }),
    ])!;
    assert.equal(l.mm, 76);
    assert.equal(l.fetched_at, "2026-12-01T13:00:00Z");
  });
  it("same day, other mm is another candidate (exact pair)", () => {
    const l = pick([A, latest({ mm: 77 }), latest({ mm: 77 })])!;
    assert.equal(l.mm, 77);
    assert.equal(l.checkers_agreeing, 2);
  });
  it("value_text: cm sources print cm only, floor(mm / 10)", () => {
    const cm = snowbird({ status: "enabled", units: "cm" });
    const f = feed(
      input({
        source: cm,
        signers: [signer(0, {}, { latest: latest({ unit: "cm", mm: 259, digits_text: "25.9" }) })],
      }),
    );
    assert.equal((f.latest as Record<string, unknown>).value_text, "25 cm");
    const g = feed(
      input({
        source: cm,
        signers: [signer(0, {}, { latest: latest({ unit: "cm", mm: 9, digits_text: "0.9" }) })],
      }),
    );
    assert.equal((g.latest as Record<string, unknown>).value_text, "0 cm");
  });
  it("stamp_as_printed of 41 characters is cut to 40; 40 stays", () => {
    const s41 = "Updated November 30, 2026 at 2:01 PM PST!";
    assert.equal(s41.length, 41);
    const f = feed(
      input({ signers: [signer(0, {}, { latest: latest({ stamp_as_printed: s41 }) })] }),
    );
    assert.equal((f.latest as Record<string, unknown>).stamp_as_printed, s41.slice(0, 40));
    const g = feed(
      input({
        signers: [signer(0, {}, { latest: latest({ stamp_as_printed: s41.slice(0, 40) }) })],
      }),
    );
    assert.equal((g.latest as Record<string, unknown>).stamp_as_printed, s41.slice(0, 40));
  });
});

describe("feed: last_error_kind", () => {
  it("errorKind maps every kind (§13.3)", () => {
    const at = NOW;
    assert.equal(errorKind({ at_ms: at, fetch_error: "robots" }), "robots");
    for (const e of [
      "timeout",
      "network",
      "address",
      "too_large",
      "redirect",
      "host",
      "scheme",
    ] as const)
      assert.equal(errorKind({ at_ms: at, fetch_error: e }), "http", e);
    assert.equal(errorKind({ at_ms: at, status: 503 }), "http");
    assert.equal(errorKind({ at_ms: at, parse: { error: "http", detail: "status 404" } }), "http");
    assert.equal(
      errorKind({ at_ms: at, parse: { error: "schema", detail: "bot_wall: challenge page" } }),
      "bot_wall",
    );
    assert.equal(
      errorKind({ at_ms: at, parse: { error: "date", detail: "stale_stamp: 49 h old" } }),
      "stale_stamp",
    );
    assert.equal(
      errorKind({ at_ms: at, parse: { error: "date", detail: "future stamp" } }),
      "date",
    );
    for (const e of ["schema", "units", "range", "format", "empty"] as const)
      assert.equal(errorKind({ at_ms: at, parse: { error: e, detail: "x" } }), "schema", e);
  });

  it("only a failure strictly newer than every success counts", () => {
    const fail = { at_ms: utc(2026, 12, 3, 11, 30), fetch_error: "timeout" as const };
    const withFail = (succ: number): unknown =>
      feed(
        input({
          signers: [
            signer(0, {}, { last_failure: fail, last_success_at_ms: utc(2026, 12, 3, 9) }),
            signer(1, {}, { last_success_at_ms: succ }),
          ],
        }),
      ).last_error_kind;
    assert.equal(withFail(utc(2026, 12, 3, 11)), "http");
    assert.equal(withFail(fail.at_ms), null);
    assert.equal(withFail(fail.at_ms + 1), null);
  });

  it("the newest failure across signers decides the kind", () => {
    const f = feed(
      input({
        signers: [
          signer(
            0,
            {},
            {
              last_success_at_ms: utc(2026, 12, 3, 8),
              last_failure: { at_ms: utc(2026, 12, 3, 10), fetch_error: "robots" },
            },
          ),
          signer(
            1,
            {},
            {
              last_success_at_ms: utc(2026, 12, 3, 8),
              last_failure: {
                at_ms: utc(2026, 12, 3, 11),
                parse: { error: "date", detail: "stale_stamp: x" },
              },
            },
          ),
        ],
      }),
    );
    assert.equal(f.last_error_kind, "stale_stamp");
  });
});

describe("feed: pins_by_market day status", () => {
  const D3 = "2026-12-03";
  const with3 = (p: [number | null, number | null, number | null], now: number): Day => {
    const signers = p.map((v, i) => signer(i, v === null ? {} : { Mkt1: { [D3]: v } }));
    return marketDays(feed(input({ signers, markets: [mkt()] }), now))[2]!;
  };
  const T = dayEnd(3) + 2 * HOUR;

  it("locked: two or three equal values", () => {
    assert.deepEqual(with3([25, 25, 25], T), {
      day: D3,
      mm: 25,
      agreeing_checkers: 3,
      status: "locked",
    });
    assert.deepEqual(with3([25, 30, 25], T), {
      day: D3,
      mm: 25,
      agreeing_checkers: 2,
      status: "locked",
    });
    assert.deepEqual(with3([null, 0, 0], T), {
      day: D3,
      mm: 0,
      agreeing_checkers: 2,
      status: "locked",
    });
  });
  it("disagree: two or more pinned, no two equal", () => {
    assert.deepEqual(with3([25, 30, null], T), {
      day: D3,
      mm: null,
      agreeing_checkers: 1,
      status: "disagree",
    });
    assert.deepEqual(with3([25, 30, 35], T), {
      day: D3,
      mm: null,
      agreeing_checkers: 1,
      status: "disagree",
    });
  });
  it("pending / missing at day_end + 36 h (exact boundary, ± 1 ms)", () => {
    const edge = dayEnd(3) + FEED_MISSING_AFTER_MS;
    assert.deepEqual(with3([25, null, null], edge - 1), {
      day: D3,
      mm: null,
      agreeing_checkers: 1,
      status: "pending",
    });
    assert.deepEqual(with3([25, null, null], edge), {
      day: D3,
      mm: null,
      agreeing_checkers: 1,
      status: "missing",
    });
    assert.deepEqual(with3([null, null, null], edge - 1), {
      day: D3,
      mm: null,
      agreeing_checkers: 0,
      status: "pending",
    });
    assert.deepEqual(with3([null, null, null], edge + 1), {
      day: D3,
      mm: null,
      agreeing_checkers: 0,
      status: "missing",
    });
    assert.equal(with3([25, 25, null], edge + 1).status, "locked");
    assert.equal(with3([25, 26, null], edge + 1).status, "disagree");
  });
  it("total_mm_agreed sums the locked days only; days follow the window", () => {
    const signers = [
      signer(0, { Mkt1: { "2026-12-01": 76, "2026-12-02": 50, "2026-12-03": 25 } }),
      signer(1, { Mkt1: { "2026-12-01": 76, "2026-12-02": 50, "2026-12-03": 26 } }),
      signer(2, { Mkt1: { "2026-11-30": 999 } }),
    ];
    const f = feed(input({ signers, markets: [mkt()] }), dayEnd(3) + HOUR);
    const m = (f.pins_by_market as Record<string, { total_mm_agreed: number; days: Day[] }>).Mkt1!;
    assert.equal(m.total_mm_agreed, 126);
    assert.deepEqual(
      m.days.map((d) => d.day),
      ["2026-12-01", "2026-12-02", "2026-12-03"],
    );
  });
});

describe("feed: which markets (open, or final within 14 days)", () => {
  const keys = (ms: FeedMarket[], now = NOW): string[] =>
    Object.keys(feed(input({ markets: ms }), now).pins_by_market as object);

  it("Created, Trading, Proposed, Disputed are listed, keyed by address ascending", () => {
    const ms = ["Trading", "Created", "Disputed", "Proposed"].map((st, i) =>
      mkt({ market: `M${4 - i}`, status: st, market_id: BigInt(i) }),
    );
    assert.deepEqual(keys(ms), ["M1", "M2", "M3", "M4"]);
  });
  it("a final market at 14 d − 1 s and exactly 14 d is listed, at 14 d + 1 s it is not", () => {
    const f = (age: number): FeedMarket =>
      mkt({ status: "Finalized", final_seen_at_ms: NOW - age });
    assert.deepEqual(keys([f(FEED_FINAL_KEEP_MS - 1000)]), ["Mkt1"]);
    assert.deepEqual(keys([f(FEED_FINAL_KEEP_MS)]), ["Mkt1"]);
    assert.deepEqual(keys([f(FEED_FINAL_KEEP_MS + 1000)]), []);
  });
  it("a market with an unknown status and not final is not listed", () => {
    assert.deepEqual(keys([mkt({ status: "Weird" })]), []);
  });
});

describe("feed: notes and powscout", () => {
  it("11 notes → the newest 10; a 201-character note is cut to 200", () => {
    const notes = Array.from({ length: 11 }, (_, i) => `note ${i}`);
    const f = feed(input({ markets: [mkt({ notes })] }));
    assert.deepEqual(
      (f.pins_by_market as Record<string, { notes: string[] }>).Mkt1!.notes,
      notes.slice(1),
    );
    const long = "n".repeat(201);
    const g = feed(input({ markets: [mkt({ notes: [long, "x".repeat(200)] })] }));
    assert.deepEqual((g.pins_by_market as Record<string, { notes: string[] }>).Mkt1!.notes, [
      "n".repeat(200),
      "x".repeat(200),
    ]);
  });
  it("powscout: kept up to 14 days old; value_text cut to 40", () => {
    const p = (age: number, text = "10 in") => ({
      value_mm: 254,
      value_text: text,
      at_ms: NOW - age,
    });
    assert.notEqual(feed(input({ powscout: p(FEED_FINAL_KEEP_MS) })).powscout, null);
    assert.equal(feed(input({ powscout: p(FEED_FINAL_KEEP_MS + 1) })).powscout, null);
    const t41 = "a".repeat(41);
    const f = feed(input({ powscout: p(HOUR, t41) }));
    assert.deepEqual(f.powscout, {
      value_mm: 254,
      value_text: "a".repeat(40),
      at: "2026-12-03T11:00:00Z",
    });
  });
});

describe("feed: the 256 KiB cap", () => {
  const notes10 = (tag: string): string[] =>
    Array.from({ length: 10 }, (_, i) => `${tag}-${i}-`.padEnd(200, "z"));
  const pad = (n: number): string => String(n).padStart(4, "0");

  it("final markets go first, oldest final_seen_at first; open markets all stay", () => {
    const finals = Array.from({ length: 60 }, (_, i) =>
      mkt({
        market: `F${pad(i)}`,
        status: "Finalized",
        final_seen_at_ms: NOW - (60 - i) * HOUR,
        notes: notes10(`f${i}`),
      }),
    );
    const opens = Array.from({ length: 60 }, (_, i) =>
      mkt({ market: `O${pad(i)}`, notes: notes10(`o${i}`) }),
    );
    const text = sourceFeedText(input({ markets: [...finals, ...opens] }), NOW);
    assert.ok(Buffer.byteLength(text, "utf8") <= FEED_MAX_BYTES);
    const ks = Object.keys((JSON.parse(text) as { pins_by_market: object }).pins_by_market);
    const keptFinals = ks.filter((k) => k.startsWith("F"));
    assert.equal(ks.filter((k) => k.startsWith("O")).length, 60);
    assert.ok(keptFinals.length < 60, "some final markets were dropped");
    // The newest finals survive: the kept ones are exactly the last N.
    assert.deepEqual(
      keptFinals,
      finals.slice(60 - keptFinals.length).map((m) => m.market),
    );
    // Every open market keeps its 10 notes (notes are only cut after the finals are gone).
    const pm = (JSON.parse(text) as { pins_by_market: Record<string, { notes: string[] }> })
      .pins_by_market;
    if (keptFinals.length > 0) for (const k of ks) assert.equal(pm[k]!.notes.length, 10, k);
  });

  it("then the oldest notes, round-robin in market order, until it fits", () => {
    const opens = Array.from({ length: 140 }, (_, i) =>
      mkt({ market: `O${pad(i)}`, notes: notes10(`o${i}`) }),
    );
    const full = JSON.stringify(opens.map((m) => m.notes)).length;
    assert.ok(full > FEED_MAX_BYTES, "the input really is over the cap");
    const text = sourceFeedText(input({ markets: opens }), NOW);
    assert.ok(Buffer.byteLength(text, "utf8") <= FEED_MAX_BYTES);
    const pm = (JSON.parse(text) as { pins_by_market: Record<string, { notes: string[] }> })
      .pins_by_market;
    const counts = opens.map((m) => pm[m.market]!.notes.length);
    assert.equal(Object.keys(pm).length, 140, "no open market is dropped");
    assert.ok(Math.max(...counts) - Math.min(...counts) <= 1, `round-robin: ${counts.join(",")}`);
    for (let i = 1; i < counts.length; i++)
      assert.ok(counts[i]! >= counts[i - 1]!, "earlier markets lose first");
    opens.forEach((m, i) => {
      assert.deepEqual(pm[m.market]!.notes, m.notes.slice(10 - counts[i]!), "oldest dropped");
    });
    // Minimal: one more note would not fit.
    assert.ok(Math.min(...counts) < 10);
  });

  it("a feed that cannot fit throws (nothing is written)", () => {
    const many = Array.from({ length: 2500 }, (_, i) =>
      mkt({ market: `O${pad(i)}`, market_id: BigInt(i) }),
    );
    assert.throws(() => sourceFeedText(input({ markets: many }), NOW));
    const dir = makeTmpDir("pow-feed");
    writeFileSync(join(dir, "101.json"), "old");
    assert.throws(() => {
      writeFeed(dir, [input({ markets: many })], NOW);
    });
    assert.equal(readFileSync(join(dir, "101.json"), "utf8"), "old");
  });
});

describe("feed: writeFeed (atomic, modes, index, O23)", () => {
  it("writes <id>.json and index.json, 0644 in a 0755 directory, no temp left", () => {
    const dir = join(makeTmpDir("pow-feed"), "feed");
    const i = input({ markets: [mkt()] });
    writeFeed(dir, [i], NOW);
    assert.deepEqual(readdirSync(dir).sort(), ["101.json", "index.json"]);
    assert.equal(readFileSync(join(dir, "101.json"), "utf8"), sourceFeedText(i, NOW));
    assert.equal(statSync(dir).mode & 0o777, 0o755);
    assert.equal(statSync(join(dir, "101.json")).mode & 0o777, 0o644);
    assert.equal(statSync(join(dir, "index.json")).mode & 0o777, 0o644);
  });

  it("index.json: exact shape, ascending source_id; manual and retired sources left out", () => {
    const dir = makeTmpDir("pow-feed");
    const a = input({
      source: alta({ status: "enabled" }),
      display: { name: "Alta", place: "Alta", region: "Rockies" },
    });
    const b = input();
    const manual = input({
      source: { ...snowbird({ status: "enabled", id: 5 }), settlement: "manual" },
    });
    const retired = input({ source: snowbird({ status: "retired", id: 6 }) });
    writeFeed(dir, [b, manual, a, retired], NOW);
    assert.deepEqual(readdirSync(dir).sort(), ["100.json", "101.json", "index.json"]);
    const idx = readFileSync(join(dir, "index.json"), "utf8");
    assert.equal(
      idx,
      JSON.stringify({
        v: 1,
        display_only: true,
        generated_at: "2026-12-03T12:00:00Z",
        sources: [
          { source_id: 100, file: "100.json", name: "Alta", place: "Alta", region: "Rockies" },
          {
            source_id: 101,
            file: "101.json",
            name: "Snowbird",
            place: "Little Cottonwood Canyon",
            region: "Rockies",
          },
        ],
      }),
    );
    assert.equal(indexText([b, manual, a, retired], NOW), idx);
  });

  it("a crash between the temp write and the rename leaves the old file byte-identical", () => {
    const dir = makeTmpDir("pow-feed");
    writeFeed(dir, [input()], NOW);
    const before = readFileSync(join(dir, "101.json"));
    const later = input({ markets: [mkt()] });
    const seen: { tmp?: string; fin?: string } = {};
    assert.throws(() => {
      writeFeed(dir, [later], NOW + HOUR, {
        beforeRename: (tmp, fin) => {
          seen.tmp = tmp;
          seen.fin = fin;
          throw new Error("crash");
        },
      });
    });
    assert.equal(seen.fin, join(dir, "101.json"));
    assert.equal(join(seen.tmp ?? "/", ".."), dir, "the temp file is in the same directory");
    assert.notEqual(seen.tmp, seen.fin);
    assert.deepEqual(readFileSync(join(dir, "101.json")), before);
    writeFeed(dir, [later], NOW + HOUR);
    assert.equal(readFileSync(join(dir, "101.json"), "utf8"), sourceFeedText(later, NOW + HOUR));
  });
});
