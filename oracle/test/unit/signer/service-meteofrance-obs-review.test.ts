// docs/oracle.md §20.22 rulings 10-12 (review and audit) through the REAL checker service, fakes at its edges:
//  10. anchor completeness: at 11:00 an anchor pins only if all five hours have an accepted answer (a reading, null,
//      [] or another-time record; never a failed call or a refused body); otherwise nothing pins at 11:00 and the
//      13:00 slot combines the accepted answers of both slots, is final and pins from >= 3 valid readings;
//  11. the random 0-60 s start of a slot's calls, and a slow API never makes another network's slot missed;
//  12. evidence and crash re-ingest are built from exactly the fetch ids the round used.
// Written from the spec only. THROWAWAY data; no network (installOfflineFetch).
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { observe } from "../../../src/settle.ts";
import { writeEvidence } from "../../../src/signer/evidence.ts";
import { loadSources, type SourceEntry } from "../../../src/sources.ts";
import { lockFor, writeDepthSources } from "../../helpers/depth.ts";
import { freshChecker, lookup, v4Spec } from "../../helpers/depth-auto.ts";
import {
  HOUR,
  MF_AUTO_ID,
  MIN,
  anchorUrls,
  mfAutoEntry,
  mfBody,
  rawResponse,
  utc,
} from "../../helpers/meteofrance-obs.ts";
import { mfRig, mfSource, sec, type Answer } from "../../helpers/mf-service-rig.ts";
import { nwacAutoEntry, nwacDoc } from "../../helpers/nwac.ts";
import { ORACLE_ROOT } from "../../helpers/paths.ts";
import { installOfflineFetch } from "../../helpers/readers.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

const A0 = utc(2026, 12, 10, 7); // 08:00 CET
const WS = A0;
const WE = utc(2026, 12, 12, 7);
const S11 = utc(2026, 12, 10, 10);
const S13 = utc(2026, 12, 10, 12);
const START = utc(2026, 12, 10, 9, 30);
const H = (k: number) => A0 + k * HOUR; // k = -2 ... 2
/** metres by hour: 0.80 0.82 0.84 0.86 0.88 for a-2 ... a+2 (median of five 0.84, of the last three 0.86) */
const M = (h: number): string => ["0.80", "0.82", "0.84", "0.86", "0.88"][(h - H(-2)) / HOUR]!;
const reading = (h: number): Answer => ({ kind: "reading", m: M(h) });
const src = mfSource();
const pin = (c: ReturnType<typeof freshChecker>) => c.pins.getAnchor(MF_AUTO_ID, A0);

describe("§20.22 ruling 10: anchor completeness", () => {
  it("11:00: 429 for a-2 and a-1, readings for the rest; 13:00: all readings. Nothing pins at 11:00; the anchor is the median of ALL five (840), not of the three of 11:00 (860)", async () => {
    const r = mfRig({
      start: START,
      sources: [src],
      window: { ws: WS, we: WE },
      answer: (h, at) => (at < S13 && (h === H(-2) || h === H(-1)) ? { kind: "429" } : reading(h)),
    });
    await r.runTo(utc(2026, 12, 10, 11, 59));
    assert.equal(pin(r.c), undefined, "pinned from a partial 11:00 round");
    await r.runTo(utc(2026, 12, 10, 13, 30));
    const p = pin(r.c);
    assert.ok(p !== undefined, "no anchor pinned");
    assert.equal(p.mm, 840, JSON.stringify(p));
    assert.equal(p.n_valid, 5);
  });
  it("a refused-body hour (a 200 with two records) leaves the other hours intact: nothing at 11:00, at 13:00 (final) the anchor pins from the four readings (lower median 820)", async () => {
    const r = mfRig({
      start: START,
      sources: [src],
      window: { ws: WS, we: WE },
      answer: (h) => (h === H(-1) ? { kind: "refused" } : reading(h)),
    });
    await r.runTo(utc(2026, 12, 10, 11, 59));
    assert.equal(pin(r.c), undefined);
    await r.runTo(utc(2026, 12, 10, 13, 30));
    const p = pin(r.c);
    assert.ok(p !== undefined, "no anchor pinned");
    assert.equal(p.n_valid, 4, JSON.stringify(p));
    assert.equal(p.mm, 840, JSON.stringify(p)); // 0.80 0.84 0.86 0.88 -> lower median 0.84
  });
  it("all five hours answered at 11:00 (one of them sss null): the anchor pins at 11:00 from the four readings", async () => {
    const r = mfRig({
      start: START,
      sources: [src],
      window: { ws: WS, we: WE },
      answer: (h) => (h === H(2) ? { kind: "null" } : reading(h)),
    });
    await r.runTo(utc(2026, 12, 10, 11, 59));
    const p = pin(r.c);
    assert.ok(p !== undefined, "no anchor pinned");
    assert.equal(p.n_valid, 4, JSON.stringify(p));
    assert.equal(p.mm, 820, JSON.stringify(p)); // 0.80 0.82 0.84 0.86 -> lower median 0.82
  });
  it("a [] at a+2 does not keep the day open when the other four hours answered (all five accepted): pinned at 11:00", async () => {
    const r = mfRig({
      start: START,
      sources: [src],
      window: { ws: WS, we: WE },
      answer: (h) => (h === H(2) ? { kind: "empty" } : reading(h)),
    });
    await r.runTo(utc(2026, 12, 10, 11, 59));
    assert.ok(pin(r.c) !== undefined);
  });
  it("two checkers with different 11:00 timing (one saw a 429 at a-1, one did not) end with the SAME anchor when 13:00 is complete", async () => {
    const a = mfRig({
      start: START,
      sources: [src],
      window: { ws: WS, we: WE },
      answer: (h, at) => (at < S13 && h === H(-1) ? { kind: "429" } : reading(h)),
    });
    const b = mfRig({ start: START, sources: [src], window: { ws: WS, we: WE }, answer: reading });
    await a.runTo(utc(2026, 12, 10, 13, 30));
    await b.runTo(utc(2026, 12, 10, 13, 30));
    assert.equal(pin(a.c)?.mm, pin(b.c)?.mm);
    assert.equal(pin(a.c)?.mm, 840);
  });
  it("review HIGH: four readings and a 429 at 11:00, a network failure (no response at all) of the last call at 13:00: the final round still pins the lower median of the four (820)", async () => {
    const r = mfRig({
      start: START,
      sources: [src],
      window: { ws: WS, we: WE },
      answer: (h, at) =>
        h === H(2) ? (at < S13 ? { kind: "429" } : { kind: "network" }) : reading(h),
    });
    await r.runTo(utc(2026, 12, 10, 11, 59));
    assert.equal(pin(r.c), undefined, "pinned at 11:00 from four hours");
    await r.runTo(utc(2026, 12, 10, 13, 30));
    const p = pin(r.c);
    assert.ok(p !== undefined, "no anchor pinned: the 13:00 round was not final");
    assert.equal(p.n_valid, 4, JSON.stringify(p));
    assert.equal(p.mm, 820, JSON.stringify(p)); // 0.80 0.82 0.84 0.86 -> lower median 0.82
  });
  it("review HIGH: the 13:00 slot has an attempt and no row at all when every 13:00 call fails", async () => {
    const answer = (h: number, at: number): Answer =>
      h === H(2) ? (at < S13 ? { kind: "429" } : { kind: "network" }) : reading(h);
    const a = mfRig({ start: START, sources: [src], window: { ws: WS, we: WE }, answer });
    await a.runTo(utc(2026, 12, 10, 13, 30));
    assert.ok(pin(a.c) !== undefined);
    assert.ok(a.c.archive.attemptSlots(MF_AUTO_ID).includes(S13), "no 13:00 attempt recorded");
    assert.ok(
      !a.c.archive.listFetches(MF_AUTO_ID).some((x) => x.slot_ms === S13),
      "the 13:00 slot has a row (the test needs none)",
    );
  });
  it("audit M1: the a+2 hour answered by the a+1 record at 11:00 (nearest, not published yet): nothing pins at 11:00; at 13:00 all five are readings and pin (840)", async () => {
    const run = async (random: number) => {
      const r = mfRig({
        start: START,
        sources: [src],
        window: { ws: WS, we: WE },
        random: () => random,
        answer: (h, at) => (h === H(2) && at < S13 ? { kind: "other-time" } : reading(h)),
      });
      await r.runTo(utc(2026, 12, 10, 11, 59));
      assert.equal(pin(r.c), undefined, "pinned at 11:00 from a stale a+2");
      await r.runTo(utc(2026, 12, 10, 13, 30));
      return pin(r.c);
    };
    const p1 = await run(0);
    assert.ok(p1 !== undefined, "no anchor at 13:00");
    assert.equal(p1.n_valid, 5, JSON.stringify(p1));
    assert.equal(p1.mm, 840, JSON.stringify(p1));
    const p2 = await run(0.97);
    assert.equal(p2?.mm, p1.mm, "two rigs with different random() reached different pins");
    assert.equal(p2.n_valid, 5);
  });
  it("fewer than 3 valid readings at 13:00 (final): no anchor, never 0", async () => {
    const r = mfRig({
      start: START,
      sources: [src],
      window: { ws: WS, we: WE },
      answer: (h) => (h === H(-2) || h === H(0) ? reading(h) : { kind: "empty" }),
    });
    await r.runTo(utc(2026, 12, 10, 13, 30));
    assert.equal(pin(r.c), undefined);
  });
});

describe("§20.22 ruling 11: the random start of a slot's calls", () => {
  it("random 0.5: the 11:00 round's calls start 30 s after the slot (first tick at or after 11:00:30), never before", async () => {
    const r = mfRig({
      start: START,
      sources: [src],
      window: { ws: WS, we: WE },
      random: () => 0.5,
    });
    await r.runTo(utc(2026, 12, 10, 11, 59));
    assert.ok(r.calls.length >= 5);
    for (const c of r.calls) assert.ok(c.at >= S11 + 30_000, new Date(c.at).toISOString());
    assert.equal(r.calls[0]!.at, S11 + MIN, "first call at the first tick after 11:00:30");
  });
  it("random 0: the calls start at the slot", async () => {
    const r = mfRig({ start: START, sources: [src], window: { ws: WS, we: WE }, random: () => 0 });
    await r.runTo(utc(2026, 12, 10, 11, 59));
    assert.equal(r.calls[0]!.at, S11);
  });
  it("the delay is below one minute whatever the random value (0.999...)", async () => {
    const r = mfRig({
      start: START,
      sources: [src],
      window: { ws: WS, we: WE },
      random: () => 0.9999999,
    });
    await r.runTo(utc(2026, 12, 10, 11, 59));
    assert.ok(r.calls[0]!.at < S11 + 60_000 + MIN);
  });
});

describe("§20.22 ruling 11: a slow API never makes another network's slot count as missed", () => {
  it("MF calls that move the clock by 16 min each (timeouts) do not stop the nwac source's 11:00 slot of the same instant", async () => {
    // an nwac source on the same Europe/Paris slots, with a LOWER priority in id order than the MF one (id 700 > 570)
    const nw = nwacAutoEntry({ id: 700 });
    nw["tz"] = "Europe/Paris";
    nw["day"] = { tz: "Europe/Paris", ends_at: "08:00", label: "end" };
    const doc = nwacDoc([nw]);
    doc.sources.push(mfAutoEntry());
    const files = writeDepthSources(makeTmpDir("mf-nwac-src"), doc, lockFor(doc));
    const all = loadSources(files.sources, files.lock);
    const mf = all.get(MF_AUTO_ID)!;
    const nwac: SourceEntry = all.get(700)!;
    const nwacCalls: number[] = [];
    let wallRef: { now: number } | null = null;
    const r = mfRig({
      start: START,
      sources: [mf, nwac],
      window: { ws: WS, we: WE },
      answer: () => ({ kind: "network" }),
      onMfCall: () => {
        // a timeout: the wall clock moves 16 minutes during every Météo-France call
        if (wallRef !== null) wallRef.now += 16 * MIN;
      },
      other: (req, at) => {
        nwacCalls.push(at);
        return { ok: false as const, error: "network" as const, detail: "x", url: req.url };
      },
    });
    wallRef = r.wall;
    await r.runTo(utc(2026, 12, 10, 12, 59));
    assert.ok(nwacCalls.length > 0, "the nwac source never fetched");
    assert.ok(
      nwacCalls[0]! >= S11 && nwacCalls[0]! < S11 + 15 * MIN,
      `nwac slot ran late: ${new Date(nwacCalls[0]!).toISOString()}`,
    );
    assert.ok(
      !r.logs.some(
        (l) =>
          l.msg === "alert" &&
          String(l.fields?.["kind"]) === "archive_gap" &&
          String(l.fields?.["subject"]).includes(":700:"),
      ),
      "the nwac slot was counted as missed (archive_gap)",
    );
  });
});

describe("§20.22 ruling 12: evidence and restart use exactly the fetch ids the round used", () => {
  /** 11:00: a-2 reading, a-1 429, a refused 200, a+1 reading, a+2 null. 13:00: a-1 and a readings, a+2 fails. */
  const WE1 = A0 + 24 * HOUR;
  const scripted = (h: number, at: number): Answer => {
    if (h >= A0 + 22 * HOUR) return { kind: "reading", m: "0.95" }; // the next day, all good
    if (at < S13) {
      if (h === H(-1)) return { kind: "429" };
      if (h === H(0)) return { kind: "refused" };
      if (h === H(2)) return { kind: "null" };
      return reading(h);
    }
    if (h === H(2)) return { kind: "network" };
    return reading(h);
  };
  function bundle(c: ReturnType<typeof freshChecker>): string {
    const r = observe(v4Spec(src, WS, WE1, 500), lookup(c.pins), WE1 + 6 * HOUR);
    const o = r.observation;
    return writeEvidence({
      stateDir: c.stateDir,
      market: "EvMfo1111111111111111111111111111111111111111",
      onchain: {
        market_id: "9",
        status: "Disputed",
        source_id: src.id,
        report_value_mm: o?.value_mm ?? null,
        report_observed_until: o === null ? null : o.observed_until.toString(),
        report_raw_data_hash: o?.raw_data_hash ?? null,
        dispute_deadline: "0",
      },
      rulesText: null,
      entry: src,
      backup: null,
      observation: o,
      verdict: "agree",
      archive: c.archive,
      pins: c.pins,
      sinceMs: WS - 86_400_000,
      window: { start_s: sec(WS), end_s: sec(WE1) },
    });
  }
  it("the bundle holds exactly the accepted answers (no 429, no refused 200), the earlier-slot null included, and verify-evidence rebuilds the same anchor", async () => {
    const r = mfRig({
      start: START,
      sources: [src],
      window: { ws: WS, we: WE1 },
      answer: scripted,
    });
    await r.runTo(utc(2026, 12, 11, 13, 30));
    const p = pin(r.c);
    assert.ok(p !== undefined, "no anchor pinned");
    assert.equal(p.mm, 820, JSON.stringify(p)); // 0.80 0.82 0.84 0.86 -> lower median 0.82
    const dir = bundle(r.c);
    const all = readdirSync(join(dir, "depth")).sort();
    // the 11:00 round (3 accepted answers) and the 13:00 round (5), each under its own capture stamp
    assert.equal(all.filter((f) => f.startsWith("20261210T10")).length, 3, all.join("\n"));
    const files = all.filter((f) => f.startsWith("20261210T12"));
    assert.equal(files.length, 5, all.join("\n"));
    const body = (n: string) => readFileSync(join(dir, "depth", n), "utf8");
    for (const f of files) {
      const t = body(f);
      assert.ok(t.startsWith("[{") || t === "[]", `${f}: not a single accepted record`);
      assert.doesNotMatch(t, /throttled/, `${f}: a 429 body in the bundle`);
      assert.equal(
        (t.match(/"geo_id_insee"/g) ?? []).length <= 1,
        true,
        `${f}: a refused two-record body`,
      );
    }
    const nullOne = files.find((f) =>
      f.endsWith(`${new Date(H(2)).toISOString().slice(0, 13).replace(/[-:]/g, "")}.json`),
    );
    assert.ok(
      nullOne !== undefined && body(nullOne).includes('"sss":null'),
      "the earlier-slot null a+2 is missing",
    );
    const v = spawnSync(
      process.execPath,
      [join(ORACLE_ROOT, "scripts", "verify-evidence.ts"), dir],
      {
        cwd: ORACLE_ROOT,
        encoding: "utf8",
        timeout: 60_000,
      },
    );
    assert.equal(v.status, 0, `${v.stdout}\n${v.stderr}`);
  });
  it("a crash after the 13:00 rows were archived (before parse and ingest): the restart pins from the same round", async () => {
    const c = freshChecker("mf-crash");
    const first = mfRig({
      start: START,
      checker: c,
      sources: [src],
      window: { ws: WS, we: WE },
      answer: (h) => (h === H(-2) || h === H(-1) ? { kind: "429" } : reading(h)),
    });
    await first.runTo(utc(2026, 12, 10, 11, 59));
    assert.equal(pin(c), undefined);
    // the 13:00 slot archived its two missing hours, then the process died before parse and ingest
    for (const h of [H(-2), H(-1)]) {
      const url = anchorUrls(A0)[(h - H(-2)) / HOUR]!;
      c.archive.recordFetch({
        source_id: MF_AUTO_ID,
        response: rawResponse(mfBody(h, { sss: M(h) }), url, S13 + 3000),
        slot_ms: S13,
        clock_ok: true,
      });
    }
    const second = mfRig({
      start: utc(2026, 12, 10, 13, 2),
      checker: c,
      sources: [src],
      window: { ws: WS, we: WE },
      answer: () => ({ kind: "network" }),
    });
    await second.runTo(utc(2026, 12, 10, 13, 10));
    assert.equal(pin(c)?.mm, 840, "the restart did not pin the anchor from the archived round");
    assert.equal(second.calls.length, 0, "the restart fetched again");
  });
});
