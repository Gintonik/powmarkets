# App test contract (SPEC v0.9 approved, docs/webapp.md with design decisions) — copy to `app/TEST-CONTRACT.md`

> Written by `architect` under `docs/` (the architect edits only SPEC.md and docs/). The operator or
> test-engineer copies it to `app/TEST-CONTRACT.md` unchanged.

The API the tests in `app/test/unit` import. Pure modules live in `app/src/lib/*.ts`, use only erasable
TypeScript syntax (no `enum`, `namespace`, parameter properties) and `.ts` import extensions, so they run under
`node --test` with type stripping, like services. React components are tested only by the e2e flows.

Conventions: amounts and reserves are `bigint` base units (6 decimals); bps are `number`; unix seconds are
`number`; public keys are `PublicKey` (`@solana/web3.js` 1.98.4). "None" in `math.rs` is `null` here. No
function in `src/lib` reads the clock, the network or `window` unless its signature takes them as arguments.

## `src/lib/amm.ts` (port of `programs/pow_markets/src/math.rs`; W5)

```ts
export const BPS: 10_000n;
export const MIN_LIQUIDITY: 1_000n;
export const U64_MAX: 18_446_744_073_709_551_615n;
export interface BuyQuote { fee: bigint; out: bigint; new_reserve_bought: bigint; new_reserve_other: bigint }
export interface SellQuote { fee: bigint; gross: bigint; tokens_in: bigint; new_reserve_sold: bigint; new_reserve_other: bigint }
export interface BuySplitQuote extends BuyQuote { lp_fee: bigint; protocol_fee: bigint }
export interface SellSplitQuote extends SellQuote { lp_fee: bigint; protocol_fee: bigint }
export interface AddLiquidityQuote { shares: bigint; add_yes: bigint; add_no: bigint; yes_returned: bigint; no_returned: bigint }
export interface RemoveLiquidityQuote { yes_out: bigint; no_out: bigint }
export function seedReserves(amount: bigint, pBps: bigint): [bigint, bigint, bigint, bigint] | null;
export function quoteBuy(amountIn: bigint, reserveBought: bigint, reserveOther: bigint, feeBps: bigint): BuyQuote | null;
export function quoteSell(amountOut: bigint, reserveSold: bigint, reserveOther: bigint, feeBps: bigint): SellQuote | null;
export function splitFee(fee: bigint, protocolShareBps: bigint): [bigint, bigint] | null; // [lp_fee, protocol_fee]
export function quoteBuySplit(a: bigint, y: bigint, n: bigint, feeBps: bigint, shareBps: bigint): BuySplitQuote | null;
export function quoteSellSplit(r: bigint, y: bigint, n: bigint, feeBps: bigint, shareBps: bigint): SellSplitQuote | null;
export function quoteAddLiquidity(amount: bigint, y: bigint, n: bigint, totalShares: bigint): AddLiquidityQuote | null;
export function quoteRemoveLiquidity(shares: bigint, y: bigint, n: bigint, totalShares: bigint): RemoveLiquidityQuote | null;
export function priceYesBps(y: bigint, n: bigint): number | null; // floor(n·10000/(y+n)); null if y+n = 0
```

Every argument is treated as a u64: a negative value or one above `U64_MAX` → `null` (Rust callers cannot pass
them; the port must not invent results). Golden vectors: `app/test/fixtures/amm-vectors.json`, produced by a
Rust test helper from the real `math.rs` (`{fn, args: [decimal strings], result: null | {field: decimal string}}`).

## `src/lib/money.ts`

```ts
export function parseUsd(s: string): bigint | null;     // "^\d{1,7}(\.\d{1,6})?$", ≤ 1_000_000 dollars → micro-USDC
export function parseShares(s: string): bigint | null;  // same grammar, shares → base units
export function formatUsd(micro: bigint, mode: "floor" | "ceil"): string;      // "$1,234.57", "−$5.00"
export function formatShares(units: bigint): string;    // floor to 0.1: "41.3"
export function formatCents(priceBps: number, open: boolean): string; // "42¢"; open → clamp 1..99
```

## `src/lib/units.ts`

```ts
export type UnitsHint = "us" | "metric";   // oracle/display.yaml units_hint
export function snowLabel(mm: number, hint: UnitsHint | null): string; // 300,"us" → "30 cm (12 in)"; 305,"metric" → "30.5 cm"; null → cm only
```

## `src/lib/impact.ts` (docs/webapp.md §5.2a; W18)

```ts
export const IMPACT_WARN_BPS: 500;
export const IMPACT_BLOCK_BPS: 1500;
export function buyImpactBps(q: BuySplitQuote, amountIn: bigint, reserveBought: bigint, reserveOther: bigint): number;
export function sellImpactBps(q: SellSplitQuote, reserveSold: bigint, reserveOther: bigint): number;
export type ImpactLevel = "ok" | "warn" | "block" | "confirm";
export function impactLevel(kind: "buy" | "sell", impactBps: number): ImpactLevel;
// buy: ≤500 ok, 501–1500 warn, >1500 block; sell: ≤500 ok, 501–1500 warn, >1500 confirm (never block)
```

Formulas exactly §5.2a (integer, fee excluded, floored at 0).

## `src/lib/snow.ts` (rendering of the API's `snow_so_far`; W17)

```ts
export type SnowStatus = "reported" | "waiting_first_report" | "feed_stale" | "feed_unavailable" | "settled";
export function snowSoFarText(s: SnowSoFar, ctx: { shortName: string | null; sourceName: string; tz: string;
  hint: UnitsHint | null; nowS: number; reportValueMm: number | null }): { main: string; secondary: string | null; live: boolean };
```

`SnowSoFar` (and the other API shapes) live in `src/lib/api-types.ts`, a type-only mirror of docs/webapp.md §3.4
and §3.7. Never returns an empty `main`. `secondary` is the "PowScout says …" line or `null`.

## `src/lib/trade.ts` (guards; W6, W8)

```ts
export interface PoolState { y: bigint; n: bigint; total_shares: bigint; fee_bps: number; protocol_fee_share_bps: number }
export type Side = "yes" | "no";
export const DEFAULT_SLIPPAGE_BPS: 100;   // 1% (design decision 2)
export const MIN_SLIPPAGE_BPS: 10;        // 0.1%
export const MAX_SLIPPAGE_BPS: 500;       // 5%
export function parseSlippagePercent(s: string): number | null; // "0.1".."5", one decimal → bps; else null
export function buyPlan(p: PoolState, side: Side, amountIn: bigint, slipBps: number):
  { quote: BuySplitQuote; min_out: bigint } | null;           // min_out ≥ 1
export function maxSellForShares(p: PoolState, side: Side, shares: bigint): { amount_out: bigint; quote: SellSplitQuote } | null;
export function sellPlan(p: PoolState, side: Side, shares: bigint, balance: bigint, slipBps: number):
  { amount_out: bigint; max_in: bigint; quote: SellSplitQuote } | null;  // max_in = min(balance, ceil(shares·(1+slip)))
export function sellAllPlan(p: PoolState, side: Side, balance: bigint):
  { amount_out: bigint; max_in: bigint; quote: SellSplitQuote } | null;  // max_in = balance
export function addLiquidityPlan(p: PoolState, amount: bigint, slipBps: number):
  { quote: AddLiquidityQuote; min_shares: bigint; max_yes_in: bigint; max_no_in: bigint } | null;
export function removeLiquidityPlan(p: PoolState, shares: bigint, slipBps: number):
  { quote: RemoveLiquidityQuote; min_yes_out: bigint; min_no_out: bigint } | null;
export function mergeAfterBuy(side: Side, sideBalanceBefore: bigint, otherBalance: bigint, minOut: bigint): bigint; // 0 = no merge
export function mergeAfterRemove(yesBal: bigint, noBal: bigint, minYesOut: bigint, minNoOut: bigint): bigint;
export type Outcome = "Yes" | "No" | "Void";
export function redeemPayout(outcome: Outcome, yes: bigint, no: bigint): bigint; // Void: yes/2 + no/2 (floor each)
```

Every `*Plan` throws `RangeError` on `slipBps` outside 10..500.

## `src/lib/status.ts` (docs/webapp.md §3.2 phase table)

```ts
export type Phase = "opening" | "open" | "paused" | "waiting" | "result_in" | "challenged"
  | "settled_yes" | "settled_no" | "called_off";
export function marketPhase(m: { status: string; outcome: Outcome | null; window_end: number }, chainNow: number, paused: boolean): Phase;
export type Action = "buy" | "sell" | "add_liquidity" | "remove_liquidity" | "merge" | "claim" | "challenge";
export function allowedActions(phase: Phase, rulesOk: boolean, chainNow: number, disputeDeadline: number | null): Set<Action>;
```

`rulesOk = false` removes `buy` and `add_liquidity` only (W9). `challenge` only in `result_in` with
`chainNow < disputeDeadline`. `claim` only in the three settled phases. `sell` only in `open`. `merge` in every
phase except the settled ones.

## `src/lib/pda.ts`

```ts
export function configPda(programId: PublicKey): PublicKey;
export function feeVaultPda(programId: PublicKey): PublicKey;
export function marketPda(programId: PublicKey, marketId: bigint): PublicKey;
export function marketPdas(programId: PublicKey, market: PublicKey): { yesMint: PublicKey; noMint: PublicKey;
  lpMint: PublicKey; vault: PublicKey; poolYes: PublicKey; poolNo: PublicKey; lpLocked: PublicKey; bondEscrow: PublicKey };
export function ata(owner: PublicKey, mint: PublicKey): PublicKey;
```

## `src/lib/tx.ts` (W7)

```ts
export interface TxCtx { programId: PublicKey; usdcMint: PublicKey; coder: PowCoder; feePayer: PublicKey;
  user: PublicKey; existingAtas: Set<string>; cuLimit?: number }
export interface MarketRef { address: PublicKey; market_id: bigint }
export function buildBuyIxs(c: TxCtx, m: MarketRef, side: Side, amountIn: bigint, minOut: bigint, mergeAmount: bigint): TransactionInstruction[];
export function buildSellIxs(c: TxCtx, m: MarketRef, side: Side, amountOut: bigint, maxIn: bigint): TransactionInstruction[];
export function buildAddLiquidityIxs(c: TxCtx, m: MarketRef, amount: bigint, minShares: bigint, maxYesIn: bigint, maxNoIn: bigint): TransactionInstruction[];
export function buildRemoveLiquidityIxs(c: TxCtx, m: MarketRef, shares: bigint, minYesOut: bigint, minNoOut: bigint, mergeAmount: bigint): TransactionInstruction[];
export function buildMergeIxs(c: TxCtx, m: MarketRef, amount: bigint): TransactionInstruction[];
export function buildClaimIxs(c: TxCtx, m: MarketRef, h: { yes: bigint; no: bigint; lp: bigint },
  lpGuards: { minYesOut: bigint; minNoOut: bigint } | null): TransactionInstruction[];
export function buildDisputeIxs(c: TxCtx, m: MarketRef): TransactionInstruction[];
export function packClaims(c: TxCtx, items: TransactionInstruction[][], recentBlockhash: string): VersionedTransaction[]; // each ≤ 1232 bytes, no lookup tables
export function appPrograms(programId: PublicKey): PublicKey[]; // [programId, ATA program, Compute Budget]
export function messagesEqual(a: Uint8Array, b: Uint8Array): boolean; // wallet-change detection
```

Order inside each list: `[SetComputeUnitLimit if cuLimit]`, `CreateIdempotent` for each needed ATA not in
`existingAtas` (payer = `feePayer`, owner = `user`), the program instruction(s), then `merge_set` when
`mergeAmount > 0`. Program accounts follow the IDL order and flags (tests decode them back with the coder and
compare to SPEC §7 lists). No builder emits a System or SPL Token top-level instruction.

## `src/lib/cluster.ts` (W4)

```ts
export const DEVNET_GENESIS: "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
export type ClusterCheck = "ok" | "wrong_cluster" | "app_outdated" | "unreachable";
export function checkCluster(built: { genesisHash: string; programId: string; usdcMint: string; cluster: string },
  fetchGenesis: () => Promise<string>, fetchApiConfig: () => Promise<{ cluster: string; program_id: string; usdc_mint: string }>,
  attempts?: number /* default 3 */): Promise<ClusterCheck>;
```

## `src/lib/sign.ts`

```ts
export interface UserSigner { publicKey: PublicKey; signTransaction(tx: VersionedTransaction): Promise<VersionedTransaction> }
export function signAsUser(signer: UserSigner, tx: VersionedTransaction): Promise<VersionedTransaction>;
// throws WalletChangedError when the returned message bytes differ from tx.message.serialize()
export class WalletChangedError extends Error {}
```

## `src/lib/nickname.ts`

```ts
export function nicknameMessage(a: { domain: string; cluster: string; wallet: string; nickname: string; issuedAt: number }): Uint8Array;
export const NICKNAME_RE: RegExp; // ^[A-Za-z0-9_]{3,20}$
```

Byte-identical to `services/web` `nicknameMessage` (a shared golden vector file
`services/web/test/fixtures/nickname-v1.json` is read by both suites).

## `src/lib/errors.ts`

```ts
export function friendlyError(err: unknown, coder: PowCoder): { name: string | null; text: string };
```

Texts exactly docs/webapp.md §5.8.

## Build scripts

- `app/scripts/gen-config.mjs`: `node app/scripts/gen-config.mjs --config <path> --web <path> --out <path>`;
  exits 2 on every refusal of docs/webapp.md §1.5; writes the `config.ts` shape listed there.
- `app/scripts/csp.mjs`: `node app/scripts/csp.mjs --out-dir <dir> --hosts <json> --write <file>`; exits 1 when
  an inline non-JSON script is found in a file it could not hash; writes one `Content-Security-Policy "…"` line.

## How to run

```
cd app && npm ci --ignore-scripts && npm test        # node --test test/unit
npm run test:e2e                                     # Playwright, GitHub Actions / dev PC only (docs/webapp.md §9(e))
```

CI: `.github/workflows/web-e2e.yml` per docs/webapp.md §9(e): no `secrets.*`, no keys, no devnet or internet RPC,
actions pinned by SHA; `app/test/unit/ci-workflow.test.ts` parses the YAML and asserts these rules. The test chain
is `app/test/e2e/litesvm-rpc.ts` (exactly the `/api/rpc` methods plus what `pow-web` polls) or, as fallback,
`solana-test-validator`. The wallet is `app/test/e2e/test-wallet.ts` (Wallet Standard, throwaway keypair).
