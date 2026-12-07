// Regenerates oracle/src/keyd/FILES.sha256 (docs/oracle.md §19.7b item 15): one `<sha256>  <file>` line for every
// `*.ts` file of the key holder, sorted by name. The installer refuses a release whose keyd files do not match.
// Run after any change under oracle/src/keyd/:  npm run keyd:hashes
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const dir = join(import.meta.dirname, "..", "src", "keyd");
const lines = readdirSync(dir)
  .filter((f) => f.endsWith(".ts"))
  .sort()
  .map(
    (f) =>
      `${createHash("sha256")
        .update(readFileSync(join(dir, f)))
        .digest("hex")}  ${f}\n`,
  );
writeFileSync(join(dir, "FILES.sha256"), lines.join(""));
process.stdout.write(`wrote ${String(lines.length)} hashes\n`);
