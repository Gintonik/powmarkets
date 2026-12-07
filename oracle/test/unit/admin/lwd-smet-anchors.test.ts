// docs/oracle.md §20.23: the admin depth-anchors tool reads a saved lwd-smet body (the gzip file as served) and binds
// it to its station by file name (lwd-smet-<ID>.smet.gz); another station's name is refused; the real SAUL2 anchor of
// 2026-12-03 08:00 Europe/Vienna is 682 mm (independent script). Written from the spec only.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AdminIo } from "../../../src/admin/shared.ts";
import { runTool } from "../../helpers/admin.ts";
import { writeDepthSources } from "../../helpers/depth.ts";
import { installOfflineFetch } from "../../helpers/readers.ts";
import { TIROL_ID, gzFixture, lwdDoc, lwdEntry } from "../../helpers/lwd-smet.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});
const files = writeDepthSources(makeTmpDir("lwd-anchors-src"), lwdDoc([lwdEntry()]));
const dir = makeTmpDir("lwd-anchors");
let n = 0;
const save = (name: string, bytes: Uint8Array): string => {
  const d = join(dir, `f${String(n++)}`);
  mkdirSync(d, { recursive: true });
  const p = join(d, name);
  writeFileSync(p, bytes);
  return p;
};
const run = async (name: string, bytes: Uint8Array) => {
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
      String(TIROL_ID),
      "--evidence",
      save(name, bytes),
      "--at",
      "2026-12-03 08:00",
    ],
    { chain: null, isTTY: false },
  );
};

describe("§20.23 depth-anchors on a saved lwd-smet body", () => {
  it("the entry's own station file name is read: anchor 682 mm", async () => {
    const r = await run("20261204T193000Z_lwd-smet-SAUL2.smet.gz", gzFixture("SAUL2"));
    assert.equal(r.code, 0, r.all);
    assert.match(r.all, /682/, r.all);
  });
  it("another station's name, a missing station in the name and a plain (not gzip) body are refused", async () => {
    assert.equal(
      (await run("20261204T193000Z_lwd-smet-SGIG2.smet.gz", gzFixture("SAUL2"))).code,
      2,
    );
    assert.equal((await run("20261204T193000Z_lwd-smet.smet.gz", gzFixture("SAUL2"))).code, 2);
    assert.equal(
      (await run("20261204T193000Z_lwd-smet-SAUL2.smet.gz", Buffer.from("SMET 1.2 ASCII\n"))).code,
      2,
    );
  });
  it("the name after the stamp must be exactly the station file (no extra prefix, one dispatch)", async () => {
    assert.equal(
      (await run("20261204T193000Z_x_lwd-smet-SAUL2.smet.gz", gzFixture("SAUL2"))).code,
      2,
    );
  });
  it("a file of another station under this station's name is refused (header station_id)", async () => {
    assert.equal(
      (await run("20261204T193000Z_lwd-smet-SAUL2.smet.gz", gzFixture("SGIG2"))).code,
      2,
    );
  });
});
