import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { RefusalError } from "./refusal.ts";

/**
 * The repository root, found by walking up from this file until a directory contains
 * `services/package.json` and `config/`. Independent of src/ vs dist/ layouts and of the working
 * directory (docs/services.md §1, D1). Not found → RefusalError (exit 2), never a crash at load (E7).
 */
export function findRepoRoot(from: string = fileURLToPath(import.meta.url)): string {
  let dir = dirname(from);
  for (;;) {
    if (existsSync(join(dir, "services", "package.json")) && existsSync(join(dir, "config")))
      return dir;
    const parent = dirname(dir);
    if (parent === dir)
      throw new RefusalError("env", "repository root not found (services/ and config/ expected)");
    dir = parent;
  }
}

let cached: string | undefined;

/** The repository root, resolved on first use. */
export function repoRoot(): string {
  cached ??= findRepoRoot();
  return cached;
}
