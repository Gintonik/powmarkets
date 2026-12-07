# Settlement computation

**Status:** live. The checkers (`settle.ts` on their pins) and the hand fallback (`settle-manual`) use the same
rules.

## In plain words

This is the arithmetic that turns daily snow numbers into a market result. It adds up the days of the window in
order: as soon as the total reaches the line the result is YES; if every day is in and the total is still below,
it is NO; if a day is still missing 72 hours after the window, the market resolves 50/50: each YES and NO share
pays 50¢. The same inputs always give the same result, byte for byte. Forecasts and scouting reports are never
an input.

## Where it lives

Folder: [`oracle/src/`](../../oracle/src); rehearsal in [`scripts/`](../../scripts) and [`oracle/test/rehearsal/`](../../oracle/test/rehearsal).

- [`oracle/src/settle.ts`](../../oracle/src/settle.ts): the observation of a market from pins: YES at the earliest day end that reaches the line, NO when all days are pinned, otherwise nothing yet; the named backup rule (D22).
- [`oracle/src/depth.ts`](../../oracle/src/depth.ts): depth-gain arithmetic: anchor value (lower median within ±120 min), daily rise with the 20 mm floor, over 1000 mm treated as broken.
- [`oracle/src/days.ts`](../../oracle/src/days.ts): measuring days and how a market window maps onto them.
- [`oracle/src/rules.ts`](../../oracle/src/rules.ts): the canonical rules text (v2, v3, v4) and its SHA-256, the on-chain `rules_hash`.
- [`oracle/src/series.ts`](../../oracle/src/series.ts): the observation series `POWOBS/1`, `/2`, `/3` behind `raw_data_hash`.
- [`oracle/src/admin/settle-manual.ts`](../../oracle/src/admin/settle-manual.ts): the hand path; builds the same report from typed values ([operator steps on admin-clis.md](admin-clis.md#settle-manual)).
- [`oracle/src/depth-snapshots.ts`](../../oracle/src/depth-snapshots.ts): "first snapshot that qualifies" rule for depth anchors, shared by `depth-anchors` and the display recorder.
- [`scripts/localnet-rehearse-settle.sh`](../../scripts/localnet-rehearse-settle.sh): end-to-end rehearsal on a fresh local validator.

## Inputs and outputs

- **Inputs:** pins (automatic path) or typed day values and depth anchors (`settle-manual`); the market's window,
  line and `source_id` from the chain; the source entry from `sources.yaml`.
- **Outputs:** outcome (YES or NO), `value_mm`, `observed_until`, the series text and `raw_data_hash`, and the
  rules text whose hash must equal the market's `rules_hash`. All pure functions: no clock, files or network.

How `settle-manual` computes (new snow, [oracle.md §18.5](../oracle.md)): it rebuilds the rules text and requires
exactly one candidate to match `Market.rules_hash`; converts each `--day` value to whole millimetres (rounded down
once); sorts by date; YES needs exactly the days up to the first one where the running sum reaches the line, NO
needs every day of the window. For a depth-gain (v4) market it takes `--anchor` values instead, and each day's
value is the rise between two consecutive anchors (under 20 mm counts as 0) ([oracle.md §20.3, §20.10](../oracle.md)).

Talks to:
- [oracle-readers.md](oracle-readers.md): pins are the automatic path's only input.
- [checkers-and-key-holders.md](checkers-and-key-holders.md): each checker runs `settle.ts`; the key holder re-checks the series.
- [admin-clis.md](admin-clis.md): `create-market` builds the rules text; `settle-manual` and `depth-anchors` use this computation.
- [keeper.md](keeper.md), [anchor-program.md](anchor-program.md): the report built from the result is proposed, finalized and redeemed on chain.
- [web-app.md](web-app.md): rebuilds the same rules text to show "Locked on Solana".

## Run and test

Prerequisites: Node.js 24, `cd oracle && npm ci`. Unit tests need no keys and no network.

```bash
cd oracle && node --test --test-reporter=spec test/unit/days.test.ts test/unit/depth.test.ts \
  test/unit/rules.test.ts test/unit/rules-v4.test.ts test/unit/checker/settle.test.ts "test/unit/admin/settle-manual*.test.ts"
```

The localnet rehearsal drives the real admin tools against a fresh local validator it starts itself. It needs
the installed packages of `services/` and `oracle/`, `target/deploy/pow_markets.so`,
`target/idl/pow_markets.json` and `solana-test-validator`. It takes no arguments, refuses `--yes` and any RPC
setting, uses throwaway keys, and sends nothing to devnet. About 6 minutes; prints a PASS/FAIL table.

```bash
scripts/localnet-rehearse-settle.sh        # same as: cd oracle && npm run rehearse:settle
```

## Security boundaries

- **Pure and integer-only:** no clock, environment, files or network; values are whole millimetres in integer
  or bigint arithmetic; `rules.ts` imports only `node:crypto` ([`rules.ts`](../../oracle/src/rules.ts) header, D33).
- **Missing is never zero (O3):** a day without a value blocks NO; it never counts as 0.
- **First value counts (O2):** results come only from pins, which never change once set ([oracle.md §4.1](../oracle.md)).
- **Rules must match:** a result is built only for a market whose on-chain `rules_hash` equals a rebuilt rules
  text, so the computation cannot settle a market under different terms ([oracle.md §4.6](../oracle.md)).
- **Rehearsal is local only:** the wrapper refuses any argument and any RPC variable, and touches no
  `keys/`, `.env` or devnet config ([`localnet-rehearse-settle.sh`](../../scripts/localnet-rehearse-settle.sh)).
- This code holds no key and sends nothing; signing and sending belong to `settle-manual` and the key holders.

## Spec and tests

- [docs/oracle.md](../oracle.md) §4 (settlement computation), §5 (72 h VOID), §18.5 and §18.10 (hand settlement
  and rehearsal), §20 (depth gain).
- [SPEC.md](../../SPEC.md) §5 (resolution, VOID), §6.1–§6.3 (report, rules text, `raw_data_hash`).
- [docs/oracle-decisions.md](../oracle-decisions.md): D22 (backup), D33 (`rules.ts`), D38, D46–D52 (depth gain).
- Tests: `days`, `depth`, `rules`, `rules-v4` and `checker/settle` (about 200); `admin/settle-manual*` and
  `admin/depth-*` (about 135); golden rules texts in [`oracle/test/golden/`](../../oracle/test/golden); the
  rehearsal [`oracle/test/rehearsal/settle.test.ts`](../../oracle/test/rehearsal/settle.test.ts) (14 steps).
