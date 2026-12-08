# Architecture

This page is the map: what each component does, what it is trusted with, and where its full specification
lives. The single source of truth for on-chain behaviour is [`SPEC.md`](../SPEC.md); each off-chain component has
its own spec in this folder.

```mermaid
flowchart TB
    subgraph Browser
        APP["Web app (app/)<br/>Next.js static export<br/>Privy · wallet adapter"]
    end

    subgraph Server["Server (systemd, one locked-down user per service)"]
        CADDY[Caddy<br/>TLS · static files · CSP]
        WEB["pow-web (services/web)<br/>API · indexer · leaderboard · profiles<br/>pictures · forecast cache · RPC proxy<br/>no keys"]
        RELAY["pow-relay (services/relay)<br/>fee payer, allow-listed instructions"]
        FAUCET["pow-faucet (services/faucet)<br/>$100 powUSD + 0.05 SOL, rate-limited"]
        KEEPER["pow-keeper (services/keeper)<br/>finalize · void · submit reports"]
        REC["pow-display-recorder (oracle/)<br/>'snow so far', keyless"]
        INBOX["pow-inbox (oracle/src/inbox)<br/>PowScout reports, keyless, no outbound network"]
        subgraph Signers["Automatic settlement (live on devnet)"]
            CHK["pow-oracle-signer@a/b/c<br/>checker: fetch · archive · settle"]
            KEYD["pow-oracle-key@a/b/c<br/>key holder: no network, one key"]
        end
    end

    subgraph Operator["Operator tools (oracle/src/admin, oracle/tools)"]
        ADMIN[create-market · set-opening-price<br/>settle-manual · admin-resolve · depth-anchors]
        ODDS[opening-odds: price · attach · learn · fit]
    end

    PROG[("pow_markets program<br/>Solana devnet")]
    SRC[(Weather stations<br/>resort snow reports)]
    OM[(Open-Meteo)]

    APP --> CADDY --> WEB & RELAY & FAUCET
    RELAY -->|co-signs user tx| PROG
    FAUCET -->|mints powUSD| MINT[(powUSD mint)]
    WEB -->|reads, indexes| PROG
    WEB --> OM
    KEEPER --> PROG
    CHK --> SRC
    CHK <-->|unix socket| KEYD
    KEEPER <-->|IPC v2| CHK
    REC --> SRC
    REC -->|feed files| WEB
    ADMIN --> PROG
    ODDS --> OM
```

## On-chain: `programs/pow_markets`

One Anchor program holds every market. Accounts and instructions are specified in
[SPEC §7](../SPEC.md#7-accounts-anchor); the instruction handlers are one file each in
[`src/instructions`](../programs/pow_markets/src/instructions).

| Group | Instructions | Notes |
|---|---|---|
| Config | `init_config`, `set_paused`, `withdraw_treasury` | Fee, protocol share, oracle signer set (≤ 5 keys, threshold m), dispute window and bond. Pause blocks new funds only. |
| Market creation | `create_market`, `seed_liquidity` | Fixes resort, line, window, `source_id`, `rules_hash` and opening price (30–70%) forever. |
| Complete sets | `mint_set`, `merge_set`, `redeem` | 1 powUSD ⇄ 1 YES + 1 NO; redemption after finalisation (VOID pays 50¢ per share). |
| AMM | `buy`, `sell`, `add_liquidity`, `remove_liquidity` | Fixed-product pool on stored reserves; integer math in `math.rs`, rounding toward the pool. |
| Resolution | `propose_resolution`, `dispute`, `finalize`, `admin_resolve`, `void_market`, `void_stale_dispute` | m-of-n ed25519 report via the precompile; 2 h challenge on devnet (earlier markets 12 h); $50 bond (earlier markets $5); 72 h no-data VOID; 7-day ruling timeout (the proposal then stands). |

Invariants (collateral coverage, `k` monotonicity, immutability of market terms, one report per market, pause never
traps funds, and others) are listed in [SPEC §8](../SPEC.md#8-invariants-property-tested-fuzzed) and tested by the
LiteSVM suite in [`programs/pow_markets/tests/integration`](../programs/pow_markets/tests/integration) and
property tests on the math.

**Trust:** the admin key is also the upgrade authority and the dispute arbiter during the beta. The risks that
follow are spelled out in [SPEC §5.5](../SPEC.md#55-trust-model-and-open-risks); moving both to a multisig is a
mainnet gate item.

## Off-chain services: `services/`

Shared rules live in `services/common` (cluster guard, config, key loading from systemd credentials, logging, RPC
error classes, IDL coders). Every service refuses to start against anything but devnet or localnet.

| Service | Job | Holds | Spec |
|---|---|---|---|
| **pow-keeper** | Every 2 minutes, moves each market to its next allowed state: finalize after the challenge window, void after 72 h without data, void a stale dispute; warns about challenges. With automatic settlement on, it collects two matching signatures from the checkers and submits the report. | its own fee-payer key | [services.md §2](services.md#2-keeper-serviceskeeper), [oracle.md §19.3](oracle.md) |
| **pow-faucet** | Gives a wallet $100 of test powUSD at most once a day (plus 0.05 SOL when it is low), in one atomic transaction, with per-IP, per-wallet and daily limits. | the powUSD mint authority and its own wallet | [services.md §3](services.md#3-faucet-servicesfaucet) |
| **pow-relay** | Pays network fees and token-account rent so users never need SOL. Co-signs only the program's own user instructions for the signing user, requires price protection, simulates first, and enforces daily limits. | its own fee-payer key | [relay.md](relay.md) |
| **pow-web** | The site's API: markets, rules text, forecasts (Open-Meteo, cached hourly), "snow so far", leaderboard indexer (SQLite), profiles and P&L, nicknames and profile pictures (wallet-signed messages, re-encoded images), and an RPC proxy that keeps the paid RPC key off the browser. | no key | [webapp.md §3–§4](webapp.md) |

Units, hardening and install scripts: [`services/systemd`](../services/systemd/system),
[`services/caddy`](../services/caddy) and [`scripts/`](../scripts/README.md).

## Web app: `app/`

A static Next.js export served by Caddy with a strict CSP. Users sign in with email or Google (Privy embedded
wallet, never custodial) or a Solana wallet. Every quote uses a TypeScript port of the program's math, every trade
carries a 1% default price-protection guard (0.1–5%), and large trades are warned about above 5% price impact;
buys above 15% are blocked and sells above 15% need a second confirmation. The market page rebuilds the rules text and checks it against the on-chain `rules_hash` ("Locked on
Solana"). Spec: [webapp.md](webapp.md), UI direction: [design-brief.md](design-brief.md).

## Oracle: `oracle/`

The oracle turns published weather observations into a signed result. Forecasts, scouting reports and any LLM
output have no path into a signer.

| Part | Where | Job |
|---|---|---|
| Source registry | `sources.yaml`, `sources.lock.json`, `station-formats/`, `stations/` | Every settlement source with its reader, URL, time zone and schedule; reviewed station formats; display-only station bookmarks. |
| Readers | `src/engines/*`, `src/adapter.ts`, `src/depth-readers.ts` | Parsers for SNOTEL (USDA NRCS), JMA AMeDAS, MeteoSwiss, GeoSphere Austria, Météo-France, ACIS, and resort snow reports (HTML fields, JSON paths, text patterns). Backtested against stored fixtures. |
| Settlement | `src/settle.ts`, `src/depth.ts`, `src/rules.ts` | Deterministic: first saved publication per day; new-snow sum, or depth gain from daily morning anchors at the source's day boundary (08:00 for current stations; lower median within ±2 h; 2 cm noise floor). Canonical rules text and its SHA-256. |
| Checkers | `src/signer/` | Three independent processes that fetch, archive, pin and settle, read the chain, and answer the keeper. They hold no key. |
| Key holders | `src/keyd/` | One per checker. No network, `node:*` imports only, one oracle key, sign-once record with a high-water mark, re-checks every report. |
| Display recorder | `src/display-recorder*.ts` | Keyless "snow so far" feed for hand-settled markets. Display only. |
| PowScout inbox | `src/inbox/` | Private form for the scouting bot's reports: secret path plus per-sender token, strict parser, storage, alerts. Never used for settlement. |
| Admin tools | `src/admin/` | The beta's hand-settlement path: `create-market`, `set-opening-price`, `settle-manual`, `admin-resolve`, `depth-anchors`. The tools that send transactions print a dry run, require a typed `yes`, and write an evidence record; `depth-anchors` is an offline helper. |
| Opening odds | `tools/opening-odds/` | Line and opening price from the model ensemble and the calibrated factor table; refits after settlements. |

Spec: [oracle.md](oracle.md) (sections 1–16 core design, 18 manual settlement, 19 automatic settlement,
20 depth-gain markets, 21 fast station setup, appendix A the PowScout format) and the decision log
[oracle-decisions.md](oracle-decisions.md).

### Settlement flow

```mermaid
sequenceDiagram
    autonumber
    participant S as Station / resort
    participant C as Checkers a, b, c
    participant K as Key holders a, b, c
    participant P as Keeper
    participant X as pow_markets
    participant A as Anyone
    loop hourly (15 min near update time)
        C->>S: fetch and archive (first publication wins)
    end
    P->>C: request report for market
    C->>C: settle from own archive, check chain state
    C->>K: sign 175-byte report
    K->>K: re-check, never sign a different outcome
    K-->>C: signature
    C-->>P: signature + evidence
    P->>X: ed25519 precompile (2 of 3) + propose_resolution
    Note over X: Proposed · 2 h challenge window (earlier markets 12 h)
    A-->>X: dispute ($50 bond) → admin rules (or, after 7 days, the proposal stands)
    P->>X: finalize (no dispute)
    A->>X: redeem
```

During the devnet beta, steps 2–8 are done with `settle-manual` from saved evidence, and the localnet
rehearsal (`scripts/localnet-rehearse-settle.sh`) exercises the whole path end to end.

## Pricing: `research/pricing`, `oracle/tools/opening-odds`

A calibration study compared station-observed new snow with lead-consistent Open-Meteo forecasts over past
storms, by region and temperature band, and tested pricing rules out of sample. The approved rule (a reality
factor on the models' mean, an ensemble-based opening price clamped to 30–70%) is implemented by the opening-odds
tool, which records its inputs into each market's admin record and refits after settlements.
Spec and results: [pricing.md](pricing.md).

## Related

- **POW Map** ([map.pow.markets](https://map.pow.markets)): a separate, display-only snow map that reads the public
  `/api/markets` endpoint.
- **Powder Vault**: a design for a separate liquidity program (designed; not in this repository yet).
