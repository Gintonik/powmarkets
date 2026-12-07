// docs/pricing.md §11.3.2, §11.4.9 and §11.10 test 16: `attach` copies a pricing into the market
// record as its new last key `pricing`. PO4 (recompute), PO10 (never replaces or changes other keys),
// PO11 (run_at ≤ written_at ≤ run_at + 24 h), PO3 (writes only markets/<id>.json), and the §11.14
// amendments A3 (attach re-derives: table by sha, raw bodies, factor, F, band, lead, decision, name)
// and A6 (no symlinked directories). Since A2/A3 the pricing file and its raw bodies are made by the
// tool's own `price` (its exact schema position of history_sha256 is not specified); every expected
// attach block is still computed independently from the file contents (refAttachBlock).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  alyeska,
  assertRefused,
  detSeries,
  filesUnder,
  jsonText,
  lineFromFile,
  makeEnv,
  marketRecord,
  h8,
  pricingFile,
  r4,
  refAttachBlock,
  runCli,
  runPrice,
  sha256hex,
  wsMs,
  weMs,
  type Env,
  type PricingFile,
  type RunResult,
  type Scenario,
} from "../../helpers/pricing.ts";

const NOW = Date.UTC(2026, 11, 1, 15, 2, 11, 500);
const ATTACHED_AT = "2026-12-01T15:02:11Z";
const RUN_AT = "2026-12-01T14:45:07Z";

interface Setup {
  e: Env;
  file: PricingFile;
  text: string;
  name: string;
  path: string;
  recordPath: string;
  record: Record<string, unknown>;
}
async function setup(
  o: {
    sc?: Scenario;
    record?: Partial<Parameters<typeof marketRecord>[0]>;
    edit?: (p: PricingFile) => void;
  } = {},
): Promise<Setup> {
  const sc = o.sc ?? alyeska();
  const e = makeEnv();
  const pr = await runPrice(e, sc);
  assert.ok(pr.code === 0 || pr.code === 3, `price failed:\n${pr.all}`);
  const p = pricingFile(e);
  const file = p.json;
  o.edit?.(file);
  const text = jsonText(file);
  mkdirSync(join(e.records, "markets"), { recursive: true });
  const path = p.path;
  writeFileSync(path, text);
  const record = marketRecord({
    id: 2,
    ws: wsMs(sc),
    we: weMs(sc),
    writtenAt: "2026-12-01T15:00:00.000Z",
    ...o.record,
  });
  const recordPath = join(e.records, "markets", "2.json");
  writeFileSync(recordPath, jsonText(record));
  return { e, file, text, name: p.name, path, recordPath, record };
}
const attach = (
  s: Setup,
  extra: string[] = [],
  nowMs = NOW,
  pricing = s.path,
): Promise<RunResult> =>
  runCli(
    [
      "attach",
      "--market",
      "2",
      "--pricing",
      pricing,
      "--records",
      s.e.records,
      "--table",
      s.e.table,
      ...extra,
    ],
    { nowMs },
  );
const expected = (s: Setup): Record<string, unknown> => ({
  ...s.record,
  pricing: refAttachBlock(s.file, s.text, `pricing/${s.name}`, s.record, ATTACHED_AT),
});
const recordText = (s: Setup) => readFileSync(s.recordPath, "utf8");
async function refusedAttach(s: Setup, frag: string, r?: RunResult): Promise<string> {
  const before = recordText(s);
  const res = r ?? (await attach(s));
  const line = assertRefused(res, frag);
  assert.equal(recordText(s), before, "record untouched");
  assert.equal(res.net.reqs.length, 0, "attach uses no network");
  return line;
}

describe("test 16: attach", () => {
  it("adds `pricing` as the last key; every other key unchanged; block as §11.3.2", async () => {
    const s = await setup();
    const r = await attach(s);
    assert.equal(r.code, 0, r.all);
    const got = JSON.parse(recordText(s)) as Record<string, unknown>;
    const want = expected(s);
    assert.deepEqual(Object.keys(got), [...Object.keys(s.record), "pricing"]);
    assert.deepEqual(got, want);
    assert.equal(recordText(s), jsonText(want), "2-space JSON + newline");
    const block = got["pricing"] as Record<string, unknown>;
    assert.deepEqual(Object.keys(block), Object.keys(want["pricing"] as object));
    assert.equal(block["run_at"], RUN_AT);
    assert.equal(block["attached_at"], ATTACHED_AT);
    assert.equal(block["pricing_sha256"], sha256hex(s.text));
    assert.equal(r.net.reqs.length, 0);
  });
  it("PO3: attach writes only markets/<id>.json", async () => {
    const s = await setup();
    const before = filesUnder(s.e.dir).map((f) => [f, sha256hex(readFileSync(join(s.e.dir, f)))]);
    assert.equal((await attach(s)).code, 0);
    const after = new Map(
      filesUnder(s.e.dir).map((f) => [f, sha256hex(readFileSync(join(s.e.dir, f)))]),
    );
    assert.equal(after.size, before.length);
    for (const [f, h] of before)
      if (f !== "records/markets/2.json") assert.equal(after.get(f!), h, f);
  });
  it("rerun → `already attached (identical)`, exit 0, file bytes unchanged (attached_at ignored)", async () => {
    const s = await setup();
    assert.equal((await attach(s)).code, 0);
    const bytes = recordText(s);
    const r = await attach(s, [], NOW + 3_600_000);
    assert.equal(r.code, 0, r.all);
    assert.ok(
      r.out.some((l) => l.includes("already attached (identical)")),
      r.all,
    );
    assert.equal(recordText(s), bytes);
  });
  it("PO10: an existing different block → refused, never replaced", async () => {
    const s = await setup();
    assert.equal((await attach(s)).code, 0);
    const rec = JSON.parse(recordText(s)) as Record<string, Record<string, unknown>>;
    rec["pricing"]!["F_mm"] = 1;
    writeFileSync(s.recordPath, jsonText(rec));
    await refusedAttach(s, "the record already has a different pricing block");
  });
  it("source or window mismatch → `the pricing file is for another source or window`", async () => {
    for (const rec of [
      { sourceId: 411 },
      { we: weMs(alyeska()) + 86_400_000 },
      { ws: wsMs(alyeska()) - 86_400_000 },
    ]) {
      const s = await setup({ record: rec });
      await refusedAttach(s, "the pricing file is for another source or window");
    }
  });
  it("PO11: run_at 1 s after written_at → refused; equal → ok", async () => {
    const late = await setup({ record: { writtenAt: "2026-12-01T14:45:06.000Z" } });
    await refusedAttach(
      late,
      "the pricing was made after the market record was written; it cannot be its opening pricing",
    );
    const same = await setup({ record: { writtenAt: "2026-12-01T14:45:07.999Z" } });
    assert.equal((await attach(same)).code, 0);
  });
  it("PO11: written_at − run_at = 24 h → ok; 24 h + 1 s → refused", async () => {
    const ok = await setup({ record: { writtenAt: "2026-12-02T14:45:07.000Z" } });
    assert.equal((await attach(ok, [], Date.UTC(2026, 11, 2, 15))).code, 0);
    const old = await setup({ record: { writtenAt: "2026-12-02T14:45:08.000Z" } });
    const r = await attach(old, [], Date.UTC(2026, 11, 2, 15));
    await refusedAttach(old, "the pricing is more than 24 h older than the market record", r);
  });
  it("PO4: a pricing file with one edited `hits` → `does not recompute (line <L>)`", async () => {
    let L = 0;
    const s = await setup({
      edit: (p) => {
        const l = p.lines[0]!;
        L = l.line_mm;
        l.ens[1]!.hits += 1;
      },
    });
    await refusedAttach(s, `the pricing file does not recompute (line ${L})`);
  });
  it("PO4: edited bps, pooled, opening, clamped or pairs → does not recompute", async () => {
    const edits: ((p: PricingFile) => void)[] = [
      (p) => (p.lines[0]!.det[2]!.bps += 1),
      (p) => (p.lines[0]!.p_ens_bps += 1),
      (p) => (p.lines[0]!.p_det_bps += 1),
      (p) => (p.lines[0]!.opening_raw_bps += 1),
      (p) => (p.lines[0]!.clamped = !p.lines[0]!.clamped),
      (p) => (p.lines[0]!.ens[0]!.pairs += 1),
    ];
    for (const edit of edits) {
      const s = await setup({ edit });
      await refusedAttach(s, "the pricing file does not recompute (line ");
    }
  });
  // §11.14 A3 supersedes the exact message here: an edit of members, totals, log_f or residuals may now
  // be caught first by the raw-body check or the re-derivation. Still refused, record untouched.
  it("PO4 / A3: edited members, totals, log_f or residuals → refused (recompute, raw body or re-derive)", async () => {
    const edits: ((p: PricingFile) => void)[] = [
      (p) => {
        const m = p.forecast.ensemble[0]!.members_mm;
        for (let i = 0; i < m.length; i++) m[i] = m[i]! + 500;
      },
      (p) => (p.forecast.deterministic[1]!.snow_mm += 500),
      (p) => (p.factor.log_f += 0.5),
      (p) => (p.residuals.values = p.residuals.values.map((v) => v + 0.5)),
    ];
    for (const edit of edits) {
      const s = await setup({ edit });
      const line = await refusedAttach(s, "");
      assert.match(
        line,
        /the pricing file does not recompute \(line |pricing file does not re-derive: |raw body [0-9a-f]{64} missing or different/,
      );
    }
  });
  it("strict schema: an unknown or a missing key in the pricing file → refused", async () => {
    const extra = await setup({ edit: (p) => Object.assign(p, { note: "x" }) });
    await refusedAttach(extra, "");
    const missing = await setup({ edit: (p) => delete (p as Partial<PricingFile>).line_scan });
    await refusedAttach(missing, "");
    const wrongKind = await setup({
      edit: (p) => Object.assign(p, { kind: "pow.opening-odds/2" }),
    });
    await refusedAttach(wrongKind, "");
  });
  it("--pricing outside pricing/, a symlink, a `..` path, a bad base name → refused", async () => {
    const s = await setup();
    const outside = join(s.e.records, s.name);
    copyFileSync(s.path, outside);
    await refusedAttach(s, "", await attach(s, [], NOW, outside));
    await refusedAttach(s, "", await attach(s, [], NOW, `${s.e.records}/pricing/../${s.name}`));
    mkdirSync(join(s.e.records, "pricing", "sub"), { recursive: true });
    copyFileSync(s.path, join(s.e.records, "pricing", "sub", s.name));
    await refusedAttach(
      s,
      "",
      await attach(s, [], NOW, join(s.e.records, "pricing", "sub", s.name)),
    );
    const link = join(s.e.records, "pricing", s.name.replace(/T(\d{6})Z\.json$/, "T000000Z.json"));
    symlinkSync(s.path, link);
    await refusedAttach(s, "", await attach(s, [], NOW, link));
    const odd = join(s.e.records, "pricing", "my-pricing.json");
    copyFileSync(s.path, odd);
    await refusedAttach(s, "", await attach(s, [], NOW, odd));
    await refusedAttach(
      s,
      "",
      await attach(s, [], NOW, join(s.e.records, "pricing", "missing.json")),
    );
  });
  it("record: missing → `no local record for market <id>`; unreadable; wrong kind; missing inputs", async () => {
    const s = await setup();
    const r = await runCli(
      ["attach", "--market", "3", "--pricing", s.path, "--records", s.e.records],
      {
        nowMs: NOW,
      },
    );
    assertRefused(r, "no local record for market 3");
    writeFileSync(s.recordPath, "{ not json");
    await refusedAttach(s, "local record unreadable");
    for (const bad of [
      { ...s.record, kind: "pow.settle-manual/1" },
      { ...s.record, inputs: { ...(s.record["inputs"] as object), threshold_mm: undefined } },
      { ...s.record, inputs: { ...(s.record["inputs"] as object), window_start: 1796230800 } },
      { ...s.record, written_at: undefined },
      { ...s.record, written_at: "yesterday" },
    ]) {
      writeFileSync(s.recordPath, jsonText(bad));
      await refusedAttach(s, "");
    }
  });
  it("--market: canonical decimal ≤ 2^64 − 1; flags as §18.3", async () => {
    const s = await setup();
    const run = (market: string) =>
      runCli(["attach", "--market", market, "--pricing", s.path, "--records", s.e.records], {
        nowMs: NOW,
      });
    await refusedAttach(s, "--market", await run("02"));
    await refusedAttach(s, "--market", await run("-2"));
    await refusedAttach(s, "--market", await run("18446744073709551616"));
    await refusedAttach(
      s,
      "no local record for market 18446744073709551615",
      await run("18446744073709551615"),
    );
    await refusedAttach(
      s,
      "missing required flag --pricing",
      await runCli(["attach", "--market", "2", "--records", s.e.records], { nowMs: NOW }),
    );
    await refusedAttach(s, "unknown flag --yes", await attach(s, ["--yes"]));
    await refusedAttach(
      s,
      "--records",
      await runCli(
        ["attach", "--market", "2", "--pricing", s.path, "--records", join(s.e.dir, "none")],
        { nowMs: NOW },
      ),
    );
  });
  it("--dry-run: prints the block summary, writes nothing", async () => {
    const s = await setup();
    const before = recordText(s);
    const r = await attach(s, ["--dry-run"]);
    assert.equal(r.code, 0, r.all);
    assert.equal(recordText(s), before);
    assert.ok(r.out.length > 0);
  });
  it("a DO NOT OPEN pricing is attached with a warning naming the codes", async () => {
    const warm = alyeska({
      det: {
        ecmwf_ifs025: detSeries(0.5, 1, 1),
        gfs_seamless: detSeries(0.5, 1, 1),
        icon_seamless: detSeries(0.5, 1, 1),
        gem_seamless: detSeries(0.5, 1, 1),
      },
    });
    const s = await setup({ sc: warm });
    assert.equal(s.file.decision, "do_not_open");
    const r = await attach(s);
    assert.equal(r.code, 0, r.all);
    assert.ok(
      r.all.includes("WARNING: this market was opened against a DO NOT OPEN pricing: warm"),
      r.all,
    );
    assert.deepEqual(JSON.parse(recordText(s)), expected(s));
  });
  it("|at_threshold.opening_bps − market_opening_p_bps| > 100 warns; = 100 does not", async () => {
    const probe = await setup();
    const atT = lineFromFile(probe.file, 200).opening_bps;
    const far = await setup({ record: { openingBps: atT + 101 } });
    const r1 = await attach(far);
    assert.equal(r1.code, 0, r1.all);
    assert.ok(
      r1.all.split("\n").some((l) => /warn/i.test(l)),
      r1.all,
    );
    const near = await setup({ record: { openingBps: atT - 100 } });
    const r2 = await attach(near);
    assert.equal(r2.code, 0, r2.all);
    assert.ok(!r2.all.split("\n").some((l) => /warn/i.test(l)), r2.all);
  });
  it("at_threshold for threshold 200 equals `price` at line 200 (the tool's own pricing file)", async () => {
    const e: Env = makeEnv();
    const sc = alyeska();
    const pr = await runPrice(e, sc, ["--line-cm", "20"]);
    assert.equal(pr.code, 0, pr.all);
    const p = pricingFile(e);
    mkdirSync(join(e.records, "markets"), { recursive: true });
    const record = marketRecord({
      id: 2,
      ws: wsMs(sc),
      we: weMs(sc),
      writtenAt: "2026-12-01T15:00:00.000Z",
    });
    writeFileSync(join(e.records, "markets", "2.json"), jsonText(record));
    const r = await runCli(
      ["attach", "--market", "2", "--pricing", p.path, "--records", e.records, "--table", e.table],
      { nowMs: NOW },
    );
    assert.equal(r.code, 0, r.all);
    const got = JSON.parse(readFileSync(join(e.records, "markets", "2.json"), "utf8")) as {
      pricing: { at_threshold: Record<string, unknown> };
    };
    const line = p.json.lines.find((l) => l.line_mm === 200)!;
    const rest: Partial<typeof line> = { ...line };
    delete rest.why;
    assert.deepEqual(got.pricing.at_threshold, rest);
    assert.deepEqual(got, {
      ...record,
      pricing: refAttachBlock(p.json, p.text, `pricing/${p.name}`, record, ATTACHED_AT),
    });
  });
});

const REDERIVE = "pricing file does not re-derive: ";
/** Recomputes every line from the file's own numbers, so PO4 alone cannot catch the edit. */
function consistentLines(p: PricingFile): void {
  for (const l of p.lines) Object.assign(l, lineFromFile(p, l.line_mm));
}

describe("§11.14 A3: attach re-derives the pricing file (regression)", () => {
  it("an edited log_f (with f and every line made consistent) → refused: does not re-derive", async () => {
    const s = await setup({
      edit: (p) => {
        p.factor.log_f = Math.round((p.factor.log_f + 0.05) * 1e6) / 1e6;
        p.factor.f = r4(Math.exp(p.factor.log_f));
        consistentLines(p);
      },
    });
    const line = await refusedAttach(s, REDERIVE);
    assert.ok(line.includes("log_f"), line);
  });
  it("an edited run_at (1 s later, name unchanged) → refused", async () => {
    const s = await setup({
      edit: (p) => {
        p.run_at = "2026-12-01T14:45:08Z";
      },
    });
    await refusedAttach(s, REDERIVE);
  });
  it("an edited decision, F_mm, band, lead_h or f → refused", async () => {
    const edits: ((p: PricingFile) => void)[] = [
      (p) => {
        p.decision = "do_not_open";
      },
      (p) => {
        p.forecast.F_mm = Math.round((p.forecast.F_mm + 0.1) * 10) / 10;
      },
      (p) => {
        p.forecast.band = "cold";
      },
      (p) => {
        p.lead_h = p.lead_h + 1;
      },
      (p) => {
        p.factor.f = p.factor.f + 0.0001;
      },
    ];
    for (const edit of edits) {
      const s = await setup({ edit });
      await refusedAttach(s, REDERIVE);
    }
  });
  it("a missing raw body → `raw body <sha> missing or different`", async () => {
    const s = await setup();
    const raw = join(s.e.records, "pricing", "raw");
    const victim = s.file.responses[1]!.sha256;
    rmSync(join(raw, victim));
    await refusedAttach(s, `raw body ${victim} missing or different`);
  });
  it("an edited raw body (same name) → `raw body <sha> missing or different`", async () => {
    const s = await setup();
    const raw = join(s.e.records, "pricing", "raw");
    const victim = s.file.responses[0]!.sha256;
    const body = readFileSync(join(raw, victim), "utf8");
    writeFileSync(join(raw, victim), `${body} `);
    await refusedAttach(s, `raw body ${victim} missing or different`);
  });
  it("no table with the file's table_sha256 → `table <sha> not found`", async () => {
    const s = await setup();
    const other = makeEnv(h8());
    const r = await runCli(
      [
        "attach",
        "--market",
        "2",
        "--pricing",
        s.path,
        "--records",
        s.e.records,
        "--table",
        other.table,
      ],
      { nowMs: NOW },
    );
    await refusedAttach(s, `table ${s.file.table.sha256} not found`, r);
  });
  it("a renamed pricing file (name not derived from its contents) → refused", async () => {
    const s = await setup();
    const renamed = join(s.e.records, "pricing", s.name.replace(/^410-/, "411-"));
    copyFileSync(s.path, renamed);
    await refusedAttach(s, "", await attach(s, [], NOW, renamed));
  });
});

describe("§11.14 A6: attach lstat-checks <records>/pricing and <records>/markets", () => {
  it("<records>/markets as a symlink → refused, nothing written through it", async () => {
    const s = await setup();
    const real = join(s.e.dir, "real-markets");
    mkdirSync(real);
    copyFileSync(s.recordPath, join(real, "2.json"));
    rmSync(join(s.e.records, "markets"), { recursive: true });
    symlinkSync(real, join(s.e.records, "markets"));
    const before = readFileSync(join(real, "2.json"), "utf8");
    const r = await attach(s);
    assertRefused(r, "");
    assert.equal(readFileSync(join(real, "2.json"), "utf8"), before);
  });
  it("<records>/pricing as a symlink → refused", async () => {
    const s = await setup();
    const real = join(s.e.dir, "real-pricing");
    copyDir(join(s.e.records, "pricing"), real);
    rmSync(join(s.e.records, "pricing"), { recursive: true });
    symlinkSync(real, join(s.e.records, "pricing"));
    await refusedAttach(s, "");
  });
});

function copyDir(from: string, to: string): void {
  mkdirSync(to, { recursive: true });
  for (const f of filesUnder(from)) {
    mkdirSync(join(to, f, ".."), { recursive: true });
    copyFileSync(join(from, f), join(to, f));
  }
}
