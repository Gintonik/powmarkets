// docs/oracle.md §20.21 (audit M2): the admin depth-anchors tool binds a saved South Tyrol body to its station by
// file name (suedtirol-<SCODE>.json); a body named for another code is refused.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AdminIo } from "../../../src/admin/shared.ts";
import { runTool } from "../../helpers/admin.ts";
import { writeDepthSources } from "../../helpers/depth.ts";
import { installOfflineFetch } from "../../helpers/readers.ts";
import {
  FILE_61690SF,
  SUED_ID,
  fixtureText,
  suedtirolAutoEntry,
  suedtirolDoc,
  suedtirolEntry,
} from "../../helpers/suedtirol.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

const files = writeDepthSources(
  makeTmpDir("sued-anchors-src"),
  suedtirolDoc([suedtirolEntry(), suedtirolAutoEntry()]),
);
const body = fixtureText(FILE_61690SF);

describe("§20.21 depth-anchors binds a saved body to its station by file name", () => {
  const dir = makeTmpDir("sued-binding-anchors");
  let n = 0;
  const save = (name: string): string => {
    const d = join(dir, `f${String(n++)}`);
    mkdirSync(d, { recursive: true });
    const p = join(d, name);
    writeFileSync(p, body);
    return p;
  };
  const run = async (name: string) => {
    const tool = (
      (await import("../../../src/admin/depth-anchors.ts")) as unknown as {
        runDepthAnchors: (io: AdminIo) => Promise<number>;
      }
    ).runDepthAnchors;
    return runTool(
      tool,
      [
        "--sources",
        files.sources,
        "--source",
        String(SUED_ID),
        "--evidence",
        save(name),
        "--at",
        "2026-12-03 08:00",
      ],
      { chain: null, isTTY: false },
    );
  };
  it("a body named for another station code is refused", async () => {
    const r = await run("20261204T114000Z_suedtirol-74200MS.json");
    assert.equal(r.code, 2, r.all);
    assert.match(r.all, /refused:/, r.all);
  });
  it("a body without a station code in its name is refused", async () => {
    const r = await run("20261204T114000Z_suedtirol.json");
    assert.equal(r.code, 2, r.all);
  });
  it("control: the entry's own code is read", async () => {
    const r = await run("20261204T114000Z_suedtirol-61690SF.json");
    assert.equal(r.code, 0, r.all);
  });
});
