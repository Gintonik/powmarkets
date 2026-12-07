# GeoSphere Austria klima-v2-1d fixtures (`geosphere-klima@1`)

Real replies of the GeoSphere Data Hub station API (daily climate data, v2), used by
`test/unit/readers/geosphere-backtest.test.ts` (docs/oracle.md §11.2, §12).

- **Source:** GeoSphere Austria, `https://dataset.api.hub.geosphere.at/v1/station/historical/klima-v2-1d`
- **Licence:** Creative Commons Attribution 4.0 (CC BY 4.0). Attribution: "Datenquelle: GeoSphere Austria".
- **Fetched:** 2026-11-30, 21:52–21:53 UTC, with `curl` and the oracle's user agent
  `PowMarketsOracle/1.0 (+https://pow.markets)`. `https://dataset.api.hub.geosphere.at/robots.txt`
  answered 404 (no restrictions). Four requests in total: robots.txt, the dataset metadata
  (`…/klima-v2-1d/metadata`, not committed) and the two files below. The API allows 5 requests per second
  and 240 per hour (`x-ratelimit-*` headers).

| File                                              | URL                                                                                                                                                                             | Server `Date`                 | Size, sha256 (= the committed file, not trimmed)                            |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------- | --------------------------------------------------------------------------- |
| `klima-v2-1d_66_2022-10-01_2026-11-30.csv`        | `https://dataset.api.hub.geosphere.at/v1/station/historical/klima-v2-1d?parameters=shneu_manu,shneu_manu_flag&station_ids=66&start=2022-10-01&end=2026-11-30&output_format=csv` | Mon, 30 Nov 2026 21:52:42 GMT | 60635 B, `78d5d788f45eb36432390e830e653e4afd689fcbe23cde341f946e7bcb4ea667` |
| `klima-v2-1d_66_noflag_2026-11-20_2026-11-30.csv` | `https://dataset.api.hub.geosphere.at/v1/station/historical/klima-v2-1d?parameters=shneu_manu&station_ids=66&start=2026-11-20&end=2026-11-30&output_format=csv`                 | Mon, 30 Nov 2026 21:53:07 GMT | 436 B, `69252fbebe43b279c16bc24ac71435cd83058703c0b2339380cf2ba1733fea63`   |

Both are served as `content-type: text/csv; charset=utf-8`, ASCII, LF line ends with a final LF. Headers:
`time,station,shneu_manu,shneu_manu_flag,substation` (with the flag) and `time,station,shneu_manu,substation`
(parameter `shneu_manu` alone). Times are `YYYY-MM-DDT00:00+00:00`; station 66 = Obergurgl (1941 m,
46.86694 N 11.02444 E); `substation` is 17301 throughout.

**Field semantics (from the dataset metadata, recorded with the files):** `shneu_manu` = "Neuschneehöhe,
24-Stundensumme, Handmessung zum Beobachtungstermin I (06 UTC), -1=kein Schnee", unit cm. So the row dated
D is the manual 24 h sum read at 06 UTC on D (the day **ends** at 06 UTC D: `label: end`), `-1`/`-1.0`
means no new snow (0), and a blank cell is missing. `shneu_manu_flag` uses code list q21: 0 unchecked, 10/11/12
automatically checked, 20/21/22 manually checked (null = undefined). In the recording: 1203 `-1.0`,
one `0.0` (2022-11-20), 11 blanks (Sep–Nov 2026, and 2026-11-30, not yet reported at 21:52 UTC), flags 20
(history) and 10 / 0 (recent).

The main file covers the full winters 2022/23, 2023/24, 2024/25 and 2025/26 (Dec–Apr, 151/152 days each)
plus October–November 2026. Golden winter totals (Python, at recording time; see the backtest):
2022/23 2790 mm, 2023/24 5430 mm (max 830 on 2024-03-06), 2024/25 2110 mm, 2025/26 2480 mm.

Do not edit these files. A new recording is a new file with its own row in this README.
