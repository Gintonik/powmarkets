// docs/oracle.md §3.5 "Archive before parse" (body → <state>/archive/<sha256[0:2]>/<sha256>.bin, temp
// name + fsync + rename, identical bodies stored once, then a fetches row, then the parse result),
// "Gaps" (nothing inferred across a gap; a pin after a gap is flagged after_gap), O11 (raw bytes
// archived by sha256 before anything uses them): oracle/src/archive.ts.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { bodyPath, openArchive, type Archive } from "../../../src/archive.ts";
import type { ParseResult } from "../../../src/adapter.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";
import { rawResponse, sha256hex } from "../../helpers/readers.ts";

const T0 = Date.parse("2026-11-30T08:30:00Z");
const enc = (s: string) => new Uint8Array(Buffer.from(s, "latin1"));

function withArchive(fn: (a: Archive, dir: string) => void): void {
  const dir = makeTmpDir("pow-archive");
  const a = openArchive(dir);
  try {
    fn(a, dir);
  } finally {
    a.close();
  }
}

function allFiles(dir: string): string[] {
  const out: string[] = [];
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...allFiles(p));
    else out.push(p);
  }
  return out;
}

describe("archive: content-addressed bodies", () => {
  it("bodyPath is <state>/archive/<sha[0:2]>/<sha>.bin", () => {
    const sha = sha256hex("x");
    assert.equal(bodyPath("/s", sha), join("/s", "archive", sha.slice(0, 2), `${sha}.bin`));
  });

  it("putBody stores the exact bytes under their sha256", () => {
    withArchive((a, dir) => {
      const body = enc("station_abbr;x\r\né\u0000ÿ");
      const r = a.putBody(body);
      assert.equal(r.sha256, sha256hex(body));
      assert.equal(r.path, bodyPath(dir, r.sha256));
      assert.equal(r.created, true);
      assert.deepEqual(new Uint8Array(readFileSync(r.path)), body);
      assert.deepEqual(a.readBody(r.sha256), body);
    });
  });

  it("an empty body is a body too", () => {
    withArchive((a) => {
      const r = a.putBody(new Uint8Array(0));
      assert.equal(r.sha256, sha256hex(""));
      assert.deepEqual(a.readBody(r.sha256), new Uint8Array(0));
    });
  });

  it("identical bodies are stored once and the file is not rewritten", () => {
    withArchive((a, dir) => {
      const body = enc("same bytes");
      const first = a.putBody(body);
      const st1 = statSync(first.path);
      const second = a.putBody(enc("same bytes"));
      assert.equal(second.sha256, first.sha256);
      assert.equal(second.path, first.path);
      assert.equal(second.created, false);
      const st2 = statSync(first.path);
      assert.equal(st2.ino, st1.ino);
      assert.equal(st2.mtimeMs, st1.mtimeMs);
      assert.equal(allFiles(join(dir, "archive")).length, 1);
    });
  });

  it("no temp file is left behind", () => {
    withArchive((a, dir) => {
      for (let i = 0; i < 5; i++) a.putBody(enc(`body ${i}`));
      const files = allFiles(join(dir, "archive"));
      assert.equal(files.length, 5);
      for (const f of files) assert.match(f, /[0-9a-f]{64}\.bin$/);
    });
  });

  it("never overwrites: a file whose bytes do not match its name makes putBody throw, untouched", () => {
    withArchive((a, dir) => {
      const body = enc("the real body");
      const sha = sha256hex(body);
      const p = bodyPath(dir, sha);
      mkdirSync(join(dir, "archive", sha.slice(0, 2)), { recursive: true });
      writeFileSync(p, "tampered");
      assert.throws(() => a.putBody(body));
      assert.equal(readFileSync(p, "latin1"), "tampered");
      assert.throws(() => a.readBody(sha), "readBody verifies the hash");
    });
  });

  it("readBody of an unknown hash is null", () => {
    withArchive((a) => {
      assert.equal(a.readBody("0".repeat(64)), null);
    });
  });
});

describe("archive: fetch rows (archive before parse)", () => {
  it("recordFetch stores the body first, then a row with every field", () => {
    withArchive((a, dir) => {
      const raw = rawResponse("hello", {
        url: "https://data.geo.admin.ch/a.csv",
        final_url: "https://data.geo.admin.ch/b.csv",
        status: 200,
        headers: { "content-type": "text/csv", etag: '"e"' },
        fetched_at_ms: T0 + 123,
      });
      const id = a.recordFetch({ source_id: 200, response: raw, slot_ms: T0 });
      assert.equal(id, 1);
      assert.ok(existsSync(bodyPath(dir, raw.body_sha256)));
      assert.deepEqual(a.getFetch(id), {
        id: 1,
        source_id: 200,
        url: "https://data.geo.admin.ch/a.csv",
        final_url: "https://data.geo.admin.ch/b.csv",
        status: 200,
        headers: { "content-type": "text/csv", etag: '"e"' },
        body_sha256: raw.body_sha256,
        fetched_at_ms: T0 + 123,
        slot_ms: T0,
        stamp: null,
        parse: null,
        clock_ok: null, // §4.8: not passed here
        body_deleted_at_ms: null, // §4.8: set only by prune
      });
    });
  });

  it("non-200 responses are archived too; slot_ms defaults to null", () => {
    withArchive((a) => {
      const id = a.recordFetch({
        source_id: 7,
        response: rawResponse("<html>503</html>", {
          status: 503,
          headers: { "content-type": "text/html" },
        }),
      });
      const row = a.getFetch(id);
      assert.ok(row);
      assert.equal(row.status, 503);
      assert.equal(row.slot_ms, null);
    });
  });

  it("ids ascend; two rows can share one body; listFetches is per source in id order", () => {
    withArchive((a, dir) => {
      const r1 = rawResponse("same", { fetched_at_ms: T0 });
      const r2 = rawResponse("same", { fetched_at_ms: T0 + 1000 });
      const r3 = rawResponse("other", { fetched_at_ms: T0 + 2000 });
      const i1 = a.recordFetch({ source_id: 200, response: r1 });
      const i2 = a.recordFetch({ source_id: 201, response: r3 });
      const i3 = a.recordFetch({ source_id: 200, response: r2 });
      assert.deepEqual([i1, i2, i3], [1, 2, 3]);
      assert.deepEqual(
        a.listFetches(200).map((r) => [r.id, r.fetched_at_ms, r.body_sha256]),
        [
          [1, T0, sha256hex("same")],
          [3, T0 + 1000, sha256hex("same")],
        ],
      );
      assert.deepEqual(
        a.listFetches(201).map((r) => r.id),
        [2],
      );
      assert.deepEqual(a.listFetches(999), []);
      assert.equal(allFiles(join(dir, "archive")).length, 2);
      assert.equal(a.getFetch(99), undefined);
    });
  });

  it("a body_sha256 that does not match the body is refused; no row, no file", () => {
    withArchive((a, dir) => {
      const raw = rawResponse("abc", { body_sha256: sha256hex("abd") });
      assert.throws(() => a.recordFetch({ source_id: 1, response: raw }));
      assert.deepEqual(a.listFetches(1), []);
      assert.ok(!existsSync(bodyPath(dir, sha256hex("abd"))));
    });
  });

  it("a fetch whose body cannot be archived gets no row (and so is never parsed)", () => {
    withArchive((a, dir) => {
      const raw = rawResponse("cannot store me");
      // Block the fan-out directory with a plain file so the body cannot be written.
      mkdirSync(join(dir, "archive"), { recursive: true });
      writeFileSync(join(dir, "archive", raw.body_sha256.slice(0, 2)), "not a directory");
      assert.throws(() => a.recordFetch({ source_id: 1, response: raw }));
      assert.deepEqual(a.listFetches(1), []);
    });
  });

  it("setParse stores the result and stamp once; a second call or an unknown id throws", () => {
    withArchive((a) => {
      const id = a.recordFetch({ source_id: 200, response: rawResponse("x") });
      const result: ParseResult = {
        ok: true,
        days: [
          { day: "2026-11-28", mm: 0, final: true },
          { day: "2026-11-29", missing: true, reason: "blank" },
          { day: "2026-11-30", mm: 125, final: true, stamp: "30.11.2026 07:45" },
        ],
      };
      a.setParse(id, result, "30.11.2026 07:45");
      const row = a.getFetch(id);
      assert.ok(row);
      assert.deepEqual(row.parse, result);
      assert.equal(row.stamp, "30.11.2026 07:45");
      assert.throws(() => {
        a.setParse(id, { ok: false, error: "schema", detail: "late" });
      });
      assert.deepEqual(a.getFetch(id)?.parse, result, "the first result stays");
      assert.throws(() => {
        a.setParse(42, result);
      });

      const id2 = a.recordFetch({ source_id: 200, response: rawResponse("y") });
      const bad: ParseResult = { ok: false, error: "range", detail: "over max_daily_mm" };
      a.setParse(id2, bad);
      assert.deepEqual(a.getFetch(id2)?.parse, bad);
      assert.equal(a.getFetch(id2)?.stamp, null);
    });
  });

  it("rows, results and bodies survive close and reopen (metadata in <state>/archive.sqlite)", () => {
    const dir = makeTmpDir("pow-archive");
    const a = openArchive(dir);
    const raw = rawResponse("persist me", { fetched_at_ms: T0 });
    const id = a.recordFetch({ source_id: 202, response: raw, slot_ms: T0 });
    a.setParse(id, { ok: true, days: [{ day: "2026-11-29", mm: 40, final: true }] });
    a.markGap({ source_id: 202, from_ms: T0 - 7200_000, to_ms: T0 - 3600_000, reason: "skipped" });
    a.close();
    assert.ok(existsSync(join(dir, "archive.sqlite")));
    const b = openArchive(dir);
    try {
      const row = b.getFetch(id);
      assert.ok(row);
      assert.equal(row.body_sha256, raw.body_sha256);
      assert.deepEqual(row.parse, {
        ok: true,
        days: [{ day: "2026-11-29", mm: 40, final: true }],
      });
      assert.deepEqual(b.readBody(raw.body_sha256), raw.body);
      assert.equal(b.gaps(202).length, 1);
      const next = b.recordFetch({ source_id: 202, response: rawResponse("next") });
      assert.equal(next, id + 1);
    } finally {
      b.close();
    }
  });
});

describe("archive: gaps (§3.5)", () => {
  const H = 3600_000;
  /** A 200 snapshot whose parse succeeded (R1 review: only these close a gap). */
  const okFetch = (a: Archive, source: number, body: string, at: number) => {
    const id = a.recordFetch({
      source_id: source,
      response: rawResponse(body, { fetched_at_ms: at }),
    });
    a.setParse(id, { ok: true, days: [] });
  };

  it("markGap refuses an empty or reversed interval", () => {
    withArchive((a) => {
      assert.throws(() => {
        a.markGap({ source_id: 1, from_ms: T0, to_ms: T0, reason: "fetch_failed" });
      });
      assert.throws(() => {
        a.markGap({ source_id: 1, from_ms: T0, to_ms: T0 - 1, reason: "skipped" });
      });
      assert.deepEqual(a.gaps(1), []);
    });
  });

  it("gaps are listed per source in from_ms order", () => {
    withArchive((a) => {
      a.markGap({ source_id: 1, from_ms: T0 + 2 * H, to_ms: T0 + 3 * H, reason: "process_down" });
      a.markGap({ source_id: 1, from_ms: T0, to_ms: T0 + H, reason: "fetch_failed" });
      a.markGap({ source_id: 2, from_ms: T0, to_ms: T0 + H, reason: "skipped" });
      assert.deepEqual(a.gaps(1), [
        { source_id: 1, from_ms: T0, to_ms: T0 + H, reason: "fetch_failed" },
        { source_id: 1, from_ms: T0 + 2 * H, to_ms: T0 + 3 * H, reason: "process_down" },
      ]);
      assert.equal(a.gaps(2).length, 1);
      assert.deepEqual(a.gaps(3), []);
    });
  });

  it("afterGap: a gap since the previous successful fetch flags the next observation", () => {
    withArchive((a) => {
      okFetch(a, 1, "a", T0);
      assert.equal(a.afterGap(1, T0 + H), false, "no gap at all");

      a.markGap({ source_id: 1, from_ms: T0 + H, to_ms: T0 + 2 * H, reason: "fetch_failed" });
      assert.equal(a.afterGap(1, T0 + 3 * H), true, "gap between the last success and now");
      assert.equal(a.afterGap(1, T0 + H), false, "a gap starting at t is not before t");
      assert.equal(a.afterGap(1, T0 + H + 1), true, "a gap that started before t counts");
      assert.equal(a.afterGap(2, T0 + 3 * H), false, "another source's gap never counts");

      // A successful fetch after the gap closes it for later observations.
      okFetch(a, 1, "b", T0 + 2 * H);
      assert.equal(a.afterGap(1, T0 + 3 * H), false, "the gap ended at the previous success");
    });
  });

  it("afterGap: failed (non-200) fetches do not close a gap", () => {
    withArchive((a) => {
      okFetch(a, 1, "ok", T0);
      a.markGap({ source_id: 1, from_ms: T0 + H, to_ms: T0 + 2 * H, reason: "fetch_failed" });
      a.recordFetch({
        source_id: 1,
        response: rawResponse("err", { status: 503, fetched_at_ms: T0 + 2 * H + 1 }),
      });
      assert.equal(a.afterGap(1, T0 + 3 * H), true);
    });
  });

  it("afterGap: with no earlier success, any gap before t counts", () => {
    withArchive((a) => {
      a.markGap({ source_id: 5, from_ms: T0 - 10 * H, to_ms: T0 - 9 * H, reason: "process_down" });
      assert.equal(a.afterGap(5, T0), true);
      assert.equal(a.afterGap(5, T0 - 10 * H), false);
    });
  });

  it("afterGap: a gap that ended before the previous success does not count", () => {
    withArchive((a) => {
      a.markGap({ source_id: 1, from_ms: T0 - 3 * H, to_ms: T0 - 2 * H, reason: "skipped" });
      okFetch(a, 1, "a", T0 - H);
      assert.equal(a.afterGap(1, T0), false);
    });
  });

  it("gaps create no fetch rows and no values", () => {
    withArchive((a) => {
      a.markGap({ source_id: 1, from_ms: T0, to_ms: T0 + H, reason: "fetch_failed" });
      assert.deepEqual(a.listFetches(1), []);
    });
  });
});
