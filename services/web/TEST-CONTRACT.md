# Web API test contract (SPEC v0.9 approved, docs/webapp.md with design decisions) — copy to `services/web/TEST-CONTRACT.md`

> Written by `architect` under `docs/`. The operator or test-engineer copies it to
> `services/web/TEST-CONTRACT.md` unchanged.

Same conventions as `services/TEST-CONTRACT.md` (ESM TypeScript, erasable syntax, `.ts` imports, `bigint` for
u64/i64 chain integers, injected `now: () => number` in **milliseconds**, `RefusalError` exit 2). `services/web`
reuses `common/src/{config,cluster,idl,log,db,refusal,types}.ts` unchanged. It must not import
`common/src/keys.ts` or any key loader (W1; a test scans `web/src/**`).

## `web/src/settings.ts`

```ts
export interface WebSettings {
  rpcUrl: string | undefined;
  configPath: string;
  idlPath: string;
  logLevel: string;
  host: string;
  port: number;
  origin: string;
  trustProxy: boolean;
  sourcesPath: string;
  displayPath: string;
  regionsPath: string;
  feedDir: string; // WEB_FEED_DIR (§3.7), default /var/lib/pow-oracle-feed
  dbDir: string;
  pollS: number;
  indexer: boolean;
  indexS: number;
  indexRps: number;
  openMeteo: boolean;
  forecastRefreshS: number;
  relayEnabled: boolean;
  blockedWordsPath: string;
}
export function parseWebEnv(env: Record<string, string | undefined>): WebSettings; // RefusalError("env")
```

Defaults and ranges exactly docs/webapp.md §7. Refused: `WEB_HOST` ≠ `127.0.0.1`, `WEB_TRUST_PROXY` not
`0`/`1`/empty, any range violation, `WEB_ORIGIN` missing or malformed, invalid `LOG_LEVEL`.

## `web/src/metadata.ts` (thin wrapper over **imported** oracle code; nothing copied)

```ts
// Imported, not re-implemented: oracle/src/sources.ts (sources.yaml + lock loader),
// oracle/src/display.ts loadDisplay(path, { sources, regions }), oracle/src/rules-input.ts matchRules (uses rules.ts buildRulesText /
// rulesHash), oracle/src/days.ts. Their types are re-exported, not redefined.
export interface Metadata {
  sources: Map<number, OracleSourceEntry>;
  display: Map<number, OracleDisplayEntry>;
}
export function loadMetadata(p: {
  sourcesPath: string;
  lockPath: string;
  displayPath: string;
  regionsPath: string;
}): Metadata; // any oracle loader error → RefusalError("config")
export function sourceBlock(
  m: MarketAccount,
  md: Metadata,
): {
  name: string;
  url: string;
  publisher: string;
  kind: string;
  tz: string; // sources.yaml (rules values)
  short_name: string | null;
  field_label: string | null;
  place: string | null; // display.yaml
  region: string | null;
  units_hint: "us" | "metric" | null;
} | null; // null unless rules ok
```

A `display.yaml` `url` that differs from the rules URL is never returned (`warn` log once).

## `web/src/rules.ts` (W9)

```ts
export type RulesStatus = "ok" | "mismatch" | "unknown_source" | "source_not_enabled";
export function rulesCheck(
  m: MarketAccount,
  md: Metadata,
): { status: RulesStatus; text: string | null; hashHex: string };
```

Calls the imported `matchRules` (oracle/src/rules-input.ts; it uses `buildRulesText` / `rulesHash`) and nothing
else: "ok" exactly when the signers' rules match accepts the rules (the signers also refuse `settlement:
manual` sources, which this check does not look at). Golden vectors: the oracle's own rules fixtures. `text` is
non-null only when `status = "ok"`. `retired` sources are accepted (`ok` when the hash matches); `recording` →
`source_not_enabled`. A test asserts `web/src/**` contains no copy of the rules template lines.

## `web/src/readings.ts` (docs/webapp.md §3.7; W17; §13 rulings 2 and 3)

One feed file per source, `<feedDir>/<source_id>.json` (schema v1 in §3.7; untrusted display data).

```ts
export interface FeedLatest {
  day: string;
  mm: number;
  value_text: string;
  period: string;
  stamp_as_printed: string;
  stamp_utc: number; // unix seconds
  fetched_at: number;
  checkers_agreeing: number;
}
export interface FeedPins {
  market_id: string;
  days: {
    day: string;
    mm: number | null;
    agreeing_checkers: number;
    status: "locked" | "pending" | "disagree" | "missing";
  }[];
  total_mm_agreed: number;
  notes: string[];
}
export interface FeedFile {
  source_id: number;
  generated_at: number;
  latest: FeedLatest | null;
  last_error_kind: "http" | "schema" | "date" | "stale_stamp" | "robots" | "bot_wall" | null;
  last_checked_at: number;
  typical_update_local: string | null;
  tz: string;
  pins_by_market: Map<string, FeedPins>; // keyed by market pubkey (base58)
  powscout: { value_mm: number; value_text: string; at: number } | null;
}
export function parseFeedFile(json: unknown, sourceId: number): FeedFile | null; // null = schema failure
export function createReadingsReader(
  feedDir: string,
  opts?: { now?: () => number; logger?: Logger },
): {
  refresh(): void; // ≤ 1 read / 30 s per file, only when its mtime changed; > 256 KiB or bad → previous good copy kept
  current(sourceId: number): FeedFile | null;
};
export type SnowStatus =
  "reported" | "waiting_first_report" | "feed_stale" | "feed_unavailable" | "settled";
export interface SnowSoFar {
  status: SnowStatus;
  window_total_mm: number | null;
  days_reported: number;
  days_in_window: number | null;
  latest: {
    value_mm: number;
    day: string;
    page_updated_at: number;
    fetched_at: number;
    value_text: string; // verbatim (R2)
    stamp_as_printed: string; // verbatim (R2)
    not_locked: boolean; // latest day's pin pending, disagree or absent (R2)
  } | null;
  source_name: string;
  usual_update_local: string | null;
  base_depth_mm: number | null;
  powscout: { value_mm: number; stamp: number } | null;
  feed_generated_at: number | null;
  is_live: boolean;
}
export function snowSoFar(
  m: {
    phase: Phase;
    source_id: number;
    address: string;
    market_id: string;
    window_days: { date: string }[] | null;
  },
  sourceName: string,
  feed: FeedFile | null,
  nowS: number,
): SnowSoFar;
export function neverReportedDay(
  m: { address: string; market_id: string; window_days: { date: string }[] | null },
  feed: FeedFile | null,
): string | null; // first window day without a locked pin (R3, void_market wording)
```

`snowSoFar` never returns a status outside the five; stale = `generated_at` older than 10_800 s; `is_live` per §3.7.
The module performs file reads only (a test asserts no `net`/socket import).

## `web/src/phase.ts`

```ts
export type Phase =
  | "opening"
  | "open"
  | "paused"
  | "waiting"
  | "result_in"
  | "challenged"
  | "settled_yes"
  | "settled_no"
  | "called_off";
export function phaseOf(
  m: Pick<MarketAccount, "status" | "outcome" | "window_end">,
  chainNow: bigint,
  paused: boolean,
): Phase;
```

Must agree with `app/src/lib/status.ts` `marketPhase` on a shared table (`web/test/fixtures/phases.json`).

## `web/src/snapshot.ts`

```ts
export interface ChainSnapshot {
  chainNow: bigint;
  slot: number;
  paused: boolean;
  config: ConfigAccount;
  markets: Map<bigint, { address: PublicKey; account: MarketAccount }>;
  fetchedAtMs: number;
  finalizedSeenSlot: Map<bigint, number>; // first snapshot slot at which each market was seen Finalized (§4.5)
}
export function createSnapshotPoller(deps: {
  connection: Connection;
  config: PowConfig;
  coder: PowCoder;
  db: DatabaseSync;
  now?: () => number;
  logger?: Logger;
}): {
  pollOnce(): Promise<ChainSnapshot>;
  current(): ChainSnapshot | null;
  isStale(): boolean;
};
export function shouldRecordPricePoint(
  last: { t: number; y: bigint; n: bigint } | null,
  next: { t: number; y: bigint; n: bigint },
): "insert" | "replace" | "skip"; // §3.2: ≤ 1 point / market / 60 s
```

## `web/src/forecast.ts` (W10)

```ts
export const MODELS: readonly ["ECMWF", "GFS", "ICON", "GEM"];
export const OPEN_METEO_MODEL_IDS: {
  ECMWF: "ecmwf_ifs025";
  GFS: "gfs_seamless";
  ICON: "icon_seamless";
  GEM: "gem_seamless";
};
export function forecastUrls(
  point: { lat: number; lon: number; elevation_m: number | null },
  windowStart: number,
  windowEnd: number,
): { deterministic: string; ensemble: string };
export interface ForecastSummary {
  models: { model: string; total_cm: number | null; cumulative_cm: number[] }[];
  ensemble: {
    totals_cm: number[];
    p10_cm: number;
    p50_cm: number;
    p90_cm: number;
    clear_count: number;
    cumulative_cm: number[][];
  } | null;
  blend_cm: number | null;
  moved_24h_cm: number | null;
  day_parts: {
    date: string;
    morning_cm: number;
    afternoon_cm: number;
    night_cm: number;
    freezing_level_m: number | null;
  }[];
  steps: number[];
}
export function summarizeForecast(
  det: unknown,
  ens: unknown,
  a: {
    windowStart: number;
    windowEnd: number;
    thresholdMm: number;
    tz: string;
    nowS: number;
    previousBlendCm: number | null;
  },
): ForecastSummary;
export function previousBlend(
  snapshots: { fetchedAt: number; blendCm: number | null }[],
  nowS: number,
): number | null; // newest 20–30 h old
export function forecastStatus(
  lastFetchedAt: number | null,
  nowS: number,
  refreshS: number,
  hasPoint: boolean,
): "ok" | "stale" | "unavailable" | "not_applicable";
```

`summarizeForecast` never throws on malformed input: it returns models with `total_cm: null` and `ensemble: null`.

## `web/src/rpcproxy.ts` (W2, W3)

```ts
export const RPC_METHODS: readonly string[]; // exactly docs/webapp.md §3.6
export type RpcCheck =
  | { ok: true; method: string; isSend: boolean; isSimulate: boolean }
  | { ok: false; status: 400 | 413; code: number; message: string };
export function checkRpcRequest(body: unknown, programId: PublicKey): RpcCheck;
export function txPassesProgramFilter(base64Tx: string, programId: PublicKey): boolean;
export function redactUpstream(text: string, rpcUrl: string): string; // key, host, "api-key" → "[redacted]"
```

## `web/src/ip.ts`

```ts
export function clientIp(
  peer: string,
  xForwardedFor: string | undefined,
  trustProxy: boolean,
): string; // same rule as faucet
export function ipHash(ip: string, salt: Uint8Array): string;
```

## `web/src/nickname.ts` (W14)

```ts
export const NICKNAME_RE: RegExp;
export const RESERVED_SKELETON_PARTS: readonly string[]; // docs/webapp.md §4.6 step 9
export function skeleton(nick: string): string;
export function nicknameMessage(a: {
  domain: string;
  cluster: string;
  wallet: string;
  nickname: string;
  issuedAt: number;
}): Uint8Array;
export type NicknameError =
  | "bad_request"
  | "bad_origin"
  | "too_many_requests"
  | "invalid_wallet"
  | "invalid_nickname"
  | "stale_message"
  | "bad_signature"
  | "hidden_wallet"
  | "reserved_name"
  | "blocked_name"
  | "nickname_taken"
  | "change_cooldown";
export function createNicknameStore(
  db: DatabaseSync,
  opts: {
    now?: () => number;
    blockedWords: string[];
    roleKeys: PublicKey[];
    domain: string;
    cluster: string;
  },
): {
  set(req: {
    wallet: string;
    nickname: string;
    issued_at: number;
    signature: string;
  }): { ok: true; nickname: string } | { ok: false; error: NicknameError; retry_after_s?: number };
  get(wallet: string): string | null;
  hide(wallet: string): void;
  unhide(wallet: string): void;
};
```

Checks 3–12 of docs/webapp.md §4.6 in that order (1–2 live in the HTTP layer). Golden message vectors:
`web/test/fixtures/nickname-v1.json` (shared with the app).

## `web/src/indexer/parse.ts` (pure; W11)

```ts
export type FlowKind = "paid" | "received" | "yes_redeemed" | "volume";
export interface Flow {
  signature: string;
  slot: number;
  ixIndex: number;
  marketId: bigint;
  owner: string;
  kind: FlowKind;
  amount: bigint;
  ix: string;
}
export interface ParseCtx {
  programId: PublicKey;
  usdcMint: PublicKey;
  coder: PowCoder;
  marketIdOf: (market: PublicKey) => bigint | null;
}
export function extractFlows(
  tx: ParsedTransactionWithMeta,
  signature: string,
  ctx: ParseCtx,
): { failed: boolean; unsupportedCpi: boolean; unknownMarket: boolean; flows: Flow[] };
// unknownMarket: a pow_markets instruction names a market the ctx does not know → no flows; the indexer
// does not store the transaction and retries it (§13 ruling 4c).
```

## `web/src/indexer/ledger.ts` (pure; W12, W13)

```ts
export interface Holding {
  owner: string;
  yes: bigint;
  no: bigint;
  lp: bigint;
}
export interface FinalMarket {
  marketId: bigint;
  outcome: "Yes" | "No" | "Void";
  y: bigint;
  n: bigint;
  totalShares: bigint;
  reportValueMm: number;
  thresholdMm: number;
  windowEnd: number;
}
export function residualValue(h: Holding, m: FinalMarket): bigint;
export function marketResults(
  flows: Flow[],
  holdings: Holding[],
  snapshotSlot: number,
  m: FinalMarket,
  excluded: Set<string>,
): {
  owner: string;
  paid: bigint;
  received: bigint;
  residual: bigint;
  profit: bigint;
  heldYes: boolean;
  powderMm: number;
}[];
export interface Season {
  id: string /* "north-2026" | "south-2027" */;
  label: string /* "Winter 2026/27" | "Winter 2027 South" */;
  startsAt: number;
  endsAt: number; /* exclusive; UTC */
}
export function seasonOf(windowEnd: number): Season; // north: [Nov 1, May 1), south: [May 1, Nov 1), 00:00:00Z
export function parseSeasonId(id: string): Season | null;
export function walletTag(wallet: string): string; // first 4 + "…" + last 4 base58 chars, e.g. "8GvF…x3Pq"
export function rankRows<T extends { displayName: string; wallet: string }>(
  rows: T[],
  key: (r: T) => bigint,
): (T & { rank: number })[]; // ties share rank; order by displayName (ci), then wallet
```

`flows` with `slot > snapshotSlot` are ignored. `heldYes` = `yes + yes_redeemed ≥ 1_000_000`. Listed rows: every
non-excluded owner with a result in the season; `displayName` = visible nickname or `walletTag(wallet)`.

## `web/src/indexer/indexer.ts`

```ts
export interface IndexerDeps {
  connection: Connection;
  config: PowConfig;
  coder: PowCoder;
  dbPath: string;
  rps?: number;
  now?: () => number;
  logger?: Logger;
  snapshot: () => ChainSnapshot | null;
}
export interface IndexCycle {
  finalizedSlot: number;
  newSignatures: number;
  stored: number;
  failed: number;
  unsupportedCpi: number;
  holdingsSnapshots: number;
  indexedThroughSlot: number;
  complete: boolean; // false when the cycle stopped early (cap, budget, unknown market, missing tx); retried
}
export interface LeaderRow {
  owner: string;
  profit: bigint;
  powderMm: number;
  bets: number;
  right: number;
  computedAt: number;
}
export function createIndexer(deps: IndexerDeps): {
  runCycle(): Promise<IndexCycle>;
  rebuild(): Promise<void>; // recomputes every season
  start(intervalS: number): void;
  stop(): Promise<void>;
  close(): void;
  // read side, served from memory by the hot routes (§13 ruling 5)
  generation(): number; // bumps when the indexed data changed
  indexedThroughSlot(): number | null;
  leaderboard(seasonId: string): LeaderRow[];
  seasons(): string[];
  volumes(): Map<bigint, bigint>;
  wallet(owner: string, snapshot: ChainSnapshot | null): unknown; // /api/wallets/:wallet body parts
};
```

Tables (in `index.sqlite`): `txs(signature PRIMARY KEY, slot, block_time, failed, unsupported_cpi)`,
`flows(signature, ix_index, market_id, owner, kind, amount, ix, slot, PRIMARY KEY(signature, ix_index, owner,
kind))`, `holdings(market_id, owner, yes, no, lp, slot, PRIMARY KEY(market_id, owner))`,
`holdings_meta(market_id PRIMARY KEY, slot, taken_at)`, `meta(key PRIMARY KEY, value)` (`cursor`,
`indexed_through_slot`), `leaderboard(season, owner, profit, powder_mm, bets, right, computed_at, PRIMARY
KEY(season, owner))`, `holdings_next(market_id, owner, yes, no, lp, slot)` and
`holdings_next_meta(market_id PRIMARY KEY, slot, taken_at)` (a fresh holdings snapshot waits there until
`indexed_through_slot ≥` its slot, then replaces `holdings`; §13 ruling 4b). Amounts stored as decimal TEXT.
Meta keys also `budget_day` (UTC date) and `budget_used` (daily `getTransaction` budget, 20 000).
Fetching (§13 ruling 4d): `err` signatures stored as failed without `getTransaction`; oldest first in batches of
≤ 200 with the cursor saved after each batch; ≤ 300 fetches per cycle; when the daily budget is spent, one
`warn` log `index_budget` and fetching pauses until the next UTC day. A season is recomputed whenever one of its
markets changed in the cycle (§13 ruling 4a).

## `web/src/server.ts`

```ts
export interface WebDeps {
  connection: Connection;
  cluster: Cluster;
  config: PowConfig;
  coder: PowCoder;
  metadata: Metadata;
  readings: ReturnType<typeof createReadingsReader>;
  settings: WebSettings;
  fetch?: typeof globalThis.fetch /* Open-Meteo, relay probe */;
  rpcFetch?: typeof globalThis.fetch /* /api/rpc upstream */;
  now?: () => number;
  logger?: Logger;
  timers?: boolean; /* default true; false = tests drive pollOnce/runCycle */
}
export interface WebServer {
  readonly server: http.Server;
  listen(port: number, host?: string): Promise<number>;
  pollOnce(): Promise<void>;
  refreshForecasts(): Promise<void>;
  indexer: ReturnType<typeof createIndexer> | null;
  close(): Promise<void>;
}
export function createWebServer(deps: WebDeps): WebServer; // no RPC call until listen/pollOnce
export function startWeb(
  env: Record<string, string | undefined>,
  overrides?: {
    logger?: Logger;
    fetch?: typeof globalThis.fetch;
    rpcFetch?: typeof globalThis.fetch;
    now?: () => number;
    timers?: boolean;
  },
): Promise<WebServer & { port: number }>;
```

Routes, bodies, codes and headers exactly docs/webapp.md §3–§4.7 and §13. Start order exactly §2.2; an `https://`
`WEB_ORIGIN` without `WEB_TRUST_PROXY=1` is refused before any RPC call (§13 ruling 6).

Additions from §13:

- `MarketSummary.called_off`: `{ reason: "void_market" | "void_stale_dispute"; never_reported_day: string | null } | null` (`"void_stale_dispute"` means called off after a challenge; since SPEC v0.13 that is only an `admin_resolve` VOID ruling, the value name is historical)
  (`null` unless phase `called_off`; a called-off market never carries a result value).
- `GET /api/leaderboard` returns the top 100 `rows` plus `wallet_row` (the `?wallet=` row with its rank, or
  `null`); powder ranks on the displayed whole cm.
- `/api/rpc`: at most 2 in-flight upstream calls per client IP (8 total).
- Open-Meteo bodies are streamed with a 4 MiB cap; one market's rules or forecast failure never fails other routes.

## `web/src/cli.ts`, `web/src/main.ts`

`cli.js nick hide|unhide <wallet>`, `cli.js rebuild-index`; `main.js` like the faucet's (exit 2 on
`RefusalError`, 1 on crash, 0 on SIGTERM/SIGINT; `--rebuild-index` deletes and rebuilds `index.sqlite` only).

## Fixtures and helpers

- `web/test/fixtures/tx/*.json` — recorded `getTransaction(jsonParsed)` results (docs/webapp.md §9(c)),
  `web/test/fixtures/holdings/*.json`, `web/test/fixtures/open-meteo/*.json`, `web/test/fixtures/readings/*.json`
  (feed files per the schema in docs/oracle.md), `web/test/fixtures/display/*.yaml`, `phases.json`,
  `nickname-v1.json`.
- Reuse `common/test/helpers/{rpc-stub,rpc-proxy,validator}.ts` and `common/test/fixtures/{builder,world}.ts`.

## How to run

```
. ~/.nvm/nvm.sh && cd services
npm test -w web                 # unit + API with stubs (no validator)
npm run test:fixtures -w web    # re-record tx fixtures against a local validator (test-engineer only, never devnet)
```
