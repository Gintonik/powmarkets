// docs/services.md §1 + §2.4: SQLite through node:sqlite, WAL mode, busy_timeout 5 s.
import { spawn } from "node:child_process";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { openDb } from "../../src/db.ts";
import { makeTmpDir } from "../helpers/tmp.ts";

const CHILD = fileURLToPath(new URL("../helpers/open-db-child.ts", import.meta.url));
// ROUNDS pairs of child processes. Both children of a pair open the same FILES_PER_ROUND fresh
// files in the same order, back to back, from a common start time: ROUNDS * FILES_PER_ROUND
// two-process races on a fresh file.
const ROUNDS = 20;
const FILES_PER_ROUND = 200;
const LOAD_MS = 1000; // time for both children to start and load openDb before the common start

interface ChildResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stderr: string;
}

function runChild(dir: string, startAt: number, tag: string): Promise<ChildResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ["--no-warnings", CHILD, dir, String(FILES_PER_ROUND), String(startAt), tag],
      { stdio: ["ignore", "ignore", "pipe"] },
    );
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (d: string) => {
      stderr += d;
    });
    child.on("error", reject);
    child.on("close", (code, signal) => {
      resolve({ code, signal, stderr });
    });
  });
}

describe("openDb", () => {
  it("opens with WAL journal mode and a 5 s busy timeout", () => {
    const db = openDb(join(makeTmpDir("db"), "x.sqlite"));
    const jm = db.prepare("PRAGMA journal_mode").get() as { journal_mode: string };
    assert.equal(jm.journal_mode.toLowerCase(), "wal");
    const bt = db.prepare("PRAGMA busy_timeout").get() as Record<string, number>;
    assert.equal(Object.values(bt)[0], 5_000);
    db.close();
  });

  it(
    `two processes opening the same fresh file at once both succeed and leave it in WAL mode (${ROUNDS} x ${FILES_PER_ROUND} races)`,
    { timeout: 60_000 },
    async () => {
      const failures: string[] = [];
      for (let round = 0; round < ROUNDS; round++) {
        const dir = makeTmpDir("db-race");
        const startAt = Date.now() + LOAD_MS;
        const results = await Promise.all([
          runChild(dir, startAt, "a"),
          runChild(dir, startAt, "b"),
        ]);
        results.forEach((r, i) => {
          if (r.code !== 0) {
            const lines = r.stderr
              .trim()
              .split("\n")
              .filter((l) => l.length > 0);
            const child = i === 0 ? "a" : "b";
            if (lines.length === 0)
              failures.push(`round ${round} child ${child}: exit ${r.code} signal ${r.signal}`);
            for (const l of lines) failures.push(`round ${round} child ${child}: ${l}`);
          }
        });
        if (results.some((r) => r.code !== 0)) continue;
        for (let k = 0; k < FILES_PER_ROUND; k++) {
          const check = new DatabaseSync(join(dir, `race-${k}.sqlite`));
          const jm = check.prepare("PRAGMA journal_mode").get() as { journal_mode: string };
          const tables = check
            .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
            .all() as { name: string }[];
          check.close();
          if (jm.journal_mode.toLowerCase() !== "wal")
            failures.push(`round ${round} race-${k}: journal_mode is ${jm.journal_mode}, not wal`);
          const names = tables.map((t) => t.name).join(",");
          if (names !== "t_a,t_b") failures.push(`round ${round} race-${k}: tables are [${names}]`);
        }
        rmSync(dir, { recursive: true, force: true });
      }
      assert.deepEqual(
        failures,
        [],
        `${failures.length} failure(s) in ${ROUNDS * FILES_PER_ROUND} two-process races`,
      );
    },
  );
});
