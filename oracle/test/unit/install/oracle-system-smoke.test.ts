// Fast installer smoke tests (pre-commit unit run). The full installer suites are in test/slow/ (`npm run test:slow`),
// run by the hook when installer files change. This file must NOT import test/helpers/oracle-install.ts (it takes the
// cross-process install-test lock at load).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { REPO_ROOT } from "../../helpers/paths.ts";

const SOURCE_ROOT = process.env.POW_TEST_SOURCE_ROOT ?? REPO_ROOT;

describe("installer scripts parse", () => {
  for (const f of ["devnet-oracle-system.sh", "devnet-services-system.sh"])
    it(`bash -n ${f}`, () => {
      const r = spawnSync("bash", ["-n", join(SOURCE_ROOT, "scripts", f)], { encoding: "utf8" });
      assert.equal(r.status, 0, r.stderr);
    });
});

describe("installer guardrails (static)", () => {
  const s = readFileSync(join(SOURCE_ROOT, "scripts/devnet-oracle-system.sh"), "utf8");
  it("the cutover subcommands need --confirm", () => {
    for (const sub of ["retire-hand-keys", "reset-keyd", "switch-keeper"])
      assert.match(s, new RegExp(sub), sub);
    assert.match(s, /--confirm/);
  });
});

// Regression (3abc97b on pow-dev): in production SYS is empty, and `${SYS:?}` aborted `check` in probe_cleanup,
// leaving /run/pow-oracle-probe behind. probe_cleanup must run with SYS="" under `set -u` and remove exactly
// $PROBE_RUN_REAL; no script may guard SYS itself with `:?`.
describe("production SYS is empty (regression)", () => {
  const script = readFileSync(join(SOURCE_ROOT, "scripts/devnet-oracle-system.sh"), "utf8");
  it("probe_cleanup with SYS='' removes /run/pow-oracle-probe and returns 0", () => {
    const fn = /^probe_cleanup\(\) \{\n[\s\S]*?^\}\n/m.exec(script)?.[0];
    assert.ok(fn !== undefined, "probe_cleanup not found");
    const r = spawnSync(
      "bash",
      [
        "-c",
        `set -euo pipefail
exec 3>&1
sudo() { { printf 'sudo'; printf ' %s' "$@"; printf '
'; } >&3; }
SYS=""
PROBE_RUN_REAL="/run/pow-oracle-probe"
PROBE_UNITS=(pow-oracle-probe-ipc)
${fn}
probe_cleanup
echo done`,
      ],
      { encoding: "utf8", env: { PATH: "/usr/bin:/bin" } },
    );
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^sudo rm -rf -- \/run\/pow-oracle-probe$/m, r.stdout);
    assert.match(r.stdout, /^done$/m);
  });
  it("no script guards SYS with :? (SYS is legitimately empty in production)", () => {
    for (const f of ["devnet-oracle-system.sh", "devnet-services-system.sh"]) {
      const text = readFileSync(join(SOURCE_ROOT, "scripts", f), "utf8");
      assert.doesNotMatch(text, /\$\{SYS:\?/, f);
    }
  });
});
