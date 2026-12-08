// docs/oracle.md §21.5 recorder reload, §21.7 station feed and labelling, O43, O45, O46, O47, D55 (formats load once),
// D59 (hidden after 14 days without a reading), D23 / §21.5 caps, through oracle/src/display-recorder-main.ts
// (`startDisplayRecorder`, as the existing D39 tests drive it). Written from the spec only.
//
// ASSUMED INTERFACE:
//   startDisplayRecorder(env, deps) as today, plus env RECORDER_STATIONS_DIR and RECORDER_FORMATS_DIR (§21.5).
//   RECORDER_REGIONS (config/regions.yaml) is also passed: the recorder re-runs the §21.4 checks, which include the
//   region rule, and §21.5 names no env for it (ambiguity; harmless if unused).
//   The reload happens "between ticks only": each tickOnce() first looks at `current`, then fetches.
//   The station feed is <RECORDER_FEED_DIR>/stations/{index.json,<bookmark_id>.json} (§21.7).
//   D59 (§21.12a item 7): the recorder leaves a station with no reading for 14 days out of the station feed.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  runMain,
  startDisplayRecorder,
  type RecorderMainDeps,
  type RunningRecorder,
} from "../../../src/display-recorder-main.ts";
import { loadSources } from "../../../src/sources.ts";
import { snowbirdSnapshot } from "../../helpers/checker.ts";
import { parsersYaml } from "../../helpers/display-recorder.ts";
import { FIXTURES, ORACLE_ROOT, REGIONS_YAML } from "../../helpers/paths.ts";
import { installOfflineFetch, publicLookup } from "../../helpers/readers.ts";
import { bodyForUrl as tawesBodyFor } from "../../helpers/tawes.ts";
import {
  LABEL_DISPLAY,
  ROBOTS_ALLOW,
  SNOTEL_HOST,
  bookmarkText,
  filesOf,
  formatYaml,
  isoZ,
  localStamp,
  makeTmpDir,
  manyBookmarks,
  pointCurrent,
  sha256,
  AWDB_DATA_URL,
  JMA_HOST,
  jmaBookmark,
  jmaFormat,
  snotelBody,
  snotelCsv,
  tripletOf,
  snotelBookmark,
  snotelFormat,
  writeFormats,
  writeGeneration,
  type Obj,
} from "../../helpers/stations.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

const MIN = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;
const T0 = Date.parse("2026-12-01T13:20:00Z");

const ATWATER = (): Obj =>
  snotelBookmark({
    bookmark_id: 900002,
    station_id: "1308:UT:SNTL",
    name: "Atwater",
    lat: 40.59124,
    lon: -111.63765,
    elevation_m: 2733,
  });
const JUNK = "999:UT:SNTL";

/** A SNOTEL variant whose stamp text carries page junk (a control and a format character, a long tail). */
const junkFormat = (): Obj =>
  snotelFormat({
    name: "snotel-junk",
    networks: ["SNOTEL JUNK"],
    engine: "json-path@1",
    data_url: AWDB_DATA_URL,
    report: { field: "value", stamp: "stamp" },
    markers: { zero: [], trace: [], missing: ["null"], not_final: [] },
    extract: {
      value: { path: "$[0].data[0].values[0].value", type: "number" },
      stamp: {
        path: "$[0].data[0].values[0].date",
        format: "YYYY-MM-DD HH:mm",
        match: "^Measured ([0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}) MST.*$",
      },
      unit: { path: "$[0].data[0].stationElement.storedUnitCode", equals: "in" },
      anchors: { "$[0].stationTriplet": "{id}" },
    },
  });

interface H {
  env: Record<string, string | undefined>;
  deps: RecorderMainDeps;
  clock: { now: number };
  logs: string[];
  requests: { url: string; at: number }[];
  stations: string;
  feed: string;
  formats: string;
  /** inches by triplet (default 72; a function gets each CSV row's instant); null = HTTP 503; "redirect" = a 302
   * to the same host, forever. JMA files by block stamp: a body, or null = HTTP 503. */
  jma: Map<string, string | null>;
  /** SNOTEL CSV: the newest row's instant (default: the current hour), and rows appended after it. */
  frozenNewest?: number;
  csvExtra: { date: string; inches: number | null }[];
  depth: Map<string, number | null | "redirect" | ((ms: number) => number | null)>;
}

/**
 * The real registry without its geosphere-tawes entries: the fetcher keeps a real 1 s gap between requests to that
 * host, which these many-tick tests (7 simulated days) would pay in wall time for every simulated hour.
 */
function sourcesWithoutPaced(root: string): void {
  const text = readFileSync(join(ORACLE_ROOT, "sources.yaml"), "utf8");
  const blocks = text.split(/^(?= {2}- id: )/m);
  const dropped = new Set<string>();
  const kept = blocks.filter((b) => {
    if (!b.includes("network: geosphere-tawes")) return true;
    dropped.add(/^ {2}- id: (\d+)/.exec(b)![1]!);
    return false;
  });
  writeFileSync(join(root, "sources.yaml"), kept.join(""));
  const lock = JSON.parse(readFileSync(join(ORACLE_ROOT, "sources.lock.json"), "utf8")) as {
    version: number;
    entries: Record<string, unknown>;
  };
  const entries = Object.fromEntries(
    Object.entries(lock.entries).filter(([id]) => !dropped.has(id)),
  );
  writeFileSync(join(root, "sources.lock.json"), JSON.stringify({ ...lock, entries }));
}

function harness(): H {
  const root = makeTmpDir("pow-rec-st");
  sourcesWithoutPaced(root);
  const parsers = join(root, "display-parsers.yaml");
  writeFileSync(parsers, parsersYaml({ "100": null, "117": null, "200": null }));
  const records = join(root, "records");
  mkdirSync(join(records, "markets"), { recursive: true });
  writeFileSync(
    join(records, "markets", "7.json"),
    JSON.stringify({
      kind: "pow.create-market/1",
      cluster: "devnet",
      program_id: "11111111111111111111111111111111",
      market: "MktA",
      market_id: "7",
      state: "seeded",
      inputs: {
        source_id: 101,
        backup_source_id: null,
        resort: "Snowbird",
        tz: "America/Denver",
        window_start_local: "2026-11-30 05:30",
        window_end_local: "2026-12-02 05:30",
        window_start: String(Date.parse("2026-11-30T12:30:00Z") / 1000),
        window_end: String(Date.parse("2026-12-02T12:30:00Z") / 1000),
        threshold_mm: 250,
        opening_p_bps: 5000,
        low_confidence: false,
        seed: "5000000",
      },
      written_at: "2026-11-29T00:00:00Z",
    }),
  );
  const stations = join(root, "stations");
  mkdirSync(stations);
  const formats = writeFormats([snotelFormat(), junkFormat(), jmaFormat()]);
  const h: H = {
    env: {
      PATH: process.env.PATH,
      RECORDER_STATE_DIR: join(root, "state"),
      RECORDER_FEED_DIR: join(root, "feed"),
      RECORDER_SOURCES: join(root, "sources.yaml"),
      RECORDER_SOURCES_LOCK: join(root, "sources.lock.json"),
      RECORDER_DISPLAY_PARSERS: parsers,
      RECORDER_RECORDS_DIR: records,
      RECORDER_TICK_MS: "60000",
      RECORDER_STATIONS_DIR: stations,
      RECORDER_FORMATS_DIR: formats,
      RECORDER_REGIONS: REGIONS_YAML,
    },
    deps: {},
    clock: { now: T0 },
    logs: [],
    requests: [],
    stations,
    feed: join(root, "feed"),
    formats,
    depth: new Map(),
    jma: new Map(),
    csvExtra: [],
  };
  const snowbird = snowbirdSnapshot("2026-12-01 05:30:00", "3", 0).body;
  h.deps = {
    fetchFn: (url: string) => {
      h.requests.push({ url, at: h.clock.now });
      const u = new URL(url);
      if (u.pathname === "/robots.txt")
        return Promise.resolve(new Response(ROBOTS_ALLOW, { status: 200 }));
      if (u.hostname === JMA_HOST) {
        const m = /\/point\/12471\/(\d{8}_\d{2})\.json$/.exec(u.pathname);
        const body = m ? h.jma.get(m[1]!) : undefined;
        if (body === undefined || body === null)
          return Promise.resolve(new Response("not found", { status: body === null ? 503 : 404 }));
        return Promise.resolve(
          new Response(body, { status: 200, headers: { "content-type": "application/json" } }),
        );
      }
      if (u.hostname === SNOTEL_HOST && u.pathname.includes("/reportGenerator/view_csv/")) {
        const triplet = tripletOf(url) ?? "";
        const d = h.depth.get(triplet);
        if (d === null)
          return Promise.resolve(new Response("Service Unavailable", { status: 503 }));
        if (d === "redirect") {
          const next = new URL(url);
          next.searchParams.set("hop", String(Number(next.searchParams.get("hop") ?? "0") + 1));
          return Promise.resolve(
            new Response(null, { status: 302, headers: { location: next.href } }),
          );
        }
        const newest = h.frozenNewest ?? Math.floor(h.clock.now / HOUR) * HOUR;
        const rows: { date: string; inches: number | null }[] = [];
        for (let t = newest - 48 * HOUR; t <= newest; t += HOUR)
          rows.push({
            date: localStamp(t, -7),
            inches: typeof d === "function" ? d(t) : d === undefined ? 72 : d,
          });
        rows.push(...h.csvExtra);
        return Promise.resolve(
          new Response(snotelCsv(triplet.split(":")[0]!, "Snowbird, UT", rows), {
            status: 200,
            headers: { "content-type": "text/csv; charset=utf-8" },
          }),
        );
      }
      if (u.hostname === SNOTEL_HOST) {
        const triplet = u.searchParams.get("stationTriplets") ?? "";
        const d = h.depth.get(triplet);
        const inches = typeof d === "function" ? d(h.clock.now) : d === undefined ? 72 : d;
        if (inches === null)
          return Promise.resolve(new Response("Service Unavailable", { status: 503 }));
        if (inches === "redirect") {
          const next = new URL(url);
          next.searchParams.set("hop", String(Number(next.searchParams.get("hop") ?? "0") + 1));
          return Promise.resolve(
            new Response(null, { status: 302, headers: { location: next.href } }),
          );
        }
        const at = Math.floor(h.clock.now / HOUR) * HOUR; // the newest hourly reading
        const date = localStamp(at, -7);
        const text =
          triplet === JUNK
            ? `Measured ${date} MST\u0007\u200b at the upper study plot near the summit ridge`
            : date;
        return Promise.resolve(
          new Response(snotelBody(triplet, [{ date: text, value: inches }]), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        );
      }
      return Promise.resolve(
        new Response(snowbird, {
          status: 200,
          headers: { "content-type": "text/plain; charset=utf-8" },
        }),
      );
    },
    lookup: publicLookup,
    now: () => h.clock.now,
    execArgv: [],
    setInterval: () => ({}),
    clearInterval: () => undefined,
    onSignal: () => undefined,
    log: (l) => {
      h.logs.push(l);
    },
  };
  return h;
}

const readJson = (p: string) => JSON.parse(readFileSync(p, "utf8")) as Record<string, unknown>;
const index = (h: H) => readJson(join(h.feed, "stations", "index.json"));
const listed = (h: H) =>
  ((index(h).stations as Obj[] | undefined) ?? [])
    .map((s) => s.bookmark_id as number)
    .sort((a, b) => a - b);
const stationFile = (h: H, id: number) => readJson(join(h.feed, "stations", `${String(id)}.json`));
const dataRequests = (h: H, triplet?: string) =>
  h.requests.filter((r) => {
    const u = new URL(r.url);
    return (
      u.hostname === SNOTEL_HOST &&
      u.pathname !== "/robots.txt" &&
      (triplet === undefined || tripletOf(r.url) === triplet)
    );
  });

async function started(h: H): Promise<RunningRecorder> {
  const r = await startDisplayRecorder(h.env, h.deps);
  await r.tickOnce();
  return r;
}
async function tickAt(r: RunningRecorder, h: H, ms: number): Promise<void> {
  h.clock.now = ms;
  await r.tickOnce();
}
function gen(
  h: H,
  name: string,
  bms: Obj[],
  opts: Parameters<typeof writeGeneration>[3] = {},
): string {
  writeGeneration(h.stations, name, filesOf(bms), opts);
  return name;
}
const G = (n: number) => `gen-20261201T1300${String(n).padStart(2, "0")}Z-${String(n)}`;

describe("§21.5 reload: new bookmarks without a reinstall or restart", () => {
  it("a new generation is picked up on the next tick; its new bookmark is fetched on that tick", async () => {
    const h = harness();
    pointCurrent(h.stations, gen(h, G(1), [snotelBookmark()]));
    const r = await started(h);
    try {
      assert.deepEqual(listed(h), [900001]);
      assert.equal(index(h).generation, G(1));
      assert.equal(dataRequests(h, "1308:UT:SNTL").length, 0);
      pointCurrent(h.stations, gen(h, G(2), [snotelBookmark(), ATWATER()]));
      await tickAt(r, h, T0 + MIN);
      assert.deepEqual(listed(h), [900001, 900002]);
      assert.equal(index(h).generation, G(2));
      assert.equal(
        dataRequests(h, "1308:UT:SNTL").length,
        1,
        "the new bookmark was not fetched on the first tick after the reload",
      );
      assert.ok(existsSync(join(h.feed, "stations", "900002.json")));
    } finally {
      await r.stop();
    }
  });

  it("a removed bookmark stops being fetched and leaves the index", async () => {
    const h = harness();
    pointCurrent(h.stations, gen(h, G(1), [snotelBookmark(), ATWATER()]));
    const r = await started(h);
    try {
      pointCurrent(h.stations, gen(h, G(2), [ATWATER()]));
      await tickAt(r, h, T0 + MIN);
      const n = dataRequests(h, "766:UT:SNTL").length;
      for (let i = 1; i <= 4; i++) await tickAt(r, h, T0 + MIN + i * HOUR);
      assert.deepEqual(listed(h), [900002]);
      assert.equal(dataRequests(h, "766:UT:SNTL").length, n, "a removed bookmark was fetched");
      assert.ok(dataRequests(h, "1308:UT:SNTL").length >= 3, "the kept bookmark stopped");
    } finally {
      await r.stop();
    }
  });

  it("an empty generation (all stations removed) is allowed", async () => {
    const h = harness();
    pointCurrent(h.stations, gen(h, G(1), [snotelBookmark()]));
    const r = await started(h);
    try {
      pointCurrent(h.stations, gen(h, G(2), []));
      await tickAt(r, h, T0 + MIN);
      assert.deepEqual(listed(h), []);
      assert.equal(index(h).generation, G(2));
    } finally {
      await r.stop();
    }
  });

  it("the recorder never writes into the synced folder", async () => {
    const h = harness();
    pointCurrent(h.stations, gen(h, G(1), [snotelBookmark(), ATWATER()]));
    const snap = () =>
      readdirSync(h.stations, { recursive: true })
        .map(String)
        .sort()
        .map((f) => {
          const p = join(h.stations, f);
          return statSync(p).isFile() ? `${f}:${sha256(readFileSync(p))}` : f;
        });
    const before = snap();
    const r = await started(h);
    await tickAt(r, h, T0 + HOUR);
    await r.stop();
    assert.deepEqual(snap(), before);
  });
});

describe("§21.5 / O46: only complete generations; a failed reload keeps the previous set", () => {
  async function keepsOld(prepare: (h: H) => void, what: string): Promise<void> {
    const h = harness();
    pointCurrent(h.stations, gen(h, G(1), [snotelBookmark()]));
    const r = await started(h);
    try {
      prepare(h);
      await tickAt(r, h, T0 + MIN);
      await tickAt(r, h, T0 + 2 * MIN);
      assert.deepEqual(listed(h), [900001], what);
      assert.equal(index(h).generation, G(1), what);
      assert.equal(
        stationFile(h, 900001).name,
        "Snowbird SNOTEL",
        `${what}: mixed a file of the new generation`,
      );
      assert.equal(
        dataRequests(h, "1308:UT:SNTL").length,
        0,
        `${what}: fetched a bookmark of the refused generation`,
      );
    } finally {
      await r.stop();
    }
  }
  const changed = () => [snotelBookmark({ name: "Snowbird SNOTEL B" }), ATWATER()];

  it("§21.12: a manifest hash mismatch keeps the old set (and is logged once)", async () => {
    const h0 = harness();
    pointCurrent(h0.stations, gen(h0, G(1), [snotelBookmark()]));
    const r = await started(h0);
    const files = filesOf(changed());
    const good = JSON.parse(
      JSON.stringify({
        v: 1,
        generation: G(2),
        files: Object.keys(files)
          .sort()
          .map((f) => ({
            name: f,
            sha256: sha256(files[f]!),
            bytes: Buffer.byteLength(files[f]!),
          })),
      }),
    ) as { files: { sha256: string }[] };
    good.files[1]!.sha256 = "0".repeat(64);
    writeGeneration(h0.stations, G(2), files, { manifest: good });
    pointCurrent(h0.stations, G(2));
    const logs0 = h0.logs.length;
    for (let i = 1; i <= 3; i++) await tickAt(r, h0, T0 + i * MIN);
    await r.stop();
    assert.deepEqual(listed(h0), [900001]);
    assert.equal(stationFile(h0, 900001).name, "Snowbird SNOTEL");
    const lines = h0.logs.slice(logs0).filter((l) => l.includes(G(2)) || /manifest/i.test(l));
    assert.equal(lines.length, 1, `expected one log line, got:\n${lines.join("\n")}`);
  });
  it("a listed file missing from the folder", async () => {
    await keepsOld((h) => {
      writeGeneration(h.stations, G(2), filesOf(changed()), { omit: ["900002.json"] });
      pointCurrent(h.stations, G(2));
    }, "missing file");
  });
  it("no MANIFEST.json", async () => {
    await keepsOld((h) => {
      writeGeneration(h.stations, G(2), filesOf(changed()));
      rmSync(join(h.stations, G(2), "MANIFEST.json"));
      pointCurrent(h.stations, G(2));
    }, "no manifest");
  });
  it("a manifest that is not JSON", async () => {
    await keepsOld((h) => {
      writeGeneration(h.stations, G(2), filesOf(changed()), { manifestText: '{"v":1,"files":[' });
      pointCurrent(h.stations, G(2));
    }, "bad manifest");
  });
  it("a manifest over 64 KiB", async () => {
    await keepsOld((h) => {
      const files = filesOf(changed());
      const m = {
        v: 1,
        generation: G(2),
        pad: "x".repeat(65 * 1024),
        files: Object.keys(files)
          .sort()
          .map((f) => ({
            name: f,
            sha256: sha256(files[f]!),
            bytes: Buffer.byteLength(files[f]!),
          })),
      };
      writeGeneration(h.stations, G(2), files, { manifest: m });
      pointCurrent(h.stations, G(2));
    }, "manifest > 64 KiB");
  });
  it("a manifest naming another generation", async () => {
    await keepsOld((h) => {
      const files = filesOf(changed());
      const m = {
        v: 1,
        generation: G(9),
        files: Object.keys(files)
          .sort()
          .map((f) => ({
            name: f,
            sha256: sha256(files[f]!),
            bytes: Buffer.byteLength(files[f]!),
          })),
      };
      writeGeneration(h.stations, G(2), files, { manifest: m });
      pointCurrent(h.stations, G(2));
    }, "manifest of another generation");
  });
  it("a manifest naming a path outside the folder", async () => {
    await keepsOld((h) => {
      const files = filesOf(changed());
      const m = {
        v: 1,
        generation: G(2),
        files: [
          { name: "../" + G(1) + "/900001.json", sha256: sha256(files["900001.json"]!), bytes: 1 },
        ],
      };
      writeGeneration(h.stations, G(2), files, { manifest: m });
      pointCurrent(h.stations, G(2));
    }, "path in manifest");
  });
  it("`current` removed (§21.10: synced folder unreadable keeps the last set)", async () => {
    await keepsOld((h) => {
      unlinkSync(join(h.stations, "current"));
    }, "no current link");
  });
  it("`current` pointing outside the folder or at a non-gen name", async () => {
    await keepsOld((h) => {
      const elsewhere = makeTmpDir("pow-rec-elsewhere");
      writeGeneration(elsewhere, G(2), filesOf(changed()));
      pointCurrent(h.stations, join(elsewhere, G(2)));
    }, "absolute target");
    await keepsOld((h) => {
      writeGeneration(h.stations, "staging-2", filesOf(changed()));
      pointCurrent(h.stations, "staging-2");
    }, "non-gen name");
    await keepsOld((h) => {
      writeGeneration(h.stations, G(2), filesOf(changed()));
      pointCurrent(h.stations, `./${G(2)}`);
    }, "not a plain name");
  });
  it("a listed file that is a symlink is never read", async () => {
    await keepsOld((h) => {
      writeGeneration(h.stations, G(2), filesOf(changed()), { omit: ["900002.json"] });
      const outside = join(makeTmpDir("pow-rec-link"), "900002.json");
      writeFileSync(outside, bookmarkText(ATWATER()));
      symlinkSync(outside, join(h.stations, G(2), "900002.json"));
      pointCurrent(h.stations, G(2));
    }, "symlinked file");
  });
  it("the formats folder is read once at start (D55): a new format file is not hot-loaded", async () => {
    const h = harness();
    pointCurrent(h.stations, gen(h, G(1), [snotelBookmark()]));
    const r = await started(h);
    try {
      const late = snotelFormat({ name: "snotel-late", networks: ["SNOTEL LATE"] });
      writeFileSync(join(h.formats, "snotel-late.yaml"), formatYaml(late));
      const b = snotelBookmark({
        bookmark_id: 900003,
        format: "snotel-late@1",
        network: "SNOTEL LATE",
        station_id: "1308:UT:SNTL",
        lat: 40.59124,
        lon: -111.63765,
      });
      pointCurrent(h.stations, gen(h, G(2), [snotelBookmark(), b]));
      await tickAt(r, h, T0 + MIN);
      assert.ok(!listed(h).includes(900003), "a format added after start was used");
      assert.ok(
        listed(h).includes(900001),
        "the valid bookmark of the new generation did not load",
      );
    } finally {
      await r.stop();
    }
  });
});

describe("§21.5 / O45: per-bookmark isolation", () => {
  it("§21.12: one bad bookmark among ten → nine load, the bad one is logged and never fetched", async () => {
    const h = harness();
    const ten = manyBookmarks(10);
    const bad = ten[4]!;
    bad.data_url = String(bad.data_url).replace("SNWD::value", "SNWD::valuf");
    pointCurrent(h.stations, gen(h, G(1), ten));
    const r = await started(h);
    await r.stop();
    assert.deepEqual(
      listed(h),
      ten.map((b) => b.bookmark_id as number).filter((id) => id !== 900005),
    );
    assert.ok(
      h.logs.some((l) => l.includes("900005")),
      `no log line for 900005\n${h.logs.join("\n")}`,
    );
    assert.equal(dataRequests(h, String(bad.station_id)).length, 0);
    const ours = new Set(ten.map((b) => String(b.station_id))); // source 410 (SNOTEL 1103) shares the host
    assert.equal(
      new Set(
        dataRequests(h)
          .filter((x) => ours.has(tripletOf(x.url) ?? ""))
          .map((x) => x.url),
      ).size,
      9,
    );
  });

  it("O43: a tampered bookmark that adds hosts or an engine is refused; nothing is fetched from its host", async () => {
    const h = harness();
    const evil = snotelBookmark({
      bookmark_id: 900002,
      station_id: "1308:UT:SNTL",
      lat: 40.59124,
      lon: -111.63765,
      hosts: ["evil.example.com"],
      engine: "text-regex@1",
    });
    pointCurrent(h.stations, gen(h, G(1), [snotelBookmark(), evil]));
    const r = await started(h);
    await r.stop();
    assert.deepEqual(listed(h), [900001]);
    assert.ok(
      !h.requests.some(
        (x) => new URL(x.url).hostname !== SNOTEL_HOST && new URL(x.url).hostname.includes("evil"),
      ),
    );
  });

  it("a bookmark whose fetch keeps failing never stops another bookmark or the manual source", async () => {
    const h = harness();
    h.depth.set("1308:UT:SNTL", null);
    pointCurrent(h.stations, gen(h, G(1), [snotelBookmark(), ATWATER()]));
    const r = await started(h);
    await tickAt(r, h, T0 + HOUR);
    await r.stop();
    const good = stationFile(h, 900001);
    assert.ok(good.depth !== null, "the healthy station has no reading");
    const failing = stationFile(h, 900002);
    assert.equal(failing.depth, null);
    assert.equal(failing.last_error_kind, "http");
    assert.ok(existsSync(join(h.feed, "101.json")), "the manual source's feed was not written");
  });

  it("§21.12: a manual source keeps working through a reload, and its file never carries station values", async () => {
    const h = harness();
    pointCurrent(h.stations, gen(h, G(1), [snotelBookmark()]));
    const r = await started(h);
    const m1 = readJson(join(h.feed, "101.json"));
    pointCurrent(h.stations, gen(h, G(2), [snotelBookmark(), ATWATER()]));
    await tickAt(r, h, T0 + HOUR);
    await r.stop();
    const m2 = readJson(join(h.feed, "101.json"));
    assert.ok(m2.latest !== null, "the manual source lost its reading");
    assert.notEqual(
      m2.generated_at,
      m1.generated_at,
      "the manual source's file was not refreshed after the reload",
    );
    assert.deepEqual(Object.keys(m2.pins_by_market as Obj), Object.keys(m1.pins_by_market as Obj));
    const text = readFileSync(join(h.feed, "101.json"), "utf8");
    for (const s of ["900001", "766:UT:SNTL", "1828", "unverified station"])
      assert.ok(!text.includes(s), `101.json contains ${s}`);
  });

  it("§21.12 / O47: the station value never appears in pins_by_market (same file with and without stations)", async () => {
    const a = harness();
    const ra = await started(a);
    await ra.stop();
    const b = harness();
    pointCurrent(b.stations, gen(b, G(1), [snotelBookmark({ resort: "Snowbird" })]));
    const rb = await started(b);
    await rb.stop();
    const pa = readJson(join(a.feed, "101.json"));
    const pb = readJson(join(b.feed, "101.json"));
    assert.deepEqual(pb.pins_by_market, pa.pins_by_market);
    assert.deepEqual(pb.latest, pa.latest);
    const top = readJson(join(b.feed, "index.json"));
    assert.ok(!JSON.stringify(top).includes("900001"), "a station in the top-level index.json");
  });
});

describe("§21.5 caps (O45)", () => {
  it("≤ 200 bookmarks: of 201 valid ones in a generation, 200 load", async () => {
    const h = harness();
    pointCurrent(h.stations, gen(h, G(1), manyBookmarks(201)));
    const r = await started(h);
    await r.stop();
    assert.equal(listed(h).length, 200);
    for (const f of readdirSync(join(h.feed, "stations")))
      assert.ok(statSync(join(h.feed, "stations", f)).size <= 64 * 1024, `${f} over 64 KiB`);
  });

  it("per host ≤ 120 requests per hour across all bookmarks; the excess waits, nobody starves", async () => {
    const h = harness();
    const bms = manyBookmarks(100);
    pointCurrent(h.stations, gen(h, G(1), bms));
    h.clock.now = Date.parse("2026-12-01T13:00:00Z");
    const r = await started(h);
    // The 27 own SNOTEL depth sources come first and a late or spread round must never take an hour over the cap
    // (hostHasRoom), so the bookmarks get about 120 - 5 - 3 * 27 = 34 requests an hour: 100 of them take 3 hours.
    for (let t = 5; t <= 4 * 60; t += 5)
      await tickAt(r, h, Date.parse("2026-12-01T13:00:00Z") + t * MIN);
    await r.stop();
    // §21.12a item 6: a rolling 60-minute window
    const times = dataRequests(h)
      .map((q) => q.at)
      .sort((a, b) => a - b);
    for (let i = 0; i < times.length; i++) {
      const n = times.filter((t) => t >= times[i]! && t < times[i]! + HOUR).length;
      assert.ok(
        n <= 120,
        `${String(n)} requests to ${SNOTEL_HOST} in the hour from ${isoZ(times[i]!)}`,
      );
    }
    // the recorder's own SNOTEL depth sources (27 in the registry) share the host: they count toward the cap, not toward the 100
    const ours = new Set(bms.map((b) => String(b.station_id)));
    const fetched = new Set(
      dataRequests(h)
        .map((q) => tripletOf(q.url))
        .filter((t) => t !== null && ours.has(t)),
    );
    assert.equal(fetched.size, bms.length, "some bookmarks were never fetched within four hours");
  });

  it("a restart does not spend the hour again: the station set keeps its own request times in the state folder", async () => {
    const h = harness();
    const bms = manyBookmarks(80);
    pointCurrent(h.stations, gen(h, G(1), bms));
    const start = Date.parse("2026-12-01T13:00:00Z");
    h.clock.now = start;
    let r = await started(h);
    for (let t = 5; t <= 30; t += 5) await tickAt(r, h, start + t * MIN);
    await r.stop();
    // a fresh process (an empty host log) with a backlog of due bookmarks, at every 5-minute step of the next hour
    r = await started(h);
    for (let t = 35; t <= 3 * 60; t += 5) {
      await tickAt(r, h, start + t * MIN);
      if (t === 60 || t === 90) {
        await r.stop();
        r = await started(h);
      }
    }
    await r.stop();
    const ours = new Set(bms.map((b) => String(b.station_id)));
    const times = dataRequests(h)
      .filter((q) => {
        const t = tripletOf(q.url);
        return t !== null && ours.has(t);
      })
      .map((q) => q.at)
      .sort((a, b) => a - b);
    // 120 - 5 spare - 3 * 27 SNOTEL depth sources = 34 bookmark requests in any rolling hour, restarts included
    for (let i = 0; i < times.length; i++) {
      const n = times.filter((t) => t >= times[i]! && t < times[i]! + HOUR).length;
      assert.ok(n <= 34, `${String(n)} bookmark requests in the hour from ${isoZ(times[i]!)}`);
    }
    assert.ok(times.length > 34, "the backlog was worked off over the hours");
  });

  /** Every non-robots request of the run to a host, by time. */
  const hostTimes = (h: H, host: string, keep: (url: string) => boolean = () => true): number[] =>
    h.requests
      .filter((r) => {
        const u = new URL(r.url);
        return u.hostname === host && u.pathname !== "/robots.txt" && keep(r.url);
      })
      .map((r) => r.at)
      .sort((a, b) => a - b);
  const worstHour = (times: number[]): number => {
    let w = 0;
    for (let i = 0; i < times.length; i++)
      w = Math.max(w, times.filter((t) => t >= times[i]! && t < times[i]! + HOUR).length);
    return w;
  };

  it("requests made later in a tick count: with 40 bookmarks due at 13:20 and a clock that moves with every request, no hour passes the limit", async () => {
    const h = harness();
    const bms = manyBookmarks(40);
    pointCurrent(h.stations, gen(h, G(1), bms));
    const orig = h.deps.fetchFn!;
    h.deps.fetchFn = (url, init) => {
      h.clock.now += 1000; // every request takes a second: later requests of a tick are later than its start
      return orig(url, init);
    };
    const start = Date.parse("2026-12-01T13:20:00Z");
    h.clock.now = start;
    const r = await started(h);
    for (let t = 5; t <= 100; t += 5) await tickAt(r, h, start + t * MIN);
    await r.stop();
    const ours = new Set(bms.map((b) => String(b.station_id)));
    const all = hostTimes(h, SNOTEL_HOST);
    const books = hostTimes(h, SNOTEL_HOST, (u) => ours.has(tripletOf(u) ?? ""));
    assert.ok(books.length > 10, "the bookmarks were fetched");
    // 120 - 5 spare - 3 * 27 SNOTEL depth sources = 34 bookmark requests, and the host total within 120
    assert.ok(worstHour(books) <= 34, `${String(worstHour(books))} bookmark requests in an hour`);
    assert.ok(
      worstHour(all) <= 120,
      `${String(worstHour(all))} requests to ${SNOTEL_HOST} in an hour`,
    );
  });

  it("a restart runs no extra depth round inside a slot, whatever host the source is on, and no hour passes the limit", async () => {
    const h = harness();
    const bms = manyBookmarks(40);
    pointCurrent(h.stations, gen(h, G(1), bms));
    const sourcesNow = loadSources(
      join(ORACLE_ROOT, "sources.yaml"),
      join(ORACLE_ROOT, "sources.lock.json"),
    );
    const manual = new Set([100, 117, 200]);
    const depthHosts = new Set<string>();
    for (const [id, e] of sourcesNow)
      if (e.metric === "DEPTH_GAIN" && e.status === "enabled" && !manual.has(id))
        for (const x of e.allowed_hosts) depthHosts.add(x);
    const ours = new Set(bms.map((b) => String(b.station_id)));
    const depthRequests = (from: number, to: number): number =>
      h.requests.filter((q) => {
        const u = new URL(q.url);
        if (q.at < from || q.at > to || u.pathname === "/robots.txt" || !depthHosts.has(u.hostname))
          return false;
        if (u.hostname === BC_ASWS_HOST) return false; // its own slot, :20 every hour (checked below)
        return !(u.hostname === SNOTEL_HOST && ours.has(tripletOf(q.url) ?? ""));
      }).length;
    const BC_ASWS_HOST = "www.env.gov.bc.ca";
    const bcAsws = (at: number): number =>
      h.requests.filter((q) => q.at === at && new URL(q.url).hostname === BC_ASWS_HOST).length;
    const start = Date.parse("2026-12-01T13:00:00Z");
    h.clock.now = start;
    let r = await started(h); // 13:00: the first start runs every depth source
    assert.ok(depthRequests(start, start) > 0);
    // the :07 round runs at the 13:10 tick, the :37 round at 13:40; a restart at any other 5-minute step runs none
    for (let m = 5; m <= 45; m += 5) {
      await r.stop();
      h.clock.now = start + m * MIN;
      const before = h.requests.length;
      r = await started(h);
      const made = depthRequests(start + m * MIN, start + m * MIN);
      const round = m === 10 || m === 40;
      // the BC ASWS round is hourly at :20: it runs at the 13:20 restart and at no other step
      assert.equal(bcAsws(start + m * MIN) > 0, m === 20, `BC ASWS at +${String(m)} min`);
      if (round) assert.ok(made > 0, `the slot's round runs at +${String(m)} min`);
      else
        assert.equal(
          made,
          0,
          `a restart at +${String(m)} min made ${String(made)} depth requests (${String(h.requests.length - before)} in all)`,
        );
    }
    await r.stop();
    for (const host of depthHosts) {
      const w = worstHour(hostTimes(h, host));
      assert.ok(w <= 120, `${String(w)} requests to ${host} in an hour`);
    }
  });

  it("an unreadable request file fails closed: no station fetch on any host for an hour, one warning", async () => {
    for (const bad of [
      "{not json",
      '{"v":1,"hosts":{"wcc.sc.egov.usda.gov":"x"}}',
      "[]",
      '{"v":2}',
    ]) {
      const h = harness();
      const bms = manyBookmarks(5);
      pointCurrent(h.stations, gen(h, G(1), bms));
      mkdirSync(h.env.RECORDER_STATE_DIR!, { recursive: true });
      writeFileSync(join(h.env.RECORDER_STATE_DIR!, "stations-requests.json"), bad);
      const start = Date.parse("2026-12-01T13:00:00Z");
      h.clock.now = start;
      const r = await started(h);
      const ours = new Set(bms.map((b) => String(b.station_id)));
      const mine = (): number =>
        hostTimes(h, SNOTEL_HOST, (u) => ours.has(tripletOf(u) ?? "")).length;
      for (let t = 5; t <= 55; t += 5) await tickAt(r, h, start + t * MIN);
      assert.equal(mine(), 0, `a bookmark was fetched with the file ${bad}`);
      await tickAt(r, h, start + 65 * MIN);
      assert.ok(mine() > 0, "fetching resumes after the hour");
      await r.stop();
      assert.equal(
        h.logs.filter((l) => l.includes("cannot read the request times")).length,
        1,
        h.logs.join("\n"),
      );
    }
  });

  it("a request file that cannot be written stops the station fetches until it can, with one warning an hour", async () => {
    const h = harness();
    const bms = manyBookmarks(5);
    pointCurrent(h.stations, gen(h, G(1), bms));
    const start = Date.parse("2026-12-01T13:00:00Z");
    h.clock.now = start;
    const r = await started(h);
    const file = join(h.env.RECORDER_STATE_DIR!, "stations-requests.json");
    const ours = new Set(bms.map((b) => String(b.station_id)));
    const mine = (): number =>
      hostTimes(h, SNOTEL_HOST, (u) => ours.has(tripletOf(u) ?? "")).length;
    const first = mine();
    assert.ok(first > 0 && existsSync(file));
    rmSync(file);
    mkdirSync(join(file, "blocker"), { recursive: true }); // a directory where the file goes: every write fails
    for (let t = 5; t <= 115; t += 5) await tickAt(r, h, start + t * MIN); // the bookmarks are due again at 14:00
    assert.equal(mine(), first, "no bookmark fetch while the file cannot be written");
    assert.equal(h.logs.filter((l) => l.includes("cannot save the request times")).length, 1);
    rmSync(file, { recursive: true });
    await tickAt(r, h, start + 120 * MIN);
    await tickAt(r, h, start + 125 * MIN);
    assert.ok(mine() > first, "fetching resumes once the file can be written");
    await r.stop();
  });

  it("after a depth request got a redirect, the bookmarks of that host stop while the redirects go on", async () => {
    // the same run twice: without the redirect the bookmarks go on being fetched in the hour (the control),
    // with it not one more bookmark request is made (the count itself, not the log line)
    const run = async (redirect: boolean) => {
      const h = harness();
      const bms = manyBookmarks(5);
      pointCurrent(h.stations, gen(h, G(1), bms));
      if (redirect) h.depth.set("1103:AK:SNTL", "redirect"); // the depth source 416 answers with a redirect
      const start = Date.parse("2026-12-01T13:00:00Z");
      h.clock.now = start;
      const r = await started(h);
      const ours = new Set(bms.map((b) => String(b.station_id)));
      const count = (): number =>
        hostTimes(h, SNOTEL_HOST, (u) => ours.has(tripletOf(u) ?? "")).length;
      const first = count();
      for (let t = 5; t <= 115; t += 5) await tickAt(r, h, start + t * MIN);
      const later = count() - first;
      await r.stop();
      return { later, logged: h.logs.some((l) => l.includes(`no room on ${SNOTEL_HOST}`)) };
    };
    const control = await run(false);
    assert.ok(control.later > 0, "the control run fetches bookmarks inside the hour");
    const paused = await run(true);
    assert.equal(paused.later, 0, "no bookmark fetch for the hour after the redirect");
    assert.equal(paused.logged, true, "the pause is logged");
  });

  it("a bookmark that failed every fetch for 7 days backs off to one try every 6 h", async () => {
    const h = harness();
    h.depth.set("766:UT:SNTL", null);
    pointCurrent(h.stations, gen(h, G(1), [snotelBookmark()]));
    const start = Date.parse("2026-12-01T13:00:00Z");
    h.clock.now = start;
    const r = await started(h);
    for (let t = 2 * HOUR; t <= 7 * DAY; t += 2 * HOUR) await tickAt(r, h, start + t);
    await tickAt(r, h, start + 7 * DAY + 30 * MIN);
    const n0 = dataRequests(h, "766:UT:SNTL").length;
    assert.ok(n0 >= 7 * 12 - 2, `the first 7 days were not tried on schedule (${String(n0)})`);
    for (let t = 7 * DAY + 60 * MIN; t <= 8 * DAY + 30 * MIN; t += 30 * MIN)
      await tickAt(r, h, start + t);
    await r.stop();
    const n1 = dataRequests(h, "766:UT:SNTL").length - n0;
    assert.ok(
      n1 >= 4 && n1 <= 5,
      `${String(n1)} tries in the day after 7 failing days (expected one every 6 h)`,
    );
  });
});

describe("§21.12a items 6 and 8: redirects count toward 3 requests; an oversized file refuses only itself", () => {
  it("a data URL that keeps redirecting on the same host: at most 3 requests for that bookmark per fetch", async () => {
    const h = harness();
    h.depth.set("1308:UT:SNTL", "redirect");
    pointCurrent(h.stations, gen(h, G(1), [snotelBookmark(), ATWATER()]));
    const r = await started(h);
    await r.stop();
    const n = dataRequests(h, "1308:UT:SNTL").length;
    assert.ok(n >= 1 && n <= 3, `${String(n)} requests for one fetch of 900002`);
    assert.ok(stationFile(h, 900001).depth !== null, "the other bookmark was affected");
  });

  it("a bookmark file over 4 KiB in a generation (manifest matching) refuses only that bookmark", async () => {
    const h = harness();
    const files = filesOf([snotelBookmark(), ATWATER()]);
    files["900002.json"] = files["900002.json"]!.replace("{\n", `{\n${" ".repeat(4200)}\n`);
    writeGeneration(h.stations, G(1), files);
    pointCurrent(h.stations, G(1));
    const r = await started(h);
    await r.stop();
    assert.deepEqual(listed(h), [900001]);
    assert.equal(index(h).generation, G(1));
    assert.equal(dataRequests(h, "1308:UT:SNTL").length, 0);
  });
});

describe("§21.7 station feed and labelling (O47)", () => {
  async function oneTick(bms: Obj[] = [snotelBookmark()]): Promise<H> {
    const h = harness();
    pointCurrent(h.stations, gen(h, G(1), bms));
    const r = await started(h);
    await r.stop();
    return h;
  }

  it("index.json: exact keys, display_only, the generation, one entry per station with the fixed label", async () => {
    const h = await oneTick();
    const ix = index(h);
    assert.deepEqual(Object.keys(ix).sort(), [
      "display_only",
      "generated_at",
      "generation",
      "stations",
      "v",
    ]);
    assert.equal(ix.v, 1);
    assert.equal(ix.display_only, true);
    assert.match(String(ix.generated_at), /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    const [s] = ix.stations as Obj[];
    assert.deepEqual(s, {
      bookmark_id: 900001,
      file: "900001.json",
      name: "Snowbird SNOTEL",
      resort: "Snowbird",
      region: "Rockies",
      label: LABEL_DISPLAY,
    });
  });

  it("<id>.json: exact keys, display_only true, verified false, the exact label, setup_sha256 of the bookmark", async () => {
    const h = await oneTick();
    const f = stationFile(h, 900001);
    assert.deepEqual(
      Object.keys(f).sort(),
      [
        "anchor_tz",
        "bookmark_id",
        "depth",
        "display_only",
        "distance_km",
        "elevation_m",
        "format",
        "generated_at",
        "label",
        "last_checked_at",
        "last_error_kind",
        "lat",
        "lon",
        "measures",
        "name",
        "network",
        "new_snow",
        "page_url",
        "region",
        "resort",
        "setup_sha256",
        "station_id",
        "v",
        "verified",
      ].sort(),
    );
    assert.equal(f.v, 1);
    assert.equal(f.display_only, true);
    assert.equal(f.verified, false);
    assert.equal(f.label, "unverified station, display only");
    assert.equal(f.format, "snotel@1");
    assert.equal(f.measures, "depth");
    assert.equal(f.new_snow, null);
    assert.equal(f.page_url, String(snotelBookmark().page_url));
    assert.equal(f.setup_sha256, sha256(bookmarkText(snotelBookmark())));
    assert.equal(f.last_error_kind, null);
  });

  it("depth: the reading time from the payload (never fetch time), mm rounded down once, exact keys", async () => {
    const h = await oneTick();
    const d = stationFile(h, 900001).depth as Obj;
    assert.deepEqual(Object.keys(d).sort(), [
      "at_utc",
      "fetched_at",
      "mm",
      "mm_24h_ago",
      "stamp_as_printed",
      "text",
    ]);
    assert.equal(d.at_utc, "2026-12-01T13:00:00Z"); // 06:00 at UTC-7 (Etc/GMT+7)
    assert.equal(d.fetched_at, "2026-12-01T13:20:00Z");
    assert.equal(d.mm, 1828); // 72 in = 1828.8 mm
    assert.equal(d.mm_24h_ago, null);
    assert.equal(typeof d.text, "string");
  });

  it("mm_24h_ago: the archived value nearest 24 h earlier", async () => {
    const h = harness();
    h.depth.set("766:UT:SNTL", (rowMs) => (rowMs < T0 + 12 * HOUR ? 70 : 72));
    pointCurrent(h.stations, gen(h, G(1), [snotelBookmark()]));
    const r = await started(h);
    await tickAt(r, h, T0 + DAY);
    await r.stop();
    const d = stationFile(h, 900001).depth as Obj;
    assert.equal(d.mm, 1828);
    assert.equal(d.mm_24h_ago, 1778); // 70 in
  });

  it("§21.12: a page stamp with control characters is cleaned (no Cc/Cf) and cut to 40 characters", async () => {
    const b = snotelBookmark({
      format: "snotel-junk@1",
      network: "SNOTEL JUNK",
      station_id: JUNK,
      bookmark_id: 900003,
      data_url: AWDB_DATA_URL.replace("{id}", JUNK),
    });
    const h = await oneTick([b]);
    const d = stationFile(h, 900003).depth as Obj | null;
    assert.ok(d !== null, "no reading");
    const s = String(d.stamp_as_printed);
    assert.ok(s.length <= 40, s);
    assert.doesNotMatch(s, /[\p{Cc}\p{Cf}]/u);
  });

  it("every station feed file is ≤ 64 KiB and carries one of the two fixed labels", async () => {
    const h = await oneTick(manyBookmarks(12));
    for (const f of readdirSync(join(h.feed, "stations"))) {
      const p = join(h.feed, "stations", f);
      assert.ok(statSync(p).size <= 64 * 1024, f);
      if (f === "index.json") continue;
      const j = readJson(p);
      assert.equal(j.display_only, true, f);
      assert.ok(
        ["unverified station, display only", "settlement station, display copy"].includes(
          String(j.label),
        ),
        f,
      );
    }
  });

  it("no reading yet: depth null with the error kind, still labelled", async () => {
    const h = harness();
    h.depth.set("766:UT:SNTL", null);
    pointCurrent(h.stations, gen(h, G(1), [snotelBookmark()]));
    const r = await started(h);
    await r.stop();
    const f = stationFile(h, 900001);
    assert.equal(f.depth, null);
    assert.equal(f.last_error_kind, "http");
    assert.equal(f.label, LABEL_DISPLAY);
  });
});

describe("§21.12a item 12: {block3h} formats fetch the current and the previous block each round", () => {
  const JMA = join(FIXTURES, "depth/jma-12471");
  const AT = Date.parse("2026-12-01T13:40:30Z"); // 22:40:30 JST: blocks 20261201_21 and 20261201_18
  const real = (block: string) => readFileSync(join(JMA, `20261201T134030Z_${block}.body`), "utf8");

  it("one round = both block files; the reading comes from them (payload time, within block 21)", async () => {
    const h = harness();
    h.jma.set("20261201_21", real("20261201_21"));
    h.jma.set("20261201_18", real("20261201_18"));
    pointCurrent(h.stations, gen(h, G(1), [jmaBookmark()]));
    h.clock.now = AT;
    const r = await started(h);
    await r.stop();
    const urls = h.requests
      .map((x) => x.url)
      // the recorder's own depth sources on this host (e.g. 480 Koganeyu 14191) fetch their blocks too
      .filter(
        (u) =>
          new URL(u).hostname === JMA_HOST && !u.endsWith("/robots.txt") && u.includes("/12471/"),
      );
    assert.deepEqual([...new Set(urls)].sort(), [
      "https://www.jma.go.jp/bosai/amedas/data/point/12471/20261201_18.json",
      "https://www.jma.go.jp/bosai/amedas/data/point/12471/20261201_21.json",
    ]);
    const d = stationFile(h, 900301).depth as Obj | null;
    assert.ok(d !== null, "no reading from a complete round");
    const at = Date.parse(String(d.at_utc));
    assert.ok(at >= Date.parse("2026-12-01T12:00:00Z") && at <= AT, String(d.at_utc));
  });

  it("a round where one block fails does not count (no reading from the other file alone)", async () => {
    const h = harness();
    h.jma.set("20261201_21", real("20261201_21"));
    h.jma.set("20261201_18", null);
    pointCurrent(h.stations, gen(h, G(1), [jmaBookmark()]));
    h.clock.now = AT;
    const r = await started(h);
    await r.stop();
    const f = stationFile(h, 900301);
    assert.equal(f.depth, null);
    assert.equal(f.last_error_kind, "http");
  });
});

describe("D59: hidden after 14 days without a reading", () => {
  it("13 days after the last reading it is listed; 15 days after, it is not (the bookmark stays loaded)", async () => {
    const h = harness();
    pointCurrent(h.stations, gen(h, G(1), [snotelBookmark(), ATWATER()]));
    const r = await started(h);
    try {
      assert.deepEqual(listed(h), [900001, 900002]);
      h.depth.set("766:UT:SNTL", null);
      await tickAt(r, h, T0 + 13 * DAY);
      assert.deepEqual(listed(h), [900001, 900002]);
      await tickAt(r, h, T0 + 15 * DAY);
      assert.deepEqual(listed(h), [900002]);
      h.depth.delete("766:UT:SNTL");
      await tickAt(r, h, T0 + 15 * DAY + 7 * HOUR);
      assert.deepEqual(listed(h), [900001, 900002], "a station that reads again is shown again");
    } finally {
      await r.stop();
    }
  });
});

/** runMain's exit code, or "still running" after 5 s (a recorder that started instead of refusing). */
async function exitCode(h: H): Promise<number | "still running"> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<"still running">((res) => {
    timer = setTimeout(() => {
      res("still running");
    }, 5000);
  });
  try {
    return await Promise.race([runMain(h.env, h.deps), late]);
  } finally {
    clearTimeout(timer);
  }
}

describe("start-up refusals (formats load once, a bad format refuses start, exit 2)", () => {
  it("a bad format file in RECORDER_FORMATS_DIR → exit 2 with a refused: line", async () => {
    const h = harness();
    writeFileSync(join(h.formats, "snotel.yaml"), formatYaml(snotelFormat({ units: "furlongs" })));
    assert.equal(await exitCode(h), 2);
    assert.ok(
      h.logs.some((l) => l.startsWith("refused:")),
      h.logs.join("\n"),
    );
  });
  it("RECORDER_FORMATS_DIR not absolute → exit 2", async () => {
    const h = harness();
    h.env.RECORDER_FORMATS_DIR = "oracle/station-formats";
    assert.equal(await exitCode(h), 2);
  });
  it("a missing stations folder does not refuse start (the manual sources still run)", async () => {
    const h = harness();
    h.env.RECORDER_STATIONS_DIR = join(h.stations, "absent");
    const r = await started(h);
    await r.stop();
    assert.ok(existsSync(join(h.feed, "101.json")));
  });
});

// ---------------------------------------------------------------- correctness review regressions

describe("review H1: SNOTEL rows below zero and after the capture time", () => {
  it("a negative newest row (-0.5 in) never gives a negative depth (it counts as 0)", async () => {
    const h = harness();
    const newest = Math.floor(T0 / HOUR) * HOUR;
    h.depth.set("766:UT:SNTL", (rowMs) => (rowMs === newest ? -0.5 : 1));
    pointCurrent(h.stations, gen(h, G(1), [snotelBookmark()]));
    const r = await started(h);
    await r.stop();
    const d = stationFile(h, 900001).depth as Obj | null;
    assert.ok(d !== null, "no reading");
    assert.ok((d.mm as number) >= 0, `negative depth ${String(d.mm)}`);
    assert.equal(d.mm, 0);
  });
  it("one CSV with a -0.5 in newest row AND a 99 in row after the capture: depth 0 at the newest real row", async () => {
    const h = harness();
    const newest = Math.floor(T0 / HOUR) * HOUR;
    h.depth.set("766:UT:SNTL", (rowMs) => (rowMs === newest ? -0.5 : 1));
    h.csvExtra = [{ date: localStamp(newest + 2 * HOUR, -7), inches: 99 }];
    pointCurrent(h.stations, gen(h, G(1), [snotelBookmark()]));
    const r = await started(h);
    await r.stop();
    const d = stationFile(h, 900001).depth as Obj | null;
    assert.ok(d !== null, "no reading");
    assert.equal(d.mm, 0, `depth ${String(d.mm)}`);
    assert.equal(d.at_utc, isoZ(newest));
  });
  it("every row -0.5 in for a day: neither depth.mm nor mm_24h_ago is ever negative", async () => {
    const h = harness();
    h.depth.set("766:UT:SNTL", -0.5);
    pointCurrent(h.stations, gen(h, G(1), [snotelBookmark()]));
    const r = await started(h);
    for (let t = HOUR; t <= DAY; t += HOUR) {
      await tickAt(r, h, T0 + t);
      const d = stationFile(h, 900001).depth as Obj | null;
      assert.ok(d !== null, `no reading at +${String(t / HOUR)} h`);
      assert.ok((d.mm as number) >= 0, `negative depth ${String(d.mm)} at +${String(t / HOUR)} h`);
      assert.ok(
        d.mm_24h_ago === null || (d.mm_24h_ago as number) >= 0,
        `negative mm_24h_ago ${String(d.mm_24h_ago)}`,
      );
    }
    await r.stop();
  });
  it("a row stamped after the capture time is ignored", async () => {
    const h = harness();
    h.csvExtra = [{ date: localStamp(Math.floor(T0 / HOUR) * HOUR + 2 * HOUR, -7), inches: 99 }];
    pointCurrent(h.stations, gen(h, G(1), [snotelBookmark()]));
    const r = await started(h);
    await r.stop();
    const d = stationFile(h, 900001).depth as Obj;
    assert.equal(d.mm, 1828); // the 72 in at 13:00Z, not the 99 in at 15:00Z
    assert.equal(d.at_utc, "2026-12-01T13:00:00Z");
  });
});

describe("review H2 and M1: D59 uses the reading's own time and survives a restart", () => {
  it("a page that keeps serving the same reading for 15 days is hidden although every fetch succeeds", async () => {
    const h = harness();
    pointCurrent(h.stations, gen(h, G(1), [snotelBookmark(), ATWATER()]));
    const r = await started(h);
    try {
      h.frozenNewest = Math.floor(T0 / HOUR) * HOUR;
      await tickAt(r, h, T0 + 13 * DAY);
      assert.ok(listed(h).includes(900001), "hidden before 14 days");
      const before = dataRequests(h, "766:UT:SNTL").length;
      await tickAt(r, h, T0 + 15 * DAY);
      assert.ok(dataRequests(h, "766:UT:SNTL").length > before, "the station was not fetched");
      assert.ok(
        !listed(h).includes(900001),
        "a station whose newest reading is 15 days old is still listed",
      );
    } finally {
      await r.stop();
    }
  });

  it("a station silent for 15 days stays hidden after a recorder restart", async () => {
    const h = harness();
    pointCurrent(h.stations, gen(h, G(1), [snotelBookmark(), ATWATER()]));
    const r1 = await started(h);
    await r1.stop();
    assert.deepEqual(listed(h), [900001, 900002]);
    h.depth.set("766:UT:SNTL", null);
    h.clock.now = T0 + 15 * DAY;
    const r2 = await started(h); // same state and feed folders, a new process
    await r2.stop();
    assert.deepEqual(listed(h), [900002]);
  });
});

describe("§21.3 / §21.7: station feed permissions match the top-level feed (live bug: 0600)", () => {
  it("stations/ is 0755 and stations/*.json (index included) are 0644, like the top-level feed", async () => {
    const h = harness();
    pointCurrent(h.stations, gen(h, G(1), [snotelBookmark(), ATWATER()]));
    const r = await started(h);
    await tickAt(r, h, T0 + HOUR);
    await r.stop();
    const m = (p: string) => statSync(p).mode & 0o777;
    const dir = join(h.feed, "stations");
    assert.equal(m(dir), 0o755, "stations/");
    assert.equal(m(dir), m(h.feed), "stations/ differs from the feed folder");
    const files = readdirSync(dir).sort();
    assert.deepEqual(files, ["900001.json", "900002.json", "index.json"]);
    for (const f of files) {
      assert.equal(m(join(dir, f)), 0o644, `stations/${f}`);
      assert.equal(
        m(join(dir, f)),
        m(join(h.feed, "101.json")),
        `stations/${f} differs from 101.json`,
      );
    }
    assert.equal(m(join(h.feed, "index.json")), 0o644, "the top-level index.json");
  });
});

describe("§20.20 bookmarks on dataset.api.hub.geosphere.at stop at 60 requests an hour; another host keeps 120", () => {
  it(
    "70 TAWES + 130 SNOTEL bookmarks over 65 minutes: GeoSphere <= 60 (and used), SNOTEL > 60 and <= 120, GeoSphere requests >= 1 s apart",
    { timeout: 600_000 },
    async () => {
      const GH = "dataset.api.hub.geosphere.at";
      const h = harness();
      writeFileSync(
        join(h.formats, "geosphere-tawes.yaml"),
        readFileSync(join(ORACLE_ROOT, "station-formats", "geosphere-tawes.yaml"), "utf8"),
      );
      const proto = readJson(join(FIXTURES, "formats", "geosphere-tawes", "bookmark.json")) as Obj;
      const tw: Obj[] = [];
      for (let i = 0; i < 70; i++) {
        const sid = String(11001 + i);
        tw.push(JSON.parse(JSON.stringify(proto).split("8989044").join(sid)) as Obj);
        tw[i]!.bookmark_id = 910001 + i;
        // three bookmarks per resort; a common longitude shift keeps every distance exactly as in the fixture
        const r = Math.floor(i / 3);
        tw[i]!.resort = `Alpenresort ${String(r)}`;
        tw[i]!.lon = (proto.lon as number) + 0.2 * r;
        tw[i]!.resort_lon = (proto.resort_lon as number) + 0.2 * r;
      }
      pointCurrent(h.stations, gen(h, G(1), [...manyBookmarks(130), ...tw]));
      const base = h.deps.fetchFn!;
      const gh: { at: number; real: number; robots: boolean }[] = [];
      h.deps.fetchFn = (url, init) => {
        const u = new URL(url);
        if (u.hostname !== GH) return base(url, init);
        const robots = u.pathname === "/robots.txt";
        gh.push({ at: h.clock.now, real: performance.now(), robots });
        return Promise.resolve(
          robots
            ? new Response(ROBOTS_ALLOW, { status: 200 })
            : new Response(tawesBodyFor(url, Date.UTC(2026, 11, 4, 11)), {
                status: 200,
                headers: { "content-type": "text/csv" },
              }),
        );
      };
      const t0 = Date.parse("2026-12-04T10:00:00Z");
      h.clock.now = t0;
      const r = await started(h);
      for (let m = 5; m <= 65; m += 5) await tickAt(r, h, t0 + m * MIN);
      await r.stop();
      const rolling = (times: number[]): number => {
        const s = [...times].sort((a, b) => a - b);
        return Math.max(0, ...s.map((x) => s.filter((y) => y >= x && y < x + HOUR).length));
      };
      const ghData = gh.filter((q) => !q.robots).map((q) => q.at);
      assert.ok(rolling(ghData) <= 60, `GeoSphere ${String(rolling(ghData))} in an hour`);
      assert.ok(
        rolling(ghData) >= 50,
        `GeoSphere only ${String(rolling(ghData))}: the bookmarks were not fetched`,
      );
      const sn = dataRequests(h).map((q) => q.at);
      assert.ok(rolling(sn) > 60 && rolling(sn) <= 120, `SNOTEL ${String(rolling(sn))} in an hour`);
      for (let i = 1; i < gh.length; i++)
        assert.ok(
          gh[i]!.real - gh[i - 1]!.real >= 950,
          `GeoSphere requests ${String(i - 1)}/${String(i)} only ${String(gh[i]!.real - gh[i - 1]!.real)} ms apart`,
        );
    },
  );
});
