// TEST-CONTRACT.md "Review 1 of R2b": regression tests for docs/oracle.md "R2b review additions" (before §3.6):
// the HTML work budget, pattern safety (top-level |, quantifiers, overlapping unbounded neighbours, the
// 4,096-character limit, non-participating groups), the stamp window vs ends_at loader rule and the year-less
// stamp in a DST gap, the wider modelled-data refusal (§3.2 item 4a), and HTML parsing parity with browsers.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { parse as parseYaml } from "yaml";
import type { ParseResult } from "../../../src/adapter.ts";
import { stampDay } from "../../../src/engines/common.ts";
import * as hf from "../../../src/engines/html-fields/v1.ts";
import * as jp from "../../../src/engines/json-path/v1.ts";
import * as tr from "../../../src/engines/text-regex/v1.ts";
import { parseSourcesText, type SourceEntry } from "../../../src/sources.ts";
import { installOfflineFetch } from "../../helpers/readers.ts";
import {
  R2B_YAML,
  RESORT_FIXTURES,
  edited,
  recorded,
  resortEntries,
  resortEntry,
  synthetic,
  testResort,
} from "../../helpers/readers-r2b.ts";
import { dated, fails } from "../../helpers/r2b-conformance.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

const STAMP = "2026-11-30 07:15";
const DAY = "2026-11-30";
const mm = (res: ParseResult): number => {
  const v = dated(res, DAY);
  if (!("mm" in v)) assert.fail(`missing: ${JSON.stringify(v)}`);
  return v.mm;
};

// ---------------------------------------------------------------- synthetic html

const LABEL = { tag: "span", attrs: { class: "label" }, text: "New snow 24h" };
const SIB = { dir: "next", tag: "span", attrs: { class: "value" } };
const HX = {
  value: { path: [LABEL], sibling: SIB },
  stamp: { path: [{ tag: "p", attrs: { class: "updated" } }], format: "YYYY-MM-DD HH:mm" },
};
const page = (body: string, stamp = `<p class="updated">${STAMP}</p>`) =>
  `<!DOCTYPE html><html><head><title>Test Resort</title></head><body>${body}${stamp}</body></html>`;
const block = (value: string, label = "New snow 24h") =>
  `<div class="snow"><span class="label">${label}</span><span class="value">${value}</span></div>`;
const html = (body: string, extract: Record<string, unknown> = HX) =>
  hf.parse(synthetic(body, "text/html"), testResort("html-fields@1", extract));

const JX = {
  value: { path: "$.report.new24", type: "string" },
  stamp: { path: "$.report.updated", format: "YYYY-MM-DD HH:mm" },
};
const json = (body: string, extract: Record<string, unknown> = JX) =>
  jp.parse(synthetic(body, "application/json"), testResort("json-path@1", extract));

// ---------------------------------------------------------------- 1. HTML work budget

describe("R2b review 1: the HTML work budget (every element visit counts, text once per element)", () => {
  it("the Lake Louise extract on 580 chains of 255 nested <div data-snowfall> around nested <b> (~5 MiB) → schema in < 5 s (catches quadratic blow-up; load-tolerant)", () => {
    const chain =
      "<div data-snowfall>".repeat(255) +
      "<b>".repeat(255) +
      "x" +
      "</b>".repeat(255) +
      "</div>".repeat(255);
    const body = page(chain.repeat(580));
    assert.ok(body.length > 4_500_000 && body.length <= 5 * 1024 * 1024, String(body.length));
    const ll = recorded("lakelouise-report");
    const raw = synthetic(body, "text/html", { fetched_at_ms: ll.raw.fetched_at_ms });
    const t0 = performance.now();
    const res = hf.parse(raw, resortEntry("lakelouise-report"));
    const ms = performance.now() - t0;
    fails(res, "schema");
    assert.ok(ms < 5000, `took ${ms.toFixed(0)} ms`);
  });

  it("a synthetic {div, has: {div, text}} step on 150,000 elements → schema in < 5 s (catches quadratic blow-up; load-tolerant)", () => {
    const chain = "<div>".repeat(500) + "x" + "</div>".repeat(500);
    const body = page(chain.repeat(300) + block("5"));
    const x = {
      ...HX,
      value: { path: [{ tag: "div", has: { tag: "div", text: "Upper" } }, LABEL], sibling: SIB },
    };
    const t0 = performance.now();
    const res = html(body, x);
    const ms = performance.now() - t0;
    fails(res, "schema");
    assert.ok(ms < 5000, `took ${ms.toFixed(0)} ms`);
  });

  it("guard: the real Lake Louise page still parses within the budget", () => {
    const r = recorded("lakelouise-report");
    assert.ok(hf.parse(r.raw, resortEntry("lakelouise-report")).ok);
  });
});

// ---------------------------------------------------------------- 2. patterns

const TX = {
  value: { pattern: "^New snow 24h: (.*)$" },
  stamp: { pattern: "^Updated: (.*)$", format: "YYYY-MM-DD HH:mm" },
};
const withValuePattern = (pattern: string) => ({ ...TX, value: { pattern } });
const text = (body: string, extract: Record<string, unknown> = TX) =>
  tr.parse(synthetic(body, "text/plain"), testResort("text-regex@1", extract));
const feed = (v: string, extra = "") =>
  `Test Resort snow report\n${extra}New snow 24h: ${v}\nUpdated: ${STAMP}\n`;

describe("R2b review 1: pattern safety (refused at load)", () => {
  const refused: [string, string][] = [
    ["^New snow 24h: (\\S*)|x$", "top-level |"],
    ["^(x)|y$", "top-level | after a group"],
    ["^(?:\\s?\\S?)*(x)$", "nested quantifiers (? counts)"],
    ["^(?:a{0,3})+(x)$", "nested quantifiers ({0,n} counts)"],
    ["^((?:a+)+)$", "nested quantifiers"],
    ["^24 Hour Total: (.*)\\s*inches$", "(.*) next to \\s*"],
    ["^(\\S*)\\S*:$", "\\S* next to \\S*"],
    ["^ *(\\d*) *\\d* *cm$", "\\d* and \\d* with only optional spaces between"],
    ["^(\\w*)\\w*\\w*!$", "three \\w* in a row"],
    ["^(\\S{0,9})\\S*$", "a bounded {0,n} next to an unbounded *"],
    ["^(a?)a*$", "? next to *"],
    ["^(a)\\1$", "back-reference"],
    ["^(?<v>a)\\k<v>$", "named back-reference"],
    ["^(?=a)(a)$", "look-ahead"],
    ["^(a)(?!b)$", "negative look-ahead"],
    ["^(?<=a)(b)$", "look-behind"],
  ];
  for (const [p, why] of refused)
    it(`text-regex refuses ${JSON.stringify(p)} (${why})`, () => {
      assert.throws(() => tr.engine.create(withValuePattern(p)), /extract/);
    });
  it("json-path and html-fields refuse the same patterns in match", () => {
    for (const [p] of refused) {
      assert.throws(
        () =>
          jp.engine.create({ ...JX, value: { path: "$.report.new24", type: "string", match: p } }),
        /extract/,
        p,
      );
      assert.throws(
        () => hf.engine.create({ ...HX, value: { ...HX.value, match: p } }),
        /extract/,
        p,
      );
    }
  });
  const accepted = [
    "^24 Hour Total: (\\S*) inches$",
    "^Published Date: (.*)$",
    "^(.*) cm$",
    "^(.*)”$",
    "^New snow (?:24h|24 h): (\\S*)(?: cm)?$",
    "^(\\d+) cm \\(\\d+ in\\)$",
    "^(a|b) cm$",
  ];
  for (const p of accepted)
    it(`guard: accepted ${JSON.stringify(p)}`, () => {
      assert.doesNotThrow(() => tr.engine.create(withValuePattern(p)));
    });
  it("an escaped backslash before $ is the anchor: ^New snow 24h: (\\S*) cm\\\\$ is accepted and matches", () => {
    const x = withValuePattern("^New snow 24h: (\\S*) cm\\\\$");
    assert.doesNotThrow(() => tr.engine.create(x));
    assert.equal(mm(text(feed("4 cm\\"), x)), 40);
  });
  it("an escaped $ is no anchor → refused", () => {
    assert.throws(() => tr.engine.create(withValuePattern("^New snow 24h: (\\S*)\\$")), /extract/);
  });
});

describe("R2b review 1: the 4,096-character limit (fails the whole response, never 'no match')", () => {
  it("text-regex: any line longer than 4,096 characters → schema; exactly 4,096 is fine", () => {
    assert.equal(mm(text(feed("3", "x".repeat(4096) + "\n"))), 30);
    fails(text(feed("3", "x".repeat(4097) + "\n")), "schema");
    fails(text(feed("3") + "y".repeat(5000)), "schema");
  });
  it("text-regex on the real Snowbird feed: one long line appended → schema", () => {
    const r = recorded("snowbird-report");
    fails(
      tr.parse(
        edited(r.raw, (t) => `${t}\n${"z".repeat(4097)}`),
        resortEntry("snowbird-report"),
      ),
      "schema",
    );
  });
  it("html-fields: a value text over 4,096 characters with match → schema; 4,096 → format", () => {
    const x = { ...HX, value: { ...HX.value, match: "^(.*) cm$" } };
    fails(html(page(block("1" + " ".repeat(4092) + " cm")), x), "format");
    fails(html(page(block("1" + " ".repeat(4093) + " cm")), x), "schema");
  });
  it("json-path: a string value over 4,096 characters with match → schema", () => {
    const x = { ...JX, value: { path: "$.report.new24", type: "string", match: "^(.*) cm$" } };
    const body = (v: string) => JSON.stringify({ report: { new24: v, updated: STAMP } });
    fails(json(body("1" + " ".repeat(4092) + " cm"), x), "format");
    fails(json(body("1" + " ".repeat(4093) + " cm"), x), "schema");
  });
});

describe("R2b review 1: a capture group that did not take part is 'no match'", () => {
  it("text-regex: the line matches but the group is empty-handed → no value line → schema", () => {
    const x = withValuePattern("^New snow 24h: (?:(\\S+) cm|none)$");
    assert.equal(mm(text(feed("4 cm"), x)), 40);
    fails(text(feed("none"), x), "schema");
  });
  it("json-path match: → format (never an empty value, never missing)", () => {
    const x = {
      ...JX,
      value: { path: "$.report.new24", type: "string", match: "^(?:(\\S+) cm|none)$" },
    };
    const body = (v: string) => JSON.stringify({ report: { new24: v, updated: STAMP } });
    assert.equal(mm(json(body("4 cm"), x)), 40);
    fails(json(body("none"), x), "format");
  });
  it("html-fields match: → format", () => {
    const x = { ...HX, value: { ...HX.value, match: "^(?:(\\S+) cm|none)$" } };
    fails(html(page(block("none")), x), "format");
  });
});

// ---------------------------------------------------------------- 3. stamp window vs ends_at

describe("R2b review 1: the loader keeps the stamp window within [ends_at − 60 min, ends_at + 8 h]", () => {
  const yaml = readFileSync(R2B_YAML, "utf8");
  // Snowbird (101): ends_at 05:30, stamp window 04:30–11:00
  const SB = "        - 04:30\n        - 11:00\n";
  const window = (from: string, to: string) =>
    yaml.replace(SB, `        - ${from}\n        - ${to}\n`);
  it("guard: the fixture file loads, and every entry keeps the rule", () => {
    assert.ok(yaml.includes(SB));
    const toMin = (s: string) => Number(s.slice(0, 2)) * 60 + Number(s.slice(3, 5));
    for (const e of resortEntries().values()) {
      const w = e.report?.stamp_window;
      if (w === undefined) continue;
      const end = toMin(e.day.ends_at);
      assert.ok(toMin(w[0]) >= end - 60, `${e.key} from`);
      assert.ok(toMin(w[1]) <= end + 480, `${e.key} to`);
    }
  });
  it("from exactly ends_at − 60 min and to exactly ends_at + 8 h are fine", () => {
    assert.doesNotThrow(() => parseSourcesText(window("04:30", "13:30")));
  });
  it("from one minute earlier → refused", () => {
    assert.throws(() => parseSourcesText(window("04:29", "11:00")), /stamp_window/);
  });
  it("to one minute later → refused", () => {
    assert.throws(() => parseSourcesText(window("04:30", "13:31")), /stamp_window/);
  });
  it("Sapporo Teine as first drafted (ends_at 15:00, window 05:00–20:00) → refused", () => {
    const i = yaml.indexOf("key: teine-report");
    const teine = yaml
      .slice(i)
      .replace("ends_at: 08:00", "ends_at: 15:00")
      .replace("        - 07:00\n        - 11:00\n", "        - 05:00\n        - 20:00\n");
    assert.notEqual(teine, yaml.slice(i));
    assert.throws(() => parseSourcesText(yaml.slice(0, i) + teine), /stamp_window/);
  });
  it("Tomamu as recorded (sources.refused.yaml: ends_at 17:00, window 05:00–20:00) → refused", () => {
    const refused = readFileSync(join(RESORT_FIXTURES, "sources.refused.yaml"), "utf8");
    assert.throws(() => parseSourcesText(refused), /stamp_window/);
  });
});

describe("R2b review 1: a year-less stamp in a DST gap → date", () => {
  it("'Mar 8 2:30 AM' in Denver (the spring-forward gap) → date, not undated", () => {
    const e = testResort(
      "json-path@1",
      {},
      { day: { tz: "America/Denver", ends_at: "03:00", label: "end" } },
    );
    e.report = {
      field: "value",
      stamp: "stamp",
      tz: "America/Denver",
      stamp_window: ["02:00", "11:00"],
      stamp_kind: "full",
    };
    const o = stampDay(e, "MMM D h:mm A", "Mar 8 2:30 AM", Date.parse("2026-03-08T15:00:00Z"));
    if (o.kind !== "fail") assert.fail(`expected date, got ${JSON.stringify(o)}`);
    assert.equal(o.error, "date");
  });
  it("guard: 'Mar 8 3:30 AM' (after the gap) is that day", () => {
    const e = testResort(
      "json-path@1",
      {},
      { day: { tz: "America/Denver", ends_at: "03:00", label: "end" } },
    );
    e.report = {
      field: "value",
      stamp: "stamp",
      tz: "America/Denver",
      stamp_window: ["02:00", "11:00"],
      stamp_kind: "full",
    };
    assert.deepEqual(
      stampDay(e, "MMM D h:mm A", "Mar 8 3:30 AM", Date.parse("2026-03-08T15:00:00Z")),
      {
        kind: "day",
        day: "2026-03-08",
      },
    );
  });
});

// ---------------------------------------------------------------- 4. modelled data

describe("R2b review 1: modelled data refuses the response (§3.2 item 4a)", () => {
  const body = (extra: string) => `{"report":{"new24":"1","updated":"${STAMP}"},${extra}}`;
  for (const extra of [
    '"isModeled":"true"',
    '"isModeled":1',
    '"isModeled":"yes"',
    '"is_modeled":true',
    '"IsModeled":true',
    '"meta":{"IS_MODELED":true}',
    '"provider":"Snow-Forecast.com"',
    '"provider":"snow-forecast.com"',
    '"source":{"provider":"Open-Meteo"}',
  ])
    it(`${extra} → schema`, () => {
      fails(json(body(extra)), "schema", extra);
    });
  for (const extra of [
    '"isModeled":false',
    '"is_modeled":0',
    '"isModeled":null',
    '"provider":"Jackson Hole Mountain Resort"',
  ])
    it(`guard: ${extra} is not the flag`, () => {
      assert.equal(mm(json(body(extra))), 10);
    });
  it("the real Jackson Hole feed with provider Snow-Forecast.com → schema", () => {
    const r = recorded("jacksonhole-report");
    fails(
      jp.parse(
        edited(r.raw, (t) =>
          t.replace('{"respTimestamp"', '{"provider":"Snow-Forecast.com","respTimestamp"'),
        ),
        resortEntry("jacksonhole-report"),
      ),
      "schema",
    );
  });
});

// ---------------------------------------------------------------- 5. HTML parity with browsers

describe("R2b review 1: HTML comments end as in browsers (WHATWG)", () => {
  for (const open of ["<!-->", "<!--->"])
    it(`${open} is a whole (empty) comment; the block after it is read`, () => {
      assert.equal(mm(html(page(`${open}${block("5")}<!-- later -->`))), 50);
    });
  it("--!> ends a comment", () => {
    assert.equal(mm(html(page(`<!-- old --!>${block("5")}<!-- later -->`))), 50);
  });
  it("guard: an ordinary comment still hides its content", () => {
    assert.equal(mm(html(page(`<!-- ${block("9")} -->${block("5")}`))), 50);
  });
});

describe("R2b review 1: /> on a non-void element is ignored", () => {
  it("<td class=value/>5</td> keeps its content", () => {
    const x = {
      ...HX,
      value: {
        path: [{ tag: "td", text: "New snow 24h" }],
        sibling: { dir: "next", tag: "td", attrs: { class: "value" } },
      },
    };
    assert.equal(
      mm(html(page(`<table><tr><td>New snow 24h</td><td class="value"/>5</td></tr></table>`), x)),
      50,
    );
  });
  it("<span class=value/> does not close: what follows is inside it", () => {
    fails(
      html(
        page(
          `<div><span class="label">New snow 24h</span><span class="value"/><b>5</b></span></div>`,
        ),
      ),
      "schema",
    );
  });
  it("guard: void elements written <br/> and <img/> still have no children", () => {
    assert.equal(
      mm(
        html(
          page(
            `<div><span class="label">New snow 24h</span><img src="a.svg"/><span class="value">5</span></div>`,
          ),
        ),
      ),
      50,
    );
  });
});

describe("R2b review 1: title, textarea, xmp, noscript and template content is text, not markup", () => {
  for (const tag of ["title", "textarea", "xmp", "noscript", "template"]) {
    it(`a block inside <${tag}> is not a second match`, () => {
      assert.equal(mm(html(page(`<${tag}>${block("9")}</${tag}>${block("5")}`))), 50);
    });
    it(`a stamp inside <${tag}> is not the stamp → date`, () => {
      fails(html(page(block("5"), `<${tag}><p class="updated">${STAMP}</p></${tag}>`)), "date");
    });
  }
});

describe("R2b review 1: named entities are own keys only", () => {
  for (const name of ["toString", "valueOf", "constructor", "__proto__", "hasOwnProperty"])
    it(`&${name}; stays literal`, () => {
      const x = { ...HX, value: { ...HX.value, match: `^(.*)&${name};$` } };
      assert.equal(mm(html(page(block(`3&${name};`)), x)), 30);
    });
});

describe("R2b review 1: a value element holds one text node, no child elements", () => {
  for (const inner of [
    "5<sup>1</sup>",
    "<b>5</b>",
    "<strong>1</strong><small>2</small>",
    '5<script>document.write("0")</script>',
    "5<br>",
  ])
    it(`value ${JSON.stringify(inner)} → schema`, () => {
      fails(html(page(block(inner))), "schema", inner);
    });
  it("guard: plain text (and an empty element as missing) is still read", () => {
    assert.equal(mm(html(page(block("5")))), 50);
    assert.deepEqual(dated(html(page(block(""))), DAY), {
      day: DAY,
      missing: true,
      reason: "blank",
    });
  });
  it("guard: an attribute read does not care about the content", () => {
    const x = { ...HX, value: { ...HX.value, attr: "data-cm" } };
    assert.equal(
      mm(html(page(block("<b>1cm</b>").replace('class="value"', 'class="value" data-cm="3"')), x)),
      30,
    );
  });
  it("Tomamu's recorded extract (the value div holds its unit div) → schema", () => {
    const refused = parseYaml(
      readFileSync(join(RESORT_FIXTURES, "sources.refused.yaml"), "utf8"),
    ) as {
      sources: SourceEntry[];
    };
    const e = structuredClone(refused.sources[0]!);
    assert.equal(e.key, "tomamu-report");
    e.day = { tz: "Asia/Tokyo", ends_at: "17:00", label: "end" };
    e.report = {
      field: "value",
      stamp: "stamp",
      tz: "Asia/Tokyo",
      stamp_window: ["16:00", "20:00"],
      stamp_kind: "full",
    };
    fails(hf.parse(recorded("tomamu-report").raw, e), "schema");
  });
});

describe("R2b review 1: a sibling step with more than one qualifying candidate → schema", () => {
  it("two span.value after the label → schema", () => {
    fails(
      html(
        page(
          `<div><span class="label">New snow 24h</span><span class="value">5</span><span class="value">6</span></div>`,
        ),
      ),
      "schema",
    );
  });
  it("two in the other direction do not count; guard: one candidate is read", () => {
    const body = `<div><span class="value">9</span><span class="label">New snow 24h</span><span class="value">5</span></div>`;
    assert.equal(mm(html(page(body))), 50);
  });
  it("prev with two h4[data-switch=c] before the label → schema", () => {
    const x = {
      ...HX,
      value: {
        path: [{ tag: "p", text: "Last 24 Hours" }],
        sibling: { dir: "prev", tag: "h4", attrs: { "data-switch": "c" } },
        match: "^(.*)cm$",
      },
    };
    const item = (c2: string) =>
      `<div><h4 data-switch="c">3cm</h4>${c2}<h4 data-switch="f">1.18in</h4><p>Last 24 Hours</p></div>`;
    assert.equal(mm(html(page(item("")), x)), 30);
    fails(html(page(item('<h4 data-switch="c">4cm</h4>')), x), "schema");
  });
});
