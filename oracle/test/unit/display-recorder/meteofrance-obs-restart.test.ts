// docs/oracle.md §20.22 "Display recorder" (round 3, deferred review L1): the recorder's restart loop must not ask the
// Meteo-France API again inside the hour. A failed call leaves no archived body, so the hourly slot is remembered by
// its ATTEMPT (written before the send); a restart in the same hourly slot sends nothing, a restart in the next slot
// asks once. Through the real createRecorder with a fake fetcher and one shared state directory.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { RawResponse } from "../../../src/adapter.ts";
import { createRecorder, type RecorderMarket } from "../../../src/display-recorder.ts";
import { openArchive } from "../../../src/archive.ts";
import { loadSources, type SourceEntry } from "../../../src/sources.ts";
import { fakeFetcher } from "../../helpers/display-recorder.ts";
import { writeDepthSources } from "../../helpers/depth.ts";
import {
  HOUR,
  MF_ID,
  MIN,
  mfBody,
  mfDoc,
  mfEntry,
  rawResponse,
  utc,
} from "../../helpers/meteofrance-obs.ts";
import { installOfflineFetch } from "../../helpers/readers.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

const f = writeDepthSources(makeTmpDir("mf-rec-restart-src"), mfDoc([mfEntry()]));
const SRC: SourceEntry = loadSources(f.sources, f.lock).get(MF_ID)!;
const sec = (ms: number): bigint => BigInt(Math.floor(ms / 1000));
const WS = utc(2026, 12, 5, 7);
const WE = utc(2026, 12, 6, 7);
const MARKET: RecorderMarket = {
  market: "MktMfRestart",
  market_id: 42n,
  status: "Trading",
  window_start: sec(WS),
  window_end: sec(WE),
  final_seen_at_ms: null,
  notes: [],
  source_id: MF_ID,
};
const newestHour = (now: number) => Math.floor((now - 10 * MIN) / HOUR) * HOUR;

/** One recorder process on `stateDir` from `start` to `to` (a tick a minute); returns the calls it sent. */
async function process_(
  stateDir: string,
  start: number,
  to: number,
  answer: "network" | "ok",
): Promise<string[]> {
  const clock = { now: start };
  const fetcher = fakeFetcher(
    () => clock.now,
    (u): RawResponse | { error: "network" } =>
      answer === "network"
        ? { error: "network" }
        : rawResponse(mfBody(newestHour(clock.now), { sss: "0.80" }), u, clock.now),
  );
  const rec = createRecorder({
    stateDir,
    feedDir: join(makeTmpDir("mf-rec-restart-out"), "feed"),
    sources: new Map([[MF_ID, SRC]]),
    parsers: new Map(),
    display: new Map([[MF_ID, { name: SRC.resort, place: SRC.resort, region: SRC.region }]]),
    markets: () => [MARKET],
    fetcher,
    now: () => clock.now,
  });
  for (; clock.now <= to; clock.now += MIN) await rec.tick();
  rec.close();
  return fetcher.calls.map((c) => c.url);
}

/** Every file under the feed directory as one string. */
function feedText(root: string): string {
  if (!existsSync(root)) return "";
  let out = "";
  for (const n of readdirSync(root)) {
    const p = join(root, n);
    out += statSync(p).isDirectory() ? feedText(p) : readFileSync(p, "utf8");
  }
  return out;
}
const lastErrorKinds = (root: string): string[] =>
  [...feedText(root).matchAll(/"last_error_kind":\s*("[^"]*"|null)/g)].map((m) => m[1]!);

describe("§20.22 display recorder: a restart does not re-ask the Meteo-France API inside the hour", () => {
  it("a failed call (network) at 08:10, a restart at 08:20 and another at 08:40: nothing is sent again in that hourly slot", async () => {
    const dir = makeTmpDir("mf-rec-restart-state");
    const first = await process_(dir, utc(2026, 12, 5, 8, 10), utc(2026, 12, 5, 8, 12), "network");
    assert.equal(first.length, 1, "the first process did not ask once");
    const second = await process_(dir, utc(2026, 12, 5, 8, 20), utc(2026, 12, 5, 8, 22), "network");
    assert.equal(second.length, 0, "a restart asked again in the same hourly slot");
    const third = await process_(dir, utc(2026, 12, 5, 8, 40), utc(2026, 12, 5, 8, 42), "ok");
    assert.equal(third.length, 0, "a second restart asked again in the same hourly slot");
  });
  it("the next hourly slot (09:07) asks once, whatever the restarts before it", async () => {
    const dir = makeTmpDir("mf-rec-restart-state2");
    await process_(dir, utc(2026, 12, 5, 8, 10), utc(2026, 12, 5, 8, 12), "network");
    const next = await process_(dir, utc(2026, 12, 5, 9, 8), utc(2026, 12, 5, 9, 10), "ok");
    assert.equal(next.length, 1, "the next slot did not ask exactly once");
  });
  it("a good call at 08:10 and a restart at 08:20: nothing is sent again (as before the change)", async () => {
    const dir = makeTmpDir("mf-rec-restart-state3");
    const first = await process_(dir, utc(2026, 12, 5, 8, 10), utc(2026, 12, 5, 8, 12), "ok");
    assert.equal(first.length, 1);
    const second = await process_(dir, utc(2026, 12, 5, 8, 20), utc(2026, 12, 5, 8, 22), "ok");
    assert.equal(second.length, 0);
  });
});

describe("§20.22 display recorder: the attempt cap refusal is logged like the consent networks'", () => {
  it("two attempts already in the rolling hour: nothing is sent and the line says rate_cap", async () => {
    const dir = makeTmpDir("mf-rec-cap-state");
    const a = openArchive(dir);
    const at = utc(2026, 12, 5, 8, 50);
    assert.ok(a.tryAttempt(MF_ID, at, at, 3_600_000, 2, { url: "u1" }));
    assert.ok(a.tryAttempt(MF_ID, at, at + 1000, 3_600_000, 2, { url: "u2" }));
    a.close();
    const lines: string[] = [];
    const clock = { now: utc(2026, 12, 5, 8, 30) };
    const fetcher = fakeFetcher(
      () => clock.now,
      (u) => rawResponse(mfBody(newestHour(clock.now), { sss: "0.80" }), u, clock.now),
    );
    const feedDir = join(makeTmpDir("mf-rec-cap-out"), "feed");
    const rec = createRecorder({
      stateDir: dir,
      feedDir,
      sources: new Map([[MF_ID, SRC]]),
      parsers: new Map(),
      display: new Map([[MF_ID, { name: SRC.resort, place: SRC.resort, region: SRC.region }]]),
      markets: () => [MARKET],
      fetcher,
      now: () => clock.now,
      log: (l) => lines.push(l),
    });
    // the seeded attempt is older than the slot of this tick only if the slot moved on: tick in the next hourly slot
    clock.now = utc(2026, 12, 5, 9, 8);
    for (let i = 0; i < 3; i++, clock.now += MIN) await rec.tick();
    rec.close();
    assert.equal(fetcher.calls.length, 0, "a call was sent over the cap");
    const kinds = lastErrorKinds(feedDir);
    assert.ok(kinds.length > 0, "the feed has no last_error_kind at all (the check is vacuous)");
    assert.deepEqual(
      kinds.filter((k) => k !== "null"),
      [],
      "our own cap became the source's last failure",
    );
    assert.ok(
      lines.some((l) => l.includes("rate_cap") && l.includes("meteofrance-obs")),
      lines.join(" | "),
    );
  });
  it("an attempt log that cannot be written is logged as archive_unwritable, not rate_cap, and is not the source's failure", async () => {
    const dir = makeTmpDir("mf-rec-unwritable-state");
    openArchive(dir).close();
    const db = new DatabaseSync(join(dir, "archive.sqlite"));
    db.exec(
      "CREATE TRIGGER no_attempts BEFORE INSERT ON attempts BEGIN SELECT RAISE(ABORT, 'disk full'); END",
    );
    db.close();
    const lines: string[] = [];
    const clock = { now: utc(2026, 12, 5, 9, 8) };
    const fetcher = fakeFetcher(
      () => clock.now,
      (u) => rawResponse(mfBody(newestHour(clock.now), { sss: "0.80" }), u, clock.now),
    );
    const feedDir = join(makeTmpDir("mf-rec-unwritable-out"), "feed");
    const rec = createRecorder({
      stateDir: dir,
      feedDir,
      sources: new Map([[MF_ID, SRC]]),
      parsers: new Map(),
      display: new Map([[MF_ID, { name: SRC.resort, place: SRC.resort, region: SRC.region }]]),
      markets: () => [MARKET],
      fetcher,
      now: () => clock.now,
      log: (l) => lines.push(l),
    });
    for (let i = 0; i < 3; i++, clock.now += MIN) await rec.tick();
    rec.close();
    assert.equal(fetcher.calls.length, 0, "a call was sent without its attempt");
    const kinds = lastErrorKinds(feedDir);
    assert.ok(kinds.length > 0, "the feed has no last_error_kind at all (the check is vacuous)");
    assert.deepEqual(
      kinds.filter((k) => k !== "null"),
      [],
      "the unwritable log became a last failure",
    );
    assert.ok(
      lines.some((l) => l.includes("archive_unwritable") && l.includes("meteofrance-obs")),
      lines.join(" | "),
    );
    assert.ok(!lines.some((l) => l.includes("rate_cap")), "an unwritable log was called rate_cap");
  });
});
