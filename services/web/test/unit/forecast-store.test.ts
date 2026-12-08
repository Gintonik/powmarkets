// A failed ensemble fetch keeps the last complete snapshot (the chart needs the range), and stays due.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createForecastStore } from "../../src/forecast-store.ts";
import { WINDOW_END, WINDOW_START, ensemble, fourModels } from "../helpers/open-meteo.ts";

const target = {
  marketId: 7n,
  point: { lat: 51, lon: -118.2, elevation_m: 1500 },
  windowStart: WINDOW_START,
  windowEnd: WINDOW_END,
  thresholdMm: 300,
  tz: "UTC",
};

function setup(ensembleOk: () => boolean) {
  let calls = 0;
  const fetch = ((url: string) => {
    calls++;
    const isEns = url.includes("ensemble-api");
    if (isEns && !ensembleOk()) return Promise.reject(new TypeError("fetch failed"));
    return Promise.resolve(new Response(JSON.stringify(isEns ? ensemble() : fourModels())));
  }) as unknown as typeof globalThis.fetch;
  let nowMs = WINDOW_START * 1000;
  const store = createForecastStore({
    db: new DatabaseSync(":memory:"),
    fetch,
    refreshS: 3600,
    now: () => nowMs,
  });
  return { store, calls: () => calls, advance: (s: number) => (nowMs += s * 1000) };
}

describe("forecast store: ensemble failure", () => {
  it("keeps the last complete snapshot when the ensemble fetch fails, and retries next pass", async () => {
    let ok = true;
    const h = setup(() => ok);
    await h.store.refreshAll([target]);
    const first = h.store.view(7n, true);
    assert.notEqual(first.ensemble, null);

    ok = false;
    h.advance(3601);
    await h.store.refreshAll([target]);
    const second = h.store.view(7n, true);
    assert.equal(second.fetched_at, first.fetched_at);
    assert.notEqual(second.ensemble, null);

    ok = true;
    h.advance(60);
    const before = h.calls();
    await h.store.refreshAll([target]);
    assert.equal(h.calls() - before, 2);
    const third = h.store.view(7n, true);
    assert.ok((third.fetched_at as number) > (first.fetched_at as number));
    assert.notEqual(third.ensemble, null);
  });

  it("with no complete snapshot yet, still stores the models without the range", async () => {
    const h = setup(() => false);
    await h.store.refreshAll([target]);
    const v = h.store.view(7n, true);
    assert.equal(v.ensemble, null);
    assert.ok(Array.isArray(v.models) && (v.models as unknown[]).length > 0);
  });
});
