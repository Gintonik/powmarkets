// docs/oracle.md §20.30: an anchor qualifies only if the newest row up to anchor + 120 min carries a snowHeight key. A row
// published without the key (the sensor value not yet there) as the last row of the anchor's window does not qualify the
// snapshot for that anchor; a null value (key present), a keyless row inside the window that is not the newest, or a keyless
// row after the window do not change anything. Written from the spec only.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { avalancheCanadaDepth } from "../../../src/depth-readers.ts";
import { buildSnapshots, captureStampOf, resolveAnchor } from "../../../src/depth-snapshots.ts";
import {
  DEFAULT_FETCHED_AT,
  FILE_2025,
  FILE_DEFAULT,
  W2025_FETCHED_AT,
  fixtureText,
  parsedRows,
  utc,
} from "../../helpers/avalanche-canada.ts";
import { installOfflineFetch } from "../../helpers/readers.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

const ANCHOR = utc(2026, 12, 4, 15); // 08:00 MST (UTC-7)
const iso = (ms: number): string => `${new Date(ms).toISOString().slice(0, 13)}:00:00Z`;

/** The default body with the snowHeight key removed (or set) on the rows at the given instants. */
function edited(
  edit: (r: Record<string, unknown>) => void,
  at: number[],
  file = FILE_DEFAULT,
): string {
  const rows = parsedRows(file);
  for (const r of rows) if (at.map(iso).includes(r["measurementDateTime"] as string)) edit(r);
  return JSON.stringify(rows);
}
const dropKey = (r: Record<string, unknown>): void => {
  Reflect.deleteProperty(r, "snowHeight");
};
const setNull = (r: Record<string, unknown>): void => {
  r["snowHeight"] = null;
};

function resolve(text: string, anchor = ANCHOR, captured = DEFAULT_FETCHED_AT) {
  const parse = avalancheCanadaDepth(text, { stationId: "20", url: null });
  const set = buildSnapshots([
    { name: "avalanche-canada-20.json", stamp: captureStampOf(captured), captured, parse },
  ]);
  return { parse, res: resolveAnchor(set.snapshots, anchor, 4000) };
}

describe("§20.30 keyless rows: the reader reports them", () => {
  it("the real default body has none (no keyless field); a row without the key is listed, ascending", () => {
    assert.equal(
      avalancheCanadaDepth(fixtureText(FILE_DEFAULT), { stationId: "20", url: null }).keyless,
      undefined,
    );
    const p = avalancheCanadaDepth(edited(dropKey, [utc(2026, 12, 4, 18), utc(2026, 12, 3, 5)]), {
      stationId: "20",
      url: null,
    });
    assert.deepEqual(p.keyless, [utc(2026, 12, 3, 5), utc(2026, 12, 4, 18)]);
    assert.ok(p.stamps.includes(utc(2026, 12, 4, 18)));
    assert.ok(!p.readings.some((r) => r.at_ms === utc(2026, 12, 4, 18)));
  });
  it("a null snowHeight (key present) is not keyless", () => {
    const p = avalancheCanadaDepth(edited(setNull, [utc(2026, 12, 4, 18)]), {
      stationId: "20",
      url: null,
    });
    assert.equal(p.keyless, undefined);
  });
});

describe("§20.30 the anchor window's newest row must carry the snowHeight key", () => {
  it("control: the real body qualifies for the 12-04 anchor and gives 570 mm", () => {
    const { res } = resolve(fixtureText(FILE_DEFAULT));
    assert.equal(res.qualifying, 1);
    assert.equal(res.pinned?.r.mm, 570);
  });
  it("the row at anchor + 120 min (17:00Z) without the key: the snapshot does not qualify (no value)", () => {
    const { res } = resolve(edited(dropKey, [utc(2026, 12, 4, 17)]));
    assert.equal(res.qualifying, 0);
    assert.equal(res.pinned, null);
  });
  it("with no row at 17:00Z, the newest row up to the window end (16:00Z) without the key does not qualify either", () => {
    const rows = parsedRows(FILE_DEFAULT).filter(
      (r) => r["measurementDateTime"] !== iso(utc(2026, 12, 4, 17)),
    );
    for (const r of rows) if (r["measurementDateTime"] === iso(utc(2026, 12, 4, 16))) dropKey(r);
    assert.equal(resolve(JSON.stringify(rows)).res.qualifying, 0);
  });
  it("a keyless row that is not the newest up to the window end (16:00Z), or after it (18:00Z), changes nothing", () => {
    for (const at of [utc(2026, 12, 4, 16), utc(2026, 12, 4, 18), utc(2026, 12, 4, 19)]) {
      const { res } = resolve(edited(dropKey, [at]));
      assert.equal(res.qualifying, 1, iso(at));
      assert.ok(res.pinned !== null || res.lastNone !== null, iso(at));
    }
  });
  it("a null snowHeight at 17:00Z (key present) still qualifies", () => {
    assert.equal(resolve(edited(setNull, [utc(2026, 12, 4, 17)])).res.qualifying, 1);
  });
  it("another anchor of the same body is not affected (12-03 keeps its 590 mm)", () => {
    const { res } = resolve(edited(dropKey, [utc(2026, 12, 4, 17)]), utc(2026, 12, 3, 15));
    assert.equal(res.pinned?.r.mm, 590);
  });
  it("2025 window: the 02-11 anchor, whose last rows (17, 18, 19Z) carry no key, does not qualify (never a value)", () => {
    const { res } = resolve(fixtureText(FILE_2025), utc(2025, 2, 11, 15), W2025_FETCHED_AT);
    assert.equal(res.qualifying, 0);
    assert.equal(res.pinned, null);
  });
  it("a later complete snapshot still pins the anchor after an incomplete one", () => {
    const early = avalancheCanadaDepth(edited(dropKey, [utc(2026, 12, 4, 17)]), {
      stationId: "20",
      url: null,
    });
    const late = avalancheCanadaDepth(fixtureText(FILE_DEFAULT), { stationId: "20", url: null });
    const t1 = DEFAULT_FETCHED_AT;
    const t2 = DEFAULT_FETCHED_AT + 3_600_000;
    const set = buildSnapshots([
      { name: "a.json", stamp: captureStampOf(t1), captured: t1, parse: early },
      { name: "b.json", stamp: captureStampOf(t2), captured: t2, parse: late },
    ]);
    const res = resolveAnchor(set.snapshots, ANCHOR, 4000);
    assert.equal(res.qualifying, 1);
    assert.ok(res.pinned);
    assert.equal(res.pinned.r.mm, 570);
    assert.equal(res.pinned.sn.stamp, captureStampOf(t2));
  });
});
