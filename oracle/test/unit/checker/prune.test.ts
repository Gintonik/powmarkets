// Milestone C, prune.ts: D23 retention (docs/oracle.md §3.5 "Retention", O17, §16 "Prune") plus the archive
// quota (a per-signer byte cap on stored bodies: oldest unlinked bodies go first, a body linked to a non-final
// market is never deleted, an alert is raised). Deletion only on a chain-confirmed final status; one failed or
// undecodable chain read deletes nothing; fetch rows, pins, revisions, series and alerts are never touched.
// §4.8 (review): ages use the minimum chain time of the run (readClock and every status read); prune remembers the
// markets it has seen; deletes are re-checked inside the archive's write transaction; the quota never deletes a
// linked body before final + 30 d. "live" statuses below carry the run's clock as their chain time.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import type { RawResponse } from "../../../src/adapter.ts";
import { bodyPath, openArchive, type Archive, type FetchRow } from "../../../src/archive.ts";
import { openPinStore } from "../../../src/pins.ts";
import { NO_DATA_TIMEOUT_MS } from "../../../src/schedule.ts";
import {
  FINAL_KEEP_MS,
  LINK_MARGIN_S,
  UNLINKED_KEEP_MS,
  bodyDeletedAt,
  finalSeenAt,
  runPrune,
  type MarketInfo,
  type PruneDeps,
  type PruneReport,
  type StatusRead,
} from "../../../src/prune.ts";
import {
  DAY,
  HOUR,
  freshArchive,
  sec,
  snap,
  utc,
  zer,
  zerSnapshot,
} from "../../helpers/checker.ts";
import { installOfflineFetch, rawResponse } from "../../helpers/readers.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

const S = 1000;
const WS_MS = utc(2026, 11, 17, 6);
const WE_MS = utc(2026, 11, 21, 6);
const M1: MarketInfo = {
  market: "Mkt1",
  source_id: 200,
  backup_id: 202,
  window_start: sec(WS_MS),
  window_end: sec(WE_MS),
};
const T0 = utc(2026, 12, 1, 3); // the 03:00 UTC run

interface World {
  stateDir: string;
  archive: Archive;
  clock: { now: number };
  markets: MarketInfo[] | null;
  /** A fixed read, or a live one whose chain time is the run's clock. */
  status: Map<string, StatusRead | Live>;
  /** A fetch row whose body is `size` bytes (tag makes it unique; equal tags share one body). */
  put(source: number, at: number, tag: string, size?: number): { id: number; sha: string };
  run(over?: Partial<PruneDeps>): Promise<PruneReport>;
  present(sha: string): boolean;
}
function world(): World {
  const { stateDir, archive } = freshArchive();
  const w: World = {
    stateDir,
    archive,
    clock: { now: T0 },
    markets: [M1],
    status: new Map([["Mkt1", OPEN]]),
    put(source, at, tag, size = 100) {
      const text = tag.padEnd(12, ".") + "x".repeat(size - 12);
      const raw: RawResponse = rawResponse(text, { fetched_at_ms: at });
      assert.equal(raw.body.length, size);
      const id = archive.recordFetch({ source_id: source, response: raw });
      return { id, sha: raw.body_sha256 };
    },
    run(over = {}) {
      return runPrune({
        archive,
        stateDir,
        signerIndex: 0,
        sourceIds: [101, 200, 202],
        now: () => w.clock.now,
        scanMarkets: () => Promise.resolve(w.markets === null ? null : [...w.markets]),
        readClock: () => Promise.resolve(BigInt(Math.floor(w.clock.now / 1000))),
        pinMarkets: () => [],
        readStatus: (m) => {
          const st = w.status.get(m);
          if (st === undefined) return Promise.resolve({ ok: false as const });
          if ("live" in st)
            return Promise.resolve(
              read(st.live, Math.floor(w.clock.now / 1000) * 1000, st.deadline ?? null),
            );
          return Promise.resolve(st);
        },
        ...over,
      });
    },
    present(sha) {
      return existsSync(bodyPath(stateDir, sha)) && archive.readBody(sha) !== null;
    },
  };
  return w;
}
const read = (
  status: string,
  chainNowMs: number,
  deadlineMs: number | null = null,
): StatusRead => ({
  ok: true,
  status,
  chain_now: sec(chainNowMs),
  dispute_deadline: deadlineMs === null ? null : sec(deadlineMs),
});
const INSIDE = utc(2026, 11, 19, 8, 30); // a ZER fetch inside M1's window
interface Live {
  live: string;
  deadline?: number;
}
/** A status read whose chain time is the run's clock. */
const live = (status: string, deadline?: number): Live =>
  deadline === undefined ? { live: status } : { live: status, deadline };
/** Proposed with a dispute deadline far ahead: open (never final) at any chain time in these tests. */
const OPEN: Live = live("Proposed", T0 + 1000 * DAY);

describe("prune: constants", () => {
  it("14 d, 30 d, 96 h, 72 h", () => {
    assert.equal(UNLINKED_KEEP_MS, 14 * DAY);
    assert.equal(FINAL_KEEP_MS, 30 * DAY);
    assert.equal(LINK_MARGIN_S, 345_600n);
    assert.equal(NO_DATA_TIMEOUT_MS, 259_200_000);
  });
});

describe("prune: linked bodies of final markets (30 d after final_seen_at)", () => {
  it("Finalized: kept at +30 d − 1 s, deleted at +30 d; final_seen_at stored once", async () => {
    const w = world();
    const b = w.put(200, INSIDE, "zer-19");
    w.status.set("Mkt1", live("Finalized"));
    const r1 = await w.run();
    assert.equal(r1.aborted, null);
    assert.deepEqual(r1.deleted, []);
    assert.equal(finalSeenAt(w.stateDir, "Mkt1"), T0);
    w.clock.now = T0 + FINAL_KEEP_MS - S;
    assert.deepEqual((await w.run()).deleted, []);
    assert.ok(w.present(b.sha));
    assert.equal(finalSeenAt(w.stateDir, "Mkt1"), T0, "final_seen_at never moves");
    w.clock.now = T0 + FINAL_KEEP_MS;
    const r3 = await w.run();
    assert.deepEqual(r3.deleted, [b.sha]);
    assert.equal(w.present(b.sha), false);
    assert.equal(w.archive.readBody(b.sha), null);
    assert.equal(bodyDeletedAt(w.stateDir, b.sha), T0 + FINAL_KEEP_MS);
    assert.equal(w.archive.getFetch(b.id)?.body_sha256, b.sha, "the fetch row and its hash stay");
  });

  it("Disputed is never final, however old", async () => {
    const w = world();
    const b = w.put(200, INSIDE, "zer-19");
    w.status.set("Mkt1", live("Disputed", T0));
    for (const t of [T0, T0 + 31 * DAY, T0 + 400 * DAY]) {
      w.clock.now = t;
      assert.deepEqual((await w.run()).deleted, []);
    }
    assert.equal(finalSeenAt(w.stateDir, "Mkt1"), null);
    assert.ok(w.present(b.sha));
  });

  it("Proposed is final only from chain now ≥ dispute_deadline", async () => {
    const w = world();
    w.put(200, INSIDE, "zer-19");
    const deadline = T0 + HOUR;
    w.status.set("Mkt1", read("Proposed", deadline - S, deadline));
    await w.run();
    assert.equal(finalSeenAt(w.stateDir, "Mkt1"), null);
    w.status.set("Mkt1", read("Proposed", deadline, deadline));
    w.clock.now = T0 + 2 * HOUR;
    await w.run();
    // final_seen_at is the run's minimum chain time (the status read's chain now), not wall time (§4.8).
    assert.equal(finalSeenAt(w.stateDir, "Mkt1"), deadline);
  });

  for (const st of ["Trading", "Created"]) {
    it(`${st} is final only from chain now ≥ window_end + 72 h`, async () => {
      const w = world();
      w.put(200, INSIDE, "zer-19");
      const edge = WE_MS + NO_DATA_TIMEOUT_MS;
      w.status.set("Mkt1", read(st, edge - S));
      await w.run();
      assert.equal(finalSeenAt(w.stateDir, "Mkt1"), null);
      w.status.set("Mkt1", read(st, edge));
      await w.run();
      assert.equal(finalSeenAt(w.stateDir, "Mkt1"), edge, "the run's minimum chain time");
    });
  }

  it("a body linked to two markets waits for both", async () => {
    const w = world();
    const b = w.put(200, INSIDE, "zer-19");
    const M2: MarketInfo = { ...M1, market: "Mkt2", backup_id: null };
    w.markets = [M1, M2];
    w.status.set("Mkt1", live("Finalized"));
    w.status.set("Mkt2", OPEN);
    w.clock.now = T0 + 40 * DAY;
    assert.deepEqual((await w.run()).deleted, []);
    w.status.set("Mkt2", live("Finalized"));
    await w.run();
    w.clock.now = T0 + 70 * DAY - S;
    assert.deepEqual((await w.run()).deleted, []);
    w.clock.now = T0 + 70 * DAY;
    assert.deepEqual((await w.run()).deleted, [b.sha]);
  });

  it("a final market must be re-confirmed in the same run (a failing read keeps it)", async () => {
    const w = world();
    const b = w.put(200, INSIDE, "zer-19");
    w.status.set("Mkt1", live("Finalized"));
    await w.run();
    w.clock.now = T0 + 31 * DAY;
    w.status.set("Mkt1", { ok: false });
    const r = await w.run();
    assert.equal(r.aborted, "chain_read_failed");
    assert.deepEqual(r.deleted, []);
    assert.ok(w.present(b.sha));
  });
});

describe("prune: aborted runs delete nothing (O17)", () => {
  function setup(): { w: World; old: string } {
    const w = world();
    const old = w.put(101, T0 - 60 * DAY, "unlinked-old").sha;
    w.put(200, INSIDE, "zer-19");
    const M2: MarketInfo = { ...M1, market: "Mkt2", backup_id: null };
    w.markets = [M1, M2];
    w.status.set("Mkt1", live("Finalized"));
    w.status.set("Mkt2", live("Finalized"));
    return { w, old };
  }
  it("one failing chain read → zero deletes", async () => {
    const { w, old } = setup();
    w.status.set("Mkt2", { ok: false });
    const r = await w.run();
    assert.equal(r.aborted, "chain_read_failed");
    assert.deepEqual(r.deleted, []);
    assert.ok(w.present(old));
  });
  it("a status that cannot be decoded (unknown) → zero deletes", async () => {
    const { w, old } = setup();
    w.status.set("Mkt2", read("Resolved?", T0));
    const r = await w.run();
    assert.equal(r.aborted, "status_unknown");
    assert.deepEqual(r.deleted, []);
    assert.ok(w.present(old));
  });
  it("a failed market scan → zero deletes, even of old unlinked bodies", async () => {
    const { w, old } = setup();
    w.markets = null;
    const r = await w.run();
    assert.equal(r.aborted, "scan_failed");
    assert.deepEqual(r.deleted, []);
    assert.ok(w.present(old));
  });
  it("aborted with a quota exceeded still deletes nothing", async () => {
    const { w, old } = setup();
    w.status.set("Mkt1", { ok: false });
    const r = await w.run({ quotaBytes: 1 });
    assert.deepEqual(r.deleted, []);
    assert.ok(w.present(old));
  });
  it("the same setup with every read ok deletes the old unlinked body", async () => {
    const { w, old } = setup();
    const r = await w.run();
    assert.equal(r.aborted, null);
    assert.ok(r.deleted.includes(old));
  });
});

describe("prune: unlinked bodies and the link margins", () => {
  it("unlinked: kept at fetched_at + 14 d − 1 s, deleted at + 14 d", async () => {
    const w = world();
    const t = T0 - 14 * DAY;
    const b = w.put(101, t + S, "rec-1");
    assert.deepEqual((await w.run()).deleted, []);
    w.clock.now = T0 + S;
    assert.deepEqual((await w.run()).deleted, [b.sha]);
  });

  it("window_start − 96 h and window_end + 96 h are linked (inclusive); 1 ms outside is not", async () => {
    const w = world();
    w.status.set("Mkt1", OPEN); // open: never final here
    const ws = WS_MS - Number(LINK_MARGIN_S) * S;
    const we = WE_MS + Number(LINK_MARGIN_S) * S;
    const inStart = w.put(200, ws, "in-start");
    const inEnd = w.put(200, we, "in-end");
    const outStart = w.put(200, ws - 1, "out-start");
    const outEnd = w.put(200, we + 1, "out-end");
    w.clock.now = we + S + UNLINKED_KEEP_MS; // chain time has whole seconds
    const r = await w.run();
    assert.deepEqual([...r.deleted].sort(), [outStart.sha, outEnd.sha].sort());
    assert.ok(w.present(inStart.sha) && w.present(inEnd.sha));
  });

  it("the backup source's snapshots are linked to the market (§4.7)", async () => {
    const w = world();
    w.status.set("Mkt1", OPEN);
    const b = w.put(202, INSIDE, "dav-19");
    const other = w.put(101, INSIDE, "other-source");
    w.clock.now = INSIDE + 20 * DAY;
    const r = await w.run();
    assert.deepEqual(r.deleted, [other.sha]);
    assert.ok(w.present(b.sha));
  });

  it("a shared sha256 is kept while any row that names it is protected", async () => {
    const w = world();
    w.status.set("Mkt1", OPEN);
    const a = w.put(101, T0 - 60 * DAY, "same-body");
    const b = w.put(200, INSIDE, "same-body");
    assert.equal(a.sha, b.sha);
    assert.deepEqual((await w.run()).deleted, []);
    assert.ok(w.present(a.sha));
    w.status.set("Mkt1", live("Finalized"));
    await w.run();
    w.clock.now = T0 + FINAL_KEEP_MS;
    assert.deepEqual((await w.run()).deleted, [a.sha]);
  });
});

describe("prune: compact records are kept forever", () => {
  it("fetch rows, pins, revisions, series and alerts are unchanged after a prune", async () => {
    const w = world();
    const clock = { now: 0 };
    const store = openPinStore(w.stateDir, { signerIndex: 0, now: () => clock.now });
    const ingest = (raw: RawResponse): void => {
      clock.now = raw.fetched_at_ms;
      const { id } = snap(w.archive, zer(), raw);
      store.ingest(zer(), w.archive, id, { clockOk: true });
    };
    ingest(zerSnapshot("19.11.2026", utc(2026, 11, 20, 8, 30)));
    ingest(zerSnapshot("20.11.2026", utc(2026, 11, 21, 8, 30), { "19.11.2026": "12" }));
    store.putSeries({
      raw_data_hash: "ab".repeat(32),
      market: "Mkt1",
      series_text: "POWOBS/1\n",
      fetch_ids: [1],
    });
    // A young unlinked body on another source: it is kept, so its row must not get body_deleted_at_ms.
    const kept = w.put(101, T0 + FINAL_KEEP_MS - DAY, "kept-young");
    // Every fetch-row field except body_deleted_at_ms (which §4.8 sets on the rows of a deleted body).
    const rows = () =>
      [...w.archive.listFetches(200), ...w.archive.listFetches(101)].map((f) => {
        return Object.fromEntries(Object.entries(f).filter(([k]) => k !== "body_deleted_at_ms"));
      });
    const deletedAt = () =>
      [...w.archive.listFetches(200), ...w.archive.listFetches(101)].map((f) => [
        f.id,
        f.body_deleted_at_ms,
      ]);
    const snapshot = () => ({
      fetches: rows(),
      pins: store.list(200),
      revisions: store.revisions(200),
      alerts: store.alerts(),
      series: store.getSeries("ab".repeat(32)),
    });
    const before = snapshot();
    const zerIds = w.archive.listFetches(200).map((f) => f.id);
    assert.ok(
      deletedAt().every(([, at]) => at === null),
      "nothing marked before the prune",
    );
    assert.ok(
      before.pins.length > 0 && before.revisions.length === 1 && before.alerts.length === 1,
    );
    w.status.set("Mkt1", live("Finalized"));
    await w.run();
    w.clock.now = T0 + FINAL_KEEP_MS;
    const r = await w.run();
    assert.equal(r.deleted.length, 2, "both ZER bodies were deleted");
    assert.deepEqual(snapshot(), before, "every field but body_deleted_at_ms is unchanged");
    // body_deleted_at_ms is set exactly on the rows whose body was deleted, and nowhere else.
    assert.deepEqual(deletedAt(), [
      ...zerIds.map((id) => [id, T0 + FINAL_KEEP_MS]),
      [kept.id, null],
    ]);
    for (const id of zerIds)
      assert.equal(w.archive.readBody(w.archive.getFetch(id)!.body_sha256), null);
    assert.ok(w.present(kept.sha));
    store.close();
  });
});

describe("prune: archive quota (per-signer byte cap)", () => {
  const D = (days: number): number => T0 - days * DAY;

  it("under the quota: no alert, only the D23 deletions", async () => {
    const w = world();
    w.put(101, D(1), "young", 100);
    w.status.set("Mkt1", OPEN);
    const r = await w.run({ quotaBytes: 1000 });
    assert.deepEqual(r.alerts, []);
    assert.deepEqual(r.deleted, []);
    assert.equal(r.bytes_before, 100);
    assert.equal(r.bytes_after, 100);
  });

  it("over the quota: oldest unlinked first (even under 14 d) until it fits; one alert", async () => {
    const w = world();
    w.status.set("Mkt1", OPEN);
    const live = w.put(200, INSIDE, "linked-open", 400);
    const u3 = w.put(101, D(3), "u3", 100);
    const u5 = w.put(101, D(5), "u5", 100);
    const u1 = w.put(101, D(1), "u1", 100);
    const u7 = w.put(101, D(7), "u7", 100);
    const r = await w.run({ quotaBytes: 600 });
    assert.deepEqual(r.deleted, [u7.sha, u5.sha]);
    assert.equal(r.bytes_before, 800);
    assert.equal(r.bytes_after, 600);
    assert.deepEqual(r.alerts, [{ kind: "archive_quota", subject: "archive_quota:0:2026-12-01" }]);
    for (const b of [live, u3, u1]) assert.ok(w.present(b.sha));
  });

  it("a shared body's age is its newest row", async () => {
    const w = world();
    w.status.set("Mkt1", OPEN);
    const s = w.put(101, D(10), "shared", 100);
    w.put(101, D(1), "shared", 100);
    const u4 = w.put(101, D(4), "u4", 100);
    const r = await w.run({ quotaBytes: 100 });
    assert.deepEqual(r.deleted, [u4.sha]);
    assert.ok(w.present(s.sha));
  });

  it("linked bodies are never deleted before final + 30 d; a cap that cannot be met alerts and stops (§4.8)", async () => {
    const w = world();
    const M2: MarketInfo = { ...M1, market: "Mkt2", source_id: 101, backup_id: null };
    w.markets = [M1, M2];
    w.status.set("Mkt1", live("Finalized")); // final_seen_at = now: well under 30 d
    w.status.set("Mkt2", OPEN);
    const fOld = w.put(200, utc(2026, 11, 18, 8, 30), "final-old", 200);
    const fNew = w.put(200, utc(2026, 11, 20, 8, 30), "final-new", 200);
    const open = w.put(101, INSIDE, "open", 500);
    const u = w.put(101, D(2), "unlinked", 100);
    const r = await w.run({ quotaBytes: 700 });
    assert.deepEqual(r.deleted, [u.sha], "only the unlinked body may go early");
    assert.equal(r.bytes_before, 1000);
    assert.equal(r.bytes_after, 900);
    assert.deepEqual(r.alerts, [{ kind: "archive_quota", subject: "archive_quota:0:2026-12-01" }]);
    for (const b of [fOld, fNew, open]) assert.ok(w.present(b.sha));
    const r2 = await w.run({ quotaBytes: 100 });
    assert.deepEqual(r2.deleted, []);
    assert.equal(r2.bytes_after, 900);
    assert.equal(r2.alerts.length, 1);
    // Once Mkt1 is final + 30 d, its bodies go by the D23 rule; the open market's body stays.
    w.clock.now = T0 + FINAL_KEEP_MS;
    const r3 = await w.run({ quotaBytes: 100 });
    assert.deepEqual([...r3.deleted].sort(), [fOld.sha, fNew.sha].sort());
    assert.ok(w.present(open.sha));
  });
});

describe("prune: §4.8 review regressions", () => {
  it("a scan without a previously seen, not-yet-final market → zero deletes and one alert", async () => {
    const w = world();
    w.status.set("Mkt1", live("Disputed"));
    await w.run();
    const old = w.put(101, T0 - 60 * DAY, "unlinked-old");
    w.markets = [];
    const r = await w.run();
    assert.equal(r.aborted, "market_missing");
    assert.deepEqual(r.deleted, []);
    assert.deepEqual(r.alerts, [
      { kind: "prune_market_missing", subject: "prune_market_missing:0:Mkt1" },
    ]);
    assert.ok(w.present(old.sha));
  });

  it("a market past final + 30 d may drop out of the scan", async () => {
    const w = world();
    w.status.set("Mkt1", live("Finalized"));
    await w.run();
    const old = w.put(101, T0 - 60 * DAY, "unlinked-old");
    w.clock.now = T0 + FINAL_KEEP_MS;
    w.markets = [];
    const r = await w.run();
    assert.equal(r.aborted, null);
    assert.ok(r.deleted.includes(old.sha));
  });

  it("series/pins for a market the scan does not return → abort (unscanned_market)", async () => {
    const w = world();
    const old = w.put(101, T0 - 60 * DAY, "unlinked-old");
    const store = openPinStore(w.stateDir, { signerIndex: 0, now: () => T0 });
    store.putSeries({
      raw_data_hash: "cd".repeat(32),
      market: "Mkt9",
      series_text: "POWOBS/1\n",
      fetch_ids: [1],
    });
    assert.deepEqual(store.seriesMarkets(), ["Mkt9"]);
    const r = await w.run({ pinMarkets: () => store.seriesMarkets() });
    assert.equal(r.aborted, "unscanned_market");
    assert.deepEqual(r.deleted, []);
    assert.ok(w.present(old.sha));
    store.close();
  });

  it("ages use the minimum chain time: a lagging status read or clock read keeps a 14-day-old body", async () => {
    const w = world();
    const b = w.put(101, T0 - 14 * DAY, "rec-14d");
    w.status.set("Mkt1", read("Proposed", T0 - 2 * DAY, T0 + 1000 * DAY));
    assert.deepEqual((await w.run()).deleted, [], "status read 2 days behind");
    w.status.set("Mkt1", OPEN);
    const lagClock = await w.run({ readClock: () => Promise.resolve(sec(T0 - 2 * DAY)) });
    assert.deepEqual(lagClock.deleted, [], "Clock read 2 days behind");
    assert.deepEqual((await w.run()).deleted, [b.sha], "both at T0");
  });

  it("wall time is not used for ages: a wall clock far ahead deletes nothing young", async () => {
    const w = world();
    const b = w.put(101, T0 - 1 * DAY, "young");
    const r = await w.run({ now: () => T0 + 400 * DAY });
    assert.deepEqual(r.deleted, []);
    assert.ok(w.present(b.sha));
  });

  it("a failing Clock read → chain_read_failed, zero deletes", async () => {
    const w = world();
    const old = w.put(101, T0 - 60 * DAY, "unlinked-old");
    const r = await w.run({ readClock: () => Promise.reject(new Error("rpc down")) });
    assert.equal(r.aborted, "chain_read_failed");
    assert.ok(w.present(old.sha));
  });

  it("a body re-referenced by a fetch during the run is not deleted (re-check in the write transaction)", async () => {
    const w = world();
    const old = w.put(101, T0 - 60 * DAY, "re-fetched");
    const r = await w.run({
      readStatus: () => {
        w.put(101, T0, "re-fetched"); // the same page fetched again while prune reads the chain
        return Promise.resolve(read("Proposed", T0, T0 + 1000 * DAY));
      },
    });
    assert.equal(r.aborted, null);
    assert.deepEqual(r.deleted, []);
    assert.ok(w.present(old.sha));
  });

  it("a sha shared with a source outside sourceIds is protected by that row", async () => {
    const w = world();
    const a = w.put(101, T0 - 60 * DAY, "cross-source");
    w.put(300, T0 - DAY, "cross-source"); // source 300 is not scanned by this run
    const r = await w.run();
    assert.deepEqual(r.deleted, []);
    assert.ok(w.present(a.sha));
  });

  it("body_deleted_at is set on every fetch row of a deleted body", async () => {
    const w = world();
    const a = w.put(101, T0 - 60 * DAY, "two-rows");
    const b = w.put(101, T0 - 50 * DAY, "two-rows");
    assert.equal(w.archive.getFetch(a.id)?.body_deleted_at_ms, null);
    const r = await w.run();
    assert.deepEqual(r.deleted, [a.sha]);
    assert.equal(w.archive.getFetch(a.id)?.body_deleted_at_ms, T0);
    assert.equal(w.archive.getFetch(b.id)?.body_deleted_at_ms, T0);
    assert.equal(bodyDeletedAt(w.stateDir, a.sha), T0);
  });

  it("archive.deleteBody: allow sees the rows of every source; false keeps the body", () => {
    const w = world();
    const a = w.put(101, T0 - 60 * DAY, "direct");
    w.put(300, T0, "direct");
    let seen: number[] = [];
    assert.equal(
      w.archive.deleteBody(a.sha, T0, (rows: FetchRow[]) => {
        seen = rows.map((x) => x.source_id).sort((x: number, y: number) => x - y);
        return false;
      }),
      false,
    );
    assert.deepEqual(seen, [101, 300]);
    assert.ok(w.present(a.sha));
    assert.equal(
      w.archive.deleteBody(a.sha, T0, () => true),
      true,
    );
    assert.equal(w.present(a.sha), false);
    assert.ok(w.archive.listFetches(300).every((x) => x.body_deleted_at_ms === T0));
  });
});

describe("prune: §4.8 re-check (pinMarkets required, deleteBody commits before unlinking)", () => {
  it("type level: deps without pinMarkets are not PruneDeps", () => {
    // Never called: checked by `npm run typecheck` (an unused @ts-expect-error fails it).
    const typeOnly = (d: PruneDeps): unknown => {
      const { pinMarkets: _p, ...rest } = d;
      // @ts-expect-error pinMarkets is required
      const bad: PruneDeps = rest;
      return [bad, _p];
    };
    assert.equal(typeof typeOnly, "function");
  });

  it("run time: deps without pinMarkets are refused before anything is read or deleted", async () => {
    const w = world();
    const old = w.put(101, T0 - 60 * DAY, "unlinked-old");
    let reads = 0;
    const deps = {
      archive: w.archive,
      stateDir: w.stateDir,
      signerIndex: 0,
      sourceIds: [101],
      now: () => T0,
      scanMarkets: () => {
        reads++;
        return Promise.resolve([]);
      },
      readClock: () => {
        reads++;
        return Promise.resolve(sec(T0));
      },
      readStatus: () => {
        reads++;
        return Promise.resolve({ ok: false as const });
      },
    };
    // Called through a loose signature: the object deliberately lacks pinMarkets.
    const loose = runPrune as (d: unknown) => Promise<unknown>;
    await assert.rejects(loose(deps), /pinMarkets/);
    assert.equal(reads, 0);
    assert.ok(w.present(old.sha));
  });

  it("a pinMarkets that throws aborts with zero deletes", async () => {
    const w = world();
    const old = w.put(101, T0 - 60 * DAY, "unlinked-old");
    const r = await w.run({
      pinMarkets: () => {
        throw new Error("pin store unreadable");
      },
    });
    assert.equal(r.aborted, "pin_markets_failed");
    assert.deepEqual(r.deleted, []);
    assert.ok(w.present(old.sha));
  });

  it("deleteBody: the file still exists just before COMMIT and is gone after", () => {
    const { stateDir } = freshArchive();
    let seenBeforeCommit: boolean | null = null;
    const a = openArchive(stateDir, {
      beforeDeleteCommit: (sha: string) => {
        seenBeforeCommit = existsSync(bodyPath(stateDir, sha));
      },
    });
    const raw = rawResponse("delete-order-body", { fetched_at_ms: T0 - 60 * DAY });
    const id = a.recordFetch({ source_id: 101, response: raw });
    assert.equal(
      a.deleteBody(raw.body_sha256, T0, () => true),
      true,
    );
    assert.equal(seenBeforeCommit, true, "not unlinked before COMMIT");
    assert.equal(existsSync(bodyPath(stateDir, raw.body_sha256)), false);
    assert.equal(a.getFetch(id)?.body_deleted_at_ms, T0);
    a.close();
  });

  it("deleteBody: a failed commit leaves the file and every row unchanged", () => {
    const { stateDir } = freshArchive();
    const a = openArchive(stateDir, {
      beforeDeleteCommit: () => {
        throw new Error("simulated commit failure");
      },
    });
    const raw = rawResponse("commit-fails-body", { fetched_at_ms: T0 - 60 * DAY });
    const id1 = a.recordFetch({ source_id: 101, response: raw });
    const id2 = a.recordFetch({ source_id: 300, response: raw });
    const before = [a.getFetch(id1), a.getFetch(id2)];
    assert.throws(() => a.deleteBody(raw.body_sha256, T0, () => true), /simulated commit failure/);
    assert.ok(existsSync(bodyPath(stateDir, raw.body_sha256)));
    assert.deepEqual(a.readBody(raw.body_sha256), raw.body);
    assert.deepEqual([a.getFetch(id1), a.getFetch(id2)], before);
    assert.equal(a.getFetch(id1)?.body_deleted_at_ms, null);
    a.close();
  });
});
