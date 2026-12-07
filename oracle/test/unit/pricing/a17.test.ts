// docs/pricing.md §11.14 A17 regression tests (create-check hardening): the table found by sha must
// pass the A2 pin; every path opened must be a regular file (no symlink, no FIFO; never hangs); one
// pricing file serves one market. Pricing files and the market-7 record come from the tool's `price`
// and `attach`. A17.4: only the canonical serialisation is accepted, and reuse is matched by sha or
// by name, and (A17.5) by any shared forecast response. The FIFO/symlink cases run the check in a child process with a timeout, so a blocking
// open cannot hang the test run.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  H,
  TOOL_DIR,
  alyeska,
  assertRefused,
  isAscii,
  jsonText,
  makeEnv,
  marketRecord,
  pricingFile,
  refFairOfFile,
  pricingName,
  runCli,
  runPrice,
  sha256hex,
  wsMs,
  weMs,
  type Env,
  type PricingFile,
} from "../../helpers/pricing.ts";
import { CHAIN_FLAGS, mirrorChain, moveOnChain } from "../../helpers/pricing-chain.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";

interface Want {
  sourceId: number;
  windowStart: number;
  windowEnd: number;
  thresholdMm: number;
  openingPBps: number;
  nowMs: number;
}
interface Inp {
  pricingPath: string;
  recordsDir: string;
  sourcesPath?: string;
  tablePaths?: string[];
}
type CheckResult =
  | { ok: true; block: Record<string, unknown>; pricingSha256: string }
  | { ok: false; reason: string };
const CREATE_CHECK = join(TOOL_DIR, "create-check.ts");
const check = async (inp: Inp, want: Want): Promise<CheckResult> =>
  await (
    (await import("../../../tools/opening-odds/create-check.ts")) as {
      checkPricingForCreate: (inp: Inp, want: Want) => CheckResult | Promise<CheckResult>;
    }
  ).checkPricingForCreate(inp, want);

/**
 * Runs the check in a child process (killed after 20 s), so a FIFO opened synchronously cannot block
 * this process. Returns the result, or `"timeout"`.
 */
function checkIsolated(inp: Inp, want: Want): CheckResult | "timeout" {
  const d = makeTmpDir("a17-run");
  const script = join(d, "run.ts");
  writeFileSync(
    script,
    [
      `const m = (await import(${JSON.stringify(CREATE_CHECK)})) as {`,
      "  checkPricingForCreate: (a: unknown, b: unknown) => unknown;",
      "};",
      "const [inp, want] = JSON.parse(process.argv[2] ?? '[]') as [unknown, unknown];",
      "const r = await m.checkPricingForCreate(inp, want);",
      "process.stdout.write(JSON.stringify(r));",
      "",
    ].join(String.fromCharCode(10)),
  );
  const r = spawnSync(process.execPath, [script, JSON.stringify([inp, want])], {
    timeout: 20_000,
    encoding: "utf8",
    killSignal: "SIGKILL",
  });
  if (r.error !== undefined && (r.error as NodeJS.ErrnoException).code === "ETIMEDOUT")
    return "timeout";
  if (r.signal === "SIGKILL") return "timeout";
  assert.equal(r.status, 0, `child failed: ${r.stderr}`);
  return JSON.parse(r.stdout) as CheckResult;
}

interface Genuine {
  e: Env;
  path: string;
  text: string;
  file: PricingFile;
  inp: Inp;
  want: Want;
}
/** A genuine OPEN Alyeska pricing (tool `price`, --line-cm 20) and the matching create inputs. */
async function genuine(): Promise<Genuine> {
  const sc = alyeska();
  const e = makeEnv();
  const r = await runPrice(e, sc, ["--line-cm", "20"]);
  assert.equal(r.code, 0, r.all);
  const p = pricingFile(e);
  // §11.14 A20.5: a new market opens at the fair line at 5000 bps
  const fair = refFairOfFile(p.json).fair_mm;
  return {
    e,
    path: p.path,
    text: p.text,
    file: p.json,
    inp: {
      pricingPath: p.path,
      recordsDir: e.records,
      sourcesPath: e.sources,
      tablePaths: [e.table],
    },
    want: {
      sourceId: 410,
      windowStart: wsMs(sc) / 1000,
      windowEnd: weMs(sc) / 1000,
      thresholdMm: fair,
      openingPBps: 5000,
      nowMs: Date.parse(p.json.run_at) + H,
    },
  };
}
function notOk(res: CheckResult | "timeout", frag: string): void {
  assert.notEqual(res, "timeout", "the check hung (killed after 20 s)");
  if (res === "timeout") return;
  if (res.ok) assert.fail(`ok: true, want ok: false (${frag})`);
  assert.ok(res.reason.includes(frag), `"${frag}" not in: ${res.reason}`);
  assert.ok(isAscii(res.reason) && res.reason.length <= 200, res.reason);
}

describe("A17: create-check hardening", () => {
  it("the genuine case still passes (an unreadable unrelated record is ignored)", async () => {
    const g = await genuine();
    mkdirSync(join(g.e.records, "markets"), { recursive: true });
    writeFileSync(join(g.e.records, "markets", "9.json"), "{ not json");
    const res = await check(g.inp, g.want);
    if (!res.ok) assert.fail(res.reason);
  });
  it("A17.1: a self-made history beside the table (table no longer its fit) → `table is not fit(history)`", async () => {
    const g = await genuine();
    // the table's sha still matches the pricing file; the history beside it was replaced
    const h = JSON.parse(g.e.historyBytes.toString("utf8")) as { rows: { obs_mm: number }[] };
    h.rows[0]!.obs_mm += 1;
    writeFileSync(g.e.history, jsonText(h));
    notOk(await check(g.inp, g.want), "table is not fit(history): ");
  });
  it("A17.1: a table copied elsewhere with no history beside it → refused", async () => {
    const g = await genuine();
    const alone = join(g.e.dir, "alone");
    mkdirSync(alone);
    copyFileSync(g.e.table, join(alone, "factors.json"));
    const res = await check({ ...g.inp, tablePaths: [join(alone, "factors.json")] }, g.want);
    assert.equal(res.ok, false, JSON.stringify(res).slice(0, 200));
  });
  it("A17.2: a symlinked table → `not a regular file`, without hanging", async () => {
    const g = await genuine();
    const other = join(g.e.dir, "other");
    mkdirSync(other);
    copyFileSync(g.e.history, join(other, "history.json"));
    symlinkSync(g.e.table, join(other, "factors.json"));
    notOk(
      checkIsolated({ ...g.inp, tablePaths: [join(other, "factors.json")] }, g.want),
      "not a regular file",
    );
  });
  it(
    "A17.2: a FIFO as the table → `not a regular file`, without hanging",
    { skip: spawnSync("mkfifo", ["--version"]).error !== undefined ? "no mkfifo here" : false },
    async () => {
      const g = await genuine();
      const other = join(g.e.dir, "fifo");
      mkdirSync(other);
      copyFileSync(g.e.history, join(other, "history.json"));
      const made = spawnSync("mkfifo", [join(other, "factors.json")]);
      assert.equal(made.status, 0, String(made.stderr));
      notOk(
        checkIsolated({ ...g.inp, tablePaths: [join(other, "factors.json")] }, g.want),
        "not a regular file",
      );
    },
  );
  it(
    "A17.2: a FIFO as a raw body → refused without hanging",
    { skip: spawnSync("mkfifo", ["--version"]).error !== undefined ? "no mkfifo here" : false },
    async () => {
      const g = await genuine();
      const raw = join(g.e.records, "pricing", "raw", g.file.responses[0]!.sha256);
      rmSync(raw);
      assert.equal(spawnSync("mkfifo", [raw]).status, 0);
      notOk(checkIsolated(g.inp, g.want), "not a regular file");
    },
  );
  it("A17.2: a symlinked pricing file, raw body or sources file → refused", async () => {
    const g = await genuine();
    // raw body: a symlink to a byte-equal copy
    const raw = join(g.e.records, "pricing", "raw", g.file.responses[1]!.sha256);
    const copy = join(g.e.dir, "raw-copy");
    copyFileSync(raw, copy);
    rmSync(raw);
    symlinkSync(copy, raw);
    notOk(checkIsolated(g.inp, g.want), "not a regular file");

    const g2 = await genuine();
    const srcDir = join(g2.e.dir, "src-link");
    mkdirSync(srcDir);
    symlinkSync(g2.e.sources, join(srcDir, "sources.yaml"));
    copyFileSync(join(g2.e.sources, "..", "sources.lock.json"), join(srcDir, "sources.lock.json"));
    notOk(
      checkIsolated({ ...g2.inp, sourcesPath: join(srcDir, "sources.yaml") }, g2.want),
      "not a regular file",
    );

    const g3 = await genuine();
    const moved = join(g3.e.dir, "moved.json");
    copyFileSync(g3.path, moved);
    rmSync(g3.path);
    symlinkSync(moved, g3.path);
    const res = checkIsolated(g3.inp, g3.want);
    assert.notEqual(res, "timeout");
    assert.equal((res as CheckResult).ok, false);
  });
  it("A17.3: a pricing file already attached to market 7 → `pricing already used by market 7`", async () => {
    const g = await genuine();
    mkdirSync(join(g.e.records, "markets"), { recursive: true });
    const record = marketRecord({
      id: 7,
      ws: g.want.windowStart * 1000,
      we: g.want.windowEnd * 1000,
      writtenAt: "2026-12-01T15:00:00.000Z",
    });
    writeFileSync(join(g.e.records, "markets", "7.json"), jsonText(record));
    const ar = await runCli(
      [
        "attach",
        "--market",
        "7",
        "--pricing",
        g.path,
        "--records",
        g.e.records,
        "--table",
        g.e.table,
        "--sources",
        g.e.sources,
      ],
      { nowMs: Date.parse(g.file.run_at) + 1800_000 },
    );
    assert.equal(ar.code, 0, ar.all);
    // also an unreadable other record, which is ignored
    writeFileSync(join(g.e.records, "markets", "8.json"), "{ not json");
    notOk(await check(g.inp, g.want), "pricing already used by market 7");
  });
  it("A17.3: a record holding a pricing block with another sha does not count", async () => {
    const g = await genuine();
    mkdirSync(join(g.e.records, "markets"), { recursive: true });
    writeFileSync(
      join(g.e.records, "markets", "7.json"),
      jsonText({
        ...marketRecord({
          id: 7,
          ws: g.want.windowStart * 1000,
          we: g.want.windowEnd * 1000,
          writtenAt: "2026-12-01T15:00:00.000Z",
        }),
        pricing: { pricing_sha256: "0".repeat(64) },
      }),
    );
    const res = await check(g.inp, g.want);
    if (!res.ok) assert.fail(res.reason);
  });
});

// ---------------------------------------------------------------- A17.4 canonical bytes, reuse by name

const CANON = "pricing file is not in canonical form";
/** Attaches the genuine file to market 7 with the tool's `attach`. */
async function attachTo7(g: Genuine): Promise<string> {
  mkdirSync(join(g.e.records, "markets"), { recursive: true });
  const recordPath = join(g.e.records, "markets", "7.json");
  writeFileSync(
    recordPath,
    jsonText(
      marketRecord({
        id: 7,
        ws: g.want.windowStart * 1000,
        we: g.want.windowEnd * 1000,
        writtenAt: "2026-12-01T15:00:00.000Z",
        rulesHash: "cd".repeat(32),
      }),
    ),
  );
  const ar = await runCli(
    [
      "attach",
      "--market",
      "7",
      "--pricing",
      g.path,
      "--records",
      g.e.records,
      "--table",
      g.e.table,
      "--sources",
      g.e.sources,
    ],
    { nowMs: Date.parse(g.file.run_at) + 1800_000 },
  );
  assert.equal(ar.code, 0, ar.all);
  return recordPath;
}
const minified = (text: string) => JSON.stringify(JSON.parse(text));

describe("A17.4: canonical bytes and reuse by name", () => {
  it("after market 7 holds the file: + trailing newline, or minified → `not in canonical form`", async () => {
    const g = await genuine();
    await attachTo7(g);
    writeFileSync(g.path, `${g.text}\n`);
    notOk(await check(g.inp, g.want), CANON);
    writeFileSync(g.path, minified(g.text));
    notOk(await check(g.inp, g.want), CANON);
  });
  it("a byte-identical copy under the same name → already used by market 7", async () => {
    const g = await genuine();
    await attachTo7(g);
    rmSync(g.path);
    writeFileSync(g.path, g.text);
    notOk(await check(g.inp, g.want), "pricing already used by market 7");
  });
  it("a record whose block names the same pricing_file (another sha) → already used", async () => {
    const g = await genuine();
    const recordPath = await attachTo7(g);
    const rec = JSON.parse(readFileSync(recordPath, "utf8")) as Record<
      string,
      Record<string, unknown>
    >;
    rec["pricing"]!["pricing_sha256"] = "0".repeat(64);
    writeFileSync(recordPath, jsonText(rec));
    notOk(await check(g.inp, g.want), "pricing already used by market 7");
  });
  it("a non-canonical file is still refused when no market holds it (create-check)", async () => {
    const g = await genuine();
    writeFileSync(g.path, minified(g.text));
    notOk(await check(g.inp, g.want), CANON);
  });
  it("attach refuses a non-canonical file (trailing newline, minified)", async () => {
    for (const edit of [(t: string) => `${t}\n`, minified]) {
      const g = await genuine();
      writeFileSync(g.path, edit(g.text));
      mkdirSync(join(g.e.records, "markets"), { recursive: true });
      const recordPath = join(g.e.records, "markets", "7.json");
      const record = marketRecord({
        id: 7,
        ws: g.want.windowStart * 1000,
        we: g.want.windowEnd * 1000,
        writtenAt: "2026-12-01T15:00:00.000Z",
      });
      writeFileSync(recordPath, jsonText(record));
      const r = await runCli(
        [
          "attach",
          "--market",
          "7",
          "--pricing",
          g.path,
          "--records",
          g.e.records,
          "--table",
          g.e.table,
          "--sources",
          g.e.sources,
        ],
        { nowMs: Date.parse(g.file.run_at) + 1800_000 },
      );
      assertRefused(r, CANON);
      assert.equal(readFileSync(recordPath, "utf8"), jsonText(record));
    }
  });
  it("learn skips a market whose pricing file (and block sha) were rewritten minified", async () => {
    const g = await genuine();
    const recordPath = await attachTo7(g);
    mkdirSync(join(g.e.records, "settlements"), { recursive: true });
    // A19: the record points at the market's PDA on devnet (learn reads the result from the chain)
    const record = moveOnChain(recordPath);
    writeFileSync(
      join(g.e.records, "settlements", "7.json"),
      jsonText({
        kind: "pow.settle-manual/1",
        cluster: record["cluster"],
        program_id: record["program_id"],
        market: record["market"],
        market_id: "7",
        state: "landed",
        rules_version: "v4",
        rules_hash: "cd".repeat(32),
        outcome: "YES",
        threshold_mm: 200,
        value_mm: 300,
        observed_until: String(g.want.windowEnd),
        nonce: "1",
        days: [],
        series_text: "",
        raw_data_hash: "00".repeat(32),
        evidence: [],
        signers: ["SignerA", "SignerB"],
        fee_payer: "Keeper",
        tx: "SigSettle",
        dispute_deadline: String(Date.UTC(2026, 11, 20) / 1000),
        written_at: "2026-12-10T00:00:00.000Z",
      }),
    );
    const learnOnce = async (name: string) => {
      const out = join(g.e.dir, name);
      mkdirSync(out);
      const r = await runCli(
        [
          "learn",
          "--records",
          g.e.records,
          "--history",
          g.e.history,
          "--table",
          g.e.table,
          "--sources",
          g.e.sources,
          "--out-dir",
          out,
          ...CHAIN_FLAGS,
        ],
        // A19: the chain mirrors the settle-manual record (settled by hand, the record agreeing)
        { nowMs: Date.UTC(2026, 11, 21), chain: await mirrorChain(g.e.records) },
      );
      assert.equal(r.code, 0, r.all);
      const rows = (
        JSON.parse(readFileSync(join(out, "history.json"), "utf8")) as {
          rows: { origin: string }[];
        }
      ).rows.filter((x) => x.origin === "market:7");
      return { r, rows };
    };
    // helper check: the canonical file is learned
    assert.equal((await learnOnce("o1")).rows.length, 1);
    const text = minified(g.text);
    writeFileSync(g.path, text);
    const rec = JSON.parse(readFileSync(recordPath, "utf8")) as Record<
      string,
      Record<string, unknown>
    >;
    rec["pricing"]!["pricing_sha256"] = sha256hex(text);
    writeFileSync(recordPath, jsonText(rec));
    const { r, rows } = await learnOnce("o2");
    assert.deepEqual(rows, []);
    assert.ok(r.all.includes(CANON), r.all);
  });
});

// ---------------------------------------------------------------- A17.5 reuse by forecast responses

/** The file's forecast (deterministic + ensemble) response hashes, in file order, from the URLs. */
const forecastShas = (p: PricingFile): string[] =>
  p.responses
    .filter((r) => /(^|\.)open-meteo\.com$/.test(new URL(r.url).hostname))
    .map((r) => r.sha256);
/**
 * A17.5 pins `responses_sha256` to the forecast responses in file order; §11.3.2 had all responses (the
 * forecasts come first, then the station). Either reading keeps the forecast hashes as the prefix.
 */
function assertResponsesSha(block: Record<string, unknown>, p: PricingFile): void {
  const got = block["responses_sha256"];
  assert.ok(Array.isArray(got), "responses_sha256 listed");
  const f = forecastShas(p);
  assert.equal(f.length, 5, "helper: 1 deterministic + 4 ensemble responses");
  assert.deepEqual((got as string[]).slice(0, 5), f);
  assert.ok(
    JSON.stringify(got) === JSON.stringify(f) ||
      JSON.stringify(got) === JSON.stringify(p.responses.map((r) => r.sha256)),
    JSON.stringify(got),
  );
}

describe("A17.5: reuse by forecast responses", () => {
  it("after market 7 holds a pricing: a copy with run_at + 1 s, renamed to match → already used", async () => {
    const g = await genuine();
    await attachTo7(g);
    const copy = JSON.parse(g.text) as PricingFile;
    const runAt = Date.parse(copy.run_at) + 1000;
    copy.run_at = `${new Date(runAt).toISOString().slice(0, 19)}Z`;
    const name = pricingName(410, g.want.windowStart * 1000, g.want.windowEnd * 1000, runAt);
    const path = join(g.e.records, "pricing", name);
    assert.notEqual(path, g.path);
    writeFileSync(path, jsonText(copy));
    notOk(
      await check({ ...g.inp, pricingPath: path }, { ...g.want, nowMs: runAt + H }),
      "pricing already used by market 7",
    );
  });
  it("a genuinely different pricing (another window, same station body) passes", async () => {
    const g = await genuine();
    await attachTo7(g);
    const sc2 = alyeska({ wsLocal: "2026-12-03 08:00", weLocal: "2026-12-06 08:00" });
    const r = await runPrice(g.e, sc2, ["--line-cm", "20"]);
    assert.equal(r.code, 0, r.all);
    const runAt = Math.floor(sc2.nowMs / 1000) * 1000;
    const path = join(g.e.records, "pricing", pricingName(410, wsMs(sc2), weMs(sc2), runAt));
    const p2 = JSON.parse(readFileSync(path, "utf8")) as PricingFile;
    assert.equal(
      forecastShas(p2).filter((s) => forecastShas(g.file).includes(s)).length,
      0,
      "helper: no forecast body in common",
    );
    const res = await check(
      { ...g.inp, pricingPath: path },
      {
        ...g.want,
        windowStart: wsMs(sc2) / 1000,
        windowEnd: weMs(sc2) / 1000,
        thresholdMm: refFairOfFile(p2).fair_mm,
        openingPBps: 5000,
        nowMs: runAt + H,
      },
    );
    if (!res.ok) assert.fail(res.reason);
    assertResponsesSha(res.block, p2);
  });
  it("the block lists responses_sha256: the file's forecast response hashes in file order", async () => {
    const g = await genuine();
    const res = await check(g.inp, g.want);
    if (!res.ok) assert.fail(res.reason);
    assertResponsesSha(res.block, g.file);
    const recordPath = await attachTo7(g);
    const rec = JSON.parse(readFileSync(recordPath, "utf8")) as {
      pricing: Record<string, unknown>;
    };
    assertResponsesSha(rec.pricing, g.file);
  });
});
