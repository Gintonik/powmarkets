// Milestone C, settle.ts: the observation for a market (docs/oracle.md §4.2), the canonical series and
// raw_data_hash (§4.3, SPEC.md §6.3, POWOBS/1 and /2), equal observations (§4.4), signers that saw different
// first snapshots (§4.5), the D22 named backup with its lock time + 12 h rule (§4.7, O16), missing data and the
// 72 h cutoff (§5, O3). Golden bytes are written out here by hand; every hash is computed in this file with
// node:crypto, never by the module under test. Scenario tests replay the real recorded fixtures through
// archive.ts, the released engines and pins.ts (TEST-CONTRACT.md "Milestone C").
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { seriesText } from "../../../src/admin/shared.ts";
import { openPinStore, type Pin, type PinStore } from "../../../src/pins.ts";
import { NO_DATA_TIMEOUT_MS } from "../../../src/schedule.ts";
import {
  BACKUP_GRACE_MS,
  dayValue,
  lockTimeMs,
  observe,
  sameObservation,
  type MarketSpec,
  type Observation,
  type ObserveResult,
  type PinLookup,
} from "../../../src/settle.ts";
import type { RawResponse } from "../../../src/adapter.ts";
import type { Archive } from "../../../src/archive.ts";
import type { SourceEntry } from "../../../src/sources.ts";
import {
  DAY,
  HOUR,
  MINUTE,
  RULES_HASH,
  RULES_HEX,
  WHISTLER_REC,
  again,
  davSnapshot,
  freshArchive,
  sec,
  snap,
  snowbird,
  snowbirdSnapshot,
  utc,
  whistler,
  whistlerSnapshot,
  zer,
  zerBackup,
  zerSnapshot,
} from "../../helpers/checker.ts";
import { installOfflineFetch } from "../../helpers/readers.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

const sha = (s: string): string =>
  createHash("sha256").update(Buffer.from(s, "utf8")).digest("hex");

// ZER (id 200): day D = [D 06:00Z, D+1 06:00Z). Window 17–20 Nov 2026 (four days).
const WS = sec(utc(2026, 11, 17, 6));
const WE = sec(utc(2026, 11, 21, 6));
const END = (d: number): number => utc(2026, 11, d + 1, 6); // day_end of 2026-11-<d>
const MARKET = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";

function market(over: Partial<MarketSpec> = {}): MarketSpec {
  return {
    market: MARKET,
    primary: zer(),
    backup: null,
    rulesHash: RULES_HASH,
    rules: "v2",
    thresholdMm: 120,
    windowStart: WS,
    windowEnd: WE,
    ...over,
  };
}
const v3 = (over: Partial<MarketSpec> = {}): MarketSpec =>
  market({ primary: zer({ backup_id: 202 }), backup: zerBackup(), rules: "v3", ...over });

/** A pin whose slot instant (and ingest time) is `slot_ms` (§4.8: the backup deadline compares the slot). */
// §19.7a item 2: these are series-feed pins (ZER, DAV), so confirmed_slot_ms = slot_ms (§19.1b).
function P(source_id: number, day: string, mm: number, fetch_id = 1, slot_ms = 0): Pin {
  return {
    confirmed_slot_ms: slot_ms,
    source_id,
    day,
    mm,
    fetch_id,
    body_sha256: "ab".repeat(32),
    parser_id: "meteoswiss-nime@1#000000000000",
    pinned_at_ms: slot_ms,
    after_gap: false,
    slot_ms,
    bodies: ["ab".repeat(32)],
  };
}
/** §19.7a item 2: every primary slot up to the deadline has been processed (primary_closed true). */
const lookup = (pins: Pin[]): PinLookup => ({
  get: (s: number, d: string) => pins.find((p) => p.source_id === s && p.day === d),
  primaryClosed: () => true,
});
/** A real pin store seen through a scheduler whose primary slots are all processed. */
const closed = (store: PinStore): PinLookup => ({
  get: (s: number, d: string) => store.get(s, d),
  primaryClosed: () => true,
});
/** The real ZER values of the window, pinned on time (fetch ids 11…14). */
const ZER_PINS = (): Pin[] => [
  P(200, "2026-11-17", 10, 11, END(17) + 150 * MINUTE),
  P(200, "2026-11-18", 20, 12, END(18) + 150 * MINUTE),
  P(200, "2026-11-19", 100, 13, END(19) + 150 * MINUTE),
  P(200, "2026-11-20", 60, 14, END(20) + 150 * MINUTE),
];

function obs(r: ObserveResult): Observation {
  if (r.observation === null) assert.fail(`expected an observation, got reason ${r.reason}`);
  return r.observation;
}
function none(r: ObserveResult, reason: string): void {
  assert.equal(r.observation, null, `expected no observation (${reason})`);
  assert.equal(r.reason, reason);
}

describe("settle: constants", () => {
  it("72 h (exported once, by schedule.ts) and 12 h", () => {
    assert.equal(NO_DATA_TIMEOUT_MS, 259_200_000);
    assert.equal(BACKUP_GRACE_MS, 43_200_000);
  });
});

describe("settle: golden POWOBS/1 and POWOBS/2 bytes (SPEC §6.3, §4.3)", () => {
  const NOW = utc(2026, 11, 21, 9);

  it("POWOBS/1, early YES: the series stops at the cut, hash = sha256(text)", () => {
    const o = obs(observe(market(), lookup(ZER_PINS()), NOW));
    const golden =
      "POWOBS/1\n" +
      "source_id=200\n" +
      `rules_hash=${RULES_HEX}\n` +
      "2026-11-17,10\n" +
      "2026-11-18,20\n" +
      "2026-11-19,100\n";
    assert.equal(o.series_text, golden);
    assert.equal(o.raw_data_hash, sha(golden));
    assert.match(o.raw_data_hash, /^[0-9a-f]{64}$/);
    assert.equal(o.outcome, 0);
    assert.equal(o.value_mm, 130);
    assert.equal(o.observed_until, sec(END(19)));
    assert.deepEqual(o.days, [
      { day: "2026-11-17", mm: 10, source_id: 200, fetch_id: 11 },
      { day: "2026-11-18", mm: 20, source_id: 200, fetch_id: 12 },
      { day: "2026-11-19", mm: 100, source_id: 200, fetch_id: 13 },
    ]);
    assert.deepEqual(o.fetch_ids, [11, 12, 13]);
  });

  it("POWOBS/1, NO: every window day, observed_until = window_end", () => {
    const o = obs(observe(market({ thresholdMm: 1000 }), lookup(ZER_PINS()), NOW));
    const golden =
      "POWOBS/1\n" +
      "source_id=200\n" +
      `rules_hash=${RULES_HEX}\n` +
      "2026-11-17,10\n" +
      "2026-11-18,20\n" +
      "2026-11-19,100\n" +
      "2026-11-20,60\n";
    assert.equal(o.series_text, golden);
    assert.equal(o.raw_data_hash, sha(golden));
    assert.equal(o.outcome, 1);
    assert.equal(o.value_mm, 190);
    assert.equal(o.observed_until, WE);
    assert.deepEqual(o.fetch_ids, [11, 12, 13, 14]);
  });

  it("POWOBS/2: each day line names its source; source_id= stays the primary", () => {
    const pins = ZER_PINS().filter((p) => p.day !== "2026-11-18");
    pins.push(P(202, "2026-11-18", 30, 21, END(18) + 3 * HOUR));
    const o = obs(observe(v3(), lookup(pins), NOW));
    const golden =
      "POWOBS/2\n" +
      "source_id=200\n" +
      `rules_hash=${RULES_HEX}\n` +
      "2026-11-17,10,200\n" +
      "2026-11-18,30,202\n" +
      "2026-11-19,100,200\n";
    assert.equal(o.series_text, golden);
    assert.equal(o.raw_data_hash, sha(golden));
    assert.equal(o.value_mm, 140);
    assert.deepEqual(o.fetch_ids, [11, 13, 21]);
  });

  it("POWOBS/2 even when every day came from the primary (v3 market)", () => {
    const o = obs(observe(v3({ thresholdMm: 1000 }), lookup(ZER_PINS()), NOW));
    const golden =
      "POWOBS/2\n" +
      "source_id=200\n" +
      `rules_hash=${RULES_HEX}\n` +
      "2026-11-17,10,200\n" +
      "2026-11-18,20,200\n" +
      "2026-11-19,100,200\n" +
      "2026-11-20,60,200\n";
    assert.equal(o.series_text, golden);
    assert.equal(o.raw_data_hash, sha(golden));
  });

  it("admin/shared.ts seriesText gives the same hand-written golden bytes (not compared with settle)", () => {
    // Both are checked against the literal golden, so a shared helper cannot make this pass by construction.
    const golden1 =
      "POWOBS/1\nsource_id=200\n" +
      `rules_hash=${RULES_HEX}\n` +
      "2026-11-17,10\n2026-11-18,20\n2026-11-19,100\n";
    const admin = seriesText({
      format: "POWOBS/1",
      sourceId: 200,
      rulesHash: RULES_HASH,
      days: [
        { day: "2026-11-17", mm: 10, sourceId: 200 },
        { day: "2026-11-18", mm: 20, sourceId: 200 },
        { day: "2026-11-19", mm: 100, sourceId: 200 },
      ],
    });
    assert.equal(admin, golden1);
    assert.equal(obs(observe(market(), lookup(ZER_PINS()), NOW)).series_text, golden1);
  });

  it("goldens against hashes computed by sha256sum (independent of node:crypto)", () => {
    // printf '<text>' | sha256sum, run on pow-dev for the two goldens above.
    const o1 = obs(observe(market(), lookup(ZER_PINS()), NOW));
    assert.equal(
      o1.raw_data_hash,
      "e870e9bf77b866d97af7ae4c2a4705026a30bfc5a3040515aec87c35a68ee7bd",
    );
    const pins = ZER_PINS().filter((p) => p.day !== "2026-11-18");
    pins.push(P(202, "2026-11-18", 30, 21, END(18) + 3 * HOUR));
    const o2 = obs(observe(v3(), lookup(pins), NOW));
    assert.equal(
      o2.raw_data_hash,
      "d8ca282be893c093d201de0c96bca5b2796e2eaa101e3cc9b93a3ecae6453398",
    );
  });

  it("LF only, one final LF, no trailing spaces, lowercase hex", () => {
    const hash = new Uint8Array(32).fill(0xab);
    const o = obs(observe(market({ rulesHash: hash }), lookup(ZER_PINS()), NOW));
    assert.ok(!o.series_text.includes("\r"));
    assert.ok(o.series_text.endsWith("\n") && !o.series_text.endsWith("\n\n"));
    for (const line of o.series_text.split("\n")) assert.equal(line, line.trimEnd());
    assert.ok(o.series_text.includes(`rules_hash=${"ab".repeat(32)}\n`));
  });

  it("a different rules hash gives a different raw_data_hash", () => {
    const a = obs(observe(market(), lookup(ZER_PINS()), NOW));
    const b = obs(observe(market({ rulesHash: new Uint8Array(32) }), lookup(ZER_PINS()), NOW));
    assert.notEqual(a.raw_data_hash, b.raw_data_hash);
    assert.equal(b.raw_data_hash, sha(b.series_text));
  });
});

describe("settle: §4.2 YES / NO / nothing", () => {
  const NOW = utc(2026, 11, 22, 0);

  it("YES exactly at the threshold (S ≥ threshold)", () => {
    const o = obs(observe(market({ thresholdMm: 130 }), lookup(ZER_PINS()), NOW));
    assert.equal(o.outcome, 0);
    assert.equal(o.value_mm, 130);
    assert.equal(o.observed_until, sec(END(19)));
  });

  it("threshold one above a prefix moves the cut to the next day", () => {
    const o = obs(observe(market({ thresholdMm: 131 }), lookup(ZER_PINS()), NOW));
    assert.equal(o.outcome, 0);
    assert.equal(o.value_mm, 190);
    assert.equal(o.observed_until, sec(END(20)));
  });

  it("threshold 1 with a first day of exactly 1 mm → YES on day 1", () => {
    const pins = [P(200, "2026-11-17", 1, 5)];
    const o = obs(observe(market({ thresholdMm: 1 }), lookup(pins), NOW));
    assert.equal(o.outcome, 0);
    assert.equal(o.value_mm, 1);
    assert.equal(o.observed_until, sec(END(17)));
    assert.equal(o.series_text, `POWOBS/1\nsource_id=200\nrules_hash=${RULES_HEX}\n2026-11-17,1\n`);
  });

  it("NO: every day pinned, total one below the threshold", () => {
    const o = obs(observe(market({ thresholdMm: 191 }), lookup(ZER_PINS()), NOW));
    assert.equal(o.outcome, 1);
    assert.equal(o.value_mm, 190);
    assert.equal(o.observed_until, WE);
  });

  it("NO with every day 0 mm (published zeros are values)", () => {
    const pins = ["17", "18", "19", "20"].map((d) => P(200, `2026-11-${d}`, 0));
    const o = obs(observe(market({ thresholdMm: 1 }), lookup(pins), NOW));
    assert.equal(o.outcome, 1);
    assert.equal(o.value_mm, 0);
  });

  it("an unpinned day is never 0: no NO, nothing (O3)", () => {
    const pins = ZER_PINS().filter((p) => p.day !== "2026-11-17");
    none(observe(market({ thresholdMm: 1000 }), lookup(pins), NOW), "incomplete");
  });

  it("an unpinned day before the cut: YES from the pinned days only", () => {
    const pins = ZER_PINS().filter((p) => p.day !== "2026-11-18");
    const o = obs(observe(market({ thresholdMm: 110 }), lookup(pins), NOW));
    assert.equal(o.outcome, 0);
    assert.equal(o.value_mm, 110);
    assert.equal(o.observed_until, sec(END(19)));
    assert.deepEqual(
      o.days.map((d) => d.day),
      ["2026-11-17", "2026-11-19"],
    );
    assert.equal(
      o.series_text,
      `POWOBS/1\nsource_id=200\nrules_hash=${RULES_HEX}\n2026-11-17,10\n2026-11-19,100\n`,
    );
  });

  it("no pins at all → incomplete", () => {
    none(observe(market(), lookup([]), NOW), "incomplete");
  });

  it("pins outside the window never count", () => {
    const pins = [
      P(200, "2026-11-16", 500),
      P(200, "2026-11-21", 500),
      ...ZER_PINS().filter((p) => p.day !== "2026-11-20"),
    ];
    none(observe(market({ thresholdMm: 1000 }), lookup(pins), NOW), "incomplete");
    const o = obs(observe(market({ thresholdMm: 120 }), lookup(pins), NOW));
    assert.equal(o.value_mm, 130);
  });

  it("another source's pins never count for a v2 market (O16)", () => {
    const pins = [...ZER_PINS().filter((p) => p.day !== "2026-11-20"), P(202, "2026-11-20", 60)];
    none(observe(market({ thresholdMm: 1000 }), lookup(pins), NOW), "incomplete");
  });

  it("YES is fixed at the earliest cut: more later pins give the same report", () => {
    const fewer = ZER_PINS().slice(0, 3);
    const a = obs(observe(market(), lookup(fewer), NOW));
    const b = obs(observe(market(), lookup(ZER_PINS()), NOW));
    assert.deepEqual(a, b);
  });

  it("a day counts only once it has ended (observed_until ≤ now)", () => {
    // A rolling report can pin up to 60 min before ends_at (R2b review); the report needs observed_until ≤ now.
    none(observe(market({ thresholdMm: 1000 }), lookup(ZER_PINS()), END(20) - 1), "incomplete");
    assert.equal(
      obs(observe(market({ thresholdMm: 1000 }), lookup(ZER_PINS()), END(20))).outcome,
      1,
    );
    none(observe(market(), lookup(ZER_PINS()), END(19) - 1), "incomplete");
    const o = obs(observe(market(), lookup(ZER_PINS()), END(19)));
    assert.equal(o.observed_until, sec(END(19)));
  });
});

describe("settle: refusals (§5 72 h, O7 unmappable, O23 manual)", () => {
  it("too_late from exactly window_end + 72 h; 1 ms before still observes", () => {
    const cutoff = utc(2026, 11, 24, 6);
    assert.equal(cutoff, Number(WE) * 1000 + NO_DATA_TIMEOUT_MS);
    assert.equal(obs(observe(market(), lookup(ZER_PINS()), cutoff - 1)).outcome, 0);
    none(observe(market(), lookup(ZER_PINS()), cutoff), "too_late");
    none(observe(market({ thresholdMm: 1000 }), lookup(ZER_PINS()), cutoff + DAY), "too_late");
    none(observe(market({ thresholdMm: 1000 }), lookup([]), cutoff), "too_late");
  });

  it("a window that is not a union of measuring days → unmappable", () => {
    const t = utc(2026, 11, 17, 7); // before every 72 h cutoff below
    none(observe(market({ windowStart: WS + 1n }), lookup(ZER_PINS()), t), "unmappable");
    none(observe(market({ windowEnd: WE - 3600n }), lookup(ZER_PINS()), t), "unmappable");
    none(observe(market({ windowEnd: WS }), lookup(ZER_PINS()), t), "unmappable");
  });

  it("a window longer than 400 days → unmappable (windowDays throws)", () => {
    const m = market({ windowEnd: WS + 401n * 86400n });
    none(observe(m, lookup(ZER_PINS()), END(20)), "unmappable");
  });

  it("a manual primary or backup → unknown_source (O23)", () => {
    const manual = { ...zer(), settlement: "manual" as const };
    delete (manual as Partial<SourceEntry>).parser;
    none(observe(market({ primary: manual }), lookup(ZER_PINS()), END(20)), "unknown_source");
    const manualBackup = { ...zerBackup(), settlement: "manual" as const };
    delete (manualBackup as Partial<SourceEntry>).parser;
    none(observe(v3({ backup: manualBackup }), lookup(ZER_PINS()), END(20)), "unknown_source");
  });
});

describe("settle: equal observations (§4.4, O19)", () => {
  const NOW = utc(2026, 11, 22, 0);
  it("fetch ids may differ between signers; the four fields decide", () => {
    const other = ZER_PINS().map((p) => ({ ...p, fetch_id: p.fetch_id + 100, pinned_at_ms: 1 }));
    const a = obs(observe(market(), lookup(ZER_PINS()), NOW));
    const b = obs(observe(market(), lookup(other), NOW));
    assert.notDeepEqual(a.fetch_ids, b.fetch_ids);
    assert.equal(sameObservation(a, b), true);
  });
  it("exact equality, never a tolerance: 1 mm apart is not equal", () => {
    const other = ZER_PINS().map((p) => (p.day === "2026-11-17" ? { ...p, mm: 11 } : p));
    const a = obs(observe(market({ thresholdMm: 1000 }), lookup(ZER_PINS()), NOW));
    const b = obs(observe(market({ thresholdMm: 1000 }), lookup(other), NOW));
    assert.equal(sameObservation(a, b), false);
  });
  it("each field on its own breaks equality", () => {
    const a = obs(observe(market(), lookup(ZER_PINS()), NOW));
    assert.equal(sameObservation(a, { ...a, outcome: 1 }), false);
    assert.equal(sameObservation(a, { ...a, value_mm: a.value_mm + 1 }), false);
    assert.equal(sameObservation(a, { ...a, observed_until: a.observed_until + 1n }), false);
    assert.equal(sameObservation(a, { ...a, raw_data_hash: "0".repeat(64) }), false);
    assert.equal(sameObservation(a, { ...a, days: [], fetch_ids: [], series_text: "x" }), true);
  });
});

describe("settle: D22 backup, lock time + 12 h (§4.7, O16)", () => {
  const D = "2026-11-19";
  const LOCK = END(19) + 150 * MINUTE; // ZER publish_lag_min 150
  const DEADLINE = LOCK + 12 * HOUR;

  it("lockTimeMs = day_end + the primary's publish_lag_min", () => {
    assert.equal(lockTimeMs(zer(), D), utc(2026, 11, 20, 8, 30));
    assert.equal(lockTimeMs(zer({ publish_lag_min: 0 }), D), utc(2026, 11, 20, 6));
    assert.equal(lockTimeMs(zer(), "2026-11-17"), utc(2026, 11, 18, 8, 30));
  });

  it("primary pinned exactly at the deadline → primary", () => {
    const pins = [P(200, D, 100, 1, DEADLINE), P(202, D, 70, 2, LOCK)];
    assert.deepEqual(dayValue(v3(), lookup(pins), D, DEADLINE + DAY), {
      day: D,
      mm: 100,
      source_id: 200,
      fetch_id: 1,
    });
  });

  it("primary pinned 1 ms after the deadline → the backup's pin", () => {
    const pins = [P(200, D, 100, 1, DEADLINE + 1), P(202, D, 70, 2, LOCK)];
    assert.deepEqual(dayValue(v3(), lookup(pins), D, DEADLINE + DAY), {
      day: D,
      mm: 70,
      source_id: 202,
      fetch_id: 2,
    });
  });

  it("no primary pin: the backup only once the clock is past the deadline", () => {
    const pins = [P(202, D, 70, 2, LOCK - HOUR)];
    assert.equal(dayValue(v3(), lookup(pins), D, DEADLINE - 1), null);
    assert.equal(dayValue(v3(), lookup(pins), D, DEADLINE), null);
    assert.equal(dayValue(v3(), lookup(pins), D, DEADLINE + 1)?.source_id, 202);
  });

  it("both missing → unpinned; the market stays incomplete", () => {
    const pins = ZER_PINS().filter((p) => p.day !== D);
    assert.equal(dayValue(v3(), lookup(pins), D, DEADLINE + DAY), null);
    none(observe(v3({ thresholdMm: 1000 }), lookup(pins), DEADLINE + DAY), "incomplete");
  });

  it("a late primary pin after the backup was used is ignored", () => {
    const pins = [P(202, D, 70, 2, LOCK), P(200, D, 100, 9, DEADLINE + 5 * HOUR)];
    assert.equal(dayValue(v3(), lookup(pins), D, DEADLINE + 10 * HOUR)?.mm, 70);
  });

  it("never averaged, never chosen by value", () => {
    const hi = [P(200, D, 100, 1, LOCK), P(202, D, 70, 2, LOCK)];
    const lo = [P(200, D, 10, 1, LOCK), P(202, D, 70, 2, LOCK)];
    assert.equal(dayValue(v3(), lookup(hi), D, DEADLINE + DAY)?.mm, 100);
    assert.equal(dayValue(v3(), lookup(lo), D, DEADLINE + DAY)?.mm, 10);
  });

  it("the deadline uses the primary's lag, not the backup's", () => {
    const m = v3({ backup: zerBackup({ publish_lag_min: 0 }) });
    const pins = [P(200, D, 100, 1, DEADLINE), P(202, D, 70, 2, LOCK)];
    assert.equal(dayValue(m, lookup(pins), D, DEADLINE + DAY)?.source_id, 200);
    const m2 = v3({ backup: zerBackup({ publish_lag_min: 2000 }) });
    const late = [P(200, D, 100, 1, DEADLINE + 1), P(202, D, 70, 2, LOCK)];
    assert.equal(dayValue(m2, lookup(late), D, DEADLINE + 1)?.source_id, 202);
  });

  it("a v2 market never uses a backup and keeps a late primary pin", () => {
    const pins = [P(200, D, 100, 1, DEADLINE + 3 * DAY), P(202, D, 70, 2, LOCK)];
    assert.equal(dayValue(market(), lookup(pins), D, DEADLINE + 3 * DAY)?.mm, 100);
  });

  it("every day from the backup: POWOBS/2, source_id= still the primary", () => {
    const pins = ["17", "18", "19", "20"].map((d, i) =>
      P(202, `2026-11-${d}`, 5, 30 + i, END(Number(d))),
    );
    const o = obs(observe(v3({ thresholdMm: 1000 }), lookup(pins), utc(2026, 11, 22, 0)));
    assert.equal(o.outcome, 1);
    assert.equal(o.value_mm, 20);
    assert.ok(o.series_text.startsWith("POWOBS/2\nsource_id=200\n"));
    assert.ok(o.series_text.endsWith("2026-11-20,5,202\n"));
    assert.deepEqual(new Set(o.days.map((d) => d.source_id)), new Set([202]));
  });
});

// ---------------------------------------------------------------------------------------------------------
// Scripted snapshot sequences: real recordings → archive → parse → pins → observe.
// ---------------------------------------------------------------------------------------------------------
interface Signer {
  archive: Archive;
  store: PinStore;
  clock: { now: number };
  /** Archive + parse + ingest one snapshot; the wall clock is the fetch time unless `at` is given. */
  take(src: SourceEntry, raw: RawResponse, at?: number): void;
}
function signer(index = 0): Signer {
  const { stateDir, archive } = freshArchive();
  const clock = { now: 0 };
  const store = openPinStore(stateDir, { signerIndex: index, now: () => clock.now });
  return {
    archive,
    store,
    clock,
    take(src, raw, at) {
      clock.now = at ?? raw.fetched_at_ms;
      const { id } = snap(archive, src, raw);
      store.ingest(src, archive, id, { clockOk: true });
    },
  };
}
const daily = (s: Signer, from: number, to: number, hns: Record<string, string> = {}): void => {
  // One 08:30Z snapshot per day: on day N+1 the file's newest row is day N (the real publishing pattern).
  for (let d = from; d <= to; d++)
    s.take(zer(), zerSnapshot(`${d}.11.2026`, END(d) + 150 * MINUTE, hns));
};

describe("settle scenarios: MeteoSwiss ZER, the real recent file replayed", () => {
  it("early YES during the window, then unchanged by later snapshots", () => {
    const s = signer();
    daily(s, 16, 18);
    none(observe(market(), s.store, END(18) + 150 * MINUTE), "incomplete");
    daily(s, 19, 19);
    const first = obs(observe(market(), s.store, END(19) + 150 * MINUTE));
    assert.equal(first.outcome, 0);
    assert.equal(first.value_mm, 130);
    assert.equal(first.observed_until, sec(utc(2026, 11, 20, 6)));
    assert.equal(
      first.series_text,
      `POWOBS/1\nsource_id=200\nrules_hash=${RULES_HEX}\n2026-11-17,10\n2026-11-18,20\n2026-11-19,100\n`,
    );
    daily(s, 20, 24);
    const later = obs(observe(market(), s.store, utc(2026, 11, 23, 0)));
    assert.equal(sameObservation(first, later), true);
    assert.equal(later.series_text, first.series_text);
  });

  it("NO once the last day is published", () => {
    const s = signer();
    daily(s, 16, 19);
    none(observe(market({ thresholdMm: 1000 }), s.store, END(20) + 150 * MINUTE - 1), "incomplete");
    daily(s, 20, 20);
    const o = obs(observe(market({ thresholdMm: 1000 }), s.store, END(20) + 150 * MINUTE));
    assert.equal(o.outcome, 1);
    assert.equal(o.value_mm, 190);
    assert.equal(o.observed_until, WE);
    assert.equal(o.days.length, 4);
  });

  it("nothing while a day is unpublished, then too_late at +72 h", () => {
    const s = signer();
    daily(s, 16, 19);
    none(observe(market({ thresholdMm: 1000 }), s.store, utc(2026, 11, 24, 5, 59)), "incomplete");
    none(observe(market({ thresholdMm: 1000 }), s.store, utc(2026, 11, 24, 6)), "too_late");
  });

  it("a blank day (missing) is never 0: no NO; YES only from the published days", () => {
    const s = signer();
    daily(s, 16, 24, { "18.11.2026": "" });
    none(observe(market({ thresholdMm: 1000 }), s.store, utc(2026, 11, 23, 0)), "incomplete");
    // 10 + 100 = 110 < 120; day 20 (60) is the window's last day → YES at window_end without day 18.
    const o = obs(observe(market({ thresholdMm: 120 }), closed(s.store), utc(2026, 11, 23, 0)));
    assert.equal(o.outcome, 0);
    assert.equal(o.value_mm, 170);
    assert.equal(o.observed_until, WE);
    assert.deepEqual(
      o.days.map((d) => d.day),
      ["2026-11-17", "2026-11-19", "2026-11-20"],
    );
  });

  it("a gap in our archive: a series file still holds the days; pins after the gap are after_gap", () => {
    // The signer is down from 18 Nov to 22 Nov; the recent file still holds every day, so the station
    // recovers them (nothing is inferred across the gap, the values are read); the pins are marked after_gap.
    const s = signer();
    daily(s, 16, 17);
    s.archive.markGap({
      source_id: 200,
      from_ms: END(17) + 151 * MINUTE,
      to_ms: END(21) + 149 * MINUTE,
      reason: "process_down",
    });
    daily(s, 21, 21);
    const o = obs(observe(market({ thresholdMm: 1000 }), s.store, END(21) + 150 * MINUTE));
    assert.equal(o.value_mm, 190);
    assert.equal(s.store.get(200, "2026-11-17")?.after_gap, false);
    assert.equal(s.store.get(200, "2026-11-19")?.after_gap, true);
  });

  it("a revision after the pin: the first value stays, the report does not change (O2)", () => {
    const s = signer();
    daily(s, 16, 20);
    const before = obs(observe(market({ thresholdMm: 1000 }), s.store, utc(2026, 11, 22, 0)));
    s.take(zer(), zerSnapshot("21.11.2026", END(21) + 150 * MINUTE, { "19.11.2026": "12" }));
    const after = obs(observe(market({ thresholdMm: 1000 }), s.store, utc(2026, 11, 22, 9)));
    assert.deepEqual(after, before);
    assert.equal(s.store.get(200, "2026-11-19")?.mm, 100);
    assert.deepEqual(
      s.store.revisions(200).map((r) => [r.day, r.mm]),
      [["2026-11-19", 120]],
    );
  });

  it("a backup day: primary late past lock + 12 h, the backup's first value is used (POWOBS/2)", () => {
    const s = signer();
    const m = v3({ thresholdMm: 1000 });
    // ZER shows 18 Nov blank until it is filled at 20 Nov 21:00Z, after the deadline 19 Nov 20:30Z.
    daily(s, 16, 17);
    s.take(zer(), zerSnapshot("18.11.2026", END(18) + 150 * MINUTE, { "18.11.2026": "" }));
    // DAV (publish_lag_min 330) publishes 18 Nov; pinnable from 19 Nov 11:30Z.
    s.take(zerBackup(), davSnapshot([["18.11.2026", "3"]], END(18) + 6 * HOUR));
    s.take(zer(), zerSnapshot("19.11.2026", END(19) + 150 * MINUTE, { "18.11.2026": "" }));
    s.take(zer(), zerSnapshot("19.11.2026", utc(2026, 11, 20, 21)));
    assert.equal(s.store.get(200, "2026-11-18")?.pinned_at_ms, utc(2026, 11, 20, 21));
    daily(s, 20, 20);
    const o = obs(observe(m, closed(s.store), utc(2026, 11, 21, 9)));
    assert.equal(o.outcome, 1);
    assert.equal(o.value_mm, 10 + 30 + 100 + 60);
    assert.equal(
      o.series_text,
      "POWOBS/2\nsource_id=200\n" +
        `rules_hash=${RULES_HEX}\n` +
        "2026-11-17,10,200\n2026-11-18,30,202\n2026-11-19,100,200\n2026-11-20,60,200\n",
    );
  });

  it("backup race at exactly lock + 12 h: two signers, 1 ms apart, give different reports", () => {
    const D19 = END(19) + 150 * MINUTE + 12 * HOUR; // 20 Nov 20:30Z
    const run = (primaryAt: number): Observation => {
      const s = signer();
      daily(s, 16, 18);
      s.take(zerBackup(), davSnapshot([["19.11.2026", "7"]], END(19) + 6 * HOUR));
      // The 19 Nov row first appears to this signer in a snapshot ingested at `primaryAt`.
      s.take(zer(), zerSnapshot("19.11.2026", primaryAt), primaryAt);
      s.take(zer(), zerSnapshot("20.11.2026", END(20) + 150 * MINUTE));
      return obs(observe(v3({ thresholdMm: 1000 }), closed(s.store), utc(2026, 11, 21, 9)));
    };
    const onTime = run(D19);
    const late = run(D19 + 1);
    assert.equal(onTime.value_mm, 190);
    assert.ok(onTime.series_text.includes("2026-11-19,100,200\n"));
    assert.equal(late.value_mm, 160);
    assert.ok(late.series_text.includes("2026-11-19,70,202\n"));
    assert.equal(sameObservation(onTime, late), false);
  });

  it("§4.5: a resort edit between two signers' first captures; the third agrees with one", () => {
    const a = signer(0);
    const b = signer(1);
    const c = signer(2);
    c.take(zer(), { ...zerSnapshot("16.11.2026", END(16)), status: 503 }); // shifts c's fetch ids
    for (const s of [a, b, c]) daily(s, 16, 18);
    a.take(zer(), zerSnapshot("19.11.2026", END(19) + 150 * MINUTE));
    b.take(zer(), zerSnapshot("19.11.2026", END(19) + 150 * MINUTE, { "19.11.2026": "12" }));
    c.take(zer(), zerSnapshot("19.11.2026", END(19) + 155 * MINUTE));
    b.take(zer(), zerSnapshot("19.11.2026", END(19) + 160 * MINUTE)); // edited back: a revision for b
    for (const s of [a, b, c]) daily(s, 20, 20);
    const NOW = utc(2026, 11, 21, 9);
    const [oa, ob, oc] = [a, b, c].map((s) =>
      obs(observe(market({ thresholdMm: 1000 }), s.store, NOW)),
    ) as [Observation, Observation, Observation];
    assert.equal(sameObservation(oa, oc), true);
    assert.notDeepEqual(oa.fetch_ids, oc.fetch_ids);
    assert.equal(sameObservation(oa, ob), false);
    assert.equal(ob.value_mm, 210);
    assert.equal(b.store.get(200, "2026-11-19")?.mm, 120);
  });
});

describe("settle scenarios: rolling resort reports (Snowbird, Whistler)", () => {
  // Snowbird: day D (label end) = [D−1 05:30, D 05:30) America/Denver.
  const sbMarket = (ws: number, we: number, threshold: number): MarketSpec => ({
    market: MARKET,
    primary: snowbird({ status: "enabled" }),
    backup: null,
    rulesHash: RULES_HASH,
    rules: "v2",
    thresholdMm: threshold,
    windowStart: sec(ws),
    windowEnd: sec(we),
  });

  it("DST start (2027-03-14 is 23 h): YES at the local 05:30 MDT boundary", () => {
    const s = signer();
    const src = snowbird({ status: "enabled" });
    // Each morning report is seen twice, 15 min apart (§4.8 confirmation).
    for (const raw of [
      snowbirdSnapshot("2027-03-13 05:30:00", "2", utc(2027, 3, 13, 12, 45)), // 05:45 MST
      snowbirdSnapshot("2027-03-14 05:30:00", "4", utc(2027, 3, 14, 11, 45)), // 05:45 MDT
      snowbirdSnapshot("2027-03-15 05:30:00", "1", utc(2027, 3, 15, 11, 45)),
    ]) {
      s.take(src, raw);
      s.take(src, again(raw));
    }
    const ws = utc(2027, 3, 12, 12, 30); // 12 Mar 05:30 MST
    const we = utc(2027, 3, 15, 11, 30); // 15 Mar 05:30 MDT
    const yes = obs(observe(sbMarket(ws, we, 150), s.store, utc(2027, 3, 15, 12)));
    assert.equal(yes.outcome, 0);
    assert.equal(yes.value_mm, 50 + 101);
    assert.equal(yes.observed_until, sec(utc(2027, 3, 14, 11, 30)));
    const no = obs(observe(sbMarket(ws, we, 500), s.store, utc(2027, 3, 15, 12)));
    assert.equal(no.outcome, 1);
    assert.equal(no.value_mm, 50 + 101 + 25);
    assert.equal(no.observed_until, sec(we));
    assert.equal(
      no.series_text,
      `POWOBS/1\nsource_id=101\nrules_hash=${RULES_HEX}\n2027-03-13,50\n2027-03-14,101\n2027-03-15,25\n`,
    );
  });

  it("DST end (2027-11-07 is 25 h): YES at the local 05:30 MST boundary", () => {
    const s = signer();
    const src = snowbird({ status: "enabled" });
    for (const raw of [
      snowbirdSnapshot("2027-11-06 05:30:00", "3", utc(2027, 11, 6, 11, 45)), // MDT
      snowbirdSnapshot("2027-11-07 05:30:00", "3", utc(2027, 11, 7, 12, 45)), // MST
    ]) {
      s.take(src, raw);
      s.take(src, again(raw));
    }
    const ws = utc(2027, 11, 5, 11, 30);
    const we = utc(2027, 11, 8, 12, 30);
    const o = obs(observe(sbMarket(ws, we, 150), s.store, utc(2027, 11, 7, 13)));
    assert.equal(o.outcome, 0);
    assert.equal(o.value_mm, 152);
    assert.equal(o.observed_until, sec(utc(2027, 11, 7, 12, 30)));
    none(observe(sbMarket(ws, we, 150), s.store, utc(2027, 11, 7, 12, 30) - 1), "incomplete");
  });

  it("the same full-stamp value two mornings in a row pins both (the stale guard is date-only)", () => {
    const s = signer();
    const src = snowbird({ status: "enabled" });
    for (const raw of [
      snowbirdSnapshot("2026-12-01 05:30:00", "1", utc(2026, 12, 1, 12, 45)),
      snowbirdSnapshot("2026-12-02 05:30:00", "1", utc(2026, 12, 2, 12, 45)),
    ]) {
      s.take(src, raw);
      s.take(src, again(raw));
    }
    const ws = utc(2026, 11, 30, 12, 30);
    const we = utc(2026, 12, 2, 12, 30);
    const o = obs(observe(sbMarket(ws, we, 100), s.store, utc(2026, 12, 2, 13)));
    assert.equal(o.outcome, 1);
    assert.equal(o.value_mm, 50);
  });

  // Whistler (tz 2026e: Vancouver is UTC-7 all year from Nov 2026): day 2026-11-30 (label end) =
  // [29 Nov 04:00 MST, 30 Nov 04:00 MST) = [29 Nov 11:00Z, 30 Nov 11:00Z).
  const wMarket = (threshold: number): MarketSpec => ({
    market: MARKET,
    primary: whistler({ status: "enabled" }),
    backup: null,
    rulesHash: RULES_HASH,
    rules: "v2",
    thresholdMm: threshold,
    windowStart: sec(utc(2026, 11, 29, 11)),
    windowEnd: sec(utc(2026, 11, 30, 11)),
  });

  it("the recorded PST page is a schema error: it never pins, the day stays open (hand settlement)", () => {
    const s = signer();
    s.take(whistler({ status: "enabled" }), WHISTLER_REC());
    assert.equal(s.store.get(117, "2026-11-30"), undefined);
    none(observe(wMarket(1), s.store, utc(2026, 12, 1, 0)), "incomplete");
  });

  it("a PST-stamped morning page never pins either", () => {
    const s = signer();
    const src = whistler({ status: "enabled" });
    const am = whistlerSnapshot("November 30, 2026 at 3:54 AM PST", "1", utc(2026, 11, 30, 10, 55));
    s.take(src, am);
    s.take(src, again(am));
    assert.equal(s.store.get(117, "2026-11-30"), undefined);
    none(observe(wMarket(1), s.store, utc(2026, 12, 1, 0)), "incomplete");
  });

  it("only an MST 2 PM rewrite was captured: intraday never pins, the day stays open", () => {
    const s = signer();
    s.take(
      whistler({ status: "enabled" }),
      whistlerSnapshot("November 30, 2026 at 2:01 PM MST", "1", utc(2026, 11, 30, 21, 23)),
    );
    assert.equal(s.store.get(117, "2026-11-30"), undefined);
    none(observe(wMarket(1), s.store, utc(2026, 12, 1, 0)), "incomplete");
  });

  for (const zone of ["MST", "PDT"]) {
    it(`morning report (${zone}) pins; the afternoon rewrite (another value) neither pins nor revises`, () => {
      const s = signer();
      const src = whistler({ status: "enabled" });
      const am = whistlerSnapshot(
        `November 30, 2026 at 3:54 AM ${zone}`,
        "1",
        utc(2026, 11, 30, 10, 55),
      );
      s.take(src, am);
      none(observe(wMarket(1), s.store, utc(2026, 11, 30, 10, 59)), "incomplete");
      s.take(src, again(am)); // confirmed at 11:10Z; the pin keeps the 10:55Z slot (before day_end 11:00Z)
      assert.equal(s.store.get(117, "2026-11-30")?.slot_ms, utc(2026, 11, 30, 10, 55));
      const o = obs(observe(wMarket(1), s.store, utc(2026, 11, 30, 11, 10)));
      assert.equal(o.outcome, 0);
      assert.equal(o.value_mm, 25);
      assert.equal(o.observed_until, sec(utc(2026, 11, 30, 11)));
      s.take(
        src,
        whistlerSnapshot(`November 30, 2026 at 2:01 PM ${zone}`, "3", utc(2026, 11, 30, 21, 30)),
      );
      s.take(src, WHISTLER_REC());
      assert.equal(s.store.get(117, "2026-11-30")?.mm, 25);
      assert.deepEqual(s.store.revisions(117), []);
      assert.deepEqual(obs(observe(wMarket(1), s.store, utc(2026, 12, 1, 0))), o);
    });
  }
});

describe("settle: §4.8 review regressions (backup deadline on the slot instant)", () => {
  const D = "2026-11-19";
  const DEADLINE = END(19) + 150 * MINUTE + 12 * HOUR; // 20 Nov 20:30Z

  it("dayValue compares the primary pin's slot, not its ingest time", () => {
    const late = { ...P(200, D, 100, 1, DEADLINE), pinned_at_ms: DEADLINE + 40_000 };
    const pins = [late, P(202, D, 70, 2, END(19))];
    assert.equal(dayValue(v3(), lookup(pins), D, DEADLINE + DAY)?.source_id, 200);
    const slotLate = { ...P(200, D, 100, 1, DEADLINE + 1), pinned_at_ms: DEADLINE - HOUR };
    assert.equal(
      dayValue(v3(), lookup([slotLate, P(202, D, 70, 2, END(19))]), D, DEADLINE + DAY)?.source_id,
      202,
      "an early ingest does not rescue a slot after the deadline",
    );
  });

  it("real pipeline: a primary snapshot in the 20:30Z slot ingested at 20:30:40Z still wins", () => {
    const { stateDir, archive } = freshArchive();
    const clock = { now: 0 };
    const store = openPinStore(stateDir, { signerIndex: 0, now: () => clock.now });
    const take = (src: SourceEntry, raw: RawResponse, slot: number, at: number): void => {
      clock.now = at;
      const { id } = snap(archive, src, raw, { slot_ms: slot });
      store.ingest(src, archive, id, { clockOk: true });
    };
    for (let d = 16; d <= 18; d++) {
      const t = END(d) + 150 * MINUTE;
      take(zer(), zerSnapshot(`${d}.11.2026`, t), t, t);
    }
    take(
      zerBackup(),
      davSnapshot([["19.11.2026", "7"]], END(19) + 6 * HOUR),
      END(19) + 6 * HOUR,
      END(19) + 6 * HOUR,
    );
    take(zer(), zerSnapshot("19.11.2026", DEADLINE + 40_000), DEADLINE, DEADLINE + 40_000);
    const t20 = END(20) + 150 * MINUTE;
    take(zer(), zerSnapshot("20.11.2026", t20), t20, t20);
    assert.equal(store.get(200, D)?.slot_ms, DEADLINE);
    const o = obs(observe(v3({ thresholdMm: 1000 }), closed(store), utc(2026, 11, 21, 9)));
    assert.ok(o.series_text.includes("2026-11-19,100,200\n"));
    assert.equal(o.value_mm, 190);
    store.close();
  });
});
