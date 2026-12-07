# NOAA ACIS StnData fixtures (`acis-stndata@1`)

Real replies of the Applied Climate Information System web services (NOAA Regional Climate Centers), used
by `test/unit/readers/acis-backtest.test.ts` (docs/oracle.md §11.2, §12).

- **Source:** RCC-ACIS, `https://data.rcc-acis.org/StnData` (NOAA NWS Cooperative Observer Program data).
- **Terms:** US government data, public domain; credit "NOAA Regional Climate Centers (RCC-ACIS)".
- **Fetched:** 2026-11-30, 21:59 UTC, with `curl` (GET, `params=` URL-encoded JSON) and the oracle's user
  agent `PowMarketsOracle/1.0 (+https://pow.markets)`. `https://data.rcc-acis.org/robots.txt` answered 404
  and `https://www.rcc-acis.org/robots.txt` allows everything. Six requests in total: the two robots.txt,
  the documentation page (`https://www.rcc-acis.org/ACISWSdoc.html`), the two files below and one probe of
  Brighton 2026-10-25..2026-11-30 with `add: "f,t,n,s"` (not committed; it showed network 17 = GHCN-D with
  obs hour 0 up to 2026-10-31 and network 4 = SHEF with obs hour 10 from 2026-11-01, and trace flags `T`).

| File                                        | `params` (JSON, sent URL-encoded)                                                                                                        | Server `Date`                 | Size, sha256                                                               |
| ------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------- | -------------------------------------------------------------------------- |
| `StnData_427846_2022-10-01_2026-11-30.json` | `{"sid":"427846","sdate":"2022-10-01","edate":"2026-11-30","elems":[{"name":"snow","add":"t"}],"meta":["name","sids"]}` | Mon, 30 Nov 2026 21:59:10 GMT | 39598 B, `ed6913332f180ff698da2dd3644099bfad601ec08df9eabbf5d3ac7d761f6219` |
| `StnData_500243_2022-10-01_2026-11-30.json` | the same with `"sid":"500243"`                                                                                                           | Mon, 30 Nov 2026 21:59:14 GMT | 39682 B, `aaec97c7adefb11ba59fda45e763b4eb2b08129be6d10529b92f69fcd7b8793f` |

Both are served as `content-type: application/json`, one `[date, [value, obs]]` item per line:
`{"meta":{"sids": [...], "name": "..."},\n"data":[["2022-10-01",["0.0",0]],\n…]}` + LF.
427846 = SILVER LAKE BRIGHTON (sids `427846 2`, `USC00427846 6`, `PKCU1 7`); 500243 = ALYESKA (sids
`500243 2`, `USC00500243 6`, `AYBA2 7`, `ACRA2 7`). 1522 days each, 2022-10-01 to 2026-11-30.

**Semantics (ACIS Web Services documentation, "Results"):** "missing data values are returned as "M" and
trace values of precipitation, snowfall or snow depth are returned as "T". Accumulated values will have an
"A" appended to the value"; add code `t` = "Time of observation (in Local Standard Time)". `S` marks a day
whose amount is included in a later accumulated value (none in these files; synthetic tests cover `S` and
`A`). Values are inches with one decimal.

**Observation hour (important):** the recorded `obs` is 0 for all history (GHCN-D, hour not recorded) and
10 (Brighton) / 6 (Alyeska) for November 2026 (realtime SHEF reports). sources.yaml's manual entries assume
08:00 for both; the test entries use the recorded hours in local standard time as fixed-offset zones
(R2a review): Brighton `{ tz: "Etc/GMT+7", ends_at: "10:00" }`, Alyeska `{ tz: "Etc/GMT+9", ends_at: "06:00" }`.
The live parser treats obs 0 as missing (`flagged`), so on these files it yields values only for November
2026; the history is backtested with the backtest-only parser version `parseBacktest` (§12.1), which accepts
obs 0 and is never registered or used by signers.

Golden winter totals (Python at recording time, `floor(tenths · 254 / 100)` per day): Brighton 2022/23
11180 mm, 2023/24 7387, 2024/25 5934, 2025/26 3941; Alyeska 3784, 4810, 1801, 2174.

Do not edit these files. A new recording is a new file with its own row in this README.
