// Chain fixtures for `learn` (docs/pricing.md A19): a fake reader and cluster check injected on ToolIo, Market
// accounts encoded with the REAL IDL encoder (services/common/test/fixtures/builder.ts `encodeMarket`, Anchor
// BorshCoder over target/idl/pow_markets.json), market records that point at the real PDA on devnet, and
// settle-manual records that agree with the chain. Written from the spec only; no network, no keys.
//
// THE CONTRACT (A19.1, A19.4): learn takes `--config <admin config> --idl <idl>` (both required) and reads the
// chain only through the two ToolIo hooks of `ChainHooks` (oracle/test/helpers/pricing.ts): `assertCluster`
// once with config.cluster before the first read, then `readMarkets(addresses)` → index-aligned
// `({owner, data} | null)[]`. A rejection of either hook refuses the run (exit 2, nothing written).
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT } from "./paths.ts";
import { jsonText, runCli, type ChainHooks, type Net, type RunResult } from "./pricing.ts";
import { PublicKey } from "../../../services/common/src/solana.ts";
import {
  IDL_PATH,
  PROGRAM_ID,
  TOKEN_PROGRAM_ID,
} from "../../../services/common/test/helpers/env.ts";
import { accountDiscriminator, pdas } from "../../../services/common/test/helpers/program.ts";
import {
  MARKET_ACCOUNT_LEN,
  encodeMarket,
  type MarketFields,
} from "../../../services/common/test/fixtures/builder.ts";

export {
  IDL_PATH,
  MARKET_ACCOUNT_LEN,
  PROGRAM_ID,
  PublicKey,
  TOKEN_PROGRAM_ID,
  accountDiscriminator,
};
export type { MarketFields };

/** The rules hash every pricing test record uses. */
export const CHAIN_RULES = "cd".repeat(32);
/** The raw data hash of the chain report (and of an agreeing settle-manual record). */
export const CHAIN_RAW = "00".repeat(32);
/** The real devnet admin config: cluster devnet, programId = the IDL address. */
export const DEVNET_CONFIG = join(REPO_ROOT, "config", "devnet.json");
/** The two flags A19.1 adds to `learn`. */
export const CHAIN_FLAGS: readonly string[] = ["--config", DEVNET_CONFIG, "--idl", IDL_PATH];
/** A disputer key (any non-default key). */
export const DISPUTER = new PublicKey(Buffer.alloc(32, 7));

export interface ChainAccount {
  owner: string;
  data: Uint8Array;
}

/** The injected chain: accounts by base58 address, with every call recorded. */
export class FakeChain implements ChainHooks {
  readonly accounts = new Map<string, ChainAccount>();
  readonly reads: string[][] = [];
  readonly clusterCalls: string[] = [];
  readonly events: string[] = [];
  failRead: Error | null = null;
  failCluster: Error | null = null;
  /** Rewrites each reply (e.g. drops an entry: a reply of the wrong length). */
  mapReply: ((reply: (ChainAccount | null)[]) => (ChainAccount | null)[]) | null = null;
  readMarkets = (addresses: string[]): Promise<(ChainAccount | null)[]> => {
    this.events.push("read");
    this.reads.push([...addresses]);
    if (this.failRead !== null) return Promise.reject(this.failRead);
    const reply = addresses.map((a) => this.accounts.get(a) ?? null);
    return Promise.resolve(this.mapReply === null ? reply : this.mapReply(reply));
  };
  assertCluster = (cluster: string): Promise<void> => {
    this.events.push("cluster");
    this.clusterCalls.push(cluster);
    if (this.failCluster !== null) return Promise.reject(this.failCluster);
    return Promise.resolve();
  };
  /** A fresh chain with the same accounts and no recorded calls. */
  copy(): FakeChain {
    const c = new FakeChain();
    for (const [k, v] of this.accounts) c.accounts.set(k, v);
    return c;
  }
}

/** Runs the CLI in process with the chain hooks on ToolIo (no network: fetch rejects). */
export function runWithChain(
  argv: string[],
  chain: FakeChain,
  nowMs: number,
  net?: Net,
): Promise<RunResult> {
  return runCli(argv, { nowMs, chain, ...(net === undefined ? {} : { net }) });
}

export const pdaOf = (id: number | bigint): string => pdas.market(BigInt(id))[0].toBase58();
/** Unix seconds of a whole-second instant in ms. */
export const sec = (ms: number): bigint => BigInt(ms / 1000);

/** A market record moved onto the chain: cluster devnet, the real program id, `market` = PDA(market_id). */
export function chainRecord(r: Record<string, unknown>): Record<string, unknown> {
  return {
    ...r,
    cluster: "devnet",
    program_id: PROGRAM_ID.toBase58(),
    market: pdaOf(BigInt(r["market_id"] as string)),
  };
}
/** Rewrites a record file with `chainRecord` (only cluster, program_id, market change); returns it. */
export function moveOnChain(recordPath: string): Record<string, unknown> {
  const r = chainRecord(JSON.parse(readFileSync(recordPath, "utf8")) as Record<string, unknown>);
  writeFileSync(recordPath, jsonText(r));
  return r;
}

/** A finalized, undisputed NO of 120 mm over the whole window: the auto-settled default. */
export function chainFields(
  b: { id: number; ws: number; we: number },
  o: Partial<MarketFields> = {},
): MarketFields {
  const proposedAt = sec(b.we) + 3600n;
  return {
    marketId: BigInt(b.id),
    resort: "Alyeska",
    thresholdMm: 200,
    windowStart: sec(b.ws),
    windowEnd: sec(b.we),
    sourceId: 410,
    rulesHash: Buffer.from(CHAIN_RULES, "hex"),
    // the chain price is never the learned probability (A19.2): kept away from p_ens_bps
    openingPBps: 3000,
    lowConfidence: false,
    feeBps: 200,
    protocolFeeShareBps: 2500,
    disputeWindow: 43_200n,
    disputeBond: 5_000_000n,
    status: "Finalized",
    y: 1_000_000n,
    n: 1_000_000n,
    totalShares: 1_000_000n,
    outcome: "No",
    reportOutcome: "No",
    reportValueMm: 120,
    reportObservedUntil: sec(b.we),
    reportRawDataHash: Buffer.from(CHAIN_RAW, "hex"),
    lastReportNonce: 1n,
    proposedAt,
    disputeDeadline: proposedAt + 43_200n,
    disputer: PublicKey.default,
    disputedAt: 0n,
    bumps: {
      bump: 255,
      yesMint: 255,
      noMint: 255,
      lpMint: 255,
      vault: 255,
      poolYes: 255,
      poolNo: 255,
      bondEscrow: 255,
    },
    ...o,
  };
}
/** The dispute fields of a disputed market (disputed after the proposal). */
export const disputed = (b: { we: number }): Partial<MarketFields> => ({
  disputer: DISPUTER,
  disputedAt: sec(b.we) + 7200n,
});
/** A YES report of `value` mm observed until `until` (unix s), finalized as proposed. */
export const yesReport = (value: number, until: bigint): Partial<MarketFields> => ({
  outcome: "Yes",
  reportOutcome: "Yes",
  reportValueMm: value,
  reportObservedUntil: until,
});

/** Encodes `f` with the real IDL encoder and puts it at `address` (owner: the program unless given). */
export async function putMarket(
  chain: FakeChain,
  address: string,
  f: MarketFields,
  owner: string = PROGRAM_ID.toBase58(),
): Promise<Uint8Array> {
  const data = Uint8Array.from(await encodeMarket(f));
  chain.accounts.set(address, { owner, data });
  return data;
}

/** A settle-manual record (docs/oracle.md §18.6) that agrees with the chain fields `f` (A19.3). */
export function agreeing(
  record: Record<string, unknown>,
  f: MarketFields,
  o: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    kind: "pow.settle-manual/1",
    cluster: record["cluster"],
    program_id: record["program_id"],
    market: record["market"],
    market_id: record["market_id"],
    state: "landed",
    rules_version: "v4",
    rules_hash: record["rules_hash"],
    outcome: f.outcome === "Yes" ? "YES" : "NO",
    threshold_mm: f.thresholdMm,
    value_mm: f.reportValueMm,
    observed_until: f.reportObservedUntil.toString(),
    nonce: "1",
    days: [],
    series_text: "",
    raw_data_hash: Buffer.from(f.reportRawDataHash).toString("hex"),
    evidence: [],
    signers: ["SignerA", "SignerB"],
    fee_payer: "Keeper",
    tx: "SigSettle",
    dispute_deadline: f.disputeDeadline.toString(),
    written_at: "2026-12-10T00:00:00.000Z",
    ...o,
  };
}

const outcomeOf = (o: unknown): "Yes" | "No" => {
  if (o === "YES") return "Yes";
  if (o === "NO") return "No";
  throw new Error(
    `helper: mirrorChain needs a YES/NO settle-manual record, got ${JSON.stringify(o)}`,
  );
};
/**
 * The chain that agrees with the records: for every `markets/<id>.json` with a `pricing` block and a
 * `settlements/<id>.json`, a finalized, undisputed Market account at the record's `market` address whose
 * identity fields come from the record and whose report comes from the settle-manual record. A market without
 * a settlement record gets no account. For the pre-A19 tests whose markets were settled by hand.
 */
export async function mirrorChain(records: string, chain = new FakeChain()): Promise<FakeChain> {
  const dir = join(records, "markets");
  if (!existsSync(dir)) return chain;
  for (const name of readdirSync(dir).sort()) {
    const id = /^(0|[1-9]\d*)\.json$/.exec(name)?.[1];
    if (id === undefined) continue;
    const rec = JSON.parse(readFileSync(join(dir, name), "utf8")) as Record<string, unknown>;
    if (rec["pricing"] === undefined) continue;
    const sp = join(records, "settlements", name);
    if (!existsSync(sp)) continue;
    const s = JSON.parse(readFileSync(sp, "utf8")) as Record<string, unknown>;
    const inputs = rec["inputs"] as Record<string, unknown>;
    const outcome = outcomeOf(s["outcome"]);
    const f = chainFields(
      {
        id: Number(id),
        ws: Number(inputs["window_start"]) * 1000,
        we: Number(inputs["window_end"]) * 1000,
      },
      {
        thresholdMm: inputs["threshold_mm"] as number,
        sourceId: inputs["source_id"] as number,
        rulesHash: Buffer.from(rec["rules_hash"] as string, "hex"),
        outcome,
        reportOutcome: outcome,
        reportValueMm: s["value_mm"] as number,
        reportObservedUntil: BigInt(s["observed_until"] as string),
        reportRawDataHash: Buffer.from(s["raw_data_hash"] as string, "hex"),
      },
    );
    await putMarket(chain, rec["market"] as string, f);
  }
  return chain;
}
