// Milestone S rev. 1, the backup-deadline race (docs/oracle.md §19.1b, §19.4 O35 and "Revision 1 tests: Backup
// race"). The audit's case replayed through the REAL pipeline: the real Snowbird page (text-regex@1) archived
// by archive.ts, parsed by the released engine, pinned by pins.ts. A resort value first seen in the slot just
// before the backup deadline (lock + 12 h) and confirmed by the next slot after it is LATE: until the
// confirming slot is processed `observe` must not answer at all, and afterwards the day uses the backup.
//
// ASSUMED INTERFACE (§19.1b names `confirmed_slot_ms`, `primary_closed` and `dayValue`, not the plumbing):
//   // oracle/src/pins.ts
//   interface Pin { ...; slot_ms: number; confirmed_slot_ms: number }  // scheduled slot of the snapshot that made the pin
//   // oracle/src/settle.ts
//   interface PinLookup {
//     get(sourceId: number, day: string): Pin | undefined;
//     primaryClosed?(sourceId: number, day: string): boolean;  // the scheduler's primary_closed(source, day);
//   }                                                           // absent → treated as NOT closed (fail safe)
//   dayValue/observe: primary counts iff confirmed_slot_ms ≤ deadline; the backup only when chain now > deadline
//   AND primaryClosed(primary.id, day) is true; otherwise "not yet" (observe → incomplete).
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { openPinStore, type Pin, type PinStore } from "../../../src/pins.ts";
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
import type { SourceEntry } from "../../../src/sources.ts";
import {
  MINUTE,
  RULES_HASH,
  RULES_HEX,
  freshArchive,
  sec,
  snap,
  snowbird,
  snowbirdSnapshot,
  utc,
  zer,
  zerSnapshot,
} from "../../helpers/checker.ts";
import { installOfflineFetch } from "../../helpers/readers.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

// Snowbird (101): day 2026-12-01 (label end) = [30 Nov 05:30 MST, 1 Dec 05:30 MST) = [30 Nov 12:30Z, 1 Dec 12:30Z).
// No publish lag → lock = 1 Dec 12:30Z; backup deadline = lock + 12 h = 2 Dec 00:30Z.
const D = "2026-12-01";
const PRIMARY: SourceEntry = snowbird({ status: "enabled", settlement: "auto", backup_id: 950 });
const BACKUP: SourceEntry = snowbird({
  id: 950,
  status: "enabled",
  settlement: "auto",
  backup_id: null,
});
const LOCK = lockTimeMs(PRIMARY, D);
const DEADLINE = LOCK + BACKUP_GRACE_MS;
const SLOT = 15 * MINUTE;
const MARKET = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";

const spec: MarketSpec = {
  market: MARKET,
  primary: PRIMARY,
  backup: BACKUP,
  rulesHash: RULES_HASH,
  rules: "v3",
  thresholdMm: 1000, // one day, far below: the outcome is NO once the day has a value
  windowStart: sec(utc(2026, 11, 30, 12, 30)),
  windowEnd: sec(utc(2026, 12, 1, 12, 30)),
};

/** The backup's pin for D: 3 in → 76 mm, pinned long before the deadline (a series feed: confirmed on sight). */
const BACKUP_PIN = (): Pin => ({
  source_id: 950,
  day: D,
  mm: 76,
  fetch_id: 900,
  body_sha256: "be".repeat(32),
  parser_id: "text-regex@1#000000000000",
  pinned_at_ms: LOCK + 2 * 3_600_000,
  after_gap: false,
  slot_ms: LOCK + 2 * 3_600_000,
  confirmed_slot_ms: LOCK + 2 * 3_600_000,
  bodies: ["be".repeat(32)],
});

interface Signer {
  store: PinStore;
  take(raw: ReturnType<typeof snowbirdSnapshot>, slot: number): void;
}
function signer(index: number): Signer {
  const { stateDir, archive } = freshArchive();
  const clock = { now: 0 };
  const store = openPinStore(stateDir, { signerIndex: index, now: () => clock.now });
  return {
    store,
    take(raw, slot) {
      clock.now = slot + 20_000; // ingested 20 s after its slot
      const { id } = snap(archive, PRIMARY, raw, { slot_ms: slot });
      store.ingest(PRIMARY, archive, id, { clockOk: true });
    },
  };
}
/** The signer's own pins plus the backup pin; `closed` plays the scheduler's primary_closed(101, D). */
const lookup = (s: Signer, closed: () => boolean): PinLookup => ({
  get: (id: number, day: string) => (id === 950 && day === D ? BACKUP_PIN() : s.store.get(id, day)),
  primaryClosed: (id: number, day: string) => {
    assert.equal(id, 101, "primary_closed is asked for the primary");
    assert.equal(day, D);
    return closed();
  },
});

const sha = (s: string): string => createHash("sha256").update(s, "utf8").digest("hex");
function obs(r: ObserveResult): Observation {
  if (r.observation === null) assert.fail(`expected an observation, got ${r.reason}`);
  return r.observation;
}
const confirmedSlot = (p: Pin | undefined): unknown =>
  (p as unknown as Record<string, unknown> | undefined)?.["confirmed_slot_ms"];

describe("§19.1b: a pin records the slot of its confirming snapshot", () => {
  it("resort page: slot_ms = first sighting, confirmed_slot_ms = the confirming slot", () => {
    const s = signer(0);
    s.take(snowbirdSnapshot("2026-12-01 05:30:00", "4", DEADLINE - SLOT), DEADLINE - SLOT);
    assert.equal(s.store.get(101, D), undefined, "one snapshot never pins a rolling value");
    s.take(snowbirdSnapshot("2026-12-01 05:30:00", "4", DEADLINE + SLOT), DEADLINE + SLOT);
    const p = s.store.get(101, D);
    assert.ok(p, "the confirmed primary did not pin");
    assert.equal(p.mm, 101);
    assert.equal(p.slot_ms, DEADLINE - SLOT);
    assert.equal(confirmedSlot(p), DEADLINE + SLOT);
  });

  it("series feed (ZER): confirmed_slot_ms equals slot_ms", () => {
    const { stateDir, archive } = freshArchive();
    const store = openPinStore(stateDir, { signerIndex: 0, now: () => utc(2026, 11, 20, 8, 31) });
    const t = utc(2026, 11, 20, 8, 30);
    const { id } = snap(archive, zer(), zerSnapshot("19.11.2026", t), { slot_ms: t });
    store.ingest(zer(), archive, id, { clockOk: true });
    const p = store.get(200, "2026-11-19");
    assert.ok(p, "ZER 19 Nov pins on first sight");
    assert.equal(confirmedSlot(p), p.slot_ms);
    assert.equal(p.slot_ms, t);
  });
});

describe("§19.1b audit case: first seen at deadline − 1 slot, confirmed after the deadline", () => {
  it("before the confirming slot is processed: incomplete, never the backup value", () => {
    const s = signer(0);
    s.take(snowbirdSnapshot("2026-12-01 05:30:00", "4", DEADLINE - SLOT), DEADLINE - SLOT);
    const open = lookup(s, () => false);
    for (const now of [DEADLINE + 1, DEADLINE + MINUTE, DEADLINE + SLOT - 1]) {
      assert.equal(
        dayValue(spec, open, D, now),
        null,
        `dayValue at deadline + ${String(now - DEADLINE)} ms`,
      );
      const r = observe(spec, open, now);
      assert.equal(r.observation, null);
      assert.equal(r.reason, "incomplete");
    }
  });

  it("after it: the day uses the backup, the late primary pin is ignored (POWOBS/2 golden)", () => {
    const s = signer(0);
    s.take(snowbirdSnapshot("2026-12-01 05:30:00", "4", DEADLINE - SLOT), DEADLINE - SLOT);
    s.take(snowbirdSnapshot("2026-12-01 05:30:00", "4", DEADLINE + SLOT), DEADLINE + SLOT);
    assert.equal(s.store.get(101, D)?.mm, 101, "the late primary did pin");
    const o = obs(
      observe(
        spec,
        lookup(s, () => true),
        DEADLINE + SLOT + MINUTE,
      ),
    );
    const golden = `POWOBS/2\nsource_id=101\nrules_hash=${RULES_HEX}\n2026-12-01,76,950\n`;
    assert.equal(o.series_text, golden);
    assert.equal(o.raw_data_hash, sha(golden));
    assert.equal(o.value_mm, 76);
    assert.equal(o.outcome, 1);
    assert.equal(o.observed_until, spec.windowEnd);
  });

  it("all three signers alike: one saw the late primary, one saw only the first sighting, one never saw it", () => {
    const a = signer(0);
    const b = signer(1);
    const c = signer(2);
    a.take(snowbirdSnapshot("2026-12-01 05:30:00", "4", DEADLINE - SLOT), DEADLINE - SLOT);
    a.take(snowbirdSnapshot("2026-12-01 05:30:00", "4", DEADLINE + SLOT), DEADLINE + SLOT);
    b.take(snowbirdSnapshot("2026-12-01 05:30:00", "4", DEADLINE - SLOT), DEADLINE - SLOT);
    b.take(snowbirdSnapshot("2026-12-01 05:30:00", "5", DEADLINE + SLOT), DEADLINE + SLOT); // edited: no pin
    const NOW = DEADLINE + 2 * SLOT;
    const [oa, ob, oc] = [a, b, c].map((s) =>
      obs(
        observe(
          spec,
          lookup(s, () => true),
          NOW,
        ),
      ),
    );
    assert.ok(sameObservation(oa!, ob!) && sameObservation(ob!, oc!), "the three signers disagree");
    assert.equal(oa!.value_mm, 76);
  });

  it("primary confirmed exactly at the deadline slot → the primary counts", () => {
    const s = signer(0);
    s.take(snowbirdSnapshot("2026-12-01 05:30:00", "4", DEADLINE - SLOT), DEADLINE - SLOT);
    s.take(snowbirdSnapshot("2026-12-01 05:30:00", "4", DEADLINE), DEADLINE);
    assert.equal(confirmedSlot(s.store.get(101, D)), DEADLINE);
    const v = dayValue(
      spec,
      lookup(s, () => true),
      D,
      DEADLINE + SLOT,
    );
    assert.deepEqual(v && { mm: v.mm, source_id: v.source_id }, { mm: 101, source_id: 101 });
    const o = obs(
      observe(
        spec,
        lookup(s, () => true),
        DEADLINE + SLOT,
      ),
    );
    assert.ok(o.series_text.endsWith("2026-12-01,101,101\n"), o.series_text);
  });

  it("a pre-deadline slot still being fetched when chain time passes the deadline → incomplete until ingested", () => {
    const s = signer(0);
    // No primary sighting at all yet; the deadline − 1 slot is in flight (primary_closed false).
    const r = observe(
      spec,
      lookup(s, () => false),
      DEADLINE + 30_000,
    );
    assert.equal(r.observation, null);
    assert.equal(r.reason, "incomplete");
    // It failed / was ingested without a value: closed → backup.
    const o = obs(
      observe(
        spec,
        lookup(s, () => true),
        DEADLINE + 60_000,
      ),
    );
    assert.equal(o.value_mm, 76);
  });

  it("closed but chain now not past the deadline → still no backup", () => {
    const s = signer(0);
    assert.equal(
      dayValue(
        spec,
        lookup(s, () => true),
        D,
        DEADLINE,
      ),
      null,
    );
  });

  it("a lookup without primaryClosed never uses the backup (fail safe)", () => {
    const s = signer(0);
    const bare: PinLookup = {
      get: (id: number, day: string) =>
        id === 950 && day === D ? BACKUP_PIN() : s.store.get(id, day),
    };
    assert.equal(dayValue(spec, bare, D, DEADLINE + 86_400_000), null);
  });
});
