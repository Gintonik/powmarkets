// `jma-etrn@1` (docs/oracle.md §11.2): JMA past-weather database "daily values" pages (daily_a1.php for
// AMeDAS stations, daily_s1.php for staffed observatories), column 降雪の深さの合計 (snowfall depth total,
// cm). One page is one calendar month; the day is the JST calendar day (JMA's 日界 for snowfall is 24時).
// Markers follow JMA's legend (値欄の記号の説明): `--` no phenomenon (0); a trailing ` )` (準正常値) counts
// as a normal value; a trailing ` ]` (資料不足値) is not final and never pins; `///` and `×` are missing
// (not measured), blank is missing, `#` (withheld) is flagged; missing is never 0 (O3).
// cm to whole mm: x10, rounded down once (units.ts, exact bigint). Fail closed (§3.6, O4): any deviation
// fails ALL responses and yields no values.
import type { DayValue, EngineDef, ParseResult, Parser, RawResponse } from "../../adapter.ts";
import { parserId } from "../../parser-id.ts";
import type { SourceEntry } from "../../sources.ts";
import {
  boundedDate,
  digitsToInt,
  entryProblem,
  fail,
  isFailure,
  label,
  manualProblem,
  monthDays,
  requestWindow,
  responseProblem,
  sameExtract,
  strictMm,
} from "../common.ts";

export const ENGINE = "jma-etrn@1" as const;
export const FIELD = "降雪の深さの合計" as const;
/** Exact text from `<table id=…tablefix1…>` up to (not including) the first data row, as recorded. */
export const TABLE_HEAD: { readonly a1: string; readonly s1: string } = {
  a1: '<table id="tablefix1" class="data2_s">\n<tr class="mtx">\n<th rowspan="3" scope="col">日</th>\n<th colspan="3" scope="colgroup">降水量</th>\n<th colspan="3" scope="colgroup">気温</th>\n<th colspan="2" scope="colgroup">湿度</th>\n<th colspan="6" scope="colgroup">風向・風速</th>\n<th rowspan="3" scope="col">日照<br>時間<br>(h)</th>\n<th colspan="2" scope="colgroup">雪</th>\n</tr>\n<tr class="mtx">\n<th rowspan="2" scope="col">合計<br>(mm)</th><th rowspan="2" scope="col">最大1時間<br>(mm)</th><th rowspan="2" scope="col">最大10分間<br>(mm)</th>\n<th rowspan="2" scope="col">平均<br>(℃)</th><th rowspan="2" scope="col">最高<br>(℃)</th><th rowspan="2" scope="col">最低<br>(℃)</th>\n<th rowspan="2" scope="col">平均<br>(％)</th><th rowspan="2" scope="col">最小<br>(％)</th>\n<th rowspan="2" scope="col">平均風速<br>(m/s)</th><th colspan="2" scope="colgroup">最大</th><th colspan="2" scope="colgroup">最大瞬間</th><th rowspan="2" scope="col">最多<br>風向</th>\n<th rowspan="2" scope="col">降雪の深さの<br>合計(cm)</th><th rowspan="2" scope="col">最深積雪<br>(cm)</th>\n</tr>\n<tr class="mtx">\n<th scope="col">風速(m/s)</th><th scope="col">風向</th>\n<th scope="col">風速(m/s)</th><th scope="col">風向</th>\n</tr>\n',
  s1: '<table id=\'tablefix1\' class=\'data2_s\'>\n<tr class="mtx"><th rowspan="4" scope="col">日</th><th colspan="2" scope="colgroup">気圧(hPa)</th><th rowspan="2" colspan="3" scope="colgroup">降水量(mm)</th><th rowspan="2" colspan="3" scope="colgroup">気温(℃)</th><th rowspan="2" colspan="2" scope="colgroup">湿度(％)</th><th rowspan="2" colspan="5" scope="colgroup">風向・風速(m/s)</th><th rowspan="4" scope="col">日照<br />時間<br />(h)</th><th rowspan="2" colspan="2" scope="colgroup">雪(cm)</th><th rowspan="2" colspan="2" scope="colgroup">天気概況</th></tr>\n<tr class="mtx" scope="colgroup"><th scope="colgroup">現地</th><th colspan="1" scope="colgroup">海面</th></tr>\n<tr class="mtx"><th rowspan="2" scope="col">平均</th><th rowspan="2" scope="col">平均</th><th rowspan="2" scope="col">合計</th><th colspan="2" scope="colgroup">最大</th><th rowspan="2" scope="col">平均</th><th rowspan="2" scope="col">最高</th><th rowspan="2" scope="col">最低</th><th rowspan="2" scope="col">平均</th><th rowspan="2" scope="col">最小</th><th rowspan="2" scope="col">平均<br />風速</th><th colspan="2" scope="colgroup">最大風速</th><th colspan="2" scope="colgroup">最大瞬間風速</th><th scope="colgroup">降雪</th><th scope="colgroup">最深積雪</th><th rowspan="2" scope="col">昼<br />(06:00-18:00)</th><th rowspan="2" scope="col">夜<br />(18:00-翌日06:00)</th></tr>\n<tr class="mtx"><th scope="col">1時間</th><th scope="col">10分間</th><th scope="col">風速</th><th scope="col">風向</th><th scope="col">風速</th><th scope="col">風向</th><th scope="col">合計</th><th scope="col">値</th></tr>\n',
};
export const COLUMN: { readonly a1: 16; readonly s1: 17 } = { a1: 16, s1: 17 }; // snowfall-total <td> (0 = day)
export const CELLS: { readonly a1: 18; readonly s1: 21 } = { a1: 18, s1: 21 }; // <td> per data row

type Layout = "a1" | "s1";
const EXTRACT = { field: FIELD };
const VIEW = "https://www.data.jma.go.jp/stats/etrn/view/";
const ENDPOINT =
  /^https:\/\/www\.data\.jma\.go\.jp\/stats\/etrn\/view\/daily_(a1|s1)\.php\?prec_no=([0-9]{2})&block_no=([0-9]+)(?:&[^#]*)?$/;
const ROW_START = '<tr class="mtx" style="text-align:right;">';
const ROW_END = "</tr>";
const TITLE = /^[^<]+\u3000([0-9]{4})年([0-9]{1,2})月（日ごとの値）\u3000主な要素$/;
const PLAIN_DAY = /^[0-9]{1,2}$/;
const LINK_DAY =
  /^<div class="a_print"><a href="hourly_(a1|s1)\.php\?prec_no=([0-9]+)&block_no=([0-9]+)&year=([0-9]+)&month=([0-9]+)&day=([0-9]+)&view=p1">([0-9]+)<\/a><\/div>$/;
const TD = /<td(?: [^>]*)?>(.*?)<\/td>/y;
const MAX_REQUEST_MONTHS = 1200;
const QUERY_YEAR = /[?&]year=([0-9]{1,4})(?:&|$)/;
const QUERY_MONTH = /[?&]month=([0-9]{1,2})(?:&|$)/;
const MAX_DAYS_PER_PARSE = 40000;

interface Endpoint {
  layout: Layout;
  prec: string;
  block: string;
}

function endpointInfo(url: string): Endpoint | null {
  const m = ENDPOINT.exec(url);
  if (m === null) return null;
  const layout = m[1] === "s1" ? "s1" : "a1";
  const block = m[3] ?? "";
  if (block.length !== (layout === "a1" ? 4 : 5)) return null;
  return { layout, prec: m[2] ?? "", block };
}

type Value =
  { mm: number; final: boolean } | { missing: true; reason: "not_measured" | "blank" | "flagged" };

/** One snowfall cell per JMA's legend, or a failure. */
function snowValue(cell: string, max: number): Value | ParseResult {
  if (cell === "///" || cell === "×") return { missing: true, reason: "not_measured" };
  if (cell === "") return { missing: true, reason: "blank" };
  if (cell === "#") return { missing: true, reason: "flagged" };
  const tail = cell.slice(-2);
  const suffixed = tail === " )" || tail === " ]";
  const base = suffixed ? cell.slice(0, -2) : cell;
  const final = !suffixed; // ` )` (準正常値) and ` ]` (資料不足値) never pin
  if (base === "--") return { mm: 0, final };
  const v = strictMm(base, "cm", max);
  if (!v.ok) return fail(v.error, `snowfall cell ${JSON.stringify(cell)}: ${v.detail}`);
  return { mm: v.value, final };
}

interface Page {
  y: number;
  m: number;
  days: DayValue[];
}

function parsePage(raw: RawResponse, ep: Endpoint, max: number): Page | ParseResult {
  const http = responseProblem(raw, "text/html");
  if (http !== null) return http;
  let html: string;
  try {
    html = new TextDecoder("utf-8", { fatal: true }).decode(raw.body);
  } catch {
    return fail("schema", "body is not UTF-8");
  }

  // the title: exactly one <h3>, "<name>, ideographic space, YYYY年M月（日ごとの値）, ideographic space, 主な要素"
  if ((html.match(/<h3[\s>]/gi) ?? []).length !== 1) return fail("schema", "not exactly one <h3>");
  const h3 = /<h3[^>]*>([^<]*)<\/h3>/.exec(html);
  const title = TITLE.exec(h3?.[1] ?? "");
  if (title === null) return fail("schema", "title is not the daily main-elements view");
  const y = digitsToInt(title[1] ?? "");
  const m = digitsToInt(title[2] ?? "");
  // the page must be the month that was requested: raw.url's year and month parameters
  const ry = QUERY_YEAR.exec(raw.url);
  const rm = QUERY_MONTH.exec(raw.url);
  if (
    ry === null ||
    rm === null ||
    digitsToInt(ry[1] ?? "") !== y ||
    digitsToInt(rm[1] ?? "") !== m
  )
    return fail("schema", "title month differs from the month in the request URL");
  if (boundedDate(y, m, 1) === null) return fail("date", "title month is out of range");

  // the table head, exactly once
  const head = TABLE_HEAD[ep.layout];
  const at = html.indexOf(head);
  if (at < 0 || html.indexOf(head, at + 1) >= 0)
    return fail("schema", "table head not found exactly once");

  // the station anchor: every prec_no/block_no pair is the endpoint's, and there is one
  let anchors = 0;
  for (const a of html.matchAll(/prec_no=([0-9]*)(?:&|&amp;)block_no=([0-9]*)/g)) {
    anchors++;
    if (a[1] !== ep.prec || a[2] !== ep.block)
      return fail("schema", "page names another station than the endpoint");
  }
  if (anchors === 0) return fail("schema", "page names no station");

  // the data rows up to the next </table>
  const from = at + head.length;
  const close = html.indexOf("</table>", from);
  if (close < 0) return fail("format", "no closing </table> after the data rows");
  const lines = html.slice(from, close).split("\n");
  if (lines[lines.length - 1] === "") lines.pop();

  const n = monthDays(y, m);
  const days: DayValue[] = [];
  const want = CELLS[ep.layout];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (!line.startsWith(ROW_START) || !line.endsWith(ROW_END))
      return fail("format", `table line ${i + 1} is not a data row`);
    const inner = line.slice(ROW_START.length, line.length - ROW_END.length);
    const cells: string[] = [];
    TD.lastIndex = 0;
    for (let pos = 0; pos < inner.length; pos = TD.lastIndex) {
      const c = TD.exec(inner);
      if (c === null) return fail("format", `row ${i + 1}: malformed cells`);
      cells.push(c[1] ?? "");
    }
    if (cells.length !== want) return fail("format", `row ${i + 1}: ${cells.length} cells`);
    if (i >= n) continue; // surplus rows are reported as a date error below

    const dayCell = cells[0] ?? "";
    let day: number;
    if (PLAIN_DAY.test(dayCell)) day = digitsToInt(dayCell);
    else {
      const l = LINK_DAY.exec(dayCell);
      if (l === null || l[1] !== ep.layout) return fail("format", `row ${i + 1}: bad day cell`);
      day = digitsToInt(l[7] ?? "");
      if (
        digitsToInt(l[4] ?? "") !== y ||
        digitsToInt(l[5] ?? "") !== m ||
        digitsToInt(l[6] ?? "") !== day
      )
        return fail("date", `row ${i + 1}: day link disagrees with the row`);
    }
    if (day !== i + 1) return fail("date", `row ${i + 1}: day cell says ${day}`);

    const v = snowValue(cells[COLUMN[ep.layout]] ?? "", max);
    if ("ok" in v) return v;
    days.push({ day: label({ y, m, d: day }), ...v });
  }
  if (lines.length !== n) return fail("date", `${lines.length} rows for a month of ${n} days`);
  return { y, m, days };
}

function parseAll(src: SourceEntry, responses: RawResponse[]): ParseResult {
  if (responses.length === 0) return fail("format", "no response");
  const ep = endpointInfo(src.endpoint);
  const bad = entryProblem(src, {
    unit: "cm",
    network: "jma",
    endpoint: (u) => endpointInfo(u) !== null,
    encoding: "utf8",
    markers: { zero: ["--"], trace: [], missing: ["///"], not_final: ["]"] },
    day: (d) => d.tz === "Asia/Tokyo" && d.ends_at === "00:00" && d.label === "start",
  });
  if (bad !== null) return bad;
  if (ep === null) return fail("schema", "entry endpoint is not the pinned form");

  const days: DayValue[] = [];
  let prev = -1; // months since year 0 of the previous page
  for (const raw of responses) {
    const page = parsePage(raw, ep, src.max_daily_mm);
    if (isFailure(page)) return page;
    const idx = page.y * 12 + (page.m - 1);
    if (prev >= 0 && idx !== prev + 1)
      return fail("date", "pages are not strictly consecutive months");
    prev = idx;
    if (days.length + page.days.length > MAX_DAYS_PER_PARSE)
      return fail("date", `more than ${MAX_DAYS_PER_PARSE} days in one parse`);
    for (const d of page.days) days.push(d);
  }
  return { ok: true, days };
}

export const engine: EngineDef = {
  engine: ENGINE,
  create(extract: Record<string, unknown>): Parser {
    if (!sameExtract(extract, EXTRACT))
      throw new Error(`${ENGINE}: extract must be exactly { field: "${FIELD}" }`);
    return {
      id: parserId(ENGINE, extract),
      requests(src, from, to) {
        const [a, b] = requestWindow(from, to);
        const ep = endpointInfo(src.endpoint);
        if (ep === null) throw new Error(`${ENGINE}: endpoint is not a daily_a1/daily_s1 URL`);
        const out: { url: string }[] = [];
        let y = a.y;
        let m = a.m;
        while (y * 12 + m <= b.y * 12 + b.m) {
          if (out.length >= MAX_REQUEST_MONTHS) throw new Error(`${ENGINE}: window too long`);
          out.push({
            url: `${VIEW}daily_${ep.layout}.php?prec_no=${ep.prec}&block_no=${ep.block}&year=${String(y).padStart(4, "0")}&month=${m}&day=&view=`,
          });
          if (m === 12) {
            y++;
            m = 1;
          } else m++;
        }
        return out;
      },
      parse: parseAll,
    };
  },
};

/** The module helper; a manual entry has no reader (O23). */
export function parse(raw: RawResponse, entry: SourceEntry): ParseResult {
  return manualProblem(entry) ?? engine.create(EXTRACT).parse(entry, [raw]);
}
