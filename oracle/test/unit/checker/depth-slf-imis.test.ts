// docs/oracle.md §20.19 + §20.3 + §20.14.2/§20.14.3: one checker round (helpers/depth-auto.ts checkerRound: requests
// from the slot, every body archived, the round parsed by the engine, ONE pins.ingest) for the auto slf-imis entry 570
// on the SAVED WFJ2 body. Anchors at 08:00 Europe/Zurich (07:00Z): 2026-12-02 → 483, 2026-12-03 → 484, 2026-12-04 →
// 472 mm (hand-checked, see test/fixtures/depth/slf-imis/README.md), and the derived day pins (rise < 20 mm → 0; a fall
// → 0). Also: a later round of the same day on a 3-day body that no longer holds the oldest rows pins nothing new
// and never changes a pin (first value counts). Written from the spec only.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { loadSources, type SourceEntry } from "../../../src/sources.ts";
import { lockFor, writeDepthSources } from "../../helpers/depth.ts";
import { checkerRound, freshChecker } from "../../helpers/depth-auto.ts";
import { installOfflineFetch } from "../../helpers/readers.ts";
import {
  REAL_WFJ2_TEXT,
  SLF_AUTO_ID,
  joinRows,
  rawResponse,
  rowTexts,
  slfAutoEntry,
  slfDoc,
  slfUrl,
  utc,
} from "../../helpers/slf-imis.ts";
import { makeTmpDir } from "../../helpers/tmp.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

const d = slfDoc([slfAutoEntry()]);
const paths = writeDepthSources(makeTmpDir("slf-checker-src"), d, lockFor(d));
const SRC: SourceEntry = loadSources(paths.sources, paths.lock).get(SLF_AUTO_ID)!;
const SLOT = utc(2026, 12, 4, 12);

const run = (text = REAL_WFJ2_TEXT, c = freshChecker("slf-round"), slot = SLOT) => {
  const out = checkerRound(c, SRC, slot, { web: (u, at) => rawResponse(text, u, at) });
  return { c, out };
};

describe("§20.19 one checker round on the saved WFJ2 body (slot 2026-12-04 12:00Z)", () => {
  it("the round asks for exactly the endpoint and parses ok (days empty, a depth round of 144 rows)", () => {
    const { out } = run();
    assert.deepEqual(out.urls, [slfUrl("WFJ2")]);
    assert.ok(out.result.ok, JSON.stringify(out.result).slice(0, 300));
    assert.deepEqual(out.result.days, []);
    assert.equal(out.result.depth?.rows.length, 144);
  });
  it("anchors 08:00 Europe/Zurich (07:00Z): 2026-12-02 → 483, 2026-12-03 → 484, 2026-12-04 → 472 mm", () => {
    const { c } = run();
    assert.equal(c.pins.getAnchor(SLF_AUTO_ID, utc(2026, 12, 2, 7))?.mm, 483);
    assert.equal(c.pins.getAnchor(SLF_AUTO_ID, utc(2026, 12, 3, 7))?.mm, 484);
    assert.equal(c.pins.getAnchor(SLF_AUTO_ID, utc(2026, 12, 4, 7))?.mm, 472);
  });
  it("no anchor before the body (2026-12-01 07:00Z needs 05:00..09:00Z; the body starts 12:00Z)", () => {
    const { c } = run();
    assert.equal(c.pins.getAnchor(SLF_AUTO_ID, utc(2026, 12, 1, 7)), undefined);
  });
  it("derived day pins: 2026-12-03 rose 1 mm (< 20 → 0), 2026-12-04 fell (→ 0), with start/end depths", () => {
    const { c } = run();
    const d3 = c.pins.get(SLF_AUTO_ID, "2026-12-03") as unknown as
      Record<string, unknown> | undefined;
    const d4 = c.pins.get(SLF_AUTO_ID, "2026-12-04") as unknown as
      Record<string, unknown> | undefined;
    assert.ok(d3 && d4, JSON.stringify([d3, d4]));
    assert.deepEqual([d3["mm"], d3["start_mm"], d3["end_mm"]], [0, 483, 484]);
    assert.deepEqual([d4["mm"], d4["start_mm"], d4["end_mm"]], [0, 484, 472]);
  });
  it("first value counts: a later round whose body lost the first 48 rows and has the 2026-12-03 anchor window revised keeps the pins", () => {
    const c = freshChecker("slf-round-2");
    run(REAL_WFJ2_TEXT, c);
    const rows = rowTexts(REAL_WFJ2_TEXT).slice(48);
    // 2026-12-03T05:00..09:00Z are rows 82..90 of the full body → 34..42 here; all revised to 59.999 cm (599 mm)
    for (let i = 34; i <= 42; i++) rows[i] = rows[i]!.replace(/"HS":[^,]+/, '"HS":59.999');
    run(joinRows(rows), c, SLOT + 3_600_000);
    assert.equal(c.pins.getAnchor(SLF_AUTO_ID, utc(2026, 12, 2, 7))?.mm, 483);
    assert.equal(c.pins.getAnchor(SLF_AUTO_ID, utc(2026, 12, 3, 7))?.mm, 484);
    assert.equal(c.pins.getAnchor(SLF_AUTO_ID, utc(2026, 12, 4, 7))?.mm, 472);
  });
});
