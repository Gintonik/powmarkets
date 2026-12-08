// docs/oracle.md §20.22 ruling 11 and the checker host lanes (§19, 2026-12-06): the Météo-France rounds run INSIDE the
// lane of the host public-api.meteofrance.fr, never in a block the tick awaits. Through the REAL checker service,
// fakes at its edges (test/helpers/mf-service-rig.ts). THROWAWAY data; no network (installOfflineFetch).
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { loadSources } from "../../../src/sources.ts";
import { lockFor, writeDepthSources } from "../../helpers/depth.ts";
import { MF_AUTO_ID, MIN, mfAutoEntry, utc } from "../../helpers/meteofrance-obs.ts";
import { mfRig, mfSource, type Answer } from "../../helpers/mf-service-rig.ts";
import { nwacAutoEntry, nwacDoc } from "../../helpers/nwac.ts";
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
const START = utc(2026, 12, 10, 9, 30);
const reading = (): Answer => ({ kind: "reading", m: "0.80" });
const src = mfSource();

describe("§20.22 ruling 11 and the host lanes: a hanging Météo-France API stalls neither the tick nor another lane", () => {
  const flush = async (): Promise<void> => {
    for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r));
  };
  function twoNetworks() {
    const nw = nwacAutoEntry({ id: 700 });
    nw["tz"] = "Europe/Paris";
    nw["day"] = { tz: "Europe/Paris", ends_at: "08:00", label: "end" };
    const doc = nwacDoc([nw]);
    doc.sources.push(mfAutoEntry());
    const files = writeDepthSources(makeTmpDir("mf-lane-src"), doc, lockFor(doc));
    const all = loadSources(files.sources, files.lock);
    return { mf: all.get(MF_AUTO_ID)!, nwac: all.get(700)! };
  }
  it("the MF fetcher never answers: the nwac source's slot of the same tick still fetches, the market scan still runs, tick() returns; the MF round finishes when the API answers", async () => {
    const { mf, nwac } = twoNetworks();
    const nwacCalls: number[] = [];
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const r = mfRig({
      start: S11 + MIN, // 11:01 Paris: the first start catches up the 11:00 slot of both sources
      sources: [mf, nwac],
      window: { ws: WS, we: WE },
      random: () => 0,
      answer: reading,
      onMfCall: () => gate, // a hanging API: the call does not return
      other: (req, at) => {
        nwacCalls.push(at);
        return { ok: false as const, error: "network" as const, detail: "x", url: req.url };
      },
    });
    // the tick returns although the Météo-France lane is stuck in its first call
    await r.svc.tick();
    await flush();
    assert.ok(nwacCalls.length > 0, "the nwac lane did not run in the same tick");
    assert.ok(r.scans.n >= 1, "scan() did not run while the Météo-France API hangs");
    assert.ok(r.calls.length >= 1, "the Météo-France round never started");
    assert.deepEqual(r.svc.pending(), [MF_AUTO_ID], "only the Météo-France lane is still running");
    // the next tick does not start a second Météo-France round, and still scans
    const scans = r.scans.n;
    r.wall.now += MIN;
    await r.svc.tick();
    assert.ok(r.scans.n > scans, "the second tick did not scan");
    assert.equal(r.calls.length, 1, "a second Météo-France round started inside the first");
    // the API answers: the lane finishes the round
    release();
    await r.svc.idle();
    assert.deepEqual(r.svc.pending(), []);
    assert.ok(r.calls.length > Number("1"), "the round did not go on after the API answered");
  });
  it("the Météo-France round runs inside its lane: its start delay is a lane pass, not an end-of-tick block the tick awaits", async () => {
    const { mf, nwac } = twoNetworks();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const r = mfRig({
      start: S11 + MIN,
      sources: [mf, nwac],
      window: { ws: WS, we: WE },
      random: () => 0,
      answer: reading,
      onMfCall: () => gate,
      other: (req) => ({
        ok: false as const,
        error: "network" as const,
        detail: "x",
        url: req.url,
      }),
    });
    const t0 = performance.now();
    await r.svc.tick(); // returns while the MF call hangs
    assert.ok(performance.now() - t0 < 2_000, "tick() waited for the Météo-France round");
    release();
    await r.svc.idle();
  });
  it("the gap of a round whose every call failed starts at the slot before it (review 7)", async () => {
    const r = mfRig({
      start: START,
      sources: [src],
      window: { ws: WS, we: WE },
      random: () => 0,
      answer: () => ({ kind: "network" }),
    });
    await r.runTo(utc(2026, 12, 10, 11, 5));
    const gaps = r.c.archive.gaps(MF_AUTO_ID).filter((g) => g.reason === "fetch_failed");
    assert.ok(gaps.length >= 1, "no fetch_failed gap");
    for (const g of gaps) assert.ok(g.from_ms < g.to_ms, JSON.stringify(g));
    assert.equal(gaps[0]!.to_ms, S11);
    assert.ok(
      gaps[0]!.from_ms < S11 - 1,
      `the gap starts at the slot itself: ${String(gaps[0]!.from_ms)}`,
    );
  });
});
