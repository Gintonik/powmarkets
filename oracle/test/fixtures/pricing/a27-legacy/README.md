# Pre-A27 pricing files (docs/pricing.md §11.14 A27 item 1)

Three pricing files written by the opening-odds tool as it was before A27 (main `698e572`, A25), used by
`oracle/test/unit/pricing/a27.test.ts` to check that SNOTEL, JMA and NWAC files re-derive exactly as before. The
`.body` suffix keeps prettier away from the bytes (the test compares them byte for byte).

| File                                                           | Scenario (test/helpers/pricing.ts)                                                                                      |
| -------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `410-20261202T1700Z-20261205T1700Z-20261201T144507Z.json.body` | `alyeska()`, sources.yaml, no `--region`                                                                                |
| `411-20261202T2300Z-20261204T2300Z-20261201T144507Z.json.body` | `sounkyo()`, sources.yaml, no `--region`                                                                                |
| `412-20261206T1600Z-20261208T1600Z-20261204T223000Z.json.body` | Baker (`NWAC_SRC[412]`), 2026-12-06 08:00 to 2026-12-08 08:00, run 2026-12-04T22:30Z, `--region PNW`, sources-nwac.yaml |

Each file was made in a fresh `makeEnv(legacyHistory(), <sources file>)` (the history is defined in a27.test.ts)
with the fake network of the test helpers. The bodies are synthetic and deterministic; the test rebuilds every raw
body from the scenario and checks its sha256 against the file. All three are OPEN. Regenerate only when the pricing
file format changes on purpose, with the tool of the commit before that change.
