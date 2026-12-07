# Security policy

pow.markets runs on **Solana devnet with test funds only**. No real funds are at risk today, but we treat security
reports as if there were.

## Reporting a vulnerability

Please report privately, not in a public issue:

- through GitHub's **"Report a vulnerability"** (Security → Advisories) on this repository, or
- by email to **hello@pow.markets** with "security" in the subject.

Include what you found, how to reproduce it, and what an attacker could gain. We aim to reply within 72 hours.
Please give us a reasonable time to fix the issue before disclosing it.

## Scope

- The on-chain program in `programs/pow_markets` (devnet program `2uGhhkcaqa6wDZnk6TcQQzx396LJm9QoRVutte8TAjzb`).
- The oracle signing path: checkers, key holders, the report format and settlement computation (`oracle/`).
- The fee relay, faucet, keeper and web API (`services/`) and the web app (`app/`).

Out of scope: denial of service through volume, social engineering, and issues in third-party services
(Solana, Privy, wallet providers, data publishers).

## Known trust assumptions

The admin key is the program's upgrade authority and the dispute arbiter during the beta, and during hand
settlement one operator holds two of the three oracle keys. These are documented, accepted beta risks
([SPEC §5.5](SPEC.md#55-trust-model-and-open-risks), [docs/oracle.md §18](docs/oracle.md)); removing them is part
of the mainnet gate ([SPEC §10](SPEC.md#10-mainnet-gate-not-before-all-of-these)).
