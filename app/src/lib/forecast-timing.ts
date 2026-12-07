// "More snow: from Tue evening, heaviest Wed". Computed only from the per-model forecast the
// "Forecast for the window" chart uses (models[].cumulative_cm at steps[]), never hand-written. Display only: it never
// touches settlement. Shown before and during the window, hidden after it.
//
// The rule, on each model's 3-hour increments (the data comes in 3-hour steps, whole cm):
// - a model "shows snow" in a 3-hour block when it adds at least 1 cm there (about 0.3 cm an hour; 1 cm is the data's
//   own resolution). A model counts towards the timing only if it has at least 2 cm in the rest of the window, so a
//   1 cm trickle at the end is not read as a model "starting" then;
// - "from" is the first block from now in which at least 2 models show snow. No such block: "little expected before
//   close" when no model has 2 cm, "models disagree" when one does but no second model shows snow with it;
// - the counting models' own start blocks more than 12 h apart: a range ("Tue night – Wed morning"); more than 48 h
//   apart: "models disagree on timing";
// - "heaviest" is the 6-hour block (two steps) with the most snow in the median of the models: its day ("heaviest
//   Wed"), or only its part of the day when that is the start day ("snow from Tue morning, heaviest evening").
// Parts of the day, local time: morning 05–11, afternoon 11–17, evening 17–21, night 21–05 (00–05 is the night
// before: "Tue night" runs into Wednesday morning).

export interface TimingModel {
  model: string;
  cumulative_cm: readonly number[];
}

export interface TimingInput {
  models: readonly TimingModel[];
  /** The end of each 3-hour block, unix seconds (the forecast route's steps). */
  steps: readonly number[];
  tz: string;
  nowS: number;
  windowEnd: number;
}

const STEP_S = 3 * 3600;
const SHOWS_CM = 1;
const COUNTS_CM = 2;
const SPREAD_RANGE_S = 12 * 3600;
const SPREAD_GIVE_UP_S = 48 * 3600;

function local(unixS: number, tz: string): { day: string; hour: number } {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: tz, weekday: "short", hour: "numeric", hourCycle: "h23" }).formatToParts(
    new Date(unixS * 1000),
  );
  const day = parts.find((p) => p.type === "weekday")?.value ?? "";
  const hour = Number(parts.find((p) => p.type === "hour")?.value ?? "0") % 24;
  return { day, hour };
}

/** "Tue evening", "Tue night" (also for 00–05 on Wednesday), "Wed morning". */
export function partOfDay(unixS: number, tz: string): { day: string; part: string; label: string } {
  let { day, hour } = local(unixS, tz);
  if (hour < 5) day = local(unixS - 6 * 3600, tz).day; // the small hours belong to the night before
  const part = hour >= 5 && hour < 11 ? "morning" : hour >= 11 && hour < 17 ? "afternoon" : hour >= 17 && hour < 21 ? "evening" : "night";
  return { day, part, label: `${day} ${part}` };
}

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  const n = s.length;
  return n === 0 ? 0 : n % 2 ? (s[(n - 1) / 2] as number) : ((s[n / 2 - 1] as number) + (s[n / 2] as number)) / 2;
};

/** The line, or null when there is nothing to say (after the window, or no usable forecast). */
export function forecastTiming(x: TimingInput): string | null {
  const { steps, tz, nowS } = x;
  if (nowS >= x.windowEnd || steps.length === 0) return null;
  const models = x.models.filter((m) => m.cumulative_cm.length === steps.length && m.cumulative_cm.every((v) => Number.isFinite(v)));
  if (models.length === 0) return null;
  // 3-hour increments per model (never negative), for the blocks that still end after now
  const inc = models.map((m) => m.cumulative_cm.map((v, i) => Math.max(0, v - (i === 0 ? 0 : (m.cumulative_cm[i - 1] as number)))));
  const live = steps.map((t, i) => i).filter((i) => (steps[i] as number) > nowS);
  if (live.length === 0) return null;
  const counting = inc.filter((row) => live.reduce((s, i) => s + (row[i] as number), 0) >= COUNTS_CM);
  const shows = (row: number[], i: number) => (row[i] as number) >= SHOWS_CM;
  const from = live.find((i) => counting.filter((row) => shows(row, i)).length >= 2);
  if (from === undefined) return counting.length > 0 ? "More snow: models disagree" : "More snow: little expected before close";

  const blockStart = (i: number) => (steps[i] as number) - STEP_S;
  const startOf = (i: number) => Math.max(nowS, blockStart(i));
  const starts = counting.map((row) => live.find((i) => shows(row, i))).filter((i): i is number => i !== undefined);
  const spread = starts.length ? blockStart(Math.max(...starts)) - blockStart(Math.min(...starts)) : 0;

  // heaviest 6 hours of the median
  const med = steps.map((_, i) => median(inc.map((row) => row[i] as number)));
  let best = -1;
  let bestSum = 0;
  for (let k = 0; k < live.length; k++) {
    const i = live[k] as number;
    const j = live[k + 1];
    const sum = (med[i] as number) + (j === i + 1 ? (med[j] as number) : 0);
    if (sum > bestSum) {
      bestSum = sum;
      best = i;
    }
  }
  const heavy = best >= 0 && bestSum >= SHOWS_CM ? partOfDay(blockStart(best) + STEP_S, tz) : null;

  const nowSnowing = blockStart(from) <= nowS;
  const fromPart = partOfDay(startOf(from), tz);
  let when: string;
  if (spread > SPREAD_GIVE_UP_S) return "More snow: models disagree on timing";
  if (spread > SPREAD_RANGE_S) {
    const a = partOfDay(startOf(Math.min(...starts)), tz).label;
    const b = partOfDay(startOf(Math.max(...starts)), tz).label;
    when = a === b ? `from ${a}` : `${a} – ${b}`;
  } else {
    when = nowSnowing ? "falling now" : `from ${fromPart.label}`;
  }
  if (!heavy) return `More snow: ${when}`;
  // same day as the start: just the part ("heaviest evening"), so the line fits on a phone
  const heavyWord = heavy.day === fromPart.day && spread <= SPREAD_RANGE_S ? heavy.part : heavy.day;
  return `More snow: ${when}, heaviest ${heavyWord}`;
}
