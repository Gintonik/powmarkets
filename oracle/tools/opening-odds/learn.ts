// `learn` (docs/pricing.md §11.4.10, A19): adds every finalized, undisputed YES/NO market to the history,
// refits, and prints what changed. The settled result is read from the Market account on chain (read-only,
// through ./chain.ts, loaded here with a dynamic import so no other command reaches it); a settle-manual
// record is a cross-check. Writes only its own output paths; the project lead reviews and commits them.
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { LocalRecordError, readRecordFile, realDirOrAbsent } from "./files.ts";
import { canonical } from "../../src/parser-id.ts";
import { Refused, type LearnArgs, type ToolIo } from "./args.ts";
import {
  NAME_RE,
  blockCore,
  buildBlock,
  checkLines,
  findTable,
  loadSourceMap,
  parsePricing,
  recordInputs,
  rederive,
} from "./attach.ts";
import { DEFAULT_SOURCES, DEFAULT_TABLE } from "./derive.ts";
import { fit } from "./fit.ts";
import {
  BANDS,
  REGION_RE,
  STATION_KEY_RE,
  checker,
  cmpRows,
  isObj,
  own,
  validateHistory,
  validateTable,
  type Band,
  type Factors,
  type History,
  type HistoryRow,
  type Obj,
} from "./schema.ts";
import { readJson, samePath, writeExclusive } from "./util.ts";

/** A raw account as the chain reader returns it (base58 owner). */
export interface ChainRaw {
  owner: string;
  data: Uint8Array;
}
/** The fields of a decoded Market account that learn uses (decoded in ./chain.ts). */
export interface ChainMarket {
  market_id: bigint;
  source_id: number;
  threshold_mm: number;
  window_start: bigint;
  window_end: bigint;
  /** lowercase hex */
  rules_hash: string;
  metric: string;
  status: string;
  outcome: string | null;
  report_outcome: string | null;
  report_value_mm: number;
  report_observed_until: bigint;
  /** lowercase hex */
  report_raw_data_hash: string;
  /** disputed_at is not 0 or the disputer is not the default key */
  disputed: boolean;
}

const NO_ACCOUNT = "no market account on chain";
const NOT_OURS = "not this program's market account";
const U64_MAX = 2n ** 64n - 1n;

/** The text of a failure that is safe to print: our own and the cluster guard's messages, else the class. */
function safeText(e: unknown): string {
  if (e instanceof Error) {
    if (["RefusalError", "ChainReadError", "Refused"].includes(e.name)) return e.message;
    return `${e.name} from the chain reader`;
  }
  return "unknown error";
}

/** Re-derives the attach block from the pricing file the block names; a reason string if it differs. */
interface Derive {
  records: string;
  tablePaths: string[];
  sources: ReturnType<typeof loadSourceMap>;
}

async function deriveBlock(
  rec: Obj,
  block: Obj,
  d: Derive,
): Promise<ReturnType<typeof recordInputs> | string> {
  const records = d.records;
  const file = block["pricing_file"];
  if (typeof file !== "string" || !/^pricing\/[^/]+$/.test(file) || !NAME_RE.test(basename(file)))
    return "the pricing block names no valid pricing file";
  const path = join(records, file);
  let bytes: Buffer;
  try {
    const st = lstatSync(path);
    if (st.isSymbolicLink() || !st.isFile()) return "the pricing file is not a regular file";
    bytes = readFileSync(path);
  } catch {
    return "the pricing file cannot be read";
  }
  if (createHash("sha256").update(bytes).digest("hex") !== block["pricing_sha256"])
    return "the pricing file differs from the block's pricing_sha256";
  let inputs;
  let pricing;
  try {
    inputs = recordInputs(rec);
    pricing = parsePricing(bytes);
  } catch (e) {
    return `the pricing file or record is malformed (${e instanceof Error ? e.message : "?"})`;
  }
  const found = findTable(pricing.table.sha256, d.tablePaths);
  if (found === null) return `table ${pricing.table.sha256} not available`;
  try {
    checkLines(pricing);
    await rederive(pricing, basename(file), records, found, d.sources, { learn: true });
  } catch (e) {
    return e instanceof Refused ? e.message : "the pricing file does not re-derive";
  }
  let want: Obj;
  try {
    want = buildBlock(pricing, bytes, basename(file), inputs, "");
  } catch {
    return "the pricing file does not give a block";
  }
  if (blockCore(want) !== blockCore(block))
    return "the pricing block does not match its pricing file";
  return inputs;
}

interface Learned {
  id: string;
  row: HistoryRow;
  pOpenBps: number;
  yes: boolean;
  /** A19.5: `hand` when an agreeing settle-manual record confirms the chain, else `auto` */
  how: "auto" | "hand";
}

/** What the market record and its pricing block give, before the chain is looked at. */
interface Priced {
  key: string;
  region: string;
  nDays: number;
  F: number;
  pOpen: number;
  band: Band;
  floorMm: 10 | 20;
  startLocal: string;
  inputs: ReturnType<typeof recordInputs>;
}

/** The pricing block of one market record: what learn needs from it, or the reason it is skipped. */
async function priced(rec: Obj, d: Derive): Promise<Priced | string> {
  const block = rec["pricing"];
  if (!isObj(block)) return "the pricing block is not an object";
  const c = checker("block");
  let key: string;
  let region: string;
  let nDays: number;
  let F: number;
  let pOpen: number;
  let band: Band | null;
  try {
    if (block["kind"] !== "pow.opening-odds-attach/1") return "the pricing block has another kind";
    key = c.re(block["station_key"], STATION_KEY_RE, "station_key");
    region = c.re(block["region"], REGION_RE, "region");
    nDays = c.int(block["n_days"], "n_days", 1, 4);
    F = c.num(block["F_mm"], "F_mm");
    const b = block["band"];
    band = b === null ? null : c.lit(b, BANDS, "band");
    const at = c.obj(
      block["at_threshold"],
      [
        "line_mm",
        "ens",
        "det",
        "p_ens_bps",
        "p_det_bps",
        "opening_raw_bps",
        "opening_bps",
        "clamped",
      ],
      "at_threshold",
      ["mean", "p_mean_bps"],
    );
    // A25.5: the opening model's P: p_mean_bps when the block has it, else p_det_bps (an A22 block)
    pOpen = c.int(
      "p_mean_bps" in at ? at["p_mean_bps"] : at["p_det_bps"],
      "p_mean_bps" in at ? "p_mean_bps" : "p_det_bps",
      0,
      10_000,
    );
  } catch (e) {
    return `the pricing block is malformed (${e instanceof Error ? e.message : "?"})`;
  }
  // A4: the block must be the attach block derived from the pricing file it names
  const derived = await deriveBlock(rec, block, d);
  if (typeof derived === "string") return derived;
  // the block equals the one derived from its pricing file, so floor_mm is 10 or 20 here
  const floorMm = block["floor_mm"];
  if (floorMm !== 10 && floorMm !== 20)
    return "the pricing block is malformed (floor_mm is not 10 or 20)";
  if (band === null) return "the pricing block has no band (no precipitation in the forecast)";
  if (F < 100) return `forecast F ${F.toString()} mm is under 100 mm`;
  const inputs = rec["inputs"];
  const startLocal = isObj(inputs) ? inputs["window_start_local"] : undefined;
  if (typeof startLocal !== "string" || !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(startLocal))
    return "the market record has no window_start_local";
  return { key, region, nDays, F, pOpen, band, floorMm, startLocal, inputs: derived };
}

/**
 * A19.2/A19.3: the row of one priced market from its Market account (and the settle-manual record, when
 * there is one), or the reason it is skipped. The checks run in the order of the spec.
 */
async function consider(
  id: string,
  rec: Obj,
  settlement: Obj | null,
  m: ChainMarket,
  address: string,
  cluster: string,
  d: Derive,
): Promise<Learned | string> {
  const p = await priced(rec, d);
  if (typeof p === "string") return p;
  const differs = (field: string): string => `the chain market differs from the record: ${field}`;
  if (m.market_id.toString() !== id) return differs("market_id");
  if (m.source_id !== p.inputs.sourceId) return differs("source_id");
  if (m.threshold_mm !== p.inputs.thresholdMm) return differs("threshold_mm");
  if (m.window_start.toString() !== p.inputs.windowStart) return differs("window_start");
  if (m.window_end.toString() !== p.inputs.windowEnd) return differs("window_end");
  if (m.rules_hash !== rec["rules_hash"]) return differs("rules_hash");
  if (m.metric !== "HnSum") return differs("metric");
  if (m.status !== "Finalized" || m.outcome === null) return "not finalized";
  if (m.outcome === "Void") return "void (resolves 50/50: each YES and NO share pays 50¢)";
  if (m.outcome !== m.report_outcome) return "overturned by ruling";
  // a ruling upholds the outcome only, never the value: a disputed market is never learned
  if (m.disputed) return "disputed; value not ruled on";
  const yes = m.outcome === "Yes";
  const value = m.report_value_mm;
  if (value < 0 || value > 4000) return `the value ${value.toString()} is not 0..4000`;
  if (value >= p.inputs.thresholdMm !== yes)
    return `the outcome ${m.outcome} does not agree with the value ${value.toString()} against the threshold`;
  const until = m.report_observed_until;
  const we = m.window_end;
  if (!(m.window_start < until && until <= we) || (!yes && until !== we))
    return "observed_until outside the window";
  if (settlement !== null) {
    const s = settlement;
    const bad =
      s["kind"] !== "pow.settle-manual/1"
        ? "kind"
        : s["market_id"] !== id
          ? "market_id"
          : s["state"] !== "landed"
            ? "state"
            : s["market"] !== address
              ? "market"
              : s["cluster"] !== cluster
                ? "cluster"
                : s["rules_hash"] !== m.rules_hash
                  ? "rules_hash"
                  : s["outcome"] !== (yes ? "YES" : "NO")
                    ? "outcome"
                    : s["value_mm"] !== value
                      ? "value_mm"
                      : s["observed_until"] !== until.toString()
                        ? "observed_until"
                        : s["raw_data_hash"] !== m.report_raw_data_hash
                          ? "raw_data_hash"
                          : null;
    if (bad !== null) return `the settlement record differs from the chain: ${bad}`;
  }
  return {
    id,
    pOpenBps: p.pOpen,
    yes,
    how: settlement === null ? "auto" : "hand",
    row: {
      origin: `market:${id}`,
      key: p.key,
      region: p.region,
      start: p.startLocal.slice(0, 10),
      n_days: p.nDays,
      band: p.band,
      fc_mean_mm: p.F,
      obs_mm: value,
      partial: until < we,
      ...(p.floorMm === 10 ? { floor_mm: p.floorMm } : {}),
    },
  };
}

const mult = (logv: number): string => `×${Math.exp(logv).toFixed(2)}`;
const change = (oldLog: number, newLog: number): string => {
  const p = (Math.exp(newLog - oldLog) - 1) * 100;
  return `${p >= 0 ? "+" : ""}${p.toFixed(1)}%`;
};

function printDiff(
  out: (l: string) => void,
  oldT: Factors,
  newT: Factors,
  added: Learned[],
  changed: Learned[],
  dropped: HistoryRow[],
): void {
  const ns = [...new Set([...Object.keys(oldT.tables), ...Object.keys(newT.tables)])].sort();
  for (const n of ns) {
    const o = oldT.tables[n];
    const t = newT.tables[n];
    out(`${n}-day table:`);
    const ids = (rs: readonly { n_days: number; id: string }[]): string =>
      rs
        .filter((r) => r.n_days.toString() === n)
        .map((r) => r.id)
        .join(", ") || "none";
    out(
      `  rows added (market ids): ${ids(added.map((a) => ({ n_days: a.row.n_days, id: a.id })))}`,
    );
    out(
      `  rows changed (market ids): ${ids(changed.map((a) => ({ n_days: a.row.n_days, id: a.id })))}`,
    );
    out(
      `  rows dropped (market ids): ${ids(dropped.map((r) => ({ n_days: r.n_days, id: r.origin.slice(7) })))}`,
    );
    const flagGone = (): void => {
      for (const [r, before] of Object.entries(o?.regions ?? {}))
        if (t === undefined || own(t.regions, r) === undefined)
          out(
            `  FLAG region ${r} (${n}-day) disappeared: it was ${mult(before.shrunk_log)} (n ${before.n.toString()})`,
          );
    };
    if (t === undefined) {
      out("  no rows left for this window length");
      flagGone();
      continue;
    }
    out(
      `  pooled ${o === undefined ? "none" : mult(o.pooled_log)} → ${mult(t.pooled_log)} (rows ${(o?.n ?? 0).toString()} → ${t.n.toString()})`,
    );
    for (const b of BANDS) {
      const nb = t.band[b];
      const ob = o?.band[b];
      if (nb === undefined && ob === undefined) continue;
      out(
        `  band ${b}: ${ob === undefined ? "none" : `${mult(ob.adj_log)} (n ${ob.n.toString()})`} → ${nb === undefined ? "none" : `${mult(nb.adj_log)} (n ${nb.n.toString()})`}`,
      );
    }
    for (const [r, row] of Object.entries(t.regions)) {
      const before = o === undefined ? undefined : own(o.regions, r);
      if (before === undefined) {
        out(
          `  FLAG new region ${r} (${n}-day): ${mult(row.shrunk_log)} (n ${row.n.toString()}); review before committing`,
        );
        continue;
      }
      const line = `region ${r}: ${mult(before.shrunk_log)} → ${mult(row.shrunk_log)} (${change(before.shrunk_log, row.shrunk_log)}, n ${before.n.toString()} → ${row.n.toString()})`;
      if (Math.abs(Math.exp(row.shrunk_log - before.shrunk_log) - 1) > 0.2)
        out(`  FLAG ${line}: moved more than 20%`);
      else out(`  ${line}`);
    }
    for (const [k, st] of Object.entries(t.stations)) {
      const before = o === undefined ? undefined : own(o.stations, k);
      const parts: string[] = [];
      for (const b of BANDS) {
        const was = before?.bands[b]?.n ?? 0;
        const now = st.bands[b]?.n ?? 0;
        if (was !== now) parts.push(`${b} ${was.toString()} → ${now.toString()}`);
      }
      if (parts.length > 0) out(`  station ${k}: band n ${parts.join(", ")}`);
    }
    flagGone();
  }
}

export async function runLearn(io: ToolIo, args: LearnArgs): Promise<number> {
  const out = (l: string): void => {
    io.stdout(l);
  };
  const nowMs = io.wallNowMs?.() ?? Date.now();
  if (!existsSync(args.records) || !statSync(args.records).isDirectory())
    throw new Refused(`--records must be an existing directory: ${args.records}`);
  if (!existsSync(args.outDir) || !statSync(args.outDir).isDirectory())
    throw new Refused(`--out-dir must be an existing directory: ${args.outDir}`);
  const outHistory = join(args.outDir, "history.json");
  const outTable = join(args.outDir, "factors.json");
  for (const o of [outHistory, outTable])
    if (samePath(o, args.history) || args.tables.some((t) => samePath(o, t)))
      throw new Refused("output would overwrite an input");
  for (const o of [outHistory, outTable])
    if (existsSync(o)) throw new Refused(`output ${o} already exists`);

  // 1: inputs, and the table must be the fit of the history
  const history = validateHistory(
    readJson(args.history, "the history", "the history is malformed"),
  );
  const inputTable = args.tables[0];
  if (inputTable === undefined) throw new Refused("missing required flag --table");
  const table = validateTable(readJson(inputTable, "the table", "the table is malformed"));
  if (canonical(table) !== canonical(fit(history)))
    throw new Refused("the table is not the fit of this history");

  // 2: markets with a pricing block
  realDirOrAbsent(join(args.records, "pricing"));
  // A19.1/item 6: the config, the IDL and the chain hooks (loaded here only; no read yet)
  const chain = (await import("./chain.ts")).openChain(io, args.config, args.idl);
  const derive: Derive = {
    records: args.records,
    tablePaths: [...args.tables, DEFAULT_TABLE],
    sources: loadSourceMap(args.sources ?? DEFAULT_SOURCES),
  };
  const marketsDir = join(args.records, "markets");
  const ids = existsSync(marketsDir)
    ? readdirSync(marketsDir)
        .map((f) => /^((?:0|[1-9]\d*))\.json$/.exec(f)?.[1])
        .filter((x): x is string => x !== undefined)
        .sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : BigInt(a) > BigInt(b) ? 1 : 0))
    : [];
  interface Cand {
    id: string;
    rec: Obj | null;
    settlement: Obj | null;
    /** a reason the market is skipped without reading the chain */
    why: string | null;
    /** set only when the record passes the filter of A19.1 and its account is read */
    address: string | null;
  }
  const cands: Cand[] = [];
  for (const id of ids) {
    let rec: Obj | null;
    try {
      rec = readRecordFile(join(marketsDir, `${id}.json`));
    } catch (e) {
      if (!(e instanceof LocalRecordError)) throw e;
      cands.push({
        id,
        rec: null,
        settlement: null,
        why: "the market record is unreadable",
        address: null,
      });
      continue;
    }
    if (rec?.["pricing"] === undefined) continue;
    let settlement: Obj | null = null;
    let why: string | null = null;
    let address: string | null = null;
    try {
      settlement = readRecordFile(join(args.records, "settlements", `${id}.json`));
    } catch (e) {
      if (!(e instanceof LocalRecordError)) throw e;
      why = "the settlement record is unreadable";
    }
    // the filter before any read: this cluster, an id that is a u64 and the record's own, its PDA
    if (rec["cluster"] !== chain.cluster) why ??= "market record is for another cluster";
    else if (BigInt(id) > U64_MAX) why ??= "market id exceeds 2^64-1";
    else if (rec["market_id"] !== id)
      why ??= "the market record's market_id differs from its file name";
    else if (chain.address(rec["market"]) !== chain.pda(BigInt(id))) why ??= NOT_OURS;
    if (why === null) address = rec["market"] as string;
    cands.push({ id, rec, settlement, why, address });
  }

  // A19.1: the cluster check once, then the accounts in batches of 100; any failure refuses the whole run
  const wanted = [...new Set(cands.flatMap((c) => (c.address === null ? [] : [c.address])))];
  const found = new Map<string, ChainRaw | null>();
  try {
    await chain.assertCluster(chain.cluster);
  } catch (e) {
    throw new Refused(safeText(e));
  }
  try {
    const got = await chain.read(wanted);
    wanted.forEach((a, k) => found.set(a, got[k] ?? null));
  } catch (e) {
    throw new Refused(`chain read failed: ${safeText(e)}`);
  }
  const learned: Learned[] = [];
  const skipLines: [string, string][] = [];
  const unreadable = new Set<string>();
  for (const c of cands) {
    let r: Learned | string;
    if (c.why !== null || c.rec === null || c.address === null) r = c.why ?? "no record";
    else {
      const acct = found.get(c.address) ?? null;
      const m = acct === null ? null : chain.decode(acct);
      if (m === null) {
        r = acct === null ? NO_ACCOUNT : NOT_OURS;
        unreadable.add(c.id);
      } else r = await consider(c.id, c.rec, c.settlement, m, c.address, chain.cluster, derive);
    }
    if (typeof r === "string") skipLines.push([c.id, r]);
    else learned.push(r);
  }
  // a market that was learned before must still be on chain
  for (const r of history.rows)
    if (
      r.note?.startsWith("manual:") !== true &&
      r.origin.startsWith("market:") &&
      unreadable.has(r.origin.slice(7))
    )
      throw new Refused(`a learned market vanished from the chain: ${r.origin.slice(7)}`);
  for (const [id, r] of skipLines) out(`skipped market ${id}: ${r}`);

  // 3-4: the new history
  const keep: HistoryRow[] = [];
  const dropped: HistoryRow[] = [];
  const manualIds = new Set<string>();
  for (const r of history.rows) {
    if (r.note?.startsWith("manual:") === true) {
      keep.push(r);
      if (r.origin.startsWith("market:")) manualIds.add(r.origin.slice(7));
    } else if (r.origin.startsWith("market:")) dropped.push(r);
    else keep.push(r);
  }
  for (const l of learned)
    if (manualIds.has(l.id)) throw new Refused(`market ${l.id} is both hand-added and attached`);
  const learnedIds = new Set(learned.map((l) => l.id));
  const gone = dropped.filter((r) => !learnedIds.has(r.origin.slice(7)));
  for (const id of new Set(gone.map((r) => r.origin.slice(7)))) out(`dropped market ${id}`);
  const newHistory: History = validateHistory({
    format: "pow.pricing-history/1",
    version: history.version + 1,
    fitted_on: new Date(nowMs).toISOString().slice(0, 10),
    rows: [...keep, ...learned.map((l) => l.row)].sort(cmpRows),
  });

  // 5: the new table, the diff, the Brier score
  const newTable = fit(newHistory);
  out(
    `history version ${history.version.toString()} → ${newHistory.version.toString()}, fitted on ${newHistory.fitted_on}`,
  );
  const inputRows = new Map(
    history.rows.filter((r) => r.origin.startsWith("market:")).map((r) => [r.origin, r]),
  );
  const added = learned.filter((l) => !inputRows.has(l.row.origin));
  const changed = learned.filter((l) => {
    const was = inputRows.get(l.row.origin);
    return was !== undefined && canonical(was) !== canonical(l.row);
  });
  printDiff(out, table, newTable, added, changed, gone);
  const nHand = learned.filter((l) => l.how === "hand").length;
  out(
    `learned markets: ${learned.length.toString()} (${(learned.length - nHand).toString()} auto, ${nHand.toString()} hand)`,
  );
  if (learned.length === 0)
    out(
      "Brier score of the opening probability (p_mean_bps; p_det_bps for an A22 block) at the threshold: none (no learned markets)",
    );
  else {
    const brier =
      learned.reduce((a, l) => a + (l.pOpenBps / 10_000 - (l.yes ? 1 : 0)) ** 2, 0) /
      learned.length;
    out(
      `Brier score of the opening probability (p_mean_bps; p_det_bps for an A22 block) at the threshold: ${brier.toFixed(4)} over ${learned.length.toString()} markets (tails below 30% were less reliable in the research, section 6; read this with any trade outside 30-70%)`,
    );
  }

  // 6: write
  if (args.dryRun) {
    out("dry run: nothing written");
    return 0;
  }
  writeExclusive(outHistory, newHistory);
  writeExclusive(outTable, newTable);
  out(`wrote ${outHistory}`);
  out(`wrote ${outTable}`);
  return 0;
}
