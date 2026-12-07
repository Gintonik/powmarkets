# Documentation

The design documents, in the order a new reader should take them. Each component spec opens with an **"In plain
words"** summary, then the exact rules; sections are numbered so code, tests and commits can cite them (for example
`SPEC §5.2` or `docs/oracle.md §20.3`).

## Start here

| # | Document | What you get |
|---|---|---|
| 1 | [../README.md](../README.md) | What pow.markets is, how a market works, quickstart. |
| 2 | [components/](components/README.md) | **One page per component** (14 parts): plain-words summary, files, how to run and test it, what it can and cannot touch, status. Review one piece at a time. |
| 3 | [ARCHITECTURE.md](ARCHITECTURE.md) | Every component, what it is trusted with, how settlement flows. |
| 4 | [../SPEC.md](../SPEC.md) | **The specification.** Market definition (§1), tokens (§2), AMM and fees (§3), lifecycle (§4), resolution and trust model (§5), data sources and rules hash (§6), every account and instruction (§7), invariants (§8), mainnet gate (§10), changelog. |

## Component specs

| Document | Covers |
|---|---|
| [services.md](services.md) | Keeper and faucet: shared rules (cluster guard, key loading), schedules, limits, systemd hardening, invariants, tests. |
| [webapp.md](webapp.md) | Web app and `pow-web`: processes and ports, wallets and cluster safety, the web API, leaderboard indexer, client trade rules, profiles, invariants, test plan, before-mainnet list. |
| [relay.md](relay.md) | Fee relay: the order of checks, allowed instructions, limits, threat model. |
| [oracle.md](oracle.md) | Oracle: resort sources and readers (§3), settlement computation (§4), missing data and VOID (§5), signers (§6), disputes and evidence (§8), threat model (§10), PowScout inbox (§13), manual settlement for the beta (§18), automatic settlement with key holders (§19), depth-gain markets (§20), fast station setup (§21), PowScout report format (appendix A). |
| [pricing.md](pricing.md) | Calibration study of forecasts versus observed snow, the approved pricing rule (§7), and the opening-odds tool spec (§11). |
| [design-brief.md](design-brief.md) | Product and visual direction for the app (with the clickable mockup in `app/mockup/`). |

## Decision records

Design decisions are numbered and kept with their rationale so the history of every rule is traceable.

| Record | Where |
|---|---|
| Oracle decisions 1–19 and D20–D59 | [oracle-decisions.md](oracle-decisions.md), with the reasoning in [oracle.md §17](oracle.md) |
| Web app decisions | [webapp.md §11](webapp.md), rulings after review in §13 |
| Relay rulings | [relay.md §13](relay.md) |
| Services decisions and review rounds | [services.md §8](services.md), [`services/REVIEW-1-DECISIONS.md`](../services/REVIEW-1-DECISIONS.md), [`REVIEW-2`](../services/REVIEW-2-DECISIONS.md), [`REVIEW-3`](../services/REVIEW-3-DECISIONS.md) |
| Program open decisions D1, D2 | [SPEC §5.5](../SPEC.md#55-trust-model-and-open-risks) |

## Test contracts

Interfaces written from the spec before the code, so tests could be written first.

| Contract | Copy used by the tests |
|---|---|
| [test-contracts/app.md](test-contracts/app.md) | [`app/TEST-CONTRACT.md`](../app/TEST-CONTRACT.md) |
| [test-contracts/web.md](test-contracts/web.md) | [`services/web/TEST-CONTRACT.md`](../services/web/TEST-CONTRACT.md) |
| (services) | [`services/TEST-CONTRACT.md`](../services/TEST-CONTRACT.md) |
| (oracle) | [`oracle/TEST-CONTRACT.md`](../oracle/TEST-CONTRACT.md) |

## Operations

| Document | Covers |
|---|---|
| [web-install.md](web-install.md) | Installing the website, API and relay on the server. |
| [oracle.md §14](oracle.md) | Installing the PowScout inbox and display recorder. |
| [oracle.md §18.8](oracle.md) | Runbook for creating and settling a market by hand. |
| [`../scripts/README.md`](../scripts/README.md) | What every script does. |

## Method

- [how-its-built.md](how-its-built.md): how the project is built: spec first, independent tests, gated review and audit.

## Not on `main` yet

- **Powder Vault** (designed, not in this repository yet): a separate liquidity program that seeds pools from one
  shared pot and takes the funds out gradually before the window. Design only; building is planned with the mainnet
  work.
