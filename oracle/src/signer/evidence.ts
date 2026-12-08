// Evidence bundles of one signer (docs/oracle.md §8, §19.1 "Per-signer evidence directories", D23). They live in
// the signer's own state directory: `<state>/evidence/<market address>/`, mode 0700, written when a market is
// `Disputed`. The text files stay for good; the `bodies/` (and `depth/`) directory goes 30 days after the market was first seen
// final (by chain time). No signature bytes, token, key, path of a credential or RPC URL is ever written here.
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { parserFor } from "../adapter.ts";
import type { Archive } from "../archive.ts";
import { wallSeconds, windowDays } from "../days.ts";
import {
  lwdSmetFile,
  meteofranceObsUrlDate,
  resolveAnchor,
  swobHourId,
} from "../depth-snapshots.ts";
import type { Snapshot } from "../depth-snapshots.ts";
import { meteofranceObsRoundFor } from "../meteofrance-round.ts";
import type { PinStore } from "../pins.ts";
import { finalSeenAt, FINAL_KEEP_MS } from "../prune.ts";
import { bcAswsExtract, decodeBody } from "../depth-readers.ts";
import { isSwobNetwork, type SourceEntry } from "../sources.ts";

export const evidenceDir = (stateDir: string, market: string): string =>
  join(stateDir, "evidence", market);

/** Deletes `bodies/` of every market final for 30 days at `chainNowS`; returns those markets (sorted). */
export function pruneEvidenceBodies(o: { stateDir: string; chainNowS: bigint }): string[] {
  const root = join(o.stateDir, "evidence");
  if (!existsSync(root)) return [];
  const out: string[] = [];
  for (const market of readdirSync(root).sort()) {
    const dir = join(root, market);
    if (!statSync(dir).isDirectory() || !existsSync(join(dir, "bodies"))) continue;
    const seen = finalSeenAt(o.stateDir, market);
    if (seen === null || seen + FINAL_KEEP_MS > Number(o.chainNowS) * 1000) continue;
    rmSync(join(dir, "bodies"), { recursive: true, force: true });
    rmSync(join(dir, "depth"), { recursive: true, force: true }); // depth bodies are bodies too (§20.14.11)
    out.push(market);
  }
  return out;
}

function csvCell(v: string | number | boolean | null | undefined): string {
  const t = v === null || v === undefined ? "" : String(v);
  return /[",\n]/.test(t) ? `"${t.replaceAll('"', '""')}"` : t;
}

export interface EvidenceInput {
  stateDir: string;
  market: string; // base58 address
  onchain: Record<string, string | number | boolean | null>;
  rulesText: string | null;
  entry: SourceEntry;
  backup: SourceEntry | null;
  observation: { series_text: string; raw_data_hash: string; fetch_ids: number[] } | null;
  verdict: "agree" | "disagree" | "no data";
  archive: Archive;
  pins: PinStore;
  sinceMs: number; // window_start - 1 day
  /** Depth markets: the market window (unix seconds), for `anchors.csv`. */
  window?: { start_s: bigint; end_s: bigint };
}

/** The file name of a depth body inside its snapshot (§20.14.2): SNOTEL snotel.csv, JMA <YYYYMMDD_HH>.json, SWOB <YYYYMMDD>_<HH>.xml. */
export function depthFileName(entry: SourceEntry, url: string): string | null {
  const network = entry.station?.network;
  if (network === "nrcs-snotel") return "snotel.csv";
  if (network === "nwac") return "nwac.json";
  if (network === "slf-imis") return "slf-imis.json";
  if (network === "lwd-smet") return lwdSmetFile(entry.station?.station_id ?? "");
  if (network === "suedtirol-meteo") return `suedtirol-${entry.station?.station_id ?? ""}.json`;
  if (network === "geosphere-tawes") return "tawes.csv";
  if (network === "lwd-bayern") return `lwd-bayern-${entry.station?.station_id ?? ""}.json`;
  if (network === "arpav") return `arpav-${entry.station?.station_id ?? ""}.json`;
  if (network === "avalanche-canada")
    return `avalanche-canada-${entry.station?.station_id ?? ""}.json`;
  if (network === "bc-asws") return `bc-asws-${entry.station?.station_id ?? ""}.csv`;
  if (network === "meteofrance-obs") {
    const hour = meteofranceObsUrlDate(url);
    return hour === null ? null : `mfobs_${hour.replace(/[-:]/g, "").slice(0, 11)}.json`;
  }
  if (network === "jma-amedas") {
    const id = /(\d{8}_\d{2})\.json/.exec(url)?.[1];
    return id === undefined ? null : `${id}.json`;
  }
  if (isSwobNetwork(network)) {
    const id = swobHourId(url);
    return id === null ? null : `${id}.xml`;
  }
  return null;
}

const localMin = (tz: string, ms: number): string =>
  new Date(wallSeconds(tz, Math.floor(ms / 1000)) * 1000).toISOString().slice(0, 16);

const utcMin = (ms: number): string => `${new Date(ms).toISOString().slice(0, 16)}Z`;

/** `depth/` bodies and `anchors.csv` of a depth market (§20.14.11). Only clean rounds (parsed, clock_ok) are written. */
function writeDepthEvidence(
  i: EvidenceInput,
  dir: string,
  put: (name: string, text: string) => void,
): void {
  mkdirSync(join(dir, "depth"), { recursive: true, mode: 0o700 });
  const rounds = new Map<number, ReturnType<Archive["listFetches"]>>();
  for (const r of i.archive.listFetches(i.entry.id)) {
    if (r.slot_ms === null || r.fetched_at_ms < i.sinceMs) continue;
    const l = rounds.get(r.slot_ms) ?? [];
    l.push(r);
    rounds.set(r.slot_ms, l);
  }
  if (i.entry.station?.network === "meteofrance-obs")
    // §20.22 ruling 10: a slot whose every call failed with no response has an attempt but no row; its round is
    // still the accepted answers of the day (finality follows the slot)
    for (const slot of i.archive.attemptSlots(i.entry.id))
      if (!rounds.has(slot) && slot >= i.sinceMs) rounds.set(slot, []);
  const snaps: Snapshot[] = [];
  for (const [slot, slotRows] of [...rounds.entries()].sort((a, b) => a[0] - b[0])) {
    // §20.22 ruling 12: a Meteo-France round is exactly the accepted answers it used (some from an earlier slot of
    // the day, sss-null bodies included; failed or refused calls excluded), not the rows of its slot
    let rows = slotRows;
    let first = slotRows[0];
    if (i.entry.station?.network === "meteofrance-obs") {
      const urls = (parserFor(i.entry)?.requests(i.entry, "", "", slot) ?? []).map((q) => q.url);
      const round = meteofranceObsRoundFor(
        i.archive,
        i.entry.id,
        i.entry.station.station_id,
        i.entry.day.tz,
        slot,
        urls,
      );
      rows = round.members.map((m) => m.row);
      first = round.first?.row;
    }
    const depth = first?.parse?.ok === true ? first.parse.depth : undefined;
    // defence in depth: a slot with a bad clock check (the row that carries the parse, or any member) is never a
    // snapshot. For Meteo-France a slot whose clock check failed at any read, including the reads after the last call
    // (the service writes it to the slot's attempts, round 5), gets no `first` from meteofranceObsRoundFor, so the
    // line above already skipped it; these checks protect the other depth networks (§20.22 rounds 3 and 5)
    if (
      first === undefined ||
      first.clock_ok === false ||
      depth === undefined ||
      rows.some((r) => r.clock_ok === false)
    )
      continue;
    for (const r of rows) {
      const name = depthFileName(i.entry, r.url);
      const body = r.status === 200 ? i.archive.readBody(r.body_sha256) : null;
      if (name !== null && body !== null) {
        // §20.26: the one shared SD.csv body is written as this entry's column extract (the same readings)
        let out: Uint8Array | string = body;
        let file = `${depth.stamp}_${name}`;
        if (i.entry.station?.network === "bc-asws") {
          try {
            out = bcAswsExtract(decodeBody(body), {
              stationId: i.entry.station.station_id,
              capturedMs: depth.capture_ms,
              sha256: r.body_sha256,
            });
          } catch (e) {
            // loud, never skipped: the bundle says why this round has no body
            file += ".extract-failed.txt";
            out = `the column extract of fetch ${String(r.id)} failed: ${e instanceof Error ? e.message : String(e)}\n`;
          }
        }
        writeFileSync(join(dir, "depth", file), out, { mode: 0o600 });
      }
    }
    snaps.push({
      stamp: depth.stamp,
      captured: depth.capture_ms,
      files: [...depth.files],
      rows: new Map(depth.rows.map(([at, mm]) => [at, { mm, from: "" }])),
      times: new Set(depth.times),
      keyless: new Set(depth.keyless ?? []),
      dropped: depth.dropped,
    });
  }
  const lines = [
    "anchor_utc,anchor_local,mm_or_reason,n_valid,readings_used,pinning_stamp,slot_ms,confirmed_slot_ms,fetch_id,after_gap,revisions",
  ];
  if (i.window !== undefined) {
    let wd: ReturnType<typeof windowDays> = null;
    try {
      wd = windowDays(i.entry.day, i.window.start_s, i.window.end_s);
    } catch {
      wd = null;
    }
    const anchors = wd === null ? [] : [wd[0]?.start ?? 0n, ...wd.map((d) => d.end)];
    const network = i.entry.station?.network;
    const allRevs = i.pins.anchorRevisions(i.entry.id);
    for (const a of anchors) {
      const ms = Number(a) * 1000;
      const pin = i.pins.getAnchor(i.entry.id, ms);
      const revs = allRevs
        .filter((r) => r.anchor_ms === ms)
        .map((r) => String(r.mm))
        .join(" ");
      if (pin !== undefined) {
        lines.push(
          [
            utcMin(ms),
            localMin(i.entry.tz, ms),
            pin.mm,
            pin.n_valid,
            pin.used.map(([t, v]) => `${utcMin(t)}=${String(v)}`).join(" "),
            `${new Date(pin.capture_ms).toISOString().slice(0, 19).replace(/[-:]/g, "")}Z`,
            pin.slot_ms,
            pin.confirmed_slot_ms,
            pin.fetch_id,
            pin.after_gap,
            revs,
          ]
            .map(csvCell)
            .join(","),
        );
        continue;
      }
      const res = resolveAnchor(snaps, ms, i.entry.max_hs_mm ?? 0, {
        jmaBlocks: network === "jma-amedas",
        swobHours: isSwobNetwork(network),
      });
      const reason =
        res.qualifying === 0
          ? "no snapshot reaches the anchor + 120 min"
          : `none: ${res.lastNone?.r.none ?? "unknown"}`;
      lines.push(
        [
          utcMin(ms),
          localMin(i.entry.tz, ms),
          reason,
          res.lastNone?.r.used.length ?? 0,
          "",
          "",
          "",
          "",
          "",
          "",
          revs,
        ]
          .map(csvCell)
          .join(","),
      );
    }
  }
  put("anchors.csv", lines.join("\n") + "\n");
}

/** Writes (or rewrites) the bundle of one market. Returns its directory. */
export function writeEvidence(i: EvidenceInput): string {
  const dir = evidenceDir(i.stateDir, i.market);
  mkdirSync(join(dir, "bodies"), { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const put = (name: string, text: string): void => {
    writeFileSync(join(dir, name), text, { mode: 0o600 });
  };
  put("onchain.json", JSON.stringify(i.onchain, null, 2) + "\n");
  put("source.json", JSON.stringify({ entry: i.entry, backup: i.backup }, null, 2) + "\n");
  if (i.rulesText !== null) put("rules.txt", i.rulesText);
  if (i.observation !== null) {
    put("series.txt", i.observation.series_text);
    put("series-hash.txt", i.observation.raw_data_hash + "\n");
  }
  // snapshots.csv: every snapshot of the source (and its backup) from window_start - 1 day to now
  const ids = [i.entry.id, ...(i.backup === null ? [] : [i.backup.id])];
  const rows = [
    "source_id,fetch_id,fetched_at_utc,slot_ms,status,body_sha256,parser_ok,stamp,clock_ok",
  ];
  const shas = new Set<string>();
  for (const id of ids)
    for (const r of i.archive.listFetches(id)) {
      if (r.fetched_at_ms < i.sinceMs) continue;
      shas.add(r.body_sha256);
      rows.push(
        [
          id,
          r.id,
          new Date(r.fetched_at_ms).toISOString(),
          r.slot_ms,
          r.status,
          r.body_sha256,
          r.parse === null ? "" : r.parse.ok,
          r.stamp,
          r.clock_ok,
        ]
          .map(csvCell)
          .join(","),
      );
    }
  put("snapshots.csv", rows.join("\n") + "\n");
  // the checker's sign log: nonce, report sha256, outcome, value, hash, key holder's answer, time; no signature
  const log = ["nonce,report_sha256,outcome,value_mm,raw_data_hash,answer,at_utc"];
  for (const r of i.pins.signLog(i.market))
    log.push(
      [
        r.nonce,
        r.report_sha256,
        r.outcome,
        r.value_mm,
        r.raw_data_hash,
        r.answer,
        new Date(r.at_ms).toISOString(),
      ]
        .map(csvCell)
        .join(","),
    );
  put("sign-log.csv", log.join("\n") + "\n");
  for (const sha of shas) {
    const body = i.archive.readBody(sha);
    if (body !== null) writeFileSync(join(dir, "bodies", `${sha}.bin`), body, { mode: 0o600 });
  }
  if (i.entry.metric === "DEPTH_GAIN") writeDepthEvidence(i, dir, put);
  put("verdict.txt", i.verdict + "\n");
  return dir;
}
