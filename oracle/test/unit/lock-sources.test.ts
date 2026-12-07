// docs/oracle.md §3.9 "Lock generation" (D38) and §14.1: oracle/scripts/lock-sources.ts writes
// sources.lock.json from sources.yaml for every enabled and retired entry. It adds new entries,
// keeps unchanged ones, and if a locked entry's frozen fields changed or a locked entry vanished it
// writes nothing, names the entry and exits 2. Output is deterministic. `--dry-run` writes nothing.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { buildLock } from "../../scripts/lock-sources.ts";
import { loadSources, lockHash } from "../../src/sources.ts";
import { FIXTURES, ORACLE_ROOT } from "../helpers/paths.ts";
import { makeTmpDir } from "../helpers/tmp.ts";

type Obj = Record<string, unknown>;
type Doc = { version: unknown; sources: Obj[] } & Obj;
type LockJson = {
  version: 1;
  entries: Record<string, { sha256: string; parser_hash: string | null }>;
};

const FIXTURE_TEXT = readFileSync(join(FIXTURES, "sources", "sources.yaml"), "utf8");
const SCRIPT = join(ORACLE_ROOT, "scripts", "lock-sources.ts");
const dir = makeTmpDir("lock-sources");
let n = 0;

const base = (): Doc => parseYaml(FIXTURE_TEXT) as Doc;
const text = (d: Doc) => stringifyYaml(d);
function entry(doc: Doc, id: number): Obj {
  const e = doc.sources.find((x) => x["id"] === id);
  assert.ok(e, `no entry ${id}`);
  return e;
}
function canon(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canon).join(",")}]`;
  if (v !== null && typeof v === "object") {
    const o = v as Obj;
    return `{${Object.keys(o)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canon(o[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v);
}
const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");

type Ok = { lockText: string };
function built(yamlText: string, existing: string | null): Ok {
  const r = buildLock(yamlText, existing);
  assert.ok("lockText" in r, `expected a lock, got ${JSON.stringify(r)}`);
  return r;
}
function refused(yamlText: string, existing: string | null, ...frags: string[]): void {
  const r = buildLock(yamlText, existing);
  assert.ok("refusal" in r, `expected a refusal, got ${JSON.stringify(r).slice(0, 300)}`);
  assert.equal(r.exitCode, 2);
  assert.ok(!("lockText" in r), "a refusal carries no lock text");
  for (const f of frags)
    assert.ok(new RegExp(`${f}\\b`).test(r.refusal), `refusal should name ${f}: ${r.refusal}`);
}
const parsed = (lockText: string) => JSON.parse(lockText) as LockJson;

describe("buildLock (lock-sources.ts)", () => {
  it("from no lock: one entry per enabled or retired source, none for recording ones", () => {
    const d = base();
    entry(d, 8)["status"] = "enabled";
    const { lockText } = built(text(d), null);
    const l = parsed(lockText);
    assert.equal(l.version, 1);
    assert.deepEqual(Object.keys(l).sort(), ["entries", "version"]);
    assert.deepEqual(Object.keys(l.entries), ["1", "7", "8"]);
  });

  it("each entry is exactly {sha256: lockHash, parser_hash: canonical-JSON sha256}", () => {
    const d = base();
    const l = parsed(built(text(d), null).lockText);
    for (const id of [1, 7, 8]) {
      const e = entry(d, id);
      assert.deepEqual(l.entries[String(id)], {
        sha256: lockHash(e),
        parser_hash: sha(canon(e["parser"])),
      });
    }
  });

  it("a manual entry gets parser_hash null", () => {
    const d = base();
    const e = entry(d, 1);
    e["settlement"] = "manual";
    Reflect.deleteProperty(e, "parser");
    const r = e["report"] as Obj;
    Reflect.deleteProperty(r, "field");
    Reflect.deleteProperty(r, "stamp");
    assert.equal(parsed(built(text(d), null).lockText).entries["1"]!.parser_hash, null);
  });

  it("retired entries are locked too", () => {
    const d = base();
    entry(d, 1)["status"] = "retired";
    assert.ok("1" in parsed(built(text(d), null).lockText).entries);
  });

  it("the lock it writes is accepted by loadSources", () => {
    const yamlPath = join(dir, `ok${n}.yaml`);
    const lockPath = join(dir, `ok${n++}.lock.json`);
    writeFileSync(yamlPath, FIXTURE_TEXT);
    writeFileSync(lockPath, built(FIXTURE_TEXT, null).lockText);
    assert.equal(loadSources(yamlPath, lockPath).size, 4);
  });

  it("is deterministic: same text twice, ids ascending, independent of YAML order, one final LF", () => {
    const a = built(FIXTURE_TEXT, null).lockText;
    assert.equal(built(FIXTURE_TEXT, null).lockText, a);
    const d = base();
    d.sources.reverse();
    assert.equal(built(text(d), null).lockText, a);
    assert.ok(a.endsWith("\n") && !a.endsWith("\n\n"));
    assert.ok(!a.includes("\r"));
    const ids = Object.keys(parsed(a).entries).map(Number);
    assert.deepEqual(
      ids,
      [...ids].sort((x, y) => x - y),
    );
  });

  it("orders ids numerically, not as strings (12 after 8, 100 last)", () => {
    const d = base();
    entry(d, 12)["status"] = "enabled";
    const extra = structuredClone(entry(d, 12));
    extra["id"] = 100;
    extra["key"] = "snowbird-report-100";
    d.sources.unshift(extra);
    assert.deepEqual(Object.keys(parsed(built(text(d), null).lockText).entries), [
      "1",
      "7",
      "8",
      "12",
      "100",
    ]);
  });

  it("an unchanged lock is reproduced byte for byte", () => {
    const first = built(FIXTURE_TEXT, null).lockText;
    assert.equal(built(FIXTURE_TEXT, first).lockText, first);
  });

  it("a newly enabled entry is added and existing entries are kept", () => {
    const first = built(FIXTURE_TEXT, null).lockText;
    const d = base();
    entry(d, 12)["status"] = "enabled";
    const next = parsed(built(text(d), first).lockText);
    assert.deepEqual(Object.keys(next.entries), ["1", "7", "8", "12"]);
    for (const id of ["1", "7", "8"]) assert.deepEqual(next.entries[id], parsed(first).entries[id]);
  });

  it("a change to a field that may change (notes, fetch_at, status → retired) is fine", () => {
    const first = built(FIXTURE_TEXT, null).lockText;
    const d = base();
    entry(d, 1)["notes"] = "edited";
    entry(d, 7)["fetch_at"] = ["09:00Z"];
    assert.equal(built(text(d), first).lockText, first);
  });

  for (const [label, fn] of [
    ["name", (d: Doc) => (entry(d, 1)["name"] = "Cervinia snow report")],
    ["endpoint", (d: Doc) => (entry(d, 1)["endpoint"] = "https://example.org/api/v2/snow.json")],
    ["parser", (d: Doc) => (((entry(d, 1)["parser"] as Obj)["extract"] as Obj)["value"] = "$.x")],
  ] as const) {
    it(`a changed frozen field (${label}) of a locked entry is refused, naming it`, () => {
      const first = built(FIXTURE_TEXT, null).lockText;
      const d = base();
      fn(d);
      refused(text(d), first, "source 1");
    });
  }

  it("settlement auto → manual on a locked entry is refused, naming it", () => {
    const first = built(FIXTURE_TEXT, null).lockText;
    const d = base();
    const e = entry(d, 1);
    e["settlement"] = "manual";
    Reflect.deleteProperty(e, "parser");
    const r = e["report"] as Obj;
    Reflect.deleteProperty(r, "field");
    Reflect.deleteProperty(r, "stamp");
    refused(text(d), first, "source 1");
  });

  it("a locked entry that vanished is refused, naming it", () => {
    const first = built(FIXTURE_TEXT, null).lockText;
    const d = base();
    d.sources = d.sources.filter((e) => e["id"] !== 1);
    refused(text(d), first, "1");
  });

  it("a refusal for one entry blocks every addition", () => {
    const first = built(FIXTURE_TEXT, null).lockText;
    const d = base();
    entry(d, 12)["status"] = "enabled";
    entry(d, 1)["name"] = "changed";
    refused(text(d), first, "source 1");
  });

  it("an invalid sources.yaml is refused (the loader rules apply)", () => {
    const d = base();
    entry(d, 12)["url"] = "https://www.snow-forecast.com/resorts/Snowbird";
    refused(text(d), null);
  });

  it("a malformed existing lock is refused", () => {
    refused(FIXTURE_TEXT, "{not json");
  });
});

describe("lock-sources.ts as a script", () => {
  function run(args: string[]) {
    return spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8", timeout: 60_000 });
  }
  function setup(yamlText: string, lockText: string | null) {
    const yamlPath = join(dir, `cli${n}.yaml`);
    const lockPath = join(dir, `cli${n++}.lock.json`);
    writeFileSync(yamlPath, yamlText);
    if (lockText !== null) writeFileSync(lockPath, lockText);
    return { yamlPath, lockPath };
  }

  it("writes the lock and exits 0", () => {
    const { yamlPath, lockPath } = setup(FIXTURE_TEXT, null);
    const r = run([yamlPath, lockPath]);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(readFileSync(lockPath, "utf8"), built(FIXTURE_TEXT, null).lockText);
  });

  it("exits 2 and leaves the lock untouched when a locked entry changed, naming it", () => {
    const first = built(FIXTURE_TEXT, null).lockText;
    const d = base();
    entry(d, 7)["name"] = "changed station name";
    const { yamlPath, lockPath } = setup(text(d), first);
    const r = run([yamlPath, lockPath]);
    assert.equal(r.status, 2);
    assert.match(r.stderr + r.stdout, /source 7\b/);
    assert.equal(readFileSync(lockPath, "utf8"), first);
  });

  it("exits 2 and creates no file when the YAML is invalid", () => {
    const d = base();
    entry(d, 12)["url"] = "https://snowly.eu/x";
    const { yamlPath, lockPath } = setup(text(d), null);
    const r = run([yamlPath, lockPath]);
    assert.equal(r.status, 2);
    assert.equal(existsSync(lockPath), false);
  });

  it("--dry-run writes nothing and exits 0", () => {
    const { yamlPath, lockPath } = setup(FIXTURE_TEXT, null);
    const r = run(["--dry-run", yamlPath, lockPath]);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(existsSync(lockPath), false);
    assert.ok(r.stdout.length > 0, "the dry run prints the diff");
  });

  it("a lock path that is a directory: exit 2, a cannot-read message, nothing written", () => {
    const { yamlPath } = setup(FIXTURE_TEXT, null);
    const lockDir = join(dir, `lockdir${n++}`);
    mkdirSync(lockDir);
    const r = run([yamlPath, lockDir]);
    assert.equal(r.status, 2, `${r.stdout}${r.stderr}`);
    assert.match(r.stderr + r.stdout, /cannot read/i);
    assert.deepEqual(readdirSync(lockDir), []);
  });

  it("an unreadable lock file: exit 2, a cannot-read message, the file untouched", (t) => {
    if (process.getuid?.() === 0) {
      t.skip("root can read mode-000 files");
      return;
    }
    const first = built(FIXTURE_TEXT, null).lockText;
    const { yamlPath, lockPath } = setup(FIXTURE_TEXT, first);
    chmodSync(lockPath, 0o000);
    try {
      const r = run([yamlPath, lockPath]);
      assert.equal(r.status, 2, `${r.stdout}${r.stderr}`);
      assert.match(r.stderr + r.stdout, /cannot read/i);
    } finally {
      chmodSync(lockPath, 0o600);
    }
    assert.equal(readFileSync(lockPath, "utf8"), first);
  });
});
