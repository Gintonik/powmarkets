# tests

Reserved for Anchor TypeScript tests (`anchor test` runs `tests/**/*.ts`).

The program's tests live next to it: unit and property tests in
[`programs/pow_markets/src`](../programs/pow_markets/src) and LiteSVM integration tests in
[`programs/pow_markets/tests/integration`](../programs/pow_markets/tests/integration). Off-chain tests are in
`services/*/test`, `oracle/test` and `app/test`; the end-to-end settlement rehearsal is
[`scripts/localnet-rehearse-settle.sh`](../scripts/localnet-rehearse-settle.sh).
