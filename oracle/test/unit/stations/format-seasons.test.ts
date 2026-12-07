// docs/oracle.md §21.1: every shipped format keeps recorded bodies of several seasons next to expected.json
// (oracle/test/fixtures/formats/<name>/seasons.json); a parser change must keep all of them passing.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { loadFormats, stationEntry, stationParserFor } from "../../../src/stations.ts";
import { ORACLE_ROOT } from "../../helpers/paths.ts";

const formatsDir = join(ORACLE_ROOT, "station-formats");
const fixturesDir = join(ORACLE_ROOT, "test/fixtures/formats");
const formats = loadFormats(formatsDir);
/** Seasons that cannot be recorded for a network that keeps only days (documented in the fixture folder). */
const MIN_SEASONS: Record<string, number> = { "jma-amedas": 1 };

describe("§21.1 recorded bodies of past seasons parse to their recorded results", () => {
  for (const f of readdirSync(formatsDir).filter((x) => x.endsWith(".yaml"))) {
    const name = f.slice(0, -5);
    it(`${name}: every body of seasons.json`, () => {
      const dir = join(fixturesDir, name);
      assert.ok(existsSync(join(dir, "seasons.json")), `${dir}/seasons.json is missing`);
      const bm = JSON.parse(readFileSync(join(dir, "bookmark.json"), "utf8")) as Record<
        string,
        unknown
      >;
      const fmt = [...formats.values()].find((x) => x.name === name)!;
      const e = stationEntry(fmt, bm as never);
      const list = JSON.parse(readFileSync(join(dir, "seasons.json"), "utf8")) as {
        body: string;
        content_type: string;
        fetched_at: string;
        url?: string;
        result: unknown;
      }[];
      assert.ok(list.length >= (MIN_SEASONS[name] ?? 3), `${String(list.length)} recorded bodies`);
      for (const s of list) {
        const body = new Uint8Array(readFileSync(join(dir, s.body)));
        const r = stationParserFor(e).parse(e, [
          {
            url: s.url ?? e.endpoint,
            final_url: s.url ?? e.endpoint,
            status: 200,
            headers: { "content-type": s.content_type },
            body,
            body_sha256: createHash("sha256").update(body).digest("hex"),
            fetched_at_ms: Date.parse(s.fetched_at),
          },
        ]);
        assert.deepEqual(r, s.result, s.body);
      }
    });
  }
});
