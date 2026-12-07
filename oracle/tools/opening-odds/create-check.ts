// `checkPricingForCreate` (docs/pricing.md §11.14 A16.3): what `create-market --pricing <file>` asks before
// it opens a market. It performs `attach`'s checks (file location, name, schema, lines, table by sha,
// sources, raw bodies, station replay, blocks; A3, A11, A13, A14) and requires in addition that the pricing
// says OPEN, is for this source and window, was run for exactly this threshold and opening price, and is
// at most 24 h old. Local files only: no network, no keys, no clock (the chain time is an argument).
// It never throws; a refusal is `{ ok: false, reason }` with an ASCII reason of at most 200 characters.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { Refused } from "./args.ts";
import {
  buildBlock,
  checkLines,
  findTable,
  loadSourceMap,
  openingRule,
  parsePricing,
  pricingPath,
  realDir,
  rederive,
} from "./attach.ts";
import { DEFAULT_SOURCES, DEFAULT_TABLE } from "./derive.ts";
import { regularState } from "./files.ts";
import { planOf } from "./networks.ts";
import { isObj } from "./schema.ts";

export interface CreateInput {
  pricingPath: string;
  recordsDir: string;
  sourcesPath?: string;
  tablePaths?: string[];
}
export interface CreateWant {
  sourceId: number;
  /** unix seconds */
  windowStart: number;
  windowEnd: number;
  thresholdMm: number;
  openingPBps: number;
  /** chain time, unix milliseconds */
  nowMs: number;
}
export type CreateCheck =
  | { ok: true; block: Record<string, unknown>; pricingSha256: string }
  | { ok: false; reason: string };

/** The forecast responses (deterministic + 4 ensembles) come first in `responses_sha256` (A17.5). */
const FORECAST_RESPONSES = 5;
function sharesForecast(shas: unknown, forecast: readonly string[]): boolean {
  return (
    Array.isArray(shas) &&
    (shas as unknown[])
      .slice(0, FORECAST_RESPONSES)
      .some((s) => typeof s === "string" && forecast.includes(s))
  );
}

/** The id of a market record under <records>/markets holding a pricing block with this sha, or null. */
function marketUsing(
  records: string,
  sha: string,
  fileName: string,
  forecast: readonly string[],
): string | null {
  const dir = join(records, "markets");
  if (!existsSync(dir)) return null;
  for (const name of readdirSync(dir)) {
    const m = /^((?:0|[1-9]\d*))\.json$/.exec(name);
    if (m === null) continue;
    try {
      if (regularState(join(dir, name)) !== "regular") continue;
      const rec: unknown = JSON.parse(readFileSync(join(dir, name), "utf8"));
      if (
        isObj(rec) &&
        isObj(rec["pricing"]) &&
        (rec["pricing"]["pricing_sha256"] === sha ||
          rec["pricing"]["pricing_file"] === `pricing/${fileName}` ||
          sharesForecast(rec["pricing"]["responses_sha256"], forecast))
      )
        return m[1] ?? null;
    } catch {
      continue; // an unreadable record is ignored
    }
  }
  return null;
}

const DAY_MS = 86_400_000;

const fail = (reason: string): { ok: false; reason: string } => ({
  ok: false,
  reason: reason.replace(/[^\x20-\x7e]/g, "?").slice(0, 200) || "refused",
});

const isInt = (v: unknown, min: number, max: number): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= min && v <= max;

export async function checkPricingForCreate(
  inp: CreateInput,
  want: CreateWant,
): Promise<CreateCheck> {
  try {
    const i: unknown = inp;
    const w: unknown = want;
    if (!isObj(i) || !isObj(w)) return fail("bad arguments");
    const pricingArg = i["pricingPath"];
    const records = i["recordsDir"];
    if (typeof pricingArg !== "string" || typeof records !== "string")
      return fail("pricingPath and recordsDir must be strings");
    const sourcesArg = i["sourcesPath"];
    const tablesArg = i["tablePaths"];
    if (sourcesArg !== undefined && typeof sourcesArg !== "string")
      return fail("sourcesPath must be a string");
    if (
      tablesArg !== undefined &&
      !(Array.isArray(tablesArg) && tablesArg.every((t) => typeof t === "string"))
    )
      return fail("tablePaths must be strings");
    const sourceId = w["sourceId"];
    const ws = w["windowStart"];
    const we = w["windowEnd"];
    const threshold = w["thresholdMm"];
    const opening = w["openingPBps"];
    const nowMs = w["nowMs"];
    if (
      !isInt(sourceId, 0, 65_535) ||
      !isInt(ws, 0, Number.MAX_SAFE_INTEGER) ||
      !isInt(we, 0, Number.MAX_SAFE_INTEGER) ||
      !isInt(threshold, 1, 1_000_000) ||
      !isInt(opening, 0, 10_000) ||
      typeof nowMs !== "number" ||
      !Number.isFinite(nowMs)
    )
      return fail("the market inputs are not valid numbers");

    if (!existsSync(records) || !statSync(records).isDirectory())
      return fail("recordsDir is not an existing directory");
    realDir(join(records, "pricing"));
    const path = pricingPath(records, pricingArg);
    const bytes = readFileSync(path);
    const p = parsePricing(bytes);
    checkLines(p);

    const sources = loadSourceMap(sourcesArg ?? DEFAULT_SOURCES);
    const network = sources.get(sourceId)?.station?.network;
    if (network === undefined || planOf(network) === undefined)
      return fail("network not supported");
    const table = findTable(p.table.sha256, tablesArg ?? [DEFAULT_TABLE]);
    if (table === null) return fail(`table ${p.table.sha256} not found`);
    await rederive(p, basename(path), records, table, sources);

    // what create-market requires beyond attach
    if (p.decision !== "open") return fail("the pricing says DO NOT OPEN");
    if (p.source_id !== sourceId) return fail("the pricing is for another source");
    if (p.window.start !== ws.toString() || p.window.end !== we.toString())
      return fail("the pricing is for another window");
    const line = p.lines.find((l) => l.line_mm === threshold);
    const rule = openingRule(p, threshold);
    if (line === undefined || rule === "other")
      return fail("line is not the fair line or above it");
    if (rule === "model" && line.clamped)
      return fail("the model price at this line is outside 30-70%");
    const wantBps = rule === "fair_50" ? 5000 : line.opening_bps;
    if (opening !== wantBps)
      return fail(`the opening price is not ${wantBps.toString()} bps at this line`);
    const runMs = Date.parse(p.run_at);
    if (runMs > nowMs) return fail("the pricing was run after now");
    if (nowMs - runMs > DAY_MS) return fail("the pricing is more than 24 h old");

    const sha = createHash("sha256").update(bytes).digest("hex");
    const used = marketUsing(
      records,
      sha,
      basename(path),
      p.responses.slice(0, FORECAST_RESPONSES).map((r) => r.sha256),
    );
    if (used !== null) return fail(`pricing already used by market ${used}`);

    const block = buildBlock(
      p,
      bytes,
      basename(path),
      {
        sourceId,
        windowStart: ws.toString(),
        windowEnd: we.toString(),
        thresholdMm: threshold,
        openingPBps: opening,
        writtenMs: nowMs,
      },
      `${new Date(Math.floor(nowMs / 1000) * 1000).toISOString().slice(0, 19)}Z`,
    );
    return {
      ok: true,
      block: {
        ...block,
        opening_rule: rule,
        run_utc: p.run_at,
        line_mm: threshold,
        opening_p_bps: opening,
      },
      pricingSha256: String(block["pricing_sha256"]),
    };
  } catch (e) {
    if (e instanceof Refused) return fail(e.message);
    return fail(e instanceof Error ? `check failed: ${e.message}` : "check failed");
  }
}
