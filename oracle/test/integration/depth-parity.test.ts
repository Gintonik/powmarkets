// docs/oracle.md §20.14.8 PARITY contract: the checker path and the hand path give the same anchors and the same
// window value from the same recorded rounds.
//  1. For every boundary b: the checker's anchor_pins(b).mm equals the lower median `depth-anchors --at b` prints,
//     from the same snapshot stamp; both have no value in the same cases.
//  2. Feeding those values to settle-manual's v4 planning (planSettlement → planDepth) on a manual twin entry gives the
//     same outcome, value_mm, observed_until and day lines (date, mm, start, end) as the checker's `observe` (the hash
//     differs only by source_id / rules_hash; with those replaced it is equal).
//  3. Documented exceptions (asserted as such): planDepth refuses a YES whose prefix has a missing day where observe
//     may skip it after the deadline (R6); planDepth refuses a > 1000 mm day where observe treats it as missing.
// Inputs: REAL recorder rounds of markets 1 (410, Alyeska SNOTEL 1103) and 2 (411, Kurodake JMA 12471): the full
// archive at ~/parity-archive when present (read-only; POW_PARITY_ARCHIVE overrides), else the committed subset in
// test/fixtures/depth/parity; the real SWOB CWIS files (test/fixtures/depth/swob-cwis); synthetic sets for the §20.8
// median cases, DST, a SWOB current-hour 404, a JMA boundary needing 3 blocks, a revision and a round with one bad
// file. Rounds are exported as evidence files `<captureStamp>_<file name>` (the §20.14.2 names; clean rounds only).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parserFor, type RawResponse } from "../../src/adapter.ts";
import { runDepthAnchors } from "../../src/admin/depth-anchors.ts";
import { planSettlement, type SettlePlan } from "../../src/admin/settle-manual.ts";
import { parseSettleArgs } from "../../src/admin/shared.ts";
import { captureStampOf } from "../../src/depth-snapshots.ts";
import { rulesInputFor } from "../../src/rules-input.ts";
import { buildRulesText, rulesHash } from "../../src/rules.ts";
import { depthBoundaries } from "../../src/schedule.ts";
import { observe, type Observation } from "../../src/settle.ts";
import type { SourceEntry } from "../../src/sources.ts";
import { loadConfig } from "../../../services/common/src/config.ts";
import { pdas } from "../../../services/common/test/helpers/program.ts";
import {
  IDL_PATH,
  chainConfig,
  makeMarket,
  makeRoles,
  runTool,
  writeAdminConfig,
} from "../helpers/admin.ts";
import {
  AUTO_JMA,
  AUTO_SNOTEL,
  AUTO_SWOB,
  DAY,
  HOUR,
  MANUAL_SWOB,
  REAL_JMA,
  REAL_SNOTEL,
  autoDoc,
  autoTwin,
  burst,
  freshChecker,
  loadAuto,
  lookup,
  respond,
  roundUrls,
  sec,
  sha,
  steps,
  utc,
  v4Spec,
  type Checker,
  type Truth,
} from "../helpers/depth-auto.ts";
import { FIXTURES } from "../helpers/paths.ts";
import { SWOB_DIR, realName, swobUrl } from "../helpers/swob.ts";
import { makeTmpDir } from "../helpers/tmp.ts";

// ------------------------------------------------------------------------------------------------ sources

// The usual auto doc plus a 07:00-boundary JMA pair (a 07:00 anchor's window 05:00–09:00 JST spans 3 blocks) and a
// SWOB pair ending 03:00 America/Toronto (08:00Z) so the real CWIS files (hours 03–10Z of 2026-12-02) hold a boundary.
const JMA7_MANUAL = 611;
const JMA7_AUTO = 612;
const SWOB3_MANUAL = 646;
const SWOB3_AUTO = 647;
// §20.17 v4.1: the 411 pair with the 10 mm floor
const JMA10_MANUAL = 711;
const JMA10_AUTO = 712;
const LOADED = (() => {
  const doc = autoDoc();
  const s411 = doc.sources.find((e) => e["id"] === REAL_JMA)!;
  const j7 = structuredClone(s411);
  Object.assign(j7, { id: JMA7_MANUAL, key: "jma-sounkyo-depth-0700" });
  (j7["day"] as Record<string, unknown>)["ends_at"] = "07:00";
  const s46 = doc.sources.find((e) => e["id"] === MANUAL_SWOB)!;
  const w3 = structuredClone(s46);
  Object.assign(w3, { id: SWOB3_MANUAL, key: "swob-example-cwis-0300" });
  (w3["day"] as Record<string, unknown>)["ends_at"] = "03:00";
  const swobAuto = doc.sources.find((e) => e["id"] === AUTO_SWOB)!;
  const j10 = structuredClone(s411);
  Object.assign(j10, { id: JMA10_MANUAL, key: "jma-sounkyo-depth-floor10", depth_floor_mm: 10 });
  doc.sources.push(
    j10,
    autoTwin(j10, JMA10_AUTO),
    j7,
    autoTwin(j7, JMA7_AUTO),
    w3,
    autoTwin(w3, SWOB3_AUTO, { endpoint: swobAuto["endpoint"] }),
  );
  return loadAuto(doc);
})();
const SRC = (id: number): SourceEntry => {
  const e = LOADED.sources.get(id);
  if (e === undefined) throw new Error(`no source ${id}`);
  return e;
};

// ------------------------------------------------------------------------------------------------ rounds

interface Rec {
  url: string;
  status: number;
  headers: Record<string, string>;
  body: Uint8Array;
  fetched_at_ms: number;
}
interface Round {
  slot_ms: number;
  rows: Rec[];
}
const toRaw = (r: Rec): RawResponse => ({
  url: r.url,
  final_url: r.url,
  status: r.status,
  headers: r.headers,
  body: r.body,
  body_sha256: sha(r.body),
  fetched_at_ms: r.fetched_at_ms,
});

/** The recorded rounds of one source: the full archive when present, else the committed subset. */
function recorded(sourceId: number): { rounds: Round[]; from: string } {
  const dir = process.env["POW_PARITY_ARCHIVE"] ?? join(homedir(), "parity-archive");
  type Row = {
    id: number;
    url: string;
    status: number;
    headers: Record<string, string> | string;
    body_sha256: string;
    fetched_at_ms: number;
    slot_ms: number | null;
  };
  let rows: Row[];
  let body: (s: string) => Uint8Array;
  let from: string;
  if (existsSync(join(dir, "archive.sqlite"))) {
    const db = new DatabaseSync(join(dir, "archive.sqlite"), { readOnly: true });
    try {
      rows = db
        .prepare(
          "SELECT id, url, status, headers, body_sha256, fetched_at_ms, slot_ms FROM fetches WHERE source_id = ? ORDER BY id",
        )
        .all(sourceId) as Row[];
      const gaps = db
        .prepare("SELECT COUNT(*) AS n FROM gaps WHERE source_id = ?")
        .get(sourceId) as { n: number };
      from = `${dir} (${rows.length} rows, ${gaps.n} gaps)`;
    } finally {
      db.close();
    }
    body = (s) => new Uint8Array(readFileSync(join(dir, "archive", s.slice(0, 2), `${s}.bin`)));
  } else {
    const fx = join(FIXTURES, "depth", "parity");
    const j = JSON.parse(readFileSync(join(fx, "rounds.json"), "utf8")) as {
      rows: (Row & { source_id: number })[];
    };
    rows = j.rows.filter((r) => r.source_id === sourceId);
    body = (s) => new Uint8Array(readFileSync(join(fx, "bodies", `${s}.bin`)));
    from = `committed subset (${rows.length} rows)`;
  }
  const by = new Map<string, Round>();
  for (const r of rows) {
    const k = r.slot_ms === null ? `id${r.id}` : String(r.slot_ms);
    const round = by.get(k) ?? { slot_ms: r.slot_ms ?? r.fetched_at_ms, rows: [] };
    const b = body(r.body_sha256);
    assert.equal(sha(b), r.body_sha256, `archived body ${r.body_sha256} does not hash to its name`);
    round.rows.push({
      url: r.url,
      status: r.status,
      headers:
        typeof r.headers === "string"
          ? (JSON.parse(r.headers) as Record<string, string>)
          : r.headers,
      body: b,
      fetched_at_ms: r.fetched_at_ms,
    });
    by.set(k, round);
  }
  return { rounds: [...by.values()].sort((a, b) => a.slot_ms - b.slot_ms), from };
}

/** Rounds from the fake web of helpers/depth-auto.ts (the checker's own request list for each slot). */
function synthetic(
  src: SourceEntry,
  slots: [slot: number, truth: Truth][],
  over?: (url: string, r: Rec) => Rec,
): Round[] {
  return slots.map(([slot, truth]) => ({
    slot_ms: slot,
    rows: roundUrls(src, slot).map((u, i) => {
      const raw = respond(src, truth, u, slot + 5_000 + i * 1000);
      const rec: Rec = {
        url: u,
        status: raw.status,
        headers: raw.headers,
        body: raw.body,
        fetched_at_ms: raw.fetched_at_ms,
      };
      return over === undefined ? rec : over(u, rec);
    }),
  }));
}

/** §20.14.2 file name of a body inside its snapshot. */
function fileName(src: SourceEntry, url: string): string {
  const net = src.station?.network;
  if (net === "nrcs-snotel") return "snotel.csv";
  if (net === "jma-amedas") return `${/(\d{8}_\d{2})\.json$/.exec(url)![1]!}.json`;
  const m = /\/(\d{4})-(\d{2})-(\d{2})-(\d{2})00-[A-Z]{4}-AUTO-swob\.xml$/.exec(url)!;
  return `${m[1]!}${m[2]!}${m[3]!}_${m[4]!}.xml`;
}

// ------------------------------------------------------------------------------------------------ the two paths

interface Run {
  checker: Checker;
  evidence: string[];
  ok: number;
  failed: number;
  firstRow: number;
  lastCapture: number;
}
function checkerAndEvidence(auto: SourceEntry, rounds: Round[], label: string): Run {
  const safe = label.replace(/[^A-Za-z0-9-]/g, "_");
  const c = freshChecker(`parity-${safe}`);
  const evDir = join(makeTmpDir(`parity-ev-${safe}`), "evidence");
  mkdirSync(evDir, { recursive: true });
  const parser = parserFor(auto)!;
  const evidence: string[] = [];
  let ok = 0;
  let failed = 0;
  let firstRow = Number.POSITIVE_INFINITY;
  let lastCapture = 0;
  for (const round of rounds) {
    const raws = round.rows.map(toRaw);
    const ids = raws.map((r) =>
      c.archive.recordFetch({
        source_id: auto.id,
        response: r,
        slot_ms: round.slot_ms,
        clock_ok: true,
      }),
    );
    const res = parser.parse(auto, raws);
    c.archive.setParse(ids[0]!, res, null);
    c.pins.ingest(auto, c.archive, ids[0]!, { clockOk: true, with: ids.slice(1) });
    if (!res.ok || res.depth === undefined) {
      failed++;
      continue; // a failed round is no snapshot: it is not exported either
    }
    ok++;
    const capture = Math.max(...round.rows.map((r) => r.fetched_at_ms));
    const stamp = captureStampOf(capture);
    assert.equal(
      res.depth.stamp,
      stamp,
      "capture = latest fetched_at of the round, floored to the second",
    );
    lastCapture = Math.max(lastCapture, capture);
    for (const t of res.depth.times) firstRow = Math.min(firstRow, t);
    for (const r of round.rows) {
      if (r.status !== 200) continue; // the SWOB current-hour 404 is archived, not part of the snapshot
      const p = join(evDir, `${stamp}_${fileName(auto, r.url)}`);
      writeFileSync(p, r.body);
      evidence.push(p);
    }
  }
  return { checker: c, evidence, ok, failed, firstRow, lastCapture };
}

const localOf = (ms: number, tz: string): string => {
  const p: Record<string, string> = {};
  for (const x of new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).formatToParts(ms))
    p[x.type] = x.value;
  return `${p["year"]}-${p["month"]}-${p["day"]} ${p["hour"]}:${p["minute"]}`;
};

interface HandAnchor {
  mm: number | null;
  stamp: string | null;
  flag: string | null; // the `--anchor "<local>"=<typed>` text when valid
}
async function depthAnchors(
  manual: SourceEntry,
  evidence: string[],
  anchors: number[],
): Promise<Map<number, HandAnchor>> {
  const argv = [
    "--sources",
    LOADED.paths.sources,
    "--source",
    String(manual.id),
    ...evidence.flatMap((e) => ["--evidence", e]),
    ...anchors.flatMap((a) => ["--at", localOf(a, manual.day.tz)]),
  ];
  const r = await runTool(runDepthAnchors as never, argv, { chain: null, isTTY: false });
  assert.equal(r.code, 0, r.all);
  const out = new Map<number, HandAnchor>();
  const stdout = r.out.join("\n");
  const sections = stdout.split(/\n(?=anchor \d{4}-\d{2}-\d{2} \d{2}:\d{2} )/).slice(1);
  assert.equal(sections.length, anchors.length, stdout);
  anchors.forEach((a, i) => {
    const s = sections[i]!;
    assert.ok(s.startsWith(`anchor ${localOf(a, manual.day.tz)} `), s);
    const mm = /lower median: (\d+) mm/.exec(s);
    const stamp = /readings used: \d+ .*snapshot (\d{8}T\d{6}Z)/.exec(s);
    const flag = /valid: yes -> --anchor (".*?"=\S+)/.exec(s);
    out.set(a, {
      mm: mm === null ? null : Number(mm[1]),
      stamp: mm === null ? null : (stamp?.[1] ?? null),
      flag: flag === null ? null : flag[1]!.replace(/^"(.*?)"=/, "$1="),
    });
  });
  return out;
}

/** Parity item 1 on every boundary from the first row to the last capture. */
async function anchorParity(
  manual: SourceEntry,
  auto: SourceEntry,
  run: Run,
): Promise<{ b: number[]; hand: Map<number, HandAnchor> }> {
  const b = depthBoundaries(auto, run.firstRow, run.lastCapture);
  assert.ok(b.length > 0, "no boundary inside the recorded span");
  const hand = await depthAnchors(manual, run.evidence, b);
  for (const a of b) {
    const pin = run.checker.pins.getAnchor(auto.id, a);
    const h = hand.get(a)!;
    const at = `${new Date(a).toISOString()} (${localOf(a, auto.day.tz)} local)`;
    if (pin === undefined)
      assert.equal(h.mm, null, `${at}: depth-anchors has ${String(h.mm)} mm, the checker no pin`);
    else {
      assert.equal(h.mm, pin.mm, `${at}: depth-anchors ${String(h.mm)} mm vs checker ${pin.mm} mm`);
      assert.equal(h.stamp, captureStampOf(pin.capture_ms), `${at}: same snapshot stamp`);
    }
  }
  return { b, hand };
}

// ---- parity item 2: the window value
const roles = makeRoles("parity-keys");
const cfgDir = makeTmpDir("parity-cfg");
const CFG_PATH = writeAdminConfig(cfgDir, roles);
const CONFIG = loadConfig(CFG_PATH);
let MID = 700n;

interface Market {
  ws: number;
  we: number;
  thr: number;
}
type Hand = { plan: SettlePlan } | { refused: string };
/**
 * The operator's §18.5 step 10 with the values depth-anchors printed: YES needs exactly a_0 … a_k for the smallest k
 * whose running sum reaches the line, so the prefixes are tried in order (each only when all its anchors are valid);
 * otherwise every valid anchor is given (NO needs all a_0 … a_N; anything less is refused).
 */
function handPlan(
  manual: SourceEntry,
  m: Market,
  hand: Map<number, HandAnchor>,
  evidence: string[],
): Hand {
  const bs = depthBoundaries(manual, m.ws, m.we);
  const flags = bs.map((a) => hand.get(a)?.flag ?? null);
  for (let k = 1; k < bs.length; k++) {
    const prefix = flags.slice(0, k + 1);
    if (prefix.some((f) => f === null)) break;
    const h = handPlanWith(manual, m, prefix as string[], evidence);
    if ("plan" in h && h.plan.outcome === "YES") return h;
  }
  return handPlanWith(
    manual,
    m,
    flags.filter((f): f is string => f !== null),
    evidence,
  );
}
function handPlanWith(manual: SourceEntry, m: Market, anchors: string[], evidence: string[]): Hand {
  const id = MID++;
  const text = buildRulesText(
    rulesInputFor({
      marketId: id,
      entry: manual,
      backup: null,
      thresholdMm: m.thr,
      windowStart: sec(m.ws),
      windowEnd: sec(m.we),
      disputeWindow: 43_200n,
      disputeBond: 5_000_000n,
    }),
  );
  const acct = makeMarket({
    market_id: id,
    source_id: manual.id,
    threshold_mm: m.thr,
    window_start: sec(m.ws),
    window_end: sec(m.we),
    dispute_window: 43_200n,
    dispute_bond: 5_000_000n,
    rules_hash: rulesHash(text),
    status: "Trading",
  });
  const anchorFlags = anchors.flatMap((f) => ["--anchor", f]);
  let args;
  try {
    args = parseSettleArgs(
      [
        "--config",
        CFG_PATH,
        "--idl",
        IDL_PATH,
        "--sources",
        LOADED.paths.sources,
        "--records-dir",
        join(cfgDir, "records"),
        "--market",
        pdas.market(id)[0].toBase58(),
        ...anchorFlags,
        "--evidence",
        evidence[0] ?? join(cfgDir, "none"),
        "--oracle-key",
        roles.oracle[0]!.path,
        "--oracle-key",
        roles.oracle[1]!.path,
        "--fee-payer",
        roles.keeper.path,
        "--dry-run",
      ],
      { isTTY: false },
    );
  } catch (e) {
    return { refused: e instanceof Error ? e.message : String(e) };
  }
  const plan = planSettlement(
    { args, config: CONFIG, sources: LOADED.sources, localRecord: null },
    {
      now: sec(m.we) + 3_600n,
      config: chainConfig(roles),
      marketAddress: pdas.market(id)[0],
      market: acct,
    },
  );
  if ("kind" in plan && plan.kind === "plan") return { plan };
  return { refused: JSON.stringify(plan) };
}
const dayLines = (series: string): string[] =>
  series
    .split("\n")
    .slice(3)
    .filter((l) => l !== "")
    .map((l) => {
      const [d, mm, , s, e] = l.split(",");
      return `${d!},${mm!},${s!},${e!}`;
    });
const normal = (series: string): string =>
  series
    .replace(/^source_id=\d+$/m, "source_id=X")
    .replace(/^rules_hash=[0-9a-f]{64}$/m, "rules_hash=H")
    .replace(/^(\d{4}-\d{2}-\d{2},\d+),\d+,/gm, "$1,X,");

/** Parity item 2: same outcome, value, observed_until and day lines; or both no value. Returns what was seen. */
function windowParity(
  manual: SourceEntry,
  auto: SourceEntry,
  run: Run,
  hand: Map<number, HandAnchor>,
  m: Market,
  nowMs = m.we + 71 * HOUR,
): { obs: Observation | null; reason: string | null; hand: Hand } {
  const r = observe(v4Spec(auto, m.ws, m.we, m.thr), lookup(run.checker.pins), nowMs);
  const h = handPlan(manual, m, hand, run.evidence);
  const what = `${auto.id} ${new Date(m.ws).toISOString()}..${new Date(m.we).toISOString()} line ${m.thr}`;
  if (r.observation === null || !("plan" in h)) {
    assert.ok(
      r.observation === null && !("plan" in h),
      `${what}: only one side has a value: observe ${r.reason ?? "value"}, hand ${"plan" in h ? "plan" : h.refused}`,
    );
    // both have no value: for the SAME reason. The checker is `incomplete`; the hand tool names exactly the anchors the
    // checker could not pin (missing or invalid), or, when every anchor is there, refuses the > 1000 mm day.
    assert.equal(r.reason, "incomplete", `${what}: observe reason`);
    const refusedText = "plan" in h ? "" : h.refused;
    const missing = depthBoundaries(auto, m.ws, m.we).filter(
      (a) => run.checker.pins.getAnchor(auto.id, a) === undefined,
    );
    if (missing.length > 0) {
      assert.match(refusedText, /missing|--day/, `${what}: hand refusal reason: ${refusedText}`);
      if (/missing [0-9]/.test(refusedText))
        for (const a of missing)
          assert.ok(
            refusedText.includes(localOf(a, auto.day.tz)),
            `${what}: hand refusal should name the missing anchor ${localOf(a, auto.day.tz)}: ${refusedText}`,
          );
    } else
      assert.match(
        refusedText,
        /1000/,
        `${what}: hand refusal reason (> 1000 mm day): ${refusedText}`,
      );
    return { obs: null, reason: r.reason, hand: h };
  }
  const o = r.observation;
  const p = h.plan;
  assert.equal(o.outcome, p.outcome === "YES" ? 0 : 1, `${what}: outcome`);
  assert.equal(o.value_mm, p.valueMm, `${what}: value_mm`);
  assert.equal(o.observed_until, p.observedUntil, `${what}: observed_until`);
  assert.deepEqual(dayLines(o.series_text), dayLines(p.seriesText), `${what}: day lines`);
  assert.equal(
    normal(o.series_text),
    normal(p.seriesText),
    `${what}: series equal up to ids and rules hash`,
  );
  return { obs: o, reason: null, hand: h };
}

// ------------------------------------------------------------------------------------------------ REAL data

const MARKET1: Market = { ws: utc(2026, 12, 2, 17), we: utc(2026, 12, 5, 17), thr: 250 }; // 410, from 12-02 08:00 AKST
const MARKET2: Market = { ws: utc(2026, 12, 2, 23), we: utc(2026, 12, 4, 23), thr: 200 }; // 411, from 12-03 08:00 JST

describe("§20.14.8 parity on REAL recorder rounds: market 1 (410 Alyeska SNOTEL 1103)", () => {
  const rec = recorded(REAL_SNOTEL);
  it(`every boundary: checker anchor = depth-anchors lower median, same snapshot [${rec.from}]`, async () => {
    assert.ok(rec.rounds.length > 0, "no recorded rounds");
    const run = checkerAndEvidence(SRC(AUTO_SNOTEL), rec.rounds, "snotel");
    assert.ok(run.ok > 0, "no clean round");
    const { b } = await anchorParity(SRC(REAL_SNOTEL), SRC(AUTO_SNOTEL), run);
    assert.ok(b.includes(MARKET1.ws), "the market's a_0 is inside the recorded span");
    assert.ok(
      run.checker.pins.getAnchor(AUTO_SNOTEL, MARKET1.ws) !== undefined,
      "a_0 of market 1 pinned from real data",
    );
  });
  it("market 1's window (250 mm): same value or both none", async () => {
    const run = checkerAndEvidence(SRC(AUTO_SNOTEL), rec.rounds, "snotel-w");
    const { hand } = await anchorParity(SRC(REAL_SNOTEL), SRC(AUTO_SNOTEL), run);
    windowParity(SRC(REAL_SNOTEL), SRC(AUTO_SNOTEL), run, hand, MARKET1);
  });
  it("a one-day twin window the data covers (12-01 08:00 → 12-02 08:00 AKST), lines 20 and 2000 mm", async () => {
    const run = checkerAndEvidence(SRC(AUTO_SNOTEL), rec.rounds, "snotel-d");
    const { hand } = await anchorParity(SRC(REAL_SNOTEL), SRC(AUTO_SNOTEL), run);
    for (const thr of [20, 2000]) {
      const r = windowParity(SRC(REAL_SNOTEL), SRC(AUTO_SNOTEL), run, hand, {
        ws: MARKET1.ws - DAY,
        we: MARKET1.ws,
        thr,
      });
      assert.ok(
        r.obs !== null,
        `real day 2026-12-02 has a value on both sides (${String(r.reason)})`,
      );
    }
  });
});

describe("§20.14.8 parity on REAL recorder rounds: market 2 (411 Kurodake JMA 12471)", () => {
  const rec = recorded(REAL_JMA);
  it(`every boundary: checker anchor = depth-anchors lower median, same snapshot [${rec.from}]`, async () => {
    assert.ok(rec.rounds.length > 0, "no recorded rounds");
    const run = checkerAndEvidence(SRC(AUTO_JMA), rec.rounds, "jma");
    assert.ok(run.ok > 0, "no clean round");
    const { b } = await anchorParity(SRC(REAL_JMA), SRC(AUTO_JMA), run);
    assert.ok(b.includes(MARKET2.ws));
    assert.ok(
      run.checker.pins.getAnchor(AUTO_JMA, MARKET2.ws) !== undefined,
      "a_0 of market 2 pinned from real data",
    );
  });
  it("market 2's window (200 mm): same value or both none", async () => {
    const run = checkerAndEvidence(SRC(AUTO_JMA), rec.rounds, "jma-w");
    const { hand } = await anchorParity(SRC(REAL_JMA), SRC(AUTO_JMA), run);
    windowParity(SRC(REAL_JMA), SRC(AUTO_JMA), run, hand, MARKET2);
  });
  it("a one-day twin window the data covers (12-02 08:00 → 12-03 08:00 JST), lines 20 and 2000 mm", async () => {
    const run = checkerAndEvidence(SRC(AUTO_JMA), rec.rounds, "jma-d");
    const { hand } = await anchorParity(SRC(REAL_JMA), SRC(AUTO_JMA), run);
    for (const thr of [20, 2000]) {
      const r = windowParity(SRC(REAL_JMA), SRC(AUTO_JMA), run, hand, {
        ws: MARKET2.ws - DAY,
        we: MARKET2.ws,
        thr,
      });
      assert.ok(
        r.obs !== null,
        `real day 2026-12-03 has a value on both sides (${String(r.reason)})`,
      );
    }
  });
});

describe("§20.14.8 SWOB parity on the real CWIS files (2026-12-02 03–10Z)", () => {
  // two rounds of the recorder's 6 hourly files: 04–09Z (slot 09:00Z) and 05–10Z (slot 10:00Z); boundary 03:00 EST =
  // 08:00Z needs hours 06–10Z, so only the second round qualifies
  const round = (slotHour: number): Round => ({
    slot_ms: utc(2026, 12, 2, slotHour),
    rows: [5, 4, 3, 2, 1, 0].map((k) => {
      const h = slotHour - k;
      return {
        url: swobUrl(utc(2026, 12, 2, h)),
        status: 200,
        headers: { "content-type": "application/xml" },
        body: new Uint8Array(readFileSync(join(SWOB_DIR, realName(h)))),
        fetched_at_ms: utc(2026, 12, 2, slotHour, 7) + (5 - k) * 1000,
      };
    }),
  });
  it("the 08:00Z boundary: checker = depth-anchors, same snapshot; the first round does not qualify", async () => {
    const run = checkerAndEvidence(SRC(SWOB3_AUTO), [round(9), round(10)], "swob");
    assert.equal(run.ok, 2);
    const { b } = await anchorParity(SRC(SWOB3_MANUAL), SRC(SWOB3_AUTO), run);
    const a = utc(2026, 12, 2, 8);
    assert.ok(b.includes(a));
    const pin = run.checker.pins.getAnchor(SWOB3_AUTO, a);
    assert.ok(pin, "pinned from the real files");
    assert.equal(captureStampOf(pin.capture_ms), "20261202T100705Z");
  });
});

// ------------------------------------------------------------------------------------------------ synthetic sets

const J0 = utc(2026, 12, 9, 23); // 08:00 JST
const JA = [0, 1, 2, 3].map((i) => J0 + i * DAY);
const jmaWin: Market = { ws: JA[0]!, we: JA[3]!, thr: 300 };
const around = (a: number, vals: number[]): Truth => {
  const m = new Map(vals.map((v, i) => [a + (i - 2) * HOUR, v]));
  return (t) => m.get(t) ?? 50;
};

async function both(
  auto: number,
  manual: number,
  rounds: Round[],
  label: string,
  markets: Market[] = [],
) {
  const run = checkerAndEvidence(SRC(auto), rounds, label);
  const { hand } = await anchorParity(SRC(manual), SRC(auto), run);
  const out = markets.map((m) => windowParity(SRC(manual), SRC(auto), run, hand, m));
  return { run, hand, out };
}
const perAnchor = (src: SourceEntry, anchors: number[], truth: Truth): [number, Truth][] =>
  anchors.map((a) => [burst(a), truth]);

describe("§20.14.8 synthetic sets: the §20.8 median cases (JMA 511 / 411, cm → mm)", () => {
  const cases: [string, number[]][] = [
    ["all equal", [50, 50, 50, 50, 50]],
    ["odd n = 5 lower median", [50, 51, 52, 53, 54]],
    ["1 spike of 5", [50, 50, 300, 50, 50]],
    ["2 spikes of 5 (3 within 100 mm)", [50, 300, 50, 300, 50]],
    ["spread (refused)", [10, 30, 50, 70, 90]],
    ["steady snowfall 10 cm/h (passes)", [30, 40, 50, 60, 70]],
    ["-5 cm reads 0", [-5, -5, -5, 0, 0]],
  ];
  for (const [label, vals] of cases)
    it(label, async () => {
      const t = around(JA[1]!, vals);
      await both(
        AUTO_JMA,
        REAL_JMA,
        synthetic(SRC(AUTO_JMA), perAnchor(SRC(AUTO_JMA), JA, t)),
        `m-${label}`,
        [jmaWin],
      );
    });
  it("n = 2 valid (few): no value on either side", async () => {
    const t: Truth = (x) =>
      Math.abs(x - JA[1]!) <= 2 * HOUR ? (x === JA[1]! || x === JA[1]! + HOUR ? 50 : null) : 50;
    const { run } = await both(
      AUTO_JMA,
      REAL_JMA,
      synthetic(SRC(AUTO_JMA), perAnchor(SRC(AUTO_JMA), JA, t)),
      "few",
      [jmaWin],
    );
    assert.equal(run.checker.pins.getAnchor(AUTO_JMA, JA[1]!), undefined);
  });
  it("a reading over max_hs_mm is invalid alone; n = 4 still pins", async () => {
    const over = SRC(AUTO_JMA).max_hs_mm! / 10 + 1;
    const t = around(JA[1]!, [50, 50, over, 50, 50]);
    await both(
      AUTO_JMA,
      REAL_JMA,
      synthetic(SRC(AUTO_JMA), perAnchor(SRC(AUTO_JMA), JA, t)),
      "maxhs",
      [jmaWin],
    );
  });
  it("the worked example (820, 1180, 1120, 1310): YES at 500, NO at 600, same lines", async () => {
    const t = steps([
      [0, 82],
      [JA[1]! - 3 * HOUR, 118],
      [JA[2]! - 3 * HOUR, 112],
      [JA[3]! - 3 * HOUR, 131],
    ]);
    const { out } = await both(
      AUTO_JMA,
      REAL_JMA,
      synthetic(SRC(AUTO_JMA), perAnchor(SRC(AUTO_JMA), JA, t)),
      "worked",
      [
        { ...jmaWin, thr: 500 },
        { ...jmaWin, thr: 600 },
      ],
    );
    assert.equal(out[0]!.obs?.outcome, 0);
    assert.equal(out[1]!.obs?.outcome, 1);
  });
  it("a revision: a later round gives another value; both keep the first", async () => {
    const first = steps([[0, 50]]);
    const later: Truth = () => 60;
    const slots: [number, Truth][] = [
      ...perAnchor(SRC(AUTO_JMA), JA, first),
      [burst(JA[1]!, 3), later],
    ];
    slots.sort((a, b) => a[0] - b[0]);
    const { run } = await both(AUTO_JMA, REAL_JMA, synthetic(SRC(AUTO_JMA), slots), "rev", [
      jmaWin,
    ]);
    assert.equal(run.checker.pins.getAnchor(AUTO_JMA, JA[1]!)?.mm, 500);
  });
  it("a round with one bad file: the checker drops it whole; it is not evidence; parity holds", async () => {
    const t = steps([[0, 50]]);
    const bad = synthetic(SRC(AUTO_JMA), [[burst(JA[1]!), t]], (u, r) =>
      u.endsWith("_06.json") ? { ...r, body: new Uint8Array(Buffer.from("{broken", "utf8")) } : r,
    );
    const good = synthetic(SRC(AUTO_JMA), [
      ...perAnchor(
        SRC(AUTO_JMA),
        JA.filter((a) => a !== JA[1]),
        t,
      ),
      [burst(JA[1]!, 1), t],
    ]);
    const rounds = [...good, ...bad].sort((a, b) => a.slot_ms - b.slot_ms);
    const { run } = await both(AUTO_JMA, REAL_JMA, rounds, "bad", [jmaWin]);
    assert.equal(run.failed, 1);
    assert.equal(run.checker.pins.getAnchor(AUTO_JMA, JA[1]!)?.slot_ms, burst(JA[1]!, 1));
  });
  it("a JMA boundary needing 3 blocks (07:00 → 05:00–09:00 JST)", async () => {
    const a = utc(2026, 12, 9, 22);
    const A7 = [a, a + DAY];
    const t = steps([
      [0, 40],
      [A7[1]! - 3 * HOUR, 70],
    ]);
    const { run } = await both(
      JMA7_AUTO,
      JMA7_MANUAL,
      synthetic(SRC(JMA7_AUTO), perAnchor(SRC(JMA7_AUTO), A7, t)),
      "jma3",
      [{ ws: A7[0]!, we: A7[1]!, thr: 100 }],
    );
    assert.equal(run.checker.pins.getAnchor(JMA7_AUTO, a)?.mm, 400);
  });
});

describe("§20.14.8 synthetic sets: SNOTEL inches and DST; SWOB decimals and the current-hour 404", () => {
  it("SNOTEL: 1 in → 25 mm; a rise of 1 in counts (25 ≥ 20)", async () => {
    const a0 = utc(2026, 12, 9, 17);
    const t = steps([
      [0, 30],
      [a0 + DAY - 3 * HOUR, 31],
    ]);
    const { out } = await both(
      AUTO_SNOTEL,
      REAL_SNOTEL,
      synthetic(SRC(AUTO_SNOTEL), [[burst(a0 + DAY), t]]),
      "sn-in",
      [{ ws: a0, we: a0 + DAY, thr: 25 }],
    );
    assert.equal(out[0]!.obs?.value_mm, 25);
  });
  it("SNOTEL across the Anchorage spring DST change (08:00 AKST 17:00Z → 08:00 AKDT 16:00Z)", async () => {
    const a0 = utc(2027, 3, 13, 17);
    const a1 = utc(2027, 3, 14, 16);
    const t = steps([
      [0, 40],
      [a1 - 3 * HOUR, 43],
    ]);
    const { out } = await both(
      AUTO_SNOTEL,
      REAL_SNOTEL,
      synthetic(SRC(AUTO_SNOTEL), [[burst(a1), t]]),
      "sn-dst",
      [{ ws: a0, we: a1, thr: 50 }],
    );
    assert.equal(out[0]!.obs?.value_mm, 1092 - 1016);
  });
  it("SWOB: -5.0 cm → 0, -5.1 invalid, 400.0 valid, 400.1 invalid; a current-hour 404 left out", async () => {
    const b0 = utc(2026, 12, 10, 13); // 08:00 EST
    const b1 = b0 + DAY;
    const vals = new Map([
      [b0 - 2 * HOUR, -5],
      [b0 - HOUR, -5.1],
      [b0, 0],
      [b0 + HOUR, 0],
      [b0 + 2 * HOUR, 0],
      [b1 - 2 * HOUR, 400],
      [b1 - HOUR, 400.1],
      [b1, 399.5],
      [b1 + HOUR, 399.9],
      [b1 + 2 * HOUR, 400],
    ]);
    const t: Truth = (x) => vals.get(x) ?? 10;
    // b1's first round: hour b1 + 2 h not published yet (404) → no pin; the next round pins
    const hidden: Truth = (x) => (x >= b1 + 2 * HOUR ? undefined : t(x));
    const rounds = [
      ...synthetic(SRC(AUTO_SWOB), [[burst(b0), t]]),
      ...synthetic(SRC(AUTO_SWOB), [[burst(b1), hidden]]),
      ...synthetic(SRC(AUTO_SWOB), [[burst(b1, 1), t]]),
    ];
    const { run } = await both(AUTO_SWOB, MANUAL_SWOB, rounds, "swob-syn", [
      { ws: b0, we: b1, thr: 1000 },
    ]);
    assert.equal(run.checker.pins.getAnchor(AUTO_SWOB, b0)?.mm, 0);
    assert.equal(run.checker.pins.getAnchor(AUTO_SWOB, b1)?.slot_ms, burst(b1, 1));
  });
});

describe("§20.14.8 item 3: the documented exceptions", () => {
  it("R6: a YES whose prefix has a missing day: observe (after the deadline) says YES, planDepth refuses", async () => {
    const t: Truth = (x) =>
      Math.abs(x - JA[1]!) <= 2 * HOUR
        ? null
        : steps([
            [0, 50],
            [JA[2]! - 3 * HOUR, 60],
            [JA[3]! - 3 * HOUR, 90],
          ])(x);
    const run = checkerAndEvidence(
      SRC(AUTO_JMA),
      synthetic(SRC(AUTO_JMA), perAnchor(SRC(AUTO_JMA), JA, t)),
      "r6",
    );
    const { hand } = await anchorParity(SRC(REAL_JMA), SRC(AUTO_JMA), run);
    const m: Market = { ...jmaWin, thr: 200 };
    const o = observe(
      v4Spec(SRC(AUTO_JMA), m.ws, m.we, m.thr),
      lookup(run.checker.pins),
      m.we + 71 * HOUR,
    );
    assert.equal(o.observation?.outcome, 0, `observe: ${String(o.reason)}`);
    assert.equal(o.observation.value_mm, 300);
    const h = handPlan(SRC(REAL_JMA), m, hand, run.evidence);
    assert.ok(!("plan" in h), "settle-manual stays stricter (R6)");
  });
  it("> 1000 mm day: observe treats it as missing (no NO, no YES from it), planDepth refuses", async () => {
    const t = steps([
      [0, 50],
      [JA[1]! - 3 * HOUR, 151],
      [JA[2]! - 3 * HOUR, 151],
      [JA[3]! - 3 * HOUR, 151],
    ]);
    const run = checkerAndEvidence(
      SRC(AUTO_JMA),
      synthetic(SRC(AUTO_JMA), perAnchor(SRC(AUTO_JMA), JA, t)),
      "cap",
    );
    const { hand } = await anchorParity(SRC(REAL_JMA), SRC(AUTO_JMA), run);
    const m: Market = { ...jmaWin, thr: 5000 };
    const o = observe(
      v4Spec(SRC(AUTO_JMA), m.ws, m.we, m.thr),
      lookup(run.checker.pins),
      m.we + 71 * HOUR,
    );
    assert.equal(o.observation, null);
    assert.equal(o.reason, "incomplete");
    const h = handPlan(SRC(REAL_JMA), m, hand, run.evidence);
    assert.ok(!("plan" in h));
    assert.match(h.refused, /1000/);
  });
});

// §20.17 parity for a 10 mm-floor entry on the REAL JMA rounds (1 cm steps matter: a 1 cm rise is 10 mm, which counts
// with floor 10 and is 0 with floor 20).
describe("§20.17 parity: a 10 mm-floor JMA entry on the real recorder rounds of 411", () => {
  const rec = recorded(REAL_JMA);
  it(`every boundary and the one-day twin window agree (floor 10) [${rec.from}]`, async () => {
    const run = checkerAndEvidence(SRC(JMA10_AUTO), rec.rounds, "jma10");
    const { hand } = await anchorParity(SRC(JMA10_MANUAL), SRC(JMA10_AUTO), run);
    const day: Market = { ws: MARKET2.ws - DAY, we: MARKET2.ws, thr: 10 };
    const r = windowParity(SRC(JMA10_MANUAL), SRC(JMA10_AUTO), run, hand, day);
    assert.ok(r.obs !== null, String(r.reason));
    windowParity(SRC(JMA10_MANUAL), SRC(JMA10_AUTO), run, hand, MARKET2);
    // the same day with the 20 mm floor: equal unless the real rise is 10..19 mm, where only floor 10 counts it
    const a0 = run.checker.pins.getAnchor(JMA10_AUTO, day.ws)!.mm;
    const a1 = run.checker.pins.getAnchor(JMA10_AUTO, day.we)!.mm;
    const g = Math.max(0, a1 - a0);
    assert.equal(r.obs.value_mm, g >= 10 && g <= 1000 ? g : 0);
    assert.match(
      r.obs.series_text,
      /^POWOBS\/3\nsource_id=\d+\nrules_hash=[0-9a-f]{64}\nfloor_mm=10\n/,
    );
  });
  it("synthetic: a 1 cm rise is 10 mm on both sides with floor 10 (and 0 with floor 20)", async () => {
    const t = steps([
      [0, 50],
      [JA[1]! - 3 * HOUR, 51],
    ]);
    const m: Market = { ws: JA[0]!, we: JA[1]!, thr: 10 };
    const ten = await both(
      JMA10_AUTO,
      JMA10_MANUAL,
      synthetic(SRC(JMA10_AUTO), perAnchor(SRC(JMA10_AUTO), JA.slice(0, 2), t)),
      "f10",
      [m],
    );
    const tenObs = ten.out[0]!.obs;
    assert.ok(tenObs !== null);
    assert.equal(tenObs.value_mm, 10);
    assert.equal(tenObs.outcome, 0);
    const twenty = await both(
      AUTO_JMA,
      REAL_JMA,
      synthetic(SRC(AUTO_JMA), perAnchor(SRC(AUTO_JMA), JA.slice(0, 2), t)),
      "f20",
      [m],
    );
    const twentyObs = twenty.out[0]!.obs;
    assert.ok(twentyObs !== null);
    assert.equal(twentyObs.value_mm, 0);
    assert.equal(twentyObs.outcome, 1);
  });
});
