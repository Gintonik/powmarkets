// Child process for the two-process openDb race (common/test/unit/db.test.ts).
// argv: <dir> <files> <startAtMs> <tag>
// Loads openDb, spins until startAtMs (so the sibling child, started with the same startAtMs, is
// ready too), then opens the fresh files <dir>/race-0.sqlite .. race-<files-1>.sqlite back to back
// and creates table t_<tag> in each. The sibling walks the same files, so the two processes keep
// opening the same fresh file at the same time (on one CPU, whenever one is preempted mid-open).
// A failed open is printed to stderr ("race-<k>: <error>") and the child carries on; it exits 1 if
// any open failed.
import { join } from "node:path";
import { openDb } from "../../src/db.ts";

const [dir, files, startAt, tag] = process.argv.slice(2);
if (!dir || !files || !startAt || !tag) {
  console.error("usage: open-db-child.ts <dir> <files> <startAtMs> <tag>");
  process.exit(64);
}
while (Date.now() < Number(startAt)) {
  // busy-wait until the common start
}
let failed = 0;
for (let k = 0; k < Number(files); k++) {
  try {
    const db = openDb(join(dir, `race-${k}.sqlite`));
    db.exec(`CREATE TABLE IF NOT EXISTS t_${tag} (id INTEGER PRIMARY KEY)`);
    db.close();
  } catch (e) {
    failed++;
    const err = e as Error & { errcode?: number };
    console.error(`race-${k}: ${err.name}: ${err.message} (errcode ${err.errcode})`);
  }
}
process.exit(failed === 0 ? 0 : 1);
