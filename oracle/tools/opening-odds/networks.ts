// The network table of the opening-odds tool (docs/pricing.md §11.14 A27): one plan per depth network the oracle
// reads. `price`, `attach`, `create-check` and `learn` take their station hosts, key patterns, units and check path
// from here (no second list). SNOTEL, JMA and NWAC keep their own check code (A16, A21) and are listed by name, host
// and key pattern only; every newer network uses the generic round check (A27.3).
// Only a type import: schema.ts and station.ts both read this file.
import type { Network } from "../../src/sources.ts";

/** The depth networks of the oracle (oracle/src/sources.ts DEPTH_ONLY_NETWORKS). */
export type DepthNetwork = Extract<
  Network,
  | "nrcs-snotel"
  | "jma-amedas"
  | "eccc-swob"
  | "nwac"
  | "slf-imis"
  | "suedtirol-meteo"
  | "geosphere-tawes"
  | "lwd-bayern"
  | "arpav"
  | "lwd-smet"
  | "bc-asws"
  | "swob-bc-tran"
  | "avalanche-canada"
  | "meteofrance-obs"
>;

export interface NetworkPlan {
  /** the station host, as the oracle pins it (docs/oracle.md §20.4) */
  host: string;
  /** the <station_id> part of the station key `<network>:<station_id>` */
  keyRe: RegExp;
  /** the entry units `price` accepts for this network */
  units: readonly ("in" | "cm")[];
  /** A16/A21 code path, or the A27 generic round check */
  check: "snotel" | "jma" | "nwac" | "round";
  /** every host the network may be read from (an entry pins one of them); absent = only `host` (docs/oracle.md §20.23) */
  hosts?: readonly string[];
  /** the entry must carry its recorded `consent` (docs/oracle.md §20.18, §20.23) */
  consent?: true;
  /** the station body is a gzip file: decoded by the oracle's size-capped gunzip before parsing */
  gz?: true;
}

export const SNOTEL_HOST = "wcc.sc.egov.usda.gov";
export const JMA_HOST = "www.jma.go.jp";
export const NWAC_HOST = "nwac.us";
export const SLF_HOST = "measurement-api.slf.ch";
export const SUEDTIROL_HOST = "geoservices.buergernetz.bz.it";
export const TAWES_HOST = "dataset.api.hub.geosphere.at";
export const SWOB_HOST = "dd.weather.gc.ca";
export const LWD_BAYERN_HOST = "api-la-dok.bayern.de";
export const ARPAV_HOST = "api.arpa.veneto.it";
export const LWD_TIROL_HOST = "wiski.tirol.gv.at";
export const LWD_LAWINEN_HOST = "lawinen.at";
export const BC_ASWS_HOST = "www.env.gov.bc.ca";
export const AVALANCHE_CANADA_HOST = "weather.prod.avalanche.ca";
export const METEOFRANCE_OBS_HOST = "public-api.meteofrance.fr";

/** The key pattern the three earlier networks have always had. */
const EARLIER_KEY = /^[A-Za-z0-9:]{1,40}$/;

const plan = (p: NetworkPlan): NetworkPlan =>
  Object.freeze({ ...p, units: Object.freeze([...p.units]) });

/** A27 review 5, 6: `satisfies Record<DepthNetwork, NetworkPlan>` (one of the listed networks without a plan fails to compile; a new oracle depth network is caught by the completeness test; indexable by string for callers); the table, each plan and each units array are frozen. */
export const NETWORK_PLANS: Readonly<Record<string, NetworkPlan>> = Object.freeze({
  "nrcs-snotel": plan({
    host: SNOTEL_HOST,
    keyRe: EARLIER_KEY,
    units: ["in", "cm"],
    check: "snotel",
  }),
  "jma-amedas": plan({ host: JMA_HOST, keyRe: EARLIER_KEY, units: ["cm"], check: "jma" }),
  nwac: plan({
    host: NWAC_HOST,
    keyRe: EARLIER_KEY,
    units: ["in"],
    check: "nwac",
    consent: true,
  }),
  "slf-imis": plan({ host: SLF_HOST, keyRe: /^[A-Z]{3,4}[0-9]$/, units: ["cm"], check: "round" }),
  "suedtirol-meteo": plan({
    host: SUEDTIROL_HOST,
    keyRe: /^[0-9]{5}[A-Z]{2}$/,
    units: ["cm"],
    check: "round",
  }),
  "geosphere-tawes": plan({
    host: TAWES_HOST,
    keyRe: /^[1-9][0-9]{3,6}$/,
    units: ["cm"],
    check: "round",
  }),
  "eccc-swob": plan({ host: SWOB_HOST, keyRe: /^[A-Z]{4}$/, units: ["cm"], check: "round" }),
  // docs/oracle.md §20.24: consent-gated (like nwac: the request ledger and the consent check apply), one fixed URL
  "lwd-bayern": plan({
    host: LWD_BAYERN_HOST,
    keyRe: /^[1-9][0-9]{0,2}$/,
    units: ["cm"],
    check: "round",
    consent: true,
  }),
  // docs/oracle.md §20.25: ARPAV (consent-gated; one request per run: the table URL is the entry endpoint)
  arpav: plan({
    host: ARPAV_HOST,
    keyRe: /^3[0-9]{8}$/,
    units: ["cm"],
    check: "round",
    consent: true,
  }),
  // docs/oracle.md §20.23: LWD SMET weekly gzip files, two hosts, consent-gated, one request per run
  "lwd-smet": plan({
    host: LWD_TIROL_HOST,
    hosts: Object.freeze([LWD_TIROL_HOST, LWD_LAWINEN_HOST]),
    keyRe: /^[A-Z]{4,5}[0-9]$/,
    units: ["cm"],
    check: "round",
    consent: true,
    gz: true,
  }),
  // docs/oracle.md §20.26: one shared SD.csv (every station a column); the one URL is fetched once for the 3 mornings
  "bc-asws": plan({
    host: BC_ASWS_HOST,
    keyRe: /^[0-9][A-Z][0-9]{2}A?[A-Z]$/,
    units: ["cm"],
    check: "round",
  }),
  // docs/oracle.md §20.27: BC Ministry of Transportation stations, SWOB-ML partner path
  "swob-bc-tran": plan({ host: SWOB_HOST, keyRe: /^[0-9]{5}$/, units: ["cm"], check: "round" }),
  // docs/oracle.md §20.30: Avalanche Canada station measurements (consent-gated); one request per run: one window
  // covers the newest three eligible mornings
  "avalanche-canada": plan({
    host: AVALANCHE_CANADA_HOST,
    keyRe: /^[1-9][0-9]{0,3}$/,
    units: ["cm"],
    check: "round",
    consent: true,
  }),
  // docs/oracle.md §20.22: Meteo-France DPObs (keyed API, series in metres). The pricing tool reads no keyed API and
  // has no metre grid: `units` is empty, so `price` refuses an entry of this network (network/units not supported)
  "meteofrance-obs": plan({
    host: METEOFRANCE_OBS_HOST,
    keyRe: /^[0-9]{8}$/,
    units: [],
    check: "round",
  }),
} satisfies Record<DepthNetwork, NetworkPlan>);

/** The plan of a network (own keys only), or undefined. */
export const planOf = (network: string): NetworkPlan | undefined =>
  Object.hasOwn(NETWORK_PLANS, network) ? NETWORK_PLANS[network] : undefined;

/** A27.6: one message per depth network without a plan, in list order. */
export function planGaps(depthNetworks: readonly string[]): string[] {
  return depthNetworks
    .filter((n) => !Object.hasOwn(NETWORK_PLANS, n))
    .map(
      (n) =>
        `pricing has no plan for depth network ${n}: add it to oracle/tools/opening-odds/networks.ts (docs/pricing.md A27)`,
    );
}
