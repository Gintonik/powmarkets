# app

The pow.markets web app: Next.js 16 (Pages Router) as a static export, devnet only. Spec: `docs/webapp.md`,
UI spec: `app/mockup/index.html` and `docs/design-brief.md`, test contract: `TEST-CONTRACT.md`.

## Where to start

- `src/pages/index.tsx` is the market list, `src/pages/m/` the market page (trade panel, forecast, rules),
  `src/pages/bets/`, `src/pages/season/` and `src/pages/u/` the bets, leaderboard and profile pages.
- `src/lib/amm.ts` is the TypeScript port of the program's AMM math, checked against vectors generated from the
  Rust code (`test/gen/amm-vectors`).
- `src/lib/tx.ts` builds the program's instructions; `src/lib/send.ts` and `src/client/` send them through the
  fee relay.

## Commands

```
npm ci --ignore-scripts
npm test                       # unit tests (node --test, pure modules in src/lib)
npm run gen-config             # config/devnet.json + config/web-devnet.json -> src/generated/config.ts
NODE_OPTIONS=--max-old-space-size=1024 npx next build   # static site in out/
node scripts/csp.mjs --out-dir out --write out-meta/csp.caddy
```

`npm run build` does the last three steps in order. The build refuses (exit 2) unless the config says devnet.
It reads only the two public config files, never `.env` or `keys/`.

- `src/lib/*` pure, tested modules (quotes ported from `programs/pow_markets/src/math.rs`, guards, impact,
  transaction builders, status, snow text, regions).
- `src/client/*` browser glue: API and RPC proxy calls, polling hooks, sending and confirming, Privy bridge.
- `src/components/*`, `src/pages/*` the screens.
- `src/client/idl.json` is a trimmed copy of the program IDL (instruction discriminators and error names).
  Refresh it from `target/idl/pow_markets.json` when the program changes.
- Privy: `PrivyRoot.tsx` loads only when `privyAppId` in `config/web-devnet.json` is a real App ID. With the
  placeholder the app shows "Sign-in not configured yet".
- `stubs/react-native-0.88.1.tgz` is an empty stand-in package: only the Android mobile-wallet code of
  `@solana-mobile` asks for `react-native`, which this web app never loads (see `overrides` in `package.json`).
- Browser click-tests run on GitHub Actions (`.github/workflows/web-e2e.yml`).
