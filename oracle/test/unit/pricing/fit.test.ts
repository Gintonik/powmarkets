// docs/pricing.md §11.3.3, §11.3.4, §11.5 and §11.10 tests 8 (fit part) and 11: fit(history) ->
// factors, the `fit` command and its refusals, research parity on the real data/ files, and PO8
// (data/factors.json deep-equals fit(data/history.json); fails until the developer generates it).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { canonical } from "../../../src/parser-id.ts";
import {
  DATA_FACTORS,
  DATA_HISTORY,
  assertRefused,
  K2,
  K3,
  S1,
  fitModule,
  h8,
  history,
  jsonText,
  norm,
  refFit,
  row,
  runCli,
  sha256hex,
  type Factors,
  type History,
  type HistoryRow,
} from "../../helpers/pricing.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";

const LN2 = 0.693147;
const day = (d: number) => `2024-01-${String(d).padStart(2, "0")}`;

/** The hand-computed fit of h8 (§11.10 test 8). */
function want8(h: History): Factors {
  return {
    format: "pow.pricing-factors/1",
    version: 1,
    fitted_on: "2026-12-01",
    history_sha256: sha256hex(canonical(h)),
    stations: { [S1]: { region: "R1" }, [K3]: { region: "R2" }, [K2]: { region: "R1" } },
    tables: {
      "2": {
        n: 11,
        pooled_log: 0,
        band: { cold: { n: 11, adj_log: 0 } },
        regions: {
          R1: { n: 5, median_log: LN2, shrunk_log: 0.173287 },
          R2: { n: 6, median_log: 0, shrunk_log: 0 },
        },
        stations: {
          [S1]: { n: 3, bands: { cold: { n: 3, median_log: LN2 } } },
          [K3]: { n: 6, bands: { cold: { n: 6, median_log: 0 } } },
          [K2]: { n: 2, bands: { cold: { n: 2, median_log: LN2 } } },
        },
        residuals: { pooled: [0, 0, 0, 0, 0, 0, LN2, LN2, LN2, LN2, LN2] },
      },
    },
  };
}

const fit = async (h: unknown): Promise<unknown> => norm((await fitModule()).fit(h));

describe("helper self-check: the reference fit reproduces the hand vector of test 8", () => {
  it("refFit(h8) = the hand table", () => {
    assert.deepEqual(norm(refFit(h8())), want8(h8()));
  });
});

describe("test 8: fit vector (n_days 2)", () => {
  it("pooled 0, adj cold 0, R1 shrunk 5·ln2/20 = 0.173287, R2 0, s1 cold n 3 median ln 2", async () => {
    assert.deepEqual(await fit(h8()), want8(h8()));
  });
  it("keys in the §11.3.4 order; stations (top level) sorted", async () => {
    const f = (await fit(h8())) as Factors;
    assert.deepEqual(Object.keys(f), [
      "format",
      "version",
      "fitted_on",
      "history_sha256",
      "stations",
      "tables",
    ]);
    assert.deepEqual(Object.keys(f.stations), [S1, K3, K2]);
    assert.deepEqual(Object.keys(f.tables["2"]!), [
      "n",
      "pooled_log",
      "band",
      "regions",
      "stations",
      "residuals",
    ]);
  });
  it("residuals: R1 and R2 have n < 15, so only `pooled` (six 0, five 0.693147)", async () => {
    const f = (await fit(h8())) as Factors;
    assert.deepEqual(Object.keys(f.tables["2"]!.residuals), ["pooled"]);
  });
});

describe("§11.5 fit details", () => {
  it("a table key exists only for an n_days with rows; version and fitted_on copied", async () => {
    const h = history(
      [
        row({ key: S1, region: "R1", start: day(1), n_days: 4, obs_mm: 190 }),
        row({ key: S1, region: "R1", start: day(2), n_days: 4 }),
      ],
      7,
      "2027-01-31",
    );
    const f = (await fit(h)) as Factors;
    assert.deepEqual(Object.keys(f.tables), ["4"]);
    assert.equal(f.version, 7);
    assert.equal(f.fitted_on, "2027-01-31");
    assert.equal(f.history_sha256, sha256hex(canonical(h)));
    assert.deepEqual(f, norm(refFit(h)));
  });
  it("region none counts in pooled, band and stations but never under regions", async () => {
    const h = history([
      row({ key: S1, region: "none", start: day(1), obs_mm: 190 }),
      row({ key: S1, region: "none", start: day(2), obs_mm: 190 }),
      row({ key: K3, region: "R2", start: day(1) }),
    ]);
    const f = (await fit(h)) as Factors;
    const t = f.tables["2"]!;
    assert.deepEqual(Object.keys(t.regions), ["R2"]);
    assert.equal(t.n, 3);
    assert.equal(t.pooled_log, LN2);
    assert.equal(f.stations[S1]!.region, "none");
    assert.deepEqual(f, norm(refFit(h)));
  });
  it("bands with no rows are absent; band adj is median(band) − pooled; even-n medians", async () => {
    const rows: HistoryRow[] = [
      row({ key: S1, region: "R1", start: day(1), band: "mild", obs_mm: 190 }), // ln 2
      row({ key: S1, region: "R1", start: day(2), band: "mild", obs_mm: 0 }), // ln 0.1
      row({ key: K3, region: "R2", start: day(1), band: "warm", obs_mm: 40 }), // ln 0.5
      row({ key: K3, region: "R2", start: day(2), band: "warm", obs_mm: 90 }), // 0
    ];
    const f = (await fit(history(rows))) as Factors;
    const t = f.tables["2"]!;
    // all x sorted: ln .1, ln .5, 0, ln 2 → pooled = (ln .5 + 0)/2
    const pooled = Math.log(0.5) / 2;
    assert.equal(t.pooled_log, Math.round(pooled * 1e6) / 1e6);
    assert.deepEqual(Object.keys(t.band), ["mild", "warm"]);
    const mild = (Math.log(2) + Math.log(0.1)) / 2 - pooled;
    assert.equal(t.band.mild!.adj_log, Math.round(mild * 1e6) / 1e6);
    assert.deepEqual(Object.keys(t.stations[S1]!.bands), ["mild"]);
    assert.deepEqual(f, norm(refFit(history(rows))));
  });
  it("a region with n ≥ 15 gets its own residuals x − median(r), r6, ascending", async () => {
    const rows: HistoryRow[] = [];
    for (let d = 1; d <= 15; d++)
      rows.push(row({ key: K2, region: "Big", start: day(d), obs_mm: 80 + 10 * d }));
    for (let d = 1; d <= 14; d++) rows.push(row({ key: K3, region: "Small", start: day(d) }));
    const f = (await fit(history(rows))) as Factors;
    const t = f.tables["2"]!;
    assert.deepEqual(Object.keys(t.residuals), ["pooled", "Big"]);
    const xs = rows.slice(0, 15).map((r) => Math.log((r.obs_mm + 10) / 100));
    const m = xs[7]!;
    assert.deepEqual(
      t.residuals["Big"],
      xs.map((x) => Math.round((x - m) * 1e6) / 1e6).sort((a, b) => a - b),
    );
    assert.equal(t.residuals["pooled"]!.length, 29);
    assert.deepEqual(f, norm(refFit(history(rows))));
  });
  it("fit is pure: same input, same output; the input is not changed", async () => {
    const h = h8();
    const before = JSON.stringify(h);
    const a = await fit(h);
    const b = await fit(h);
    assert.deepEqual(a, b);
    assert.equal(JSON.stringify(h), before);
  });
});

describe("test 11: research parity on the real data/history.json (table 3)", () => {
  const real = (): History => JSON.parse(readFileSync(DATA_HISTORY, "utf8")) as History;
  const e2 = (x: number) => Math.round(Math.exp(x) * 100) / 100;
  it("history v2: exp(pooled) 1.12, AK-coastal exp(shrunk) 0.78, cold 1.10, mild 0.74", async () => {
    const f = (await fit(real())) as Factors;
    const t = f.tables["3"]!;
    assert.equal(t.n, 422);
    assert.equal(e2(t.pooled_log), 1.12);
    assert.equal(e2(t.regions["AK-coastal"]!.shrunk_log), 0.78);
    assert.equal(e2(t.band.cold!.adj_log), 1.1);
    assert.equal(e2(t.band.mild!.adj_log), 0.74);
    assert.equal(e2(t.pooled_log + t.band.cold!.adj_log), 1.23); // unknown region (none), cold
    assert.equal(e2(t.pooled_log + t.band.mild!.adj_log), 0.83); // unknown region (none), mild
  });
  it("station 1103 mild: n 18, exp(median) 1.17 (§11.14 A9)", async () => {
    // §11.14 A9: the §11.5 median of the 18
    // mild 3-day rows of data/history.json is (0.153992 + 0.158834)/2 = 0.156413 → exp 1.1693 → 1.17.
    const f = (await fit(real())) as Factors;
    const b = f.tables["3"]!.stations[S1]!.bands.mild!;
    assert.equal(b.n, 18);
    assert.equal(e2(b.median_log), 1.17);
  });
  it("every station key has one region; tables 1, 2, 3, 4 exist (A15: history v3)", async () => {
    const f = (await fit(real())) as Factors;
    assert.deepEqual(Object.keys(f.tables), ["1", "2", "3", "4"]);
    assert.equal(f.stations[S1]!.region, "AK-coastal");
    assert.equal(f.stations["jma-amedas:12471"]!.region, "Hokkaido");
  });
  it("the tool's fit equals the independent reference fit on the real history", async () => {
    assert.deepEqual(await fit(real()), norm(refFit(real())));
  });
  it("PO8: data/factors.json deep-equals fit(data/history.json)", async () => {
    assert.ok(
      existsSync(DATA_FACTORS),
      "data/factors.json is missing (run the tool's fit command)",
    );
    const factors: unknown = JSON.parse(readFileSync(DATA_FACTORS, "utf8"));
    assert.deepEqual(factors, await fit(real()));
    assert.equal(readFileSync(DATA_FACTORS, "utf8"), jsonText(factors), "2-space JSON + newline");
  });
});

// ---------------------------------------------------------------- the `fit` command

function writeHist(dir: string, h: unknown, name = "history.json"): string {
  const p = join(dir, name);
  writeFileSync(p, typeof h === "string" ? h : jsonText(h));
  return p;
}

describe("`fit --history h --out f` (§11.4.10)", () => {
  it("writes fit(h) as 2-space JSON + newline, exit 0", async () => {
    const d = makeTmpDir("pricing-fit");
    const h = writeHist(d, h8());
    const out = join(d, "factors.json");
    const r = await runCli(["fit", "--history", h, "--out", out]);
    assert.equal(r.code, 0, r.all);
    assert.equal(readFileSync(out, "utf8"), jsonText(want8(h8())));
  });
  it("--out equal to --history → refused, input untouched", async () => {
    const d = makeTmpDir("pricing-fit");
    const h = writeHist(d, h8());
    const before = readFileSync(h, "utf8");
    assertRefused(
      await runCli(["fit", "--history", h, "--out", h]),
      "output would overwrite an input",
    );
    assert.equal(readFileSync(h, "utf8"), before);
    assertRefused(
      await runCli(["fit", "--history", h, "--out", `${d}/./history.json`]),
      "output would overwrite an input",
    );
  });
  it("flags: missing --out, unknown flag, repeated flag, missing value → refused", async () => {
    const d = makeTmpDir("pricing-fit");
    const h = writeHist(d, h8());
    const out = join(d, "f.json");
    assertRefused(await runCli(["fit", "--history", h]), "missing required flag --out");
    assertRefused(
      await runCli(["fit", "--history", h, "--out", out, "--bogus", "1"]),
      "unknown flag --bogus",
    );
    assertRefused(
      await runCli(["fit", "--history", h, "--history", h, "--out", out]),
      "--history was given twice",
    );
    assertRefused(await runCli(["fit", "--history", h, "--out"]), "--out needs a value");
    assert.equal(existsSync(out), false);
  });
  it("an unknown command → refused", async () => {
    const r = await runCli(["refit"]);
    assert.equal(r.code, 2, r.all);
  });

  const bad: [string, (h: History) => unknown, string][] = [
    [
      "duplicate (origin, key, start, n_days)",
      (h) => ({ ...h, rows: [...h.rows, h.rows[0]] }),
      "the history is malformed",
    ],
    [
      "one station with two regions",
      (h) => ({
        ...h,
        rows: h.rows.map((r, i) => (i === 0 ? { ...r, region: "R9" } : r)),
      }),
      `station ${S1} has two regions`,
    ],
    [
      "rows not sorted by (n_days, key, start, origin)",
      (h) => ({ ...h, rows: [...h.rows].reverse() }),
      "the history is malformed",
    ],
    ["an unknown top-level key", (h) => ({ ...h, extra: 1 }), "the history is malformed"],
    [
      "wrong format",
      (h) => ({ ...h, format: "pow.pricing-history/2" }),
      "the history is malformed",
    ],
    [
      "an unknown row key",
      (h) => ({ ...h, rows: h.rows.map((r, i) => (i === 0 ? { ...r, x: 1 } : r)) }),
      "the history is malformed",
    ],
    [
      "n_days 5",
      (h) => ({ ...h, rows: h.rows.map((r) => ({ ...r, n_days: 5 })) }),
      "the history is malformed",
    ],
    [
      // §11.14 A15 supersedes the old "n_days 1" case: 1 is now valid, 0 is the lower refusal
      "n_days 0",
      (h) => ({ ...h, rows: h.rows.map((r) => ({ ...r, n_days: 0 })) }),
      "the history is malformed",
    ],
    [
      "band hot",
      (h) => ({ ...h, rows: h.rows.map((r, i) => (i === 0 ? { ...r, band: "hot" } : r)) }),
      "the history is malformed",
    ],
    [
      "obs_mm 4001",
      (h) => ({ ...h, rows: h.rows.map((r, i) => (i === 0 ? { ...r, obs_mm: 4001 } : r)) }),
      "the history is malformed",
    ],
    [
      "obs_mm 1.5 (not an integer)",
      (h) => ({ ...h, rows: h.rows.map((r, i) => (i === 0 ? { ...r, obs_mm: 1.5 } : r)) }),
      "the history is malformed",
    ],
    [
      "fc_mean_mm 20000.1",
      (h) => ({
        ...h,
        rows: h.rows.map((r, i) => (i === 0 ? { ...r, fc_mean_mm: 20000.1 } : r)),
      }),
      "the history is malformed",
    ],
    [
      "fc_mean_mm with two decimals",
      (h) => ({ ...h, rows: h.rows.map((r, i) => (i === 0 ? { ...r, fc_mean_mm: 90.25 } : r)) }),
      "the history is malformed",
    ],
    [
      "a key of another network",
      (h) => ({
        ...h,
        rows: h.rows.map((r, i) => (i === 0 ? { ...r, key: "meteoswiss:DAV" } : r)),
      }),
      "the history is malformed",
    ],
    [
      "origin other than research | market:<id>",
      (h) => ({ ...h, rows: h.rows.map((r, i) => (i === 0 ? { ...r, origin: "manual" } : r)) }),
      "the history is malformed",
    ],
    [
      "a note of 201 characters",
      (h) => ({
        ...h,
        rows: h.rows.map((r, i) => (i === 0 ? { ...r, note: "x".repeat(201) } : r)),
      }),
      "the history is malformed",
    ],
    [
      "a note with a TAB",
      (h) => ({ ...h, rows: h.rows.map((r, i) => (i === 0 ? { ...r, note: "a\tb" } : r)) }),
      "the history is malformed",
    ],
    [
      "an empty note",
      (h) => ({ ...h, rows: h.rows.map((r, i) => (i === 0 ? { ...r, note: "" } : r)) }),
      "the history is malformed",
    ],
    [
      "a note with U+200B (Cf)",
      (h) => ({ ...h, rows: h.rows.map((r, i) => (i === 0 ? { ...r, note: "a​b" } : r)) }),
      "the history is malformed",
    ],
    [
      "a note with U+2028 (Zl)",
      (h) => ({ ...h, rows: h.rows.map((r, i) => (i === 0 ? { ...r, note: "a b" } : r)) }),
      "the history is malformed",
    ],
    ["not JSON", () => "{ not json", "the history is malformed"],
  ];
  for (const [what, mutate, frag] of bad)
    it(`refused: ${what}`, async () => {
      const d = makeTmpDir("pricing-fit");
      const h = writeHist(d, mutate(h8()));
      const out = join(d, "factors.json");
      assertRefused(await runCli(["fit", "--history", h, "--out", out]), frag);
      assert.equal(existsSync(out), false, "nothing written");
    });
  it("a note of exactly 200 characters is accepted and never used by the fit", async () => {
    const d = makeTmpDir("pricing-fit");
    const h0 = h8();
    const h = {
      ...h0,
      rows: h0.rows.map((r, i) => (i === 0 ? { ...r, note: "é".repeat(200) } : r)),
    };
    const p = writeHist(d, h);
    const out = join(d, "factors.json");
    const r = await runCli(["fit", "--history", p, "--out", out]);
    assert.equal(r.code, 0, r.all);
    const f = JSON.parse(readFileSync(out, "utf8")) as Factors;
    const plain = want8(h0);
    // only history_sha256 changes (the note is part of the hashed history)
    assert.deepEqual({ ...f, history_sha256: "" }, { ...plain, history_sha256: "" });
    assert.equal(f.history_sha256, sha256hex(canonical(h)));
  });
  it("§11.14 A9: an existing --out → refused, file untouched", async () => {
    const d = makeTmpDir("pricing-fit");
    const h = writeHist(d, h8());
    const out = join(d, "factors.json");
    writeFileSync(out, "keep");
    const r = await runCli(["fit", "--history", h, "--out", out]);
    assert.equal(r.code, 2, r.all);
    assert.equal(readFileSync(out, "utf8"), "keep");
  });
  for (const name of ["pooled", "__proto__", "constructor", "prototype"])
    it(`§11.14 A5: a history region named ${name} → refused (never a table key)`, async () => {
      const d = makeTmpDir("pricing-fit");
      const h0 = h8();
      const h = {
        ...h0,
        rows: h0.rows.map((r) => (r.region === "R2" ? { ...r, region: name } : r)),
      };
      const p = writeHist(d, h);
      const out = join(d, "factors.json");
      const r = await runCli(["fit", "--history", p, "--out", out]);
      assert.equal(r.code, 2, r.all);
      assert.equal(existsSync(out), false);
    });
  it("a missing history file → exit 1 or refused, nothing written", async () => {
    const d = makeTmpDir("pricing-fit");
    const out = join(d, "factors.json");
    const r = await runCli(["fit", "--history", join(d, "nope.json"), "--out", out]);
    assert.ok(r.code === 1 || r.code === 2, r.all);
    assert.equal(existsSync(out), false);
  });
});
