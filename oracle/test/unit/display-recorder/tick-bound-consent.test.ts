// 2026-12-06 (audit of the tick bound): consent (slot-capped) depth sources run first and outside the tick budget, so
// slow hosts never make them skip their hourly slot; a host stays late until it answers; a round dropped by the
// budget is no failure and stays due for the next tick of the same slot.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import type { FetchRequest } from "../../../src/adapter.ts";
import { createRecorder } from "../../../src/display-recorder.ts";
import type { FetchOutcome, Fetcher } from "../../../src/fetch.ts";
import { loadSources, type SourceEntry } from "../../../src/sources.ts";
import { swobDoc, writeDepthSources } from "../../helpers/depth.ts";
import {
  HOUR,
  MIN,
  TIROL_HOST,
  TIROL_ID,
  gzFixture,
  lwdDoc,
  lwdEntry,
  rawResponse,
  utc,
} from "../../helpers/lwd-smet.ts";
import { installOfflineFetch } from "../../helpers/readers.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

const swobFiles = writeDepthSources(makeTmpDir("tbc-swob-src"), swobDoc());
const JMA: SourceEntry = loadSources(swobFiles.sources, swobFiles.lock).get(42)!; // 2 URLs a round
const JMA_HOST = new URL(JMA.endpoint).hostname;
const smetFiles = writeDepthSources(makeTmpDir("tbc-smet-src"), lwdDoc([lwdEntry()]));
const SMET: SourceEntry = loadSources(smetFiles.sources, smetFiles.lock).get(TIROL_ID)!;
const clone = (src: SourceEntry, id: number, over: Partial<SourceEntry> = {}): SourceEntry => ({
  ...structuredClone(src),
  id,
  ...over,
});
/** A JMA-shaped source on another host. */
const jmaOn = (id: number, host: string): SourceEntry =>
  clone(JMA, id, {
    endpoint: JMA.endpoint.replace(JMA_HOST, host),
    allowed_hosts: [host],
  });

interface Rig {
  clock: { now: number; mono: number };
  logs: string[];
  calls: { host: string; at: number }[];
  down: Set<string>;
  /** monotonic ms a request takes, by host (default 0) */
  cost: Map<string, number>;
  rec: ReturnType<typeof createRecorder>;
  feedDir: string;
}
function build(
  list: SourceEntry[],
  start: number,
  answer?: (req: FetchRequest, r: Rig) => FetchOutcome,
): Rig {
  const r = {
    clock: { now: start, mono: 0 },
    logs: [] as string[],
    calls: [] as { host: string; at: number }[],
    down: new Set<string>(),
    cost: new Map<string, number>(),
  } as unknown as Rig;
  const ok = (req: FetchRequest, body: Uint8Array, status = 200): FetchOutcome => ({
    ok: true,
    response: { ...rawResponse(body, req.url, r.clock.now), status },
  });
  const fetcher: Fetcher = {
    get(req: FetchRequest): Promise<FetchOutcome> {
      const host = new URL(req.url).hostname;
      r.calls.push({ host, at: r.clock.now });
      r.clock.mono += r.cost.get(host) ?? 0;
      if (r.down.has(host))
        return Promise.resolve({ ok: false, error: "timeout", detail: "fake", url: req.url });
      if (answer !== undefined) return Promise.resolve(answer(req, r));
      return Promise.resolve(
        ok(req, host === TIROL_HOST ? gzFixture("SAUL2") : new Uint8Array(), 200),
      );
    },
  };
  r.feedDir = join(makeTmpDir("tbc-feed"), "feed");
  r.rec = createRecorder({
    stateDir: makeTmpDir("tbc-state"),
    feedDir: r.feedDir,
    sources: new Map(list.map((s) => [s.id, s])),
    parsers: new Map(),
    display: new Map(
      list.map((s) => [s.id, { name: s.resort, place: s.resort, region: s.region }]),
    ),
    markets: () => [],
    fetcher,
    now: () => r.clock.now,
    clock: () => r.clock.mono,
    log: (l) => r.logs.push(l),
  });
  return r;
}
/** All feed text, to look for failure kinds. */
function feedText(dir: string): string {
  let out = "";
  for (const f of readdirSync(dir)) {
    const p = join(dir, f);
    out += statSync(p).isDirectory() ? feedText(p) : readFileSync(p, "utf8");
  }
  return out;
}

describe("consent sources run first", () => {
  it("6 slow depth sources (+25 s each, 200) and one consent source with a higher id: it sends in every hourly slot", async () => {
    // JMA clones take 2 requests of 25 s: the budget (120 s) is spent after three of them, every tick
    const slow = [1, 2, 3, 4, 5, 6].map((i) => jmaOn(10 + i, JMA_HOST));
    const smet = clone(SMET, 495);
    const t0 = utc(2026, 12, 1, 12, 7);
    const r = build([...slow, smet], t0);
    r.cost.set(JMA_HOST, 25_000);
    for (let h = 0; h < 3; h++)
      for (const m of [0, 1, 2, 5]) {
        r.clock.now = t0 + h * HOUR + m * MIN;
        await r.rec.tick();
      }
    const mine = r.calls.filter((c) => c.host === TIROL_HOST).map((c) => c.at);
    assert.equal(mine.length, 3, `one request per hourly slot: ${mine.join(",")}`);
    assert.deepEqual(
      mine,
      [0, 1, 2].map((h) => t0 + h * HOUR),
    );
    for (const t of mine)
      assert.ok(mine.filter((u) => u >= t && u < t + HOUR).length <= 2, "at most 2 an hour");
    assert.ok(
      r.calls.some((c) => c.host === JMA_HOST),
      "the slow sources ran too",
    );
    assert.ok(existsSync(join(r.feedDir, "index.json")));
    r.rec.close();
  });

  it("a consent source whose host gave no answer waits for the next tick, and the log counts it apart", async () => {
    const smet = [clone(SMET, 495), clone(SMET, 496)];
    const t0 = utc(2026, 12, 1, 12, 7);
    const r = build(smet, t0);
    r.down.add(TIROL_HOST);
    await r.rec.tick();
    assert.equal(r.calls.length, 1, "one request to the silent host");
    assert.ok(
      r.logs.some((l) => /1 consent sources wait for the next tick/.test(l)),
      r.logs.join("\n"),
    );
    r.rec.close();
  });
});

describe("a late host stays late until it answers", () => {
  it("4 dead hosts then healthy sources: from the third tick no dead host is asked before a healthy one", async () => {
    const dead = ["a.example", "b.example", "c.example", "d.example"];
    const list = [
      ...dead.map((h, i) => jmaOn(10 + i, h)),
      ...[0, 1, 2].map((i) => jmaOn(20 + i, JMA_HOST)),
    ];
    const t0 = utc(2026, 12, 1, 12, 45);
    const r = build(list, t0);
    for (const h of dead) {
      r.down.add(h);
      r.cost.set(h, 40_000);
    }
    r.cost.set(JMA_HOST, 1_000);
    for (let tick = 1; tick <= 4; tick++) {
      r.clock.now = t0 + tick * 30 * MIN; // a new slot every tick
      r.calls.length = 0;
      const t = await r.rec.tick();
      if (tick >= 3) {
        assert.equal(r.calls[0]?.host, JMA_HOST, `tick ${String(tick)}: a healthy host goes first`);
      }
      if (tick >= 2) {
        const ran = t.fetched.map((f) => f.source_id);
        for (const id of [20, 21, 22])
          assert.ok(ran.includes(id), `tick ${String(tick)}: source ${String(id)} ran`);
      }
    }
    r.rec.close();
  });
});

describe("a round dropped by the budget is no failure", () => {
  it("a 2-file depth round whose first request ends after the budget: no failure in the feed, not retried in the same slot", async () => {
    const t0 = utc(2026, 12, 1, 12, 45);
    const r = build([JMA], t0);
    r.cost.set(JMA_HOST, 130_000);
    await r.rec.tick();
    assert.equal(r.calls.length, 1, "the second file was not requested");
    const text = feedText(r.feedDir);
    assert.ok(!/"(timeout|http)"/.test(text), "no failure kind in the feed");
    r.cost.set(JMA_HOST, 0);
    r.clock.now = t0 + MIN; // same slot
    await r.rec.tick();
    assert.equal(r.calls.length, 1, "the slot is over: the round is not tried again");
    r.rec.close();
  });
});

describe("a cached robots.txt failure marks no host down", () => {
  it("the refusal of source 1 (no request sent) does not stop source 2 on the same host", async () => {
    const t0 = utc(2026, 12, 1, 12, 45);
    const list = [jmaOn(10, "a.example"), jmaOn(11, "a.example")];
    const r = build(list, t0, (req) => ({
      ok: false,
      error: "network",
      detail: "robots.txt of a.example is unreachable (status 503, cached)",
      url: req.url,
      cached: true,
    }));
    await r.rec.tick();
    assert.equal(
      r.calls.length,
      2,
      "both sources asked (the refusal is not a host that is silent)",
    );
    r.rec.close();
  });
});

describe("consent sources rotate, least recently attempted first", () => {
  const consentIds = [490, 491, 492, 493, 494, 495, 496];
  it("3 slow requests eat the budget: the starved sources are fetched on the next ticks, every hour", async () => {
    const t0 = utc(2026, 12, 1, 12, 7);
    const r = build(
      consentIds.map((i) => clone(SMET, i)),
      t0,
    );
    r.cost.set(TIROL_HOST, 50_000); // 3 requests fit the 120 s budget
    for (let h = 0; h < 3; h++) {
      const ran: number[] = [];
      for (const m of [0, 1, 2, 3]) {
        r.clock.now = t0 + h * HOUR + m * MIN;
        const t = await r.rec.tick();
        if (m < 3)
          assert.equal(t.fetched.length, m < 2 ? 3 : 1, `hour ${String(h)} tick ${String(m)}`);
        else assert.equal(t.fetched.length, 0, "nothing left in the slot");
        ran.push(...t.fetched.map((f) => f.source_id));
      }
      assert.deepEqual(
        ran.sort((a, b) => a - b),
        consentIds,
        `hour ${String(h)}: every source once`,
      );
    }
    r.rec.close();
  });

  it("a source skipped because its host gave no answer stays due: the next tick of the slot fetches it first", async () => {
    const t0 = utc(2026, 12, 1, 12, 7);
    const r = build([clone(SMET, 495), clone(SMET, 496)], t0);
    r.down.add(TIROL_HOST);
    const t1 = await r.rec.tick();
    assert.deepEqual(
      t1.fetched.map((f) => f.source_id),
      [495],
    );
    r.down.delete(TIROL_HOST);
    r.clock.now = t0 + MIN;
    const t2 = await r.rec.tick();
    assert.deepEqual(
      t2.fetched.map((f) => f.source_id),
      [496],
      "496 is fetched, 495 had its attempt",
    );
    r.rec.close();
  });
});

describe("a host that answered is not down or late", () => {
  const a = "a.example";
  it("a robots.txt that answered 503 (answered: true) marks no host down and no host late", async () => {
    const t0 = utc(2026, 12, 1, 12, 45);
    const r = build([jmaOn(10, a), jmaOn(11, a)], t0, (req) => ({
      ok: false,
      error: "network",
      detail: "robots.txt of a.example is unreachable (status 503)",
      url: req.url,
      answered: true,
    }));
    await r.rec.tick();
    assert.equal(r.calls.length, 2, "both sources asked");
    assert.ok(!r.logs.some((l) => /no answer from/.test(l)), r.logs.join("\n"));
    r.clock.now = t0 + 30 * MIN;
    await r.rec.tick();
    assert.equal(r.calls.length, 4, "the host is not late: both asked again");
    r.rec.close();
  });

  it("a host that timed out in tick 1 and gets a robots disallow on the probe in tick 2 is no longer late", async () => {
    const t0 = utc(2026, 12, 1, 12, 45);
    let mode: "robots" | "ok" = "ok";
    const list = [jmaOn(10, a), jmaOn(11, a), jmaOn(20, JMA_HOST)];
    const r = build(list, t0, (req, rig) => {
      if (mode === "robots" && new URL(req.url).hostname === a)
        return {
          ok: false,
          error: "robots",
          detail: "robots.txt disallows",
          url: req.url,
          answered: true,
        };
      return {
        ok: true,
        response: { ...rawResponse(new Uint8Array(), req.url, rig.clock.now), status: 200 },
      };
    });
    r.down.add(a);
    await r.rec.tick(); // 10 times out, 11 waits
    r.down.delete(a);
    mode = "robots";
    r.clock.now = t0 + 30 * MIN;
    r.calls.length = 0;
    await r.rec.tick(); // the probe: one source on a, a robots disallow
    assert.equal(r.calls.filter((c) => c.host === a).length, 2, "one source probed (2 files)");
    mode = "ok";
    r.clock.now = t0 + 60 * MIN;
    r.calls.length = 0;
    await r.rec.tick();
    assert.deepEqual(
      r.calls.map((c) => c.host),
      [a, a, a, a, JMA_HOST, JMA_HOST],
      "the host is no longer late: both its sources run in the normal phase, in order",
    );
    r.rec.close();
  });
});

describe("the late probe never starts after 180 s", () => {
  const A = "a.example";
  const B = "b.example";
  const C = "c.example";
  async function rig(costB: number) {
    const t0 = utc(2026, 12, 1, 12, 45);
    const r = build([jmaOn(10, A), jmaOn(11, B), jmaOn(12, C)], t0);
    r.down.add(C); // tick 1: C gives no answer, so it is late in tick 2
    await r.rec.tick();
    r.down.delete(C);
    r.cost.set(A, 59_000); // 2 requests: 0 -> 118 s
    r.cost.set(B, costB); // starts at 118 s, before the budget ends
    r.cost.set(C, 59_000);
    r.clock.now = t0 + 30 * MIN;
    r.calls.length = 0;
    const m0 = r.clock.mono;
    await r.rec.tick();
    return { r, m0 };
  }
  it("a request that starts just before 120 s, then a 60 s late probe: the tick ends within 240 s", async () => {
    const { r, m0 } = await rig(59_000); // phase 4 ends at 177 s
    assert.ok(
      r.calls.some((c) => c.host === C),
      "the probe started",
    );
    assert.ok(r.clock.mono - m0 <= 240_000, `tick took ${String(r.clock.mono - m0)} ms`);
    r.rec.close();
  });
  it("phase 4 ending after 180 s: no probe starts", async () => {
    const { r, m0 } = await rig(70_000); // phase 4 ends at 188 s
    assert.ok(!r.calls.some((c) => c.host === C), "no request to the late host");
    assert.ok(r.clock.mono - m0 < 240_000);
    assert.ok(
      !r.logs.some((l) => /left for the next tick/.test(l)),
      `the late source is counted once, as waiting: ${r.logs.join(" | ")}`,
    );
    r.rec.close();
  });
});

describe("the summary line names late hosts", () => {
  it("a steady dead host with two sources: every tick logs how many wait and on which host", async () => {
    const t0 = utc(2026, 12, 1, 12, 45);
    const C = "c.example";
    const r = build([jmaOn(10, C), jmaOn(11, C), jmaOn(20, JMA_HOST)], t0);
    r.down.add(C);
    for (let i = 0; i < 4; i++) {
      r.clock.now = t0 + i * 30 * MIN;
      r.logs.length = 0;
      await r.rec.tick();
      if (i >= 2)
        assert.ok(
          r.logs.some((l) => /1 sources wait on late hosts \(c\.example\)/.test(l)),
          `tick ${String(i)}: ${r.logs.join(" | ")}`,
        );
    }
    r.rec.close();
  });
});
