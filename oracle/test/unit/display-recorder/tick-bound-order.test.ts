// 2026-12-06: the tick order and the one shared budget. Order: consent (slot-capped) depth sources, manual sources,
// the other depth sources, stations, then at most one late host. One 120 s budget covers all but the late probe; a
// round the budget cuts is over for its slot (no restore, no retry); one late host is probed per tick, outside the
// budget, and no new request after the 180 s mark, so a tick is at most about 240 s.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { FetchRequest, RawResponse } from "../../../src/adapter.ts";
import { loadDisplayParsers } from "../../../src/display-parsers.ts";
import { createRecorder } from "../../../src/display-recorder.ts";
import type { FetchOutcome, Fetcher } from "../../../src/fetch.ts";
import { loadSources, type SourceEntry } from "../../../src/sources.ts";
import { snowbirdSnapshot, utc as utcC } from "../../helpers/checker.ts";
import { manualSources, parsersYaml, writeParsers } from "../../helpers/display-recorder.ts";
import { SWOB_ID, swobDoc, writeDepthSources } from "../../helpers/depth.ts";
import {
  MIN,
  TIROL_HOST,
  TIROL_ID,
  gzFixture,
  lwdDoc,
  lwdEntry,
  rawResponse,
} from "../../helpers/lwd-smet.ts";
import { installOfflineFetch } from "../../helpers/readers.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

const S = 1000;
const WORST_TICK_MS = 240 * S;
const START = utcC(2026, 12, 1, 12, 45);

const swobFiles = writeDepthSources(makeTmpDir("tbo-swob-src"), swobDoc());
const ALL = loadSources(swobFiles.sources, swobFiles.lock);
const SWOB: SourceEntry = ALL.get(SWOB_ID)!; // 6 files a round
const JMA: SourceEntry = ALL.get(42)!; // 2 files a round
const JMA_HOST = new URL(JMA.endpoint).hostname;
const smetFiles = writeDepthSources(makeTmpDir("tbo-smet-src"), lwdDoc([lwdEntry()]));
const SMET: SourceEntry = loadSources(smetFiles.sources, smetFiles.lock).get(TIROL_ID)!;
const clone = (src: SourceEntry, id: number, over: Partial<SourceEntry> = {}): SourceEntry => ({
  ...structuredClone(src),
  id,
  ...over,
});
const jmaOn = (id: number, host: string): SourceEntry =>
  clone(JMA, id, { endpoint: JMA.endpoint.replace(JMA_HOST, host), allowed_hosts: [host] });
const smetOn = (id: number, host: string): SourceEntry =>
  clone(SMET, id, { endpoint: SMET.endpoint.replace(TIROL_HOST, host), allowed_hosts: [host] });

interface Rig {
  clock: { now: number; mono: number };
  calls: { host: string; id: string; at: number; mono: number }[];
  down: Set<string>;
  cost: Map<string, number>;
  rec: ReturnType<typeof createRecorder>;
  feedDir: string;
}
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
function build(
  list: SourceEntry[],
  opts: { parsers?: ReturnType<typeof loadDisplayParsers>; manual?: boolean } = {},
): Rig {
  const r = {
    clock: { now: START, mono: 0 },
    calls: [],
    down: new Set<string>(),
    cost: new Map<string, number>(),
  } as unknown as Rig;
  const fetcher: Fetcher = {
    get(req: FetchRequest): Promise<FetchOutcome> {
      const host = new URL(req.url).hostname;
      r.calls.push({ host, id: req.url, at: r.clock.now, mono: r.clock.mono });
      r.clock.mono += r.cost.get(host) ?? 0;
      if (r.down.has(host))
        return Promise.resolve({ ok: false, error: "timeout", detail: "fake", url: req.url });
      if (host === TIROL_HOST || host.endsWith(".consent.example"))
        return Promise.resolve({
          ok: true,
          response: rawResponse(gzFixture("SAUL2"), req.url, r.clock.now),
        });
      if (opts.manual === true)
        return Promise.resolve({
          ok: true,
          response: {
            ...snowbirdSnapshot("2026-12-01 05:30:00", "3", r.clock.now),
            url: req.url,
          },
        });
      return Promise.resolve(notFound(req, r.clock.now));
    },
  };
  r.feedDir = join(makeTmpDir("tbo-feed"), "feed");
  r.rec = createRecorder({
    stateDir: makeTmpDir("tbo-state"),
    feedDir: r.feedDir,
    sources: new Map(list.map((s) => [s.id, s])),
    parsers: opts.parsers ?? new Map(),
    display: new Map(
      list.map((s) => [s.id, { name: s.resort, place: s.resort, region: s.region }]),
    ),
    markets: () => [],
    fetcher,
    now: () => r.clock.now,
    clock: () => r.clock.mono,
    log: () => undefined,
  });
  return r;
}
const manual = (): { list: SourceEntry[]; parsers: ReturnType<typeof loadDisplayParsers> } => {
  const sources = manualSources();
  return {
    list: [...sources.values()],
    parsers: loadDisplayParsers(writeParsers(parsersYaml()), { sources }),
  };
};

describe("tick order: consent sources first", () => {
  it("the consent source sends before any manual source, though its id is higher", async () => {
    const m = manual();
    const r = build([...m.list, smetOn(495, TIROL_HOST)], { parsers: m.parsers, manual: true });
    await r.rec.tick();
    assert.equal(r.calls[0]?.host, TIROL_HOST, r.calls.map((c) => c.host).join(","));
    assert.ok(r.calls.length > 1, "the manual sources ran after it");
    r.rec.close();
  });
});

describe("tick bound: consent hosts that hang", () => {
  it("3 consent hosts hanging and manual sources eating the budget: every tick <= 240 s, index.json written", async () => {
    const m = manual();
    const hosts = ["a.consent.example", "b.consent.example", "c.consent.example"];
    const list = [...m.list, ...hosts.map((h, i) => smetOn(495 + i, h))];
    const r = build(list, { parsers: m.parsers, manual: true });
    for (const h of hosts) {
      r.down.add(h);
      r.cost.set(h, 40 * S);
    }
    for (const h of new Set(m.list.flatMap((s) => [new URL(s.endpoint).hostname])))
      r.cost.set(h, 50 * S);
    let worst = 0;
    for (let tick = 0; tick < 4; tick++) {
      r.clock.now = START + tick * 60 * MIN; // a new hourly slot every tick
      const t0 = r.clock.mono;
      await r.rec.tick();
      worst = Math.max(worst, r.clock.mono - t0);
      assert.ok(existsSync(join(r.feedDir, "index.json")), `tick ${String(tick)}: index.json`);
    }
    assert.ok(worst <= WORST_TICK_MS, `worst tick ${String(worst / S)} s`);
    r.rec.close();
  });
});

describe("tick bound: a round cut by the budget is over for its slot", () => {
  it("6-file SWOB round at 50 s a request, 120 s budget, 10 ticks over 2 slots: one round per slot, 3 requests each", async () => {
    const r = build([SWOB]);
    r.cost.set(new URL(SWOB.endpoint).hostname, 50 * S);
    const perTick: number[] = [];
    for (let i = 0; i < 10; i++) {
      r.clock.now = START + i * 6 * MIN; // 12:45 .. 13:39: the slots 12:37 (started), 13:07, 13:37
      const before = r.calls.length;
      await r.rec.tick();
      perTick.push(r.calls.length - before);
    }
    assert.ok(
      perTick.every((n) => n === 0 || n === 3),
      `requests per tick: ${perTick.join(",")}`,
    );
    assert.equal(perTick.filter((n) => n > 0).length, 3, "one round in each of three slots");
    assert.equal(r.calls.length, 9);
    r.rec.close();
  });
});

describe("tick bound: late hosts are probed one per tick", () => {
  it("the budget is always spent by normal sources: each of 3 late hosts is probed within 3 ticks, and leaves late when it answers", async () => {
    const late = ["l1.example", "l2.example", "l3.example"];
    const normal = [1, 2, 3, 4, 5, 6].map((i) => jmaOn(40 + i, JMA_HOST));
    const list = [...late.map((h, i) => jmaOn(10 + i, h)), ...normal];
    const r = build(list);
    for (const h of late) {
      r.down.add(h);
      r.cost.set(h, 40 * S);
    }
    r.cost.set(JMA_HOST, 25 * S);
    const slot = (n: number): number => START + n * 30 * MIN;
    r.clock.now = slot(1);
    await r.rec.tick(); // 3 x 40 s: the three late hosts go down, the budget is spent
    r.down.clear();
    for (const h of late) r.cost.set(h, 1 * S);
    const seen: string[] = [];
    let worst = 0;
    for (let n = 2; n <= 4; n++) {
      r.clock.now = slot(n);
      const from = r.calls.length;
      const t0 = r.clock.mono;
      await r.rec.tick();
      worst = Math.max(worst, r.clock.mono - t0);
      const lateAsked = r.calls.slice(from).filter((c) => late.includes(c.host));
      if (n === 2)
        assert.deepEqual(
          [...new Set(lateAsked.map((c) => c.host))],
          ["l1.example"],
          "tick 2: one late host only",
        );
      seen.push(...lateAsked.map((c) => c.host));
      if (n === 3)
        assert.equal(
          r.calls[from]?.host,
          "l1.example",
          "l1 answered: it is no longer late (runs first)",
        );
    }
    assert.deepEqual([...new Set(seen)].sort(), late, "every late host was asked within 3 ticks");
    assert.ok(worst <= WORST_TICK_MS, `worst tick ${String(worst / S)} s`);
    r.rec.close();
  });
});
