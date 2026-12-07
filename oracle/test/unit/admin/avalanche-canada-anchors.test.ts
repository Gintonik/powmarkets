// docs/oracle.md §20.30: the admin depth-anchors tool binds a saved Avalanche Canada body to its station by file name
// (avalanche-canada-<ID>.json, anchored); a body named for another station id, or whose rows carry another stationId,
// is refused. The saved body has no request URL: the window check is not applied offline (the file stamp is the capture).
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AdminIo } from "../../../src/admin/shared.ts";
import { runTool } from "../../helpers/admin.ts";
import { writeDepthSources } from "../../helpers/depth.ts";
import { installOfflineFetch } from "../../helpers/readers.ts";
import {
  AV_ID,
  FILE_DEFAULT,
  REAL_ANCHORS_DEFAULT,
  avDoc,
  avEntry,
  fixtureText,
  wrongStationBody,
} from "../../helpers/avalanche-canada.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

const files = writeDepthSources(makeTmpDir("avcan-anchors-src"), avDoc([avEntry()]));
const body = fixtureText(FILE_DEFAULT);
const STAMP = "20261205T104500Z";

describe("§20.30 depth-anchors binds a saved body to its station by file name", () => {
  const dir = makeTmpDir("avcan-binding-anchors");
  let n = 0;
  const save = (name: string, text = body): string => {
    const d = join(dir, `f${String(n++)}`);
    mkdirSync(d, { recursive: true });
    const p = join(d, name);
    writeFileSync(p, text);
    return p;
  };
  const run = async (name: string, text = body, at = "2026-12-04 08:00") => {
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
        String(AV_ID),
        "--evidence",
        save(name, text),
        "--at",
        at,
      ],
      { chain: null, isTTY: false },
    );
  };
  it("a body named for another station id is refused", async () => {
    const r = await run(`${STAMP}_avalanche-canada-21.json`);
    assert.equal(r.code, 2, r.all);
    assert.match(r.all, /refused:/, r.all);
  });
  it("a body without a station id in its name is refused", async () => {
    assert.equal((await run(`${STAMP}_avalanche-canada.json`)).code, 2);
  });
  it("a body named for id 200 (a prefix-lookalike of 20) is refused", async () => {
    assert.equal((await run(`${STAMP}_avalanche-canada-200.json`)).code, 2);
  });
  it("another station's rows (stationId 21) saved under the entry's own file name are refused", async () => {
    const r = await run(`${STAMP}_avalanche-canada-20.json`, wrongStationBody());
    assert.equal(r.code, 2, r.all);
  });
  it("the file name is anchored: a prefix before the stamp or an extra suffix is refused", async () => {
    assert.equal((await run(`${STAMP}_x_avalanche-canada-20.json`)).code, 2);
    assert.equal((await run(`${STAMP}_avalanche-canada-20.json.bak`)).code, 2);
  });
  it("control: the entry's own id is read, and the 2026-12-04 08:00 anchor is the hand-computed 570 mm", async () => {
    const r = await run(`${STAMP}_avalanche-canada-20.json`);
    assert.equal(r.code, 0, r.all);
    assert.match(r.all, new RegExp(String(REAL_ANCHORS_DEFAULT["2026-12-04"])), r.all);
  });
});
