// Strict reader of the SPEC §6.3 / docs/oracle.md §4.3 observation text (POWOBS/1, /2 and /3; docs/oracle.md §20.14.5). Anything that
// is not exactly the canonical form is refused: no CR, no spaces, no leading zeros, ascending days, final LF.
export const SERIES_MAX_BYTES = 4096;

export interface SeriesDay {
  day: string;
  mm: number;
  sourceId: number;
  /** Format 3 only: the anchor depths behind the day (null for formats 1 and 2). */
  startMm: number | null;
  endMm: number | null;
}
export interface SeriesView {
  format: 1 | 2 | 3;
  sourceId: number;
  rulesHashHex: string;
  days: SeriesDay[];
  sumMm: number;
}

const U32_MAX = 4_294_967_295;
const DAY = "(\\d{4}-\\d{2}-\\d{2})";
const MM = "(0|[1-9][0-9]{0,9})";
const SRC = "(0|[1-9][0-9]{0,4})";
const LINE1 = new RegExp(`^${DAY},${MM}$`);
const LINE2 = new RegExp(`^${DAY},${MM},${SRC}$`);
const DEPTH = "(0|[1-9][0-9]{0,4})";
const LINE3 = new RegExp(`^${DAY},${MM},${SRC},${DEPTH},${DEPTH}$`);
const DEPTH_MAX = 20_000;
const GAIN_MAX = 1000;
const GAIN_FLOOR = 20; // rules v4; v4.1 states `floor_mm=10` (docs/oracle.md §20.17)
const GAIN_FLOOR_V41 = 10;
const SOURCE_LINE = new RegExp(`^source_id=${SRC}$`);
const RULES_LINE = /^rules_hash=([0-9a-f]{64})$/;

function nextDay(s: string): string {
  const t = new Date(
    Date.UTC(Number(s.slice(0, 4)), Number(s.slice(5, 7)) - 1, Number(s.slice(8, 10)) + 1),
  );
  return t.toISOString().slice(0, 10);
}

function realDay(s: string): boolean {
  const y = Number(s.slice(0, 4));
  const m = Number(s.slice(5, 7));
  const d = Number(s.slice(8, 10));
  if (y < 1970) return false;
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
}

export function parseSeries(text: unknown): SeriesView | null {
  if (typeof text !== "string") return null;
  if (Buffer.byteLength(text, "utf8") > SERIES_MAX_BYTES) return null;
  if (!text.endsWith("\n") || text.includes("\r")) return null;
  const lines = text.slice(0, -1).split("\n");
  if (lines.length < 4) return null; // header, source_id, rules_hash, at least one day
  const head = lines[0];
  const format = head === "POWOBS/1" ? 1 : head === "POWOBS/2" ? 2 : head === "POWOBS/3" ? 3 : 0;
  if (format === 0) return null;
  const s = SOURCE_LINE.exec(lines[1] ?? "");
  const r = RULES_LINE.exec(lines[2] ?? "");
  if (s === null || r === null) return null;
  const sourceId = Number(s[1]);
  if (sourceId > 0xffff) return null;
  const days: SeriesDay[] = [];
  let sum = 0;
  // POWOBS/3 only: an optional `floor_mm=10` line right after rules_hash; any other value is refused below
  // (it is not a day line). Absent means the v4 floor of 20.
  const hasFloor = format === 3 && lines[3] === "floor_mm=10";
  const floor = hasFloor ? GAIN_FLOOR_V41 : GAIN_FLOOR;
  const first = hasFloor ? 4 : 3;
  if (lines.length <= first) return null;
  for (const line of lines.slice(first)) {
    const m = (format === 1 ? LINE1 : format === 2 ? LINE2 : LINE3).exec(line);
    if (m === null) return null;
    const day = m[1] ?? "";
    const mm = Number(m[2]);
    const src = format === 1 ? sourceId : Number(m[3]);
    if (!realDay(day) || mm > U32_MAX || src > 0xffff) return null;
    let startMm: number | null = null;
    let endMm: number | null = null;
    if (format === 3) {
      startMm = Number(m[4]);
      endMm = Number(m[5]);
      if (src !== sourceId) return null; // v4 has no backup (R10)
      if (startMm > DEPTH_MAX || endMm > DEPTH_MAX) return null;
      const g = Math.max(0, endMm - startMm);
      if (g > GAIN_MAX || mm !== (g >= floor ? g : 0)) return null; // D46, O37, O39
    }
    const prev = days[days.length - 1];
    if (prev !== undefined && prev.day >= day) return null; // strictly ascending
    // O39: on consecutive calendar dates the earlier end depth is the later start depth.
    if (format === 3 && prev !== undefined && nextDay(prev.day) === day && prev.endMm !== startMm)
      return null;
    days.push({ day, mm, sourceId: src, startMm, endMm });
    sum += mm;
  }
  if (!Number.isSafeInteger(sum)) return null;
  return { format, sourceId, rulesHashHex: r[1] ?? "", days, sumMm: sum };
}
