// docs/oracle.md §18.4 "Opening odds from the pricing tool: `--pricing <file>`" (2026-12-03; docs/pricing.md
// A16.2, A16.3, A17), with §18.4 selection limits / --owner-exception and §18.6 records. Written from the spec only.
//
// The pricing files are genuine: the opening-odds tool's own `price` (test/helpers/pricing.ts runPrice, fake
// network) writes them under <records-dir>/pricing/, against a table byte-equal to the repo's
// oracle/tools/opening-odds/data/factors.json (makeEnv's reference fit of the real history.json). The source is
// fixture entry 410 (Alyeska SNOTEL, a verbatim copy of oracle/sources.yaml) made `settlement: auto` by
// autoEntry (rule §20.14: a new market needs an auto source; the pricing check reads the same file).
// Expected `pricing` blocks and refusal reasons come from `checkPricingForCreate` itself, called with the
// inputs §18.4 names (tablePaths = the repo table, nowMs = chain Clock now × 1000), since §18.4 stores the
// block verbatim and prints `refused: pricing: <reason>`.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { runCreateMarket } from "../../../src/admin/create-market.ts";
import type { AdminIo } from "../../../src/admin/shared.ts";
import { checkPricingForCreate } from "../../../tools/opening-odds/create-check.ts";
import { ataOf, pdas } from "../../../../services/common/test/helpers/program.ts";
import {
  FakeChain,
  GENESIS,
  IDL_PATH,
  chainConfig,
  makeMarket,
  makeRoles,
  readJson,
  refusedLine,
  runTool,
  writeAdminConfig,
  writeAdminDisplay,
  type RunResult,
} from "../../helpers/admin.ts";
import { autoDoc, lockOf } from "../../helpers/auto-sources.ts";
import {
  DATA_FACTORS,
  PRICING_FIXTURES,
  alyeska,
  filesUnder,
  jsonText,
  makeEnv,
  marketRecord,
  pricingFile,
  realHistory,
  runCli,
  runPrice,
  sha256hex,
  weMs,
  wsMs,
  type Env,
  type History,
  type PricingFile,
} from "../../helpers/pricing.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";

type Obj = Record<string, unknown>;
type Check = Awaited<ReturnType<typeof checkPricingForCreate>>;

const roles = makeRoles("admin-create-pricing-keys");
const ADMIN = roles.admin.keypair.publicKey;
const SOURCE = 410;
const WS_LOCAL = "2026-12-02 08:00";
const WE_LOCAL = "2026-12-05 08:00";
// docs/pricing.md A20/A25: a new market opens at the pricing's fair line at 50%, on the four-model mean P
// (Alyeska: 8 in = 190 mm); the
// requested line 200 (--line-cm 20) is information only
const THRESHOLD = 190;
const FAIR_OPENING = 5000;
const REQUESTED = 200; // --line-cm 20
const STORM = "ALASKA-20261202-alyeska";
const DAY_MS = 86_400_000;
const H_MS = 3_600_000;
const REASON = "Owner: test exception";
const NO_PRICING =
  "refused: pricing: no --pricing file; a new market opens at the opening-odds tool's line and price (docs/pricing.md A16.2)";
const RESUME_LINE = "pricing: resume, --pricing ignored (the record keeps its pricing)";

/** Writes `<dir>/sources.yaml` (+ lock) holding only fixture entry 410, made `settlement: auto`. */
function writeAutoAlyeska(dir: string): void {
  const doc = parseYaml(readFileSync(join(PRICING_FIXTURES, "sources.yaml"), "utf8")) as {
    version?: number;
    sources: Obj[];
  };
  const one = { version: doc.version ?? 1, sources: doc.sources.filter((e) => e["id"] === SOURCE) };
  assert.equal(one.sources.length, 1);
  const out = autoDoc(one, [SOURCE]);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "sources.yaml"), stringifyYaml(out));
  writeFileSync(join(dir, "sources.lock.json"), JSON.stringify(lockOf(out)));
}
function writeRegions(dir: string): string {
  const p = join(dir, "regions.yaml");
  writeFileSync(
    p,
    [
      "regions:",
      "  - name: Alaska",
      "    code: ALASKA",
      '    season: { from: "11-01", to: "04-30" }',
      "",
    ].join("\n"),
  );
  return p;
}

interface World {
  e: Env;
  file: PricingFile;
  name: string;
  path: string;
  text: string;
  runAtMs: number;
  opening: number;
  ws: number;
  we: number;
  chain: FakeChain;
  cfg: string;
  /** the same config with `cluster: devnet` (run it with `{ devnet: true }`) */
  cfgDevnet: string;
  regions: string;
  display: string;
  record: (id?: number) => string;
  argv: (extra?: string[], over?: Record<string, string | null>) => string[];
}

/** Chain clock (whole seconds) for a moment `ms`, rounded down. */
const secs = (ms: number): bigint => BigInt(Math.floor(ms / 1000));

/**
 * A genuine OPEN Alyeska pricing (tool `price`, --line-cm 20) in a fresh records dir, and a create-market
 * environment whose fake chain clock is run_at + 1 h. The market is the fair line at 5000 bps (A20). `history` replaces the real history (a self-made table).
 */
async function world(o: { history?: History } = {}): Promise<World> {
  const e = o.history === undefined ? makeEnv() : makeEnv(o.history);
  writeAutoAlyeska(dirname(e.sources));
  const sc = alyeska();
  const r = await runPrice(e, sc, ["--line-cm", "20"]);
  assert.equal(r.code, 0, r.all);
  const p = pricingFile(e);
  assert.equal(p.json.decision, "open", "the fixture pricing must say OPEN");
  assert.equal(p.json.fair.line_mm, THRESHOLD, "the fixture pricing's fair line is 190 mm");
  assert.ok(
    p.json.lines.some((l) => l.line_mm === REQUESTED),
    "the fixture pricing has the requested 20 cm line",
  );
  const runAtMs = Date.parse(p.json.run_at);
  const chain = new FakeChain(chainConfig(roles), secs(runAtMs + H_MS));
  chain.tokens.set(ataOf(ADMIN, roles.usdcMint).toBase58(), 100_000_000n);
  chain.sol.set(ADMIN.toBase58(), 1_000_000_000n);
  const cfg = writeAdminConfig(e.dir, roles);
  const cfgDevnet = writeAdminConfig(e.dir, roles, { cluster: "devnet", name: "devnet.json" });
  const regions = writeRegions(e.dir);
  const display = writeAdminDisplay(e.dir);
  const base: Record<string, string> = {
    "--config": cfg,
    "--idl": IDL_PATH,
    "--sources": e.sources,
    "--records-dir": e.records,
    "--regions": regions,
    "--display": display,
    "--admin-key": roles.admin.path,
    "--source": String(SOURCE),
    "--resort": "Alyeska",
    "--window-start": WS_LOCAL,
    "--window-end": WE_LOCAL,
    "--threshold-mm": String(THRESHOLD),
    "--market-id": "next",
    "--opening-p-bps": String(FAIR_OPENING),
    "--low-confidence": "false",
    "--seed": "100000000",
    "--storm-id": STORM,
    "--pricing": p.path,
  };
  return {
    e,
    file: p.json,
    name: p.name,
    path: p.path,
    text: p.text,
    runAtMs,
    opening: FAIR_OPENING,
    ws: wsMs(sc) / 1000,
    we: weMs(sc) / 1000,
    chain,
    cfg,
    cfgDevnet,
    regions,
    display,
    record: (id = 123) => join(e.records, "markets", `${String(id)}.json`),
    argv: (extra = [], over = {}) => {
      const m: Record<string, string | null> = { ...base, ...over };
      return [...Object.entries(m).flatMap(([k, v]) => (v === null ? [] : [k, v])), ...extra];
    },
  };
}

/**
 * runCreateMarket with a chosen wall clock (io.wallNowMs and Date.now both answer `wallMs`), so a test can
 * tell chain time from wall time.
 */
function withWall(wallMs?: number): (io: AdminIo) => Promise<number> {
  return async (io: AdminIo) => {
    if (wallMs === undefined) return await runCreateMarket(io);
    const realNow = Date.now;
    Date.now = () => wallMs;
    try {
      return await runCreateMarket({ ...io, wallNowMs: () => wallMs });
    } finally {
      Date.now = realNow;
    }
  };
}
interface RunO {
  dry?: boolean;
  wallMs?: number;
  chain?: FakeChain;
  onPrompt?: () => void;
  /** the cluster guard answers the devnet genesis (pass `--config` w.cfgDevnet) */
  devnet?: boolean;
}
/** A real run answering `yes` at the prompt (or a --dry-run without a terminal). Never --yes. */
async function run(w: World, argv: string[], o: RunO = {}): Promise<RunResult> {
  const chain = o.chain ?? w.chain;
  const g = o.devnet === true ? { genesis: GENESIS.devnet } : {};
  if (o.dry === true)
    return await runTool(withWall(o.wallMs), [...argv, "--dry-run"], {
      chain,
      isTTY: false,
      ...g,
    });
  return await runTool(withWall(o.wallMs), argv, {
    chain,
    ...g,
    answers: ["yes"],
    ...(o.onPrompt === undefined ? {} : { onPrompt: o.onPrompt }),
  });
}

/** checkPricingForCreate with the inputs §18.4 passes, for world `w` (overrides for the `want` part). */
async function expected(
  w: World,
  over: Partial<{
    pricingPath: string;
    windowStart: number;
    windowEnd: number;
    thresholdMm: number;
    openingPBps: number;
    nowMs: number;
  }> = {},
): Promise<Check> {
  return await checkPricingForCreate(
    {
      pricingPath: over.pricingPath ?? w.path,
      recordsDir: w.e.records,
      sourcesPath: w.e.sources,
      tablePaths: [DATA_FACTORS],
    },
    {
      sourceId: SOURCE,
      windowStart: over.windowStart ?? w.ws,
      windowEnd: over.windowEnd ?? w.we,
      thresholdMm: over.thresholdMm ?? THRESHOLD,
      openingPBps: over.openingPBps ?? w.opening,
      nowMs: over.nowMs ?? Number(w.chain.now) * 1000,
    },
  );
}
function okBlock(c: Check): Record<string, unknown> {
  if (!c.ok) assert.fail(`the reference check refused: ${c.reason}`);
  return JSON.parse(JSON.stringify(c.block)) as Record<string, unknown>;
}
function reasonOf(c: Check): string {
  if (c.ok) assert.fail("the reference check passed; the test expects a refusal");
  return c.reason;
}

function okRun(w: World, r: RunResult, chain: FakeChain = w.chain): void {
  assert.equal(r.code, 0, r.all);
  assert.equal(chain.sends.length, 2, "create + seed sent");
  assert.ok(!r.all.includes("refused:"), r.all);
}
function refusedRun(w: World, r: RunResult, frag: string, id = 123): void {
  assert.equal(r.code, 2, r.all);
  refusedLine(r);
  assert.ok(r.all.includes(frag), `"${frag}" not in:\n${r.all}`);
  assert.equal(r.prompts, 0, "refused before the prompt");
  assert.equal(w.chain.sends.length, 0, "nothing sent");
  assert.equal(existsSync(w.record(id)), false, "no record written");
}

/** Digits after the decimal point of a printed number. */
const decimals = (s: string): number => (s.includes(".") ? s.split(".")[1]!.length : 0);
/** `printed` is `value` rounded to its printed precision. */
function nearly(printed: string, value: number, what: string): void {
  const tol = 0.5 * 10 ** -decimals(printed) + 1e-9;
  assert.ok(
    Math.abs(Number(printed) - value) <= tol,
    `${what}: printed ${printed}, want ${String(value)}`,
  );
}
const PRICING_LINE =
  /pricing: OPEN at ([0-9]+(?:\.[0-9]+)?) cm, opening ([0-9]+(?:\.[0-9]+)?) % \(file (.+), run (.+), sha256 ([0-9a-f]{12})\)/;
/** The one `pricing: OPEN at …` line, checked against the file and the reference check. */
function assertPricingLine(w: World, text: string, sha: string): void {
  const hits = text.split("\n").filter((l) => l.includes("pricing: OPEN at"));
  assert.ok(hits.length >= 1, `no "pricing: OPEN at" line:\n${text}`);
  for (const hit of hits) {
    const m = PRICING_LINE.exec(hit);
    assert.ok(m !== null, `pricing line not in the §18.4 form: ${hit}`);
    nearly(m[1]!, THRESHOLD / 10, "line cm");
    nearly(m[2]!, w.opening / 100, "opening %");
    assert.ok(m[3]!.endsWith(w.name), `file ${m[3]!} does not name ${w.name}`);
    assert.equal(m[4], w.file.run_at, "run <run_utc>");
    assert.equal(m[5], sha.slice(0, 12), "sha256 <first 12 hex>");
  }
}
/** A seed send that fails: the market stays Created with its `state: created` record. */
async function half(w: World, extra: string[] = [], over: Record<string, string | null> = {}) {
  w.chain.failSend = (names) => (names.includes("seed_liquidity") ? "InsufficientFunds" : null);
  const first = await run(w, w.argv(extra, over));
  assert.notEqual(first.code, 0, first.all);
  assert.equal(w.chain.getMarket(pdas.market(123n)[0]).status, "Created");
  assert.equal(readJson(w.record())["state"], "created");
  w.chain.failSend = null;
  return first;
}
/** real history with one observation moved by 1 mm: a self-made history whose fit has another sha. */
function selfMadeHistory(): History {
  const h = structuredClone(realHistory());
  (h.rows[0] as { obs_mm: number }).obs_mm += 1;
  return h;
}

// ---------------------------------------------------------------- fixture self-checks

describe("fixture self-check (not create-market)", () => {
  it("makeEnv's table is byte-equal to the repo's data/factors.json; the genuine file names its sha", async () => {
    const w = await world();
    assert.equal(sha256hex(w.e.tableBytes), sha256hex(readFileSync(DATA_FACTORS)));
    assert.equal(w.file.table.sha256, sha256hex(readFileSync(DATA_FACTORS)));
    // A20: the fair line (not a requested line) at 50%
    assert.equal(w.file.fair.line_mm, THRESHOLD);
    assert.ok((w.file.requested_mm ?? []).includes(REQUESTED));
    assert.equal(w.opening, 5_000);
  });
  it("the genuine file passes checkPricingForCreate with the repo table and chain time run_at + 1 h", async () => {
    const w = await world();
    okBlock(await expected(w));
  });
  it("the window starts after the fresh and the stale chain times used below", async () => {
    const w = await world();
    assert.ok(w.ws * 1000 > w.runAtMs + DAY_MS + 2 * H_MS, "window_start > run_at + 26 h");
  });
});

// ---------------------------------------------------------------- no --pricing

/** argv of world `w` on devnet with no --pricing (plus `extra`). */
const devnetNoPricing = (w: World, extra: string[] = []): string[] =>
  w.argv(extra, { "--pricing": null, "--config": w.cfgDevnet });
const DEV = { devnet: true } as const;
const LOCALNET_WARNING =
  "warning: no --pricing (localnet only: a throwaway chain is not priced; devnet and mainnet refuse)";

describe("devnet: a new creation without --pricing is the overridable `pricing` refusal (§18.4)", () => {
  it("no --owner-exception → exit 2, `refused: pricing: no --pricing file; …`, nothing sent or written", async () => {
    const w = await world();
    const r = await run(w, devnetNoPricing(w), DEV);
    refusedRun(w, r, NO_PRICING);
    assert.ok(!r.all.includes(LOCALNET_WARNING), "the localnet warning is not printed on devnet");
  });
  it("…also on --dry-run (exit 2, the same refusal)", async () => {
    const w = await world();
    const r = await run(w, devnetNoPricing(w), { ...DEV, dry: true });
    assert.equal(r.code, 2, r.all);
    assert.ok(r.all.includes(NO_PRICING), r.all);
    assert.equal(w.chain.sends.length, 0);
    assert.equal(existsSync(join(w.e.records, "markets")), false, "no markets dir written");
  });
  it("with --owner-exception (yes typed) → created; owner_exception {reason, overrode ∋ pricing}; no `pricing` key", async () => {
    const w = await world();
    const r = await run(w, devnetNoPricing(w, ["--owner-exception", REASON]), DEV);
    okRun(w, r);
    assert.equal(r.prompts, 1, "yes typed at the prompt");
    const rec = readJson(w.record());
    assert.equal(rec["state"], "seeded");
    assert.equal(rec["cluster"], "devnet");
    const x = rec["owner_exception"] as Obj | undefined;
    assert.ok(x !== undefined, "owner_exception recorded");
    assert.equal(x["reason"], REASON);
    assert.ok(Array.isArray(x["overrode"]), JSON.stringify(x));
    assert.ok((x["overrode"] as unknown[]).includes("pricing"), JSON.stringify(x));
    assert.equal(Object.hasOwn(rec, "pricing"), false, "no pricing key in the record");
    assert.ok(!r.all.includes("pricing: OPEN at"), r.all);
  });
  it("with --owner-exception on --dry-run → exit 0, nothing sent or written", async () => {
    const w = await world();
    const before = filesUnder(w.e.records);
    const r = await run(w, devnetNoPricing(w, ["--owner-exception", REASON]), {
      ...DEV,
      dry: true,
    });
    assert.equal(r.code, 0, r.all);
    assert.equal(w.chain.sends.length, 0);
    assert.deepEqual(filesUnder(w.e.records), before);
  });
});

describe("devnet: a given --pricing is checked as on localnet (§18.4)", () => {
  it("genuine: created, the record's `pricing` is the check's block", async () => {
    const w = await world();
    const block = okBlock(await expected(w));
    const r = await run(w, w.argv([], { "--config": w.cfgDevnet }), DEV);
    okRun(w, r);
    assert.deepEqual(readJson(w.record())["pricing"], block);
    assertPricingLine(w, r.all, sha256hex(w.text));
  });
  it("stale (24 h + 1 s): refused `refused: pricing: <reason>`, also with --owner-exception", async () => {
    const w = await world();
    w.chain.now = secs(w.runAtMs + DAY_MS) + 1n;
    const frag = `refused: pricing: ${reasonOf(await expected(w))}`;
    refusedRun(w, await run(w, w.argv([], { "--config": w.cfgDevnet }), DEV), frag);
    refusedRun(
      w,
      await run(w, w.argv(["--owner-exception", REASON], { "--config": w.cfgDevnet }), DEV),
      frag,
    );
  });
});

describe("localnet: a new creation without --pricing is only a warning (§18.4)", () => {
  it("created; the warning line printed; the record has no pricing and no `pricing` in overrode", async () => {
    const w = await world();
    const r = await run(w, w.argv([], { "--pricing": null }));
    okRun(w, r);
    assert.ok(
      r.all.split("\n").some((l) => l.includes(LOCALNET_WARNING)),
      `"${LOCALNET_WARNING}" not in:\n${r.all}`,
    );
    assert.ok(!r.all.includes("no --pricing file"), r.all);
    const rec = readJson(w.record());
    assert.equal(rec["state"], "seeded");
    assert.equal(Object.hasOwn(rec, "pricing"), false, "no pricing key in the record");
    const x = rec["owner_exception"] as Obj | undefined;
    if (x !== undefined && Array.isArray(x["overrode"]))
      assert.ok(!(x["overrode"] as unknown[]).includes("pricing"), JSON.stringify(x));
  });
  it("with --owner-exception: created; `pricing` is not in overrode (nothing to override)", async () => {
    const w = await world();
    const r = await run(w, w.argv(["--owner-exception", REASON], { "--pricing": null }));
    okRun(w, r);
    assert.ok(r.all.includes(LOCALNET_WARNING), r.all);
    const rec = readJson(w.record());
    assert.equal(Object.hasOwn(rec, "pricing"), false);
    const x = rec["owner_exception"] as Obj | undefined;
    if (x !== undefined && Array.isArray(x["overrode"]))
      assert.ok(!(x["overrode"] as unknown[]).includes("pricing"), JSON.stringify(x));
  });
  it("--dry-run: exit 0, the warning printed, nothing sent or written", async () => {
    const w = await world();
    const before = filesUnder(w.e.records);
    const r = await run(w, w.argv([], { "--pricing": null }), { dry: true });
    assert.equal(r.code, 0, r.all);
    assert.ok(r.all.includes(LOCALNET_WARNING), r.all);
    assert.equal(w.chain.sends.length, 0);
    assert.deepEqual(filesUnder(w.e.records), before);
  });
});

// ---------------------------------------------------------------- a genuine --pricing

describe("a new creation with a genuine OPEN --pricing (§18.4, §18.6)", () => {
  it("created; the record's `pricing` is the check's block verbatim; the summary prints the pricing line", async () => {
    const w = await world();
    const want = await expected(w);
    const block = okBlock(want);
    const r = await run(w, w.argv());
    okRun(w, r);
    const rec = readJson(w.record());
    assert.equal(rec["state"], "seeded");
    assert.deepEqual(rec["pricing"], block);
    assert.equal((rec["pricing"] as Obj)["pricing_sha256"], sha256hex(w.text));
    assertPricingLine(w, r.all, sha256hex(w.text));
    if (want.ok) assert.equal(want.pricingSha256, sha256hex(w.text));
  });
  it("the pricing line is part of the summary, printed before the `yes` prompt", async () => {
    const w = await world();
    const seen: string[] = [];
    const at: { text: string | null } = { text: null };
    const tool = async (io: AdminIo): Promise<number> =>
      await runCreateMarket({
        ...io,
        stdout: (l) => {
          seen.push(l);
          io.stdout(l);
        },
        stderr: (l) => {
          seen.push(l);
          io.stderr(l);
        },
      });
    const r = await runTool(tool, w.argv(), {
      chain: w.chain,
      answers: ["yes"],
      onPrompt: () => {
        at.text = seen.join("\n");
      },
    });
    okRun(w, r);
    assert.ok(at.text !== null, "prompted");
    assertPricingLine(w, at.text, sha256hex(w.text));
  });
  it("with --owner-exception as well: created, the pricing recorded, `pricing` not in overrode", async () => {
    const w = await world();
    const block = okBlock(await expected(w));
    const r = await run(w, w.argv(["--owner-exception", REASON]));
    okRun(w, r);
    const rec = readJson(w.record());
    assert.deepEqual(rec["pricing"], block);
    const x = rec["owner_exception"] as Obj | undefined;
    if (x !== undefined && Array.isArray(x["overrode"]))
      assert.ok(!(x["overrode"] as unknown[]).includes("pricing"), JSON.stringify(x));
  });
  it("exactly 24 h old on the chain clock (rounded down to a whole second) is accepted", async () => {
    const w = await world();
    w.chain.now = secs(w.runAtMs + DAY_MS);
    const block = okBlock(await expected(w));
    const r = await run(w, w.argv());
    okRun(w, r);
    assert.deepEqual(readJson(w.record())["pricing"], block);
  });
  it("the pricing file and its raw bodies are left as they were", async () => {
    const w = await world();
    const before = filesUnder(join(w.e.records, "pricing"));
    const r = await run(w, w.argv());
    okRun(w, r);
    assert.deepEqual(filesUnder(join(w.e.records, "pricing")), before);
    assert.equal(readFileSync(w.path, "utf8"), w.text);
  });
});

// ---------------------------------------------------------------- failing checks: never overridable

interface Bad {
  label: string;
  /** Changes the world / chain; returns argv overrides and the reference-check overrides. */
  setup: (w: World) => {
    over?: Record<string, string | null>;
    want: Parameters<typeof expected>[1];
  };
}
const BAD: Bad[] = [
  {
    // A20.5: only the fair line or a fair-up line can open
    label: "a threshold that is not the fair line or a fair-up line (210 mm)",
    setup: (w) => {
      assert.ok(!(w.file.requested_mm ?? []).includes(210));
      assert.ok(
        !w.file.lines.some((l) => l.line_mm === 210 && l.why.some((x) => x.startsWith("fair"))),
      );
      return { over: { "--threshold-mm": "210" }, want: { thresholdMm: 210 } };
    },
  },
  {
    // A20.5: the requested line at its clamped opening (the pre-A20 genuine case) is information only
    label: "the requested line (200 mm) at its clamped opening",
    setup: (w) => {
      const l = w.file.lines.find((x) => x.line_mm === REQUESTED)!;
      assert.deepEqual(l.why, ["requested"]);
      return {
        over: { "--threshold-mm": String(REQUESTED), "--opening-p-bps": String(l.opening_bps) },
        want: { thresholdMm: REQUESTED, openingPBps: l.opening_bps },
      };
    },
  },
  {
    label: "an opening price 1 bp off the line's opening (5000 at the fair line, A20.5)",
    setup: (w) => {
      const o = w.opening < 7_000 ? w.opening + 1 : w.opening - 1;
      return { over: { "--opening-p-bps": String(o) }, want: { openingPBps: o } };
    },
  },
  {
    label: "stale: chain time 24 h + 1 s after run_at",
    setup: (w) => {
      w.chain.now = secs(w.runAtMs + DAY_MS) + 1n;
      return { want: {} };
    },
  },
  {
    label: "run after now: chain time 1 s before run_at",
    setup: (w) => {
      w.chain.now = secs(w.runAtMs - 1000);
      assert.ok(Number(w.chain.now) * 1000 < w.runAtMs);
      return { want: {} };
    },
  },
  {
    label: "another window (ends 2026-12-04 08:00, the pricing's ends 12-05)",
    setup: (w) => {
      const we = w.we - 86_400;
      return { over: { "--window-end": "2026-12-04 08:00" }, want: { windowEnd: we } };
    },
  },
  {
    label: "a pricing file outside <records-dir>/pricing/ (a byte copy)",
    setup: (w) => {
      const p = join(w.e.dir, "elsewhere", w.name);
      mkdirSync(dirname(p), { recursive: true });
      copyFileSync(w.path, p);
      return { over: { "--pricing": p }, want: { pricingPath: p } };
    },
  },
  {
    label: "a --pricing path that does not exist",
    setup: (w) => {
      const p = join(
        w.e.records,
        "pricing",
        "410-20261202T1700Z-20261205T1700Z-20261201T000000Z.json",
      );
      return { over: { "--pricing": p }, want: { pricingPath: p } };
    },
  },
  {
    label: "an edited pricing file (a trailing newline added: not canonical)",
    setup: (w) => {
      writeFileSync(w.path, `${w.text}\n`);
      return { want: {} };
    },
  },
];

describe("a --pricing that fails the check → exit 2 `refused: pricing: <reason>`, not overridable (§18.4)", () => {
  for (const b of BAD) {
    it(`${b.label}: refused; with --owner-exception still refused; on --dry-run the same refusal`, async () => {
      const w = await world();
      const s = b.setup(w);
      const reason = reasonOf(await expected(w, s.want));
      const frag = `refused: pricing: ${reason}`;
      const r1 = await run(w, w.argv([], s.over));
      refusedRun(w, r1, frag);
      const r2 = await run(w, w.argv(["--owner-exception", REASON], s.over));
      refusedRun(w, r2, frag);
      const before = filesUnder(w.e.records);
      const r3 = await run(w, w.argv([], s.over), { dry: true });
      assert.equal(r3.code, 2, r3.all);
      assert.ok(r3.all.includes(frag), `"${frag}" not in:\n${r3.all}`);
      assert.equal(w.chain.sends.length, 0);
      assert.deepEqual(filesUnder(w.e.records), before, "the dry run wrote nothing");
    });
  }
});

// ---------------------------------------------------------------- --dry-run

describe("--dry-run with --pricing (§18.4: runs the check, prints the line, writes nothing)", () => {
  it("genuine: exit 0, the pricing line printed, nothing sent, the records dir unchanged", async () => {
    const w = await world();
    const before = filesUnder(w.e.records);
    const r = await run(w, w.argv(), { dry: true });
    assert.equal(r.code, 0, r.all);
    assert.equal(w.chain.sends.length, 0);
    assertPricingLine(w, r.all, sha256hex(w.text));
    assert.deepEqual(filesUnder(w.e.records), before);
    assert.equal(existsSync(join(w.e.records, "markets")), false);
  });
  it("a dry run does not use the pricing up: a real run afterwards still creates the market with it", async () => {
    const w = await world();
    const d = await run(w, w.argv(), { dry: true });
    assert.equal(d.code, 0, d.all);
    const block = okBlock(await expected(w));
    const r = await run(w, w.argv());
    okRun(w, r);
    assert.deepEqual(readJson(w.record())["pricing"], block);
  });
});

// ---------------------------------------------------------------- nowMs = chain time

describe("nowMs is the chain clock × 1000, never wall time (§18.4)", () => {
  it("fresh on the chain (run_at + 1 h), 48 h stale on the wall clock → created, block written at chain time", async () => {
    const w = await world();
    const block = okBlock(await expected(w));
    const r = await run(w, w.argv(), { wallMs: w.runAtMs + 2 * DAY_MS });
    okRun(w, r);
    assert.deepEqual(readJson(w.record())["pricing"], block);
  });
  it("fresh on the chain, wall clock before run_at → created", async () => {
    const w = await world();
    const block = okBlock(await expected(w));
    const r = await run(w, w.argv(), { wallMs: w.runAtMs - DAY_MS });
    okRun(w, r);
    assert.deepEqual(readJson(w.record())["pricing"], block);
  });
  it("stale on the chain (24 h + 1 s), fresh on the wall clock (run_at + 1 h) → refused as stale", async () => {
    const w = await world();
    w.chain.now = secs(w.runAtMs + DAY_MS) + 1n;
    const reason = reasonOf(await expected(w));
    const r = await run(w, w.argv(), { wallMs: w.runAtMs + H_MS });
    refusedRun(w, r, `refused: pricing: ${reason}`);
  });
  it("chain before run_at, wall clock after it → refused (run after now)", async () => {
    const w = await world();
    w.chain.now = secs(w.runAtMs) - 60n;
    const reason = reasonOf(await expected(w));
    const r = await run(w, w.argv(), { wallMs: w.runAtMs + H_MS });
    refusedRun(w, r, `refused: pricing: ${reason}`);
  });
  it("the block's time fields follow the chain clock: two chain times give the blocks the check gives for each", async () => {
    const a = await world();
    a.chain.now = secs(a.runAtMs + H_MS);
    const ba = okBlock(await expected(a));
    const ra = await run(a, a.argv(), { wallMs: a.runAtMs + 5 * H_MS });
    okRun(a, ra);
    assert.deepEqual(readJson(a.record())["pricing"], ba);
    const b = await world();
    b.chain.now = secs(b.runAtMs + 3 * H_MS);
    const bb = okBlock(await expected(b));
    const rb = await run(b, b.argv(), { wallMs: b.runAtMs + 5 * H_MS });
    okRun(b, rb);
    assert.deepEqual(readJson(b.record())["pricing"], bb);
  });
});

// ---------------------------------------------------------------- resume

describe("a resume of the same creation skips the pricing check (§18.4)", () => {
  it("--pricing on a resume (now stale and already used) prints the resume line; only the seed runs; the record keeps its pricing", async () => {
    const w = await world();
    const block = okBlock(await expected(w));
    await half(w);
    const earlier = readJson(w.record())["pricing"];
    assert.deepEqual(earlier, block, "the created record holds the pricing");
    w.chain.now = secs(w.runAtMs + DAY_MS + H_MS); // > 24 h old, still before window_start
    const sends = w.chain.sends.length;
    const r = await run(w, w.argv());
    assert.equal(r.code, 0, r.all);
    assert.ok(r.all.includes(RESUME_LINE), `"${RESUME_LINE}" not in:\n${r.all}`);
    assert.ok(!r.all.includes("refused:"), r.all);
    assert.ok(!r.all.includes("pricing: OPEN at"), "no new pricing line on a resume");
    assert.equal(w.chain.sends.length, sends + 1);
    assert.deepEqual(w.chain.sends[w.chain.sends.length - 1]!.names, ["seed_liquidity"]);
    const rec = readJson(w.record());
    assert.equal(rec["state"], "seeded");
    assert.deepEqual(rec["pricing"], earlier);
  });
  it("a resume without --pricing is not refused as `no --pricing file`; the record keeps its pricing", async () => {
    const w = await world();
    await half(w);
    const earlier = readJson(w.record())["pricing"];
    const r = await run(w, w.argv([], { "--pricing": null }));
    assert.equal(r.code, 0, r.all);
    assert.ok(!r.all.includes("no --pricing file"), r.all);
    assert.ok(!r.all.includes(RESUME_LINE), "the resume line is for --pricing only");
    const rec = readJson(w.record());
    assert.equal(rec["state"], "seeded");
    assert.deepEqual(rec["pricing"], earlier);
  });
  it("a resume with --pricing naming another (even missing) file: ignored, the record keeps the first pricing", async () => {
    const w = await world();
    await half(w);
    const earlier = readJson(w.record())["pricing"];
    const missing = join(w.e.records, "pricing", "nope.json");
    const r = await run(w, w.argv([], { "--pricing": missing }));
    assert.equal(r.code, 0, r.all);
    assert.ok(r.all.includes(RESUME_LINE), r.all);
    assert.deepEqual(readJson(w.record())["pricing"], earlier);
  });
  it("a resume of a creation made with --owner-exception and no pricing: --pricing ignored, the record still has none", async () => {
    const w = await world();
    await half(w, ["--owner-exception", REASON], { "--pricing": null });
    assert.equal(Object.hasOwn(readJson(w.record()), "pricing"), false);
    const r = await run(w, w.argv());
    assert.equal(r.code, 0, r.all);
    assert.ok(r.all.includes(RESUME_LINE), r.all);
    const rec = readJson(w.record());
    assert.equal(rec["state"], "seeded");
    assert.equal(Object.hasOwn(rec, "pricing"), false);
  });
  it("a resume without a local record has no pricing", async () => {
    const w = await world();
    await half(w);
    rmSync(w.record());
    const r = await run(w, w.argv());
    assert.equal(r.code, 0, r.all);
    assert.ok(r.all.includes(RESUME_LINE), r.all);
    assert.equal(w.chain.getMarket(pdas.market(123n)[0]).status, "Trading");
    if (existsSync(w.record()))
      assert.equal(Object.hasOwn(readJson(w.record()), "pricing"), false, "no pricing invented");
  });
});

// ---------------------------------------------------------------- one pricing, one market

describe("one pricing, one market (docs/pricing.md A17.3; recordsDir = --records-dir)", () => {
  it("after market 123's record holds the pricing, a new creation (market 124) with the same file is refused", async () => {
    const w = await world();
    okRun(w, await run(w, w.argv()));
    assert.ok(readJson(w.record())["pricing"] !== undefined);
    // a fresh chain without market 123 (so step 11 sees no overlap): only the records dir remembers it
    const c2 = new FakeChain(chainConfig(roles, { next_market_id: 124n }), w.chain.now);
    c2.tokens.set(ataOf(ADMIN, roles.usdcMint).toBase58(), 100_000_000n);
    c2.sol.set(ADMIN.toBase58(), 1_000_000_000n);
    const w2: World = { ...w, chain: c2 };
    const frag = "refused: pricing: pricing already used by market 123";
    refusedRun(w2, await run(w2, w2.argv(), { chain: c2 }), frag, 124);
    refusedRun(w2, await run(w2, w2.argv(["--owner-exception", REASON]), { chain: c2 }), frag, 124);
  });
  it("a market-7 record given the pricing by the tool's `attach` → refused `pricing already used by market 7`", async () => {
    const w = await world();
    mkdirSync(join(w.e.records, "markets"), { recursive: true });
    writeFileSync(
      join(w.e.records, "markets", "7.json"),
      jsonText(
        marketRecord({
          id: 7,
          ws: w.ws * 1000,
          we: w.we * 1000,
          writtenAt: new Date(w.runAtMs + 1_800_000).toISOString(),
        }),
      ),
    );
    const ar = await runCli(
      [
        "attach",
        "--market",
        "7",
        "--pricing",
        w.path,
        "--records",
        w.e.records,
        "--table",
        w.e.table,
        "--sources",
        w.e.sources,
      ],
      { nowMs: w.runAtMs + 1_800_000 },
    );
    assert.equal(ar.code, 0, ar.all);
    const frag = "refused: pricing: pricing already used by market 7";
    refusedRun(w, await run(w, w.argv()), frag);
    refusedRun(w, await run(w, w.argv(["--owner-exception", REASON])), frag);
  });
});

// ---------------------------------------------------------------- the table path is fixed

describe("the factor table is the repo's data/factors.json, never a flag, env or the cwd (§18.4)", () => {
  for (const flag of ["--pricing-table", "--table", "--table-paths", "--tables"]) {
    it(`${flag} <path> is an unknown flag: exit 2, nothing sent`, async () => {
      const w = await world();
      const r = await run(w, w.argv([flag, DATA_FACTORS]), { dry: true });
      assert.equal(r.code, 2, r.all);
      refusedLine(r);
      assert.equal(w.chain.sends.length, 0);
      assert.ok(!r.all.includes("pricing: OPEN at"), "refused at the flags, before the check");
    });
  }
  it("--pricing without a value is refused (exit 2)", async () => {
    const w = await world();
    const argv = w.argv([], { "--pricing": null });
    const r = await run(w, [...argv, "--pricing"], { dry: true });
    assert.equal(r.code, 2, r.all);
    assert.equal(w.chain.sends.length, 0);
  });
  it("a pricing made against a self-made table (its sha matches that table) is refused; not overridable", async () => {
    const w = await world({ history: selfMadeHistory() });
    assert.notEqual(w.file.table.sha256, sha256hex(readFileSync(DATA_FACTORS)));
    assert.equal(w.file.table.sha256, sha256hex(w.e.tableBytes));
    // the file is otherwise genuine: the check passes when handed the self-made table
    const own = await checkPricingForCreate(
      {
        pricingPath: w.path,
        recordsDir: w.e.records,
        sourcesPath: w.e.sources,
        tablePaths: [w.e.table],
      },
      {
        sourceId: SOURCE,
        windowStart: w.ws,
        windowEnd: w.we,
        thresholdMm: THRESHOLD,
        openingPBps: w.opening,
        nowMs: Number(w.chain.now) * 1000,
      },
    );
    okBlock(own);
    const frag = `refused: pricing: ${reasonOf(await expected(w))}`;
    refusedRun(w, await run(w, w.argv()), frag);
    refusedRun(w, await run(w, w.argv(["--owner-exception", REASON])), frag);
  });
  it("…also when the working directory holds the self-made table (and its history) at repo-like paths", async () => {
    const w = await world({ history: selfMadeHistory() });
    const cwd = makeTmpDir("admin-create-pricing-cwd");
    for (const rel of [
      join("oracle", "tools", "opening-odds", "data"),
      join("tools", "opening-odds", "data"),
      "data",
      ".",
    ]) {
      const d = join(cwd, rel);
      mkdirSync(d, { recursive: true });
      copyFileSync(w.e.table, join(d, "factors.json"));
      copyFileSync(w.e.history, join(d, "history.json"));
    }
    const frag = `refused: pricing: ${reasonOf(await expected(w))}`;
    const old = process.cwd();
    process.chdir(cwd);
    try {
      refusedRun(w, await run(w, w.argv()), frag);
    } finally {
      process.chdir(old);
    }
  });
});

// ---------------------------------------------------------------- A18: sourcesPath is the --sources create-market loads

/**
 * A copy B of world `w`'s sources file (another directory, its own matching lock) whose entry 410 differs from the
 * one the pricing was made with, in a way that matters to the market (`change`).
 */
function sourcesCopy(w: World, label: string, change: (e: Obj) => void): string {
  const doc = parseYaml(readFileSync(w.e.sources, "utf8")) as { version?: number; sources: Obj[] };
  const e = doc.sources.find((x) => x["id"] === SOURCE);
  assert.ok(e !== undefined);
  change(e);
  const dir = join(w.e.dir, `sources-${label}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "sources.yaml"), stringifyYaml(doc));
  writeFileSync(join(dir, "sources.lock.json"), JSON.stringify(lockOf(doc)));
  return join(dir, "sources.yaml");
}
const A18_CHANGES: [string, (e: Obj) => void][] = [
  [
    "depth_floor_mm 10 (A has none: 20)",
    (e) => {
      assert.equal(e["depth_floor_mm"] ?? 20, 20, "fixture entry 410 is a v4 (20 mm) entry");
      e["depth_floor_mm"] = 10;
    },
  ],
  [
    "station elevation_m 458 (A: 457; named in the rules text and the pricing's station)",
    (e) => {
      const st = e["station"] as Obj;
      assert.equal(st["elevation_m"], 457);
      st["elevation_m"] = 458;
    },
  ],
  [
    "max_hs_mm 5000 (A: 6000; the pricing's station check)",
    (e) => {
      assert.equal(e["max_hs_mm"], 6000);
      e["max_hs_mm"] = 5000;
    },
  ],
];

describe("A18: the check reads the exact --sources file create-market loads (never the default or a copy)", () => {
  it("with --sources A (the file the pricing was made with) the same pricing passes", async () => {
    const w = await world();
    const block = okBlock(await expected(w));
    okRun(w, await run(w, w.argv()));
    assert.deepEqual(readJson(w.record())["pricing"], block);
  });
  for (const [label, change] of A18_CHANGES) {
    it(`--sources B, a copy whose entry 410 has ${label}: refused \`refused: pricing: …\`, nothing sent`, async () => {
      const w = await world();
      const b = sourcesCopy(w, label.replace(/[^a-z0-9]+/gi, "-"), change);
      assert.notEqual(readFileSync(b, "utf8"), readFileSync(w.e.sources, "utf8"));
      // the check itself, handed B, must refuse (else no create-market wiring could tell A from B)
      const direct = await checkPricingForCreate(
        {
          pricingPath: w.path,
          recordsDir: w.e.records,
          sourcesPath: b,
          tablePaths: [DATA_FACTORS],
        },
        {
          sourceId: SOURCE,
          windowStart: w.ws,
          windowEnd: w.we,
          thresholdMm: THRESHOLD,
          openingPBps: w.opening,
          nowMs: Number(w.chain.now) * 1000,
        },
      );
      assert.equal(
        direct.ok,
        false,
        "checkPricingForCreate(sourcesPath: B) passes: the check does not bind the source entry",
      );
      // B loads for create-market (a dry run without --pricing, with the exception, goes through)
      const probe = await run(
        w,
        w.argv(["--owner-exception", REASON], { "--sources": b, "--pricing": null }),
        { dry: true },
      );
      assert.equal(probe.code, 0, `B must be a loadable sources file:\n${probe.all}`);
      const r = await run(w, w.argv([], { "--sources": b }));
      refusedRun(w, r, "refused: pricing: ");
      const r2 = await run(w, w.argv(["--owner-exception", REASON], { "--sources": b }));
      refusedRun(w, r2, "refused: pricing: ");
      const r3 = await run(w, w.argv([], { "--sources": b }), { dry: true });
      assert.equal(r3.code, 2, r3.all);
      assert.ok(r3.all.includes("refused: pricing: "), r3.all);
      assert.ok(!r3.all.includes("pricing: OPEN at"), r3.all);
    });
  }
});

// ---------------------------------------------------------------- review regressions

/** A fresh fake chain (e.g. after a localnet reset): no markets, next id 123, same clock as `w`. */
function freshChain(w: World): FakeChain {
  const c = new FakeChain(chainConfig(roles), w.chain.now);
  c.tokens.set(ataOf(ADMIN, roles.usdcMint).toBase58(), 100_000_000n);
  c.sol.set(ADMIN.toBase58(), 1_000_000_000n);
  return c;
}

describe("review: a stale markets/123.json from an earlier chain never lends its pricing to a new market 123", () => {
  /** Market 123 created with the pricing; then the chain is reset (the record stays). */
  async function stale(): Promise<{ w: World; c: FakeChain }> {
    const w = await world();
    okRun(w, await run(w, w.argv()));
    assert.ok(Object.hasOwn(readJson(w.record()), "pricing"), "the old record holds a pricing");
    return { w, c: freshChain(w) };
  }
  it("localnet, no --pricing: new market 123 created; its record has no `pricing` key", async () => {
    const { w, c } = await stale();
    const w2: World = { ...w, chain: c };
    const r = await run(w2, w2.argv([], { "--pricing": null }), { chain: c });
    okRun(w2, r, c);
    assert.equal(c.getMarket(pdas.market(123n)[0]).status, "Trading");
    const rec = readJson(w.record());
    assert.equal(rec["state"], "seeded");
    assert.equal(
      Object.hasOwn(rec, "pricing"),
      false,
      "the stale record's pricing was carried over",
    );
  });
  it("devnet, no --pricing, --owner-exception: new market 123 created; no `pricing` key; overrode ∋ pricing", async () => {
    const { w, c } = await stale();
    const w2: World = { ...w, chain: c };
    const r = await run(
      w2,
      w2.argv(["--owner-exception", REASON], { "--pricing": null, "--config": w.cfgDevnet }),
      { chain: c, devnet: true },
    );
    okRun(w2, r, c);
    const rec = readJson(w.record());
    assert.equal(rec["state"], "seeded");
    assert.equal(
      Object.hasOwn(rec, "pricing"),
      false,
      "the stale record's pricing was carried over",
    );
    const x = rec["owner_exception"] as Obj;
    assert.ok((x["overrode"] as unknown[]).includes("pricing"), JSON.stringify(x));
  });
});

describe("review: a failing --pricing refuses before the selection limits print an override", () => {
  const OVERRIDING = "owner exception: overriding:";
  /** An open market on the same source 410 (a later, non-overlapping window): a same-source spacing failure. */
  function sameSourceOpen(w: World): void {
    w.chain.putMarket(
      makeMarket({
        market_id: 90n,
        source_id: SOURCE,
        resort: "Alyeska",
        window_start: BigInt(w.ws) + 30n * 86_400n,
        window_end: BigInt(w.we) + 30n * 86_400n,
        status: "Trading",
      }),
    );
  }
  it("control: the same setup with a genuine --pricing and --owner-exception is created and prints the override", async () => {
    const w = await world();
    sameSourceOpen(w);
    const block = okBlock(await expected(w));
    const r = await run(w, w.argv(["--owner-exception", REASON]));
    okRun(w, r);
    assert.ok(
      r.all.includes(OVERRIDING),
      `the selection failure is not overridden:
${r.all}`,
    );
    const rec = readJson(w.record());
    assert.deepEqual(rec["pricing"], block);
    assert.ok(((rec["owner_exception"] as Obj)["overrode"] as unknown[]).length > 0);
  });
  it("…and with a stale --pricing: exit 2 `refused: pricing: …`, no override line, nothing sent", async () => {
    const w = await world();
    sameSourceOpen(w);
    w.chain.now = secs(w.runAtMs + DAY_MS) + 1n;
    const frag = `refused: pricing: ${reasonOf(await expected(w))}`;
    const r = await run(w, w.argv(["--owner-exception", REASON]));
    refusedRun(w, r, frag);
    assert.ok(
      !r.all.includes(OVERRIDING),
      `an override was printed before the refusal:
${r.all}`,
    );
    const d = await run(w, w.argv(["--owner-exception", REASON]), { dry: true });
    assert.equal(d.code, 2, d.all);
    assert.ok(d.all.includes(frag), d.all);
    assert.ok(!d.all.includes(OVERRIDING), d.all);
  });
});
