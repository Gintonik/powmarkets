// docs/pricing.md A23: the two-step build stamp writer (A23.3), the freshness check (A23.4), the one
// shared repo-root helper and the source-tree PRICING_TABLE (A23.1). Pure functions on temp repo layouts;
// the real `npm run build` is exercised once, in build.test.ts.
//
// API under test (oracle/src/admin/build-stamp.ts, chosen by these tests):
//   export const STAMP_NAME = "build-stamp.json";
//   export const STAMP_KIND = "pow.oracle-build/1";
//   export const RECORD_NAME = ".build-sources.json";
//   export interface BuildStamp { kind: "pow.oracle-build/1"; sources: Record<string, string> }
//   export type StampCheck = { ok: true } | { ok: false; reason: string };
//   /** Step 1 (before tsc): sha256 of every .ts under oracle/src, oracle/tools and services/*/src (no
//    *  node_modules, dist or test), written to <distDir>/.build-sources.json (distDir created if needed).
//    *  Returns the recorded map (repo-relative "/" paths → sha256 hex, keys sorted). */
//   export function recordSources(repoRoot: string, distDir: string): Record<string, string>;
//   /** Step 2 (after tsc): one entry per .js under <distDir>/oracle and <distDir>/services, with the RECORDED
//    *  hash of its .ts source; written atomically to <distDir>/build-stamp.json. Throws (an Error naming the
//    *  path) when a .js has no .ts source, a source was not recorded (or there is no record), or a source's
//    *  bytes now differ from the record. Always removes the record; on any refusal also removes an older stamp. */
//   export function writeBuildStamp(repoRoot: string, distDir: string): BuildStamp;
//   /** Reasons: "no build stamp"; "build stamp unreadable" (bad JSON/kind/shape, empty sources, a hash not 64
//    *  lowercase hex, a key not `oracle/….ts` / `services/….ts` plain relative, or a `mustList` path not
//    *  listed: nothing is opened then); "<path> is gone since the build" (missing or not a regular file, by
//    *  lstat; never opened); "<path> changed since the build". First bad key in sorted order. */
//   export function checkBuildStamp(
//     repoRoot: string, distDir: string, opts?: { mustList?: readonly string[] },
//   ): StampCheck;
//   CLI: `node oracle/src/admin/build-stamp.ts record|stamp [<repoRoot> <distDir>]` (defaults: repoRoot() and
//   <repoRoot>/oracle/dist): exit 0 on success; `stamp` refusing: exit 1, a stderr line naming the path,
//   no stamp, no record; a missing or unknown step: non-zero, nothing written.
//   create-market calls checkBuildStamp(root, buildDir, { mustList: ["oracle/src/admin/create-market.ts"] }).
//
// Repo-root helper (oracle/src/admin/shared.ts):
//   export function findRepoRoot(startDir: string): string  // first dir at/above startDir holding both
//                                                             // services/package.json and config/; throws if none
//   export function repoRoot(): string                       // findRepoRoot(dir of shared's own file)
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  RECORD_NAME,
  STAMP_KIND,
  STAMP_NAME,
  checkBuildStamp,
  recordSources,
  writeBuildStamp,
} from "../../../src/admin/build-stamp.ts";
import { findRepoRoot, repoRoot } from "../../../src/admin/shared.ts";
import { PRICING_TABLE } from "../../../src/admin/create-market.ts";
import { ORACLE_SRC, REPO_ROOT } from "../../helpers/paths.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";

const BUILD_STAMP_TS = join(ORACLE_SRC, "admin", "build-stamp.ts");
const CM = "oracle/src/admin/create-market.ts";
const MUST = { mustList: [CM] } as const;

const sha256 = (s: string | Buffer): string => createHash("sha256").update(s).digest("hex");

function put(root: string, rel: string, body: string | Buffer): void {
  const p = join(root, rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, body);
}

/** Sources that are built (each gets a .js in dist). */
const SOURCES: Record<string, string> = {
  "oracle/src/admin/create-market.ts": "export const a = 1;\n",
  "oracle/src/admin/shared.ts": "export const b = 2;\n",
  "oracle/src/zeta.ts": "export const z = 'z';\n",
  "oracle/tools/opening-odds/create-check.ts": "export const c = 3;\n",
  "services/common/src/keys.ts": "export const k = 4;\n",
  "services/keeper/src/clock.ts": "export const t = 5;\n",
};
/** Recorded but never built (imported by nothing): still in the record, not in the stamp. */
const UNBUILT = { "oracle/src/unused.ts": "export const u = 0;\n" };
/** Never recorded: outside oracle/src, oracle/tools, services/*\/src, or under node_modules/dist/test. */
const NOT_RECORDED: Record<string, string> = {
  "oracle/test/unit/x.test.ts": "x\n",
  "oracle/scripts/s.ts": "s\n",
  "services/common/test/helpers/h.ts": "h\n",
  "oracle/tools/opening-odds/node_modules/p/index.ts": "p\n",
  "services/common/node_modules/q/index.ts": "q\n",
  "oracle/dist/oracle/src/old.ts": "old\n",
  "keys/admin.ts": "k\n",
};

/** A temp repo: services/package.json, config/, sources, and oracle/dist with one .js per built source. */
function layout(): { root: string; dist: string } {
  const root = makeTmpDir("pow-a23-stamp");
  put(root, "services/package.json", '{ "name": "@pow/services" }\n');
  mkdirSync(join(root, "config"), { recursive: true });
  for (const [rel, body] of Object.entries({ ...SOURCES, ...UNBUILT, ...NOT_RECORDED }))
    put(root, rel, body);
  for (const rel of Object.keys(SOURCES))
    put(root, join("oracle/dist", rel.replace(/\.ts$/, ".js")), `// built from ${rel}\n`);
  // not stamped: maps, declarations, dist/node_modules
  put(root, "oracle/dist/oracle/src/admin/shared.js.map", "{}");
  put(root, "oracle/dist/oracle/src/admin/shared.d.ts", "export {};\n");
  put(root, "oracle/dist/node_modules/somepkg/index.js", "export {};\n");
  return { root, dist: join(root, "oracle", "dist") };
}

/** Both steps, as the build runs them (tsc in between is simulated by layout()). */
function build(root: string, dist: string) {
  recordSources(root, dist);
  return writeBuildStamp(root, dist);
}

const expectedSources = (): Record<string, string> =>
  Object.fromEntries(
    Object.keys(SOURCES)
      .sort()
      .map((k) => [k, sha256(SOURCES[k] ?? "")]),
  );

const writeStamp = (dist: string, stamp: unknown): void => {
  writeFileSync(join(dist, STAMP_NAME), typeof stamp === "string" ? stamp : JSON.stringify(stamp));
};

/** No record file, no temp file beside the stamp (names other than the expected ones that look temporary). */
function leftovers(dist: string): string[] {
  return readdirSync(dist).filter(
    (n) =>
      n.startsWith(".build-sources") ||
      (n.startsWith("build-stamp") && n !== STAMP_NAME) ||
      /tmp|temp|\.part$|~$/i.test(n),
  );
}

/** checkBuildStamp in a child process (a FIFO opened by mistake would block; the child is killed instead). */
function checkInChild(root: string, dist: string, opts?: { mustList?: readonly string[] }) {
  const code = `import { checkBuildStamp } from ${JSON.stringify(pathToFileURL(BUILD_STAMP_TS).href)};
process.stdout.write(JSON.stringify(checkBuildStamp(${JSON.stringify(root)}, ${JSON.stringify(dist)}, ${JSON.stringify(opts ?? {})})));`;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", code], {
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "" },
    timeout: 15_000,
  });
  assert.equal(
    r.status,
    0,
    `the check hung or failed (a FIFO was opened?): ${r.stdout}${r.stderr}`,
  );
  return JSON.parse(r.stdout) as { ok: boolean; reason?: string };
}

function mkfifo(path: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const r = spawnSync("mkfifo", [path], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
}

describe("A23.3 build stamp: content", () => {
  it("names", () => {
    assert.equal(STAMP_NAME, "build-stamp.json");
    assert.equal(STAMP_KIND, "pow.oracle-build/1");
    assert.equal(RECORD_NAME, ".build-sources.json");
  });

  it("record: every .ts under oracle/src, oracle/tools, services/*/src; no node_modules/dist/test", () => {
    const { root, dist } = layout();
    const rec = recordSources(root, dist);
    const want = Object.keys({ ...SOURCES, ...UNBUILT }).sort();
    assert.deepEqual(Object.keys(rec), want);
    for (const k of want) assert.equal(rec[k], sha256(readFileSync(join(root, k))), k);
    assert.ok(existsSync(join(dist, RECORD_NAME)), "the record is written in dist");
  });

  it("stamp: every built .js's repo-relative .ts source with its sha256 hex, sorted; record removed", () => {
    const { root, dist } = layout();
    const written = build(root, dist);
    assert.deepEqual(written, { kind: "pow.oracle-build/1", sources: expectedSources() });
    const raw = readFileSync(join(dist, STAMP_NAME), "utf8");
    const parsed = JSON.parse(raw) as { kind: string; sources: Record<string, string> };
    assert.deepEqual(parsed, { kind: "pow.oracle-build/1", sources: expectedSources() });
    assert.deepEqual(
      Object.keys(parsed.sources),
      Object.keys(SOURCES).sort(),
      "sorted in the file",
    );
    for (const h of Object.values(parsed.sources)) assert.match(h, /^[0-9a-f]{64}$/);
    assert.ok(!existsSync(join(dist, RECORD_NAME)), "record removed after the stamp step");
    assert.deepEqual(leftovers(dist), [], "no temp or record file left");
    assert.deepEqual(checkBuildStamp(root, dist, MUST), { ok: true });
  });

  it("hashes the source's bytes, not the built .js", () => {
    const { root, dist } = layout();
    const bytes = Buffer.from([0xef, 0xbb, 0xbf, 0x0a, 0xff, 0x00, 0x41]);
    writeFileSync(join(root, "oracle/src/zeta.ts"), bytes);
    assert.equal(build(root, dist).sources["oracle/src/zeta.ts"], sha256(bytes));
  });

  it("a later build replaces the stamp", () => {
    const { root, dist } = layout();
    build(root, dist);
    writeFileSync(join(root, "services/keeper/src/clock.ts"), "export const t = 6;\n");
    build(root, dist);
    const parsed = JSON.parse(readFileSync(join(dist, STAMP_NAME), "utf8")) as {
      sources: Record<string, string>;
    };
    assert.equal(parsed.sources["services/keeper/src/clock.ts"], sha256("export const t = 6;\n"));
  });
});

describe("A23.3 the writer refuses (no stamp, not even an older one; record always removed)", () => {
  /** A good build first (so an older stamp exists), then record again, then `mutate`, then the stamp step. */
  function refusal(mutate: (root: string, dist: string) => void, names: RegExp): void {
    const { root, dist } = layout();
    build(root, dist);
    assert.ok(existsSync(join(dist, STAMP_NAME)));
    recordSources(root, dist);
    mutate(root, dist);
    assert.throws(() => writeBuildStamp(root, dist), names);
    assert.ok(!existsSync(join(dist, STAMP_NAME)), "no stamp after a refusal (older one removed)");
    assert.ok(!existsSync(join(dist, RECORD_NAME)), "record removed after a refusal");
    assert.deepEqual(leftovers(dist), []);
    assert.deepEqual(checkBuildStamp(root, dist, MUST), { ok: false, reason: "no build stamp" });
  }

  it("a .js with no .ts source (dist/oracle)", () => {
    refusal((_r, dist) => {
      put(dist, "oracle/src/orphan.js", "export {};\n");
    }, /orphan/);
  });

  it("a .js with no .ts source (dist/services)", () => {
    refusal((_r, dist) => {
      put(dist, "services/common/src/gone.js", "export {};\n");
    }, /gone/);
  });

  it("a source edited between the record step and the stamp step", () => {
    refusal((root) => {
      writeFileSync(join(root, "oracle/src/admin/shared.ts"), "export const b = 99;\n");
    }, /oracle\/src\/admin\/shared\.ts/);
  });

  it("a source deleted between the record step and the stamp step", () => {
    refusal((root) => {
      rmSync(join(root, "oracle/src/zeta.ts"));
    }, /oracle\/src\/zeta\.ts/);
  });

  it("a built source that was not recorded (created after the record step)", () => {
    refusal((root, dist) => {
      put(root, "oracle/src/late.ts", "export const l = 1;\n");
      put(dist, "oracle/src/late.js", "export {};\n");
    }, /oracle\/src\/late\.ts/);
  });

  it("a built source outside the recorded trees (a test file in dist)", () => {
    refusal((_r, dist) => {
      put(dist, "oracle/test/unit/x.test.js", "export {};\n");
    }, /oracle\/test\/unit\/x\.test/);
  });

  it("no record at all", () => {
    refusal((_r, dist) => {
      rmSync(join(dist, RECORD_NAME));
    }, /./);
  });

  it("CLI: record then stamp → exit 0 and a fresh stamp; a refused stamp → exit 1, path on stderr, nothing left", () => {
    const run = (args: string[]) =>
      spawnSync(process.execPath, [BUILD_STAMP_TS, ...args], {
        encoding: "utf8",
        env: { PATH: process.env.PATH ?? "" },
        timeout: 30_000,
      });
    const good = layout();
    let r = run(["record", good.root, good.dist]);
    assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
    assert.ok(existsSync(join(good.dist, RECORD_NAME)));
    r = run(["stamp", good.root, good.dist]);
    assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
    assert.deepEqual(checkBuildStamp(good.root, good.dist, MUST), { ok: true });
    assert.deepEqual(leftovers(good.dist), []);

    const bad = layout();
    assert.equal(run(["record", bad.root, bad.dist]).status, 0);
    writeFileSync(join(bad.root, "oracle/src/zeta.ts"), "edited during the build\n");
    r = run(["stamp", bad.root, bad.dist]);
    assert.equal(r.status, 1, `${r.stdout}${r.stderr}`);
    assert.match(r.stderr, /oracle\/src\/zeta\.ts/);
    assert.ok(!existsSync(join(bad.dist, STAMP_NAME)));
    assert.ok(!existsSync(join(bad.dist, RECORD_NAME)));

    const orphan = layout();
    put(orphan.dist, "oracle/src/orphan.js", "export {};\n");
    assert.equal(run(["record", orphan.root, orphan.dist]).status, 0);
    r = run(["stamp", orphan.root, orphan.dist]);
    assert.equal(r.status, 1, `${r.stdout}${r.stderr}`);
    assert.match(r.stderr, /orphan\.js/);
    assert.ok(!existsSync(join(orphan.dist, STAMP_NAME)));

    const none = layout();
    for (const args of [[], ["bogus", none.root, none.dist]]) {
      const x = run(args);
      assert.notEqual(x.status, 0, `${args.join(" ")}: ${x.stdout}${x.stderr}`);
    }
    assert.ok(!existsSync(join(none.dist, STAMP_NAME)));
    assert.ok(!existsSync(join(none.dist, RECORD_NAME)));
  });
});

describe("A23.4 freshness check (pure)", () => {
  it("passes a fresh stamp (with and without mustList)", () => {
    const { root, dist } = layout();
    build(root, dist);
    assert.deepEqual(checkBuildStamp(root, dist), { ok: true });
    assert.deepEqual(checkBuildStamp(root, dist, MUST), { ok: true });
  });

  it("missing stamp: no build stamp", () => {
    const { root, dist } = layout();
    assert.deepEqual(checkBuildStamp(root, dist, MUST), { ok: false, reason: "no build stamp" });
  });

  const H = "a".repeat(64);
  const malformed: [string, unknown][] = [
    ["not JSON", "{ kind: nope"],
    ["empty file", ""],
    ["JSON null", "null"],
    ["an array", "[]"],
    ["wrong kind", { kind: "pow.oracle-build/2", sources: { [CM]: H } }],
    ["no kind", { sources: { [CM]: H } }],
    ["no sources", { kind: "pow.oracle-build/1" }],
    ["sources an array", { kind: "pow.oracle-build/1", sources: [] }],
    ["sources null", { kind: "pow.oracle-build/1", sources: null }],
    ["empty sources", { kind: "pow.oracle-build/1", sources: {} }],
    ["a hash not a string", { kind: "pow.oracle-build/1", sources: { [CM]: 5 } }],
    ["a hash in uppercase hex", { kind: "pow.oracle-build/1", sources: { [CM]: "A".repeat(64) } }],
    ["a 63-char hash", { kind: "pow.oracle-build/1", sources: { [CM]: "a".repeat(63) } }],
    ["a 65-char hash", { kind: "pow.oracle-build/1", sources: { [CM]: "a".repeat(65) } }],
    ["a non-hex hash", { kind: "pow.oracle-build/1", sources: { [CM]: "g".repeat(64) } }],
  ];
  for (const [label, body] of malformed)
    it(`malformed stamp (${label}): build stamp unreadable`, () => {
      const { root, dist } = layout();
      writeStamp(dist, body);
      assert.deepEqual(checkBuildStamp(root, dist, MUST), {
        ok: false,
        reason: "build stamp unreadable",
      });
    });

  it("empty sources are unreadable even without mustList", () => {
    const { root, dist } = layout();
    writeStamp(dist, { kind: "pow.oracle-build/1", sources: {} });
    assert.deepEqual(checkBuildStamp(root, dist), { ok: false, reason: "build stamp unreadable" });
  });

  it("a stamp not listing a mustList path (create-market's source): build stamp unreadable", () => {
    const { root, dist } = layout();
    build(root, dist);
    const s = Object.fromEntries(Object.entries(expectedSources()).filter(([k]) => k !== CM));
    writeStamp(dist, { kind: "pow.oracle-build/1", sources: s });
    assert.deepEqual(checkBuildStamp(root, dist, MUST), {
      ok: false,
      reason: "build stamp unreadable",
    });
    // without the requirement the same stamp is fresh
    assert.deepEqual(checkBuildStamp(root, dist), { ok: true });
  });

  it("unreadable stamp (a directory in its place): build stamp unreadable", () => {
    const { root, dist } = layout();
    mkdirSync(join(dist, STAMP_NAME));
    assert.deepEqual(checkBuildStamp(root, dist, MUST), {
      ok: false,
      reason: "build stamp unreadable",
    });
  });

  const badKeys = [
    "keys/admin.json",
    "keys/admin.ts",
    "config/x.yaml",
    "oracle/src/a.js",
    "oracle/src/zeta",
    "services/common/src/keys.js",
    "../outside.ts",
    "oracle/../keys/a.ts",
    "oracle/./src/zeta.ts",
    "oracle//src/zeta.ts",
    "./oracle/src/zeta.ts",
    "/abs/oracle/src/zeta.ts",
    "oracle/src/../../keys/admin.ts",
    "admin-records/x.ts",
    "oracle.ts",
    "services.ts",
  ];
  for (const key of badKeys)
    it(`a key outside oracle/….ts / services/….ts (${key}): build stamp unreadable`, () => {
      const { root, dist } = layout();
      build(root, dist);
      writeStamp(dist, { kind: "pow.oracle-build/1", sources: { ...expectedSources(), [key]: H } });
      assert.deepEqual(checkBuildStamp(root, dist, MUST), {
        ok: false,
        reason: "build stamp unreadable",
      });
    });

  it("a bad key is never opened (keys/admin.json is a FIFO; the check must not block on it)", () => {
    const { root, dist } = layout();
    build(root, dist);
    mkfifo(join(root, "keys", "admin.json"));
    writeStamp(dist, {
      kind: "pow.oracle-build/1",
      sources: { ...expectedSources(), "keys/admin.json": H },
    });
    assert.deepEqual(checkInChild(root, dist, MUST), {
      ok: false,
      reason: "build stamp unreadable",
    });
  });

  it("changed source: <path> changed since the build", () => {
    const { root, dist } = layout();
    build(root, dist);
    writeFileSync(join(root, "oracle/src/admin/shared.ts"), "export const b = 3;\n");
    assert.deepEqual(checkBuildStamp(root, dist, MUST), {
      ok: false,
      reason: "oracle/src/admin/shared.ts changed since the build",
    });
  });

  it("a one-byte change (trailing newline) is a change", () => {
    const { root, dist } = layout();
    build(root, dist);
    writeFileSync(join(root, "services/keeper/src/clock.ts"), "export const t = 5;\n\n");
    assert.deepEqual(checkBuildStamp(root, dist, MUST), {
      ok: false,
      reason: "services/keeper/src/clock.ts changed since the build",
    });
  });

  it("deleted source: <path> is gone since the build", () => {
    const { root, dist } = layout();
    build(root, dist);
    rmSync(join(root, "oracle/tools/opening-odds/create-check.ts"));
    assert.deepEqual(checkBuildStamp(root, dist, MUST), {
      ok: false,
      reason: "oracle/tools/opening-odds/create-check.ts is gone since the build",
    });
  });

  it("a symlinked source (same bytes behind the link) is gone since the build", () => {
    const { root, dist } = layout();
    build(root, dist);
    const real = join(root, "elsewhere", "zeta.ts");
    put(root, "elsewhere/zeta.ts", SOURCES["oracle/src/zeta.ts"] ?? "");
    rmSync(join(root, "oracle/src/zeta.ts"));
    symlinkSync(real, join(root, "oracle/src/zeta.ts"));
    assert.deepEqual(checkBuildStamp(root, dist, MUST), {
      ok: false,
      reason: "oracle/src/zeta.ts is gone since the build",
    });
  });

  it("a directory in place of a source is gone since the build", () => {
    const { root, dist } = layout();
    build(root, dist);
    rmSync(join(root, "services/common/src/keys.ts"));
    mkdirSync(join(root, "services/common/src/keys.ts"));
    assert.deepEqual(checkBuildStamp(root, dist, MUST), {
      ok: false,
      reason: "services/common/src/keys.ts is gone since the build",
    });
  });

  it("a FIFO in place of a source is gone since the build, and does not hang", () => {
    const { root, dist } = layout();
    build(root, dist);
    rmSync(join(root, "oracle/src/zeta.ts"));
    mkfifo(join(root, "oracle/src/zeta.ts"));
    assert.deepEqual(checkInChild(root, dist, MUST), {
      ok: false,
      reason: "oracle/src/zeta.ts is gone since the build",
    });
  });

  it("several bad sources: the first in key order (gone before changed)", () => {
    const { root, dist } = layout();
    build(root, dist);
    writeFileSync(join(root, "services/common/src/keys.ts"), "changed\n"); // later key
    writeFileSync(join(root, "oracle/src/zeta.ts"), "changed\n"); // middle key
    rmSync(join(root, "oracle/src/admin/shared.ts")); // earliest bad key
    assert.deepEqual(checkBuildStamp(root, dist, MUST), {
      ok: false,
      reason: "oracle/src/admin/shared.ts is gone since the build",
    });
  });

  it("several bad sources: the first in key order (changed before gone)", () => {
    const { root, dist } = layout();
    build(root, dist);
    rmSync(join(root, "services/keeper/src/clock.ts")); // later key
    writeFileSync(join(root, CM), "changed\n"); // first key
    assert.deepEqual(checkBuildStamp(root, dist, MUST), {
      ok: false,
      reason: `${CM} changed since the build`,
    });
  });

  it("key order is the sorted order even if the file lists keys unsorted", () => {
    const { root, dist } = layout();
    const reversed = Object.fromEntries(Object.entries(expectedSources()).reverse());
    reversed[CM] = "0".repeat(64);
    reversed["services/keeper/src/clock.ts"] = "0".repeat(64);
    writeStamp(dist, { kind: "pow.oracle-build/1", sources: reversed });
    assert.deepEqual(checkBuildStamp(root, dist, MUST), {
      ok: false,
      reason: `${CM} changed since the build`,
    });
  });
});

describe("A23.1 one shared repo-root helper, and the source tree's table", () => {
  it("repoRoot() is this checkout's root", () => {
    assert.equal(repoRoot(), resolve(REPO_ROOT));
  });

  it("findRepoRoot: the first directory at or above the start holding services/package.json and config/", () => {
    const { root } = layout();
    const deep = join(root, "oracle", "dist", "oracle", "src", "admin");
    mkdirSync(deep, { recursive: true });
    assert.equal(findRepoRoot(deep), root);
    assert.equal(findRepoRoot(join(root, "oracle", "src", "admin")), root);
    assert.equal(findRepoRoot(root), root);
  });

  it("findRepoRoot skips a directory with services/package.json but no config/ (a planted dist one)", () => {
    const { root } = layout();
    const deep = join(root, "oracle", "dist", "oracle", "src", "admin");
    mkdirSync(deep, { recursive: true });
    put(root, "oracle/dist/services/package.json", "{}");
    assert.equal(findRepoRoot(deep), root);
    // config/ alone is not a root either
    mkdirSync(join(root, "oracle", "dist", "oracle", "config"), { recursive: true });
    assert.equal(findRepoRoot(deep), root);
    // a config *file* is not config/
    put(root, "oracle/dist/oracle/src/config", "not a dir");
    put(root, "oracle/dist/oracle/src/services/package.json", "{}");
    assert.equal(findRepoRoot(deep), root);
    // with both, the nearer directory wins
    mkdirSync(join(root, "oracle", "dist", "config"), { recursive: true });
    assert.equal(findRepoRoot(deep), join(root, "oracle", "dist"));
  });

  it("findRepoRoot throws when no directory above holds both", () => {
    const lone = makeTmpDir("pow-a23-noroot");
    put(lone, "services/package.json", "{}"); // no config/
    mkdirSync(join(lone, "a", "b"), { recursive: true });
    assert.throws(() => findRepoRoot(join(lone, "a", "b")));
  });

  it("PRICING_TABLE (from src) is <repo root>/oracle/tools/opening-odds/data/factors.json", () => {
    assert.equal(
      PRICING_TABLE,
      join(REPO_ROOT, "oracle", "tools", "opening-odds", "data", "factors.json"),
    );
  });
});
