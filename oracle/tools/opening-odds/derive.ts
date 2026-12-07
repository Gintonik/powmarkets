// The pure parts of a pricing shared by `price`, `attach`, `learn` and `create-check` (docs/pricing.md
// §11.4.5-§11.4.8, §11.14 A16): lines and line_scan, blocks, warnings, the file name. No network, no
// keys, no clock; `create-check.ts` imports this and not price.ts.
import { dirname, join } from "node:path";
import { Refused } from "./args.ts";
import { instantToLocal, jsonText, readRegularFile } from "./files.ts";
import { fit } from "./fit.ts";
import {
  clampBps,
  fairBlocks,
  fairLines,
  hitsCounter,
  lineGrid,
  must,
  r1,
  r2,
  pointLineMm,
  pooledBps,
  roundHalfUpBps,
  scanLines,
} from "./maths.ts";
import { DET_MODELS, ENS_MODELS } from "./openmeteo.ts";
import {
  validateHistory,
  validateTable,
  type Band,
  type Factors,
  type ModelParts,
  type PricingFile,
  type PricingLine,
} from "./schema.ts";
import type { StationCheck } from "./station.ts";

export const DEFAULT_SOURCES = join(import.meta.dirname, "..", "..", "sources.yaml");
export const DEFAULT_TABLE = join(import.meta.dirname, "data", "factors.json");

export const sign2 = (x: number): string => `${x >= 0 ? "+" : "-"}${Math.abs(x).toFixed(2)}`;

const compact = (sec: number, withSeconds: boolean): string =>
  `${new Date(sec * 1000)
    .toISOString()
    .slice(0, withSeconds ? 19 : 16)
    .replace(/[-:]/g, "")}Z`;

/** The pricing file name, built only from validated integers and instants (PO13). */
export function pricingName(
  sourceId: number,
  wsSec: number,
  weSec: number,
  runAtSec: number,
): string {
  return `${sourceId.toString()}-${compact(wsSec, false)}-${compact(weSec, false)}-${compact(runAtSec, true)}.json`;
}

/** The bytes of the factor table at `path`. */
export function readTableBytes(path: string): Buffer {
  return readRegularFile(path, "the table");
}

/**
 * §11.14 A2 and A17.1: the table must be byte-equal to fit(history.json) with the history beside it.
 * Returns the validated table.
 */
export function pinTable(path: string, bytes: Buffer): Factors {
  const historyPath = join(dirname(path), "history.json");
  const historyText = readRegularFile(historyPath, "the history beside the table").toString("utf8");
  let historyJson: unknown;
  try {
    historyJson = JSON.parse(historyText);
  } catch {
    throw new Refused("the history is malformed: not JSON");
  }
  const expected = jsonText(fit(validateHistory(historyJson)));
  if (bytes.toString("utf8") !== expected) throw new Refused(`table is not fit(history): ${path}`);
  return validateTable(JSON.parse(expected) as unknown);
}

/** The ensemble or deterministic parts of one line, one entry per model. */
export function partsAt(
  models: readonly string[],
  counters: readonly { pairs: number; hits: (l: number) => number }[],
  line: number,
): ModelParts[] {
  return counters.map((c, i) => {
    const hits = c.hits(line);
    return {
      model: must(models[i], "model name"),
      hits,
      pairs: c.pairs,
      bps: roundHalfUpBps(BigInt(hits), BigInt(c.pairs)),
    };
  });
}

/**
 * §11.4.5: the line's numbers from the parts lists. A25: with the mean part the opening is the four-model
 * mean P (`p_mean_bps`); `p_det_bps` (the A22 blend) and `p_ens_bps` are information only. Without it
 * (a pre-A25 file, re-derived only by learn) the A22 rule: the opening is `p_det_bps`.
 */
export function lineNumbers(
  ens: ModelParts[],
  det: ModelParts[],
  mean?: ModelParts,
): Omit<PricingLine, "line_mm" | "why"> {
  const pDet = pooledBps(det);
  const raw = mean === undefined ? pDet : mean.bps;
  const open = clampBps(raw);
  return {
    ens,
    det,
    ...(mean === undefined ? {} : { mean }),
    p_ens_bps: pooledBps(ens),
    p_det_bps: pDet,
    ...(mean === undefined ? {} : { p_mean_bps: mean.bps }),
    opening_raw_bps: raw,
    opening_bps: open,
    clamped: open !== raw,
  };
}

/** Block and warning texts are ASCII and at most 200 characters (A9). */
function clip(text: string): string {
  return text.length <= 200 ? text : `${text.slice(0, 197)}...`;
}

/** Lines (§11.4.6) and line_scan: nearest_50 of the pooled ensemble, the point line, the requested ones. */
export function buildLineSet(i: {
  logF: number;
  residuals: readonly number[];
  ensMembers: readonly (readonly number[])[];
  detSnow: readonly number[];
  F: number;
  requestedMm: readonly number[];
  units: "in" | "cm";
  /** "mean" (A25, default) or "a22" (learn re-deriving a pre-A25 file: no mean, the blend decides) */
  rule?: "mean" | "a22";
}): {
  lines: PricingLine[];
  lineScan: PricingFile["line_scan"];
  fair: PricingFile["fair"];
  fairBlocks: PricingFile["blocks"];
  labelOf: (lineMm: number) => string;
} {
  const ensC = i.ensMembers.map((m) => hitsCounter(i.logF, i.residuals, m));
  const detC = i.detSnow.map((v) => hitsCounter(i.logF, i.residuals, [v]));
  const ensAt = (l: number): ModelParts[] => partsAt(ENS_MODELS, ensC, l);
  const detAt = (l: number): ModelParts[] => partsAt(DET_MODELS, detC, l);
  const meanC = hitsCounter(i.logF, i.residuals, [i.F]);
  const meanAt = (l: number): ModelParts => must(partsAt(["mean"], [meanC], l)[0], "mean part");
  const useMean = (i.rule ?? "mean") === "mean";
  // the parts whose P decides the fair line, the openings and the guard
  const decidingAt = (l: number): ModelParts[] => (useMean ? [meanAt(l)] : detAt(l));
  const pooledEns = scanLines(ensAt);
  const point = pointLineMm(i.logF, i.F);
  const grid = lineGrid(i.units);
  const fs = fairLines(
    grid.lines.map((g) => g.line_mm),
    decidingAt,
  );
  const lineMms = [
    ...new Set([pooledEns.nearest_50_mm, point, ...i.requestedMm, fs.fair_mm, ...fs.fair_up_mm]),
  ].sort((a, b) => a - b);
  const lines: PricingLine[] = lineMms.map((l) => {
    const why: string[] = [];
    if (l === pooledEns.nearest_50_mm) why.push("nearest_50");
    if (l === point) why.push("point");
    if (i.requestedMm.includes(l)) why.push("requested");
    if (l === fs.fair_mm) why.push("fair");
    if (fs.fair_up_mm.includes(l)) why.push("fair_up");
    return { line_mm: l, why, ...lineNumbers(ensAt(l), detAt(l), useMean ? meanAt(l) : undefined) };
  });
  const lineScan: PricingFile["line_scan"] = [
    { set: "ens", model: "pooled", ...pooledEns },
    { set: "det", model: "pooled", ...scanLines(detAt) },
    ...(useMean ? [{ set: "mean" as const, model: "mean", ...scanLines((l) => [meanAt(l)]) }] : []),
    ...ENS_MODELS.map((m, k) => ({
      set: "ens" as const,
      model: m,
      ...scanLines((l) => [must(ensAt(l)[k], "ensemble parts")]),
    })),
    ...DET_MODELS.map((m, k) => ({
      set: "det" as const,
      model: m,
      ...scanLines((l) => [must(detAt(l)[k], "model parts")]),
    })),
  ];
  const fairDet = decidingAt(fs.fair_mm);
  const fair: PricingFile["fair"] = {
    line_mm: fs.fair_mm,
    label: must(
      grid.lines.find((g) => g.line_mm === fs.fair_mm),
      "fair label",
    ).label,
    grid: grid.grid,
    p_raw_bps: pooledBps(fairDet),
  };
  const labelOf = (mm: number): string =>
    must(
      grid.lines.find((g) => g.line_mm === mm),
      "grid label",
    ).label;
  return {
    lines,
    lineScan,
    fair,
    fairBlocks: fairBlocks(fs.fair_mm, fairDet, fair.label),
    labelOf,
  };
}

/**
 * A22.3: the spread of the four deterministic models' window snowfall (information for the operator, no block).
 * cm to one decimal; ratio = max_cm / max(min_cm, 1), two decimals, from the cm values; ties go to the first model in the fixed order.
 */
export function modelSpread(
  det: PricingFile["forecast"]["deterministic"],
): PricingFile["model_spread"] {
  // min, max and ratio all use the stored one-decimal cm values
  const cms = det.map((d) => ({ model: d.model, cm: r1(d.snow_mm / 10) }));
  let lo = must(cms[0], "deterministic model");
  let hi = lo;
  for (const d of cms) {
    if (d.cm < lo.cm) lo = d;
    if (d.cm > hi.cm) hi = d;
  }
  return { min: lo, max: hi, ratio: r2(hi.cm / Math.max(lo.cm, 1)) };
}

/** The stored part of a station check (the failure note is only for the block text). */
export function stationCheckOut(sc: StationCheck): PricingFile["station_check"] {
  return {
    anchors: sc.anchors,
    held_back_to: sc.held_back_to,
    latest_mm: sc.latest_mm,
    max_hs_mm: sc.max_hs_mm,
  };
}

/** The block codes the tool writes (A11.3). */
export const BLOCK_CODES: readonly string[] = [
  "warm",
  "no_precip",
  "small",
  "station_gap",
  "near_max",
  "no_data",
  "fair_line_off",
  "fair_line_under_10cm",
  "rate_limited",
];

/** §11.4.8: every block that applies, in order. Texts are ASCII and at most 200 characters (A9). */
export function deriveBlocks(i: {
  band: Band | null;
  T: number | null;
  F: number;
  sc: StationCheck;
  maxHs: number;
}): PricingFile["blocks"] {
  const blocks: PricingFile["blocks"] = [];
  if (i.band === "warm")
    blocks.push({ code: "warm", text: `warm storm: T = ${sign2(i.T ?? 0)} C (>= +0.5 C)` });
  if (i.T === null) blocks.push({ code: "no_precip", text: "no precipitation in any model" });
  if (i.F < 100)
    blocks.push({
      code: "small",
      text: `forecast ${(Math.floor(i.F) / 10).toFixed(1)} cm is under 10 cm`,
    });
  const sc = i.sc;
  const why = sc.note === null ? "" : `; ${sc.note}`;
  // A16.1: a gap in the last 3 mornings blocks; fewer than 3 mornings checked blocks as no_data
  const gaps = sc.anchors.slice(0, 3).filter((a) => a.mm === null);
  if (sc.anchors.length < 3)
    blocks.push({
      code: "no_data",
      text: clip(`the station site holds only ${sc.anchors.length.toString()} mornings${why}`),
    });
  else if (gaps.length > 0)
    blocks.push({
      code: "station_gap",
      text: clip(
        `station has no depth at ${gaps.map((g) => g.local).join(", ")} (${gaps.map((g) => g.why ?? "?").join(", ")})${why}`,
      ),
    });
  if (sc.latest_mm !== null && sc.latest_mm >= i.maxHs - 300)
    blocks.push({
      code: "near_max",
      text: `snow depth ${sc.latest_mm.toString()} mm is within 300 mm of the sensor maximum ${i.maxHs.toString()} mm`,
    });
  return blocks;
}

/** Warnings: a long lead, and (A16.1) missing anchors 4-14 mornings back, which do not block. */
export function deriveWarnings(leadH: number, sc: StationCheck): string[] {
  const out = leadH > 60 ? [`lead ${leadH.toString()} h: the table is for 1-2 days ahead`] : [];
  const old = sc.anchors.slice(3).filter((a) => a.mm === null);
  if (old.length > 0)
    out.push(
      clip(
        `station_gap_old: ${old.length.toString()} of the 4-14 day mornings had no depth (${old.map((a) => a.local.slice(0, 10)).join(", ")})`,
      ),
    );
  return out;
}

export function bandOf(t: number | null): Band | null {
  if (t === null) return null;
  return t < -1.5 ? "cold" : t < 0.5 ? "mild" : "warm";
}

/** Every block that applies: the A11 blocks, then the A20.3 fair-line blocks (price and re-derivation). */
export function allBlocks(
  i: Parameters<typeof deriveBlocks>[0],
  fair: PricingFile["blocks"],
): PricingFile["blocks"] {
  return [...deriveBlocks(i), ...fair];
}

// ---------------------------------------------------------------- A21.2: the request cap block

const isoSecText = (sec: number): string => `${new Date(sec * 1000).toISOString().slice(0, 19)}Z`;

/** The `rate_limited` block text (A21.2): when the next request for the station is allowed. ASCII, under 200. */
export function rateLimitedText(nextSec: number, tz: string, label = "nwac"): string {
  return `${label} request limit: next request for this station allowed at ${instantToLocal(BigInt(nextSec), tz)} ${tz} (${isoSecText(nextSec)})`;
}

/**
 * Whether `text` is the `rate_limited` text for this zone and a next-allowed time after `runAtSec`
 * (the ledger state of the run is not stored, so only its form and internal agreement can be checked).
 */
export function isRateLimitedText(
  text: string,
  tz: string,
  runAtSec: number,
  label = "nwac",
): boolean {
  const m = /\(((\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2}))Z\)$/.exec(text);
  if (m === null) return false;
  const sec = Date.parse(`${m[1] ?? ""}Z`) / 1000;
  if (!Number.isSafeInteger(sec) || sec <= runAtSec) return false;
  return text === rateLimitedText(sec, tz, label);
}
