# pow.markets — Fee relay v1 (SPEC v0.9, **updated with design decisions 9 and 10; awaiting the go to build**)

> Maintained by the `architect` role. Referenced from SPEC.md §6.8 and docs/webapp.md §6. Replaces the design sketch in
> docs/services.md §4. **No program change.** Devnet and localnet only.

**In plain words**

1. Every Solana transaction needs a tiny network fee paid in SOL, and the first bet in a market needs a small
   token account (about 0.002 SOL). The relay is a small robot with its own wallet that pays both for our friends
   (design decision 9), so nobody needs SOL to bet, sell or claim. Only challenging a result still needs a little
   SOL, which the test-money button keeps giving.
2. The friend's own wallet (email/Google wallet or Phantom, Solflare, Jupiter, Backpack) still signs every bet
   itself. The relay only adds its "I pay the fee" signature, and only after checking that the transaction is
   one of our normal betting actions for that same person.
3. It refuses anything else: sending SOL or tokens anywhere, admin actions, other programs, or a bet with its
   price protection switched off.
4. It tries every transaction in a dry run first and refuses if its own wallet would lose more than the fee (plus
   the small, capped cost of opening a token account for a new market).
5. It has daily limits per person, per connection and in total (settings with sensible defaults, there only to
   stop someone draining it), holds only its own key, and runs only on devnet.
6. It refuses trades whose price protection is looser than 5% (design decision 10). Warning about and blocking
   very large bets (price impact above 5% / 15%) is done by the app, not the relay.

---

## 1. Process, key, config

- Code `services/relay` (same stack as keeper/faucet: TypeScript, Node 24, `@solana/web3.js` 1.98, IDL coder and
  logging from `services/common`, `node:sqlite`). Unit `pow-relay.service`, same hardening as `pow-faucet`
  (docs/services.md §5) plus `MemoryMax=192M`, `CPUWeight=50`; `LoadCredential=relay-key`;
  `EnvironmentFile=/etc/pow-markets/relay.env`; `StateDirectory=pow-relay`.
- Listens on `RELAY_HOST` (must be `127.0.0.1`) : `RELAY_PORT` (default `8790`); Caddy routes
  `/api/relay/*` to it with the prefix stripped (docs/webapp.md §1.3).
- **Key:** `RELAY_KEYPAIR` = `%d/relay-key` (master `keys/relay.json`, created by `scripts/devnet-services.sh
  keys` after approval; credstore copy per F10/G7). Loaded with `loadKeypairFile` (docs/services.md §1.2).
  Refuse (exit 2) if it equals any role key in config (`admin`, `powusdMintAuthority`, `faucetWallet`, `keeper`,
  each `oracleSigners`), or if `config.relay` is present and differs. `config/devnet.json` gains the optional
  public `relay` field, and the other services' D14 cross-check includes it.
- **RPC:** `RELAY_RPC_URL`, default and recommended `https://api.devnet.solana.com` (public; the relay never
  holds the Helius key, like the faucet). Reads and confirmations at `confirmed`.
- **Start order:** env → config → cluster guard (docs/services.md §1.1 on `RELAY_RPC_URL`) → key → IDL (address =
  `programId`) → program check → `Config` account read (USDC mint, fee vault) → DB → listen. Refusal exits 2.
- **No Privy verification, no Privy secret** (docs/webapp.md §2.4): the user's signature over the exact message
  proves the wallet; the relay treats embedded and external wallets identically.

## 2. API

All JSON; errors `{"error","message","retry_after_s"?}`. Client IP as docs/webapp.md §1.3
(`RELAY_TRUST_PROXY=1` under Caddy).

- `GET /info` → `200 {"fee_payer":"<base58>","cluster","program_id","max_cu_limit":400000,
  "max_cu_price_micro_lamports":<RELAY_MAX_CU_PRICE>,"max_slippage_bps":500,"limits":{...}}`.
- `GET /health` → `200 {"ok":true,"fee_payer_lamports","spent_24h_lamports","daily_cap_lamports"}` or `503
  {"ok":false,"reason"}` (RPC down, or fee payer below `RELAY_MIN_LAMPORTS`). Own rate bucket (60 / 600 s per IP).
  Not routed publicly except through `pow-web`'s `/api/config` probe (docs/webapp.md §3.4).
- `POST /submit`, body ≤ 4 KB, `{"tx":"<base64 serialized transaction>"}` → `200 {"signature"}` after the
  relay signed and sent it, or an error from §3. The client then polls status through `/api/rpc`.

## 3. Order of checks for `POST /submit` (first failure answers; nothing is signed before step 11)

| # | Check | Refusal |
|---|---|---|
| 1 | Route, method, `Content-Type: application/json`, body ≤ 4 KB, `tx` a base64 string | 404/405/400 `bad_request` |
| 2 | Per-IP request rate: 30 / 60 s and 600 / 24 h (sliding, in memory); every request reaching this step counts | 429 `too_many_requests` |
| 3 | Decodes as a `VersionedTransaction` (legacy or v0), serialized length ≤ 1232; v0 must have **no** address-table lookups | 400 `invalid_transaction` (`reason: "decode"`, `"lookup_tables"`) |
| 4 | Header: exactly **2** required signatures; `staticAccountKeys[0]` = relay key (fee payer, writable signer); `staticAccountKeys[1]` = the user `U` ≠ relay; `U` on the ed25519 curve and not a role key (config roles + relay) | 400 `invalid_transaction` (`"signers"`) |
| 5 | Signature 0 is 64 zero bytes; signature 1 is a valid ed25519 signature of `message.serialize()` by `U` | 400 `invalid_transaction` (`"signature"`) |
| 6 | Every top-level instruction passes §4 (program allow-list, per-instruction rules), ≤ 12 instructions, ≤ 6 pow_markets instructions, and every pow_markets instruction's signer is `U` | 400 `not_allowed` (`reason` names the instruction index and rule) |
| 7 | **Relay key position:** account index 0 appears in no instruction's account list except as the `payer` of an ATA `CreateIdempotent` | 400 `not_allowed` (`"payer_use"`) |
| 8 | `recentBlockhash` is valid (`isBlockhashValid`, `confirmed`) | 400 `blockhash_expired` |
| 9 | Fee payer SOL ≥ `RELAY_MIN_LAMPORTS` (default 0.05 SOL; cached ≤ 30 s) | 503 `relay_unavailable` |
| 10 | Limits (design decision 9: config values, §7 defaults), in one `BEGIN IMMEDIATE` SQLite transaction (§6): per wallet `RELAY_WALLET_TX_PER_DAY` tx (300) and `RELAY_WALLET_ATA_PER_DAY` ATA creations (10) per 24 h; per IP `RELAY_IP_TX_PER_DAY` (1_000) and `RELAY_IP_ATA_PER_DAY` (30); global spend reserved + spent ≤ `RELAY_DAILY_CAP_LAMPORTS` (2 SOL / 24 h). Then insert a `reserved` row with the **maximum** cost (fee + CU price × CU limit + rent × ATAs to create) | 429 `wallet_limit` / `ip_limit`, 503 `daily_cap` (+ `retry_after_s`) |
| 11 | **Simulation** of the transaction as it will be sent (the relay's signature slot is filled only after this; simulate with `sigVerify: false`, `replaceRecentBlockhash: false`, `commitment: "confirmed"`, `accounts: {addresses: [relay key], encoding: "base64"}`): `err == null`; `unitsConsumed ≤` the CU limit; `relay_lamports_before − relay_lamports_after ≤ fee + n_create × rent(165)`, where `fee = getFeeForMessage(message)` and `n_create` = the `CreateIdempotent`s with payer = relay whose ATA does not exist (read with one `getMultipleAccounts` just before) | 400 `simulation_failed` (+ IDL error name when a program error), row → `refused` |
| 12 | Sign as fee payer (index 0) and `sendRawTransaction` (`skipPreflight: false`, `maxRetries: 3`). Row → `pending` with the signature and `last_valid_block_height` stored **before** sending | 503 `rpc_unavailable` (before signing; row `failed`) / 202 `{"status":"pending","signature"}` on an ambiguous send error |

- Confirmation and the sweeper follow the faucet's finality rule exactly (docs/services.md §3.3, S9/S11): landed
  with `err: null` → `landed`; landed with an `err` → `failed_onchain` (fee was paid; still counts); not found
  after `last_valid_block_height + 150` → `expired` (no fee paid; released). Each `UPDATE` names the expected
  current status.
- Limits count rows in `reserved`, `pending`, `landed`, `failed_onchain`; never `refused`, `failed` or `expired`.
  The global cap uses the stored maximum cost for `reserved`/`pending` rows and the actual fee + rent (from
  `getTransaction` meta) once known.

## 4. Allowed instructions and per-instruction account checks

Programs allowed at top level: **pow_markets** (`programId`), **Associated Token Account**
(`ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL`), **Compute Budget**. Nothing else: no System program (no SOL
transfers, no durable-nonce advance), **no top-level SPL Token instruction at all** (no transfer, approve,
`SetAuthority` or `CloseAccount`; this is stricter than the old services.md §4, which allowed some), no ed25519 or
other precompile, no memo.

Notation: `U` = user (tx signer 1); `ATA(o, m)` = associated token address of owner `o` and mint `m` (classic
SPL Token); PDAs per SPEC §7. The relay reads `Config` (cached 60 s) and every `Market` named in the transaction
with **one** `getMultipleAccounts` at `confirmed` per request; a market that does not exist or fails to decode →
refuse. Every pow_markets instruction is decoded with the IDL coder; it must have exactly the IDL's account
count, and every account listed below must equal the value given (account order is the IDL's, which follows
SPEC §7.1–§7.5). `token_program` = SPL Token; `system_program` = System. The user's token accounts must be
**the user's ATAs** (stricter than the program, which does not check some owners: the relay pays only for
transactions whose proceeds go to the signer).

**Guards (design decision 10, decided):** with `q` = the pure quote (`math.rs` port, docs/webapp.md §5.1) on the
reserves just read and `T = RELAY_MAX_SLIPPAGE_BPS` (default and decided value 500 = 5%): the guards must be at
least as tight as the current quote widened by `T`. This enforces SPEC §8 invariant 5's "the app must always set
them" for every relayed trade. The app's own setting is 0.1%–5% (default 1%), so a normal trade passes; one whose
price moved further between the app's quote and this check is refused and the app re-quotes. **Price impact is not
checked by the relay**: the 5% warning and 15% block are app rules (docs/webapp.md §5.2a); an on-chain maximum
impact check is a possible future program change (SPEC §9).

| Instruction | Accounts that must match | Arguments |
|---|---|---|
| `mint_set` | `user = U`; `config` = PDA; `market`; `yes_mint`, `no_mint`, `vault` = PDAs of `market`; `user_usdc = ATA(U, usdc)`; `user_yes = ATA(U, yes)`; `user_no = ATA(U, no)` | `amount > 0` |
| `merge_set` | as `mint_set` (minus `config`, per IDL) | `amount > 0` |
| `buy` | `user = U`; `config`; `market`; `yes_mint`, `no_mint`, `vault`, `pool_yes`, `pool_no` = PDAs; `fee_vault` = PDA `["fees"]`; `user_usdc = ATA(U, usdc)`; `user_outcome = ATA(U, side mint)` | `amount_in > 0`; `q = quote_buy_split(...)` is `Some`; `min_out ≥ floor(q.out · (10_000 − T) / 10_000)` and `min_out ≥ 1` |
| `sell` | as `buy` with `user_usdc = ATA(U, usdc)` and `user_outcome = ATA(U, side mint)` | `amount_out > 0`; `q = quote_sell_split(...)` is `Some`; `max_in ≤ ceil(q.tokens_in · (10_000 + T) / 10_000)` |
| `add_liquidity` | `user = U`; `config`; `market`; mints, `vault`, pools = PDAs; `user_usdc`, `user_yes`, `user_no`, `user_lp` = ATAs of `U` | `amount > 0`; `q = quote_add_liquidity(...)` is `Some`; `min_shares ≥ max(1, floor(q.shares · (10_000 − T)/10_000))`; `max_yes_in ≤ ceil(q.add_yes · (10_000 + T)/10_000)`; `max_no_in` likewise |
| `remove_liquidity` | `user = U`; `market`; mints, pools = PDAs; `user_lp`, `user_yes`, `user_no` = ATAs of `U` | `shares > 0`; `q = quote_remove_liquidity(...)` is `Some`; `min_yes_out ≥ floor(q.yes_out · (10_000 − T)/10_000)`; `min_no_out` likewise |
| `redeem` | `user = U`; `market`; mints, `vault` = PDAs; `user_yes`, `user_no`, `user_usdc` = ATAs of `U` | `yes_amount > 0 or no_amount > 0` |
| `dispute` | `disputer = U`; `config`; `market`; `bond_escrow` = PDA `["bond", market]`; `usdc_mint = Config.usdc_mint`; `disputer_usdc = ATA(U, usdc)`; `token_program`; `system_program` | none. `U` pays the escrow rent from its own SOL (the simulation check in step 11 proves the relay pays only the fee) |

No other pow_markets instruction is allowed (`init_config`, `set_paused`, `create_market`, `seed_liquidity`,
`propose_resolution`, `admin_resolve`, `finalize`, `void_market`, `void_stale_dispute`, `withdraw_treasury` →
`not_allowed`). The keeper already calls the permissionless ones.

**ATA program:** only `CreateIdempotent` (data exactly `[1]`): `payer ∈ {relay, U}`; `associated_token =
ATA(owner, mint)`; `owner = U`; `mint` ∈ {`Config.usdc_mint`} ∪ {YES, NO, LP mint of a market named by a
pow_markets instruction in the same transaction}; `system_program`; `token_program = SPL Token`. `Create` (data
empty or `[0]`) and `RecoverNested` (`[2]`) → refuse.

**Compute Budget:** at most one `SetComputeUnitLimit` (≤ 400_000) and at most one `SetComputeUnitPrice`
(≤ `RELAY_MAX_CU_PRICE`, default 100_000 micro-lamports); any other Compute Budget instruction (heap frame, loaded
accounts size) → refuse. Without `SetComputeUnitLimit` the CU limit used in step 10/11 is `200_000 × number of
non-Compute-Budget instructions`, capped at 1_400_000.

## 5. Key rules

- The relay key signs only as fee payer at index 0 of transactions that passed §3, through one function
  `signAsFeePayer(tx)`; no other code path can sign (a test scans the sources).
- It never appears as owner, authority, delegate or destination of anything: by §3 step 7 its only non-fee use is
  paying ATA rent, so its SOL can leave only as fees and rent, and it owns no token account.
- Never the admin key; never shares a key with any other role (§1). Under systemd it reads only `relay-key`.
- Funding: the operator tops it up with `scripts/devnet-services.sh fund` after approval (like keeper
  and faucet). Alert (`warn` log `low_sol`, once a day) below 0.5 SOL; refuse service below `RELAY_MIN_LAMPORTS`.
- Logs never contain the secret key, the full transaction bytes before landing, or the RPC URL path/query.

## 6. Persistence

SQLite `RELAY_DB` (`/var/lib/pow-relay/relay.sqlite`), WAL, `busy_timeout` 5 s:
`txs(id INTEGER PRIMARY KEY, created_at INTEGER /* unix s */, wallet TEXT, ip TEXT, status TEXT CHECK(status IN
('reserved','pending','landed','failed_onchain','refused','failed','expired')), signature TEXT UNIQUE,
last_valid_block_height INTEGER, ix_names TEXT, ata_creates INTEGER, max_cost_lamports INTEGER,
actual_cost_lamports INTEGER, error TEXT)`. 24 h windows as the faucet (`now_s − created_at < 86_400`). At start,
`reserved` rows without a signature → `failed`. A sweeper every 30 s resolves `pending` rows (§3).

## 7. Env

| Env var | Default | Under systemd |
|---|---|---|
| `RELAY_RPC_URL` | — (required) | `https://api.devnet.solana.com` |
| `POW_CONFIG`, `POW_IDL`, `LOG_LEVEL` | as docs/services.md §5 | same |
| `RELAY_KEYPAIR` | `keys/relay.json` | `%d/relay-key` |
| `RELAY_DB` | `~/.local/state/pow-markets/relay.sqlite` | `/var/lib/pow-relay/relay.sqlite` |
| `RELAY_HOST` / `RELAY_PORT` | `127.0.0.1` / `8790` | same (other host → refuse) |
| `RELAY_TRUST_PROXY` | `0` | `1` |
| `RELAY_MAX_CU_PRICE` | `100000` (0–100_000) | — |
| `RELAY_MAX_SLIPPAGE_BPS` | `500` (50–1000) | — |
| `RELAY_MIN_LAMPORTS` | `50000000` | — |
| `RELAY_DAILY_CAP_LAMPORTS` | `2000000000` (≥ 100_000_000) | — |
| `RELAY_WALLET_TX_PER_DAY` | `300` (1–10_000) | — |
| `RELAY_WALLET_ATA_PER_DAY` | `10` (0–1_000) | — |
| `RELAY_IP_TX_PER_DAY` | `1000` (1–100_000) | — |
| `RELAY_IP_ATA_PER_DAY` | `30` (0–10_000) | — |

The limit values are anti-drain settings, not product rules: the operator may change them in `relay.env` with
approval, without a spec change. `RELAY_WALLET_ATA_PER_DAY=0` turns off ATA sponsorship (users then pay rent
themselves).

## 8. Threat model

| Threat | Defence |
|---|---|
| Drain the relay's SOL through instructions that move its lamports (System transfer, nonce, being a rent payer of program accounts) | No System program at top level; relay index allowed only as fee payer and ATA payer (step 7); simulation bound on its lamport change (step 11); `dispute` escrow rent is paid by `U` |
| **ATA rent drain** (relay pays an ATA's rent, the user closes it to themselves in their own transaction, repeat) — also flagged in Privy's sponsorship guide | Rent is paid only for ATAs that do not exist yet; per-wallet and per-IP creation caps (defaults 10 and 30 a day, config values); global daily cap; each cycle also costs the attacker their own close fee. Worst case at the cap is 2 devnet SOL a day; the relay then answers 503 and the app falls back to self-paid fees |
| Spam valid transactions to burn fees (many wallets) | Per-IP and global caps; every transaction needs a real ed25519 signature by its user; only our program's user actions qualify |
| Make the relay sign something else (admin instructions, other programs, token moves) | Program and instruction allow-lists (§4); no top-level SPL Token; signer of every pow_markets instruction is `U`; account equality checks |
| Use the relay to pay for trades that harm the signer or others (guards off, proceeds sent elsewhere) | Guard checks against a fresh quote (§4); all user token accounts must be the signer's ATAs |
| Replay a signed transaction | The chain rejects a duplicate signature; the relay's `signature UNIQUE` row; blockhash freshness (step 8) |
| Durable-nonce transaction kept for later | No System instruction allowed, so no `AdvanceNonceAccount`; blockhash must be currently valid |
| Malformed bytes crashing the parser | Size cap, strict decode, every refusal is a 400; fuzz test on the decoder |
| Front-running by the relay operator | The relay sees transactions before they land and could trade ahead of them within the user's guard tolerance; accepted on devnet (the same operator runs the app); the tolerance (default 1%, max 5%) bounds it |
| Wrong cluster | Cluster guard at start (devnet/localnet only, mainnet never) |
| Stolen relay key | It can only spend its own SOL (keep the balance small, a few SOL); it has no authority over any market, user or treasury |
| Wallet modifies the message after the app built it | Signature 1 must verify over the exact submitted message; the app also refuses to submit a changed message (docs/webapp.md §2.3) |

## 9. Relay invariants (tested)

- **R1** The relay signs only transactions that passed every §3 check, only as fee payer at index 0, and only
  after a successful simulation.
- **R2** In every relayed transaction the relay key appears only as fee payer and as payer of
  `CreateIdempotent`s; its lamport change is at most the fee plus the rent of ATAs that were created.
- **R3** Every relayed transaction contains only §4 instructions, all pow_markets instructions are signed by the
  one user, and every user token account in them is an ATA of that user.
- **R4** Every relayed `buy`, `sell`, `add_liquidity`, `remove_liquidity` has guards no looser than the current
  quote widened by `RELAY_MAX_SLIPPAGE_BPS`.
- **R5** Per-wallet, per-IP and global limits hold over every rolling 24 h; a transaction that may still land is
  never released early (faucet finality rule).
- **R6** The relay never runs against anything but devnet or localnet, never loads any key but its own, and its
  key equals no other role key.

## 10. Tests (for test-engineer)

- **Unit (pure):** a builder of test transactions (`services/relay/test/helpers/tx.ts`) and, for each row of §3
  and each cell of §4, one passing case and one failing case with the exact error and `reason`; guard bounds at
  exactly the limit and one unit past it (R4); ATA `Create` vs `CreateIdempotent`; relay key in a `buy` account
  slot (R2); a v0 transaction with a lookup table; 3 signatures; zero-signature user; signature over a message
  with one changed byte; a decoder fuzz smoke (10_000 random byte strings, no throw escapes).
- **Integration (local `solana-test-validator`, services harness `world.ts`, never devnet):** relayed buy, sell,
  claim (remove + redeem), dispute (user pays escrow rent, relay lamports change = fee only), ATA creation paid by
  the relay (change = fee + rent); simulation failure (`SlippageExceeded`) → 400 and no send; limits at the edge
  for both the defaults and non-default env values (10th/11th ATA, a custom cap of 2, `RELAY_WALLET_ATA_PER_DAY=0`
  refusing a relay-paid create, global cap with the injected clock); `parseRelayEnv` range refusals; the finality verdicts; the cluster guard; key refusals.
- **App e2e** (docs/webapp.md §9(e)) gains: the same buy through the relay with a test Wallet Standard wallet
  that signs as non-fee-payer, and an embedded-wallet stand-in that signs via `signMessage` + `addSignature`.

## 11. Module contract (for tests written before the code)

```ts
// services/relay/src/settings.ts
export interface RelaySettings { rpcUrl: string | undefined; configPath: string; idlPath: string; logLevel: string;
  keypairPath: string; dbPath: string; host: string; port: number; trustProxy: boolean; maxCuPrice: number;
  maxSlippageBps: number; minLamports: number; dailyCapLamports: number; walletTxPerDay: number;
  walletAtaPerDay: number; ipTxPerDay: number; ipAtaPerDay: number }
export function parseRelayEnv(env: Record<string, string | undefined>): RelaySettings; // RefusalError("env")

// services/relay/src/check.ts (pure: no I/O; chain data passed in)
export type RelayRefusal = { status: 400 | 403 | 429 | 503; error: string; reason?: string; retry_after_s?: number };
export interface CheckContext { relay: PublicKey; programId: PublicKey; usdcMint: PublicKey; feeVault: PublicKey;
  roleKeys: PublicKey[]; coder: PowCoder; markets: Map<string, MarketAccount>; maxCuPrice: number;
  maxSlippageBps: number }
export interface CheckedTx { tx: VersionedTransaction; user: PublicKey; ixNames: string[];
  ataCreatesByRelay: { ata: PublicKey; owner: PublicKey; mint: PublicKey }[]; cuLimit: number; cuPrice: number }
export function decodeSubmitted(base64: string): VersionedTransaction | RelayRefusal;          // steps 3
export function checkStatic(tx: VersionedTransaction, ctx: CheckContext): CheckedTx | RelayRefusal; // steps 4–7
export function marketsReferenced(tx: VersionedTransaction, ctx: Pick<CheckContext, "programId" | "coder">): PublicKey[];
export function maxCostLamports(c: CheckedTx, feeLamports: number, rentLamports: number, missingAtas: number): number;
export function simulationOk(sim: { err: unknown; unitsConsumed?: number; relayLamportsBefore: number;
  relayLamportsAfter: number }, c: CheckedTx, feeLamports: number, rentLamports: number, missingAtas: number): boolean;

// services/relay/src/sign.ts — the only module that touches the key
export function signAsFeePayer(tx: VersionedTransaction, relay: Keypair): VersionedTransaction;

// services/relay/src/server.ts
export interface RelayDeps { connection: Connection; cluster: Cluster; config: PowConfig; coder: PowCoder;
  relay: Keypair; dbPath: string; now?: () => number; trustProxy?: boolean; logger?: Logger;
  confirmTimeoutMs?: number; sweepIntervalMs?: number; settings?: Partial<RelaySettings> }
export interface RelayServer { readonly server: http.Server; listen(port: number, host?: string): Promise<number>;
  sweep(): Promise<void>; close(): Promise<void> }
export function createRelayServer(deps: RelayDeps): RelayServer;
export function startRelay(env: Record<string, string | undefined>, overrides?: { logger?: Logger;
  fetch?: typeof globalThis.fetch; now?: () => number }): Promise<RelayServer & { port: number }>;
```

Error codes exactly as §3. `checkStatic` is pure and receives the market accounts already read, so every §4 cell
is a unit test without a validator.

## 13. Rulings on gaps found by test-engineer (2026-11-30, binding; they refine §4–§8 and change no design decision)

1. **Sell guard bound.** The app picks the largest `r` with `tokens_in(r) ≤ s` and sets
   `max_in = min(balance, ceil(s · (10_000 + slip) / 10_000))` (webapp §5.2). For `sell(side, r, max_in)` the
   relay therefore accepts `max_in ≤ ceil(t⁺ · (10_000 + T) / 10_000)`, where `t⁺ = quote_sell_split(r + 1).tokens_in`
   on the freshly read reserves (by maximality `s < t⁺`). If `quote_sell_split(r + 1)` is `None`, it uses
   `t⁺ = quote_sell_split(r).tokens_in`. The looseness stays about T; nothing on the app side changes.
2. **At least one pow_markets instruction.** A transaction made only of ATA creates and/or Compute Budget
   instructions is refused at step 6 (`no_program_instruction`).
3. **Market accounts** must be owned by `programId` and decode as `Market`; otherwise they are refused with
   400 `unknown_market`. The same applies to Config.
4. **RPC failures** at any step before signing → 503 `rpc_unavailable`. A definitive preflight or send rejection →
   422 `send_rejected`, with `program_error` (the IDL error name) when it is known.
5. **Duplicates** (the same transaction signature): no second send and no second count. The relay answers with the
   first submission's current result: 200 `{status, signature}` if it was sent, or the original refusal.
6. **Limits include the request being checked**: `existing + this ≤ limit` for transactions, ATAs and SOL.
7. **ATA creations counted** are only those for accounts missing at simulation time. A no-op `CreateIdempotent` of an
   existing ATA costs no rent and is not counted.
8. **Compute Budget instructions take no accounts. ATA `CreateIdempotent` takes exactly 6 accounts.** Anything else
   is refused at step 6.
9. **`maxCostLamports`** = `getFeeForMessage` (which already includes the priority fee) + rent-exempt minimum ×
   missing ATAs that the relay pays for. No separate CU × price term.
10. **Expiry.** When the relay accepts a transaction it stores `getBlockHeight() + 150` in the §6 column
    `last_valid_block_height` (no new column). A pending
    row with no status found after that height is `failed` (the same rule as the faucet, §3.3).
11. **Missing `unitsConsumed`** in the simulation result does not refuse; the cost uses the CU limit (worst case).
12. **Strict decode:** trailing bytes after a valid transaction, or a base64 that doesn't decode → 400 `bad_request`.
13. **Env.** The relay reads only `RELAY_RPC_URL` (never `RPC_URL`). `RELAY_PORT` defaults to 8790 (1024–65535). An
    empty value means unset.
14. **Small API details.** `/health` over its limit → 429 `too_many_requests`. `/info.max_slippage_bps` is the
    constant 500. `signAsFeePayer` throws if index 0 is not the relay. `sweep()` swallows RPC errors and logs them
    redacted.

### 13.1 Rulings after the security audit (2026-11-30, binding)

15. **Ruling 7 is replaced.** Every relay-paid `CreateIdempotent` counts as one ATA creation and adds the rent-exempt
    minimum to `max_cost_lamports`, whether or not the account exists at simulation time (closes the
    close-then-recreate race). The app only adds relay-paid creates for ATAs it saw missing, so honest users are
    barely affected; an existing ATA's create is refunded in the actual cost after landing.
16. **Refused submissions are rate-limited too.** Rows refused at simulation or send count toward a per-IP limit
    (`RELAY_IP_REFUSED_PER_DAY`, default 100) and a per-wallet limit (`RELAY_WALLET_REFUSED_PER_DAY`, default 50);
    over either → 429 `refused_limit`. A global submit rate of at most `RELAY_GLOBAL_SUBMITS_PER_10S` (default 20)
    applies before any RPC call → 503 `busy`.
17. **IPv6** client keys use the /48 prefix (IPv4 unchanged).
18. **Public routes.** Caddy forwards only `POST /api/relay/submit` and `GET /api/relay/info`; `/health` stays
    reachable on 127.0.0.1 only.
19. **Guards are checked on chained reserves.** For several pow_markets instructions on one market in one
    transaction, each guard is checked against the reserves left by the previous instructions (in order), using
    the same exact math.
20. **IDL check at start** also asserts each allowed instruction's discriminator equals
    `sha256("global:" + name)[0..8]` and that discriminators are unique.
21. **RPC URL** must be `https:` unless the host is loopback. All start and crash log messages pass through the
    redactor (path, query, credentials and the hostname's first label for non-public providers).

### 13.2 Rulings after the code review (2026-11-30, binding)

22. **Blockhash lag.** If `isBlockhashValid` returns false or null, wait 1 s and check once more before refusing
    `blockhash_expired`. A `BlockhashNotFound` from simulation or preflight is answered 400 `blockhash_expired`, never
    `simulation_failed` or 422. The app answers `blockhash_expired` by rebuilding with a fresh blockhash, re-signing
    and submitting to the relay once more (no user-paid fallback for this code).
23. **Lamport bound race.** When only the simulation lamport bound fails, re-read `before` and simulate once more.
24. **Sweeper.** One `getBlockHeight` per sweep, `getSignatureStatuses` in batches of ≤ 256, no overlapping sweeps.
    A pending row is `failed` only when the block height is > stored `last_valid_block_height` + 150.
25. **Drift tests.** `relay/src/amm.ts` runs against `app/test/fixtures/amm-vectors.json`; `relay/src/ip.ts` must equal
    `faucet/src/ip.ts` apart from its header comment (moving it to common is a follow-up for the services/common maintainer).
26. **App fallback.** The app never falls back to a user-paid send when the refusal carries `program_error`; it shows
    that error's plain text. A 500 before signing is answered 503 `rpc_unavailable`.
27. **Persistence.** Only a SQLite UNIQUE violation on `signature` is treated as a duplicate; other errors rethrow. Any
    exception after reserving sets the row `failed` and clears the in-memory duplicate entry. A simulation result
    without the fee-payer account → 503 `rpc_unavailable`. Limit queries use `created_at > now − 86 400`.
28. **`/info.max_slippage_bps`** reports the configured `RELAY_MAX_SLIPPAGE_BPS` (≤ 500), replacing ruling 14's
    constant. Unused contract items (`confirmTimeoutMs`, status 403, `expired`) are removed.

### 13.3 Wallet-modified transactions (2026-12-01, binding; live test: Solflare and Phantom alter transactions)

Phantom documents that it adds priority fees (unless the transaction already has ComputeBudget instructions or a
signature) and Lighthouse "guard" assertions to transactions it signs; Solflare does the same (Metaplex docs, live
test). Pattern used by Privy and Kora: the user signs first, the server checks the returned message and signs last.

29. **The app always sets compute budget.** Every transaction the app builds starts with exactly one
    `SetComputeUnitLimit` (≤ 400 000) and one `SetComputeUnitPrice` (≤ `RELAY_MAX_CU_PRICE`), so wallets that skip
    transactions with a fee already set leave it alone.
30. **The relay accepts benign wallet additions only.** After decoding, the relay compares the submitted message with
    the rules below; anything else is refused as today (`not_allowed`).
    - Fee payer (index 0), recent blockhash and the user signer are unchanged in role; exactly two required signers.
    - Every pow_markets, ATA and other app instruction keeps the existing per-instruction checks (§4, rulings 1–28).
    - **ComputeBudget:** at most one `SetComputeUnitLimit` (≤ 1 400 000) and one `SetComputeUnitPrice`
      (≤ `RELAY_MAX_CU_PRICE`), wherever they appear; `RequestHeapFrame` / `SetLoadedAccountsDataSizeLimit` stay refused.
      The cost check (ruling 9) uses the submitted limit × price, so the relay pays for exactly what it signs.
    - **Lighthouse** (`L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95`): allowed only for its **assert** instructions
      (AssertAccountData/Delta/Info, AssertMintAccount, AssertTokenAccount, AssertStakeAccount,
      AssertUpgradeableLoaderAccount, AssertSysvarClock and their Multi forms, by discriminator); every account they
      name must be read-only and non-signer; they may name the relay key read-only. `MemoryWrite`, `MemoryClose`
      and anything unknown → refused. At most 8 Lighthouse instructions per transaction; the 1232-byte and
      instruction-count caps still apply (the cap rises to 20 instructions to fit them).
    - The relay key still appears writable or as signer only at index 0, and never as an ATA payer for an account it
      didn't plan (ruling 15 unchanged).
31. **The app accepts the same benign changes.** `sign.ts` no longer rejects any change: it rejects a signed message
    unless the fee payer, blockhash and every instruction the app built are present byte-for-byte and in order, and
    every extra instruction is ComputeBudget or a Lighthouse assert as in ruling 30 (shared vectors keep the app and
    relay rules identical). The compute-budget instructions the app built may be replaced by the wallet's values within
    the ruling-30 limit cap. The app does not check the price (2026-12-03, Solflare): a price above `RELAY_MAX_CU_PRICE`
    goes to the relay, which refuses it with `cu_price_too_high`, and ruling 32 applies. A refusal names what changed
    in the error's Details line (`WalletChangedError.reason`). Vectors where only the price is above the cap carry
    `app_expect: "accept"`.
32. **Fallback stays.** If the relay still refuses (e.g. a price above the cap), the app falls back to user-pays as
    today (rulings 22/26), with one more signature and the faucet's 0.05 SOL; the user sees "Your wallet set a higher
    network fee, so you pay this one yourself (about $0.00x)".
33. **Success is visible.** After a bet lands: the sheet shows "Bet placed" with the shares and the payout, the market's
    position card and My bets update at once from the local record, and the indexer view catches up.

34. **Lighthouse is pinned to a reviewed version** (security audit MEDIUM-N2, 2026-12-01). Phantom asserts on the fee
    payer, so Lighthouse instructions must be allowed to name index 0, which gives that third-party, upgradeable
    program the relay's signer and writable rights. The relay therefore trusts only the reviewed build:
    - Setting `RELAY_LIGHTHOUSE_DEPLOY_SLOT` (default `331168540`, the devnet deploy slot of programdata
      `CJ5WEjifs4d77pEA9DpewppByFjHcAkNv3YYSuSoDk7c` read on 2026-12-01).
    - For every submission that contains a Lighthouse instruction, the relay reads the Lighthouse program account and
      its programdata in the same `getMultipleAccounts` call it already makes. The program must be owned by the
      upgradeable loader and point at that programdata, and the programdata's deploy slot must equal the setting;
      otherwise 400 `not_allowed`, reason `lighthouse_changed`, plus one `lighthouse_upgraded` alert log per change.
      Submissions without Lighthouse instructions are unaffected.
    - At start, a mismatch only logs a warning (the relay still serves plain transactions).
    - After reviewing a new Lighthouse build, the operator updates the setting and restarts the relay.
