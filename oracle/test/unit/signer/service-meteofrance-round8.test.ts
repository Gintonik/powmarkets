// docs/oracle.md §20.22 round 8 (2026-12-07) through the REAL checker service (mf-service-rig): a slot whose round was
// already ingested live is not `open` at a restart, so a restart inside its 15 minutes sends no further hour request and
// the evidence bundle rebuilds exactly the round the live pin was made from. THROWAWAY data; no network.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { parserFor } from "../../../src/adapter.ts";
import { meteofranceObsRoundFor } from "../../../src/meteofrance-round.ts";
import { writeEvidence } from "../../../src/signer/evidence.ts";
import { freshChecker } from "../../helpers/depth-auto.ts";
import { HOUR, MF_AUTO_ID, MF_STATION, utc } from "../../helpers/meteofrance-obs.ts";
import { mfRig, mfSource, sec, type Answer } from "../../helpers/mf-service-rig.ts";
import { installOfflineFetch } from "../../helpers/readers.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

const A0 = utc(2026, 12, 10, 7);
const WS = A0;
const WE = utc(2026, 12, 12, 7);
const S13 = utc(2026, 12, 10, 12);
const H = (k: number) => A0 + k * HOUR;
const M = (h: number): string => ["0.80", "0.82", "0.84", "0.86", "0.88"][(h - H(-2)) / HOUR]!;
const reading = (h: number): Answer => ({ kind: "reading", m: M(h) });
const src = mfSource();
const URLS_AT = (slot: number): string[] =>
  parserFor(src)!
    .requests(src, "", "", slot)
    .map((q) => q.url);
type Checker = ReturnType<typeof freshChecker>;
const rig = (c: Checker, start: number) =>
  mfRig({
    checker: c,
    start,
    sources: [src],
    window: { ws: WS, we: WE },
    random: () => 0,
    answer: reading,
  });

describe("round 8 (3): a partial final round that pinned live is not resumed by a restart", () => {
  it("attempts 1 to 3 written, the 4th throws, the live ingest pins from three hours; a restart inside the slot sends NO further request and the evidence reproduces the pin", async () => {
    const c = freshChecker("mf8-partial");
    const orig = c.archive.tryAttempt.bind(c.archive);
    let n = 0;
    let broken = true;
    (c.archive as { tryAttempt: unknown }).tryAttempt = (...a: Parameters<typeof orig>) => {
      n += 1;
      if (broken && n === 4) throw new Error("disk full");
      return orig(...a);
    };
    const a = rig(c, utc(2026, 12, 10, 12, 1));
    await a.runTo(utc(2026, 12, 10, 12, 3));
    const pin = c.pins.getAnchor(MF_AUTO_ID, A0);
    assert.ok(pin !== undefined, "no live pin (the test's premise)");
    assert.equal(a.calls.length, 3, "three hours were asked before the throw");
    // the disk is back; the process restarts inside the slot's 15 minutes
    broken = false;
    const b = rig(c, utc(2026, 12, 10, 12, 5));
    await b.runTo(utc(2026, 12, 10, 12, 14));
    assert.deepEqual(
      b.calls.map((x) => x.url),
      [],
      "the restart asked an hour of a slot that was already ingested",
    );
    const still = c.pins.getAnchor(MF_AUTO_ID, A0);
    assert.ok(still !== undefined);
    assert.equal(still.mm, pin.mm);
    assert.equal(still.fetch_id, pin.fetch_id);
    assert.equal(still.capture_ms, pin.capture_ms);
    assert.deepEqual(c.pins.anchorRevisions(MF_AUTO_ID), []);
    // the evidence rebuilds the round the pin was made from
    const round = meteofranceObsRoundFor(
      c.archive,
      MF_AUTO_ID,
      MF_STATION,
      "Europe/Paris",
      S13,
      URLS_AT(S13),
    );
    assert.equal(round.capture_ms, pin.capture_ms, "the rebuilt round has another capture");
    assert.equal(round.first?.id, pin.fetch_id, "the rebuilt round is carried by another row");
    assert.equal(round.members.length, 3, "the rebuilt round holds another number of hours");
    const dir = writeEvidence({
      stateDir: c.stateDir,
      market: "Ev8Partial11111111111111111111111111111111",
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
    const stamp = `${new Date(pin.capture_ms).toISOString().slice(0, 19).replace(/[-:]/g, "")}Z`;
    const files = existsSync(join(dir, "depth")) ? readdirSync(join(dir, "depth")) : [];
    assert.ok(
      files.some((f) => f.startsWith(stamp)),
      `no evidence snapshot at the pin's capture ${stamp}: ${files.join()}`,
    );
    assert.equal(
      files.filter((f) => !f.startsWith(stamp) && f.includes("20261210T12")).length,
      0,
      `a second snapshot of the slot: ${files.join()}`,
    );
  });
});

// round 9 (11): a slot ingested live gets neither a further hour nor a `stopped` gap (and no archive_gap alert) from a
// restart, so the `after_gap` of the next pin does not depend on when the process restarted.
describe("round 9 (11): a restart after a live ingest writes no `stopped` gap", () => {
  const S11 = utc(2026, 12, 10, 10);
  const stopped = (c: Checker) => c.archive.gaps(MF_AUTO_ID).filter((g) => g.reason === "stopped");
  const roundAt = (c: Checker, slot: number) =>
    meteofranceObsRoundFor(c.archive, MF_AUTO_ID, MF_STATION, "Europe/Paris", slot, URLS_AT(slot));
  const parsedIds = (c: Checker) =>
    c.archive
      .listFetches(MF_AUTO_ID)
      .filter((r) => r.parse !== null)
      .map((r) => r.id);
  const gapAlerts = (r: { logs: { msg: string; fields?: Record<string, unknown> }[] }) =>
    r.logs.filter((l) => l.msg === "alert" && String(l.fields?.["kind"]) === "archive_gap");

  it("an 11:00 round cut by the cap and ingested: a restart at +5 minutes asks nothing, adds no second ingested row, no gap, no alert", async () => {
    const c = freshChecker("mf9-cap");
    const orig = c.archive.tryAttempt.bind(c.archive);
    let n = 0;
    let capped = true;
    (c.archive as { tryAttempt: unknown }).tryAttempt = (...a: Parameters<typeof orig>) => {
      n += 1;
      if (capped && n === 4) return false; // the cap: no 4th request
      return orig(...a);
    };
    const a = rig(c, utc(2026, 12, 10, 9, 58));
    await a.runTo(utc(2026, 12, 10, 10, 3));
    assert.equal(a.calls.length, 3, "three hours were asked before the cap (the premise)");
    const parsed = parsedIds(c);
    assert.ok(parsed.length > 0, "the round was not ingested live (the premise)");
    const live = roundAt(c, S11);
    const pin = c.pins.getAnchor(MF_AUTO_ID, A0);
    assert.deepEqual(stopped(c), [], "a gap before the restart");
    capped = false;
    const b = rig(c, utc(2026, 12, 10, 10, 5));
    await b.runTo(utc(2026, 12, 10, 10, 14));
    assert.deepEqual(
      b.calls.map((x) => x.url),
      [],
      "the restart asked an hour of an ingested slot",
    );
    assert.deepEqual(parsedIds(c), parsed, "a second ingested row");
    assert.deepEqual(stopped(c), [], "the restart wrote a stopped gap");
    assert.equal(gapAlerts(b).length, 0, "the restart raised archive_gap");
    assert.deepEqual(c.pins.getAnchor(MF_AUTO_ID, A0), pin, "the pin changed");
    assert.deepEqual(c.pins.anchorRevisions(MF_AUTO_ID), []);
    const after = roundAt(c, S11);
    assert.equal(after.capture_ms, live.capture_ms);
    assert.equal(after.first?.id, live.first?.id);
    assert.equal(after.members.length, live.members.length);
  });

  it("clause 2: a 13:00 round carried by an 11:00 member (no row of its own slot) is ingested too: no hour, no gap", async () => {
    const c = freshChecker("mf9-clause2");
    const orig = c.archive.tryAttempt.bind(c.archive);
    let n = 0;
    let broken = true;
    (c.archive as { tryAttempt: unknown }).tryAttempt = (...x: Parameters<typeof orig>) => {
      n += 1;
      if (broken && n === 7) throw new Error("disk full"); // the 2nd attempt of the 13:00 slot
      return orig(...x);
    };
    let phase = 11;
    const answer = (h: number): Answer => {
      const k = (h - H(-2)) / HOUR;
      if (phase === 11) return k <= 2 ? reading(h) : { kind: "other-time" };
      return { kind: "network" }; // the 13:00 calls get no response: no row of that slot
    };
    const mk = (start: number) =>
      mfRig({
        checker: c,
        start,
        sources: [src],
        window: { ws: WS, we: WE },
        random: () => 0,
        answer,
      });
    const a = mk(utc(2026, 12, 10, 9, 58));
    await a.runTo(utc(2026, 12, 10, 11, 59));
    phase = 13;
    await a.runTo(utc(2026, 12, 10, 12, 3));
    const rows13 = c.archive.listFetches(MF_AUTO_ID).filter((r) => r.slot_ms === S13);
    assert.equal(rows13.length, 0, "the 13:00 slot has a row of its own (the premise)");
    assert.ok(c.archive.hasAttempt(MF_AUTO_ID, S13), "no attempt in the 13:00 slot (the premise)");
    const pin = c.pins.getAnchor(MF_AUTO_ID, A0);
    assert.ok(pin !== undefined, "no live pin from the 13:00 round (the premise)");
    const parsed = parsedIds(c);
    broken = false;
    const b = mk(utc(2026, 12, 10, 12, 5));
    await b.runTo(utc(2026, 12, 10, 12, 14));
    assert.deepEqual(
      b.calls.map((x) => x.url),
      [],
      "the restart asked an hour of an ingested slot",
    );
    assert.deepEqual(parsedIds(c), parsed, "a second ingested row");
    assert.deepEqual(stopped(c), [], "the restart wrote a stopped gap");
    assert.equal(gapAlerts(b).length, 0, "the restart raised archive_gap");
    assert.deepEqual(c.pins.getAnchor(MF_AUTO_ID, A0), pin, "the pin changed");
    assert.equal(roundAt(c, S13).capture_ms, pin.capture_ms);
  });
});
