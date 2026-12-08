// Canonical rules text and rules_hash (SPEC.md §6.2, docs/oracle.md §4.6, D33).
// Pure: no clock, environment, files or network. The only import is node:crypto.
// All value arithmetic is integer or bigint; time zones are resolved with Intl only to print the
// local wall clock, and the result does not depend on the process time zone.
import { createHash } from "node:crypto";

export type RulesInput = {
  marketId: bigint;
  resort: string;
  thresholdMm: number;
  windowStart: bigint;
  windowEnd: bigint;
  tz: string;
  sourceId: number;
  sourceName: string;
  sourceUrl: string;
  disputeWindowS: bigint;
  disputeBond: bigint;
  backup?: { sourceId: number; sourceName: string; sourceUrl: string };
  /** Rules v4 (docs/oracle.md §20.2): a depth-gain market; `dayBoundary` is the source's day.ends_at. */
  depth?: { dayBoundary: string };
  /** Rules v4.1 (§20.17): the per-day noise floor in mm printed in the v4 text, 10 or 20; absent = 20 (v4 as before). */
  floorMm?: 10 | 20;
  /**
   * The `disputes` line (SPEC §6.2, v0.13, docs/oracle.md §4.6.1). "stands": with no decision within the ruling
   * timeout the proposed result stands and the deposit goes to the treasury (program v0.13). Absent = the earlier
   * text (VOID and the deposit returned), byte for byte, which markets created before v0.13 carry.
   */
  disputeRule?: "stands";
};

/** Rules v4 anchor window: +- this many minutes around a day boundary (fixed in v4; a change is rules v5). */
const ANCHOR_MINUTES = 120;
const U64_MAX = (1n << 64n) - 1n;
const I64_MAX = (1n << 63n) - 1n;
const MAX_UNIX = 253402300799n; // 9999-12-31T23:59:59Z
const U32_MAX = 4294967295;

// The checks below duplicate tz.ts and text.ts (this file imports only node:crypto): change both.
const LISTED = new Map<string, string>(
  Intl.supportedValuesOf("timeZone").map((z) => [z.toLowerCase(), z]),
);
const SEGMENT = /^[A-Z][a-z0-9]*(?:[_-][A-Z][a-z0-9]*)*$/;

// Area/City zone names, used exactly as written; case variants of a real zone are refused.
function isAreaCityZone(tz: unknown): tz is string {
  if (typeof tz !== "string") return false;
  if (!/^[A-Z][A-Za-z_]+(\/[A-Za-z0-9_+-]+)+$/.test(tz) || tz.startsWith("Etc/")) return false;
  let resolved: string;
  try {
    resolved = new Intl.DateTimeFormat("en-US", { timeZone: tz }).resolvedOptions().timeZone;
  } catch {
    return false;
  }
  if (resolved !== tz && resolved.toLowerCase() === tz.toLowerCase()) return false;
  const listed = LISTED.get(tz.toLowerCase());
  if (listed !== undefined) return listed === tz;
  return tz.split("/").every((s) => SEGMENT.test(s));
}

// Cc, Cf, Co, Cn, Cs, Zl, Zp, any space other than U+0020, the Hangul fillers, the braille blank
// and the combining grapheme joiner.
const BAD_CHARS =
  /(?:(?!\u0020)\p{Zs}|[\p{Cc}\p{Cf}\p{Co}\p{Cn}\p{Cs}\p{Zl}\p{Zp}]|\u115F|\u1160|\u3164|\uFFA0|\u2800|\u034F)/u;

function fail(field: string, why: string): never {
  throw new Error(`${field}: ${why}`);
}

function checkBigint(field: string, v: unknown, min: bigint, max: bigint): bigint {
  if (typeof v !== "bigint") return fail(field, "must be a bigint");
  if (v < min || v > max) return fail(field, `must be in ${min}..${max}`);
  return v;
}

function checkId(field: string, v: unknown): number {
  if (typeof v !== "number" || !Number.isInteger(v) || v < 0 || v > 65535)
    return fail(field, "must be an integer in 0..65535");
  return v;
}

function checkText(field: string, v: unknown, maxLen: number): string {
  if (typeof v !== "string") return fail(field, "must be a string");
  if (v.length === 0) return fail(field, "must not be empty");
  if (v.normalize("NFC") !== v) return fail(field, "is not NFC");
  if (BAD_CHARS.test(v))
    return fail(field, "contains an invisible, control or unassigned character");
  if (v.startsWith(" ") || v.endsWith(" ")) return fail(field, "has leading or trailing space");
  if (Array.from(v).length > maxLen) return fail(field, `longer than ${maxLen} characters`);
  return v;
}

function checkUrl(field: string, v: unknown): string {
  const s = checkText(field, v, 300);
  if (!s.startsWith("https://") || s.length <= "https://".length)
    return fail(field, "must start with https://");
  if (/\s/u.test(s)) return fail(field, "must not contain spaces");
  const authority = s.slice("https://".length).split(/[/?#\\]/, 1)[0] ?? "";
  if (authority.includes("@")) return fail(field, "must not contain userinfo");
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return fail(field, "is not a valid URL");
  }
  if (u.username !== "" || u.password !== "") return fail(field, "must not contain userinfo");
  if (u.port !== "" && u.port !== "443") return fail(field, "must not use a port other than 443");
  const h = u.hostname.toLowerCase().replace(/\.$/, "");
  if (h.startsWith("[") || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(h))
    return fail(field, "must not use an IP address");
  if (h === "localhost" || /\.(?:localhost|local|internal)$/.test(h))
    return fail(field, "must not use a local host name");
  return s;
}

const pad = (n: bigint | number, width: number): string => String(n).padStart(width, "0");

/** Civil date of a day count since 1970-01-01 (days >= 0). Exact bigint arithmetic. */
function civil(days: bigint): { y: bigint; m: bigint; d: bigint } {
  const z = days + 719468n;
  const era = z / 146097n;
  const doe = z - era * 146097n;
  const yoe = (doe - doe / 1460n + doe / 36524n - doe / 146096n) / 365n;
  const doy = doe - (365n * yoe + yoe / 4n - yoe / 100n);
  const mp = (5n * doy + 2n) / 153n;
  const d = doy - (153n * mp + 2n) / 5n + 1n;
  const m = mp < 10n ? mp + 3n : mp - 9n;
  return { y: yoe + era * 400n + (m <= 2n ? 1n : 0n), m, d };
}

function utcStamp(sec: bigint): string {
  const { y, m, d } = civil(sec / 86400n);
  const rem = sec % 86400n;
  const hms = `${pad(rem / 3600n, 2)}:${pad((rem % 3600n) / 60n, 2)}:${pad(rem % 60n, 2)}`;
  return `${pad(y, 4)}-${pad(m, 2)}-${pad(d, 2)}T${hms}Z`;
}

/** Wall-clock time of the instant in `tz`, `YYYY-MM-DD HH:MM` (seconds dropped, not rounded). */
function localStamp(sec: bigint, tz: string, field: string): string {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    calendar: "gregory",
    numberingSystem: "latn",
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
  const p: Record<string, string> = {};
  for (const part of fmt.formatToParts(Number(sec) * 1000)) p[part.type] = part.value;
  if (Number(p["year"]) > 9999) fail(field, "local year is above 9999 in this time zone");
  const date = `${(p["year"] ?? "").padStart(4, "0")}-${p["month"]}-${p["day"]}`;
  return `${date} ${p["hour"]}:${p["minute"]}`;
}

/** True when the instant is exactly `hhmm:00` on the wall clock of `tz` (seconds checked, DST-safe). */
function isLocalBoundary(sec: bigint, tz: string, hhmm: string): boolean {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    calendar: "gregory",
    numberingSystem: "latn",
    hourCycle: "h23",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  const p: Record<string, string> = {};
  for (const part of fmt.formatToParts(Number(sec) * 1000)) p[part.type] = part.value;
  return `${p["hour"]}:${p["minute"]}` === hhmm && p["second"] === "00";
}

/** Build the canonical rules text: v4 when `depth` is set, else v2 without a backup and v3 with one (SPEC.md §6.2). */
export function buildRulesText(input: RulesInput): string {
  const marketId = checkBigint("marketId", input.marketId, 0n, U64_MAX);
  const resort = checkText("resort", input.resort, 120);
  const t = input.thresholdMm;
  if (typeof t !== "number" || !Number.isSafeInteger(t) || t < 1 || t > U32_MAX)
    fail("thresholdMm", "must be an integer in 1..4294967295");
  const windowStart = checkBigint("windowStart", input.windowStart, 0n, MAX_UNIX);
  const windowEnd = checkBigint("windowEnd", input.windowEnd, 0n, MAX_UNIX);
  if (windowEnd <= windowStart) fail("windowEnd", "must be after windowStart");
  if (!isAreaCityZone(input.tz))
    fail("tz", "must be an IANA Area/City name (not UTC, GMT or Etc/*)");
  const tz = input.tz;
  const sourceId = checkId("sourceId", input.sourceId);
  const sourceName = checkText("sourceName", input.sourceName, 200);
  const sourceUrl = checkUrl("sourceUrl", input.sourceUrl);
  const disputeWindowS = checkBigint("disputeWindowS", input.disputeWindowS, 1n, I64_MAX);
  const disputeBond = checkBigint("disputeBond", input.disputeBond, 1n, U64_MAX);

  const disputeRule: unknown = input.disputeRule;
  if (disputeRule !== undefined && disputeRule !== "stands")
    fail("disputeRule", 'must be "stands" or absent');
  const disputesLine =
    disputeRule === "stands"
      ? `disputes: anyone may dispute a proposed result within ${disputeWindowS} seconds by ` +
        `posting ${disputeBond} USDC base units; the dispute is then reviewed and decided; if no ` +
        "decision is made within 604800 seconds after the dispute, the proposed result stands and " +
        "the deposit goes to the treasury"
      : `disputes: anyone may dispute a proposed result within ${disputeWindowS} seconds by ` +
        `posting ${disputeBond} USDC base units; the admin then decides; if the admin has not ` +
        "decided within 604800 seconds after the dispute, anyone can make the market VOID and " +
        "the deposit is returned";

  const floorMm: unknown = input.floorMm ?? 20;
  if (floorMm !== 10 && floorMm !== 20) fail("floorMm", "must be 10 or 20");
  if (input.floorMm !== undefined && input.depth === undefined)
    fail("floorMm", "only for a depth-gain (v4) text");
  let dayBoundary: string | null = null;
  if (input.depth !== undefined) {
    const d: unknown = input.depth;
    if (typeof d !== "object" || d === null) fail("depth", "must be an object or absent");
    const b = (d as { dayBoundary?: unknown }).dayBoundary;
    if (typeof b !== "string" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(b))
      fail("depth.dayBoundary", "must be HH:MM (00:00-23:59)");
    dayBoundary = b;
  }

  let backupLine: string | null = null;
  if (input.backup !== undefined) {
    const b: unknown = input.backup;
    if (typeof b !== "object" || b === null) fail("backup", "must be an object or absent");
    const bo = b as NonNullable<RulesInput["backup"]>;
    const bId = checkId("backup.sourceId", bo.sourceId);
    if (bId === sourceId) fail("backup.sourceId", "must differ from sourceId");
    const bName = checkText("backup.sourceName", bo.sourceName, 200);
    const bUrl = checkUrl("backup.sourceUrl", bo.sourceUrl);
    backupLine =
      dayBoundary === null
        ? `backup_source: ${bName} (${bUrl}), source_id ${bId}; used for a day only when the source ` +
          "above has not published that day within 12 hours after its usual publication time; " +
          "values are never averaged or mixed within a day"
        : `backup_source: ${bName} (${bUrl}), source_id ${bId}; used for a day only when the station ` +
          "above has no value for that day within 12 hours after it was due; both depths of a day " +
          "always come from the same station; values are never averaged or mixed within a day";
  }

  const cm = `${Math.floor(t / 10)}.${t % 10}`;
  if (dayBoundary !== null) {
    // §20.2: both ends of the window are day boundaries of the source (local dayBoundary in tz)
    if (!isLocalBoundary(windowStart, tz, dayBoundary))
      fail("windowStart", `must be ${dayBoundary}:00 local time in ${tz} (a day boundary)`);
    if (!isLocalBoundary(windowEnd, tz, dayBoundary))
      fail("windowEnd", `must be ${dayBoundary}:00 local time in ${tz} (a day boundary)`);
    const lines4: string[] = [
      "pow.markets rules v4",
      `market_id: ${marketId}`,
      `question: Will ${resort} get at least ${cm} cm of new snow between ` +
        `${localStamp(windowStart, tz, "windowStart")} and ${localStamp(windowEnd, tz, "windowEnd")} (${tz}), ` +
        "counted as the total of the daily rises in snow depth at the station below?",
      `source_id: ${sourceId}`,
      `source: ${sourceName} (${sourceUrl})`,
    ];
    if (backupLine !== null) lines4.push(backupLine);
    lines4.push(
      `metric: daily depth rise: each day runs from ${dayBoundary} local time to ${dayBoundary} the next day; ` +
        "a day's rise is the snow depth at its end minus the snow depth at its start, counted as zero if the " +
        `depth did not rise or rose by less than ${floorMm.toString()} mm; the result is the sum of the daily rises of the window; ` +
        "falls in depth never subtract; settling, melting and wind can make this differ from the snow that fell",
      "depth_reading: the snow depth at a day boundary is the middle value of the station's valid readings " +
        `from ${ANCHOR_MINUTES} minutes before to ${ANCHOR_MINUTES} minutes after it (the lower of the two middle values when their number ` +
        "is even), each reading in whole millimetres rounded down; readings from -50 mm to 0 mm count as 0; " +
        "it needs at least 3 valid readings, at least half of them within 100 mm of the middle value; " +
        "otherwise that boundary has no depth",
      "broken_data: a day has no value if either of its depths is missing or if its rise is more than " +
        "1000 mm; a day without a value never counts as zero",
      `window_utc: ${utcStamp(windowStart)} to ${utcStamp(windowEnd)}`,
      `time_zone: ${tz}`,
      `threshold_mm: ${t}`,
      "rounding: YES if the sum of the daily rises in whole millimetres is at least threshold_mm",
      "early_yes: the market resolves YES as soon as the daily rises recorded so far reach the threshold",
      "finality: otherwise it resolves only after every day of the window has a value; for each day boundary " +
        "the first readings we saved count and later corrections by the station are ignored",
      "void: if some day of the window has no value 72 hours after the window end and the threshold was not " +
        "reached, the market resolves 50/50 (VOID): each YES and each NO share pays 0.5 USDC",
      disputesLine,
    );
    return `${lines4.join("\n")}\n`;
  }
  const lines: string[] = [
    backupLine === null ? "pow.markets rules v2" : "pow.markets rules v3",
    `market_id: ${marketId}`,
    `question: Will ${resort} get at least ${cm} cm of new snow between ` +
      `${localStamp(windowStart, tz, "windowStart")} and ${localStamp(windowEnd, tz, "windowEnd")} (${tz})?`,
    `source_id: ${sourceId}`,
    `source: ${sourceName} (${sourceUrl})`,
  ];
  if (backupLine !== null) lines.push(backupLine);
  lines.push(
    "metric: sum of the daily new-snow values published by the source for each day of the " +
      "window; snow-depth changes are not used",
    `window_utc: ${utcStamp(windowStart)} to ${utcStamp(windowEnd)}`,
    `time_zone: ${tz}`,
    `threshold_mm: ${t}`,
    "rounding: each daily value is converted to whole millimetres, rounding down; YES if the " +
      "sum is at least threshold_mm",
    "early_yes: the market resolves YES as soon as the values published for the window reach " +
      "the threshold",
    "finality: otherwise it resolves only after the source has published every day of the " +
      "window; the first complete publication counts and later corrections are ignored",
    "void: if the source has not published the whole window within 72 hours after the window " +
      "end, the market is VOID and each YES and each NO pays 0.5 USDC",
    disputesLine,
  );
  return `${lines.join("\n")}\n`;
}

/** SHA-256 of the UTF-8 bytes of the rules text (32 bytes, a fresh array). */
export function rulesHash(text: string): Uint8Array {
  return new Uint8Array(createHash("sha256").update(text, "utf8").digest());
}

/** The `{resort}` text of a D21 station market (docs/oracle.md §3.1 rule 5), at most 120 characters. */
export function d21Resort(resort: string, stationName: string): string {
  checkText("resort", resort, 120);
  checkText("stationName", stationName, 120);
  const text = `${resort} (${stationName}, valley measurement)`;
  if (Array.from(text).length > 120) fail("resort", "longer than 120 characters");
  return text;
}

/** The `{resort}` text of a v4 depth-gain market (docs/oracle.md §20.2), at most 120 characters. */
export function depthResort(resort: string, stationName: string, elevationM: number): string {
  checkText("resort", resort, 120);
  checkText("stationName", stationName, 120);
  if (
    typeof elevationM !== "number" ||
    !Number.isInteger(elevationM) ||
    elevationM < -500 ||
    elevationM > 9000
  )
    fail("elevationM", "must be an integer in -500..9000");
  const text = `${resort} (${stationName}, ${elevationM} m, snow-depth station)`;
  if (Array.from(text).length > 120) fail("resort", "longer than 120 characters");
  return text;
}
