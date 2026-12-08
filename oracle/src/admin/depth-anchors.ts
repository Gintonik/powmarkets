// `depth-anchors` (docs/oracle.md §20.10 phase 2): reads saved station bodies and prints, for each anchor
// time, the readings used, the lower median and whether the anchor is valid, in the form `settle-manual
// --anchor` takes. No network, no keys, no chain, and nothing is written. Evidence files are merged by
// timestamp: when two files hold the same instant, the file captured FIRST counts (the capture time is the
// `YYYYMMDDTHHMMSSZ` at the start of the file name) and a different value is reported as a conflict.
import { readFileSync, statSync } from "node:fs";
import { basename } from "node:path";
import { ANCHOR_WINDOW_MS } from "../depth.ts";
import {
  buildSnapshots,
  meteofranceObsFileDate,
  meteofranceObsRoundParses,
  resolveAnchor,
  type SnapshotFile,
} from "../depth-snapshots.ts";
import { parseEvidenceBody } from "../evidence-bodies.ts";
import {
  bcAswsDepth,
  decodeBody,
  jmaAmedasPoint,
  meteofranceObsDepth,
  nwacDepth,
  slfImisDepth,
  snotelHourlyCsv,
  swobBcTranDepth,
  swobDepth,
  tawesDepth,
  type DepthParse,
} from "../depth-readers.ts";
import { swobFileHour } from "../depth-snapshots.ts";
import { isSwobNetwork, loadSources, type SourceEntry } from "../sources.ts";
import {
  cliMain,
  instantToLocal,
  localToInstant,
  lockPathFor,
  utcStamp,
  type AdminIo,
} from "./shared.ts";

const MAX_EVIDENCE_BYTES = 20 * 1024 * 1024;
const CAPTURE = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z/;
const AT = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/;

export interface DepthAnchorsArgs {
  source: number;
  sources: string;
  evidence: string[];
  at: string[];
}

class UsageError extends Error {}

export function parseDepthAnchorsArgs(argv: readonly string[]): DepthAnchorsArgs {
  let source: number | null = null;
  let sources = "oracle/sources.yaml";
  let sourcesSeen = false;
  const evidence: string[] = [];
  const at: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const name = argv[i] ?? "";
    const value = argv[i + 1];
    if (!["--source", "--sources", "--evidence", "--at"].includes(name))
      throw new UsageError(`unknown flag ${JSON.stringify(name)}`);
    if (value === undefined) throw new UsageError(`${name} needs a value`);
    i += 1;
    if (name === "--source") {
      if (source !== null) throw new UsageError("--source was given twice");
      if (!/^\d{1,5}$/.test(value) || Number(value) > 65_535)
        throw new UsageError("--source must be a source id (0..65535)");
      source = Number(value);
    } else if (name === "--sources") {
      if (sourcesSeen) throw new UsageError("--sources was given twice");
      sourcesSeen = true;
      sources = value;
    } else if (name === "--evidence") {
      // one or more files after the flag (up to the next --flag); the flag may also repeat
      evidence.push(value);
      while (i + 1 < argv.length && !(argv[i + 1] ?? "").startsWith("--")) {
        i += 1;
        evidence.push(argv[i] ?? "");
      }
    } else {
      if (!AT.test(value))
        throw new UsageError(`--at ${JSON.stringify(value)} is not "YYYY-MM-DD HH:MM"`);
      at.push(value);
    }
  }
  if (source === null) throw new UsageError("missing required flag --source");
  if (evidence.length === 0) throw new UsageError("missing required flag --evidence");
  if (at.length === 0) throw new UsageError("missing required flag --at");
  return { source, sources, evidence, at };
}

/** The capture stamp `YYYYMMDDTHHMMSSZ` at the start of a file name, or null. */
export function captureStamp(path: string): string | null {
  return /^\d{8}T\d{6}Z/.exec(basename(path))?.[0] ?? null;
}

/** The capture time (ms) from a file name `YYYYMMDDTHHMMSSZ...`, or null. */
export function captureTime(path: string): number | null {
  const m = CAPTURE.exec(basename(path));
  if (m === null) return null;
  const [y = 0, mo = 0, d = 0, h = 0, mi = 0, s = 0] = m.slice(1).map(Number);
  const t = Date.UTC(y, mo - 1, d, h, mi, s);
  const back = new Date(t);
  if (back.getUTCMonth() !== mo - 1 || back.getUTCDate() !== d || h > 23 || mi > 59 || s > 59)
    return null;
  return t;
}

function parseBody(
  entry: SourceEntry,
  text: string,
  name: string,
  capturedMs: number,
  bytes: Uint8Array,
): DepthParse {
  const network = entry.station?.network;
  if (network === "nrcs-snotel")
    return snotelHourlyCsv(text, entry.station?.data_tz ?? "", {
      stationId: entry.station?.station_id ?? "",
    });
  if (network === "jma-amedas")
    return jmaAmedasPoint(text, { stationId: entry.station?.station_id ?? "" });
  if (network === "nwac") return nwacDepth(text, { nwacId: entry.station?.station_id ?? "" });
  if (network === "slf-imis") return slfImisDepth(text, { code: entry.station?.station_id ?? "" });
  // lwd-smet (§20.23) and lwd-bayern (§20.24): the one evidence dispatch; the capture stamp (required, the main loop
  // checks it) is cut off, and the rest of the name must be exactly the entry's own file name
  if (network === "lwd-smet" || network === "lwd-bayern")
    return parseEvidenceBody(
      entry,
      name.replace(/^[0-9]{8}T[0-9]{6}Z_/, ""),
      network === "lwd-smet" ? bytes : text,
      capturedMs,
    );
  // a saved body has no request URL (§20.21, §20.25): the station is bound by the anchored file name
  // [<capture>_]suedtirol-<SCODE>.json or [<capture>_]arpav-<codseqst>.json or [<capture>_]avalanche-canada-<ID>.json (this entry's own station id, and for arpav
  // also its arpav_codice); the capture stamp, when the name has one, is the fetch time of the clock rule
  if (network === "suedtirol-meteo" || network === "arpav" || network === "avalanche-canada") {
    const m = /^(?:([0-9]{8}T[0-9]{6}Z)_)?([^_].*)$/.exec(name);
    const s = m?.[1];
    const at =
      s === undefined
        ? null
        : Date.parse(
            `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}T${s.slice(9, 11)}:${s.slice(11, 13)}:${s.slice(13, 15)}Z`,
          );
    return parseEvidenceBody(
      entry,
      m?.[2] ?? name,
      text,
      at !== null && Number.isNaN(at) ? null : at,
    );
  }
  if (network === "geosphere-tawes")
    return tawesDepth(text, { stationId: entry.station?.station_id ?? "" });
  // §20.26: a full SD.csv body or its column extract; the station is the column of its id
  if (network === "bc-asws")
    return bcAswsDepth(text, { stationId: entry.station?.station_id ?? "", capturedMs });
  if (network === "swob-bc-tran") {
    const hour = swobFileHour(name);
    if (hour === null)
      throw new Error("the file name must end with its UTC hour: <capture>_<YYYYMMDD>_<HH>.xml");
    return swobBcTranDepth(text, { stationId: entry.station?.station_id ?? "", hour });
  }
  if (network === "meteofrance-obs") {
    const date = meteofranceObsFileDate(name);
    if (date === null)
      throw new Error(
        "the file name must end with its UTC hour: <capture>_mfobs_<YYYYMMDD>T<HH>.json",
      );
    return meteofranceObsDepth(text, { stationId: entry.station?.station_id ?? "", date });
  }
  if (network === "eccc-swob") {
    const hour = swobFileHour(name);
    if (hour === null)
      throw new Error("the file name must end with its UTC hour: <capture>_<YYYYMMDD>_<HH>.xml");
    return swobDepth(text, {
      stationId: entry.station?.station_id ?? "",
      mscId: entry.station?.msc_id,
      hour,
    });
  }
  throw new Error(`source ${entry.id.toString()}: network ${String(network)} has no depth reader`);
}

/** `<value><unit>` of `settle-manual --anchor` in the entry's units when exact, else whole mm. */
export function typedDepth(mm: number, units: SourceEntry["units"]): string {
  if (units === "cm" && mm % 10 === 0) return `${(mm / 10).toString()}cm`;
  if (units === "in") {
    const inches = Math.ceil((mm * 10) / 254);
    if (Math.floor((inches * 254) / 10) === mm) return `${inches.toString()}in`;
  }
  return `${mm.toString()}mm`;
}

const hhmm = (ms: number, tz: string): string => instantToLocal(BigInt(Math.floor(ms / 1000)), tz);

/** Runs the tool; resolves to the exit code (0 printed, 2 refused). */
export function runDepthAnchors(io: AdminIo): number {
  const refuse = (m: string): 2 => {
    io.stderr(m.startsWith("refused: ") ? m : `refused: ${m}`);
    return 2;
  };
  let args: DepthAnchorsArgs;
  try {
    args = parseDepthAnchorsArgs(io.argv);
  } catch (e) {
    if (e instanceof UsageError) return refuse(e.message);
    throw e;
  }
  let entry: SourceEntry | undefined;
  try {
    entry = loadSources(args.sources, lockPathFor(args.sources)).get(args.source);
  } catch (e) {
    return refuse(e instanceof Error ? e.message : String(e));
  }
  if (entry === undefined) return refuse(`source ${args.source.toString()} is not in sources.yaml`);
  if (entry.metric !== "DEPTH_GAIN" || entry.max_hs_mm === undefined)
    return refuse(`source ${args.source.toString()} is not a DEPTH_GAIN source`);
  const maxHs = entry.max_hs_mm;

  // evidence: every file is one block of a snapshot; a snapshot = the files sharing one capture stamp
  // (the YYYYMMDDTHHMMSSZ at the start of the name; a JMA capture has two 3-hour blocks; a SWOB-ML capture has the
  // recorder's hourly files, named <capture>_<YYYYMMDD>_<HH>.xml = the capture stamp + "_" + the recorder's own file
  // name for the hour, so a body can be copied straight from the recorder's archive; §20.11)
  const seenPaths = new Set<string>();
  const seenHours = new Set<string>();
  const parsed: { path: string; file: SnapshotFile }[] = [];
  for (const p of args.evidence) {
    if (seenPaths.has(p)) return refuse(`evidence ${p} is given twice`);
    seenPaths.add(p);
    const stamp = captureStamp(p);
    const captured = captureTime(p);
    if (stamp === null || captured === null)
      return refuse(
        `evidence ${p}: the file name must start with its capture time YYYYMMDDTHHMMSSZ`,
      );
    let text: string;
    let bytes: Uint8Array;
    try {
      const st = statSync(p);
      if (!st.isFile()) return refuse(`evidence ${p} is not a regular file`);
      if (st.size > MAX_EVIDENCE_BYTES) return refuse(`evidence ${p} is larger than 20 MiB`);
      bytes = readFileSync(p);
      // §20.23: an lwd-smet body is the gzip file as served (read from the bytes); every other body is decoded the one way
      text = entry.station?.network === "lwd-smet" ? "" : decodeBody(bytes);
    } catch {
      return refuse(`evidence ${p} is missing or unreadable`);
    }
    let parse: DepthParse;
    try {
      parse = parseBody(entry, text, basename(p), captured, bytes);
    } catch (e) {
      return refuse(`evidence ${p}: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (isSwobNetwork(entry.station?.network)) {
      const key = `${stamp}|${swobFileHour(basename(p)) ?? ""}`;
      if (seenHours.has(key))
        return refuse(`evidence ${p}: the same UTC hour twice in capture ${stamp}`);
      seenHours.add(key);
    }
    parsed.push({ path: p, file: { name: basename(p), stamp, captured, parse } });
  }
  if (entry.station?.network === "meteofrance-obs") {
    // §20.22 ruling 10: only a complete (five hours) or final (13:00 local on) round can reach the anchor
    const byStamp = new Map<string, SnapshotFile[]>();
    for (const f of parsed.map((x) => x.file))
      byStamp.set(f.stamp, [...(byStamp.get(f.stamp) ?? []), f]);
    for (const group of byStamp.values()) {
      const items = group.map((f) => ({
        hourMs: Date.parse(meteofranceObsFileDate(f.name) ?? ""),
        parse: f.parse,
      }));
      const adj = meteofranceObsRoundParses(
        items,
        group.reduce((m, f) => Math.max(m, f.captured), 0),
        entry.day.tz,
        entry.day.ends_at,
      );
      group.forEach((f, k) => {
        f.parse = adj[k] ?? f.parse;
      });
    }
  }
  const { snapshots: snaps, duplicates, notes } = buildSnapshots(parsed.map((x) => x.file));

  const tz = entry.day.tz;
  const out = (l: string): void => {
    io.stdout(l);
  };
  out(
    `source ${entry.id.toString()}: ${entry.name}; units ${entry.units}; max_hs_mm ${maxHs.toString()}`,
  );
  out(
    `evidence: ${parsed.length.toString()} file(s) in ${snaps.length.toString()} snapshot(s), oldest capture first; ${duplicates.toString()} identical duplicate reading(s) merged`,
  );
  for (const sn of snaps)
    if (sn.dropped > 0)
      out(
        `snapshot ${sn.stamp}: dropped ${sn.dropped.toString()} row(s) dated after its capture time`,
      );
  for (const c of notes) out(c);

  for (const local of args.at) {
    let a: bigint;
    try {
      a = localToInstant(local, tz);
    } catch (e) {
      return refuse(`--at ${local}: ${e instanceof Error ? e.message : String(e)}`);
    }
    const anchorMs = Number(a) * 1000;
    const reach = anchorMs + ANCHOR_WINDOW_MS;
    out("");
    out(`anchor ${local} (${tz}) = ${utcStamp(a)} UTC`);
    // §20.3 items 2 and 3 (depth-snapshots.ts)
    const { pinned, lastNone, qualifying, revisions } = resolveAnchor(snaps, anchorMs, maxHs, {
      jmaBlocks: entry.station?.network === "jma-amedas",
      swobHours: isSwobNetwork(entry.station?.network),
    });
    const shown = pinned ?? lastNone;
    if (shown !== null) {
      for (const u of shown.r.used)
        out(
          `  ${hhmm(u.at_ms, tz)} | ${utcStamp(BigInt(Math.floor(u.at_ms / 1000)))} UTC  ${u.mm.toString()} mm`,
        );
      out(
        `  readings used: ${shown.r.used.length.toString()} (from ${(ANCHOR_WINDOW_MS / 60_000).toString()} min before to ${(ANCHOR_WINDOW_MS / 60_000).toString()} min after), snapshot ${shown.sn.stamp}`,
      );
    } else out("  readings used: 0");
    if (pinned !== null) {
      out(`  lower median: ${pinned.r.mm.toString()} mm`);
      out(`  valid: yes -> --anchor "${local}"=${typedDepth(pinned.r.mm, entry.units)}`);
      for (const rv of revisions)
        out(
          `  revision: snapshot ${rv.sn.stamp} gives ${rv.mm.toString()} mm, not the pinned ${pinned.r.mm.toString()} mm of snapshot ${pinned.sn.stamp}; the pinned value counts, tell the owner`,
        );
    } else if (qualifying === 0) {
      // no snapshot reaches the anchor + 120 min: a value read now could differ from the final one
      out(
        `  valid: no, incomplete (no snapshot reaches the anchor + 120 min = ${utcStamp(BigInt(Math.floor(reach / 1000)))} UTC; no value)`,
      );
    } else if (lastNone !== null) {
      out(
        `  lower median: none; valid: no, ${lastNone.r.none} (${lastNone.r.none === "few" ? "fewer than 3 valid readings" : "fewer than half of the readings within 100 mm of the median"})`,
      );
    }
  }
  return 0;
}

if (import.meta.main) await cliMain((io) => Promise.resolve(runDepthAnchors(io)));
