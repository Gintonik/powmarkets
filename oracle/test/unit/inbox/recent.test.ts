// oracle/src/inbox/recent.ts (docs/oracle.md §14.6, `recent [N]`): `--db <path> --limit N` prints the
// last N submissions, newest first, in the exact §14.6 format; every text from a submission is
// JSON-quoted with control, format and separator characters escaped; never the body, the token,
// the form secret or a nonce; exit 2 for an invalid N (1–50). Fixture DBs are written through the
// real store (../../helpers/inbox-recent.ts).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { NOW } from "../../helpers/powscout.ts";
import {
  HOSTILE,
  SECOND,
  assertRecent,
  expectedFromFile,
  fillerSubs,
  hostileSubs,
  makeDb,
  markerEntries,
  newMarkers,
  parseRecent,
  standardSubs,
  type Markers,
} from "../../helpers/inbox-recent.ts";
import { INBOX_SRC, ORACLE_ROOT } from "../../helpers/paths.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";

const RECENT = join(INBOX_SRC, "recent.ts");

interface Out {
  status: number | null;
  stdout: string;
  stderr: string;
}

function recent(args: string[]): Out {
  assert.ok(existsSync(RECENT), "oracle/src/inbox/recent.ts does not exist yet (§14.6 `recent`)");
  const r = spawnSync(process.execPath, [RECENT, ...args], {
    cwd: ORACLE_ROOT,
    encoding: "utf8",
    timeout: 30_000,
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      LANG: "C",
      LC_ALL: "C",
      TZ: "Pacific/Auckland",
    },
  });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

const show = (r: Out) =>
  `exit ${String(r.status)}\n--- stdout\n${r.stdout}\n--- stderr\n${r.stderr}`;

function db(label: string): string {
  return join(makeTmpDir(`inbox-recent-${label}`), "inbox.sqlite");
}

function standardDb(m: Markers = newMarkers()): string {
  const p = db("std");
  makeDb(p, standardSubs(m), m);
  return p;
}

describe("recent.ts: the §14.6 format", () => {
  it("accepted (blocks and heartbeats) and rejected (errors) submissions, newest first, exactly as specified", () => {
    const p = standardDb();
    const r = recent(["--db", p, "--limit", "50"]);
    assert.equal(r.status, 0, show(r));
    const want = expectedFromFile(p, 50);
    assert.equal(want.length, 5);
    assert.deepEqual(
      want.map((x) => x.id),
      [5, 4, 3, 2, 1],
      "fixture: ids",
    );
    assertRecent(r.stdout, want);
  });

  it("spot checks: header, error with key and with `-`, PICK rank, `-` rank, heartbeat", () => {
    const p = standardDb();
    const r = recent(["--db", p, "--limit", "50"]);
    assert.equal(r.status, 0, show(r));
    const t = String.raw`2026-12-01T08:0\d:\d{2}(?:\.000)?Z`;
    const lines = r.stdout.split("\n");
    assert.match(
      lines[0] ?? "",
      new RegExp(`^#5 2026-12-01T08:04:00(?:\\.000)?Z json accepted sender="powscout"$`),
    );
    assert.ok(
      lines.includes(`  PICK storm_id="ALPS-2026-12-01" resort="Val d'Isère" rank=2 line=5`),
      show(r),
    );
    assert.match(
      r.stdout,
      /^#4 \S+ json rejected sender="powscout"\n {2}line 0, - : "no report or heartbeat found"\n {2}line 2, "?storm_id"? : "unknown region code"\n/m,
    );
    assert.match(
      r.stdout,
      new RegExp(
        `^#3 ${t} relayed accepted sender="relay"\\n {2}heartbeat 2026-12-01T08:01:00(?:\\.000)?Z$`,
        "m",
      ),
    );
    assert.match(
      r.stdout,
      /^ {2}(MARKET_READING|AFTER_STORM) storm_id="[^"]+" resort="[^"]+" rank=- line=\d+$/m,
    );
    assert.match(
      r.stdout,
      new RegExp(`^#1 2026-12-01T08:00:00(?:\\.000)?Z form accepted sender="snowbot"$`, "m"),
    );
    assert.match(r.stdout, /^ {2}heartbeat 2026-12-01T07:00:00(?:\.000)?Z$/m);
  });

  it("times are UTC regardless of the process time zone", () => {
    const p = standardDb();
    const r = recent(["--db", p, "--limit", "1"]);
    assert.equal(r.status, 0, show(r));
    assert.match(r.stdout, /^#5 2026-12-01T08:04:00(?:\.000)?Z /);
  });

  it("an empty database: exit 0, no submission lines", () => {
    const p = db("empty");
    makeDb(p, []);
    const r = recent(["--db", p, "--limit", "10"]);
    assert.equal(r.status, 0, show(r));
    assert.doesNotMatch(r.stdout, /^#/m);
  });
});

describe("recent.ts: --limit", () => {
  const big = () => {
    const p = db("big");
    makeDb(p, fillerSubs(60, NOW));
    return p;
  };

  for (const n of [1, 3, 10, 50]) {
    it(`--limit ${String(n)} of 60: the ${String(n)} newest, newest first`, () => {
      const p = big();
      const r = recent(["--db", p, "--limit", String(n)]);
      assert.equal(r.status, 0, show(r));
      const want = expectedFromFile(p, n);
      assert.equal(want.length, n);
      assert.equal(want[0]!.id, 60);
      assertRecent(r.stdout, want, `--limit ${String(n)}`);
    });
  }

  it("--limit larger than the table: everything, newest first", () => {
    const p = db("few");
    makeDb(p, fillerSubs(3, NOW));
    const r = recent(["--db", p, "--limit", "50"]);
    assert.equal(r.status, 0, show(r));
    assertRecent(r.stdout, expectedFromFile(p, 50));
  });

  for (const bad of ["0", "51", "abc", "-1", "1.5", "", "5abc", "1e1", "99999999999999999999"]) {
    it(`--limit ${JSON.stringify(bad)}: exit 2, no submission printed`, () => {
      const p = big();
      const r = recent(["--db", p, "--limit", bad]);
      assert.equal(r.status, 2, show(r));
      assert.doesNotMatch(r.stdout, /^#/m, show(r));
    });
  }

  it("--limit with no value: exit 2", () => {
    const p = big();
    const r = recent(["--db", p, "--limit"]);
    assert.equal(r.status, 2, show(r));
    assert.doesNotMatch(r.stdout, /^#/m);
  });
});

describe("recent.ts: arguments and the database file", () => {
  it("an unknown argument is refused (non-zero), nothing printed", () => {
    const p = standardDb();
    const r = recent(["--db", p, "--limit", "5", "--body"]);
    assert.ok(r.status !== 0 && r.status !== null, show(r));
    assert.doesNotMatch(r.stdout, /^#/m);
  });

  it("without --db: refused (non-zero)", () => {
    const r = recent(["--limit", "5"]);
    assert.ok(r.status !== 0 && r.status !== null, show(r));
  });

  it("--db naming a file that does not exist: refused (non-zero) and no database is created there", () => {
    const p = join(makeTmpDir("inbox-recent-none"), "inbox.sqlite");
    const r = recent(["--db", p, "--limit", "5"]);
    assert.ok(r.status !== 0 && r.status !== null, show(r));
    assert.ok(!existsSync(p), "recent.ts created a database at the --db path");
  });
});

describe("recent.ts: hostile strings are JSON-quoted with control, format and separator characters escaped", () => {
  const hostileDb = () => {
    const p = db("hostile");
    makeDb(p, hostileSubs(NOW));
    return p;
  };

  it("sender, error key, error message, storm_id and resort round-trip through JSON.parse; no raw ESC, U+202E, CR, LF, U+2028/9, BOM…", () => {
    const p = hostileDb();
    const r = recent(["--db", p, "--limit", "10"]);
    assert.equal(r.status, 0, show(r));
    assertRecent(r.stdout, expectedFromFile(p, 10), "hostile");
  });

  it("the structure survives: 2 submissions give exactly 2 header lines, 2 error lines and 1 block line", () => {
    const p = hostileDb();
    const r = recent(["--db", p, "--limit", "10"]);
    assert.equal(r.status, 0, show(r));
    const lines = r.stdout.replace(/\n$/, "").split("\n");
    assert.equal(lines.length, 5, show(r));
    assert.equal(lines.filter((l) => l.startsWith("#")).length, 2, "forged header lines");
    assert.ok(!r.stdout.includes("\u001b"), "raw ESC");
    assert.ok(!r.stdout.includes("\u202e"), "raw U+202E");
    assert.ok(!r.stdout.includes("\r"), "raw CR");
    assert.match(r.stdout, /\\u001[bB]\[31m/, "ESC not escaped as \\u001b");
    assert.match(r.stdout, /\\u202[eE]/, "U+202E not escaped as \\u202e");
    assert.match(r.stdout, /\\u2028/i);
    assert.match(r.stdout, /\\u2029/i);
    assert.match(r.stdout, /\\ufeff/i);
    assert.match(r.stdout, /\\u200b/i);
    assert.match(r.stdout, /\\u0085/i);
    assert.match(r.stdout, /\\u007f/i);
  });

  it("HOSTILE really holds every class the spec names (fixture sanity)", () => {
    for (const c of [
      "\u001b",
      "\u202e",
      "\n",
      "\r",
      "\u2028",
      "\u2029",
      "\u200b",
      "\ufeff",
      "\u0085",
      "\u007f",
      "\t",
    ])
      assert.ok(HOSTILE.includes(c));
  });
});

describe("recent.ts: never prints the body, the token, the form secret or a nonce", () => {
  it("none of the markers in stdout or stderr", () => {
    const m = newMarkers();
    const p = standardDb(m);
    for (const limit of ["1", "50"]) {
      const r = recent(["--db", p, "--limit", limit]);
      assert.equal(r.status, 0, show(r));
      for (const [what, v] of markerEntries(m)) {
        assert.ok(!r.stdout.includes(v), `${what} printed (stdout)\n${show(r)}`);
        assert.ok(!r.stderr.includes(v), `${what} printed (stderr)\n${show(r)}`);
      }
      assert.doesNotMatch(
        r.stdout,
        /chat line|nothing here|POWSCOUT|^type:/m,
        `body text printed\n${show(r)}`,
      );
      assert.doesNotMatch(r.stdout, /[0-9a-f]{64}/, `a sha256 printed\n${show(r)}`);
    }
  });

  it("output lines are only the four §14.6 kinds (no extra columns such as note, form or body)", () => {
    const p = standardDb();
    const r = recent(["--db", p, "--limit", "50"]);
    assert.equal(r.status, 0, show(r));
    assert.doesNotThrow(() => parseRecent(r.stdout));
  });
});

describe("recent.ts: newest first", () => {
  it("ids descending across accepted and rejected", () => {
    const p = db("order");
    makeDb(p, [...standardSubs(newMarkers()), ...fillerSubs(4, NOW + 600 * SECOND)]);
    const r = recent(["--db", p, "--limit", "50"]);
    assert.equal(r.status, 0, show(r));
    const ids = [...r.stdout.matchAll(/^#(\d+) /gm)].map((x) => Number(x[1]));
    assert.deepEqual(ids, [9, 8, 7, 6, 5, 4, 3, 2, 1]);
  });
});
