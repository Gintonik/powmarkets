// "Snow so far" text (docs/webapp.md §3.7, W17): never empty, always names the settlement source, never
// presented as the settlement number. Feed and PowScout numbers are display-only.
import { nb } from "../client/time.ts";
import { snowLabel, type UnitsHint } from "./units.ts";
import type { SnowSoFar } from "./api-types.ts";

export type { SnowStatus, SnowSoFar } from "./api-types.ts";

export interface SnowCtx {
  shortName: string | null;
  sourceName: string;
  tz: string;
  hint: UnitsHint | null;
  nowS: number;
  reportValueMm: number | null;
  /** With phase "called_off" no result value is ever shown. */
  phase?: string;
  report?: object | null;
  dispute?: object | null;
  /** First window day the feed lacks ("YYYY-MM-DD"), when known. */
  missingDay?: string | null;
  /** Unix seconds when the window opens; before then there is nothing to read yet. */
  windowStart?: number | null;
  /** Depth-gain market: the numbers are daily depth rises read at a station. */
  depth?: boolean;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "2026-12-03" -> "Dec 3"; anything else is shown as given. */
function dayText(day: string): string {
  const m = /^\d{4}-(\d{2})-(\d{2})$/.exec(day);
  if (!m) return day;
  const mon = MONTHS[Number(m[1]) - 1];
  return mon ? `${mon} ${Number(m[2])}` : day;
}

/** "Fri, Dec 4" in the source's zone (UTC when the zone is unknown). */
function dayWithWeekday(unix: number, tz: string): string {
  const fmt = (zone: string) =>
    new Intl.DateTimeFormat("en-US", { timeZone: zone, weekday: "short", month: "short", day: "numeric" }).format(new Date(unix * 1000));
  try {
    return fmt(tz);
  } catch {
    return fmt("UTC");
  }
}

/** HH:MM (24 h) in the source's time zone; UTC when the zone is unknown. */
function clock(unix: number, tz: string): string {
  const fmt = (zone: string) =>
    new Intl.DateTimeFormat("en-GB", {
      timeZone: zone,
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).format(new Date(unix * 1000));
  try {
    return fmt(tz);
  } catch {
    return `${fmt("UTC")} UTC`;
  }
}

/** Called off (§13 ruling 3): never a result value; says why, and that it resolves 50/50 (each share pays 50¢). */
export function calledOffText(
  m: { report: object | null; dispute: object | null },
  sourceName: string,
  missingDay: string | null,
): string {
  if (m.dispute !== null)
    return "The challenge wasn't decided in time, so the market was called off. Called off: resolves 50/50. Each YES and NO share pays 50¢.";
  const day = missingDay ? dayText(missingDay) : "every day";
  return `${sourceName} never reported ${day}, so nobody can say what the total was. Called off: resolves 50/50. Each YES and NO share pays 50¢.`;
}

export function snowSoFarText(
  s: SnowSoFar,
  ctx: SnowCtx,
): { main: string; secondary: string | null; live: boolean } {
  const src = ctx.sourceName || s.source_name || "";
  const label = (mm: number) => snowLabel(mm, ctx.hint);
  const notFinal = s.settles_by_hand
    ? "Not the final number."
    : "Not the final number: the result comes from the checkers.";

  const reportedLine = (): string => {
    const parts: string[] = [];
    if (s.window_total_mm !== null)
      parts.push(`${ctx.depth ? "Depth gain so far" : "Reported so far"}: ${label(s.window_total_mm)}${src ? ` · ${src}` : ""}.`);
    if (s.latest && ctx.depth) {
      parts.push(`Latest reading: ${s.latest.value_text} depth.`);
    } else if (s.latest) {
      const l = s.latest;
      const stamp = l.stamp_as_printed ? `, page updated ${l.stamp_as_printed}` : "";
      const lock = l.not_locked ? " (not locked yet)" : "";
      parts.push(`Latest report: ${l.value_text} for ${dayText(l.day)}${stamp}${lock}.`);
    }
    if (parts.length === 0) parts.push(src ? `Reported so far: ${src}.` : "No report yet.");
    return parts.join(" ");
  };

  let main: string;
  let live = false;
  if (ctx.phase === "called_off") {
    return {
      main: calledOffText(
        { report: ctx.report ?? null, dispute: ctx.dispute ?? null },
        src,
        ctx.missingDay ?? null,
      ),
      secondary: null,
      live: false,
    };
  }
  // Before the window opens there is nothing to count yet: say when it opens, whatever the feed holds
  // (a pre-window "0 cm" would read like a result).
  if (ctx.windowStart != null && ctx.nowS < ctx.windowStart && s.status !== "settled") {
    return {
      main: ctx.depth
        ? `Window opens ${nb(dayWithWeekday(ctx.windowStart, ctx.tz))}. The first station reading is at the window start.`
        : `Window opens ${nb(dayWithWeekday(ctx.windowStart, ctx.tz))}. Snow reports start then.`,
      secondary: null,
      live: false,
    };
  }
  switch (s.status) {
    case "reported": {
      let line = reportedLine();
      if (s.feed_generated_at !== null && ctx.nowS - s.feed_generated_at > 20 * 60)
        line += ` Last checked ${clock(s.feed_generated_at, ctx.tz)} local.`;
      main = `${line} ${notFinal}`;
      live = s.is_live;
      break;
    }
    case "waiting_first_report": {
      main = ctx.depth
        ? `No reading yet. The market settles from ${src}.`
        : s.usual_update_local
          ? `Waiting for first report — ${ctx.shortName ?? "the resort"} usually updates ~${s.usual_update_local} local`
          : "Waiting for the resort's first report.";
      break;
    }
    case "feed_stale": {
      const age =
        s.feed_generated_at === null
          ? null
          : Math.max(1, Math.floor((ctx.nowS - s.feed_generated_at) / 3600));
      const lead =
        age === null
          ? `Our copy of the ${ctx.depth ? "station's readings" : "resort's report"} is out of date.`
          : `Our copy of the ${ctx.depth ? "station's readings" : "resort's report"} is ${age} h old.`;
      const hasNumbers = s.window_total_mm !== null || s.latest !== null;
      main = hasNumbers ? `${lead} ${reportedLine()} ${notFinal}` : lead;
      break;
    }
    case "feed_unavailable": {
      main = ctx.depth
        ? `No reading yet. The market settles from ${src}.`
        : `No report from the resort yet. The market settles from ${src}.`;
      break;
    }
    case "settled": {
      main =
        ctx.reportValueMm !== null
          ? `Result: ${label(ctx.reportValueMm)} · ${src}`
          : calledOffText({ report: null, dispute: null }, src, null);
      break;
    }
    default: {
      main = ctx.depth
        ? `No reading yet. The market settles from ${src}.`
        : `No report from the resort yet. The market settles from ${src}.`;
    }
  }

  const secondary =
    s.status !== "settled" && s.powscout
      ? `PowScout says: ${label(s.powscout.value_mm)} · ${clock(s.powscout.stamp, ctx.tz)}`
      : null;
  return { main, secondary, live };
}
