// docs/oracle.md §20.10 phase 2 (audit 3): scripts/devnet-depth-anchors.sh makes relative --evidence
// (and --sources) paths absolute from the caller's directory before it changes to the repo root, so a
// run from another directory reads every file the operator named. Run in a temp copy of the repo
// layout whose oracle/dist tool is a tiny stand-in that reads each --evidence and --sources file and
// prints its path and first line (real node, no network, no keys).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { REPO_ROOT } from "../../helpers/paths.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";

const SCRIPT = "devnet-depth-anchors.sh";
const STAND_IN = `import { readFileSync } from "node:fs";
const a = process.argv.slice(2);
for (let i = 0; i < a.length; i++) {
  if (a[i] === "--evidence" || a[i] === "--sources") {
    const p = a[i + 1];
    const first = readFileSync(p, "utf8").split("\\n")[0];
    console.log(a[i] + " " + p + " :: " + first);
  }
}
`;

function fakeRepo(dist = true) {
  const root = makeTmpDir("wrappers-depth-anchors");
  mkdirSync(join(root, "scripts"), { recursive: true });
  const src = join(REPO_ROOT, "scripts", SCRIPT);
  assert.ok(existsSync(src), `scripts/${SCRIPT} exists`);
  copyFileSync(src, join(root, "scripts", SCRIPT));
  chmodSync(join(root, "scripts", SCRIPT), 0o755);
  if (dist) {
    const d = join(root, "oracle", "dist", "oracle", "src", "admin");
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, "depth-anchors.js"), STAND_IN);
    writeFileSync(join(root, "oracle", "dist", "package.json"), '{"type":"module"}\n');
  } else mkdirSync(join(root, "oracle"), { recursive: true });
  return {
    root,
    run(args: string[], cwd: string) {
      return spawnSync("bash", [join(root, "scripts", SCRIPT), ...args], {
        cwd,
        encoding: "utf8",
        env: { PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, HOME: root },
        timeout: 30_000,
      });
    },
  };
}

describe(`scripts/${SCRIPT} (audit 3: relative paths from another directory)`, () => {
  it("two relative --evidence paths (and a relative --sources) are read from the caller's directory", () => {
    const repo = fakeRepo();
    const caller = join(repo.root, "work", "saved bodies");
    mkdirSync(join(caller, "jma"), { recursive: true });
    writeFileSync(join(caller, "20261201T124912Z.body"), "first-file-line\nx\n");
    writeFileSync(join(caller, "jma", "20261201T131915Z_20261201_21.body"), "second-file-line\n");
    writeFileSync(join(caller, "..", "sources.yaml"), "sources-file-line\n");
    const r = repo.run(
      [
        "--sources",
        "../sources.yaml",
        "--source",
        "410",
        "--evidence",
        "20261201T124912Z.body",
        "--evidence",
        "./jma/20261201T131915Z_20261201_21.body",
        "--at",
        "2026-12-01 08:00",
      ],
      caller,
    );
    assert.equal(r.status, 0, r.stderr);
    const out = r.stdout;
    assert.ok(out.includes(":: first-file-line"), out);
    assert.ok(out.includes(":: second-file-line"), out);
    assert.ok(out.includes(":: sources-file-line"), out);
    for (const line of out.trim().split("\n")) {
      const path = line.split(" ")[1]!;
      assert.ok(path.startsWith("/"), `not absolute: ${line}`);
    }
  });
  it("an absolute --evidence path is kept", () => {
    const repo = fakeRepo();
    const f = join(repo.root, "abs.body");
    writeFileSync(f, "abs-line\n");
    const r = repo.run(["--evidence", f], join(repo.root, "scripts"));
    assert.equal(r.status, 0, r.stderr);
    assert.ok(r.stdout.includes(`--evidence ${f} :: abs-line`), r.stdout);
  });
  it("a missing oracle/dist is refused with the build hint (exit 2)", () => {
    const repo = fakeRepo(false);
    const r = repo.run(["--evidence", "x.body"], repo.root);
    assert.equal(r.status, 2);
    assert.ok(r.stderr.includes("npm run build"), r.stderr);
  });
});
