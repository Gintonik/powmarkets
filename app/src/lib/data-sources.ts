// The weather networks we read, with the credit each one's licence or consent asks for.
// The credits follow each reader's section in docs/oracle.md (§20) and the consent records; the numbers on the page are
// counted from oracle/sources.yaml at build time (lib/data-stats.ts), never typed in.
//
// status:
// - "settling": the network has enabled stations in oracle/sources.yaml (a test checks it);
// - "ready":    the reader is built and tested, no station added yet;
// - "off":      not shown (parked, or no reader yet).
// `match` names its stations in sources.yaml: the station network id and, for a shared network (lawinen.at SMET), the
// exact publisher. Every enabled station's network must be matched by a shown entry (a test checks it), so a new
// network can never settle a market without its credit on the site.
export type SourceStatus = "settling" | "ready" | "off";
export type SourceRegion = "The Alps" | "North America" | "Japan";

export interface DataSource {
  id: string;
  /** The network, as people know it. */
  name: string;
  /** The credit line, worded as the licence or the provider asks. */
  credit: string;
  url: string;
  status: SourceStatus;
  /** The page's region heading (shown entries; a test checks it). */
  region?: SourceRegion;
  /** One plain line: what it measures. */
  measures: string;
  match: readonly { network: string; publisher?: string }[];
}

export const REGION_ORDER: readonly SourceRegion[] = ["The Alps", "North America", "Japan"];

export const DATA_SOURCES: readonly DataSource[] = [
  // ---- The Alps
  {
    id: "slf",
    name: "SLF IMIS",
    credit: "WSL Institute for Snow and Avalanche Research SLF.",
    url: "https://www.slf.ch/",
    status: "settling",
    region: "The Alps",
    measures: "Automatic snow stations high in the Swiss Alps, snow depth every 30 minutes.",
    match: [{ network: "slf-imis" }],
  },
  {
    id: "geosphere",
    name: "GeoSphere Austria",
    credit: "Data source: GeoSphere Austria (CC BY 4.0).",
    url: "https://data.hub.geosphere.at/",
    status: "settling",
    region: "The Alps",
    measures: "Austria's national weather stations (TAWES), snow depth every 10 minutes.",
    match: [{ network: "geosphere-tawes" }, { network: "geosphere" }],
  },
  {
    id: "lwd-vorarlberg",
    name: "LWD Vorarlberg",
    credit: "Data: LWD Vorarlberg / lawinen.at.",
    url: "https://lawinen.at/",
    status: "settling",
    region: "The Alps",
    measures: "The avalanche service's mountain stations, snow depth every 5 minutes.",
    match: [{ network: "lwd-smet", publisher: "LWD Vorarlberg / lawinen.at" }],
  },
  {
    id: "lwd-salzburg",
    name: "LWD Salzburg",
    credit: "Data: LWD Salzburg / lawinen.at.",
    url: "https://lawinen.at/",
    status: "settling",
    region: "The Alps",
    measures: "The avalanche service's mountain stations, snow depth every 10 minutes.",
    match: [{ network: "lwd-smet", publisher: "LWD Salzburg / lawinen.at" }],
  },
  {
    id: "lwd-ooe",
    name: "LWD Oberösterreich",
    credit: "Data: LWD Oberösterreich / lawinen.at.",
    url: "https://lawinen.at/",
    status: "settling",
    region: "The Alps",
    measures: "The avalanche service's mountain stations, snow depth every 10 minutes.",
    match: [{ network: "lwd-smet", publisher: "LWD Oberösterreich / lawinen.at" }],
  },
  {
    id: "bolzano",
    name: "Südtirol Meteo",
    credit: "Data: Provincia autonoma di Bolzano – Alto Adige, Ufficio Idrografico (CC0).",
    url: "https://meteo.provincia.bz.it/",
    status: "settling",
    region: "The Alps",
    measures: "South Tyrol's mountain stations in the Dolomites, snow depth every 10 minutes.",
    match: [{ network: "suedtirol-meteo" }],
  },
  {
    id: "meteoswiss",
    name: "MeteoSwiss",
    credit: "Source: MeteoSwiss.",
    url: "https://www.meteoswiss.admin.ch/",
    status: "settling",
    region: "The Alps",
    measures: "Switzerland's national weather service: official daily snow measurements.",
    match: [{ network: "meteoswiss" }],
  },
  {
    id: "meteofrance",
    name: "Météo-France",
    credit: "Source : Météo-France. Licence Ouverte (Etalab).",
    url: "https://meteo.data.gouv.fr/",
    status: "settling",
    region: "The Alps",
    measures: "France's national weather service: official daily snow measurements in the French Alps.",
    match: [{ network: "meteofrance" }],
  },
  {
    id: "lwd-tirol",
    name: "Land Tirol – LWD Tirol",
    credit: "Data: Land Tirol – LWD Tirol.",
    url: "https://lawine.tirol.gv.at/",
    status: "ready",
    region: "The Alps",
    measures: "The avalanche service's mountain stations, snow depth every 10 minutes.",
    match: [{ network: "lwd-smet", publisher: "Land Tirol - LWD Tirol" }],
  },
  {
    id: "lwd-bayern",
    name: "Lawinenwarndienst Bayern",
    credit: "Data: Lawinenwarndienst Bayern (lawinenwarndienst.bayern.de).",
    url: "https://www.lawinenwarndienst.bayern.de/",
    status: "ready",
    region: "The Alps",
    measures: "Bavaria's avalanche service: snow depth every 10 minutes at 1,100–2,300 m.",
    match: [{ network: "lwd-bayern" }],
  },
  {
    id: "arpav",
    name: "ARPAV – Centro Valanghe di Arabba",
    credit: "Data: ARPAV – Centro Valanghe di Arabba (CC BY 4.0), https://www.arpa.veneto.it/.",
    url: "https://www.arpa.veneto.it/",
    status: "ready",
    region: "The Alps",
    measures: "The Veneto Dolomites' avalanche centre, snow depth every 30 minutes.",
    match: [{ network: "arpav" }],
  },
  // ---- North America
  {
    id: "nwac",
    name: "NWAC",
    credit: "Data: Northwest Avalanche Center (nwac.us).",
    url: "https://nwac.us/",
    status: "settling",
    region: "North America",
    measures: "The Northwest Avalanche Center's stations in the Cascades, snow depth every hour.",
    match: [{ network: "nwac" }],
  },
  {
    id: "nrcs-snotel",
    name: "NRCS SNOTEL",
    credit: "USDA Natural Resources Conservation Service (NRCS), SNOTEL network.",
    url: "https://wcc.sc.egov.usda.gov/",
    status: "settling",
    region: "North America",
    measures: "The US snow-survey network in the western mountains and Alaska, snow depth every hour.",
    match: [{ network: "nrcs-snotel" }],
  },
  {
    id: "noaa-acis",
    name: "NOAA COOP via ACIS",
    credit: "NOAA National Weather Service Cooperative Observer Program, via ACIS.",
    url: "https://www.rcc-acis.org/",
    status: "settling",
    region: "North America",
    measures: "Volunteer weather observers' official daily snowfall, through NOAA's climate data service.",
    match: [{ network: "noaa-acis" }],
  },
  {
    id: "eccc",
    name: "Environment and Climate Change Canada",
    credit: "Environment and Climate Change Canada. Contains information licensed under the Open Government Licence – Canada.",
    url: "https://open.canada.ca/en/open-government-licence-canada",
    status: "ready",
    region: "North America",
    measures: "Canada's automatic weather stations (SWOB), snow depth every hour.",
    match: [{ network: "eccc-swob" }],
  },
  {
    id: "bc-tran",
    name: "BC Ministry of Transportation and Transit (via ECCC)",
    credit:
      "Data: Environment and Climate Change Canada (MSC Datamart SWOB) / BC Ministry of Transportation and Transit. Contains information licensed under the Open Government Licence – Canada.",
    url: "https://dd.weather.gc.ca/",
    status: "settling",
    region: "North America",
    measures: "British Columbia's highway weather stations, snow depth every hour.",
    match: [{ network: "swob-bc-tran" }],
  },
  {
    id: "bc-asws",
    name: "BC snow weather stations",
    credit:
      "Data: BC Ministry of Environment and Parks, Automated Snow Weather Stations (ASWS). Contains information licensed under the Open Government Licence – British Columbia.",
    url: "https://www.env.gov.bc.ca/wsd/data_searches/snow/asws/",
    status: "settling",
    region: "North America",
    measures: "British Columbia's automated snow weather stations, snow depth every hour.",
    match: [{ network: "bc-asws" }],
  },
  {
    id: "avalanche-canada",
    name: "Avalanche Canada",
    credit:
      "Data: Avalanche Canada (stations operated by Parks Canada, the BC Ministry of Transportation and Infrastructure, and Kananaskis Country).",
    url: "https://avalanche.ca/",
    status: "settling",
    region: "North America",
    measures: "Avalanche Canada's mountain weather stations in the Rockies and Columbia Mountains, snow depth every hour.",
    match: [{ network: "avalanche-canada" }],
  },
  // ---- Japan
  {
    id: "jma",
    name: "JMA AMeDAS",
    credit: "Source: Japan Meteorological Agency website. Daily depth changes calculated by POW Markets.",
    url: "https://www.jma.go.jp/",
    status: "settling",
    region: "Japan",
    measures: "Japan's national weather stations in Hokkaido and Honshu, snow depth every hour.",
    match: [{ network: "jma-amedas" }, { network: "jma" }],
  },
  // ---- Off: parked, or no reader yet. Switch on when the reader lands, with the credit from its oracle.md section.
  { id: "met-norway", name: "MET Norway", credit: "Data from MET Norway (the Norwegian Meteorological Institute), CC BY 4.0.", url: "https://www.met.no/", status: "off", measures: "", match: [] },
  { id: "meteocat", name: "Meteocat", credit: "Data: Servei Meteorològic de Catalunya.", url: "https://www.meteo.cat/", status: "off", measures: "", match: [] },
  { id: "nys-mesonet", name: "NYS Mesonet", credit: "Data: New York State Mesonet.", url: "https://www.nysmesonet.org/", status: "off", measures: "", match: [] },
  {
    id: "quebec-melccfp",
    name: "Québec MELCCFP network",
    credit: "Data: Ministère de l'Environnement, de la Lutte contre les changements climatiques, de la Faune et des Parcs (MELCCFP), Québec.",
    url: "https://www.environnement.gouv.qc.ca/",
    status: "off",
    measures: "",
    match: [],
  },
  { id: "fmi", name: "FMI", credit: "Data: Finnish Meteorological Institute (FMI), CC BY 4.0.", url: "https://en.ilmatieteenlaitos.fi/", status: "off", measures: "", match: [] },
  { id: "shmu", name: "SHMÚ", credit: "Data: Slovenský hydrometeorologický ústav (SHMÚ).", url: "https://www.shmu.sk/", status: "off", measures: "", match: [] },
];

/** The networks shown on the site (settling first, then ready), in list order. */
export function shownDataSources(all: readonly DataSource[] = DATA_SOURCES): DataSource[] {
  return all.filter((s) => s.status !== "off");
}

/** sources.yaml networks that are never counted or shown (their entry is off). */
export function hiddenNetworks(all: readonly DataSource[] = DATA_SOURCES): string[] {
  const shown = new Set(shownDataSources(all).flatMap((s) => s.match.map((m) => m.network)));
  return [...new Set(all.filter((s) => s.status === "off").flatMap((s) => s.match.map((m) => m.network)))].filter((n) => !shown.has(n));
}

/** The shown entry that credits a station (network, and publisher for a shared network), or null. */
export function sourceFor(network: string, publisher: string | undefined, all: readonly DataSource[] = DATA_SOURCES): DataSource | null {
  for (const s of shownDataSources(all))
    for (const m of s.match) if (m.network === network && (m.publisher === undefined || m.publisher === publisher)) return s;
  return null;
}
