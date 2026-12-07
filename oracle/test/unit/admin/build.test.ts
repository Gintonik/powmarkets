// docs/oracle.md §1, §18.3: `npm run build` emits oracle/dist/oracle/src/... and
// oracle/dist/services/..., and the built admin tools start on a clean checkout: the imports
// resolve (@solana from services/node_modules) and a bad call is refused with exit 2.
// docs/pricing.md A23 (in the same, single build: a second build in parallel would race on dist):
// the build is clean (a planted file is gone, no dist/oracle/tools/opening-odds/data), it writes
// dist/build-stamp.json listing exactly the built .js files' sources (sha256, sorted) and the stamp
// checks fresh, the built create-market's PRICING_TABLE is the source tree's factors.json, and the
// built create-market refuses a stale build (on a temp copy of the built tree) with exit 2 and the
// exact line before it parses flags, also when the build was copied to oracle/dist.bak. A second test
// runs the build script on a temp copy of the repo with a type error: a failing tsc leaves no stamp.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { ORACLE_ROOT, REPO_ROOT } from "../../helpers/paths.ts";
import { makeTmpDir, removeTmpDir } from "../../helpers/tmp.ts";

const DIST = join(ORACLE_ROOT, "dist");
const STAMP = join(DIST, "build-stamp.json");
const TABLE = join(REPO_ROOT, "oracle", "tools", "opening-odds", "data", "factors.json");

const sha256 = (b: Buffer): string => createHash("sha256").update(b).digest("hex");
const CM = "oracle/src/admin/create-market.ts";

/** A record or temp file left in dist (anything named like one; the stamp itself is fine). */
function leftovers(dist: string): string[] {
  return readdirSync(dist).filter(
    (n) =>
      n.startsWith(".build-sources") ||
      (n.startsWith("build-stamp") && n !== "build-stamp.json") ||
      /tmp|temp|\.part$|~$/i.test(n),
  );
}

/** Every .js file under dir (recursive; symlinks not followed), as paths relative to `base`, "/"-separated. */
function jsUnder(dir: string, base: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...jsUnder(p, base));
    else if (e.isFile() && e.name.endsWith(".js")) out.push(relative(base, p).split(sep).join("/"));
  }
  return out;
}

/** The stamp's expected sources map: each built .js's repo-relative .ts path → sha256 of the source's bytes, sorted. */
function expectedSources(): Record<string, string> {
  const keys = [...jsUnder(join(DIST, "oracle"), DIST), ...jsUnder(join(DIST, "services"), DIST)]
    .map((js) => js.replace(/\.js$/, ".ts"))
    .sort();
  return Object.fromEntries(keys.map((k) => [k, sha256(readFileSync(join(REPO_ROOT, k)))]));
}

const PLANTED = [
  join(DIST, "oracle", "a23-planted-stale.txt"),
  join(DIST, "oracle", "tools", "opening-odds", "data", "factors.json"),
];

describe("npm run build (§18.3 wrappers need oracle/dist)", () => {
  it(
    "builds, and the built tools load their imports and refuse cleanly",
    { timeout: 240_000 },
    async () => {
      // A23.2: old files under dist/oracle (a deleted source's output, an old copied table) must not survive
      const DATA_DIR = join(DIST, "oracle", "tools", "opening-odds", "data");
      const dataDirExisted = existsSync(DATA_DIR);
      for (const p of PLANTED) {
        mkdirSync(dirname(p), { recursive: true });
        writeFileSync(p, "planted by build.test.ts (A23.2)\n");
      }
      try {
        const build = spawnSync("npm", ["run", "build"], {
          cwd: ORACLE_ROOT,
          encoding: "utf8",
          timeout: 170_000,
        });
        assert.equal(build.status, 0, `${build.stdout}\n${build.stderr}`);
        for (const f of [
          "oracle/src/admin/shared.js",
          "oracle/src/admin/create-market.js",
          "oracle/src/admin/settle-manual.js",
          "oracle/src/admin/build-stamp.js",
          "services/common/src/keys.js",
        ])
          assert.ok(existsSync(join(DIST, f)), f);
        assert.ok(!existsSync(join(DIST, "oracle", "test")), "tests are not built");

        // the built module imports (and resolves services' @solana through dist/node_modules)
        const shared = (await import(join(DIST, "oracle/src/admin/shared.js"))) as {
          toWholeMm: (t: string, u: string) => number;
        };
        assert.equal(shared.toWholeMm("12.5", "cm"), 125);

        for (const tool of ["create-market", "settle-manual"]) {
          const r = spawnSync(
            process.execPath,
            [join(DIST, "oracle/src/admin", `${tool}.js`), "--help"],
            {
              encoding: "utf8",
              env: { PATH: process.env.PATH ?? "" },
              timeout: 30_000,
            },
          );
          assert.equal(r.status, 2, `${tool}: ${r.stdout}${r.stderr}`);
          const lines = `${r.stdout}\n${r.stderr}`.split("\n");
          assert.ok(lines.some((l) => l.startsWith("refused:")));
          // a fresh build is not refused as out of date
          assert.ok(
            !lines.some((l) => l.startsWith("refused: oracle/dist is out of date")),
            `${tool}: ${r.stdout}${r.stderr}`,
          );
        }

        // A23.2 clean build: the planted files are gone; no copied table directory in dist
        for (const p of PLANTED) assert.ok(!existsSync(p), `${p} survived the build`);
        assert.ok(
          !existsSync(DATA_DIR),
          "dist/oracle/tools/opening-odds/data exists after a clean build",
        );
        // dist/node_modules links are re-made as today
        for (const m of ["@solana", "@anchor-lang"])
          assert.ok(lstatSync(join(DIST, "node_modules", m)).isSymbolicLink(), m);

        // A23.3 the stamp: exactly the built .js files' sources, correct hashes, keys sorted
        assert.ok(existsSync(STAMP), "dist/build-stamp.json was not written");
        const stamp = JSON.parse(readFileSync(STAMP, "utf8")) as {
          kind: string;
          sources: Record<string, string>;
        };
        const want = expectedSources();
        assert.ok(Object.keys(want).length > 50, "the expected list is not trivially short");
        assert.deepEqual(stamp, { kind: "pow.oracle-build/1", sources: want });
        assert.deepEqual(Object.keys(stamp.sources), Object.keys(want), "keys sorted in the file");
        assert.ok(!existsSync(join(DIST, ".build-sources.json")), "the record is removed");
        assert.deepEqual(leftovers(DIST), [], "no temp or record file left");

        // A23.1 the built create-market reads the source tree's table
        const builtCm = (await import(join(DIST, "oracle/src/admin/create-market.js"))) as {
          PRICING_TABLE: string;
        };
        assert.equal(builtCm.PRICING_TABLE, TABLE);
        const builtShared = (await import(join(DIST, "oracle/src/admin/shared.js"))) as {
          repoRoot: () => string;
        };
        assert.equal(builtShared.repoRoot(), resolve(REPO_ROOT));

        // A23.4 the stale-build refusal, on a temp copy of the built tree (never the real dist or sources)
        const tmp = makeTmpDir("pow-a23-stale");
        try {
          const copyDist = join(tmp, "oracle", "dist");
          cpSync(DIST, copyDist, { recursive: true, verbatimSymlinks: true });
          for (const m of ["@solana", "@anchor-lang"]) {
            const link = join(copyDist, "node_modules", m);
            unlinkSync(link);
            symlinkSync(join(REPO_ROOT, "services", "node_modules", m), link);
          }
          // the repo-root marker and the package types; the oracle's own deps (yaml) for the imports;
          mkdirSync(join(tmp, "services"), { recursive: true });
          mkdirSync(join(tmp, "config"), { recursive: true });
          copyFileSync(
            join(REPO_ROOT, "services", "package.json"),
            join(tmp, "services", "package.json"),
          );
          copyFileSync(join(ORACLE_ROOT, "package.json"), join(tmp, "oracle", "package.json"));
          symlinkSync(join(ORACLE_ROOT, "node_modules"), join(tmp, "oracle", "node_modules"));
          // admin/solana.ts loads @solana via createRequire(<repo root>/services/package.json)
          symlinkSync(
            join(REPO_ROOT, "services", "node_modules"),
            join(tmp, "services", "node_modules"),
          );
          // the sources, so every other entry is fresh and only create-market.ts is stale
          for (const k of Object.keys(want)) {
            mkdirSync(dirname(join(tmp, k)), { recursive: true });
            copyFileSync(join(REPO_ROOT, k), join(tmp, k));
          }
          const stale = "oracle/src/admin/create-market.ts";
          assert.ok(stale in want);
          const wrong = { ...want, [stale]: "0".repeat(64) };
          writeFileSync(
            join(copyDist, "build-stamp.json"),
            JSON.stringify({ kind: "pow.oracle-build/1", sources: wrong }, null, 2),
          );
          const cm = join(copyDist, "oracle", "src", "admin", "create-market.js");
          const run = () =>
            spawnSync(process.execPath, [cm, "--help"], {
              cwd: tmp,
              encoding: "utf8",
              env: { PATH: process.env.PATH ?? "" },
              timeout: 30_000,
            });
          const lineOf = (reason: string) =>
            `refused: oracle/dist is out of date (${reason}); run: cd oracle && npm run build`;
          const linesOf = (r: { stdout: string; stderr: string }) =>
            `${r.stdout}\n${r.stderr}`.split("\n").filter((l) => l.trim() !== "");

          const r = run();
          assert.equal(r.status, 2, `${r.stdout}${r.stderr}`);
          // the one line, and nothing from flag parsing (--help would otherwise be refused as a flag)
          assert.deepEqual(linesOf(r), [lineOf(`${stale} changed since the build`)]);

          // a fresh stamp in the copy is not refused as out of date (the copy itself is sound)
          writeFileSync(
            join(copyDist, "build-stamp.json"),
            JSON.stringify({ kind: "pow.oracle-build/1", sources: want }),
          );
          const fresh = run();
          assert.equal(fresh.status, 2, `${fresh.stdout}${fresh.stderr}`);
          assert.ok(
            !linesOf(fresh).some((l) => l.startsWith("refused: oracle/dist is out of date")),
            `${fresh.stdout}${fresh.stderr}`,
          );

          // a stamp without create-market's own source is unreadable
          const noCm = Object.fromEntries(Object.entries(want).filter(([k]) => k !== CM));
          writeFileSync(
            join(copyDist, "build-stamp.json"),
            JSON.stringify({ kind: "pow.oracle-build/1", sources: noCm }),
          );
          const unlisted = run();
          assert.equal(unlisted.status, 2, `${unlisted.stdout}${unlisted.stderr}`);
          assert.deepEqual(linesOf(unlisted), [lineOf("build stamp unreadable")]);

          // a copied build (oracle/dist.bak) checks its OWN stamp: stale there, fresh in oracle/dist
          writeFileSync(
            join(copyDist, "build-stamp.json"),
            JSON.stringify({ kind: "pow.oracle-build/1", sources: want }),
          );
          const bak = join(tmp, "oracle", "dist.bak");
          cpSync(copyDist, bak, { recursive: true, verbatimSymlinks: true });
          writeFileSync(
            join(bak, "build-stamp.json"),
            JSON.stringify({ kind: "pow.oracle-build/1", sources: wrong }),
          );
          const fromBak = spawnSync(
            process.execPath,
            [join(bak, "oracle", "src", "admin", "create-market.js"), "--help"],
            { cwd: tmp, encoding: "utf8", env: { PATH: process.env.PATH ?? "" }, timeout: 30_000 },
          );
          assert.equal(fromBak.status, 2, `${fromBak.stdout}${fromBak.stderr}`);
          assert.deepEqual(linesOf(fromBak), [lineOf(`${stale} changed since the build`)]);
          // ...and with no stamp in dist.bak (a fresh one in oracle/dist does not stand in for it)
          rmSync(join(bak, "build-stamp.json"));
          const bakNone = spawnSync(
            process.execPath,
            [join(bak, "oracle", "src", "admin", "create-market.js"), "--help"],
            { cwd: tmp, encoding: "utf8", env: { PATH: process.env.PATH ?? "" }, timeout: 30_000 },
          );
          assert.equal(bakNone.status, 2, `${bakNone.stdout}${bakNone.stderr}`);
          assert.deepEqual(linesOf(bakNone), [lineOf("no build stamp")]);

          // a deleted source in the copy
          rmSync(join(tmp, stale));
          const gone = run();
          assert.equal(gone.status, 2, `${gone.stdout}${gone.stderr}`);
          assert.deepEqual(linesOf(gone), [lineOf(`${stale} is gone since the build`)]);

          // no stamp at all
          rmSync(join(copyDist, "build-stamp.json"));
          const none = run();
          assert.equal(none.status, 2, `${none.stdout}${none.stderr}`);
          assert.deepEqual(linesOf(none), [lineOf("no build stamp")]);

          // a malformed stamp
          writeFileSync(join(copyDist, "build-stamp.json"), "{ not json");
          const bad = run();
          assert.equal(bad.status, 2, `${bad.stdout}${bad.stderr}`);
          assert.deepEqual(linesOf(bad), [lineOf("build stamp unreadable")]);
        } finally {
          removeTmpDir(tmp);
        }

        // the real build's own stamp checks fresh (A23.4, the pure check)
        const { checkBuildStamp } = (await import("../../../src/admin/build-stamp.ts")) as {
          checkBuildStamp: (
            root: string,
            dist: string,
            opts?: { mustList?: readonly string[] },
          ) => { ok: boolean; reason?: string };
        };
        assert.deepEqual(checkBuildStamp(resolve(REPO_ROOT), DIST, { mustList: [CM] }), {
          ok: true,
        });
      } finally {
        for (const p of PLANTED) rmSync(p, { force: true });
        if (!dataDirExisted) rmSync(DATA_DIR, { recursive: true, force: true });
      }
    },
  );

  it(
    "a build whose tsc fails leaves no stamp (the build script, on a temp copy of the repo)",
    { timeout: 240_000 },
    () => {
      const tmp = makeTmpDir("pow-a23-tscfail");
      try {
        const skip = new Set(["node_modules", "dist", "test", "data"]);
        const filter = (src: string): boolean =>
          !relative(REPO_ROOT, src)
            .split(sep)
            .some((seg) => skip.has(seg));
        // the sources the build compiles, its configs, and the dependency trees (linked, never copied)
        for (const d of ["oracle/src", "oracle/tools"])
          cpSync(join(REPO_ROOT, d), join(tmp, d), { recursive: true, filter });
        for (const e of readdirSync(join(REPO_ROOT, "services"), { withFileTypes: true }))
          if (e.isDirectory() && existsSync(join(REPO_ROOT, "services", e.name, "src")))
            cpSync(
              join(REPO_ROOT, "services", e.name, "src"),
              join(tmp, "services", e.name, "src"),
              { recursive: true, filter },
            );
        for (const f of [
          "services/package.json",
          "services/tsconfig.base.json",
          "oracle/package.json",
          "oracle/tsconfig.build.json",
        ])
          copyFileSync(join(REPO_ROOT, f), join(tmp, f));
        mkdirSync(join(tmp, "config"), { recursive: true });
        symlinkSync(join(ORACLE_ROOT, "node_modules"), join(tmp, "oracle", "node_modules"));
        symlinkSync(
          join(REPO_ROOT, "services", "node_modules"),
          join(tmp, "services", "node_modules"),
        );
        // an older build's stamp (looks valid) and a stale output, then one type error
        const tdist = join(tmp, "oracle", "dist");
        mkdirSync(join(tdist, "oracle"), { recursive: true });
        writeFileSync(join(tdist, "oracle", "old.js"), "export {};\n");
        writeFileSync(
          join(tdist, "build-stamp.json"),
          JSON.stringify({ kind: "pow.oracle-build/1", sources: { [CM]: "a".repeat(64) } }),
        );
        const broken = join(tmp, "oracle", "src", "admin", "limits.ts");
        writeFileSync(
          broken,
          `${readFileSync(broken, "utf8")}\nexport const a23Broken: number = "not a number";\n`,
        );

        const b = spawnSync("npm", ["run", "build"], {
          cwd: join(tmp, "oracle"),
          encoding: "utf8",
          env: { ...process.env },
          timeout: 170_000,
        });
        const out = `${b.stdout}\n${b.stderr}`;
        assert.notEqual(b.status, 0, out);
        // it failed for the planted error alone (the copy is otherwise a buildable repo)
        const tsErrors = out.split("\n").filter((l) => /error TS\d+/.test(l));
        assert.equal(tsErrors.length, 1, out);
        assert.match(tsErrors[0] ?? "", /limits\.ts.*TS2322/);
        assert.ok(!existsSync(join(tdist, "build-stamp.json")), "a failed build left a stamp");
        assert.ok(!existsSync(join(tdist, "oracle", "old.js")), "the clean step ran first");
      } finally {
        removeTmpDir(tmp);
      }
    },
  );
});
