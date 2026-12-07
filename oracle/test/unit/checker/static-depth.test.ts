// docs/oracle.md §20.14.10 isolation invariants, tested statically (plus one behavioural O50 check):
//  - O49 (depth settlement path): engines/depth/v1.ts, pins.ts and settle.ts reach depth data only through depth.ts,
//    depth-readers.ts, depth-snapshots.ts (pure, shared with the admin tools and the recorder). No checker module
//    imports engines/station-depth/, the display recorder, display.ts, stations.ts or admin/; none of those imports
//    pins, settle, signer/ or keyd/. The engine imports only adapter.ts types, depth.ts, depth-readers.ts,
//    depth-snapshots.ts and parser-id.ts (§20.14.2).
//  - O50 (alerts only): depth_seen and the §20.14.7 alerts are never read by anchor pins, day pins, observe or sign.
//  - O18 / O24 still hold for the new modules (display data never reaches settlement; the recorder imports nothing
//    from admin/, pins, settle, signer).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ORACLE_SRC } from "../../helpers/paths.ts";
import {
  AUTO_JMA,
  DAY,
  HOUR,
  burst,
  checkerRound,
  entry,
  freshChecker,
  steps,
  utc,
} from "../../helpers/depth-auto.ts";

function allTs(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? allTs(p) : p.endsWith(".ts") ? [p] : [];
  });
}
function specifiers(file: string): string[] {
  const text = readFileSync(file, "utf8");
  const out: string[] = [];
  const re =
    /(?:import|export)\s[^;]*?from\s*["']([^"']+)["']|import\s*\(\s*["']([^"']+)["']\s*\)|import\s*["']([^"']+)["']/gs;
  for (const m of text.matchAll(re)) out.push((m[1] ?? m[2] ?? m[3])!);
  return out;
}
function closure(file: string): Set<string> {
  const seen = new Set<string>();
  const stack = [file];
  while (stack.length) {
    const f = stack.pop()!;
    if (seen.has(f)) continue;
    seen.add(f);
    for (const s of specifiers(f)) {
      if (!s.startsWith(".")) continue;
      const t = resolve(dirname(f), s);
      if (existsSync(t)) stack.push(t);
    }
  }
  return seen;
}
const rel = (f: string): string => relative(ORACLE_SRC, f).split("\\").join("/");
const relDeps = (m: string): string[] => [...closure(join(ORACLE_SRC, m))].map(rel);

/** Display-side and admin modules (O49 "those"). */
const DISPLAY_SIDE = (): string[] =>
  [
    ...allTs(join(ORACLE_SRC, "engines", "station-depth")),
    ...allTs(join(ORACLE_SRC, "admin")),
    ...["display-recorder.ts", "display-recorder-main.ts", "display.ts", "stations.ts"].map((n) =>
      join(ORACLE_SRC, n),
    ),
  ]
    .filter((f) => existsSync(f))
    .map(rel);
const isDisplaySide = (n: string): boolean =>
  n.startsWith("engines/station-depth/") ||
  n.startsWith("admin/") ||
  ["display-recorder.ts", "display-recorder-main.ts", "display.ts", "stations.ts"].includes(n);

describe("O49: the depth engine's imports (§20.14.2)", () => {
  const ENGINE = join(ORACLE_SRC, "engines", "depth", "v1.ts");
  it("engines/depth/v1.ts exists", () => {
    assert.ok(existsSync(ENGINE));
  });
  it("imports only adapter.ts (types), depth.ts, depth-readers.ts, depth-snapshots.ts and parser-id.ts", () => {
    // A type-only import of sources.ts (SourceEntry, Engine) has no runtime effect and is accepted like adapter.ts
    // types; any runtime import outside the list fails.
    const allowed = new Set([
      "adapter.ts",
      "depth.ts",
      "depth-readers.ts",
      "depth-snapshots.ts",
      "parser-id.ts",
    ]);
    const text = readFileSync(ENGINE, "utf8");
    for (const m of text.matchAll(/import\s+([^;]*?)\s+from\s*["']([^"']+)["']/gs)) {
      const s = m[2]!;
      assert.ok(s.startsWith("."), `non-relative import ${s}`);
      const target = rel(resolve(dirname(ENGINE), s));
      if (allowed.has(target)) continue;
      assert.ok(
        target === "sources.ts" && /^type\s/.test(m[1]!),
        `engines/depth/v1.ts imports ${s} (${m[1]!})`,
      );
    }
  });
  it("its import of adapter.ts is type-only (no runtime cycle into the engine registry)", () => {
    const text = readFileSync(ENGINE, "utf8");
    for (const m of text.matchAll(/import\s+([^;]*?)\s+from\s*["']([^"']+adapter\.ts)["']/gs))
      assert.match(m[1]!, /^type\s/, `runtime import of adapter.ts: ${m[0]}`);
  });
  it("is pure: no clock, randomness, env, network or I/O module", () => {
    const text = readFileSync(ENGINE, "utf8");
    for (const [re, what] of [
      [/Date\.now/, "Date.now"],
      [/new Date\(\s*\)/, "new Date()"],
      [/Math\.random/, "Math.random"],
      [/\bprocess\./, "process."],
      [/\bfetch\(/, "fetch("],
      [/["']node:(fs|fs\/promises|sqlite|child_process|net|http|https|dns)["']/, "an I/O module"],
    ] as [RegExp, string][])
      assert.ok(!re.test(text), `engines/depth/v1.ts uses ${what}`);
  });
});

describe("O49: settlement reaches depth data only through depth.ts, depth-readers.ts, depth-snapshots.ts", () => {
  for (const m of ["engines/depth/v1.ts", "pins.ts", "settle.ts"])
    it(`${m}: no display-side or admin module in its import closure`, () => {
      const deps = relDeps(m);
      const bad = deps.filter(isDisplaySide);
      assert.deepEqual(bad, [], deps.join(", "));
      for (const n of ["display-stations.ts", "display-parsers.ts", "feed.ts"])
        assert.ok(!deps.includes(n), `${m} reaches ${n}`);
    });
  it("the shared depth modules are pure and import only each other", () => {
    const shared = new Set(["depth.ts", "depth-readers.ts", "depth-snapshots.ts"]);
    for (const m of shared) {
      // days.ts / units.ts: the pure calendar and unit helpers every module shares
      for (const n of relDeps(m)) {
        assert.ok(shared.has(n) || n === "units.ts" || n === "days.ts", `${m} reaches ${n}`);
        const text = readFileSync(join(ORACLE_SRC, n), "utf8");
        assert.ok(
          !/["']node:(fs|sqlite|child_process|net|http|https)["']/.test(text),
          `${n} does I/O`,
        );
        assert.ok(!/Date\.now|\bprocess\./.test(text), `${n} reads the clock or env`);
      }
    }
  });
});

describe("O49: no checker module imports the display side or admin/", () => {
  const CHECKER_ROOTS = [
    "signer/main.ts",
    "signer/service.ts",
    "signer/sign.ts",
    "signer/watcher.ts",
    "signer/evidence.ts",
    "pins.ts",
    "settle.ts",
    "schedule.ts",
    "adapter.ts",
  ];
  for (const m of CHECKER_ROOTS)
    it(m, () => {
      if (!existsSync(join(ORACLE_SRC, m))) return;
      const bad = relDeps(m).filter(isDisplaySide);
      assert.deepEqual(bad, []);
    });
});

describe("O49 / O24: the display side and admin/ never import pins, settle, signer/ or keyd/", () => {
  for (const m of DISPLAY_SIDE())
    it(m, () => {
      const bad = relDeps(m).filter(
        (n) =>
          n === "pins.ts" || n === "settle.ts" || n.startsWith("signer/") || n.startsWith("keyd/"),
      );
      assert.deepEqual(bad, []);
    });
  it("O24: the display recorder imports nothing from admin/", () => {
    for (const m of ["display-recorder.ts", "display-recorder-main.ts"])
      assert.ok(!relDeps(m).some((n) => n.startsWith("admin/")), m);
  });
});

describe("O18: display data never reaches settlement (new modules)", () => {
  for (const m of ["engines/depth/v1.ts", "pins.ts", "settle.ts", "signer/sign.ts"])
    it(`${m} names no display file or feed directory`, () => {
      for (const f of closure(join(ORACLE_SRC, m))) {
        const t = readFileSync(f, "utf8");
        assert.ok(!t.includes("display.yaml"), `${rel(f)} names display.yaml`);
        assert.ok(!t.includes("display-parsers.yaml"), `${rel(f)} names display-parsers.yaml`);
        assert.ok(!t.includes("pow-oracle-feed"), `${rel(f)} names the feed directory`);
      }
    });
});

describe("O50 (static): depth_seen and alerts never reach observe or sign", () => {
  for (const m of [
    "settle.ts",
    "signer/sign.ts",
    "signer/watcher.ts",
    "series.ts",
    "keyd/series.ts",
    "keyd/lock.ts",
  ])
    it(`${m} never names depth_seen or an alert table`, () => {
      const t = readFileSync(join(ORACLE_SRC, m), "utf8");
      assert.ok(!t.includes("depth_seen"), `${m} names depth_seen`);
      assert.ok(!/\balerts\(\)/.test(t), `${m} reads the alerts`);
    });
});

describe("O50 (behaviour): a scrambled depth_seen changes no anchor pin, day pin or observation", () => {
  it("same pins with depth_seen filled with junk before every round", () => {
    const A = [0, 1, 2].map((i) => utc(2026, 12, 9, 23) + i * DAY);
    const t = steps([
      [0, 50],
      [A[1]! - 3 * HOUR, 80],
      [A[2]! - 3 * HOUR, 95],
    ]);
    const clean = freshChecker("o50-clean");
    const junk = freshChecker("o50-junk");
    for (const a of A) {
      checkerRound(clean, entry(AUTO_JMA), burst(a), { truth: t });
      const db = new DatabaseSync(join(junk.stateDir, "pins.sqlite"));
      try {
        for (let k = -30; k <= 30; k++)
          db.prepare(
            "INSERT OR REPLACE INTO depth_seen (source_id, at_ms, mm, fetch_id) VALUES (?, ?, ?, ?)",
          ).run(AUTO_JMA, a + k * HOUR, 99_999, 1);
      } catch (e) {
        // the table exists only after the first round: fill it from the second round on
        if (!(e instanceof Error) || !/no such table/.test(e.message)) throw e;
      } finally {
        db.close();
      }
      checkerRound(junk, entry(AUTO_JMA), burst(a), { truth: t });
    }
    const view = (c: typeof clean) => ({
      anchors: c.pins.listAnchors(AUTO_JMA).map((p) => [p.anchor_ms, p.mm, p.n_valid]),
      days: c.pins.list(AUTO_JMA).map((p) => [p.day, p.mm, p.start_mm, p.end_mm]),
    });
    assert.deepEqual(view(junk), view(clean));
  });
});
