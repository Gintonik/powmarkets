// src/lib/snow.ts — rendering of the API's `snow_so_far` (docs/webapp.md §3.7, W17; design decision 1 and the
// 2026-11-30 snow-line rule): never blank; reported → "Reported so far: {cm} cm · {source name}" filled to
// total_mm_agreed, the latest line shows the source's own value_text and stamp_as_printed; PowScout is a separate
// "PowScout says: …" line; settled phases show the chain result, not feed numbers; "Base" is never shown in v1.
//
// The §3.7 SnowSoFar shape does not yet carry value_text / stamp_as_printed / a "not locked yet" flag; the
// fixtures below add them to `latest` (see the ambiguity list in the hand-off). Text checks use substrings where
// the doc leaves the exact date/time format open.
import { describe, it, before } from "node:test";
import assert from "node:assert/strict";

type Snow = typeof import("../../src/lib/snow.ts");
let sn: Snow;
before(async () => {
  sn = await import("../../src/lib/snow.ts");
});

const NOW = 1_764_860_000;
const ctx = {
  shortName: "Alta" as string | null,
  sourceName: "Alta snow study plot",
  tz: "America/Denver",
  hint: "us" as "us" | "metric" | null,
  nowS: NOW,
  reportValueMm: null as number | null,
};
const latest = {
  value_mm: 250,
  day: "2026-12-03",
  page_updated_at: NOW - 3_600,
  fetched_at: NOW - 600,
  value_text: '10"',
  stamp_as_printed: "6:31 AM 12/3",
};
function snow(o: Record<string, unknown> = {}) {
  return {
    status: "reported",
    window_total_mm: 380,
    days_reported: 2,
    days_in_window: 3,
    latest,
    source_name: "Alta snow study plot",
    usual_update_local: "06:30",
    base_depth_mm: null,
    powscout: null,
    feed_generated_at: NOW - 300,
    is_live: false,
    ...o,
  } as never;
}
const all = ["reported", "waiting_first_report", "feed_stale", "feed_unavailable", "settled"];

describe("snowSoFarText", () => {
  it("never returns an empty main line, for every status and hint", () => {
    for (const status of all)
      for (const hint of ["us", "metric", null] as const) {
        const r = sn.snowSoFarText(snow({ status }), { ...ctx, hint, reportValueMm: 410 });
        assert.equal(typeof r.main, "string");
        assert.ok(r.main.trim().length > 0, `${status}/${hint}`);
      }
  });

  it("reported: stake total is total_mm_agreed with the units rule, source named, latest line verbatim", () => {
    const r = sn.snowSoFarText(snow(), ctx);
    assert.ok(r.main.includes("Reported so far: 15.0\u00A0in · Alta snow study plot"), r.main);
    assert.ok(r.main.includes('10"'), `value_text verbatim: ${r.main}`);
    assert.ok(r.main.includes("6:31 AM 12/3"), `stamp_as_printed verbatim: ${r.main}`);
    const m = sn.snowSoFarText(snow(), { ...ctx, hint: "metric" });
    assert.ok(m.main.includes("Reported so far: 38\u00A0cm · Alta snow study plot"), m.main);
    assert.ok(!m.main.includes(" in)"), m.main);
  });

  it("waiting_first_report: exact wording with and without usual_update_local", () => {
    assert.equal(
      sn.snowSoFarText(
        snow({
          status: "waiting_first_report",
          latest: null,
          window_total_mm: null,
          days_reported: 0,
        }),
        ctx,
      ).main,
      "Waiting for first report — Alta usually updates ~06:30 local",
    );
    assert.equal(
      sn.snowSoFarText(
        snow({
          status: "waiting_first_report",
          latest: null,
          window_total_mm: null,
          days_reported: 0,
          usual_update_local: null,
        }),
        ctx,
      ).main,
      "Waiting for the resort's first report.",
    );
  });

  it("feed_stale: says how old our copy is, keeps the last numbers", () => {
    const r = sn.snowSoFarText(
      snow({ status: "feed_stale", feed_generated_at: NOW - 4 * 3_600 }),
      ctx,
    );
    assert.ok(r.main.includes("Our copy of the resort's report is 4 h old"), r.main);
    assert.ok(r.main.includes("15.0\u00A0in"), r.main); // 38 cm = 14.96 in, one decimal when not whole
  });

  it("before the window opens: a neutral line with the opening day, never an error", () => {
    const start = Date.UTC(2026, 11, 4, 12) / 1000;
    for (const status of ["feed_unavailable", "waiting_first_report", "feed_stale"]) {
      const r = sn.snowSoFarText(snow({ status, latest: null, window_total_mm: null, feed_generated_at: null }), {
        ...ctx,
        tz: "UTC",
        nowS: start - 86_400,
        windowStart: start,
      });
      assert.equal(r.main, "Window opens Fri, Dec 4. Snow reports start then.");
      assert.ok(!/can't|unavailable|error/i.test(r.main));
    }
  });

  it("before the window opens a 'reported' feed shows the opening day, never a pre-window 0\u00A0cm", () => {
    const start = Date.UTC(2026, 11, 4, 12) / 1000;
    const r = sn.snowSoFarText(snow({ status: "reported", window_total_mm: 0 }), {
      ...ctx,
      tz: "UTC",
      nowS: start - 3_600,
      windowStart: start,
    });
    assert.equal(r.main, "Window opens Fri, Dec 4. Snow reports start then.");
  });

  it("a hand-settled market (display recorder) never mentions checkers or locking", () => {
    const r = sn.snowSoFarText(
      snow({ settles_by_hand: true, latest: { ...latest, not_locked: false, stamp_as_printed: null } }),
      ctx,
    );
    assert.ok(r.main.endsWith("Not the final number."), r.main);
    assert.ok(!/by hand/i.test(r.main), r.main);
    assert.ok(!/checker|lock/i.test(r.main), r.main);
    assert.ok(!r.main.includes("page updated"), r.main);
  });

  it("after the window opens with no feed: calm wording, no error sound", () => {
    const start = Date.UTC(2026, 11, 4, 12) / 1000;
    const r = sn.snowSoFarText(snow({ status: "feed_unavailable", latest: null, window_total_mm: null, feed_generated_at: null }), {
      ...ctx,
      nowS: start + 3600,
      windowStart: start,
    });
    assert.ok(!/can't|unavailable|error|fail/i.test(r.main), r.main);
  });

  it("feed_unavailable: exact wording naming the settlement source", () => {
    const r = sn.snowSoFarText(
      snow({
        status: "feed_unavailable",
        latest: null,
        window_total_mm: null,
        feed_generated_at: null,
      }),
      ctx,
    );
    assert.equal(
      r.main,
      "No report from the resort yet. The market settles from Alta snow study plot.",
    );
  });

  it("settled: shows the chain result (report.value_mm), never the feed numbers", () => {
    const r = sn.snowSoFarText(snow({ status: "settled", window_total_mm: 999 }), {
      ...ctx,
      reportValueMm: 410,
    });
    assert.ok(r.main.includes("16.1\u00A0in"), r.main);
    assert.ok(!r.main.includes("99.9\u00A0cm") && !r.main.includes('10"'), r.main);
  });

  it("PowScout is only the secondary line, labelled, in the units rule; never in main", () => {
    const r = sn.snowSoFarText(snow({ powscout: { value_mm: 200, stamp: NOW - 1_800 } }), ctx);
    assert.ok(
      r.secondary && r.secondary.startsWith("PowScout says: 7.9\u00A0in"),
      String(r.secondary),
    );
    assert.ok(!r.main.includes("PowScout"), r.main);
    assert.equal(sn.snowSoFarText(snow(), ctx).secondary, null);
  });

  it("never shows Base in v1, even if a base depth were present", () => {
    for (const status of all) {
      const r = sn.snowSoFarText(snow({ status, base_depth_mm: 1_500 }), {
        ...ctx,
        reportValueMm: 410,
      });
      assert.ok(
        !/\bbase\b/i.test(r.main) && !/\bbase\b/i.test(r.secondary ?? ""),
        `${status}: ${r.main}`,
      );
    }
  });

  it("live flag follows is_live, only for reported", () => {
    assert.equal(sn.snowSoFarText(snow({ is_live: true }), ctx).live, true);
    assert.equal(sn.snowSoFarText(snow({ is_live: false }), ctx).live, false);
    assert.equal(
      sn.snowSoFarText(snow({ status: "settled", is_live: true }), { ...ctx, reportValueMm: 410 })
        .live,
      false,
    );
  });
});
