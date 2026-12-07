// Audit regression (review of `recent`, MEDIUM 2: output escaping): recent.ts must not let a tampered
// or inconsistent database put terminal control sequences on stdout. ESC/OSC/C1 in
// submissions.source, submissions.status, blocks.type, and non-numeric blocks.line, blocks.rank and
// error `line` values (../../helpers/inbox-recent.ts makeTaintedDb). Accepted outcomes: everything
// printed escaped (exit 0), or exit 4 (treated as an inconsistent snapshot). Either way stdout and
// stderr hold no raw control character and no raw non-numeric line/rank/id.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { assertTerminalSafe, makeTaintedDb } from "../../helpers/inbox-recent.ts";
import { INBOX_SRC, ORACLE_ROOT } from "../../helpers/paths.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";

const RECENT = join(INBOX_SRC, "recent.ts");

function run(db: string, limit = "10") {
  assert.ok(existsSync(RECENT), "oracle/src/inbox/recent.ts does not exist yet (§14.6 `recent`)");
  return spawnSync(process.execPath, [RECENT, "--db", db, "--limit", limit], {
    cwd: ORACLE_ROOT,
    encoding: "utf8",
    timeout: 30_000,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", LANG: "C", LC_ALL: "C" },
  });
}

describe("audit / recent.ts: tampered values never reach the terminal raw", () => {
  it("exit 0 with every value escaped, or exit 4; no raw C0/DEL/C1 and no raw non-numeric line/rank/id on stdout or stderr", () => {
    const db = join(makeTmpDir("recent-taint"), "inbox.sqlite");
    makeTaintedDb(db);
    const r = run(db);
    const show = `exit ${String(r.status)}\n--- stdout\n${JSON.stringify(r.stdout)}\n--- stderr\n${JSON.stringify(r.stderr)}`;
    assert.equal(r.signal, null, show);
    assert.ok(
      r.status === 0 || r.status === 4,
      `want exit 0 (escaped) or 4 (inconsistent)\n${show}`,
    );
    assertTerminalSafe(r.stdout, "stdout");
    assertTerminalSafe(r.stderr, "stderr");
    if (r.status === 0) {
      assert.equal(
        [...r.stdout.matchAll(/^#\d+ /gm)].length,
        3,
        `exit 0 must still show the 3 submissions\n${show}`,
      );
    }
  });

  for (const limit of ["1", "2"]) {
    it(`--limit ${limit} (only some tainted rows in view): exit 0 or 4, terminal-safe`, () => {
      const db = join(makeTmpDir("recent-taint"), "inbox.sqlite");
      makeTaintedDb(db);
      const r = run(db, limit);
      assert.ok(
        r.status === 0 || r.status === 4,
        `exit ${String(r.status)}\n${r.stdout}${r.stderr}`,
      );
      assertTerminalSafe(r.stdout, "stdout");
      assertTerminalSafe(r.stderr, "stderr");
    });
  }

  it("fixture sanity: the tainted DB really holds raw ESC, BEL and U+009B", () => {
    const db = join(makeTmpDir("recent-taint"), "inbox.sqlite");
    makeTaintedDb(db);
    assert.throws(() => {
      assertTerminalSafe(`json\u001b]0;pwned\u0007 rank=2\u009b31m`, "self-test");
    });
    assert.throws(() => {
      assertTerminalSafe('  PICK storm_id="a" resort="b" rank=2x line=5', "self-test");
    });
    assert.throws(() => {
      assertTerminalSafe('  line 7x, - : "n"', "self-test");
    });
    assert.doesNotThrow(() => {
      assertTerminalSafe(
        '#1 2026-12-01T08:00:00Z json accepted sender="\\u001b"\n  PICK storm_id="a" resort="Val d\'Isère" rank=- line=5\n  line 3, "rank" : "m"\n  line "7x", - : "n"\n',
        "self-test",
      );
    });
  });
});
