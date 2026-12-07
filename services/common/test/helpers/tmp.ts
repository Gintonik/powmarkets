// Per-test temporary directories, always removed when the test process exits.
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const created: string[] = [];

export function makeTmpDir(label = "pow-svc"): string {
  // POW_TEST_TMP_BASE (rehearsal wrappers): a directory on disk; /tmp is a small RAM tmpfs on pow-dev
  const base = process.env["POW_TEST_TMP_BASE"];
  if (base) mkdirSync(base, { recursive: true });
  const dir = mkdtempSync(join(base || tmpdir(), `${label}-`));
  created.push(dir);
  return dir;
}

export function removeTmpDirs(): void {
  for (const d of created.splice(0)) rmSync(d, { recursive: true, force: true });
}

process.on("exit", removeTmpDirs);
