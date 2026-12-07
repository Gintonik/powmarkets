// The measured line's curve never goes past a reading (lib/monotone.ts; the POW Map has the same function).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { monotonePath } from "../../src/lib/monotone.ts";

/** Samples of each cubic segment of an "M x y C … x y" path: [segment index, x, y]. */
function samples(d: string): { seg: number; x: number; y: number }[] {
  const nums = d.replace(/[MC]/g, " ").trim().split(/\s+/).map(Number);
  const out: { seg: number; x: number; y: number }[] = [];
  let [x0, y0] = [nums[0]!, nums[1]!];
  for (let i = 2, seg = 0; i + 5 < nums.length + 0; i += 6, seg++) {
    const [ax, ay, bx, by, x1, y1] = nums.slice(i, i + 6) as [number, number, number, number, number, number];
    for (let k = 0; k <= 20; k++) {
      const t = k / 20;
      const u = 1 - t;
      out.push({ seg, x: u * u * u * x0 + 3 * u * u * t * ax + 3 * u * t * t * bx + t * t * t * x1, y: u * u * u * y0 + 3 * u * u * t * ay + 3 * u * t * t * by + t * t * t * y1 });
    }
    [x0, y0] = [x1, y1];
  }
  return out;
}

describe("monotone curve", () => {
  const cases: [number, number][][] = [
    [[0, 100], [10, 100], [20, 100], [30, 60], [40, 60], [50, 20], [60, 20]], // steps up (screen y falls)
    [[0, 100], [5, 100], [6, 80], [30, 80], [31, 40], [80, 40]], // sharp jumps, long flats
    [[0, 50], [10, 40], [20, 60], [30, 55], [40, 70]], // ups and downs
  ];
  it("passes through every point and stays between each pair", () => {
    for (const pts of cases) {
      const d = monotonePath(pts);
      for (const p of pts) assert.ok(d.includes(`${p[0].toFixed(1)} ${p[1].toFixed(1)}`), `${p} in ${d}`);
      for (const s of samples(d)) {
        const a = pts[s.seg]!;
        const b = pts[s.seg + 1]!;
        assert.ok(s.y >= Math.min(a[1], b[1]) - 0.11 && s.y <= Math.max(a[1], b[1]) + 0.11, `segment ${s.seg} overshoots: ${s.y}`);
        assert.ok(s.x >= a[0] - 0.11 && s.x <= b[0] + 0.11);
      }
    }
  });
  it("short inputs", () => {
    assert.equal(monotonePath([]), "");
    assert.equal(monotonePath([[1, 2]]), "M1.0 2.0");
    assert.equal(monotonePath([[1, 2], [3, 4]]), "M1.0 2.0L3.0 4.0");
  });
  it("the same function as the POW Map's", () => {
    const src = readFileSync(fileURLToPath(new URL("../../src/lib/monotone.ts", import.meta.url)), "utf8");
    assert.match(src, /pow-map src\/monotone\.ts/);
  });
});
