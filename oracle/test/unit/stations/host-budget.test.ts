// Host budget of the station fetches (display-stations.ts hostHasRoom, host-budget.ts otherRequestsPerHour): the
// recorder's own depth sources (a round per :07 / :37 slot, 1 request per source, 2 for JMA, SWOB_HOURS for SWOB),
// its manual sources (a fetch per quarter hour at most) and the bookmark fetches (up to 3, or 8 for an hour-round
// format, requests each) share the 120 requests an hour per host (60 for GeoSphere). No rolling hour of any host
// passes its limit, whatever the depth and manual rounds do (late, spread, bursts) and across restarts of the
// bookmark side. The proof is the comment of hostHasRoom.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { hostHasRoom } from "../../../src/display-stations.ts";
import {
  DEPTH_ROUNDS_PER_HOUR,
  DEPTH_SLOT_EVERY_MS,
  MANUAL_FETCHES_PER_HOUR,
  depthRequestsPerRound,
  otherRequestsPerHour,
} from "../../../src/host-budget.ts";
import { JMA_ROUND_BACKS, MF_OBS_OFFSETS, SWOB_HOURS } from "../../../src/depth-snapshots.ts";
import { loadDisplayParsers } from "../../../src/display-parsers.ts";
import { QUARTER_MS } from "../../../src/schedule.ts";
import { loadSources } from "../../../src/sources.ts";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { SourceEntry } from "../../../src/sources.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;
const TICK = 5 * MIN;
const T0 = Date.parse("2026-12-01T13:00:00Z");

interface HostSpec {
  host: string;
  limit: number;
  /** depth sources and the network they are on */
  depth: { count: number; network: string };
  /** manual sources and the requests one fetch of them makes */
  manual: { count: number; requests: number };
}
const HOSTS: Record<string, HostSpec> = {
  "wcc (27 SNOTEL, 1 request a round)": {
    host: "wcc.sc.egov.usda.gov",
    limit: 120,
    depth: { count: 27, network: "nrcs-snotel" },
    manual: { count: 0, requests: 1 },
  },
  "JMA (16 sources, 2 requests a round)": {
    host: "www.jma.go.jp",
    limit: 120,
    depth: { count: 16, network: "jma-amedas" },
    manual: { count: 0, requests: 1 },
  },
  "SWOB (5 sources, 6 requests a round)": {
    host: "dd.weather.gc.ca",
    limit: 120,
    depth: { count: 5, network: "swob-bc-tran" },
    manual: { count: 0, requests: 1 },
  },
  "data.geo.admin.ch (8 manual sources, no depth)": {
    host: "data.geo.admin.ch",
    limit: 120,
    depth: { count: 0, network: "slf-imis" },
    manual: { count: 8, requests: 1 },
  },
  "GeoSphere (3 depth + 3 manual sources, limit 60)": {
    host: "dataset.api.hub.geosphere.at",
    limit: 60,
    depth: { count: 3, network: "slf-imis" },
    manual: { count: 3, requests: 1 },
  },
};

const depthSources = (h: HostSpec): SourceEntry[] =>
  Array.from(
    { length: h.depth.count },
    (_, i) =>
      ({
        id: 1000 + i,
        metric: "DEPTH_GAIN",
        status: "enabled",
        allowed_hosts: [h.host],
        station: { network: h.depth.network },
      }) as unknown as SourceEntry,
  );
const manualSources = (h: HostSpec): { src: SourceEntry; requests: number }[] =>
  Array.from({ length: h.manual.count }, (_, i) => ({
    src: { id: 2000 + i, allowed_hosts: [h.host] } as unknown as SourceEntry,
    requests: h.manual.requests,
  }));
const othersOf = (h: HostSpec): number =>
  otherRequestsPerHour(h.host, depthSources(h), manualSources(h));

/** When the round of slot `j` (:07 at T0 + 7 min + 30 min * j) runs: [ticks after its first tick, share of the round]. */
type Plan = (j: number) => [number, number][];
const DEPTH_PLANS: Record<string, Plan> = {
  "on time": () => [[0, 1]],
  "late after a restart at :20": (j) => [[j === 0 ? 2 : 0, 1]],
  "alternate rounds 25 min late": (j) => [[j % 2 === 0 ? 5 : 0, 1]],
  "spread over 3 ticks": () => [
    [0, 1 / 3],
    [1, 1 / 3],
    [2, 1 / 3],
  ],
  "spread over 3 ticks, every other one late": (j) => {
    const base = j % 2 === 0 ? 3 : 0;
    return [
      [base, 1 / 3],
      [base + 1, 1 / 3],
      [base + 2, 1 / 3],
    ];
  },
};
/** Manual fetches: fires at these minutes of every hour (a late fetch of the quarter before, then every quarter: 5 in an hour). */
const MANUAL_PLANS: Record<string, number[]> = {
  "quarter-hour burst": [0, 10, 15, 30, 45],
  "every quarter": [0, 15, 30, 45],
  hourly: [7],
};

interface Run {
  /** bookmark requests per hour in the last 4 hours of the run */
  perHour: number;
  /** most requests of any rolling 60 minutes on the host (depth, manual and bookmarks) */
  worstHour: number;
  /** most bookmark requests of any rolling 60 minutes */
  worstBookmarks: number;
}

/** Ticks every 5 minutes for 8 h; the bookmarks ask for as many fetches of `size` requests as the rule lets through. */
function simulate(opts: {
  spec: HostSpec;
  bookmarksFirst: boolean;
  size?: number;
  depthPlan?: string;
  manualPlan?: string;
  /** minutes the 5-minute tick grid is shifted against the hour */
  phase?: number;
  /** the bookmark side restarts at these times: its host log is empty afterwards, its own request times are kept */
  restarts?: number[];
}): Run {
  const { spec } = opts;
  const size = opts.size ?? 1;
  const others = othersOf(spec);
  const perRound = depthRequestsPerRound({
    station: { network: spec.depth.network },
  } as unknown as SourceEntry);
  const depthPlan = DEPTH_PLANS[opts.depthPlan ?? "on time"]!;
  const manualMinutes = MANUAL_PLANS[opts.manualPlan ?? "quarter-hour burst"]!;
  const phase = (opts.phase ?? 0) * MIN;
  const all: number[] = []; // every request of the host (the truth)
  let log: number[] = []; // what the recorder's host log knows (empty after a restart)
  const own: number[] = [];
  const fires = new Map<number, number>();
  const add = (t: number, n: number): void => void fires.set(t, (fires.get(t) ?? 0) + n);
  const roundRequests = spec.depth.count * perRound;
  for (let j = 0; j < 20; j++) {
    const slot = T0 + 7 * MIN + 30 * MIN * j;
    const first = T0 + phase + Math.ceil((slot - T0 - phase) / TICK) * TICK;
    let given = 0;
    const shares = depthPlan(j);
    shares.forEach(([ticks, share], k) => {
      const n = k === shares.length - 1 ? roundRequests - given : Math.round(roundRequests * share);
      given += n;
      add(first + ticks * TICK, n);
    });
  }
  if (spec.manual.count > 0)
    for (let h = 0; h < 9; h++)
      for (const m of manualMinutes) {
        const t = T0 + phase + Math.ceil((h * HOUR + m * MIN) / TICK) * TICK;
        add(t, spec.manual.count * spec.manual.requests);
      }
  const marks: number[] = [];
  const restarts = new Set((opts.restarts ?? []).map((m) => T0 + m * MIN));
  for (let t = T0 + phase; t < T0 + 8 * HOUR; t += TICK) {
    if ([...restarts].some((r) => t - TICK < r && r <= t)) log = [];
    const depth = (): void => {
      for (let i = 0; i < (fires.get(t) ?? 0); i++) {
        log.push(t);
        all.push(t);
      }
    };
    const books = (): void => {
      for (let guard = 0; guard < 400; guard++) {
        if (!hostHasRoom(log, own, t, spec.limit, others, size)) break;
        for (let i = 0; i < size; i++) {
          log.push(t);
          own.push(t);
          all.push(t);
        }
        marks.push(t);
      }
    };
    if (opts.bookmarksFirst) {
      books();
      depth();
    } else {
      depth();
      books();
    }
  }
  const worst = (xs: number[]): number => {
    const times = [...xs].sort((a, b) => a - b);
    let w = 0;
    let lo = 0;
    for (let i = 0; i < times.length; i++) {
      while (times[lo]! <= times[i]! - HOUR) lo++;
      w = Math.max(w, i - lo + 1);
    }
    return w;
  };
  return {
    perHour: (marks.filter((t) => t >= T0 + 4 * HOUR).length * size) / 4,
    worstHour: worst(all),
    worstBookmarks: worst(own),
  };
}

describe("what the recorder's own sources can ask of a host (host-budget.ts)", () => {
  it("counts requests, not sources: 1 for most, JMA_ROUND_BACKS for JMA, SWOB_HOURS for SWOB", () => {
    const of = (network: string): number =>
      depthRequestsPerRound({ station: { network } } as unknown as SourceEntry);
    assert.equal(of("nrcs-snotel"), 1);
    assert.equal(of("jma-amedas"), JMA_ROUND_BACKS.length);
    assert.equal(JMA_ROUND_BACKS.length, 2);
    assert.equal(of("swob-bc-tran"), SWOB_HOURS);
    assert.equal(of("eccc-swob"), SWOB_HOURS);
    assert.equal(SWOB_HOURS, 6);
    assert.equal(of("meteofrance-obs"), MF_OBS_OFFSETS.length);
    assert.equal(MF_OBS_OFFSETS.length, 5);
  });

  it("sums the depth rounds a rolling hour can hold and the manual fetches, per host", () => {
    const [wcc, jma, swob, geo, gs] = Object.values(HOSTS) as [
      HostSpec,
      HostSpec,
      HostSpec,
      HostSpec,
      HostSpec,
    ];
    assert.equal(othersOf(wcc), DEPTH_ROUNDS_PER_HOUR * 27);
    assert.equal(othersOf(jma), DEPTH_ROUNDS_PER_HOUR * 16 * 2);
    assert.equal(othersOf(swob), DEPTH_ROUNDS_PER_HOUR * 5 * 6);
    assert.equal(othersOf(geo), MANUAL_FETCHES_PER_HOUR * 8);
    assert.equal(othersOf(gs), DEPTH_ROUNDS_PER_HOUR * 3 + MANUAL_FETCHES_PER_HOUR * 3);
  });

  it("a source that is both listed manual and DEPTH_GAIN is counted once, as manual; retired and other hosts do not count", () => {
    const base = { metric: "DEPTH_GAIN", status: "enabled", allowed_hosts: ["h.example"] };
    const src = (o: object): SourceEntry =>
      ({ station: { network: "slf-imis" }, ...base, ...o }) as unknown as SourceEntry;
    const total = otherRequestsPerHour(
      "h.example",
      [
        src({ id: 1 }),
        src({ id: 2, status: "retired" }),
        src({ id: 3, allowed_hosts: ["other.example"] }),
        src({ id: 4, metric: "HN_SUM" }),
      ],
      [{ src: src({ id: 1 }), requests: 2 }],
    );
    assert.equal(total, MANUAL_FETCHES_PER_HOUR * 2);
  });
});

describe("hostHasRoom", () => {
  const at = T0 + 20 * MIN;
  const times = (k: number, t = at - MIN): number[] => Array.from({ length: k }, () => t);
  it("counts the whole fetch, the other sources' worst case and the spare of 5 against the limit", () => {
    // own 30 + size 3 + others 81 + spare 5 = 119 <= 120; size 4 makes exactly 120, size 5 does not fit
    assert.equal(hostHasRoom(times(30), times(30), at, 120, 81, 3), true);
    assert.equal(hostHasRoom(times(30), times(30), at, 120, 81, 4), true);
    assert.equal(hostHasRoom(times(30), times(30), at, 120, 81, 5), false);
    assert.equal(hostHasRoom(times(30), times(30), at, 120, 81, 8), false);
    assert.equal(hostHasRoom(times(24), times(24), at, 120, 81, 8), true);
  });
  it("requests of the other sources in the log take room too, and old requests do not count", () => {
    assert.equal(hostHasRoom(times(116), times(0), at, 120, 0, 1), false);
    assert.equal(hostHasRoom(times(115), times(0), at, 120, 0, 1), false); // 115 + 1 + 5 > 120
    assert.equal(hostHasRoom(times(114), times(0), at, 120, 0, 1), true);
    assert.equal(
      hostHasRoom(times(200, at - HOUR - 1), times(200, at - HOUR - 1), at, 120, 0, 8),
      true,
    );
  });
  it("requests dated after the check (made later in the tick) count too", () => {
    const later = (k: number): number[] => Array.from({ length: k }, () => at + 2 * MIN);
    assert.equal(hostHasRoom(later(114), later(0), at, 120, 0, 1), true);
    assert.equal(hostHasRoom(later(115), later(0), at, 120, 0, 1), false);
    assert.equal(hostHasRoom(later(30), later(30), at, 120, 81, 5), false);
    assert.equal(hostHasRoom(later(29), later(29), at, 120, 81, 5), true);
  });
  it("GeoSphere's 60 is the limit it is given", () => {
    assert.equal(hostHasRoom(times(50), times(50), at, 60, 0, 5), true);
    assert.equal(hostHasRoom(times(51), times(51), at, 60, 0, 5), false);
  });
});

describe("no rolling hour of any host passes its limit", () => {
  for (const bookmarksFirst of [true, false]) {
    const order = bookmarksFirst ? "bookmarks asked first" : "depth first";
    for (const [name, spec] of Object.entries(HOSTS)) {
      for (const size of [1, 3, 8]) {
        it(`${name}, bookmark fetches of ${String(size)} requests, every depth and manual plan, every tick phase (${order})`, () => {
          for (const depthPlan of Object.keys(DEPTH_PLANS))
            for (const manualPlan of Object.keys(MANUAL_PLANS))
              for (const phase of [0, 1, 2, 3, 4]) {
                const r = simulate({ spec, bookmarksFirst, size, depthPlan, manualPlan, phase });
                assert.ok(
                  r.worstHour <= spec.limit,
                  `${depthPlan} / ${manualPlan} / phase ${String(phase)}: ${String(r.worstHour)} in one hour`,
                );
              }
        });
      }

      it(`${name}: a restart of the bookmark side at every 5-minute step of an hour, with a backlog of due bookmarks (${order})`, () => {
        for (let m = 0; m < 60; m += 5) {
          for (const size of [1, 8]) {
            const r = simulate({
              spec,
              bookmarksFirst,
              size,
              depthPlan: "alternate rounds 25 min late",
              restarts: [120 + m, 240 + m],
            });
            assert.ok(
              r.worstHour <= spec.limit,
              `restart at +${String(m)} min, size ${String(size)}: ${String(r.worstHour)} in one hour`,
            );
          }
        }
      });
    }
  }
});

describe("what the bookmarks get", () => {
  for (const bookmarksFirst of [true, false]) {
    const order = bookmarksFirst ? "bookmarks asked first" : "depth first";
    it(`wcc at n = 27 (${order}): about 120 - 5 - 3 * 27 = 34 requests an hour`, () => {
      const r = simulate({ spec: Object.values(HOSTS)[0]!, bookmarksFirst });
      assert.ok(r.perHour >= 30 && r.perHour <= 36, `${String(r.perHour)} an hour`);
      assert.ok(r.worstBookmarks <= 34, `${String(r.worstBookmarks)} in one hour`);
    });
    it(`wcc with 30 sources (${order}): 25 an hour, still fetched; with 37 a few; with 40 none (3n + 5 is the cap)`, () => {
      const wcc = Object.values(HOSTS)[0]!;
      const n = (count: number): number =>
        simulate({ spec: { ...wcc, depth: { ...wcc.depth, count } }, bookmarksFirst }).perHour;
      assert.ok(n(30) >= 20 && n(30) <= 30, String(n(30)));
      assert.ok(n(37) > 0);
      assert.equal(n(40), 0);
    });
    it(`JMA host (${order}): 120 - 5 - 3 * 16 * 2 = 19 an hour; GeoSphere: 60 - 5 - 9 - 15 = 31 an hour`, () => {
      const [jma, gs] = [Object.values(HOSTS)[1]!, Object.values(HOSTS)[4]!];
      const a = simulate({ spec: jma, bookmarksFirst }).perHour;
      const b = simulate({ spec: gs, bookmarksFirst }).perHour;
      assert.ok(a >= 16 && a <= 21, String(a));
      assert.ok(b >= 27 && b <= 33, String(b));
    });
  }
});

describe("the bounds come from the schedules", () => {
  const ORACLE = fileURLToPath(new URL("../../../", import.meta.url));
  it("DEPTH_ROUNDS_PER_HOUR and MANUAL_FETCHES_PER_HOUR follow the slot and quarter constants", () => {
    assert.equal(DEPTH_ROUNDS_PER_HOUR, Math.ceil(HOUR / DEPTH_SLOT_EVERY_MS) + 1);
    assert.equal(MANUAL_FETCHES_PER_HOUR, Math.ceil(HOUR / QUARTER_MS) + 1);
    assert.equal(DEPTH_SLOT_EVERY_MS, 30 * MIN);
    assert.equal(QUARTER_MS, 15 * MIN);
    assert.equal(DEPTH_ROUNDS_PER_HOUR, 3);
    assert.equal(MANUAL_FETCHES_PER_HOUR, 5);
  });
  it("no manual source of the registry has more than MANUAL_FETCHES_PER_HOUR fetch_at times in any hour", () => {
    const sources = loadSources(join(ORACLE, "sources.yaml"), join(ORACLE, "sources.lock.json"));
    const parsers = loadDisplayParsers(join(ORACLE, "display-parsers.yaml"), { sources });
    assert.ok(parsers.size > 10, "the registry has manual sources");
    for (const [id, p] of parsers) {
      const minutes = (p.fetch_at ?? [])
        .map((x) => Number(x.slice(0, 2)) * 60 + Number(x.slice(3, 5)))
        .sort((a, b) => a - b);
      for (const m of minutes) {
        // times in the hour starting at m (the day wraps)
        const inHour = minutes.filter((x) => (x - m + 1440) % 1440 < 60).length;
        assert.ok(
          inHour <= MANUAL_FETCHES_PER_HOUR,
          `source ${String(id)}: ${String(inHour)} fetch_at times in one hour`,
        );
      }
    }
  });
});
