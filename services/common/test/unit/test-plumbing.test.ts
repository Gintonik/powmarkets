// Test plumbing: on Node 24.10 `--test-force-exit` makes the runner quit early and silently drop
// tests, so no `test*` script in any services package.json (root or workspace) may pass it.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const PKGS = [
  "../../../package.json",
  "../../package.json",
  "../../../keeper/package.json",
  "../../../faucet/package.json",
].map((rel) => fileURLToPath(new URL(rel, import.meta.url)));

function testScripts(path: string): [string, string][] {
  const pkg = JSON.parse(readFileSync(path, "utf8")) as { scripts?: Record<string, string> };
  return Object.entries(pkg.scripts ?? {}).filter(([name]) => name.startsWith("test"));
}

describe("services package.json test scripts", () => {
  it("no test* script passes --test-force-exit", () => {
    const root = testScripts(PKGS[0]!);
    assert.ok(
      root.length >= 3,
      `expected test, test:harness, test:integration; got ${root.length}`,
    );
    const offenders = PKGS.flatMap((path) =>
      testScripts(path)
        .filter(([, cmd]) => cmd.includes("--test-force-exit"))
        .map(([n]) => `${path}: ${n}`),
    );
    assert.deepEqual(
      offenders,
      [],
      `scripts still passing --test-force-exit: ${offenders.join(", ")}`,
    );
  });
});
