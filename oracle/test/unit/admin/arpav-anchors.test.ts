// docs/oracle.md §20.25: the admin depth-anchors tool binds a saved ARPAV body to its station by file name
// (arpav-<codseqst>.json); a body named for another code is refused; the offline read has no URL and no fetch time.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AdminIo } from "../../../src/admin/shared.ts";
import { runTool } from "../../helpers/admin.ts";
import { writeDepthSources } from "../../helpers/depth.ts";
import { installOfflineFetch } from "../../helpers/readers.ts";
import {
  ARPAV_ID,
  FILE_MP,
  ORN,
  MP,
  arpavDoc,
  arpavEntry,
  fixtureText,
} from "../../helpers/arpav.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

const files = writeDepthSources(makeTmpDir("arpav-anchors-src"), arpavDoc([arpavEntry()]));
const body = fixtureText(FILE_MP);

describe("§20.25 depth-anchors binds a saved body to its station by file name", () => {
  const dir = makeTmpDir("arpav-binding-anchors");
  let n = 0;
  const save = (name: string, text: string = body): string => {
    const d = join(dir, `f${String(n++)}`);
    mkdirSync(d, { recursive: true });
    const p = join(d, name);
    writeFileSync(p, text);
    return p;
  };
  const run = async (name: string, text: string = body) => {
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
        String(ARPAV_ID),
        "--evidence",
        save(name, text),
        "--at",
        "2026-12-03 08:00",
      ],
      { chain: null, isTTY: false },
    );
  };
  it("a body named for another codseqst is refused", async () => {
    const r = await run(`20261204T192900Z_arpav-${ORN}.json`);
    assert.equal(r.code, 2, r.all);
    assert.match(r.all, /refused:/, r.all);
  });
  it("a body without a station code in its name is refused", async () => {
    const r = await run("20261204T192900Z_arpav.json");
    assert.equal(r.code, 2, r.all);
  });
  it("Ornella's real body under the Monte Piana file name is refused (arpav_codice)", async () => {
    const r = await run(
      `20261204T192900Z_arpav-${MP}.json`,
      fixtureText("meteogrammi-tabella-300001960.json"),
    );
    assert.equal(r.code, 2, r.all);
    assert.match(r.all, /arpav_codice/, r.all);
  });
  it("the file-name pattern is anchored: a prefix before the stamp or the name is refused", async () => {
    for (const n of [
      `x_20261204T192900Z_arpav-${MP}.json`,
      `20261204T192900Z_xarpav-${MP}.json`,
      `20261204T192900Z__arpav-${MP}.json`,
    ]) {
      const r = await run(n);
      assert.equal(r.code, 2, `${n}\n${r.all}`);
    }
  });
  it("the capture stamp of the file name is the fetch time: a stamp 20 min before the body's aggiornamento is refused (clock)", async () => {
    const r = await run(`20261204T190500Z_arpav-${MP}.json`);
    assert.equal(r.code, 2, r.all);
    assert.match(r.all, /clock/, r.all);
  });
  it("control: the entry's own codseqst is read (the real body, anchor 2026-12-03 08:00 Europe/Rome)", async () => {
    const r = await run(`20261204T192900Z_arpav-${MP}.json`);
    assert.equal(r.code, 0, r.all);
  });
});
