# pow_markets program (on-chain)

**Status:** live. Deployed on Solana devnet at `2uGhhkcaqa6wDZnk6TcQQzx396LJm9QoRVutte8TAjzb` (executable account checked on 2026-12-02).

## In plain words

This is the code that runs on the Solana test network and holds the funds. Each market asks one yes-or-no
question about snowfall. People turn 1 powUSD into one YES share and one NO share, trade shares with a built-in
pool that sets the price, and cash in after the result is final. A winning share pays $1. A market that is
called off (VOID) resolves 50/50: each YES and NO share pays 50¢.

## Where it lives

Folder: [`programs/pow_markets`](../../programs/pow_markets) (Rust, Anchor 1.1.2). Overview: [`programs/README.md`](../../programs/README.md).

- [`src/lib.rs`](../../programs/pow_markets/src/lib.rs): entry point; the list of instructions, each pointing at its SPEC section.
- [`src/state.rs`](../../programs/pow_markets/src/state.rs): the `Config` and `Market` accounts.
- [`src/math.rs`](../../programs/pow_markets/src/math.rs): pure integer AMM math (`quote_buy`, `quote_sell`, fee split, liquidity). Ported to TypeScript for the app and the relay.
- [`src/math/tests.rs`](../../programs/pow_markets/src/math/tests.rs): unit and property tests of the math.
- [`src/instructions/`](../../programs/pow_markets/src/instructions): one file per instruction, checks in SPEC §7 order.
- [`src/instructions/propose_resolution.rs`](../../programs/pow_markets/src/instructions/propose_resolution.rs): verifies the m-of-n ed25519 oracle report.
- [`src/constants.rs`](../../programs/pow_markets/src/constants.rs), [`src/errors.rs`](../../programs/pow_markets/src/errors.rs): bounds (fees, opening price 30–70%, timeouts), PDA seeds and error codes.
- [`tests/integration/`](../../programs/pow_markets/tests/integration): LiteSVM tests per instruction plus random-sequence suites.

## Inputs and outputs

- **Reads:** signed transactions from users, the keeper and the admin; the ed25519 precompile instruction in the
  same transaction (for reports); the Clock sysvar.
- **Writes:** `Config`, `Market`, the YES/NO/LP mints, the market vault, pool token accounts, the fee vault
  (treasury) and the dispute bond escrow, all PDAs owned by the program.
- **Instructions:** config (`init_config`, `set_paused`, `withdraw_treasury`); market creation (`create_market`,
  `seed_liquidity`); complete sets (`mint_set`, `merge_set`, `redeem`); AMM (`buy`, `sell`, `add_liquidity`,
  `remove_liquidity`); resolution (`propose_resolution`, `dispute`, `finalize`, `admin_resolve`, `void_market`,
  `void_stale_dispute`).

Talks to:

- [keeper.md](keeper.md): calls `finalize`, `void_market`, `void_stale_dispute`, and `propose_resolution` with the checkers' signed results (`settle-manual` remains a devnet fallback).
- [fee-relay.md](fee-relay.md): co-signs users' own instructions as fee payer.
- [web-app.md](web-app.md): builds user transactions (trade, liquidity, redeem, dispute).
- [pow-web.md](pow-web.md): reads accounts and indexes transactions; never writes.
- [admin-clis.md](admin-clis.md), [settlement-tools.md](settlement-tools.md): admin instructions and hand settlement.
- [checkers-and-key-holders.md](checkers-and-key-holders.md): produce the signed reports the program verifies.
- [ops-scripts.md](ops-scripts.md): deploy and setup scripts.

## Run and test

```bash
scripts/build-program.sh   # anchor build (IDL, types), then the SBPFv3 binary target/deploy/pow_markets.so
cargo test                 # unit, property (proptest) and LiteSVM integration tests
```

Run `scripts/build-program.sh` first: the integration tests load `target/deploy/pow_markets.so` and refuse a
stale or non-v3 build.
Past property-test failures are replayed from `programs/pow_markets/proptest-regressions/`.

Deploy or upgrade (operator only, after the project lead approves):

```bash
scripts/devnet-deploy.sh
```

### Upgrade the program

Lessons from the v0.10 (token labels, 2026-12-02) and v0.12 (dispute window, 2026-12-03) upgrades:

1. Merge into main, build there with `scripts/build-program.sh` and note the sha256 of
   `target/deploy/pow_markets.so`. `scripts/devnet-deploy.sh` rebuilds before it deploys, so check that the
   rebuild prints the same hash.
2. `scripts/devnet-program-extend.sh` backs up the live binary to `backups/` and reports whether the new binary
   fits (sends nothing). If it does not, re-run it with an extra byte count of at least the larger of the
   number it prints and 10,240: the loader refuses an extend smaller than 10,240 bytes (SIMD-0431), which the
   script does not check. Room does not carry over: an upgrade trims ProgramData to the program's exact size and
   refunds the rest.
3. Devnet only accepts SBPFv3 deploys and upgrades (SIMD-0500). The default Solana CLI 3.1.10 cannot read a v3
   binary, so `scripts/devnet-deploy.sh` uses Agave CLI 4.4.2, installed once by `scripts/install-agave-cli.sh`
   (checksum-verified, own folder). The deploy script checks `declare_id` against the program keypair, so it never
   deploys a new program at a new address.
4. A failed deploy changes nothing (the CLI writes to a buffer first). Close a leftover buffer with
   `solana program close <buffer> --keypair keys/dev-wallet.json --url "$RPC_URL"` (the devnet RPC from `.env`;
   without `--url` the CLI uses its own default, localhost on the server). A buffer holding a v0 binary cannot be
   reused.
5. Rollback: the pre-v0.12 backups in `backups/` are SBPF v0 and can no longer be deployed. Roll back by building
   the previous program source with `scripts/build-program.sh` and upgrading again.
6. Rebuild the admin tools afterwards (`cd services && npm ci && cd ../oracle && npm ci && npm run build`); they
   read `target/idl/pow_markets.json` (the IDL is not stored on-chain). When the IDL changed, reinstall pow-web
   too (`scripts/devnet-web-system.sh` copies the IDL into its release).

## Security boundaries

- **Admin key:** signs `init_config` (as upgrade authority), `set_paused`, `create_market`, `seed_liquidity`,
  `admin_resolve` and `withdraw_treasury`, enforced by `has_one = admin` constraints. It is also the upgrade
  authority and the dispute arbiter during the beta; what a stolen admin key could do is listed in
  [SPEC §5.5](../../SPEC.md#55-trust-model-and-open-risks). Moving both roles to a multisig is a mainnet gate item (SPEC §10).
- **Cannot:** the admin cannot move vault or bond-escrow USDC directly, change a market's terms after
  `create_market`, or settle an undisputed market whose challenge window has passed (SPEC §5.5, §8 invariant 11).
- **Reports:** a result is accepted only with at least `Config.threshold` signatures from distinct configured
  oracle signers (at most 5 keys), checked through the ed25519 precompile; never through CPI (SPEC §5.1, §8 invariant 6).
- **Timeouts:** challenge window 2 h for new markets (set by `set_dispute_window`, v0.12; each market keeps the
  window it was created with, so earlier markets keep 12 h) and $50 bond (set by `set_dispute_bond`, v0.13;
  earlier markets keep $5); VOID after 72 h without data; if the admin has not ruled on a disputed market within
  7 days, anyone can finalize it with the proposed result and the bond goes to the treasury (SPEC §5.3, §5.4, §7.5).
- **Pause** blocks new funds only; exits (`merge_set`, `remove_liquidity`, `redeem`) stay open (SPEC §4).
- **Collateral:** `init_config` rejects a USDC mint with a freeze authority (SPEC §7.1 check 2).
- **Arithmetic:** all checked or u128; rounding always favours the pool or vault (SPEC §8 invariants 7, 8).

## Spec and tests

- Spec: [SPEC.md](../../SPEC.md) §1 market definition, §2 tokens, §3 AMM, §4 lifecycle, §5 resolution,
  [§7 accounts and instructions](../../SPEC.md#7-accounts-anchor), [§8 invariants](../../SPEC.md#8-invariants-property-tested-fuzzed), §10 mainnet gate.
- Tests: [`src/math/tests.rs`](../../programs/pow_markets/src/math/tests.rs) (about 107 `#[test]` in `src/`, plus two
  `proptest!` blocks) and [`tests/integration/`](../../programs/pow_markets/tests/integration) (about 432 `#[test]`),
  including `sequences.rs`, `amm_sequences.rs`, `resolution_sequences.rs` and `amm_attacks.rs`, which check the §8
  invariants after every random step.
- Trident fuzzing ([`trident-tests/`](../../trident-tests)) is reserved; a 24-hour clean run is a mainnet gate item.
