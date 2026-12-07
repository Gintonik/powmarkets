// One state system for a market, wherever its state shows: the home and market
// cards, the featured card, the market page header, My bets, the docs lifecycle table, and the POW Map (map.pow.markets,
// repo pow-map: src/markets.ts marketState and the .tone-* colours in src/style.css mirror this file; keep them equal).
//
// Each state has one label and one colour. The colours are spread in lightness, not only hue (green Settled YES is
// darker than orange Settled NO; slate Paused is lighter than grey Called off), and read on the navy background.

export type StateKey =
  | "opening"
  | "open"
  | "counting"
  | "paused"
  | "closed"
  | "result"
  | "challenged"
  | "settled_yes"
  | "settled_no"
  | "called_off";

export type StateTone = "blue" | "slate" | "amber" | "green" | "orange" | "grey";

/** Text colour of each tone (the band and the dot); the band behind it is the same colour at low opacity. */
export const TONE_COLOR: Readonly<Record<StateTone, string>> = {
  blue: "#63b3f4",
  slate: "#b4c0cd",
  amber: "#f8cb63",
  green: "#3fb886",
  orange: "#ffb47e",
  grey: "#8b9aab",
};

export const STATE_TONE: Readonly<Record<StateKey, StateTone>> = {
  opening: "blue",
  open: "blue",
  counting: "blue",
  paused: "slate",
  closed: "amber",
  result: "amber",
  challenged: "amber",
  settled_yes: "green",
  settled_no: "orange",
  called_off: "grey",
};

/** The short name of each state (the docs table, pins and small tags). */
export const STATE_NAME: Readonly<Record<StateKey, string>> = {
  opening: "Opening soon",
  open: "Open",
  counting: "Counting",
  paused: "Trading paused",
  closed: "Closed",
  result: "Result posted",
  challenged: "Challenged",
  settled_yes: "Settled YES",
  settled_no: "Settled NO",
  called_off: "Resolves 50/50",
};

export interface MarketStateInput {
  phase: string;
  window_start: number;
  window_end: number;
  threshold_mm: number;
  report?: { outcome?: string | null; dispute_deadline?: number | null } | null;
  /** Snow counted so far in the window (mm), or null before a real total exists. */
  soFarMm: number | null;
}

export interface MarketState {
  key: StateKey;
  tone: StateTone;
  /** The state alone: "Open", "Counting", "Result: YES". No times or amounts: those live in the bar row (the pill said "counting starts Tue" beside "Counting starts in 2d 7h"). */
  label: string;
  /** Trading has ended. */
  closed: boolean;
}

/** "3d 4h", "1h 40m", "12m". */
export function leftShort(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d >= 1) return `${d}d ${h}h`;
  if (h >= 1) return `${h}h ${m}m`;
  return `${m}m`;
}

/** The market's state now: the state only, one word or two. */
export function marketState(m: MarketStateInput, nowS: number): MarketState {
  const st = (key: StateKey, label: string): MarketState => ({
    key,
    tone: STATE_TONE[key],
    label,
    closed: !["opening", "open", "counting", "paused"].includes(key),
  });
  switch (m.phase) {
    case "settled_yes":
      return st("settled_yes", "Settled YES");
    case "settled_no":
      return st("settled_no", "Settled NO");
    case "called_off":
      return st("called_off", "Resolves 50/50");
    case "challenged":
      return st("challenged", "Challenged");
    case "result_in": {
      const o = m.report?.outcome === "Yes" ? "YES" : m.report?.outcome === "No" ? "NO" : null;
      return st("result", o ? `Result: ${o}` : "Result posted");
    }
    case "waiting":
      return st("closed", "Closed");
    case "opening":
      return st("opening", "Opening soon");
    default: {
      if (nowS >= m.window_end) return st("closed", "Closed");
      if (m.phase === "paused") return st("paused", "Trading paused");
      if (nowS < m.window_start) return st("open", "Open");
      return st("counting", "Counting");
    }
  }
}
