# pow.markets — Specification v0.13 (approved 2026-12-07; v0.12 approved 2026-12-03; v0.11 text sync 2026-12-03; rules approved 2026-12-01 and 2026-12-02)

> Maintained by the `architect` role; every change is approved before it is built. Every change to the program,
> oracle or tests must trace back to a section of this file. Change this file first.

Binary prediction markets on fresh snowfall at ski resorts, traded against a
constant-product AMM, collateralised in USDC on Solana. Devnet only until the
mainnet gate (§10) is passed. Closed group of friends; proof of concept.

---

## 1. Market definition

Each market is one yes/no question built from a strict template:

> **Will {resort} get ≥ {threshold_cm} cm of fresh snow between {window_start} and {window_end} ({tz})?**

| Field | Meaning |
|---|---|
| `resort` | Display name, e.g. "Cervinia". |
| `threshold_mm` | Threshold in millimetres of new snow (store mm, display cm). |
| `window_start`, `window_end` | Unix timestamps (UTC). The UI shows the local time zone. `window_end` is also the market's **close time**: trading stops then (§4). The time zone is **not** an on-chain field: it lives only in the rules text (and so in `rules_hash`, §6.2). |
| `source_id` | The market's **one named resolution source** (v0.5, replaces `primary_source` / `fallback_sources`): an ID in `oracle/sources.yaml` (§6). It is either the resort's official snow report or one specific official weather station at the resort. (v0.8) It is always **the resort's own** published new-snow figure: its official snow report, or the station its own website names. (v0.9, replaces "No fallbacks") **At most one named backup** (docs/oracle.md D22, §4.7), written into the rules text (§6.2 v3); the report still carries this `source_id`. (updated 2026-12-03, see docs/oracle.md §20.12) For markets created from 2026-12-02 on, a resort's own published snow report never settles; it is display only. The source is one named station: a station on an open, independent public network, or a resort-run automatic sensor feed (raw timestamped readings), which is marked "resort-controlled". An independent station is preferred when one passes. Markets created before keep their rules. Station placement is in §6 and §6.4. |
| `rules_hash` | SHA-256 of the market's full rules text (canonical template in §6.2). The rules text names the source and states the metric, the window and time zone, rounding, finality and VOID rules. |
| `metric` | v1: `HN_SUM` (on-chain enum `Metric::HnSum`), the **sum of daily new-snow (HN) values** published by the source for the days of the window. Never snow-depth delta. (updated 2026-12-03, see docs/oracle.md §20, §20.9) There are now two metrics. `HN_SUM` (rules v2/v3) is the sum above; "never snow-depth delta" applies to it only. `DEPTH_GAIN` (rules v4) is the sum of the daily rises in snow depth at one named station (§6.1). v4 markets carry the same on-chain label `Metric::HnSum`: the program never reads `metric`, and the rules text, bound by `rules_hash`, fixes the true metric (D49). A truthful `Metric::DepthGain` label waits for a later program upgrade (§9). |
| `low_confidence` | Set by the admin at creation when the four weather models disagree (§6). Display only; the program never reads it. |

All of these are fixed at `create_market` and **never change afterwards** (§8 invariant 11).

A market resolves **YES** as soon as the source's published values for the window reach `threshold_mm`
(early YES, §5.2); else **NO** once the source has published values for the whole window; else **VOID**
if the source has not published the whole window within 72 h after `window_end` (§5.4). Only the
**first complete publication** counts; later corrections by the source are ignored (§6.1).
(updated 2026-12-03, see docs/oracle.md §20.3) For `DEPTH_GAIN` markets the "values" are the daily depth
rises, and the first readings we saved count for each day boundary.

Market ideas come from forecasts and SnowBot reports (§6); every market is
**approved by a human** before creation. The opening probability is the share of ECMWF
ensemble members at or above the threshold. Markets open only when it is between 30% and
70%; it is stored as `Market.opening_p_bps` and becomes the opening price (§3.3). Which markets are
opened (one per storm per area, regions, threshold choice) is set by the market selection policy (§6.5, v0.6).
(updated 2026-12-03, see docs/pricing.md §7, §11) Storm ideas now come from PowScout reports (§6.5).
The ECMWF-only rule above is replaced by the approved pricing rule:
- The line is `f × F`, rounded to whole cm. `F` is the equal-weight average of four models (ECMWF IFS 0.25,
  GFS, ICON, GEM, from Open-Meteo at the station's position and elevation). `f` is the calibrated
  region × temperature-band factor, blended with the station's own past storms when it has them.
- The opening probability is the share of (ensemble member × past-storm ratio) pairs that reach the line.
  It uses the `ecmwf_ifs025`, `gfs025`, `icon_seamless` and `gem_global` ensembles, each model weighted
  equally. It is clamped to 30–70% and stored as `Market.opening_p_bps`.
- The opening-odds tool (docs/pricing.md §11) computes both and says OPEN or DO NOT OPEN.
- (updated 2026-12-03, docs/pricing.md A20; odds set by the pricing tool) **Which line and
  price a market opens at:** by default the model's **fair line**, the step line nearest the 50% chance, opened at
  **50%** (steps of 5 cm, or whole inches for inch stations). For an occasional "bigger dump" market, the tool's
  higher step line (`fair_up`) opened at the model's own price there, **only when that price is not clamped**
  (inside 30–70%). Any other line cannot open. Either way **one market per station** (§6.5 and §9 unchanged). `Market.opening_p_bps`
  stores the price the market opens at: 5000 for a fair-line market, the model's (unclamped) price otherwise.
Which markets are opened (limits per area, per storm and overall, spacing, duration) is set by §6.5.

## 2. Tokens and collateral

- Collateral: a USDC-like token (6 decimals), called "USDC" in this spec. The mint is a `Config`
  field. On localnet and devnet it is our own test mint "powUSD", never Circle's devnet USDC.
- Per market there are two outcome mints, **YES** and **NO** (6 decimals). Both are PDAs
  and their mint authority is the market PDA.
- **Complete set:** 1 USDC ⇄ 1 YES + 1 NO.
  - `mint_set(a)`: the user deposits `a` USDC into the market vault and receives `a` YES + `a` NO.
  - `mint_set` is allowed only in status `Created` or `Trading` and not while paused.
  - `merge_set(a)`: the user burns `a` YES + `a` NO and receives `a` USDC back. Allowed in every status
    except `Finalized`, also while paused. Exact rules in §7.1.
- After finalisation, `redeem(yes_amount, no_amount)` (exact rules §7.4) burns the given tokens and pays:
  - YES outcome: 1 YES → 1 USDC, NO → 0.
  - NO outcome: 1 NO → 1 USDC, YES → 0.
  - VOID: 1 YES → 0.5 USDC, 1 NO → 0.5 USDC. Integer rule: payout = `floor(yes_amount / 2) + floor(no_amount / 2)`,
    and the dust stays in the vault.
  - Losing tokens may be redeemed for 0 (they are burned). Redeeming is free (no fee).
- LP token: one mint per market (PDA), representing a share of the pool's reserves.
- (v0.10) **Token labels:** powUSD and every market's YES, NO and LP mints carry Metaplex Token Metadata
  (name, symbol, image link) so wallets show what the token is instead of "unknown token" (§7.6). Labels
  are cosmetic: no instruction reads them, and they never affect prices, payouts or settlement.

## 3. AMM (constant product on outcome tokens)

The pool holds reserves `y` (YES) and `n` (NO). These reserves are **tracked as stored
numbers in the Market account**, never read from token-account balances, so donations
cannot move the price.

- Price of YES: `p_yes = n / (y + n)`. Price of NO: `p_no = y / (y + n)`.
- Invariant: `k = y · n` (u128). `k` must never decrease, except through `remove_liquidity`.
- Fee (v0.5): `Market.fee_bps`, copied from `Config.fee_bps` at `create_market` and never changed afterwards
  (default 200 = 2%). It is taken in USDC on **`buy` and `sell` only**. `mint_set`, `merge_set`,
  `seed_liquidity`, `add_liquidity`, `remove_liquidity` and `redeem` are free.
- Fee split (v0.5, replaces "the whole fee stays in the pool"): of each trade's fee, the **protocol part**
  `Market.protocol_fee_share_bps / 10_000` (default 2_500 = 25%, so 0.5% of the trade) goes to the protocol
  treasury (§7, fee vault), and the **LP part** (default 75%, 1.5% of the trade) is minted into complete
  sets and added to **both** reserves, which increases `k`. LPs collect their part when they withdraw.
  `protocol_fee_share_bps` is copied from `Config` at `create_market` and never changed afterwards.
  §3.1 and §3.2 describe the case protocol part = 0; §3.4 is the split the program uses.
- Fee bounds: `MIN_FEE_BPS = 50` (0.5%) `≤ fee_bps ≤ MAX_FEE_BPS = 1_000` (10%). Checked whenever
  `Config.fee_bps` is set (at initialisation or on a future update); below fails with `FeeTooLow`, above
  with `FeeTooHigh`. The pure math (§3.0) still accepts `fee_bps = 0`.
- Protocol share cap: `protocol_fee_share_bps ≤ MAX_PROTOCOL_FEE_SHARE_BPS = 5_000` (LPs always get at
  least half of the fee), else `ProtocolShareTooHigh`. `0` is valid.

### 3.0 Pure math rules (`programs/pow_markets/src/math.rs`)

All of §3 is implemented as pure functions with no Solana dependencies. For **all** of them:
- Every product and division is done in u128. `floor` / `ceil` are integer division rounded
  down / up. All amounts are base units (6 decimals).
- The function returns `None` (never panics) when: any input amount is 0; any input reserve
  is 0; `fee_bps ≥ BPS` (`BPS = 10_000`); any result or new reserve does not fit in u64; or
  the specific "require" of the step fails. (The stricter config caps `MIN_FEE_BPS` / `MAX_FEE_BPS` are in §3.)
  Exception: `split_fee` (§3.4) accepts `fee = 0`.
- `fee_bps = 0` is valid (fee = 0).
- Slippage guards (`min_out`, `max_in`, `min_shares`, `max_yes_in`, `max_no_in`, `min_yes_out`,
  `min_no_out`) are **not**
  inputs of the pure functions. The instruction checks them against the quote and fails with
  `SlippageExceeded`.

### 3.1 Buy (USDC → outcome)

`quote_buy(amount_in = a, reserve_bought = y, reserve_other = n, fee_bps) -> Option<BuyQuote>`.
Buying YES with `a` USDC, slippage guard `min_out`. The fee is added to the reserves **before** the swap:
1. `fee = ceil(a · fee_bps / 10_000)`, `a' = a − fee`.
2. Mint `a` sets into the vault. The pool adds `fee` to both reserves:
   `y' = y + fee`, `n' = n + fee`, and `k = y' · n'` (the post-fee product is the one kept).
3. Add `a'` to both reserves: `y1 = y' + a'`, `n1 = n' + a'` (so `y1 = y + a`, `n1 = n + a`).
4. Keep `k`: `y2 = ceil(k / n1)` (round **up**, in favour of the pool).
5. `out = y1 − y2`. Require `out > 0` (else `None`); the instruction also requires `out ≥ min_out`.
   The user receives `out` YES.
6. Returns `BuyQuote { fee, out, new_reserve_bought: y2, new_reserve_other: n1 }`.

Buying NO is the mirror image (swap the roles of `y` and `n`).

### 3.2 Sell (outcome → USDC)

`quote_sell(amount_out = r, reserve_sold = y, reserve_other = n, fee_bps) -> Option<SellQuote>`.
Selling YES to receive exactly `r` USDC net (`r > 0`), guard `max_in`. The fee is added to the
reserves **after** the swap, and the `k` kept by the swap is the **pre-trade** `k = y · n`:
1. `r_gross = ceil(r · 10_000 / (10_000 − fee_bps))`, `fee = r_gross − r`.
2. The pool gives up `r_gross` YES and `r_gross` NO to burn `r_gross` sets:
   `n1 = n − r_gross` (require `r_gross < n`, i.e. `n1 > 0`), `y2 = ceil(k / n1)`.
3. `tokens_in = y2 + r_gross − y`. Require `tokens_in > 0` (always true when `r > 0`; checked anyway).
   The instruction also requires `tokens_in ≤ max_in`.
4. The user transfers `tokens_in` YES to the pool. The pool burns `r_gross` sets and gets
   `r_gross` USDC out of the vault. The user receives `r`, and `fee` USDC is re-minted into sets and
   added to both reserves (as in §3.1 step 2). Net effect, which the instruction may do directly:
   `r` sets burned, `r` USDC paid out of the vault.
5. Final reserves: `(y2 + fee, n1 + fee)`. Returns
   `SellQuote { fee, gross: r_gross, tokens_in, new_reserve_sold: y2 + fee, new_reserve_other: n1 + fee }`.

Selling NO is the mirror image.
UX helper (off-chain): "sell all my X YES" is solved by binary search over `r`.

### 3.3 Liquidity

`MIN_LIQUIDITY = 1_000`.

- **Seed (first deposit), with opening probability `p` in bps:**
  `seed_reserves(amount = L, p_bps = p) -> Option<(yes_reserve, no_reserve, yes_returned, no_returned)>`.
  Instruction `seed_liquidity(amount)` is **admin-only** and allowed only in status `Created`.
  `p` is always `Market.opening_p_bps`, stored at `create_market` (which requires
  `3_000 ≤ opening_p_bps ≤ 7_000`, else `InvalidOpeningPrice`); it is never an instruction argument.
  The pure function accepts the wider range below.
  1. Require `L > MIN_LIQUIDITY` and `100 ≤ p ≤ 9_900`, else `None`.
  2. The LP deposits `L` USDC, which mints `L` sets.
  3. If `p ≥ 5000`: `n = L`, `y = floor(L · (10_000 − p) / p)`; return `(y, L, L − y, 0)`.
     If `p < 5000`: `y = L`, `n = floor(L · p / (10_000 − p))`; return `(L, n, 0, L − n)`.
     Require the smaller reserve `> 0` (always true given step 1; checked anyway).
  4. Accuracy: the floor on the smaller reserve makes the opening price err slightly away from 50%
     (`p_yes ≥ p` when `p ≥ 5000`, `p_yes ≤ p` when `p < 5000`). For `L ≥ 10_000` (0.01 USDC) the error is
     within 1 bp. For smaller `L` no bound is promised: it is the nearest value achievable with floor rounding.
  5. `total_shares = L`. **`MIN_LIQUIDITY` shares are locked forever** (minted to the program PDA token
     account `lp_locked`, §7, §7.3) and the LP receives `L − MIN_LIQUIDITY` (> 0). This stops
     share-inflation and first-depositor attacks.
- **Add (later deposits):** instruction `add_liquidity(amount, min_shares, max_yes_in, max_no_in)`.
  `L` USDC mints `L` sets. The instruction requires `shares ≥ min_shares`, `add_yes ≤ max_yes_in` and
  `add_no ≤ max_no_in` (else `SlippageExceeded`). The **three guards together** protect the depositor
  from being sandwiched in both directions: `min_shares` catches a trade that moves the price away from
  50% (it inflates `max(y, n)` and cuts the shares); `max_yes_in` / `max_no_in` catch a trade that moves
  the price toward or through 50% (shares go up, but the depositor puts more of the smaller side into
  the pool, which the attacker then trades back out at a profit). `min_shares` alone does **not**
  protect against the second case. (`max_*_in` is used instead of an equivalent `min_*_returned`
  because `add_yes + yes_returned = L`; it names directly what the depositor gives up.)
  ```rust
  pub struct AddLiquidityQuote { pub shares: u64, pub add_yes: u64, pub add_no: u64, pub yes_returned: u64, pub no_returned: u64 }
  pub fn quote_add_liquidity(amount: u64, y: u64, n: u64, total_shares: u64) -> Option<AddLiquidityQuote>;
  ```
  1. Let `max = max(y, n)`, `min = min(y, n)` (if `y == n`, both sides are treated as the larger side).
  2. The larger side gets all `L` (nothing returned on that side). The smaller side gets
     `c = ceil(L · min / max)` (round **up**: more to the pool) and `L − c` of it is returned to the LP.
  3. `shares = floor(L · total_shares / max)`. Require `shares > 0`, `total_shares > 0`, and that
     `y + add_yes`, `n + add_no` and `total_shares + shares` all fit in u64 (else `None`).
  4. Always `add_yes + yes_returned = L` and `add_no + no_returned = L`.
  5. Why this is safe: the extra (at most 1 base unit) on the smaller side is a donation to the pool and
     moves the price toward 50% by at most that unit; the depositor's shares are computed from the larger
     side only, with floor. So reserves per share (`y / total_shares`, `n / total_shares`) never decrease,
     and an add followed by a remove of the new shares never returns more than `add_yes` / `add_no`.
- **Remove:** instruction `remove_liquidity(shares, min_yes_out, min_no_out)`. The instruction requires
  `yes_out ≥ min_yes_out` and `no_out ≥ min_no_out` (else `SlippageExceeded`).
  ```rust
  pub struct RemoveLiquidityQuote { pub yes_out: u64, pub no_out: u64 }
  pub fn quote_remove_liquidity(shares: u64, y: u64, n: u64, total_shares: u64) -> Option<RemoveLiquidityQuote>;
  ```
  1. Require `0 < s ≤ total_shares − MIN_LIQUIDITY` (the locked shares can never be burned, so the pool
     never empties and both reserves stay `> 0`). If `total_shares ≤ MIN_LIQUIDITY` no `s` is valid,
     so the result is always `None`.
  2. `yes_out = floor(s · y / total_shares)`, `no_out = floor(s · n / total_shares)`.
     Return `None` only if both are 0 (do not burn shares for nothing). If just one of them is 0
     (e.g. `(2, 0)`), the result is `Some`.
  3. New state: `(y − yes_out, n − no_out)`, `total_shares − s`. `k` decreases (allowed only here).
  The LP can merge matching pairs back to USDC with `merge_set` in the same transaction.
- Operational rule: real markets are seeded with at least a few USDC (e.g. ≥ 5 USDC). Very thin pools
  can only lose through rounding, and not profitably for an attacker, but they are avoided.
- LPs are told in the UI that they lose money when a market becomes near-certain (impermanent loss),
  and that while it is snowing, traders watching live source data can buy at a price that is
  already out of date (trading inside the window is intentional, §4).

### 3.4 Fee split (v0.5)

The program trades with the split functions below. `quote_buy` / `quote_sell` and their structs stay
**exactly as they are**; they are the `protocol_share_bps = 0` case. All §3.0 rules apply.

```rust
pub fn split_fee(fee: u64, protocol_share_bps: u64) -> Option<(u64, u64)>; // (lp_fee, protocol_fee)

pub struct BuySplitQuote  { pub fee: u64, pub lp_fee: u64, pub protocol_fee: u64, pub out: u64,
                            pub new_reserve_bought: u64, pub new_reserve_other: u64 }
pub fn quote_buy_split(amount_in: u64, reserve_bought: u64, reserve_other: u64,
                       fee_bps: u64, protocol_share_bps: u64) -> Option<BuySplitQuote>;

pub struct SellSplitQuote { pub fee: u64, pub lp_fee: u64, pub protocol_fee: u64, pub gross: u64,
                            pub tokens_in: u64, pub new_reserve_sold: u64, pub new_reserve_other: u64 }
pub fn quote_sell_split(amount_out: u64, reserve_sold: u64, reserve_other: u64,
                        fee_bps: u64, protocol_share_bps: u64) -> Option<SellSplitQuote>;
```

**`split_fee(fee, s)`:** `None` if `s > BPS`. Otherwise `protocol_fee = floor(fee · s / BPS)` (round
**down**: in favour of the pool) and `lp_fee = fee − protocol_fee`. `fee = 0` gives `Some((0, 0))`.
Always `lp_fee + protocol_fee = fee`.

**`quote_buy_split(a, y, n, fee_bps, s)`** (buying YES; NO is the mirror image):
1. Same `None` rules as `quote_buy` (zero inputs, `fee_bps ≥ BPS`, `y + a` or `n + a` not fitting in u64),
   plus `s > BPS` → `None`.
2. `fee = ceil(a · fee_bps / BPS)`; `(lp_fee, protocol_fee) = split_fee(fee, s)`; `a' = a − fee`.
3. `protocol_fee` USDC goes from the user straight to the treasury. The other `a − protocol_fee` USDC goes
   into the vault and mints `a − protocol_fee` sets into the pool.
4. The pool adds `lp_fee` to both reserves: `y' = y + lp_fee`, `n' = n + lp_fee`, `k = y' · n'`.
5. Add `a'` to both: `y1 = y' + a' = y + a − protocol_fee`, `n1 = n + a − protocol_fee`.
6. `y2 = ceil(k / n1)`; `out = y1 − y2`; require `out > 0` (else `None`).
7. Returns `BuySplitQuote { fee, lp_fee, protocol_fee, out, new_reserve_bought: y2, new_reserve_other: n1 }`.

**`quote_sell_split(r, y, n, fee_bps, s)`** (selling YES; NO is the mirror image):
1. `q = quote_sell(r, y, n, fee_bps)`; `None` → `None`. `s > BPS` → `None`.
2. `(lp_fee, protocol_fee) = split_fee(q.fee, s)`.
3. `fee = q.fee`, `gross = q.gross`, `tokens_in = q.tokens_in` (the seller pays exactly what §3.2 says,
   whatever the split).
4. The pool burns `r_gross` sets from the swap and takes `r_gross` USDC out of the vault; the user gets
   `r`, the treasury gets `protocol_fee`, and `lp_fee` is re-minted into the reserves. Net, which the
   instruction does directly: **`r + protocol_fee` sets burned** and **`r + protocol_fee` USDC out of the
   vault** (`r` to the user, `protocol_fee` to the treasury).
5. Final reserves `(y2 + lp_fee, n1 + lp_fee)`, i.e. `new_reserve_sold = q.new_reserve_sold − protocol_fee`,
   `new_reserve_other = q.new_reserve_other − protocol_fee`.

**Properties (unit- and property-tested):**
- With `s = 0`: `quote_buy_split` is `Some` exactly when `quote_buy` is, with `protocol_fee = 0`,
  `lp_fee = fee` and `fee`, `out`, both reserves equal; likewise `quote_sell_split` vs `quote_sell`.
- `k` never decreases: buy `y2 · n1 ≥ (y + lp_fee)(n + lp_fee) ≥ y · n`; sell
  `(y2 + lp_fee)(n1 + lp_fee) ≥ y2 · n1 ≥ y · n`. `lp_fee ≥ 0` is all that is needed, so this holds for
  every `s ≤ BPS`.
- Pool balances match the reserves: buy `pool_yes = y + (a − protocol_fee) − out = y2`,
  `pool_no = n + a − protocol_fee = n1`; sell `pool_yes = y + tokens_in − (r + protocol_fee) = y2 + lp_fee`,
  `pool_no = n − (r + protocol_fee) = n1 + lp_fee` (because `r_gross = r + protocol_fee + lp_fee`).
- Vault = sets: buy adds `a − protocol_fee` to both; sell removes `r + protocol_fee` from both.
- `protocol_fee ≤ fee`, and `fee ≥ 1` for every trade when `fee_bps ≥ MIN_FEE_BPS` (fee is rounded up).

## 4. Lifecycle and state machine

```
Created ──seed_liquidity──► Trading ──propose_resolution──► Proposed ──finalize (now ≥ dispute_deadline)──► Finalized ──► redeem
   │                           │      (early YES or after             │
   │                           │       window_end, §5.2)              └──dispute (now < dispute_deadline)──► Disputed
   │                           │                                                                              │
   │                           │                                                          admin_resolve ──────┤──► Finalized
   │                           │                                        (now ≤ disputed_at + RULING_TIMEOUT)  │
   │                           │                    void_stale_dispute (anyone, now > disputed_at + 7 days) ──┴──► Finalized (proposed outcome, v0.13)
   └───────────────────────────┴──void_market (anyone, now ≥ window_end + 72 h, no proposal)──► Finalized (VOID)
```

`Finalized` is terminal. There are no other transitions. The close time of every market is `window_end`.

**Gates (v0.6).** "Paused" = `Config.paused`. A status not listed fails with `InvalidState`.

| Instruction | Allowed statuses | Clock rule | Blocked by pause |
|---|---|---|---|
| `init_config`, `set_paused` | — | — | `set_paused` works while paused |
| `create_market` | (creates `Created`) | `window_end > now` | yes |
| `mint_set` | Created, Trading | none | yes |
| `merge_set` | all except Finalized | none | no |
| `seed_liquidity` | Created | `now < window_end` | yes |
| `add_liquidity`, `buy`, `sell` | Trading | `now < window_end` | yes |
| `remove_liquidity` | all except Created | none | no |
| `propose_resolution` | Trading | `now < window_end + NO_DATA_TIMEOUT`, plus per outcome (§5.2) | no |
| `dispute` | Proposed | `now < dispute_deadline` | no |
| `finalize` | Proposed | `now ≥ dispute_deadline` | no |
| `admin_resolve` | Disputed | `now ≤ disputed_at + RULING_TIMEOUT` (v0.6); NO only if `now ≥ window_end` | no |
| `void_stale_dispute` (v0.6; effect changed v0.13) | Disputed | `now > disputed_at + RULING_TIMEOUT` | no |
| `void_market` | Created, Trading | `now ≥ window_end + NO_DATA_TIMEOUT` | no |
| `redeem` | Finalized | none | no |
| `withdraw_treasury` | — | none | no |
| `set_market_token_metadata` (v0.10, §7.6) | all (any status, including Finalized) | none | no |
| `set_dispute_window` (v0.12, §7.7) | — (reads no market) | none | no (works while paused) |
| `set_dispute_bond` (v0.13, §7.8) | — (reads no market) | none | no (works while paused) |

- Trading inside the window (while it snows) is intentional. Trading stops at `window_end`, or earlier as
  soon as a proposal exists (an early-YES proposal moves the market to `Proposed`).
- Pause stops new money coming in (`create_market`, `mint_set`, `seed_liquidity`, `add_liquidity`, `buy`,
  `sell`). It **never** blocks exits, resolution, payouts or treasury withdrawals: a pause must never trap
  funds, and must never let a wrong proposal pass because nobody could dispute it.
- A market still `Created` (never seeded) cannot be proposed. Only complete sets work in it, and it is
  voided by `void_market` after `window_end + 72 h`.
- At `window_end + NO_DATA_TIMEOUT` the two paths meet with no overlap: `propose_resolution` works only
  at `now <` that moment, and `void_market` only at `now ≥` it.
- (v0.6) A `Disputed` market likewise has exactly one way out at every moment: `admin_resolve` while
  `now ≤ disputed_at + RULING_TIMEOUT` (the deadline itself included), `void_stale_dispute` only at
  `now >` it.

## 5. Resolution (optimistic, UMA style)

A result is **proposed** by an m-of-n signed oracle report, then waits through a **challenge window**.
If nobody disputes, anyone finalises it. If someone disputes (with a bond), the **admin arbitrates**.

### 5.1 Oracle signers and the report

`Config.oracle_signers`: up to 5 ed25519 public keys and a threshold `m` (v1: 2-of-3). Signers are
independent fetcher processes (§6) that each sign the **same report bytes**. A report is a fixed-size
175-byte message (all integers little-endian):

| Offset | Size | Field | Rule checked by the program |
|---|---|---|---|
| 0 | 16 | `domain_tag` = ASCII `POW_MARKETS_RPT1` | equal (else `ReportMismatch`) |
| 16 | 32 | `program_id` | equals this program's ID (else `ReportMismatch`) |
| 48 | 32 | `market` (Market account address) | equals the `market` account (else `ReportMismatch`) |
| 80 | 8 | `market_id` u64 | equals `Market.market_id` (else `ReportMismatch`) |
| 88 | 2 | `source_id` u16 | equals `Market.source_id` (else `WrongSource`) |
| 90 | 32 | `rules_hash` | equals `Market.rules_hash` (else `WrongSource`) |
| 122 | 1 | `outcome` u8: `0` = YES, `1` = NO, `2` = VOID | `0` or `1`; `2` → `OutcomeNotAllowed`; `> 2` → `InvalidReport` |
| 123 | 4 | `value_mm` u32 | per outcome, §5.2 |
| 127 | 8 | `observed_until` i64 | `≤ now` (else `InvalidReport`); per outcome, §5.2 |
| 135 | 32 | `raw_data_hash` (§6.3) | stored, not interpreted |
| 167 | 8 | `nonce` u64 | `> Market.last_report_nonce` (else `StaleReport`) |

Oracle reports never carry VOID: VOID comes only from `void_market` (no data), from the admin's
ruling on a dispute (§5.3). (v0.6 to v0.12 also from `void_stale_dispute` when the admin had not ruled
within `RULING_TIMEOUT`; from v0.13 that instruction finalises to the proposed outcome instead, §5.3,
§7.5.) Because only one report is ever accepted per market (status leaves `Trading`),
a replay is also blocked by the status; the nonce rule is kept as a second, explicit guard.

**Signature check** (via the instructions sysvar; the program itself never verifies a signature, the
runtime's ed25519 precompile does, and a bad signature fails the whole transaction):
- The transaction carries one or more ed25519 precompile instructions (program ID
  `Ed25519SigVerify111111111111111111111111111`) **before** the program instruction. Several signatures may
  be in one precompile instruction (preferred: the 175-byte message is stored once) or spread over several.
- Every ed25519 instruction at an index lower than the current one is examined, and every signature entry
  in it must have all three `*_instruction_index` fields `== u16::MAX` (data inside that same instruction),
  `message_data_size == 175`, and the message bytes at `message_data_offset` **equal to the report bytes**
  passed to the program. Any other ed25519 instruction before ours (malformed header, zero signatures,
  other index values, other message) fails with `InvalidSignatureInstruction`. Do not put unrelated
  ed25519 instructions before ours.
- Each signer public key (at `public_key_offset`) must be in `Config.oracle_signers[0..oracle_signer_count]`
  (else `UnknownSigner`). Duplicates count once.
- The number of distinct signers must be `≥ Config.threshold` (else `NotEnoughSigners`; no ed25519
  instruction at all counts as 0 signers).

**Nothing else before the proposal** (audit L-2): every instruction at a lower index in the same
transaction must be either an ed25519 precompile instruction or a Compute Budget instruction (program ID
`ComputeBudget111111111111111111111111111111`), else `UnexpectedInstruction`. This stops one transaction
from first buying at the stale price and then proposing. "Index" means the top-level instruction index
from the instructions sysvar (`load_current_index`).

**No CPI:** `propose_resolution` must be called as a top-level instruction, not through another program
(`get_stack_height() == TRANSACTION_LEVEL_STACK_HEIGHT`, i.e. 1), else `UnexpectedInstruction`. Without
this, one wrapper instruction could CPI `buy` and then `propose_resolution`, and the instruction-order
rule could not see the `buy` because it happens inside the current top-level instruction. With both
rules, no trade can happen in the same transaction before the proposal.

### 5.2 Propose
`propose_resolution(report)` (anyone may submit it), status `Trading`, and only while
`now < window_end + NO_DATA_TIMEOUT` for every outcome (else `ReportTooLate`). After that moment only
`void_market` works, which makes the rules text's "VOID after 72 h" promise binding (audit L-1).
- **YES**: `value_mm ≥ threshold_mm` and `observed_until > window_start` (the data covers part of the
  window). Allowed at any time before the 72 h limit, also before `window_end` (**early YES**): the
  published values so far already reach the threshold, and more days can only add snow. An early-YES
  proposal halts trading immediately.
- **NO**: `value_mm < threshold_mm` and `observed_until ≥ window_end` (the source has published the whole
  window; this implies `now ≥ window_end`).
- Sets `status = Proposed`, stores the report fields, `last_report_nonce = nonce`, `proposed_at = now`,
  `dispute_deadline = now + Market.dispute_window` (checked). Exact rules in §7.4. The window is the
  market's own copy, fixed at `create_market` (§7.1); `set_dispute_window` (v0.12, §7.7) changes only the
  value that **later** markets copy. Devnet values: 12 h (43_200 s) for markets created before the v0.12
  change is applied on devnet, 2 h (7_200 s) for markets created after it.

### 5.3 Dispute, arbitration and finalisation
- `dispute()`: any wallet, while `now < dispute_deadline`, posts `Market.dispute_bond` USDC (devnet value
  50 USDC = 50_000_000 base units for markets created after the v0.13 `set_dispute_bond` call; 5 USDC =
  5_000_000 for markets created before it) into a per-market bond escrow (`["bond", market]`, owned by the
  market PDA, never by the treasury). Sets `status = Disputed`. One dispute per market. Each market keeps
  the `dispute_bond` it copied from `Config` at creation (v0.13: the admin can change `Config.dispute_bond`
  for future markets with `set_dispute_bond`, §7.8); `dispute`, `admin_resolve` and `void_stale_dispute`
  always use `Market.dispute_bond`.
- `admin_resolve(outcome)`: admin only, only when `Disputed`. The admin is the arbiter (the role of UMA's
  token-holder vote) and may rule **YES, NO or VOID**; NO only once `now ≥ window_end`. If the ruling
  differs from the proposal, the bond goes back to the disputer; if it equals the proposal, the bond goes
  to the treasury. A disputed early YES that the admin thinks is wrong can be ruled VOID at once, or ruled
  NO once `now ≥ window_end`, **provided** that moment is still within the ruling deadline; trading stays
  stopped meanwhile. (v0.6) If `window_end > disputed_at + RULING_TIMEOUT` (an early YES disputed more than
  7 days before the window ends), **NO is unreachable**: the admin can rule only YES or VOID, and if the
  admin does nothing the proposed YES stands through `void_stale_dispute` (v0.13; VOID in v0.6 to v0.12).
  See §5.5 and open decision D1.
- **Ruling timeout (v0.6, effect changed in v0.13):** the admin must rule by `disputed_at + RULING_TIMEOUT`
  (7 days), the deadline itself included. Once `now > disputed_at + RULING_TIMEOUT`, `admin_resolve` fails
  with `RulingTimeoutPassed`, and anyone can call `void_stale_dispute()` (name kept for history): (v0.13)
  the market becomes `Finalized` with the **proposed** outcome (`Market.report_outcome`), exactly as if the
  admin had upheld it, and the bond goes to the treasury (forfeited). An unruled dispute therefore never
  changes the result and always costs the disputer the bond. (In v0.6 to v0.12 the market became VOID and
  the bond went back to the disputer in full.) Exact rules in §7.5.
- `finalize()`: anyone, when `Proposed` (not disputed) and `now ≥ dispute_deadline`. Outcome = proposal.
- Clock boundaries: dispute `now < dispute_deadline`; finalize `now ≥ dispute_deadline`. At exactly
  `dispute_deadline` only `finalize` works.

### 5.4 VOID
- **No data:** if no proposal was accepted by `window_end + NO_DATA_TIMEOUT` (72 h), anyone can call
  `void_market()` (status `Created` or `Trading`). From that moment on, `propose_resolution` fails with
  `ReportTooLate`, so a late report can never win the race against the void. This is the only standalone
  void path for an undisputed market; the admin cannot void a market on its own.
- **Dispute ruling:** `admin_resolve(Void)`.
- **No ruling:** no longer a VOID path from v0.13: `void_stale_dispute()` (anyone, once `now > disputed_at +
  RULING_TIMEOUT`) finalises to the proposed outcome (§5.3). (v0.6 to v0.12 it made the market VOID.)
- VOID payouts are in §2.

### 5.5 Trust model and open risks
- **Compromised admin key** (= upgrade authority): can upgrade the program and so take everything. Without
  an upgrade:
  - **Re-rule any market at no cost:** during any market's challenge window it can dispute the proposal
    from a side wallet, then rule a different outcome. A different outcome returns the bond to the side
    wallet, so it costs nothing. Every market's result therefore depends on the admin being honest.
  - **Withdraw the whole treasury** (all protocol fees and forfeited bonds) to any account.
  - Rule any genuinely disputed market any way, and send an upheld bond to the treasury.
  - Pause new money, and create badly specified markets (stopped off-chain by data-verifier and the project lead
    approval).
  - (v0.12) Set the challenge window (`Config.dispute_window`) for **future** markets to anything from 1 s to
    7 days with `set_dispute_window` (§7.7), e.g. 1 s. It cannot shorten or lengthen the window of an
    existing market. Every change emits a `DisputeWindowSet` event, and each new market's rules text
    states its window in seconds (§6.2), so a change is visible. On its own (admin key only) this adds
    little to the "re-rule any market" power above, because the admin key alone cannot propose a result.
    Combined with the oracle keys it does add something; see "Combined compromise" below.
  - (v0.13) Set the dispute bond (`Config.dispute_bond`) for **future** markets to any amount `> 0` with
    `set_dispute_bond` (§7.8). A very large bond makes disputes on later markets unaffordable, which has
    the same effect as a very short window in the "Combined compromise" case below. It cannot change the
    bond of an existing market or of a bond already posted. Every change emits a `DisputeBondSet` event,
    and each new market's rules text states its bond (§6.2), so a change is visible.
  - It cannot move vault or bond-escrow USDC directly, change a market's parameters (including its
    challenge window), or settle a market whose challenge window passed undisputed.
- **Program ID:** the program still uses Anchor's placeholder ID. The fresh devnet deployment needs its
  own program ID (and keypair), which the operator creates and deploys with approval (§10).
- **m compromised oracle signers**: can propose a wrong YES (any time) or a wrong NO (after `window_end`).
  The only defence is a dispute within the challenge window (the market's `dispute_window`, copied from
  `Config.dispute_window` at creation; devnet 2 h for markets created from v0.12 on, 12 h before). Fewer
  than `m` can do nothing. If too few
  signers are available, nothing is proposed and the market is voided after 72 h. (v0.8) On devnet the
  three signers run on one server (docs/oracle.md §6.5, approved 2026-11-30), so one compromise of that server
  gives all three keys, and the three run the same parser code; "2 of 3" there protects against a crashed
  or faulty process, not against an attacker or a shared bug.
- **Combined compromise (v0.12): admin key + `m` oracle keys.** On devnet this is a realistic case: the
  operator holds 2 of the 3 oracle keys and all signer keys sit on one server (§6.7, docs/oracle.md §6.5,
  §18). Whoever holds the admin key and `m` oracle keys can first set the window for future markets to 1 s
  with `set_dispute_window`, then propose a wrong result on any market created after that. The result
  finalises practically unchallenged: with a 1 s window a dispute is not strictly impossible, but it would
  have to land in the same second as the proposal (`dispute` needs `now < dispute_deadline =
  proposed_at + 1`), which nobody can do in practice. The admin's "re-rule disputed markets" power never
  comes into play, because there is no dispute to rule on. Markets created before the change keep their
  own window (§7.7) and are not exposed this way.
  - Mitigations already in the spec: every change emits `DisputeWindowSet`; every new market's rules
    text states its window in seconds (§6.2); the data-verifier and the owner's approval come before
    every market (§6.4).
  - Mitigations being built now (off-chain, create-market tool, docs/oracle.md §18.4; not program
    rules): (a) create-market refuses when `Config.dispute_window` differs from the expected value
    recorded in `config/devnet.json` (key `disputeWindow`), unless the owner passes an explicit flag.
    That key is updated only by the set-dispute-window tool, and only after a successful change.
    (b) After `create_market` lands, create-market reads the new market back before seeding and refuses
    to seed (printing "do not announce") if the market's `dispute_window` or `dispute_bond` differs from
    the values the rules text used.
  - **Open item (owner decision, not done):** an on-chain minimum window for `set_dispute_window` (e.g.
    1 h, a program change and a new spec version), and a watcher alert on every `DisputeWindowSet`
    event.
- **Closed in v0.6: the admin never rules on a dispute.** Before v0.6 the market stayed `Disputed` and its
  funds (vault and bond) stayed locked until the admin acted. From v0.6, 7 days after the dispute, anyone
  can settle it with `void_stale_dispute` (§5.3, §7.5). In v0.6 to v0.12 that made the market VOID (0.5 USDC
  per token) and returned the bond; from v0.13 the proposed result stands and the bond goes to the
  treasury. A compromised admin key gains nothing new from it. What remains:
  - **Closed in v0.13: profitable stale disputes while the admin is absent.** In v0.6 to v0.12 a stale
    dispute ended VOID with the bond refunded, so a holder of losing tokens could dispute a **correct**
    proposal while the admin was away, wait 7 days, and redeem the losing tokens at 0.5 USDC each instead
    of 0, at the cost of only escrow rent and 7 days of locked bond. From v0.13 (D2 option (c)) a stale
    dispute finalises to the proposed outcome and forfeits the bond, so it can never flip the result and
    always costs the bond. The bond is also raised on devnet to 50 USDC (§5.3). What remains is the
    reverse case: while the admin is absent, a **wrong** proposal that was correctly disputed also stands
    after 7 days (the disputer loses the bond and the correct side loses). This depends on the admin
    being present, as every disputed result already does.
    - Mitigation (operational, no program change, kept): the admin is alerted on every `dispute`, and the
      alert escalates (second channel or backup person) if the market is still `Disputed` at day 5.
  - **Open risk: NO unreachable for long windows.** If `window_end > disputed_at + RULING_TIMEOUT`, a
    disputed early YES can only be ruled YES or VOID (§5.3); a correct NO is impossible, and admin inaction
    lets the proposed YES stand (v0.13; VOID in v0.6 to v0.12). See open decision D1.
- **Freeze authority on the USDC mint (v0.6 note).** A mint freeze authority could freeze `bond_escrow`
  (as well as the vault), which would block both `admin_resolve` and `void_stale_dispute` and break §8
  invariant 14 ("can always be finalised"). `init_config` already rejects a mint with a freeze authority
  (§7.1 check 2, `InvalidMint`), and powUSD must be created with **no freeze authority** (`scripts/`). The
  real mainnet mint must be checked before mainnet (§10).

**Design decisions from v0.6 (D1 open; D2 decided in v0.13: the approved rule is now "7 days after the
dispute, the proposed result stands and the bond goes to the treasury"):**
- **D1, NO unreachable for long windows.** Options: (a) ruling deadline =
  `max(disputed_at, window_end + NO_DATA_TIMEOUT) + RULING_TIMEOUT` (program change); (b) cap the window
  length in `create_market` (program change); (c) keep the program as is and have the data-verifier reject
  windows longer than 7 days (§6.4 item 10, recommended, pending approval). (The 5-day trading cap, decided 2026-12-02, makes this moot in practice; create-market still refuses windows over 7 days as a guard, docs/oracle.md §18.4 step 6, §20.12a.)
- **D2, stale-dispute profit motive.** Options: (a) refund only part of the bond on timeout (the rest to
  the treasury); (b) scale the bond with the pool size; (c) on timeout, finalise to the proposed outcome
  instead of VOID. **Decided 2026-12-07 (v0.13): option (c)**, with the bond also forfeited to the
  treasury on timeout (as for an upheld ruling) and the devnet bond raised to 50 USDC through the new
  `set_dispute_bond` (§7.8). Options (a) and (b) are not adopted.
- **Open risk:** traders watching the source live can buy before the early-YES proposal lands; LPs are
  warned (§3.3).
- **Open risk (after audit L-2):** a trade in the same transaction as the proposal is impossible (§5.1).
  What remains is a trade in an **earlier transaction or bundle**, sent by whoever sees the signed report
  first, before the proposal lands. Defence (off-chain, §6.1): (v0.8) the oracle's single submitter (the
  keeper) collects the signatures over a private local channel and submits the report itself; signers give
  signatures only to it, and nobody publishes, logs or shares a signed report before it has landed. A
  compromised submitter could still trade before submitting an early YES (only during the window, since
  trading stops at `window_end`).
- **Open risk: resort snow reports.** A resort may exaggerate its own snow report, since more snow on paper
  helps its business. The project lead accepts this by allowing the resort's official report as a source. Users
  see the source in the rules text and can avoid such markets. (v0.8) A resort may also silently edit a number
  after we saved it: the first saved value is kept, the edit is recorded and alerted, and a dispute is ruled
  by the admin with the saved copies as evidence (docs/oracle.md §8, §10).
  (updated 2026-12-03, see docs/oracle.md §20.12) Decision: a resort's own published snow
  report never settles a new market; it is display only. This risk now applies only to markets created before
  that date. A resort-run automatic sensor feed may still settle, but it is marked "resort-controlled", and an
  independent station is preferred whenever one passes.
- **Open risk (v0.12): a 2-hour challenge window is short.** On devnet one person holds 2 of the 3 oracle
  keys (§6.7, docs/oracle.md §18), and automatic depth-gain settlement can propose at any hour, so the
  challenge window is the main protection against a wrong result. With 2 h, a result proposed at night
  can be final before anyone reads the alert. Accepted for devnet (2026-12-03). Mitigations, all off-chain and not program rules: the
  operator posts every manual result at once (docs/oracle.md §18.8 step 11), mismatch and cross-check
  alerts should reach a person quickly, and the window can be set longer again for later markets with the
  same instruction (§7.7). The cross-check alert (docs/oracle.md §13.1) only counts PowScout totals received
  before `dispute_deadline`, so with 2 h it will usually arrive too late.
- Reports are bound to the program ID; a future mainnet deployment uses a new program ID (§10).

## 6. Data sources (off-chain, `oracle/`)

| Role | Sources |
|---|---|
| **Settlement**: published observations only | Exactly **one named source per market**, fixed at creation: either the resort's **official snow report** (as Kalshi's ski-resort snowfall contracts use) or **one specific official station at the resort** (as Polymarket names one exact station), e.g. Centro Funzionale / ARPA Valle d'Aosta, SLF IMIS, MeteoSwiss, GeoSphere Austria, Météo-France, meteo.gr / HNMS. (v0.9) **At most one named backup (D22)**, replacing "No fallbacks". (v0.8) The source is **the one the resort itself uses and lists on its own website**; a government station is used only when the resort names it, (v0.9) or when it is a national-service station meeting docs/oracle.md D21 (§3.1). The storm picks the resort (§6.5); the resort's listing picks the source. (updated 2026-12-03, see docs/oracle.md §20, §20.12) A source is now one named station measuring daily new snow (`HN_SUM`) or snow depth (`DEPTH_GAIN`, §6.1). Resort snow reports never settle new markets; resort-run sensor feeds may, marked "resort-controlled". Placement: the station is at most 25 km (great-circle) from the resort point. Its elevation is from resort base − 300 m to top + 300 m, for depth and D21 new-snow stations alike (updated 2026-12-03). Anything outside needs a scoped owner `placement_waiver` naming the check it waives (distance, elevation or both), with hard ceilings of 100 km and base − 1000 m to top + 1000 m. Any open, independent public network may settle once its reader has passed the usual gates (spec, tests, review, security audit). |
| **Market discovery and opening price** | Open-Meteo: ICON-EU, IFS, GFS, GEM, plus the ECMWF 51-member ensemble (opening price = ensemble share, §1; low confidence when the four models disagree). SnowBot GO/MAYBE reports, pasted by the user, as suggestions and quality checks. Forecasts only; **never used to settle**. snow-forecast.com and snowly.eu are **never scraped**. (v0.8) snow-forecast.com may be looked at **by hand** (the project lead, or SnowBot reading the project lead's own account in its own browser) to cross-check the resort pick; our servers never log in to it, fetch it or store its credentials. SnowBot picks reach us only through a token-protected inbox and are stored as untrusted data (docs/oracle.md §13). (updated 2026-12-03, see docs/pricing.md §7, §11) The opening price is no longer the ECMWF ensemble share alone: it comes from the four-model ensemble with the calibrated region × temperature factor (§1). PowScout replaces SnowBot for market work (§6.5). Forecasts still never settle. |

- `oracle/sources.yaml` maps each `source_id` to a source name, publisher, URL, endpoint and parser.
  Every market's source must appear there before the market can be approved. (v0.8) Entries are **per resort
  source**, added on demand when a storm picks a resort. Each also records where the resort's website names
  the source, the source's time zone and measuring day (when each daily value starts and ends), how a value
  is dated, and its units; the fields that appear in rules texts or define the days never change once a
  source is in use (docs/oracle.md §3.9).
- Each fetcher runs independently with its own key. A fetcher signs only when its own fetch
  produced the value; it never copies another fetcher's value. (v0.8) The fetchers are the signer
  processes of docs/oracle.md; the keeper is the only submitter and holds no oracle key.
- **LLMs never produce a settlement value.** Settlement is deterministic parsing plus arithmetic.
- Backtest requirement: for every source, the parser must reproduce at least the last 3 seasons of
  HN data (or as many as the source publishes), committed as fixtures. (v0.8) Most resort reports publish no
  history; for them the fixtures are our own recorded snapshots, and a source needs at least 3 days of
  recording (3 dated morning reports, approved 2026-11-30) before its first market ("record before listing",
  docs/oracle.md §3.8, §12).

### 6.1 What the signers sign
- Values: the source's daily new-snow (HN) values for the days of the window. Each value is converted to
  whole millimetres, **rounding down**; `value_mm` is their sum.
- **YES** may be signed as soon as the sum of the values published so far reaches `threshold_mm`.
- **NO** may be signed only when the source has published a value for **every** day of the window, and
  the sum is below `threshold_mm`. `observed_until` = the end of the last day covered.
- **Finality:** the **first complete publication counts**. Signers fetch, archive the raw responses and
  sign from that first complete set; later corrections by the source are ignored.
- If the source has not published the whole window within 72 h after `window_end`, signers sign nothing
  and the market is voided by `void_market`.
- **Submission (audit L-2, v0.8 wording):** the oracle's single submitter (the keeper, docs/services.md
  §2.5 as amended by docs/oracle.md §7) submits every signed report, in a transaction made only of the
  ed25519 instruction(s), optional Compute Budget instructions and `propose_resolution`. Signers hand
  signatures only to the submitter over a private local channel. Nobody publishes, logs publicly or shares
  a signed report before that transaction has landed.
- Signers stop signing at `window_end + 72 h`; a report after that is refused on-chain (`ReportTooLate`).
- `nonce`: the signer service's report-round number for the market (for example the unix time the round
  started); all signers of a round sign the same nonce.
- (v0.8) **Exact rules** (full detail in docs/oracle.md §3–§4):
  - **Days of the window.** The source's measuring days (from `sources.yaml`) whose whole span lies inside
    `[window_start, window_end)`. `window_start` and `window_end` must both be exact day boundaries of the
    source; otherwise the window is ambiguous and signers never sign (the data-verifier rejects such
    markets, §6.4 item 4). Each value belongs to the date the source prints for it, never to the time it
    was fetched. A page that shows only a rolling "24 h new snow" figure counts only when its "updated" stamp
    carries a date; the stamp's time must fall in the source's morning report window, which maps it to one
    measuring day. A page without a date is never used. (v0.9, D20) A stamp with a date but no time counts only
    under the stricter date-only rules of docs/oracle.md §3.4 item 3a; a time without a date never counts.
  - **First complete publication, per day, judged on our own archive.** From market creation (and during
    the recording period before it), each signer saves the source's response on its own schedule ((v0.9, D24,
    replaces every 15/5 minutes) weather-service files with history once or twice a day after publication, retried
    hourly while the expected day is missing; resort pages and feeds hourly, plus every 15 minutes inside the
    source's learned morning update window; every 15 minutes while recording; docs/oracle.md §3.5), keeping the raw bytes and
    their SHA-256. A day's value is the one in **the first saved response that shows a dated value for that
    day** (for feeds with daily rows: at or after that day's end plus the source's usual publishing delay).
    That value is kept for good (pinned); later changes by the source, including silent edits of the same
    report, are recorded, alerted and ignored. Nothing is inferred across gaps in our archive: a day that no
    saved response shows stays missing.
    A provisional value in the source's normal current feed counts as published; the source's later
    quality control (for example moving data from a "recent" to a "historical" file) is a later correction.
    Blank, missing, flagged or unreadable values are not values: they never count as zero; only a marker the
    source documents as "no new snow" or "trace" counts as 0 mm.
  - **YES** uses the earliest day end at which the pinned values up to then reach `threshold_mm`:
    `observed_until` = that day end, `value_mm` = their sum, the series = those pinned days.
  - **NO** needs every day pinned: `observed_until = window_end`, `value_mm` = the sum of all days.
  - A signer signs a report only if every field equals its own result, for a market whose rules text it
    rebuilt from the template (§6.2) and matched to `rules_hash`; it never signs both YES and NO for one
    market. The submitter proposes only when at least `Config.threshold` signers returned the same result.
  - Any change in the format of a source's data makes the parse fail with no values (never a partial
    result); a daily value above 2_000 mm (approved 2026-11-30) is treated as broken data.
- (updated 2026-12-03, see docs/oracle.md §20.3, §20.10) **`DEPTH_GAIN` markets (rules v4).** The rules
  above apply, with these day values:
  - **Day boundary.** The source's `day.ends_at` local time (for example 08:00). The window starts and
    ends on boundaries.
  - **Anchor depth.** The depth at a boundary is the lower median of the station's valid readings from
    120 minutes before to 120 minutes after it (06:00–10:00 for an 08:00 boundary), both ends included.
    Each reading is floored once to whole mm. Readings from −50 mm to 0 mm count as 0. It needs at least
    3 valid readings, with at least half of them within 100 mm of the median; otherwise that boundary has
    no depth. The first saved readings count; a pinned anchor never changes.
  - **Day rise.** `max(0, end − start)`. A rise under 20 mm counts as 0. A rise over 1000 mm gives the
    day no value. Falls never subtract. Both depths of a day come from the same station.
  - **Outcome.** YES at the first day end where the running sum reaches `threshold_mm`. NO when every
    day has a value and the sum is below. A day without a value never counts as zero. VOID by
    `void_market` 72 h after `window_end`, as for every market.
  - The devnet beta settles v4 markets by hand (docs/oracle.md §20.10). Automatic v4 settlement is not
    built yet.

### 6.2 Canonical rules text and `rules_hash`
`rules_hash = SHA-256(rules text bytes)`. The rules text is UTF-8, lines separated by a single LF (`\n`),
ending with one LF, no trailing spaces, exactly these lines in this order (values in `{}`):

```
pow.markets rules v2
market_id: {market_id, decimal}
question: Will {resort} get at least {threshold_mm/10, one decimal} cm of new snow between {window_start local, YYYY-MM-DD HH:MM} and {window_end local, YYYY-MM-DD HH:MM} ({tz, IANA name})?
source_id: {source_id, decimal}
source: {source name from sources.yaml} ({source URL from sources.yaml})
metric: sum of the daily new-snow values published by the source for each day of the window; snow-depth changes are not used
window_utc: {window_start, YYYY-MM-DDTHH:MM:SSZ} to {window_end, YYYY-MM-DDTHH:MM:SSZ}
time_zone: {tz, IANA name}
threshold_mm: {threshold_mm, decimal}
rounding: each daily value is converted to whole millimetres, rounding down; YES if the sum is at least threshold_mm
early_yes: the market resolves YES as soon as the values published for the window reach the threshold
finality: otherwise it resolves only after the source has published every day of the window; the first complete publication counts and later corrections are ignored
void: if the source has not published the whole window within 72 hours after the window end, the market is VOID and each YES and each NO pays 0.5 USDC
disputes: anyone may dispute a proposed result within {dispute_window, decimal} seconds by posting {dispute_bond, decimal} USDC base units; the dispute is then reviewed and decided; if no decision is made within 604800 seconds after the dispute, the proposed result stands and the deposit goes to the treasury
```

**Disputes line (v0.13).** The line above is produced for every market created from v0.13 on, in rules
v2, v3 and v4 alike (v4's template in docs/oracle.md §20.2 carries the same line). Markets created before
v0.13 keep the older line, which is still accepted for them:

```
disputes: anyone may dispute a proposed result within {dispute_window, decimal} seconds by posting {dispute_bond, decimal} USDC base units; the admin then decides; if the admin has not decided within 604800 seconds after the dispute, anyone can make the market VOID and the deposit is returned
```

The checkers (oracle signers) and the web match a market's `rules_hash` against the text built with
either line; a match with either is valid. New markets are created only with the v0.13 line. The version
labels on the first line (`rules v2`, `v3`, `v4`) do not change. The older line describes v0.6 to v0.12
program behaviour; for a market carrying it, a stale dispute now settles under v0.13 rules (proposed
result stands, bond to the treasury), because the program upgrade applies to live markets.

The program stores `rules_hash` and checks only that it is not all zeros; the data-verifier and the oracle
check that it matches the market. `dispute_window` and `dispute_bond` are the values the market will copy
from `Config`. (v0.6: the first line becomes `rules v2` and the `disputes` line gains the ruling timeout,
`RULING_TIMEOUT` written as a fixed decimal; v1 texts are no longer produced.) (v0.8: `{tz}` must be the
source's `tz` from `sources.yaml`; each oracle signer rebuilds this text from on-chain fields and
`sources.yaml` and refuses to sign when its hash differs from `rules_hash`.)

**Rules v3 (v0.9, D22): markets with a named backup.** Identical to v2 except that the first line is
`pow.markets rules v3` and exactly one line is inserted directly after the `source:` line:

```
backup_source: {backup source name from sources.yaml} ({backup source URL from sources.yaml}), source_id {backup source_id, decimal}; used for a day only when the source above has not published that day within 12 hours after its usual publication time; values are never averaged or mixed within a day
```

v2 stays valid and is used for every market without a backup. Formatting for both versions (built by
`oracle/src/rules.ts`, docs/oracle.md §4.6): `{window_start local}` / `{window_end local}` are the wall-clock
time of the instant in `{tz}`, `YYYY-MM-DD HH:MM`, 24-hour, zero-padded, seconds dropped;
`{threshold_mm/10, one decimal}` is `floor(threshold_mm / 10)`, `.`, `threshold_mm mod 10` (250 → `25.0`);
decimals have no sign, separators or leading zeros.

**Rules v4 (updated 2026-12-03, see docs/oracle.md §20.2): `DEPTH_GAIN` markets.** First line
`pow.markets rules v4`. The exact template is in docs/oracle.md §20.2, which is binding; it is not copied
here, so there is only one copy. It adds `metric`, `depth_reading` and `broken_data` lines that state the
§6.1 depth rules. Its `{resort}` is built by `depthResort` and names the station, its elevation and
"snow-depth station". The constants (±120 min, 3 readings, half within 100 mm, −50 mm, 1000 mm, 12 h) are
fixed in v4; changing any of them needs rules v5. The v2 `metric` line ("snow-depth changes are not used")
stays true for v2/v3 markets. An `HN_SUM` source only ever settles v2/v3 markets, and a `DEPTH_GAIN` source
only v4 markets (O40).

### 6.3 `raw_data_hash`
SHA-256 of the canonical observation series: UTF-8, LF line endings, ending with one LF:

```
POWOBS/1
source_id={source_id}
rules_hash={rules_hash, 64 lowercase hex}
{day as YYYY-MM-DD},{value in whole mm}
...
```

One line per published day of the window, ascending by date. The raw responses are archived by the signer
service under this hash, so anyone can audit the settlement later. (v0.8: "published day" = a pinned day
of §6.1; for YES only the pinned days up to `observed_until`; the day is the date the source prints.)

(v0.9, D22) Markets with rules v3 (a named backup) use `POWOBS/2`: the same text with first line `POWOBS/2`
and each day line naming the source that gave its value, `{day as YYYY-MM-DD},{value in whole mm},{source_id,
decimal}`; `source_id=` stays the market's primary. `POWOBS/1` stays for markets without a backup.

(updated 2026-12-03, see docs/oracle.md §20.3 item 8) Rules v4 markets always use `POWOBS/3`, with or
without a backup: first line `POWOBS/3`, and each day line is `{YYYY-MM-DD},{day value mm},{source_id},{start
depth mm},{end depth mm}`.

### 6.4 Data-verifier checklist

1. The market's `source_id` exists in `oracle/sources.yaml`, with a name, publisher, URL and parser, and the parser has committed fixtures (§6 backtest rule).
2. The source is either the resort's official snow report or one specific official station at the resort, and that is exactly what the rules text names. (v0.8) It is the source **the resort itself uses and lists on its own website** (quote the resort's page and its URL; a government station only if the resort names it). (v0.9, D21) Or a national-service station the resort does not name, only if it meets all of docs/oracle.md §3.1 rules 1–5 (listed measured daily new-snow field, never SNOTEL or SLF IMIS `HN_1D`; ≤ 5 km; elevation from base − 300 m to top; real history; the question names the station as a valley measurement); quote the distance and elevations, and check the resort's coordinates and base/top against the resort's own website (they are self-declared in `sources.yaml`).
   (updated 2026-12-03, see docs/oracle.md §20.12) A resort's own published snow report no longer qualifies for a new market; a resort-run automatic sensor feed does, marked "resort-controlled". The D21 distance limit is now ≤ 25 km (was 5 km); its elevation band is base − 300 m to top + 300 m (updated 2026-12-03). Outside the rule needs a scoped owner `placement_waiver` (see item 13).
3. The source publishes a daily new-snow (HN) number (not only snow depth), and it has published data within the last 72 hours. (v0.8) The number is a measurement, never a figure the resort or its feed labels as modelled or forecast (e.g. a feed marked `isModeled: true` or supplied by a forecast provider is refused, even if it is the resort's official feed). It is machine-readable with a plain HTTPS request (or the JSON feed the resort's page itself loads), carries a date (a rolling "24 h" figure needs a dated "updated" stamp; (v0.9, D20) a date-only stamp only after the full 3-day recording, never the fast path, with one change per morning inside a ≤ 2 h window; time-only stamps REJECT), is not behind bot protection or a `robots.txt` disallow, and our checkers have recorded it as required by the record-before-listing rule (docs/oracle.md §3.2, §3.8).
   (updated 2026-12-03, see docs/oracle.md §20.4, §20.6) For a `DEPTH_GAIN` (v4) market the source publishes timestamped snow-depth readings instead of an HN number; items 13–16 apply.
4. The window and time zone match the days the source reports (each daily value falls clearly inside or outside the window), and the window end + 72 h void deadline is acceptable. (v0.8) Concretely: `window_start` and `window_end` are both exact boundaries of the source's measuring day as stated in `sources.yaml` (local `ends_at`, in the source's time zone); otherwise REJECT.
5. Threshold sanity: compare with historical sums from this source for windows of the same length, and report the historical hit rate.
6. The opening probability (ECMWF ensemble share) is between 30% and 70%; say whether the four models disagree (low confidence).
   (updated 2026-12-03, see docs/pricing.md §7, §11) The opening probability now comes from the opening-odds tool: four-model ensemble with the calibrated region × temperature factor, clamped to 30–70% (§1).
   (updated 2026-12-03, docs/pricing.md A20) By default the market opens at 50% at the model's fair line (the step line nearest the 50% chance); an occasional "bigger dump" market opens at the tool's higher step line at the model's own price there, only when that price is not clamped. One market per station either way. The tool's DO NOT OPEN reasons apply (warm band; four-model mean under 10 cm; station missing anchor readings in the last 14 days or under 90% last winter; depth within 30 cm of the sensor's maximum).
7. Build the rules text from the §6.2 template with the exact market values, compute its SHA-256, and confirm it equals the `rules_hash` that will be passed to `create_market`. Quote the full rules text and the hash.
8. Ambiguities: source outages, late publication habits, how the source corrects numbers, foehn or other local quirks.
9. (v0.6) Selection policy (§6.5): the resort is in one of the listed regions ((v0.9, D31) and the window starts inside that region's season in `config/regions.yaml`); (2026-12-01) no other market exists for the same storm, and fewer than 3 markets are open, unless the owner approved an exception (quote the reason); the threshold and opening price follow the pricing rule.
   (Superseded by §20.12 of docs/oracle.md: regions are open labels and the season is a warning only, not a refusal.)
   (updated 2026-12-03, see docs/oracle.md §18.4, §20.12a) The storm and open-count limits are now the 2026-12-02 selection limits of §6.5 (≤ 2 open within 150 km, ≤ 2 per storm, ≤ 12 overall since 2026-12-06, 15 km spacing and no shared source or station). The owner may override any of them by a recorded exception. The 5-day duration is a guideline (warning only).
10. (v0.6, **recommended, pending approval**, open decision D1 option (c), §5.5) Window length: `window_end − window_start ≤ 7 days` (`RULING_TIMEOUT`); reject longer windows, because a disputed early YES on them could never be ruled NO (§5.3). (The owner's 5-day duration guideline, 2026-12-03, keeps such windows rare; create-market still refuses windows over 7 days as a guard, docs/oracle.md §18.4 step 6, §20.12a.)
11. (v0.8) The rules text's time zone equals the source's `tz` in `sources.yaml` (the measuring day itself may be defined in another zone, e.g. 06 UTC), the source entry is `enabled`, the source publishes plain numbers per day (no ranges such as "10–15 cm"), and its usual worst publication delay, measured over at least 7 days (v0.9: from the end of the measuring day), is at most 36 h (so the last day arrives well before the 72 h VOID); otherwise REJECT.
12. (v0.9, D22) If the market names a backup: exactly one, rules text v3 (§6.2) naming it; the backup entry is `enabled`; both entries have real history and passed the history backtest; both use byte-identical measuring-day definitions; neither was enabled by the fast path; otherwise REJECT. Without a backup the rules text is v2.

Items 13–16 apply to `DEPTH_GAIN` (rules v4) markets (updated 2026-12-03, see docs/oracle.md §20.6, §20.12):

13. The station is a measured automatic snow-depth sensor (never a modelled field) on a reviewed network, or a resort-run sensor feed marked "resort-controlled". It is at most 25 km (great-circle) from the resort point, at an elevation from resort base − 300 m to top + 300 m. Outside that, the source entry needs an owner `placement_waiver` naming exactly which check it waives (distance, elevation or both); the other check still applies. Even a waived check has hard ceilings: 100 km, and base − 1000 m to top + 1000 m. create-market needs `--waiver-ok` repeating the waiver's reason. Quote distance and elevations.
14. Placement on the ground: a flat, sheltered plot, not groomed, not used for snowmaking and out of reach of skiers (a fenced plot or a mast). Say how exposed it is to wind. Refuse a sensor in open ski terrain.
15. Threshold and opening price follow docs/pricing.md §7 (P1–P8). This replaces the D53 "0.6 × forecast" rule of docs/oracle.md §20.6 item 15.
16. Rules text v4 is built with `depthResort` and the source's day boundary; the window starts and ends on that boundary; `max_hs_mm` is below the sensor's head height minus 300 mm.

Output: APPROVE / REJECT with reasons, plus the exact settlement sentence users will see.

### 6.5 Market selection policy (v0.6, off-chain; no program change)

Which markets are opened. The admin follows this policy, and the data-verifier checks it (§6.4 item 9)
before the project lead approves a market.

- **When:** a market is opened when a storm approaches an area.
- **Where:** the single most promising resort for that storm, picked at storm start.
  (updated 2026-12-03, see docs/oracle.md §18.4) A storm may now have up to 2 open markets (selection limits
  below).
- **How the resort is picked (v0.8, the way a snowboarder chases powder):** (1) watch the storm and see where it
  will hit hardest (the Open-Meteo scout); (2) pick the resort closest to the storm's peak; (3) cross-check it
  against snow-forecast.com's resort pages: SnowBot does this in its own browser with the project lead's own account
  and posts its pick to the inbox (a private HTTPS form page with a secret path and a per-sender token, no
  operator login; until the site is live, the project lead pastes SnowBot's report into chat and the operator enters
  it through the same validation, marked "relayed"), **naming the settlement source it trusts for that
  resort** (never automated by our servers); (4) the data-verifier checks that suggested source **independently**: it must be
  the source the resort itself lists, a station the resort names, or (v0.9) a national-service station meeting
  D21 (§6.4 items 2–3). If it fails, SnowBot's next pick, then a station the resort names, then (v0.9) a D21
  station, then the **next-best resort for the same storm**; if none
  passes, that storm gets no market. The storm decides the resort; the resort's own listing decides the
  source. Nothing from the scout, SnowBot or snow-forecast ever settles a market: **LLM output never settles.**
  (updated 2026-12-03, see docs/oracle.md §20.12, §20.13, Appendix A.10) PowScout now scouts and no longer
  filters on settlement. It reports a storm 5–7 days out, with ranked resorts and up to 3 candidate stations
  each; repeated reports for the same `storm_id` are updates. Within about 24 h of a new storm the oracle
  maintainer verifies the stations by hand, builds a reader if needed, measures placement and gets an
  opening-odds quote. Station search order: PowScout's stations first, then the station inventory, then a
  STATION REQUEST back to PowScout. Resort snow reports no longer settle new markets (§6).
- (Superseded by §20.12a of docs/oracle.md: the 72 h warning is dropped; guideline: markets usually open 1–5 days before `window_end`, a warning only.)
- **Timing (v0.8, recommended, approved 2026-11-30):** (updated 2026-12-03, see docs/oracle.md §20.12a)
  The old 72 h rule below is gone. Guideline: markets usually open 1–5 days before
  `window_end`; `create-market` prints a warning above 5 days and never refuses for it.
  Old rule, kept for reference: a market opens no more than about **72 h before
  `window_start`**, because forecasts swing hard further out. Recording a resort's source (record before
  listing, §6) starts as soon as it appears in a pick at rank 1–3 and passes the source check, so recurring
  resorts and backups are ready in time. A fast path with less than 3 days of recording, under strict
  conditions, is allowed (design decision Q18; never for date-only sources or backups; docs/oracle.md §3.8).
- **PowScout (v0.8):** a dedicated scouting bot replaces SnowBot for market work. It scans every resort
  in each region (no fixed list), walks down each storm's ranking until a resort has a usable source, and sends
  reports in the strict "POWSCOUT REPORT v2" text format (docs/oracle.md Appendix A) through the inbox form or,
  until the site is live through the same parser. Picks carry per-model numbers
  (ICON-EU, IFS, GFS, GEM; at least two required), which the scout uses with its own ensemble to set a threshold
  near 50/50. PowScout never sends a market id; the server links reports to markets by storm id and resort,
  and re-checks every unit conversion itself.
  (updated 2026-12-03, see docs/oracle.md Appendix A.10, docs/pricing.md §11) PowScout also sends
  "POWSCOUT REPORT v3" (accepted alongside v2), which adds candidate stations. The line and opening price
  now come from the opening-odds tool, not from the scout's own ensemble.
- **After the window (v0.8):** SnowBot may post its own multi-source total for a market to the inbox. A keyless
  job alerts the project lead, in time to dispute within the dispute window, when that total and the proposed value
  are on different sides of the threshold, or differ by more than max(10 cm, 30%) (approved 2026-11-30). It only
  alerts: it never settles, never blocks or delays a proposal, and a late or missing cross-check is ignored
  (docs/oracle.md §13.1).
- **Window length (recommended, pending approval, §6.4 item 10):** at most 7 days, so a disputed early YES
  can still be ruled NO (§5.3, open decision D1).
  (The 5-day trading cap, decided 2026-12-02, makes this moot in practice; create-market still refuses windows over 7 days as a guard, docs/oracle.md §18.4 step 6, §20.12a.)
- **Selection limits (replace the 2026-12-01 limits):** at most **2 open markets per area** (a
  150 km circle around the resort), at most **2 open markets per storm** (`storm_id`), at most **12 open markets
  overall** on the devnet beta (a config constant; mainnet derives it from the Powder Vault), and **minimum spacing**:
  no two open markets with resorts within 15 km of each other or settling on the same source or station (e.g. Moiwa
  and Niseko never both open). (updated 2026-12-03) The count limits count only markets open for trading (`Trading`
  and before `window_end`); spacing and same source/station still count every market not yet finalized.
  (updated 2026-12-05: tightened the area limit from 3 to 2)
  (updated 2026-12-06: raised the overall limit from 8 to 12 for a rolling flow of markets)
- **Exceptions:** the project lead may approve an exception to either rule case by case (e.g. one storm system hitting
  two sides of a range differently); the reason is recorded in the admin market record.
  (updated 2026-12-03, see docs/oracle.md §18.4) "Either rule" means any of the limits above; one
  `--owner-exception` reason may override several, and each overridden check is recorded. (The 5-day duration is a
  guideline with a warning only, §20.12a.)
- Both rules are enforced **off-chain** by `create-market` (docs/oracle.md §18.4) from on-chain market state,
  not by the program.
- **Threshold and opening price:** set by the pricing rule (component maintainers); the on-chain opening price stays
  within 30–70% (`create_market` check 8, `InvalidOpeningPrice`); a lower or higher approved opening price
  is set on devnet by one admin trade right after seeding (docs/oracle.md §18.8a).
  (updated 2026-12-03, see docs/pricing.md §7, §11) The pricing rule is docs/pricing.md §7 (P1–P8), run by the
  opening-odds tool (§1). Under P5 there is no admin trade below 30% or above 70% until at least 20 of our own
  markets have settled.
- **Who:** market creation is admin-only, already enforced on-chain (`create_market` check 1,
  `Unauthorized`, §7.1).
- **Regions:** Alps (including Italy), Balkans, Caucasus (including Georgia), Scandinavia, Rockies, Alaska,
  Pacific NW, Japan, Andes, New Zealand. This replaces the earlier list "Alps incl. Italy, Balkans,
  Georgia". Sources for new regions still need an entry in `oracle/sources.yaml` with a parser and fixtures
  (§6) before any market there can be approved. (v0.8: the region list is an **open list** kept in
  `config/regions.yaml`, starting with these ten; the project lead may add regions. Nothing on-chain or in the rules
  text fixes it. A resort whose own listed source shows only snow
  depth, as found so far around the Caucasus and Scandinavia, is skipped for the next-best resort; a
  depth-gain metric is an open option, not adopted, docs/oracle.md §11.3.)
  (updated 2026-12-03, see docs/oracle.md §20, §20.12) Regions are now free labels (1–64 printable
  characters). A name in `config/regions.yaml` is a known region; any other name is accepted as an open
  label. Seasons only warn: an out-of-season window prints a warning and is never refused. The depth-gain
  metric is adopted (rules v4, §6.1), so a depth-only resort is no longer skipped for that reason.

**PROPOSAL (not in v0.6; needs approval before any later version adopts it): region and coordinates
on-chain.** Today `Market` stores neither the region nor the resort's position, so the policy above cannot
be audited from chain data. Smallest addition, appended to `Market` and to `CreateMarketArgs`:

| Field | Type | Meaning |
|---|---|---|
| `region` | `u8` (`enum Region`: `Alps = 0`, `Balkans = 1`, `Caucasus = 2`, `Scandinavia = 3`, `Rockies = 4`, `Alaska = 5`, `PacificNw = 6`, `Japan = 7`, `Andes = 8`, `NewZealand = 9`) | the resort's region |
| `lat_e5`, `lon_e5` | `i32` | resort latitude / longitude in degrees × 1e5 (about 1 m); checks `−9_000_000 ≤ lat_e5 ≤ 9_000_000`, `−18_000_000 ≤ lon_e5 ≤ 18_000_000` |

All three would be market parameters (immutable, §8 invariant 11) and would also be lines of the rules text
(so covered by `rules_hash`). The program would still **not** enforce the selection rules (it cannot see all
open markets cheaply); it only publishes the data so anyone can check the admin. Adopting it changes the
`Market` layout (fresh devnet deployment) and the rules-text template.
(updated 2026-12-03, see docs/oracle.md §20.12) Note: regions are now free labels, so the fixed `enum Region`
above no longer fits. The proposal stays unadopted; reviving it needs a new design.

**Later idea (not planned):** a threshold ladder, i.e. several markets at different thresholds for the same
resort and window. It would conflict with the one-per-storm rule and is out of scope (§9).

### 6.6 Off-chain services (v0.7; no program change)

Full spec: [`docs/services.md`](docs/services.md). Devnet and localnet only.

| Service | Code | Key it loads | Does |
|---|---|---|---|
| Keeper (crank) | `services/keeper` | `keys/keeper.json` (fee payer); oracle keys only via `ReportSigner` and only with a non-`none` observation source | Polls every market (default 120 s, chain clock); calls `finalize`, `void_market`, `void_stale_dispute` exactly at the §4 gates (v0.13: `void_stale_dispute` takes `fee_vault` instead of `disputer_usdc` and finalises to the proposed outcome, §7.5); proposes YES/NO (never VOID) per §5.1–§5.2 and §6.1; alerts the admin on each dispute and at day 5 (§5.5 mitigation). |
| Faucet | `services/faucet` | `keys/powusd-mint-authority.json` (signs `MintToChecked` only) and `keys/faucet-wallet.json` (fee payer, ATA rent, SOL top-ups) | `POST /faucet` mints 100 powUSD to a wallet's ATA and, in the same transaction, sends 0.05 SOL if the wallet holds < 0.02 SOL; per-wallet, per-IP (3/day), balance and global (50/day) limits. |
| Fee-payer relay | later, with `app/` | `keys/relay.json` | Design only (docs/services.md §4). |
| (v0.8) Oracle signers a, b, c | `oracle/src/signer` | exactly one oracle signer key each (`config.oracleSigners[0..2]`) and one channel token | Each fetches the market's source itself, archives every response, pins first complete daily values, computes the result (§6.1) and signs only its own result when the keeper asks; watches proposals on chain and alerts on mismatch (docs/oracle.md). |

- Neither service loads the admin key or calls an admin instruction. Both refuse to start unless the RPC is
  devnet or localnet (genesis-hash guard); mainnet is never allowed. (v0.8: the same holds for the oracle
  signers, which send no transactions at all; with the `signers` observation source the keeper loads no
  oracle key.)
- The keeper's chain actions are never blocked by pause (§4). On-chain state is the truth; running it twice
  is safe.
- §8 is unchanged; the services' own invariants are S1–S7 in docs/services.md §6.
- (v0.9, D38) Devnet beta: markets are created and settled by hand with two admin tools (not services), docs/oracle.md §18.

### 6.7 Oracle (v0.8; no program change)

Full spec: [`docs/oracle.md`](docs/oracle.md): per-resort source adapters and `sources.yaml`, admission
checks, dated values and measuring days, our own snapshot archive (cadence, gaps, silent edits),
first-snapshot pins, the YES/NO computation, the signer channel and checks, the devnet one-server setup and
what mainnet needs, disputes and evidence, alerts, risks, parser tests and backtests, pilot resorts, and the
SnowBot pick inbox (selection only). §8 is unchanged; the oracle's own invariants are (v0.9) O1–O19 in
docs/oracle.md §15. The keeper changes it needs (the `signers` observation source) are listed in
docs/oracle.md §7 and are copied into docs/services.md when approved.
(v0.9, D38, approved 2026-11-30) Until the checkers run, the devnet beta settles by hand: docs/oracle.md §18
(`create-market`, `settle-manual`; one person holds 2 of 3 oracle keys, so the dispute window and the admin are the
only defence; invariants O20–O22).
(updated 2026-12-03, see docs/oracle.md §19.4, §20.7, §21.11) Later oracle invariants run up to O48, among them
O37–O41 for depth gain. §8 is still unchanged.

### 6.8 Web app, web API and fee relay (v0.9, design approved 2026-11-30; no program change)

Full spec: [`docs/webapp.md`](docs/webapp.md) (static Next.js app, keyless web API and leaderboard indexer, Caddy,
wallets and sign-in, client trade rules) and [`docs/relay.md`](docs/relay.md) (fee-payer relay, replacing
docs/services.md §4). §8 is unchanged except the wording of the app's default slippage in invariant 5(c); their
own invariants are W1–W19 and R1–R6.

## 7. Accounts (Anchor)

| Account | Seeds | Key fields |
|---|---|---|
| `Config` | `["config"]` | full layout in §7.1 |
| `Market` | `["market", market_id: u64 LE]` | full layout in §7.1 |
| YES / NO / LP mints | `["yes"\|"no"\|"lp", market]` | authority = market PDA |
| Vault (USDC) | `["vault", market]` | token account, owner = market PDA |
| Pool YES / NO token accounts | `["pool_yes"\|"pool_no", market]` | hold the reserves; accounting is through `Market.y/n` |
| Locked LP token account `lp_locked` | `["lp_locked", market]` | mint = LP mint, owner = market PDA; created by `seed_liquidity`, holds the `MIN_LIQUIDITY` locked shares forever; no instruction moves, burns or closes it (v0.4) |
| Fee vault = **protocol treasury** | `["fees"]` | USDC token account, owner = Config PDA. Receives the protocol part of trading fees and forfeited dispute bonds (v0.5: upheld by `admin_resolve`; v0.13: also every bond on `void_stale_dispute`). Only `withdraw_treasury` takes USDC out. |
| Bond escrow (v0.5) | `["bond", market]` | USDC token account, owner = market PDA; created by `dispute` (the disputer pays rent); holds the pending dispute bond |
| Token label (v0.10, §7.6) | `["metadata", TOKEN_METADATA_PROGRAM_ID, mint]` under the **Metaplex Token Metadata program** (not this program) | one per YES / NO / LP mint; owned by Metaplex; update authority = market PDA; created by `set_market_token_metadata` (the admin pays) |

`market` in a seed means the Market account's address (32 bytes). Every instruction checks: the signer,
account owners, PDA seeds and bumps, the mint of every token account, and that the token program is the
real SPL Token program ID.

### 7.1 Instructions: config, market creation, complete sets (v0.3, layouts updated in v0.5)

This step adds exactly five instructions: `init_config`, `set_paused`, `create_market`, `mint_set`,
`merge_set`. No trading, liquidity or resolution.

**Common rules**
- Token program: classic SPL Token (`TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA`) only. Every mint and
  token account passed in must be owned by it; Token-2022 accounts or any other token program make the
  transaction fail (§9).
- Account-validation failures (wrong PDA seeds or bump, wrong account owner, wrong mint on a token
  account, wrong token-account owner, wrong token program, missing signature, account already
  initialised, insufficient token balance) may use Anchor's, the runtime's or the SPL Token program's own
  errors. **Tests assert only "the transaction fails" for these, unless a custom error is listed below.**
- Custom errors are matched by name, not by number. Each rule is tested on its own; when several rules
  are broken at once, which error is reported is unspecified.
- All arithmetic is checked; an overflow fails with `MathError`.
- No instruction reads a token-account balance for accounting (§3).
- User token accounts are any classic SPL token accounts with the right mint (not necessarily
  associated token accounts). The program never creates user token accounts; the client does.
- The program emits no events in this step. (v0.12 note: still true for these five instructions; the
  program's first and only event is `DisputeWindowSet`, emitted by `set_dispute_window`, §7.7. The "no
  events" lines in §7.3, §7.4 and §7.6 likewise stay true for the instructions of those steps.)

**Constants**

| Name | Value |
|---|---|
| `USDC_DECIMALS` | 6 (also the decimals of YES, NO and LP mints) |
| `MAX_FEE_BPS` | 1_000 |
| `MIN_FEE_BPS` (v0.5) | 50 |
| `MAX_PROTOCOL_FEE_SHARE_BPS` (v0.5) | 5_000 |
| `MAX_ORACLE_SIGNERS` | 5 |
| `MAX_DISPUTE_WINDOW` | 604_800 s (7 days) |
| `MAX_RESORT_LEN` | 32 bytes (UTF-8) |
| `MIN_OPENING_P_BPS` / `MAX_OPENING_P_BPS` | 3_000 / 7_000 |
`MAX_FALLBACK_SOURCES` is removed in v0.5 (no fallbacks).

**Errors (`PowError`, complete list for this step)**
`Unauthorized`, `Paused`, `InvalidState`, `ZeroAmount`, `MathError`, `SlippageExceeded` (renamed from
`Slippage`; first used in the trading step), `FeeTooHigh`, `InvalidOpeningPrice`, `InvalidMint`,
`InvalidOracleSigners`, `InvalidThreshold` (oracle `m`-of-`n`), `InvalidDisputeWindow`,
`InvalidDisputeBond`, `InvalidMarketId`, `InvalidResort`, `InvalidSnowThreshold` (`threshold_mm`),
`InvalidWindow`, `InvalidSources` (v0.5 meaning: `rules_hash` is all zeros). `init_config` also
uses two errors added later: `FeeTooLow` and `ProtocolShareTooHigh` (v0.5, defined in
§7.4, appended after `QuoteFailed`).

**Account layouts (v0.5).** These layouts change in v0.5. Existing devnet accounts are **not migrated**:
devnet markets created before v0.5 are practice markets, and devnet needs a fresh deployment (done by the
operator with approval).

`Config` (PDA `["config"]`):

| Field | Type | Set by |
|---|---|---|
| `admin` | `Pubkey` | `init_config` (the signer) |
| `usdc_mint` | `Pubkey` | `init_config` |
| `fee_bps` | `u16` | `init_config` |
| `protocol_fee_share_bps` (v0.5) | `u16` | `init_config` (deploy value 2_500) |
| `oracle_signers` | `[Pubkey; 5]` | `init_config`; entries `0..count` in the given order, the rest `Pubkey::default()` |
| `oracle_signer_count` | `u8` | `init_config` |
| `threshold` | `u8` | `init_config` (oracle `m`) |
| `dispute_window` | `i64` (seconds) | `init_config`; `set_dispute_window` (v0.12, §7.7) |
| `dispute_bond` | `u64` (USDC base units) | `init_config`; `set_dispute_bond` (v0.13, §7.8) |
| `paused` | `bool` | `false` at init; `set_paused` |
| `next_market_id` | `u64` | `0` at init; `+1` per `create_market` |
| `bump`, `fee_vault_bump` | `u8` | `init_config` |

`Market` (PDA `["market", market_id: u64 LE]`):

| Field | Type | Value at `create_market` |
|---|---|---|
| `market_id` | `u64` | arg |
| `resort` | `String` (max 32 bytes) | arg |
| `threshold_mm` | `u32` | arg |
| `window_start`, `window_end` | `i64` | args |
| `source_id` (v0.5, renamed from `primary_source`) | `u16` | arg |
| `rules_hash` (v0.5) | `[u8; 32]` | arg |
| `metric` | `Metric` (enum: `HnSum`; v4 depth-gain markets use it too, §1, updated 2026-12-03, see docs/oracle.md §20.9) | arg |
| `opening_p_bps` | `u16` | arg |
| `low_confidence` | `bool` | arg |
| `fee_bps` | `u16` | copied from `Config.fee_bps` |
| `protocol_fee_share_bps` (v0.5) | `u16` | copied from `Config` |
| `dispute_window` (v0.5) | `i64` | copied from `Config` |
| `dispute_bond` (v0.5) | `u64` | copied from `Config`; never changes afterwards (v0.13: `set_dispute_bond` does not touch it) |
| `status` | `MarketStatus` | `Created` |
| `y`, `n`, `total_shares` | `u64` | `0` |
| `outcome` | `Option<Outcome>` | `None` |
| `report_outcome` (v0.5) | `Option<Outcome>` | `None` |
| `report_value_mm` (v0.5) | `u32` | `0` |
| `report_observed_until` (v0.5) | `i64` | `0` |
| `report_raw_data_hash` (v0.5) | `[u8; 32]` | zeros |
| `last_report_nonce` (v0.5) | `u64` | `0` |
| `proposed_at` (v0.5) | `i64` | `0` |
| `dispute_deadline` | `i64` | `0` |
| `disputer` (v0.5) | `Pubkey` | `Pubkey::default()` |
| `disputed_at` (v0.5) | `i64` | `0` |
| `bump`, `yes_mint_bump`, `no_mint_bump`, `lp_mint_bump`, `vault_bump`, `pool_yes_bump`, `pool_no_bump` | `u8` | canonical bumps |
| `bond_escrow_bump` (v0.5) | `u8` | `0`; set by `dispute` |

`fallback_sources` is removed. The **parameters** of a market are: `market_id`, `resort`, `threshold_mm`,
`window_start`, `window_end`, `source_id`, `rules_hash`, `metric`, `opening_p_bps`, `low_confidence`,
`fee_bps`, `protocol_fee_share_bps`, `dispute_window`, `dispute_bond` and the seven creation bumps. No
instruction changes them after `create_market` (§8 invariant 11).

#### `init_config(args: InitConfigArgs)`
`InitConfigArgs { fee_bps: u16, protocol_fee_share_bps: u16, oracle_signers: Vec<Pubkey>, threshold: u8, dispute_window: i64, dispute_bond: u64 }` (v0.5: `protocol_fee_share_bps` added)

Accounts: `admin` (signer, writable, pays rent), `config` (init, `["config"]`), `fee_vault` (init, token
account `["fees"]`, mint = `usdc_mint`, owner = `config`), `usdc_mint`, `program` (this program),
`program_data` (this program's ProgramData account of the BPF Upgradeable Loader), `token_program`,
`system_program`.

Checks:
1. `program_data` is this program's ProgramData account (else the transaction fails) and its upgrade
   authority is `Some(admin)`; a different or no upgrade authority → `Unauthorized`.
   Tests must load the program as upgradeable with a known upgrade authority.
2. `usdc_mint` is a classic SPL Token mint (else the transaction fails) with `decimals == 6` and
   `freeze_authority == None` (else `InvalidMint`). Mint authority is not checked. Reason: a freeze key
   could freeze a market vault and block `merge_set` for everyone, breaking §4 "exits must always be
   possible". The powUSD creation script in `scripts/` must create the mint without a freeze authority.
3. (v0.5) `MIN_FEE_BPS ≤ fee_bps ≤ MAX_FEE_BPS`: below → `FeeTooLow`, above → `FeeTooHigh`. `0` is no
   longer valid.
4. (v0.5) `protocol_fee_share_bps ≤ MAX_PROTOCOL_FEE_SHARE_BPS` (else `ProtocolShareTooHigh`). `0` is valid.
5. `oracle_signers`: `1 ≤ len ≤ 5`, all distinct, none equal to `Pubkey::default()`
   (else `InvalidOracleSigners`).
6. `1 ≤ threshold ≤ len(oracle_signers)` (else `InvalidThreshold`). The deploy uses 2-of-3; the program
   does not force `m ≥ 2`.
7. `0 < dispute_window ≤ MAX_DISPUTE_WINDOW` (else `InvalidDisputeWindow`).
8. `dispute_bond > 0` (else `InvalidDisputeBond`).
9. Only once: a second call fails because `config` already exists.

Effects: `Config` as in the layout table; `fee_vault` exists with balance 0.

#### `set_paused(paused: bool)`
Accounts: `admin` (signer), `config` (writable, `has_one = admin`, else `Unauthorized`).
Idempotent: setting the current value succeeds. Effect: `Config.paused = paused`; nothing else changes.
Works while paused. Admin, fee and oracle-signer update instructions are deferred (§7.2). (v0.12: the
dispute-window update is `set_dispute_window`, §7.7.)

#### `create_market(args: CreateMarketArgs)`
`CreateMarketArgs { market_id: u64, resort: String, threshold_mm: u32, window_start: i64, window_end: i64, source_id: u16, rules_hash: [u8; 32], metric: Metric, opening_p_bps: u16, low_confidence: bool }` (v0.5: `source_id` and `rules_hash` replace `primary_source` and `fallback_sources`)

Accounts: `admin` (signer, writable, pays rent), `config` (writable, `has_one = admin`), `market` (init,
`["market", args.market_id LE]`), `yes_mint` / `no_mint` / `lp_mint` (init, seeds §7), `vault` (init,
`["vault", market]`, mint = `usdc_mint`), `pool_yes` (init, mint = `yes_mint`), `pool_no` (init,
mint = `no_mint`), `usdc_mint` (must equal `Config.usdc_mint`, else the transaction fails),
`token_program`, `system_program`.

Checks (`now` = `Clock::unix_timestamp`):
1. Signer is `Config.admin` (else `Unauthorized`).
2. `!Config.paused` (else `Paused`).
3. `market_id == Config.next_market_id` (else `InvalidMarketId`). An already-used id fails anyway because
   the market account exists; tests accept any failure for that case, and expect `InvalidMarketId` for
   an id greater than `next_market_id`.
4. `1 ≤ resort.len() ≤ 32` bytes (else `InvalidResort`).
5. `threshold_mm > 0` (else `InvalidSnowThreshold`).
6. `window_start < window_end` and `window_end > now` (else `InvalidWindow`). `window_start` may be in
   the past (the human approval covers this).
7. (v0.5) `rules_hash != [0; 32]` (else `InvalidSources`). Any `source_id` value is accepted; the program
   cannot check that the hash matches the rules text (§6.2, data-verifier).
8. `3_000 ≤ opening_p_bps ≤ 7_000` (else `InvalidOpeningPrice`).

Effects:
- `Market` as in the layout table; `Config.next_market_id += 1` (checked).
- YES, NO, LP mints: decimals 6, mint authority = market PDA, no freeze authority, supply 0.
- `vault`, `pool_yes`, `pool_no`: owner = market PDA, balance 0. (The LP account that holds the locked
  `MIN_LIQUIDITY` shares is created by `seed_liquidity`.)

#### `mint_set(amount: u64)`
Accounts: `user` (signer), `config` (`["config"]`), `market`, `yes_mint`, `no_mint`, `vault` (all writable
where changed, PDAs of this market), `user_usdc` (mint = `Config.usdc_mint`, owner = `user`), `user_yes`
(mint = `yes_mint`), `user_no` (mint = `no_mint`), `token_program`. The owner of `user_yes` / `user_no`
is not checked.

Checks:
1. `amount > 0` (else `ZeroAmount`).
2. `!Config.paused` (else `Paused`).
3. `Market.status ∈ {Created, Trading}` (else `InvalidState`). The clock is not checked: status is the gate.
4. Not enough USDC → the transaction fails (SPL Token error).

Effects: `amount` USDC `user_usdc → vault`; `amount` YES minted to `user_yes` and `amount` NO minted to
`user_no` (signed by the market PDA). The `Market` account is unchanged.

#### `merge_set(amount: u64)`
Accounts: `user` (signer), `market`, `yes_mint`, `no_mint`, `vault` (PDAs of this market), `user_yes`
(mint = `yes_mint`, owner = `user`), `user_no` (mint = `no_mint`, owner = `user`), `user_usdc`
(mint = `Market`'s vault mint, i.e. `Config.usdc_mint`; owner not checked), `token_program`.

Checks:
1. `amount > 0` (else `ZeroAmount`).
2. `Market.status != Finalized` (else `InvalidState`). **Not** blocked by pause. (After finalisation,
   pairs are turned into USDC with `redeem`.)
3. Not enough YES or NO → the transaction fails (SPL Token error).

Effects: burn `amount` YES from `user_yes` and `amount` NO from `user_no` (authority `user`); transfer
`amount` USDC `vault → user_usdc` (signed by the market PDA). The `Market` account is unchanged.

**Invariants after every instruction of this step:** §8 invariants 1 and 2 (vault balance = YES supply = NO
supply for each market, when nobody acts outside the program). `Config.next_market_id` equals the number
of markets created.

### 7.2 Deferred instruction-level checks (do not lose)

| Check | Instruction | Step | Error |
|---|---|---|---|
| `fee_bps ≤ MAX_FEE_BPS` at init | `init_config` | **v0.3 done** | `FeeTooHigh` |
| `fee_bps ≥ MIN_FEE_BPS`, protocol share cap at init | `init_config` | **v0.5 done (§7.1)** | `FeeTooLow` / `ProtocolShareTooHigh` |
| `3_000 ≤ opening_p_bps ≤ 7_000` | `create_market` | **v0.3 done** | `InvalidOpeningPrice` |
| Fee bounds (`MIN_FEE_BPS ≤ fee ≤ MAX_FEE_BPS`) and protocol-share cap on any future update | `set_fee` (not yet specified) | later | `FeeTooLow` / `FeeTooHigh` / `ProtocolShareTooHigh` |
| Admin-only, status `Created`, `p = Market.opening_p_bps` (never an arg); sets `Trading` | `seed_liquidity` | **v0.4 done (§7.3)** | `Unauthorized` / `InvalidState` |
| `shares ≥ min_shares`, `add_yes ≤ max_yes_in`, `add_no ≤ max_no_in` | `add_liquidity` | **v0.4 done (§7.3)** | `SlippageExceeded` |
| `yes_out ≥ min_yes_out`, `no_out ≥ min_no_out` | `remove_liquidity` | **v0.4 done (§7.3)** | `SlippageExceeded` |
| `out ≥ min_out` | `buy` | **v0.4 done (§7.3)** | `SlippageExceeded` |
| `tokens_in ≤ max_in` | `sell` | **v0.4 done (§7.3)** | `SlippageExceeded` |
| Trades use `Market.fee_bps`; status `Trading`, `now < window_end`, not paused | `buy` / `sell` | **v0.4 done (§7.3)** | `InvalidState` / `Paused` |
| Fee split with `Market.protocol_fee_share_bps`; protocol part to the treasury | `buy` / `sell` | **v0.5 done (§7.3)** | — |
| Resolution: propose, dispute, arbitration, finalize, no-data void, redeem, treasury withdrawal | §7.4 | **v0.5 done (§7.4)** | §7.4 |
| `remove_liquidity` in `Proposed`, `Disputed`, `Finalized` | `remove_liquidity` | **v0.5: now reachable, tested in this step** | — |
| Ruling timeout: settle a dispute the admin did not rule on in 7 days (v0.6: VOID, bond back; v0.13: proposed outcome, bond to treasury); `admin_resolve` refused after it | `void_stale_dispute` / `admin_resolve` | **v0.6, changed v0.13 (§7.5)** | `RulingTimeoutNotReached` / `RulingTimeoutPassed` |
| Admin rotation and oracle-signer updates | not yet specified | later | — |
| Dispute-bond update: admin-only, `amount > 0`, new markets only | `set_dispute_bond` | **v0.13 (§7.8)** | `Unauthorized` / `InvalidDisputeBond` |
| Dispute-window update: admin-only, `0 < seconds ≤ MAX_DISPUTE_WINDOW`, new markets only | `set_dispute_window` | **v0.12 (§7.7)** | `Unauthorized` / `InvalidDisputeWindow` |
| Rent recovery: closing finished markets and empty bond escrows | not yet specified | later | — |
| Token labels: admin-only, mint must be this market's YES/NO/LP PDA for `kind`, metadata PDA and Metaplex program pinned, length and URI-prefix checks | `set_market_token_metadata` | **v0.10 (§7.6)** | `Unauthorized` / `InvalidTokenMetadata` |

Later-step notes from the v0.3 audit (one line each, do not lose):
- **Rent recovery:** a close instruction for finished markets is later; it must not allow account revival (closed accounts cannot be reused or re-initialised in the same or a later transaction). It must also cover the bond escrow (v0.5) and never close a vault that still owes payouts.
- **Admin rotation:** `Config.admin` does not follow the upgrade authority automatically; moving the upgrade authority to Squads (§10) must also move `Config.admin`.
- **Time maths:** later sums such as `window_end + 72h` and `now + dispute_window` must be checked (`MathError` on overflow). **Done in v0.5 (§7.4).**
- **Minting YES/NO:** every future instruction that mints YES or NO must take in exactly the same amount of USDC into the vault, because pause cannot stop `merge_set`. (v0.5 `buy` mints `amount_in − protocol_fee` sets against exactly that much USDC into the vault.)
- **Locked LP:** the account that holds the locked `MIN_LIQUIDITY` LP shares must be a program PDA (no one can sign for it). **Done in v0.4:** `lp_locked` (§7, §7.3); any future close instruction must never close or move it.
- **`merge_set` USDC pin:** `merge_set` pins `user_usdc` via the vault's mint (no `Config` account); any future vault close or migration path must re-check this, or store `usdc_mint` in `Market`. (v0.5 `redeem` uses the same pin.)

### 7.3 Instructions: liquidity and trading (v0.4, `buy` / `sell` updated in v0.5)

This step adds exactly five instructions: `seed_liquidity`, `add_liquidity`, `remove_liquidity`, `buy`,
`sell`. No resolution. (`lp_locked` has no stored bump: no instruction after `seed_liquidity` reads it.)

**Common rules**
- All §7.1 common rules apply unchanged: classic SPL Token only; account-validation failures (wrong PDA
  seeds or bump, wrong account owner, wrong mint, wrong token-account owner, wrong token program, missing
  signature, account already initialised, insufficient token balance) assert only "the transaction
  fails"; custom errors are matched by name; all arithmetic is checked (`MathError`); no events; the
  program never creates user token accounts (the client does).
- **Reserves come from `Market.y` / `Market.n` / `Market.total_shares` only**, never from the balance of
  `pool_yes`, `pool_no`, `vault` or the LP mint supply (§3).
- Pure math is called exactly as defined in §3 and `math.rs`; the instruction never re-implements it. Its
  `fee_bps` input is always `Market.fee_bps` (as `u64`), never `Config.fee_bps`; its `protocol_share_bps`
  input (v0.5) is always `Market.protocol_fee_share_bps` (as `u64`).
- **Check order:** the "quote" check, the slippage check and the `k` check of each instruction run only
  after all its earlier numbered checks pass. Example: `buy` on an unseeded market (`Created`, reserves 0)
  fails with `InvalidState`, not `QuoteFailed`. Among the earlier checks, the §7.1 rule holds: when several
  are broken at once, which error is reported is unspecified.
- **Any `None` from a pure quote function → `QuoteFailed`**, except where a check below names a more
  specific error first (`ZeroAmount`; `AmountTooSmall` in `seed_liquidity`).
- **`k` check (defence in depth)** in `add_liquidity`, `buy` and `sell`: with `k_old = y · n` and
  `k_new = y_new · n_new` (u128, from the stored reserves before and after), require `k_new ≥ k_old`, else
  `MathError`. With a correct `math.rs` this is unreachable; integration tests do not try to trigger it.
- Every mint, burn and transfer is signed by the market PDA (`["market", market_id LE]`, `Market.bump`),
  except movements out of a user account, which the user signs. A token movement of 0 may be skipped or
  done; tests check balances only.
- "Accounts:" lists the order of the instruction's accounts. As in §7.1: PDAs of this market use the
  §7 seeds and the bumps stored in `Market`; mints have mint authority = market PDA; `vault`, `pool_yes`,
  `pool_no` and `lp_locked` have owner = market PDA. `vault` mint = `Config.usdc_mint`; `pool_yes`
  mint = `yes_mint`; `pool_no` mint = `no_mint`. (`remove_liquidity` takes neither `config` nor `vault`.)
  `fee_vault` (v0.5) = PDA `["fees"]` with bump `Config.fee_vault_bump`, mint = `Config.usdc_mint`,
  owner = `config`.
- Destination accounts whose owner is "not checked" may be any account with the right mint, with one
  exception: an LP destination (`admin_lp`, `user_lp`) must not be owned by the market PDA (below).
  Passing `pool_yes`, `pool_no` or the vault as a destination is not checked; it only donates to the
  pool or vault. Then the balance equalities in this section become `≥` (`pool_yes ≥ Market.y`,
  `pool_no ≥ Market.n`, `vault ≥` YES / NO supply), and §8 invariants 1 and 2 still hold.

**`Side` (new type, instruction argument only, not stored):** `enum Side { Yes, No }`, borsh one byte,
`Yes = 0`, `No = 1`. Any other byte fails to deserialise (the transaction fails). Notation below: for
`side = Yes`, the *side reserve* is `Market.y`, the *other reserve* is `Market.n`, the *side mint* is
`yes_mint`, the *side pool* is `pool_yes`, the *other pool* is `pool_no`; for `side = No` swap them all.

**Constants used** (both already exist)

| Name | Value |
|---|---|
| `BPS` | 10_000 (`math.rs`) |
| `MIN_LIQUIDITY` | 1_000 LP base units (`math.rs`, §3.3) |

**Errors (added to `PowError`, appended after `InvalidSources`, so earlier error numbers do not change)**
- `AmountTooSmall`: `seed_liquidity` with `0 < amount ≤ MIN_LIQUIDITY`.
- `QuoteFailed`: a pure quote function returned `None` (the amount is too small to give a non-zero
  result, too large for the pool, or out of range), as listed per instruction below.

Existing errors used in this step: `Unauthorized`, `Paused`, `InvalidState`, `ZeroAmount`, `MathError`,
and `SlippageExceeded` (first used here).

#### `seed_liquidity(amount: u64)`
Accounts: `admin` (signer, writable, pays rent), `config` (`["config"]`, `has_one = admin`, else
`Unauthorized`), `market` (writable), `yes_mint`, `no_mint`, `lp_mint`, `vault`, `pool_yes`, `pool_no`
(all writable, PDAs of this market), `lp_locked` (init, `["lp_locked", market]`, token account,
mint = `lp_mint`, owner = market PDA; `admin` pays rent), `admin_usdc` (mint = `Config.usdc_mint`,
owner = `admin`), `admin_yes` (mint = `yes_mint`), `admin_no` (mint = `no_mint`), `admin_lp`
(mint = `lp_mint`; must not be owned by the market PDA, so `lp_locked` cannot be passed, else the
transaction fails), `token_program`, `system_program`. Otherwise the owner of `admin_yes` / `admin_no` /
`admin_lp` is not checked.

Checks (`now` = `Clock::unix_timestamp`):
1. `amount > 0` (else `ZeroAmount`).
2. Signer is `Config.admin` (else `Unauthorized`).
3. `!Config.paused` (else `Paused`).
4. `Market.status == Created` and `now < window_end` (else `InvalidState`). A second seed of the same
   market fails anyway because `lp_locked` already exists; tests accept any failure for that case and
   test `InvalidState` with a `Created` market whose `window_end` has passed (warp the clock).
5. `amount > MIN_LIQUIDITY` (else `AmountTooSmall`).
6. Quote: `seed_reserves(amount, Market.opening_p_bps)` is `Some((y, n, yes_returned, no_returned))`
   (else `QuoteFailed`; unreachable given checks 1 and 5 and `3_000 ≤ opening_p_bps ≤ 7_000`).
7. Not enough USDC in `admin_usdc` → the transaction fails (SPL Token error).

Effects:
- `amount` USDC `admin_usdc → vault` (admin signs).
- Mint `amount` YES: `y` to `pool_yes`, `yes_returned` to `admin_yes`. Mint `amount` NO: `n` to `pool_no`,
  `no_returned` to `admin_no`. (Either returned part may be 0: for `p ≥ 5000`, `no_returned = 0`; for
  `p < 5000`, `yes_returned = 0`.)
- Mint `MIN_LIQUIDITY` LP to `lp_locked` and `amount − MIN_LIQUIDITY` LP to `admin_lp`.
- `Market.y = y`, `Market.n = n`, `Market.total_shares = amount`, `Market.status = Trading`. Nothing else
  in `Market` changes.
- Resulting balances (no outside donations): `vault = YES supply = NO supply` increased by `amount`;
  `pool_yes = y`, `pool_no = n`; LP supply `= amount`; `lp_locked = MIN_LIQUIDITY`.

#### `add_liquidity(amount: u64, min_shares: u64, max_yes_in: u64, max_no_in: u64)`
Accounts: `user` (signer), `config` (`["config"]`), `market` (writable), `yes_mint`, `no_mint`,
`lp_mint`, `vault`, `pool_yes`, `pool_no` (all writable, PDAs of this market), `user_usdc`
(mint = `Config.usdc_mint`, owner = `user`), `user_yes` (mint = `yes_mint`), `user_no`
(mint = `no_mint`), `user_lp` (mint = `lp_mint`; must **not** be owned by the market PDA, so
`lp_locked` cannot be passed, else the transaction fails), `token_program`. Anyone may call it.
Otherwise the owner of `user_yes` / `user_no` / `user_lp` is not checked.

Checks:
1. `amount > 0` (else `ZeroAmount`).
2. `!Config.paused` (else `Paused`).
3. `Market.status == Trading` and `now < window_end` (else `InvalidState`).
4. Quote: `quote_add_liquidity(amount, Market.y, Market.n, Market.total_shares)` is `Some(q)` (else
   `QuoteFailed`, e.g. `shares` would be 0).
5. `q.shares ≥ min_shares` (else `SlippageExceeded`). `min_shares = 0` disables the guard.
6. `q.add_yes ≤ max_yes_in` and `q.add_no ≤ max_no_in` (else `SlippageExceeded`). `u64::MAX` disables
   each guard. The client sets all three guards (5 and 6) from its pre-trade quote (§3.3, §8 invariant 5).
7. `k` check (`y_new = y + q.add_yes`, `n_new = n + q.add_no`; else `MathError`).
8. Not enough USDC in `user_usdc` → the transaction fails (SPL Token error).

Effects:
- `amount` USDC `user_usdc → vault` (user signs).
- Mint `amount` YES: `q.add_yes` to `pool_yes`, `q.yes_returned` to `user_yes`. Mint `amount` NO:
  `q.add_no` to `pool_no`, `q.no_returned` to `user_no`.
- Mint `q.shares` LP to `user_lp`.
- `Market.y += q.add_yes`, `Market.n += q.add_no`, `Market.total_shares += q.shares` (checked). Status
  unchanged.
- Resulting balances (no outside donations): `vault`, YES supply and NO supply each `+ amount`;
  `pool_yes = Market.y`, `pool_no = Market.n`; LP supply `= Market.total_shares`.

#### `remove_liquidity(shares: u64, min_yes_out: u64, min_no_out: u64)`
Accounts: `user` (signer), `market` (writable), `yes_mint`, `no_mint`, `lp_mint` (PDAs of this market;
`lp_mint` writable), `pool_yes`, `pool_no` (writable, PDAs of this market), `user_lp` (mint = `lp_mint`,
owner = `user`), `user_yes` (mint = `yes_mint`), `user_no` (mint = `no_mint`), `token_program`. No
`config` and no `vault`: this instruction is **not** blocked by pause, and moves no USDC. The owner of
`user_yes` / `user_no` is not checked.

Checks:
1. `shares > 0` (else `ZeroAmount`).
2. `Market.status != Created` (else `InvalidState`). Allowed in `Trading`, `Proposed`, `Disputed` and
   `Finalized` (LPs need their YES/NO to `merge_set` or `redeem`), also while paused and after
   `window_end`. The clock is not checked. (v0.5: all four statuses are reachable and tested.)
3. Quote: `quote_remove_liquidity(shares, Market.y, Market.n, Market.total_shares)` is `Some(q)` (else
   `QuoteFailed`: `shares > total_shares − MIN_LIQUIDITY`, or both outputs would be 0).
4. `q.yes_out ≥ min_yes_out` and `q.no_out ≥ min_no_out` (else `SlippageExceeded`). Zero disables a guard.
5. Not enough LP in `user_lp` → the transaction fails (SPL Token error).

Effects:
- Burn `shares` LP from `user_lp` (user signs).
- Transfer `q.yes_out` YES `pool_yes → user_yes` and `q.no_out` NO `pool_no → user_no` (market PDA signs).
- `Market.y −= q.yes_out`, `Market.n −= q.no_out`, `Market.total_shares −= shares`. Status unchanged.
  Both reserves stay `> 0` and `total_shares ≥ MIN_LIQUIDITY` (guaranteed by §3.3 step 1). `k` decreases;
  no `k` check here.
- No USDC moves; vault, YES supply and NO supply are unchanged. The client may add `merge_set` in the
  same transaction to turn matching pairs into USDC (or `redeem` once `Finalized`).

#### `buy(side: Side, amount_in: u64, min_out: u64)` (updated in v0.5)
Accounts: `user` (signer), `config` (`["config"]`), `market` (writable), `yes_mint`, `no_mint`, `vault`,
`pool_yes`, `pool_no` (all writable, PDAs of this market), `fee_vault` (v0.5, writable), `user_usdc`
(mint = `Config.usdc_mint`, owner = `user`), `user_outcome` (mint = the side mint), `token_program`. The
owner of `user_outcome` is not checked.

Checks:
1. `amount_in > 0` (else `ZeroAmount`).
2. `!Config.paused` (else `Paused`).
3. `Market.status == Trading` and `now < window_end` (else `InvalidState`). A proposal moves the status
   to `Proposed` (§5.2), so this also blocks trading once a proposal exists.
4. Quote (v0.5): `quote_buy_split(amount_in, side reserve, other reserve, Market.fee_bps,
   Market.protocol_fee_share_bps)` is `Some(q)` (else `QuoteFailed`, e.g. `out` would be 0).
5. `q.out ≥ min_out` (else `SlippageExceeded`). `min_out = 0` disables the guard.
6. `k` check (else `MathError`).
7. Not enough USDC in `user_usdc` → the transaction fails (SPL Token error).

Effects, in this order:
1. `q.protocol_fee` USDC `user_usdc → fee_vault` (user signs; skipped or done when 0).
2. `amount_in − q.protocol_fee` USDC `user_usdc → vault` (user signs).
3. Mint `amount_in − q.protocol_fee` YES to `pool_yes` and the same amount of NO to `pool_no`.
4. Transfer `q.out` of the side token `side pool → user_outcome`.
5. Side reserve `= q.new_reserve_bought`, other reserve `= q.new_reserve_other`. `total_shares` and
   status unchanged.

Resulting balances (no outside donations), shown for `side = Yes`, `pf = q.protocol_fee`:
`pool_yes = y + amount_in − pf − out = new_reserve_bought = Market.y`; `pool_no = n + amount_in − pf =
new_reserve_other = Market.n`; vault, YES supply and NO supply each `+ (amount_in − pf)`; `fee_vault + pf`;
user `+ out` YES, `− amount_in` USDC.

#### `sell(side: Side, amount_out: u64, max_in: u64)` (updated in v0.5)
The user receives exactly `amount_out` USDC and pays at most `max_in` of the side token.

Accounts: `user` (signer), `config` (`["config"]`), `market` (writable), `yes_mint`, `no_mint`, `vault`,
`pool_yes`, `pool_no` (all writable, PDAs of this market), `fee_vault` (v0.5, writable), `user_usdc`
(mint = `Config.usdc_mint`; owner not checked), `user_outcome` (mint = the side mint, owner = `user`),
`token_program`. (Same order as `buy`; the owner check moves to the account the user pays from.)

Checks:
1. `amount_out > 0` (else `ZeroAmount`).
2. `!Config.paused` (else `Paused`).
3. `Market.status == Trading` and `now < window_end` (else `InvalidState`).
4. Quote (v0.5): `quote_sell_split(amount_out, side reserve, other reserve, Market.fee_bps,
   Market.protocol_fee_share_bps)` is `Some(q)` (else `QuoteFailed`, e.g. `r_gross ≥` the other reserve).
5. `q.tokens_in ≤ max_in` (else `SlippageExceeded`).
6. `k` check (else `MathError`).
7. Not enough side tokens in `user_outcome` → the transaction fails (SPL Token error).

Effects, in this order (the net form of §3.4):
1. Transfer `q.tokens_in` of the side token `user_outcome → side pool` (user signs).
2. Burn `amount_out + q.protocol_fee` YES from `pool_yes` and the same amount of NO from `pool_no`
   (market PDA signs).
3. Transfer `amount_out` USDC `vault → user_usdc` (market PDA signs).
4. Transfer `q.protocol_fee` USDC `vault → fee_vault` (market PDA signs; skipped or done when 0).
5. Side reserve `= q.new_reserve_sold`, other reserve `= q.new_reserve_other`. `total_shares` and status
   unchanged.

Resulting balances (no outside donations), shown for `side = Yes`, `r = amount_out`, `pf = q.protocol_fee`:
`pool_yes = y + tokens_in − r − pf = y2 + lp_fee = new_reserve_sold = Market.y`;
`pool_no = n − r − pf = n1 + lp_fee = new_reserve_other = Market.n`; vault, YES supply and NO supply each
`− (r + pf)`; `fee_vault + pf`; user `− tokens_in` YES, `+ r` USDC.

**Invariants after every instruction of this step:** §8 invariants 1, 2, 3, 5, 9, 10 and 12. In addition:
- When nobody acts outside the program **and no pool or vault account is passed as a destination**:
  `pool_yes == Market.y`, `pool_no == Market.n`, and `vault ==` YES supply `==` NO supply. Otherwise
  `pool_yes ≥ Market.y`, `pool_no ≥ Market.n`, `vault ≥ max(YES supply, NO supply)`.
- LP supply `== Market.total_shares` when nobody acts outside the program (a holder burning their own LP
  directly can only make the supply smaller, which leaves the remaining shares worth more).
- `lp_locked ≥ MIN_LIQUIDITY` always from seeding on, and its balance never decreases. It is
  `== MIN_LIQUIDITY` when nobody acts outside the program (anyone can SPL-transfer LP into it; that is a
  gift to the pool).

### 7.4 Instructions: resolution, payouts, treasury (v0.5)

This step adds exactly seven instructions: `propose_resolution`, `dispute`, `admin_resolve`, `finalize`,
`void_market`, `redeem`, `withdraw_treasury`. It also changes `init_config`, `create_market` (§7.1),
`buy` and `sell` (§7.3), and the `Config` / `Market` layouts (§7.1).

**Common rules**
- All §7.1 and §7.3 common rules apply (classic SPL Token only; account-validation failures assert only
  "the transaction fails"; errors matched by name; checked arithmetic → `MathError`; no events; no
  balance-based accounting; the program never creates user token accounts).
- **None of these seven instructions is blocked by pause**, and none reads `Config.paused`.
- None of them changes `Market.y`, `Market.n`, `Market.total_shares` or any market parameter (§7.1).
- `bond_escrow` = PDA `["bond", market]`, token account, mint = `Config.usdc_mint`, owner = market PDA.
  After `dispute` it is checked with the bump `Market.bond_escrow_bump`.
- `fee_vault` as in §7.3.
- `instructions_sysvar` must be the instructions sysvar (`Sysvar1nstructions1111111111111111111111111`),
  else the transaction fails.
- Report verification (`verify_report`, shared helper, used only by `propose_resolution`) = all of §5.1:
  field checks in the order of the §5.1 table, then the signature check. Passing a report of any length
  other than 175 bytes fails to deserialise (the argument is `[u8; 175]`).

**New types**
- `Outcome` (exists): borsh `Yes = 0`, `No = 1`, `Void = 2`; used as the `admin_resolve` argument. Any
  other byte fails to deserialise.

**Constants (new)**

| Name | Value |
|---|---|
| `REPORT_LEN` | 175 |
| `REPORT_DOMAIN_TAG` | `b"POW_MARKETS_RPT1"` (16 bytes) |
| `NO_DATA_TIMEOUT` | 259_200 s (72 h) |
| `BOND_ESCROW_SEED` | `b"bond"` |

**Errors (appended after `QuoteFailed`, in this order, so earlier error numbers do not change)**
- `FeeTooLow`: `init_config` with `fee_bps < MIN_FEE_BPS`.
- `ProtocolShareTooHigh`: `init_config` with `protocol_fee_share_bps > MAX_PROTOCOL_FEE_SHARE_BPS`.
- `ReportMismatch`: the report's domain tag, program ID, market address or `market_id` is not this market's.
- `WrongSource`: the report's `source_id` or `rules_hash` differs from the market's.
- `InvalidReport`: outcome byte `> 2`, or `observed_until > now`.
- `StaleReport`: `nonce ≤ Market.last_report_nonce`.
- `OutcomeNotAllowed`: the outcome rules of §5.2 fail (YES below threshold or with
  `observed_until ≤ window_start`; NO with `value_mm ≥ threshold_mm` or `observed_until < window_end`; VOID
  in a report), or `admin_resolve(No)` before `window_end`.
- `InvalidSignatureInstruction`: a malformed or non-matching ed25519 instruction before ours (§5.1).
- `UnknownSigner`: an ed25519 signer that is not a configured oracle signer.
- `NotEnoughSigners`: fewer distinct configured signers than `Config.threshold`.
- `DisputeWindowClosed`: `dispute` at `now ≥ dispute_deadline`.
- `DisputeWindowOpen`: `finalize` at `now < dispute_deadline`.
- `TooEarly`: `void_market` at `now < window_end + NO_DATA_TIMEOUT`.
- `ReportTooLate`: `propose_resolution` at `now ≥ window_end + NO_DATA_TIMEOUT` (audit L-1).
- `UnexpectedInstruction`: `propose_resolution` with an earlier top-level instruction in the same
  transaction that is neither ed25519 nor Compute Budget, or called by CPI (audit L-2).

#### `propose_resolution(report: [u8; 175])`
Accounts: `proposer` (signer; anyone), `config` (`["config"]`), `market` (writable), `instructions_sysvar`.

Checks (`now` = `Clock::unix_timestamp`):
1. `Market.status == Trading` (else `InvalidState`).
2. `now < window_end + NO_DATA_TIMEOUT` (checked sum, else `MathError`; at or after it → `ReportTooLate`).
   Applies to every outcome.
3. Report fields per §5.1, in table order (`ReportMismatch`, `WrongSource`, `InvalidReport`, `StaleReport`).
4. Outcome rules per §5.2: YES needs `value_mm ≥ threshold_mm` and `observed_until > window_start`; NO
   needs `value_mm < threshold_mm` and `observed_until ≥ window_end`; VOID is never allowed (else
   `OutcomeNotAllowed`).
5. Instruction context per §5.1 (else `UnexpectedInstruction`): called at top level (stack height 1),
   and every top-level instruction at a lower index is an ed25519 or Compute Budget instruction.
6. Signatures per §5.1 (`InvalidSignatureInstruction`, `UnknownSigner`, `NotEnoughSigners`).
7. `dispute_deadline = now + Market.dispute_window` fits in i64 (else `MathError`).

Effects: `status = Proposed`; `report_outcome = Some(outcome)`; `report_value_mm`, `report_observed_until`,
`report_raw_data_hash` from the report; `last_report_nonce = nonce`; `proposed_at = now`;
`dispute_deadline` as in check 5. No tokens move.

#### `dispute()`
Accounts: `disputer` (signer, writable, pays rent), `config` (`["config"]`), `market` (writable),
`bond_escrow` (writable, address = PDA `["bond", market]`; **not** an Anchor `init` account), `usdc_mint`
(must equal `Config.usdc_mint`), `disputer_usdc` (mint = `Config.usdc_mint`, owner = `disputer`),
`token_program`, `system_program`.

The escrow is created **inside the handler, after checks 1–2**, so that a second dispute fails with
`InvalidState` (not an "account already in use" error). Creation, signed by the escrow PDA seeds:
if the address holds 0 lamports, create it (system `create_account`, rent-exempt for a token account,
owner = SPL Token); if someone already sent lamports to the address, top it up to the rent-exempt
minimum, then `allocate` and `assign` it to SPL Token (as Anchor's `init` does). Then initialise it as a
token account with mint = `usdc_mint` and owner = market PDA. The disputer pays all rent.

Checks:
1. `Market.status == Proposed` (else `InvalidState`). A second dispute fails with `InvalidState` (and the
   escrow already exists).
2. `now < Market.dispute_deadline` (else `DisputeWindowClosed`).
3. Not enough USDC → the transaction fails (SPL Token error).

Effects: `Market.dispute_bond` USDC `disputer_usdc → bond_escrow` (disputer signs); `status = Disputed`;
`disputer = disputer key`; `disputed_at = now`; `bond_escrow_bump` = canonical bump. Anyone may dispute,
including the proposer or the admin.

#### `admin_resolve(outcome: Outcome)`
Accounts: `admin` (signer), `config` (`["config"]`, `has_one = admin`, else `Unauthorized`), `market`
(writable), `bond_escrow` (writable), `fee_vault` (writable), `disputer_usdc` (writable, mint =
`Config.usdc_mint`, owner = `Market.disputer`, else the transaction fails), `token_program`.
`disputer_usdc` is required even when the bond goes to the treasury. (If the disputer closed their USDC
account, anyone can create one for them first.)

Checks:
1. Signer is `Config.admin` (else `Unauthorized`).
2. `Market.status == Disputed` (else `InvalidState`).
3. (v0.6) `ruling_deadline = Market.disputed_at + RULING_TIMEOUT` (checked, else `MathError`);
   `now ≤ ruling_deadline` (else `RulingTimeoutPassed`). At exactly `ruling_deadline` the admin may still
   rule. Applies to every outcome.
4. `outcome == No` requires `now ≥ window_end` (else `OutcomeNotAllowed`). YES and VOID are allowed at
   any time up to the ruling deadline.

Effects:
- If `Some(outcome) == Market.report_outcome`: `Market.dispute_bond` USDC `bond_escrow → fee_vault`
  (forfeited). Otherwise: `Market.dispute_bond` USDC `bond_escrow → disputer_usdc` (returned). Market PDA
  signs.
- `outcome = Some(outcome)`, `status = Finalized`. Report fields stay as proposed (history).

#### `finalize()`
Accounts: `market` (writable). No signer is required besides the fee payer.

Checks:
1. `Market.status == Proposed` (else `InvalidState`). A `Disputed` market cannot be finalised.
2. `now ≥ Market.dispute_deadline` (else `DisputeWindowOpen`).

Effects: `outcome = report_outcome`, `status = Finalized`. No tokens move.

#### `void_market()`
Accounts: `caller` (signer; anyone), `market` (writable).

Checks:
1. `Market.status ∈ {Created, Trading}` (else `InvalidState`).
2. `now ≥ window_end + NO_DATA_TIMEOUT` (checked sum, else `MathError`; too early → `TooEarly`).

Effects: `outcome = Some(Void)`, `status = Finalized`. No tokens move. The admin has no other way to void.

#### `redeem(yes_amount: u64, no_amount: u64)`
Accounts: `user` (signer), `market`, `yes_mint`, `no_mint`, `vault` (writable, PDAs of this market),
`user_yes` (mint = `yes_mint`, owner = `user`), `user_no` (mint = `no_mint`, owner = `user`), `user_usdc`
(mint = the vault's mint; owner not checked), `token_program`. Both `user_yes` and `user_no` must be
passed even when one amount is 0.

Checks:
1. `yes_amount > 0 || no_amount > 0` (else `ZeroAmount`).
2. `Market.status == Finalized` (else `InvalidState`).
3. Not enough YES or NO → the transaction fails (SPL Token error).

Effects:
- Burn `yes_amount` YES from `user_yes` and `no_amount` NO from `user_no` (user signs).
- `payout` = YES: `yes_amount`; NO: `no_amount`; VOID: `floor(yes_amount / 2) + floor(no_amount / 2)`.
- Transfer `payout` USDC `vault → user_usdc` (market PDA signs; skipped or done when 0).
- Redeeming twice is impossible because the tokens are burned. `Market` is unchanged.

#### `withdraw_treasury(amount: u64)`
Accounts: `admin` (signer), `config` (`["config"]`, `has_one = admin`, else `Unauthorized`), `fee_vault`
(writable), `destination` (mint = `Config.usdc_mint`; owner not checked), `token_program`.

Checks:
1. `amount > 0` (else `ZeroAmount`).
2. Signer is `Config.admin` (else `Unauthorized`).
3. Not enough USDC in `fee_vault` → the transaction fails (SPL Token error).

Effects: `amount` USDC `fee_vault → destination`, signed by the Config PDA (`["config"]`, `Config.bump`).
Pending dispute bonds are never in the fee vault, so they cannot be withdrawn.

**Test changes required by v0.5 (the spec changed; these are not weakenings)**
- `init_config` now takes `protocol_fee_share_bps`, and `fee_bps = 0` (or any value below 50) now fails
  with `FeeTooLow`. Integration tests that initialise with `fee_bps = 0` must use a valid fee (≥ 50); the
  v0.3 test "fee 0 is valid at init" becomes "fee 49 fails with `FeeTooLow`, fee 50 succeeds". Pure math
  tests with `fee_bps = 0` stay unchanged (the pure functions still accept 0).
- v0.4 `buy` / `sell` tests that assert exact amounts may initialise with `protocol_fee_share_bps = 0` to
  keep their numbers (then the split quotes equal the old quotes); new tests cover share 2_500 and 5_000.
- `create_market` takes `source_id` and `rules_hash` instead of `primary_source` / `fallback_sources`;
  the old fallback tests (`InvalidSources` for duplicates) are replaced by "all-zero `rules_hash` fails
  with `InvalidSources`".
- `buy` and `sell` take the new `fee_vault` account after `pool_no`.

**Invariants after every instruction of this step:** all of §8.

### 7.5 Instruction: ruling timeout (v0.6; effect and accounts changed in v0.13)

This step adds exactly one instruction, `void_stale_dispute`, and changes `admin_resolve` (§7.4, new
check 3). No account layout changes: it uses the existing `Market.disputed_at`, `Market.report_outcome`,
`Market.dispute_bond` and `Market.bond_escrow_bump`.

(v0.13) The instruction keeps its name (historical; the discriminator, keeper allowlist and indexer
history stay unchanged) and takes no arguments, but no longer voids: the proposed result stands and the
bond is forfeited to the treasury, exactly as an upholding `admin_resolve`. v0.6 voided the market and
returned the bond to the disputer. `disputer_usdc` is removed from its accounts and `fee_vault` added.

**Common rules:** all §7.4 common rules apply. `void_stale_dispute` is **not** blocked by pause and does not
read `Config.paused`. It does not change `Market.y`, `Market.n`, `Market.total_shares`, any market
parameter or any report field, and moves no vault USDC and no outcome tokens.

**Constants (new, `constants.rs`)**

| Name | Value |
|---|---|
| `RULING_TIMEOUT` | `i64 = 604_800` s (7 days) |

**Errors (appended after `UnexpectedInstruction`, in this order, so earlier error numbers do not change)**
- `RulingTimeoutNotReached`: `void_stale_dispute` at `now ≤ disputed_at + RULING_TIMEOUT`.
- `RulingTimeoutPassed`: `admin_resolve` at `now > disputed_at + RULING_TIMEOUT`.

Existing errors used: `InvalidState`, `MathError`.

#### `void_stale_dispute()`
Accounts (v0.13): `caller` (signer; anyone), `config` (`["config"]`), `market` (writable), `bond_escrow`
(writable, PDA `["bond", market]` with bump `Market.bond_escrow_bump`, mint = `Config.usdc_mint`, owner =
market PDA), `fee_vault` (writable, PDA `["fees"]` with bump `Config.fee_vault_bump`, mint =
`Config.usdc_mint`, owner = Config PDA), `token_program`. (Same as `admin_resolve` without the admin
signer and without `disputer_usdc`. v0.6 took `disputer_usdc` instead of `fee_vault`.)

Checks (`now` = `Clock::unix_timestamp`):
1. `Market.status == Disputed` (else `InvalidState`). So it fails in `Created`, `Trading`, `Proposed` and
   `Finalized` (whatever the outcome, including a market already settled by `void_market`,
   `admin_resolve` or an earlier `void_stale_dispute`).
2. `ruling_deadline = Market.disputed_at + RULING_TIMEOUT` (checked, else `MathError`); `now >
   ruling_deadline` (else `RulingTimeoutNotReached`). At exactly `ruling_deadline` it fails.
3. (v0.13) `Market.report_outcome` is `Some` (else `InvalidState`). Always true in `Disputed`, since a
   dispute needs a proposal; kept as an explicit guard.

Effects (v0.13):
- `Market.dispute_bond` USDC `bond_escrow → fee_vault` (forfeited to the treasury), market PDA signs. The
  amount is the market's own `dispute_bond` (copied at creation), so a bond posted before a
  `set_dispute_bond` change (§7.8) settles at the amount actually posted. The escrow is then handled
  exactly as after `admin_resolve`: it stays open with balance 0 (plus any donations), and is not closed
  (rent recovery is later, §7.2).
- `outcome = Market.report_outcome` (YES or NO, never VOID), `status = Finalized`. Report fields,
  `disputer` and `disputed_at` stay as they are (history). Holders then use the existing `redeem` (§2).
- After it, `admin_resolve` fails with `InvalidState` (status is no longer `Disputed`), as does a second
  `void_stale_dispute`.
- (v0.6 to v0.12, replaced) The bond went `bond_escrow → disputer_usdc` in full and `outcome = Some(Void)`.

**Test changes required by v0.6 (the spec changed; these are not weakenings)**
- `admin_resolve` takes no new account and keeps its argument; only the new check 3 is added.
- `tests/integration/admin_resolve.rs`
  `admin_resolve_works_while_paused_and_at_any_time_after_the_deadline` warps to
  `dispute_deadline + 30 days` and expects success; under v0.6 that is past the ruling deadline. It becomes
  "works while paused, after the dispute deadline, up to and including `disputed_at + RULING_TIMEOUT`",
  plus a new test that `disputed_at + RULING_TIMEOUT + 1` fails with `RulingTimeoutPassed`.
- `tests/integration/resolution_sequences.rs`: the `admin_resolve` model must add `RulingTimeoutPassed`
  to its expected errors when `now > disputed_at + RULING_TIMEOUT`, and `settle()` for a `Disputed`
  market must use `void_stale_dispute` (under v0.6: bond back to the disputer; changed in v0.13, see below) when the clock is already past
  the ruling deadline; random warps can reach that point. A `void_stale_dispute` action should be added to
  the sequence.
- Any other test that warps more than 7 days past `disputed_at` before calling `admin_resolve`.

**Test changes required by v0.13 (the spec changed; these are not weakenings)**
- `tests/integration/void_stale_dispute.rs`: tests that expected `outcome == Void`, the bond in the
  disputer's account and a VOID `redeem` now expect `outcome == report_outcome` (both a proposed YES and a
  proposed NO), the bond in `fee_vault` (escrow 0, disputer unchanged), and a normal winner `redeem`. The
  account list changes (`fee_vault` in, `disputer_usdc` out); a wrong `fee_vault` fails. Keep: works while
  paused, fails at exactly `ruling_deadline`, fails twice, fails in every other status, moves no vault USDC
  or outcome tokens. Add: a bond posted under an older `Config.dispute_bond` is forfeited at
  `Market.dispute_bond`, not the current config value.
- `tests/integration/resolution_sequences.rs`: `settle()` past the ruling deadline now expects the
  proposed outcome and the bond to the treasury; the bond-conservation and treasury checks count it as a
  forfeit.

**Invariants after every instruction of this step:** all of §8.

### 7.6 Token labels (v0.10)

**Why.** Wallets show our tokens as "?" / "unknown token", and unnamed tokens moving in and out of a
wallet scare users (v0.10). Classic SPL Token mints carry no name; wallets read it from the
**Metaplex Token Metadata** account of the mint. This step gives every YES, NO and LP mint (and powUSD,
off-program) such an account.

This step adds exactly one instruction, `set_market_token_metadata`. **No existing instruction changes**
(accounts, arguments, checks and effects of all §7.1–§7.5 instructions are unchanged; in particular
`create_market` is not changed). No `Config` or `Market` layout change; no migration.

**Common rules**
- All §7.4 common rules apply (account-validation failures assert only "the transaction fails"; custom
  errors matched by name; no events).
- **Not blocked by pause** and does not read `Config.paused`. **Allowed in every market status**,
  including `Finalized` (labels are cosmetic and must be fixable at any time).
- It changes **no** account of this program (`Config`, `Market`), no token account, no mint (supply,
  decimals, authorities), no vault, reserve or share count. The only accounts it changes are the Metaplex
  metadata account of the given mint and the admin's lamports (rent and Metaplex's fee). §8 invariants
  1–14 are untouched; new invariant 15.
- Classic SPL Token only. The Token-2022 metadata extension is **not** used (§9).

**Constants (new, `constants.rs`)**

| Name | Value |
|---|---|
| `TOKEN_METADATA_PROGRAM_ID` | `metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s` (Metaplex Token Metadata) |
| `MAX_TOKEN_NAME_LEN` | 32 bytes (UTF-8; Metaplex limit) |
| `MAX_TOKEN_SYMBOL_LEN` | 10 bytes (UTF-8; Metaplex limit) |
| `MAX_TOKEN_URI_LEN` | 200 bytes (Metaplex limit) |
| `TOKEN_URI_PREFIX` | `b"https://pow.markets/brand/tokens/"` (33 bytes) |

**New types**
- `TokenKind`: borsh `Yes = 0`, `No = 1`, `Lp = 2`. Any other byte fails to deserialise.
- `SetTokenMetadataArgs { kind: TokenKind, name: String, symbol: String, uri: String }`.

**Errors (appended after `RulingTimeoutPassed`, so earlier error numbers do not change)**
- `InvalidTokenMetadata`: `name`, `symbol` or `uri` empty or longer than its limit, or `uri` does not
  start with `TOKEN_URI_PREFIX` followed by a plain file name (check 2).

Existing errors used: `Unauthorized`.

#### `set_market_token_metadata(args: SetTokenMetadataArgs)`
Accounts, in this order:
1. `admin` (signer, writable; pays the metadata account's rent and Metaplex's creation fee)
2. `config` (`["config"]`, `has_one = admin`, else `Unauthorized`)
3. `market` (`["market", Market.market_id LE]` with `Market.bump`; read-only; signs the CPI as mint and
   update authority)
4. `mint` (must be **exactly** this market's PDA for `args.kind`: `["yes", market]` with
   `Market.yes_mint_bump`, `["no", market]` with `Market.no_mint_bump`, or `["lp", market]` with
   `Market.lp_mint_bump`; any other account, including another market's mint or this market's mint of a
   different kind, makes the transaction fail)
5. `metadata` (writable; must equal the PDA `["metadata", TOKEN_METADATA_PROGRAM_ID, mint]` derived
   under `TOKEN_METADATA_PROGRAM_ID`, else the transaction fails)
6. `token_metadata_program` (address = `TOKEN_METADATA_PROGRAM_ID`, else the transaction fails)
7. `system_program`

Only `admin` and `metadata` are writable; `config`, `market` and `mint` are read-only.
No rent sysvar (it is optional for `CreateMetadataAccountV3`) and no token program. The CPI may be
hand-built or use `anchor_spl::metadata`; either way the rent account is omitted (`rent: None`).

Checks:
1. Signer is `Config.admin` (else `Unauthorized`).
2. `1 ≤ name.len() ≤ 32`, `1 ≤ symbol.len() ≤ 10`, `1 ≤ uri.len() ≤ 200` (bytes), `uri` starts with
   `TOKEN_URI_PREFIX` (byte comparison, case-sensitive), and the rest of `uri` after the prefix is
   **non-empty**, uses only the bytes `A–Z a–z 0–9 . _ -`, and does not contain `..` (else
   `InvalidTokenMetadata`). So the shortest valid `uri` is 34 bytes. The prefix ends with `/`, so
   look-alike hosts such as `https://pow.markets.example.com/` are refused, and the file-name rule refuses
   `/`, `\`, `?`, `#`, `%` and `..`, so the label can only name a file directly inside `/brand/tokens/`.
   Reason: an admin mistake or a stolen admin key cannot point our labels at an arbitrary site's, or an
   arbitrary pow.markets page's, image or text. The content of `name` and `symbol` is not checked beyond
   length.
3. Account checks 3–7 above (transaction fails).

Effects (the market PDA signs every CPI with seeds `["market", market_id LE, Market.bump]`):
- **If `metadata` holds no data** (data length 0; it may already hold lamports): CPI Metaplex
  `CreateMetadataAccountV3` with accounts `metadata`, `mint`, mint authority = `market`, payer = `admin`,
  update authority = `market`, `system_program`, and data `DataV2 { name, symbol, uri,
  seller_fee_basis_points: 0, creators: None, collection: None, uses: None }`, `is_mutable: true`,
  `collection_details: None`. Metaplex records the token standard as **Fungible** (decimals 6, no master
  edition; not an NFT).
- **Otherwise:** CPI Metaplex `UpdateMetadataAccountV2` with accounts `metadata`, update authority =
  `market`, and `data: Some(DataV2 { …same fixed fields as above, new name/symbol/uri })`,
  `new_update_authority: None`, `primary_sale_happened: None`, `is_mutable: Some(true)`.
- Calling it again with the same values succeeds (idempotent apart from the fee). Changing a label is
  just another call.
- Cost: the admin pays the **rent-exempt minimum of the metadata account plus Metaplex's own creation
  fee** on the first call per mint (Metaplex sets both; not a program constant), and only the
  transaction fee on later calls. Updates never return the rent.

**Authorities.** Mint authority of YES/NO/LP is the market PDA (§7), so only this program can create the
metadata account. Its update authority is also the market PDA, so labels can only change through this
instruction, which requires `Config.admin`. A future admin rotation (§7.2) therefore carries over with no
metadata change. (Metaplex lets its own "seed authority" create a metadata account for a mint that has
none; it then sets update authority = the mint authority, i.e. the market PDA, and `is_mutable = true`,
so the update branch above still works.)

**Failure modes**
- Not the admin → `Unauthorized`. Bad lengths or URI → `InvalidTokenMetadata`.
- Wrong mint for `kind`, a mint of another market, wrong metadata address, wrong Metaplex program ID →
  the transaction fails (nothing changes).
- Admin short of SOL for rent and fee → the transaction fails.
- The Metaplex program is not loaded (a local test without the fixture) → the transaction fails.
- The JSON file at `uri` is missing or wrong → wallets still show the on-chain name and symbol, just no
  picture. Nothing on-chain depends on the file.
- Labels never affect money: a wrong label is fixed by calling again; no rollback is needed.

**Admin tool (off-chain, no program change)**
- `create_market` is **not** changed. The admin tool sends the three label instructions (YES, NO, LP) in
  their own transaction right after the market's create and seed transactions confirm (with a Compute
  Budget instruction). A combined transaction only fits for short names, so the tool does not try it. If
  the label transaction fails, the market stands and the tool prints the retry command.
- **Backfill:** after the v0.10 program upgrade, the existing devnet markets 0, 1 and 2 get their labels
  with the same instruction (an admin tool command, run by the operator with approval).
- **Naming convention:**
  - `name` (≤ 32 bytes): `"{resort} {SIDE} · {cm}cm {Mon D}"`, e.g. `"Kurodake YES · 20cm Dec 5"`, with
    `SIDE` = `YES` / `NO` / `LP`, `cm` = `threshold_mm / 10` as in the question, and the date = the
    last day of the window: the local date of `window_end − 1 s` in the rules' time zone (so a window
    ending at 00:00 on Dec 7 is labelled "Dec 6"). If over 32 bytes: first drop the date
    (`" {Mon D}"`), then shorten the resort name (cut at a character boundary) until it fits. Bytes are
    counted in UTF-8 (`·` is 2 bytes).
  - `symbol`: `"POW-YES"`, `"POW-NO"`, `"POW-LP"`.
  - `uri`: `https://pow.markets/brand/tokens/<mint base58>.json`.
- **powUSD** (no program involvement): an admin script in `scripts/` signs with the powUSD mint-authority
  key (`keys/powusd-mint-authority.json`) and calls Metaplex `CreateMetadataAccountV3` directly (or
  `UpdateMetadataAccountV2` when the label already exists, update authority unchanged) with name
  `"powUSD"`, symbol `"powUSD"`, uri `https://pow.markets/brand/tokens/powusd.json`, the same fixed
  fields, `is_mutable: true`, update authority = that key. Run only by the operator, with approval. It does not add a freeze authority (§7.1 check 2 is unaffected).

**Off-chain JSON (served by the web app at `https://pow.markets/brand/tokens/<mint base58>.json` and
`…/powusd.json`; Metaplex fungible standard)**

```json
{
  "name": "Kurodake YES · 20cm Dec 5",
  "symbol": "POW-YES",
  "description": "YES share in pow.markets market #12: Will Kurodake get ≥ 20 cm of fresh snow between … ? Pays 1 powUSD if YES. Devnet test token, no real value.",
  "image": "https://pow.markets/brand/tokens/yes.png",
  "external_url": "https://pow.markets/m/?id=12",
  "attributes": [
    { "trait_type": "Market id", "value": "12" },
    { "trait_type": "Resort", "value": "Kurodake" },
    { "trait_type": "Side", "value": "YES" }
  ]
}
```

- Required keys: `name`, `symbol` (both equal to the on-chain values), `description`, `image`,
  `external_url`. `attributes` is optional; when present it holds exactly `Market id`, `Resort` and
  `Side` (`YES` / `NO` / `LP`), all string values. powUSD has no `attributes`.
- `image` is always under `https://pow.markets/brand/tokens/`: `yes.png`, `no.png`, `lp.png`,
  `powusd.png` (square PNG, at least 256×256). `external_url` is the market's page (powUSD: the home page).
- Descriptions always say "Devnet test token, no real value" while on devnet.
- Files are static, like market logos (docs/webapp.md §1.7): the admin tool writes
  `app/public/brand/tokens/<mint base58>.json` for each of the three mints of a new market; the file is
  committed and the app rebuilt. Until then wallets show the on-chain name and symbol without a picture.
  The web server serves them with `Content-Type: application/json` and `Access-Control-Allow-Origin: *`
  so wallets can read them. The four images are committed once. A fresh devnet deploy has new mints, so
  old files are removed then (as with logos). docs/webapp.md gets a pointer to this section in its next
  docs pass.

**Tests (test-engineer)**
- The Metaplex Token Metadata program binary is loaded as a fixture at `TOKEN_METADATA_PROGRAM_ID`
  (dumped once by the operator through a script in `scripts/`; no development role touches devnet).
- Cover: create (empty metadata) for each `kind`; update (second call with new values); every status
  including `Finalized`; while paused; non-admin → `Unauthorized`; each length bound (0 and limit + 1
  fail, 1 and limit succeed) and a wrong prefix → `InvalidTokenMetadata`; wrong mint for `kind`, another
  market's mint, wrong metadata address, fake Metaplex program → fails; after the call the Metaplex
  account decodes with the given name/symbol/uri, update authority = market PDA, `is_mutable = true`,
  token standard Fungible; `Config`, `Market`, vault, pool accounts and mint supplies are byte-identical
  before and after (invariant 15).

**Invariants after every instruction of this step:** all of §8.

### 7.7 Admin: dispute window (v0.12)

**Why.** `Config.dispute_window` (the challenge window) was fixed at `init_config` (devnet 12 h) and nothing
could change it. The project wants 2 h for new devnet markets ("Yes, 2 hours", 2026-12-03).

This step adds exactly one instruction, `set_dispute_window`, and the program's first event,
`DisputeWindowSet`. **No existing instruction changes** (accounts, arguments, checks and effects of all
§7.1–§7.6 instructions are unchanged). No `Config` or `Market` layout change (the field exists since
v0.5); no migration; no new constant; no new error.

**Common rules**
- All §7.4 common rules apply (account-validation failures assert only "the transaction fails"; custom
  errors matched by name; checked arithmetic), **except** that this instruction emits one event.
- **Not blocked by pause** and does not read `Config.paused` (like `set_paused`). It reads no `Market`.
- It changes exactly one field of one account: `Config.dispute_window`. Every other `Config` byte, every
  `Market`, every token account and mint stay byte-identical. It moves no lamports except the transaction
  fee (no rent: the account size does not change).

**Constants and errors used (existing):** `MAX_DISPUTE_WINDOW` (604_800 s, §7.1), `Unauthorized`,
`InvalidDisputeWindow` (both §7.1). The error list is unchanged; `InvalidTokenMetadata` stays the last
error. (If implementation ever needs a new error, it is appended after `InvalidTokenMetadata`.)

**New event (`#[event]`, emitted with Anchor `emit!`, not `emit_cpi!`)**

```rust
#[event]
pub struct DisputeWindowSet {
    pub old_seconds: i64, // Config.dispute_window before the call
    pub new_seconds: i64, // the argument, = Config.dispute_window after the call
    pub admin: Pubkey,    // the signer (= Config.admin)
}
```

- Wire form: one program log line `Program data: <base64(data)>`, where `data` = 8-byte discriminator
  `sha256("event:DisputeWindowSet")[..8]` ‖ borsh(`old_seconds` i64 LE, `new_seconds` i64 LE, `admin`
  32 bytes): 56 bytes in total. Field order is as above and is part of the spec.
- Emitted exactly once per successful call, after `Config.dispute_window` is set, **including** calls
  where `seconds == old` (then `old_seconds == new_seconds`). A failed call changes nothing (the
  transaction is rolled back), and a failed transaction logs no `DisputeWindowSet` event.
- The event appears in the IDL (`events`). It is a record for people and indexers only: no instruction
  and no off-chain safety rule depends on it; `Config` stays the truth. Logs may be truncated by some RPC
  providers; that is accepted for an admin-only, rarely used instruction.

#### `set_dispute_window(seconds: i64)`
Accounts, in this order:
1. `admin` (signer; not writable, pays only the transaction fee)
2. `config` (writable, PDA `["config"]` with `Config.bump`, owned by this program, `has_one = admin`,
   else `Unauthorized`)

No system program, no token program, no market.

Checks:
1. Signer is `Config.admin` (else `Unauthorized`). A `config` that is not this program's `["config"]`
   PDA (another address, another owner, wrong discriminator) makes the transaction fail.
2. `0 < seconds ≤ MAX_DISPUTE_WINDOW` (else `InvalidDisputeWindow`): the same bound as `init_config`
   check 7 (§7.1). So 0 and negative values fail, 1 and 604_800 succeed, 604_801 fails.

Effects:
- `old = Config.dispute_window`; `Config.dispute_window = seconds`.
- `emit!(DisputeWindowSet { old_seconds: old, new_seconds: seconds, admin })`.
- Nothing else. Idempotent: setting the current value succeeds (and still emits the event).

**Scope of the change (rule).** Only `create_market` reads `Config.dispute_window`: it copies it into
`Market.dispute_window` (§7.1; `programs/pow_markets/src/instructions/create_market.rs`). `propose_resolution`
uses the market's copy, `dispute_deadline = now + Market.dispute_window` (§7.4 check 7;
`programs/pow_markets/src/instructions/propose_resolution.rs`), and `dispute` / `finalize` compare with
`Market.dispute_deadline`. Therefore:
- A new value applies **only to markets created after the call**.
- Every existing market keeps its own window in every status. A market `Trading` at the time of the call
  that is proposed later gets `dispute_deadline = proposed_at + its old window`. A market already
  `Proposed` keeps its `dispute_deadline`; a `Disputed` market is unaffected (the ruling deadline counts
  from `disputed_at`, §7.5).
- On devnet, markets 0..N created before the change keep 12 h (43_200 s), including any already
  `Proposed` or `Disputed`; markets created after it get 2 h (7_200 s).
- §8 invariant 11 is unchanged: `dispute_window` is a market parameter and never changes after
  `create_market`. New invariant 16 states the copy rule.

**Interactions (checked for v0.12)**
- **Ruling timeout, `void_stale_dispute` (§5.3, §7.5):** no interaction. `RULING_TIMEOUT` counts from
  `disputed_at`, not from the proposal or the window. A shorter window only means a dispute (if any) comes
  sooner. Open decision D1 (NO unreachable for long windows) is unaffected: it compares `window_end`
  with `disputed_at + RULING_TIMEOUT`.
- **No-data timeout (§5.4):** no interaction. `propose_resolution` must land before `window_end + 72 h`;
  the challenge window then runs from `proposed_at`, whatever its length.
- **Rules text (§6.2):** each market's rules text states `{dispute_window}` in seconds and its hash is
  stored on-chain. The create-market tool builds the text from `Config.dispute_window` "as the market
  will copy it" (docs/oracle.md §18.4 step 12), and the signers and `settle-manual` rebuild it from the
  market's own on-chain `dispute_window` (docs/oracle.md §18.5 step 8, §4.6). Existing markets keep their
  `43200` text and hash. **Race:** if `set_dispute_window` lands between create-market reading `Config`
  (step 12) and its `create_market` transaction (step 16), the market copies the new value while its
  rules hash states the old one; the rebuild check then refuses to sign it, so it can never be settled
  and goes VOID after 72 h. Operational rules (off-chain, no program change):
  - **Shared config-writer lock.** create-market (real runs) and the set-dispute-window tool take the
    same lock before they start and hold it until they finish; whichever comes second refuses to start.
    So `set_dispute_window` never runs during a create-market run, and two real create-market runs also
    exclude each other.
  - **Re-read before sending.** create-market re-reads `Config.dispute_window` just before it sends the
    `create_market` transaction (step 16) and refuses if it changed since step 12.
  - **Expected value and read-back** (see §5.5, "Combined compromise"): create-market refuses when
    `Config.dispute_window` differs from `disputeWindow` in `config/devnet.json` unless the owner passes
    an explicit flag, and after `create_market` it reads the market back and refuses to seed ("do not
    announce") if its `dispute_window` or `dispute_bond` differs from the rules text.
  - The lock is the guard against the race between our own tools; the re-read and the read-back also
    catch a change made outside them (another admin client or a stolen key).
- **Keeper and oracle timing (§6.6, §6.7, docs/services.md §2, docs/oracle.md §19):** no off-chain code
  assumes 12 h for timing. The keeper finalises when `now ≥ Market.dispute_deadline` (checked every
  2 minutes); the signer service and watcher read each market's `dispute_deadline`
  (`oracle/src/signer/service.ts`, `oracle/src/signer/watcher.ts`), as does the web app
  (`app/src/lib/status.ts`). How fast the keeper proposes is unchanged. What does change is how much time
  people have after a proposal: the operator's "tell the friends at once" step, the watcher's
  `proposal_mismatch` alert and the PowScout cross-check alert (docs/oracle.md §8, §13.1, §18.8) now have
  2 h for new markets; see the open risk in §5.5.
- **Web app (§6.8):** countdowns already use each market's `dispute_deadline`. Static text that says
  "12 hours" is listed for the web app (not changed by this spec); while old and new markets coexist,
  text should describe the window per market (its own `dispute_window`) or say "2 hours for new markets".

**Failure modes**
- Not the admin → `Unauthorized`. `seconds ≤ 0` or `> MAX_DISPUTE_WINDOW` → `InvalidDisputeWindow`.
- Wrong or forged `config` account, missing signature → the transaction fails. Nothing changes.
- A wrong but valid value (e.g. 1 s instead of 7_200 s) is accepted by the program; it only affects
  markets created afterwards, is visible in the event and in every new market's rules text, and is fixed
  by calling again before the next `create_market`. The admin script's dry run is the guard.
- A compromised admin key can set any valid value for future markets (§5.5).

**Admin script and devnet plan (off-chain)**
- After the v0.12 program upgrade on devnet (the operator, with approval), the operator
  runs a script in `scripts/` that calls `set_dispute_window(7200)` with the admin key: first a
  **dry run** that prints the cluster (devnet only; genesis-hash guard, never mainnet), the admin, the
  current `Config.dispute_window` and the new value, and stops; then, after approval, the real call,
  then it reads `Config` back and prints the `DisputeWindowSet` event. No market is changed; markets
  created afterwards copy 7_200 s. The script takes the shared config-writer lock (above) and, only after
  a successful change read back from `Config`, writes the new value to `disputeWindow` in
  `config/devnet.json`; it is the only writer of that key.
- Development roles never run it (they never touch keypairs or devnet).

**Tests (test-engineer)**
- Happy path: admin sets 7_200 → `Config.dispute_window == 7_200`; every other `Config` byte unchanged
  (compare the raw account data before and after, except bytes of `dispute_window`).
- Bounds: `0` → `InvalidDisputeWindow`; `-1` and `i64::MIN` → `InvalidDisputeWindow`; `1` succeeds;
  `MAX_DISPUTE_WINDOW` succeeds; `MAX_DISPUTE_WINDOW + 1` and `i64::MAX` → `InvalidDisputeWindow`.
- Non-admin signer (with a valid `config`) → `Unauthorized`. Admin key passed but not signing → fails.
- Forged `config`: an account at another address with the same data, or owned by another program → fails.
- Works while paused: with `Config.paused = true` the call succeeds and `paused` stays `true`.
- Idempotent: setting the current value succeeds and emits an event with `old_seconds == new_seconds`.
- Event bytes: the transaction logs contain exactly one `Program data:` line from this program; base64-decoded
  it equals `sha256("event:DisputeWindowSet")[..8] ‖ old i64 LE ‖ new i64 LE ‖ admin 32 bytes` (56 bytes).
  A failed call (any failure case above) leaves `Config` unchanged and logs no `DisputeWindowSet` event.
- Existing market keeps the old window: create market A (window W1), set W2 ≠ W1, then propose A →
  `A.dispute_deadline == proposed_at + W1`, `A.dispute_window == W1`; `dispute` at `deadline − 1` works
  and `finalize` at `deadline` works, both by W1. Also a market already `Proposed` before the call keeps
  its `dispute_deadline`.
- New market gets the new window: after the call, create market B → `B.dispute_window == W2`; propose B →
  `B.dispute_deadline == proposed_at + W2`.
- No other account changes: every `Market`, vault, pool, fee vault and mint is byte-identical before and
  after `set_dispute_window`.
- Fuzzer: when the Trident fuzzer is built (not yet in the repo; `trident-tests/` holds only a README),
  include `set_dispute_window` with random values (valid and invalid) and check invariants 11 and 16;
  until then the LiteSVM tests above cover them.

**Invariants after every instruction of this step:** all of §8.

### 7.8 Admin: dispute bond (v0.13)

**Why.** `Config.dispute_bond` was fixed at `init_config` (devnet 5 USDC) and nothing could change it.
With v0.13 a stale dispute forfeits the bond (§5.3, §7.5), and the project wants a larger deposit, 50 USDC,
for new devnet markets (2026-12-07). Modelled on §7.7.

This step adds exactly one instruction, `set_dispute_bond`, and one event, `DisputeBondSet`. No other
instruction changes in this section (the v0.13 change to `void_stale_dispute` is in §7.5). No `Config` or
`Market` layout change (the field exists since v0.5); no migration (in-place upgrade with live markets);
no new constant; no new error.

**Common rules:** as §7.7: all §7.4 common rules apply except that this instruction emits one event;
**not blocked by pause** and does not read `Config.paused`; reads no `Market`; changes exactly one field
of one account, `Config.dispute_bond`; every other `Config` byte, every `Market`, every token account and
mint stay byte-identical; no lamports move except the transaction fee.

**Errors used (existing):** `Unauthorized`, `InvalidDisputeBond` (both §7.1). The error list is unchanged.

**New event (`#[event]`, emitted with Anchor `emit!`)**

```rust
#[event]
pub struct DisputeBondSet {
    pub old_amount: u64, // Config.dispute_bond before the call
    pub new_amount: u64, // the argument, = Config.dispute_bond after the call
    pub admin: Pubkey,   // the signer (= Config.admin)
}
```

- Wire form: one `Program data:` log line, `data` = `sha256("event:DisputeBondSet")[..8]` ‖
  borsh(`old_amount` u64 LE, `new_amount` u64 LE, `admin` 32 bytes): 56 bytes. Field order is part of the
  spec.
- Emitted exactly once per successful call, including when `amount == old`. A failed call logs no
  `DisputeBondSet` event. Record only, as `DisputeWindowSet` (§7.7); `Config` stays the truth.

#### `set_dispute_bond(amount: u64)`
Accounts, in this order:
1. `admin` (signer; not writable, pays only the transaction fee)
2. `config` (writable, PDA `["config"]` with `Config.bump`, owned by this program, `has_one = admin`,
   else `Unauthorized`)

Checks:
1. Signer is `Config.admin` (else `Unauthorized`). A forged `config` makes the transaction fail.
2. `amount > 0` (else `InvalidDisputeBond`): the same rule as `init_config` check 8 (§7.1). No upper bound.

Effects:
- `old = Config.dispute_bond`; `Config.dispute_bond = amount`.
- `emit!(DisputeBondSet { old_amount: old, new_amount: amount, admin })`.
- Nothing else. Idempotent: setting the current value succeeds (and still emits the event).

**Scope of the change (rule).** Only `create_market` reads `Config.dispute_bond`: it copies it into
`Market.dispute_bond` (§7.1). `dispute` (amount posted), `admin_resolve` and `void_stale_dispute` (amount
paid out of the escrow) always use `Market.dispute_bond`. Therefore:
- A new value applies **only to markets created after the call**.
- Every existing market keeps its own bond in every status; a bond already posted, or posted later on an
  older market, is settled at the amount that market copied, never at the current config value.
- On devnet, after the v0.13 upgrade the admin runs `set_dispute_bond(50_000_000)` (50 USDC); markets
  created before keep 5 USDC (5_000_000), markets created after get 50 USDC.

**Interactions**
- **Rules text (§6.2):** each market's rules text states `{dispute_bond}` in base units from the
  market's own value, so old markets keep their `5000000` text and hash. The same race and operational
  rules as §7.7 apply: the set-dispute-bond tool takes the shared config-writer lock; create-market
  re-reads `Config.dispute_bond` before sending and refuses if it changed; after creation it reads the
  market back and refuses to seed if `dispute_bond` differs from the rules text (already in §5.5).
- **Ruling timeout and treasury (§7.5, §8 invariants 12, 13):** the forfeited amount is always
  `Market.dispute_bond`, so bond conservation per market holds across a change.
- **Web app and keeper:** any text or check that assumes 5 USDC must read the market's own
  `dispute_bond`; while old and new markets coexist the amount differs per market.

**Failure modes**
- Not the admin → `Unauthorized`. `amount == 0` → `InvalidDisputeBond`.
- Wrong or forged `config`, missing signature → the transaction fails. Nothing changes.
- A wrong but valid value (e.g. 50 USDC typed as 50_000_000_000) is accepted; it only affects markets
  created afterwards, is visible in the event and in every new market's rules text, and is fixed by
  calling again before the next `create_market`. The admin script's dry run (as §7.7: devnet guard, prints
  current and new value, stops; real call only after approval) is the guard.
- A compromised admin key can set a prohibitive bond for future markets (§5.5).

**Tests (test-engineer)**
- Happy path: admin sets 50_000_000 → `Config.dispute_bond == 50_000_000`; every other `Config` byte unchanged.
- Bounds: `0` → `InvalidDisputeBond`; `1` and `u64::MAX` succeed.
- Non-admin signer → `Unauthorized`; admin not signing → fails; forged `config` → fails.
- Works while paused; idempotent (event with `old_amount == new_amount`); event bytes as above (56 bytes);
  a failed call leaves `Config` unchanged and logs no event.
- Existing market keeps the old bond: create market A (bond B1), set B2 ≠ B1, then propose and dispute A →
  exactly B1 is posted; `admin_resolve` and `void_stale_dispute` on A move exactly B1.
- New market gets the new bond: after the call, create market B → `B.dispute_bond == B2`.
- No other account changes.

**Invariants after every instruction of this step:** all of §8.

## 8. Invariants (property-tested, fuzzed)

1. **Solvency:** until finalisation, `vault_usdc == outstanding_sets`, where `outstanding_sets` = YES supply
   = NO supply, after every program instruction. The fee split keeps this: a buy's protocol fee goes from
   the user straight to the treasury (it never enters the vault, and no sets are minted for it); a sell's
   protocol fee leaves the vault together with exactly as many burned sets. Actions outside the program
   can only make the vault *more* than covered: a direct USDC transfer into the vault, or a holder burning
   their own YES or NO with the SPL Token program. So the hard rule is
   `vault_usdc ≥ max(YES supply, NO supply)`, and equality holds when nobody does either (the fuzzer
   checks both cases). (v0.6) `void_stale_dispute` moves no vault USDC and no outcome tokens, so
   `vault_usdc == outstanding_sets` holds right after it, and invariant 4 takes over (v0.13: for the
   proposed outcome, YES or NO; VOID in v0.6 to v0.12).
2. YES supply == NO supply until finalisation, except after a holder's own direct burn (see 1), and the
   reserves are always covered by the pool token accounts (`pool_yes ≥ y`, `pool_no ≥ n`).
3. `k` is non-decreasing across `buy`, `sell` and `add_liquidity`, for every protocol share
   `0 ≤ s ≤ MAX_PROTOCOL_FEE_SHARE_BPS` (the LP part of the fee is `≥ 0`, §3.4). Resolution instructions
   never change `y`, `n` or `total_shares`.
4. After finalisation: `vault_usdc ≥ total redeemable value` at every point while users redeem. YES:
   `vault ≥ YES supply`; NO: `vault ≥ NO supply`; VOID: `vault ≥ floor((YES supply + NO supply) / 2)`,
   which covers every holder's `floor(yes/2) + floor(no/2)`. Each `redeem` pays at most the value of what
   it burns.
5. **No extraction.** (a) A single actor trading against the pool, with no other user acting in
   between, can never extract more USDC than they put in plus their winnings, by any sequence of
   operations. The fuzzer checks this with an attacker wallet that starts with a fixed balance. The
   protocol part of the fee leaves the pool for the treasury, which only makes the actor's result worse.
   (b) When a victim's `add_liquidity`, `buy` or `sell` has **all** its slippage guards set to its
   pre-trade quote, no attacker can sandwich it (trade before and after it) for a profit. (With a
   tolerance, the victim's worst case is roughly that tolerance; this part is guidance, not a test.)
   A constant-product pool cannot promise more than this with several users: a user who turns their
   guards off can be sandwiched. **The slippage guards are the only protection for other users, and the
   app must always set them** (from a fresh quote, with a small tolerance).
   (c) Guidance, not a test (v0.5): every buy and sell now pays at least 0.5% and at least 1 base unit
   (fee rounded up). So every round trip (buy then sell back, or the reverse) costs the actor money unless
   they own LP shares, and even then they never gain (the protocol part and rounding leave). A sandwich
   attacker pays the fee on both of their own legs; with fee 0 (allowed in v0.4) a sandwich against a
   victim with any tolerance cost the attacker nothing, and that case is now gone. The app's default
   slippage tolerance is 1%, adjustable by the user from 0.1% to 5% (v0.9, design decision; was 0.5%; no
   program change, docs/webapp.md §5.2). There is no fee-free way to swap: `mint_set` / `merge_set` are 1:1, and
   `add_liquidity` followed by `remove_liquidity` returns the pool's own ratio, rounded against the user.
6. **State machine:** no state transition outside §4; `Finalized` is terminal; `outcome` is `None` until
   `Finalized` and never changes afterwards (a market is finalised exactly once); `last_report_nonce` only
   increases and a report is accepted only with `≥ Config.threshold` distinct configured signers; a market
   finalised by `finalize` has `outcome == report_outcome`; `outcome == Some(Void)` without a dispute only
   through `void_market` at `now ≥ window_end + 72 h`; (v0.6) a disputed market is finalised only by
   `admin_resolve` at `now ≤ disputed_at + RULING_TIMEOUT` or by `void_stale_dispute` at
   `now > disputed_at + RULING_TIMEOUT`, never both (v0.13: a market finalised by `void_stale_dispute` has
   `outcome == report_outcome`, never VOID; v0.6 to v0.12 it was VOID), so the admin can never rule after the timeout; no report is ever accepted at
   `now ≥ window_end + 72 h` (`ReportTooLate`), so `propose_resolution` and `void_market` never both
   succeed for the same moment; every accepted YES report has `observed_until > window_start`; no
   accepted proposal shares its transaction with any earlier instruction other than ed25519 and Compute
   Budget, and none is made through CPI.
7. Rounding is always in favour of the pool or vault, never the caller (the protocol fee is rounded down,
   so rounding favours the pool over the treasury).
8. All arithmetic is checked (`checked_*` or u128). The program never panics on user input.
   The pure math (§3.0) returns `None` instead.
9. After seed, `total_shares ≥ MIN_LIQUIDITY`, `y > 0` and `n > 0` at all times.
10. Reserves per share (`y / total_shares` and `n / total_shares`) never decrease through
    `add_liquidity` or `remove_liquidity`, and an add followed by a remove of the same shares
    never returns more YES or NO than was put into the pool.
11. **Parameters immutable (v0.5):** the market parameters (§7.1 list) are byte-identical after every
    instruction following `create_market`.
12. **Treasury (v0.5, v0.13):** `fee_vault == Σ protocol fees from buy and sell + Σ forfeited bonds −
    Σ withdraw_treasury` when nobody transfers into it from outside (`≥` otherwise). Only `buy`, `sell`,
    `admin_resolve` (bond forfeited when upheld) and (v0.13) `void_stale_dispute` (bond always forfeited)
    add to it; only `withdraw_treasury` takes from it. Each forfeit adds exactly that market's
    `Market.dispute_bond`. (In v0.6 to v0.12 `void_stale_dispute` never touched it.)
13. **Bond escrow (v0.5, v0.6, v0.13):** it exists only after `dispute`; while `Disputed` it holds exactly
    `Market.dispute_bond` (`≥` with outside donations); after `admin_resolve` or `void_stale_dispute` it
    holds 0 (or only donations). The bond leaves exactly once, always exactly `Market.dispute_bond` (the
    value copied at creation, whatever `set_dispute_bond` calls followed): to the treasury
    (`admin_resolve` upholding the proposal, or (v0.13) `void_stale_dispute`) or in full to
    `Market.disputer`'s account (`admin_resolve` overturning it). (v0.6 to v0.12: `void_stale_dispute`
    returned it to the disputer.) Conservation: bond in = bond out, `Σ disputer refunds + Σ forfeits ==
    Σ bonds posted` over finalised disputed markets.
14. **Ruling timeout (v0.6, v0.13):** `admin_resolve` never succeeds at `now > disputed_at + RULING_TIMEOUT`, and
    `void_stale_dispute` never succeeds at `now ≤` it. A `Disputed` market can always be finalised by
    someone: by the admin up to the deadline, by anyone after it. (v0.13) After the deadline the result is
    always the proposed outcome: an unruled dispute never changes `outcome` and never returns the bond.
    This assumes the USDC mint has **no
    freeze authority** (a frozen `bond_escrow` would block both paths); `init_config` enforces it (§7.1
    check 2) and powUSD is created without one (§5.5).
15. **Labels are cosmetic (v0.10):** `set_market_token_metadata` leaves `Config`, every `Market`, every
    vault, pool, LP, bond-escrow and fee-vault token account, and every mint (supply, decimals,
    authorities) byte-identical; it changes only the Metaplex metadata account of the given mint and the
    admin's lamports. The metadata account of every YES/NO/LP mint, once it exists, has update authority =
    that market's PDA and `is_mutable = true`, and its `uri` starts with `TOKEN_URI_PREFIX`. No instruction
    reads a metadata account. (Integration-tested; the fuzzer may leave this instruction out when the
    Metaplex binary is not loaded.)
16. **Challenge window is per market (v0.12):** `0 < Config.dispute_window ≤ MAX_DISPUTE_WINDOW` at all
    times. Every market's `dispute_window` equals the value `Config.dispute_window` had when that market
    was created, and never changes afterwards (a case of invariant 11), whatever `set_dispute_window`
    calls follow. Whenever a market has a proposal, `dispute_deadline == proposed_at + Market.dispute_window`.
    `set_dispute_window` changes no account other than `Config` (and the fee payer's lamports), and within
    `Config` only `dispute_window`.
17. **Dispute bond is per market (v0.13):** `Config.dispute_bond > 0` at all times. Every market's
    `dispute_bond` equals the value `Config.dispute_bond` had when that market was created, and never
    changes afterwards (a case of invariant 11), whatever `set_dispute_bond` calls follow. `dispute`,
    `admin_resolve` and `void_stale_dispute` move exactly `Market.dispute_bond`. `set_dispute_bond`
    changes no account other than `Config` (and the fee payer's lamports), and within `Config` only
    `dispute_bond`.

## 9. Out of scope for v1
Order books, multi-outcome markets, Token-2022, upgradeable market parameters after creation (v0.12: this
includes changing the challenge window of an existing market; `set_dispute_window` affects new markets
only, §7.7; v0.13: likewise the dispute bond of an existing market, `set_dispute_bond` affects new markets
only, §7.8), a bond that scales with pool size (D2 option (b), not adopted in v0.13),
on-chain market proposals from SnowBot, mainnet, fallback sources (v0.9: beyond the one named backup of §1),
on-chain checks that a source or
station really is at the resort, reopening trading after a disputed early YES, on-chain enforcement of
the one-market-per-storm (200 km) rule (§6.5), on-chain region and coordinates (a proposal only, §6.5),
a threshold ladder (several thresholds for the same resort and window, §6.5), (v0.7) building the fee-payer
relay before the frontend, real alert channels and real station observation sources in the keeper (later
steps), coordinating keepers across several hosts. (The admin-never-rules
timeout, listed here in v0.5, is in scope since v0.6, §5.3.) (v0.8) Also out: the oracle disputing results
by itself (it only alerts), signers submitting transactions themselves (the keeper is the only submitter),
a depth-gain metric for depth-only resorts (an open option, docs/oracle.md §11.3), separate machines,
HSM/KMS keys and independently written parsers for the signers (mainnet items, §10), fetching any web page
not listed as a source in `oracle/sources.yaml`, headless browsers for JavaScript-only pages (pending owner
decision), getting around bot protection or `robots.txt`, any server access to snow-forecast.com (login,
fetch or stored credentials), and the pick inbox itself (designed in docs/oracle.md §13, built with the
scout). (v0.9) Also out: **automatic market opening** (plan only, docs/oracle.md §13.4); it needs a dedicated
market-creator authority separate from the admin key, a program change to `Config` and `create_market` to be
specified and approved in a later version. (v0.9) Also out, listed as a **possible future program change**: an on-chain maximum price-impact check on
`buy`/`sell` (today the app warns above 5% impact and blocks a single bet above 15%, UI only, docs/webapp.md §5.2a).
(v0.10) Also out, for token labels (§7.6): the Token-2022 metadata extension (we stay on classic SPL Token
with Metaplex Token Metadata), Metaplex Core, creators, collections, royalties and verified-creator flags,
storing images or JSON on-chain or on Arweave/IPFS, label instructions inside `create_market`, letting
anyone but the admin set labels, labels hosted anywhere but `https://pow.markets/brand/tokens/`, and
getting our tokens onto wallet or Jupiter "verified" token lists.
(updated 2026-12-03, see docs/oracle.md §18.4, §20, §20.9) The "depth-gain metric" item above is no longer out
of scope: it is adopted as rules v4 (§6.1). The "one-market-per-storm (200 km) rule" above now reads as the
2026-12-02 selection limits (§6.5); they stay off-chain. Out of scope for depth gain: hourly or 6-hourly sums;
settling-compensated or modelled new snow; bridging a missing anchor with a two-day rise; mixing two stations
within a day or averaging stations; intraday early YES; depth from resort report pages without a reading
series; the `Metric::DepthGain` program label (next program upgrade). (updated 2026-12-03, see docs/pricing.md §11.12) Out of scope for pricing: per-model factor
correction; separate tables per lead time beyond the same-day ×1.2; 1-day and 5+-day windows; reading model
run times; a replay command from saved raw bodies; automatic monthly refits or committed tables; the pricing
tool reading the chain or creating markets; showing odds on the web app.

## 10. Mainnet gate (not before all of these)
- [ ] All invariants pass under fuzzing (Trident, 24 h+).
- [ ] A full devnet season with friends, with no unresolved incident.
- [ ] Independent human audit of the program.
- [ ] Upgrade authority and admin moved to a Squads multisig.
- [ ] Caps per market and per wallet.
- [ ] A fresh program ID for mainnet (oracle reports are bound to the program ID, §5.1).
- [ ] Check the real mainnet collateral mint's freeze authority. `init_config` rejects any mint that has
  one (§7.1 check 2), because a freeze could lock the vault and the bond escrow (§5.5, §8 invariant 14).
  If the chosen mint has a freeze authority, this needs a design decision and a spec change first.
- [ ] Decision D1 (§5.5). (D2 decided in v0.13: option (c), §5.5.)
- [ ] (v0.8) Oracle separation (docs/oracle.md §6.6): each signer on its own machine, run by a different
  operator in a different cloud account; keys in an HSM or KMS; different network paths, DNS resolvers and
  RPC providers; at least one independently written parser; an authenticated channel between submitter and
  signers; alerts that reach a person, with a backup.
- [ ] (v0.8) A paid Open-Meteo API plan (commercial licence) for the scout; the free tier is non-commercial
  only (docs/oracle.md §13).
- Devnet (not a mainnet item, noted here so it is not lost): the program still uses Anchor's placeholder
  ID. The fresh v0.5 devnet deployment gets its own program ID and keypair, created and deployed only by
  the operator with approval (§5.5).
- [x] A decision on the "admin never rules on a dispute" risk (§5.5): decided in v0.6, ruling timeout (§5.3, §7.5).

---

## Changelog

### v0.13 (approved 2026-12-07) — program change: one instruction changed, one new instruction
- **Product decision (§5.3, §5.4, §5.5): an undecided challenge no longer voids the market.** Until now, if a challenged result was not decided within 7 days, anyone could make the market VOID (each share paid 50¢) and the challenger got the deposit back. Now, after those 7 days, the proposed result stands, exactly as if it had been upheld, and the deposit goes to the treasury. This closes the risk that someone holding the losing side could challenge a correct result while nobody was around to decide, and get 50¢ per losing share for free. Open decision D2 is decided as option (c). What remains: a correct challenge that is never decided also loses, so challenges still need someone to decide them within 7 days (alerts on every challenge and at day 5 stay).
- **Product decision (§5.3, §7.8): the challenge deposit can be changed, and goes up to 50 USDC on devnet.** A new admin-only step, `set_dispute_bond`, sets the deposit for markets opened afterwards. Each market keeps the deposit it was opened with, so markets opened before the change keep 5 USDC and a deposit already paid is always settled at what was paid.
- **§6.2 (rules text):** new markets carry a new "disputes" line saying the challenge is reviewed and decided, and that after 7 days without a decision the proposed result stands and the deposit goes to the treasury. Older markets keep their old line; the checkers and the web accept either line. The rules version labels (v2, v3, v4) do not change. Note: the program change also applies to older markets, so a stale challenge on an older market settles under the new rule even though its text describes the old one.
- **§7.5 (technical):** `void_stale_dispute` keeps its name (historical) and takes no arguments; it now finalises with the proposed outcome and moves the bond to the fee vault. Its accounts change: `fee_vault` added, `disputer_usdc` removed. One new guard (a proposal must exist; always true). Not blocked by pause; moves no vault USDC or outcome tokens.
- **§7.8 (technical):** `set_dispute_bond(amount)`: admin only, amount above 0 (existing error `InvalidDisputeBond`), works while paused, same value twice is fine, writes a public record `DisputeBondSet` (old, new, who). No new error messages, no stored layout changes, in-place upgrade with live markets.
- **§8:** invariants 1, 6, 12, 13 and 14 updated (the treasury also receives stale-challenge deposits; a stale challenge never changes the result); new invariant 17 (each market keeps its own deposit).
- **§4, §5.1, §6.6, §7.1, §7.2, §9, §10:** gate table, keeper note, fee vault and Config notes, to-do list, out-of-scope list and mainnet gate updated to match.
- **Operations:** after the program upgrade on devnet, the operator runs `set_dispute_bond(50_000_000)` (dry run first, then the real call after approval, under the shared config-writer lock).

### v0.12 (approved 2026-12-03) — program change: one new instruction, first event
- **Product decision (§5.2, §7.7): the challenge window can be changed.** Until now the time friends have to challenge a result was fixed at setup (12 hours on devnet). The admin can now change it with one new admin-only step, `set_dispute_window`. Your decision: 2 hours for new devnet markets ("Yes, 2 hours").
- **Product decision (§5.2, §7.7, §8 invariant 16): only new markets change.** A market keeps the challenge window it was created with, forever. The devnet markets that exist today keep 12 hours, also if a result is already proposed or challenged; markets opened after the change get 2 hours. Each market's written rules already state its window.
- **§7.7 (technical):** the new step works even while paused, accepts 1 second up to 7 days (the same limit as at setup), changes nothing else, and writes a public record (`DisputeWindowSet`: old value, new value, who) every time, the program's first such record. No stored layout changes, no new error messages, no migration.
- **§5.5 (stated plainly):** a stolen admin key could also set a very short window for future markets; it was already able to re-decide any market. New open risk: 2 hours is short, especially for results proposed at night, while one person holds 2 of the 3 result keys on devnet; you accepted this. Mitigations are alerts and posting every result to the friends at once; the window can be lengthened again for later markets.
- **§5.5 (worst case, stated plainly):** if someone gets the admin key **and** two result keys (on devnet these all sit with one operator and one server), they could set the window for new markets to 1 second and then post a wrong result that nobody can realistically challenge in time. Older markets are not affected. Safety checks being built now: the market-creation tool refuses if the window is not the value we wrote down (unless you explicitly override), and it checks each new market before putting money in and says "do not announce" if anything differs. Still open for your decision: a hard minimum window in the program (for example 1 hour) and an alert whenever the window is changed.
- **§7.7 (operations):** after the program upgrade, the operator sets 2 hours (7200 seconds) with a script: a dry run first, then the real change after your OK; only then does it write the new value down as the expected one. The window-change tool and the market-creation tool share one lock, so they never run at the same time; as a side effect, two market creations also can no longer run at the same time. Market creation also re-checks the window just before it creates the market and stops if it changed (otherwise the market's rules text could state the wrong window and it could never be settled).
- **§7.7 (tests):** the fuzzer for these rules does not exist yet; when it is built it must include the new step. Until then the regular tests cover the new rules.
- **§7.7, §8 invariant 16 (wording):** the new step changes no other account (apart from the transaction fee), and its public record is written only after the window is set; a failed attempt leaves no record.
- **§4, §7.1, §7.2, §9:** the instruction is added to the gate table, the Config layout note and the to-do list; changing an existing market's window stays out of scope.
- **Notes:** the earlier changelog lines that say "12 hours" (v0.5, v0.9) are history and stay as written. docs/oracle.md §21 and docs/oracle-decisions.md:90 label the fast station setup "SPEC v0.12", which was never a SPEC version; SPEC v0.12 is this dispute-window change. **Open item (oracle maintainer, the owner of those docs):** relabel those two places. Texts outside this file that state 12 hours as a fact (README, docs, web app) are listed for their owners and are not changed here.

### v0.11 (text sync 2026-12-03) — no program change, no behaviour change
- Brings SPEC in line with rules already approved in docs/oracle.md §18.4, §20 (depth gain, "SPEC v0.11"), §20.12, §20.12a and docs/pricing.md §7, §11. No new decisions. Changed sections: §1, §5.5, §6, §6.1, §6.2, §6.3, §6.4 (items 2, 3, 6, 9, new 13–16), §6.5, §6.7, §7.1 (metric note), §9. §8 is unchanged.
- In plain words: markets can now settle on how much deeper the snow gets at one station (depth gain), next to daily new snow. Lines and opening odds come from four weather models adjusted by region and temperature. A station may be up to 25 km away, with an owner waiver for anything outside the band. A market trades at most 5 days. Resort snow reports never settle new markets. Regions are free labels and seasons only warn.

### v0.10 (approved 2026-12-02) — program change: one new instruction
- **Product decision (§2, §7.6): token labels.** Wallets will show our tokens by name with a picture instead of "?": for example "Kurodake YES · 20cm Dec 5" (POW-YES), the matching NO and LP tokens, and "powUSD". Owner's reason: unnamed tokens moving in and out of wallets scare users.
- **§7.6 (new), §4, §7, §7.2:** one new admin-only instruction, `set_market_token_metadata`, writes or rewrites the label of one market token (YES, NO or LP). It works at any time, in every market state and while paused, and changes nothing about money, prices or settlement. No existing instruction changes; `create_market` stays as it is and the admin tool sends the three labels right after a new market is created. The date in a token's name is the last day of the snow window.
- **Product decision (§7.6): who can change labels.** Only the program, on the admin's request, can create or change a market token's label; labels may only link to files in pow.markets' token-label folder (`/brand/tokens/`), nowhere else. The admin pays a small one-time SOL cost per token (the storage deposit plus Metaplex's fee).
- **Product decision (§7.6): powUSD's label** is set once by a script with the powUSD key, run by the operator with your OK.
- **Backfill (§7.6):** devnet markets 0, 1 and 2 get their labels after the program upgrade (the operator, with your OK).
- **§8:** new invariant 15 (labels never change any money account). **§9:** the Token-2022 label feature, NFT-style extras and token-list verification are out of scope.

### v0.9 (approved 2026-11-30) — no program change
- **Batch 2 (docs/oracle.md §17 D20–D37; §1, §6, §6.2, §6.3, §9):** each market may name at most one backup source, used for a day only when the main source is more than 12 hours late (new rules text v3 and observation format POWOBS/2; old markets unchanged); national weather-service stations close to a resort may be used even if the resort doesn't name them, with the station named in the question; pages that show only a date are accepted after full recording; we now save resort pages hourly (every 15 minutes around their usual update) and weather-service files once or twice a day; old saved pages are deleted 30 days after a market is settled, while their fingerprints are kept for good; Météo-France is added; regions get seasons; PowScout's format is more forgiving on display-only fields; automatic market opening is a plan only (§9).
- **Manual settlement for the devnet beta (D38, approved 2026-11-30; docs/oracle.md §18; §6.6, §6.7):** two admin tools let the operator open a market and settle it by hand from the resort's published numbers, with saved copies of the page as evidence and a typed "yes" each time; the beta no longer waits for the automatic checkers. One person then holds 2 of the 3 result keys, so the friends' 12-hour challenge and your ruling are the real protection.
- **Review hardening of the source list and rules text (docs/oracle.md §3.1, §3.9, §4.6, O13, O18; §6.4 item 2), no behaviour change for you:** more settings of a source are locked once it is live (changing one means a new source number), stricter checks on web addresses, hidden characters and time-zone names, each national weather network tied to its one official address and snow field, and the checker verifies the resort's map position on the resort's own site.
- **§6.8, docs/webapp.md and docs/relay.md (new):** the website and its helpers. Ready-made pages served by our web server, one small keyless helper for market data, forecasts, nicknames and the leaderboards (rebuilt from public chain history), sign-in with email/Google through Privy or with Phantom, Solflare, Jupiter or Backpack, devnet only, the paid connection key never in the browser, and exact on-chain prices with price protection on every bet.
- **Your decisions (docs/webapp.md §11):** "Snow so far" is never blank (the resort's latest number from our saved copies, with its update time, or "Waiting for first report"; PowScout's number only as a side note); price protection 1% by default, adjustable 0.1%–5% (§8 5(c) wording updated); every bet shows its price impact, with a warning above 5% and a block above 15%; two leaderboards a year ("Winter 2026/27" 1 Nov–30 Apr, "Winter 2027 South" 1 May–31 Oct, UTC, by the market's end date); people without a nickname show as a short address; the relay pays fees and account costs so playing never needs SOL, with adjustable anti-drain limits, and refuses trades with protection looser than 5%; click-tests run on GitHub Actions with no secrets; the faucet keeps its 0.05 SOL.
- **§9:** an on-chain maximum price-impact check is listed as a possible future program change.

### v0.8 (approved 2026-11-30) — no program change
- **Reworked around how a snowboarder chases powder (your direction), §1, §6, §6.5:** the storm picks the resort (closest to the storm's peak, cross-checked by hand on snow-forecast.com), and the market settles on **the snow report or station the resort itself lists on its own website**. If that source can't be read and saved by us, the next-best resort in the storm is used. Government stations are used only when the resort names them.
- **§6.7 and docs/oracle.md (new):** the real result checkers. Three separate checker programs each save a copy of the resort's report every 15 minutes (every 5 during the morning report) from before the market opens, keep the untouched copies, and add up the new snow for the market's days. When at least two have exactly the same result, the keeper robot collects their signatures and sends the result to the chain; a checker signs only what it saw itself.
- **§6.1 (exact rules):** the first saved copy that shows a dated number for a day decides that day; if the resort later changes the number, we keep the first and warn you. A rolling "last 24 hours" number counts only when the page shows the date. A missing day never counts as zero, and nothing is guessed across gaps in our copies. An early YES uses the first day on which the total reaches the threshold. A market whose window does not line up with the resort's measuring days is never signed.
- **§6, §6.4:** a new resort needs 3 days of our own recordings before its first market; resort pages that need a full browser, block robots or show no date are skipped. Sources must usually publish within 36 hours.
- **§6.1, §5.5 (wording of the audit L-2 rule):** the keeper, not the checkers, sends results to the chain; checkers give their signatures only to it, over a private channel on the server, and nobody shows a signed result before it lands.
- **§6.2, §6.3:** the rules' time zone must be the source's own time zone, and each checker rebuilds the rules text and refuses markets whose fingerprint does not match.
- **§5.5 (stated plainly):** on devnet the three checkers run on the same server, so one break-in there gets all three keys, and they share the same code. Resorts that silently change numbers are handled by keeping the first saved number and alerting you.
- **§6 (snow-forecast.com and SnowBot):** snow-forecast.com is used only by you or SnowBot by hand to cross-check a pick; our servers never log in, download from it or store its password, and it never settles. SnowBot's picks come in through a locked inbox and are treated as untrusted text, never as instructions.
- **§6.5 (SnowBot finds the source):** each SnowBot storm pick names the source it trusts for that resort; our data-verifier checks it on its own (it must be the resort's own listed source) before approval, and moves to SnowBot's next pick if it fails. You do no source research yourself. SnowBot sends its picks by filling in a private web form (secret address plus a password-like code, no login to any of your accounts); until the site is live you paste SnowBot's reports into chat and the operator enters them the same way. If the form address leaks, the worst case is junk suggestions that the checker and your approval stop. The form asks for SnowBot's full per-model numbers (a pick with only a headline figure is refused), works for all 10 regions, and markets open at most about 72 hours before the snow window (needs your OK). Your action: ask SnowBot for a "market mode" covering all regions without trip cost.
- **§6.5 (after-storm check):** SnowBot may send its own total after a window; if it lands on the other side of the threshold from the oracle's result, or differs by more than 10 cm or 30%, you get a warning in time to challenge. It never decides a result and never holds one up. LLM output never settles.
- **Pilot resorts (docs/oracle.md §11.1):** Alta and Hakuba Happo-one pass with caveats; Nozawa Onsen and Jahorina wait for their season to open; the Caucasus fails because its resort figures come from a weather model; other European resorts are checked per market when the season opens. Many checked resorts publish only snow depth; such resorts are skipped (a "depth rise" market is described as an option only). The product is worldwide with all 10 regions treated equally; a rough per-region table (docs/oracle.md §11.3) shows that skipping depth-only resorts means few or no markets for now in the Caucasus, Scandinavia and most of the Balkans, while North America and Japan carry most early markets.
- **§6.6:** the checkers added to the list of helper services; they send no transactions and refuse to run anywhere except devnet or a local test chain.
- **§9:** added to "not in this version": the oracle challenging results itself, checkers sending results themselves, the snow-depth-rise market, mainnet-grade separation of the checkers, hidden browsers, getting around robot blocks, any server use of snow-forecast.com.
- **§10:** before mainnet: the checkers on separate machines run by different people, keys in secure hardware, different networks, at least one independently written reader.
- **Your decisions needed:** docs/oracle.md §17 (eighteen short questions and one action for you).
- **PowScout (§6.5, docs/oracle.md §13 and Appendix A):** a new dedicated bot replaces SnowBot for markets; it scans every resort worldwide and sends reports in a strict text format our server checks line by line, refusing anything it can't read. Regions are now an open list you can extend. New resorts are added as small settings entries checked by our team; a faster route for brand-new resorts (less than 3 days of our recordings, under strict checks) is your choice. §8 is unchanged; the oracle's own safety rules are O1–O15 in docs/oracle.md §15.

### v0.7 (approved) — no program change
- **§6.6 and docs/services.md (new):** two helper services for devnet. A **keeper** robot checks all markets every 2 minutes and moves them on when the rules allow (confirm an unchallenged result, VOID with no data, VOID a challenge the admin did not decide in 7 days), and warns the admin about every challenge and again on day 5 (log only for now). A **faucet** gives $100 of test money per wallet per day, with limits. A **fee relay** (so friends never need SOL) is designed only, to be built with the app.
- **Safety:** neither service holds the admin key; both refuse to run anywhere except devnet or a local test chain. The keeper never proposes VOID and uses only made-up test data on a local chain until real station readers exist.
- **§9:** added to "not in this version": building the relay before the app, real alert channels, real station data in the keeper, several keeper machines.
- **Your decisions (docs/services.md §8):** 3 claims per connection per day; 50 claims a day in total; the keeper checks every 2 minutes; the keeper holds no result-signing keys on devnet, so markets without a result go VOID after 72 hours until real station readers exist; each SOL top-up of the robots needs your OK; warnings are log-only for now, Telegram next; the fee relay comes later with the app.
- **v0.7 clarifications, no behaviour change for the project lead (docs/services.md §1, §2.4, §2.5, §3, §5, §7):** optional public `faucetWallet` in the config so the keeper can check it is not using the faucet's key; alert fields and the warning retry rule spelled out; test-data file format; exact faucet time windows, error codes and start checks.
- **v0.7 review-1 hardening, no behaviour change for the project lead (docs/services.md §1, §1.2, §2.4, §2.6, §3, §5–§7):** stricter key isolation and start checks, network hiccups no longer raise keeper warnings, safer rules for when a failed test-money claim is released, more addresses refused by the faucet, and locked-down service settings.
- **v0.7 review-2 hardening, no behaviour change for the project lead (docs/services.md §1.2, §2.6, §3.1, §3.3, §5–§7):** services see only their own part of the home folder, the faucet waits longer before giving up on a slow claim, health checks can't block claims, and repeated network trouble now raises one keeper warning.
- **v0.7 review-3 hardening, no program change and no behaviour change for the project lead (docs/services.md §1.2, §5–§8):** the keeper and faucet now run as separate locked-down system users that cannot see the home folder, with copies of only their own keys in a locked system folder (your decision 8); the faucet uses the public devnet connection; the install script checks the release for secrets, proves the walls work, and rolls back if the services do not come up healthy; stricter key-file checks.
- **Amendment you approved, docs/services.md §3:** a faucet claim also sends 0.05 SOL when the wallet holds less than 0.02 SOL, in the same step as the test money, under the same limits (the 50-a-day cap covers it). The SOL and the fees come from a separate faucet wallet; the key that creates test money only signs and pays nothing. Neither is the admin key.

### v0.6 (pending human approval)
- **Product decision, §5.3 and §7.5 (closes the v0.5 open risk in §5.5):** if the admin has not decided a challenged market within 7 days of the challenge, anyone can mark it VOID. Each YES and each NO then pays 0.5 USDC, and the challenger gets the whole deposit back.
- **§5.3 and §7.4:** the admin can decide up to and including the last second of those 7 days; after that the admin's decision is refused.
- **§4:** the new step works even while paused, like every other settling step.
- **§7.5 (technical):** one new building block (`void_stale_dispute`), one new constant (7 days) and two new error messages, added at the end so earlier error numbers stay the same. No stored layout changes.
- **§7.5 (technical):** two existing tests must change because the spec changed (one admin decision made 30 days late, and the random sequence test). This is not a weakening of the tests.
- **§8:** new safety rules: the admin can never decide after the 7 days, a challenged market can always be settled by someone, and every challenge deposit is paid out exactly once.
- **§6.2:** the written rules for each market now mention the 7-day rule (rules text version 2).
- **Product decision, §6.5 (policy, no program change):** a market opens when a storm approaches, for the single most promising resort, with at most one market per storm per area (no two within 200 km with overlapping windows, checked by the admin and the data-verifier, not by the program). The threshold is set so the opening odds are near 50/50, always within 30–70%. Only the admin can create markets (already true).
- **Product decision, §6.5:** regions are now the Alps, Balkans, Caucasus (including Georgia), Scandinavia, Rockies, Alaska, Pacific NW, Japan, Andes and New Zealand.
- **§6.5 (proposal only, needs your OK later):** store each market's region and the resort's coordinates on-chain so anyone can check the policy.
- **§6.4:** the market checklist now checks the selection policy.
- **§9:** added to "not in this version": on-chain 200 km check, on-chain region and coordinates, several thresholds for the same resort and window. The admin timeout is removed from that list.
- **§10:** the "admin never decides" item is now decided.
- **Header and changelog:** v0.5, v0.4, v0.3 and v0.2 are marked approved (all are on main and you approved them).
- **Fixes from review and security audit (wording only, the 7-day rule is unchanged):**
  - **§5.1:** the list of ways a market can become VOID now includes the new 7-day step.
  - **§5.3, §5.5:** if a market's window ends more than 7 days after an early YES is challenged, the admin can only decide YES or VOID, and doing nothing gives VOID. Open decision D1 lists three ways to fix this.
  - **§6.4, §6.5 (recommended, needs your OK):** the market checklist rejects windows longer than 7 days.
  - **§5.5:** the risk is stated plainly: while the admin is away, someone holding the losing side can challenge a correct result and, after 7 days, cash losing tokens in at 0.5 USDC with the full deposit back, taking money from the winners. Mitigation: the admin is alerted on every challenge, with a second alert at day 5. Open decision D2 lists three program fixes.
  - **§5.5, §8, §10:** the test dollar must never have a freeze key (already checked at setup); before mainnet, the real dollar token must be checked for one.

### v0.5 (approved)
- **Product decision, §3 (replaces the v0.2 "the app takes no cut"):** the trading fee is 2% by default, at least 0.5% and at most 10%.
- **Product decision, §3:** fees are charged only when buying and selling. Making or merging YES + NO pairs, adding or removing pool money, and cashing out winnings stay free.
- **Product decision, §3:** of each trade's fee, 75% goes to the people providing pool money and 25% to the project's treasury (so 1.5% and 0.5% by default). The project can never take more than half of the fee.
- **Product decision, §3:** each market keeps the fee and fee split it was created with.
- **Product decision, §7.4:** only the admin can take money out of the treasury, to any account.
- **§3.4:** the fee split math is spelled out exactly; the old trading math stays as it was.
- **Product decision, §1 and §6:** each market names exactly one source for the result: the resort's official snow report or one specific official station at the resort. There are no backup sources.
- **Product decision, §1 and §6.2:** each market has a full written rules text (source, what is counted, window, time zone, rounding, when it settles, when it is void). A fingerprint of that text is stored on-chain, so it can't be changed later.
- **Product decision, §1:** a market's settings never change after it is created.
- **Product decision, §5.2 and §6.1:** a result is settled only after the source has published every day of the window, except YES, which can settle as soon as the threshold is reached. The first complete numbers count; later corrections are ignored.
- **Product decision, §4 and §5.2:** trading stops at the end of the window, or earlier as soon as an early YES is proposed.
- **Product decision, §5:** results are proposed by the oracle (2 of 3 independent signers must agree), then wait 12 hours. Anyone can challenge in that time by putting down a 5 USDC deposit.
- **Product decision, §5.3:** a challenged result is decided by the admin, who can choose YES, NO or VOID (NO only after the window ends).
- **Product decision, §5.3:** the challenger gets the deposit back if the admin changes the result; otherwise the deposit goes to the treasury. The challenger also pays a tiny account fee.
- **Product decision, §5.4:** if the source publishes nothing complete within 72 hours after the window ends, anyone can mark the market VOID. The admin cannot void a market any other way.
- **Product decision, §2:** in a VOID market each YES and each NO pays 0.5 USDC; losing tokens can be cashed in for nothing to clear them.
- **Product decision, §4:** pausing stops new money only. It never blocks challenges, settling, cashing out or treasury withdrawals.
- **Product decision, §5.5 (open risk):** if the admin never decides a challenged market, its money stays locked. There is no automatic way out in this version.
- **Product decision, §6:** the resort's own snow report is now allowed as a source.
- **§5.1:** the oracle's signed message is spelled out byte by byte; it names the program, the market, the source and the rules fingerprint, so it can't be reused for another market.
- **§7.4:** seven new building blocks spelled out exactly: propose a result, challenge it, admin decision, finalise, void when there is no data, cash out, and treasury withdrawal.
- **§7.4:** fifteen new error messages, added at the end so earlier error numbers stay the same.
- **§6.4:** a checklist for checking every new market's source and rules before it is created.
- **§8:** new safety rules: market settings never change, the treasury only holds fees and lost deposits, and a challenge deposit is paid out exactly once.
- **§7.1 (technical):** the stored setup and market layouts change; practice markets are not carried over and devnet needs a fresh deployment.
- **§7.4 (technical):** some existing tests must change because the spec changed (a fee of 0 is no longer allowed, new market fields, one extra account on buy and sell). This is not a weakening of the tests.
- **§5.5:** a plain list of what a stolen admin key or stolen oracle keys could still do, and the open risks (the admin never deciding a challenge, traders acting faster than the oracle).
- **§9:** added to "not in this version": backup sources, on-chain checks that a source is really at the resort, a timeout for an admin who never decides, and reopening trading after a challenged early YES.
- **§10:** before mainnet: a new program ID, and a decision about the "admin never decides" risk.
- **Fix from the security audit, §5.2 and §5.4:** after the 72 hours, a late oracle result is refused, so "VOID after 72 hours" in the rules really holds.
- **Fix from the security audit, §5.1:** a result proposal can't share its transaction with a trade (or be sent through another program), so nobody can buy at the old price and propose in one step.
- **§5.5 and §6.1:** what is left of that risk: someone who sees the signed result first could trade just before it lands. So the oracle sends its results itself and never shows them before they land.
- **Fix from the security audit, §5.2:** an early YES must be based on data from inside the window.
- **Fix from review, §7.4:** a second challenge on the same market now gets a clear "wrong state" message. The deposit account is set up inside the challenge step, even if someone sent coins to its address beforehand.
- **§5.5 (sharper):** a stolen admin key could re-decide any market for free while its challenge window is open (challenge from a side wallet, then rule differently and get the deposit back), and could empty the treasury.
- **§5.5 and §10:** the program still has a placeholder address; the fresh devnet deployment gets its own, done by the operator with approval.
- **Product decision, §5.5 (open risk):** resorts may exaggerate their own snow reports. You accept this by allowing resort reports as a source.
- **§1:** the time zone is stored only in the written rules (and so in its fingerprint), not as its own on-chain setting.
- **§6.4 (per your direction):** the market checklist no longer checks a station's height or location, or a minimum window length.
- **§7.1 and §1 (wording):** fixed two section pointers (errors list, "first complete numbers count").

### v0.4 (approved)
- **§7.3:** the next five building blocks are now spelled out exactly: opening a market's pool, adding money to the pool, taking it out, buying and selling.
- **Product decision, §7.3:** only the admin can open a market's pool, and only before the snow window ends. A market whose window ends before it is opened never trades.
- **Product decision, §7.3:** when the admin opens a pool at a price other than 50%, they get back some YES or NO tokens. That is a small bet on one side that the admin keeps.
- **Product decision, §7.3:** a tiny slice of each market's first deposit (0.001 USDC) is locked in the program forever, and the admin pays the small account fee for holding it.
- **Product decision, §7.3:** after a market is open, any friend can add money to the pool and earn a share of the fees.
- **Product decision, §4 and §7.3:** taking your money out of the pool always works, even while paused, after the window, and after a result is proposed or final.
- **Product decision, §7.3:** taking money out of the pool gives you YES and NO tokens, not USDC; the app turns matching pairs back into USDC in the same step.
- **Product decision, §4 and §7.3:** buying, selling and adding to the pool stop when the snow window ends, when a result is proposed, or while paused.
- **Product decision, §7.3:** when buying you choose exactly how much USDC to spend; when selling you choose exactly how much USDC to receive. Each comes with a limit so the price can't move against you by surprise.
- **§7.3:** two new error messages: "amount too small" (opening a pool with too little money) and "the pool can't fill this amount" (a trade or deposit that is too small or too large).
- **§7.3:** the program double-checks after every trade and deposit that the pool's value did not shrink.
- **§7.3 (technical):** the stored market layout is unchanged; the new error codes are added at the end, so earlier error numbers stay the same.
- **§7.2:** all price-limit and trading-gate checks from the to-do list are now covered.
- **Fix from the security audit, §3.3 and §7.3:** adding money to the pool now has three price limits instead of one: a minimum number of pool shares, and a maximum of YES and a maximum of NO that go into the pool. One limit alone let someone trade just before and just after a deposit and pocket the difference.
- **Fix, §7.3:** nobody can send new pool shares into the locked account by mistake or on purpose; that transaction is refused.
- **§7.3:** clarified that the pool's token balances match its records exactly unless someone sends tokens in by hand or points a payout at the pool itself; either only adds to the pool.
- **Product decision, §8:** the program guarantees that one person acting alone can never take out more than they put in plus winnings, and that a trade or deposit with its price limits set can't be squeezed by someone else. Anyone who switches their price limits off is not protected, so the app always sets them.
- **Product decision, §3.3:** real markets are opened with at least a few USDC (about 5 or more); very small pools are avoided.
- **§4 (wording):** taking money out of the pool works in every state except before the pool is opened, including while paused and after the window.

### v0.3 (approved)
- **§7.1:** the first five building blocks are now spelled out exactly: setting up the program, pausing it, creating a market, and turning 1 USDC into a YES + NO pair and back.
- **Product decision, §7.1:** only the wallet that controls program upgrades can set it up, and it becomes the admin.
- **Product decision, §7.1:** the test dollar can't be frozen by anyone, so nobody can lock people's money in a market.
- **Product decision, §3 and §7.1:** a market's trading fee is fixed when the market opens; changing the fee later only affects new markets.
- **Product decision, §4 and §7.1:** pausing stops new markets and new YES + NO pairs, but people can always turn a pair back into USDC, even while paused.
- **Product decision, §2 and §7.1:** new pairs can be made only before a result is proposed; turning pairs back into USDC works until the market is final.
- **Product decision, §1 and §7.1:** each market can carry a "low confidence" label when the four weather models disagree. It is shown to users only and changes nothing else.
- **Product decision, §7.1:** a market can be opened after its snow window has already started, as long as the window has not ended. Your approval of each market covers this.
- **Product decision, §7.1:** the dispute waiting time can be at most 7 days, and the dispute deposit must be more than zero.
- **Product decision, §7.1:** markets created before the result-settling part is built are practice markets and will not carry over.
- **§7.1:** market numbers go 0, 1, 2, … with no gaps; resort names are at most 32 characters; each market has at most 2 backup stations.
- **§7.2:** one list of safety checks still to build later (price limits on trades and liquidity, fee cap on future fee changes), so none get forgotten.
- **§7.2:** added later-step notes from the audit (closing finished markets safely, moving the admin together with the upgrade key, checked time maths, minting only against equal USDC, locked LP held by the program, re-checking the USDC pin in `merge_set`).
- **§7.1 (technical):** the `PowError` list was reordered, so error numbers changed from v0.2; clients must match errors by name.
- **§8:** clarified the "the money is always there" rule: someone sending extra tokens in by hand can only add to the pot, never take from it.

### v0.2 (approved)
- **Product decision, §3 and §7:** all trading fees go to the people providing liquidity. The project takes no cut in v1, and the fee vault only holds forfeited dispute bonds. Fees are capped at 10%.
- **§1 and §6:** the opening price comes from the ECMWF weather ensemble, markets open only between 30% and 70%, SnowBot reports are suggestions only, and snow-forecast.com and Snowly are never scraped.
- **§2:** test money on devnet is our own "powUSD" token, not Circle's.
- **§3, trading math:** buy and sell are now spelled out exactly (when the fee is added, how rounding works, and when a trade is refused), so tests can be written from the spec alone.
- **§3, liquidity:** seeding is admin-only and always uses the approved opening price. Exact rules for adding and removing liquidity, with price limits so a depositor cannot be squeezed by someone trading just before them. The UI warning also says that while it snows, other traders may know more than the price shows.
- **§8:** two new safety rules. The pool can never be emptied, and providing then withdrawing liquidity can never pay out more than was put in.

### v0.1
- Initial specification.
