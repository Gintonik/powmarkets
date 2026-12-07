// Flag parsing for the opening-odds tool (docs/pricing.md §11.2). Pure: argv in, typed arguments out.
// Every problem is a `Refused` (exit 2, one `refused: …` line). Same tokenizer rules as §18.3.
/**
 * What the tool gets from its caller: arguments, two output lines, and optionally a fetch, a clock
 * and a sleep (tests inject them). No prompt; the only environment read is learn's chain endpoint, in ./chain.ts.
 */
export interface ToolIo {
  argv: string[];
  stdout(line: string): void;
  stderr(line: string): void;
  fetch?: typeof globalThis.fetch;
  wallNowMs?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** A21.2 (price, network nwac only): the host-wide request ledger file; absent, `$XDG_STATE_HOME/pow-pricing/nwac-requests.json`. */
  nwacLedgerPath?: string;
  /** A19.4 (learn only): the cluster check; absent, learn builds it itself. */
  assertCluster?: (configCluster: string) => Promise<void>;
  /** A19.4 (learn only): base58 addresses in, index-aligned `{owner (base58), data} | null` out. */
  readMarkets?: (addresses: string[]) => Promise<({ owner: string; data: Uint8Array } | null)[]>;
}

/** Region names that are never table keys (A5). */
export const RESERVED_REGIONS: readonly string[] = [
  "pooled",
  "__proto__",
  "constructor",
  "prototype",
];

export class Refused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "Refused";
  }
}

/** A network or file I/O failure (exit 1): nothing was written. */
export class Failed extends Error {
  constructor(message: string) {
    super(message);
    this.name = "Failed";
  }
}

interface Spec {
  single: readonly string[];
  multi: readonly string[];
  bare: readonly string[];
}

function tokenize(argv: readonly string[], spec: Spec): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (let i = 0; i < argv.length; i++) {
    const name = argv[i] ?? "";
    if (!name.startsWith("--")) throw new Refused(`unexpected argument ${JSON.stringify(name)}`);
    const isBare = spec.bare.includes(name);
    const isSingle = spec.single.includes(name);
    const isMulti = spec.multi.includes(name);
    if (!isBare && !isSingle && !isMulti) throw new Refused(`unknown flag ${name}`);
    if (isBare) {
      if (out.has(name)) throw new Refused(`${name} was given twice`);
      out.set(name, [""]);
      continue;
    }
    const value = argv[i + 1];
    if (value === undefined) throw new Refused(`${name} needs a value`);
    i += 1;
    const prev = out.get(name);
    if (prev !== undefined) {
      if (isSingle) throw new Refused(`${name} was given twice`);
      prev.push(value);
    } else out.set(name, [value]);
  }
  return out;
}

function one(m: Map<string, string[]>, name: string): string {
  const v = m.get(name)?.[0];
  if (v === undefined) throw new Refused(`missing required flag ${name}`);
  return v;
}

const WINDOW_RE = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/;
function windowText(name: string, text: string): string {
  if (!WINDOW_RE.test(text))
    throw new Refused(`${name} is not YYYY-MM-DD HH:MM: ${JSON.stringify(text)}`);
  return text;
}

export interface PriceArgs {
  source: number;
  windowStart: string;
  windowEnd: string;
  records: string;
  lineCms: number[];
  region: string | null;
  sources: string | null;
  table: string | null;
  dryRun: boolean;
}
export interface AttachArgs {
  market: string;
  pricing: string;
  records: string;
  table: string | null;
  sources: string | null;
  dryRun: boolean;
}
export interface LearnArgs {
  records: string;
  history: string;
  /** the first --table is the input table (fit of --history); the others are old tables to find by sha */
  tables: string[];
  sources: string | null;
  outDir: string;
  /** A19.1: the admin config (cluster, programId) and the program IDL */
  config: string;
  idl: string;
  dryRun: boolean;
}
export interface FitArgs {
  history: string;
  out: string;
}

const PRICE_SPEC: Spec = {
  single: [
    "--source",
    "--window-start",
    "--window-end",
    "--records",
    "--region",
    "--sources",
    "--table",
  ],
  multi: ["--line-cm"],
  bare: ["--dry-run"],
};
const ATTACH_SPEC: Spec = {
  single: ["--market", "--pricing", "--records", "--table", "--sources"],
  multi: [],
  bare: ["--dry-run"],
};
const LEARN_SPEC: Spec = {
  single: ["--records", "--history", "--out-dir", "--sources", "--config", "--idl"],
  multi: ["--table"],
  bare: ["--dry-run"],
};
const FIT_SPEC: Spec = { single: ["--history", "--out"], multi: [], bare: [] };

function missing(name: string): never {
  throw new Refused(`missing required flag ${name}`);
}

export function parsePriceArgs(argv: readonly string[]): PriceArgs {
  const m = tokenize(argv, PRICE_SPEC);
  const sourceText = one(m, "--source");
  if (!/^\d+$/.test(sourceText) || BigInt(sourceText) > 65_535n)
    throw new Refused("--source must be a source id (0..65535)");
  const windowStart = windowText("--window-start", one(m, "--window-start"));
  const windowEnd = windowText("--window-end", one(m, "--window-end"));
  const records = one(m, "--records");
  const cms = m.get("--line-cm") ?? [];
  if (cms.length > 10) throw new Refused("--line-cm given more than 10 times");
  const lineCms: number[] = [];
  for (const t of cms) {
    if (!/^[1-9]\d{0,2}$/.test(t) || Number(t) > 300)
      throw new Refused(`--line-cm must be 1..300 (whole cm): ${JSON.stringify(t)}`);
    const c = Number(t);
    if (lineCms.includes(c)) throw new Refused(`duplicate --line-cm ${t}`);
    lineCms.push(c);
  }
  const region = m.get("--region")?.[0] ?? null;
  if (region !== null && !/^[A-Za-z0-9-]{1,32}$/.test(region))
    throw new Refused("--region must be none or 1..32 letters, digits or hyphens");
  if (region !== null && RESERVED_REGIONS.includes(region))
    throw new Refused(`--region ${region} is a reserved name`);
  return {
    source: Number(sourceText),
    windowStart,
    windowEnd,
    records,
    lineCms,
    region,
    sources: m.get("--sources")?.[0] ?? null,
    table: m.get("--table")?.[0] ?? null,
    dryRun: m.has("--dry-run"),
  };
}

export function parseAttachArgs(argv: readonly string[]): AttachArgs {
  const m = tokenize(argv, ATTACH_SPEC);
  const market = one(m, "--market");
  if (!/^(0|[1-9]\d*)$/.test(market) || BigInt(market) > 2n ** 64n - 1n)
    throw new Refused("--market must be a market id (canonical decimal, at most 2^64-1)");
  return {
    market,
    pricing: one(m, "--pricing"),
    records: one(m, "--records"),
    table: m.get("--table")?.[0] ?? null,
    sources: m.get("--sources")?.[0] ?? null,
    dryRun: m.has("--dry-run"),
  };
}

export function parseLearnArgs(argv: readonly string[]): LearnArgs {
  const m = tokenize(argv, LEARN_SPEC);
  return {
    records: one(m, "--records"),
    history: one(m, "--history"),
    tables: m.get("--table") ?? missing("--table"),
    sources: m.get("--sources")?.[0] ?? null,
    outDir: one(m, "--out-dir"),
    config: one(m, "--config"),
    idl: one(m, "--idl"),
    dryRun: m.has("--dry-run"),
  };
}

export function parseFitArgs(argv: readonly string[]): FitArgs {
  const m = tokenize(argv, FIT_SPEC);
  return { history: one(m, "--history"), out: one(m, "--out") };
}
