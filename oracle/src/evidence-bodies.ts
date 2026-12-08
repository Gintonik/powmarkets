// Depth bodies of an evidence bundle that carry no station field in the body, or that need the entry (docs/oracle.md
// §20.20, §20.21, §20.22, §20.23, §20.24, §20.25, §20.26, §20.27, §20.30): the one dispatch of scripts/verify-evidence.ts. Where the
// body has no station field the station is bound by the file name inside the bundle (`suedtirol-<SCODE>.json`,
// `arpav-<codseqst>.json`, `avalanche-canada-<ID>.json`, `lwd-bayern-<ID>.json`, `lwd-smet-<ID>.smet.gz`), which must be this entry's own station id,
// exactly as the admin depth-anchors tool does. Every body is decoded the one way (`decodeBody`, §20.26); an lwd-smet
// body is the gzip file as served and is read from its bytes. Pure; no clock, files or network.
import {
  arpavDepth,
  avalancheCanadaDepth,
  bcAswsDepth,
  decodeBody,
  lwdBayernDepth,
  lwdSmetDepthGz,
  lwdSmetServiceOfUrl,
  meteofranceObsDepth,
  nwacDepth,
  slfImisDepth,
  suedtirolDepth,
  swobBcTranDepth,
  tawesDepth,
} from "./depth-readers.ts";
import type { DepthParse } from "./depth-readers.ts";
import { lwdSmetFile, meteofranceObsFileDate, swobFileHour } from "./depth-snapshots.ts";
import type { SourceEntry } from "./sources.ts";

/** The networks `parseEvidenceBody` reads (the others of an evidence bundle are read inline by verify-evidence). */
export const EVIDENCE_BODY_NETWORKS: readonly string[] = Object.freeze([
  "suedtirol-meteo",
  "arpav",
  "lwd-bayern",
  "lwd-smet",
  "bc-asws",
  "swob-bc-tran",
  "avalanche-canada",
  "geosphere-tawes",
  "slf-imis",
  "nwac",
  "meteofrance-obs",
]);

/**
 * Reads a saved depth body of one of EVIDENCE_BODY_NETWORKS; throws `depth reader: ...` / a file-name refusal.
 * `name` = the file name inside the bundle (after the capture stamp), `capturedMs` = the capture stamp (null: none).
 */
export function parseEvidenceBody(
  entry: SourceEntry,
  name: string,
  body: Uint8Array | string,
  capturedMs: number | null,
): DepthParse {
  const network = entry.station?.network;
  const stationId = entry.station?.station_id ?? "";
  if (network === "lwd-smet") {
    if (typeof body === "string") throw new Error("an lwd-smet body is read from its bytes");
    if (name !== lwdSmetFile(stationId))
      throw new Error(`the file name must be ${lwdSmetFile(stationId)} (this entry's station)`);
    const service = lwdSmetServiceOfUrl(entry.endpoint);
    if (service === null) throw new Error("the entry endpoint is not an lwd-smet weekly file");
    return lwdSmetDepthGz(body, { stationId, service });
  }
  const text = typeof body === "string" ? body : decodeBody(body);
  if (network === "suedtirol-meteo") {
    const code = /^suedtirol-([0-9]{5}[A-Z]{2})\.json$/.exec(name)?.[1];
    if (code !== stationId)
      throw new Error(
        `the file name must be suedtirol-${stationId}.json (this source's station code)`,
      );
    return suedtirolDepth(text, { stationId, url: null });
  }
  if (network === "arpav") {
    const code = /^arpav-(3[0-9]{8})\.json$/.exec(name)?.[1];
    if (code !== stationId)
      throw new Error(`the file name must be arpav-${stationId}.json (this source's codseqst)`);
    const codice = entry.station?.arpav_codice;
    if (codice === undefined) throw new Error("the entry has no arpav_codice");
    return arpavDepth(text, { stationId, codice, url: null, fetchedAtMs: capturedMs });
  }
  if (network === "lwd-bayern") {
    const id = /^lwd-bayern-([1-9][0-9]{0,2})\.json$/.exec(name)?.[1];
    if (id !== stationId)
      throw new Error(
        `the file name must be lwd-bayern-${stationId}.json (this source's station id)`,
      );
    return lwdBayernDepth(text, { stationId, url: null, fetchedAtMs: capturedMs });
  }
  if (network === "avalanche-canada") {
    // §20.30: the station is bound by the file name (the request URL is not kept in a bundle); every row names it too
    const id = /^avalanche-canada-([1-9][0-9]{0,3})\.json$/.exec(name)?.[1];
    if (id !== stationId)
      throw new Error(
        `the file name must be avalanche-canada-${stationId}.json (this source's station id)`,
      );
    return avalancheCanadaDepth(text, { stationId, url: null });
  }
  if (network === "bc-asws") {
    // §20.26: a full SD.csv body or its column extract; the station is the column of its id
    if (capturedMs === null) throw new Error("a bc-asws body needs its capture time");
    return bcAswsDepth(text, { stationId, capturedMs });
  }
  if (network === "swob-bc-tran")
    return swobBcTranDepth(text, { stationId, hour: swobFileHour(name) ?? "" });
  if (network === "geosphere-tawes") return tawesDepth(text, { stationId });
  if (network === "slf-imis") return slfImisDepth(text, { code: stationId });
  if (network === "nwac") return nwacDepth(text, { nwacId: stationId });
  if (network === "meteofrance-obs") {
    // §20.22: the request date is bound by the file name `mfobs_<YYYYMMDD>T<HH>.json` (the URL is not kept in a bundle)
    const date = meteofranceObsFileDate(name);
    if (date === null)
      throw new Error(
        "the file name must end with its UTC hour: <capture>_mfobs_<YYYYMMDD>T<HH>.json",
      );
    return meteofranceObsDepth(text, { stationId, date });
  }
  throw new Error(`network ${String(network)} is not read by parseEvidenceBody`);
}
