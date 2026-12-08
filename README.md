<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="app/public/brand/pow-logo-reversed.svg" />
    <img src="app/public/brand/pow-logo-primary.svg" alt="POW Markets" width="260" />
  </picture>
</p>

<h1 align="center">POW Markets</h1>

<p align="center"><b>Trade the storm.</b> A YES/NO market on every big snowstorm, settled on Solana by the snow sensor at the resort.</p>

<p align="center">
  <a href="https://pow.markets"><b>Live demo (devnet)</b></a> ·
  <a href="https://map.pow.markets">POW Map</a> ·
  <a href="#quickstart">Quickstart</a> ·
  <a href="docs/components/README.md">Components</a> ·
  <a href="SPEC.md">Specification</a> ·
  <a href="docs/README.md">All docs</a>
</p>

> 🏔️ Built for the **Solana Perps & Prediction Markets Hackathon** (Dec 2026)\
> ▶️ **[2-minute demo](https://youtu.be/sb-wDUlWkzI)** · 🌐 **[Try it live on devnet](https://pow.markets)** · 🗺️ **[POW Map](https://map.pow.markets)**

## 60-second tour for judges
1. Open pow.markets and sign in with Google or email. An embedded wallet is created and you get 100 test powUSD; fees are relayed, so no SOL is needed.
2. Open a live market and buy YES or NO.
3. Open **Rules** and click **Show fingerprint**. The rules hash is stored on-chain when the market opens.
4. Results come from snow stations: 2 of 3 independent checkers must sign the same station reading, it is verified on-chain, then a 2-hour challenge window. See a settled market such as Kurodake (settled YES at 20 cm); Stevens Pass and Crystal on Dec 10 are the first fully automatic ones.

<p align="center">
  <a href="https://pow.markets/m/?id=3"><img src="docs/images/market.png" alt="A live market on pow.markets: Will Stevens Pass get 8.5 in by Thu, Dec 10?" width="900" /></a>
</p>

---

## The problem

Every skier and snowboarder checks the forecast before a storm, and the forecasts disagree. For the market
in the screenshot, the four big weather models said 3.5 to 9.4 inches for the same resort and the same days.
People argue about it in group chats and then drive to the mountain anyway. There is no place to put a
number on that opinion, and no neutral referee to say who was right.

## What POW Markets does

Each storm gets its own market with one question, a number, a place and a deadline:

> **Will Stevens Pass get 8.5 in by Thu, Dec 10?**

YES and NO shares trade from 1¢ to 99¢ against an on-chain market maker, so the price is the crowd's
probability. When the window closes, the market settles on what an **automatic snow-depth sensor at the
resort actually measured**, never on a forecast. Winners redeem each share for $1.

**Try it:** open [pow.markets](https://pow.markets), sign in with email or Google (or Phantom, Solflare,
Backpack, Jupiter or Ledger), press **Get $100** for free test powUSD, and bet. No wallet setup and no SOL needed.

## Live today (Solana devnet, December 2026)

- **9 markets so far: 7 open and 2 settled**, on storms in North America, Europe and Japan (Stevens Pass, Crystal
  Mountain, Willamette Pass, Revelstoke, Verbier, Hinterstoder, Lech Zürs; Kurodake settled YES, Alyeska NO).
- **Storms flagged every 4 hours**: a scout watches **1,000+ snow stations on 3 continents** and the forecasts, and
  shortlists the storms worth a market.
- **Settlement by 3 checkers, 2 of 3 agreeing**: each checker reads the sensor on its own and signs; the keeper
  submits the signed result on-chain and finalizes it after the challenge window, with nobody pressing a button.
- **Sign-in for everyone**: Google or email (an embedded wallet is made for you), or Phantom, Solflare, Backpack,
  Jupiter and Ledger.
- **Players' side**: profiles with a picture and a nickname, live P&L, a season leaderboard, and a banner that says
  when a win is ready and collects every winning share in one tap.
- **[POW Map](https://map.pow.markets)**: every open market on a world snow map.

## What is new here

| | Typical prediction market | POW Markets |
|---|---|---|
| **Who settles** | An admin, a vote, or a single price feed | **Snow sensors, read by 3 independent checkers; 2 of 3 must sign the same result**, verified on-chain with Solana's ed25519 precompile, then a 2-hour public challenge window with a 50 powUSD bond ([how](docs/components/checkers-and-key-holders.md)) |
| **What markets exist** | A fixed list, made by hand | **A new market per storm**: a scout flags storms every 4 hours, days out, and the [opening-odds tool](docs/components/pricing.md) sets the line and price from four weather models calibrated against station history |
| **Rules** | Text on a web page | **Locked on Solana**: the SHA-256 of the full rules text is stored at creation, and a result can only be proposed under that hash ([SPEC §6.2](SPEC.md#62-canonical-rules-text-and-rules_hash)) |
| **Signing in** | Install a wallet, buy SOL | **Email or Google** through an embedded wallet (Privy), or any Solana wallet |
| **Fees** | The player pays gas | **Gasless**: a fee relay pays network fees after checking every transaction against an allow-list of this program's instructions ([docs/relay.md](docs/relay.md)) |
| **Oracle keys** | A hot key on a server | Each checker's key lives in a separate **key holder with no network access**, reachable only over a local socket, that never signs two different results for one market |

A station is never named while its market is open, so nobody can tamper with the sensor while funds ride on
it. It is shown once the market is final, and the rules hash proves the rules did not change.

## Why Solana

- **Cheap on-chain signature checks.** Each result carries 2-of-3 oracle signatures that the program verifies
  through the ed25519 precompile in the same transaction, for a fraction of a cent.
- **Instruction introspection.** The program reads the instructions sysvar and refuses a result proposal that
  follows any other instruction in the same transaction, so nobody can trade against a result atomically.
- **Fee payers.** Solana separates the fee payer from the signer, which makes the gasless relay a plain
  transaction field instead of a meta-transaction contract.
- **Tokens people can see.** Every market's YES, NO and LP shares are real SPL tokens with Metaplex metadata,
  so they show up by name in any wallet.
- **Speed and cost.** Bets during a live storm confirm in about a second, and a $5 bet is not eaten by fees.

## How it works in 30 seconds

```mermaid
flowchart LR
    SCOUT["Storm scout<br/>flags storms days out"] --> ODDS["Opening-odds tool<br/>4 weather models,<br/>calibrated per region"]
    ODDS --> CREATE["create_market<br/>rules hash locked on-chain"]
    CREATE --> TRADE["Trading<br/>YES/NO AMM, 2% fee"]
    U["Players<br/>email, Google or wallet"] -->|"gasless via fee relay"| TRADE
    SENSOR["Snow-depth sensor<br/>near the resort"] --> C1["Checker A"] & C2["Checker B"] & C3["Checker C"]
    C1 & C2 & C3 -->|"2 of 3 signatures"| KEEPER["Keeper"]
    KEEPER -->|"propose_resolution<br/>ed25519 verified"| CHALLENGE["2 h challenge window<br/>50 powUSD bond"]
    TRADE --> CHALLENGE
    CHALLENGE --> PAY["Finalized: redeem<br/>$1 per winning share"]
```

More detail: the [component guide](docs/components/README.md) has one page per part (what it does, where it lives,
how to test it, what it can and cannot touch), and [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) shows the trust
boundaries.

## Repository map

| Path | What is there |
|---|---|
| [`programs/pow_markets`](programs/pow_markets) | The Anchor program (Rust): complete sets, constant-product AMM, fees, 2-of-3 oracle resolution, disputes, VOID, treasury, token labels. |
| [`oracle/`](oracle) | Station readers for more than a dozen snow-station networks, settlement computation, checkers and key holders, display recorder, storm inbox, admin tools, opening-odds tool. |
| [`services/`](services) | TypeScript services: keeper, faucet, fee relay, `pow-web` (API, indexer, leaderboard), plus Caddy and hardened systemd units. |
| [`app/`](app) | The pow.markets web app (Next.js static export, Privy, Solana wallet adapter). |
| [`scripts/`](scripts) | Build, devnet deploy and install scripts, admin-tool wrappers, the localnet settlement rehearsal. |
| [`config/`](config) | Public devnet addresses, web config and the seasonal region list. |
| [`docs/`](docs) | Architecture, one spec per component, decision records, test contracts. Start at [docs/README.md](docs/README.md). |
| [`research/`](research) | The calibration study (Python) behind the opening-odds tool. |
| [`SPEC.md`](SPEC.md) | The specification every change traces back to. |
| [`.githooks/`](.githooks), [`.github/`](.github) | Pre-commit gate and browser end-to-end CI. |

The world snow map at [map.pow.markets](https://map.pow.markets) is a separate display-only app that reads the
public `/api/markets` endpoint.

## Quickstart

Prerequisites: Rust, the Solana (Agave) CLI, Anchor 1.1.2 (via `avm`) and Node.js 24.23 or newer (older Node 24 releases carry
time-zone data from before British Columbia's 2026 clock change, and the station tests check it).
[`scripts/setup-wsl.sh`](scripts/setup-wsl.sh) installs them on Ubuntu or WSL2. No keys and no `.env` are needed
for anything below, and nothing here touches devnet.

```bash
# The program: build (SBPFv3), then unit, property and LiteSVM integration tests
scripts/build-program.sh
cargo test

# The oracle and the off-chain services share code, so install both, then test both
(cd oracle && npm ci) && (cd services && npm ci)
(cd oracle && npm test) && (cd services && npm test)

# The web app: generate its config from config/, unit tests, then a static build into app/out
(cd app && npm ci --ignore-scripts && npm run gen-config && npm test && npm run build)
```

The end-to-end settlement rehearsal starts its own local validator, creates markets with the real admin tools,
trades, settles, finalizes and redeems, and prints a PASS/FAIL table: `scripts/localnet-rehearse-settle.sh`
(it needs the Agave 4.4.2 validator, see [`scripts/install-agave-cli.sh`](scripts/install-agave-cli.sh)).
Devnet scripts refuse to run without the operator's own keys and `.env`, which are never committed.

To work on the repo, enable the pre-commit gate once: `git config core.hooksPath .githooks`.

## Tests and security

Measured on a fresh clone of this repository, following the quickstart above:

| Suite | Tests | What it covers |
| --- | ---: | --- |
| Program, unit and property (Rust) | 107 | AMM math with proptest properties, account and state checks |
| Program, integration (LiteSVM) | 500 | every instruction and refusal, plus random mixed sequences checking the invariants |
| Oracle (TypeScript) | 12,549 | station parsers and golden vectors, settlement rules, checkers and signing, admin tools |
| Services (TypeScript) | 2,932 | keeper, fee relay, faucet and web API; 3 skipped because they need root |
| Web app (TypeScript) | 1,000 | quotes, market states, wallet and sign-in flows, display rules |
| **Total** | **17,088** | |

- **Spec first, tests first.** [`SPEC.md`](SPEC.md) and the component specs define every instruction, account
  check, error and invariant. Tests are written from the spec, independently of the code, before the code exists.
- **Property tests** (proptest) on the AMM math, and **random-sequence suites** that drive the program through
  long mixed sequences of trades, liquidity moves and resolutions while checking the
  [SPEC §8 invariants](SPEC.md#8-invariants-property-tested-fuzzed): collateral always covers every payout, the
  pool's `k` never shrinks except on withdrawal, a pause never traps funds, one accepted result per market.
  A 24-hour Trident fuzzing run is a [mainnet gate](SPEC.md#10-mainnet-gate-not-before-all-of-these) item and not
  done yet ([`trident-tests/`](trident-tests)).
- **Shared golden vectors.** The AMM math is integer-only in Rust and ported byte for byte to TypeScript for quotes;
  both sides run the same test vectors.
- **Review and audit on every change.** Each change gets an independent correctness review and an adversarial
  security audit before merge; findings become regression tests first, then fixes (for example
  [`services/REVIEW-3-DECISIONS.md`](services/REVIEW-3-DECISIONS.md)).
- **Least privilege off-chain.** Each service runs as its own locked-down system user with only its own key; the
  web API holds no key; oracle key holders have no network; the relay pays only for an allow-list of this program's
  instructions and simulates every transaction first. Every service and script refuses any cluster but devnet or
  localnet.

The trust model is stated plainly in [SPEC §5.5](SPEC.md#55-trust-model-and-open-risks): during the beta the admin
key rules on disputes and holds the upgrade authority. Report problems as described in [SECURITY.md](SECURITY.md).

## Devnet deployment

| Role | Address |
|---|---|
| Program `pow_markets` | [`2uGhhkcaqa6wDZnk6TcQQzx396LJm9QoRVutte8TAjzb`](https://explorer.solana.com/address/2uGhhkcaqa6wDZnk6TcQQzx396LJm9QoRVutte8TAjzb?cluster=devnet) |
| powUSD test mint (6 decimals, no freeze authority) | [`7FvZntAm1rzddBjZwfuKRwG63AnynFyFRE5mKcjrhPNU`](https://explorer.solana.com/address/7FvZntAm1rzddBjZwfuKRwG63AnynFyFRE5mKcjrhPNU?cluster=devnet) |
| Oracle signers (2 of 3) | [`8GvFdX…4oNH`](https://explorer.solana.com/address/8GvFdXxAp1e867m63mLf3jdSpKXF2vLMRFoYDVeV4oNH?cluster=devnet), [`9xgMtP…gijn`](https://explorer.solana.com/address/9xgMtPMnB6NrJJKHWAPad6kJrKibPWuPsZB72CCWgijn?cluster=devnet), [`GoEaCc…jsao`](https://explorer.solana.com/address/GoEaCcx3ApfmGCRBJ4xLF5YrYZcp3y8bizpq5sLwjsao?cluster=devnet) |
| Keeper | [`AcLZW4p83o28eM4pYbBxJ7AA34zPM4byZWag7X2DYs3r`](https://explorer.solana.com/address/AcLZW4p83o28eM4pYbBxJ7AA34zPM4byZWag7X2DYs3r?cluster=devnet) |
| Fee relay | [`4ZmPjBdhQ2FNT4BDMuMb2ZWp3ZnPCjzc6LUdjWGRXeGq`](https://explorer.solana.com/address/4ZmPjBdhQ2FNT4BDMuMb2ZWp3ZnPCjzc6LUdjWGRXeGq?cluster=devnet) |
| Admin | `ELjCRCx2hygLWdxWnHjvQCB4vzuds28H2dwdDwuweHa3` |
| Faucet wallet / powUSD mint authority | `DCAptuwv8j1bS3bxvuvxAr1vT7SDAgTwim5HCUwYRqCL` / `6UjqLW94s7JDqfDoLgFamQmGvghPUAADkmraRMhH7sHH` |

All public addresses are in [`config/devnet.json`](config/devnet.json). Devnet parameters: 2% fee (a quarter to
the treasury), 2-hour challenge window, 50 powUSD dispute bond (markets opened before Dec 8, 2026 keep $5), VOID if no data 72 h after the window, 7-day ruling timeout (the proposed result then stands).

---

## How it works, in depth

### Complete sets: $1 = 1 YES + 1 NO

Every market has its own YES and NO token mints. Anyone can deposit 1 powUSD and receive 1 YES + 1 NO
(`mint_set`), or return one of each for 1 powUSD (`merge_set`), so the vault always holds enough to pay every
winner ([SPEC §2](SPEC.md#2-tokens-and-collateral)).

| Outcome | 1 YES pays | 1 NO pays |
|---|---|---|
| YES | $1.00 | $0 |
| NO | $0 | $1.00 |
| VOID | $0.50 | $0.50 |

### A fixed-product market maker

Each market has YES and NO reserves `y` and `n` with `k = y · n`; the YES price is `n / (y + n)`. A buy mints
complete sets, adds them to the pool and takes out the side bought; a sell is the exact inverse. All math is
integer-only in [`programs/pow_markets/src/math.rs`](programs/pow_markets/src/math.rs) and rounds in favour of the
pool. Reserves are stored numbers, never read from token balances, so donations cannot move the price. Pools open
between 30% and 70%, priced by the [opening-odds tool](docs/pricing.md). A **2% fee on buys and sells only**: 1.5%
stays in the pool for liquidity providers, 0.5% goes to the treasury ([SPEC §3](SPEC.md#3-amm-constant-product-on-outcome-tokens)).

### Market lifecycle

```mermaid
stateDiagram-v2
    [*] --> Created: create_market
    Created --> Trading: seed_liquidity
    Trading --> Proposed: propose_resolution (2-of-3 signed report)
    Proposed --> Finalized: finalize (after the 2 h window, no challenge)
    Proposed --> Disputed: dispute (50 powUSD bond)
    Disputed --> Finalized: admin_resolve (YES / NO / VOID)
    Disputed --> Finalized: void_stale_dispute (no ruling in 7 days → proposed result stands)
    Created --> Finalized: void_market (no data 72 h after window → VOID)
    Trading --> Finalized: void_market
    Finalized --> [*]: redeem
```

Trading runs until the window ends, including while it snows; an early YES can be proposed as soon as the
measured snow reaches the line. **Pause** blocks new funds only, never exits, results, payouts or challenges
([SPEC §4](SPEC.md#4-lifecycle-and-state-machine)).

### Settlement from snow-depth sensors

Each market measures the **depth gain** at one automatic snow-depth sensor near the resort (networks such as
USDA SNOTEL, JMA AMeDAS, Environment Canada, NWAC, MeteoSwiss, SLF IMIS, GeoSphere Austria and the Alpine
avalanche services; the live list is on [pow.markets/docs/data-sources](https://pow.markets/docs/data-sources/)).
Every day has a **morning anchor**: the lower median of the readings within ±2 h of the station's day boundary,
so one bad reading cannot move it. A day's new snow is the rise since the previous anchor; drops count as zero and
rises under the market's daily floor are noise ([docs/oracle.md §20](docs/oracle.md)). The checkers archive every
file they read, and the report carries `raw_data_hash`, the SHA-256 of the observation series behind the result,
so anyone can recompute it.

### Optimistic resolution

1. **Propose.** A fixed 175-byte report (market, source, rules hash, outcome, value, observation time, raw-data
   hash, nonce) signed by at least **2 of 3 oracle keys**, verified on-chain ([SPEC §5.1](SPEC.md#51-oracle-signers-and-the-report)).
2. **Challenge.** For **2 hours** anyone can dispute with a **50 powUSD bond** (markets opened before Dec 8, 2026 keep $5). If the ruling differs from the proposal
   the bond goes back to the challenger; if it matches, it goes to the treasury.
3. **Finalize.** With no challenge, the keeper finalizes. If a dispute gets no ruling within 7 days, the proposed result stands and the bond goes to the treasury.
4. **VOID** (no data 72 h after the window, or a ruling): the market **resolves 50/50, each YES
   and each NO share pays 50¢**.

### Pricing

The line and opening price come from the ICON, IFS, GFS and GEM models (via Open-Meteo). A calibration study on
past storms ([docs/pricing.md](docs/pricing.md), [`research/pricing`](research/pricing)) measured how
station-observed snow compares to model forecasts by region and temperature band; the opening-odds tool
([`oracle/tools/opening-odds`](oracle/tools/opening-odds)) applies that factor table, prints OPEN / DO NOT OPEN with
reasons, and refits the table from settled markets.

## Tech stack

| Layer | Technology |
|---|---|
| On-chain | Rust, Anchor 1.1.2, SPL Token, Metaplex Token Metadata, ed25519 precompile, instructions sysvar |
| Program testing | LiteSVM integration tests, proptest property tests |
| Services and oracle | Node.js 24, TypeScript, `node:test`, SQLite, systemd (DynamicUser, credentials), Caddy |
| Web app | Next.js (static export), React, Privy embedded wallets, Solana wallet adapter |
| Forecasts | Open-Meteo (ICON, IFS, GFS, GEM and their ensembles) |
| Research | Python 3 |

## Status and roadmap

**Live on Solana devnet:** the program, web app, fee relay, faucet and keeper; automatic settlement by three
checkers with network-less key holders, 2 of 3 agreeing (a hand path with the same 2-of-3 signatures stays as a
devnet fallback); the display recorder for "snow so far"; profiles with pictures and nicknames, live P&L, the
collect banner and a season leaderboard; the [POW Map](https://map.pow.markets); the storm scout and the
opening-odds tool.

**Next:** the Powder Vault (one shared pot that seeds and deepens pools, designed, not yet built); automatic market
opening from scouting picks; more regions and stations. **Mainnet** only after the gate in
[SPEC §10](SPEC.md#10-mainnet-gate-not-before-all-of-these): a full devnet season without unresolved incidents,
24 h invariant fuzzing, an independent audit, admin and upgrade authority in a multisig, oracle signers on
separate machines, per-market caps.

## How it's built

Built with AI-assisted development: spec first, independent tests, review and security audit. The method is
described in [docs/how-its-built.md](docs/how-its-built.md).

## License

[MIT](LICENSE). Weather data belongs to its publishers (USDA NRCS, JMA, Environment and Climate Change Canada,
the Northwest Avalanche Center, MeteoSwiss, SLF, GeoSphere Austria, the Austrian, Bavarian and South Tyrolean
avalanche and weather services, ARPA Veneto, Avalanche Canada, Météo-France, ACIS, Open-Meteo and the resorts);
test fixtures are stored copies used only to test the parsers.
