// docs/pricing.md §11.4.2, §11.4.3, §11.6 and §11.10 tests 5, 6, 7 and 12: forecast window and
// totals (P1), T and band (P2), F and the `small` block, Open-Meteo request URLs and response
// validation, run through `price` with injected fetch bodies (synthetic, plus the recorded real
// Open-Meteo bodies in fixtures/pricing/real/).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  DET_MODELS,
  ENS_MODELS,
  H,
  MIB,
  REAL,
  alyeska,
  assertPricing,
  assertRefused,
  detSeries,
  detUrl,
  ensUrl,
  filesUnder,
  isoMin,
  makeEnv,
  pricingFile,
  refPricing,
  runPrice,
  sounkyo,
  urlParts,
  windowHours,
  wsMs,
  weMs,
  SRC,
  type DetModel,
  type DetSeries,
  type Env,
  type OmBody,
  type RunResult,
  type Scenario,
  type V,
} from "../../helpers/pricing.ts";

const arr =
  (xs: V[]) =>
  (i: number): V =>
    i < xs.length ? xs[i]! : 0;
/** A run expected to match the reference exactly. */
async function priced(sc: Scenario, extra: string[] = []) {
  const e = makeEnv();
  const ref = await refPricing(sc, e.tableBytes);
  const r = await runPrice(e, sc, extra);
  assert.equal(r.code, ref.exit, r.all);
  const j = pricingFile(e).json;
  assertPricing(j, ref.file);
  return { e, r, j, ref };
}
/** A run expected to fail before writing anything. */
function nothingWritten(e: Env): void {
  assert.deepEqual(filesUnder(e.records), [], "nothing written");
}
async function refusedRun(sc: Scenario, frag: string): Promise<RunResult> {
  const e = makeEnv();
  const r = await runPrice(e, sc);
  assertRefused(r, frag);
  nothingWritten(e);
  return r;
}
async function failedRun(sc: Scenario): Promise<RunResult> {
  const e = makeEnv();
  const r = await runPrice(e, sc);
  assert.equal(r.code, 1, r.all);
  nothingWritten(e);
  return r;
}
const editDet = (f: (b: OmBody) => void): Pick<Scenario, "edit"> => ({
  edit: (name, b) => {
    if (name === "det") f(b);
  },
});
/** Index in the body's hourly arrays of a window hour (window hour i). */
const bodyIndex = (sc: Scenario, i: number, b: OmBody) =>
  (b.hourly["time"] as string[]).indexOf(isoMin(windowHours(wsMs(sc), weMs(sc))[i]!));

describe("test 5: window hours ws < t ≤ we and request dates", () => {
  const sc = sounkyo({
    det: {
      ecmwf_ifs025: detSeries(0.25, 1, -3),
      gfs_seamless: detSeries(0.25, 1, -3),
      icon_seamless: detSeries(0.25, 1, -3),
      gem_seamless: detSeries(0.25, 1, -3),
    },
  });
  it("helper self-check: Asia/Tokyo 2026-12-03 08:00..2026-12-05 08:00 → 48 hours 12-03T00Z..12-04T23Z", () => {
    const hs = windowHours(wsMs(sc), weMs(sc));
    assert.equal(hs.length, 48);
    assert.equal(isoMin(hs[0]!), "2026-12-03T00:00");
    assert.equal(isoMin(hs[47]!), "2026-12-04T23:00");
    assert.equal(wsMs(sc), Date.UTC(2026, 11, 2, 23));
  });
  it("totals cover exactly the 48 hours (2026-12-02T23:00Z excluded): 48 × 0.25 cm → 120 mm", async () => {
    const { j } = await priced(sc);
    for (const d of j.forecast.deterministic) assert.equal(d.snow_mm, 120);
    assert.equal(j.forecast.F_mm, 120);
    assert.equal(j.window.n_days, 2);
    assert.equal(j.window.start, String(Date.UTC(2026, 11, 2, 23) / 1000));
  });
  it("requests: start_date 2026-12-02, end_date 2026-12-04, timezone GMT, params in §11.6 order", async () => {
    const e = makeEnv();
    const r = await runPrice(e, sc);
    assert.notEqual(r.code, 2, r.all);
    const s = SRC[411]!;
    assert.deepEqual(urlParts(r.net.reqs[0]!.url), urlParts(detUrl(s, "2026-12-02", "2026-12-04")));
    ENS_MODELS.forEach((m, k) => {
      assert.deepEqual(
        urlParts(r.net.reqs[1 + k]!.url),
        urlParts(ensUrl(s, m, "2026-12-02", "2026-12-04")),
      );
    });
  });
  it("a null in the first or last window hour → forecast incomplete; a null just outside → fine", async () => {
    for (const i of [0, 47]) {
      const s2 = {
        ...sc,
        ...editDet((b) => (b.hourly["snowfall_icon_seamless"]![bodyIndex(sc, i, b)] = null)),
      };
      await refusedRun(s2, "forecast incomplete: icon_seamless");
    }
    const outside = {
      ...sc,
      ...editDet((b) => {
        const t = b.hourly["time"] as string[];
        b.hourly["snowfall_icon_seamless"]![t.indexOf("2026-12-02T23:00")] = null;
        b.hourly["precipitation_icon_seamless"]![t.indexOf("2026-12-02T23:00")] = null;
        b.hourly["temperature_2m_icon_seamless"]![t.indexOf("2026-12-02T23:00")] = null;
      }),
    };
    await priced(outside);
  });
});

describe("test 6: T and band (P2): mean of the per-model precipitation-weighted temperatures", () => {
  const four = (
    a: DetSeries,
    b: DetSeries,
    c: DetSeries,
    d: DetSeries,
  ): Record<DetModel, DetSeries> => ({
    ecmwf_ifs025: a,
    gfs_seamless: b,
    icon_seamless: c,
    gem_seamless: d,
  });
  it("A p=[2,0,1] t=[−3,5,0] → −2.00; B → 1.00; C all p=0 → null; D → −1.50; T −0.83, mild", async () => {
    const sc = alyeska({
      det: four(
        { snow: () => 0.5, precip: arr([2, 0, 1]), temp: arr([-3, 5, 0]) },
        { snow: () => 0.5, precip: arr([1]), temp: arr([1]) },
        { snow: () => 0.5, precip: () => 0, temp: () => 7 },
        { snow: () => 0.5, precip: arr([1, 1]), temp: arr([-2, -1]) },
      ),
    });
    const { j } = await priced(sc);
    assert.deepEqual(
      j.forecast.deterministic.map((d) => d.t_wet_c),
      [-2, 1, null, -1.5],
    );
    assert.deepEqual(
      j.forecast.deterministic.map((d) => d.precip_mm),
      [3, 1, 0, 2],
    );
    assert.equal(j.forecast.T_c, -0.83);
    assert.equal(j.forecast.band, "mild");
  });
  const at = (T: number) =>
    alyeska({
      det: four(
        detSeries(0.5, 1, T),
        detSeries(0.5, 1, T),
        detSeries(0.5, 1, T),
        detSeries(0.5, 1, T),
      ),
    });
  for (const [T, band] of [
    [-1.5, "mild"],
    [-1.51, "cold"],
    [0.49, "mild"],
    [0.5, "warm"],
  ] as const)
    it(`limit: T ${T} → ${band}`, async () => {
      const { j, r } = await priced(at(T));
      assert.equal(j.forecast.T_c, T);
      assert.equal(j.forecast.band, band);
      if (band === "warm") {
        assert.equal(r.code, 3);
        // §11.14 A25.3: on the mean P (all four models equal) the warm fair line is 5 in (114 mm): only `warm`
        // blocks
        assert.deepEqual(
          j.blocks.map((b) => b.code),
          ["warm"],
        );
        assert.deepEqual(
          j.blocks[0],
          { code: "warm", text: "warm storm: T = +0.50 C (>= +0.5 C)" }, // §11.14 A9: ASCII only,
        );
      } else assert.equal(j.blocks.length, 0);
    });
  it("all four null → T null, band null, block no_precip (factor still computed, with band mild)", async () => {
    const sc = alyeska({
      det: four(
        detSeries(0.5, 0, 1),
        detSeries(0.5, 0, 1),
        detSeries(0.5, 0, 1),
        detSeries(0.5, 0, 1),
      ),
    });
    const { j, r } = await priced(sc);
    assert.equal(r.code, 3);
    assert.equal(j.forecast.T_c, null);
    assert.equal(j.forecast.band, null);
    assert.deepEqual(j.blocks, [{ code: "no_precip", text: "no precipitation in any model" }]);
    assert.equal(j.decision, "do_not_open");
  });
});

describe("test 7: F = r1(mean of the four snow_mm) and the `small` block", () => {
  const first = (cm: number): DetSeries => ({ snow: arr([cm]), precip: () => 1, temp: () => -3 });
  it("164.0/459.0/299.0/73.0 → F 248.8", async () => {
    const sc = alyeska({
      det: {
        ecmwf_ifs025: first(16.4),
        // 45.9 cm over two hours (A7: at most 30 cm in one hour)
        gfs_seamless: { snow: arr([22.95, 22.95]), precip: () => 1, temp: () => -3 },
        icon_seamless: first(29.9),
        gem_seamless: first(7.3),
      },
    });
    const { j } = await priced(sc);
    assert.deepEqual(
      j.forecast.deterministic.map((d) => d.snow_mm),
      [164, 459, 299, 73],
    );
    assert.equal(j.forecast.F_mm, 248.8);
  });
  it("F 99.9 → small (exit 3); F 100.0 → no block", async () => {
    const all = (cm: number) =>
      alyeska({
        det: {
          ecmwf_ifs025: first(cm),
          gfs_seamless: first(cm),
          icon_seamless: first(cm),
          gem_seamless: first(cm),
        },
      });
    const a = await priced(all(9.99));
    assert.equal(a.j.forecast.F_mm, 99.9);
    // §11.14 A9: the text floors F to one decimal of a cm (99.9 mm → 9.9 cm)
    assert.deepEqual(a.j.blocks, [{ code: "small", text: "forecast 9.9 cm is under 10 cm" }]);
    assert.equal(a.r.code, 3);
    const b = await priced(all(10));
    assert.equal(b.j.forecast.F_mm, 100);
    assert.deepEqual(b.j.blocks, []);
    assert.equal(b.r.code, 0);
  });
});

describe("test 12: Open-Meteo validation (§11.6)", () => {
  const realBody = (f: string) => readFileSync(join(REAL, f));
  it("the recorded real Open-Meteo bodies (2026-12-01) are accepted and priced as the reference", async () => {
    const sc = alyeska({
      nowMs: Date.parse("2026-12-01T18:03:26Z"),
      respond: (name) => {
        if (name === "det") return new Response(realBody("om-deterministic.json.body"));
        if (name.startsWith("ens:"))
          return new Response(realBody(`om-ensemble-${name.slice(4)}.json.body`));
        return undefined;
      },
    });
    const { j } = await priced(sc);
    assert.deepEqual(
      j.forecast.ensemble.map((x) => x.members_mm.length),
      [51, 31, 40, 21],
    );
  });
  const cases: [string, Partial<Scenario>][] = [
    ["a missing key", editDet((b) => delete b.hourly["snowfall_gfs_seamless"])],
    ["a length mismatch", editDet((b) => b.hourly["precipitation_icon_seamless"]!.pop())],
    [
      "a non-hourly step",
      editDet((b) => {
        const t = b.hourly["time"] as string[];
        t[5] = isoMin(Date.parse(`${t[5]!}:00Z`) + 1_800_000);
      }),
    ],
    ["utc_offset_seconds 3600", editDet((b) => (b["utc_offset_seconds"] = 3600))],
    ["wrong snowfall unit (mm)", editDet((b) => (b.hourly_units["snowfall_ecmwf_ifs025"] = "mm"))],
    [
      "wrong temperature unit (°F)",
      editDet((b) => (b.hourly_units["temperature_2m_gem_seamless"] = "°F")),
    ],
    [
      "wrong precipitation unit (inch)",
      editDet((b) => (b.hourly_units["precipitation_gfs_seamless"] = "inch")),
    ],
    ["elevation off by 2", editDet((b) => (b["elevation"] = 459))],
    [
      "a string value in a window hour",
      editDet((b) => {
        const t = b.hourly["time"] as string[];
        b.hourly["snowfall_gem_seamless"]![t.indexOf("2026-12-03T00:00")] = "0.1";
      }),
    ],
    [
      "time that does not cover the window",
      editDet((b) => {
        for (const k of Object.keys(b.hourly)) b.hourly[k] = b.hourly[k]!.slice(0, -24);
      }),
    ],
    [
      "time not an array",
      editDet((b) => (b.hourly["time"] = "2026-12-02T00:00" as unknown as string[])),
    ],
    [
      "a body that is not JSON",
      { respond: (n) => (n === "det" ? new Response("<html>") : undefined) },
    ],
    ["a JSON array body", { respond: (n) => (n === "det" ? new Response("[]") : undefined) }],
    [
      "an ensemble member with a wrong unit",
      {
        edit: (name, b) => {
          if (name === "ens:gfs025") b.hourly_units["snowfall_member03"] = "mm";
        },
      },
    ],
  ];
  for (const [what, o] of cases)
    it(`malformed: ${what} → refused \`malformed … response\``, async () => {
      await refusedRun(alyeska(o), "malformed ");
    });
  it("a negative snowfall or precipitation in a window hour → refused", async () => {
    for (const k of ["snowfall_gem_seamless", "precipitation_ecmwf_ifs025"]) {
      const sc = alyeska(
        editDet((b) => {
          const t = b.hourly["time"] as string[];
          b.hourly[k]![t.indexOf("2026-12-03T00:00")] = -0.1;
        }),
      );
      const line = await refusedRun(sc, "").then((r) => r.all);
      assert.ok(/malformed |forecast incomplete: |forecast implausible: /.test(line), line);
    }
  });
  it("the deterministic response is named `deterministic` in the message", async () => {
    await refusedRun(
      alyeska(editDet((b) => (b["utc_offset_seconds"] = 3600))),
      "malformed deterministic response: ",
    );
  });
  it("elevation off by exactly 1 is accepted", async () => {
    await priced(alyeska(editDet((b) => (b["elevation"] = 458))));
  });
  it("`error: true` → refused `Open-Meteo error: <reason>`, control characters removed, ≤ 200 chars", async () => {
    const reason = `Bad\u0007 request\u001b${"x".repeat(300)}`;
    const sc = alyeska({
      respond: (n) =>
        n === "det" ? new Response(JSON.stringify({ error: true, reason })) : undefined,
    });
    const r = await refusedRun(sc, "Open-Meteo error: Bad request");
    const line = r.out.concat(r.err).find((l) => l.startsWith("refused:"))!;
    assert.ok(
      Array.from({ length: line.length }, (_, i) => line.charCodeAt(i)).every(
        (c) => c >= 0x20 && c !== 0x7f,
      ),
      "no control characters",
    );
    const tail = line.slice(line.indexOf("Open-Meteo error: ") + "Open-Meteo error: ".length);
    assert.ok(tail.length <= 200, `${tail.length} chars`);
    assert.ok(tail.startsWith("Bad requestxxx"));
  });
  it("a body > 8 MiB → exit 1, nothing written", async () => {
    await failedRun(
      alyeska({
        respond: (n) => (n === "det" ? new Response(new Uint8Array(8 * MIB + 1)) : undefined),
      }),
    );
  });
  it("status 500 (deterministic or one ensemble) → exit 1, nothing written", async () => {
    await failedRun(
      alyeska({ respond: (n) => (n === "det" ? new Response("{}", { status: 500 }) : undefined) }),
    );
    await failedRun(
      alyeska({
        respond: (n) =>
          n === "ens:icon_seamless" ? new Response("{}", { status: 500 }) : undefined,
      }),
    );
    await failedRun(
      alyeska({ respond: (n) => (n === "det" ? new Response("{}", { status: 201 }) : undefined) }),
    );
  });
  it("a timeout → exit 1, nothing written", async () => {
    await failedRun(
      alyeska({
        respond: (n) =>
          n === "ens:gfs025"
            ? new DOMException("The operation timed out.", "TimeoutError")
            : undefined,
      }),
    );
  });
  it("a redirect (fetch with redirect: error rejects) → exit 1; every request used redirect: error", async () => {
    const r = await failedRun(
      alyeska({
        respond: (n) =>
          n === "det" ? new TypeError("fetch failed: unexpected redirect") : undefined,
      }),
    );
    for (const q of r.net.reqs) assert.equal(q.init?.redirect, "error");
  });
  it("a null in a deterministic window hour → refused `forecast incomplete: <model>`", async () => {
    const sc = alyeska(
      editDet((b) => {
        const t = b.hourly["time"] as string[];
        b.hourly["temperature_2m_gfs_seamless"]![t.indexOf("2026-12-03T05:00")] = null;
      }),
    );
    await refusedRun(sc, "forecast incomplete: gfs_seamless");
  });
  it("one ensemble member with a null → dropped and counted", async () => {
    const sc = alyeska({
      edit: (name, b) => {
        if (name !== "ens:icon_seamless") return;
        const t = b.hourly["time"] as string[];
        b.hourly["snowfall_member07"]![t.indexOf("2026-12-04T12:00")] = null;
      },
    });
    const { j } = await priced(sc);
    const icon = j.forecast.ensemble[2]!;
    assert.equal(icon.model, "icon_seamless");
    assert.equal(icon.dropped, 1);
    assert.equal(icon.members_mm.length, 39);
  });
  it("10 kept members are enough; 9 kept → refused `ensemble <model>: only 9 complete members`", async () => {
    const base = alyeska();
    const ten = alyeska({
      ens: { ...base.ens, gem_global: { members: 10, snow: base.ens.gem_global.snow } },
    });
    await priced(ten);
    const nine = alyeska({
      ens: {
        ...base.ens,
        gem_global: {
          members: 10,
          snow: (j, i) => (j === 4 && i === 3 ? null : base.ens.gem_global.snow(j, i)),
        },
      },
    });
    await refusedRun(nine, "ensemble gem_global: only 9 complete members");
  });
  it("ensemble members are the `snowfall` and `snowfall_memberNN` keys in response key order", async () => {
    const sc = alyeska({
      edit: (name, b) => {
        if (name !== "ens:gem_global") return;
        // move the control run to the end of the key order and add an unrelated key
        const h = b.hourly;
        const ctrl = h["snowfall"]!;
        delete h["snowfall"];
        h["snowfall"] = ctrl;
        h["snow_depth"] = ctrl.map(() => 1);
        b.hourly_units["snow_depth"] = "m";
      },
    });
    const { j } = await priced(sc);
    const gem = j.forecast.ensemble[3]!;
    assert.equal(gem.members_mm.length, 21);
    assert.equal(gem.members_mm[20], 45); // the control run (0.0625 cm/h × 72 h), now last
  });
  it("helper self-check: the scenario's det body has the real key shape", () => {
    const real = JSON.parse(
      readFileSync(join(REAL, "om-deterministic.json.body"), "utf8"),
    ) as OmBody;
    const keys = Object.keys(real.hourly);
    assert.deepEqual(keys, [
      "time",
      ...DET_MODELS.flatMap((m) => [`snowfall_${m}`, `precipitation_${m}`, `temperature_2m_${m}`]),
    ]);
    assert.equal(real["utc_offset_seconds"], 0);
    assert.equal(real.hourly_units["snowfall_ecmwf_ifs025"], "cm");
    assert.equal(real.hourly_units["temperature_2m_ecmwf_ifs025"], "°C");
    assert.equal((real.hourly["time"] as string[]).length, 96);
    assert.equal(H, 3_600_000);
  });
});

describe("§11.14 A7: plausibility bounds → `forecast implausible: <model>` (regression)", () => {
  /** Sets one window hour (2026-12-03T00:00Z) of a deterministic key. */
  const detAt = (key: string, v: number) =>
    alyeska(
      editDet((b) => {
        const t = b.hourly["time"] as string[];
        b.hourly[key]![t.indexOf("2026-12-03T00:00")] = v;
      }),
    );
  const bad: [string, number, string][] = [
    ["snowfall_gfs_seamless", 30.1, "gfs_seamless"],
    ["snowfall_gfs_seamless", -0.1, "gfs_seamless"],
    ["precipitation_icon_seamless", 100.1, "icon_seamless"],
    ["temperature_2m_gem_seamless", -60.1, "gem_seamless"],
    ["temperature_2m_ecmwf_ifs025", 50.1, "ecmwf_ifs025"],
  ];
  for (const [key, v, model] of bad)
    it(`${key} = ${v} → refused`, async () => {
      const r = await refusedRun(detAt(key, v), "");
      // a negative snowfall was already refused before A7 (§11.4.2: ≥ 0); either message is fine there
      if (key.startsWith("snowfall_") && v < 0)
        assert.match(r.all, /forecast implausible: gfs_seamless|malformed |forecast incomplete: /);
      else assert.match(r.all, new RegExp(`forecast implausible: ${model}`));
    });
  const ok: [string, number][] = [
    ["snowfall_gfs_seamless", 30],
    ["precipitation_icon_seamless", 100],
    ["temperature_2m_gem_seamless", -60],
    ["temperature_2m_ecmwf_ifs025", 50],
  ];
  for (const [key, v] of ok)
    it(`${key} = ${v} (the bound itself) is accepted`, async () => {
      await priced(detAt(key, v));
    });
  it("a deterministic window total ≥ 20000 mm → refused; just under is accepted", async () => {
    // 72 h × 28 cm = 2016 cm = 20160 mm (every hour within 0..30 cm)
    const at = (cm: number) =>
      alyeska({
        det: {
          ...alyeska().det,
          icon_seamless: { snow: () => cm, precip: () => 1, temp: () => -3 },
        },
      });
    const r = await refusedRun(at(28), "forecast implausible: icon_seamless");
    assert.equal(r.code, 2);
    await priced(at(27.5)); // 19800 mm
  });
  it("an ensemble member hour of −0.1 cm is accepted and summed as given; −0.11 and 30.1 refused", async () => {
    const base = alyeska();
    const ens = (v: number) =>
      alyeska({
        ens: {
          ...base.ens,
          gfs025: {
            members: 31,
            snow: (j, i) => (j === 3 && i === 5 ? v : base.ens.gfs025.snow(j, i)),
          },
        },
      });
    const { j } = await priced(ens(-0.1));
    // member 3: 72 h × (0.25 + 3/256) cm with one hour replaced by −0.1 cm
    const want = Math.round(10 * (71 * (0.25 + 3 / 256) - 0.1) * 10) / 10;
    assert.ok(Math.abs(j.forecast.ensemble[1]!.members_mm[3]! - want) <= 0.1);
    await refusedRun(ens(-0.11), "forecast implausible: gfs025");
    await refusedRun(ens(30.1), "forecast implausible: gfs025");
  });
  it("ensemble member count 10..80 per model: 80 accepted, 81 refused", async () => {
    const base = alyeska();
    const n = (k: number) =>
      alyeska({
        ens: { ...base.ens, ecmwf_ifs025: { members: k, snow: base.ens.ecmwf_ifs025.snow } },
      });
    await priced(n(80));
    await refusedRun(n(81), "forecast implausible: ecmwf_ifs025");
  });
});
