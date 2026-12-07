// docs/oracle.md §20.15 devnet hybrid settlement, the loader part: source key `hand_fallback: true` (frozen, in the
// lock) is allowed only with `settlement: auto` on a DEPTH_GAIN entry (nrcs-snotel, jma-amedas or eccc-swob). The loader
// does not know the cluster (create-market and settle-manual refuse it on mainnet-beta). Written from the spec.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { loadSources, lockHash } from "../../src/sources.ts";
import {
  lockFor,
  swobDoc,
  writeDepthSources,
  type Doc,
  type Lock,
  type Obj,
} from "../helpers/depth.ts";
import { autoDoc, hybridDoc } from "../helpers/auto-sources.ts";
import { makeTmpDir } from "../helpers/tmp.ts";

const dir = makeTmpDir("sources-hybrid");
const get = (d: Doc, id: number): Obj => d.sources.find((x) => x["id"] === id)!;
const load = (d: Doc, lock: Lock = lockFor(d)) => {
  const f = writeDepthSources(dir, d, lock);
  return loadSources(f.sources, f.lock);
};
function refused(
  d: Doc,
  id: number,
  frag: RegExp | null = /hand_fallback/,
  lock: Lock = lockFor(d),
): void {
  const f = writeDepthSources(dir, d, lock);
  assert.throws(
    () => loadSources(f.sources, f.lock),
    (e: unknown) => {
      assert.ok(e instanceof Error && e.message.startsWith("config: "), String(e));
      assert.ok(new RegExp(`source ${id}\\b`).test(e.message), e.message);
      if (frag !== null) assert.match(e.message, frag);
      return true;
    },
  );
}
const IDS = [40, 42, 46]; // SNOTEL-like, JMA-like, SWOB CWIS (helpers/depth.ts)
const base = (): Doc => swobDoc();

describe("§20.15 hand_fallback: true loads on auto DEPTH_GAIN entries of the three depth networks", () => {
  it("40 (nrcs-snotel), 42 (jma-amedas), 46 (eccc-swob) as hybrids", () => {
    const m = load(hybridDoc(base(), IDS));
    for (const id of IDS) {
      const e = m.get(id)!;
      assert.equal(e.settlement, "auto");
      assert.equal(e.hand_fallback, true, `source ${id}`);
    }
  });
  it("a pure auto entry has no hand_fallback", () => {
    const m = load(autoDoc(base(), IDS));
    for (const id of IDS) assert.equal(m.get(id)!.hand_fallback ?? undefined, undefined);
  });
});

describe("§20.15 hand_fallback refusals", () => {
  it("on a manual DEPTH_GAIN entry", () => {
    const d = base();
    get(d, 40)["hand_fallback"] = true;
    refused(d, 40);
  });
  it("on an auto HN_SUM entry (fixture 1)", () => {
    const d = base();
    get(d, 1)["hand_fallback"] = true;
    refused(d, 1);
  });
  it("on a manual HN_SUM entry (fixture 7)", () => {
    const d = base();
    get(d, 7)["hand_fallback"] = true;
    refused(d, 7);
  });
  for (const v of ["true", 1, "yes", null, {}] as const)
    it(`hand_fallback ${JSON.stringify(v)} (not the boolean true)`, () => {
      const d = hybridDoc(base(), [40]);
      get(d, 40)["hand_fallback"] = v;
      refused(d, 40);
    });
});

describe("§20.15 hand_fallback is frozen (in the lock)", () => {
  it("lockHash changes when hand_fallback is added", () => {
    const a = get(autoDoc(base(), [40]), 40);
    const b = get(hybridDoc(base(), [40]), 40);
    assert.notEqual(lockHash(b), lockHash(a));
  });
  it("adding hand_fallback under the pure-auto lock is refused", () => {
    const pure = autoDoc(base(), [40]);
    refused(hybridDoc(base(), [40]), 40, null, lockFor(pure));
  });
  it("removing hand_fallback under the hybrid lock is refused", () => {
    const hyb = hybridDoc(base(), [40]);
    refused(autoDoc(base(), [40]), 40, null, lockFor(hyb));
  });
});
