// The oracle's pure modules, imported (never copied): docs/webapp.md §3.3. They are loaded once at
// module load. If one is missing (the oracle code has not landed it yet), the error is kept and
// any use refuses with RefusalError("config"), so the rest of pow-web still loads and start-up
// refuses cleanly instead of crashing at import time.
//
// Signatures exactly as in oracle/TEST-CONTRACT.md "batch 2, part 1":
//   rules-input.ts  matchRules(market, entry, backup) → { version, text } | null (the signers' own match:
//                 v2/v3 for new snow, v4 for depth gain, oracle.md §4.6, §20.2; it imports rules.ts itself)
//   display.ts  loadDisplay(path, { sources: ReadonlySet<number> })
//                 → Map<number, DisplayEntry>   (regions are free labels, oracle.md §20.12)
//   sources.ts  loadSources(sourcesPath, lockPath) → Map<number, SourceEntry>
//   days.ts     windowDays(day: MeasuringDay, windowStart: bigint, windowEnd: bigint)
//                 → { date, start: bigint, end: bigint }[] | null   (null if end ≤ start or unmappable)
// The interfaces below list only the fields pow-web reads, so a missing module does not turn
// every use into `any`.
import { RefusalError } from "../../common/src/refusal.ts";

export interface MeasuringDay {
  tz: string;
  ends_at: string;
  label: "end" | "start";
}
/** oracle/src/rules-input.ts: the signers' own rules match (§4.6; v4 for DEPTH_GAIN, §20.2). */
export interface RulesMarket {
  market_id: bigint;
  threshold_mm: number;
  window_start: bigint;
  window_end: bigint;
  dispute_window: bigint;
  dispute_bond: bigint;
  rules_hash: Uint8Array;
}
interface RulesInputModule {
  matchRules(
    market: RulesMarket,
    entry: never,
    backup: never,
  ): { version: "v2" | "v3" | "v4"; text: string } | null;
}
interface DisplayModule {
  loadDisplay(path: string, opts: { sources: ReadonlySet<number> }): Map<number, unknown>;
}
interface SourcesModule {
  loadSources(sourcesPath: string, lockPath: string): Map<number, unknown>;
}
interface DaysModule {
  windowDays(
    day: MeasuringDay,
    windowStart: bigint,
    windowEnd: bigint,
  ): { date: string; start: bigint; end: bigint }[] | null;
}

type Loaded<T> = { ok: true; mod: T } | { ok: false; error: string };

async function load<T>(name: string, f: () => Promise<unknown>): Promise<Loaded<T>> {
  try {
    return { ok: true, mod: (await f()) as T };
  } catch (e) {
    return {
      ok: false,
      error: `oracle/src/${name} unavailable: ${e instanceof Error ? e.message : String(e)}`,
    };
  }
}

const rulesInput = await load<RulesInputModule>(
  "rules-input.ts",
  () => import("../../../oracle/src/rules-input.ts"),
);
const display = await load<DisplayModule>(
  "display.ts",
  () => import("../../../oracle/src/display.ts"),
);
const sources = await load<SourcesModule>(
  "sources.ts",
  () => import("../../../oracle/src/sources.ts"),
);
const days = await load<DaysModule>("days.ts", () => import("../../../oracle/src/days.ts"));

function need<T>(l: Loaded<T>): T {
  if (!l.ok) throw new RefusalError("config", l.error);
  return l.mod;
}

export const oracleRulesInput = (): RulesInputModule => need(rulesInput);
export const oracleDisplay = (): DisplayModule => need(display);
export const oracleSources = (): SourcesModule => need(sources);
export const oracleDays = (): DaysModule => need(days);
