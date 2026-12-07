// The sync-stations validator (docs/oracle.md §21.5 step 2): `validateStations(dir, env, deps)` in
// oracle/src/stations-validate.ts (the entry `display-recorder-main.js --validate-stations <dir>`), which prints one
// verdict per staged file. Regressions: review M3 (an unreadable retired.json refuses the whole sync; a retired id is
// refused) and audit M1 (no raw control character in a verdict line). Written from the spec and the review findings.
//
// ASSUMED INTERFACE: validateStations(dir, env: { RECORDER_FORMATS_DIR, RECORDER_SOURCES, RECORDER_SOURCES_LOCK,
//   RECORDER_REGIONS }, deps: { fetchFn, lookup, now, log }) -> Promise<exit code>; 0 when it ran (files may be
//   refused), non-zero when it cannot run at all.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { validateStations } from "../../../src/stations-validate.ts";
import { ORACLE_ROOT, REGIONS_YAML } from "../../helpers/paths.ts";
import { installOfflineFetch, publicLookup } from "../../helpers/readers.ts";
import {
  ROBOTS_ALLOW,
  bookmarkText,
  makeTmpDir,
  sha256,
  snotelBookmark,
  snotelFormat,
  writeFormats,
} from "../../helpers/stations.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

const ATWATER = () =>
  snotelBookmark({
    bookmark_id: 900002,
    station_id: "1308:UT:SNTL",
    name: "Atwater",
    lat: 40.59124,
    lon: -111.63765,
    elevation_m: 2733,
  });

async function validate(files: Record<string, string>): Promise<{ code: number; lines: string[] }> {
  const dir = join(makeTmpDir("pow-validate"), ".staging-1");
  mkdirSync(dir);
  for (const [f, t] of Object.entries(files)) writeFileSync(join(dir, f), t);
  const lines: string[] = [];
  const code = await validateStations(
    dir,
    {
      RECORDER_FORMATS_DIR: writeFormats([snotelFormat()]),
      RECORDER_SOURCES: join(ORACLE_ROOT, "sources.yaml"),
      RECORDER_SOURCES_LOCK: join(ORACLE_ROOT, "sources.lock.json"),
      RECORDER_REGIONS: REGIONS_YAML,
    },
    {
      fetchFn: (url: string) =>
        Promise.resolve(
          new URL(url).pathname === "/robots.txt"
            ? new Response(ROBOTS_ALLOW, { status: 200 })
            : new Response("Date,Snow Depth (in)\n", {
                status: 200,
                headers: { "content-type": "text/csv" },
              }),
        ),
      lookup: publicLookup,
      now: () => Date.parse("2026-12-01T13:20:00Z"),
      log: (l: string) => {
        lines.push(l);
      },
    },
  );
  return { code, lines };
}

describe("validator verdicts", () => {
  it("prints ok <file> <sha256> for a valid bookmark", async () => {
    const t = bookmarkText(snotelBookmark());
    const { code, lines } = await validate({
      "900001.json": t,
      "retired.json": '{"v":1,"ids":[]}\n',
    });
    assert.equal(code, 0, lines.join("\n"));
    assert.ok(lines.includes(`ok 900001.json ${sha256(t)}`), lines.join("\n"));
  });

  it("review M3: a bookmark reusing a retired id is refused (id)", async () => {
    const { code, lines } = await validate({
      "900001.json": bookmarkText(snotelBookmark()),
      "900002.json": bookmarkText(ATWATER()),
      "retired.json": '{"v":1,"ids":[900002]}\n',
    });
    assert.equal(code, 0, lines.join("\n"));
    assert.ok(
      lines.some((l) => /^refused 900002\.json: id: /.test(l)),
      lines.join("\n"),
    );
    assert.ok(
      lines.some((l) => l.startsWith("ok 900001.json ")),
      lines.join("\n"),
    );
  });

  for (const [what, text] of [
    ["not JSON", '{"v":1,"ids":[900004,'],
    ["a wrong shape", '{"v":1,"ids":"900004"}\n'],
    ["a non-integer id", '{"v":1,"ids":[900004.5]}\n'],
  ] as const)
    it(`review M3: an unreadable retired.json (${what}) refuses the whole sync: non-zero exit, no ok line`, async () => {
      const { code, lines } = await validate({
        "900001.json": bookmarkText(snotelBookmark()),
        "retired.json": text,
      });
      assert.notEqual(code, 0, lines.join("\n"));
      assert.ok(!lines.some((l) => l.startsWith("ok ")), lines.join("\n"));
    });

  it("audit M1: a verdict line for a bookmark with ESC/OSC in format and anchor_tz has no raw control character", async () => {
    const { lines } = await validate({
      "900001.json": bookmarkText(snotelBookmark({ format: "snotel@1\u001b]0;pwned\u0007" })),
      "900002.json": bookmarkText(ATWATER()).replace(
        '"America/Denver"',
        '"America/Denver\\u001b[2J\\u009b31m"',
      ),
      "retired.json": '{"v":1,"ids":[]}\n',
    });
    assert.ok(
      lines.some((l) => l.startsWith("refused 900001.json: ")),
      lines.join("\n"),
    );
    assert.ok(
      lines.some((l) => l.startsWith("refused 900002.json: ")),
      lines.join("\n"),
    );
    for (const l of lines)
      for (const c of l) {
        const n = c.codePointAt(0)!;
        assert.ok(
          !(n < 0x20 || n === 0x7f || (n >= 0x80 && n <= 0x9f)),
          `raw U+${n.toString(16)} in ${JSON.stringify(l)}`,
        );
      }
  });
});
