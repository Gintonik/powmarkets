// The installers call each other by path (e.g. `"$SERVICES_INSTALLER" install ...` in scripts/devnet-oracle-system.sh,
// guarded by `[ -x ... ] || die`). A script committed as mode 100644 makes that call refuse on a fresh checkout
// (seen at the 2026-12-05 cutover: switch-keeper refused because scripts/devnet-services-system.sh was 100644).
// Every script an installer names as `VAR="$REPO/scripts/<name>.sh"` must be 100755 in the git index.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";

const REPO = resolve(import.meta.dirname, "../../../..");
const SCRIPTS = join(REPO, "scripts");

function calledScripts(): Map<string, string[]> {
  const called = new Map<string, string[]>();
  for (const f of readdirSync(SCRIPTS)) {
    if (!/^devnet-.*-system\.sh$/.test(f)) continue;
    const text = readFileSync(join(SCRIPTS, f), "utf8");
    for (const m of text.matchAll(
      /^\s*[A-Z_][A-Z0-9_]*="\$(?:REPO|\{REPO\})\/(scripts\/[^"\s]+\.sh)"\s*$/gm,
    )) {
      const path = m[1] ?? "";
      const by = called.get(path) ?? [];
      by.push(f);
      called.set(path, by);
    }
  }
  return called;
}

function indexMode(path: string): string {
  const r = spawnSync("git", ["ls-files", "-s", "--", path], { cwd: REPO, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const line = r.stdout.trim();
  assert.ok(line, `${path} is not tracked by git`);
  return line.split(/\s+/)[0] ?? "";
}

describe("installer scripts called by another installer are executable in git", () => {
  const called = calledScripts();

  it("finds the services installer called by the oracle installer", () => {
    assert.deepEqual(called.get("scripts/devnet-services-system.sh"), ["devnet-oracle-system.sh"]);
  });

  for (const [path, by] of called) {
    it(`${path} (called by ${by.join(", ")}) is mode 100755`, () => {
      assert.equal(indexMode(path), "100755", `run: git update-index --chmod=+x ${path}`);
    });
  }
});
