# Services test contract (SPEC v0.7, docs/services.md)

This is the API the tests in `services/*/test` import. Names follow docs/services.md. Every
module is ESM TypeScript run by Node 24 type stripping, so use only erasable syntax (no `enum`, no
`namespace`, no parameter properties) and `.ts` import extensions. `tsc` builds `dist/` with
`rewriteRelativeImportExtensions`.

Conventions used everywhere:

- Chain integers: `u64`/`i64` are `bigint`; `u8`/`u16`/`u32` are `number`. Times are unix seconds.
- Public keys are `PublicKey` (web3.js 1.98.4); hashes and byte strings are `Uint8Array` (a
  `Buffer` is fine).
- Wall clocks are injected as `now: () => number` returning **milliseconds** (like `Date.now`).
  The keeper uses its wall clock only for the alert outbox and the `low_sol` UTC date, never for
  chain decisions (those use the Clock sysvar). The faucet uses it for every limit and cache.
- A start-up refusal throws `RefusalError` (exit code 2 from `main.ts`). Anything else is a crash
  (exit 1). A clean stop exits 0.
- Logs are JSON lines; see `common/src/log.ts`.

## services/common

### `common/src/refusal.ts`

```ts
export type RefusalCode =
  | "cluster_guard" // §1.1
  | "config" // §1 config missing/malformed
  | "key" // §1.2 key rules, key file problems
  | "idl" // §1 IDL unreadable or address ≠ programId
  | "program" // §1 no executable account at programId
  | "env" // bad env value: interval range, unknown source/notifier, fixture without path,
  //   fixture on devnet (§2.5), FAUCET_HOST not 127.0.0.1 (§3.1)
  | "mint"; // §3.1 faucet mint checks
export class RefusalError extends Error {
  readonly code: RefusalCode;
  readonly exitCode: 2;
  constructor(code: RefusalCode, message: string);
}
```

Messages never contain secret key bytes or the RPC URL's path/query.

### `common/src/config.ts`

```ts
export type Cluster = "devnet" | "localnet";
export interface PowConfig {
  cluster: Cluster;
  programId: PublicKey;
  powusdMint: PublicKey;
  powusdMintAuthority: PublicKey;
  admin: PublicKey;
  oracleSigners: PublicKey[];
  oracleThreshold: number;
  faucetWallet?: PublicKey; // optional (§1); absent → the checks that use it are skipped
  keeper?: PublicKey; // optional (review-1 D14): the keeper fee payer's public key
}
export function loadConfig(path: string): PowConfig; // RefusalError("config")
```

Must read the format of `config/devnet.json`: every value is a string, `oracleSigners` is
comma-separated, `oracleThreshold` is a decimal string. Refused: missing file, non-JSON, any
missing key, a value that is not a base58 public key, `cluster` other than `devnet`/`localnet`,
empty / malformed / duplicate signers, threshold not an integer in `1..signers.length`, and a
present but malformed `faucetWallet`.

### `common/src/cluster.ts`

```ts
export const GENESIS_HASHES: { devnet: string; testnet: string; mainnetBeta: string };
export const GENESIS_TIMEOUT_MS: 10_000;
/** Rules 3–5 of §1.1 on a bare hostname (URL.hostname form). null = refuse. */
export function detectCluster(hostname: string, genesisHash: string): Cluster | null;
export function assertAllowedCluster(opts: {
  rpcUrl: string | undefined; // RPC_URL
  configCluster: string; // the config file's `cluster`
  fetch?: typeof globalThis.fetch; // default globalThis.fetch; called once with (rpcUrl, init)
  timeoutMs?: number; // default GENESIS_TIMEOUT_MS
  logger?: Logger;
}): Promise<Cluster>; // RefusalError("cluster_guard")
```

One JSON-RPC `getGenesisHash` POST to the full `rpcUrl` (path and query kept), no retry. On refusal,
exactly one log line `msg: "cluster_guard_refused"` with fields `reason`, `hostname` and `genesis`
(the hash, or `null` when none was obtained) and nothing from the URL path/query.
Tests exercise non-local hostnames by injecting `fetch` that delivers the request to a stub on
127.0.0.1 (the URL hostname stays non-local), and also test `detectCluster` directly.

### `common/src/log.ts`

```ts
export type LogLevel = "debug" | "info" | "warn" | "error";
export interface Logger {
  debug(msg: string, fields?: Record<string, unknown>): void;
  info(msg: string, fields?: Record<string, unknown>): void;
  warn(msg: string, fields?: Record<string, unknown>): void;
  error(msg: string, fields?: Record<string, unknown>): void;
}
export function createLogger(opts?: { level?: LogLevel; write?: (line: string) => void }): Logger;
export function redactRpcUrl(url: string): string; // "scheme://host[:port]" only
```

One JSON object per line: `{"level", "msg", ...fields}` (fields at top level, any timestamp key is
fine). `bigint` values are written as decimal strings. Default level `info`; `write` defaults to
stdout. A field containing newlines must still produce a single line.

### `common/src/keys.ts`

```ts
export function loadKeypairFile(path: string): Keypair; // RefusalError("key")
```

solana-keygen JSON (64 numbers). Refused: missing, unreadable, malformed, public half not matching
the secret, or a mode other than the owner-only modes and the systemd credential modes:
`0600`/`0400` anywhere; `0440` only when the **resolved** path (symlinks followed) is inside
`$CREDENTIALS_DIRECTORY` (review-2 E4); `0640`, `0444`, `0404` etc. are refused.

### `common/src/idl.ts`

```ts
export function loadIdl(path: string, programId: PublicKey): Idl; // RefusalError("idl")
export interface PowCoder {
  instructionDiscriminator(name: string): Uint8Array;
  accountDiscriminator(name: "Config" | "Market"): Uint8Array;
  encodeInstruction(name: string, args: Record<string, unknown>): Uint8Array;
  decodeConfig(data: Uint8Array): ConfigAccount; // throws on wrong discriminator / short data
  decodeMarket(data: Uint8Array): MarketAccount; // throws on wrong discriminator / short data
  errorName(code: number): string | null; // from the IDL `errors` list only
}
export function createCoder(idl: Idl): PowCoder;
```

IDL-driven (e.g. `@anchor-lang/core` 1.1.2 `BorshCoder`, which works with web3.js 1.98). No
hand-written discriminators or error numbers anywhere in service code.
`encodeInstruction("propose_resolution", { report: number[] })` = discriminator ‖ 175 bytes.

### `common/src/types.ts`

```ts
export type MarketStatus = "Created" | "Trading" | "Proposed" | "Disputed" | "Finalized";
export type OutcomeName = "Yes" | "No" | "Void";
export interface ConfigAccount {
  admin: PublicKey;
  usdc_mint: PublicKey;
  fee_bps: number;
  protocol_fee_share_bps: number;
  oracle_signers: PublicKey[];
  /* length 5 */ oracle_signer_count: number;
  threshold: number;
  dispute_window: bigint;
  dispute_bond: bigint;
  paused: boolean;
  next_market_id: bigint;
  bump: number;
  fee_vault_bump: number;
}
export interface MarketAccount {
  market_id: bigint;
  resort: string;
  threshold_mm: number;
  window_start: bigint;
  window_end: bigint;
  source_id: number;
  rules_hash: Uint8Array;
  metric: "HnSum";
  opening_p_bps: number;
  low_confidence: boolean;
  fee_bps: number;
  protocol_fee_share_bps: number;
  dispute_window: bigint;
  dispute_bond: bigint;
  status: MarketStatus;
  y: bigint;
  n: bigint;
  total_shares: bigint;
  outcome: OutcomeName | null;
  report_outcome: OutcomeName | null;
  report_value_mm: number;
  report_observed_until: bigint;
  report_raw_data_hash: Uint8Array;
  last_report_nonce: bigint;
  proposed_at: bigint;
  dispute_deadline: bigint;
  disputer: PublicKey;
  disputed_at: bigint;
  bump: number;
  yes_mint_bump: number;
  no_mint_bump: number;
  lp_mint_bump: number;
  vault_bump: number;
  pool_yes_bump: number;
  pool_no_bump: number;
  bond_escrow_bump: number;
}
```

### `common/src/db.ts`

```ts
export function openDb(path: string): DatabaseSync; // node:sqlite; WAL; busy_timeout 5000
```

- `common/test/unit/db.test.ts` "two processes opening the same fresh file at once…": 20 pairs of
  child processes (`common/test/helpers/open-db-child.ts`) each open the same 200 fresh files back
  to back; every open must succeed (no `database is locked`), and every file must end in WAL mode
  with both children's tables, so `openDb` must retry the WAL switch on SQLITE_BUSY (bounded).
- `common/test/unit/test-plumbing.test.ts`: no `test*` script in any services `package.json` (root, common, keeper, faucet) may pass
  `--test-force-exit` (on Node 24.10 it makes the runner quit early and silently drop tests).

## services/keeper

### `keeper/src/decide.ts` (pure, no I/O)

```ts
export const NO_DATA_TIMEOUT: 259_200n;
export const RULING_TIMEOUT: 604_800n;
export const DISPUTE_DAY5_AFTER: 432_000n;
export type Action = "finalize" | "void_market" | "void_stale_dispute" | "try_propose";
export type AlertKind = "dispute_new" | "dispute_day5" | "low_sol" | "keeper_error";
export interface Observation {
  value_mm: number;
  observed_until: bigint;
  raw_data_hash: Uint8Array;
}
export function decide(
  market: Pick<
    MarketAccount,
    "status" | "window_start" | "window_end" | "dispute_deadline" | "disputed_at"
  >,
  now: bigint,
): Action | null;
export function proposalFor(
  market: Pick<MarketAccount, "threshold_mm" | "window_start" | "window_end">,
  now: bigint,
  obs: Observation | null,
): { outcome: 0 | 1 } | null;
export function alertsDue(
  market: Pick<MarketAccount, "status" | "disputed_at">,
  now: bigint,
): AlertKind[];
```

Exactly the §2.3 tables; `alertsDue` returns `["dispute_new"]` or `["dispute_new", "dispute_day5"]`
(in that order) for `Disputed`, else `[]`.

### `keeper/src/report.ts`

```ts
export const REPORT_LEN: 175;
export const REPORT_DOMAIN_TAG: Uint8Array; // ASCII "POW_MARKETS_RPT1"
export function buildReport(f: {
  programId: PublicKey;
  market: PublicKey;
  market_id: bigint;
  source_id: number;
  rules_hash: Uint8Array;
  outcome: 0 | 1;
  value_mm: number;
  observed_until: bigint;
  raw_data_hash: Uint8Array;
  nonce: bigint;
}): Uint8Array; // 175 bytes, SPEC §5.1
export function reportNonce(now: bigint, lastReportNonce: bigint): bigint; // max(now, last + 1)
```

`buildReport` throws when: outcome ∉ {0, 1} (VOID is never proposed); `market` ≠ PDA
`["market", market_id LE]` of `programId`; a hash is not 32 bytes; any integer is out of its range
(u16, u32 integer, i64, u64). `reportNonce` throws when no u64 nonce is left (`last = u64::MAX`);
a negative `now` never becomes the nonce.

### `keeper/src/ed25519.ts`

```ts
export function buildEd25519Instruction(
  entries: { publicKey: PublicKey; signature: Uint8Array }[],
  message: Uint8Array, // 175 bytes
): TransactionInstruction;
```

One instruction, layout of §2.5 (N = 1 is byte-identical to
`Ed25519Program.createInstructionWithPublicKey`). Throws on 0 entries, a message that is not
175 bytes, a signature that is not 64 bytes, or duplicate public keys.

### `keeper/src/signers.ts`

```ts
export interface ReportSigner {
  publicKey: PublicKey;
  sign(report: Uint8Array): Promise<Uint8Array>;
}
export class LocalKeypairSigner implements ReportSigner {
  constructor(keypair: Keypair);
  readonly publicKey: PublicKey;
  sign(report: Uint8Array): Promise<Uint8Array>; // rejects anything not 175 bytes
}
export function loadLocalSigners(pathsCsv: string): LocalKeypairSigner[]; // loadKeypairFile rules
export function selectSigners(
  config: Pick<ConfigAccount, "oracle_signers" | "oracle_signer_count" | "threshold">,
  available: ReportSigner[],
): ReportSigner[] | null; // exactly `threshold`, in Config order, distinct, from [0..count]; else null
```

### `keeper/src/tx.ts` (the allowlisted transaction builder)

```ts
export const KEEPER_INSTRUCTIONS: readonly [
  "finalize",
  "void_market",
  "void_stale_dispute",
  "propose_resolution",
];
export interface TxContext {
  coder: PowCoder;
  payer: PublicKey;
  cuPriceMicroLamports?: number;
}
export function buildFinalizeIxs(ctx: TxContext, market: PublicKey): TransactionInstruction[];
export function buildVoidMarketIxs(ctx: TxContext, market: PublicKey): TransactionInstruction[];
export function buildVoidStaleDisputeIxs(
  ctx: TxContext,
  a: { market: PublicKey; disputer: PublicKey; usdcMint: PublicKey },
): TransactionInstruction[];
export function buildProposeIxs(
  ctx: TxContext,
  a: {
    market: PublicKey;
    report: Uint8Array;
    signatures: { publicKey: PublicKey; signature: Uint8Array }[];
  },
): TransactionInstruction[];
```

Returned in transaction order: `[SetComputeUnitPrice]` only when `cuPriceMicroLamports > 0`, then
for void_stale_dispute `CreateIdempotent(payer, ATA(disputer, usdcMint, allowOwnerOffCurve),
disputer, usdcMint)`, for propose the one ed25519 instruction, then the program instruction last.
Program-instruction accounts follow the IDL order and signer/writable flags exactly (`caller` /
`proposer` = payer). `buildProposeIxs` throws on a report that is not 175 bytes or whose outcome
byte (offset 122) is not 0/1. The module must not export or encode anything for another program
instruction (the test scans export names and the source text of `tx.ts`).

### `keeper/src/classify.ts`

```ts
export type FailureKind = "benign" | "transient" | "error";
export const BENIGN_ERRORS: Record<(typeof KEEPER_INSTRUCTIONS)[number], readonly string[]>; // §2.6 table
export function classifyFailure(
  action: (typeof KEEPER_INSTRUCTIONS)[number],
  err: unknown,
  coder: PowCoder,
): { kind: FailureKind; name: string | null };
```

Must understand: a raw `TransactionError` (`{ InstructionError: [i, { Custom: n }] }`, or the
string `"BlockhashNotFound"`), web3's `SendTransactionError` (message `custom program error: 0x…`,
logs), and the confirmation `Error("Transaction … failed ({\"err\":…})")`. Names come from
`coder.errorName`. Transient: `TransactionExpiredBlockheightExceededError`,
`TransactionExpiredTimeoutError`, blockhash not found. Everything else is `error` (`name` null when
it is not one of the program's IDL errors).

### `keeper/src/settings.ts`

```ts
export interface KeeperSettings {
  rpcUrl: string | undefined;
  configPath: string;
  idlPath: string;
  logLevel: string;
  keypairPath: string;
  dbPath: string;
  intervalS: number;
  notifier: "log";
  observationSource: "none" | "fixture";
  fixturePath?: string;
  oracleKeypairPaths: string[];
  cuPriceMicroLamports: number;
}
export function parseKeeperEnv(env: Record<string, string | undefined>): KeeperSettings; // RefusalError("env")
export function assertObservationSourceAllowed(source: "none" | "fixture", cluster: Cluster): void; // fixture on devnet → RefusalError("env")
export function cycleDelayMs(intervalS: number, random?: () => number): number; // intervalS·1000·(1 + 0.1·random())
```

Defaults per §5 (paths end with `config/devnet.json`, `target/idl/pow_markets.json`,
`keys/keeper.json`, `.local/state/pow-markets/keeper.sqlite`). Refused: interval not an integer in
15–3600, notifier ≠ `log`, source ∉ {none, fixture}, fixture without `KEEPER_FIXTURE_PATH`.
`oracleKeypairPaths` is `[]` when the source is `none` (the keys are never loaded).

### `keeper/src/clock.ts`

```ts
export const CLOCK_SYSVAR: PublicKey; // SysvarC1ock11111111111111111111111111111111
export function parseClockUnixTimestamp(data: Uint8Array): bigint; // i64 LE at offset 32
export function readChainNow(connection: Connection): Promise<bigint>; // getAccountInfo, commitment "confirmed"
```

### `keeper/src/observation.ts`

```ts
export interface ObservationMarket {
  address: PublicKey;
  market_id: bigint;
  source_id: number;
  rules_hash: Uint8Array;
  window_start: bigint;
  window_end: bigint;
  threshold_mm: number;
}
export interface ObservationSource {
  get(m: ObservationMarket): Promise<Observation | null>;
}
export class NoneObservationSource implements ObservationSource {}
export class FixtureObservationSource implements ObservationSource {
  constructor(path: string, logger: Logger);
}
```

Fixture file (`KEEPER_FIXTURE_PATH`): `{ "<market_id decimal>": { "source_id": number,
"rules_hash": "<64 lowercase hex>", "value_mm": number, "observed_until": number,
"raw_data_hash": "<64 lowercase hex>" } }`. Mismatching `source_id`/`rules_hash` → `null` plus an
`error` log line.

### `keeper/src/notifier.ts`

```ts
export interface Alert {
  kind: AlertKind;
  market?: string /* base58 */;
  market_id?: bigint;
  resort?: string;
  disputed_at?: bigint;
  ruling_deadline?: bigint;
  text: string;
}
export interface Notifier {
  notify(alert: Alert): Promise<void>;
} // throw = not sent
export class LogNotifier implements Notifier {
  constructor(logger: Logger);
} // one warn line, msg "ALERT", alert fields at top level
```

Dispute alerts carry `market`, `market_id`, `resort`, `disputed_at` and
`ruling_deadline = disputed_at + RULING_TIMEOUT`. `keeper_error` carries `market`. `low_sol` has
no market fields.

### `keeper/src/alerts.ts` (outbox)

```ts
export const ALERT_RECLAIM_MS: 600_000;
export type DeliverResult = "sent" | "already_sent" | "claimed_elsewhere" | "failed";
export class AlertOutbox {
  constructor(dbPath: string, opts?: { now?: () => number });
  deliver(alert: Alert & { subject: string }, notifier: Notifier): Promise<DeliverResult>;
  retryPending(notifier: Notifier): Promise<number>; // number sent; uses the stored payload
  close(): void;
}
```

Table exactly as §2.4. A pending row may be (re)claimed when it was just inserted by this call,
when its last `notify` failed (a failed `notify` releases the claim, so the next cycle retries at
once), or when `claimed_at` is older than `ALERT_RECLAIM_MS`. A pending row claimed less than
10 minutes ago by someone whose `notify` has not returned is `claimed_elsewhere`.
Subjects: `dispute_new` / `dispute_day5` = the market address; `low_sol:<YYYY-MM-DD UTC>`;
`keeper_error` = a string containing the market address and the error name. A failed `notify`
sets `claimed_at = NULL`. Each cycle first retries claimable pending rows from `payload`.

### `keeper/src/keeper.ts`

```ts
export type KeeperInstruction = (typeof KEEPER_INSTRUCTIONS)[number];
export interface ActionRecord {
  market: string;
  /* base58 */ market_id: bigint;
  action: KeeperInstruction;
  result: "ok" | "benign" | "transient" | "error" | "skipped";
  signature?: string;
  error?: string | null;
}
export interface CycleSummary {
  chain_now: bigint;
  markets_seen: number;
  actions_sent: number;
  benign_failures: number;
  errors: number;
  fee_payer_lamports: number;
  actions: ActionRecord[];
}
export interface KeeperDeps {
  connection: Connection;
  config: PowConfig;
  coder: PowCoder;
  payer: Keypair;
  notifier: Notifier;
  observationSource: ObservationSource;
  signers: ReportSigner[];
  dbPath: string;
  logger?: Logger;
  now?: () => number;
  cuPriceMicroLamports?: number;
}
export interface Keeper {
  runCycle(): Promise<CycleSummary>;
  start(intervalS: number): void; // cycles never overlap; delay = cycleDelayMs
  stop(): Promise<void>; // waits for the running cycle
  close(): void; // closes the DB; no timers or sockets left behind
}
export function createKeeper(deps: KeeperDeps): Keeper; // no I/O until runCycle/start
export function startKeeper(
  env: Record<string, string | undefined>,
  overrides?: {
    logger?: Logger;
    fetch?: typeof globalThis.fetch;
    notifier?: Notifier;
    now?: () => number;
  },
): Promise<Keeper>; // all start checks, then createKeeper; does not start the timer
```

`runCycle` does §2.2 steps 1–5. `actions` has one record per transaction attempted (result `ok`,
`benign`, `transient` or `error`) and one `skipped` record per market whose due action is held back
by the 10-cycle back-off (an `error` in cycle c → `skipped` in c+1…c+10, attempted again in c+11).
No record when `decide` is null, when no proposal is due, or when too few signers are available
(that case sends `keeper_error` instead). `actions_sent` counts transactions sent this cycle.
Start-check order: cluster guard (needs only `RPC_URL` and the config's `cluster`; nothing else
may touch the RPC before it), config, keys (§1.2; oracle keys only when the source is not `none`),
IDL, program, observation source vs cluster. Key rule: the fee-payer key must differ from `admin`,
`powusdMintAuthority`, every oracle signer and, when present, `config.faucetWallet` (`key`).

### `keeper/src/main.ts`

Reads `process.env`, calls `startKeeper` then `start`, exits 2 on `RefusalError`, 1 on a crash,
0 on SIGTERM/SIGINT after `stop()`.

## services/faucet

### `faucet/src/ip.ts`

```ts
export function clientIp(
  peer: string,
  xForwardedFor: string | undefined,
  trustProxy: boolean,
): string;
```

Returns the rate-limit key: the peer, or the rightmost XFF entry when `trustProxy` and the peer is
`127.0.0.1`/`::1`; IPv6 keys are the /48 prefix, exactly `${h0}:${h1}:${h2}::/48` (lowercase hex, no
leading zeros, e.g. `2001:db8:1::/48`), identical to the website relay (D8 superseded by /48,
review-4 R1; was /56, before that /64). IPv4 is per-address; `::ffff:a.b.c.d` keys as `a.b.c.d`.

### `faucet/src/settings.ts`

```ts
export interface FaucetSettings {
  rpcUrl: string | undefined;
  configPath: string;
  idlPath: string;
  logLevel: string;
  mintAuthorityPath: string;
  walletPath: string;
  dbPath: string;
  host: string;
  port: number;
  trustProxy: boolean;
  allowedOrigin?: string;
}
export function parseFaucetEnv(env: Record<string, string | undefined>): FaucetSettings;
// RefusalError("env") unless FAUCET_HOST is 127.0.0.1, or when FAUCET_TRUST_PROXY is set to anything but "0"/"1"
```

Port 0 is allowed (ephemeral, used by tests).

### `faucet/src/server.ts`

```ts
export const CLAIM_AMOUNT: 100_000_000n;
export const SOL_TOPUP_LAMPORTS: 50_000_000;
export const SOL_TOPUP_BELOW_LAMPORTS: 20_000_000;
export const MAX_WALLET_POWUSD: 500_000_000n;
export const MIN_FAUCET_LAMPORTS: 100_000_000;
export const GLOBAL_DAILY_CAP: 50;
export interface FaucetDeps {
  connection: Connection;
  cluster: Cluster;
  config: PowConfig;
  mintAuthority: Keypair;
  faucetWallet: Keypair;
  dbPath: string;
  now?: () => number; // ms; every limit, the 24 h windows, the 10 min rate window, the 60 s balance cache
  trustProxy?: boolean;
  allowedOrigin?: string;
  logger?: Logger;
  confirmTimeoutMs?: number; // default 30_000
  sweepIntervalMs?: number; // default 30_000; 0 = no timer (tests call sweep())
}
export interface FaucetServer {
  readonly server: http.Server;
  listen(port: number, host?: string /* default "127.0.0.1" */): Promise<number>; // bound port
  sweep(): Promise<void>; // resolves pending rows once (§3.3)
  close(): Promise<void>; // server, timers and DB
}
export function createServer(deps: FaucetDeps): FaucetServer;
export function startFaucet(
  env: Record<string, string | undefined>,
  overrides?: {
    logger?: Logger;
    fetch?: typeof globalThis.fetch;
    now?: () => number;
    confirmTimeoutMs?: number;
    sweepIntervalMs?: number;
  },
): Promise<FaucetServer & { port: number }>; // all start checks, then listens on FAUCET_HOST:FAUCET_PORT
```

Start key rules (§1.2): neither key is the admin, the two differ, the mint-authority key equals
`powusdMintAuthority`, and when `config.faucetWallet` is present the loaded faucet-wallet key equals
it (all `key`).
`createServer` and `listen` make no RPC call (checks 1–3 must work with a dead RPC). `listen`
creates the schema and turns `reserved` rows without a signature into `failed`.
HTTP behaviour (§3.2 order): 404 / 405 / 400 `bad_request` (also: wrong content type, body over
1 KB, `wallet` not a string; these never count toward check 2); 429 `too_many_requests` (sliding
600 s window: 20 requests at `t`, the 21st refused until `t + 600 s`; every request that reaches
check 2 counts, including later `invalid_wallet` refusals); 400 `invalid_wallet`; 503 `faucet_unavailable`; 409
`claim_in_progress`; 429 `wallet_cooldown`; 429 `ip_limit`; 503 `daily_cap`; 403
`balance_too_high`; 502 `mint_failed` (preflight or send rejected); 503 `rpc_unavailable` (RPC
error before sending, e.g. `getLatestBlockhash` fails; also an RPC failure in check 6, with the row
`failed` and the claim not consumed); 202 `{"status":"pending","signature"}`.
`retry_after_s` = whole seconds until the limit stops applying (1 at 24 h − 1 s, 86400 right after
a claim, rounded up). All 24 h windows (wallet, IP, global) are sliding over counted claims
(`reserved`/`pending`/`minted`): a claim counts while `now_s − created_at < 86_400`. Refusals
before the reservation never count toward them. `/health` 200 fields as §3.1
(`faucet_wallet_lamports` a number or decimal string, `claims_24h` and `daily_cap` numbers); 503
`{"ok":false,"reason"}`. CORS: `Access-Control-Allow-Origin: <FAUCET_ALLOWED_ORIGIN>` only for
that origin, never `*`. The claim transaction is exactly `[ComputeBudget…(optional, first only)] [CreateIdempotent,
MintToChecked, (Transfer)]`, signed by the faucet wallet (fee payer, index 0, writable signer) and
the mint authority (read-only signer).
The `claims` table is exactly §3.3; `created_at` is unix seconds (`floor(now() / 1000)`).

### `faucet/src/main.ts`

Reads `process.env`, `startFaucet`, exit 2 on `RefusalError`, 1 on a crash, 0 on SIGTERM/SIGINT.

## Review round 1 (services/REVIEW-1-DECISIONS.md D1–D15; tests in `*/test/*/review1*.test.ts`)

- **D1** Default paths are absolute `<repo>/…` paths, found by one shared helper in common that
  does not depend on src vs dist or on the working directory. Tested by importing
  `keeper/dist/keeper/src/settings.js` and `faucet/dist/faucet/src/settings.js` after
  `npm run build` (this build layout is what the systemd units run).
- **D2** `classifyFailure` → `transient` for: `fetch failed` (with or without a cause), `ECONNRESET`,
  `ETIMEDOUT`, `TimeoutError`/`AbortError`, HTTP 429/5xx messages (`"<status> <text>: …"`, also
  wrapped as `failed to …: Error: <status> …`), `SolanaJSONRPCError` (e.g. -32603, -32005), and a
  `SendTransactionError` that carries no simulation/program error (e.g. `"Internal error"`). In a
  cycle these give `transient` records, no `keeper_error` alert and no 10-cycle skip.
- **D3** Faucet finality: once signed and stored, a claim becomes `failed` only on (i) a
  preflight transaction/program error, or (ii) block height > `last_valid_block_height` and
  `getSignatureStatuses([sig], { searchTransactionHistory: true })` finds nothing. Every other send
  or confirm error → `pending`, HTTP 202 `{status:"pending", signature}`; the sweeper finishes it
  (`minted` if it landed, even after expiry). Before signing, an RPC error is still 503
  `rpc_unavailable`, row `failed`.
- **D4** Keeper start order: cluster guard → config → observation source vs cluster (fixture on
  devnet → `env`) → keys → IDL → program. No key file is read and no other RPC call is made before
  the source check.
- **D5** `parseKeeperEnv`: `rpcUrl = KEEPER_RPC_URL ?? RPC_URL`; the guard checks that URL and
  `RPC_URL` is never contacted when `KEEPER_RPC_URL` is set. Units use
  `EnvironmentFile=%h/.config/pow-markets/services.env`.
- **D7** `/health` takes the faucet-wallet balance from the 60 s cache (≤ 1 `getBalance` per 60 s
  for any number of requests) and is rate-limited — by its own bucket since review-2 E3.
- **D8** IPv6 grouped by /48 for all per-IP limits (D8 superseded by /48, review-4 R1; was /56).
- **D9** Check 3 (no RPC): refuse `powusdMint`, `programId`, `admin` and the well-known IDs (System,
  Token, Token-2022, ATA, Compute Budget, ed25519, every sysvar) → 400 `invalid_wallet`, no row.
  Check 6a (after the reservation, `getAccountInfo` confirmed): an existing account must be
  System-owned, not executable, data length 0, else 400 `invalid_wallet`, row `refused`, no
  transaction, counted toward no limit. Check 4 RPC failure → 503 `rpc_unavailable`, no row.
- **D10** After a benign `InvalidReport` or `StaleReport` on `propose_resolution`, no proposal
  transaction for that market in the next 5 cycles; the 6th cycle proposes again (fresh report).
- **D11** `KEEPER_CU_PRICE_MICROLAMPORTS` > 1_000_000 → `env`.
- **D12** `LOG_LEVEL` not one of `debug|info|warn|error` → `env` (both `parse*Env`).
- **D13** Outbox reclaim only when `claimed_at < now − 600_000` (exactly 10 min → not reclaimed).
  A pending alert gets exactly one `notify` attempt per keeper cycle.
- **D14** Every loaded key differs from every other role key in the config (`admin`,
  `powusdMintAuthority`, `faucetWallet`, `keeper`, `oracleSigners`) → else `key`. Keeper: if
  `config.keeper` is present the loaded keeper key must equal it.
- **D15** Units: exactly the needed keys via `LoadCredential=<name>:<path>` (keeper: `keys/keeper.json`;
  faucet: `keys/powusd-mint-authority.json`, `keys/faucet-wallet.json`) with `KEEPER_KEYPAIR`,
  `FAUCET_MINT_AUTHORITY_KEYPAIR`, `FAUCET_WALLET_KEYPAIR` = `%d/<name>` in `Environment=`;
  `InaccessiblePaths=` `%h/pow-markets/keys`, `%h/.config/solana`, `%h/pow-markets/.env` (a leading
  `-` is allowed); `ProtectProc=invisible`, `ProtectClock=yes`, `ProtectHostname=yes`,
  `ProtectKernelLogs=yes`, `RestrictNamespaces=yes`, `SystemCallFilter=@system-service`,
  `SystemCallArchitectures=native`; faucet `LimitNOFILE=`; no directive names `dev-wallet.json`,
  `id.json` or an oracle key.
- `FAUCET_TRUST_PROXY=` (empty) counts as unset (trust off, no refusal).
- Not covered by tests: D6 (`scripts/devnet-services.sh`, devnet-only, run by the operator) and the
  D3/I8 guarded `UPDATE` (a race inside one process; not observable from outside without timing hooks).

## Review round 2 (services/REVIEW-2-DECISIONS.md E1–E8; tests in `*/test/*/review2*.test.ts`)

- **E1** Both units: `ProtectHome=tmpfs`; `BindReadOnlyPaths=` exactly `%h/pow-markets` and the Node
  install dir that contains the ExecStart binary (not `%h`, `%h/.nvm`, `%h/.local`, `%h/.config`);
  no `BindPaths=`; `ReadWritePaths=%h/.local/state/pow-markets` only; `InaccessiblePaths=` includes
  `%h/pow-markets/keys`, `%h/pow-markets/.env`, `%h/pow-markets/target/deploy` and
  `-%h/pow-markets/test-ledger`. `~/.config/solana` is hidden either by an `InaccessiblePaths` line
  or by `ProtectHome=tmpfs` without a bind of it.
- **E2** Faucet expiry verdict (request path and sweeper): a history status with `err: null` at any
  commitment (incl. `processed`) → stay `pending`; a status with an `err` → `failed` (claim not
  consumed); no status → `failed` only when `getBlockHeight` > `last_valid_block_height + 150`
  (at `+150` still `pending`, at `+151` `failed`). Tests fake `getBlockHeight` and the claim's
  `getSignatureStatuses` entry through the proxy.
- **E3** `/health` has its own bucket: 60 requests / 600 s per client key (sliding); it does not use
  or block the 20 / 600 s claim budget, and the claim budget does not block `/health`.
- **E4** See `common/src/keys.ts` above.
- **E5** `classifyFailure` → `error` for permanent send-time rejections, both as
  `SolanaJSONRPCError` (codes -32003, -32006, -32602, -32013) and as a `SendTransactionError` with the
  node's message ("Transaction signature verification failure", "Transaction precompile verification
  failure …", "… too large: … bytes (max: …)", "Transaction signature length mismatch",
  "… Transaction version is unsupported"). In a cycle such a rejection is `error` (alert, 10-cycle
  skip). 5 consecutive `transient` results for one (market, action) → exactly one `keeper_error`
  alert, outbox subject `keeper_error:<market base58>:transient_streak`; none after 4, no second
  one while the streak continues. 5 consecutive cycles whose market fetch (`getProgramAccounts`)
  fails → one alert with subject `keeper_error:cycle:transient_streak` (`runCycle` may resolve or
  reject in those cycles; the tests accept both).
- **E6** When chain now ≥ `window_end + NO_DATA_TIMEOUT − 3600`, `try_propose` is attempted every
  cycle; a benign `InvalidReport` then does not start the D10 back-off (the next cycle proposes).
- **E7** Repo root not found: importing `dist/…/settings.js` from a copy outside the checkout
  succeeds; `parseKeeperEnv` / `parseFaucetEnv` then throw a `RefusalError` (`exitCode` 2), and
  `main.js` exits 2. The root must not be found through `$HOME/pow-markets` either (tests set
  `HOME` to an empty temp dir).
- **E8** When `CREDENTIALS_DIRECTORY` is set (in `process.env`; tests also pass it in the env
  argument), every key path (keeper key, oracle keys, mint authority, faucet wallet) must resolve
  inside it, else `startKeeper` / `startFaucet` refuse with `key`, before IDL/program/mint checks.
- Not tested: E3's `FAUCET_TRUST_PROXY=1` behind the proxy (a deployment rule), E5's "a new
  streak may alert again" (the outbox dedupes on (subject, kind), so a second streak alert for the
  same market and action would need a different subject — spec gap reported), and the host-side
  check that the E1 hiding takes effect (operator).

## Review round 3 (services/REVIEW-3-DECISIONS.md F1–F18 and Round 3b G1–G14; tests in `common/test/unit/review3-*.test.ts`)

Test files: `review3-units.test.ts` (F12–F14, F16, G1), `review3-keys.test.ts` (F17, F18),
`review3-scripts.test.ts` (F1–F11, F15, G1–G9, G11–G14), and the G10 tests in
`keeper/test/unit/review2.test.ts` and `faucet/test/unit/review2.test.ts`. Retargeted (F16): the unit tests in
`common/test/unit/review1.test.ts` (D15/D5) and `review2.test.ts` (E1) now read
`services/systemd/system/pow-*.service`. E4/D15 loader tests pass `opts`; the keeper/faucet E8
"inside passes" controls became "a temp CREDENTIALS_DIRECTORY is refused" plus a control without
`CREDENTIALS_DIRECTORY` (the services never pass `opts`). Helpers: `common/test/helpers/fake-repo.ts`,
`common/test/helpers/key-opts.ts`.

### `common/src/keys.ts`

```ts
export function loadKeypairFile(
  path: string,
  opts?: { credentialsDirPattern?: RegExp; credentialsDirOwner?: number; getuid?: () => number },
): Keypair;
export function ownershipOk(fileUid: number, mode: number, inCreds: boolean, uid: number): boolean;
```

- Order exactly as F17. Message substrings asserted: `"CREDENTIALS_DIRECTORY is not a systemd
credentials directory"` (pattern mismatch, relative, realpath ≠ itself, not a directory, owner ≠
  `credentialsDirOwner ?? 0`, group/other write bit) and `"not a regular file"` (FIFO, directory,
  `/dev/null`). All refusals are `RefusalError("key")`, exit code 2.
- An empty `CREDENTIALS_DIRECTORY` counts as unset.
- A FIFO must be refused without blocking (`O_RDONLY | O_NONBLOCK`, then `fstatSync`); the test runs
  it in a child with a 15 s timeout.
- `getuid` stub replaces `process.getuid()` for the owner check (also inside the credentials dir).
- `ownershipOk(0, 0o400, true, uid)` and `ownershipOk(0, 0o600, true, uid)` are `false`; only root
  `0o440` inside the credentials dir is `true`.
- No file under `services/{common,keeper,faucet}/src` calls `loadKeypairFile` with a second argument
  (a parser in the test counts top-level arguments).
- Root-owned end-to-end cases run only as root (skipped otherwise); the rule itself is covered by
  `ownershipOk`.

### Units `services/systemd/system/pow-{keeper,faucet}.service`

- Exactly one line starting `# --- hardening` inside `[Service]`; the block runs from it to
  `[Install]`. Every non-comment line of the block is `Key=Value` and is passed verbatim as `-p` by
  the probe. It must contain the current hardening directives plus `SystemCallFilter=~@privileged`
  and `PrivateIPC=yes`. **G1: one keyword per line.** The `IPAddress*` lines of the block are
  exactly, in this order: keeper `IPAddressDeny=localhost`, `IPAddressDeny=link-local`,
  `IPAddressDeny=multicast`, `IPAddressAllow=127.0.0.53 127.0.0.54`; faucet
  `IPAddressDeny=link-local`, `IPAddressDeny=multicast` (no `IPAddressAllow`). No
  `IPAddress(Allow|Deny)=` line anywhere in a unit mixes a keyword (`any`, `localhost`,
  `link-local`, `multicast`) with another word, and none is empty. It must not
  contain `ExecStart`, `ExecStartPre`, `Environment`, `EnvironmentFile`, `LoadCredential`,
  `SetCredential`, `User`, `Group` or `WorkingDirectory`. No `MemoryDenyWriteExecute=yes`.
- `DynamicUser=yes`, `ProtectHome=yes`, `PrivateUsers=yes`, `ProtectSystem=strict`,
  `StateDirectory=pow-<name>`, `EnvironmentFile=/etc/pow-markets/<name>.env` (only that one),
  `ExecStart=/opt/pow-markets/node/bin/node /opt/pow-markets/services/<name>/dist/<name>/src/main.js`.
- `LoadCredential=keeper-key` (keeper); `LoadCredential=mint-authority-key` and
  `LoadCredential=faucet-wallet-key` (faucet); no `:` or `/` in any `LoadCredential`;
  `KEEPER_KEYPAIR=%d/keeper-key`, `FAUCET_MINT_AUTHORITY_KEYPAIR=%d/mint-authority-key`,
  `FAUCET_WALLET_KEYPAIR=%d/faucet-wallet-key`.
- No `/home` and no `%h` in any file under `services/systemd/` (comments included);
  `services/systemd/pow-*.service` deleted.

### `scripts/devnet-services-system.sh` (run in a fake repo; see `helpers/fake-repo.ts`)

The tests copy `scripts/devnet-services-system.sh`, `scripts/devnet-services.sh`,
`scripts/devnet/lib.sh` and `services/systemd/system/*.service` into a temp repo, and run
`bash <fake>/scripts/devnet-services-system.sh <cmd>` with only `PATH`, `HOME` (temp), `TMPDIR` (temp),
`POW_SYS_ROOT` (temp), `POW_TEST_ALLOW_SYS_ROOT=1` (G8), `LANG/LC_ALL=C`, `USER`, `STUB_LOG` and
the stub knobs below. PATH is
`<stubs>:$HOME/.nvm/versions/node/v24.0.0/bin:/usr/bin:/bin`; that fake `bin/node` is a shell
script. The script must:

- Resolve `sudo systemctl systemd-run nsenter curl npm install chown journalctl sleep` via `PATH`
  (the sudo stub refuses an absolute path to any of them, exit 97, and refuses any argument that is
  an un-prefixed `/opt/pow-markets*`, `/etc/pow-markets*`, `/etc/credstore*` or
  `/etc/systemd/system*` path, exit 98). `sudo` runs its argv unprivileged; `install` drops
  `-o/-g`; `chown` is a no-op.
- Prefix every system path with `$POW_SYS_ROOT` and print a warning that names `POW_SYS_ROOT` when
  it is set.
- Create the staging dir with plain `mktemp -d` (so it lands in `$TMPDIR`), mode 0700, and remove it
  on every exit (tests assert `$TMPDIR` is empty afterwards). Run `npm ci --omit=dev
--ignore-scripts` with cwd `<staging>/services`, unprivileged. The npm stub creates
  `node_modules/prod-dep/` there.
- Do the F1 checks and the F2 scan before **any** `sudo` call (abort tests assert zero sudo calls and
  an empty `$POW_SYS_ROOT`). The scan must also catch >300 name matches (400 `*keypair*` files with
  long names).
- Create `$OPT.new` with `install -d -m 0700 -o root -g root $OPT.new` (mode `0700` or `700`), and
  `chown -R root:root` it. Final `$OPT` mode 0755, nothing group/other-writable, all world-readable.
- Probes (`check` and in `install`): `sudo systemd-run --wait --pipe --quiet -p DynamicUser=yes -p
<each hardening line> -- test -r /etc/os-release` and `... -- test -e "$HOME"` per unit; with
  `$POW_SYS_ROOT/etc/pow-markets/keeper.env` present, one faucet probe whose command is `test -r
<path ending in keeper.env>`. Never `2>/dev/null` on a `systemd-run` line.
- F5: `sudo nsenter -t <MainPID> -m -- test -e "$HOME"` once per unit (MainPID from `systemctl show
-p MainPID --value <unit>`; the healthy test makes the keeper `4242` and the faucet `4343`).
- F6: health = `systemctl is-active --quiet <unit>` (each unit, G2), `curl ... --max-time 5
http://127.0.0.1:8787/health` with `"ok":true`, G4, and F5. The 30 s poll must be a bounded loop of
  `sleep` calls (the `sleep` stub is a no-op, so the test does not wait); no `timeout`/`$SECONDS`
  busy-wait. Backups go to `$POW_SYS_ROOT/etc/pow-markets/prev/` (0700), keeping the basenames
  `pow-keeper.service`, `pow-faucet.service`, `keeper.env`, `faucet.env`. On failure: `systemctl
stop` (both), `mv $OPT $OPT.failed` (replacing an old one), `mv $OPT.old $OPT`, restore, `systemctl
daemon-reload`, `systemctl restart` (both), print **`rolled back`**, exit **1**. First install
  unhealthy: `stop` and `disable` (both), exit 1.
- F7: `systemctl enable` (both) then `systemctl restart` (both); no `--now` anywhere; `daemon-reload`
  before the restart.
- F8 refusals happen before either env file exists. F9 env files: `install -m 600 -o root -g root
/dev/stdin <dir>/.<name>.new` (exactly those two operands), then `sudo mv -f <tmp> <final>`, contents exactly `RPC_URL`, `KEEPER_RPC_URL` (if
  set), `LOG_LEVEL=info` (keeper) and `RPC_URL=https://api.devnet.solana.com`, `LOG_LEVEL=info`,
  `FAUCET_TRUST_PROXY`, `FAUCET_ALLOWED_ORIGIN` (each if set) (faucet). No API key value may appear
  in any stub's argv (lib.sh's own `getGenesisHash` curl is exempt). The `install` stub delegates
  to the host's `/usr/bin/install`, which here is uutils coreutils 0.10: it **fails** ("install: No
  such file or directory") when the target of `install ... /dev/stdin <file>` already exists. So env files are
  always written to a fresh temp name and moved into place (F9 amended); the upgrade and rollback
  tests catch a regression.
- F10 (amended by G7): `/etc/credstore` mode 0700; exactly three non-directory
  `install -m 0400 -o root -g root /dev/stdin <credstore>/.<name>.new` calls into it (exactly those
  two operands), each followed by `sudo mv -f <credstore>/.<name>.new <credstore>/<name>`; afterwards
  exactly `keeper-key`, `mint-authority-key`, `faucet-wallet-key` (no `.new` left), mode 0400,
  contents equal to the sources.
- A refusal must be deliberate: tests fail a refusal whose output contains `Permission denied`,
  `Operation not permitted`, or a stub-misuse message.
- `status` exits 0 even when `systemctl status` and `/health` fail; `stop` stops both units.
- Static: no `/home/pow`, no `enable --now`, no `find ... | grep -q`, and at least one `-print -quit`.

#### Round 3b (G1–G14) in the install script

- **G1.** The `systemd-run` stub rejects, like systemd, any `-p IPAddressAllow=`/`IPAddressDeny=`
  value that mixes a keyword (`any`, `localhost`, `link-local`, `multicast`) with another entry:
  stderr `Failed to parse IP address prefix '<first keyword>'`, exit 1. With today's mixed lines
  every probe fails, so `check` and every `install` test fail until the units are split.
- **G2.** Every `systemctl is-active` call names exactly one unit (`--quiet <unit>`). The stub, like
  the real one, exits 0 for several units when at least one is active, so a combined call misses
  "only the keeper is inactive" / "only the faucet is inactive" (both must roll back; on a first
  install, stop + disable, exit 1).
- **G3.** After the start, health must pass on two polls with a `sleep` of **10 s or more** between
  them (the stub counts `sleep N` with N ≥ 10, `Ns` accepted). On both polls, for each unit:
  `is-active`, `/health`, and `systemctl show -p MainPID --value <unit>` and
  `systemctl show -p NRestarts --value <unit>`. Values must be equal on both polls. The stub's
  sequences (`"0,1"`) move to the next element at each sleep ≥ 10 s, so the **first healthy poll
  must come before any sleep of 10 s or more** (use short sleeps, e.g. `sleep 2`, for the 30 s wait
  loop). A single change between the two polls must roll back. Do not retry after a mismatch.
- **G4.** Per unit, after the start (all must pass, else roll back):
  - `sudo nsenter -t <pid> -m -- test -e /opt/pow-markets/node/bin/node` (the **real** path, not
    `$POW_SYS_ROOT`-prefixed: it is seen inside the unit's namespace) exits exactly 0, and comes
    **before** that pid's `test -e "$HOME"` probe;
  - `sudo readlink /proc/<pid>/ns/mnt` differs from `sudo readlink /proc/1/ns/mnt` (both through
    `sudo`; the sudo stub answers these, plain `readlink` is not stubbed);
  - `systemctl show -p DropInPaths --value <unit>` is empty;
  - `systemctl show -p ProtectHome --value <unit>`, `-p DynamicUser`, `-p PrivateUsers` are each
    `yes`. Ask for **one property per `show` call** (the stub prints values in the order asked;
    the real systemctl does not).
- **G5.** Phase-aware `trap` on EXIT, INT, TERM, HUP. Tested with TERM and HUP sent to the script
  (`$PPID` of the `sudo` stub, so call `sudo` from the script's own shell, not a subshell):
  - right after `sudo mv $OPT $OPT.old`: afterwards `$OPT` holds the old release, `/etc` units and
    env files are the previous ones, staging and `$OPT.new` are gone, the exit is non-zero; a second
    normal `install` exits 0 and leaves the old release in `$OPT.old`. The signal is handled when the
    `mv` returns, before the next line, so the phase must already be `swapped` (or the trap must
    otherwise see the move) at that point, and the rollback must cope with `$OPT` missing and
    `$OPT.new` still present.
  - right after `sudo mv -f $ETC/.keeper.env.new $ETC/keeper.env` (phase `etc`): previous units and
    env files back (on a first install: the new ones removed), `systemctl daemon-reload` after the
    signal, `$OPT` untouched.
  - right after `sudo cp ... $OPT.new/` (phase `pre`): `$OPT.new` and staging gone; `$OPT` and all of
    `$POW_SYS_ROOT/etc` unchanged (paths, modes, mtimes, contents); no `systemctl` stop, restart,
    enable, disable or daemon-reload.
  - `$OPT` missing and `$OPT.old` present at start: refuse (non-zero) with output containing
    **`previous install was interrupted`** and the hint **`mv <$OPT.old> <$OPT>`** (the two full
    prefixed paths, separated by one space). Nothing under `$POW_SYS_ROOT` changes. Do this check
    **without sudo** (`[ -e ]`/`[ -d ]`; `/opt` is world-readable), because F2 still forbids any
    `sudo` before the staging scan; only read-only `sudo test|stat|ls|realpath|readlink` are
    tolerated by this test.
- **G6.** After a rollback the script re-runs the full health check (G2–G4, including the 10 s
  second poll) on the old release. Success: output contains **`rolled back`**, exit **1**. Failure:
  output contains **`rollback FAILED`**, the failing step's own stderr, and both unit names
  (`pow-keeper`, `pow-faucet`, e.g. their `is-active` states), must **not** contain `rolled back`,
  exit **3**. Tested: `mv $OPT $OPT.failed` fails (the old release must still be in `$OPT` or
  `$OPT.old`); `mv $OPT.old $OPT` fails (`$OPT.old` must still hold the old release; never move it
  into an existing `$OPT`); the old release is unhealthy after the rollback (`$OPT` = old release,
  `/etc` restored). In the rollback tests the fault knobs are gated with `STUB_FAULT_WHEN_FILE` /
  `STUB_FAULT_WHEN_TEXT` on `$OPT/services/keeper/dist/keeper/src/main.js` holding `release v2`, so
  they apply only while the new release is in `$OPT`.
- **G7.** No `sudo` argv contains a path into the repo's key directory (absolute or relative to the
  cwd). Each key is copied as in F10 from inside `{ ...; } < "$f"`; right before each copy, refuse
  if `keys` itself or the file is a symlink. Tested: a symlinked `keys/` directory is refused (no
  key, no `.new` in the credstore, no restart, no `keeper.env`/`faucet.env`/unit file left on a first
  install); a 5000+ byte key file (valid JSON padded with spaces, mode 600) is refused; exactly 4096
  bytes is accepted.
- **G8.** Tests set `POW_SYS_ROOT` and `POW_TEST_ALLOW_SYS_ROOT=1`. Refused (non-zero, **no sudo
  call**, nothing under `$POW_SYS_ROOT`, no staging left): `POW_SYS_ROOT` without
  `POW_TEST_ALLOW_SYS_ROOT` (`install` and `check`), with `POW_TEST_ALLOW_SYS_ROOT=0`, and with
  `POW_TEST_ALLOW_SYS_ROOT=1` only in `.env`. These messages name `POW_TEST_ALLOW_SYS_ROOT`.
  `.env` setting `POW_SYS_ROOT` to another dir (`install`, `check`): refused, the output names
  `POW_SYS_ROOT` and `.env`, neither root is written. `.env` setting `HOME` (`install`, `check`):
  refused, the output names `HOME` and `.env`, no `systemd-run` call. Static: the script contains
  `getent passwd "$(id -u)"` and `[ -d "$HOME" ]`.
- **G9.** A 64-number array pretty-printed one number per line, or wrapped over CRLF lines in a
  `.js`, inside `dist` aborts before any sudo. Static: `grep -rlzE` present, no `grep -rlE` left,
  `mapfile -d ''` and `-type l -print0` present.
- **G11.** The root copy is exactly `sudo cp -a --no-preserve=ownership <staging>/. $OPT.new/`
  (5 words; the source under `$TMPDIR`, ending in `/.`). Order: `install -d $OPT.new` < `cp` <
  `sudo find $OPT.new ...` (the root scan, `$OPT.new` as find's first argument) <
  `chmod ... 0755 $OPT.new`; no `chmod` naming `$OPT.new` between the `install -d` and the scan.
- **G12.** `*keypair*.mts`, `*keypair*.cts` (and `.mjs`) in `dist` install and ship;
  `*keypair*.json` still aborts.
- **G14.** A failing probe on an upgrade leaves `$POW_SYS_ROOT/etc` identical (paths, modes, mtimes,
  contents; so no `backup_etc`, no `prev/` rewrite); on a first install no file exists under
  `$POW_SYS_ROOT/etc` afterwards.

#### Round 3c (H1–H4) in the install script

- **H1.** Run option `signalOnStderr: { text, signal, at }`: the script's stderr goes through a FIFO
  watcher (with job control, so INT is trappable). `at: "now"` signals as soon as a stderr line
  holding `text` is read. `at: "next-sudo"` signals right after the first `sudo` command that starts
  after that line. Tested with TERM, HUP and INT at both points on `not healthy` (the
  `services not healthy: ...` line): output contains `rolled back` or `rollback FAILED`, exit 1 or 3,
  and `$OPT` holds the old release. Static: in `cmd_install`, between the healthy branch's
  `return 0` and the `rollback` call, a line `trap '' INT TERM HUP` comes before `PHASE=done`.
- **H2.** Marker **`$OPT.INSTALL-BROKEN`** (`$POW_SYS_ROOT/opt/pow-markets.INSTALL-BROKEN`, in
  world-readable `/opt`), written through `sudo` (some sudo argv names the marker path) and checked
  with a plain `[ -e ]`, so F2's zero-sudo-before-the-scan rule still holds:
  - on every exit-3 rollback (`mv $OPT $OPT.failed` fails; the old release unhealthy);
  - when the `etc`-phase trap's restore fails (TERM after `mv` onto `keeper.env`, then the
    restore's `mv` onto `keeper.env` fails).

  A successful rollback (exit 1) and a healthy install write no marker. While the marker exists,
  `install` is refused: non-zero exit, output contains **`a previous rollback failed`** and the full
  marker path. Nothing is staged, nothing under `$POW_SYS_ROOT` changes (including `$OPT.old` and
  `prev/`), and **no sudo runs at all**. `check` still exits 0 and probes.

- **H3.** A `.env` setting `SYS=` and `POW_SYS_ROOT=` to another dir, or `ORIG_HOME=` and `HOME=`,
  is refused for both `install` and `check`: no sudo, nothing in either root, no staging, and no
  probe for the HOME case. Static: a `readonly` line naming `SYS` and `ORIG_HOME` comes after the
  `SYS=` and `ORIG_HOME=` capture lines and before `. .../devnet/lib.sh`.
- **H4.** Static: every `sudo mv` in code (not in a string or comment) whose last argument is
  `"$OPT"`, `"$OPT.old"` or `"$OPT.failed"` has `-T` (alone or combined, e.g. `-fT`) or
  `--no-target-directory`. At least 4 such moves must be found.

Stub knobs (env): `STUB_SYSTEMD_RUN_EXIT` (every systemd-run call fails with it, printing
`STUB-SDRUN-STDERR`), `STUB_SDRUN_POSITIVE` (default 0), `STUB_SDRUN_HOME` (default 1),
`STUB_SDRUN_KEEPERENV` (default 1), `STUB_NSENTER_EXIT` (the `$HOME` probe, default 1),
`STUB_NSENTER_POSITIVE` (the node-path control, default 0; any other nsenter command exits 99),
`STUB_HEALTH` (default `{"ok":true}`), `STUB_CURL_HEALTH_EXIT` (default 0), `STUB_IS_ACTIVE`
(default 0) and per unit `STUB_IS_ACTIVE_KEEPER` / `STUB_IS_ACTIVE_FAUCET`; `systemctl show`:
`STUB_SHOW_<PROP>_<KEEPER|FAUCET>`, else `STUB_SHOW_<PROP>`, else the default (`PROP` upper-cased:
`MAINPID` default `STUB_MAINPID` or 4242, `NRESTARTS` 0, `DROPINPATHS` empty, `PROTECTHOME`,
`DYNAMICUSER`, `PRIVATEUSERS` `yes`), a comma list being a sequence (see G3); `sudo readlink
/proc/1/ns/mnt` = `STUB_NS_INIT` (default `mnt:[4026531841]`), `/proc/<pid>/ns/mnt` =
`STUB_NS_PID_<pid>`, else `STUB_NS_UNIT` (default `mnt:[4026532999]`); `STUB_MV_FAIL_DEST` (a
`sudo mv` whose last argument is that path fails with `STUB-MV-FAIL`, after `STUB_MV_FAIL_SKIP`
such calls, default 0); `STUB_SIGNAL_AFTER_CMD` + `STUB_SIGNAL_AFTER_ARG` (+ `STUB_SIGNAL`,
default TERM): once per run, after that `sudo` command with that last argument (trailing `/`
ignored) has run, the signal goes to the script; `STUB_FAULT_WHEN_FILE` + `STUB_FAULT_WHEN_TEXT`
(every knob above applies only while that file contains that text);
`STUB_SYSTEMCTL_STATUS_EXIT`, `STUB_SYSTEMCTL_EXIT`, `STUB_NPM_EXIT`, `STUB_GENESIS` (default the
devnet genesis).

### `scripts/devnet-services.sh` (F15, G13)

`install`, `start`, `stop`, `status`: exit exactly 1, output contains `devnet-services-system.sh`,
no `systemctl`/`systemd-run` call, nothing under `$HOME/.config`. **G13:** they refuse before
`lib.sh` is sourced: no `curl` call at all, `config/devnet.json` byte-identical, the `keys/`
directory mode unchanged (the test sets 0750), and the same refusal (not `.env missing`) when there
is no `.env`. `check` exits 0 and prints neither `services.env` nor `env file` (tests stub
`solana-keygen pubkey` and `solana balance`). The text `POW_ALLOW_UNSANDBOXED` is gone from the
script.

### G10 (keeper and faucet `review2.test.ts`)

- With a temp `CREDENTIALS_DIRECTORY`, every E8 test now asserts the message it hits:
  `CREDENTIALS_DIRECTORY is not a systemd credentials directory`.
- When the host has a root-owned `/run/credentials/<unit>` (not `pow-*`), it is used read-only as
  `CREDENTIALS_DIRECTORY`. A keeper key, or a faucet mint-authority key, outside it is then refused
  with `outside CREDENTIALS_DIRECTORY` and the file's path. These tests are skipped when no such
  directory exists.
- Wiring, without `CREDENTIALS_DIRECTORY`: `KEEPER_KEYPAIR`, each of the two
  `KEEPER_ORACLE_KEYPAIRS` paths (fixture source), `FAUCET_MINT_AUTHORITY_KEYPAIR` and
  `FAUCET_WALLET_KEYPAIR` at mode 0644 each give `RefusalError` code `key`, with a message that
  names that file and contains `644`. The control is all at 0600, which passes the key stage.

## Test infrastructure (already provided, no service code)

- `common/test/helpers/validator.ts`: `startValidator({ accounts, upgradeAuthority?, t0? })`,
  free ports, temp ledger, `--bpf-program` (or `--upgradeable-program`) from `target/deploy`,
  `--account` preloads, always torn down; checks `|chain_now − T0| ≤ 30 s`.
- `common/test/fixtures/{builder,world}.ts`: Config, fee vault, test mint, markets in every status
  with all PDAs, bond escrow, disputer ATA present/absent; golden-checked against the live program.
- `common/test/helpers/rpc-proxy.ts`: JSON-RPC proxy that records every call and transaction and
  can fail, hold, rewrite, forward-then-fail or reset methods (`sendTouches(req, account)` selects
  a market's or wallet's transaction). `rpc-stub.ts`: stub RPC for the cluster guard.
- `common/test/helpers/program.ts`: independent reference encoders (report, ed25519, instructions).

## How to run

```
. ~/.nvm/nvm.sh && cd services
npm test                  # unit (no validator)
npm run test:harness      # validator harness + golden builder check (no service code)
npm run test:integration  # harness + keeper + faucet against solana-test-validator
npm run typecheck && npm run lint && npm run fmt:check
```
