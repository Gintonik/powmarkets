// Station wording for depth-gain markets (docs/oracle.md §20; display only).
import { elevLabel, type UnitsHint } from "./units.ts";

const NETWORKS: Readonly<Record<string, string>> = {
  "nrcs-snotel": "NRCS SNOTEL",
  "jma-amedas": "JMA AMeDAS",
  jma: "JMA",
  meteoswiss: "MeteoSwiss",
  geosphere: "GeoSphere Austria",
  meteofrance: "Météo-France",
  "noaa-acis": "NOAA",
  eccc: "Environment Canada",
};

export function networkName(network: string): string {
  return Object.hasOwn(NETWORKS, network) ? (NETWORKS[network] as string) : network;
}

/** "Sounkyo (JMA AMeDAS, 540 m)" or, in imperial, "(..., 1,772 ft)". */
export function stationLabel(
  st: { name: string; network: string; elevation_m: number },
  hint: UnitsHint | null = "metric",
): string {
  return `${st.name} (${networkName(st.network)}, ${elevLabel(st.elevation_m, hint)})`;
}

/** Short network names for the station line ("JMA", not "JMA AMeDAS"). The POW Map mirrors these (pow-map
 *  src/markets.ts SHORT_NETWORK / stationBareName): the same station reads the same on both. */
const SHORT_NETWORK: Readonly<Record<string, string>> = {
  "nrcs-snotel": "SNOTEL",
  "jma-amedas": "JMA",
  jma: "JMA",
  nwac: "NWAC",
  "slf-imis": "SLF",
  "suedtirol-meteo": "South Tyrol",
  "lwd-smet": "LWD",
  "geosphere-tawes": "GeoSphere",
  geosphere: "GeoSphere",
  meteoswiss: "MeteoSwiss",
  meteofrance: "Météo-France",
  "noaa-acis": "NOAA",
};

const PREFIXES = [
  "JMA AMeDAS", "NRCS", "SLF IMIS", "GeoSphere TAWES", "NWAC", "MeteoSwiss", "GeoSphere", "Meteo-France", "Météo-France",
  "NOAA COOP", "JMA", "LWD Tirol", "LWD Vorarlberg", "LWD Salzburg", "LWD Oberösterreich", "Südtirol Meteo", "BC ASWS", "BC MoTI",
];

/** The station's own name without the network or the ID: "JMA AMeDAS Sounkyo 12471" -> "Sounkyo". */
export function stationBareName(name: string, network: string): string {
  let n = name.trim();
  const prefixes = [networkName(network), SHORT_NETWORK[network] ?? "", ...PREFIXES].filter(Boolean).sort((a, b) => b.length - a.length);
  for (const p of prefixes)
    if (n.toLowerCase().startsWith(p.toLowerCase() + " ")) {
      n = n.slice(p.length).trim();
      break;
    }
  n = n.replace(/\s*\((?=[^)]*\d)[A-Z0-9 ]+\)\s*$/i, ""); // "(WFJ2)", "(12471)"
  n = n.replace(/\s+SNOTEL\s+\d+$/i, "").replace(/\s+\d{3,}$/, ""); // "SNOTEL 1103", trailing IDs
  n = n.replace(/^[-–\s]+|[-–\s]+$/g, "");
  return n || name;
}

/** "JMA Sounkyo, 540 m" (or "1,772 ft"): the market page and the POW Map say it the same way. */
export function stationShort(st: { name: string; network: string; elevation_m: number }, hint: UnitsHint | null = "metric"): string {
  const net = Object.hasOwn(SHORT_NETWORK, st.network) ? (SHORT_NETWORK[st.network] as string) : networkName(st.network);
  return `${net} ${stationBareName(st.name, st.network)}, ${elevLabel(st.elevation_m, hint)}`;
}

/** The full name with network and ID, for the tooltip: "JMA AMeDAS Sounkyo 12471 (JMA AMeDAS)". */
export function stationFull(st: { name: string; network: string }): string {
  return `${st.name} (${networkName(st.network)})`;
}

/** Rules v4 put the station into the on-chain resort ("Kurodake (Sounkyo, 540 m, snow-depth station)");
 *  cards and titles show only the resort. Any other name is returned unchanged. */
export function displayResort(resort: string): string {
  const m = /^(.+?) \([^()]*, -?\d+ m, snow-depth station\)$/.exec(resort);
  return m ? (m[1] as string) : resort;
}
