# JMA etrn daily-page fixtures (`jma-etrn@1`)

Real pages of the Japan Meteorological Agency's past-weather database (過去の気象データ検索, 日ごとの値),
used by `test/unit/readers/jma-backtest.test.ts` and as templates for the synthetic pages of
`jma-etrn.test.ts` (docs/oracle.md §11.2, §12).

- **Source:** 気象庁 Japan Meteorological Agency, `https://www.data.jma.go.jp/stats/etrn/view/`
- **Terms:** JMA website terms of use (政府標準利用規約 compatible, attribution required). Attribution:
  "出典：気象庁ホームページ" / "Source: Japan Meteorological Agency".
- **Fetched:** 2026-11-30, 21:54:53–21:57:55 UTC (Dec 1, 06:54–06:57 JST), with `curl` and the oracle's
  user agent `PowMarketsOracle/1.0 (+https://pow.markets)`, 3 s apart.
  `https://www.data.jma.go.jp/robots.txt` answered 404 (no restrictions). 31 requests in total: robots.txt,
  28 daily pages, the legend page and the sampling notes page (not committed).

**Pages.** URL pattern
`https://www.data.jma.go.jp/stats/etrn/view/daily_a1.php?prec_no=<p>&block_no=<b>&year=<Y>&month=<M>&day=&view=`
(`M` without a leading zero in our requests; JMA's own links use `01`), all served `200` as
`content-type: text/html; charset=UTF-8`, UTF-8, LF line ends.

| Files                                     | Station                                            | Months                                                    |
| ----------------------------------------- | -------------------------------------------------- | --------------------------------------------------------- |
| `daily_a1_48_0393_<YYYY>_<MM>.html` (14)  | 野沢温泉 Nozawa Onsen, 長野県 (prec 48, block 0393) | Dec–Mar of 2023/24, 2024/25, 2025/26; Nov 2026; Dec 2026 |
| `daily_a1_54_0544_<YYYY>_<MM>.html` (13)  | 湯沢 Yuzawa, 新潟県 (prec 54, block 0544)           | Dec–Mar of 2023/24, 2024/25, 2025/26; Dec 2026           |
| `daily_s1_48_47610_2026_01.html` (1)      | 長野 Nagano observatory (prec 48, block 47610)     | Jan 2026 (the s1 layout, 21 columns)                      |
| `remark.html`                             | the legend 値欄の記号の説明 (`/stats/data/mdrr/man/remark.html`) | —                                         |

The sha256 of every page is pinned in `jma-backtest.test.ts`. The a1 table head is byte-identical in all
27 a1 pages; the snowfall total `降雪の深さの<br>合計(cm)` is `<td>` index 16 of 18 (a1) and `降雪 合計`
index 17 of 21 (s1).

**Markers, as documented in `remark.html` and seen in the pages:**
- `--`: 該当現象…がない (no snowfall) → 0. Seen in the s1 page.
- `0`: an amount below 1 cm → 0.
- `<n> )` (with one space): 準正常値, up to 20% of the source data missing → not final, never pins (R2a
  review; 96 cells, mostly Yuzawa).
- `<n> ]`: 資料不足値, too much data missing; "the value itself cannot be trusted" → not final, never pins
  (41 cells, e.g. Yuzawa 2025-12-27 `8 ]`, Nozawa 2025-12-27/28 `0 ]`).
- `///`: 欠測 or not observed → missing. The live December 2026 pages show `///` for all 31 days (day 1 in
  progress) with plain day numbers instead of links.
- `×` (欠測), blank (観測を行っていない / 通信障害) and `#` (value withheld) are documented but do not occur
  in these pages; they are covered by synthetic tests.

**Day boundary:** the sampling notes (`/stats/data/mdrr/man/sampling.html`) give 日界 24時 for 降雪の深さ
日合計 (the sum of 24 hourly depth increments since automatic observation), i.e. the JST calendar day:
`day: { tz: Asia/Tokyo, ends_at: "00:00", label: start }`.

Do not edit these files. A new recording is a new file with its own row in this README.
