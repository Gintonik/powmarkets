// Shared fixtures for the admin-tool tests (docs/oracle.md §18). Chain types and throwaway keys come
// through the services test harness (the oracle package has no @solana dependency of its own).
// Nothing here reads keys/ or .env: every key is generated and written to a temp dir (mode 0600).
import crypto, { createHash } from "node:crypto";
import fs, { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import { lockHash } from "../../src/sources.ts";
import { FIXTURES, GOLDEN } from "./paths.ts";
import { makeTmpDir } from "./tmp.ts";
import {
  ATA_PROGRAM_ID,
  COMPUTE_BUDGET_PROGRAM_ID,
  ED25519_PROGRAM_ID,
  GENESIS,
  IDL_PATH,
  PROGRAM_ID,
} from "../../../services/common/test/helpers/env.ts";
import { seededKeypair, writeKeypair } from "../../../services/common/test/helpers/keys.ts";
import { configJson } from "../../../services/common/test/helpers/misc.ts";
import {
  ataOf,
  idlJson,
  pdas,
  seedReserves,
  testCoder,
} from "../../../services/common/test/helpers/program.ts";
import { makeMarket } from "../../../services/keeper/test/helpers/market.ts";
import { quoteBuySplit } from "../../../services/relay/test/helpers/ref-amm.ts";
import type { ConfigAccount, MarketAccount } from "../../../services/common/src/types.ts";
import { AdminTxError, type AdminChain, type AdminIo } from "../../src/admin/shared.ts";

export type Keypair = ReturnType<typeof seededKeypair>;
export type PublicKey = Keypair["publicKey"];
export type Ix = Parameters<AdminChain["send"]>[0][number];
export { IDL_PATH, PROGRAM_ID, GENESIS, ATA_PROGRAM_ID, COMPUTE_BUDGET_PROGRAM_ID };
export { ED25519_PROGRAM_ID };

export const ADMIN_FIXTURES = join(FIXTURES, "admin");
export const ADMIN_GOLDEN = join(GOLDEN, "admin");
export const RULES_GOLDEN = join(GOLDEN, "rules");
/** A localnet genesis: none of the three known hashes. */
export const LOCAL_GENESIS = "LocaLGenesis1111111111111111111111111111111";
export const LOCAL_RPC = "http://127.0.0.1:8899";
export const MIB = 1024 * 1024;
export const ALLOWED_POW_IXS = [
  "create_market",
  "seed_liquidity",
  "propose_resolution",
  // SPEC §7.6: sent only by the label transaction (create-market's third transaction, token-labels.ts).
  // This list is shared by every tool test, so it cannot be limited to the label flows here; the static
  // test (static.test.ts) restricts the instruction name to token-labels.ts.
  "set_market_token_metadata",
];

export const sha256hex = (b: string | Uint8Array): string =>
  createHash("sha256").update(b).digest("hex");
export const hex = (b: Uint8Array): string => Buffer.from(b).toString("hex");
export const big = (v: unknown): bigint => BigInt((v as { toString(): string }).toString());

/** G1/G2 of docs/oracle.md §4.6 (rules goldens; source 7 and backup 8 of the admin fixture). */
export const G1 = {
  marketId: 123n,
  windowStartLocal: "2026-12-03 07:00",
  windowEndLocal: "2026-12-06 07:00",
  windowStart: BigInt(Date.UTC(2026, 11, 3, 6) / 1000), // 1796277600
  windowEnd: BigInt(Date.UTC(2026, 11, 6, 6) / 1000), // 1796536800
  thresholdMm: 250,
  disputeWindow: 43_200n,
  disputeBond: 5_000_000n,
  text: () => readFileSync(join(RULES_GOLDEN, "g1-v2.txt"), "utf8"),
  hash: () => readFileSync(join(RULES_GOLDEN, "g1-v2.sha256"), "utf8").slice(0, 64),
  textV3: () => readFileSync(join(RULES_GOLDEN, "g2-v3.txt"), "utf8"),
  hashV3: () => readFileSync(join(RULES_GOLDEN, "g2-v3.sha256"), "utf8").slice(0, 64),
  /** The same two markets with the "stands" dispute line (what create-market writes for a NEW market). */
  textStands: () => readFileSync(join(RULES_GOLDEN, "g1-v2-stands.txt"), "utf8"),
  hashStands: () => readFileSync(join(RULES_GOLDEN, "g1-v2-stands.sha256"), "utf8").slice(0, 64),
  textV3Stands: () => readFileSync(join(RULES_GOLDEN, "g2-v3-stands.txt"), "utf8"),
  hashV3Stands: () => readFileSync(join(RULES_GOLDEN, "g2-v3-stands.sha256"), "utf8").slice(0, 64),
};
/** End of measuring day `date` for source 7 (`{tz: UTC, ends_at: 06:00, label: start}`). */
export const zerDayEnd = (date: string): bigint =>
  BigInt(Date.parse(`${date}T06:00:00Z`) / 1000) + 86_400n;

// ---------------------------------------------------------------- sources, regions, config files

type Obj = Record<string, unknown>;
function canon(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canon).join(",")}]`;
  if (v !== null && typeof v === "object") {
    const o = v as Obj;
    return `{${Object.keys(o)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canon(o[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v);
}

/** Copies the admin sources fixture into `dir` as sources.yaml with sources.lock.json beside it. */
export function writeAdminSources(dir: string): { sources: string; lock: string } {
  const text = readFileSync(join(ADMIN_FIXTURES, "sources.yaml"), "utf8");
  const doc = parseYaml(text) as { sources: Obj[] };
  const entries: Record<string, { sha256: string; parser_hash: string | null }> = {};
  for (const e of doc.sources) {
    if (e["status"] !== "enabled" && e["status"] !== "retired") continue;
    entries[String(e["id"])] = {
      sha256: lockHash(e),
      parser_hash:
        e["settlement"] === "manual"
          ? null
          : createHash("sha256").update(canon(e["parser"]), "utf8").digest("hex"),
    };
  }
  const sources = join(dir, "sources.yaml");
  const lock = join(dir, "sources.lock.json");
  writeFileSync(sources, text);
  writeFileSync(lock, JSON.stringify({ version: 1, entries }));
  return { sources, lock };
}

export function writeAdminRegions(dir: string): string {
  const p = join(dir, "regions.yaml");
  writeFileSync(p, readFileSync(join(ADMIN_FIXTURES, "regions.yaml"), "utf8"));
  return p;
}

/** A display.yaml in `dir` for create-market --display (§18.4 selection limits: the resort point of a
 *  source without resort_lat/resort_lon). Empty by default (source 7 carries resort_lat/resort_lon);
 *  `points` adds one full entry per source id (e.g. 30 Testberg, region Testland, which has no
 *  resort point in sources.yaml). */
export function writeAdminDisplay(
  dir: string,
  points: Record<number, { lat: number; lon: number; region: string; name?: string }> = {},
): string {
  const p = join(dir, "display.yaml");
  const lines = ["version: 1"];
  const ids = Object.keys(points);
  if (ids.length === 0) lines.push("sources: {}");
  else lines.push("sources:");
  for (const id of ids) {
    const e = points[Number(id)]!;
    const name = e.name ?? `Source ${id}`;
    lines.push(
      `  ${id}:`,
      `    name: ${JSON.stringify(name)}`,
      `    url: "https://example.org/display/${id}"`,
      `    field_label: "New snow (daily)"`,
      `    place: ${JSON.stringify(name)}`,
      `    region: ${JSON.stringify(e.region)}`,
      `    lat: ${String(e.lat)}`,
      `    lon: ${String(e.lon)}`,
      `    elevation_m: 1500`,
      `    units_hint: metric`,
    );
  }
  writeFileSync(p, `${lines.join("\n")}\n`);
  return p;
}
/** Display point of fixture source 30 (Testberg, region Testland): fixture data only. */
export const TESTBERG_DISPLAY = {
  30: { lat: 5.36, lon: -4.01, region: "Testland", name: "Testberg" },
};

/** Throwaway roles: admin, three oracle keys, keeper (fee payer), mint authority (public only). */
export interface Roles {
  dir: string;
  admin: { path: string; keypair: Keypair };
  oracle: { path: string; keypair: Keypair }[];
  keeper: { path: string; keypair: Keypair };
  stranger: { path: string; keypair: Keypair };
  mintAuthority: { path: string; keypair: Keypair };
  usdcMint: PublicKey;
}
export function makeRoles(label = "admin-keys"): Roles {
  const dir = makeTmpDir(label);
  return {
    dir,
    admin: writeKeypair(dir, "admin"),
    oracle: [
      writeKeypair(dir, "oracle-1"),
      writeKeypair(dir, "oracle-2"),
      writeKeypair(dir, "oracle-3"),
    ],
    keeper: writeKeypair(dir, "keeper"),
    stranger: writeKeypair(dir, "stranger"),
    mintAuthority: writeKeypair(dir, "mint-authority"),
    usdcMint: writeKeypair(dir, "usdc-mint").keypair.publicKey,
  };
}

export function writeAdminConfig(
  dir: string,
  r: Roles,
  over: {
    cluster?: string;
    oracleSigners?: PublicKey[];
    name?: string;
    keeper?: PublicKey | null;
    /** `disputeWindow` of the config file (SPEC §7.7, docs/oracle.md §18.8c): default on devnet = the mocked Config's window; null = omit it. */
    disputeWindow?: string | null;
  } = {},
): string {
  const json = configJson({
    cluster: over.cluster ?? "localnet",
    powusdMint: r.usdcMint,
    powusdMintAuthority: r.mintAuthority.keypair.publicKey,
    admin: r.admin.keypair.publicKey,
    oracleSigners: over.oracleSigners ?? r.oracle.map((o) => o.keypair.publicKey),
    oracleThreshold: 2,
    ...(over.keeper === null ? {} : { keeper: over.keeper ?? r.keeper.keypair.publicKey }),
  });
  const dw =
    over.disputeWindow === undefined && over.cluster === "devnet"
      ? G1.disputeWindow.toString()
      : over.disputeWindow;
  if (dw !== undefined && dw !== null) (json as Record<string, unknown>)["disputeWindow"] = dw;
  const p = join(dir, over.name ?? "localnet.json");
  writeFileSync(p, JSON.stringify(json, null, 2));
  return p;
}

/** The decoded on-chain Config the fake chain serves (SPEC §7.1 fields). */
export function chainConfig(r: Roles, over: Partial<ConfigAccount> = {}): ConfigAccount {
  const signers = r.oracle.map((o) => o.keypair.publicKey);
  return {
    admin: r.admin.keypair.publicKey,
    usdc_mint: r.usdcMint,
    fee_bps: 200,
    protocol_fee_share_bps: 2_500,
    oracle_signers: signers,
    oracle_signer_count: signers.length,
    threshold: 2,
    dispute_window: G1.disputeWindow,
    dispute_bond: G1.disputeBond,
    paused: false,
    next_market_id: G1.marketId,
    bump: 255,
    fee_vault_bump: 255,
    ...over,
  };
}

export { makeMarket };

// ---------------------------------------------------------------- fake chain (AdminChain)

export interface SentTx {
  ixs: Ix[];
  signers: string[];
  names: string[];
  signature: string;
}

let sigCounter = 0;

/**
 * In-memory AdminChain: serves decoded Config/Market values and applies create_market,
 * seed_liquidity and propose_resolution the way the program would (enough for read-backs).
 */
export class FakeChain implements AdminChain {
  now: bigint;
  /** Values returned by successive clock() calls before falling back to `now`. */
  clockQueue: bigint[] = [];
  cfg: ConfigAccount;
  executable = true;
  readonly marketsByAddr = new Map<string, { address: PublicKey; account: MarketAccount }>();
  readonly tokens = new Map<string, bigint>();
  readonly sol = new Map<string, bigint>();
  readonly sends: SentTx[] = [];
  /** Applied admin_resolve rulings (admin-resolve, §18.8b). */
  readonly rulings: { outcome: "Yes" | "No" | "Void"; admin: string }[] = [];
  /** Applied buy instructions (set-opening-price, §18.8a). */
  readonly buys: { side: string; amountIn: bigint; minOut: bigint; out: bigint; user: string }[] =
    [];
  readonly calls: string[] = [];
  /** Returns an IDL error name to make the send fail (nothing applied), or null. */
  failSend: ((names: string[]) => string | null) | null = null;
  /** Runs at the start of every send (inspect files written before the send, etc.). */
  beforeSend: ((tx: SentTx) => void) | null = null;
  /** Runs after a successful send has been applied (to tamper with the read-back). */
  afterSend: ((tx: SentTx) => void) | null = null;
  /** Runs after each market() read (to simulate a concurrent change). */
  afterMarketRead: ((address: string, n: number) => void) | null = null;
  private marketReads = 0;

  constructor(cfg: ConfigAccount, now: bigint) {
    this.cfg = cfg;
    this.now = now;
  }

  putMarket(account: MarketAccount, address?: PublicKey): PublicKey {
    const a = address ?? pdas.market(account.market_id)[0];
    this.marketsByAddr.set(a.toBase58(), { address: a, account });
    return a;
  }
  getMarket(address: PublicKey): MarketAccount {
    const m = this.marketsByAddr.get(address.toBase58());
    if (!m) throw new Error(`fake chain: no market ${address.toBase58()}`);
    return m.account;
  }

  programExecutable(): Promise<boolean> {
    this.calls.push("programExecutable");
    return Promise.resolve(this.executable);
  }
  clock(): Promise<bigint> {
    this.calls.push("clock");
    const v = this.clockQueue.shift();
    if (v !== undefined) this.now = v;
    return Promise.resolve(this.now);
  }
  config(): Promise<ConfigAccount> {
    this.calls.push("config");
    return Promise.resolve({ ...this.cfg });
  }
  market(address: PublicKey): Promise<MarketAccount | null> {
    this.calls.push("market");
    const m = this.marketsByAddr.get(address.toBase58());
    const out = m ? { ...m.account } : null;
    this.marketReads += 1;
    this.afterMarketRead?.(address.toBase58(), this.marketReads);
    return Promise.resolve(out);
  }
  markets(): Promise<{ address: PublicKey; account: MarketAccount }[]> {
    this.calls.push("markets");
    return Promise.resolve([...this.marketsByAddr.values()].map((m) => ({ ...m })));
  }
  tokenBalance(account: PublicKey): Promise<bigint | null> {
    this.calls.push("tokenBalance");
    return Promise.resolve(this.tokens.get(account.toBase58()) ?? null);
  }
  lamports(account: PublicKey): Promise<bigint> {
    this.calls.push("lamports");
    return Promise.resolve(this.sol.get(account.toBase58()) ?? 0n);
  }

  /** Current block height and the lastValidBlockHeight handed out with each signed transaction. */
  height = 100n;
  lastValid = 250n;
  /** Signature status as signatureStatus() reports it. */
  readonly statuses = new Map<string, "unknown" | "landed" | "failed">();
  /**
   * Confirmation fault: "lands-later" = the confirm read fails and the transaction is still in
   * flight (landInFlight() applies it later); "lands-now" = it lands but the confirm read fails.
   */
  confirmFails: ((names: string[]) => "lands-later" | "lands-now" | null) | null = null;
  private inFlight: (() => void)[] = [];

  blockHeight(): Promise<bigint> {
    this.calls.push("blockHeight");
    return Promise.resolve(this.height);
  }
  signatureStatus(signature: string): Promise<"unknown" | "landed" | "failed"> {
    this.calls.push("signatureStatus");
    return Promise.resolve(this.statuses.get(signature) ?? "unknown");
  }
  /** Lands every in-flight transaction now. */
  landInFlight(): void {
    for (const f of this.inFlight.splice(0)) f();
  }

  send(
    ixs: Ix[],
    signers: Keypair[],
    hooks?: { onSigned?(p: { signature: string; lastValidBlockHeight: bigint }): void },
  ): Promise<string> {
    this.calls.push("send");
    const names: string[] = [];
    for (const ix of ixs)
      if (ix.programId.equals(PROGRAM_ID)) names.push(powIxName(ix.data) ?? "?");
    const signature = `FakeSig${String(++sigCounter).padStart(4, "0")}`;
    hooks?.onSigned?.({ signature, lastValidBlockHeight: this.lastValid });
    const tx: SentTx = {
      ixs,
      signers: signers.map((s) => s.publicKey.toBase58()),
      names,
      signature,
    };
    this.sends.push(tx);
    this.beforeSend?.(tx);
    const fail = this.failSend?.(names) ?? null;
    if (fail !== null) {
      this.statuses.set(signature, "failed");
      return Promise.reject(new AdminTxError(`transaction failed: ${fail}`, fail));
    }
    const land = () => {
      for (const ix of ixs) if (ix.programId.equals(PROGRAM_ID)) this.apply(ix);
      this.statuses.set(signature, "landed");
      this.afterSend?.(tx);
    };
    const mode = this.confirmFails?.(names) ?? null;
    if (mode !== null) {
      if (mode === "lands-now") land();
      else this.inFlight.push(land);
      return Promise.reject(
        new AdminTxError(`RPC failure while confirming ${signature}: fetch failed`, null),
      );
    }
    land();
    return Promise.resolve(signature);
  }

  private apply(ix: Ix): void {
    const d = testCoder.instruction.decode(Buffer.from(ix.data));
    if (!d) throw new Error("fake chain: undecodable instruction");
    const data = d.data as Record<string, unknown>;
    const marketKey = ix.keys[2]?.pubkey;
    if (!marketKey) throw new Error("fake chain: no market account");
    if (d.name === "create_market") {
      const a = data["args"] as Record<string, unknown>;
      const id = big(a["market_id"]);
      this.putMarket(
        makeMarket({
          market_id: id,
          resort: a["resort"] as string,
          threshold_mm: a["threshold_mm"] as number,
          window_start: big(a["window_start"]),
          window_end: big(a["window_end"]),
          source_id: a["source_id"] as number,
          rules_hash: Uint8Array.from(a["rules_hash"] as number[]),
          opening_p_bps: a["opening_p_bps"] as number,
          low_confidence: a["low_confidence"] as boolean,
          dispute_window: this.cfg.dispute_window,
          dispute_bond: this.cfg.dispute_bond,
          status: "Created",
          y: 0n,
          n: 0n,
          total_shares: 0n,
        }),
        marketKey,
      );
      this.cfg = { ...this.cfg, next_market_id: id + 1n };
    } else if (d.name === "seed_liquidity") {
      const amount = big(data["amount"]);
      const m = this.getMarket(marketKey);
      const { y, n } = seedReserves(amount, BigInt(m.opening_p_bps));
      Object.assign(m, { status: "Trading", y, n, total_shares: amount });
      const adminUsdc = ix.keys[10]?.pubkey.toBase58() ?? "";
      this.tokens.set(adminUsdc, (this.tokens.get(adminUsdc) ?? 0n) - amount);
    } else if (d.name === "propose_resolution") {
      const r = Buffer.from(data["report"] as number[]);
      const m = this.getMarket(marketKey);
      Object.assign(m, {
        status: "Proposed",
        report_outcome: r[122] === 0 ? "Yes" : "No",
        report_value_mm: r.readUInt32LE(123),
        report_observed_until: r.readBigInt64LE(127),
        report_raw_data_hash: Uint8Array.from(r.subarray(135, 167)),
        last_report_nonce: r.readBigUInt64LE(167),
        proposed_at: this.now,
        dispute_deadline: this.now + m.dispute_window,
      });
    } else if (d.name === "buy") {
      // §18.8a set-opening-price: the program's buy (quote_buy_split, ref-amm port), checks as on chain.
      const m = this.getMarket(marketKey);
      if (m.status !== "Trading") throw new Error("fake chain: buy: InvalidState (status)");
      if (this.now >= m.window_end) throw new Error("fake chain: buy: InvalidState (window)");
      const side = Object.keys(data["side"] as object)[0]!.toLowerCase();
      const amountIn = big(data["amount_in"]);
      const minOut = big(data["min_out"]);
      const [sr, or] = side === "yes" ? [m.y, m.n] : [m.n, m.y];
      const q = quoteBuySplit(
        amountIn,
        sr,
        or,
        BigInt(m.fee_bps),
        BigInt(m.protocol_fee_share_bps),
      );
      if (q === null) throw new Error("fake chain: buy: QuoteFailed");
      if (q.out < minOut) throw new Error("fake chain: buy: SlippageExceeded");
      const [y, n] =
        side === "yes"
          ? [q.new_reserve_bought, q.new_reserve_other]
          : [q.new_reserve_other, q.new_reserve_bought];
      Object.assign(m, { y, n });
      const userUsdc = ix.keys[9]?.pubkey.toBase58() ?? "";
      this.tokens.set(userUsdc, (this.tokens.get(userUsdc) ?? 0n) - amountIn);
      const outcome = ix.keys[10]?.pubkey.toBase58() ?? "";
      this.tokens.set(outcome, (this.tokens.get(outcome) ?? 0n) + q.out);
      this.buys.push({
        side,
        amountIn,
        minOut,
        out: q.out,
        user: ix.keys[0]?.pubkey.toBase58() ?? "",
      });
    } else if (d.name === "admin_resolve") {
      // §18.8b: the project lead's ruling, with the program's checks (admin_resolve.rs).
      const m = this.getMarket(marketKey);
      if (m.status !== "Disputed") throw new Error("fake chain: admin_resolve: InvalidState");
      if (this.now > m.disputed_at + 604_800n)
        throw new Error("fake chain: admin_resolve: RulingTimeoutPassed");
      const key = Object.keys(data["outcome"] as object)[0]!.toLowerCase();
      const outcome = key === "yes" ? "Yes" : key === "no" ? "No" : "Void";
      if (outcome === "No" && this.now < m.window_end)
        throw new Error("fake chain: admin_resolve: OutcomeNotAllowed");
      // Accounts exactly as admin_resolve.rs: admin (signer), config, market, bond_escrow
      // ["bond", market], fee_vault ["fees"], the disputer's powUSD ATA, the token program.
      const k = ix.keys;
      const expect: [string, string, boolean, boolean][] = [
        ["admin", this.cfg.admin.toBase58(), true, false],
        ["config", pdas.config()[0].toBase58(), false, false],
        ["market", marketKey.toBase58(), false, true],
        ["bond_escrow", pdas.bond(marketKey)[0].toBase58(), false, true],
        ["fee_vault", pdas.feeVault()[0].toBase58(), false, true],
        ["disputer_usdc", ataOf(m.disputer, this.cfg.usdc_mint).toBase58(), false, true],
        ["token_program", "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", false, false],
      ];
      if (k.length !== expect.length)
        throw new Error(`fake chain: admin_resolve: ${k.length} accounts, expected 7`);
      expect.forEach(([name, key, signer, writable], i) => {
        const a = k[i]!;
        if (a.pubkey.toBase58() !== key)
          throw new Error(`fake chain: admin_resolve: account ${i} is not ${name}`);
        if (signer && !a.isSigner) throw new Error(`fake chain: admin_resolve: ${name} must sign`);
        if (writable && !a.isWritable)
          throw new Error(`fake chain: admin_resolve: ${name} must be writable`);
      });
      // The bond: upheld (ruling = proposal) → fee vault; overturned → back to the disputer.
      const escrow = expect[3]![1];
      const to = m.report_outcome === outcome ? expect[4]![1] : expect[5]![1];
      const held = this.tokens.get(escrow) ?? 0n;
      if (held < m.dispute_bond) throw new Error("fake chain: admin_resolve: bond escrow short");
      this.tokens.set(escrow, held - m.dispute_bond);
      this.tokens.set(to, (this.tokens.get(to) ?? 0n) + m.dispute_bond);
      this.rulings.push({ outcome, admin: k[0]!.pubkey.toBase58() });
      Object.assign(m, { status: "Finalized", outcome });
    } else if (d.name === "set_market_token_metadata") {
      // SPEC §7.6: only Metaplex's account changes; nothing of ours (the fake keeps no label state)
    } else {
      throw new Error(`fake chain: instruction ${d.name} is not an admin-tool instruction`);
    }
  }
}

/** Name of a pow_markets instruction from its 8-byte discriminator (IDL), or null. */
export function powIxName(data: Uint8Array): string | null {
  const head = Buffer.from(data.subarray(0, 8));
  const found = idlJson.instructions.find((i) => Buffer.from(i.discriminator).equals(head));
  return found ? found.name : null;
}

/** O20 on one sent instruction list: allowed programs, ATA CreateIdempotent only, allowed pow ixs. */
export function assertAllowedIxs(ixs: Ix[]): string[] {
  const allowed = [PROGRAM_ID, ATA_PROGRAM_ID, COMPUTE_BUDGET_PROGRAM_ID, ED25519_PROGRAM_ID];
  const names: string[] = [];
  for (const ix of ixs) {
    if (!allowed.some((p) => p.equals(ix.programId)))
      throw new Error(`O20: program ${ix.programId.toBase58()} is not allowed`);
    if (ix.programId.equals(ATA_PROGRAM_ID) && !(ix.data.length === 1 && ix.data[0] === 1))
      throw new Error("O20: only ATA CreateIdempotent is allowed");
    if (ix.programId.equals(PROGRAM_ID)) {
      const n = powIxName(ix.data);
      if (n === null || !ALLOWED_POW_IXS.includes(n))
        throw new Error(`O20: pow instruction ${String(n)} is not allowed`);
      names.push(n);
    }
  }
  return names;
}

// ---------------------------------------------------------------- running a tool in-process

export interface RunOpts {
  chain?: FakeChain | null;
  genesis?: string;
  rpcUrl?: string | null;
  isTTY?: boolean;
  /** Lines the prompt returns, in order (null = EOF). Default: none expected. */
  answers?: (string | null)[];
  events?: string[];
  /** Integration: no injected chain or fetch (the tool talks to RPC_URL itself). */
  real?: boolean;
  /** Runs when the tool prompts, before the answer is returned. */
  onPrompt?: () => void;
  /** The folder of the config-writer lock (default: one private folder per test process). */
  lockDir?: string;
}
export interface RunResult {
  code: number;
  out: string[];
  err: string[];
  all: string;
  prompts: number;
  chainCreated: boolean;
  fetchCalls: string[];
}

/** A fetch that answers only getGenesisHash (the cluster guard); anything else throws. */
export function genesisFetch(genesis: string, calls: string[], events?: string[]): typeof fetch {
  return async (_input: unknown, init?: { body?: unknown }) => {
    const raw = typeof init?.body === "string" ? init.body : "{}";
    const body = JSON.parse(raw) as { method?: string; id?: unknown };
    calls.push(body.method ?? "?");
    events?.push(`fetch:${body.method ?? "?"}`);
    if (body.method !== "getGenesisHash")
      throw new Error(`unexpected fetch ${String(body.method)} (only the cluster guard may fetch)`);
    return Promise.resolve(
      new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id ?? 1, result: genesis }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
  };
}

let lockDirOfProcess: string | null = null;
/** One lock folder per test process, so the tools never touch the real admin-records/.locks. */
export function processLockDir(): string {
  lockDirOfProcess ??= makeTmpDir("admin-locks");
  return lockDirOfProcess;
}

export async function runTool(
  run: (io: AdminIo) => Promise<number>,
  argv: string[],
  o: RunOpts = {},
): Promise<RunResult> {
  const out: string[] = [];
  const err: string[] = [];
  const fetchCalls: string[] = [];
  const answers = [...(o.answers ?? [])];
  let prompts = 0;
  let chainCreated = false;
  const env: { RPC_URL?: string } = {};
  if (o.rpcUrl !== null) env.RPC_URL = o.rpcUrl ?? LOCAL_RPC;
  const io: AdminIo = {
    argv,
    env,
    stdout: (l) => out.push(l),
    stderr: (l) => err.push(l),
    prompt: {
      isTTY: o.isTTY ?? true,
      readLine: () => {
        prompts += 1;
        o.events?.push("prompt");
        o.onPrompt?.();
        if (answers.length === 0) throw new Error("test: unexpected prompt");
        return Promise.resolve(answers.shift() ?? null);
      },
    },
    ...(o.real
      ? {}
      : {
          fetch: genesisFetch(o.genesis ?? LOCAL_GENESIS, fetchCalls, o.events),
          chain: () => {
            chainCreated = true;
            o.events?.push("chain");
            if (!o.chain) throw new Error("test: no chain expected");
            return o.chain;
          },
        }),
    wallNowMs: () => Date.UTC(2026, 11, 1, 12, 0, 0),
    lockDir: o.lockDir ?? processLockDir(),
  };
  const code = await run(io);
  return {
    code,
    out,
    err,
    all: [...out, ...err].join("\n"),
    prompts,
    chainCreated,
    fetchCalls,
  };
}

/** Exit 2 with one line starting `refused:` that contains every fragment. */
export function refusedLine(r: RunResult): string {
  const line = [...r.out, ...r.err].find((l) => l.startsWith("refused:"));
  if (line === undefined) throw new Error(`no "refused:" line in output:\n${r.all}`);
  return line;
}

// ---------------------------------------------------------------- secrets and spies

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
export function base58(bytes: Uint8Array): string {
  let n = 0n;
  for (const b of bytes) n = n * 256n + BigInt(b);
  let s = "";
  while (n > 0n) {
    s = B58[Number(n % 58n)]! + s;
    n /= 58n;
  }
  for (const b of bytes) {
    if (b !== 0) break;
    s = `1${s}`;
  }
  return s;
}

/** Every printable form of a byte string a leak could take (hex, base64, base58, JSON array). */
export function encodings(bytes: Uint8Array): string[] {
  const b = Buffer.from(bytes);
  return [
    b.toString("hex"),
    b.toString("hex").toUpperCase(),
    b.toString("base64"),
    b.toString("base64url"),
    base58(bytes),
    JSON.stringify(Array.from(bytes)),
    Array.from(bytes).join(", "),
  ];
}
export function secretEncodings(k: Keypair): string[] {
  return [...encodings(k.secretKey), ...encodings(k.secretKey.subarray(0, 32))];
}
export function assertNoneIn(text: string, needles: string[], what: string): void {
  for (const n of needles)
    if (n.length >= 16 && text.includes(n)) throw new Error(`${what} found in output: ${n}`);
}

/** Text of every file under `dir` (records, evidence) for leak scans. */
export function allFilesText(dir: string): string {
  let s = "";
  const walk = (d: string): void => {
    let names: string[];
    try {
      names = readdirSync(d);
    } catch {
      return;
    }
    for (const name of names) {
      const p = join(d, name);
      const st = statSync(p);
      if (st.isDirectory()) walk(p);
      else s += `\n${p}\n${readFileSync(p, "latin1")}`;
    }
  };
  walk(dir);
  return s;
}

export function filesUnder(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string): void => {
    let names: string[];
    try {
      names = readdirSync(d);
    } catch {
      return;
    }
    for (const name of names) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else out.push(p);
    }
  };
  walk(dir);
  return out;
}

/**
 * Records every path the process opens, reads or stats through node:fs while active (sync and
 * promise APIs), so a test can prove a key file was never touched.
 */
export function spyFs(events?: string[]): { touched: string[]; restore(): void } {
  const touched: string[] = [];
  const f = fs as unknown as Record<string, unknown>;
  const p = fs.promises as unknown as Record<string, unknown>;
  const names = [
    "openSync",
    "readFileSync",
    "statSync",
    "lstatSync",
    "existsSync",
    "accessSync",
    "realpathSync",
    "createReadStream",
    "open",
    "readFile",
    "stat",
  ];
  const saved: [Record<string, unknown>, string, unknown][] = [];
  const wrap = (obj: Record<string, unknown>, name: string): void => {
    const orig = obj[name];
    if (typeof orig !== "function") return;
    saved.push([obj, name, orig]);
    obj[name] = function (this: unknown, ...args: unknown[]) {
      const a = args[0];
      if (typeof a === "string" || a instanceof URL) {
        const path = resolve(a instanceof URL ? a.pathname : a);
        touched.push(path);
        events?.push(`fs:${path}`);
      }
      return (orig as (...x: unknown[]) => unknown).apply(this, args);
    };
  };
  for (const n of names) wrap(f, n);
  for (const n of ["open", "readFile", "stat", "lstat", "access"]) wrap(p, n);
  syncBuiltinESMExports();
  return {
    touched,
    restore() {
      for (const [obj, name, orig] of saved.reverse()) obj[name] = orig;
      syncBuiltinESMExports();
    },
  };
}

/** Counts node:crypto sign() calls (LocalKeypairSigner signs with it) while active. */
export function spyCryptoSign(): { count(): number; restore(): void } {
  const c = crypto as unknown as Record<string, unknown>;
  const orig = c["sign"] as (...a: unknown[]) => unknown;
  let n = 0;
  c["sign"] = (...a: unknown[]) => {
    n += 1;
    return orig(...a);
  };
  syncBuiltinESMExports();
  return {
    count: () => n,
    restore() {
      c["sign"] = orig;
      syncBuiltinESMExports();
    },
  };
}

export function readJson(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
}
export function writeFileIn(dir: string, name: string, content: string | Uint8Array): string {
  mkdirSync(dir, { recursive: true });
  const p = join(dir, name);
  writeFileSync(p, content);
  return p;
}
