# Fee relay (pow-relay)

**Status:** live (fee relay for players). `pow-relay` runs on the server and pays network fees and token-account rent for allowed player transactions.

## In plain words

Every Solana transaction needs a tiny fee in SOL, and a first bet in a market needs a small token account. The
relay is a helper with its own wallet that pays both, so people never need SOL to bet, sell or cash in. The
person's own wallet still signs every bet. The relay only adds its "I pay the fee" signature, and only after
checking that the transaction is one of our normal betting actions for that same person.

## Where it lives

Folder: [`services/relay`](../../services/relay) (TypeScript, Node 24). Shared code: [`services/common`](../../services/common).

- [`src/main.ts`](../../services/relay/src/main.ts): process entry; RPC URL redaction in crash lines.
- [`src/server.ts`](../../services/relay/src/server.ts): HTTP API, the ordered checks for `POST /submit`, limits, simulation, sending, 30 s sweeper.
- [`src/check.ts`](../../services/relay/src/check.ts): pure transaction checks (signers, program and instruction allow-lists, account equality, Lighthouse rules).
- [`src/amm.ts`](../../services/relay/src/amm.ts): port of the program's math, used to check price-protection guards.
- [`src/sign.ts`](../../services/relay/src/sign.ts): the only module that touches the relay key (`signAsFeePayer`).
- [`src/settings.ts`](../../services/relay/src/settings.ts): env parsing and limit defaults.

## Inputs and outputs

- **Receives:** `POST /submit` with a user-signed transaction (body ≤ 4 KB) and `GET /info`, public as
  `/api/relay/submit` and `/api/relay/info`; `GET /health` stays on loopback.
- **Reads:** `Config` and the named `Market` accounts, ATA existence, blockhash validity, its own SOL balance, and
  the Lighthouse program's deploy slot when a wallet added Lighthouse asserts. RPC is public devnet
  (`RELAY_RPC_URL`), never the paid key.
- **Sends:** the transaction, after simulation, signed as fee payer at index 0.
- **Writes:** the `txs` table in `RELAY_DB` (`/var/lib/pow-relay/relay.sqlite`); JSON logs to journald.
- **Limits (defaults, env-adjustable):** per wallet 300 tx and 10 new token accounts a day; per IP 1,000 tx and 30
  token accounts; global spend cap 2 SOL a day; per-IP 30 requests a minute
  ([relay.md §3, §7](../relay.md#3-order-of-checks-for-post-submit-first-failure-answers-nothing-is-signed-before-step-11)).

Talks to:

- [web-app.md](web-app.md): sends user-signed transactions; falls back to user-paid fees on refusal.
- [anchor-program.md](anchor-program.md): the only program whose instructions it co-signs.
- [pow-web.md](pow-web.md): probes `GET /info` to set `relay.enabled` in `/api/config`.
- [ops-scripts.md](ops-scripts.md): `devnet-web-system.sh` installs it (the relay key is created and funded outside that script).

## Run and test

```bash
cd services
npm ci
npm test -w relay                  # relay unit tests (no validator needed)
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

- **Key:** only `relay-key`, as a systemd credential. It must differ from every other role key in config, and
  match `config.relay` when that is set (relay.md §1, invariant R6).
- **Signs only** through `signAsFeePayer`, at index 0, after every check and a successful simulation (relay.md §5, R1).
- **Allowed programs:** pow_markets user instructions (`mint_set`, `merge_set`, `buy`, `sell`, `add_liquidity`,
  `remove_liquidity`, `redeem`, `dispute`), ATA `CreateIdempotent`, Compute Budget, and read-only Lighthouse
  asserts from wallets. No System program, no top-level SPL Token instruction, no admin or keeper instruction
  (relay.md §4, §13.3, R3).
- **Own SOL:** the relay key may appear only as fee payer and ATA rent payer; simulation must show it loses at most
  the fee plus that rent (relay.md §3 steps 7 and 11, R2).
- **Price protection:** trade guards must be no looser than a fresh quote plus 5% (`RELAY_MAX_SLIPPAGE_BPS`, R4).
- **Lighthouse pin:** transactions with Lighthouse asserts are accepted only while that program's deploy slot equals
  the reviewed one (relay.md §13.3 ruling 34).
- **Cluster guard:** devnet or localnet only (services.md §1.1).
- **Sandbox** ([`pow-relay.service`](../../services/systemd/system/pow-relay.service)): `DynamicUser`, read-only
  code in `/opt/pow-web`, `ProtectHome=yes`, `ProtectSystem=strict`, empty capability set, system-call filter,
  `MemoryMax=192M`. Binds `127.0.0.1:8790` only; Caddy exposes just `/api/relay/submit` and `/api/relay/info`.
- **Stolen key:** can spend only the relay's own SOL; it has no authority over any market, user or treasury (relay.md §8).

## Spec and tests

- Spec: [docs/relay.md](../relay.md) (§3 checks, §4 allow-lists, §8 threat model, §9 invariants R1–R6, §13 rulings);
  docs/webapp.md §6; SPEC §6.8.
- Tests: [`services/relay/test/unit`](../../services/relay/test/unit) (about 348 tests, including wallet-modified
  transaction fixtures and source scans of the signing path).
