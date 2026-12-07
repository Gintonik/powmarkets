// docs/pricing.md §11.2, §11.3.1, §11.4.6, §11.7, §11.8 and §11.10 test 15: the `price` command end to
// end (offline: io.fetch serves synthetic bodies in the real shapes, io.wallNowMs fixed). Expected
// pricing files come from the independent reference in helpers/pricing.ts (refPricing). Also PO3
// (writes), PO6 (clamp), PO7 (blocks), PO13 (names) and every flag/source/window/table/output refusal.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  symlinkSync,
  writeFileSync,
  copyFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  ALYESKA_NOW,
  H,
  NAME_RE,
  PRICING_KEYS,
  alyeska,
  assertPricing,
  assertRefused,
  fakeNet,
  filesUnder,
  h8,
  isAscii,
  jsonText,
  makeEnv,
  priceArgv,
  pricingFile,
  refFit,
  refPricing,
  runCli,
  runPrice,
  serve,
  sha256hex,
  wsMs,
  type Env,
  type RunResult,
  type Scenario,
} from "../../helpers/pricing.ts";

/** Hashes of every file under a directory (to show it is untouched). */
function snapshot(dir: string): Record<string, string> {
  return Object.fromEntries(filesUnder(dir).map((f) => [f, sha256hex(readFileSync(join(dir, f)))]));
}
async function refused(e: Env, sc: Scenario, argv: string[], frag: string): Promise<RunResult> {
  const r = await runCli(argv, { net: fakeNet(sc), nowMs: sc.nowMs });
  assertRefused(r, frag);
  assert.deepEqual(filesUnder(e.records), [], "nothing written");
  assert.equal(r.net.reqs.length, 0, `no request before a ${frag} refusal`);
  return r;
}
const pct = (bps: number) => `${(bps / 100).toFixed(2)}%`;
/** sha256 of the deterministic body a scenario serves. */
async function detSha(sc: Scenario): Promise<string> {
  const det = serve(sc, "det", new URL("https://api.open-meteo.com/v1/forecast"));
  assert.ok(det instanceof Response);
  return sha256hex(new Uint8Array(await det.arrayBuffer()));
}

describe("test 15: end to end `price` (Alyeska, synthetic bodies)", () => {
  it("helper self-check: the default scenario opens (no block)", async () => {
    const e = makeEnv();
    const ref = await refPricing(alyeska(), e.tableBytes);
    assert.equal(ref.exit, 0);
    assert.deepEqual(ref.file.blocks, []);
    assert.equal(ref.file.lead_h, 26.25);
    assert.equal(ref.file.forecast.F_mm, 225);
    assert.equal(ref.file.forecast.T_c, -0.5);
    assert.equal(ref.file.factor.how, "station+region");
    assert.equal(ref.file.station_check.anchors.length, 14);
  });
  it("exit 0; file name pattern; every key in §11.3.1 order and value as the reference", async () => {
    const e = makeEnv();
    const sc = alyeska();
    const r = await runPrice(e, sc);
    const ref = await refPricing(sc, e.tableBytes);
    assert.equal(r.code, 0, r.all);
    const p = pricingFile(e);
    assert.match(p.name, NAME_RE);
    assert.equal(p.name, ref.name);
    assert.equal(p.name, "410-20261202T1700Z-20261205T1700Z-20261201T144507Z.json");
    // §11.14 A2 adds history_sha256 (position not specified); the §11.3.1 keys keep their order
    assert.deepEqual(
      // §11.14 A13 adds requested_mm (position not specified)
      Object.keys(p.json).filter((k) => k !== "history_sha256" && k !== "requested_mm"),
      PRICING_KEYS,
    );
    assert.equal(p.text, jsonText(p.json), "JSON.stringify(v, null, 2) + newline");
    assertPricing(p.json, ref.file);
    assert.equal(p.json.run_at, "2026-12-01T14:45:07Z");
    assert.equal(p.json.window.start, "1796230800");
    assert.equal(p.json.window.end, "1796490000");
    assert.equal(p.json.table.sha256, sha256hex(e.tableBytes));
    assert.equal(p.json.table.n_days_table, "3");
  });
  it("nested keys in the §11.3.1 order", async () => {
    const e = makeEnv();
    const r = await runPrice(e, alyeska(), ["--line-cm", "20"]);
    assert.equal(r.code, 0, r.all);
    const j = pricingFile(e).json;
    assert.deepEqual(Object.keys(j.station), [
      "key",
      "name",
      "network",
      "lat",
      "lon",
      "elevation_m",
    ]);
    assert.deepEqual(Object.keys(j.window), ["start_local", "end_local", "start", "end", "n_days"]);
    assert.deepEqual(
      Object.keys(j.table).filter((k) => k !== "history_sha256"),
      ["version", "sha256", "n_days_table"],
    );
    assert.deepEqual(Object.keys(j.forecast), ["deterministic", "F_mm", "T_c", "band", "ensemble"]);
    assert.deepEqual(Object.keys(j.forecast.deterministic[0]!), [
      "model",
      "snow_mm",
      "precip_mm",
      "t_wet_c",
    ]);
    assert.deepEqual(Object.keys(j.forecast.ensemble[0]!), ["model", "members_mm", "dropped"]);
    assert.deepEqual(Object.keys(j.factor), [
      "region",
      "region_from",
      "how",
      "station_n",
      "station_band_log",
      "region_band_log",
      "same_day",
      "log_f",
      "f",
    ]);
    assert.deepEqual(Object.keys(j.residuals), ["from", "values"]);
    for (const l of j.lines) {
      assert.deepEqual(Object.keys(l), [
        "line_mm",
        "why",
        "ens",
        "det",
        "mean", // §11.14 A25.4: after det
        "p_ens_bps",
        "p_det_bps",
        "p_mean_bps", // §11.14 A25.4: after p_det_bps
        "opening_raw_bps",
        "opening_bps",
        "clamped",
      ]);
      for (const x of [...l.ens, ...l.det, l.mean])
        assert.deepEqual(Object.keys(x), ["model", "hits", "pairs", "bps"]);
    }
    assert.equal(j.line_scan.length, 11); // §11.14 A25.4: + the mean entry
    for (const s of j.line_scan)
      assert.deepEqual(Object.keys(s), ["set", "model", "nearest_50_mm", "band_25_35_mm"]);
  });
  it("responses: in fetch order, sha256/bytes of the served bodies; raw bodies kept content-addressed", async () => {
    const e = makeEnv();
    const r = await runPrice(e, alyeska());
    assert.equal(r.code, 0, r.all);
    const p = pricingFile(e);
    const served = r.net.reqs.filter((q) => q.body !== null);
    assert.equal(p.json.responses.length, served.length);
    p.json.responses.forEach((x, i) => {
      const body = served[i]!.body!;
      assert.equal(x.sha256, sha256hex(body));
      assert.equal(x.bytes, body.length);
      assert.equal(x.status, 200);
      const raw = join(e.records, "pricing", "raw", x.sha256);
      assert.ok(existsSync(raw), `raw/${x.sha256}`);
      assert.deepEqual(new Uint8Array(readFileSync(raw)), body);
    });
    // PO3: nothing else written
    assert.deepEqual(
      filesUnder(e.records),
      [
        `pricing/${p.name}`,
        ...[...new Set(p.json.responses.map((x) => `pricing/raw/${x.sha256}`))],
      ].sort(),
    );
  });
  it("same inputs twice with different clocks → two files, identical except run_at, lead_h, name", async () => {
    const e = makeEnv();
    const a = alyeska();
    const b = alyeska({ nowMs: ALYESKA_NOW + 61_000 });
    assert.equal((await runPrice(e, a)).code, 0);
    assert.equal((await runPrice(e, b)).code, 0);
    const names = readdirSync(join(e.records, "pricing")).filter((n) => n.endsWith(".json"));
    assert.equal(names.length, 2);
    const [x, y] = names.map(
      (n) =>
        JSON.parse(readFileSync(join(e.records, "pricing", n), "utf8")) as Record<string, unknown>,
    );
    assert.notEqual(x!["run_at"], y!["run_at"]);
    const strip = (v: Record<string, unknown>) => ({ ...v, run_at: null, lead_h: null });
    assert.deepEqual(strip(x!), strip(y!));
  });
  it("--dry-run: computes and prints everything, writes nothing (no pricing file, no raw bodies)", async () => {
    const e = makeEnv();
    const sc = alyeska();
    const r = await runPrice(e, sc, ["--dry-run"]);
    assert.equal(r.code, 0, r.all);
    assert.deepEqual(filesUnder(e.records), []);
    assert.equal(r.out[0], "OPEN");
    const ref = await refPricing(sc, e.tableBytes);
    for (const l of ref.file.lines) assert.ok(r.all.includes(`${l.line_mm / 10} cm: ensemble`));
  });
  it("an existing file of that name → refused (never overwritten)", async () => {
    const e = makeEnv();
    const sc = alyeska();
    assert.equal((await runPrice(e, sc)).code, 0);
    const p = pricingFile(e);
    const r = await runPrice(e, sc);
    assertRefused(r, `pricing file ${p.name} already exists`);
    assert.equal(readFileSync(p.path, "utf8"), p.text);
  });
  it("a symlink at pricing/raw/<sha256> → refused", async () => {
    const sc = alyeska();
    const sha = await detSha(sc);
    const e = makeEnv();
    mkdirSync(join(e.records, "pricing", "raw"), { recursive: true });
    const target = join(e.dir, "elsewhere");
    writeFileSync(target, "x");
    symlinkSync(target, join(e.records, "pricing", "raw", sha));
    const r = await runPrice(e, sc);
    assertRefused(r, "is a symlink");
    assert.equal(readFileSync(target, "utf8"), "x");
    assert.equal(
      readdirSync(join(e.records, "pricing")).filter((n) => n.endsWith(".json")).length,
      0,
    );
  });
  // §11.14 A6 supersedes "an existing file with that name is left as is" for a file whose bytes
  // differ: it must hash to its name, else refused. A correct existing file is still left as is.
  it("A6: an existing raw/<sha> with the right bytes is left as is", async () => {
    const sc = alyeska();
    const det = serve(sc, "det", new URL("https://api.open-meteo.com/v1/forecast"));
    assert.ok(det instanceof Response);
    const bytes = new Uint8Array(await det.arrayBuffer());
    const sha = sha256hex(bytes);
    const e = makeEnv();
    mkdirSync(join(e.records, "pricing", "raw"), { recursive: true });
    writeFileSync(join(e.records, "pricing", "raw", sha), bytes);
    assert.equal((await runPrice(e, sc)).code, 0);
    assert.deepEqual(new Uint8Array(readFileSync(join(e.records, "pricing", "raw", sha))), bytes);
  });
  it("A6 (regression): a planted raw/<sha> with a wrong body → refused, nothing written over it", async () => {
    const sc = alyeska();
    const sha = await detSha(sc);
    const e = makeEnv();
    mkdirSync(join(e.records, "pricing", "raw"), { recursive: true });
    writeFileSync(join(e.records, "pricing", "raw", sha), "planted");
    const r = await runPrice(e, sc);
    assertRefused(r, "");
    assert.equal(readFileSync(join(e.records, "pricing", "raw", sha), "utf8"), "planted");
    assert.equal(
      readdirSync(join(e.records, "pricing")).filter((n) => n.endsWith(".json")).length,
      0,
    );
  });
  it("A6: <records>/pricing or pricing/raw as a symlink → refused, nothing written through it", async () => {
    const sc = alyeska();
    const e = makeEnv();
    const away = join(e.dir, "away");
    mkdirSync(away);
    symlinkSync(away, join(e.records, "pricing"));
    assertRefused(await runPrice(e, sc), "");
    assert.deepEqual(filesUnder(away), []);
    const e2 = makeEnv();
    const away2 = join(e2.dir, "away");
    mkdirSync(away2);
    mkdirSync(join(e2.records, "pricing"));
    symlinkSync(away2, join(e2.records, "pricing", "raw"));
    assertRefused(await runPrice(e2, sc), "");
    assert.deepEqual(filesUnder(away2), []);
    assert.deepEqual(
      readdirSync(join(e2.records, "pricing")).filter((n) => n.endsWith(".json")),
      [],
    );
  });
  it("A6 (regression): an existing final pricing name is never overwritten", async () => {
    const sc = alyeska();
    const e = makeEnv();
    const ref = await refPricing(sc, e.tableBytes);
    mkdirSync(join(e.records, "pricing"), { recursive: true });
    writeFileSync(join(e.records, "pricing", ref.name), "occupied\n");
    assertRefused(await runPrice(e, sc), `pricing file ${ref.name} already exists`);
    assert.equal(readFileSync(join(e.records, "pricing", ref.name), "utf8"), "occupied\n");
  });
});

describe("§11.4.6 lines (P4) and PO6", () => {
  it("lines = nearest_50 ∪ point ∪ every --line-cm·10 ∪ fair ∪ fair-up (A20), ascending, unique, `why` in order", async () => {
    const e = makeEnv();
    const sc = alyeska();
    const r = await runPrice(e, sc, ["--line-cm", "25", "--line-cm", "15"]);
    const ref = await refPricing(sc, e.tableBytes, { lineCms: [25, 15] });
    assert.equal(r.code, ref.exit, r.all);
    const j = pricingFile(e).json;
    assertPricing(j, ref.file);
    const mm = j.lines.map((l) => l.line_mm);
    assert.deepEqual(
      mm,
      [...new Set(mm)].sort((a, b) => a - b),
    );
    assert.ok(mm.includes(150) && mm.includes(250));
    for (const l of j.lines) {
      const order = ["nearest_50", "point", "requested", "fair", "fair_up"]; // §11.14 A20.2
      assert.deepEqual(
        l.why,
        order.filter((w) => l.why.includes(w)),
      );
    }
  });
  it("a requested line equal to nearest_50 is one line with why [nearest_50, …, requested]", async () => {
    const e0 = makeEnv();
    const sc = alyeska();
    const ref0 = await refPricing(sc, e0.tableBytes);
    const n50 = ref0.file.line_scan[0]!.nearest_50_mm;
    const e = makeEnv();
    const r = await runPrice(e, sc, ["--line-cm", String(n50 / 10)]);
    assert.equal(r.code, 0, r.all);
    const j = pricingFile(e).json;
    const l = j.lines.filter((x) => x.line_mm === n50);
    assert.equal(l.length, 1);
    assert.equal(l[0]!.why[0], "nearest_50");
    assert.equal(l[0]!.why[l[0]!.why.length - 1], "requested");
    assertPricing(j, (await refPricing(sc, e.tableBytes, { lineCms: [n50 / 10] })).file);
  });
  it("PO6: extreme lines are clamped to 3000..7000 with opening_raw_bps kept", async () => {
    const e = makeEnv();
    const sc = alyeska();
    const r = await runPrice(e, sc, ["--line-cm", "1", "--line-cm", "300"]);
    assert.equal(r.code, 0, r.all);
    const j = pricingFile(e).json;
    assertPricing(j, (await refPricing(sc, e.tableBytes, { lineCms: [1, 300] })).file);
    for (const l of j.lines) {
      assert.ok(l.opening_bps >= 3000 && l.opening_bps <= 7000);
      assert.equal(l.opening_raw_bps, l.p_mean_bps); // §11.14 A25.2
      assert.equal(l.clamped, l.opening_bps !== l.opening_raw_bps);
    }
    const low = j.lines.find((l) => l.line_mm === 10)!;
    const high = j.lines.find((l) => l.line_mm === 3000)!;
    assert.equal(low.opening_bps, 7000);
    assert.ok(low.clamped && low.opening_raw_bps > 7000);
    assert.equal(high.opening_bps, 3000);
    assert.ok(high.clamped && high.opening_raw_bps < 3000);
    const line = r.out.find((x) => x.startsWith("1 cm: ensemble"));
    assert.ok(line !== undefined, r.all);
    assert.ok(line.includes(`(clamped from ${pct(low.opening_raw_bps)})`), line);
  });
});

describe("§11.8 output", () => {
  it("OPEN first; each line printed as `<cm> cm: ensemble <p>% / models <p>% / mean <p>% → opening <p>%` (A25.4); the file path last", async () => {
    const e = makeEnv();
    const sc = alyeska();
    const r = await runPrice(e, sc, ["--line-cm", "20"]);
    assert.equal(r.code, 0, r.all);
    assert.equal(r.out[0], "OPEN");
    const j = pricingFile(e).json;
    for (const l of j.lines) {
      const want =
        `${l.line_mm / 10} cm: ensemble ${pct(l.p_ens_bps)} / models ${pct(l.p_det_bps)} / mean ${pct(l.p_mean_bps)} → opening ` +
        `${pct(l.opening_bps)}${l.clamped ? ` (clamped from ${pct(l.opening_raw_bps)})` : ""}`;
      assert.ok(r.out.includes(want), `missing line: ${want}\n${r.all}`);
    }
    // §11.14 A20.7: the suggested create-market inputs are the fair line at 50% (the requested line is
    // information only)
    const fair = (await refPricing(sc, e.tableBytes, { lineCms: [20] })).file.fair;
    assert.ok(
      r.out.some((x) => x.includes(`--threshold-mm ${fair.line_mm} --opening-p-bps 5000`)),
      "the suggested create-market inputs for the fair line",
    );
    assert.ok(
      !r.out.some((x) => x.includes("--threshold-mm 200 ")),
      "no create-market inputs for the requested line",
    );
    assert.ok(
      r.out.some((x) => x.includes("90%")),
      "the manual-check line (last winter ≥ 90%)",
    );
    const pathIdx = r.out.findIndex((x) => x.includes(pricingFile(e).name));
    assert.ok(pathIdx > 0, "the pricing file path is printed");
    const lineIdx = r.out.findIndex((x) => x.startsWith("20 cm: ensemble"));
    assert.ok(lineIdx > 0 && lineIdx < pathIdx);
  });
  // §11.14 A20.7 replaces "the suggestion uses nearest_50"
  it("without --line-cm the suggestion is the fair line at 5000, then each fair-up line at its clamped opening", async () => {
    const e = makeEnv();
    const sc = alyeska();
    const r = await runPrice(e, sc);
    const ref = await refPricing(sc, e.tableBytes);
    const fair = ref.file.fair;
    const fi = r.out.findIndex((x) =>
      x.startsWith(`Fair line: ${fair.label} (${fair.line_mm} mm): model `),
    );
    assert.ok(fi >= 0, r.all);
    assert.ok(r.out[fi]!.endsWith("% -> open at 50%"), r.out[fi]);
    assert.ok(
      r.out.some((x) => x.includes(`--threshold-mm ${fair.line_mm} --opening-p-bps 5000`)),
      r.all,
    );
    const bi = r.out.findIndex((x) => x.startsWith("Bigger dump lines:"));
    assert.ok(bi > fi, r.all);
    const n50 = ref.file.line_scan[0]!.nearest_50_mm;
    for (const l of ref.file.lines.filter((x) => x.why.includes("fair_up"))) {
      if (l.clamped) {
        // review follow-up: a clamped fair-up line cannot open; it is listed without inputs
        assert.ok(
          r.out.some((x, i) => i > bi && x.includes("(not openable: outside 30-70%)")),
          `clamped fair-up ${l.line_mm}\n${r.all}`,
        );
        assert.ok(!r.out.some((x) => x.includes(`--threshold-mm ${l.line_mm} `)), r.all);
      } else
        assert.ok(
          r.out.some(
            (x, i) =>
              i > bi && x.includes(`--threshold-mm ${l.line_mm} --opening-p-bps ${l.opening_bps}`),
          ),
          `fair-up ${l.line_mm}\n${r.all}`,
        );
    }
    if (
      n50 !== fair.line_mm &&
      !ref.file.lines.some((x) => x.line_mm === n50 && x.why.includes("fair_up"))
    )
      assert.ok(
        !r.out.some((x) => x.includes(`--threshold-mm ${n50} `)),
        "no inputs for nearest_50",
      );
  });
  it("PO7: a blocked run → exit 3, `DO NOT OPEN: <codes>` first, file written with decision do_not_open", async () => {
    const e = makeEnv();
    const sc = alyeska({
      det: {
        ecmwf_ifs025: { snow: () => 0.1, precip: () => 1, temp: () => 1 },
        gfs_seamless: { snow: () => 0.1, precip: () => 1, temp: () => 1 },
        icon_seamless: { snow: () => 0.1, precip: () => 1, temp: () => 1 },
        gem_seamless: { snow: () => 0.1, precip: () => 1, temp: () => 1 },
      },
    });
    const r = await runPrice(e, sc);
    const ref = await refPricing(sc, e.tableBytes);
    // §11.14 A20.3/A25.3: the warm, tiny forecast's fair line (mean P; all four models equal) is off 40-60% and
    // under 10 cm
    assert.deepEqual(
      ref.file.blocks.map((b) => b.code),
      ["warm", "small", "fair_line_off", "fair_line_under_10cm"],
    );
    assert.equal(r.code, 3, r.all);
    assert.ok(r.out[0]!.startsWith("DO NOT OPEN: "), r.out[0]);
    assert.ok(r.out[0]!.includes("warm") && r.out[0]!.includes("small"), r.out[0]);
    const j = pricingFile(e).json;
    assert.equal(j.decision, "do_not_open");
    assertPricing(j, ref.file);
    // §11.14 A9 supersedes the exact `°C (≥ +0.5 °C)` text: block strings are ASCII, ≤ 200 characters
    assert.ok(
      r.out.some((l) => l.startsWith("warm storm: T = +1.00 ") && isAscii(l) && l.length <= 200),
      r.all,
    );
  });
});

describe("§11.2 flags and §11.7 refusals (exit 2, one `refused:` line, nothing written, no request)", () => {
  const sc = alyeska();
  const base = (e: Env) => priceArgv(e, sc);
  const swap = (argv: string[], flag: string, value: string) => {
    const a = [...argv];
    a[a.indexOf(flag) + 1] = value;
    return a;
  };
  const drop = (argv: string[], flag: string) => {
    const a = [...argv];
    a.splice(a.indexOf(flag), 2);
    return a;
  };
  it("tokenizer: unknown flag, repeated single flag, missing value, missing required flag", async () => {
    const e = makeEnv();
    await refused(e, sc, [...base(e), "--now", "1"], "unknown flag --now");
    await refused(e, sc, [...base(e), "--source", "410"], "--source was given twice");
    await refused(e, sc, [...base(e), "--dry-run", "--dry-run"], "--dry-run was given twice");
    await refused(e, sc, [...base(e), "--region"], "--region needs a value");
    await refused(e, sc, drop(base(e), "--records"), "missing required flag --records");
    await refused(e, sc, drop(base(e), "--source"), "missing required flag --source");
    await refused(e, sc, drop(base(e), "--window-end"), "missing required flag --window-end");
  });
  it("--source: ^\\d+$ and ≤ 65535", async () => {
    const e = makeEnv();
    await refused(e, sc, swap(base(e), "--source", "41a"), "--source");
    await refused(e, sc, swap(base(e), "--source", "-410"), "--source");
    await refused(e, sc, swap(base(e), "--source", "65536"), "--source");
    await refused(e, sc, swap(base(e), "--source", "999"), "source 999 does not exist");
  });
  it("PO13: the name is built from the validated integer, not the typed text (--source 0410)", async () => {
    const e = makeEnv();
    const r = await runCli(swap(base(e), "--source", "0410"), {
      net: fakeNet(sc),
      nowMs: sc.nowMs,
    });
    assert.equal(r.code, 0, r.all);
    assert.equal(pricingFile(e).name, "410-20261202T1700Z-20261205T1700Z-20261201T144507Z.json");
  });
  it("source: not DEPTH_GAIN, retired", async () => {
    const e = makeEnv();
    await refused(e, sc, swap(base(e), "--source", "421"), "source 421 is not DEPTH_GAIN");
    await refused(e, sc, swap(base(e), "--source", "420"), "source 420 is retired");
  });
  it("sources: a loader failure is refused with its `config: …` message", async () => {
    const e = makeEnv();
    writeFileSync(e.sources, readFileSync(e.sources, "utf8").replace("version: 1", "version: 2"));
    await refused(e, sc, base(e), "config: ");
  });
  it("window: format, gap/fold, day boundary, n_days 2..4, whole UTC hours, started", async () => {
    const e = makeEnv();
    await refused(
      e,
      sc,
      swap(base(e), "--window-start", "2026-12-02 8:00"),
      "not YYYY-MM-DD HH:MM",
    );
    await refused(
      e,
      sc,
      swap(base(e), "--window-start", "2026-12-02T08:00"),
      "not YYYY-MM-DD HH:MM",
    );
    // America/Anchorage springs forward on 2027-03-14 at 02:00
    await refused(
      e,
      sc,
      swap(swap(base(e), "--window-start", "2027-03-14 02:30"), "--window-end", "2027-03-16 08:00"),
      "does not exist or occurs twice",
    );
    await refused(
      e,
      sc,
      swap(base(e), "--window-start", "2026-12-02 07:00"),
      "the window is not on the source's day boundary",
    );
    await refused(
      e,
      sc,
      // §11.14 A15 supersedes the 1-day refusal (1-day windows are priced): a 0-day window is refused
      swap(base(e), "--window-end", "2026-12-02 08:00"),
      "the window is not on the source's day boundary",
    );
    await refused(
      e,
      sc,
      swap(base(e), "--window-end", "2026-12-07 08:00"),
      "no table for 5-day windows", // A15: the range text is now 1–4
    );
    await refused(
      e,
      sc,
      swap(base(e), "--window-end", "2026-12-01 08:00"),
      "the window is not on the source's day boundary",
    );
  });
  it("window: ws ≤ now → `the window has started` (ws = now exactly included)", async () => {
    const e = makeEnv();
    const at = wsMs(sc);
    for (const now of [at, at + 1000, at + 25 * H]) {
      const r = await runCli(base(e), { net: fakeNet(sc), nowMs: now });
      assertRefused(r, "the window has started");
      assert.equal(r.net.reqs.length, 0);
    }
    const ok = await runCli(base(e), { net: fakeNet(sc), nowMs: at - 1000 });
    assert.notEqual(ok.code, 2, ok.all);
  });
  it("window: a source on a 30-minute-offset zone → `the window is not on whole UTC hours`", async () => {
    const e = makeEnv();
    const k = alyeska({ wsLocal: "2026-12-03 08:00", weLocal: "2026-12-05 08:00" });
    await refused(
      e,
      k,
      swap(priceArgv(e, k), "--source", "422"),
      "the window is not on whole UTC hours",
    );
  });
  it("table: unreadable, malformed (or not the fit, A2), no table for the window's n_days", async () => {
    const e = makeEnv();
    await refused(
      e,
      sc,
      swap(base(e), "--table", join(e.dir, "missing.json")),
      "cannot read the table",
    );
    const t = JSON.parse(e.tableBytes.toString("utf8")) as Record<string, unknown>;
    for (const body of ["{}\n", jsonText({ ...t, extra: 1 })]) {
      writeFileSync(e.table, body);
      const r = await refused(e, sc, base(e), "");
      assert.match(r.all, /the table is malformed: |table is not fit\(history\)/);
    }
    // a table fitted from 2-day rows only (with its history beside it), for a 3-day window
    const e2 = makeEnv(h8());
    await refused(e2, sc, base(e2), "no table for 3-day windows");
  });
  it("--records must be an existing directory", async () => {
    const e = makeEnv();
    const msg = "--records must be an existing directory"; // A10
    await refused(e, sc, swap(base(e), "--records", join(e.dir, "nope")), msg);
    writeFileSync(join(e.dir, "file"), "");
    await refused(e, sc, swap(base(e), "--records", join(e.dir, "file")), msg);
  });
  it("--line-cm: 1..300, ^[1-9]\\d{0,2}$, at most 10, no duplicates", async () => {
    const e = makeEnv();
    const lc = (...v: string[]) => [...base(e), ...v.flatMap((x) => ["--line-cm", x])];
    await refused(e, sc, lc("0"), "--line-cm must be 1..300");
    await refused(e, sc, lc("301"), "--line-cm must be 1..300");
    await refused(e, sc, lc("020"), "--line-cm");
    await refused(e, sc, lc("2.5"), "--line-cm");
    await refused(e, sc, lc("1000"), "--line-cm");
    await refused(e, sc, lc("20", "20"), "duplicate --line-cm");
    await refused(
      e,
      sc,
      lc("1", "2", "3", "4", "5", "6", "7", "8", "9", "10", "11"),
      "--line-cm given more than 10 times",
    );
    const r = await runCli(lc("1", "2", "3", "4", "5", "6", "7", "8", "9", "300"), {
      net: fakeNet(sc),
      nowMs: sc.nowMs,
    });
    assert.equal(r.code, 0, r.all);
  });
  it("--region: `none` or ^[A-Za-z0-9-]{1,32}$", async () => {
    const e = makeEnv();
    await refused(e, sc, [...base(e), "--region", "AK coastal"], "--region");
    await refused(e, sc, [...base(e), "--region", "x".repeat(33)], "--region");
    await refused(e, sc, [...base(e), "--region", ""], "--region");
  });
  it("--dry-run is bare: an unexpected argument after it is refused", async () => {
    const e = makeEnv();
    await refused(e, sc, [...base(e), "--dry-run", "yes"], "");
  });
});

describe("PO3: price writes only <records>/pricing/<name>.json and <records>/pricing/raw/*", () => {
  it("sources, lock and table untouched; nothing outside pricing/", async () => {
    const e = makeEnv();
    const before = snapshot(e.dir);
    const r = await runPrice(e, alyeska());
    assert.equal(r.code, 0, r.all);
    const after = snapshot(e.dir);
    for (const [f, h] of Object.entries(before)) assert.equal(after[f], h, f);
    for (const f of Object.keys(after))
      if (!(f in before)) assert.match(f, /^records\/pricing\/(raw\/[0-9a-f]{64}|[^/]+\.json)$/);
  });
});

describe("§11.14 A2: the table is pinned to fit(history.json beside it) (regression)", () => {
  const sc = alyeska();
  it("a table ≠ fit(history) → refused before any request", async () => {
    const e = makeEnv();
    writeFileSync(e.table, jsonText(refFit(h8()))); // a valid table, but not the fit of tbl/history.json
    await refused(e, sc, priceArgv(e, sc), "table is not fit(history): ");
  });
  it("the same content with other bytes (one-line JSON) → refused before any request", async () => {
    const e = makeEnv();
    writeFileSync(e.table, JSON.stringify(JSON.parse(e.tableBytes.toString("utf8"))));
    await refused(e, sc, priceArgv(e, sc), "table is not fit(history): ");
  });
  it("an edited history beside an unchanged table → refused before any request", async () => {
    const e = makeEnv();
    const h = JSON.parse(e.historyBytes.toString("utf8")) as { rows: { obs_mm: number }[] };
    h.rows[0]!.obs_mm += 1;
    writeFileSync(e.history, jsonText(h));
    await refused(e, sc, priceArgv(e, sc), "table is not fit(history): ");
  });
  it("no history.json beside the table → refused before any request", async () => {
    const e = makeEnv();
    const alone = join(e.dir, "alone");
    mkdirSync(alone);
    copyFileSync(e.table, join(alone, "factors.json"));
    const argv = priceArgv(e, sc);
    argv[argv.indexOf("--table") + 1] = join(alone, "factors.json");
    const r = await runCli(argv, { net: fakeNet(sc), nowMs: sc.nowMs });
    assert.equal(r.code, 2, r.all);
    assert.equal(r.net.reqs.length, 0);
    assert.deepEqual(filesUnder(e.records), []);
  });
  it("--table in another directory with its own history beside it is accepted", async () => {
    const e = makeEnv();
    const other = join(e.dir, "other");
    mkdirSync(other);
    copyFileSync(e.table, join(other, "factors.json"));
    copyFileSync(e.history, join(other, "history.json"));
    const argv = priceArgv(e, sc);
    argv[argv.indexOf("--table") + 1] = join(other, "factors.json");
    const r = await runCli(argv, { net: fakeNet(sc), nowMs: sc.nowMs });
    assert.equal(r.code, 0, r.all);
  });
  it("the pricing file records table_sha256 and history_sha256", async () => {
    const e = makeEnv();
    assert.equal((await runPrice(e, sc)).code, 0);
    const j = pricingFile(e).json;
    assert.equal(j.table.sha256, sha256hex(e.tableBytes));
    const t = j.table as unknown as Record<string, unknown>;
    const hs = (j as unknown as Record<string, unknown>)["history_sha256"] ?? t["history_sha256"];
    const canonicalSha = (JSON.parse(e.tableBytes.toString("utf8")) as { history_sha256: string })
      .history_sha256;
    assert.ok(hs === canonicalSha || hs === sha256hex(e.historyBytes), String(hs));
  });
});

describe("§11.14 A10: new refusal messages", () => {
  it("a JMA source with units `in` → `network/units not supported`, before any request", async () => {
    const e = makeEnv();
    const sc = alyeska({ wsLocal: "2026-12-03 08:00", weLocal: "2026-12-05 08:00" });
    const argv = priceArgv(e, sc);
    argv[argv.indexOf("--source") + 1] = "423";
    await refused(e, sc, argv, "network/units not supported");
  });
});
