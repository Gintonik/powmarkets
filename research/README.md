# research

Offline studies behind product rules. Nothing here runs in production or touches a key or the chain.

## `pricing/`: forecast calibration study

How much snow do the weather models promise, and how much does a station actually measure? The study builds
a dataset of past storms per station (observed new snow by the depth-gain rule of
[docs/oracle.md §20](../docs/oracle.md), against lead-consistent Open-Meteo forecasts), then tests pricing methods
out of sample. Results and the approved rule: [docs/pricing.md](../docs/pricing.md) and [`pricing/results.md`](pricing/results.md).
The rule is implemented by [`oracle/tools/opening-odds`](../oracle/tools/opening-odds).

| File | Step |
|---|---|
| `stations.py` | The study's stations (network, id, region, coordinates, elevation). |
| `fetch.py`, `fetch_wteq.py`, `fetch_jma.py` | Download station histories (SNOTEL depth and snow water, JMA) and archived forecasts. |
| `build.py` | Builds `dataset.csv`: one row per (station, storm window), observed versus forecast. |
| `analyze.py` | Factor by region, temperature band and lead time; outliers. |
| `analyze2.py` | Out-of-sample comparison of pricing methods (leave one station out). |
| `analyze3.py` | Per-model correction versus one factor on the model mean. |
| `analyze4.py` | Station's own history versus region (leave one season out). |
| `price_now.py`, `price_now2.py` | Priced the first two depth-gain markets with the rule (the second run with per-station overrides); kept as provenance for those markets' records. |
| `export_history.py` | One-off: converts the dataset into the opening-odds tool's `history.json`. |
| `results.md`, `results-pricing-test.md` | Written results. |

The scripts take their input and output paths as arguments, for example:

```bash
python3 research/pricing/fetch.py /tmp/pow-research          # station and forecast archives
python3 research/pricing/build.py /tmp/pow-research research/pricing/dataset.csv
python3 research/pricing/analyze2.py research/pricing/dataset.csv
```

The fetchers send a descriptive user agent and make one request at a time.
