// docs/oracle.md §21.5 step 2: the sandboxed validator of sync-stations (oracle/src/stations-validate.ts): one verdict
// line per staged file, the live robots.txt check (disallow = refusal, unreachable = warning), retired ids.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { validateStations } from "../../../src/stations-validate.ts";
import { ORACLE_ROOT, REGIONS_YAML } from "../../helpers/paths.ts";
import { publicLookup } from "../../helpers/readers.ts";
import {
  ROBOTS_ALLOW,
  ROBOTS_DISALLOW,
  bookmarkText,
  makeTmpDir,
  sha256,
  snotelBookmark,
  snotelFormat,
  writeFormats,
} from "../../helpers/stations.ts";

function run(
  files: Record<string, string>,
  robots: (host: string) => Response | Error,
): Promise<{ code: number; out: string[] }> {
  const dir = makeTmpDir("pow-validate");
  mkdirSync(dir, { recursive: true });
  for (const [f, t] of Object.entries(files)) writeFileSync(join(dir, f), t);
  const out: string[] = [];
  const env = {
    RECORDER_FORMATS_DIR: writeFormats([snotelFormat()]),
    RECORDER_SOURCES: join(ORACLE_ROOT, "sources.yaml"),
    RECORDER_SOURCES_LOCK: join(ORACLE_ROOT, "sources.lock.json"),
    RECORDER_REGIONS: REGIONS_YAML,
  };
  return validateStations(dir, env, {
    fetchFn: (url: string) => {
      const r = robots(new URL(url).hostname);
      return r instanceof Error ? Promise.reject(r) : Promise.resolve(r);
    },
    lookup: publicLookup,
    now: () => Date.parse("2026-12-01T10:00:00Z"),
    log: (l) => {
      out.push(l);
    },
  }).then((code) => ({ code, out }));
}
const b1 = bookmarkText(snotelBookmark());
const b2 = bookmarkText(
  snotelBookmark({
    bookmark_id: 900002,
    station_id: "1308:UT:SNTL",
    name: "Atwater",
    lat: 40.59124,
    lon: -111.63765,
  }),
);

describe("the sync-stations validator", () => {
  it("prints ok <file> <sha256> for valid files and refused <file>: <reason>: <detail> for the rest", async () => {
    const r = await run(
      { "900001.json": b1, "900002.json": b2.replace('"Atwater"', '"Atwater <b>"') },
      () => new Response(ROBOTS_ALLOW),
    );
    assert.equal(r.code, 0);
    assert.deepEqual(r.out[0], `ok 900001.json ${sha256(b1)}`);
    assert.match(r.out[1] ?? "", /^refused 900002\.json: schema: /);
  });
  it("a robots.txt disallow is a refusal", async () => {
    const r = await run({ "900001.json": b1 }, () => new Response(ROBOTS_DISALLOW));
    assert.match(r.out.join("\n"), /^refused 900001\.json: robots: /m);
    assert.ok(!r.out.some((l) => l.startsWith("ok ")));
  });
  it("an unreachable robots.txt is a warning followed by ok", async () => {
    const r = await run({ "900001.json": b1 }, () => new Error("boom"));
    assert.match(r.out[0] ?? "", /^warning 900001\.json: robots: /);
    assert.equal(r.out[1], `ok 900001.json ${sha256(b1)}`);
  });
  it("a retired id and the duplicate of an accepted station are refused; retired.json itself is no verdict", async () => {
    const r = await run(
      {
        "900001.json": b1,
        "900002.json": b1.replace("900001", "900002"),
        "retired.json": '{"v":1,"ids":[900002]}\n',
      },
      () => new Response(ROBOTS_ALLOW),
    );
    assert.equal(r.out.length, 2);
    assert.match(r.out[1] ?? "", /^refused 900002\.json: id: /);
  });
  it("a missing format directory is a setup failure (exit 2)", async () => {
    const out: string[] = [];
    const code = await validateStations(
      makeTmpDir("pow-validate-x"),
      { RECORDER_FORMATS_DIR: "/nonexistent-formats" },
      { log: (l) => void out.push(l) },
    );
    assert.equal(code, 2);
  });
});
