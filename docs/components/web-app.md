# Web app (pow.markets site)

**Status:** live. The static site is served by Caddy at `https://pow.markets` (HTTP 200 on 2026-12-02); it talks only to devnet.

## In plain words

This is the website people use. It lists the snow markets, shows each market's forecast, rules and current price,
and lets people bet, cash in and see the season leaderboard. People sign in with email or Google (which gives them
their own wallet that the project never controls) or with their own Solana wallet. Every price on screen is
worked out exactly the way the on-chain program works it out.

## Where it lives

Folder: [`app/`](../../app) (Next.js 16, Pages Router, static export to `app/out/`). Overview: [`app/README.md`](../../app/README.md).

- [`src/pages/`](../../app/src/pages): the screens: `index.tsx` (markets), `m/` (market page, read as `/m/?id=<market_id>`), `bets/`, `season/`, `u/` (profile), plus about, FAQ, how-it-works, privacy and terms.
- [`src/lib/amm.ts`](../../app/src/lib/amm.ts): TypeScript port of the program's AMM math, checked against vectors generated from the Rust code.
- [`src/lib/tx.ts`](../../app/src/lib/tx.ts), [`src/lib/trade.ts`](../../app/src/lib/trade.ts): transaction builders and price-protection guards.
- [`src/lib/sign.ts`](../../app/src/lib/sign.ts), [`src/lib/send.ts`](../../app/src/lib/send.ts): checks what the wallet signed; sends and confirms.
- [`src/lib/cluster.ts`](../../app/src/lib/cluster.ts), [`src/lib/impact.ts`](../../app/src/lib/impact.ts): devnet check by genesis hash; price-impact warning and block.
- [`src/client/`](../../app/src/client): browser glue: API and RPC proxy calls, polling, Privy and wallet-adapter roots.
- [`scripts/gen-config.mjs`](../../app/scripts/gen-config.mjs), [`scripts/csp.mjs`](../../app/scripts/csp.mjs): build-time config (refuses non-devnet) and the Content Security Policy for Caddy.

## Inputs and outputs

- **Build reads:** only the public `config/devnet.json` and `config/web-devnet.json` (never `.env` or `keys/`).
- **Runtime reads:** `pow-web`'s `/api/*` (markets, rules, forecasts, leaderboard, profiles) and chain data through
  the `/api/rpc` proxy.
- **Sends:** user-signed transactions with only pow_markets user instructions, ATA `CreateIdempotent` and Compute
  Budget. With the relay enabled they go to `/api/relay/submit`; otherwise (relay off or unreachable) through `/api/rpc` with the
  user paying the fee. Test-money claims go to `POST /api/faucet`. Nicknames and pictures are wallet-signed
  messages to `pow-web`.
- **Stores:** small per-viewer settings in `localStorage` (units, last faucet claim time, price-protection setting, local trade history, pool acknowledgements).

Talks to:

- [pow-web.md](pow-web.md): all data and the RPC proxy.
- [anchor-program.md](anchor-program.md): the instructions it builds.
- [fee-relay.md](fee-relay.md): fee payment when enabled.
- [faucet.md](faucet.md): the test-money button.
- [ops-scripts.md](ops-scripts.md): `devnet-web-system.sh build` and `install` ship `app/out/`.

## Run and test

```bash
cd app
npm ci --ignore-scripts
npm test                    # unit tests (node --test) of the pure modules
npm run typecheck
npm run gen-config          # config/*.json -> src/generated/config.ts and market logos
npm run build               # gen-config, next build, then the CSP file in out-meta/csp.caddy
npm run gen:amm-vectors     # regenerate the Rust AMM vectors (needs cargo)
```

`npm run build` refuses (exit 2) unless the config says devnet. A full `next build` can need more than 1 GB of
memory; on the server use `NODE_OPTIONS=--max-old-space-size=1024` with other units stopped. Browser click-tests run on
GitHub Actions ([`.github/workflows/web-e2e.yml`](../../.github/workflows/web-e2e.yml)) against a local validator.

## Security boundaries

- **No keys:** the app holds no private key. Email and Google sign-in uses a Privy embedded wallet that the project
  never controls; external wallets sign in the wallet itself (webapp.md §2.3).
- **Devnet only:** no transaction is built unless the build config is devnet and the RPC genesis hash matches
  (webapp.md §2.1, W4).
- **What it can send:** only pow_markets user instructions, ATA `CreateIdempotent` and Compute Budget; a signed
  message that differs from what the user confirmed is refused, apart from the wallet's own Compute Budget or
  read-only Lighthouse additions (W7; relay.md §13.3 ruling 31).
- **Price protection:** every trade carries guards from a fresh quote, default 1%, adjustable 0.1–5%; buys above
  15% price impact are blocked, above 5% warned (webapp.md §5.2, §5.2a, W6, W18).
- **Rules check:** a market whose rules text does not match its on-chain `rules_hash` shows no rules or source and
  offers no buy (W9).
- **Static and locked down:** no server code (no SSR, middleware or route handlers; a test checks); Caddy serves it
  with a strict CSP (no `unsafe-eval`, inline scripts hash-listed) and security headers (webapp.md §1.3, §1.4, W16).
- **No secrets in the bundle:** the paid RPC key never reaches the browser; the install scan checks `app/out` (W2).

## Spec and tests

- Spec: [docs/webapp.md](../webapp.md) §1 (architecture, CSP, build config), §2 (cluster safety, wallets),
  §5 (client trade rules), §8 (invariants), §9 (test plan); UI: [`app/mockup/index.html`](../../app/mockup/index.html)
  and [docs/design-brief.md](../design-brief.md); test contract [`app/TEST-CONTRACT.md`](../../app/TEST-CONTRACT.md); SPEC §6.8.
- Tests: [`app/test/unit`](../../app/test/unit) (about 421 tests, including AMM vectors and property tests against
  the Rust math), plus the browser click-tests in `web-e2e.yml`.
