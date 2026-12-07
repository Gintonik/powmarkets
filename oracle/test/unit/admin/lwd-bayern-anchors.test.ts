// docs/oracle.md §20.24: the admin depth-anchors tool binds a saved Lawinenwarndienst Bayern body to its station by
// file name (lwd-bayern-<ID>.json); a body named for another station id is refused. A saved body has no request URL
// and no capture time in the reader: the URL check and the clock guard are not applied offline (the file stamp is
// the capture). The body's own rows (ID) still bind it to the station.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AdminIo } from "../../../src/admin/shared.ts";
import { runTool } from "../../helpers/admin.ts";
import { writeDepthSources } from "../../helpers/depth.ts";
import { installOfflineFetch } from "../../helpers/readers.ts";
import { LWD_ID, fixtureText, lwdDoc, lwdEntry } from "../../helpers/lwd-bayern.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

const files = writeDepthSources(makeTmpDir("lwd-anchors-src"), lwdDoc([lwdEntry()]));
const body = fixtureText("weatherWeb-2.json");

describe("§20.24 depth-anchors binds a saved body to its station by file name", () => {
  const dir = makeTmpDir("lwd-binding-anchors");
  let n = 0;
  const save = (name: string, text = body): string => {
    const d = join(dir, `f${String(n++)}`);
    mkdirSync(d, { recursive: true });
    const p = join(d, name);
    writeFileSync(p, text);
    return p;
  };
  const run = async (name: string, text = body, at = "2026-12-03 08:00") => {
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
        String(LWD_ID),
        "--evidence",
        save(name, text),
        "--at",
        at,
      ],
      { chain: null, isTTY: false },
    );
  };
  it("a body named for another station id is refused", async () => {
    const r = await run("20261204T192914Z_lwd-bayern-8.json");
    assert.equal(r.code, 2, r.all);
    assert.match(r.all, /refused:/, r.all);
  });
  it("a body without a station id in its name is refused", async () => {
    const r = await run("20261204T192914Z_lwd-bayern.json");
    assert.equal(r.code, 2, r.all);
  });
  it("a body named for id 12 (a prefix-lookalike of 2) is refused", async () => {
    const r = await run("20261204T192914Z_lwd-bayern-12.json");
    assert.equal(r.code, 2, r.all);
  });
  it("a body of station 8 saved under the entry's own file name is refused (its rows carry ID 8)", async () => {
    const r = await run("20261204T192914Z_lwd-bayern-2.json", fixtureText("weatherWeb-8.json"));
    assert.equal(r.code, 2, r.all);
  });
  it("the clock guard uses the file stamp as the capture: newest TS (19:10Z) at stamp + 5 min is accepted, + 6 min refused", async () => {
    const ok = await run("20261204T190500Z_lwd-bayern-2.json");
    assert.equal(ok.code, 0, ok.all);
    const late = await run("20261204T190400Z_lwd-bayern-2.json");
    assert.equal(late.code, 2, late.all);
    assert.match(late.all, /refused:/, late.all);
  });
  it("the lower bound: a stamp more than 50 min after the newest row is refused (20:00Z ok, 20:01Z refused)", async () => {
    assert.equal((await run("20261204T200000Z_lwd-bayern-2.json")).code, 0);
    assert.equal((await run("20261204T200100Z_lwd-bayern-2.json")).code, 2);
  });
  it("the file name is anchored: a prefix before the stamp or an extra suffix is refused", async () => {
    assert.equal((await run("20261204T192914Z_x_lwd-bayern-2.json")).code, 2);
    assert.equal((await run("20261204T192914Z_lwd-bayern-2.json.bak")).code, 2);
  });
  it("control: the entry's own id is read, and the 2026-12-03 08:00 anchor is the hand-computed 413 mm", async () => {
    const r = await run("20261204T192914Z_lwd-bayern-2.json");
    assert.equal(r.code, 0, r.all);
    assert.match(r.all, /413/, r.all);
  });
});
