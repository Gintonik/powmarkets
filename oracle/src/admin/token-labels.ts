// `token-labels` (SPEC §7.6, v0.10): gives the YES / NO / LP mints of a market, and the powUSD mint, a
// Metaplex name, symbol and picture link, so wallets show "Kurodake YES · 20cm Dec 5" instead of
// "unknown token". Run by the operator only, devnet or localnet only. Subcommands:
//   market --id N[,N...]   the three set_market_token_metadata instructions in one transaction per market
//                          (also the backfill of markets that were created before v0.10); --json-only
//                          only writes the JSON files (no key, no send); --dry-run sends nothing.
//   powusd                 Metaplex CreateMetadataAccountV3 (or UpdateMetadataAccountV2 when the label
//                          already exists) for the powUSD mint, signed by the powUSD mint-authority key;
//                          the admin wallet pays the fee and the rent.
// Order of checks: flags, config, cluster guard (before any key file), then the chain reads; a key
// file is opened only when something is about to be sent, and nothing is sent without the typed yes.
//
// Unit note: threshold_mm is whole millimetres on chain; the label shows centimetres (mm / 10). A whole
// number of cm is shown without a decimal ("20cm"; the rules text writes "20.0"), otherwise with one
// decimal ("25.5cm").
import { join } from "node:path";
import { chmodSync, mkdirSync } from "node:fs";
import { loadConfig, type PowConfig } from "../../../services/common/src/config.ts";
import { assertAllowedCluster } from "../../../services/common/src/cluster.ts";
import { createCoder, loadIdl, type PowCoder } from "../../../services/common/src/idl.ts";
import { loadKeypairFile } from "../../../services/common/src/keys.ts";
import { assertDistinctFromRoles } from "../../../services/common/src/roles.ts";
import type { MarketAccount } from "../../../services/common/src/types.ts";
import { loadSources, type SourceEntry } from "../sources.ts";
import {
  AdminTxError,
  cliMain,
  createAdminChain,
  describeIxs,
  instantToLocal,
  lockPathFor,
  marketPda,
  priorityIxs,
  rpcHost,
  writeFileAtomic,
  writeJsonAtomic,
  type AdminChain,
  type AdminIo,
} from "./shared.ts";
import {
  ComputeBudgetProgram,
  Connection,
  PublicKey,
  SystemProgram,
  TOKEN_PROGRAM_ID,
  TransactionInstruction,
  type Keypair,
} from "./solana.ts";

// ---------------------------------------------------------------- constants and pure builders

export const TOKEN_METADATA_PROGRAM_ID = new PublicKey(
  "metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s",
);
export const TOKEN_URI_PREFIX = "https://pow.markets/brand/tokens/";
export const MAX_NAME_BYTES = 32;
export const MAX_SYMBOL_BYTES = 10;
export const MAX_URI_BYTES = 200;
const METAPLEX_IX_UPDATE_METADATA_ACCOUNT_V2 = 15;
const METAPLEX_IX_CREATE_METADATA_ACCOUNT_V3 = 33;
// 3 creates measure about 180k on the program side; the rest is headroom.
export const LABEL_CU_LIMIT = 400_000;
const MIN_ADMIN_LAMPORTS = 100_000_000n;
const MAX_IDS = 20;
const DEVNET_NOTE = "Devnet test token, no real value.";

export type Side = "YES" | "NO" | "LP";
export const SIDES: readonly Side[] = ["YES", "NO", "LP"];
const KIND_ARG: Record<Side, Record<string, never>> = { YES: {}, NO: {}, LP: {} };
const KIND_NAME: Record<Side, string> = { YES: "Yes", NO: "No", LP: "Lp" };
const SEED: Record<Side, string> = { YES: "yes", NO: "no", LP: "lp" };

const utf8 = (s: string): number => Buffer.byteLength(s, "utf8");

/** The threshold as the label shows it: whole cm, or one decimal when not a whole number of cm. */
export function cmText(thresholdMm: number): string {
  const whole = Math.floor(thresholdMm / 10);
  const rest = thresholdMm % 10;
  return rest === 0 ? whole.toString() : `${whole.toString()}.${rest.toString()}`;
}

/** "Dec 5": the local calendar date of the instant in `tz` (English month abbreviation, no zero pad). */
export function closeDate(instantSec: bigint, tz: string): string {
  const f = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    calendar: "gregory",
    numberingSystem: "latn",
    month: "short",
    day: "numeric",
  });
  const p: Record<string, string> = {};
  for (const part of f.formatToParts(Number(instantSec) * 1000)) p[part.type] = part.value;
  return `${p["month"] ?? ""} ${p["day"] ?? ""}`;
}

/**
 * SPEC §7.6 naming: `"{resort} {SIDE} · {cm}cm {Mon D}"`, at most 32 UTF-8 bytes. Too long: drop the
 * date first, then cut the resort at a character (code point) boundary until it fits.
 */
export function buildTokenName(
  resort: string,
  side: Side,
  thresholdMm: number,
  date: string,
): string {
  const tail = ` ${side} · ${cmText(thresholdMm)}cm`;
  const full = `${resort}${tail} ${date}`;
  if (utf8(full) <= MAX_NAME_BYTES) return full;
  const noDate = `${resort}${tail}`;
  if (utf8(noDate) <= MAX_NAME_BYTES) return noDate;
  const chars = Array.from(resort);
  while (chars.length > 0 && utf8(`${chars.join("").trimEnd()}${tail}`) > MAX_NAME_BYTES)
    chars.pop();
  const cut = chars.join("").trimEnd();
  if (cut === "") throw new Error(`no resort name fits in a token name (${resort})`);
  return `${cut}${tail}`;
}

export const buildSymbol = (side: Side): string => `POW-${side}`;
export const buildUri = (mint: PublicKey): string => `${TOKEN_URI_PREFIX}${mint.toBase58()}.json`;

export interface TokenLabel {
  side: Side;
  mint: PublicKey;
  metadata: PublicKey;
  name: string;
  symbol: string;
  uri: string;
}

/** The Metaplex metadata account of a mint (a PDA of the Metaplex program, not of ours). */
export function metadataPda(mint: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("metadata", "ascii"), TOKEN_METADATA_PROGRAM_ID.toBytes(), mint.toBytes()],
    TOKEN_METADATA_PROGRAM_ID,
  )[0];
}

/** The market's YES / NO / LP mint PDAs (seeds "yes" / "no" / "lp" + market). */
export function marketMint(programId: PublicKey, market: PublicKey, side: Side): PublicKey {
  return PublicKey.findProgramAddressSync(
    [Buffer.from(SEED[side], "ascii"), market.toBytes()],
    programId,
  )[0];
}

/** The three labels of a market, from what is on chain and the time zone of its source. */
export function planMarketLabels(
  programId: PublicKey,
  market: Pick<MarketAccount, "market_id" | "resort" | "threshold_mm" | "window_end">,
  tz: string,
): TokenLabel[] {
  const address = marketPda(programId, market.market_id);
  // SPEC §7.6: the label date is the last day of the window, the local date of window_end - 1 s.
  const date = closeDate(market.window_end - 1n, tz);
  return SIDES.map((side) => {
    const mint = marketMint(programId, address, side);
    return {
      side,
      mint,
      metadata: metadataPda(mint),
      name: buildTokenName(market.resort, side, market.threshold_mm, date),
      symbol: buildSymbol(side),
      uri: buildUri(mint),
    };
  });
}

const IMAGE: Record<Side, string> = {
  YES: `${TOKEN_URI_PREFIX}yes.png`,
  NO: `${TOKEN_URI_PREFIX}no.png`,
  LP: `${TOKEN_URI_PREFIX}lp.png`,
};

export interface TokenJson {
  name: string;
  symbol: string;
  description: string;
  image: string;
  external_url: string;
  attributes?: { trait_type: string; value: string }[];
}

/** The off-chain JSON of one market token (SPEC §7.6 "Off-chain JSON"); every value is a string. */
export function buildTokenJson(
  label: Pick<TokenLabel, "side" | "name" | "symbol">,
  m: Pick<MarketAccount, "market_id" | "resort" | "threshold_mm" | "window_start" | "window_end">,
  tz: string,
): TokenJson {
  const id = m.market_id.toString();
  const question =
    `Will ${m.resort} get at least ${cmText(m.threshold_mm)} cm of new snow between ` +
    `${instantToLocal(m.window_start, tz)} and ${instantToLocal(m.window_end, tz)} (${tz})?`;
  const what =
    label.side === "LP"
      ? `LP share of the pool in pow.markets market #${id}: ${question} Redeemable for a share of the pool after the market settles.`
      : `${label.side} share in pow.markets market #${id}: ${question} Pays 1 powUSD if ${label.side}.`;
  return {
    name: label.name,
    symbol: label.symbol,
    description: `${what} ${DEVNET_NOTE}`,
    image: IMAGE[label.side],
    external_url: `https://pow.markets/m/?id=${id}`,
    attributes: [
      { trait_type: "Market id", value: id },
      { trait_type: "Resort", value: m.resort },
      { trait_type: "Side", value: label.side },
    ],
  };
}

export const POWUSD_NAME = "powUSD";
export const POWUSD_SYMBOL = "powUSD";
export const POWUSD_URI = `${TOKEN_URI_PREFIX}powusd.json`;

/** The powUSD JSON: no attributes (SPEC §7.6). */
export function buildPowusdJson(): TokenJson {
  return {
    name: POWUSD_NAME,
    symbol: POWUSD_SYMBOL,
    description: `powUSD, the play-money dollar of pow.markets prediction markets on fresh snow. ${DEVNET_NOTE}`,
    image: `${TOKEN_URI_PREFIX}powusd.png`,
    external_url: "https://pow.markets/",
  };
}

// ---------------------------------------------------------------- instruction builders

const meta = (pubkey: PublicKey, isSigner: boolean, isWritable: boolean) => ({
  pubkey,
  isSigner,
  isWritable,
});

/** The three set_market_token_metadata instructions (YES, NO, LP), in that order. */
export function buildLabelIxs(
  coder: PowCoder,
  a: { admin: PublicKey; marketId: bigint; labels: TokenLabel[] },
): TransactionInstruction[] {
  const programId = coder.programId;
  const config = PublicKey.findProgramAddressSync([Buffer.from("config", "ascii")], programId)[0];
  const market = marketPda(programId, a.marketId);
  for (const l of a.labels) checkText(l.name, l.symbol, l.uri); // includes validateUri
  return a.labels.map(
    (l) =>
      new TransactionInstruction({
        programId,
        keys: [
          meta(a.admin, true, true),
          meta(config, false, false),
          meta(market, false, false),
          meta(l.mint, false, false),
          meta(l.metadata, false, true),
          meta(TOKEN_METADATA_PROGRAM_ID, false, false),
          meta(SystemProgram.programId, false, false),
        ],
        data: Buffer.from(
          coder.encodeInstruction("set_market_token_metadata", {
            args: {
              kind: { [KIND_NAME[l.side]]: KIND_ARG[l.side] },
              name: l.name,
              symbol: l.symbol,
              uri: l.uri,
            },
          }),
        ),
      }),
  );
}

/** The whole label transaction: compute limit, optional priority fee, the three instructions. */
export function labelTxIxs(
  coder: PowCoder,
  a: { admin: PublicKey; marketId: bigint; labels: TokenLabel[]; cuPrice: number },
): TransactionInstruction[] {
  return [
    ComputeBudgetProgram.setComputeUnitLimit({ units: LABEL_CU_LIMIT }),
    ...priorityIxs(a.cuPrice),
    ...buildLabelIxs(coder, a),
  ];
}

/** Borsh string: u32 little-endian byte length, then the UTF-8 bytes. */
function borshString(s: string): Buffer {
  const b = Buffer.from(s, "utf8");
  const len = Buffer.alloc(4);
  len.writeUInt32LE(b.length);
  return Buffer.concat([len, b]);
}

/** Metaplex `DataV2` with seller_fee_basis_points 0 and creators, collection, uses all None. */
function dataV2(name: string, symbol: string, uri: string): Buffer {
  return Buffer.concat([
    borshString(name),
    borshString(symbol),
    borshString(uri),
    Buffer.from([0, 0]), // seller_fee_basis_points u16 = 0
    Buffer.from([0, 0, 0]), // creators, collection, uses: None
  ]);
}

/**
 * SPEC §7.6 check 2: the uri is TOKEN_URI_PREFIX plus a non-empty tail of A-Z a-z 0-9 . _ - with no "..".
 * Throws before anything is sent.
 */
export function validateUri(uri: string): void {
  if (!uri.startsWith(TOKEN_URI_PREFIX)) throw new Error(`uri must start with ${TOKEN_URI_PREFIX}`);
  const tail = uri.slice(TOKEN_URI_PREFIX.length);
  if (tail === "" || !/^[A-Za-z0-9._-]+$/.test(tail) || tail.includes(".."))
    throw new Error("uri tail must be non-empty, only A-Z a-z 0-9 . _ - and contain no ..");
}

function checkText(name: string, symbol: string, uri: string): void {
  validateUri(uri);
  if (utf8(name) < 1 || utf8(name) > MAX_NAME_BYTES) throw new Error("name must be 1-32 bytes");
  if (utf8(symbol) < 1 || utf8(symbol) > MAX_SYMBOL_BYTES)
    throw new Error("symbol must be 1-10 bytes");
  if (utf8(uri) < 1 || utf8(uri) > MAX_URI_BYTES) throw new Error("uri must be 1-200 bytes");
}

/**
 * Direct Metaplex CreateMetadataAccountV3 (instruction byte 33), no rent account: metadata (w), mint,
 * mint authority (s), payer (s, w), update authority (s), System program; `is_mutable` true and
 * `collection_details` None.
 */
export function metaplexCreateV3Ix(a: {
  mint: PublicKey;
  mintAuthority: PublicKey;
  payer: PublicKey;
  updateAuthority: PublicKey;
  name: string;
  symbol: string;
  uri: string;
}): TransactionInstruction {
  checkText(a.name, a.symbol, a.uri);
  return new TransactionInstruction({
    programId: TOKEN_METADATA_PROGRAM_ID,
    keys: [
      meta(metadataPda(a.mint), false, true),
      meta(a.mint, false, false),
      meta(a.mintAuthority, true, false),
      meta(a.payer, true, true),
      meta(a.updateAuthority, true, false),
      meta(SystemProgram.programId, false, false),
    ],
    data: Buffer.concat([
      Buffer.from([METAPLEX_IX_CREATE_METADATA_ACCOUNT_V3]),
      dataV2(a.name, a.symbol, a.uri),
      Buffer.from([1, 0]), // is_mutable true, collection_details None
    ]),
  });
}

/**
 * Direct Metaplex UpdateMetadataAccountV2 (byte 15): metadata (w), update authority (s); data
 * Some(DataV2), new update authority None, primary_sale_happened None, is_mutable Some(true).
 */
export function metaplexUpdateV2Ix(a: {
  mint: PublicKey;
  updateAuthority: PublicKey;
  name: string;
  symbol: string;
  uri: string;
}): TransactionInstruction {
  checkText(a.name, a.symbol, a.uri);
  return new TransactionInstruction({
    programId: TOKEN_METADATA_PROGRAM_ID,
    keys: [meta(metadataPda(a.mint), false, true), meta(a.updateAuthority, true, false)],
    data: Buffer.concat([
      Buffer.from([METAPLEX_IX_UPDATE_METADATA_ACCOUNT_V2, 1]),
      dataV2(a.name, a.symbol, a.uri),
      Buffer.from([0, 0, 1, 1]),
    ]),
  });
}

// ---------------------------------------------------------------- files, records, sending

/** Writes one JSON file for a token (mode 0644; these files are public and get committed). */
export function writeTokenJson(dir: string, fileStem: string, json: TokenJson): string {
  const path = join(dir, `${fileStem}.json`);
  // public folder: created 0755 (writeFileAtomic would create it 0700); a folder that already exists
  // keeps whatever mode it has. Files are 0644.
  const created = mkdirSync(dir, { recursive: true, mode: 0o755 });
  if (created !== undefined) chmodSync(dir, 0o755); // undefined = it existed, leave its mode alone
  writeFileAtomic(path, `${JSON.stringify(json, null, 2)}\n`);
  chmodSync(path, 0o644);
  return path;
}

/** The JSON files of a market's three tokens; returns the paths. */
export function writeMarketJsons(
  dir: string,
  labels: TokenLabel[],
  m: Pick<MarketAccount, "market_id" | "resort" | "threshold_mm" | "window_start" | "window_end">,
  tz: string,
): string[] {
  return labels.map((l) => writeTokenJson(dir, l.mint.toBase58(), buildTokenJson(l, m, tz)));
}

/** The command that (re)labels these markets: the devnet wrapper, or the tool itself elsewhere. */
export const retryCommand = (marketIds: bigint[], cluster = "devnet"): string => {
  const ids = marketIds.map((n) => n.toString()).join(",");
  return cluster === "devnet"
    ? `scripts/devnet-token-metadata.sh market --id ${ids}`
    : `node oracle/dist/oracle/src/admin/token-labels.js market --id ${ids} (with this run's --config, --idl, --records-dir and --admin-key)`;
};

/** Lamports as SOL text, exact, without trailing zeros. */
export function solText(lamports: bigint): string {
  const whole = lamports / 1_000_000_000n;
  const frac = (lamports % 1_000_000_000n).toString().padStart(9, "0").replace(/0+$/, "");
  return frac === "" ? whole.toString() : `${whole.toString()}.${frac}`;
}

/**
 * The fee exposure of label transactions for the confirmation screen: the compute-unit limit, the
 * price per unit, and the most the priority fee can cost (limit x price, rounded up), per
 * transaction and in total. The network's base fee (5000 lamports per signature) comes on top.
 */
export function feeLines(cuPrice: number, txCount: number, units = LABEL_CU_LIMIT): string[] {
  const perTx = (BigInt(units) * BigInt(cuPrice) + 999_999n) / 1_000_000n;
  return [
    `compute-unit limit: ${units.toString()} per transaction; compute-unit price: ${cuPrice.toString()} micro-lamports`,
    `maximum priority fee: ${solText(perTx)} SOL (${perTx.toString()} lamports) per transaction; ${solText(perTx * BigInt(txCount))} SOL for ${txCount.toString()} transaction${txCount === 1 ? "" : "s"} (the base fee of 5000 lamports per signature comes on top)`,
  ];
}

/** SPEC §7.6 resort rule (as create-market): no control, format (bidi included) or line characters. */
export function resortRefusal(resort: string): string | null {
  return /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(resort)
    ? `the on-chain resort ${JSON.stringify(resort)} has control, format or direction characters`
    : null;
}

/** What a market's label step needs, shared by create-market's screen and its send. */
export function labelsFor(
  programId: PublicKey,
  m: {
    marketId: bigint;
    resort: string;
    thresholdMm: number;
    windowStart: bigint;
    windowEnd: bigint;
  },
  tz: string,
): {
  labels: TokenLabel[];
  market: Pick<
    MarketAccount,
    "market_id" | "resort" | "threshold_mm" | "window_start" | "window_end"
  >;
} {
  const market = {
    market_id: m.marketId,
    resort: m.resort,
    threshold_mm: m.thresholdMm,
    window_start: m.windowStart,
    window_end: m.windowEnd,
  };
  return { labels: planMarketLabels(programId, market, tz), market };
}

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export interface LabelSendResult {
  ok: boolean;
  /** The signature when ok, else the reason. */
  detail: string;
}

/** Sends the label transaction of one market. Never throws for a failed send: the market stands. */
export async function sendMarketLabels(
  coder: PowCoder,
  chain: Pick<AdminChain, "send">,
  admin: Keypair,
  marketId: bigint,
  labels: TokenLabel[],
  cuPrice: number,
): Promise<LabelSendResult> {
  try {
    const sig = await chain.send(
      labelTxIxs(coder, { admin: admin.publicKey, marketId, labels, cuPrice }),
      [admin],
    );
    return { ok: true, detail: sig };
  } catch (e) {
    if (e instanceof AdminTxError) return { ok: false, detail: e.idlName ?? e.message };
    return { ok: false, detail: message(e) };
  }
}

/** Plain lines for the confirmation screen: what each label instruction will write, then its accounts. */
export function describeLabelTx(
  coder: PowCoder,
  ixs: TransactionInstruction[],
  labels: TokenLabel[],
): string[] {
  const lines: string[] = [];
  let n = 0;
  let li = 0;
  for (const ix of ixs) {
    n += 1;
    const one = describeIxs(coder, [ix]);
    const isLabel = ix.programId.equals(coder.programId);
    const label = isLabel ? labels[li++] : undefined;
    if (label !== undefined) {
      lines.push(`  ${n.toString()}. set_market_token_metadata (${label.side})`);
      lines.push(
        `       name:   ${JSON.stringify(label.name)} (${utf8(label.name).toString()} bytes)`,
      );
      lines.push(`       symbol: ${label.symbol}`);
      lines.push(`       uri:    ${label.uri}`);
    } else lines.push(`  ${n.toString()}.${(one[0] ?? "").replace(/^\s*\d+\./, "")}`);
    lines.push(...one.slice(1));
  }
  return lines;
}

// ---------------------------------------------------------------- flags

export interface LabelArgs {
  sub: "market" | "powusd";
  config: string;
  idl: string | null;
  sources: string;
  recordsDir: string;
  outDir: string;
  cuPrice: number;
  dryRun: boolean;
  yes: boolean;
  jsonOnly: boolean;
  adminKey: string | null;
  mintAuthorityKey: string | null;
  ids: bigint[];
}

class FlagError extends Error {}

const SINGLE = [
  "--config",
  "--idl",
  "--sources",
  "--records-dir",
  "--out-dir",
  "--cu-price",
  "--admin-key",
  "--mint-authority-key",
  "--id",
] as const;
const BARE = ["--dry-run", "--yes", "--json-only"] as const;

export function parseLabelArgs(argv: string[], io: { isTTY: boolean }): LabelArgs {
  const sub = argv[0];
  if (sub !== "market" && sub !== "powusd")
    throw new FlagError("the first argument must be `market` or `powusd`");
  const m = new Map<string, string>();
  for (let i = 1; i < argv.length; i++) {
    const name = argv[i] ?? "";
    if (!name.startsWith("--")) throw new FlagError(`unexpected argument ${JSON.stringify(name)}`);
    const bare = (BARE as readonly string[]).includes(name);
    const single = (SINGLE as readonly string[]).includes(name);
    if (!bare && !single) throw new FlagError(`unknown flag ${name}`);
    if (m.has(name)) throw new FlagError(`${name} was given twice`);
    if (bare) {
      m.set(name, "");
      continue;
    }
    const v = argv[i + 1];
    if (v === undefined) throw new FlagError(`${name} needs a value`);
    m.set(name, v);
    i += 1;
  }
  const req = (name: string): string => {
    const v = m.get(name);
    if (v === undefined) throw new FlagError(`missing required flag ${name}`);
    return v;
  };
  let cuPrice = 0;
  const cu = m.get("--cu-price");
  if (cu !== undefined) {
    if (!/^\d{1,7}$/.test(cu) || Number(cu) > 1_000_000)
      throw new FlagError("--cu-price must be 0..1000000");
    cuPrice = Number(cu);
  }
  const dryRun = m.has("--dry-run");
  const yes = m.has("--yes");
  const jsonOnly = m.has("--json-only");
  if (dryRun && yes) throw new FlagError("--yes together with --dry-run is not allowed");
  if (jsonOnly && (yes || dryRun || m.has("--admin-key") || m.has("--mint-authority-key")))
    throw new FlagError("--json-only takes no --yes, --dry-run or key flag");
  if (!dryRun && !yes && !jsonOnly && !io.isTTY)
    throw new FlagError("no terminal: a send needs the typed yes (or --yes where allowed)");
  req("--idl");
  const ids: bigint[] = [];
  if (sub === "market") {
    if (m.has("--mint-authority-key"))
      throw new FlagError("--mint-authority-key is for powusd only");
    for (const part of req("--id").split(",")) {
      if (!/^\d{1,19}$/.test(part)) throw new FlagError("--id must be market ids like 0,1,2");
      const id = BigInt(part);
      if (id > 2n ** 64n - 1n) throw new FlagError("--id does not fit in 64 bits");
      if (!ids.includes(id)) ids.push(id);
    }
    if (ids.length > MAX_IDS)
      throw new FlagError(`at most ${MAX_IDS.toString()} markets at a time`);
  } else {
    if (m.has("--id")) throw new FlagError("powusd takes no --id");
    if (!dryRun && !jsonOnly) {
      req("--admin-key");
      req("--mint-authority-key");
    }
  }
  return {
    sub,
    config: req("--config"),
    idl: m.get("--idl") ?? null,
    sources: m.get("--sources") ?? "oracle/sources.yaml",
    recordsDir: req("--records-dir"),
    outDir: m.get("--out-dir") ?? "app/public/brand/tokens",
    cuPrice,
    dryRun,
    yes,
    jsonOnly,
    adminKey: m.get("--admin-key") ?? null,
    mintAuthorityKey: m.get("--mint-authority-key") ?? null,
    ids,
  };
}

// ---------------------------------------------------------------- chain

/** The admin chain plus a raw account read (the powUSD mint and its label). */
export interface LabelChain extends AdminChain {
  account(address: PublicKey): Promise<{ owner: PublicKey; data: Uint8Array } | null>;
}

export function createLabelChain(rpcUrl: string, coder: PowCoder): LabelChain {
  const connection = new Connection(rpcUrl, "confirmed");
  return {
    ...createAdminChain(rpcUrl, coder),
    async account(address) {
      const info = await connection.getAccountInfo(address, "confirmed");
      return info === null ? null : { owner: info.owner, data: info.data };
    },
  };
}

/** The tool's I/O: the usual AdminIo plus a seam for a chain with raw account reads (tests). */
export type LabelIo = AdminIo & {
  labelChain?: (rpcUrl: string, coder: PowCoder) => LabelChain;
};

// ---------------------------------------------------------------- the tool

/** Runs the tool; resolves to the exit code (0 done or dry run, 1 cancelled or failed, 2 refused). */
export async function runTokenLabels(io: LabelIo): Promise<0 | 1 | 2> {
  const out = (l: string): void => {
    io.stdout(l);
  };
  const refuseLine = (m: string): 2 => {
    io.stderr(m.startsWith("refused: ") ? m : `refused: ${m}`);
    return 2;
  };
  let args: LabelArgs;
  try {
    args = parseLabelArgs(io.argv, io.prompt);
  } catch (e) {
    if (e instanceof FlagError) return refuseLine(e.message);
    throw e;
  }

  // 1: config, then the cluster guard (before any key file)
  let config: PowConfig;
  try {
    config = loadConfig(args.config);
    if (config.cluster === "devnet" && args.yes)
      return refuseLine("--yes is not allowed on devnet; type yes at the prompt");
    await assertAllowedCluster({
      rpcUrl: io.env.RPC_URL,
      configCluster: config.cluster,
      ...(io.fetch === undefined ? {} : { fetch: io.fetch }),
    });
  } catch (e) {
    return refuseLine(message(e));
  }
  const rpcUrl = io.env.RPC_URL ?? "";
  out(`cluster: ${config.cluster} (RPC host ${rpcHost(rpcUrl)})`);

  return args.sub === "market"
    ? runMarket(io, args, config, rpcUrl, out, refuseLine)
    : runPowusd(io, args, config, rpcUrl, out, refuseLine);
}

async function confirmSend(
  io: LabelIo,
  args: LabelArgs,
  out: (l: string) => void,
): Promise<boolean> {
  if (args.yes) return true;
  out("Type yes to send, anything else cancels:");
  const answer = await io.prompt.readLine();
  if (answer !== "yes") {
    out("cancelled, nothing sent");
    return false;
  }
  return true;
}

function loadAdmin(args: LabelArgs, config: PowConfig): Keypair {
  const admin = loadKeypairFile(args.adminKey ?? "");
  assertDistinctFromRoles("admin", admin.publicKey, [
    ["the powUSD mint authority", config.powusdMintAuthority],
    ["the faucet wallet", config.faucetWallet],
    ["the keeper", config.keeper],
    ...config.oracleSigners.map((k, n): [string, PublicKey] => [
      `oracle signer ${(n + 1).toString()}`,
      k,
    ]),
  ]);
  if (!admin.publicKey.equals(config.admin)) throw new Error("the admin key is not config.admin");
  return admin;
}

type Out = (l: string) => void;
type Refuse = (m: string) => 2;

async function runMarket(
  io: LabelIo,
  args: LabelArgs,
  config: PowConfig,
  rpcUrl: string,
  out: Out,
  refuseLine: Refuse,
): Promise<0 | 1 | 2> {
  let sources: Map<number, SourceEntry>;
  let coder: PowCoder;
  try {
    sources = loadSources(args.sources, lockPathFor(args.sources));
    coder = createCoder(loadIdl(args.idl ?? "", config.programId));
  } catch (e) {
    return refuseLine(message(e));
  }
  const chain = (io.labelChain ?? createLabelChain)(rpcUrl, coder);

  // chain reads: the markets (read-only)
  const plans: { id: bigint; market: MarketAccount; tz: string; labels: TokenLabel[] }[] = [];
  let lamportsOf: (k: PublicKey) => Promise<bigint>;
  try {
    if (!args.jsonOnly) {
      if (!(await chain.programExecutable()))
        return refuseLine("the program account is not executable");
      const cfg = await chain.config();
      if (!cfg.admin.equals(config.admin)) return refuseLine("Config.admin is not config.admin");
    }
    for (const id of args.ids) {
      const address = marketPda(coder.programId, id);
      const market = await chain.market(address);
      if (market === null) return refuseLine(`market ${id.toString()} does not exist`);
      if (market.market_id !== id) return refuseLine("the market_id does not derive this address");
      const entry = sources.get(market.source_id);
      if (entry === undefined)
        return refuseLine(
          `market ${id.toString()}: source ${market.source_id.toString()} is not in sources.yaml (no time zone for the date)`,
        );
      const bad = resortRefusal(market.resort);
      if (bad !== null) return refuseLine(`market ${id.toString()}: ${bad}`);
      let labels: TokenLabel[];
      try {
        labels = planMarketLabels(coder.programId, market, entry.tz);
      } catch (e) {
        return refuseLine(`market ${id.toString()}: ${message(e)}`);
      }
      plans.push({ id, market, tz: entry.tz, labels });
    }
    lamportsOf = (k) => chain.lamports(k);
  } catch (e) {
    io.stderr(`error: could not read the chain: ${message(e).split(rpcUrl).join("the RPC")}`);
    return 1;
  }

  for (const p of plans) {
    out(
      `market ${p.id.toString()} (${JSON.stringify(p.market.resort)}, status ${p.market.status}), time zone ${p.tz}:`,
    );
    for (const l of p.labels)
      out(`  ${l.side}: ${JSON.stringify(l.name)} / ${l.symbol} / mint ${l.mint.toBase58()}`);
  }

  // --json-only: the files only, no key, no send
  if (args.jsonOnly) {
    for (const p of plans)
      for (const path of writeMarketJsons(args.outDir, p.labels, p.market, p.tz))
        out(`wrote ${path}`);
    return 0;
  }

  // the instructions the operator is about to approve
  const adminForDescribe = config.admin;
  out("instructions (names, texts and accounts only):");
  for (const p of plans) {
    out(
      ` transaction for market ${p.id.toString()}, signed by the admin (fee payer; pays the rent and Metaplex's fee):`,
    );
    for (const l of describeLabelTx(
      coder,
      labelTxIxs(coder, {
        admin: adminForDescribe,
        marketId: p.id,
        labels: p.labels,
        cuPrice: args.cuPrice,
      }),
      p.labels,
    ))
      out(l);
  }
  for (const l of feeLines(args.cuPrice, plans.length)) out(l);
  if (args.dryRun) {
    out("dry run: nothing was sent and nothing was written");
    return 0;
  }

  // the admin key is opened only now
  let admin: Keypair;
  try {
    admin = loadAdmin(args, config);
    if ((await lamportsOf(admin.publicKey)) < MIN_ADMIN_LAMPORTS)
      return refuseLine("the admin holds less than 0.1 SOL");
  } catch (e) {
    return refuseLine(message(e));
  }
  if (!(await confirmSend(io, args, out))) return 1;

  const failedIds: bigint[] = [];
  for (const p of plans) {
    const r = await sendMarketLabels(coder, chain, admin, p.id, p.labels, args.cuPrice);
    // the JSON files are written only after the label transaction succeeded
    if (r.ok)
      for (const path of writeMarketJsons(args.outDir, p.labels, p.market, p.tz))
        out(`wrote ${path}`);
    const record = {
      kind: "pow.token-labels/1",
      cluster: config.cluster,
      program_id: config.programId.toBase58(),
      market: marketPda(coder.programId, p.id).toBase58(),
      market_id: p.id.toString(),
      labels: p.labels.map(recordLabel),
      state: r.ok ? "sent" : "failed",
      ...(r.ok ? { tx: r.detail } : { error: r.detail }),
      written_at: new Date(io.wallNowMs?.() ?? Date.now()).toISOString(),
    };
    writeJsonAtomic(join(args.recordsDir, "token-labels", `${p.id.toString()}.json`), record);
    if (r.ok) out(`labels of market ${p.id.toString()} sent: ${r.detail}`);
    else {
      failedIds.push(p.id);
      io.stderr(`labels of market ${p.id.toString()} failed: ${r.detail}`);
    }
  }
  if (failedIds.length > 0) {
    io.stderr(
      `${failedIds.length.toString()} of ${plans.length.toString()} markets failed; the others are done`,
    );
    io.stderr(`retry with: ${retryCommand(failedIds, config.cluster)}`);
    return 1;
  }
  return 0;
}

/** The record form of one label (public values only). */
export function recordLabel(l: TokenLabel): Record<string, string> {
  return {
    side: l.side,
    mint: l.mint.toBase58(),
    metadata: l.metadata.toBase58(),
    name: l.name,
    symbol: l.symbol,
    uri: l.uri,
  };
}

async function runPowusd(
  io: LabelIo,
  args: LabelArgs,
  config: PowConfig,
  rpcUrl: string,
  out: Out,
  refuseLine: Refuse,
): Promise<0 | 1 | 2> {
  const mint = config.powusdMint;
  const metadata = metadataPda(mint);
  // --json-only: the file only, no key, no chain read, no send
  if (args.jsonOnly) {
    out(`wrote ${writeTokenJson(args.outDir, "powusd", buildPowusdJson())}`);
    return 0;
  }
  // the IDL is only needed to build the chain object (the Config decoder); it is never used to send
  let coder: PowCoder;
  try {
    coder = createCoder(loadIdl(args.idl ?? "", config.programId));
  } catch (e) {
    return refuseLine(message(e));
  }
  const chain = (io.labelChain ?? createLabelChain)(rpcUrl, coder);
  let exists: boolean;
  try {
    const mintAcc = await chain.account(mint);
    if (mintAcc === null || !mintAcc.owner.equals(TOKEN_PROGRAM_ID) || mintAcc.data.length < 82)
      return refuseLine("the powUSD mint is missing or is not an SPL Token mint");
    const buf = Buffer.from(mintAcc.data);
    if (
      buf.readUInt32LE(0) !== 1 ||
      !new PublicKey(buf.subarray(4, 36)).equals(config.powusdMintAuthority)
    )
      return refuseLine("the mint authority of the powUSD mint is not config.powusdMintAuthority");
    const md = await chain.account(metadata);
    exists = md !== null && md.data.length > 0;
  } catch (e) {
    io.stderr(`error: could not read the chain: ${message(e).split(rpcUrl).join("the RPC")}`);
    return 1;
  }

  const describe = (admin: PublicKey, authority: PublicKey): TransactionInstruction[] => [
    exists
      ? metaplexUpdateV2Ix({
          mint,
          updateAuthority: authority,
          name: POWUSD_NAME,
          symbol: POWUSD_SYMBOL,
          uri: POWUSD_URI,
        })
      : metaplexCreateV3Ix({
          mint,
          mintAuthority: authority,
          payer: admin,
          updateAuthority: authority,
          name: POWUSD_NAME,
          symbol: POWUSD_SYMBOL,
          uri: POWUSD_URI,
        }),
  ];
  out(
    `powUSD mint: ${mint.toBase58()}; label account: ${metadata.toBase58()} (${exists ? "exists: will be updated" : "absent: will be created"})`,
  );
  out(
    `name ${JSON.stringify(POWUSD_NAME)}, symbol ${JSON.stringify(POWUSD_SYMBOL)}, uri ${POWUSD_URI}`,
  );
  out(
    `signers: the admin wallet (fee payer and rent payer) and the powUSD mint-authority key (mint and update authority)`,
  );
  out("instructions (names and accounts only):");
  const shown = describe(config.admin, config.powusdMintAuthority);
  for (const l of describeIxs(coder, [...priorityIxs(args.cuPrice), ...shown])) out(l);
  // no compute-limit instruction here: the default limit of 200000 units applies
  for (const l of feeLines(args.cuPrice, 1, 200_000)) out(l);
  if (args.dryRun) {
    out("dry run: nothing was sent and nothing was written");
    return 0;
  }

  let admin: Keypair;
  let authority: Keypair;
  try {
    admin = loadAdmin(args, config);
    authority = loadKeypairFile(args.mintAuthorityKey ?? "");
    if (!authority.publicKey.equals(config.powusdMintAuthority))
      return refuseLine("the key is not config.powusdMintAuthority");
    if ((await chain.lamports(admin.publicKey)) < MIN_ADMIN_LAMPORTS)
      return refuseLine("the admin holds less than 0.1 SOL");
  } catch (e) {
    return refuseLine(message(e));
  }
  if (!(await confirmSend(io, args, out))) return 1;

  let sig: string;
  try {
    sig = await chain.send(
      [...priorityIxs(args.cuPrice), ...describe(admin.publicKey, authority.publicKey)],
      [admin, authority],
    );
  } catch (e) {
    const why = e instanceof AdminTxError ? (e.idlName ?? e.message) : message(e);
    io.stderr(`transaction failed: ${why.split(rpcUrl).join("the RPC")}`);
    return 1;
  }
  // the JSON file is written only after the transaction succeeded
  out(`wrote ${writeTokenJson(args.outDir, "powusd", buildPowusdJson())}`);
  writeJsonAtomic(join(args.recordsDir, "token-labels", "powusd.json"), {
    kind: "pow.token-labels/1",
    cluster: config.cluster,
    mint: mint.toBase58(),
    metadata: metadata.toBase58(),
    name: POWUSD_NAME,
    symbol: POWUSD_SYMBOL,
    uri: POWUSD_URI,
    action: exists ? "update" : "create",
    tx: sig,
    written_at: new Date(io.wallNowMs?.() ?? Date.now()).toISOString(),
  });
  out(`powUSD label sent: ${sig}`);
  return 0;
}

if (import.meta.main) await cliMain(runTokenLabels);
