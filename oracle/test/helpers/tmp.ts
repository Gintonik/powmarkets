// Per-test temporary directories, always removed when the test process exits.
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const created: string[] = [];

/** On-disk base for test dirs: POW_TEST_TMP_BASE, default ~/.cache/pow-tests (/tmp is a small RAM tmpfs on pow-dev). */
export function tmpBase(): string {
  const base = process.env["POW_TEST_TMP_BASE"] || join(homedir(), ".cache", "pow-tests");
  mkdirSync(base, { recursive: true });
  return base;
}

export function makeTmpDir(label = "pow-oracle"): string {
  const dir = mkdtempSync(join(tmpBase(), `${label}-`));
  created.push(dir);
  return dir;
}

/** Removes one dir made by makeTmpDir now (installer tests call it in after() so fake roots never pile up). */
export function removeTmpDir(dir: string): void {
  const i = created.indexOf(dir);
  if (i >= 0) created.splice(i, 1);
  rmSync(dir, { recursive: true, force: true });
}

export function removeTmpDirs(): void {
  for (const d of created.splice(0)) rmSync(d, { recursive: true, force: true });
}

process.on("exit", removeTmpDirs);
