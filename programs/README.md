# programs

The on-chain program `pow_markets` (Rust, Anchor 1.1.2). One program holds every market: complete sets,
the fixed-product AMM with its fee split, optimistic oracle resolution with disputes, VOID and the treasury.
Its behaviour is defined in [`SPEC.md`](../SPEC.md); this code implements it section by section.

## Where to start

| File | What it is |
|---|---|
| [`pow_markets/src/lib.rs`](pow_markets/src/lib.rs) | Entry point: the list of instructions. |
| [`pow_markets/src/state.rs`](pow_markets/src/state.rs) | `Config` and `Market` accounts (SPEC §7). |
| [`pow_markets/src/math.rs`](pow_markets/src/math.rs) | Pure integer AMM math: `quote_buy`, `quote_sell`, the fee split, liquidity. No Anchor types, so it is unit- and property-tested directly and ported to TypeScript for the app and relay (SPEC §3.0). |
| [`pow_markets/src/instructions/`](pow_markets/src/instructions) | One file per instruction, each with its checks in the order SPEC §7 lists them. `propose_resolution.rs` holds the ed25519 report verification (SPEC §5.1). |
| [`pow_markets/src/constants.rs`](pow_markets/src/constants.rs), [`errors.rs`](pow_markets/src/errors.rs) | Bounds (fees, timeouts, opening price range) and error codes. |

## Tests

```bash
anchor build     # integration tests load target/deploy/pow_markets.so and refuse a stale build
cargo test       # unit, property (proptest) and LiteSVM integration tests
```

- [`pow_markets/tests/integration/`](pow_markets/tests/integration): in-process SVM tests per instruction, plus
  `amm_attacks.rs`, `amm_sequences.rs`, `resolution_sequences.rs` and `sequences.rs`, which run long random
  sequences and check the SPEC §8 invariants after every step.
- `pow_markets/proptest-regressions/`: seeds of past property-test failures, replayed on every run.
