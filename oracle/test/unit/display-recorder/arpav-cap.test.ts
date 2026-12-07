// docs/oracle.md §20.25 (§20.18 cap): the display recorder's request cap for an `arpav` source: the attempt is written to
// the recorder's archive BEFORE the request is sent; at most 2 attempts per station in 60 minutes (rate_cap, nothing
// sent); the next fetch is seeded from the last recorded ATTEMPT across a restart. Written from the spec only.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import type { RawResponse } from "../../../src/adapter.ts";
import { openArchive } from "../../../src/archive.ts";
import { createRecorder } from "../../../src/display-recorder.ts";
import { loadSources, type SourceEntry } from "../../../src/sources.ts";
import { fakeFetcher } from "../../helpers/display-recorder.ts";
import { writeDepthSources } from "../../helpers/depth.ts";
import {
  ARPAV_ID,
  FILE_MP,
  HOUR,
  MIN,
  arpavDoc,
  arpavEntry,
  fixtureText,
  rawResponse,
  utc,
} from "../../helpers/arpav.ts";
import { installOfflineFetch } from "../../helpers/readers.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

const files = writeDepthSources(makeTmpDir("arpav-cap-src"), arpavDoc([arpavEntry()]));
const SRC: SourceEntry = loadSources(files.sources, files.lock).get(ARPAV_ID)!;
const BODY = fixtureText(FILE_MP);
const iso = (ms: number): string => new Date(ms).toISOString();

function recorder(
  stateDir: string,
  now: { t: number },
  serve: (u: string) => RawResponse | { error: "network" },
) {
  const fetcher = fakeFetcher(() => now.t, serve);
  const rec = createRecorder({
    stateDir,
    feedDir: join(makeTmpDir("arpav-cap-feed"), "feed"),
    sources: new Map([[ARPAV_ID, SRC]]),
    parsers: new Map(),
    display: new Map([[ARPAV_ID, { name: "x", place: "x", region: "x" }]]),
    markets: () => [],
    fetcher,
    now: () => now.t,
  });
  return { rec, calls: fetcher.calls };
}
const START = utc(2026, 12, 4, 19, 30);

describe("§20.25 recorder cap", () => {
  it("the attempt is on record in the archive when the request is sent", async () => {
    const stateDir = makeTmpDir("arpav-cap-before");
    const now = { t: START };
    let seen: number | null | undefined;
    const r = recorder(stateDir, now, (u) => {
      const probe = openArchive(stateDir);
      seen = probe.lastAttemptMs(ARPAV_ID);
      probe.close();
      return rawResponse(BODY, u, now.t);
    });
    await r.rec.tick();
    assert.equal(r.calls.length, 1);
    assert.ok(seen !== undefined && seen !== null, "no attempt recorded when the request was sent");
    r.rec.close();
  });
  it("2 attempts on record within the hour: the next hourly slot is refused (rate_cap), nothing sent; later it fetches again", async () => {
    const stateDir = makeTmpDir("arpav-cap-two");
    const a = openArchive(stateDir);
    assert.equal(
      a.tryAttempt(ARPAV_ID, utc(2026, 12, 4, 19, 50), utc(2026, 12, 4, 19, 50), HOUR, 2),
      true,
    );
    assert.equal(
      a.tryAttempt(ARPAV_ID, utc(2026, 12, 4, 19, 55), utc(2026, 12, 4, 19, 55), HOUR, 2),
      true,
    );
    a.close();
    const now = { t: utc(2026, 12, 4, 20, 0) };
    const r = recorder(stateDir, now, (u) => rawResponse(BODY, u, now.t));
    for (; now.t <= utc(2026, 12, 4, 20, 55); now.t += MIN) await r.rec.tick();
    assert.deepEqual(
      r.calls.map((c) => iso(c.at)),
      [],
      "sent inside the cap",
    );
    for (; now.t <= utc(2026, 12, 4, 22, 20); now.t += MIN) await r.rec.tick();
    assert.ok(r.calls.length >= 1, "never fetched again");
    r.rec.close();
  });
  it("a failed fetch, then an immediate restart on the same state: no request before the next hour; then hourly", async () => {
    const stateDir = makeTmpDir("arpav-cap-restart");
    const now = { t: START };
    const r1 = recorder(stateDir, now, () => ({ error: "network" }));
    await r1.rec.tick();
    assert.equal(r1.calls.length, 1);
    const first = r1.calls[0]!.at;
    now.t += MIN;
    const r2 = recorder(stateDir, now, (u) => rawResponse(BODY, u, now.t));
    const nextHour = Math.floor(first / HOUR) * HOUR + HOUR;
    for (; now.t < nextHour; now.t += MIN) await r2.rec.tick();
    assert.deepEqual(
      r2.calls.map((c) => iso(c.at)),
      [],
      "requests after the restart before the next hour",
    );
    for (; now.t <= nextHour + 2 * HOUR; now.t += MIN) await r2.rec.tick();
    assert.ok(r2.calls.length >= 1, "the restarted recorder never fetched again");
    r1.rec.close();
    r2.rec.close();
  });
  it("the archive is write-locked by another process (the attempt cannot be recorded): nothing is sent", async () => {
    const stateDir = makeTmpDir("arpav-cap-locked");
    const now = { t: START };
    recorder(stateDir, now, () => ({ error: "network" })).rec.close();
    const locker = new DatabaseSync(join(stateDir, "archive.sqlite"), { timeout: 0 });
    locker.exec("BEGIN IMMEDIATE");
    try {
      const r = recorder(stateDir, now, (u) => rawResponse(BODY, u, now.t));
      try {
        await r.rec.tick();
      } catch {
        // a failed write may surface as a thrown tick; what matters is that nothing was sent
      }
      assert.deepEqual(r.calls, []);
      r.rec.close();
    } finally {
      locker.exec("ROLLBACK");
      locker.close();
    }
  });
});
