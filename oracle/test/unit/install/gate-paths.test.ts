// The pre-commit hook's path classification: each staged path selects the parts to check;
// shared, unknown or risky paths run everything. Runs the hook's classification block in isolation (no checks run).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { REPO_ROOT } from "../../helpers/paths.ts";

const SOURCE_ROOT = process.env.POW_TEST_SOURCE_ROOT ?? REPO_ROOT;
const hook = readFileSync(join(SOURCE_ROOT, ".githooks/pre-commit"), "utf8");
const start = hook.indexOf("ALL=0 APP=0");
const end = hook.indexOf('# shellcheck disable=SC1091\n[ -s "$HOME/.nvm/nvm.sh" ]');
const block = hook.slice(start, end);

function gate(paths: string[], env: Record<string, string> = {}): string {
  const r = spawnSync(
    "bash",
    ["-c", `set -euo pipefail\nSTAGED=$(printf %s "$1")\n${block}`, "x", paths.join("\n")],
    {
      encoding: "utf8",
      env: { PATH: "/usr/bin:/bin", ...env },
    },
  );
  assert.equal(r.status, 0, r.stderr);
  return r.stderr.trim();
}

describe("pre-commit path gating", () => {
  it("the classification block was found", () => {
    assert.ok(start > 0 && end > start);
  });
  it("the classification block never takes the gate lock (it runs inside the gate's own tests)", () => {
    assert.doesNotMatch(block, /flock|pow-gate/);
    assert.ok(
      hook.indexOf("flock -n 9") > end,
      "the gate lock comes after the classification block",
    );
  });
  for (const [label, paths, want] of [
    ["app only", ["app/src/x.tsx"], "all=0 app=1 services=0 oracle=0 slow=0"],
    ["web service", ["services/web/src/a.ts"], "all=0 app=0 services=1 oracle=0 slow=0"],
    ["services/common", ["services/common/src/a.ts"], "all=0 app=0 services=1 oracle=1 slow=0"],
    ["oracle test", ["oracle/test/unit/a.test.ts"], "all=0 app=0 services=0 oracle=1 slow=0"],
    ["oracle src", ["oracle/src/a.ts"], "all=0 app=1 services=1 oracle=1 slow=0"],
    ["installer", ["scripts/devnet-oracle-system.sh"], "all=0 app=0 services=1 oracle=1 slow=1"],
    ["docs", ["docs/oracle.md", "README.md"], "all=0 app=0 services=0 oracle=0 slow=0"],
    ["program", ["programs/pow_markets/src/lib.rs"], "all=1 app=1 services=1 oracle=1 slow=0"],
    ["unknown path", ["foo/bar"], "all=1 app=1 services=1 oracle=1 slow=0"],
    ["rules template", ["oracle/src/rules.ts"], "all=1 app=1 services=1 oracle=1 slow=0"],
    ["sources.yaml", ["oracle/sources.yaml"], "all=1 app=1 services=1 oracle=1 slow=0"],
    ["config", ["config/devnet.json"], "all=1 app=1 services=1 oracle=1 slow=0"],
    ["hook itself", [".githooks/pre-commit"], "all=1 app=1 services=1 oracle=1 slow=0"],
    [
      "two lock files",
      ["app/package-lock.json", "services/package-lock.json"],
      "all=1 app=1 services=1 oracle=1 slow=0",
    ],
    ["one lock file", ["app/package-lock.json"], "all=0 app=1 services=0 oracle=0 slow=0"],
  ] as const)
    it(`${label} → ${want}`, () => {
      assert.equal(gate([...paths]), `pre-commit: gate ${want}`);
    });
  it("POW_GATE_FULL=1 forces everything", () => {
    assert.equal(
      gate(["docs/a.md"], { POW_GATE_FULL: "1" }),
      "pre-commit: gate all=1 app=1 services=1 oracle=1 slow=0",
    );
  });
});
