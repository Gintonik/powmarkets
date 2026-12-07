// docs/webapp.md §3.7 (W17), "Snow so far": per-source feed files `<WEB_FEED_DIR>/<source_id>.json`
// written by the oracle; untrusted display data (schema v1, ≤ 256 KiB, previous good copy kept on a bad
// file, re-read at most every 30 s and only when the mtime changed); the five statuses; `is_live`;
// PowScout only as a separate value; file reads only (no sockets).
//
// INVENTED names (the contract still describes the old single-file reader; to align), in
// services/web/src/readings.ts:
//   parseFeedFile(json: unknown, sourceId: number): FeedFile | null          // null = schema failure
//   createReadingsReader(feedDir: string, opts?: { now?: () => number; logger?: Logger }):
//     { refresh(): void; current(sourceId: number): FeedFile | null }
//   snowSoFar(m: { phase: Phase; source_id: number; address: string; market_id: string;
//                  window_days: { date: string }[] | null }, sourceName: string,
//             feed: FeedFile | null, nowS: number): SnowSoFar               // SnowSoFar as the contract
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createReadingsReader, parseFeedFile, snowSoFar } from "../../src/readings.ts";
import { createLogger } from "../../../common/src/log.ts";
import { SERVICES_ROOT } from "../../../common/test/helpers/env.ts";
import { captureLog } from "../../../common/test/helpers/misc.ts";
import { makeTmpDir } from "../../../common/test/helpers/tmp.ts";
import { pdas } from "../../../common/test/helpers/program.ts";
import { TestClock } from "../helpers/web.ts";

const M12 = pdas.market(12n)[0].toBase58();
const NOW = Date.UTC(2026, 11, 3, 14) / 1000; // 2026-12-03T14:00Z
const iso = (s: number) => new Date(s * 1000).toISOString();
const unix = (s: string) => Date.parse(s) / 1000;
const WINDOW_DAYS = [{ date: "2026-12-02" }, { date: "2026-12-03" }, { date: "2026-12-04" }];

type Feed = Record<string, unknown> & { latest: Record<string, unknown> | null };
function feed(mut: (f: Feed) => void = () => undefined): Feed {
  const raw = readFileSync(new URL("../fixtures/feed-7.json", import.meta.url), "utf8").replace(
    "MARKET_12_PUBKEY",
    M12,
  );
  const f = JSON.parse(raw) as Feed;
  mut(f);
  return f;
}
const market = (phase = "open", over: Record<string, unknown> = {}) => ({
  phase,
  source_id: 7,
  address: M12,
  market_id: "12",
  window_days: WINDOW_DAYS,
  ...over,
});
function view(f: Feed | null, phase = "open", nowS = NOW) {
  const parsed = f === null ? null : parseFeedFile(f, 7);
  if (f !== null) assert.notEqual(parsed, null, "fixture must pass the schema");
  return snowSoFar(market(phase) as never, "Alta official snow report 7", parsed, nowS);
}

describe("parseFeedFile (schema v1)", () => {
  it("the fixture is accepted; unknown keys are ignored", () => {
    assert.notEqual(parseFeedFile(feed(), 7), null);
    assert.notEqual(
      parseFeedFile(
        feed((f) => (f.extra = { x: 1 })),
        7,
      ),
      null,
    );
  });
  it("latest and powscout may be null", () => {
    assert.notEqual(
      parseFeedFile(
        feed((f) => {
          f.latest = null;
          f.powscout = null;
        }),
        7,
      ),
      null,
    );
  });
  const bad: [string, (f: Feed) => void][] = [
    ["source_id ≠ the file's id", (f) => (f.source_id = 8)],
    ["v ≠ 1", (f) => (f.v = 2)],
    ["display_only false", (f) => (f.display_only = false)],
    ["generated_at not ISO", (f) => (f.generated_at = "yesterday")],
    ["latest.mm > 2000", (f) => (f.latest!.mm = 2001)],
    ["latest.mm negative", (f) => (f.latest!.mm = -1)],
    ["latest.mm not an integer", (f) => (f.latest!.mm = 1.5)],
    ["latest.mm a string", (f) => (f.latest!.mm = "120")],
    ["latest.day malformed", (f) => (f.latest!.day = "12/03/2026")],
    ["value_text over 40 chars", (f) => (f.latest!.value_text = "x".repeat(41))],
    ["stamp_as_printed over 40 chars", (f) => (f.latest!.stamp_as_printed = "x".repeat(41))],
    ["checkers_agreeing 4", (f) => (f.latest!.checkers_agreeing = 4)],
    ["checkers_agreeing 0", (f) => (f.latest!.checkers_agreeing = 0)],
    ["parse_ok false", (f) => (f.latest!.parse_ok = false)],
    ["unknown last_error_kind", (f) => (f.last_error_kind = "nope")],
    ["typical_update_local not HH:MM", (f) => (f.typical_update_local = "6:30")],
    [
      "powscout.value_mm a string",
      (f) => (f.powscout = { value_mm: "150", value_text: "15", at: iso(NOW) }),
    ],
  ];
  for (const [name, mut] of bad)
    it(`${name} → null`, () => {
      assert.equal(parseFeedFile(feed(mut), 7), null);
    });
  for (const v of [null, "x", 5, [], {}])
    it(`${JSON.stringify(v)} → null`, () => {
      assert.equal(parseFeedFile(v, 7), null);
    });
  it("never throws; no prototype pollution", () => {
    const evil = JSON.parse('{"__proto__":{"polluted":1},"v":1,"source_id":7}') as unknown;
    assert.doesNotThrow(() => parseFeedFile(evil, 7));
    assert.equal(({} as Record<string, unknown>).polluted, undefined);
  });
});

describe("snowSoFar", () => {
  it("reported: total of locked days, latest line, rules source name, PowScout separate", () => {
    const v = view(feed());
    assert.equal(v.status, "reported");
    assert.equal(v.window_total_mm, 80);
    assert.equal(v.days_in_window, 3);
    assert.ok(v.days_reported >= 1);
    assert.deepEqual(v.latest, {
      value_mm: 120,
      day: "2026-12-03",
      page_updated_at: unix("2026-12-03T13:02:00Z"),
      fetched_at: unix("2026-12-03T13:50:00Z"),
      // §13 ruling 2: verbatim feed strings and whether the latest day's pin is still open
      value_text: '4.7"',
      stamp_as_printed: "Updated 6:02 AM MST",
      not_locked: true,
    });
    assert.equal(v.source_name, "Alta official snow report 7");
    assert.equal(v.usual_update_local, "06:30");
    assert.equal(v.base_depth_mm, null);
    assert.deepEqual(v.powscout, { value_mm: 150, stamp: unix("2026-12-03T12:00:00Z") });
    assert.equal(v.feed_generated_at, unix("2026-12-03T13:55:00Z"));
  });
  it("PowScout never changes the reported total", () => {
    const v = view(feed((f) => (f.powscout = { value_mm: 1999, value_text: "big", at: iso(NOW) })));
    assert.equal(v.window_total_mm, 80);
  });
  it("is_live: reported + open + latest window day ≥ 100 mm updated within 24 h", () => {
    assert.equal(view(feed()).is_live, true);
    assert.equal(view(feed(), "paused").is_live, false);
    assert.equal(view(feed((f) => (f.latest!.mm = 99))).is_live, false);
    const old = feed((f) => (f.latest!.stamp_utc = iso(NOW - 86_400 - 1)));
    assert.equal(view(old).is_live, false);
  });
  it("waiting_first_report: no window day yet", () => {
    const v = view(
      feed((f) => {
        f.pins_by_market = {};
        f.latest!.day = "2026-12-01";
      }),
    );
    assert.equal(v.status, "waiting_first_report");
    assert.equal(v.usual_update_local, "06:30");
    assert.equal(v.is_live, false);
  });
  it("latest.day inside the window alone is enough for reported", () => {
    assert.equal(view(feed((f) => (f.pins_by_market = {}))).status, "reported");
  });
  it("a pins entry whose market_id does not match the market is ignored", () => {
    const v = view(
      feed((f) => {
        (f.pins_by_market as Record<string, Record<string, unknown>>)[M12]!.market_id = "13";
        f.latest!.day = "2026-12-01";
      }),
    );
    assert.equal(v.status, "waiting_first_report");
  });
  it("pins of another market's pubkey are ignored", () => {
    const v = view(
      feed((f) => {
        const p = f.pins_by_market as Record<string, unknown>;
        f.pins_by_market = { [pdas.market(13n)[0].toBase58()]: p[M12] };
        f.latest!.day = "2026-12-01";
      }),
    );
    assert.equal(v.status, "waiting_first_report");
  });
  it("feed_stale: generated_at older than 3 h (exactly 3 h is not stale)", () => {
    const at = (age: number) => feed((f) => (f.generated_at = iso(NOW - age)));
    assert.equal(view(at(10_800)).status, "reported");
    assert.equal(view(at(10_801)).status, "feed_stale");
  });
  it("feed_stale: latest null with a last_error_kind", () => {
    const v = view(
      feed((f) => {
        f.latest = null;
        f.last_error_kind = "http";
        f.pins_by_market = {};
      }),
    );
    assert.equal(v.status, "feed_stale");
  });
  it("feed_unavailable: no file", () => {
    const v = view(null);
    assert.equal(v.status, "feed_unavailable");
    assert.equal(v.source_name, "Alta official snow report 7");
    assert.equal(v.is_live, false);
  });
  for (const phase of ["result_in", "challenged", "settled_yes", "settled_no"]) {
    it(`phase ${phase} → settled (feed numbers hidden)`, () => {
      const v = view(feed(), phase);
      assert.equal(v.status, "settled");
      assert.equal(v.is_live, false);
    });
  }
  it("never a status outside the five", () => {
    const five = ["reported", "waiting_first_report", "feed_stale", "feed_unavailable", "settled"];
    for (const phase of [
      "opening",
      "open",
      "paused",
      "waiting",
      "result_in",
      "challenged",
      "settled_yes",
      "settled_no",
      "called_off",
    ])
      for (const f of [feed(), null, feed((x) => (x.latest = null))])
        assert.ok(five.includes(view(f, phase).status), phase);
  });
});

describe("createReadingsReader", () => {
  function setup() {
    const dir = makeTmpDir("web-feed");
    const clock = new TestClock(NOW * 1000);
    const log = captureLog();
    const r = createReadingsReader(dir, {
      now: clock.now,
      logger: createLogger({ write: log.write }),
    });
    let mtime = NOW - 1000;
    const write = (name: string, body: string) => {
      const p = join(dir, name);
      writeFileSync(p, body);
      mtime += 10;
      utimesSync(p, mtime, mtime);
    };
    const mm = () => {
      const f = r.current(7);
      return f === null
        ? null
        : (snowSoFar(market() as never, "x", f, NOW).latest?.value_mm ?? null);
    };
    return { dir, clock, log, r, write, mm };
  }

  it("reads <source_id>.json; unknown ids are null", () => {
    const s = setup();
    s.write("7.json", JSON.stringify(feed()));
    s.r.refresh();
    assert.equal(s.mm(), 120);
    assert.equal(s.r.current(8), null);
  });
  it("a malformed new file keeps the previous good copy and logs a warn", () => {
    const s = setup();
    s.write("7.json", JSON.stringify(feed()));
    s.r.refresh();
    s.clock.advanceSeconds(30);
    s.write("7.json", "{ not json");
    s.r.refresh();
    assert.equal(s.mm(), 120);
    s.clock.advanceSeconds(30);
    s.write("7.json", JSON.stringify(feed((f) => (f.latest!.mm = 5000))));
    s.r.refresh();
    assert.equal(s.mm(), 120);
    assert.ok(s.log.records().some((l) => l.level === "warn"));
  });
  it("a file over 256 KiB is ignored (previous good copy kept)", () => {
    const s = setup();
    s.write("7.json", JSON.stringify(feed()));
    s.r.refresh();
    s.clock.advanceSeconds(30);
    const big = JSON.stringify(feed((f) => (f.latest!.mm = 130)));
    s.write("7.json", big + " ".repeat(256 * 1024 + 1 - big.length));
    s.r.refresh();
    assert.equal(s.mm(), 120);
  });
  it("a valid update is picked up only after 30 s and only when the mtime changed", () => {
    const s = setup();
    s.write("7.json", JSON.stringify(feed()));
    s.r.refresh();
    s.write("7.json", JSON.stringify(feed((f) => (f.latest!.mm = 130))));
    s.clock.advanceSeconds(29);
    s.r.refresh();
    assert.equal(s.mm(), 120);
    s.clock.advanceSeconds(1);
    s.r.refresh();
    assert.equal(s.mm(), 130);
  });
  it("a file whose source_id differs from its name is refused", () => {
    const s = setup();
    s.write("8.json", JSON.stringify(feed()));
    s.r.refresh();
    assert.equal(s.r.current(8), null);
  });
  it("missing directory or file → null, never throws", () => {
    const r = createReadingsReader(join(makeTmpDir("web-feed"), "nope"), { now: () => NOW * 1000 });
    assert.doesNotThrow(() => {
      r.refresh();
    });
    assert.equal(r.current(7), null);
  });
});

describe("readings.ts does file reads only", () => {
  it("no network or socket import", () => {
    const text = readFileSync(resolve(SERVICES_ROOT, "web/src/readings.ts"), "utf8");
    for (const bad of [
      /node:net\b/,
      /node:http/,
      /node:https/,
      /node:dgram/,
      /\bfetch\(/,
      /from ["']net["']/,
    ])
      assert.ok(!bad.test(text), String(bad));
  });
});
