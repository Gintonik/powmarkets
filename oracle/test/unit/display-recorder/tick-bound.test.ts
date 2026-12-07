// 2026-12-06: one tick of the display recorder is bounded. A host that did not answer (timeout or network) is not
// asked again in the same tick (not even inside a round), no request starts after the tick budget, and what was
// deferred is untouched (no attempt, no check) and runs in a later tick; a consent source skips the slot instead;
// the hosts that were silent last tick are probed last (one per tick, see tick-bound-order.test.ts).
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { FetchRequest, RawResponse } from "../../../src/adapter.ts";
import { openArchive } from "../../../src/archive.ts";
import { loadDisplayParsers } from "../../../src/display-parsers.ts";
import { createRecorder } from "../../../src/display-recorder.ts";
import type { FetchOutcome, Fetcher } from "../../../src/fetch.ts";
import { loadSources, type SourceEntry } from "../../../src/sources.ts";
import { snowbirdSnapshot, utc } from "../../helpers/checker.ts";
import { manualSources, parsersYaml, writeParsers } from "../../helpers/display-recorder.ts";
import { SWOB_ID, swobDoc, writeDepthSources } from "../../helpers/depth.ts";
import { LWD_ID, MIN, bodyAt, lwdDoc, lwdEntry, rawResponse } from "../../helpers/lwd-bayern.ts";
import { SWOB_HOST } from "../../helpers/swob.ts";
import { installOfflineFetch } from "../../helpers/readers.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

const START = utc(2026, 12, 1, 12, 45); // after the :37 slot

interface Rig {
  clock: { now: number; mono: number };
  logs: string[];
  calls: { host: string; at: number; mono: number }[];
  /** hosts (normalised URL hosts) that give no answer (timeout) */
  down: Set<string>;
  /** monotonic ms each request takes */
  cost: { ms: number };
  rec: ReturnType<typeof createRecorder>;
  stateDir: string;
  feedDir: string;
}

function build(
  sources: Map<number, SourceEntry>,
  parsers: ReturnType<typeof loadDisplayParsers>,
  answer: (req: FetchRequest, r: Rig) => FetchOutcome,
  budget?: number,
): Rig {
  const r = {
    clock: { now: START, mono: 0 },
    logs: [] as string[],
    calls: [] as { host: string; at: number; mono: number }[],
    down: new Set<string>(),
    cost: { ms: 0 },
  } as unknown as Rig;
  const fetcher: Fetcher = {
    get(req: FetchRequest): Promise<FetchOutcome> {
      r.calls.push({ host: new URL(req.url).hostname, at: r.clock.now, mono: r.clock.mono });
      r.clock.mono += r.cost.ms;
      return Promise.resolve(answer(req, r));
    },
  };
  r.stateDir = makeTmpDir("pow-tb");
  r.feedDir = join(makeTmpDir("pow-tb-feed"), "feed");
  r.rec = createRecorder({
    stateDir: r.stateDir,
    feedDir: r.feedDir,
    sources,
    parsers,
    display: new Map(
      [...sources.values()].map((s) => [
        s.id,
        { name: s.resort, place: s.resort, region: s.region },
      ]),
    ),
    markets: () => [],
    fetcher,
    now: () => r.clock.now,
    clock: () => r.clock.mono,
    ...(budget === undefined ? {} : { tickBudgetMs: budget }),
    log: (l) => r.logs.push(l),
  });
  return r;
}
const hostsOf = (r: Rig): string[] => r.calls.map((c) => c.host);
const count = (r: Rig, host: string): number => hostsOf(r).filter((h) => h === host).length;

const swobFiles = writeDepthSources(makeTmpDir("tb-swob-src"), swobDoc());
const ALL = loadSources(swobFiles.sources, swobFiles.lock);
const S46 = ALL.get(SWOB_ID)!;
const S42 = ALL.get(42)!; // JMA, 2 URLs a round
const JMA_HOST = new URL(S42.endpoint).hostname;
const clone = (src: SourceEntry, id: number, over: Partial<SourceEntry> = {}): SourceEntry => ({
  ...structuredClone(src),
  id,
  ...over,
});
const notFound = (req: FetchRequest, now: number): FetchOutcome => ({
  ok: true,
  response: {
    url: req.url,
    final_url: req.url,
    status: 404,
    headers: {},
    body: new Uint8Array(),
    body_sha256: "0".repeat(64),
    fetched_at_ms: now,
  } satisfies RawResponse,
});
const timeout = (req: FetchRequest): FetchOutcome => ({
  ok: false,
  error: "timeout",
  detail: "fake",
  url: req.url,
});
/** Down hosts time out, every other answers 404 (a round that fails after the answer; it still counts as an attempt). */
const byHost = (): ((req: FetchRequest, r: Rig) => FetchOutcome) => (req, r) =>
  r.down.has(new URL(req.url).hostname) ? timeout(req) : notFound(req, r.clock.now);
const depthRig = (list: SourceEntry[], budget?: number): Rig =>
  build(new Map(list.map((s) => [s.id, s])), new Map(), byHost(), budget);

describe("tick bound: a host that did not answer is asked once per tick", () => {
  it("three SWOB sources on host A and a JMA source on B: one request to A, B runs, the feed is written, A's others follow, one probe a tick then normal", async () => {
    const r = depthRig([S42, S46, clone(S46, 47), clone(S46, 48)]);
    r.down.add(SWOB_HOST);
    const t1 = await r.rec.tick();
    assert.equal(count(r, SWOB_HOST), 1, "one request to A, not one per file of the round");
    assert.equal(count(r, JMA_HOST), 2, "B ran its two-file round");
    assert.ok(existsSync(join(r.feedDir, "index.json")), "index.json written");
    assert.deepEqual(t1.fetched.map((f) => f.source_id).sort(), [42, 46]);
    assert.ok(
      r.logs.some((l) =>
        /2 sources left for the next tick \(no answer from dd\.weather\.gc\.ca\)/.test(l),
      ),
      r.logs.join("\n"),
    );
    r.down.clear();
    r.clock.now += MIN;
    const t2 = await r.rec.tick();
    assert.deepEqual(
      t2.fetched.map((f) => f.source_id),
      [47],
      "A is late: one probe per tick",
    );
    r.clock.now += MIN;
    const t3 = await r.rec.tick();
    assert.deepEqual(
      t3.fetched.map((f) => f.source_id),
      [48],
      "A answered: its last source ran",
    );
    r.rec.close();
  });

  it("a SWOB round (6 files) and a JMA round (2 files) on a host that times out send one request each", async () => {
    for (const [src, host] of [
      [S46, SWOB_HOST],
      [S42, JMA_HOST],
    ] as const) {
      const r = depthRig([src]);
      r.down.add(host);
      await r.rec.tick();
      assert.equal(r.calls.length, 1, `${String(src.id)}: one request`);
      r.rec.close();
    }
  });

  it("host names compare normalised (an allowed host written Dd.Weather.GC.CA.), and a shared secondary host defers nobody", async () => {
    const r = depthRig([
      S42,
      clone(S46, 46, { allowed_hosts: ["Dd.Weather.GC.CA.", "shared.example"] }),
      clone(S46, 47, { allowed_hosts: ["DD.WEATHER.GC.CA", "shared.example"] }),
      clone(S42, 43, { allowed_hosts: [JMA_HOST, "shared.example"] }),
    ]);
    r.down.add(SWOB_HOST);
    const t1 = await r.rec.tick();
    assert.equal(count(r, SWOB_HOST), 1);
    assert.deepEqual(t1.fetched.map((f) => f.source_id).sort(), [42, 43, 46]);
    r.rec.close();
  });

  it("a fetcher that throws marks the host down too", async () => {
    const list = [S46, clone(S46, 47)];
    const r = build(new Map(list.map((s) => [s.id, s])), new Map(), () => {
      throw new Error("boom");
    });
    const t1 = await r.rec.tick();
    assert.equal(r.calls.length, 1);
    assert.deepEqual(
      t1.fetched.map((f) => f.source_id),
      [46],
    );
    r.rec.close();
  });
});

describe("tick bound: the tick budget", () => {
  it("manual sources: no new fetch starts after the budget; the feed is written; the rest runs in a later tick; nothing twice", async () => {
    const sources = manualSources();
    const parsers = loadDisplayParsers(writeParsers(parsersYaml()), { sources });
    const r = build(
      sources,
      parsers,
      (req, rr) => ({
        ok: true,
        response: { ...snowbirdSnapshot("2026-12-01 05:30:00", "3", rr.clock.now), url: req.url },
      }),
      120_000,
    );
    r.cost.ms = 50_000;
    const seen: number[] = [];
    seen.push(...(await r.rec.tick()).fetched.map((f) => f.source_id));
    assert.ok(seen.length >= 1 && seen.length < 4, `first tick fetched ${String(seen.length)}`);
    assert.ok(existsSync(join(r.feedDir, "index.json")));
    assert.ok(
      r.logs.some((l) => /sources left for the next tick \(tick budget\)/.test(l)),
      r.logs.join("\n"),
    );
    for (let i = 0; i < 4 && new Set(seen).size < 4; i++) {
      r.clock.now += MIN;
      seen.push(...(await r.rec.tick()).fetched.map((f) => f.source_id));
    }
    assert.deepEqual([...seen].sort(), [100, 101, 117, 200], "each source fetched exactly once");
    r.rec.close();
  });

  it("a round in progress starts no request after the budget (6-file SWOB round at +55 s a request)", async () => {
    const r = depthRig([S46], 120_000);
    r.cost.ms = 55_000;
    await r.rec.tick();
    assert.deepEqual(
      r.calls.map((c) => c.mono),
      [0, 55_000, 110_000],
      "the 4th request (due at 165 s) was not sent",
    );
    assert.ok(r.calls.every((c) => c.mono < 120_000));
    assert.ok(existsSync(join(r.feedDir, "index.json")));
    r.rec.close();
  });
});

describe("tick bound: the silent hosts of the last tick are probed last", () => {
  it("host A silent across ticks: the healthy source after A's sources in id order still runs in the next tick", async () => {
    // ids: 46, 47 on A (SWOB), 50 on B (JMA); a request to A takes 100 s, the budget is 50 s
    const r = depthRig([S46, clone(S46, 47), clone(S42, 50)], 50_000);
    r.down.add(SWOB_HOST);
    r.cost.ms = 100_000;
    const t1 = await r.rec.tick();
    assert.deepEqual(
      t1.fetched.map((f) => f.source_id),
      [46],
      "tick 1: A's probe ate the budget",
    );
    r.clock.now += MIN;
    r.clock.mono += 1000;
    r.calls.length = 0;
    const t2 = await r.rec.tick();
    assert.equal(r.calls[0]?.host, JMA_HOST, "the healthy host goes first");
    assert.ok(
      t2.fetched.some((f) => f.source_id === 50),
      "B's source ran",
    );
    r.rec.close();
  });
});

describe("tick bound: a consent source that waits stays due for the slot", () => {
  it("4 capped sources on one host, the first times out: the others wait, no attempt rows, and run on the next tick", async () => {
    const files = writeDepthSources(
      makeTmpDir("tb-lwd-src"),
      lwdDoc([lwdEntry(), lwdEntry({ id: 82, sid: "8" }), lwdEntry({ sid: "14" })]),
    );
    const all = loadSources(files.sources, files.lock);
    const sources = new Map([80, 82, 84].map((id) => [id, all.get(id)!] as const));
    sources.set(85, clone(all.get(80)!, 85));
    const r = build(sources, new Map(), (req, rr) => {
      if (rr.down.size > 0) return timeout(req);
      const sid = /weatherWeb\/(\d+)$/.exec(req.url)?.[1] ?? "2";
      return { ok: true, response: rawResponse(bodyAt(sid, rr.clock.now), req.url, rr.clock.now) };
    });
    const t0 = utc(2026, 12, 4, 18, 30);
    r.clock.now = t0;
    r.down.add("x");
    await r.rec.tick();
    assert.equal(r.calls.length, 1);
    r.down.clear();
    // the skipped sources stay due: the next tick of the same slot fetches them (80 had its attempt)
    r.clock.now = t0 + MIN;
    await r.rec.tick();
    assert.equal(r.calls.length, 4, "the three skipped sources ran one tick later");
    // every minute until the next :07 slot (19:07): nothing more is sent
    for (r.clock.now = t0 + 2 * MIN; r.clock.now < t0 + 37 * MIN; r.clock.now += MIN)
      await r.rec.tick();
    assert.equal(r.calls.length, 4, "one request per source and slot");
    r.clock.now = t0 + 37 * MIN; // 19:07
    await r.rec.tick();
    assert.equal(r.calls.length, 8, "all four ran again at the next slot");
    r.clock.now = t0 + 37 * MIN + 1;
    const a = openArchive(r.stateDir);
    assert.equal(a.lastAttemptMs(LWD_ID), t0 + 37 * MIN);
    a.close();
    r.rec.close();
  });
});
