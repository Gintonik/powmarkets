# pow.markets — Web app v1 (SPEC v0.9, design approved 2026-11-30 with the decisions in §11)

> Maintained by the `architect` role. Referenced from SPEC.md §6.8. **No program change.** Devnet and localnet only.
> The approved clickable mockup (`app/mockup/index.html`) and `docs/design-brief.md` are the UI spec
> for screens and words; this file is the spec for everything behind them. Where they disagree, §12 lists it.
> The fee relay is specified in [`docs/relay.md`](relay.md). Test contracts: `docs/test-contracts/app.md` and
> `docs/test-contracts/web.md` (to be copied to `app/TEST-CONTRACT.md` and `services/web/TEST-CONTRACT.md`).

**In plain words**

1. The website is a set of ready-made pages that our web server (Caddy) hands out, plus one small helper
   program on the server (`pow-web`) that answers the pages' questions: which markets exist, what the
   forecast says, who leads the season, and what nickname a wallet uses. It holds no keys and can't move money.
2. It only ever talks to the Solana **test** network (devnet). If anything points it somewhere else, it stops
   and shows "wrong network" instead of doing anything.
3. People sign in with email or Google (through **Privy**, which gives them their own wallet that we never
   control) or with their own Phantom, Solflare, Jupiter or Backpack wallet.
4. Every price the app shows is calculated exactly the way the on-chain program calculates it, and every bet
   carries a "cancel if the price moves more than 1%" guard (adjustable from 0.1% to 5%), so nobody can
   squeeze a bet. Every bet shows how much it moves the price; above 5% the app warns, above 15% it refuses.
5. Each market page shows where the result comes from and the exact written rules, and checks that the rules
   match the fingerprint stored on-chain. If they don't match, the page warns people and stops new bets.
6. "Snow so far" is never blank: it shows the resort's latest published number from our saved copies, with the
   page's own update time, or "Waiting for first report" before there is one. It is not the settlement number.
7. Forecast charts come from Open-Meteo, fetched by our server about once an hour. If that is down, the page
   says so; forecasts never decide a result.
8. There are two leaderboards a year: "Winter 2026/27" (1 Nov–30 Apr) and "Winter 2027 South" (1 May–31 Oct).
   Profit counts only finished markets (money paid out minus money paid in). "Powder called" adds up the snow of
   every finished YES market where the person held YES. People without a nickname show as a short address.
9. Nicknames are set by signing a short message with your wallet (free, no transaction). Names are unique,
   plain letters and numbers only, and the project lead can hide an offensive one.
10. Until the **fee relay** is built, friends pay their own tiny network fees with the 0.05 SOL the test-money
   button already gives them. Then the relay pays the fees and account costs for everyone, for both email and
   wallet users, so playing never needs SOL (only challenging a result does).
11. The paid connection key (Helius) never reaches anyone's browser.

---

## 1. Architecture, processes, ports

### 1.1 Pieces

| Piece | Code | Runs as | Listens | Holds a key? |
|---|---|---|---|---|
| Static site | `app/` (Next.js 16, `output: 'export'`) → `app/out/` | files served by Caddy | — | no |
| Caddy | apt package `caddy` ≥ 2.8 | `caddy.service` (apt unit) | `:80`, `:443` | TLS keys only (Let's Encrypt) |
| Web API + indexer | `services/web` | `pow-web.service` | `127.0.0.1:8789` | **no key at all** |
| Faucet (exists) | `services/faucet` | `pow-faucet.service` | `127.0.0.1:8787` | mint authority, faucet wallet |
| Inbox (oracle) | `oracle/src/inbox` | `pow-inbox.service` | `127.0.0.1:8788` | no chain key |
| Fee relay (later) | `services/relay` | `pow-relay.service` | `127.0.0.1:8790` | `keys/relay.json` only (docs/relay.md) |

- **Decision: static export, no SSR process** (the recommendation is accepted). Reason: the server has 1 vCPU
  and 2 GB RAM; a Next.js server would cost 150–300 MB and a second attack surface for nothing, because all
  data is public and comes from the chain or `pow-web`. Consequences, all accepted:
  - No dynamic route segments for markets created after the build: the market page is `/m/?id=<market_id>`
    (query parameter), read on the client. Routes: `/` (Markets), `/m/`, `/bets/`, `/season/`, `/404.html`.
    `trailingSlash: true`, `images: { unoptimized: true }`. No `next/headers`, middleware, route handlers or
    server actions anywhere in `app/` (a test greps for them).
  - Security headers come from Caddy (§1.3), not `next.config`.
  - Fonts (Anton, Inter, JetBrains Mono, Permanent Marker) are self-hosted at build time (`next/font`), so the
    CSP needs no font or style host.
- **One process for API and indexer.** The indexer (§4) runs as a timer loop inside `pow-web` and writes its
  own SQLite file; the API reads it. One Node process (~80–120 MB) instead of two. The indexer can be turned off
  with `WEB_INDEXER=0` (then leaderboard routes answer `503 indexer_disabled`).
- **The relay is its own unit** (it holds `keys/relay.json`); `pow-web` never loads or reads any key file
  (invariant W1).
- Memory budget on pow-dev (1 vCPU, 2 GB + 4 GB swap): `pow-web` `MemoryMax=256M`, `pow-relay`
  `MemoryMax=192M`, both `CPUWeight=50` (the keeper and signers win under load). Caddy ~40 MB.
- **Builds do not run on pow-dev by default.** `next build` can need >1 GB; the operator builds `app/out/`
  on the dev PC (or on pow-dev with every non-essential unit stopped and `NODE_OPTIONS=--max-old-space-size=1024`),
  and `scripts/devnet-web-system.sh install` ships the built files like `services/*/dist` today.

### 1.2 Unit `pow-web.service`

Same pattern and hardening block as `pow-faucet.service` (docs/services.md §5: `DynamicUser=yes`,
`ProtectSystem=strict`, `ProtectHome=yes`, `PrivateUsers=yes`, the full `# --- hardening` block, one keyword
per `IPAddress*` line), plus:

- `ExecStart=/opt/pow-markets/node/bin/node /opt/pow-markets/services/web/dist/web/src/main.js`
- `EnvironmentFile=/etc/pow-markets/web.env` (root `0600`; holds `RPC_URL` with the Helius key), `StateDirectory=pow-web`.
- **No `LoadCredential` line at all.** `IPAddressDeny=link-local`, `IPAddressDeny=multicast` (it needs loopback
  for Caddy and outbound HTTPS to Helius and Open-Meteo). `MemoryMax=256M`, `CPUWeight=50`, `LimitNOFILE=1024`.
- Install order: `pow-faucet`, `pow-inbox`, `pow-web` (and later `pow-relay`) listening before Caddy reloads.
- The install script's F2 staging allowlist (docs/services.md §5) gains: `services/web/{package.json,dist/**}`,
  `app/out/**`, `app/out-meta/csp.caddy`, `services/caddy/Caddyfile`, `oracle/sources.yaml`,
  `oracle/sources.lock.json`, `oracle/display.yaml`, the built pure oracle modules `services/web` imports
  (`oracle/dist/**/{rules,display,days}.js` and their imports), `config/regions.yaml`, `config/web-devnet.json`.
- **Snow-so-far feed (§3.7):** `pow-web` gets `ReadOnlyPaths=/var/lib/pow-oracle-feed` and (D39)
  `ReadOnlyPaths=/var/lib/pow-oracle-feed-display` (written by the oracle's keyless cross-check job and the
  keyless display recorder; directory `0755`, files `0644`); it never connects to a signer socket or the
  inbox, and no `SupplementaryGroups` is added. The F2 secret scan runs over all
  of it (it must find no key array, no `.env`, no Helius key in `app/out`).

### 1.3 Caddy layout (`services/caddy/Caddyfile`)

```caddy
{
	email {$POW_ACME_EMAIL}          # operator's address for Let's Encrypt notices (env, not committed)
	admin unix//run/caddy/admin.sock   # never loopback TCP (see services/caddy/Caddyfile)
}

www.pow.markets {
	redir https://pow.markets{uri} permanent
}

pow.markets {
	# 1. Inbox: FIRST, exactly the oracle snippet (docs/oracle.md §14.5). Nothing else touches /in/*.
	handle /in/* {
		log_skip
		request_body {
			max_size 64KB
		}
		# Drop the Via header Caddy adds when proxying, so an up and a down inbox answer with the
		# same header names (the down path below also drops Server). Deferred: Caddy adds Via after
		# reverse_proxy's header_down runs, so "header_down -Via" left it in (verify (d), 2026-12-04).
		header {
			defer
			-Via
		}
		reverse_proxy 127.0.0.1:8788
	}

	# 2. Faucet: one exact route, POST only, straight to the faucet (pow-web is not in the path).
	@faucet {
		method POST
		path /api/faucet
	}
	handle @faucet {
		request_body {
			max_size 1KB
		}
		rewrite * /faucet
		reverse_proxy 127.0.0.1:8787
	}

	# 3. Relay (docs/relay.md ruling 18): only POST /api/relay/submit → /submit and GET /api/relay/info → /info,
	#    as named-matcher handles like the faucet's; /health is never public. See services/caddy/Caddyfile.

	# 4. Web API.
	handle /api/* {
		request_body {
			max_size 16KB
		}
		reverse_proxy 127.0.0.1:8789
	}

	# 5. Catch-all: the static site.
	handle {
		root * /opt/pow-markets/app/out
		encode zstd gzip
		try_files {path} {path}/index.html =404
		file_server
	}

	# Security headers: everything except /in/* (the inbox sets its own).
	@site not path /in/* /api/*
	@api path /api/*
	header @site {
		defer
		import /opt/pow-markets/app/out-meta/csp.caddy
		Strict-Transport-Security "max-age=31536000; includeSubDomains"
		X-Content-Type-Options "nosniff"
		X-Frame-Options "DENY"
		Referrer-Policy "no-referrer"
		Cross-Origin-Opener-Policy "same-origin-allow-popups"
		Permissions-Policy "camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()"
		-Server
	}
	header @api {
		defer
		Content-Security-Policy "default-src 'none'; frame-ancestors 'none'"
		Strict-Transport-Security "max-age=31536000; includeSubDomains"
		X-Content-Type-Options "nosniff"
		Referrer-Policy "no-referrer"
		-Server
	}

	handle_errors 502 503 504 {
		# Inbox down: answer exactly like the inbox's own 404 (headers and body), so /in/* looks the
		# same whether pow-inbox is up or down (oracle §14.5). Keep in sync with the inbox's 404.
		@inbox path /in/*
		handle @inbox {
			header {
				-Server
				Content-Type "text/plain; charset=utf-8"
				Cache-Control no-store
				Referrer-Policy same-origin
				X-Robots-Tag noindex
				X-Frame-Options DENY
				X-Content-Type-Options nosniff
				Content-Security-Policy "default-src 'none'; script-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'"
			}
			respond "Not found
" 404
		}
	}
}
```

Rules:
- **Order is load-bearing.** The compiled route order (`caddy adapt --config services/caddy/Caddyfile`) must be:
  `/in/*`, the faucet matcher, `/api/relay/*`, `/api/*`, catch-all. A test adapts the file and asserts this
  order in the JSON (Caddy sorts some `handle` blocks by matcher; the test catches any reordering).
- `/api/faucet`: Caddy's `reverse_proxy` replaces any client `X-Forwarded-For` with the real client address
  (no `trusted_proxies` configured), so the faucet's "rightmost XFF entry" is the client. **`faucet.env` must
  set `FAUCET_TRUST_PROXY=1` before this route goes live**; otherwise all users share one IP bucket
  (docs/services.md §3.1). `FAUCET_ALLOWED_ORIGIN` stays unset (same origin, no CORS needed). The faucet's
  `/health` is **not** exposed publicly; only `POST /api/faucet` is routed.
- `pow-web` and `pow-relay` use the same client-IP rule as the faucet (`WEB_TRUST_PROXY=1` /
  `RELAY_TRUST_PROXY=1`: the rightmost `X-Forwarded-For` entry, only when the TCP peer is `127.0.0.1`/`::1`;
  IPv6 grouped by /56).
- **HTTPS:** Caddy's automatic HTTPS (Let's Encrypt) for `pow.markets` and `www.pow.markets`; port 80 only
  redirects. Project lead actions: DNS `A`/`AAAA` records for both names pointing at pow-dev, and the ACME e-mail.
  The firewall opens exactly 80 and 443 (plus SSH). HSTS without `preload` (can be added after a month of
  stable HTTPS).
- `/api/*` JSON responses set their own `Cache-Control` (§3); static files get Caddy's defaults, plus
  `Cache-Control: public, max-age=31536000, immutable` for `/_next/static/*` (hashed names) via a
  `header /_next/static/* Cache-Control ...` line inside the catch-all.
- No Caddy access log for `/api/rpc` and `/api/relay/*` bodies (Caddy never logs bodies; query strings of these
  routes carry nothing secret).

**map.pow.markets** (approved 2026-12-01): a second site block in `services/caddy/Caddyfile` serves the
standalone POW Map from `/srv/pow-map/site` (try_files to `/index.html`, `/assets/*` immutable) and its data
from `/srv/pow-map/data` (`manifest.json`, `resort-snow.json`, `resorts.geojson` no-cache; `runs/*` immutable;
`.job.lock` and `runs/.*` are 404). Only `GET /api/markets` is proxied to pow-web; every other `/api/*` is a
404. `verify` (a2) checks the page, GET-only `/api/markets` and the hidden lock file.

### 1.4 Content Security Policy (static pages)

`app/out-meta/csp.caddy` is **generated by the build** (`app/scripts/csp.mjs`, run after `next build`) and
contains exactly one line `Content-Security-Policy "<policy>"`. The policy:

```
default-src 'self';
script-src 'self' <'sha256-…' for every inline script in app/out> https://challenges.cloudflare.com;
style-src 'self' 'unsafe-inline';
img-src 'self' data: blob:;
font-src 'self';
connect-src 'self' https://auth.privy.io https://*.rpc.privy.systems
            <WalletConnect/WalletLink hosts, only if enabled> <devnet wss, only if Privy needs it>;
frame-src https://auth.privy.io https://challenges.cloudflare.com <WalletConnect verify hosts, only if enabled>;
child-src https://auth.privy.io <WalletConnect verify hosts, only if enabled>;
worker-src 'self';
manifest-src 'self';
object-src 'none';
base-uri 'self';
form-action 'self';
frame-ancestors 'none';
upgrade-insecure-requests
```

- **Privy domains** (checked against Privy's CSP guide by the operator, 2026-11-30): `auth.privy.io` (login
  iframe and API; frame, child and connect), `*.rpc.privy.systems` (Privy's wallet RPC), and
  `challenges.cloudflare.com` (Privy's bot check; script and frame). Privy's guide also lists WalletConnect and
  Coinbase WalletLink hosts (`wss://relay.walletconnect.com`, `wss://relay.walletconnect.org`,
  `wss://www.walletlink.org`, `https://explorer-api.walletconnect.com` in `connect-src`;
  `https://verify.walletconnect.com`, `https://verify.walletconnect.org` in `frame-src`/`child-src`). They are
  added **only** if the implementer enables WalletConnect (mobile wallets without an in-app browser); not needed
  for the four Solana wallets through their extensions or in-app browsers. `csp.mjs` holds the host list in one
  constant so a change is one reviewed line, and the implementer re-checks it against Privy's guide when pinning
  the Privy version.
- `connect-src` has **no Solana HTTP RPC host**: the browser reaches the chain only through `/api/rpc` (§3.6) and
  the relay, and our own code never opens a Solana websocket (it polls; §5.8). Privy's wallet UI is pointed at
  the same `/api/rpc` (§2.3). If the pinned Privy version insists on an RPC-subscriptions URL, it gets the
  **public** `wss://api.devnet.solana.com` (no key), added to `connect-src` with a note in the PR; never Helius.
- No `'unsafe-eval'` and no `'unsafe-inline'` in `script-src`. Inline scripts that Next.js writes into the
  exported HTML are allowed by hash only; `csp.mjs` fails the build if an inline `<script>` (other than
  `type="application/json"`) is found whose hash it did not add. (The implementer may use the Pages Router,
  whose only inline script is `__NEXT_DATA__` as JSON, to keep this list empty.) `'wasm-unsafe-eval'` is added
  only if a pinned dependency is shown to need it, noted in the PR.
- `style-src 'unsafe-inline'` is accepted (Privy's modal and React `style=` attributes need it; style injection
  cannot run code under this policy).
- Wallet extensions (Phantom, Solflare, Jupiter, Backpack) inject their own content scripts, which page CSP
  does not block; Wallet Standard needs no extra host.

### 1.5 Build-time configuration (public only)

- `app/scripts/gen-config.mjs` (run before `next build`) reads `config/devnet.json` and
  `config/web-devnet.json` and writes `app/src/generated/config.ts`:
  `{ cluster, genesisHash, programId, usdcMint, admin, faucetWallet, keeper, oracleSigners, relayFeePayer|null,
  privyAppId|null, siteOrigin }`.
- `config/web-devnet.json` (new, committed, public): `{ "siteOrigin": "https://pow.markets",
  "privyAppId": "PRIVY_APP_ID_PLACEHOLDER", "relayFeePayer": null, "walletConnect": false }`.
  `privyAppId` equal to the placeholder (or missing) → the email/Google buttons are hidden and only external
  wallets are offered. The Privy App ID is public client config; **no Privy app secret exists anywhere in
  this design** (§2.4).
- `gen-config.mjs` refuses (exit 2) when `cluster` is not `devnet` (or `localnet` with
  `POW_APP_ALLOW_LOCALNET=1`, tests only), when any address is not base58 32 bytes, or when `siteOrigin` is not
  `https://…` (or `http://127.0.0.1:<port>` for localnet). `genesisHash` is the devnet hash constant
  (`EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG`), or the localnet hash passed in by the test harness.
- Nothing secret is ever read by the app build: not `.env`, not `keys/`, not `/etc/pow-markets`. A test greps
  `app/out` for the Helius host and for any 64-number array.

### 1.6 Dependencies

- Exact versions only in `app/package.json` and `services/web/package.json` (no `^`, `~`, `*`, ranges, tags
  or git URLs); lockfiles committed; installs with `npm ci --ignore-scripts`.
- **Every pinned version must have been published at least 14 days before it is added** (checked with
  `npm view <pkg>@<ver> time` by whoever adds it; the date goes in the PR). Upgrades follow the same rule.
- Expected set (the implementer pins exact versions, each ≥ 14 days old):
  - `next@16.x`, `react`/`react-dom` 19 (Privy supports React 18/19);
  - `@privy-io/react-auth` (checked by the operator: 3.52.1 is current on 2026-11-30; pin it or the newest
    version that is ≥ 14 days old) and its Solana peer add-ons `@solana/kit`, `@solana-program/system`,
    `@solana-program/token`, `@solana-program/memo`. Privy does not need `@solana/web3.js`. Whether the pinned
    Privy works with `@solana/kit` 8.x is **unverified**: the first PR must include a passing `next build`
    with `output: 'export'` and a devnet-config smoke test of the Privy provider;
  - for our own transaction building and decoding: `@solana/web3.js@1.98.4` and `@anchor-lang/core` (same as
    services, so the IDL coder and golden vectors are shared). The implementer may instead build with
    `@solana/kit` only if the same golden builder tests pass; two Solana libraries in the bundle are accepted
    (size noted in the PR);
  - `@solana/wallet-adapter-react` only as the fallback of §2.3.
  No analytics, no third-party scripts, no CDN.

### 1.7 Market logos (design decision 2026-12-01)

There is no library of resort logos. A market gets a logo only when it is opened and someone saves one file
for it; every other market shows a mountain with its country's flag (country from the source's time zone in
the confirmed rules; no flag when the rules are not confirmed or the zone is not in the list in
`app/src/lib/resort-mark.ts`).

**Add a logo for market N** (N is the market id, as in `/m/?id=N`):

1. Save the resort's official logo as `app/public/markets/N.svg` (preferred), `N.png` or `N.webp`, at most
   60 kB, from the resort's own site. One file per market.
2. Commit it and rebuild the app (`npm run build`). That is all: no config or server change.

The build lists the files (`scripts/gen-logos.mjs`, run with `gen-config`) and refuses to build when a file is
misnamed, is a symlink, has two files for one market, is not what its extension says, is over 60 kB, or is an
SVG with anything outside a small allow-list (no scripts, event handlers, links to other files, embedded
images, `foreignObject`, comments or doctype). An SVG from a resort site usually needs cleaning first (for
example `svgo`, then remove `<?xml ...?>` and comments). A logo that is white on transparent needs its colour
changed, because the tile is light. Logos are served from our own site only (CSP `img-src 'self'`), never
hotlinked. Market ids are per deployment: a fresh devnet deploy starts again at 0, so remove old files then.

## 2. Cluster safety and wallets

### 2.1 The app refuses non-devnet

1. At build: §1.5 (`gen-config.mjs` refusal).
2. At page load, before any wallet action: `GET /api/config` and `getGenesisHash` through `/api/rpc`. The app
   shows a full-screen "Wrong network. Nothing was sent." page and **builds no transaction** if:
   the RPC genesis ≠ the built `genesisHash`; `/api/config` `cluster`, `program_id` or `usdc_mint` differ from
   the built config ("App out of date. Reload."); or either call fails three times (then "Can't reach the
   test network", with a retry button; reads may still show cached data, no transaction).
3. Every transaction the app builds uses only the built `programId` and `usdcMint`, a blockhash fetched through
   `/api/rpc`, and is sent through `/api/rpc` or the relay, never by the wallet's own RPC (§2.3).

### 2.2 The web API runs the services cluster guard

`pow-web` start order: env → config (`loadConfig`, docs/services.md §1) → **`assertAllowedCluster`**
(docs/services.md §1.1, on `RPC_URL`) → IDL (`loadIdl`, address = `programId`) → program check (executable) →
`sources.yaml` (+ lock) → DBs → listen on `WEB_HOST:WEB_PORT`. Any refusal exits 2 (`RefusalError`);
`WEB_HOST` other than `127.0.0.1` → refuse. It loads no key and imports no key loader (W1). The relay uses the
same guard (docs/relay.md).

### 2.3 Wallets and sign-in (design decision 2026-11-30)

- **Privy** provides email and Google sign-in with a Solana **embedded wallet** per user (embedded wallets run
  in an `auth.privy.io` iframe). Privy is client-only: one `'use client'` provider at the app root. Static export
  is expected to work but must be confirmed by `next build` in the first PR (§1.6).
- **External wallets, preferred path: one connect flow through Privy.** Privy's external connectors cover
  Phantom, Solflare, Backpack and Jupiter plus any detected Wallet Standard wallet
  (`toSolanaWalletConnectors()`, `walletChainType: 'solana-only'`). So `@solana/wallet-adapter` is probably
  unnecessary.
- **Fallback:** if any of the four fails the test matrix through Privy, direct connectors through Wallet
  Standard (`@solana/wallet-adapter-react` with `wallets: []`, auto-detected) are added for the external wallets,
  and Privy keeps only email/Google. The choice is recorded in the PR with the matrix: connect, sign message,
  partially sign a relay transaction, on desktop and in each wallet's mobile in-app browser.
- **Privy cluster config:** `config.solana.rpcs['solana:devnet']` only (no mainnet entry), with the HTTP RPC
  set to `https://pow.markets/api/rpc` (localnet tests: the test origin), so Privy's own wallet UI also never
  sees the Helius key and stays on devnet (see §1.4 for a subscriptions URL, if Privy requires one).
- **Free plan:** Privy's free plan covers 0–499 monthly users, enough for the friends group.
- **What the design needs from the sign-in provider (and Privy must be checked for):**
  1. It signs a transaction **as a non-fee-payer**: the message's fee payer (account 0) is the relay (or, before
     the relay, the user); the wallet adds only its own signature and returns the transaction unchanged
     (`signTransaction`, partial signing). It must not add, remove or reorder instructions.
  2. It supports devnet (cluster configured to devnet only; the app never configures mainnet).
  3. It signs arbitrary messages (`signMessage`) for nicknames (§4.6).
  4. **No custody:** we never hold a key, share, recovery secret or "authorization/session signer" that can sign
     for a user. Privy features that would give our server signing power over user wallets (server wallets,
     session signers, delegated actions, authorization keys) are **not used**. Users can export their key
     through Privy.
  5. No provider gas sponsorship: our relay pays fees (docs/relay.md); the provider never becomes fee payer.
- **How each wallet signs as non-fee-payer.** Embedded (Privy): `useSignTransaction` / `signTransaction` with no
  broadcast, or `signMessage` over the serialized message followed by adding that signature at the user's
  signer position (Privy's own Solana gas-sponsorship guide uses exactly our pattern: server key as fee payer at
  index 0, user signs, server checks and broadcasts). External: the wallet's `signTransaction`; for a Wallet
  Standard wallet the app calls the wallet's own `solana:signTransaction` / `solana:signMessage` with `chain:
  "solana:devnet"` (from the config's cluster), because the adapter leaves the chain out and some wallets (Otta,
  2026-12-06) read that as mainnet and refuse. Nothing is refused up front (some wallets list only mainnet yet sign
  Devnet): the wallet decides, and "switch it to Devnet" shows only when its refusal is about the network
  (`chainRefusal` in `lib/standard-sign.ts`). Ledger keeps the adapter. A message signature waits 60 s at most. Both return the
  signed bytes to our code; one helper `signAsUser(wallet, messageBytes) → signedTxBytes` hides the difference
  and is what the tests stub.
- **Sign, then we send.** For every wallet the app calls `signTransaction` (never `signAndSendTransaction`) and
  submits the signed bytes itself: to the relay (relay on) or to `/api/rpc` `sendTransaction` (relay off). So a
  wallet set to mainnet can never land a devnet transaction somewhere else (a devnet blockhash is unknown
  there anyway), and both paths treat embedded and external wallets the same.
- A wallet that modifies the message while signing (e.g. adds its own guard instructions) is detected: the
  app compares the returned message bytes with what it built and, if different, refuses to send ("This
  wallet changed the transaction; nothing was sent"). Such a wallet can still be used without the relay only
  if the change is the wallet's documented behaviour and the project lead approves it (not in v1).
- Phantom and others show a warning on devnet unless "testnet mode" is on; the sign-in screen tells external
  wallet users to turn it on (one line, plain words).
- **Privy confirmation popup:** for embedded wallets the app's own "Check your bet" screen is the confirmation,
  and Privy's own signing popup is turned off (design decision 8, decided for devnet; revisit before real money).
  External wallets always show their own popup.

### 2.4 Do the relay or web API need Privy token verification? **No.**

- The relay pays fees only for transactions **signed by the wallet that acts** (the user's signature over the
  exact message is verified, docs/relay.md check 5); a Privy session token would prove nothing more about that
  wallet. Fee abuse is bounded by per-wallet, per-IP and global limits, which a token would not tighten (anyone
  can open many email accounts, or use Phantom).
- Nicknames are proven by a signed message (§4.6). Everything else in the API is public read-only data.
- So **no Privy app secret is used or stored**. If a later feature needs it (e.g. one faucet claim per verified
  e-mail), the secret goes only into a root-`0600` env file under `/etc/pow-markets/` (never git, never the
  app build), loaded by the one service that needs it, and this section is amended first.

## 3. Web API contract (`services/web`, `127.0.0.1:8789`, reached as `/api/*`)

### 3.1 Conventions

- JSON only. `u64` amounts and IDs are **decimal strings**; unix times (`i64`) and small integers are numbers.
  Money is always micro-USDC (6 decimals) as a decimal string; the API never sends floats for money.
- Errors: `{"error":"<code>","message":"<plain English>","retry_after_s"?:n}`. Unknown route 404 `not_found`;
  wrong method 405 `method_not_allowed`; `POST` without `Content-Type: application/json` or with a body over the
  route's cap 400 `bad_request`.
- Rate limits (in memory, sliding windows, per client IP per §1.3): all `GET` 240 / 60 s → 429
  `too_many_requests`; `POST /api/nickname` 10 / 3600 s; `/api/rpc` §3.6. A refused request never reaches the
  chain or Open-Meteo.
- `POST` routes require `Origin` (when present) to equal `WEB_ORIGIN`, else 403 `bad_origin`. No cookies, no
  sessions, no CORS headers (same origin only).
- Logs: JSON lines (services `log.ts`); never the RPC URL path/query, request bodies of `/api/rpc`, signatures,
  or full IPs (log a salted hash).

### 3.2 Chain snapshot (shared by every market route)

A background loop every `WEB_POLL_S` (default 10 s, allowed 5–60): one `getProgramAccounts` (memcmp on the IDL
`Market` discriminator, `confirmed`) and one `getMultipleAccounts([Config, Clock sysvar])`. Accounts that fail
to decode are logged and skipped. The snapshot keeps `chain_now` (Clock `unix_timestamp`), `slot`,
`paused`, every market, and appends a price point `(market_id, chain_now, y, n)` when `y` or `n` changed since
the last point (at most one point per market per 60 s; the last change in a minute wins). Before the first
successful poll, market routes answer 503 `chain_unavailable`. If the last successful poll is older than 60 s,
responses carry `"stale": true`.

**Phase** (derived; the UI's single source for what to show and allow), first matching row wins
(`now` = `chain_now`):

| Condition | `phase` | UI words (mockup) |
|---|---|---|
| `status = Finalized`, `outcome = Yes` / `No` / `Void` | `settled_yes` / `settled_no` / `called_off` | "Settled YES", "Settled NO", "Called off" |
| `status = Disputed` | `challenged` | "Challenged · the admin decides by {ruling_deadline}" |
| `status = Proposed` | `result_in` | "Result in · {value} cm" |
| `status = Created` | `opening` | hidden from the feed; direct link shows "Opening soon" |
| `status = Trading`, `now ≥ window_end` | `waiting` | "Waiting for a result" |
| `status = Trading`, `Config.paused` | `paused` | "Betting is paused" |
| `status = Trading` | `open` | "Closes in …" |

### 3.3 Off-chain market metadata and the rules check

`pow-web` loads, at start (refusal exit 2 on any error) and on `SIGHUP` (on error: keep the old data, `error`
log):
- `oracle/sources.yaml` and its lock (`WEB_SOURCES`, docs/oracle.md §3.9), through the oracle's own loader;
- `oracle/display.yaml` (`WEB_DISPLAY`), through the oracle's `oracle/src/display.ts`
  `loadDisplay(path, { sources, regions })` (regions from `config/regions.yaml`). Entries are keyed by
  `source_id`: `name`, `url`, `field_label`, `place`, `region`, `lat`, `lon`, `elevation_m`,
  `units_hint: us | metric`. The display file is **not** part of the rules text, is never read by signers, and
  may change at any time (owned by the maintainers of that component).

All oracle code is **imported, never copied**: `oracle/src/rules-input.ts` `matchRules` (which uses
`oracle/src/rules.ts` `buildRulesText` and `rulesHash`), `oracle/src/display.ts` `loadDisplay`, `oracle/src/days.ts`
for window days. For each market:

1. Find the `sources.yaml` entry with `id == source_id`. None → `rules_status = "unknown_source"`. Status not
   `enabled` and not `retired` → `"source_not_enabled"`.
2. `matchRules` rebuilds the rules text from the market account (`market_id`, `threshold_mm`, `window_start`,
   `window_end`, `dispute_window`, `dispute_bond`) and the `sources.yaml` entry (the rules' resort name, `name`,
   `url`, `tz`, the named backup), exactly as the signers do: v4 for a depth-gain source, v2 or v3 (with the
   backup) for new snow.
3. One candidate's `rulesHash(text) == rules_hash` → `"ok"`; otherwise `"mismatch"`. pow-web has no candidates
   of its own, so `"ok"` means the signers' rules match accepts the rules.
4. Only with `"ok"` does the API return `rules_text`, the `source` block and the window days; otherwise those are
   `null`, and every non-`ok` status raises one `error` log line `rules_check_failed` per market and status per
   process start, with `hidden: true` and the reason (operator only; never sent to players).

**Effect of a non-`ok` market (replacing design decision 3):** it is off the site for
players, with no warning tag or copy anywhere: `/api/markets` leaves it out (so the home page, the featured spot
and the POW Map don't have it), `/api/markets/{id}` says `listed: false`, and its page reads "We couldn't find
that market." to everyone who doesn't hold it. Its holders still reach it from My bets (`?all=1`) and keep every
exit (sell while trading, merge, remove liquidity, redeem, challenge), because it must never trap funds (SPEC §4
spirit); buy, mint and add-liquidity stay blocked ("Betting is closed on this market.").

**Which name and link the page shows.** The "Settles from" link text and target are always the hash-verified
rules values (`sources.yaml` `name` and `url`). From `display.yaml`: `name` is the short label on cards ("Settles
from Alta Ski Area"), `field_label` the description line under "Settles from", `place` and `region` the card
header, `lat`/`lon`/`elevation_m` the forecast point (§3.5), `units_hint` the inch display (§5.9). A display `url`
that differs from the rules URL is never used as a link (`warn` log once). A market whose `source_id` has no
display entry shows the rules name, `null` for the rest, and no forecast. The rules text is always the
authoritative statement.

### 3.4 Routes

**`GET /api/health`** → `200 {"ok":true,"cluster","program_id","slot","chain_now","stale","indexer":{"enabled",
"indexed_through_slot","lag_s"},"forecast":{"last_ok_at"}}`; `503 {"ok":false,"reason"}` before the first poll.
`Cache-Control: no-store`.

**`GET /api/config`** → `200 {"cluster","genesis_hash","program_id","usdc_mint","fee_vault","config":{"fee_bps",
"protocol_fee_share_bps","dispute_window","dispute_bond","paused"},"relay":{"enabled":bool,"fee_payer":base58|null}}`.
`relay.enabled` comes from `WEB_RELAY_ENABLED` and a successful `GET 127.0.0.1:8790/info` within the last 60 s
whose `fee_payer` equals `config.relay` (else `false`). `Cache-Control: public, max-age=30`.

**`GET /api/markets`** → `Cache-Control: public, max-age=5`

```
200 { "chain_now": 1764522000, "slot": 312345678, "paused": false, "stale": false,
      "markets": [ MarketSummary, ... ] }        // every decodable market, market_id ascending
MarketSummary = {
  "market_id": "12", "address": "<base58>", "resort": "Alta",
  "status": "Trading", "phase": "open", "outcome": null,            // "Yes" | "No" | "Void" | null
  "threshold_mm": 300, "window_start": 1764597600, "window_end": 1764856800,
  "first_day": "2025-12-01", "last_day": "2025-12-03",
  "source_id": 7, "opening_p_bps": 4600, "low_confidence": false,
  "fee_bps": 200, "protocol_fee_share_bps": 2500,
  "dispute_window": 43200, "dispute_bond": "5000000",
  "y": "…", "n": "…", "total_shares": "…",
  "price_yes_bps": 4612,            // floor(n·10000/(y+n)); null when y+n = 0
  "report": null | { "outcome": "Yes"|"No", "value_mm": 250, "observed_until": …,
                     "proposed_at": …, "dispute_deadline": … },
  "dispute": null | { "disputer": "<base58>", "disputed_at": …, "ruling_deadline": … },
  "volume_usdc": "1284000000" | null,   // indexer: Σ buy amount_in + Σ sell amount_out; null if indexer off
  "rules_status": "ok",
  "source": null | { "name", "url", "publisher", "kind", "tz",              // sources.yaml, hash-verified
                     "short_name"|null, "field_label"|null, "place"|null,   // display.yaml
                     "region"|null, "units_hint": "us"|"metric"|null },
  "snow_so_far": SnowSoFar          // §3.7; never null
}
```

**`GET /api/markets/:id`** (`:id` = decimal `u64`, else 400 `bad_request`; unknown → 404 `not_found`) →
`MarketSummary` plus `"rules_text": string|null`, `"rules_hash": "<64 hex>"`, `"window_days": [{"date":
"YYYY-MM-DD","start":unix,"end":unix}]|null` (the source's measuring days inside the window, from the oracle's
pure `days.ts`; null unless `rules_status = ok`), and `"price_history": [[unix, price_yes_bps], ...]` (all stored
points, plus a first point `[first_seen, opening_p_bps]`; at most 500 points, evenly thinned).
`Cache-Control: public, max-age=5`.

**`GET /api/markets/:id/forecast`** → §3.5. `Cache-Control: public, max-age=300`.

**`POST /api/rpc`** → §3.6. **`GET /api/leaderboard`**, **`GET /api/wallets/:wallet`** → §4.7.
**`GET /api/nickname/:wallet`**, **`POST /api/nickname`** → §4.6.

**Faucet** is not a `pow-web` route: `POST /api/faucet` goes from Caddy straight to `127.0.0.1:8787/faucet`
(§1.3), body and responses exactly docs/services.md §3. The app shows the faucet's `message` and, on
`wallet_cooldown`, "Refills in {retry_after_s}" ("Refills once a day"). The last successful claim time is kept
in `localStorage` per wallet to show the countdown without asking the server.

**`first_day` / `last_day`** (Night pow, 2026-12-01): the window's first and last measuring day as
`YYYY-MM-DD`, exactly as the source labels its days (by start or by end date, oracle `windowDays`); null
when the rules are not confirmed. The app writes "by Sun, Dec 6" from `last_day`; without it, it estimates the
day from `window_end` minus 12 hours.

**Depth-gain sources** (oracle.md §20; Alyeska 410, Kurodake 411, settled by hand): the `source` block adds
`metric` (`"HN_SUM"` or `"DEPTH_GAIN"`), `station` (`{name, network, elevation_m}` or null) and
`station_note` (display.yaml, plain text, or null). Product rule ("not so much text"): cards and the featured slot
show only the question, with the station line as an (i); the market page shows it in "Settles from" with
"Depth gain at station <name> (<network>, <m> m)"; the rules section says "depth gain at station <name>".
"Snow so far" is the feed's summed daily rises (`total_mm_reported`), worded as station readings ("No reading
yet", "Depth gain so far"). A rules-v4 resort ("Kurodake (Sounkyo, 540 m, snow-depth station)") is shown as
the resort only.

**Units toggle** (2026-12-01): a cm / in switch in the header (phones too). Display only, one unit
at a time ("25 cm" or "9.8 in", inches to one decimal so the line never changes meaning), elevations m / ft;
the rules text stays verbatim. Default imperial for an `en-US` browser, else metric; remembered per viewer in
`localStorage` (`pow.units`, wrapped in try/catch). The source's `units_hint` is no longer used for labels.

**Map fields** (2026-12-01, for map.pow.markets, read-only, public facts): `resort_point` `{lat, lon}` is the
market's pin, the resort's own point from sources.yaml (`resort_lat/lon`, named by station and depth-gain
sources) else the display.yaml point the forecast uses; `source.station` adds `lat` and `lon`. Both are null
unless the rules check is ok. No CORS: the map reads `/api/markets` through a same-origin proxy.

**Profile pictures** (2026-12-01; security-auditor reviewed). `POST /api/picture`: the raw image as
the body (`image/png|jpeg|webp`, `Content-Length` required, at most 2 MiB; Caddy caps the route at 2 MiB) with
`X-Pow-Wallet`, `X-Pow-Issued-At` and `X-Pow-Signature`: the wallet's ed25519 signature over

```
pow.markets picture v1
domain: <site host>
cluster: <cluster>
wallet: <base58>
sha256: <hex of the exact uploaded bytes>
issued_at: <unix seconds>
```

Checks, in order: content type, length, Origin, 20 per hour per IP, at most 2 uploads in flight and one per IP
(else 503), then the body (cut off after 15 s), the canonical wallet (not a house wallet), freshness (-600 s /
+60 s) and replay (newer than the last accepted), the signature, moderation (hidden wallets), 5 uploads per
wallet per day, the magic bytes, and last, only a wallet that has used the site may set a first picture
(`known-wallet.ts`: the indexer has seen it trade or claim, or it holds powUSD on chain, which covers a player who has
only got the free powUSD, since a faucet mint is never a market flow; any powUSD counts, so a holder could make dust
wallets known, which the per-IP and total caps bound; a yes is remembered until restart, a no is asked again; the
chain gets 5 s, else 503 `check_failed`). The bytes then go to a
short-lived worker process (`picture-worker.ts`, sharp 0.35.5 / libvips, heap 96 MB, 10 s kill, it volunteers to
the OOM killer; the unit has `OOMPolicy=continue`) that reads only the header first and refuses a format that
doesn't match the bytes, multi-page or animated images, a side over 2048 px or an aspect over 4:1, then writes a
256x256 WebP with no metadata (at most 64 KiB). Only that WebP is stored, as `<state dir>/pictures/<hash of the
wallet>.webp`, replacing the previous one; a 64 MiB total cap applies to first pictures only. `GET
/api/picture/<wallet>?v=<time>` serves it as `image/webp`, `nosniff`, `inline`, with a sandboxing CSP. The
nickname, wallet and leaderboard answers carry `picture` (that path, or null). `pow-web nick hide <wallet>` also
removes the picture. pow-web's W1 rule (no `child_process`) has one test-enforced exception: `picture.ts` may
spawn only the Node binary itself with the fixed worker path, no shell and an empty environment.

### 3.5 Forecast (Open-Meteo, server-side, cached)

- Fetched only by `pow-web` (`WEB_OPEN_METEO=1`), never by the browser. Point = the `display.yaml` entry's
  `lat`, `lon`, `elevation_m` (top lift where known). No entry or no `lat`/`lon` → `status: "not_applicable"`.
- Per market with `phase ∈ {open, paused, waiting, opening}` and `now < window_end + 86_400`: refresh every
  `WEB_FORECAST_REFRESH_S` (default 3600, allowed 900–21600), at most 2 Open-Meteo requests per market per
  refresh, at most 1 request per second overall, 15 s timeout, no retry inside a refresh. After that window the
  last snapshot is kept and never refreshed.
- Requests (hourly, `timezone=GMT`, `start_date`/`end_date` covering the window):
  1. `https://api.open-meteo.com/v1/forecast` with `hourly=snowfall,freezing_level_height`,
     `models=ecmwf_ifs025,gfs_seamless,icon_seamless,gem_seamless`, `latitude`, `longitude`, `elevation`.
     Display names: ECMWF, GFS, ICON, GEM. (`icon_seamless` uses ICON-EU inside Europe and ICON global
     elsewhere; ICON-EU alone covers only Europe.)
  2. `https://ensemble-api.open-meteo.com/v1/ensemble` with `hourly=snowfall`, `models=ecmwf_ifs025` (51
     members), same point.
- Summary (pure function, integer cm everywhere, no fake precision):
  - `models[]`: per model, window total (sum of hourly `snowfall` in cm over `[window_start, window_end)`) rounded
    to whole cm, and a 3-hourly cumulative series; a model with any missing hour in the window → `total_cm: null`.
  - `ensemble`: member totals (cm, whole), `p10_cm`, `p50_cm`, `p90_cm` (nearest-rank), and
    `clear_count` = members with total ≥ `threshold_mm / 10` ("31 of 51 forecasts clear the line"); `null`
    when fewer than 40 members are complete.
  - `blend_cm` = median of the non-null model totals (mean of the middle two when even, rounded half up);
    `null` if fewer than 2 models.
  - `moved_24h_cm` = `blend_cm` now − `blend_cm` of the newest stored snapshot that is 20–30 h old; `null` if none
    or if `|Δ| < 1`. ("Forecast moved −18 cm since yesterday.")
  - `day_parts[]` per local day of the source `tz`: morning 06–12, afternoon 12–18, night 18–06 (next day), each
    the median-of-models snowfall rounded to cm, and `freezing_level_m` = the day's maximum of the
    median-of-models freezing level, rounded to 50 m. Only days not yet ended.
  - Forecast range shown on the stake = `p10_cm`–`p90_cm`; "Models' middle" = `blend_cm`.
- Stored in `web.sqlite` `forecast_snapshots(market_id, fetched_at, payload, blend_cm)`; keep 7 days per market.
- **Response** `{"status":"ok"|"stale"|"unavailable"|"not_applicable","fetched_at":unix|null, ...summary}`:
  `stale` when the newest snapshot is older than 3 × refresh; `unavailable` when no snapshot exists (Open-Meteo
  down or bad data). **What the UI shows:** `stale` → the charts with "Forecast from {N} h ago"; `unavailable`
  or `not_applicable` → the Forecast and Day-by-day panels replaced by "Forecast unavailable right now. This
  market still settles only from {source name}." The snow stake then shows the target line and "Snow so far"
  (§3.7), without the forecast band. Forecasts never feed anything but these displays (SPEC §6).
- Open-Meteo's free tier is non-commercial; fine for devnet (SPEC §10 already requires a paid plan before real
  money).

### 3.6 RPC proxy `POST /api/rpc`

Forwards to `RPC_URL` (Helius, from `web.env`). The browser never sees the upstream URL.

1. Body ≤ 8 KB, `Content-Type: application/json`, a **single** JSON-RPC 2.0 object (arrays/batches → 400
   `batch_not_allowed`), `id` a number or a string ≤ 64 chars.
2. Rate per client IP: 300 requests / 300 s; of those, `sendTransaction` 30 / 600 s and `simulateTransaction`
   60 / 600 s → 429 (JSON-RPC envelope with `error.code: -32029`, `message: "rate limited"`).
3. Method allow-list and parameter checks (anything else → 400 `-32601 method not allowed`):

| Method | Allowed params |
|---|---|
| `getGenesisHash`, `getSlot`, `getBlockHeight` | none or `{commitment}` |
| `getLatestBlockhash` | `{commitment: "confirmed"\|"finalized"}` optional |
| `getSignatureStatuses` | ≤ 20 base58 signatures, `{searchTransactionHistory: bool}` optional |
| `getBalance` | one base58 pubkey, optional `{commitment}` |
| `getAccountInfo` | one pubkey, `{encoding: "base64"\|"jsonParsed", commitment?}`, no `dataSlice` over 4 KB |
| `getMultipleAccounts` | ≤ 20 pubkeys, same config |
| `getTokenAccountsByOwner` | pubkey, `{mint}` or `{programId: Tokenkeg…}`, `{encoding: "jsonParsed"\|"base64"}` |
| `getMinimumBalanceForRentExemption` | integer 0–10_000 |
| `getFeeForMessage` | base64 message ≤ 1232 bytes |
| `simulateTransaction`, `sendTransaction` | base64 tx ≤ 1232 bytes decoded, `{encoding: "base64", ...}`; `sendTransaction` must have `skipPreflight` absent or `false`, `maxRetries` ≤ 5; the transaction must pass the **program filter**: every top-level instruction's program ∈ {`programId`, Associated Token Account, Compute Budget}, no address lookup tables, ≤ 12 instructions |

4. Forward with a 10 s timeout, at most 8 upstream requests in flight (else 503 `-32005 busy`). An upstream HTTP
   200 with a JSON body ≤ 1 MB is passed through unchanged. Anything else (timeout, network error, non-200,
   non-JSON, over 1 MB) → 502 with `{"jsonrpc":"2.0","id",error:{"code":-32000,"message":"upstream unavailable"}}`.
   **No upstream error text, header, URL or host is ever copied into a response or log**; a JSON-RPC `error`
   from the node is passed through only after replacing any occurrence of the API key string, the upstream host
   and the substring `api-key` with `[redacted]`.
5. Logs: method, status, duration, IP hash. Never the body, the transaction, or the upstream URL.

Privy's own wallet UI also uses this proxy (§2.3). A read-only method it needs that is not in the table is added
only through an amendment to this section (with its parameter limits); a transaction it would send that fails the
program filter (for example a plain SOL or token transfer from the wallet screen) is refused, which is accepted:
moving funds out is not an app feature in v1.

The faucet keeps using public devnet; the relay uses its own `RELAY_RPC_URL` (docs/relay.md).

### 3.7 "Snow so far" (design decision 1): never blank, never the settlement number

**Feed (final shape agreed with the maintainers of that component, 2026-11-30).** The oracle's keyless cross-check job (never a
signer) writes one file per enabled source, `/var/lib/pow-oracle-feed/<source_id>.json`, plus `index.json`
(`[{source_id, file, generated_at}]`), atomically (temp file + rename), after every snapshot round and at most
every 5 min. `pow-web` only **reads** these files (`WEB_FEED_DIR`, default `/var/lib/pow-oracle-feed`), at most
every 30 s per file and only when its mtime changed. It never connects to a signer socket, the inbox or the
oracle DBs. The file is **untrusted display data**: a file that fails the schema check is ignored (`warn` log)
and the previous good copy is kept. Schema v1:

**Display recorder feed (D39, oracle.md §13.3a).** Hand-settled (manual) sources get the same shape from the
keyless display recorder in its own directory, `/var/lib/pow-oracle-feed-display` (`WEB_FEED_DISPLAY_DIR`,
`ReadOnlyPaths` too). `pow-web` reads both directories; a source listed in both is shown as having no feed
(`warn` log). Every entry is read defensively: only regular files named `<number>.json` (lstat, opened with
`O_NOFOLLOW|O_NONBLOCK`, never a symlink, directory or FIFO), the same 256 KiB cap and schema check. In a
recorder file days are `reported` (never `locked`), `agreeing_checkers` is 0 and the total is
`total_mm_reported`; `latest.stamp_utc` and `stamp_as_printed` may be null (in either feed). Reported days count
toward "snow so far", and `snow_so_far.settles_by_hand` is true so the page says the market is settled by hand
(never "checkers" or "not locked yet"). Before the window opens the page shows only "Window opens <day>", never
a pre-window value.

```
{ "v": 1, "display_only": true, "source_id": 7,               // must equal the file name's id
  "generated_at": ISO-8601 UTC,
  "latest": null | { "day": "YYYY-MM-DD", "mm": int ≥ 0, "value_text": string ≤ 40,
                     "period": "24h" | "fixed HH:MM-HH:MM", "stamp_as_printed": string ≤ 40,
                     "stamp_utc": ISO, "fetched_at": ISO, "parse_ok": true, "checkers_agreeing": 1..3 },
  "last_error_kind": null | "http" | "schema" | "date" | "stale_stamp" | "robots" | "bot_wall",
  "last_checked_at": ISO, "typical_update_local": "HH:MM" | null, "tz": IANA zone,
  "pins_by_market": { "<market pubkey>": { "market_id": decimal string,
      "days": [ { "day", "mm": int|null, "agreeing_checkers": 0..3,
                  "status": "locked" | "pending" | "disagree" | "missing" } ],
      "total_mm_agreed": int ≥ 0,                               // locked days only
      "notes": [string ≤ 200] } },
  "powscout": null | { "value_mm": int ≥ 0, "value_text": string ≤ 40, "at": ISO } }
```

Bounds: `mm` ≤ 2 000 per day (oracle §3.7), strings are shown as plain text (never HTML), unknown keys ignored,
file size ≤ 256 KiB, at most 10 `notes` per market. `pins_by_market` holds only markets open or settled in the
last 14 days; a market missing from it falls back to `latest` (or `settled` from chain). `market_id` and the pubkey key must match the market being shown, else that entry is ignored.
`base_depth_mm` is not in the feed, so the "Base" item is never shown in v1.

**`SnowSoFar`** in every `MarketSummary`:

```
{ "status": "reported" | "waiting_first_report" | "feed_stale" | "feed_unavailable" | "settled",
  "window_total_mm": number|null,      // Σ days inside the window (window_days) that the feed has
  "days_reported": number, "days_in_window": number|null,
  "latest": null | { "value_mm", "day", "page_updated_at", "fetched_at" },
  "source_name": "<rules name>",       // always shown with the number
  "usual_update_local": "06:30"|null,
  "base_depth_mm": number|null,
  "powscout": null | { "value_mm", "stamp" },
  "feed_generated_at": unix|null, "is_live": bool,
  "provisional": bool }                // true only for a depth market showing the provisional total (below)
```

- Depth markets (recorder feed with `metric: "DEPTH_GAIN"`, oracle §13.3b): while the window runs (phase `open` or
  `paused`) and the market's `so_far` is present and consistent, `window_total_mm` = `so_far.provisional_mm` (the
  reported days plus the open measuring day's rise), `status` is `reported` unless the feed is stale, and
  `provisional` is true. Everywhere else `provisional` is false.

- `settled`: phase `result_in`, `challenged`, `settled_yes`, `settled_no` → the page shows the proposed/final
  value from chain (`report.value_mm`), labelled as the result; the feed numbers are hidden. `called_off` shows the
  mockup's "never reported {day}" text using the first window day the feed lacks (or "a day" if unknown).
- `reported`: the market's `pins_by_market` entry has at least one `locked` or `pending` window day, or `latest.day`
  is a window day → the stake fills to `window_total_mm` = `total_mm_agreed` (locked days only), labelled "Reported
  so far: {cm} cm · {source name}". The latest line reads "Latest report: {value_text} for {day}, page updated
  {stamp_as_printed}"; a `pending` or `disagree` day adds "(not locked yet)". Last 24 h = `latest.mm`; Last 5 days is
  not shown in v1.
- When `generated_at` is older than 20 min (but not stale), add "last checked {HH:MM local}".
- `waiting_first_report`: no window day yet → "Waiting for first report — {short name} usually updates
  ~{usual_update_local} local" (without `usual_update_local`: "Waiting for the resort's first report.").
- `feed_stale` (`generated_at` older than 3 h, or `latest` is null and `last_error_kind` is not null): keep the last numbers with "Our copy of the resort's report is
  {N} h old". `feed_unavailable` (no file ever read or source missing from it): "We can't read the resort's
  report right now. The market still settles from {source name}." So the line is never blank.
- `is_live` ("It's dumping"): status `reported`, phase `open`, and the latest window day's value ≥ 100 mm with
  `page_updated_at` within the last 24 h.
- `powscout` appears only as a secondary line "PowScout says: {cm} cm ({stamp time})", in muted style, under the
  reported line, and never feeds the stake, prices, guards or anything else.
- **Base depth** is shown only when `base_depth_mm` is not null; otherwise the "Base" item is left out.
- Wording rule for every feed number: it is our latest copy of the resort's page, and the result is decided by
  the checkers and the rules ("Not the final number: the result comes from the checkers.") (W17).

### 3.8 Regions are seasonal (product rule, 2026-11-30)

- Season windows per region come from `config/regions.yaml`: `season: { from: "MM-DD", to: "MM-DD" }`, UTC dates,
  inclusive at both ends; `from > to` wraps the year (e.g. 11-01 to 04-30); a region without `season` is in
  season all year. `pow-web` validates them and refuses to start if they are malformed. `GET /api/regions` returns
  `[{ name, code, in_season: bool, season_label }]`, computed with the server clock (UTC date).
- The region filter shows only in-season regions (plus "All"). Off-season regions sit under one collapsed
  "Off-season" entry; opening it lists them, and choosing one shows its settled markets only.
- No "no markets because…" card is ever shown for an off-season region. An in-season region with no open market
  shows the plain empty state ("No storms here right now. We open a market when one lines up.").
- A market's own page always works, whatever the season of its region.

## 4. Leaderboard indexer

### 4.1 What it produces

Per **settled** (`Finalized`) market and per owner wallet: `paid`, `received`, `residual` (micro-USDC) and
`profit = received + residual − paid`, plus whether the owner **held YES at settlement**. From these, per
season: Profit and Powder called (design decisions, mockup copy). Open markets never count toward Profit.

### 4.2 Source of truth and commitment

- Everything is rebuilt from the chain; the index DB (`index.sqlite`) can be deleted and rebuilt at any time
  (`main.js --rebuild-index`). Nicknames live in a separate `web.sqlite` and are **not** derivable (§4.6).
- **Finalized only.** All indexer reads use `commitment: "finalized"`, so a reorg can never change an indexed
  row and no rollback logic exists. Lag ≈ 15–30 s plus the cycle. Live balances and prices in the UI come from
  `confirmed` reads (§3.2, `/api/rpc`), never from the index.

### 4.3 Cycle (every `WEB_INDEX_S`, default 20 s, allowed 10–300; cycles never overlap)

1. `F = getSlot({commitment: "finalized"})`.
2. Page `getSignaturesForAddress(programId, {limit: 1000, before, until: cursor}, finalized)` until the stored
   cursor (or the program's first signature on a first run). Process the new signatures **oldest first**.
3. Per signature not yet in `txs`: `getTransaction(sig, {encoding: "jsonParsed", commitment: "finalized",
   maxSupportedTransactionVersion: 0})`, at most `WEB_INDEX_RPS` (default 5) per second. Then, in **one SQLite
   transaction**, insert the `txs` row and all its `flows` rows (§4.4). `meta.err != null` → `txs` row with
   `failed = 1` and no flows. Already present → skipped (idempotent).
4. When every returned signature is stored: `cursor = newest signature`, `indexed_through_slot = F`. A crash
   before this leaves the cursor unchanged; the next cycle re-reads the same page and skips stored rows.
5. Holdings snapshots (§4.5) for at most 10 markets per cycle (every status but `Created`) whose snapshot is
   missing or older than 10 min; a finalized market without a settlement snapshot goes first.
6. Recompute the leaderboard table for the current season from rows with `slot ≤ snapshot slot` (§4.5).

RPC budget at friends' scale: a few thousand transactions per season; one `getSlot`, one or two
`getSignaturesForAddress` per cycle; a backfill is throttled by `WEB_INDEX_RPS`.

### 4.4 Parsing one transaction (pure, `extractFlows`)

No events exist, so flows come from instructions and their inner SPL Token movements.

- For each **top-level** instruction whose program is `programId`: decode name and accounts with the IDL coder
  (no hand-written discriminators); take its `market` account; derive that market's `vault` (`["vault",
  market]`), `bond_escrow` (`["bond", market]`) and the global `fee_vault` (`["fees"]`).
- Token-account → (mint, owner) map from `meta.preTokenBalances ∪ meta.postTokenBalances` (accounts created in
  the transaction appear in `post`).
- Inner instructions with `index` = that top-level index; consider parsed SPL Token `transfer` /
  `transferChecked` of the **USDC mint** and `burn` / `burnChecked` of the market's YES mint:
  - USDC from an account **not** in {vault, fee_vault, bond_escrow} **to** one of them → `paid` by the source's
    owner (covers `buy` incl. its protocol fee, `mint_set`, `add_liquidity`, `seed_liquidity`, `dispute` bond).
  - USDC **from** vault or bond_escrow **to** an account not in {vault, fee_vault, bond_escrow} → `received` by
    the destination's owner (covers `sell`, `merge_set`, `redeem`, bond returns in `admin_resolve` /
    `void_stale_dispute`; the destination owner may differ from the signer because `sell`/`redeem` do not check
    it).
  - USDC between our own accounts (sell's protocol fee vault → fee_vault, a forfeited bond → fee_vault) → ignored.
  - In `redeem`: YES burned from an account → `yes_redeemed` for its owner (for "held YES", §4.5).
  - `volume`: `buy` → its `amount_in` arg; `sell` → its `amount_out` arg.
- Any pow_markets instruction reached **only through CPI** (inner, with no top-level pow_markets instruction at
  that index) → the transaction is stored with `unsupported_cpi = 1` and no flows, plus one `warn` log. The app
  and relay never do this; a friend's custom program could, and its flows are then missing (documented gap).
- `withdraw_treasury`, `init_config`, `set_paused`, `create_market`, `propose_resolution`, `finalize`,
  `void_market` move no user USDC and produce no flows.

### 4.5 Holdings, residual value, settled profit

- **Snapshot** for a finalized market: for each of its YES, NO and LP mints, `getProgramAccounts(Token program,
  {filters: [{dataSize: 165}, {memcmp: {offset: 0, bytes: mint}}], commitment: "finalized", withContext: true})`;
  sum balances per owner (offset 32), **excluding owners that are the market PDA** (pools, `lp_locked`).
  Store `holdings(market_id, owner, yes, no, lp)` with the context slot `S` (the minimum of the three
  calls' slots, and all three must be ≥ the market's finalization as seen by §3.2; else retry next cycle).
  Markets that have not finalized are snapshotted the same way (for finished bets, below); such a snapshot is
  marked non-final and is never used to settle a market. `holdings_meta.final` says which is which (rows from
  before 2026-12-02 were all settlement snapshots).
- **Residual value** at the outcome (integer, micro-USDC): YES → `yes`; NO → `no`; VOID → `floor(yes/2) +
  floor(no/2)`; LP shares `s` → `quote_remove_liquidity(s, y, n, total_shares)` with the market's final
  reserves, valued the same way (`None` → 0).
- `profit(owner, market) = Σ received − Σ paid + residual`, using flows with `slot ≤ S` and holdings at `S`, and
  computed only when `indexed_through_slot ≥ S`. Because redeeming burns tokens for exactly their residual value,
  a profit does not change when someone claims. Tokens moved between wallets outside the program (gifts, alt
  wallets) count as residual of whoever holds them at `S`: cost stays with the payer, value goes to the holder.
- **Held YES at settlement** = `yes(S) + yes_redeemed(slot ≤ S) ≥ 1_000_000` (one full share; stops dust
  farming). Powder for a market with `outcome = Yes` = `max(report_value_mm, threshold_mm)` (an admin ruling YES
  over a NO proposal still counts at least the threshold), shown in whole cm (floor).
- **Finished bets** (2026-12-02): the board counts settled markets plus positions **sold off in full**
  on markets that have not settled: an owner with flows (`slot ≤ S`) and no YES, NO or LP left in the
  snapshot at `S` has `profit = Σ received − Σ paid`, powder 0. A partly sold position counts only once it is
  closed or settled; one that is bought into again leaves the board until it closes again. Nothing is marked
  to market here (profiles show the live number, valued in the app at today's price).
- `markets_played` = finished bets of the owner (settled markets with any flow or holding, plus closed
  positions); `markets_right` = those with `profit > 0`.
- **Seasons** (design decision 6, decided): two boards a year that follow ski seasons. Boundaries are in **UTC**,
  and a market belongs to the season that contains its **`window_end`**:
  - `north-YYYY` = `[YYYY-11-01T00:00:00Z, (YYYY+1)-05-01T00:00:00Z)`, label "Winter YYYY/YY+1" (e.g.
    "Winter 2026/27");
  - `south-YYYY` = `[YYYY-05-01T00:00:00Z, YYYY-11-01T00:00:00Z)`, label "Winter YYYY South" (e.g.
    "Winter 2027 South").
  Every instant falls in exactly one season. The board resets on those dates (the new season starts empty); old
  seasons stay viewable. Seasons are by date, not by region: an early-November Rockies market counts in the
  northern board, a late-October one in the southern board.
- **Who is listed** (design decision 4, decided): every wallet with a settled result in the season, shown by its
  nickname, or by its short address (`8GvF…x3Pq`: first 4 and last 4 base58 characters) when it has none or it was
  hidden. Never listed: `config.admin`, `faucetWallet`, `keeper`, `relay`, the mint authority, any oracle signer.
  Disputes count: a lost $50 bond is a loss, a returned bond cancels it (design decision 5).
- Ranking: Profit by `profit` descending, Powder by `powder_mm` descending; ties share a rank and are ordered by
  display name (case-insensitive), then by wallet address.

### 4.6 Nicknames

- **Set by a signed message**, no transaction, no fee. `POST /api/nickname`, body ≤ 1 KB:
  `{"wallet":"<base58>","nickname":"PowderHound","issued_at":1764522000,"signature":"<base58, 64 bytes>"}`.
  The signed bytes are exactly (UTF-8, LF line ends, final LF):

  ```
  pow.markets nickname v1
  domain: pow.markets
  cluster: devnet
  wallet: {wallet base58}
  nickname: {nickname}
  issued_at: {unix seconds}
  ```

  (`domain` = host of `WEB_ORIGIN`; `cluster` = the detected cluster.)
- **Check order** (first failure answers):
  1. route, method, content type, body size, `Origin` → 404/405/400 `bad_request`/403 `bad_origin`;
  2. rate per IP (10 / h) → 429 `too_many_requests`;
  3. `wallet` base58 32 bytes on the ed25519 curve, not a role key (§4.5 list) → 400 `invalid_wallet`;
  4. nickname syntax `^[A-Za-z0-9_]{3,20}$` → 400 `invalid_nickname` (ASCII only: no look-alike letters from
     other alphabets, no spaces, no emoji);
  5. `server_now − 600 ≤ issued_at ≤ server_now + 60` → 400 `stale_message`;
  6. `issued_at` > the wallet's last accepted `issued_at` → 400 `stale_message` (replay);
  7. ed25519 signature over the exact bytes → 400 `bad_signature`;
  8. wallet hidden by the project lead → 403 `hidden_wallet`;
  9. reserved or blocked (ruling 2026-11-30, so names like `PowderHound` and `SteamBoat` stay allowed):
     - **Reserved** words `admin`, `pow`, `powmarket`, `powmarkets`, `official`, `support`, `moderator`, `mod`,
       `team`, `staff`, `system`, `keeper`, `faucet`, `relay`, `oracle` match **whole tokens**. The name is split
       into tokens at `_` and at lower→upper case changes only (`TheAdmin_` → `The`, `Admin`; `MOD_x` → `MOD`, `x`;
       `PowderHound` → `Powder`, `Hound`). For each token, both its skeleton (lowercase; `0→o`, `1→l`, `i→l`,
       `3→e`, `5→s`) and the skeleton of the token with its trailing digits removed are compared with the skeleton
       of each reserved word, so `Mod3`, `Keeper1`, `Adm1n`, `SUPP0RT` and `re1ay` are reserved while `Steam3`,
       `Modern` and `Admiral` are not. Two adjacent tokens are also joined and compared the same way (`Pow_Markets`
       → `powmarkets`, `TeamPow` → `team` reserved). Match → 403 `reserved_name`.
     - **Blocked** words from `services/web/data/blocked-words.txt` (operator-editable, one lowercase word per line)
       match as a **substring** of the whole-name skeleton (`_` removed) → 403 `blocked_name`.
  10. skeleton held by another wallet, or released by another wallet less than 7 days ago → 409 `nickname_taken`;
  11. this wallet changed its nickname in the last 24 h (the first set is free) → 429 `change_cooldown` with
      `retry_after_s`;
  12. store `(wallet, nickname, skeleton, issued_at, message, signature, updated_at)`; the old skeleton goes to
      `nickname_history` with `released_at`. → 200 `{"wallet","nickname"}`.
- `GET /api/nickname/:wallet` → `{"wallet","nickname":string|null}` (`null` when none or hidden).
- **Abuse:** impersonation is limited by ASCII-only names, the skeleton uniqueness and the reserved list; the
  leaderboard also shows the short wallet tag (`8GvF…x3Pq`) next to each name. Offensive names: the blocked-word
  list, and an operator action through the CLI `node …/web/dist/services/web/src/cli.js nick hide <wallet>` (run by the operator
  after approval): the name is released, the wallet shows as its short tag and cannot set a name
  until `nick unhide`. Every stored row keeps the signed message, so ownership can be re-verified after a restore.
- Wallets that cannot sign messages (some hardware wallets) cannot set a nickname in v1; the app says so.
- `web.sqlite` is copied nightly to `/var/lib/pow-web/backup/web-<date>.sqlite` (7 kept). It holds no secret.

### 4.7 Leaderboard and wallet routes

- `GET /api/leaderboard?board=profit|powder&season=north-2026|south-2027` (season optional, default the season
  containing `chain_now`) → `200 {"season":"north-2026","label":"Winter 2026/27","starts_at","ends_at","board",
  "computed_at","indexed_through_slot","seasons":[{"id","label"}],"rows":[{"rank","display_name","nickname"|null,
  "wallet_tag","wallet","profit_usdc","powder_cm","bets","right"}]}` (`display_name` = nickname or `wallet_tag`;
  money as micro-USDC strings). Unknown season id → 400. `Cache-Control: public, max-age=30`. Indexer off → 503
  `indexer_disabled`.
- `GET /api/wallets/:wallet` → `200 {"wallet","nickname","indexed_through_slot","season":{"profit_usdc",
  "powder_cm","bets","right"},"markets":[{"market_id","paid_usdc","received_usdc","settled":bool,
  "profit_usdc"|null,"held_yes_at_settlement"|null}]}`. Used by My bets for "you paid", "paid out" and
  "Season profit". `Cache-Control: no-store`.
- **Fresh trades:** the app keeps a local list of its own landed signatures with their slot and the amounts it
  quoted; it overlays them on `/api/wallets/:wallet` until `indexed_through_slot ≥` that slot, then drops them.

## 5. Client trade rules (`app/src/lib`)

### 5.1 Exact math

- `app/src/lib/amm.ts` is a line-for-line port of `programs/pow_markets/src/math.rs` using `bigint`:
  `BPS`, `MIN_LIQUIDITY`, `seedReserves`, `quoteBuy`, `quoteSell`, `splitFee`, `quoteBuySplit`, `quoteSellSplit`,
  `quoteAddLiquidity`, `quoteRemoveLiquidity`. Same `None` → `null` rules, same `ceil`/`floor` places, u64 and
  u128 range checks done explicitly (a result above `2^64 − 1` → `null`). No `number` arithmetic on amounts
  anywhere in the trade path; no floats.
- Inputs always come from the latest `Market` read: `y`, `n`, `total_shares`, `Market.fee_bps`,
  `Market.protocol_fee_share_bps` (never `Config`'s).
- Prices for display: `price_yes_bps = floor(n · 10_000 / (y + n))`, `price_no_bps = 10_000 − price_yes_bps`;
  shown in whole cents (`priceCents`: nearest cent, a half cent to the even cent, so YES + NO is always 100¢),
  clamped to 1¢–99¢ while open; the "% chance" is the same number as the YES price (bug hunt 2026-12-07).
- Typed amounts (dollars, shares, price protection): one comma is a decimal mark ("2,5" = 2.5, European keypads);
  a comma with a dot, two commas or a comma before exactly three digits ("1,000") is refused with "Use one comma or
  dot, only for cents", never guessed (`readDecimalText`).
- Dollar input is parsed from the decimal string (`parseUsd`: digits, optional `.` and ≤ 6 decimals, no sign or
  exponent, ≤ $1_000_000) into micro-USDC; never through `parseFloat`.
- Display rounding: amounts the user **gets or is guaranteed** → floor to the cent; amounts the user **pays**
  or may pay at most → ceil to the cent; the fee → ceil; shares → floor to 0.1.

### 5.2 Slippage guards (SPEC §8 invariant 5)

- Setting (design decision 2, decided): default **1%** (`slip_bps = 100`, SPEC §8 5(c) as amended in v0.9). Under
  "Advanced" the user can set any value from **0.1% to 5%** (`10 ≤ slip_bps ≤ 500`, in 0.1% steps), stored in
  `localStorage`; never 0 and never above 5% (the relay refuses looser guards, docs/relay.md). The mockup's
  "more than 1%" text shows the user's current setting.
- **Buy** `$X` of side S: `a = parseUsd(X)`, `q = quoteBuySplit(a, side reserve, other reserve, fee, share)`;
  `min_out = floor(q.out · (10_000 − slip_bps) / 10_000)`, at least 1. Minimum bet $1 (mockup).
- **Sell `s` shares** (the mockup sells by shares; the program sells for an exact USDC amount, SPEC §3.2):
  `r = maxSellForShares(s)` = the largest `r ≥ 1` with `quoteSellSplit(r).tokens_in ≤ s`, by binary search over
  `[1, other reserve − 1]` (`tokens_in` is non-decreasing in `r`; a property test checks it).
  `amount_out = r`, `max_in = min(balance, ceil(s · (10_000 + slip_bps) / 10_000))`. The user gets exactly
  `amount_out` and pays at most `max_in` shares; "Guaranteed at least" shows `amount_out`.
- **Sell all:** `s = balance`, `max_in = balance` (no tolerance, so no dust is left). If the transaction fails
  with `SlippageExceeded`, the app re-quotes and asks again with the new amount ("The price moved. You'd now get
  $Y."); it never resends a changed amount without a new confirmation.
- **Add liquidity** `L`: `q = quoteAddLiquidity(L, y, n, T)`; `min_shares = floor(q.shares · (10_000 −
  slip_bps)/10_000)` (≥ 1), `max_yes_in = min(L, ceil(q.add_yes · (10_000 + slip_bps)/10_000))`,
  `max_no_in` likewise. All three are always set (SPEC §3.3).
- **Remove liquidity** `s`: `q = quoteRemoveLiquidity(s, y, n, T)`; `min_yes_out = floor(q.yes_out ·
  (10_000 − slip_bps)/10_000)`, `min_no_out` likewise.
- A quote that returns `null` disables the button with "This amount is too small (or too large) for this pool."
- Every quote is recomputed from a market read no older than 10 s when the user presses the final button; if
  the price moved by more than `slip_bps` since the "Check your bet" screen, the screen updates and the user
  confirms again.

### 5.2a Price impact (design decision 10; UI-level only)

- **Definition** (integer, from the quote, fee excluded so a small bet shows ~0%):
  - buy of side S: spot of S = `other / (side + other)`; average price = `(amount_in − fee) / out`;
    `impact_bps = max(0, ceil((amount_in − fee) · (side + other) · 10_000 / (out · other)) − 10_000)`;
  - sell of side S: average price = `gross / tokens_in`;
    `impact_bps = max(0, 10_000 − floor(gross · (side + other) · 10_000 / (tokens_in · other)))`.
- Shown on **every** bet and sale ("Price impact 2.4%", one decimal), next to "Price moves 42¢ → 45¢".
- `impact_bps > 500` → a warning on the trade panel and the check screen: "This bet moves the price a lot
  ({x}%). You'd get a better price with a smaller bet."
- **Buys** with `impact_bps > 1500` are blocked: the button is disabled with "Too big for this pool (moves the
  price {x}%). Try a smaller amount." **Sales** above 15% are not blocked (getting out must stay possible) but
  need a second, explicit confirmation. Adding liquidity has no impact rule.
- This is a client rule only: the program and the relay do not check impact (the relay checks guard looseness,
  docs/relay.md). An on-chain maximum-impact check is listed as a possible future program change (SPEC §9).

### 5.3 Token accounts

- The app uses **only associated token accounts** (ATAs) of the user for USDC, YES, NO and LP. Balances shown =
  ATA balances (tokens in other accounts are ignored, with a one-line note if any exist).
- Every transaction that needs an ATA that does not exist yet (checked with `getMultipleAccounts` right before
  building) starts with `CreateIdempotent(payer, ata, owner = user, mint)`; payer = the relay when the relay is
  on, else the user. Needed per instruction: `buy` → the side ATA; `sell` → USDC; `mint_set`/`merge_set` → USDC,
  YES, NO; `redeem` → YES and NO (both must be passed, SPEC §7.4) and USDC; `add_liquidity` → YES, NO, LP;
  `remove_liquidity` → YES, NO; `dispute` → USDC.
- Instruction accounts follow the IDL order exactly (SPEC §7.1–§7.5 list them); builders are IDL-driven.

### 5.4 Auto-merge YES+NO pairs

- **What:** when the user would hold both YES and NO of a market that is not `Finalized`, the app turns
  `min(yes, no)` pairs back into dollars with `merge_set` (1 pair → $1, free, SPEC §2), so a position is always
  one side plus cash. Users never see "pairs" (design brief §6).
- **When (only inside a transaction the user is already signing; never a separate unprompted transaction):**
  1. after `buy` of side S when the user already holds the other side: append `merge_set(min(other_balance,
     side_balance + min_out))` (the guaranteed amount, so it can never fail for lack of tokens);
  2. after `remove_liquidity`: append `merge_set(min(yes_balance + min_yes_out, no_balance + min_no_out))`;
  3. when opening a market page or My bets shows a non-finalized market with both sides > 0 (e.g. tokens
     received from someone), the next transaction the user makes **on that market** includes the merge first.
- Not in `Finalized` markets (`merge_set` is refused there); `redeem` handles both sides then.
- Merge is allowed while paused (SPEC §4), so rule 3 still works when betting is paused.

### 5.5 Claim (redeem) for YES / NO / Called off

- Shown on `settled_yes`, `settled_no`, `called_off` when the payout > 0: YES → `yes`; NO → `no`; Called off →
  `floor(yes/2) + floor(no/2)` (SPEC §2) — the button shows the exact amount ("Claim $47.60").
- One claim = `[CreateIdempotent for missing ATAs]`, `remove_liquidity(all LP, guards per §5.2)` if the user
  holds LP, then `redeem(all yes, all no)` (losing tokens are burned for $0 in the same step, which cleans up).
- "Claim all" packs as many markets per transaction as fit in 1232 bytes (no lookup tables) and signs the
  batch with `signAllTransactions` where the wallet supports it, else one by one.
- "Claimed" is read from the chain (balances 0), never stored locally.
- Collect banner (`lib/collect.ts`, `components/CollectBanner.tsx`): while the signed-in wallet
  has anything that pays in a settled or called-off market, a slim line under the top bar says so on every page but
  My bets ("You won 90.47 powUSD on Alta." / "You won 132.10 powUSD on 3 markets." / "Alta resolved 50/50: each
  share pays 50¢. 45.23 powUSD to collect."; a mix or pool shares only: "X powUSD to collect …"), and "My bets"
  carries a dot. "Collect" runs the same packed claim as "Claim all"; the toast says "Collected X powUSD.". Closing
  it holds for this visit (sessionStorage) until another market is ready. Data: the all-markets list (every 30 s,
  signed in only) and the balances already loaded; never for the site's role wallets.

### 5.6 "Back the pool" (Advanced)

- Lives in a collapsed "Advanced · Back the pool" section on the market page (mockup), only in phase `open`.
- Before the first deposit on each market the user ticks: "I understand I can lose money." The warning text, in
  full: "Backing the pool earns 1.5% of every bet. You can lose money: if the result becomes obvious, traders
  take the winning side out of the pool and you are left holding more of the losing side. While it's snowing,
  people watching the resort's report can bet before the price catches up. Fees don't always make up for it."
  (SPEC §3.3; the fee share shown comes from the market's `fee_bps` and `protocol_fee_share_bps`.)
- Deposit `add_liquidity(L, guards)`; withdraw `remove_liquidity(s, guards)` + auto-merge (§5.4); in settled
  markets withdraw is part of Claim. Running P&L = current value of the LP share (`quoteRemoveLiquidity` valued at
  current prices) + returned tokens' value − dollars put in.

### 5.7 Challenge (dispute)

- Shown only in phase `result_in` while `chain_now < dispute_deadline`, with a live countdown.
- Modal text (mockup), with the bond from `Market.dispute_bond` ("$50"): "If you think the checkers read the
  resort's report wrong, you can challenge it. It costs a $50 deposit. The admin looks at the resort's saved pages
  and decides. You get the $5 back if you're right." Plus: "If the admin hasn't decided within 7 days, the market
  is called off and you get your $5 back." (SPEC §5.3).
- Requires USDC ≥ bond and **SOL for the deposit account's rent** (~0.0021 SOL), which the disputer always pays
  (SPEC §7.4 makes the disputer the rent payer; the relay pays the fee but never program rent). This is the one
  action that needs SOL. With less, the button says "You need a little test SOL for this. Tap Get $100 test
  money." (the faucet keeps its 0.05 SOL top-up below 0.02, design decision 12).
- One transaction: `[CreateIdempotent USDC if missing] dispute()`.
- After success: "Challenge sent. Tell the admin why in the group chat." (No reason field on-chain or in the
  API in v1.)

### 5.8 Sending and confirming

- Relay on: build with fee payer = relay pubkey, `signTransaction`, `POST /api/relay/submit` (docs/relay.md),
  then poll `getSignatureStatuses` through `/api/rpc` every 1.5 s until `confirmed`, error, or the blockhash
  expires (`getBlockHeight > lastValidBlockHeight`). Relay off, or relay answers 503: fee payer = user (only if
  the user has ≥ 0.001 SOL, else "Get $100 test funds" which also tops up SOL), `signTransaction`, send via
  `/api/rpc` `sendTransaction`, same polling.
- Never `confirmTransaction` with a websocket subscription (CSP has no `wss:` for Solana).
- Program errors are shown by IDL name in plain words: `SlippageExceeded` → "The price moved before your bet went
  through. Nothing happened; try again."; `Paused` → "Betting is paused right now."; `InvalidState` → "This market
  just closed."; `DisputeWindowClosed` → "The challenge window just closed."; anything else → "That didn't go
  through. Nothing changed." plus the error name in small print.
- Optional Compute Budget: `SetComputeUnitLimit` ≤ 400_000 only; no priority fee on devnet unless the relay's
  `info` advertises one.

### 5.9 Units and words

- Threshold and every snow amount: `mm / 10` cm, one decimal only when not whole. When the source's
  `display.yaml` `units_hint` is `us` (US resorts), show `"30 cm (12 in)"` with inches = `round(cm / 2.54)`
  (design decision). `metric` or missing → cm only. All places follow the same rule.
- Dates and times in the source's `tz` (from `sources.yaml`, trusted only when `rules_status = ok`; otherwise
  UTC with "UTC" shown). Countdowns use `chain_now` from the API plus elapsed local time, never the device clock
  alone.
- Words from the mockup and design brief: "Called off" for VOID ("Called off: resolves 50/50. Each YES and NO share pays 50¢."; never "refund", "money back" or "refunded", product rule 2026-11-30; on the market page and the claim screen add "Depending on your entry price, this can be more or less than you paid."), dollars and
  cents, never token words. Tabs: Markets, My bets, Season (Alerts later, design decision).

## 6. Fee relay

Full spec: [`docs/relay.md`](relay.md) (updated with design decisions 9 and 10; awaiting the go to build). It
replaces docs/services.md §4. The relay pays fees **and** ATA rent, so playing never needs SOL; its per-person and
daily caps are config values (anti-drain). Summary: own
unit `pow-relay`, own key `keys/relay.json`, fee payer at index 0 for transactions the user has already signed,
strict per-instruction checks for `mint_set`, `merge_set`, `buy`, `sell`, `add_liquidity`, `remove_liquidity`,
`redeem`, `dispute` plus ATA `CreateIdempotent` and Compute Budget, simulation, limits, and a threat model. It
works the same for Privy embedded wallets and external wallets (partial signing, §2.3).

## 7. Env (`services/web`)

| Env var | Default | Under systemd |
|---|---|---|
| `RPC_URL` | — (required) | Helius devnet URL from `.env` (validated like `KEEPER_RPC_URL`, F8) |
| `POW_CONFIG`, `POW_IDL`, `LOG_LEVEL` | as docs/services.md §5 | `/opt/pow-markets/...`, `info` |
| `WEB_HOST` / `WEB_PORT` | `127.0.0.1` / `8789` | same; any other host → refuse |
| `WEB_ORIGIN` | — (required) | `https://pow.markets` (`^https://[a-z0-9.-]+$`, or `http://127.0.0.1:<port>` on localnet) |
| `WEB_TRUST_PROXY` | `0` | `1` (only `0`/`1`/empty, else refuse) |
| `WEB_SOURCES` | `oracle/sources.yaml` | `/opt/pow-markets/oracle/sources.yaml` |
| `WEB_DISPLAY` | `oracle/display.yaml` | `/opt/pow-markets/oracle/display.yaml` |
| `WEB_REGIONS` | `config/regions.yaml` | `/opt/pow-markets/config/regions.yaml` |
| `WEB_FEED_DIR` | `/var/lib/pow-oracle-feed` | same (`ReadOnlyPaths=/var/lib/pow-oracle-feed`) |
| `WEB_FEED_DISPLAY_DIR` | `/var/lib/pow-oracle-feed-display` | same (`ReadOnlyPaths=/var/lib/pow-oracle-feed-display`, D39) |
| `WEB_DB_DIR` | `~/.local/state/pow-markets/web` | `/var/lib/pow-web` (holds `index.sqlite`, `web.sqlite`, `backup/`) |
| `WEB_POLL_S` | `10` (5–60) | — |
| `WEB_INDEXER`, `WEB_INDEX_S`, `WEB_INDEX_RPS` | `1`, `20` (10–300), `5` (1–20) | — |
| `WEB_OPEN_METEO`, `WEB_FORECAST_REFRESH_S` | `1`, `3600` (900–21600) | — |
| `WEB_RELAY_ENABLED` | `0` | `1` once the relay is live |
| `WEB_BLOCKED_WORDS` | `services/web/data/blocked-words.txt` | `/opt/pow-markets/services/web/data/blocked-words.txt` |

Invalid values refuse start (exit 2), like the other services. `web.env` is written by the install script
exactly like `keeper.env` (F9: root `0600`, atomic).

## 8. Invariants (tested; SPEC §8 is unchanged)

- **W1** `pow-web` never loads, reads or receives a private key: its unit has no `LoadCredential`, its sources
  import no key loader, and it never signs anything.
- **W2** No response body, response header or log line of `pow-web` contains the `RPC_URL` API key, its path or
  query, or the upstream hostname; `app/out` contains none of them.
- **W3** `/api/rpc` forwards only the §3.6 methods with their parameter limits, never a batch, never a
  transaction containing a program outside {pow_markets, ATA, Compute Budget}, and never more than the rate
  limits.
- **W4** The app builds no transaction unless the build config is devnet (or the test-only localnet) and the RPC
  genesis hash equals it; `pow-web` serves nothing unless the services cluster guard passed.
- **W5** Every app quote equals `math.rs` exactly (same `Some`/`None`, same integers) for every input.
- **W6** Every `buy`, `sell`, `add_liquidity` and `remove_liquidity` the app builds has every guard set from a
  fresh quote with tolerance `10 ≤ slip ≤ 500` bps, default 100 (`min_out ≥ 1`, `max_in ≤ balance`, `min_shares ≥ 1`,
  `max_*_in ≤ L`); none is ever `0`/`u64::MAX`.
- **W7** The app never sends a transaction whose message differs from the one the user confirmed (wallet
  changes detected), and every app transaction contains only pow_markets user instructions, ATA
  `CreateIdempotent` and Compute Budget.
- **W8** Auto-merge never appears in a `Finalized` market, never as a separate unprompted transaction, and its
  amount never exceeds what the user is guaranteed to hold at that point.
- **W9** A market whose rebuilt rules text does not hash to `rules_hash` (or whose source is unknown) is never
  shown with rules text or a source link, and the app offers no buy, mint or add-liquidity on it; exits stay
  available.
- **W10** Forecast data never influences a quote, a guard, a phase or a settlement display; it is shown only in
  the forecast panels and the stake band.
- **W11** The index is a pure function of finalized chain data: rebuilding it from scratch gives byte-identical
  `flows`, `holdings` (same slot) and leaderboard rows; processing any transaction twice changes nothing.
- **W12** Profit counts finished bets: `Finalized` markets, `received + residual − paid` per (owner, market),
  from a snapshot taken after finalization; and positions sold off in full on other markets, `received − paid`.
  Flows and holdings are at the same slot; a profit does not change when an owner redeems.
- **W13** Powder called counts a market only when `outcome = Yes` and the owner held ≥ 1 full YES share at
  settlement; its value is `max(report_value_mm, threshold_mm)`.
- **W14** A nickname is stored only with a valid signature by that wallet over the exact v1 message, fresh and
  not replayed; skeletons are unique; role wallets and hidden wallets never get one.
- **W15** The faucet sees the real client IP (Caddy XFF + `FAUCET_TRUST_PROXY=1`), and no client-supplied
  `X-Forwarded-For` reaches any service unchanged.
- **W16** Every static page is served with the §1.3/§1.4 headers; the CSP has no `'unsafe-eval'` and no
  `'unsafe-inline'` in `script-src`, and every inline script is hash-listed.
- **W17** "Snow so far" is never empty (one of the five §3.7 statuses, each with text), always names the
  settlement source and the page's update time, is never presented as the settlement number, and feed or
  PowScout numbers never influence a quote, guard, phase or result display; `pow-web` reads the feed only as a
  file.
- **W18** Every buy and sale shows its price impact (§5.2a); the app never builds a buy whose impact exceeds
  1500 bps, and shows the warning for every impact above 500 bps.
- **W19** Every settled market counts in exactly one season (UTC boundaries, by `window_end`), and every listed
  wallet shows its nickname or its short address; role wallets are never listed.

## 9. Test plan (for test-engineer; realistic on 1 vCPU)

**Where:** unit and API tests run on pow-dev (`node --test`, no validator). Indexer tests use recorded
fixtures. Browser click-tests run on **GitHub Actions** (design decision 11), **not on pow-dev** (Chromium plus a
validator do not fit next to the live services); the dev PC can run the same command.

**(a) Unit, app (`app/test/unit`, `node --test`, pure modules only):**
- `amm.ts` vs `math.rs`: golden vectors generated by a Rust test helper from the real `math.rs`
  (`app/test/fixtures/amm-vectors.json`: ≥ 5_000 cases incl. every §3.0 `None` edge, u64 bounds, `fee_bps` 0/50/
  200/1000/9999, share 0/2500/5000/10000); exact equality (W5). Property: `tokens_in` non-decreasing in `r`.
- `trade.ts`: guards at slip 10/100/500 and refusal at 9 and 501 (W6), `maxSellForShares` boundaries (exact fit,
  one unit over), sell all, auto-merge amounts (W8), redeem payouts incl. VOID odd amounts.
- `impact.ts`: impact on hand-computed cases, 0 for a 1-unit trade, level `ok`/`warn`/`block` at 500/501 and
  1500/1501 bps, block applies to buys only (W18).
- `money.ts`: `parseUsd` accepts/refuses (`"1"`, `"0.000001"`, `"0.0000001"`, `"1e3"`, `"-1"`, `"1,000"`),
  formatting floor/ceil.
- `units.ts`: `300 → "30 cm"`, `305 → "30.5 cm"`, `units_hint: us → "30 cm (12 in)"`, `metric`/null → cm only.
- `status.ts`: every phase row at its exact boundary (`now = window_end − 1 / window_end`, paused,
  `dispute_deadline − 1 / = `).
- `tx.ts`: each builder's account list equals the IDL order (decoded back through the coder), ATA creates
  present exactly when missing, only allowed programs (W7).
- `cluster.ts`, `gen-config.mjs`: refusals (mainnet genesis, wrong cluster, bad address, placeholder Privy ID
  hides email login).
- Static: no `^`/`~` in `app/package.json`; no `next/headers`, route handlers, middleware or server actions in
  `app/`; no Solana RPC host in `app/src` except through the config; `app/out` scan (W2, built in CI only).

**(b) Unit and API, web (`services/web/test`, stub RPC and stub Open-Meteo on 127.0.0.1):**
- Start: cluster guard (devnet ok; mainnet/testnet/unknown non-local refused), `WEB_HOST` ≠ 127.0.0.1 refused,
  bad env values refused, no key loader imported (W1, source scan).
- `/api/markets`, `/:id`: phases, u64 as strings, stale flag, 503 before the first poll, 400/404.
- Rules: through the imported `buildRulesText`/`rulesHash`, on the oracle's golden vectors: `ok`, one-byte tz
  change → `mismatch` with `rules_text: null`, unknown `source_id`, source `recording` (W9). Display: a
  `display.yaml` URL differing from the rules URL is not used as a link; missing entry → nulls, no forecast.
- Snow so far (W17): every status of §3.7 from fixture feed files (`services/web/test/fixtures/readings/*.json`):
  reported (window sum over `window_days` only), waiting with and without `usual_update_local`, stale at
  3 h ± 1 s, unavailable (no file, malformed file keeps the last good copy, unknown source), settled phases use
  `report.value_mm`, `is_live` at 99/100 mm and 24 h ± 1 s, `powscout` passed as numbers only, `base_depth_mm`
  null hides Base; no feed number reaches any other field.
- Forecast: summary from recorded Open-Meteo JSON (`services/web/test/fixtures/open-meteo/*.json`): totals,
  p10/p50/p90 nearest-rank, `clear_count` at the exact threshold, median of 4 and of 3 models, missing hour →
  `null`, `moved_24h_cm` window 20–30 h, `stale`/`unavailable`/`not_applicable`; fetch failures never throw out
  of the loop.
- `/api/rpc` (W2, W3): every allowed method passes with its limits and fails one past them; batch refused;
  `sendTransaction` with a System or Token top-level instruction refused; body 8 KB + 1 refused; upstream
  timeout/500/non-JSON → 502 generic; an upstream error containing the key, host and `api-key` comes back
  redacted; the captured log lines contain none of them; rate limits at the edge.
- Nickname: every check in order with its exact error; signature over a message with one changed byte;
  replay with the same `issued_at`; skeleton clash (`P0wderHound` vs `powderhound`); 7-day hold at
  `−1 s`/`+1 s`; 24 h change cooldown; hidden wallet (W14).
- Proxy IP rule: XFF trusted only from loopback with `WEB_TRUST_PROXY=1`; IPv6 /56.

**(c) Indexer on recorded fixtures (`services/web/test/fixtures/tx/*.json`):**
- A recording script (test-only, run by test-engineer against a local `solana-test-validator` with the real
  program, never devnet) produces `getTransaction(jsonParsed)` JSON for: each user instruction, a buy with
  auto-merge, remove+merge, claim-all over 3 markets in one tx (incl. a Called off market and an LP holder), a
  `sell` to another owner's USDC account, a dispute then bond returned, a dispute then forfeit, a failed tx, a CPI
  wrapper tx, a plain SPL transfer of YES between wallets (not seen by the program scan; must be caught by the
  holdings snapshot), and the matching `getProgramAccounts` holdings JSON.
- Assertions: exact `flows` per tx; failed tx → no flows; CPI → `unsupported_cpi`; profit per owner equals a
  hand-computed table (W12); profit unchanged by a later redeem; powder rule incl. the 0.999999-share edge
  (W13); idempotency: process all fixtures twice, and kill-and-resume mid-page (W11); rebuild equality (W11);
  season boundaries at `11-01T00:00:00Z` and `05-01T00:00:00Z` (−1 s / +0), each market in exactly one season
  (W19); role wallets absent; nickname-less and hidden wallets listed by short address.

**(d) Caddy (static, no network):** `caddy adapt` the Caddyfile and assert route order, the exact inbox
snippet, the faucet rewrite, body limits, headers on `/` and `/api/x` and **not** on `/in/x`; `csp.mjs` on a
fixture `out/` with one unlisted inline script fails, and the generated policy matches W16.

**(e) Browser click-tests on GitHub Actions (design decision 11).** Workflow file `.github/workflows/web-e2e.yml`
(private repo, free minutes):
- Triggers: `pull_request` touching `app/**`, `services/web/**`, `services/caddy/**`, `oracle/src/{rules,display,
  days}.ts`, `docs/webapp.md`; and `workflow_dispatch`. One job, `ubuntu-latest`, `timeout-minutes: 30`,
  `permissions: contents: read`, `concurrency` per branch.
- **No secrets and no keys in CI:** the workflow references no `secrets.*`, no Helius URL, no Privy App ID (the
  build uses the placeholder, so the Privy buttons are hidden), no `keys/`, no `.env`; it never contacts devnet or
  any Solana RPC on the internet, nor Open-Meteo (`WEB_OPEN_METEO=0` plus stub fixtures). Third-party actions are
  pinned by full commit SHA. A test in the repo checks these rules on the YAML file.
- Steps: checkout → set up Node 24 (pinned action) → `npm ci --ignore-scripts` in `app/` and `services/` →
  unit tests (`app` and `services/web`) → `gen-config.mjs` with a **localnet** test config
  (`POW_APP_ALLOW_LOCALNET=1`) → `next build` (static export) → `csp.mjs` → start the test chain → start
  `pow-web` (localnet config, stub feed file, `WEB_TRUST_PROXY=0`) and a tiny static server for `app/out` on
  127.0.0.1 → install Playwright Chromium (cached) → run the flows → upload the Playwright report as an artifact
  (no artifact contains keys: test keypairs are generated in a temp dir and never uploaded).
- **Test chain:** preferred a **LiteSVM-backed JSON-RPC shim** (`app/test/e2e/litesvm-rpc.ts`, test-only) that
  loads `target/deploy/pow_markets.so` and the preloaded accounts of the services harness `world.ts`, and
  implements exactly the §3.6 methods plus what `pow-web` polls (`getProgramAccounts` with the `Market` memcmp,
  `getMultipleAccounts`, `getGenesisHash` returning a fixed localnet hash). The program `.so` comes from an
  `anchor build` step in the same job (or a cached artifact of the program workflow); if building it in CI is too
  slow, `solana-test-validator` with the same preloads is the fallback. The leaderboard flows use the recorded
  indexer fixtures (§9(c)) instead of a live indexer.
- Wallet = a test-only Wallet Standard wallet injected by the test with a throwaway keypair (no Phantom, no
  Privy).
- Flows (1 worker, ≤ 8): (1) wrong genesis → "Wrong network", no request to `sendTransaction`; (2) buy YES $20 →
  position shows, `min_out` set at the default 1%; (3) a buy with impact > 15% is blocked and 5–15% shows the
  warning; (4) sell all → no dust; (5) settled YES market → Claim exact amount; (6) Called off market → claim
  pays the `floor/2` sums; (7) challenge on a `Proposed` market → `Disputed`; (8) "Snow so far" shows
  "Waiting for first report" then a reported value after the stub feed file changes. Relay flows are added with
  the relay (docs/relay.md §10).

## 10. Deliverables

| Path | Owner | Content |
|---|---|---|
| `app/` (Next.js 16, static export) | frontend-dev | screens per the mockup; `src/lib/*` per `docs/test-contracts/app.md`; `scripts/{gen-config,csp}.mjs` |
| `services/web` | a services developer (see §12) | §2.2–§4, `docs/test-contracts/web.md` |
| `services/systemd/system/pow-web.service` | same | §1.2 |
| `services/caddy/Caddyfile` | operator | §1.3 |
| `scripts/devnet-web-system.sh` | operator | install Caddy (apt), `web.env`, units, `app/out`; same F/G/H rules as `devnet-services-system.sh` |
| `config/web-devnet.json` | operator | §1.5 (Privy App ID placeholder until the project lead creates the Privy app) |
| `services/web/data/blocked-words.txt` | project lead | §4.6 |
| `.github/workflows/web-e2e.yml`, `app/test/e2e/**` | test-engineer | §9(e) |

## 11. Design decisions (decided 2026-11-30)

1. **Snow so far is never blank.** Show the latest reading of the market's settlement source from our saved
   copies (value, source name, the page's own update time), read by `pow-web` from a JSON file the oracle's
   keyless reader writes; before the first report, a status such as "Waiting for first report — Alta usually
   updates ~06:30 local". PowScout's reading may appear as a secondary "PowScout says" line, clearly not the
   settlement number. Base depth only when the source publishes it. (§3.7, W17)
2. **Price protection:** default 1%; the user can set 0.1%–5% under Advanced. SPEC §8 5(c) wording updated (no
   program change). (§5.2, W6)
3. **Markets whose rules can't be confirmed:** listed with a warning, new bets blocked, selling, claiming and
   challenging always allowed. (§3.3, W9)
4. **Season board:** wallets without a nickname show a short address (e.g. `8GvF…x3Pq`); the admin and robot
   wallets are excluded. (§4.5, §4.7, W19)
5. **Challenge deposits count in Profit:** a lost $50 deposit is a $50 loss; a returned one counts as nothing. (§4.5)
6. **Seasons follow ski seasons:** "Winter 2026/27" = 1 Nov–30 Apr, "Winter 2027 South" = 1 May–31 Oct; two
   boards a year, reset on those dates; boundaries in UTC; a market belongs to the season containing its
   `window_end`. (§4.5, W19)
7. **Nickname rules:** 3–20 letters, numbers or underscore; unique ignoring capitals and look-alikes; one change a
   day; an editable banned-word list; the project lead can hide any name. (§4.6)
8. **One confirm screen for email users** (our own "Check your bet", no second Privy popup) while on test funds;
   revisit before real money. Wallet apps always show their own popup. (§2.3)
9. **Relay sponsorship:** the relay pays fees and new-account (ATA) rent, so playing never needs SOL; the
   per-person and daily caps stay as anti-drain limits and are config values with defaults. The faucet keeps its
   0.05 SOL. (docs/relay.md)
10. **Careless trades:** the relay keeps its 5% cap on guard looseness. The app shows price impact on every bet,
    warns above 5% and blocks a single bet above 15% (UI only). An on-chain maximum-impact check is listed as a
    possible future program change (SPEC §9). (§5.2a, W18)
11. **Browser click-tests run on GitHub Actions** (private repo, free minutes), with no secrets or keys in CI and
    no devnet. (§9(e))
12. **Faucet SOL top-up stays** after the relay is live (challenging still needs a little SOL). (§5.7)

**Your actions (not decisions):** create the Privy account and app (email and Google login, Solana embedded
wallets, devnet), add `https://pow.markets` (and `http://localhost:3000` for development) as allowed origins,
and send us the App ID (it is public); point the `pow.markets` and `www.pow.markets` DNS records at the server;
give an e-mail address for the HTTPS certificate notices.

**P&L and sign-out (2026-12-02).** Profiles and the profile card show the live P&L: every bet counts,
sells included, open bets at today's price (`app/src/lib/pnl.ts`; amounts rounded to the cent first so each row
adds up). Open rows read "Net in $X → now $Y" (net in = put in − taken out; the tooltip lists put in, took out
and worth now); past bets (settled, or sold off in full) read "Put in $X → Got back $Y". Tiles: Total P&L, In
open bets, the season's P&L (markets carry `season_id` in `/api/wallets/<w>`). The leaderboard ranks finished
bets only (§4.5). A wallet stays connected across visits (wallet-adapter `autoConnect` remembers it in
localStorage); the card's last item is "Sign out" for everyone (sublabel "Phantom · 4pT6…Yoe4", "Google · …" or
"Email · …"), with "Switch wallet" above it for wallet users. Signing out of a wallet also forgets it (`select(null)`), so the next visit starts signed out; Switch wallet forgets it and opens the
wallet chooser.

**POW rebrand (brand kit "Glacier Navy", 2026-12-02; the site stays dark).** Name "POW Markets"; the home
headline is "Trade the storm" (`TAGLINE` in `app/src/lib/brand.ts`, also in titles and link previews) above the
featured market, which is unchanged. Tokens: `app/src/styles/tokens.css` (the kit's
exact colours plus the dark-site tokens derived from them, each text colour AA on its surfaces; shared with
map.pow.markets, also served as `/brand/pow-tokens.css`); `pow.css` loads last and maps the older theme onto
them. Fonts: Rubik 400/500/700/900 (900 for headlines), JetBrains Mono 500 for numbers only. Logo: "POW" outlined
from Rubik Black with the kit's flake as the full stop, on the baseline (`src/lib/wordmark.ts`); favicon and app
icon = white flake on a navy rounded square. Nav: Markets · My bets · Leaderboard · POW Map ↗. Footer: wordmark +
"Snowfall prediction markets · Built on Solana", About · How it works · FAQ · Terms · Privacy · Contact · Branding · X (x.com/pow_markets) · POW Map ↗,
"Devnet beta · test funds only · © 2026 POW
Markets"; no Discord yet. `/branding` = the kit page (logo variants, icons, type, click-to-copy colours, system,
wallpapers 1290×2796, X header 1500×500, the full kit as a zip). The kit files in `public/brand` are static and
committed, made by `scripts/brand` (gen.py for the SVGs, the wordmark module and the zip with fixed dates;
png.mjs for the PNGs with sharp); nothing is generated at runtime.

**Documentation library and footer (2026-12-02).** `/docs/` is the documentation: topic groups on the left
(a "Topics" drawer on phones), the article, "On this page" on wide screens, Previous / Next, and a search over page
titles and headings (`src/lib/docs-search.ts`). Content is data in `src/docs/content.tsx`, one static page per
slug (`/docs/<slug>/`); the old `/about/`, `/how-it-works/`, `/faq/`, `/terms/` and `/privacy/` redirect into it
(the meta refresh is written by `_app` from a page's static `redirectTo`, so it is in the static HTML). The
footer always sits at the bottom of the window (a full-height column) and reads Documentation · Terms · Privacy
· Contact · Branding · X · POW Map ↗; "New here?" links the Quick start.

**Snow-so-far bar.** The market page's top card shows "<so far> so far · <line> needed" (before
the window "Starts <day> <hh:mm> <zone>"), a horizontal bar from 0 to about 1.3x the line (stretched to fit the
forecast range and the snow so far) with the counted snow as a solid fill, the line as a dashed marker and the
forecast range as a labelled band with the models' middle as a tick, then the next reading (depth markets: the
next window-day boundary; new-snow markets: the usual update time), "On the ground now" and one chip per counted
day. The tall gauge is gone; chance and YES/NO share one row. `snow_so_far` gains `days` (counted window days
with their mm, window order) and `depth_now_mm` (the depth feed's `depth_now` while at most 36 h old; a malformed
`depth_now` leaves it null and never drops the file). The home featured card adds a YES-price sparkline (open to
now, the change today or since open) and the same bar in a compact form; $ traded and the window line close the
left column.

## 12. Gaps found and required amendments elsewhere

- **Display data (agreed with the maintainers of that component):** `oracle/display.yaml`, keyed by `source_id` (`name`, `url`,
  `field_label`, `place`, `region`, `lat`, `lon`, `elevation_m`, `units_hint: us|metric`), validated by
  `oracle/src/display.ts` `loadDisplay(path, { sources, regions })`; specified in docs/oracle.md. Not part of the rules text; `sources.yaml` is unchanged. Rules text from `oracle/src/rules.ts`
  `buildRulesText(RulesInput)` / `rulesHash(text)`, imported by `pow-web`, never copied (§3.3).
- **Snow-so-far feed (decision 1):** a JSON snapshot file written by a keyless oracle reader from the snapshot
  archive (`/var/lib/pow-oracle-feed/<source_id>.json`, final v1 shape in §3.7); `pow-web` reads only the file and never talks to a signer
  socket or the inbox. The exact schema is fixed in docs/oracle.md by the maintainers of that component; §3.7 lists the fields
  `pow-web` needs. It carries readings and PowScout numbers, never signed reports, so SPEC §5.5's L-2 rule is
  unaffected.
- **docs/services.md §1 config:** add optional `relay` (public key of `keys/relay.json`) to `config/devnet.json`
  and to the D14 cross-check, so keeper, faucet and relay refuse each other's keys.
- **docs/services.md §5 F2 allowlist:** the new paths of §1.2.
- **Who builds `services/web`:** the web app role covers only `app/`; `services/web` (and later `services/relay`) is assigned to a developer role explicitly. Older role notes that mention
  "fallbacks" and reading the source from the market account are out of date (SPEC v0.5: no
  fallbacks; source name and URL come from `sources.yaml`, §3.3).
- **design-brief §6** "users never need SOL" now holds for playing once the relay is live; challenging still
  needs a little SOL (the disputer pays the deposit account's rent, SPEC §7.4).
- **Mockup wording to change in the app:** the slippage line shows the user's setting (default 1%); "Season
  26/27" becomes the season labels of §4.5; the resort strip's "Base" appears only when the feed has it.
- **docs/services.md §1 config:** add optional `relay` (public key of `keys/relay.json`) to `config/devnet.json`
  and to the D14 cross-check, so keeper, faucet and relay refuse each other's keys.
- **docs/services.md §5 F2 allowlist:** the new paths of §1.2.
- **Who builds `services/web`:** the web app role covers only `app/`; `services/web` (and later `services/relay`) is assigned to a developer role explicitly. Older role notes that mention
  "fallbacks" and reading the source from the market account are out of date (SPEC v0.5: no
  fallbacks; source name and URL come from `sources.yaml`, §3.3).
- **design-brief §6** "users never need SOL" holds only once the relay is live, and never for challenges
  (the disputer pays the deposit account's rent, SPEC §7.4).
- `target/idl/pow_markets.json` is not in the working copy; account orders above follow SPEC §7.1–§7.5, and the
  IDL is authoritative when it is built.

## 13. Rulings after review and security audit (2026-11-30, binding; refine the sections named)

1. **Uncertain sends (§5.8).** Once a transaction has a signature, any error other than a decoded on-chain `err`
   (RPC 429/502/503, timeout, a poll failure) never reads "Nothing changed". The app keeps polling until
   `lastValidBlockHeight`; if still unknown: "We couldn't confirm it yet. Check My bets before trying again."
   The relay fallback to a user-paid send happens only on the relay's own submit answer saying it was not sent
   (a refusal code), never after a signature exists.
2. **Snow-so-far `latest` (§3.7)** adds `value_text`, `stamp_as_printed` (verbatim from the feed) and `not_locked`
   (true when the latest day's pin is `pending` or `disagree`, or absent from `pins_by_market`).
3. **Called off (§3.7, §5.5).** In phase `called_off` the result value is never shown. With no proposal ever made
   (void_market): "{source} never reported {day}" (or "every day"). After a challenge ruled
   called off (admin_resolve VOID; since SPEC v0.13 an unruled challenge keeps the proposed result): "After a
   challenge, the market was called off." Both then say "Called off:
   resolves 50/50. Each YES and NO share pays 50¢."
4. **Leaderboard indexer (§4).** (a) Every season that contains a Finalized market is recomputed when any of its
   markets changed this cycle, and a rebuild recomputes all seasons. (b) A new holdings snapshot replaces the old
   one only once `indexed_through_slot ≥` its slot. (c) A transaction whose pow_markets `market` account is unknown
   is not stored; the cycle ends with `complete = false` and retries. (d) Signatures with `err != null` in
   `getSignaturesForAddress` are stored as failed without `getTransaction`; work proceeds oldest-first in batches of
   ≤ 200, saving the cursor after each batch; per-cycle fetches are capped (default 300); a daily fetch budget
   (default 20 000) logs `index_budget` and pauses fetching when spent.
5. **Hot routes (§3.4).** Volumes, settled results and leaderboard JSON are computed once per indexer cycle or
   snapshot poll and served from memory. `/api/leaderboard` returns the top 100 rows plus, when `?wallet=` is given,
   that wallet's own row with its rank. Price points are thinned in SQL. Powder ranks on the displayed whole cm.
6. **Proxy trust (§7).** pow-web refuses to start (exit 2) when `WEB_ORIGIN` starts with `https://` and
   `WEB_TRUST_PROXY` is not `1`. The RPC proxy allows at most 2 in-flight upstream calls per client IP (8 total).
7. **Robustness.** Open-Meteo bodies are streamed with a 4 MiB cap; each market's forecast refresh and each market's
   rules/metadata build is isolated (one failure marks that market `rules_status: "mismatch"` or forecast
   `unavailable` with a warn log, never a 500 for every route).
8. **Client checks (§5).** Before signing, the app asserts `market address == marketPda(programId, market_id)` and
   refuses when the fresh read is `stale` or `rules_status != "ok"` (buys and adds only; sells, claims and removes
   still allowed on a mismatch). Paused at confirm → "Betting is paused right now."
9. **Auto-merge rule 3 (§5.4).** When the user holds both sides of a non-Finalized market, the next transaction on
   that market (sell, buy, add/remove liquidity) starts with `merge_set(min(yes, no))`, and later quotes use the
   balances after it.
10. **Claims (§5.5).** The Claim button shows whenever the claim payout > 0, pool shares included. Claims use the
    minimum guard (10 bps); a guard that floors to 0 on one side uses 1 on the non-zero side. Claim all reports a
    partial result ("Claimed $X; the rest didn't go through. Try again.") and records each landed claim.
11. **Back the pool** re-reads the market (≤ 10 s old) and re-plans before sending; it shows dollars only; a
    withdrawal records `received` = the merged USDC amount.
12. **Nicknames (§4.6 step 9) also refuse** when the whole-name skeleton (with leading and trailing digits removed)
    starts or ends with a reserved skeleton of ≥ 5 characters (so `team`, `pow`, `mod` only ever match as whole
    tokens, and `Steam3`, `Teamwork` stay allowed); the skeleton map adds `rn→m`, `4→a`, `7→t`.
    `PowderHound`, `SteamBoat`, `Modern`, `Admiral` stay allowed.
13. **Logs.** Caddy's default logger deletes `request>uri` outright; the site access log keeps the redaction regex
    and `log_skip` on `/in/*`. The W1 test walks the full import graph from `services/web/src/main.ts` (dynamic
    imports included) and also bans socket APIs.

## 14. Before mainnet (deferred items, accepted for the devnet beta)

- **Picture decoder in its own unit** (security review M3, 2026-12-02): today the re-encoder is a separate
  process inside pow-web's sandbox. Before mainnet it moves to its own systemd unit: `DynamicUser`, no
  `StateDirectory`, `PrivateNetwork=yes` / `IPAddressDeny=any`, a tight `SystemCallFilter`, its own `MemoryMax`
  (about 256M), reached over a local socket; pow-web keeps only the store.
- **Upload queue** (review L2): a small queue (2-3, with a deadline) instead of an immediate 503 when both
  decode slots are busy.
- **Picture GET limiter** (review L3): pictures get their own rate limit, or a long immutable cache (the URL is
  versioned), so a leaderboard full of avatars can't trip the JSON limit behind one NAT.
