// Shared inputs for the R1 reader tests (docs/oracle.md §3.3, §11.2): MeteoSwiss source entries as
// the loader returns them, a RawResponse builder, and the offline guard (§12.2: globalThis.fetch is a
// throwing stub and the tests assert it was never called).
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import type { RawResponse } from "../../src/adapter.ts";
import type { SourceEntry } from "../../src/sources.ts";

export const MS_FIXTURES = fileURLToPath(
  new URL("../fixtures/sources/meteoswiss/", import.meta.url),
);

export const NIME_HEADER = "station_abbr;reference_timestamp;rre150d0;hns000d0;hto000d0";

/** The id 200 entry of oracle/sources.yaml, as an automatic (`meteoswiss-nime@1`) entry. */
export function zerEntry(over: Partial<SourceEntry> = {}): SourceEntry {
  return {
    id: 200,
    key: "meteoswiss-zer",
    status: "enabled",
    settlement: "auto",
    kind: "station",
    resort: "Zermatt",
    region: "Alps",
    name: "MeteoSwiss manual station Zermatt (ZER), daily fresh snow hns000d0",
    publisher: "MeteoSwiss",
    url: "https://data.geo.admin.ch/ch.meteoschweiz.ogd-nime/zer/ogd-nime_zer_d_recent.csv",
    named_by_resort: false,
    resort_lat: 46.0212,
    resort_lon: 7.7493,
    resort_base_m: 1620,
    resort_top_m: 3883,
    station: {
      name: "MeteoSwiss Zermatt ZER",
      network: "meteoswiss",
      station_id: "ZER",
      lat: 46.029272,
      lon: 7.752433,
      elevation_m: 1638,
      distance_km: 0.93,
    },
    history: true,
    publish_lag_min: 150,
    metric: "HN_SUM",
    tz: "Europe/Zurich",
    day: { tz: "UTC", ends_at: "06:00", label: "start" },
    units: "cm",
    decimal_comma: false,
    encoding: "latin1",
    markers: { zero: [], trace: [], missing: [""], not_final: [] },
    max_daily_mm: 1500,
    allowed_hosts: ["data.geo.admin.ch"],
    endpoint: "https://data.geo.admin.ch/ch.meteoschweiz.ogd-nime/zer/ogd-nime_zer_d_recent.csv",
    fetch_at: ["08:30Z", "12:30Z"],
    parser: { engine: "meteoswiss-nime@1", extract: { field: "hns000d0" } },
    ...over,
  };
}

/** The id 202 entry (Davos DAV), automatic. */
export function davEntry(over: Partial<SourceEntry> = {}): SourceEntry {
  return zerEntry({
    id: 202,
    key: "meteoswiss-dav",
    resort: "Davos",
    name: "MeteoSwiss manual station Davos (DAV), daily fresh snow hns000d0",
    url: "https://data.geo.admin.ch/ch.meteoschweiz.ogd-nime/dav/ogd-nime_dav_d_recent.csv",
    endpoint: "https://data.geo.admin.ch/ch.meteoschweiz.ogd-nime/dav/ogd-nime_dav_d_recent.csv",
    resort_lat: 46.7918,
    resort_lon: 9.821,
    resort_base_m: 1124,
    resort_top_m: 2844,
    station: {
      name: "MeteoSwiss Davos DAV",
      network: "meteoswiss",
      station_id: "DAV",
      lat: 46.812969,
      lon: 9.843558,
      elevation_m: 1594,
      distance_km: 2.91,
    },
    publish_lag_min: 330,
    ...over,
  });
}

export const sha256hex = (b: Uint8Array | string): string =>
  createHash("sha256").update(b).digest("hex");

/** A RawResponse as fetch.ts would return it. */
export function rawResponse(
  body: Uint8Array | string,
  over: Partial<Omit<RawResponse, "body">> = {},
): RawResponse {
  const bytes = typeof body === "string" ? new Uint8Array(Buffer.from(body, "latin1")) : body;
  const url =
    over.url ?? "https://data.geo.admin.ch/ch.meteoschweiz.ogd-nime/zer/ogd-nime_zer_d_recent.csv";
  return {
    url,
    final_url: over.final_url ?? url,
    status: over.status ?? 200,
    headers: over.headers ?? { "content-type": "text/csv" },
    body: bytes,
    body_sha256: over.body_sha256 ?? sha256hex(bytes),
    fetched_at_ms: over.fetched_at_ms ?? Date.parse("2026-11-30T08:30:00Z"),
  };
}

/** A DNS lookup stub that resolves every host to one public address (R1 review: injected lookup). */
export const publicLookup = (): Promise<string[]> => Promise.resolve(["8.8.8.8"]);

/** Builds an ogd-nime CSV: header + rows, CRLF line ends, final CRLF. */
export function nimeCsv(rows: string[], opts: { eol?: string; header?: string } = {}): string {
  const eol = opts.eol ?? "\r\n";
  return [opts.header ?? NIME_HEADER, ...rows].map((l) => l + eol).join("");
}

/** One data row: `abbr;DD.MM.YYYY 00:00;rre;hns;hto`. */
export function nimeRow(abbr: string, ddmmyyyy: string, hns: string, rre = "0", hto = "0"): string {
  return `${abbr};${ddmmyyyy} 00:00;${rre};${hns};${hto}`;
}

/**
 * Replaces globalThis.fetch with a stub that throws and counts calls (§12.2). Returns the counter
 * reader; the caller asserts it is 0 at the end.
 */
export function installOfflineFetch(): () => number {
  let calls = 0;
  const stub = (): Promise<Response> => {
    calls++;
    throw new Error("network access in an offline test");
  };
  globalThis.fetch = stub;
  return () => calls;
}
