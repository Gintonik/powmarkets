// docs/oracle.md §20.22 (round 5, 2026-12-07) through the REAL checker service, fakes at its edges (mf-service-rig):
// a clock that turns bad AFTER the last call (the reads before the ingest) is persisted for the slot, so the live
// round, the re-ingest and the evidence bundle agree; an unwritable attempt log does not skip the ingest; a failing
// dropAttempt on the cancel path is logged, not thrown. THROWAWAY data; no network.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { parserFor } from "../../../src/adapter.ts";
import { meteofranceObsRoundFor } from "../../../src/meteofrance-round.ts";
import { writeEvidence } from "../../../src/signer/evidence.ts";
import { freshChecker } from "../../helpers/depth-auto.ts";
import {
  HOUR,
  MF_AUTO_ID,
  MF_STATION,
  mfBody,
  rawResponse,
  utc,
} from "../../helpers/meteofrance-obs.ts";
import { mfRig, mfSource, sec, type Answer } from "../../helpers/mf-service-rig.ts";
import { installOfflineFetch } from "../../helpers/readers.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

const A0 = utc(2026, 12, 10, 7);
const S13 = utc(2026, 12, 10, 12);
const WS = A0;
const WE = utc(2026, 12, 12, 7);
const S11 = utc(2026, 12, 10, 10);
const START = utc(2026, 12, 10, 9, 30);
const H = (k: number) => A0 + k * HOUR;
const M = (h: number): string => ["0.80", "0.82", "0.84", "0.86", "0.88"][(h - H(-2)) / HOUR]!;
const reading = (h: number): Answer => ({ kind: "reading", m: M(h) });
const src = mfSource();
const URLS_AT = (slot: number): string[] =>
  parserFor(src)!
    .requests(src, "", "", slot)
    .map((q) => q.url);
const pin = (c: ReturnType<typeof freshChecker>) => c.pins.getAnchor(MF_AUTO_ID, A0);
const alerts = (r: { logs: { msg: string; fields?: Record<string, unknown> }[] }, kind: string) =>
  r.logs.filter((l) => l.msg === "alert" && String(l.fields?.["kind"]) === kind);

/** Three good readings (hours -2 ... 0) archived as the 11:00 round of this checker (clock good, no parse yet). */
function seed3(c: ReturnType<typeof freshChecker>): void {
  for (const k of [-2, -1, 0])
    c.archive.recordFetch({
      source_id: MF_AUTO_ID,
      response: rawResponse(
        mfBody(H(k), { sss: M(H(k)) }),
        URLS_AT(S11)[k + 2]!,
        S11 + 2000 + k * 10,
      ),
      slot_ms: S11,
      clock_ok: true,
    });
}

describe("audit M2: a clock that turns bad after the last call is persisted for the slot", () => {
  it("clockOk is true through the loop and false at the reads before the ingest: no pin, no `first`, no evidence snapshot or body", async () => {
    const c = freshChecker("mf5-lateclock");
    let ctl: ReturnType<typeof mfRig> | null = null;
    let rows = 0;
    const orig = c.archive.recordFetch.bind(c.archive);
    c.archive.recordFetch = (...a: Parameters<typeof orig>) => {
      const id = orig(...a);
      rows += 1;
      if (rows === 5) ctl!.clock.clockOk = () => false; // after the last row: only the later reads see it
      return id;
    };
    const r = mfRig({
      checker: c,
      start: START,
      sources: [src],
      window: { ws: WS, we: WE },
      random: () => 0,
      answer: reading,
    });
    ctl = r;
    await r.runTo(utc(2026, 12, 10, 10, 3));
    assert.equal(r.calls.length, 5);
    const slotRows = c.archive.listFetches(MF_AUTO_ID).filter((x) => x.slot_ms === S11);
    assert.ok(
      slotRows.every((x) => x.clock_ok === true),
      "the rows were recorded with a good clock (the test's premise)",
    );
    assert.equal(pin(c), undefined, "pinned from a round whose clock went bad before the ingest");
    const round = meteofranceObsRoundFor(
      c.archive,
      MF_AUTO_ID,
      MF_STATION,
      "Europe/Paris",
      S11,
      URLS_AT(S11),
    );
    assert.equal(
      round.first,
      undefined,
      "the slot is not tainted for the re-ingest and the evidence",
    );
    const dir = writeEvidence({
      stateDir: c.stateDir,
      market: "Ev5LateClock11111111111111111111111111111111",
      onchain: { market_id: "9", status: "Disputed", source_id: src.id },
      rulesText: null,
      entry: src,
      backup: null,
      observation: null,
      verdict: "no data",
      archive: c.archive,
      pins: c.pins,
      sinceMs: WS - 86_400_000,
      window: { start_s: sec(WS), end_s: sec(WE) },
    });
    const files = existsSync(join(dir, "depth")) ? readdirSync(join(dir, "depth")) : [];
    assert.deepEqual(files, [], `the evidence holds a snapshot or body: ${files.join()}`);
    // and a restart's re-ingest agrees
    const b = mfRig({
      checker: c,
      start: utc(2026, 12, 10, 10, 20),
      sources: [src],
      window: { ws: WS, we: WE },
      random: () => 0,
      answer: reading,
    });
    await b.runTo(utc(2026, 12, 10, 10, 40));
    assert.equal(pin(c), undefined, "the restart's re-ingest pinned the refused round");
  });
});

describe("review M2 / audit L1: an unwritable attempt log does not skip the ingest", () => {
  it("13:00 final slot, 3 readings held from 11:00, the attempt throws on its FIRST url: nothing is on file for the slot, so no pin (round 6); the alert and the unwritable gap are there, no fetch_failed gap, no source_down", async () => {
    const c = freshChecker("mf5-unwritable-pin");
    seed3(c);
    (c.archive as { tryAttempt: unknown }).tryAttempt = () => {
      throw new Error("disk full");
    };
    const r = mfRig({
      checker: c,
      start: utc(2026, 12, 10, 11, 58),
      sources: [src],
      window: { ws: WS, we: WE },
      random: () => 0,
      answer: reading,
    });
    await r.runTo(utc(2026, 12, 10, 12, 10));
    assert.equal(r.calls.length, 0, "a call was sent without its attempt");
    assert.ok(alerts(r, "archive_unwritable").length >= 1, "no archive_unwritable alert");
    assert.equal(pin(c), undefined, "a pin its evidence bundle could not back");
    const gaps = c.archive.gaps(MF_AUTO_ID);
    assert.ok(
      gaps.some((g) => g.reason === "unwritable" && g.to_ms === S13),
      JSON.stringify(gaps),
    );
    assert.deepEqual(
      gaps.filter((g) => g.reason === "fetch_failed"),
      [],
    );
    assert.equal(alerts(r, "source_down").length, 0);
  });
  it("the throw comes on call 3: what the archive holds is ingested or an `unwritable` gap is written", async () => {
    const c = freshChecker("mf5-unwritable-3");
    const orig = c.archive.tryAttempt.bind(c.archive);
    let n = 0;
    (c.archive as { tryAttempt: unknown }).tryAttempt = (...a: Parameters<typeof orig>) => {
      n += 1;
      if (n === 3) throw new Error("disk full");
      return orig(...a);
    };
    const r = mfRig({
      checker: c,
      start: START,
      sources: [src],
      window: { ws: WS, we: WE },
      random: () => 0,
      answer: reading,
    });
    await r.runTo(utc(2026, 12, 10, 10, 10));
    assert.equal(r.calls.length, 2);
    const gaps = c.archive.gaps(MF_AUTO_ID);
    assert.ok(
      pin(c) !== undefined || gaps.some((g) => g.reason === "unwritable" && g.to_ms === S11),
      `neither a pin nor an unwritable gap: ${JSON.stringify(gaps)}`,
    );
    assert.deepEqual(
      gaps.filter((g) => g.reason === "fetch_failed"),
      [],
    );
    assert.ok(alerts(r, "archive_unwritable").length >= 1);
  });
});

describe("review L5: a dropAttempt that throws on the cancel path is logged, not thrown", () => {
  it("the cancelled call's dropAttempt fails: no source_failed, a log line, the round is still left to the restart", async () => {
    const c = freshChecker("mf5-dropfail");
    c.archive.dropAttempt = () => {
      throw new Error("disk full");
    };
    let ctl: ReturnType<typeof mfRig> | null = null;
    const r = mfRig({
      checker: c,
      start: START,
      sources: [src],
      window: { ws: WS, we: WE },
      random: () => 0,
      answer: reading,
      cancelCall: (n) => {
        if (n === 3) {
          ctl!.svc.stop();
          return true;
        }
        return false;
      },
    });
    ctl = r;
    await r.runTo(utc(2026, 12, 10, 10, 5));
    assert.equal(r.calls.length, 2);
    assert.ok(!r.logs.some((l) => l.msg === "source_failed"), "the throw escaped the round");
    assert.ok(
      r.logs.some((l) => l.msg === "attempt_drop_failed"),
      JSON.stringify(r.logs.map((l) => l.msg)),
    );
  });
});
