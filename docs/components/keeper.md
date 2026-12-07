# Keeper (pow-keeper)

**Status:** live. `pow-keeper` is active on the server and moves markets along; it also submits automatic result proposals from the checkers (the `signers` source).

## In plain words

The keeper is a small robot that looks at every market every 2 minutes. When the rules allow it, it pushes a
market to its next step: it confirms a result nobody challenged, calls off (VOID) a market that got no data within
72 hours, or calls off (VOID) a disputed market the admin did not rule on within 7 days, in which case the
challenger gets the bond back. A VOID market resolves 50/50: each YES and NO share pays 50¢. It also writes a warning for every
challenge. It also collects two matching signed results from the
oracle checkers and submits them.

## Where it lives

Folder: [`services/keeper`](../../services/keeper) (TypeScript, Node 24). Shared code: [`services/common`](../../services/common).

- [`src/main.ts`](../../services/keeper/src/main.ts): process entry; exit codes and shutdown.
- [`src/keeper.ts`](../../services/keeper/src/keeper.ts): start checks and the cycle (read Clock, Config, markets; act).
- [`src/decide.ts`](../../services/keeper/src/decide.ts): pure decision rules (`decide`, `proposalFor`, `alertsDue`).
- [`src/tx.ts`](../../services/keeper/src/tx.ts): the allow-listed transaction builder.
- [`src/classify.ts`](../../services/keeper/src/classify.ts): benign, transient and error failure classes.
- [`src/alerts.ts`](../../services/keeper/src/alerts.ts): the SQLite alert outbox (at least once, survives restarts).
- [`src/quorum.ts`](../../services/keeper/src/quorum.ts), [`src/remote-signer.ts`](../../services/keeper/src/remote-signer.ts): the `signers` source (2-of-3 agreement, signature collection over unix sockets).
- [`src/settings.ts`](../../services/keeper/src/settings.ts): env parsing; invalid values refuse start.

## Inputs and outputs

- **Reads:** the Clock sysvar (chain time, never the server clock, for chain decisions), the `Config` account and
  every `Market` account, over `KEEPER_RPC_URL` (or `RPC_URL`).
- **Sends:** at most one transaction per market per cycle: `finalize`, `void_market`, `void_stale_dispute`
  (with an ATA `CreateIdempotent` for the disputer's bond refund), or `[ed25519] [propose_resolution]`.
- **Writes:** the alert outbox `KEEPER_DB` (`/var/lib/pow-keeper/keeper.sqlite`) and JSON log lines to journald.
  Alerts (`dispute_new`, `dispute_day5`, `low_sol`, `keeper_error`, signer alerts) go to the log only for now.

Talks to:

- [anchor-program.md](anchor-program.md): the only program it calls.
- [checkers-and-key-holders.md](checkers-and-key-holders.md): asks the three checkers for observations and signatures (`signers` source only).
- [ops-scripts.md](ops-scripts.md): installed, funded and checked by the devnet scripts.

## Run and test

```bash
cd services
npm ci
npm test -w keeper                 # keeper unit tests
npm test                           # unit tests of all five service packages
npm run test:integration           # keeper, faucet and common against a local solana-test-validator (~5 min)
npm run typecheck && npm run lint && npm run fmt:check
npm run build                      # compiles dist/ for the install script
```

Integration tests need `scripts/build-program.sh` first (repo root) and the Solana CLI installed: the tests start `solana-test-validator` from `~/.local/share/solana/install/active_release/bin`. They never touch devnet.

Install or update on the server (operator only, after the project lead approves):

```bash
scripts/devnet-services.sh check            # keys present, balances, guard (read-only)
scripts/devnet-services-system.sh check     # sandbox probe
scripts/devnet-services-system.sh install   # keeper and faucet as hardened system units
scripts/devnet-services-system.sh status
```

## Security boundaries

- **Key:** only its own fee-payer key (`keeper-key` credential). It must differ from the admin, the mint authority,
  every oracle signer and the faucet wallet, or the keeper refuses to start
  ([services.md §1.2](../services.md#12-key-rules-both-services)).
- **Chain actions:** only `finalize`, `void_market`, `void_stale_dispute`, `propose_resolution` (plus ed25519,
  Compute Budget and ATA `CreateIdempotent`). Never `create_market`, `admin_resolve`, `set_paused`,
  `withdraw_treasury`, `dispute` or any trade. A unit test checks the allow-list (services.md §2.1, invariant S1).
- **Never proposes VOID:** the report encoder rejects outcome 2 (services.md §2.3, invariant S2).
- **Oracle keys:** in `signers` mode it loads none; signatures arrive from the key holders and each is verified
  locally before use. The `fixture` test source is refused on devnet (services.md §2.5, invariants S6, S12).
- **Cluster guard:** devnet or localnet only, checked by genesis hash before any key is read; mainnet is always refused
  ([services.md §1.1](../services.md#11-cluster-guard-assertallowedcluster-runs-before-anything-else-including-loading-keys)).
- **Sandbox** ([`pow-keeper.service`](../../services/systemd/system/pow-keeper.service)): `DynamicUser`, read-only
  code in `/opt/pow-markets`, `ProtectHome=yes` (no access to home folders or `keys/`), `ProtectSystem=strict`,
  empty capability set, system-call filter. Network: loopback, link-local and multicast are denied (except the DNS
  stub); it can reach other addresses, and the RPC is the only host it is configured to use.
- **Idempotent:** on-chain state is the truth; running it twice never causes a second transition (invariant S3).

## Spec and tests

- Spec: [docs/services.md §1–§2, §5–§7](../services.md#2-keeper-serviceskeeper); `signers` mode in docs/oracle.md §19.3; SPEC §6.6.
- Tests: [`services/keeper/test/unit`](../../services/keeper/test/unit) (about 223 tests) and
  [`services/keeper/test/integration`](../../services/keeper/test/integration) (about 68, local validator).
  Shared helpers and harness: [`services/common/test`](../../services/common/test) (about 254).
