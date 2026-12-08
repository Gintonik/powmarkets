# scripts

Shell scripts for setting up, deploying and operating pow.markets. The `devnet-*` scripts that talk to the chain
source [`devnet/lib.sh`](devnet/lib.sh), which refuses any cluster other than devnet; keys come only from the
operator's untracked `keys/` folder, `.env` and the build's program keypair, never from the repository.
`devnet-services.sh`, the inbox and display installers and the five admin-tool wrappers ask for a typed `yes`;
the one-time deploy and config scripts and the services and web installers run without a prompt and are run
only after approval.

## Development

| Script | What it does |
|---|---|
| [`setup-wsl.sh`](setup-wsl.sh) | One-time toolchain install on Ubuntu/WSL2: build tools, Rust, Solana (Agave) CLI, Anchor via `avm`, Node.js. |
| [`build-program.sh`](build-program.sh) | Builds the program as SBPFv3 (devnet refuses v0/v1/v2 deploys since SIMD-0500): `anchor build` for the IDL, then `cargo build-sbf --tools-version v1.57 --arch v3`, and checks the ELF flags. The LiteSVM tests only run on this build. |
| [`fetch-metaplex-fixture.sh`](fetch-metaplex-fixture.sh) | Re-downloads the pinned Metaplex Token Metadata binary the LiteSVM tests load (read-only, checks its sha256, keeps the old file on mismatch). |
| [`localnet-rehearse-settle.sh`](localnet-rehearse-settle.sh) | End-to-end settlement rehearsal on a fresh local validator: real admin tools create, trade, settle, finalize and redeem; prints a PASS/FAIL table. Takes no arguments and refuses any RPC setting. |

## Devnet: program and config (one-time)

| Script | What it does |
|---|---|
| [`devnet-create-mint.sh`](devnet-create-mint.sh) | Creates the powUSD test mint (6 decimals, no freeze authority, separate mint authority). |
| [`devnet-deploy.sh`](devnet-deploy.sh) | Deploys or upgrades the program (builds it with `build-program.sh` first, deploys with the pinned Agave 4.4.2 CLI). |
| [`install-agave-cli.sh`](install-agave-cli.sh) | Installs the pinned Agave CLI 4.4.2 into its own folder (checksum-verified) for `devnet-deploy.sh`; the default CLI 3.1.10 cannot read SBPFv3 binaries. Leaves `active_release` alone. |
| [`prepare-upgrade.sh`](prepare-upgrade.sh) | `prepare-upgrade.sh <program.so> [program-id]`: writes the build into a buffer (the dev wallet pays its rent), hands the buffer to the program's upgrade authority, checks it on chain byte for byte, and prints the size, SHA-256 and the unlisted `/approve-update/` link where that authority's wallet approves the update. Upgrades nothing itself. |
| [`devnet-program-extend.sh`](devnet-program-extend.sh) | Before an upgrade: backs up the live program to `backups/`, reports its space and, given a byte count, extends it ([upgrade the program](../docs/components/anchor-program.md#upgrade-the-program)). |
| [`devnet-init-config.sh`](devnet-init-config.sh) | Runs `init_config`: 2% fee (25% to treasury), 2-of-3 oracle signers, 12 h challenge window, 5 powUSD bond. Uses [`devnet/init-config.mjs`](devnet/init-config.mjs). |

## Devnet: services

| Script | What it does |
|---|---|
| [`devnet-services.sh`](devnet-services.sh) | Service keys and balances: `check`, `keys`, `fund`. |
| [`devnet-services-system.sh`](devnet-services-system.sh) | Installs or updates the keeper and faucet as hardened system services. |
| [`devnet-web-system.sh`](devnet-web-system.sh) | Installs or updates Caddy, the static app, `pow-web` and `pow-relay`. |
| [`devnet-display-system.sh`](devnet-display-system.sh) | Installs the display recorder; `sync-records`, `sync-stations`. |
| [`devnet-inbox-system.sh`](devnet-inbox-system.sh) | Installs the PowScout inbox; creates, hands off and rotates its secret path and tokens. |

## Devnet: market operations (beta hand settlement, [docs/oracle.md §18](../docs/oracle.md))

| Script | Tool |
|---|---|
| [`devnet-create-market.sh`](devnet-create-market.sh) | `create-market`: checks, dry run, then creates and seeds a market and writes its record. |
| [`devnet-set-opening-price.sh`](devnet-set-opening-price.sh) | `set-opening-price`: one exact trade to move a new pool to an approved price outside 30–70%. |
| [`devnet-depth-anchors.sh`](devnet-depth-anchors.sh) | `depth-anchors`: prints each day's 08:00 anchor from saved station data (offline). |
| [`devnet-settle-manual.sh`](devnet-settle-manual.sh) | `settle-manual`: builds, signs (2 of 3) and proposes the result from saved evidence. |
| [`devnet-admin-resolve.sh`](devnet-admin-resolve.sh) | `admin-resolve`: the admin's ruling on a disputed market. |
| [`devnet-token-metadata.sh`](devnet-token-metadata.sh) | `token-labels`: wallet labels (name, symbol, picture) for a market's YES/NO/LP tokens (`market --id …`, also the backfill) or for powUSD (`powusd`); SPEC §7.6. |
| [`devnet-set-dispute-window.sh`](devnet-set-dispute-window.sh) | `set-dispute-window`: changes the challenge window that new markets copy (`--seconds N`, `--dry-run` first); shares a per-program lock with `create-market` and records `disputeWindow` in `config/devnet.json`; SPEC §7.7, docs/oracle.md §18.8c. |

The admin-tool wrappers never pass `--yes`: a person types `yes` at each prompt.
