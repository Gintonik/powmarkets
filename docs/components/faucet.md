# Faucet (pow-faucet)

**Status:** live. `pow-faucet` is active on the server and serves the site's test-money button through `POST /api/faucet`.

## In plain words

The faucet hands out test funds. A wallet can ask for $100 of powUSD at most once a day. If the wallet is almost
out of SOL (the network's fuel), the same claim also sends it 0.05 SOL. Limits per connection, per wallet and per
day stop anyone from draining it. powUSD has no real value; it exists only on the test network.

## Where it lives

Folder: [`services/faucet`](../../services/faucet) (TypeScript, Node 24). Shared code: [`services/common`](../../services/common).

- [`src/main.ts`](../../services/faucet/src/main.ts): process entry; exit codes and shutdown.
- [`src/server.ts`](../../services/faucet/src/server.ts): HTTP API, the ordered claim checks, the mint transaction and the 30 s sweeper for pending claims.
- [`src/settings.ts`](../../services/faucet/src/settings.ts): env parsing (host must be `127.0.0.1`, `FAUCET_TRUST_PROXY` only `0`/`1`).
- [`src/ip.ts`](../../services/faucet/src/ip.ts): client IP and rate-limit keys (IPv6 grouped by /48).
- [`services/caddy/Caddyfile`](../../services/caddy/Caddyfile): routes only `POST /api/faucet` to the faucet.

## Inputs and outputs

- **Receives:** `POST /faucet` with `{"wallet":"<base58>"}` (max 1 KB), reached publicly as `POST /api/faucet`;
  `GET /health` on loopback.
- **Reads:** the wallet's account and powUSD balance, the faucet wallet's SOL balance (cached 60 s), the powUSD
  mint at start; RPC is public devnet (`https://api.devnet.solana.com`).
- **Sends:** one atomic transaction per claim: ATA `CreateIdempotent`, `MintToChecked` of 100 powUSD and, only if
  the wallet holds under 0.02 SOL, a 0.05 SOL transfer.
- **Writes:** the claims table in `FAUCET_DB` (`/var/lib/pow-faucet/faucet.sqlite`); JSON logs to journald.
- **Limits:** 20 requests per IP per 10 min; one counted claim per wallet per 24 h; 3 per IP; 50 in total per day;
  no claim for a wallet already holding more than 500 powUSD
  ([services.md §3.2](../services.md#32-order-of-checks)).

Talks to:

- [web-app.md](web-app.md): the test-money button calls it (through Caddy).
- [ops-scripts.md](ops-scripts.md): `devnet-services.sh` creates and funds its wallet; `devnet-services-system.sh` installs it.
- It does not call the [anchor-program.md](anchor-program.md); it uses only the SPL Token, ATA and System programs.

## Run and test

```bash
cd services
npm ci
npm test -w faucet                 # faucet unit tests
npm run test:integration           # keeper, faucet and common against a local solana-test-validator (~5 min)
npm run typecheck && npm run lint && npm run fmt:check
npm run build
```

Integration tests need `scripts/build-program.sh` first (repo root) and the Solana CLI installed: the tests start `solana-test-validator` from `~/.local/share/solana/install/active_release/bin`.

Install, fund or check on the server (operator only, after the project lead approves):

```bash
scripts/devnet-services.sh check
scripts/devnet-services.sh fund
scripts/devnet-services-system.sh install
scripts/devnet-services-system.sh status
```

## Security boundaries

- **Keys:** exactly two, as systemd credentials. The mint authority signs `MintToChecked` only and pays nothing.
  The faucet wallet pays fees, ATA rent and the SOL top-up. Both must differ from the admin and every other role
  key, or the faucet refuses to start ([services.md §1.2](../services.md#12-key-rules-both-services), invariant S7).
- **Recipients:** only plain on-curve wallets (System-owned with no data, if the account exists); never our own
  role addresses, the program, the mint or a well-known program or sysvar (invariant S8).
- **SOL:** leaves the faucet wallet only inside a claim's single transaction, at most 0.05 SOL, never for a refused
  or failed claim (invariant S5b).
- **No double mint:** reservation in one SQLite write transaction plus a unique index; a claim that may still land is
  never released (services.md §3.3, invariants S5, S9, S11).
- **Cluster guard:** devnet or localnet only; mainnet always refused (services.md §1.1).
- **Network:** binds `127.0.0.1:8787` only; Caddy is the only public path. It trusts `X-Forwarded-For` only with
  `FAUCET_TRUST_PROXY=1` and a loopback peer.
- **Sandbox** ([`pow-faucet.service`](../../services/systemd/system/pow-faucet.service)): `DynamicUser`,
  `ProtectHome=yes`, `ProtectSystem=strict`, empty capability set, system-call filter. It cannot read home
  folders, the admin or oracle keys, or the keeper's env file (checked by the install probe).

## Spec and tests

- Spec: [docs/services.md §3](../services.md#3-faucet-servicesfaucet), §5 (unit, env), §6 (invariants S5–S11); SPEC §6.6.
- Tests: [`services/faucet/test/unit`](../../services/faucet/test/unit) (about 63 tests) and
  [`services/faucet/test/integration`](../../services/faucet/test/integration) (about 66, local validator).
