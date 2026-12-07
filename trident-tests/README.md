# trident-tests

Reserved for [Trident](https://github.com/Ackee-Blockchain/trident) fuzzing of the SPEC §8 invariants. A 24-hour
fuzzing run with every invariant passing is a mainnet gate item ([SPEC §10](../SPEC.md#10-mainnet-gate-not-before-all-of-these)).

Until then, the invariants are exercised by property tests on the AMM math and by the random-sequence suites in
[`programs/pow_markets/tests/integration`](../programs/pow_markets/tests/integration) (`sequences.rs`,
`amm_sequences.rs`, `resolution_sequences.rs`, `amm_attacks.rs`).
