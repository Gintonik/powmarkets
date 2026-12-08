// docs/oracle.md §20.22 round 7 (2026-12-07) through the REAL checker service (mf-service-rig): a `clock_bad` gap taints
// its slot for the live round, the re-ingest and the evidence bundle; the `unwritable` gap is written BEFORE the ingest
// so after_gap is the same live and re-ingested; a restart inside the slot gives no second pin. THROWAWAY data.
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
const WS = A0;
const WE = utc(2026, 12, 12, 7);
const S11 = utc(2026, 12, 10, 10);
const H = (k: number) => A0 + k * HOUR;
const M = (h: number): string => ["0.80", "0.82", "0.84", "0.86", "0.88"][(h - H(-2)) / HOUR]!;
const reading = (h: number): Answer => ({ kind: "reading", m: M(h) });
const src = mfSource();
const URLS_AT = (slot: number): string[] =>
  parserFor(src)!
    .requests(src, "", "", slot)
    .map((q) => q.url);
type Checker = ReturnType<typeof freshChecker>;
const pin = (c: Checker) => c.pins.getAnchor(MF_AUTO_ID, A0);
const alerts = (r: { logs: { msg: string; fields?: Record<string, unknown> }[] }, kind: string) =>
  r.logs.filter((l) => l.msg === "alert" && String(l.fields?.["kind"]) === kind);
const rig = (c: Checker, start: number) =>
  mfRig({
    checker: c,
    start,
    sources: [src],
    window: { ws: WS, we: WE },
    random: () => 0,
    answer: reading,
  });
const evidenceDepth = (c: Checker): string[] => {
  const dir = writeEvidence({
    stateDir: c.stateDir,
    market: "Ev7ClockBad1111111111111111111111111111111",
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
  return existsSync(join(dir, "depth")) ? readdirSync(join(dir, "depth")) : [];
};

describe("round 7 (3): a clock_bad gap taints its slot for the live round, the re-ingest and the evidence", () => {
  it("the mark fails, the gap is written once, one alert; a later re-ingest with a good clock pins nothing and the evidence holds no snapshot of the slot", async () => {
    const c = freshChecker("mf7-clockbad");
    let ctl: ReturnType<typeof mfRig> | null = null;
    let rows = 0;
    const orig = c.archive.recordFetch.bind(c.archive);
    c.archive.recordFetch = (...a: Parameters<typeof orig>) => {
      const id = orig(...a);
      rows += 1;
      if (rows === 5) ctl!.clock.clockOk = () => false;
      return id;
    };
    const realMark = c.archive.markSlotClockBad.bind(c.archive);
    c.archive.markSlotClockBad = () => {
      throw new Error("disk full");
    };
    const a = rig(c, utc(2026, 12, 10, 9, 30));
    ctl = a;
    await a.runTo(utc(2026, 12, 10, 10, 3));
    assert.equal(pin(c), undefined);
    assert.equal(alerts(a, "clock_mark_failed").length, 1, "one alert per slot");
    assert.equal(
      c.archive.gaps(MF_AUTO_ID).filter((g) => g.reason === "clock_bad" && g.to_ms === S11).length,
      1,
      "one clock_bad gap per slot",
    );
    // the process is gone; the next one has a good clock and a working archive
    c.archive.markSlotClockBad = realMark;
    const round = meteofranceObsRoundFor(
      c.archive,
      MF_AUTO_ID,
      MF_STATION,
      "Europe/Paris",
      S11,
      URLS_AT(S11),
    );
    assert.equal(round.first, undefined, "the clock_bad gap does not taint the slot");
    const b = rig(c, utc(2026, 12, 10, 10, 20));
    await b.runTo(utc(2026, 12, 10, 10, 40));
    assert.equal(pin(c), undefined, "the re-ingest pinned a slot whose clock went bad");
    assert.deepEqual(evidenceDepth(c), [], "the evidence holds a snapshot of the tainted slot");
  });
});

/** The 13:00 round with nothing held; the `throwOn`th attempt throws. `ingestCrash` makes the first pins.ingest throw. */
async function final13(name: string, throwOn: number, ingestCrash = false, held = 2) {
  const c = freshChecker(name);
  const orig = c.archive.tryAttempt.bind(c.archive);
  let n = 0;
  (c.archive as { tryAttempt: unknown }).tryAttempt = (...a: Parameters<typeof orig>) => {
    n += 1;
    if (n === throwOn) throw new Error("disk full");
    return orig(...a);
  };
  const realIngest = c.pins.ingest.bind(c.pins);
  if (ingestCrash)
    (c.pins as { ingest: unknown }).ingest = () => {
      throw new Error("crash before the ingest");
    };
  for (const k of [-2, -1].slice(0, held))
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
  const r = rig(c, utc(2026, 12, 10, 11, 58));
  await r.runTo(utc(2026, 12, 10, 12, 3));
  return { c, r, restore: () => ((c.pins as { ingest: unknown }).ingest = realIngest) };
}

describe("round 7 (4): the unwritable gap comes before the ingest", () => {
  it("after_gap is the same for the live ingest and for a later re-ingest", async () => {
    const live = await final13("mf7-live", 3);
    const pl = pin(live.c);
    assert.ok(pl !== undefined, "no live pin (the test's premise)");
    const crashed = await final13("mf7-crash", 3, true);
    assert.equal(
      pin(crashed.c),
      undefined,
      "the crash did not stop the ingest (the test's premise)",
    );
    crashed.restore();
    const again = rig(crashed.c, utc(2026, 12, 10, 12, 20));
    await again.runTo(utc(2026, 12, 10, 12, 40));
    const pr = pin(crashed.c);
    assert.ok(pr !== undefined, "the re-ingest did not pin");
    assert.equal(pr.after_gap, pl.after_gap);
    assert.equal(pr.mm, pl.mm);
  });
  it("attempts 1 to 3 written and attempt 4 throws at the final slot: it pins from the hours it holds, and a restart inside the slot gives no second pin", async () => {
    const { c } = await final13("mf7-partial", 4, false, 0);
    // nothing held: attempts 1 to 3 (hours -2, -1, 0) are written and answered, the fourth throws: the final slot
    // pins from the three readings it holds
    const first = pin(c);
    assert.ok(first !== undefined, "no pin from the held hours");
    const again = rig(c, utc(2026, 12, 10, 12, 5));
    await again.runTo(utc(2026, 12, 10, 12, 14));
    assert.ok(c.pins.listAnchors(MF_AUTO_ID).length <= 1, "a second pin for the slot");
    assert.deepEqual(c.pins.anchorRevisions(MF_AUTO_ID), [], "a revision of the slot's pin");
    assert.equal(pin(c)?.mm, first.mm);
  });
});
