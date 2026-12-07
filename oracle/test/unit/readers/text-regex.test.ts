// TEST-CONTRACT.md "Milestone R2b", `text-regex@1`: docs/oracle.md §3.3 (v0.9: plain-text bodies; per field one
// anchored line regex, exactly one match, else schema, with one capture group; anchors = exact lines that must be
// present), §3.4 (Published Date has no zone: local in report.tz), §3.7, R1 strictness (no stray CR). Used by the
// Powdr agent-friendly feeds (Snowbird, Mt. Bachelor, Copper). Synthetic feeds first, then drift on the REAL
// recorded feeds.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import type { ParseResult, RawResponse } from "../../../src/adapter.ts";
import * as tr from "../../../src/engines/text-regex/v1.ts";
import type { SourceEntry } from "../../../src/sources.ts";
import { installOfflineFetch } from "../../helpers/readers.ts";
import {
  HOUR,
  edited,
  recorded,
  replaceOnce,
  resortEntry,
  shifted,
  synthetic,
  testResort,
  withReport,
} from "../../helpers/readers-r2b.ts";
import { dated, fails, intraday, r2bConformance } from "../../helpers/r2b-conformance.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

const V = { pattern: "^New snow 24h: (.*)$" };
const S = (format: string) => ({ pattern: "^Updated: (.*)$", format });
const EXTRACT = { value: V, stamp: S("YYYY-MM-DD HH:mm") };

r2bConformance({
  label: "text-regex@1",
  mod: tr,
  extract: EXTRACT,
  extractJson:
    '{"stamp":{"format":"YYYY-MM-DD HH:mm","pattern":"^Updated: (.*)$"},"value":{"pattern":"^New snow 24h: (.*)$"}}',
  withFormat: (f) => ({ value: V, stamp: S(f) }),
  badExtracts: [
    { ...EXTRACT, value: { pattern: "New snow 24h: (.*)" } },
    { ...EXTRACT, value: { pattern: "^New snow 24h: (.*)" } },
    { ...EXTRACT, value: { pattern: "New snow 24h: (.*)$" } },
    { ...EXTRACT, value: { pattern: "^New snow 24h: .*$" } },
    { ...EXTRACT, value: { pattern: "^New snow (24h): (.*)$" } },
    { ...EXTRACT, value: { pattern: "^New snow 24h: ([$" } },
    { ...EXTRACT, value: { pattern: "^New snow 24h: (.*)\\$" } },
    { ...EXTRACT, value: { pattern: 5 } },
    { ...EXTRACT, value: { pattern: "^New snow 24h: (.*)$", flags: "i" } },
    { ...EXTRACT, value: { regex: "^New snow 24h: (.*)$" } },
    { ...EXTRACT, stamp: { pattern: "^Updated: (.*)$" } },
    { ...EXTRACT, stamp: { pattern: "^Updated: .*$", format: "YYYY-MM-DD HH:mm" } },
    { ...EXTRACT, anchors: [] },
    { ...EXTRACT, anchors: [""] },
    { ...EXTRACT, anchors: ["a\nb"] },
    { ...EXTRACT, anchors: [5] },
    { ...EXTRACT, anchors: "Snow Totals:" },
  ],
  okContentTypes: [
    "text/plain",
    "text/plain; charset=utf-8",
    "TEXT/PLAIN",
    "text/plain;charset=UTF-8",
  ],
  badContentTypes: ["text/html", "application/json", "text/markdown", "text/csv"],
  doc: (v, s) =>
    `Test Resort snow report\n\nNew snow 24h: ${v}\n` + (s === null ? "" : `Updated: ${s}\n`),
});

const STAMP = "2026-11-30 07:15";
const DAY = "2026-11-30";
const E = (extract: Record<string, unknown> = EXTRACT, over: Partial<SourceEntry> = {}) =>
  testResort("text-regex@1", extract, over);
const T = (body: string, over: Partial<Omit<RawResponse, "body">> = {}) =>
  synthetic(body, "text/plain", over);
const run = (body: string, extract: Record<string, unknown> = EXTRACT) =>
  tr.parse(T(body), E(extract));
const mm = (res: ParseResult): number => {
  const v = dated(res, DAY);
  if (!("mm" in v)) assert.fail(`missing: ${JSON.stringify(v)}`);
  return v.mm;
};

describe("text-regex@1: lines and patterns", () => {
  it("CRLF lines are fine; no final line end is required", () => {
    assert.equal(mm(run(`a\r\nNew snow 24h: 3\r\nUpdated: ${STAMP}\r\n`)), 30);
    assert.equal(mm(run(`New snow 24h: 3\nUpdated: ${STAMP}`)), 30);
  });
  it("a CR anywhere else → format", () => {
    fails(run(`New snow 24h: 3\rx\nUpdated: ${STAMP}\n`), "format");
    fails(run(`New snow 24h: 3\nUpdated: ${STAMP}\r\r\n`), "format");
    fails(run(`New snow 24h: 3\nUpdated: ${STAMP}\r`), "format");
  });
  it("the patterns are per line and anchored: a value line inside a longer line never matches", () => {
    fails(run(`Note: New snow 24h: 3\nUpdated: ${STAMP}\n`), "schema");
    fails(run(`New snow 24h: 3 \nUpdated: ${STAMP}\n`), "format");
  });
  it("the value line twice → schema (even with the same value); missing → schema", () => {
    fails(run(`New snow 24h: 3\nNew snow 24h: 3\nUpdated: ${STAMP}\n`), "schema");
    fails(run(`New snow 24h: 3\nNew snow 24h: 5\nUpdated: ${STAMP}\n`), "schema");
    fails(run(`New snow (24h): 3\nUpdated: ${STAMP}\n`), "schema");
  });
  it("the stamp line missing → date; twice → schema", () => {
    fails(run("New snow 24h: 3\n"), "date");
    fails(run(`New snow 24h: 3\nUpdated: ${STAMP}\nUpdated: ${STAMP}\n`), "schema");
  });
  it("a named capture group is the one group", () => {
    const x = { value: { pattern: "^New snow 24h: (?<v>.*) cm$" }, stamp: S("YYYY-MM-DD HH:mm") };
    assert.equal(mm(run(`New snow 24h: 4 cm\nUpdated: ${STAMP}\n`, x)), 40);
  });
  it("non-capturing groups do not count", () => {
    const x = {
      value: { pattern: "^New snow (?:24h|24 h): (\\S*)(?: cm)?$" },
      stamp: S("YYYY-MM-DD HH:mm"),
    };
    assert.equal(mm(run(`New snow 24 h: 4 cm\nUpdated: ${STAMP}\n`, x)), 40);
  });
  it("a zero-width space after the number (Snowbird's text has U+200B) → format", () => {
    const x = { value: { pattern: "^New snow 24h: (\\S*)$" }, stamp: S("YYYY-MM-DD HH:mm") };
    fails(run(`New snow 24h: 3\u200b\nUpdated: ${STAMP}\n`, x), "format");
  });
  it("anchors: each line exactly once, whole-line equality", () => {
    const x = { ...EXTRACT, anchors: ["**Test Totals:**"] };
    assert.equal(mm(run(`**Test Totals:**\nNew snow 24h: 3\nUpdated: ${STAMP}\n`, x)), 30);
    fails(run(`New snow 24h: 3\nUpdated: ${STAMP}\n`, x), "schema");
    fails(run(`**Test Totals:** \nNew snow 24h: 3\nUpdated: ${STAMP}\n`, x), "schema");
    fails(
      run(`**Test Totals:**\n**Test Totals:**\nNew snow 24h: 3\nUpdated: ${STAMP}\n`, x),
      "schema",
    );
  });
});

// ---------------------------------------------------------------- the real Powdr feeds

describe("text-regex@1 on the real Snowbird feed (101)", () => {
  const r = recorded("snowbird-report");
  const e = () => resortEntry("snowbird-report");
  const ed = (f: (t: string) => string) => tr.parse(edited(r.raw, f), e());
  it("24 Hour Total 0 inches → 0 mm on 2026-11-30, stamp 2026-11-30 05:30:00", () => {
    assert.deepEqual(tr.parse(r.raw, e()), {
      ok: true,
      days: [{ day: "2026-11-30", mm: 0, final: true, stamp: "2026-11-30 05:30:00" }],
      stamp: "2026-11-30 05:30:00",
    });
  });
  it("the other periods (48 Hour, Overnight, Reported snow amount) are never the value", () => {
    const r2 = ed((t) =>
      replaceOnce(
        replaceOnce(t, "48 Hour Total: 0 inches", "48 Hour Total: 9 inches"),
        "Overnight snow amount: 0",
        "Overnight snow amount: 7",
      ),
    );
    assert.equal((dated(r2, "2026-11-30") as { mm: number }).mm, 0);
  });
  it("label renamed (24 Hour Total → 24hr Total) → schema; the line twice → schema", () => {
    fails(
      ed((t) => replaceOnce(t, "24 Hour Total:", "24hr Total:")),
      "schema",
    );
    fails(
      ed((t) =>
        replaceOnce(
          t,
          "24 Hour Total: 0 inches",
          "24 Hour Total: 0 inches\n24 Hour Total: 0 inches",
        ),
      ),
      "schema",
    );
  });
  it("the unit changed (inches → cm) → schema (no line matches)", () => {
    fails(
      ed((t) => replaceOnce(t, "24 Hour Total: 0 inches", "24 Hour Total: 0 cm")),
      "schema",
    );
  });
  it('"2.5" → 63 mm; "N/A" → format; "" → missing blank; "-1" → range', () => {
    const v = (x: string) =>
      ed((t) => replaceOnce(t, "24 Hour Total: 0 inches", `24 Hour Total: ${x} inches`));
    assert.equal((dated(v("2.5"), "2026-11-30") as { mm: number }).mm, 63);
    fails(v("N/A"), "format");
    assert.deepEqual(dated(v(""), "2026-11-30"), {
      day: "2026-11-30",
      missing: true,
      reason: "blank",
    });
    fails(v("-1"), "range");
  });
  it("the totals heading anchor changed → schema", () => {
    fails(
      ed((t) => replaceOnce(t, "**Snowbird's Snow Totals:**", "**Snow Totals:**")),
      "schema",
    );
  });
  it("Published Date missing → date (the Report title's date is not the stamp); date only → date", () => {
    fails(
      ed((t) => replaceOnce(t, "Published Date: 2026-11-30 05:30:00\n", "")),
      "date",
    );
    fails(
      ed((t) =>
        replaceOnce(t, "Published Date: 2026-11-30 05:30:00", "Published Date: 2026-11-30"),
      ),
      "date",
    );
  });
  it("read 49 h later → date (stale_stamp); a 04:00 report → intraday", () => {
    fails(tr.parse(shifted(r.raw, 49 * HOUR), e()), "date");
    intraday(
      ed((t) =>
        replaceOnce(
          t,
          "Published Date: 2026-11-30 05:30:00",
          "Published Date: 2026-11-30 04:00:00",
        ),
      ),
      "2026-11-30 04:00:00",
    );
  });
  it("an HTML page served as text/plain (the site shell) → schema", () => {
    fails(
      tr.parse(
        synthetic(
          '<!DOCTYPE html><html><body><div id="___gatsby"></div></body></html>',
          "text/plain",
          { fetched_at_ms: r.raw.fetched_at_ms },
        ),
        e(),
      ),
      "schema",
    );
  });
});

describe("text-regex@1 on the real Mt. Bachelor (121) and Copper (110) feeds", () => {
  it("Mt. Bachelor: 0 inches on 2026-11-30, stamp 07:00:00 local Los Angeles", () => {
    const r = recorded("bachelor-report");
    assert.deepEqual(tr.parse(r.raw, resortEntry("bachelor-report")), {
      ok: true,
      days: [{ day: "2026-11-30", mm: 0, final: true, stamp: "2026-11-30 07:00:00" }],
      stamp: "2026-11-30 07:00:00",
    });
  });
  it("Mt. Bachelor: the empty Author line does not matter; another resort's heading → schema", () => {
    const r = recorded("bachelor-report");
    fails(
      tr.parse(
        edited(r.raw, (t) =>
          replaceOnce(t, "**Mt. Bachelor's Snow Totals:**", "**Snowbird's Snow Totals:**"),
        ),
        resortEntry("bachelor-report"),
      ),
      "schema",
    );
  });
  it("Copper: only Published Date counts (the narrative says 'Happy Saturday' on a Monday)", () => {
    const r = recorded("copper-report");
    assert.deepEqual(tr.parse(r.raw, resortEntry("copper-report")), {
      ok: true,
      days: [{ day: "2026-11-30", mm: 0, final: true, stamp: "2026-11-30 05:00:38" }],
      stamp: "2026-11-30 05:00:38",
    });
  });
  it("Copper's 05:00:38 stamp falls outside a 05:30 window start → intraday (the window is per source)", () => {
    const r = recorded("copper-report");
    intraday(
      tr.parse(
        r.raw,
        withReport(resortEntry("copper-report"), { stamp_window: ["05:30", "11:00"] }),
      ),
      "2026-11-30 05:00:38",
    );
  });
  it("Copper: 48 Hour Total 7 inches is never the value", () => {
    const r = recorded("copper-report");
    const res = tr.parse(r.raw, resortEntry("copper-report"));
    assert.equal((dated(res, "2026-11-30") as { mm: number }).mm, 0);
  });
});
