// Shared inputs for the milestone C checker tests (TEST-CONTRACT.md "Milestone C"; docs/oracle.md §3.4, §3.5,
// §4.1–§4.7, §5, §13.3). Snapshot sequences replay the REAL recordings of test/fixtures/sources/** with their
// date/value text edited in memory, archived by archive.ts and parsed by the released engines (parserFor), so a
// pin always comes from bytes a parser really read. Clocks are injected; nothing touches the network.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parserFor, type ParseResult, type RawResponse } from "../../src/adapter.ts";
import { openArchive, type Archive } from "../../src/archive.ts";
import type { SourceEntry } from "../../src/sources.ts";
import { MS_FIXTURES, davEntry, rawResponse, sha256hex, zerEntry } from "./readers.ts";
import { recorded, replaceOnce, resortEntry, synthetic, testResort } from "./readers-r2b.ts";
import { makeTmpDir } from "./tmp.ts";

export const MINUTE = 60_000;
export const HOUR = 3_600_000;
export const DAY = 86_400_000;

/** Date.UTC with a 1-based month. */
export const utc = (y: number, mo: number, d: number, h = 0, mi = 0, s = 0): number =>
  Date.UTC(y, mo - 1, d, h, mi, s);
/** ms → bigint seconds (exact; throws on a fractional second). */
export const sec = (ms: number): bigint => {
  if (ms % 1000 !== 0) throw new Error(`not a whole second: ${ms}`);
  return BigInt(ms / 1000);
};

/** A fresh archive in a temp state dir. */
export function freshArchive(): { stateDir: string; archive: Archive } {
  const stateDir = makeTmpDir("pow-checker");
  return { stateDir, archive: openArchive(stateDir) };
}

/** Archive, then parse, one snapshot exactly as a signer does (§3.5 "archive before parse"). */
export function snap(
  archive: Archive,
  src: SourceEntry,
  raw: RawResponse,
  opts: { slot_ms?: number; clock_ok?: boolean } = {},
): { id: number; result: ParseResult } {
  // §4.8: every fetch row stores its scheduled slot instant and the clock check at fetch time. By default the
  // slot is the fetch time and the clock check passed.
  const id = archive.recordFetch({
    source_id: src.id,
    response: raw,
    slot_ms: opts.slot_ms ?? raw.fetched_at_ms,
    clock_ok: opts.clock_ok ?? true,
  });
  const parser = parserFor(src);
  if (!parser) throw new Error("snap: no parser (manual entry)");
  const result = parser.parse(src, [raw]);
  const stamp = result.ok && typeof result.stamp === "string" ? result.stamp : null;
  archive.setParse(id, result, stamp);
  return { id, result };
}

/**
 * The same response seen again `ms` later (default 15 min): the confirming snapshot a rolling resort report needs
 * before it pins (§4.8: two consecutive equal (stamp, value) snapshots at least 10 min apart).
 */
export const again = (raw: RawResponse, ms = 15 * 60_000): RawResponse => ({
  ...raw,
  fetched_at_ms: raw.fetched_at_ms + ms,
});

/** A fixed 32-byte rules hash 00 01 02 … 1f (its hex is easy to read in goldens). */
export const RULES_HASH = Uint8Array.from({ length: 32 }, (_, i) => i);
export const RULES_HEX = "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f";

// ---------------------------------------------------------------------------------------------------------
// MeteoSwiss Zermatt (ZER, id 200): the real ogd-nime_zer_d_recent.csv, cut after one date. Day D covers
// [D 06:00Z, D+1 06:00Z) (label start), publish_lag_min 150, so D is pinnable from D+1 08:30Z.
// Real values (cm): 17.11 → 1, 18.11 → 2, 19.11 → 10, 20.11 → 6, 21.11 → 0, 22.11 → 0, 24.11 → 1.
// ---------------------------------------------------------------------------------------------------------
const ZER_LINES: string[] = (() => {
  const text = readFileSync(join(MS_FIXTURES, "ogd-nime_zer_d_recent.csv"), "latin1");
  if (!text.endsWith("\r\n")) throw new Error("ZER fixture: expected CRLF line ends");
  return text.slice(0, -2).split("\r\n");
})();

/**
 * The real ZER file as it stood when `lastDate` (DD.MM.YYYY) was its newest row, fetched at `fetchedAt`.
 * `hns` replaces the hns000d0 cell (cm text, "" = blank/missing) of the named rows (when inside the cut).
 */
export function zerSnapshot(
  lastDate: string,
  fetchedAt: number,
  hns: Record<string, string> = {},
): RawResponse {
  const end = ZER_LINES.findIndex((l) => l.startsWith(`ZER;${lastDate} 00:00;`));
  if (end < 0) throw new Error(`ZER fixture has no row ${lastDate}`);
  const lines = ZER_LINES.slice(0, end + 1).map((l) => {
    const cells = l.split(";");
    const date = cells[1]?.slice(0, 10) ?? "";
    if (cells[0] === "ZER" && date in hns) {
      cells[3] = hns[date]!;
      return cells.join(";");
    }
    return l;
  });
  // An edit of a row after the cut is simply not shown yet; an edit of a date the file never had is a test bug.
  for (const d of Object.keys(hns))
    if (!ZER_LINES.some((l) => l.startsWith(`ZER;${d} 00:00;`)))
      throw new Error(`the ZER fixture has no row ${d}`);
  return rawResponse(lines.map((l) => l + "\r\n").join(""), { fetched_at_ms: fetchedAt });
}

/** ZER (id 200) as an automatic enabled entry (the R1 helper). */
export const zer = (over: Partial<SourceEntry> = {}): SourceEntry => zerEntry(over);

/**
 * A backup for ZER (D22): the Davos DAV station entry made a same-resort backup (id 202, same `day`, history).
 * Its snapshots are synthetic ogd-nime CSVs (station DAV) built with the R1 helpers.
 */
export const zerBackup = (over: Partial<SourceEntry> = {}): SourceEntry =>
  davEntry({ resort: "Zermatt", backup_id: null, ...over });

export function davSnapshot(rows: [string, string][], fetchedAt: number): RawResponse {
  const header = "station_abbr;reference_timestamp;rre150d0;hns000d0;hto000d0";
  const body = [header, ...rows.map(([d, h]) => `DAV;${d} 00:00;0;${h};0`)]
    .map((l) => l + "\r\n")
    .join("");
  return rawResponse(body, {
    fetched_at_ms: fetchedAt,
    url: "https://data.geo.admin.ch/ch.meteoschweiz.ogd-nime/dav/ogd-nime_dav_d_recent.csv",
  });
}

// ---------------------------------------------------------------------------------------------------------
// Snowbird (id 101, text-regex@1, America/Denver, day ends 05:30 `end`, stamp window 04:30–11:00, inches):
// the real 2026-11-30 page with its "Published Date:" and "24 Hour Total:" lines edited.
// ---------------------------------------------------------------------------------------------------------
export const snowbird = (over: Partial<SourceEntry> = {}): SourceEntry =>
  resortEntry("snowbird-report", over);

export function snowbirdSnapshot(
  published: string,
  inches: string,
  fetchedAt: number,
): RawResponse {
  const rec = recorded("snowbird-report").raw;
  let text = Buffer.from(rec.body).toString("utf8");
  text = replaceOnce(text, "Published Date: 2026-11-30 05:30:00", `Published Date: ${published}`);
  text = replaceOnce(text, "24 Hour Total: 0 inches", `24 Hour Total: ${inches} inches`);
  const body = new Uint8Array(Buffer.from(text, "utf8"));
  return { ...rec, body, body_sha256: sha256hex(body), fetched_at_ms: fetchedAt };
}

// ---------------------------------------------------------------------------------------------------------
// Whistler (id 117, json-path@1 `FR.snowReportData = `, America/Vancouver, day ends 04:00 `end`, stamp window
// 03:00–11:00, inches). The real recording (23:23:28Z, stamp "Updated November 30, 2026 at 2:01 PM PST",
// 1 in) is the afternoon rewrite: intraday.
// ---------------------------------------------------------------------------------------------------------
export const whistler = (over: Partial<SourceEntry> = {}): SourceEntry =>
  resortEntry("whistler-report", over);
export const WHISTLER_REC = (): RawResponse => recorded("whistler-report").raw;

export function whistlerSnapshot(updated: string, inches: string, fetchedAt: number): RawResponse {
  const rec = WHISTLER_REC();
  let text = Buffer.from(rec.body).toString("utf8");
  const stampFrom = '"LastUpdatedText":"Updated November 30, 2026 at 2:01 PM PST"';
  if (updated !== "November 30, 2026 at 2:01 PM PST")
    text = replaceOnce(text, stampFrom, `"LastUpdatedText":"Updated ${updated}"`);
  if (inches !== "1")
    text = replaceOnce(
      text,
      '"TwentyFourHourSnowfall":{"Inches":"1"',
      `"TwentyFourHourSnowfall":{"Inches":"${inches}"`,
    );
  const body = new Uint8Array(Buffer.from(text, "utf8"));
  return { ...rec, body, body_sha256: sha256hex(body), fetched_at_ms: fetchedAt };
}

// ---------------------------------------------------------------------------------------------------------
// Alta (id 100, json-path@1 series of dated rows, day 00:00 `start` America/Denver, publish_lag_min 540):
// the real page (rows 2026-10-11 … 2026-11-29; 28 Nov 4 in → 101 mm, 29 Nov 0) fetched at another time.
// ---------------------------------------------------------------------------------------------------------
export const alta = (over: Partial<SourceEntry> = {}): SourceEntry =>
  resortEntry("alta-report", over);
export const altaSnapshot = (fetchedAt: number): RawResponse => ({
  ...recorded("alta-report").raw,
  fetched_at_ms: fetchedAt,
});

// ---------------------------------------------------------------------------------------------------------
// A date-only resort (D20): the synthetic text-regex entry (id 900, America/Denver, cm, day ends 06:00 `end`)
// with `report.stamp_kind: date-only` and a printed date such as "December 1, 2026".
// ---------------------------------------------------------------------------------------------------------
export const DATE_ONLY_EXTRACT = {
  value: { pattern: "^New snow 24h: (\\S{1,9}) cm$" },
  stamp: { pattern: "^Report date: (.*)$", format: "MMMM D, YYYY" },
  anchors: ["Test Resort snow report"],
};

export function dateOnlyResort(over: Partial<SourceEntry> = {}): SourceEntry {
  const e = testResort("text-regex@1", DATE_ONLY_EXTRACT, { status: "enabled", ...over });
  e.report = { field: "value", stamp: "stamp", tz: "America/Denver", stamp_kind: "date-only" };
  return e;
}

export function dateOnlySnapshot(printed: string, cm: string, fetchedAt: number): RawResponse {
  const body = `Test Resort snow report\nNew snow 24h: ${cm} cm\nReport date: ${printed}\n`;
  return synthetic(body, "text/plain; charset=utf-8", { fetched_at_ms: fetchedAt });
}
