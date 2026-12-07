# Pricing: opening odds and the calibration study

**Status:** live as an operator tool. The opening-odds tool is run by hand before a market opens; it is not a
service, and the research study is offline only.

## In plain words

Before a market opens, someone has to choose the line (for example 40 cm) and the opening price. A study of
423 past storms compared what weather models promised with what stations actually measured, and found a
"reality factor" per region and temperature. The opening-odds tool uses that factor and the models' ensembles to
suggest a line near 50%, prints OPEN or DO NOT OPEN with the reason, and saves everything it used. Forecasts only
set the starting price; they never settle a market.

## Where it lives

Folders: [`oracle/tools/opening-odds/`](../../oracle/tools/opening-odds) (tool) and [`research/pricing/`](../../research/pricing) (study).

- [`cli.ts`](../../oracle/tools/opening-odds/cli.ts): entry point with four commands: `price`, `attach`, `learn`, `fit`.
- [`price.ts`](../../oracle/tools/opening-odds/price.ts): fetches the four models and their ensembles from Open-Meteo, checks the station's recent readings, decides, writes one pricing file.
- [`factor.ts`](../../oracle/tools/opening-odds/factor.ts), [`maths.ts`](../../oracle/tools/opening-odds/maths.ts), [`fit.ts`](../../oracle/tools/opening-odds/fit.ts): factor choice, probability at a line and line search (clamped to 30–70%), and the table fit.
- [`attach.ts`](../../oracle/tools/opening-odds/attach.ts), [`learn.ts`](../../oracle/tools/opening-odds/learn.ts): copy a pricing into a market record; add settled results to the history and refit.
- [`station.ts`](../../oracle/tools/opening-odds/station.ts), [`openmeteo.ts`](../../oracle/tools/opening-odds/openmeteo.ts), [`schema.ts`](../../oracle/tools/opening-odds/schema.ts): station gap check (uses `oracle/src/depth.ts`), URL builders and response checks, strict file validators.
- [`data/factors.json`](../../oracle/tools/opening-odds/data/factors.json), [`data/history.json`](../../oracle/tools/opening-odds/data/history.json): the fitted table (never edited by hand) and the storms it is fitted from.
- [`research/pricing/`](../../research/pricing): Python study (`fetch*.py`, `build.py`, `analyze*.py`), `dataset.csv`, and written results in `results.md` and `results-pricing-test.md`.

## Inputs and outputs

- **Reads:** a depth-gain station source from `sources.yaml`; Open-Meteo (`api.open-meteo.com`,
  `ensemble-api.open-meteo.com`); the station's recent data (NRCS SNOTEL or JMA, host checked against the
  source's `allowed_hosts`); `factors.json`, `history.json`; admin records.
- **Writes:** `<records>/pricing/<name>.json` (`price`), a `pricing` block in `<records>/markets/<id>.json`
  (`attach`), and new history and table files in an output folder (`learn`, `fit`). `--dry-run` writes nothing.
- **Exit codes:** 0 done (or OPEN), 3 priced but DO NOT OPEN, 1 network or file error, 2 refused.

Talks to:
- [admin-clis.md](admin-clis.md): the operator passes the chosen line and opening price to `create-market`, and uses `set-opening-price` only for an approved price outside 30–70%.
- [settlement-tools.md](settlement-tools.md): the gap check reuses the depth anchor rule; `learn` reads settled values from settlement records.
- [powscout-inbox.md](powscout-inbox.md): PowScout's forecast numbers are hints; this tool computes the line and price.

## Run and test

Prerequisites: Node.js 24, `cd oracle && npm ci`. No keys and no chain. `price` needs internet access to
Open-Meteo and the station's host; `attach`, `learn` and `fit` are offline.

```bash
cd oracle && node --test --test-reporter=spec "test/unit/pricing/**/*.test.ts"
node oracle/tools/opening-odds/cli.ts price --source <id> --window-start "YYYY-MM-DD HH:MM" \
  --window-end "YYYY-MM-DD HH:MM" --records admin-records/devnet [--line-cm 40] --dry-run
node oracle/tools/opening-odds/cli.ts attach --market <id> --pricing admin-records/devnet/pricing/<name>.json --records admin-records/devnet
node oracle/tools/opening-odds/cli.ts learn --records admin-records/devnet --history oracle/tools/opening-odds/data/history.json \
  --table oracle/tools/opening-odds/data/factors.json --out-dir <new folder>
node oracle/tools/opening-odds/cli.ts fit --history oracle/tools/opening-odds/data/history.json --out <new file>
```

Research scripts take their input and output paths as arguments, for example:

```bash
python3 research/pricing/fetch.py /tmp/pow-research
python3 research/pricing/build.py /tmp/pow-research research/pricing/dataset.csv
python3 research/pricing/analyze2.py research/pricing/dataset.csv
```

## Security boundaries

- **No keys, no chain, no settlement input:** a static test limits the tool's imports to `node:crypto`,
  `node:fs`, `node:path` and a fixed list of oracle helpers; no `keys.ts`, `cluster.ts`, `config.ts`, `@solana/*`
  or `services/**` ([pricing.md §11.1](../pricing.md), PO1).
- **Network:** GET only to the Open-Meteo hosts and the station host in the source's `allowed_hosts`; no
  redirects, 30 s timeout, 8 MiB cap, the user agent `pow-markets-opening-odds/1 (non-commercial)`
  ([`price.ts`](../../oracle/tools/opening-odds/price.ts)).
- **Bounded output:** opening prices are clamped to 30–70%, the program's own range. A warm storm, a forecast mean
  under 10 cm or a station with gaps gives DO NOT OPEN ([pricing.md §7, §11.4](../pricing.md)).
- **Honest records:** files are written atomically; `attach` refuses a pricing file outside
  `<records>/pricing/` or a symlink; there is no clock flag, so a pricing file cannot be back-dated ([pricing.md §11.2](../pricing.md)).
- **Approval:** the tool only suggests. The project lead approves the resort, window, line and opening price
  before `create-market` runs ([oracle.md §18.8](../oracle.md)).

## Spec and tests

- [docs/pricing.md](../pricing.md) §0–§10 (study and approved rule P1–P8), §11 (tool spec), §12 (SNOTEL time
  zone erratum); [research/README.md](../../research/README.md).
- [docs/oracle-decisions.md](../oracle-decisions.md): D53 (setting the line).
- Tests: [`oracle/test/unit/pricing/`](../../oracle/test/unit/pricing) (about 275), with recorded Open-Meteo,
  SNOTEL and JMA bodies in [`oracle/test/fixtures/pricing/`](../../oracle/test/fixtures/pricing). The research
  scripts have no automated tests.
