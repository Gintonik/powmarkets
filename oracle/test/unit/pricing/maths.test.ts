// docs/pricing.md §11.4.1, §11.4.5, §11.4.6 and §11.10 tests 1–4 and 19: the pure maths of the
// opening-odds tool (maths.ts). Hand vectors from the spec; PO5 (equal model weight), PO6 (clamp) and
// PO14 (monotone in the line). The module is loaded at call time (helpers/pricing.ts `maths`).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { GRID, maths, refHits, type Parts } from "../../helpers/pricing.ts";

/** Test 4 setup: log_f 0, residuals [0, 1]; ens models A [0, 90], B [90], C [0], D [0] (mm). */
const T4 = { logF: 0, res: [0, 1], models: [[0, 90], [90], [0], [0]] };
const t4Parts = (L: number): Parts[] =>
  T4.models.map((v) => ({ hits: refHits(T4.logF, T4.res, v, L), pairs: v.length * T4.res.length }));

describe("§11.4.1 rounding helpers r1/r2/r4/r6 (Math.round: half toward +∞)", () => {
  it("r1, r2, r4, r6 are Math.round(x·10^k)/10^k", async () => {
    const m = await maths();
    assert.equal(m.r1(248.75), 248.8);
    assert.equal(m.r1(-0.15), -0.1); // half toward +∞
    assert.equal(m.r1(0.25), 0.3);
    assert.equal(m.r2(-0.8333333), -0.83);
    assert.equal(m.r2(26.248055), 26.25);
    assert.equal(m.r2(1.005), 1); // 1.005·100 = 100.49999… in doubles: exactly Math.round(x·100)/100
    assert.equal(m.r4(Math.exp(0.25993)), 1.2968);
    assert.equal(m.r6(Math.LN2), 0.693147);
    assert.equal(m.r6(Math.log(1.2)), 0.182322);
    assert.equal(m.r6((5 * Math.LN2) / 20), 0.173287);
  });
});

describe("test 1: lr(o, f) = ln((o + 10)/(f + 10))", () => {
  it("lr(90, 40) = ln 2; lr(0, 0) = 0; lr(0, 90) = ln 0.1", async () => {
    const m = await maths();
    assert.equal(m.lr(90, 40), Math.log(2));
    assert.equal(m.lr(0, 0), 0);
    assert.equal(m.lr(0, 90), Math.log(0.1));
    assert.equal(m.lr(190, 90), Math.log(2));
  });
});

describe("test 2: median (Python statistics.median)", () => {
  it("[3,1,2] → 2; [4,1,3,2] → 2.5; numeric sort, not string sort", async () => {
    const m = await maths();
    assert.equal(m.median([3, 1, 2]), 2);
    assert.equal(m.median([4, 1, 3, 2]), 2.5);
    assert.equal(m.median([10, 9, 100]), 10);
    assert.equal(m.median([-1, -3, 2, 0.5]), -0.25);
    assert.equal(m.median([7]), 7);
  });
});

describe("test 3: roundHalfUpBps(num, den) = floor((20000·num + den)/(2·den)) in BigInt", () => {
  it("(1,32) → 313, (1,3) → 3333, (2,3) → 6667, (1,2) → 5000, (0,5) → 0", async () => {
    const m = await maths();
    const f = (a: bigint, b: bigint) => Number(m.roundHalfUpBps(a, b));
    assert.equal(f(1n, 32n), 313);
    assert.equal(f(1n, 3n), 3333);
    assert.equal(f(2n, 3n), 6667);
    assert.equal(f(1n, 2n), 5000);
    assert.equal(f(0n, 5n), 0);
    assert.equal(f(5n, 5n), 10000);
    assert.equal(f(1n, 20000n), 1); // exactly 0.5 bp rounds up
    assert.equal(f(1n, 20001n), 0);
  });
  it("exact on denominators far beyond 2^53", async () => {
    const m = await maths();
    const den = 4n * 20400n * 12400n * 16000n * 8400n * 10n ** 6n;
    const num = den / 2n + 1n; // a hair above 1/2
    assert.equal(Number(m.roundHalfUpBps(num, den)), 5000);
    assert.equal(Number(m.roundHalfUpBps(den / 20000n, den)), 1);
  });
});

describe("test 4: probability at a line, equal weight per model (P5, PO5)", () => {
  it("per-model hits: L 50 → A 2/4, B 2/2, C 0/2, D 0/2", async () => {
    const m = await maths();
    assert.deepEqual(
      T4.models.map((v) => m.hitsAt(T4.logF, T4.res, v, 50)),
      [2, 2, 0, 0],
    );
    assert.deepEqual(
      T4.models.map((v) => m.hitsAt(T4.logF, T4.res, v, 10)),
      [3, 2, 1, 1],
    );
    assert.deepEqual(
      T4.models.map((v) => m.hitsAt(T4.logF, T4.res, v, 100)),
      [1, 1, 0, 0],
    );
    assert.deepEqual(
      T4.models.map((v) => m.hitsAt(T4.logF, T4.res, v, 270)),
      [0, 0, 0, 0],
    );
  });
  it("pooled: L 50 → 3750 (member-pooled would be 4000), L 10 → 6875, L 100 → 1875, L 270 → 0", async () => {
    const m = await maths();
    const p50 = [
      { hits: 2, pairs: 4 },
      { hits: 2, pairs: 2 },
      { hits: 0, pairs: 2 },
      { hits: 0, pairs: 2 },
    ];
    assert.equal(m.pooledBps(p50), 3750);
    assert.notEqual(m.pooledBps(p50), 4000);
    assert.equal(
      m.pooledBps([
        { hits: 3, pairs: 4 },
        { hits: 2, pairs: 2 },
        { hits: 1, pairs: 2 },
        { hits: 1, pairs: 2 },
      ]),
      6875,
    );
    assert.equal(
      m.pooledBps([
        { hits: 1, pairs: 4 },
        { hits: 1, pairs: 2 },
        { hits: 0, pairs: 2 },
        { hits: 0, pairs: 2 },
      ]),
      1875,
    );
    assert.equal(m.pooledBps(t4Parts(270)), 0);
  });
  it("opening clamp: 1875 → 3000 (clamped), 0 → 3000; PO6 2999/3000/7000/7001", async () => {
    const m = await maths();
    assert.equal(m.clampBps(1875), 3000);
    assert.equal(m.clampBps(0), 3000);
    assert.equal(m.clampBps(2999), 3000);
    assert.equal(m.clampBps(3000), 3000);
    assert.equal(m.clampBps(5012), 5012);
    assert.equal(m.clampBps(7000), 7000);
    assert.equal(m.clampBps(7001), 7000);
    assert.equal(m.clampBps(10000), 7000);
  });
  it("pooled is formed as one rational and rounded once (1/4 · 1/8 → 312.5 → 313)", async () => {
    const m = await maths();
    const parts = [
      { hits: 1, pairs: 8 },
      { hits: 0, pairs: 8 },
      { hits: 0, pairs: 8 },
      { hits: 0, pairs: 8 },
    ];
    assert.equal(m.pooledBps(parts), 313);
    // per-model rounding first (1250, 0, 0, 0 → 312.5 → 313 or 312) must not change it either way:
    // 1/3 + 1/3 + 1/3 + 0 over 4 = 0.25 exactly → 2500 (per-model 3333·3/4 = 2499.75 → 2500, same)
    assert.equal(
      m.pooledBps([
        { hits: 1, pairs: 3 },
        { hits: 1, pairs: 3 },
        { hits: 1, pairs: 3 },
        { hits: 0, pairs: 3 },
      ]),
      2500,
    );
    // 1/7 · 4 models / 4 = 1/7 → 1428.57 → 1429 (per-model 1429 each → 1429, a sanity case)
    assert.equal(m.pooledBps([1, 1, 1, 1].map(() => ({ hits: 1, pairs: 7 }))), 1429);
    // 2/3, 1/3, 1/7, 0/5 → (1 + 1/7)/4 = 2/7 → 2857.14 → 2857
    assert.equal(
      m.pooledBps([
        { hits: 2, pairs: 3 },
        { hits: 1, pairs: 3 },
        { hits: 1, pairs: 7 },
        { hits: 0, pairs: 5 },
      ]),
      2857,
    );
  });
  it("nearest_50 (pooled ens) = 20 mm: L 10 is 0.6875, 20..90 all 0.375 (tie → lowest)", async () => {
    const m = await maths();
    const s = m.scanLines(t4Parts);
    assert.equal(s.nearest_50_mm, 20);
    assert.deepEqual(s.band_25_35_mm, []); // 0.375 > 0.35 on 20..90, 0.1875 at 100
  });
  it("band_25_35 is inclusive at 1/4 and 7/20, ascending", async () => {
    const m = await maths();
    // one model, 20 pairs: hits 7 (0.35) at L ≤ 30, 5 (0.25) at 40..50, 4 below 0.25 above
    const at = (L: number): Parts[] => [{ hits: L <= 30 ? 7 : L <= 50 ? 5 : 4, pairs: 20 }];
    const s = m.scanLines(at);
    assert.deepEqual(s.band_25_35_mm, [10, 20, 30, 40, 50]);
    assert.equal(s.nearest_50_mm, 10); // 0.35 is the closest to 1/2, first at 10
    const at2 = (L: number): Parts[] => [{ hits: L <= 30 ? 8 : 4, pairs: 20 }]; // 0.4 then 0.2
    assert.deepEqual(m.scanLines(at2).band_25_35_mm, []);
  });
  it("rounding boundary: residual 0.693147 (r6 of ln 2), v = 40, L = 90 → not a hit", async () => {
    const m = await maths();
    // exp(0.693147)·50 − 10 = 89.99996… < 90
    assert.equal(m.hitsAt(0, [0.693147], [40], 90), 0);
    assert.equal(m.hitsAt(0, [0.693147], [40], 89), 1);
    assert.equal(m.hitsAt(0, [Math.LN2 + 1e-9], [40], 90), 1);
  });
  it("hits uses exactly Math.exp(log_f + e)·(v + 10) − 10 >= L", async () => {
    const m = await maths();
    // log_f + e is summed first: exp(0.1 + 0.2) ≠ exp(0.1)·exp(0.2) in doubles near a boundary
    const logF = 0.1;
    const e = 0.2;
    const v = 40;
    const exact = Math.exp(logF + e) * (v + 10) - 10;
    const L = Math.ceil(exact);
    assert.equal(m.hitsAt(logF, [e], [v], L), exact >= L ? 1 : 0);
    assert.equal(m.hitsAt(logF, [e], [v], Math.floor(exact)), 1);
    assert.equal(m.hitsAt(logF, [e, -5], [v, 1000], 10), 2);
  });
});

describe("§11.4.6 point line: 10·floor((exp(log_f)·(F + 10) − 10)/10 + 0.5), at least 10", () => {
  it("hand values", async () => {
    const m = await maths();
    assert.equal(m.pointLineMm(0, 225), 230); // 22.5 + 0.5 = 23 → 230
    assert.equal(m.pointLineMm(0, 224), 220); // 22.4 + 0.5 = 22.9 → 220
    assert.equal(m.pointLineMm(0, 0), 10); // 0 → at least 10
    assert.equal(m.pointLineMm(-3, 5), 10);
    const lf = -0.165228;
    const want = 10 * Math.floor((Math.exp(lf) * (248.8 + 10) - 10) / 10 + 0.5);
    assert.equal(m.pointLineMm(lf, 248.8), want);
  });
});

/** A small deterministic PRNG (mulberry32), so failures reproduce. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("test 19 / PO14: P(YES) is non-increasing in the line", () => {
  it("random members, residuals and log_f: hits(L) non-increasing over the grid", async () => {
    const m = await maths();
    const r = rng(20261201);
    for (let k = 0; k < 40; k++) {
      const logF = Math.round((r() * 2 - 1) * 1e6) / 1e6;
      const res = Array.from(
        { length: 1 + Math.floor(r() * 30) },
        () => Math.round((r() * 3 - 1.5) * 1e6) / 1e6,
      );
      const totals = Array.from(
        { length: 1 + Math.floor(r() * 60) },
        () => Math.round(r() * 6000) / 10,
      );
      let prev = Infinity;
      for (const L of GRID) {
        const h = m.hitsAt(logF, res, totals, L);
        assert.ok(h <= prev, `case ${k}: hits(${L}) = ${h} > ${prev}`);
        assert.ok(h >= 0 && h <= totals.length * res.length);
        prev = h;
      }
    }
  });
  it("the pooled opening of four random models is non-increasing too", async () => {
    const m = await maths();
    const r = rng(7);
    for (let k = 0; k < 10; k++) {
      const logF = Math.round((r() - 0.5) * 1e6) / 1e6;
      const res = Array.from({ length: 25 }, () => Math.round((r() * 2 - 1) * 1e6) / 1e6);
      const models = [51, 31, 40, 21].map((n) =>
        Array.from({ length: n }, () => Math.round(r() * 5000) / 10),
      );
      let prev = Infinity;
      for (const L of GRID) {
        const b = m.pooledBps(
          models.map((v) => ({ hits: m.hitsAt(logF, res, v, L), pairs: v.length * res.length })),
        );
        assert.ok(b <= prev, `case ${k}: pooled(${L}) = ${b} > ${prev}`);
        prev = b;
      }
    }
  });
});
