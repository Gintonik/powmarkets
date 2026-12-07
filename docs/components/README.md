# Components

POW Markets is built from fourteen parts. Each has its own page with the same sections, so a reviewer can
check one piece at a time:

- **In plain words:** what it does, for anyone.
- **Where it lives:** folders and key files.
- **Inputs and outputs:** what it reads and writes, and which other parts it talks to.
- **Run and test:** exact commands.
- **Security boundaries:** what it can and cannot touch, and what enforces that.
- **Spec and tests:** where the rules and the tests are.

Status: **live** = running on Solana devnet; **operator tool** = run by the operator when needed.

## The parts

| # | Component | What it does | Status |
|---|---|---|---|
| 1 | [pow_markets program](anchor-program.md) | The on-chain rules: YES/NO shares, the trading pool, fees, results, challenges, payouts. | live |
| 2 | [Web app](web-app.md) | The pow.markets website people use to sign in, read markets and trade. | live |
| 3 | [Web API and indexer (pow-web)](pow-web.md) | Answers the website's questions: markets, forecasts, rules text, leaderboard, profiles, pictures. Holds no keys. | live |
| 4 | [Fee relay (pow-relay)](fee-relay.md) | Pays the network fees for players' trades after checking each one. | live |
| 5 | [Faucet (pow-faucet)](faucet.md) | Hands out $100 of test funds per wallet per day. | live |
| 6 | [Keeper (pow-keeper)](keeper.md) | A robot that moves markets to their next step on time: finalise, void, close stale disputes. | live |
| 7 | [Oracle readers](oracle-readers.md) | Read automatic snow-depth stations and turn their readings into daily numbers. | live |
| 8 | [Display recorder and stations](display-recorder.md) | Keeps "snow so far" on the site up to date; fast setup of new stations. | live |
| 9 | [Settlement computation](settlement-tools.md) | The exact, repeatable rules that turn saved readings into a result. | live |
| 10 | [Checkers and key holders](checkers-and-key-holders.md) | Three independent checkers and three offline key holders that sign results automatically; at least 2 of 3 must agree. | live |
| 11 | [PowScout inbox](powscout-inbox.md) | A private mailbox for the scouting bot's market ideas. Never used to settle. | live |
| 12 | [Pricing and opening odds](pricing.md) | Sets each market's line and opening price from weather models; the study behind it. | operator tool |
| 13 | [Admin command-line tools](admin-clis.md) | How the operator creates and prices markets and rules on challenges. | live |
| 14 | [Installers and operations](ops-scripts.md) | Scripts and service files that install and harden everything on the server; the commit gate and CI. | live |

## How they connect

```mermaid
flowchart LR
    subgraph People
        P[Players]
        OP[Operator and project lead]
    end
    APP["2 Web app"]
    WEB["3 pow-web"]
    RELAY["4 Fee relay"]
    FAUCET["5 Faucet"]
    PROG[("1 pow_markets program")]
    KEEPER["6 Keeper"]
    READERS["7 Oracle readers"]
    REC["8 Display recorder"]
    SETTLE["9 Settlement computation"]
    CHK["10 Checkers and key holders"]
    INBOX["11 PowScout inbox"]
    PRICE["12 Pricing"]
    ADMIN["13 Admin tools"]
    OPS["14 Installers"]

    P --> APP
    APP --> WEB
    APP --> RELAY --> PROG
    APP --> FAUCET
    WEB -->|reads| PROG
    REC -->|snow so far| WEB
    READERS --> REC
    READERS --> CHK
    SETTLE --> CHK
    CHK -->|signed result, 2 of 3| KEEPER
    KEEPER --> PROG
    OP --> ADMIN
    PRICE --> ADMIN
    ADMIN --> PROG
    INBOX -.->|market ideas| OP
    OPS -.->|installs| WEB & RELAY & FAUCET & KEEPER & REC & INBOX
```

Solid arrows are live paths; dotted ones are hand-offs.

**Suggested order for a reviewer:** start with the program (1), since everything else serves it. Then follow
a market's life: pricing (12) and admin tools (13) open it; players use the web app (2), pow-web (3), the relay
(4) and the faucet (5); the keeper (6) moves it along; the readers (7), settlement computation (9) and the
checkers (10) decide the result. Wider context: [../ARCHITECTURE.md](../ARCHITECTURE.md) and [../../SPEC.md](../../SPEC.md).
