// Product wording rule (2026-11-30): a called-off (VOID) market is never described as a refund or as
// money back. It "resolves 50/50: each YES and NO share pays 50¢".
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import * as sn from "../../src/lib/snow.ts";

const BANNED = /\brefund|money back|get back|back in your balance/i;
const ROOT = join(import.meta.dirname, "../../src");

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) return n === "generated" ? [] : files(p);
    return /\.(ts|tsx|css)$/.test(n) ? [p] : [];
  });
}

describe("VOID wording", () => {
  it("no refund or money-back wording anywhere in app/src", () => {
    const hits = files(ROOT).flatMap((f) =>
      readFileSync(f, "utf8")
        .split("\n")
        .map((l, i) => [f, i + 1, l] as const)
        .filter(([, , l]) => BANNED.test(l)),
    );
    assert.deepEqual(hits, []);
  });
  it("called-off text says it resolves 50/50 and each share pays 50¢", () => {
    for (const t of [
      sn.calledOffText({ report: null, dispute: null }, "Alta", "2026-11-25"),
      sn.calledOffText({ report: null, dispute: null }, "Alta", null),
    ]) {
      assert.ok(t.includes("Called off: resolves 50/50. Each YES and NO share pays 50¢."), t);
    }
  });
});
