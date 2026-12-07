// docs/oracle.md §20.11 with §13.3b: the display recorder's depth feed for an eccc-swob DEPTH_GAIN manual source.
// Each round (at :07 and :37 UTC) requests the last 6 hourly SWOB-ML files (current UTC hour back to −5 h) at
// https://dd.weather.gc.ca/today/observations/swob-ml/<YYYYMMDD>/<ICAO>/<YYYY-MM-DD>-<HH>00-<ICAO>-AUTO-swob.xml;
// a 404 for the CURRENT hour (not yet published) is allowed, any other failure (another hour's 404, an HTTP error,
// a network error, a file that does not parse or is another station's) drops the whole round; all files of one
// round form one snapshot; anchors by the shared §20.3 rule (first qualifying snapshot); depth_now and days[] as
// §13.3b. Display only (O24). Source 46: fixtures/admin/depth-sources-swob.yaml (CWIS, America/Toronto: an
// 08:00 day end is 13:00Z). Real files: test/fixtures/depth/swob-cwis. Written from the spec only.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  existsSync,
  readFileSync,
  readdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import type { RawResponse } from "../../../src/adapter.ts";
import { createRecorder, type RecorderMarket } from "../../../src/display-recorder.ts";
import { loadSources } from "../../../src/sources.ts";
import { sec, utc } from "../../helpers/checker.ts";
import { fakeFetcher } from "../../helpers/display-recorder.ts";
import { swobDoc, writeDepthSources, SWOB_ID } from "../../helpers/depth.ts";
import { ORACLE_SRC, REPO_ROOT } from "../../helpers/paths.ts";
import { installOfflineFetch } from "../../helpers/readers.ts";
import { hourOfUrl, realSwob, roundUrls, swobXml, type SwobOpts } from "../../helpers/swob.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

const files = writeDepthSources(makeTmpDir("depth-feed-swob-sources"), swobDoc());
const ALL = loadSources(files.sources, files.lock);
const S46 = ALL.get(SWOB_ID)!;

function raw(body: string, url: string, status = 200): RawResponse {
  const b = Buffer.from(body, "utf8");
  return {
    url,
    final_url: url,
    status,
    headers: { "content-type": "application/xml" },
    body: b,
    body_sha256: createHash("sha256").update(b).digest("hex"),
    fetched_at_ms: 0,
  };
}
type Serve = (url: string) => RawResponse | { error: "network" | "timeout" };

interface Rig {
  clock: { now: number };
  calls: { url: string; allowedHosts: string[]; at: number }[];
  serve: { fn: Serve };
  tick: () => Promise<unknown>;
  at: (ms: number) => Promise<void>;
  feed: () => Record<string, unknown>;
  market: () => { days: Record<string, unknown>[]; total_mm_reported: number; notes: string[] };
  close: () => void;
}
function rig(
  start: number,
  markets: RecorderMarket[] = [],
  dirs: { state: string; feed: string } = {
    state: makeTmpDir("depth-feed-swob-state"),
    feed: join(makeTmpDir("depth-feed-swob-out"), "feed"),
  },
): Rig {
  const sources = new Map([[SWOB_ID, S46]]);
  const clock = { now: start };
  // a 404 for every file: the round asks for all its files (a network failure would end it at the first, 2026-12-06)
  const serve: Rig["serve"] = { fn: (u) => raw("not found", u, 404) };
  const fetcher = fakeFetcher(
    () => clock.now,
    (u) => serve.fn(u),
  );
  const feedDir = dirs.feed;
  const rec = createRecorder({
    stateDir: dirs.state,
    feedDir,
    sources,
    parsers: new Map(),
    display: new Map([[SWOB_ID, { name: S46.resort, place: S46.resort, region: S46.region }]]),
    markets: () => markets,
    fetcher,
    now: () => clock.now,
  });
  const r: Rig = {
    clock,
    calls: fetcher.calls,
    serve,
    tick: () => rec.tick(),
    at: async (ms) => {
      clock.now = ms;
      await rec.tick();
    },
    feed: () =>
      JSON.parse(readFileSync(join(feedDir, `${String(SWOB_ID)}.json`), "utf8")) as Record<
        string,
        unknown
      >,
    market: () =>
      (r.feed()["pins_by_market"] as Record<string, ReturnType<Rig["market"]>>)["MktD"]!,
    close: () => {
      rec.close();
    },
  };
  return r;
}
const mk = (ws: number, we: number): RecorderMarket => ({
  market: "MktD",
  market_id: 46n,
  status: "Trading",
  window_start: sec(ws),
  window_end: sec(we),
  final_seen_at_ms: null,
  notes: [],
  source_id: SWOB_ID,
});

/** Serves a synthetic file for every hour asked (`opts(hourMs)`; null = HTTP 404). */
const byHour =
  (opts: (h: number) => SwobOpts | null | "network" | number): Serve =>
  (u) => {
    const h = hourOfUrl(u);
    if (h === null) return raw("not found", u, 404);
    const o = opts(h);
    if (o === null) return raw("<html>404 Not Found</html>", u, 404);
    if (o === "network") return { error: "network" };
    if (typeof o === "number") return raw("<html>error</html>", u, o);
    return raw(swobXml(h, o), u);
  };
/** Serves the real CWIS files of 2026-12-02 (03..10Z); other hours 404. */
const realFiles: Serve = (u) => {
  const h = hourOfUrl(u);
  for (let k = 3; k <= 10; k++) if (h === Date.UTC(2026, 11, 2, k)) return raw(realSwob(k), u);
  return raw("not found", u, 404);
};

// ---------------------------------------------------------------- which URLs a round requests

describe("§20.11 rounds: the last 6 hourly files, current hour back to −5 h", () => {
  for (const [label, at, first, last] of [
    ["10:07Z on 2026-12-02", utc(2026, 12, 2, 10, 7), "2026-12-02-1000", "2026-12-02-0500"],
    ["10:37Z (same hours)", utc(2026, 12, 2, 10, 37), "2026-12-02-1000", "2026-12-02-0500"],
    [
      "02:07Z: across midnight into 2026-12-01",
      utc(2026, 12, 2, 2, 7),
      "2026-12-02-0200",
      "2026-12-01-2100",
    ],
    [
      "01:37Z on 1 Dec: across the month",
      utc(2026, 12, 1, 1, 37),
      "2026-12-01-0100",
      "2026-11-30-2000",
    ],
    [
      "00:07Z on 1 Jan 2027: across the year",
      utc(2027, 1, 1, 0, 7),
      "2027-01-01-0000",
      "2026-12-31-1900",
    ],
  ] as const)
    it(`${label}: 6 URLs ${first} … ${last}, all on dd.weather.gc.ca`, async () => {
      const r = rig(at);
      r.serve.fn = (u) => raw("not found", u, 404);
      await r.tick();
      const urls = r.calls.map((c) => c.url);
      assert.deepEqual([...urls].sort(), roundUrls(at).sort());
      assert.equal(urls.length, 6, "each hour once");
      assert.ok(
        urls.some((u) => u.includes(`/${first}-CWIS-AUTO-swob.xml`)),
        urls.join("\n"),
      );
      assert.ok(
        urls.some((u) => u.includes(`/${last}-CWIS-AUTO-swob.xml`)),
        urls.join("\n"),
      );
      for (const c of r.calls) assert.deepEqual(c.allowedHosts, ["dd.weather.gc.ca"]);
      r.close();
    });
  it("the directory date is each file's own UTC date (…/swob-ml/20261201/CWIS/2026-12-01-2300-…)", async () => {
    const r = rig(utc(2026, 12, 2, 2, 7));
    await r.tick();
    assert.ok(
      r.calls.some(
        (c) =>
          c.url ===
          "https://dd.weather.gc.ca/today/observations/swob-ml/20261201/CWIS/2026-12-01-2300-CWIS-AUTO-swob.xml",
      ),
      r.calls.map((c) => c.url).join("\n"),
    );
    r.close();
  });
  it("rounds at :07 and :37 only; ticks in between fetch nothing", async () => {
    const r = rig(utc(2026, 12, 2, 10, 7));
    await r.tick();
    assert.equal(r.calls.length, 6);
    await r.at(utc(2026, 12, 2, 10, 20));
    assert.equal(r.calls.length, 6);
    await r.at(utc(2026, 12, 2, 10, 37));
    assert.equal(r.calls.length, 12);
    r.close();
  });
});

// ---------------------------------------------------------------- the real files, depth_now and failures

describe("§20.11 depth_now from the real CWIS files", () => {
  it("a complete round (05..10Z): metric DEPTH_GAIN, depth_now 150 mm at 2026-12-02T10:00:00Z", async () => {
    const r = rig(utc(2026, 12, 2, 10, 37));
    r.serve.fn = realFiles;
    await r.tick();
    const f = r.feed();
    assert.equal(f["metric"], "DEPTH_GAIN");
    assert.deepEqual(f["depth_now"], { mm: 150, at: "2026-12-02T10:00:00Z" });
    r.close();
  });
  it("a 404 for the CURRENT hour is allowed: the round counts, depth_now = 09:00Z", async () => {
    const r = rig(utc(2026, 12, 2, 10, 7));
    r.serve.fn = (u) =>
      hourOfUrl(u) === utc(2026, 12, 2, 10) ? raw("not found", u, 404) : realFiles(u);
    await r.tick();
    assert.deepEqual(r.feed()["depth_now"], { mm: 150, at: "2026-12-02T09:00:00Z" });
    r.close();
  });
  for (const [label, fail] of [
    ["a 404 for an earlier hour (09Z)", (u: string) => raw("not found", u, 404)],
    ["a 404 for the oldest hour (05Z)", (u: string) => raw("not found", u, 404)],
    ["HTTP 503 for 09Z", (u: string) => raw("busy", u, 503)],
    ["a network error for 09Z", () => ({ error: "network" as const })],
    ["a timeout for 09Z", () => ({ error: "timeout" as const })],
    [
      "another station's file for 09Z (msc_id 7041313)",
      (u: string) => raw(swobXml(hourOfUrl(u)!, { mscId: "7041313" }), u),
    ],
    [
      "a file in mm for 09Z",
      (u: string) => raw(swobXml(hourOfUrl(u)!, { uom: "mm", value: "150" }), u),
    ],
    [
      "an XML file with a DOCTYPE for 09Z",
      (u: string) => raw(realSwob(9).replace("?>", "?><!DOCTYPE x>"), u),
    ],
    ["a truncated file for 09Z", (u: string) => raw(realSwob(9).slice(0, 2000), u)],
  ] as const)
    it(`${label} drops the whole round: depth_now stays null`, async () => {
      const r = rig(utc(2026, 12, 2, 10, 37));
      const bad = label.includes("05Z") ? utc(2026, 12, 2, 5) : utc(2026, 12, 2, 9);
      r.serve.fn = (u) => (hourOfUrl(u) === bad ? fail(u) : realFiles(u));
      await r.tick();
      assert.equal(r.feed()["depth_now"], null);
      r.close();
    });
  it("a failure of the CURRENT hour other than 404 (503) also drops the round", async () => {
    const r = rig(utc(2026, 12, 2, 10, 37));
    r.serve.fn = (u) =>
      hourOfUrl(u) === utc(2026, 12, 2, 10) ? raw("busy", u, 503) : realFiles(u);
    await r.tick();
    assert.equal(r.feed()["depth_now"], null);
    r.close();
  });
  it("a current-hour file that does not parse (200 but another station) drops the round", async () => {
    const r = rig(utc(2026, 12, 2, 10, 37));
    r.serve.fn = (u) =>
      hourOfUrl(u) === utc(2026, 12, 2, 10)
        ? raw(swobXml(utc(2026, 12, 2, 10), { tcId: "WIT" }), u)
        : realFiles(u);
    await r.tick();
    assert.equal(r.feed()["depth_now"], null);
    r.close();
  });
  it("a dropped round keeps the previous round's depth_now (it never blanks a good value)", async () => {
    const r = rig(utc(2026, 12, 2, 10, 7));
    r.serve.fn = realFiles;
    await r.tick();
    assert.deepEqual(r.feed()["depth_now"], { mm: 150, at: "2026-12-02T10:00:00Z" });
    r.serve.fn = (u) =>
      hourOfUrl(u) === utc(2026, 12, 2, 7) ? { error: "network" } : realFiles(u);
    await r.at(utc(2026, 12, 2, 10, 37));
    assert.deepEqual(r.feed()["depth_now"], { mm: 150, at: "2026-12-02T10:00:00Z" });
    r.close();
  });
  it("MSNG and flagged hours are not depth_now: the latest VALID reading is shown", async () => {
    const r = rig(utc(2026, 12, 2, 10, 37));
    r.serve.fn = byHour((h) =>
      h === utc(2026, 12, 2, 10)
        ? { value: "MSNG" }
        : h === utc(2026, 12, 2, 9)
          ? { qa: "10" }
          : { value: "22" },
    );
    await r.tick();
    assert.deepEqual(r.feed()["depth_now"], { mm: 220, at: "2026-12-02T08:00:00Z" });
    r.close();
  });
  it("−3 cm reads as 0 in depth_now", async () => {
    const r = rig(utc(2026, 12, 2, 10, 37));
    r.serve.fn = byHour(() => ({ value: "-3" }));
    await r.tick();
    assert.deepEqual(r.feed()["depth_now"], { mm: 0, at: "2026-12-02T10:00:00Z" });
    r.close();
  });
});

// ---------------------------------------------------------------- days[] from rounds

describe("§20.11 days[]: anchors from rounds (08:00 America/Toronto = 13:00Z)", () => {
  // Window 2026-12-10 08:00 → 2026-12-11 08:00 EST: anchors 2026-12-10T13:00Z and 2026-12-11T13:00Z (window
  // 11:00–15:00Z each). Rounds at 15:07Z cover 10..15Z.
  const M = mk(utc(2026, 12, 10, 13), utc(2026, 12, 11, 13));
  const D10 = utc(2026, 12, 10, 15, 7);
  const D11 = utc(2026, 12, 11, 15, 7);
  const cmOn = (day10: string, day11: string) =>
    byHour((h) => ({ value: h < utc(2026, 12, 11, 0) ? day10 : day11 }));

  it("30 cm then 55 cm: one day {2026-12-11, mm 250, start 300, end 550, reported}; total 250", async () => {
    const r = rig(D10, [M]);
    r.serve.fn = cmOn("30", "55");
    await r.tick();
    await r.at(D11);
    const m = r.market();
    assert.equal(m.days.length, 1);
    const d = m.days[0]!;
    assert.equal(d["day"], "2026-12-11");
    assert.equal(d["mm"], 250);
    assert.equal(d["start_mm"], 300);
    assert.equal(d["end_mm"], 550);
    assert.equal(d["status"], "reported");
    assert.equal(m.total_mm_reported, 250);
    assert.equal(m.notes[0], "display only; this market settles by hand");
    r.close();
  });
  it("a 404 for the current hour (15Z) leaves the anchor incomplete; the 15:37Z round with 15Z pins it", async () => {
    const r = rig(D10, [M]);
    const full = cmOn("30", "55");
    r.serve.fn = (u) => (hourOfUrl(u) === utc(2026, 12, 10, 15) ? raw("nf", u, 404) : full(u));
    await r.tick(); // 15:07Z: 10..14Z only, through 14Z < 15Z
    r.serve.fn = full;
    await r.at(D11);
    assert.deepEqual(r.market().days, [], "the start anchor is not known yet");
    await r.at(utc(2026, 12, 11, 15, 37)); // nothing new for 12-10: still unknown
    assert.deepEqual(r.market().days, []);
    r.close();
    const r2 = rig(D10, [M]);
    r2.serve.fn = (u) => (hourOfUrl(u) === utc(2026, 12, 10, 15) ? raw("nf", u, 404) : full(u));
    await r2.tick();
    r2.serve.fn = full;
    await r2.at(utc(2026, 12, 10, 15, 37)); // 15Z now published: the start anchor pins
    await r2.at(D11);
    assert.deepEqual(
      r2.market().days.map((d) => [d["day"], d["mm"], d["start_mm"], d["end_mm"]]),
      [["2026-12-11", 250, 300, 550]],
    );
    r2.close();
  });
  it("a dropped round (12Z answers 503) pins nothing; a later complete round on the same day does", async () => {
    const r = rig(D10, [M]);
    const full = cmOn("30", "55");
    r.serve.fn = (u) => (hourOfUrl(u) === utc(2026, 12, 10, 12) ? raw("busy", u, 503) : full(u));
    await r.tick();
    r.serve.fn = full;
    await r.at(D11);
    assert.deepEqual(r.market().days, [], "no start anchor from a dropped round");
    r.close();
    const r2 = rig(D10, [M]);
    r2.serve.fn = (u) => (hourOfUrl(u) === utc(2026, 12, 10, 12) ? raw("busy", u, 503) : full(u));
    await r2.tick();
    r2.serve.fn = full;
    await r2.at(utc(2026, 12, 10, 15, 37)); // 10..15Z again, complete (window 11..15Z still inside)
    await r2.at(D11);
    assert.equal(r2.market().days.length, 1);
    assert.equal(r2.market().days[0]!["start_mm"], 300);
    r2.close();
  });
  it("the first qualifying round wins: a later round with 35 cm does not change the start anchor", async () => {
    const r = rig(D10, [M]);
    r.serve.fn = cmOn("30", "55");
    await r.tick();
    r.serve.fn = cmOn("35", "55");
    await r.at(utc(2026, 12, 10, 15, 37));
    await r.at(D11);
    const d = r.market().days[0]!;
    assert.equal(d["start_mm"], 300);
    assert.equal(d["mm"], 250);
    r.close();
  });
  it("only two valid hours in the anchor window (11..15Z: three MSNG) → no anchor, no day", async () => {
    const r = rig(D10, [M]);
    const full = cmOn("30", "55");
    const gap = new Set([11, 12, 13].map((h) => utc(2026, 12, 10, h)));
    r.serve.fn = (u) =>
      gap.has(hourOfUrl(u) ?? -1) ? raw(swobXml(hourOfUrl(u)!, { value: "MSNG" }), u) : full(u);
    await r.tick();
    r.serve.fn = full;
    await r.at(D11);
    assert.deepEqual(r.market().days, []);
    r.close();
  });
});

// ---------------------------------------------------------------- review regression: rounds rebuilt from the archive

/** Every file under `dir` (recursively). */
function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}

describe("review: a round rebuilt from the archive with one body missing or unparseable gives no snapshot", () => {
  // Same market and rounds as the days[] tests: start anchor 2026-12-10T13:00Z from the 15:07Z round (10..15Z at
  // 30 cm), end anchor 2026-12-11T13:00Z (55 cm). After the first round the recorder is closed, the archived body of
  // 2026-12-10 12:00Z is removed or spoiled, and a new recorder on the same state dir must not pin the start anchor
  // from the remaining five bodies.
  const M = mk(utc(2026, 12, 10, 13), utc(2026, 12, 11, 13));
  const serve = byHour((h) => ({ value: h < utc(2026, 12, 11, 0) ? "30" : "55" }));
  const STAMP = "2026-12-10T12:00:00.000Z";
  async function run(tamper: ((f: string) => void) | null) {
    const dirs = {
      state: makeTmpDir("depth-feed-swob-state"),
      feed: join(makeTmpDir("depth-feed-swob-out"), "feed"),
    };
    const r1 = rig(utc(2026, 12, 10, 15, 7), [M], dirs);
    r1.serve.fn = serve;
    await r1.tick();
    r1.close();
    if (tamper !== null) {
      const hits = walk(dirs.state).filter((f) => readFileSync(f).includes(STAMP));
      assert.ok(hits.length >= 1, `no archived body holds ${STAMP} under ${dirs.state}`);
      for (const f of hits) tamper(f);
    }
    const r2 = rig(utc(2026, 12, 11, 15, 7), [M], dirs);
    r2.serve.fn = serve;
    await r2.tick();
    const days = r2.market().days;
    r2.close();
    return days;
  }
  it("control: untouched archive → the day is there (start 300, end 550)", async () => {
    const days = await run(null);
    assert.deepEqual(
      days.map((d) => [d["day"], d["start_mm"], d["end_mm"]]),
      [["2026-12-11", 300, 550]],
    );
  });
  it("one archived body removed → no start anchor, no day", async () => {
    assert.deepEqual(
      await run((f) => {
        unlinkSync(f);
      }),
      [],
    );
  });
  it("one archived body spoiled (not XML any more) → no start anchor, no day", async () => {
    assert.deepEqual(
      await run((f) => {
        writeFileSync(f, "<html>garbage</html>");
      }),
      [],
    );
  });
});

// ---------------------------------------------------------------- O24 static isolation

function specifiers(file: string): string[] {
  const text = readFileSync(file, "utf8");
  const re =
    /(?:import|export)\s[^;]*?from\s*["']([^"']+)["']|import\s*\(\s*["']([^"']+)["']\s*\)|import\s*["']([^"']+)["']/gs;
  return [...text.matchAll(re)].map((m) => (m[1] ?? m[2] ?? m[3])!);
}
function closure(file: string): Set<string> {
  const seen = new Set<string>();
  const stack = [file];
  while (stack.length) {
    const f = stack.pop()!;
    if (seen.has(f)) continue;
    seen.add(f);
    for (const s of specifiers(f)) {
      if (!s.startsWith(".")) continue;
      const t = resolve(dirname(f), s);
      if (existsSync(t)) stack.push(t);
    }
  }
  return seen;
}
const rel = (f: string): string => relative(REPO_ROOT, f).split("\\").join("/");
const FORBIDDEN = (n: string): boolean =>
  n.startsWith("oracle/src/admin/") ||
  n === "oracle/src/pins.ts" ||
  n === "oracle/src/settle.ts" ||
  n.startsWith("oracle/src/signer/") ||
  n.startsWith("oracle/src/keyd/") ||
  n.startsWith("services/keeper/");

describe("O24 still holds with the SWOB reader", () => {
  for (const m of [
    "display-recorder.ts",
    "display-recorder-main.ts",
    "depth-snapshots.ts",
    "depth-readers.ts",
    "stations.ts",
  ])
    it(`${m}'s import closure reaches no admin, pins, settle, signer, keyd or keeper code`, () => {
      const f = join(ORACLE_SRC, m);
      assert.ok(existsSync(f), `${m} is missing`);
      assert.deepEqual([...closure(f)].map(rel).filter(FORBIDDEN), []);
    });
  it("depth-readers.ts (with swobDepth) stays pure: no files, network, child processes, clock or env", () => {
    const f = join(ORACLE_SRC, "depth-readers.ts");
    const src = readFileSync(f, "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, " ")
      .replace(/(^|[^:"'`\\])\/\/[^\n]*/g, "$1");
    for (const s of specifiers(f))
      assert.ok(
        !/^node:(fs|fs\/promises|http|https|net|tls|dns|child_process|worker_threads)$/.test(s),
        `imports ${s}`,
      );
    assert.doesNotMatch(
      src,
      /\bprocess\b|\bDate\.now\b|new\s+Date\s*\(\s*\)|\bfetch\s*\(|\brequire\s*\(/,
    );
    assert.match(src, /\bswobDepth\b/, "swobDepth lives in depth-readers.ts");
  });
});

describe("§20.11 (updated): a round fetches its six hours oldest first", () => {
  it("10:07Z: 05Z, 06Z, 07Z, 08Z, 09Z, 10Z in that order", async () => {
    const r = rig(utc(2026, 12, 2, 10, 7));
    r.serve.fn = realFiles;
    await r.tick();
    assert.deepEqual(
      r.calls.map((c) => c.url),
      [...roundUrls(utc(2026, 12, 2, 10, 7))].reverse(),
    );
    r.close();
  });
});
