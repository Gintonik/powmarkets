# Installers and operations

**Status:** live. The keeper, faucet, web, relay, inbox and display recorder units are installed and enabled on
the server; the checker and key holder units are not installed, and their installer is design only.

## In plain words

These are the scripts and settings that set up the server and keep it safe: installing the tools, deploying the
program to devnet, installing each service as its own locked-down system service, and the web server in front
of them. Every script that touches devnet first checks that it really is talking to devnet. A commit check and a
browser test run catch mistakes before they are merged.

## Where it lives

Folders: [`scripts/`](../../scripts), [`services/systemd/system/`](../../services/systemd/system),
[`services/caddy/`](../../services/caddy), [`.githooks/`](../../.githooks), [`.github/workflows/`](../../.github/workflows).

- [`scripts/devnet/lib.sh`](../../scripts/devnet/lib.sh): shared guard sourced by every chain-touching `devnet-*.sh`: needs `.env`, a devnet `RPC_URL`, and the devnet genesis hash.
- [`scripts/devnet-create-mint.sh`](../../scripts/devnet-create-mint.sh), [`devnet-deploy.sh`](../../scripts/devnet-deploy.sh), [`devnet-init-config.sh`](../../scripts/devnet-init-config.sh): one-time powUSD mint, program deploy or upgrade, and `init_config`.
- [`scripts/devnet-services.sh`](../../scripts/devnet-services.sh): service keys and balances (`check`, `keys`, `fund`, `build`).
- [`devnet-services-system.sh`](../../scripts/devnet-services-system.sh), [`devnet-web-system.sh`](../../scripts/devnet-web-system.sh), [`devnet-inbox-system.sh`](../../scripts/devnet-inbox-system.sh), [`devnet-display-system.sh`](../../scripts/devnet-display-system.sh): installers for keeper and faucet; Caddy, app, pow-web and pow-relay; the inbox; the display recorder.
- [`services/systemd/system/`](../../services/systemd/system): one unit per service, each with its own hardening block.
- [`services/caddy/Caddyfile`](../../services/caddy/Caddyfile): sites `pow.markets`, `www.pow.markets`, `map.pow.markets`; TLS, static files, routes to the local services, inbox URI scrubbing.
- [`.githooks/pre-commit`](../../.githooks/pre-commit), [`.github/workflows/web-e2e.yml`](../../.github/workflows/web-e2e.yml): commit gate and the web browser tests in CI.
- [`scripts/setup-wsl.sh`](../../scripts/setup-wsl.sh), [`scripts/localnet-rehearse-settle.sh`](../../scripts/localnet-rehearse-settle.sh): toolchain setup and the localnet settlement rehearsal ([settlement-tools.md](settlement-tools.md)).

## Inputs and outputs

- **Reads:** `.env` (RPC URL), `config/devnet.json` (public addresses), the operator's `keys/` folder (only the
  key-handling scripts), and the built repo.
- **Writes:** releases under `/opt/pow-markets`, `/opt/pow-web`, `/opt/pow-inbox`, `/opt/pow-display`;
  `/etc/pow-markets/*.env`; `/etc/credstore` entries (service keys, relay key, inbox secrets); units;
  `/etc/caddy/Caddyfile`.
- **Sends:** devnet transactions only from `devnet-create-mint.sh`, `devnet-deploy.sh`,
  `devnet-init-config.sh` and `devnet-services.sh fund`, besides the admin-tool wrappers ([admin-clis.md](admin-clis.md)).

Talks to: [keeper.md](keeper.md), [faucet.md](faucet.md), [fee-relay.md](fee-relay.md), [pow-web.md](pow-web.md),
[web-app.md](web-app.md), [powscout-inbox.md](powscout-inbox.md), [display-recorder.md](display-recorder.md),
[checkers-and-key-holders.md](checkers-and-key-holders.md), [admin-clis.md](admin-clis.md) (the `devnet-*` admin wrappers),
[anchor-program.md](anchor-program.md) (deploy and config).

## Run and test

Local checks (no keys, no devnet):

```bash
git config core.hooksPath .githooks        # once: enable the commit gate
cd services && npm test                    # includes the unit and installer-script tests
cd oracle && node --test --test-reporter=spec "test/unit/install/**/*.test.ts" "test/unit/admin/wrappers*.test.ts"
```

Server installs (operator only, after the project lead's approval; they use sudo and take no prompt, so run
`check` first). They change the server, not the chain:

```bash
scripts/devnet-services-system.sh check      # then: install | status | stop   (keeper and faucet)
scripts/devnet-web-system.sh check           # then: install-caddy | build | install | verify | status | stop
```

The inbox and display installers are on [powscout-inbox.md](powscout-inbox.md) and
[display-recorder.md](display-recorder.md).

These **target devnet and need the operator's keys and the project lead's approval**:

```bash
scripts/devnet-services.sh check            # read-only: key files, public keys, balances, guard
scripts/devnet-services.sh fund             # typed yes; SOL top-ups from the deployer wallet
scripts/devnet-deploy.sh                    # deploy or upgrade the program (no prompt)
```

`devnet-create-mint.sh` and `devnet-init-config.sh` are one-time and already done for the beta.

## Security boundaries

- **Cluster guard:** `lib.sh` refuses unless `RPC_URL` is a devnet URL and the cluster's genesis hash is
  devnet's. The services refuse anything but devnet or localnet at start ([`lib.sh`](../../scripts/devnet/lib.sh)).
- **Keys:** come only from the untracked `keys/` folder, `.env` and the build's program keypair. Installers copy
  service keys into `/etc/credstore` (root, 0600), handed to units only by `LoadCredential`; root never opens a
  path under `keys/` in the inbox and display installers ([scripts/README.md](../../scripts/README.md), [oracle.md §14.7](../oracle.md)).
- **Units:** each service runs as its own `DynamicUser` or static system user with `ProtectSystem=strict`,
  `ProtectHome`, no capabilities, a system-call filter, a read-only `/opt` (the inbox, display recorder, checker and key
  holder units see an empty `/opt` except their own release), and address limits (the inbox gets loopback only; the key holders get no network) ([`services/systemd/system/`](../../services/systemd/system)).
- **Releases:** installers stage an allowlisted release as the user, scan it, copy it root-owned, probe the
  sandbox, then swap, health-check and roll back on failure.
- **Caddy:** admin API on a unix socket; `/in/*` URIs rewritten to `/in/[redacted]` in every logger; only listed
  API routes are public ([`Caddyfile`](../../services/caddy/Caddyfile), [oracle.md §14.5](../oracle.md)).
- **Commit gate:** `pre-commit` refuses `keys/`, keypair files and `.env`, then runs Rust fmt, clippy and tests
  and the services and oracle format, lint, typecheck and unit tests.
- **CI:** `web-e2e.yml` has read-only permissions, pinned actions, no secrets or keys, and a local test chain only.

## Spec and tests

- [scripts/README.md](../../scripts/README.md); [docs/services.md](../services.md) §5 (service installs);
  [docs/webapp.md](../webapp.md) §1, §7, §13 and [docs/web-install.md](../web-install.md); [docs/relay.md](../relay.md) §7;
  [docs/oracle.md](../oracle.md) §14.5–§14.7 and §19.5 (planned checker installer).
- Tests: oracle installer tests `oracle/test/unit/install/` (about 255) and wrapper tests (about 25);
  `services/common/test/unit/review3-scripts.test.ts`, `review3-units.test.ts`, `cluster.test.ts`,
  `services/web/test/unit/install-*.test.ts` and `app/test/unit/ci-workflow.test.ts` (about 190 together).
