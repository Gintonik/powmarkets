// Milestone C static checks: display isolation (docs/oracle.md O18, §13.3 "nothing reads it back into the
// oracle"), purity of schedule.ts and settle.ts (no clock, randomness, env or I/O; TEST-CONTRACT "Milestone C"),
// and the checker modules never reaching the inbox (O12).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { ORACLE_SRC } from "../../helpers/paths.ts";

const CHECKER = ["schedule.ts", "pins.ts", "settle.ts", "prune.ts"];

function allTs(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? allTs(p) : p.endsWith(".ts") ? [p] : [];
  });
}
/** Relative import/export specifiers of a file (static and dynamic). */
function specifiers(file: string): string[] {
  const text = readFileSync(file, "utf8");
  const out: string[] = [];
  const re =
    /(?:import|export)\s[^;]*?from\s*["']([^"']+)["']|import\s*\(\s*["']([^"']+)["']\s*\)|import\s*["']([^"']+)["']/gs;
  for (const m of text.matchAll(re)) out.push((m[1] ?? m[2] ?? m[3])!);
  return out;
}
/** Every oracle/src (and services/common) file reachable from `file` through relative imports. */
function closure(file: string): Set<string> {
  const seen = new Set<string>();
  const stack = [file];
  while (stack.length) {
    const f = stack.pop()!;
    if (seen.has(f)) continue;
    seen.add(f);
    for (const s of specifiers(f)) {
      if (!s.startsWith(".")) continue;
      const target = resolve(dirname(f), s);
      if (existsSync(target)) stack.push(target);
    }
  }
  return seen;
}
const rel = (f: string): string => relative(ORACLE_SRC, f).split("\\").join("/");

describe("static: the checker modules exist", () => {
  for (const m of [...CHECKER, "feed.ts"])
    it(`oracle/src/${m}`, () => {
      assert.ok(existsSync(join(ORACLE_SRC, m)), `${m} is missing`);
    });
});

describe("static: display isolation (O18)", () => {
  it("no module under oracle/src imports feed.ts (nothing reads the feed back)", () => {
    const offenders = allTs(ORACLE_SRC)
      // D39 (§13.3a) supersedes: the display recorder alone writes manual-source feeds through feed.ts.
      .filter((f) => rel(f) !== "feed.ts" && rel(f) !== "display-recorder.ts")
      .filter((f) => specifiers(f).some((s) => /(^|\/)feed(\.ts)?$/.test(s)));
    assert.deepEqual(offenders.map(rel), []);
  });

  it("feed.ts does not import display.ts (it reads its output, not the module)", () => {
    const deps = [...closure(join(ORACLE_SRC, "feed.ts"))].map(rel);
    assert.ok(!deps.includes("display.ts"), deps.join(", "));
  });

  for (const m of CHECKER)
    it(`${m} never reaches feed.ts, display.ts or inbox/, and names no feed path`, () => {
      const deps = [...closure(join(ORACLE_SRC, m))];
      const names = deps.map(rel);
      assert.ok(!names.includes("feed.ts"), names.join(", "));
      assert.ok(!names.includes("display.ts"), names.join(", "));
      assert.ok(!names.some((n) => n.startsWith("inbox/")), names.join(", "));
      for (const f of deps) {
        const text = readFileSync(f, "utf8");
        assert.ok(!text.includes("display.yaml"), `${rel(f)} names display.yaml`);
        assert.ok(!text.includes("pow-oracle-feed"), `${rel(f)} names the feed directory`);
      }
    });
});

describe("static: schedule.ts and settle.ts are pure", () => {
  const banned: [RegExp, string][] = [
    [/Date\.now/, "Date.now"],
    [/new Date\(\s*\)/, "new Date()"],
    [/Math\.random/, "Math.random"],
    [/\bprocess\./, "process."],
    [/\bperformance\./, "performance"],
    [/\bfetch\(/, "fetch("],
    [/["']node:(fs|sqlite|child_process|net|http|https)["']/, "an I/O module"],
  ];
  for (const m of ["schedule.ts", "settle.ts"])
    it(m, () => {
      const text = readFileSync(join(ORACLE_SRC, m), "utf8");
      for (const [re, what] of banned) assert.ok(!re.test(text), `${m} uses ${what}`);
    });
});

describe("static: §4.8 review (NO_DATA_TIMEOUT exported once)", () => {
  it("exactly one export of the 72 h constant under oracle/src, in schedule.ts", () => {
    const hits = allTs(ORACLE_SRC).flatMap((f) =>
      /export\s+const\s+NO_DATA_TIMEOUT\w*/.test(readFileSync(f, "utf8"))
        ? [...readFileSync(f, "utf8").matchAll(/export\s+const\s+(NO_DATA_TIMEOUT\w*)/g)].map(
            (m) => `${rel(f)}:${m[1]!}`,
          )
        : [],
    );
    assert.deepEqual(hits, ["schedule.ts:NO_DATA_TIMEOUT_MS"]);
  });
});
