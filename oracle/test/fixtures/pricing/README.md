# Opening-odds test fixtures (docs/pricing.md §11.10)

Used by `oracle/test/unit/pricing/*.test.ts`. Everything is offline: the tests inject `io.fetch` and
`io.wallNowMs`. Most bodies are **synthetic**, built at run time by `oracle/test/helpers/pricing.ts`
in the same shapes as the real responses below (`detBody`, `ensBody`, `snotelCsv`, `jmaBlock`), so
every number can be checked by hand.

## Files

| File                            | What                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sources.yaml`                  | Sources for the tests: 410 and 411 are verbatim copies of `oracle/sources.yaml` (Alyeska SNOTEL 1103, Sounkyo AMeDAS 12471); 413 a SNOTEL station in no factor table; 420 retired; 421 an HN_SUM entry (copy of 100); 422 a JMA entry on Asia/Kolkata (UTC+05:30); 423 a JMA entry with units `in`; 430 a Utah-like SNOTEL entry (`data_tz` Etc/GMT+8, day.tz America/Denver). The lock file is written next to a temp copy by the helper (`writeSources`). |
| `sources-badhost.yaml`          | Source 410 with `allowed_hosts` lacking `wcc.sc.egov.usda.gov` (test 13). The sources loader itself refuses it (the network is pinned to that host).                                                                                                                                                                                                                                                                                                        |
| `snotel-766-utah-synthetic.csv` | The real 1103 CSV (`real/snotel-1103-hourly.csv`) with its site lines changed to `SNOTEL 766: Snowbird, UT`: a Utah-like body for the A14 reader parity (read with `Etc/GMT+8`). Rows and values are the Alaska ones; only the station label differs.                                                                                                                                                                                                       |
| `anchor-vectors.json`           | Hand-computed vectors of the anchor rule (§11.4.7 = oracle.md §20.3 items 1–2), shared by test 14b with the future `oracle/src/depth.ts`. Each vector has a `note` with the working.                                                                                                                                                                                                                                                                        |
| `real/`                         | Recorded real responses (see below). `.body` suffix so prettier leaves the bytes alone.                                                                                                                                                                                                                                                                                                                                                                     |

## Recorded real responses (`real/`)

Fetched once on 2026-12-01 between 18:03:26Z and 18:04:05Z (`real/fetched_at.txt`) from the dev
server with the honest User-Agent `pow-markets-research/0.1 (non-commercial)`, requests ≥ 1 s apart.
Bodies are byte-exact.

| File                                                                 | URL                                                                                                                                                                                                                                                                                  |
| -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `om-deterministic.json.body`                                         | `https://api.open-meteo.com/v1/forecast?latitude=60.95842&longitude=-149.08858&elevation=457&hourly=snowfall,precipitation,temperature_2m&models=ecmwf_ifs025,gfs_seamless,icon_seamless,gem_seamless&timezone=GMT&start_date=2026-12-02&end_date=2026-12-05`                        |
| `om-ensemble-<model>.json.body`                                      | `https://ensemble-api.open-meteo.com/v1/ensemble?latitude=60.95842&longitude=-149.08858&elevation=457&hourly=snowfall&models=<model>&timezone=GMT&start_date=2026-12-02&end_date=2026-12-05` for `ecmwf_ifs025` (51 members), `gfs025` (31), `icon_seamless` (40), `gem_global` (21) |
| `snotel-1103-hourly.csv`                                             | `https://wcc.sc.egov.usda.gov/reportGenerator/view_csv/customSingleStationReport/hourly/start_of_period/1103:AK:SNTL%7Cid=%22%22%7Cname/-340,0/SNWD::value` (header line `Date,Snow Depth (in)`, 345 rows, AKST)                                                                     |
| `jma-12471-20261201_06.json.body`, `jma-12471-20261201_09.json.body` | `https://www.jma.go.jp/bosai/amedas/data/point/12471/20261201_06.json` and `…_09.json`                                                                                                                                                                                               |
| `jma-404.html.body`                                                  | the HTML body JMA returned with status 404 for a block not yet published (`…/12471/20261202_09.json`)                                                                                                                                                                                |

Shapes worth knowing:

- Open-Meteo deterministic keys are suffixed by model (`snowfall_ecmwf_ifs025`, …); ensemble keys are
  `snowfall` (control) and `snowfall_member01`…; `hourly_units` gives `cm`, `mm`, `°C`;
  `utc_offset_seconds` 0; `elevation` 457.0; `hourly.time` `YYYY-MM-DDTHH:MM`, 96 hours.
- The real SNOTEL header is `Date,Snow Depth (in)` (no `SNWD`), preceded by `#` comment lines.
- JMA blocks hold 18 keys every 10 minutes; only the `HH0000` keys carry `snow: [cm, flag]`.
