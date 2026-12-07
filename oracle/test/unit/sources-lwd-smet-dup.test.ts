// docs/oracle.md §20.23: the loader refuses two non-retired entries on the same station of a consent network (a station
// is never fetched twice over: the recorder and the checkers each fetch once per entry). Written from the spec only.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { loadSources } from "../../src/sources.ts";
import { lockFor, writeDepthSources, type Obj } from "../helpers/depth.ts";
import { lwdAutoEntry, lwdDoc, lwdEntry } from "../helpers/lwd-smet.ts";
import { installOfflineFetch } from "../helpers/readers.ts";
import { makeTmpDir } from "../helpers/tmp.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});
const dir = makeTmpDir("lwd-dup");
const load = (entries: Obj[]) => {
  const doc = lwdDoc(entries);
  const f = writeDepthSources(dir, doc, lockFor(doc));
  return loadSources(f.sources, f.lock);
};

describe("§20.23 loader: one non-retired entry per lwd-smet station and service, whatever the settlement kind", () => {
  it("a manual entry and its auto twin on ZWOE1 are refused (the recorder fetches both: the consent allows one source)", () => {
    assert.throws(
      () => load([lwdEntry("sbg"), lwdAutoEntry("sbg")]),
      /source 583: station lwd-smet:ZWOE1 \(sbg\) is already used by source 83: .*whatever the settlement kind/,
    );
    assert.throws(
      () => load([lwdAutoEntry("sbg"), lwdEntry("sbg")]),
      /station lwd-smet:ZWOE1 \(sbg\) is already used by source 583/,
    );
  });
  it("two manual entries on ZWOE1 are refused, naming the first", () => {
    const b = lwdEntry("sbg", { id: 90 });
    b["key"] = "lwd-smet-example-zwoe1-90";
    assert.throws(
      () => load([lwdEntry("sbg"), b]),
      /source 90: station lwd-smet:ZWOE1 \(sbg\) is already used by source 83/,
    );
  });
  it("two auto entries on ZWOE1 are refused; a recording one counts as live", () => {
    const b = lwdAutoEntry("sbg", { id: 590 });
    b["key"] = "lwd-smet-example-zwoe1-590";
    assert.throws(
      () => load([lwdAutoEntry("sbg"), b]),
      /station lwd-smet:ZWOE1 \(sbg\) is already used by source/,
    );
    b["status"] = "recording";
    assert.throws(
      () => load([lwdAutoEntry("sbg"), b]),
      /station lwd-smet:ZWOE1 \(sbg\) is already used by source/,
    );
  });
  it("a retired entry on the station does not count (either order); other stations and services are independent", () => {
    const old = lwdEntry("sbg");
    old["status"] = "retired";
    assert.equal(load([old, lwdAutoEntry("sbg")]).size > 0, true);
    assert.equal(load([lwdAutoEntry("sbg"), old]).size > 0, true);
    load([lwdAutoEntry("sbg"), lwdAutoEntry("ooe"), lwdAutoEntry("tirol"), lwdAutoEntry("vor")]);
  });
  it("the same station id under two services is two stations (the key includes the service)", () => {
    const a = lwdAutoEntry("tirol");
    const b = lwdAutoEntry("vor", { id: 591 });
    b["key"] = "lwd-smet-example-dup-591";
    (b["station"] as Obj)["station_id"] = "SAUL2";
    b["endpoint"] = "https://lawinen.at/smet/vor/woche/SAUL2.smet.gz";
    assert.ok(load([a, b]).get(591));
  });
});
