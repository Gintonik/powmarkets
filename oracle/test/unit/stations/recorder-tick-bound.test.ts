// 2026-12-06: the station fetches obey the recorder's per-tick bound. A bookmark on a host that did not answer
// earlier in the tick (a depth source) is not fetched in that tick, and a station that gets no answer defers the
// later bookmarks on its host; deferred bookmarks are untouched. A host that gave no answer is late: one probe (one
// bookmark) per tick, outside the budget, until it answers.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createRecorder } from "../../../src/display-recorder.ts";
import { memoryRobotsCache } from "../../../src/fetch.ts";
import { loadFormats } from "../../../src/stations.ts";
import { startDisplayRecorder, type RecorderMainDeps } from "../../../src/display-recorder-main.ts";
import { parsersYaml } from "../../helpers/display-recorder.ts";
import { ORACLE_ROOT, REGIONS_YAML } from "../../helpers/paths.ts";
import { installOfflineFetch, publicLookup } from "../../helpers/readers.ts";
import {
  ROBOTS_ALLOW,
  SNOTEL_HOST,
  filesOf,
  makeTmpDir,
  pointCurrent,
  snotelBody,
  snotelBookmark,
  snotelFormat,
  JMA_HOST,
  jmaBookmark,
  jmaFormat,
  writeFormats,
  writeGeneration,
  type Obj,
} from "../../helpers/stations.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

const MIN = 60_000;
const T0 = Date.parse("2026-12-01T13:20:00Z");
const TRIPLETS = ["766:UT:SNTL", "1308:UT:SNTL", "335:UT:SNTL"];

/** The real registry, without geosphere-tawes (paced) and, when `noWcc`, without the sources on the NRCS host. */
function registry(root: string, noWcc: boolean): void {
  const text = readFileSync(join(ORACLE_ROOT, "sources.yaml"), "utf8");
  const blocks = text.split(/^(?= {2}- id: )/m);
  const dropped = new Set<string>();
  const kept = blocks.filter((b) => {
    if (b.includes("network: geosphere-tawes") || (noWcc && b.includes(SNOTEL_HOST))) {
      dropped.add(/^ {2}- id: (\d+)/.exec(b)![1]!);
      return false;
    }
    return true;
  });
  writeFileSync(join(root, "sources.yaml"), kept.join(""));
  const lock = JSON.parse(readFileSync(join(ORACLE_ROOT, "sources.lock.json"), "utf8")) as {
    entries: Record<string, unknown>;
  };
  writeFileSync(
    join(root, "sources.lock.json"),
    JSON.stringify({
      ...lock,
      entries: Object.fromEntries(Object.entries(lock.entries).filter(([id]) => !dropped.has(id))),
    }),
  );
}

async function rig(noWcc: boolean) {
  const root = makeTmpDir("pow-rec-tb");
  registry(root, noWcc);
  const parsers = join(root, "display-parsers.yaml");
  writeFileSync(parsers, parsersYaml({ "100": null, "117": null, "200": null }));
  const records = join(root, "records");
  mkdirSync(join(records, "markets"), { recursive: true });
  const stations = join(root, "stations");
  mkdirSync(stations);
  const bms: Obj[] = TRIPLETS.map((t, i) =>
    snotelBookmark({ bookmark_id: 900001 + i, station_id: t, name: `S${String(i)}` }),
  );
  writeGeneration(stations, "gen-20261201T130001Z-1", filesOf(bms));
  pointCurrent(stations, "gen-20261201T130001Z-1");
  const clock = { now: T0 };
  const state = { nrcsUp: false, redirect: false, robots: 200 };
  const requests: { url: string; at: number }[] = [];
  const logs: string[] = [];
  const deps: RecorderMainDeps = {
    fetchFn: (url: string) => {
      const u = new URL(url);
      if (u.pathname === "/robots.txt")
        return Promise.resolve(new Response(ROBOTS_ALLOW, { status: state.robots }));
      requests.push({ url, at: clock.now });
      if (u.hostname !== SNOTEL_HOST)
        return Promise.resolve(new Response("not found", { status: 404 }));
      if (state.redirect) {
        const next = new URL(url);
        next.searchParams.set("hop", String(Number(next.searchParams.get("hop") ?? "0") + 1));
        return Promise.resolve(
          new Response(null, { status: 302, headers: { location: next.href } }),
        );
      }
      if (!state.nrcsUp) return Promise.reject(new Error("connect ETIMEDOUT"));
      return Promise.resolve(
        new Response(snotelBody("766:UT:SNTL", [{ date: "2026-12-01 06:00", value: 72 }]), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    },
    lookup: publicLookup,
    now: () => clock.now,
    execArgv: [],
    setInterval: () => ({}),
    clearInterval: () => undefined,
    onSignal: () => undefined,
    log: (l) => {
      logs.push(l);
    },
  };
  const env = {
    PATH: process.env.PATH,
    RECORDER_STATE_DIR: join(root, "state"),
    RECORDER_FEED_DIR: join(root, "feed"),
    RECORDER_SOURCES: join(root, "sources.yaml"),
    RECORDER_SOURCES_LOCK: join(root, "sources.lock.json"),
    RECORDER_DISPLAY_PARSERS: parsers,
    RECORDER_RECORDS_DIR: records,
    RECORDER_TICK_MS: "60000",
    RECORDER_STATIONS_DIR: stations,
    RECORDER_FORMATS_DIR: writeFormats([snotelFormat()]),
    RECORDER_REGIONS: REGIONS_YAML,
  };
  const r = await startDisplayRecorder(env, deps);
  const forBookmarks = (from: number, to: number) =>
    requests.filter(
      (q) =>
        q.at >= from &&
        q.at <= to &&
        TRIPLETS.some((t) => decodeURIComponent(q.url).includes(t.split(":")[0]! + ":UT")),
    );
  return { r, clock, state, requests, logs, forBookmarks };
}

describe("tick bound: stations", () => {
  it("a station that gets no answer defers the later bookmarks on its host; the late host gets one probe per tick", async () => {
    const h = await rig(true);
    try {
      await h.r.tickOnce();
      assert.equal(h.forBookmarks(T0, T0).length, 1, "one request to the host in the first tick");
      assert.ok(
        h.logs.some((l) =>
          /2 sources left for the next tick \(no answer from wcc\.sc\.egov\.usda\.gov\)/.test(l),
        ),
        h.logs.join("\n"),
      );
      h.state.nrcsUp = true;
      h.clock.now = T0 + MIN;
      await h.r.tickOnce();
      assert.equal(
        h.forBookmarks(T0 + MIN, T0 + MIN).length,
        1,
        "the host is late: one probe, not both deferred bookmarks",
      );
      h.clock.now = T0 + 2 * MIN;
      await h.r.tickOnce();
      assert.equal(
        h.forBookmarks(T0 + 2 * MIN, T0 + 2 * MIN).length,
        1,
        "it answered, so it is no longer late: the last deferred bookmark ran",
      );
    } finally {
      await h.r.stop();
    }
  });

  it("a host that did not answer for an earlier source in the tick: no bookmark on it is fetched in that tick", async () => {
    const h = await rig(false);
    try {
      await h.r.tickOnce();
      assert.ok(
        h.requests.some((q) => q.at === T0 && new URL(q.url).hostname === SNOTEL_HOST),
        "a source other than a bookmark asked the NRCS host first",
      );
      assert.equal(h.forBookmarks(T0, T0).length, 0, "no bookmark request in the first tick");
      h.state.nrcsUp = true;
      h.clock.now = T0 + MIN;
      await h.r.tickOnce();
      assert.equal(
        h.forBookmarks(T0 + MIN, T0 + MIN).length,
        0,
        "the host is late: the one probe goes to a source that was left over, not to a bookmark",
      );
      assert.ok(
        h.requests.some((q) => q.at === T0 + MIN && new URL(q.url).hostname === SNOTEL_HOST),
        "one probe was sent",
      );
      h.clock.now = T0 + 2 * MIN;
      await h.r.tickOnce();
      assert.equal(
        h.forBookmarks(T0 + 2 * MIN, T0 + 2 * MIN).length,
        3,
        "it answered, so it is no longer late: the three bookmarks ran",
      );
    } finally {
      await h.r.stop();
    }
  });
});

describe("tick bound: only a host that really gave no answer counts as down", () => {
  it("a bookmark stopped by our own 3-request limit does not defer the others or log 'no answer'", async () => {
    const h = await rig(true);
    try {
      h.state.redirect = true; // every answer is a redirect to the same host: the 4th request is refused by us
      await h.r.tickOnce();
      assert.equal(h.logs.filter((l) => /no answer/.test(l)).length, 0, h.logs.join("; "));
      assert.equal(
        h.forBookmarks(T0, T0).length,
        9,
        "all three bookmarks were tried, 3 requests each",
      );
    } finally {
      await h.r.stop();
    }
  });
});

describe("tick bound: a robots.txt that answered is no silent host", () => {
  it("a robots.txt answering 503 defers no bookmark and makes no host late", async () => {
    const h = await rig(true);
    try {
      h.state.robots = 503;
      await h.r.tickOnce();
      const text = h.logs.join("; ");
      assert.ok(!/no answer|left for the next tick|late hosts/.test(text), text);
    } finally {
      await h.r.stop();
    }
  });
});

describe("tick bound: the budget inside a station round", () => {
  it("a JMA bookmark (2 files a round) whose first request ends after the budget starts no second request", async () => {
    const stations = makeTmpDir("pow-tb-st");
    writeGeneration(stations, "gen-20261201T130001Z-1", filesOf([jmaBookmark()]));
    pointCurrent(stations, "gen-20261201T130001Z-1");
    const mono = { now: 0 };
    const asked: string[] = [];
    const rec = createRecorder({
      stateDir: makeTmpDir("pow-tb-state"),
      feedDir: join(makeTmpDir("pow-tb-feed"), "feed"),
      sources: new Map(),
      parsers: new Map(),
      display: new Map(),
      markets: () => [],
      fetcher: { get: () => Promise.reject(new Error("no manual or depth source here")) },
      now: () => T0,
      clock: () => mono.now,
      tickBudgetMs: 120_000,
      stations: {
        dir: stations,
        formats: loadFormats(writeFormats([jmaFormat()])),
        sourceIds: new Set<number>(),
        baseFetch: (url: string) => {
          const u = new URL(url);
          if (u.pathname === "/robots.txt")
            return Promise.resolve(new Response(ROBOTS_ALLOW, { status: 200 }));
          asked.push(url);
          mono.now += 130_000; // a slow answer
          return Promise.resolve(new Response("not found", { status: 404 }));
        },
        lookup: publicLookup,
        robots: memoryRobotsCache(),
        hostLog: new Map(),
      },
    });
    try {
      await rec.tick();
      assert.equal(asked.length, 1, asked.join("; "));
      assert.ok(asked[0]?.includes(JMA_HOST));
    } finally {
      rec.close();
    }
  });
});

describe("tick bound: audit fixes", () => {
  const mkRec = (
    bookmarks: Obj[],
    formats: Obj[],
    baseFetch: (url: string) => Promise<Response>,
    over: { mono?: { now: number }; wrap?: (f: Map<string, never>) => void } = {},
  ) => {
    const stations = makeTmpDir("pow-tb-st2");
    writeGeneration(stations, "gen-20261201T130001Z-1", filesOf(bookmarks));
    pointCurrent(stations, "gen-20261201T130001Z-1");
    const logs: string[] = [];
    const feedDir = join(makeTmpDir("pow-tb-feed2"), "feed");
    const fmts = loadFormats(writeFormats(formats));
    over.wrap?.(fmts as unknown as Map<string, never>);
    const rec = createRecorder({
      stateDir: makeTmpDir("pow-tb-state2"),
      feedDir,
      sources: new Map(),
      parsers: new Map(),
      display: new Map(),
      markets: () => [],
      fetcher: { get: () => Promise.reject(new Error("no manual or depth source here")) },
      now: () => T0,
      clock: () => over.mono?.now ?? 0,
      tickBudgetMs: 120_000,
      log: (l) => logs.push(l),
      stations: {
        dir: stations,
        formats: fmts,
        sourceIds: new Set<number>(),
        baseFetch: (url: string) => {
          if (new URL(url).pathname === "/robots.txt")
            return Promise.resolve(new Response(ROBOTS_ALLOW, { status: 200 }));
          return baseFetch(url);
        },
        lookup: publicLookup,
        robots: memoryRobotsCache(),
        hostLog: new Map(),
      },
    });
    return { rec, logs, feedDir };
  };
  const stationFeed = (feedDir: string): string => {
    const dir = join(feedDir, "stations");
    return readdirSync(dir)
      .map((f) => readFileSync(join(dir, f), "utf8"))
      .join("\n");
  };

  it("a station round dropped by the budget is no failure and is not retried before its next interval", async () => {
    const mono = { now: 0 };
    const asked: string[] = [];
    const h = mkRec(
      [jmaBookmark()],
      [jmaFormat()],
      (url) => {
        asked.push(url);
        mono.now += 130_000;
        return Promise.resolve(new Response("{}", { status: 200 }));
      },
      { mono },
    );
    try {
      await h.rec.tick();
      assert.equal(asked.length, 1);
      assert.ok(
        !/"last_error_kind": ?"(http|timeout)"/.test(stationFeed(h.feedDir)),
        stationFeed(h.feedDir),
      );
      assert.ok(!h.logs.some((l) => /failed/.test(l)), h.logs.join("; "));
      mono.now += 1000;
      await h.rec.tick();
      assert.equal(asked.length, 1, "the interval is over: the round is not tried again");
    } finally {
      h.rec.close();
    }
  });

  it("a bookmark whose request URLs cannot be built fails alone; the others still run", async () => {
    const asked: string[] = [];
    let armed = false;
    const h = mkRec(
      [jmaBookmark(), snotelBookmark({ bookmark_id: 900001, station_id: TRIPLETS[0] })],
      [jmaFormat(), snotelFormat()],
      (url) => {
        asked.push(url);
        return Promise.resolve(new Response("not found", { status: 404 }));
      },
      {
        wrap: (m) => {
          const mm = m as unknown as Map<string, object>;
          for (const [k, v] of [...mm.entries()]) {
            if (!k.startsWith("jma")) continue;
            mm.set(
              k,
              Object.create(v, {
                data_url: {
                  get() {
                    if (armed && (new Error().stack ?? "").includes("hostsOf"))
                      throw new Error("boom");
                    return (v as { data_url: string }).data_url;
                  },
                },
              }) as object,
            );
          }
        },
      },
    );
    try {
      armed = true;
      await h.rec.tick();
      assert.ok(
        h.logs.some((l) => /station 900301 failed: boom/.test(l)),
        h.logs.join("; "),
      );
      assert.ok(
        asked.some((u) => new URL(u).hostname === SNOTEL_HOST),
        "the other bookmark ran",
      );
    } finally {
      h.rec.close();
    }
  });
});

describe("tick bound: a late host that answers through a redirect leaves late", () => {
  it("3 bookmarks, the host answers after a redirect to a second allowed host: one probe, then all run as normal", async () => {
    const REDIR = "wcc-alt.sc.egov.usda.gov";
    const bms: Obj[] = [0, 1, 2].map((i) =>
      snotelBookmark({
        bookmark_id: 900001 + i,
        station_id: `${String(i + 1)}:UT:SNTL`,
        name: `R${String(i)}`,
      }),
    );
    const stations = makeTmpDir("pow-tb-st3");
    writeGeneration(stations, "gen-20261201T130001Z-1", filesOf(bms));
    pointCurrent(stations, "gen-20261201T130001Z-1");
    const clock = { now: T0 };
    let up = false;
    const asked: { host: string; at: number }[] = [];
    const rec = createRecorder({
      stateDir: makeTmpDir("pow-tb-state3"),
      feedDir: join(makeTmpDir("pow-tb-feed3"), "feed"),
      sources: new Map(),
      parsers: new Map(),
      display: new Map(),
      markets: () => [],
      fetcher: { get: () => Promise.reject(new Error("no manual or depth source here")) },
      now: () => clock.now,
      clock: () => 0,
      tickBudgetMs: 120_000,
      log: () => undefined,
      stations: {
        dir: stations,
        formats: loadFormats(
          writeFormats([
            snotelFormat({ hosts: [SNOTEL_HOST, REDIR], schedule: { every_min: 30 } }),
          ]),
        ),
        sourceIds: new Set<number>(),
        baseFetch: (url: string) => {
          const u = new URL(url);
          if (u.pathname === "/robots.txt")
            return Promise.resolve(new Response(ROBOTS_ALLOW, { status: 200 }));
          asked.push({ host: u.hostname, at: clock.now });
          if (!up) return Promise.reject(new Error("connect ETIMEDOUT"));
          if (u.hostname === SNOTEL_HOST) {
            const next = new URL(url);
            next.hostname = REDIR;
            return Promise.resolve(
              new Response(null, { status: 302, headers: { location: next.href } }),
            );
          }
          return Promise.resolve(new Response("{}", { status: 200 }));
        },
        lookup: publicLookup,
        robots: memoryRobotsCache(),
        hostLog: new Map(),
      },
    });
    const firstHop = (at: number): number =>
      asked.filter((q) => q.at === at && q.host === SNOTEL_HOST).length;
    try {
      await rec.tick();
      assert.equal(firstHop(T0), 1, "tick 1: one request, the host gave no answer");
      up = true;
      clock.now = T0 + MIN;
      await rec.tick();
      assert.equal(firstHop(T0 + MIN), 1, "tick 2: the late host gets one probe");
      assert.ok(
        asked.some((q) => q.at === T0 + MIN && q.host === REDIR),
        "the probe was redirected and answered",
      );
      clock.now = T0 + 31 * MIN;
      await rec.tick();
      assert.equal(firstHop(T0 + 31 * MIN), 3, "tick 3: no longer late, all three bookmarks ran");
    } finally {
      rec.close();
    }
  });
});
