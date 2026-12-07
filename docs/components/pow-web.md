# Web API and leaderboard indexer (pow-web)

**Status:** live. `pow-web` is active on the server; `https://pow.markets/api/health` answered `ok` with the indexer enabled on 2026-12-02.

## In plain words

pow-web is the helper program behind the website. It answers the pages' questions: which markets exist, what the
rules say, what the forecast is, how much snow has been reported so far, who leads the season, and which nickname
and picture a wallet uses. It keeps its own copy of past trades to build the leaderboard. It holds no keys and
cannot move money.

## Where it lives

Folder: [`services/web`](../../services/web) (TypeScript, Node 24). Shared code: [`services/common`](../../services/common).

- [`src/main.ts`](../../services/web/src/main.ts), [`src/server.ts`](../../services/web/src/server.ts): process entry; start checks and every `/api/*` route.
- [`src/snapshot.ts`](../../services/web/src/snapshot.ts), [`src/phase.ts`](../../services/web/src/phase.ts): the shared chain snapshot, price points and market phase.
- [`src/metadata.ts`](../../services/web/src/metadata.ts), [`src/oracle.ts`](../../services/web/src/oracle.ts): source and display metadata and the rules-text check, through the oracle's own pure modules.
- [`src/rpcproxy.ts`](../../services/web/src/rpcproxy.ts): `/api/rpc` method allow-list, parameter limits, program filter and redaction.
- [`src/indexer/`](../../services/web/src/indexer): leaderboard indexer (`indexer.ts`), transaction parsing (`parse.ts`) and profit and season ranking (`ledger.ts`).
- [`src/readings.ts`](../../services/web/src/readings.ts), [`src/forecast-store.ts`](../../services/web/src/forecast-store.ts): "snow so far" from feed files; cached Open-Meteo forecasts.
- [`src/nickname.ts`](../../services/web/src/nickname.ts), [`src/picture.ts`](../../services/web/src/picture.ts), [`src/picture-worker.ts`](../../services/web/src/picture-worker.ts): wallet-signed nicknames and profile pictures (re-encoded in a short-lived worker).
- [`src/cli.ts`](../../services/web/src/cli.ts): operator commands `nick hide|unhide <wallet>` and `rebuild-index`.

## Inputs and outputs

- **Reads:** the chain through `RPC_URL` (the paid Helius URL, from `web.env`): Config and markets at `confirmed`,
  program transactions at `finalized` for the indexer; Open-Meteo about once an hour per open market;
  `oracle/sources.yaml`, `oracle/display.yaml`, `config/regions.yaml`; the read-only feed folders
  `/var/lib/pow-oracle-feed` and `/var/lib/pow-oracle-feed-display`; the relay's `GET /info` on loopback.
- **Serves** (on `127.0.0.1:8789`, public as `/api/*` through Caddy): `/api/health`, `/api/config`,
  `/api/markets`, `/api/markets/:id`, `/api/markets/:id/forecast`, `/api/rpc`, `/api/leaderboard`,
  `/api/wallets/:wallet`, `/api/nickname`, `/api/picture` ([webapp.md §3.4](../webapp.md#34-routes)).
- **Writes:** `index.sqlite` (rebuildable from the chain), `web.sqlite` (nicknames, not rebuildable) and stored
  pictures, all under `/var/lib/pow-web`; JSON logs to journald.

Talks to:

- [anchor-program.md](anchor-program.md): reads accounts and indexes its transactions; never writes.
- [web-app.md](web-app.md): the only client of its API; the app's chain calls go through `/api/rpc`.
- [fee-relay.md](fee-relay.md): probes `/info` for the `relay.enabled` flag.
- [display-recorder.md](display-recorder.md), [checkers-and-key-holders.md](checkers-and-key-holders.md): write the "snow so far" feed files it reads (and the checkers).
- [oracle-readers.md](oracle-readers.md): the source registry and pure rules modules it imports.
- [ops-scripts.md](ops-scripts.md): `devnet-web-system.sh` builds and installs it.

## Run and test

```bash
cd services
npm ci
npm test -w web                    # pow-web unit tests (no validator needed)
npm run typecheck && npm run lint && npm run fmt:check
npm run build
```

Install or update on the server (operator only, after the project lead approves):

```bash
scripts/devnet-web-system.sh check
scripts/devnet-web-system.sh build
scripts/devnet-web-system.sh install
scripts/devnet-web-system.sh status
```

## Security boundaries

- **No keys:** the unit has no `LoadCredential` line, the sources import no key loader, and it never signs
  (webapp.md §8 W1). Its only secret is the Helius URL in `web.env` (root `0600`, read by systemd).
- **RPC key stays private:** no response, header or log contains the API key, its path or the upstream host (W2).
- **RPC proxy:** only allow-listed read methods with parameter limits; no batches; sent transactions may only use
  pow_markets, ATA and Compute Budget; per-IP rate limits (webapp.md §3.6, W3).
- **Nicknames and pictures:** accepted only with a fresh, non-replayed wallet signature over the exact message;
  role and hidden wallets are refused; pictures are re-encoded to a 256x256 WebP in a worker with a memory cap
  and a 10 s kill (webapp.md §3.4, §4.6, W14).
- **Feeds:** "snow so far" is display only, read as files, never a settlement number (W17).
- **Cluster guard:** serves nothing unless the devnet/localnet guard passed (W4; services.md §1.1).
- **Sandbox** ([`pow-web.service`](../../services/systemd/system/pow-web.service)): `DynamicUser`, read-only code in
  `/opt/pow-web`, `ProtectHome=yes`, `ProtectSystem=strict`, feed folders `ReadOnlyPaths`, empty capability set,
  `MemoryMax=512M`, `OOMPolicy=continue` (an out-of-memory kill hits the picture worker, not the service).
  It cannot read `/etc/credstore` or the relay's state: both are root-only (mode 0700), which the unit relies on.

## Spec and tests

- Spec: [docs/webapp.md](../webapp.md) §1.1–§1.3 (pieces, unit, Caddy), §2.2, §3 (API), §4 (indexer), §7 (env),
  §8 (invariants W1–W19); test contract [`services/web/TEST-CONTRACT.md`](../../services/web/TEST-CONTRACT.md); SPEC §6.8.
- Tests: [`services/web/test/unit`](../../services/web/test/unit) (about 481 tests, including the install script and
  unit files).
