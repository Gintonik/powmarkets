// TEST-CONTRACT.md "Milestone R2b", `html-fields@1`: docs/oracle.md §3.3 (a small built-in selector subset, no
// script execution; anchors = selectors and exact texts that must be present), §3.6 (layout changes fail
// closed), §3.4 (the page's own update stamp only; a "today" date elsewhere on the page is ignored), §3.7.
// The reader: tag + attribute equality, exact label text and value-next-to-label adjacency, attribute values
// (data-snow-cm, <time datetime>), entity decoding, and refusal of any ambiguity. Synthetic pages first, then
// the drift set on the REAL recorded pages (Grand Hirafu, Sapporo Teine, Tomamu, Snowbasin, Sun Valley, Wolf
// Creek, Lake Louise).
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import type { ParseResult, RawResponse } from "../../../src/adapter.ts";
import * as hf from "../../../src/engines/html-fields/v1.ts";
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
  withExtract,
  withReport,
} from "../../helpers/readers-r2b.ts";
import {
  dated,
  fails,
  intraday,
  r2bConformance,
  undatedRes,
} from "../../helpers/r2b-conformance.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

const esc = (s: string): string => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;");
const LABEL = { tag: "span", attrs: { class: "label" }, text: "New snow 24h" };
const SIB = { dir: "next", tag: "span", attrs: { class: "value" } };
const STAMP_SEL = [{ tag: "p", attrs: { class: "updated" } }];
const EXTRACT = {
  value: { path: [LABEL], sibling: SIB },
  stamp: { path: STAMP_SEL, format: "YYYY-MM-DD HH:mm" },
};
const withFormat = (format: string): Record<string, unknown> => ({
  value: { path: [LABEL], sibling: SIB },
  stamp: { path: STAMP_SEL, format },
});
const page = (value: string, stamp: string | null): string =>
  `<!DOCTYPE html><html><head><title>Test Resort</title></head><body><div class="snow">` +
  `<span class="label">New snow 24h</span><span class="value">${esc(value)}</span></div>` +
  (stamp === null ? "" : `<p class="updated">${esc(stamp)}</p>`) +
  `</body></html>`;

r2bConformance({
  label: "html-fields@1",
  mod: hf,
  extract: EXTRACT,
  extractJson:
    '{"stamp":{"format":"YYYY-MM-DD HH:mm","path":[{"attrs":{"class":"updated"},"tag":"p"}]},"value":{"path":[{"attrs":{"class":"label"},"tag":"span","text":"New snow 24h"}],"sibling":{"attrs":{"class":"value"},"dir":"next","tag":"span"}}}',
  withFormat,
  badExtracts: [
    { ...EXTRACT, value: { path: [] } },
    { ...EXTRACT, value: { path: Array.from({ length: 9 }, () => ({ tag: "div" })) } },
    { ...EXTRACT, value: { path: [{ tag: "SPAN" }] } },
    { ...EXTRACT, value: { path: [{ tag: "" }] } },
    { ...EXTRACT, value: { path: [{ tag: "span.value" }] } },
    { ...EXTRACT, value: { path: [{ tag: "span", css: ".value" }] } },
    { ...EXTRACT, value: { path: [{ attrs: { class: "value" } }] } },
    { ...EXTRACT, value: { path: [{ tag: "span", attrs: {} }] } },
    { ...EXTRACT, value: { path: [{ tag: "span", attrs: { Class: "value" } }] } },
    { ...EXTRACT, value: { path: [{ tag: "span", attrs: { class: 1 } }] } },
    { ...EXTRACT, value: { path: [{ tag: "span", text: "" }] } },
    { ...EXTRACT, value: { path: [{ tag: "span", text: 5 }] } },
    { ...EXTRACT, value: { path: [{ tag: "div", has: { tag: "b", has: { tag: "i" } } }] } },
    { ...EXTRACT, value: { path: "span.value" } },
    { ...EXTRACT, value: { path: [LABEL], sibling: { tag: "span" } } },
    { ...EXTRACT, value: { path: [LABEL], sibling: { dir: "up", tag: "span" } } },
    { ...EXTRACT, value: { path: [LABEL], sibling: SIB, attr: "Data-Snow-Cm" } },
    { ...EXTRACT, value: { path: [LABEL], sibling: SIB, attr: "" } },
    { ...EXTRACT, value: { path: [LABEL], sibling: SIB, match: "(.*)cm" } },
    { ...EXTRACT, value: { path: [LABEL], sibling: SIB, match: "^(.*)(cm)$" } },
    { ...EXTRACT, value: { path: [LABEL], sibling: SIB, format: "YYYY-MM-DD HH:mm" } },
    { ...EXTRACT, stamp: { path: STAMP_SEL } },
    { ...EXTRACT, anchors: [] },
    { ...EXTRACT, anchors: [[]] },
    { ...EXTRACT, anchors: ["title"] },
    { ...EXTRACT, anchors: [{ tag: "title" }] },
  ],
  okContentTypes: ["text/html", "text/html; charset=utf-8", "TEXT/HTML", "text/html;charset=UTF-8"],
  badContentTypes: ["application/json", "text/plain", "application/xhtml+xml", "text/xml"],
  doc: page,
  collapsesWhitespace: true,
});

// ---------------------------------------------------------------- the reader on synthetic pages

const STAMP = "2026-11-30 07:15";
const DAY = "2026-11-30";
const doc = (body: string, stamp = `<p class="updated">${STAMP}</p>`) =>
  `<!DOCTYPE html><html><head><title>Test Resort</title></head><body>${body}${stamp}</body></html>`;
const E = (extract: Record<string, unknown> = EXTRACT, over: Partial<SourceEntry> = {}) =>
  testResort("html-fields@1", extract, over);
const H = (body: string, over: Partial<Omit<RawResponse, "body">> = {}) =>
  synthetic(body, "text/html", over);
const run = (
  html: string,
  extract: Record<string, unknown> = EXTRACT,
  over: Partial<SourceEntry> = {},
) => hf.parse(H(html), E(extract, over));
const mm = (res: ParseResult): number => {
  const v = dated(res, DAY);
  if (!("mm" in v)) assert.fail(`missing: ${JSON.stringify(v)}`);
  return v.mm;
};
const block = (value: string, label = "New snow 24h") =>
  `<div class="snow"><span class="label">${label}</span><span class="value">${value}</span></div>`;
const withMatch = (match: string, extra: Record<string, unknown> = {}) => ({
  ...EXTRACT,
  value: { path: [LABEL], sibling: SIB, match, ...extra },
});

describe("html-fields@1: the reader (deterministic, no scripts)", () => {
  it("constants: void and raw-text elements", () => {
    assert.deepEqual([...hf.VOID_ELEMENTS].sort(), [
      "area",
      "base",
      "br",
      "col",
      "embed",
      "hr",
      "img",
      "input",
      "link",
      "meta",
      "source",
      "track",
      "wbr",
    ]);
    assert.deepEqual([...hf.RAW_TEXT_ELEMENTS].sort(), ["script", "style"]);
  });
  it("entities: &#8221; &#x201D; &rdquo; are all ”", () => {
    const x = withMatch("^(.*)”$");
    for (const ent of ["&#8221;", "&#x201D;", "&#x201d;", "&rdquo;"])
      assert.equal(mm(run(doc(block(`3${ent}`)), x, { units: "in" })), 76, ent);
  });
  it("an entity without ; or an unknown name stays literal (then the value does not match → format)", () => {
    fails(run(doc(block("3&#8221")), withMatch("^(.*)”$")), "format");
    fails(run(doc(block("3&inch;")), withMatch("^(.*)”$")), "format");
    assert.equal(mm(run(doc(block("3&inch;")), withMatch("^(.*)&inch;$"))), 30);
  });
  it("&#0;, surrogates and code points past U+10FFFF decode to U+FFFD", () => {
    for (const ent of ["&#0;", "&#xD800;", "&#x110000;"])
      assert.equal(mm(run(doc(block(`3${ent}`)), withMatch("^(.*)�$"))), 30, ent);
  });
  it("label text is decoded and matched exactly: Neu &amp; frisch = 'Neu & frisch'", () => {
    const x = {
      ...EXTRACT,
      value: {
        path: [{ tag: "span", attrs: { class: "label" }, text: "Neu & frisch" }],
        sibling: SIB,
      },
    };
    assert.equal(mm(run(doc(block("4", "Neu &amp; frisch")), x)), 40);
  });
  it("attribute values are decoded and compared whole and case-sensitively", () => {
    const x = { ...EXTRACT, value: { path: [{ tag: "span", attrs: { class: "a&b" } }] } };
    assert.equal(mm(run(doc('<span class="a&amp;b">4</span>'), x)), 40);
    fails(run(doc('<span class="a&amp;b c">4</span>'), x), "schema");
    fails(run(doc('<span class="A&amp;B">4</span>'), x), "schema");
  });
  it("quoting styles, upper-case names and duplicate attributes (the first wins)", () => {
    for (const v of [
      `<SPAN CLASS="label">New snow 24h</SPAN><Span Class='value'>5</Span>`,
      `<span class=label>New snow 24h</span><span class=value>5</span>`,
      `<span class="label" >New snow 24h</span ><span class="value" class="other">5</span>`,
      `<span\nclass="label"\n>New snow 24h</span><span\tclass="value">5</span>`,
    ])
      assert.equal(mm(run(doc(`<div>${v}</div>`))), 50, v);
    fails(
      run(
        doc(
          `<div><span class="label">New snow 24h</span><span class="other" class="value">5</span></div>`,
        ),
      ),
      "schema",
    );
  });
  it("comments are skipped: a commented-out old block is no second match", () => {
    assert.equal(mm(run(doc(`<!-- ${block("99")} -->${block("5")}`))), 50);
    assert.equal(mm(run(doc(`<!--${block("99")}-->${block("6")}<!---->`))), 60);
  });
  it("script and style contents are never markup or text (no script runs)", () => {
    const js = `<script>var s = '${block("99")}'; document.write("<p class=\\"updated\\">2026-11-30 09:00</p>");</script>`;
    assert.equal(mm(run(doc(`${js}${block("5")}`))), 50);
    assert.equal(
      mm(
        run(
          doc(`<SCRIPT type="text/javascript">if (a < b) { x = "</span>"; }</SCRIPT>${block("5")}`),
        ),
      ),
      50,
    );
    assert.equal(
      mm(
        run(
          doc(
            `<style>.value::after { content: "<span class='value'>9</span>"; }</style>${block("5")}`,
          ),
        ),
      ),
      50,
    );
    // R2b review 1: a script inside the value element is a child element → schema
    fails(
      run(
        doc(
          `<div class="snow"><span class="label">New snow 24h</span><span class="value">5<script>document.write("0")</script></span></div>`,
        ),
      ),
      "schema",
    );
  });
  it("text: ASCII whitespace runs collapse and trim; NBSP does not", () => {
    assert.equal(
      mm(
        run(
          doc(
            `<div><span class="label">\n   New \t snow\r\n 24h  </span><span class="value">\n 7 \n</span></div>`,
          ),
        ),
      ),
      70,
    );
    fails(run(doc(block("7", "New&nbsp;snow 24h"))), "schema");
    fails(run(doc(block("7", "New snow 24h&nbsp;"))), "schema");
  });
  it("a value element with child elements → schema (R2b review 1); a stamp's <br> counts as one space", () => {
    fails(run(doc(block("<strong>1</strong><small>2</small>"))), "schema");
    fails(
      run(doc(block("<strong>1</strong> <small>cm</small>")), withMatch("^(.*) cm$")),
      "schema",
    );
    const x = { ...EXTRACT, stamp: { path: STAMP_SEL, format: "[UPDATED] YYYY-MM-DD HH:mm" } };
    for (const br of ["<br>", "<br/>", "<BR />", "<br>\n"])
      assert.equal(
        mm(run(doc(block("2"), `<p class="updated">UPDATED${br}${STAMP}</p>`), x)),
        20,
        br,
      );
    fails(run(doc(block("2"), `<p class="updated">UPDATED${STAMP}</p>`), x), "date");
  });
  it("void elements have no children: the value stays a sibling", () => {
    assert.equal(
      mm(
        run(
          doc(
            `<div><span class="label">New snow 24h</span><img src="x.svg" alt=""><input type="hidden"><span class="value">5</span></div>`,
          ),
        ),
      ),
      50,
    );
    // R2b review 1: "/>" on a non-void element is ignored, so <i/> stays open and holds the value
    fails(
      run(
        doc(
          `<div><span class="label">New snow 24h</span><i class="icon"/><span class="value">5</span></div>`,
        ),
      ),
      "schema",
    );
  });
  it("a stray end tag is ignored; an end tag closes what is open inside it", () => {
    assert.equal(mm(run(doc(`</p></div>${block("5")}</span>`))), 50);
    assert.equal(
      mm(
        run(
          doc(
            `<div class="snow"><span class="label">New snow 24h</span><span class="value">5</span><b>unclosed</div><p>after</p>`,
          ),
        ),
      ),
      50,
    );
  });
});

describe("html-fields@1: selection (exactly one match, adjacency, attributes)", () => {
  it("label absent → schema; label re-cased or renamed → schema", () => {
    fails(run(doc(block("5", "New snow (24h)"))), "schema");
    fails(run(doc(block("5", "new snow 24h"))), "schema");
    fails(run(doc(`<div><span class="value">5</span></div>`)), "schema");
  });
  it("two labels (a second match anywhere) → schema", () => {
    fails(run(doc(block("5") + block("5"))), "schema");
    fails(run(doc(block("5") + `<footer>${block("9")}</footer>`)), "schema");
  });
  it("nested matches count: a div.value inside a div.value → schema", () => {
    const x = { ...EXTRACT, value: { path: [{ tag: "div", attrs: { class: "value" } }] } };
    fails(run(doc(`<div class="value"><div class="value">5</div></div>`), x), "schema");
    assert.equal(mm(run(doc(`<div class="value">5</div>`), x)), 50);
  });
  it("path steps search only inside the previous step's element", () => {
    const x = {
      ...EXTRACT,
      value: { path: [{ tag: "section", attrs: { id: "upper" } }, LABEL], sibling: SIB },
    };
    const html = doc(
      `<section id="upper">${block("5")}</section><section id="mid">${block("9")}</section>`,
    );
    assert.equal(mm(run(html, x)), 50);
    fails(run(doc(`<section id="mid">${block("9")}</section>`), x), "schema");
    fails(run(doc(`<section id="upper">${block("5")}${block("5")}</section>`), x), "schema");
  });
  it("has: the block that contains a heading (Lake Louise Upper vs Mid)", () => {
    const step = { tag: "div", attrs: { class: "blk" }, has: { tag: "b", text: "Upper" } };
    const x = { ...EXTRACT, value: { path: [step, LABEL], sibling: SIB } };
    const two = `<div class="blk"><b>Upper</b>${block("5")}</div><div class="blk"><b>Mid</b>${block("9")}</div>`;
    assert.equal(mm(run(doc(two), x)), 50);
    fails(run(doc(two.replace("<b>Upper</b>", "<b>Mid</b>")), x), "schema");
    fails(run(doc(two.replace("<b>Mid</b>", "<b>Upper</b>")), x), "schema");
    const noHas = {
      ...EXTRACT,
      value: { path: [{ tag: "div", attrs: { class: "blk" } }, LABEL], sibling: SIB },
    };
    fails(run(doc(two), noHas), "schema");
  });
  it("sibling prev: the value before its label (Snowbasin, Sun Valley)", () => {
    const x = {
      ...EXTRACT,
      value: { path: [LABEL], sibling: { dir: "prev", tag: "span", attrs: { class: "value" } } },
    };
    assert.equal(
      mm(
        run(
          doc(`<div><span class="value">5</span><span class="label">New snow 24h</span></div>`),
          x,
        ),
      ),
      50,
    );
    fails(run(doc(block("5")), x), "schema");
  });
  it("sibling takes the one matching sibling in that direction (skips an inch cell)", () => {
    const x = {
      ...EXTRACT,
      value: {
        path: [{ tag: "p", text: "Last 24 Hours" }],
        sibling: { dir: "prev", tag: "h4", attrs: { "data-switch": "c" } },
        match: "^(.*)cm$",
      },
    };
    const item = `<div><h4 data-switch="c">3cm</h4><h4 data-switch="f">1.18in</h4><p><span>Last 24 Hours</span></p></div>`;
    assert.equal(mm(run(doc(item), x)), 30);
    fails(run(doc(item.replace('data-switch="c"', 'data-switch="x"')), x), "schema");
  });
  it("sibling missing, or only a cousin matches → schema", () => {
    fails(
      run(doc(`<div><span class="label">New snow 24h</span></div><span class="value">5</span>`)),
      "schema",
    );
    fails(
      run(doc(`<div><span class="label">New snow 24h</span><b class="value">5</b></div>`)),
      "schema",
    );
  });
  it("attr reads the attribute, not the text (data-snow-cm)", () => {
    const x = { ...EXTRACT, value: { path: [LABEL], sibling: SIB, attr: "data-snow-cm" } };
    assert.equal(
      mm(run(doc(block("1cm").replace('class="value"', 'class="value" data-snow-cm="3"')), x)),
      30,
    );
    fails(run(doc(block("3")), x), "schema");
    assert.deepEqual(
      dated(run(doc(block("3").replace('class="value"', 'class="value" data-snow-cm')), x), DAY),
      { day: DAY, missing: true, reason: "blank" },
    );
    fails(
      run(doc(block("3").replace('class="value"', 'class="value" data-snow-cm=" 3"')), x),
      "format",
    );
  });
  it("the stamp from an attribute (<time datetime>), not from its text", () => {
    const x = {
      ...EXTRACT,
      stamp: {
        path: [{ tag: "time", attrs: { "data-snow-datetime": "" } }],
        attr: "datetime",
        format: "YYYY-MM-DD[T]HH:mm",
      },
    };
    const t = (a: string) =>
      doc(block("2"), `<time ${a} data-snow-datetime>2026.11.30 7:15AM</time>`);
    assert.deepEqual(run(t('datetime="2026-11-30T07:15"'), x), {
      ok: true,
      days: [{ day: DAY, mm: 20, final: true, stamp: "2026-11-30T07:15" }],
      stamp: "2026-11-30T07:15",
    });
    fails(run(t(""), x), "date");
    fails(run(t('datetime="07:15"'), x), "date");
    fails(run(doc(block("2"), ""), x), "date");
    fails(
      run(
        doc(
          block("2"),
          `<time datetime="2026-11-30T07:15" data-snow-datetime></time><time datetime="2026-11-30T07:15" data-snow-datetime></time>`,
        ),
        x,
      ),
      "schema",
    );
  });
  it("two stamp elements → schema; a stamp element that is the wrong one ('today' clock) is never read", () => {
    fails(
      run(
        doc(block("2"), `<p class="updated">${STAMP}</p><p class="updated">2026-11-30 09:00</p>`),
      ),
      "schema",
    );
    assert.equal(mm(run(doc(`<div class="clock">2026-12-01 00:00</div>${block("2")}`))), 20);
  });
  it("stamp.match picks the stamp out of a longer text; no match → date", () => {
    const x = {
      ...EXTRACT,
      stamp: { path: STAMP_SEL, match: "^Last Updated: (.*)$", format: "YYYY-MM-DD HH:mm" },
    };
    assert.equal(mm(run(doc(block("2"), `<p class="updated">Last Updated: ${STAMP}</p>`), x)), 20);
    fails(run(doc(block("2"), `<p class="updated">Updated: ${STAMP}</p>`), x), "date");
  });
  it("anchors: each path must find exactly one element", () => {
    const x = {
      ...EXTRACT,
      anchors: [
        [{ tag: "title", text: "Test Resort" }],
        [
          { tag: "div", attrs: { class: "snow" } },
          { tag: "span", text: "New snow 24h" },
        ],
      ],
    };
    assert.equal(mm(run(doc(block("2")), x)), 20);
    fails(
      run(
        doc(block("2")).replace("<title>Test Resort</title>", "<title>Just a moment...</title>"),
        x,
      ),
      "schema",
    );
    fails(run(doc(block("2") + `<div class="snow"></div>`), x), "schema");
  });
  it("an HTML error page or a bot challenge with status 200 → schema", () => {
    fails(
      run(
        "<html><head><title>Attention Required! | Cloudflare</title></head><body>Please enable cookies.</body></html>",
      ),
      "schema",
    );
  });
});

// ---------------------------------------------------------------- real pages: values and drift

describe("html-fields@1 on the real Grand Hirafu page (300)", () => {
  const r = recorded("hirafu-report");
  const e = () => resortEntry("hirafu-report");
  const go = (raw: RawResponse = r.raw) => hf.parse(raw, e());
  const ed = (f: (t: string) => string) => go(edited(r.raw, f));
  const LBL = '<span class="p-information-ski__snow-item__label">24時間降雪</span>';
  const VAL = '<span class="p-information-ski__snow-item__value" data-snow-cm="1">1cm</span>';
  it("24時間降雪 = data-snow-cm 1 → 10 mm on 2026-12-01, stamp 2026-12-01T07:10", () => {
    assert.deepEqual(go(), {
      ok: true,
      days: [{ day: "2026-12-01", mm: 10, final: true, stamp: "2026-12-01T07:10" }],
      stamp: "2026-12-01T07:10",
    });
  });
  it("label renamed (24時間降雪 → 24時間降雪量) → schema", () => {
    fails(
      ed((t) => replaceOnce(t, LBL, LBL.replace("24時間降雪", "24時間降雪量"))),
      "schema",
    );
  });
  it("value moved before its label → schema", () => {
    fails(
      ed((t) => replaceOnce(t, `${LBL}\n\t\t\t\t\t${VAL}`, `${VAL}\n\t\t\t\t\t${LBL}`)),
      "schema",
    );
  });
  it("a second 24時間降雪 item → schema", () => {
    fails(
      ed((t) =>
        replaceOnce(t, LBL, `${LBL}${VAL}</div><div class="p-information-ski__snow-item">${LBL}`),
      ),
      "schema",
    );
  });
  it('data-snow-cm="" → missing blank; "abc" → format; "-1" → range; "12" → 120', () => {
    const v = (x: string) =>
      ed((t) => replaceOnce(t, VAL, VAL.replace('data-snow-cm="1"', `data-snow-cm="${x}"`)));
    assert.deepEqual(dated(v(""), "2026-12-01"), {
      day: "2026-12-01",
      missing: true,
      reason: "blank",
    });
    fails(v("abc"), "format");
    fails(v("-1"), "range");
    assert.equal((dated(v("12"), "2026-12-01") as { mm: number }).mm, 120);
  });
  it("the depth cells (山頂 100, 山麓 20) are never the value", () => {
    assert.equal((dated(go(), "2026-12-01") as { mm: number }).mm, 10);
  });
  it("the stamp's datetime removed → date; time-only → date; the time element gone → date", () => {
    fails(
      ed((t) =>
        replaceOnce(
          t,
          '<time datetime="2026-12-01T07:10" data-snow-datetime>',
          "<time data-snow-datetime>",
        ),
      ),
      "date",
    );
    fails(
      ed((t) => replaceOnce(t, 'datetime="2026-12-01T07:10"', 'datetime="07:10"')),
      "date",
    );
    fails(
      ed((t) =>
        replaceOnce(
          t,
          '<time datetime="2026-12-01T07:10" data-snow-datetime>2026.12.1 7:10AM</time>',
          "",
        ),
      ),
      "date",
    );
  });
  it("the 積雪状況 heading anchor renamed → schema", () => {
    fails(
      ed((t) => replaceOnce(t, "<span>積雪状況</span>", "<span>積雪</span>")),
      "schema",
    );
  });
  it("stale (49 h later) → date; read 2 h before the stamp → date (future)", () => {
    fails(go(shifted(r.raw, 49 * HOUR)), "date");
    fails(go(shifted(r.raw, -2 * HOUR)), "date");
  });
  it("the visible head text in its own format gives the same day (積雪状況 2026.12.1 7:10AM)", () => {
    const x = structuredClone(e().parser!.extract);
    x["stamp"] = {
      path: [{ tag: "div", attrs: { class: "p-information-ski__snow-head" } }],
      format: "積雪状況 YYYY.M.D h:mmA",
    };
    assert.deepEqual(hf.parse(r.raw, withExtract(e(), x)), {
      ok: true,
      days: [{ day: "2026-12-01", mm: 10, final: true, stamp: "積雪状況 2026.12.1 7:10AM" }],
      stamp: "積雪状況 2026.12.1 7:10AM",
    });
  });
});

describe("html-fields@1 on the real Sapporo Teine page (303)", () => {
  const r = recorded("teine-report");
  const e = () => resortEntry("teine-report");
  const ed = (f: (t: string) => string) => hf.parse(edited(r.raw, f), e());
  it("24時間降雪量 0cm → 0 mm on 2026-12-01, stamp 'UPDATED 2026.12.01 7:56' (<br> as a space)", () => {
    assert.deepEqual(hf.parse(r.raw, e()), {
      ok: true,
      days: [{ day: "2026-12-01", mm: 0, final: true, stamp: "UPDATED 2026.12.01 7:56" }],
      stamp: "UPDATED 2026.12.01 7:56",
    });
  });
  it("<br> removed from the stamp → date", () => {
    fails(
      ed((t) => replaceOnce(t, "UPDATED<br>", "UPDATED")),
      "date",
    );
  });
  it('"cm" alone → missing blank; "--cm" → format; "3.5cm" → 35', () => {
    const v = (x: string) =>
      ed((t) => replaceOnce(t, '<p class="num">0cm</p>', `<p class="num">${x}</p>`));
    assert.deepEqual(dated(v("cm"), "2026-12-01"), {
      day: "2026-12-01",
      missing: true,
      reason: "blank",
    });
    fails(v("--cm"), "format");
    assert.equal((dated(v("3.5cm"), "2026-12-01") as { mm: number }).mm, 35);
  });
  it("the English label anchor changed → schema; the 山頂積雪 depth (35cm) is never read", () => {
    fails(
      ed((t) => replaceOnce(t, "24 hour snowfall amount", "24h snowfall")),
      "schema",
    );
    const r2 = ed((t) => replaceOnce(t, '<p class="num">35cm</p>', '<p class="num">99cm</p>'));
    assert.equal((dated(r2, "2026-12-01") as { mm: number }).mm, 0);
  });
});

// Tomamu (302) is refused by R2b review 1 (sources.refused.yaml; tested in r2b-review1.test.ts): its stamp window
// is far from its ends_at and its value element holds the unit as a child element.

describe("html-fields@1 on the real Snowbasin page (104)", () => {
  const r = recorded("snowbasin-report");
  const e = () => resortEntry("snowbasin-report");
  const ed = (f: (t: string) => string) => hf.parse(edited(r.raw, f), e());
  it("24 hours 1” → 25 mm on 2026-11-30; the year-less 'Nov 30 6:32 AM MT' is completed", () => {
    assert.deepEqual(hf.parse(r.raw, e()), {
      ok: true,
      days: [{ day: "2026-11-30", mm: 25, final: true, stamp: "Nov 30 6:32 AM MT" }],
      stamp: "Nov 30 6:32 AM MT",
    });
  });
  it("the lifts panel stamp (Last Updated Nov 30, 7:42 AM MT) and the second widget are never read", () => {
    const r2 = ed((t) =>
      replaceOnce(t, "Last Updated Nov 30, 7:42 AM MT", "Last Updated Nov 30, 9:42 PM MT"),
    );
    assert.equal((dated(r2, "2026-11-30") as { mm: number }).mm, 25);
  });
  it("label re-cased (24 Hours) → schema; the stamp removed → date; MT → PT → schema", () => {
    fails(
      ed((t) =>
        replaceOnce(
          t,
          '<p class="mc__heading mc__h4">24 hours</p>',
          '<p class="mc__heading mc__h4">24 Hours</p>',
        ),
      ),
      "schema",
    );
    fails(
      ed((t) => replaceOnce(t, "Last Updated: Nov 30 6:32 AM MT", "")),
      "date",
    );
    fails(
      ed((t) =>
        replaceOnce(t, "Last Updated: Nov 30 6:32 AM MT", "Last Updated: Nov 30 6:32 AM PT"),
      ),
      "schema",
    );
  });
  it("read 49 h later the year-less stamp fits no year → undated (never pinned, never an error)", () => {
    undatedRes(hf.parse(shifted(r.raw, 49 * HOUR), e()), "Nov 30 6:32 AM MT");
  });
});

describe("html-fields@1 on the real Sun Valley page (114): the Bald Mountain column", () => {
  const r = recorded("sunvalley-report");
  const e = () => resortEntry("sunvalley-report");
  it("the stamp 'Nov 30, 12:47 PM MT' is an afternoon update → intraday", () => {
    intraday(hf.parse(r.raw, e()), "Nov 30, 12:47 PM MT");
  });
  it("with a stamp window that holds 12:47 the Bald Mountain value is 3” → 76 mm (not Dollar's 2”)", () => {
    const wide = withReport(e(), { stamp_window: ["00:00", "23:59"] });
    assert.deepEqual(hf.parse(r.raw, wide), {
      ok: true,
      days: [{ day: "2026-11-30", mm: 76, final: true, stamp: "Nov 30, 12:47 PM MT" }],
      stamp: "Nov 30, 12:47 PM MT",
    });
  });
  it("the same extract pointed at the Dollar tab reads 2” → 50 mm (the two columns differ)", () => {
    const wide = withReport(e(), { stamp_window: ["00:00", "23:59"] });
    const x = JSON.parse(
      JSON.stringify(e().parser!.extract).replaceAll("report-bald", "report-dollar"),
    ) as Record<string, unknown>;
    assert.equal(
      (dated(hf.parse(r.raw, withExtract(wide, x)), "2026-11-30") as { mm: number }).mm,
      50,
    );
  });
  it("without the tab step the two 24 hours cells are ambiguous → schema", () => {
    const x = structuredClone(e().parser!.extract) as {
      value: { path: unknown[] };
      stamp: { path: unknown[] };
    };
    x.value.path = x.value.path.slice(-1);
    fails(hf.parse(r.raw, withExtract(e(), x)), "schema");
  });
});

describe("html-fields@1 on the real Wolf Creek page (112)", () => {
  const r = recorded("wolfcreek-report");
  const e = () => resortEntry("wolfcreek-report");
  const ed = (f: (t: string) => string) => hf.parse(edited(r.raw, f), e());
  it('24 hours 0" → 0 mm on 2026-11-30, stamp "Nov 30, 2026 - 06:11"', () => {
    assert.deepEqual(hf.parse(r.raw, e()), {
      ok: true,
      days: [{ day: "2026-11-30", mm: 0, final: true, stamp: "Nov 30, 2026 - 06:11" }],
      stamp: "Nov 30, 2026 - 06:11",
    });
  });
  // R2b review 1: the value is the span itself (one text node); the inch mark after it is not read.
  it('the value span emptied → missing blank; "abc" → format; "6" → 152 mm; the stamp emptied → date', () => {
    const v = (x: string) =>
      ed((t) =>
        replaceOnce(
          t,
          'data-id="span-4150-29663">0</span>',
          `data-id="span-4150-29663">${x}</span>`,
        ),
      );
    assert.deepEqual(dated(v(""), "2026-11-30"), {
      day: "2026-11-30",
      missing: true,
      reason: "blank",
    });
    fails(v("abc"), "format");
    assert.equal((dated(v("6"), "2026-11-30") as { mm: number }).mm, 152);
    fails(v("<b>6</b>"), "schema");
    fails(
      ed((t) =>
        replaceOnce(
          t,
          'data-id="span-4417-29663">Nov 30, 2026 - 06:11',
          'data-id="span-4417-29663">',
        ),
      ),
      "date",
    );
  });
  it("the 24 hours label renamed → schema", () => {
    fails(
      ed((t) => replaceOnce(t, ">24 hours<", ">24 hrs<")),
      "schema",
    );
  });
  it("the 'Snowfall in the last...' anchor renamed → schema", () => {
    fails(
      ed((t) => replaceOnce(t, ">Snowfall in the last...<", ">Snowfall<")),
      "schema",
    );
  });
});

describe("html-fields@1 on the real Lake Louise page (120): Upper Mountain, not Mid", () => {
  const r = recorded("lakelouise-report");
  const e = () => resortEntry("lakelouise-report");
  const ed = (f: (t: string) => string) => hf.parse(edited(r.raw, f), e());
  /** Replace the metric (data-switch c) number of the k-th 'Last 24 Hours' item after `heading`. */
  const setCell = (heading: string, to: string) => (t: string) => {
    const h = t.indexOf(heading);
    const label = t.indexOf("Last 24 Hours", h);
    const c = t.lastIndexOf('data-switch="c"', label);
    const open = t.indexOf("<strong", c);
    const s = t.indexOf(">", open) + 1;
    const end = t.indexOf("</strong>", s);
    return t.slice(0, s) + to + t.slice(end);
  };
  it("Upper Mountain Last 24 Hours 0cm → 0 mm on 2026-11-30, stamp 'Monday, November 30, 2026 at 5:05 AM'", () => {
    assert.deepEqual(hf.parse(r.raw, e()), {
      ok: true,
      days: [
        { day: "2026-11-30", mm: 0, final: true, stamp: "Monday, November 30, 2026 at 5:05 AM" },
      ],
      stamp: "Monday, November 30, 2026 at 5:05 AM",
    });
  });
  it("the Upper cell is read (7 → 70 mm), the Mid cell is not", () => {
    assert.equal(
      (dated(ed(setCell("<b>Upper Mountain Snowfall</b>", "7")), "2026-11-30") as { mm: number })
        .mm,
      70,
    );
    assert.equal(
      (dated(ed(setCell("<b>Mid Mountain Snowfall</b>", "9")), "2026-11-30") as { mm: number }).mm,
      0,
    );
  });
  it("the metric cell's unit is anchored: Upper cm → mm → schema", () => {
    fails(
      ed((t) => {
        const h = t.indexOf("<b>Upper Mountain Snowfall</b>");
        const label = t.indexOf("Last 24 Hours", h);
        const c = t.lastIndexOf('data-switch="c"', label);
        const u = t.indexOf('<small class="small">cm</small>', c);
        return t.slice(0, u) + '<small class="small">mm</small>' + t.slice(u + 31);
      }),
      "schema",
    );
  });
  it("the inch cell is never the value", () => {
    const r2 = ed((t) => {
      const h = t.indexOf("<b>Upper Mountain Snowfall</b>");
      const label = t.indexOf("Last 24 Hours", h);
      const f = t.lastIndexOf('data-switch="f"', label);
      const s = t.indexOf(">", t.indexOf("<strong", f)) + 1;
      return t.slice(0, s) + "5.00" + t.slice(t.indexOf("</strong>", s));
    });
    assert.equal((dated(r2, "2026-11-30") as { mm: number }).mm, 0);
  });
  it("Upper Mountain Snowfall renamed → schema; the Updated: label renamed → date", () => {
    fails(
      ed((t) => replaceOnce(t, "<b>Upper Mountain Snowfall</b>", "<b>Summit Snowfall</b>")),
      "schema",
    );
    fails(
      ed((t) => t.replace(/Updated:(\s*<\/span>)/, "Last update:$1")),
      "date",
    );
  });
  it("a weekday that disagrees with the date → date", () => {
    fails(
      ed((t) =>
        replaceOnce(
          t,
          "Monday, November 30, 2026 at 5:05 AM",
          "Sunday, November 30, 2026 at 5:05 AM",
        ),
      ),
      "date",
    );
  });
});
