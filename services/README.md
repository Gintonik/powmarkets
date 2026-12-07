# services

The off-chain services that keep markets moving and power the website. TypeScript on Node.js 24, one npm
workspace, tested with `node:test`. Every service refuses to run against anything but devnet or localnet.

| Folder                       | Service      | Job                                                                                                                                                                              | Spec                                       |
| ---------------------------- | ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ |
| [`common/`](common)          | (library)    | Cluster guard, config, key loading from systemd credentials, logging, RPC error handling, IDL coders, shared types.                                                              | [docs/services.md §1](../docs/services.md) |
| [`keeper/`](keeper)          | `pow-keeper` | Moves markets to their next state every 2 minutes (finalize, void, stale-dispute void), warns about disputes, and submits 2-of-3 signed reports once automatic settlement is on. | [docs/services.md §2](../docs/services.md) |
| [`faucet/`](faucet)          | `pow-faucet` | $100 of test powUSD per wallet per day, plus 0.05 SOL when a wallet runs low; per-IP, per-wallet and daily limits.                                                               | [docs/services.md §3](../docs/services.md) |
| [`relay/`](relay)            | `pow-relay`  | Fee payer: co-signs only the program's own user instructions, simulates first, enforces limits, so users never need SOL.                                                         | [docs/relay.md](../docs/relay.md)          |
| [`web/`](web)                | `pow-web`    | The site's API, leaderboard indexer (SQLite), profiles, nicknames, pictures, forecasts and RPC proxy. Holds no key.                                                              | [docs/webapp.md](../docs/webapp.md)        |
| [`systemd/`](systemd/system) |              | Hardened unit files (each service its own system user, credentials, no access to `/home`).                                                                                       |                                            |
| [`caddy/`](caddy)            |              | The Caddyfile for pow.markets and map.pow.markets.                                                                                                                               | [docs/webapp.md §1](../docs/webapp.md)     |

## Commands

```bash
npm ci
npm test                  # unit tests of all five packages
npm run test:integration  # against a local solana-test-validator (needs scripts/build-program.sh first; ~5 min)
npm run typecheck && npm run lint && npm run fmt:check
npm run build             # compiles to dist/ for the install scripts
```

## Records

- [`TEST-CONTRACT.md`](TEST-CONTRACT.md): the module interfaces the tests were written against, before the code.
- [`REVIEW-1-DECISIONS.md`](REVIEW-1-DECISIONS.md), [`REVIEW-2-DECISIONS.md`](REVIEW-2-DECISIONS.md),
  [`REVIEW-3-DECISIONS.md`](REVIEW-3-DECISIONS.md): the fixes decided after each review and security-audit round
  (IDs such as F1–F20 are referenced from tests).
- `web/TEST-CONTRACT.md`: the web API's test contract (a copy of `docs/test-contracts/web.md`).

Installation on the server is done by [`scripts/devnet-services-system.sh`](../scripts/devnet-services-system.sh)
(keeper, faucet) and [`scripts/devnet-web-system.sh`](../scripts/devnet-web-system.sh) (Caddy, pow-web, pow-relay).
