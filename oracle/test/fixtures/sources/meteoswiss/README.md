# MeteoSwiss ogd-nime fixtures (`meteoswiss-nime@1`)

Real files from MeteoSwiss Open Government Data (manual precipitation and snow stations, daily
values), used by `test/unit/readers/meteoswiss-backtest.test.ts` (docs/oracle.md §11.2, §12).

- **Source:** MeteoSwiss, `https://data.geo.admin.ch/ch.meteoschweiz.ogd-nime/`
- **Licence:** Creative Commons Attribution (CC BY 4.0). Attribution: "Source: MeteoSwiss".
- **Fetched:** 2026-11-30, 20:19 UTC, once, with `curl` and the oracle's user agent
  `PowMarketsOracle/1.0 (+https://pow.markets)`. `https://data.geo.admin.ch/robots.txt` answered 404
  (no restrictions). Four requests in total (robots.txt and the three files below).

| File                            | URL                                                                                    | Server `Date`                 | Original size, sha256 (= `x-amz-meta-sha256`)                                 |
| ------------------------------- | -------------------------------------------------------------------------------------- | ----------------------------- | ----------------------------------------------------------------------------- |
| `ogd-nime_zer_d_historical.csv` | `https://data.geo.admin.ch/ch.meteoschweiz.ogd-nime/zer/ogd-nime_zer_d_historical.csv` | Mon, 30 Nov 2026 20:19:20 GMT | 1351515 B, `1168aa93faa62a72c28a011e1c8d17f65f3e1f439419764c24e9b4dd8a247d22` |
| `ogd-nime_dav_d_historical.csv` | `https://data.geo.admin.ch/ch.meteoschweiz.ogd-nime/dav/ogd-nime_dav_d_historical.csv` | Mon, 30 Nov 2026 20:19:22 GMT | 1627103 B, `f03814de7591a9f4cc79605aa069577683c855c3a9b08f178be7dc3935cd19d5` |
| `ogd-nime_zer_d_recent.csv`     | `https://data.geo.admin.ch/ch.meteoschweiz.ogd-nime/zer/ogd-nime_zer_d_recent.csv`     | Mon, 30 Nov 2026 20:19:25 GMT | 9695 B, `10092683a66f0811b54d4ac32cf991237f3c49ed93ade64bd2b5dcdf42e1995e`    |

All three are served as `content-type: text/csv`: `;`-separated, ASCII in these rows, CRLF line ends
(kept; see `.gitattributes`), header `station_abbr;reference_timestamp;rre150d0;hns000d0;hto000d0`,
timestamps `DD.MM.YYYY 00:00`. `hns000d0` is the daily fresh snow in cm; a blank cell is missing.

**Trimming (to keep the repository small).** The historical files keep the header line plus every
row from a start date to the end of the file, bytes unchanged (a `head -1` + `tail -n +N` cut):

| File                            | Rows kept                            | Rows | Blank `hns000d0` | sha256 of the committed file                                       |
| ------------------------------- | ------------------------------------ | ---- | ---------------- | ------------------------------------------------------------------ |
| `ogd-nime_zer_d_historical.csv` | 01.05.2014 – 31.12.2025              | 4263 | 122 (summers)    | `82c9838093bc8481d646c0daf713fd15185e51d2d81eeb7dc1246f1e37aac1f3` |
| `ogd-nime_dav_d_historical.csv` | 01.10.2022 – 31.12.2025              | 1188 | 0                | `449006ca7e46d1bfc9e2fced352bc18338cef8c05ab7f0c38e550ffb640e2d0b` |
| `ogd-nime_zer_d_recent.csv`     | 01.01.2026 – 29.11.2026 (whole file) | 333  | 0                | `10092683a66f0811b54d4ac32cf991237f3c49ed93ade64bd2b5dcdf42e1995e` |

ZER starts in May 2014 so that the fixture contains real blank cells (the station does not measure
in summer; the last blanks in the file are in September 2014). Both historical files contain the
winters 2022/23, 2023/24 and 2024/25 in full (ZER from 2014/15). The historical files end on
31.12.2025; the recent file starts on 01.01.2026.

Do not edit these files. A new recording is a new file with its own row in this README.
