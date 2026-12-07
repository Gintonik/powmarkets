# Resort-page fixtures (`json-path@1`, `html-fields@1`, `text-regex@1`)

Real resort reports, recorded once for milestone R2b (TEST-CONTRACT.md "Milestone R2b"; docs/oracle.md §3.3, §3.4,
§11.1, §12). Used by `test/unit/readers/resort-snapshots.test.ts` (exact values and stamps) and by the drift tests
in `json-path.test.ts`, `html-fields.test.ts` and `text-regex.test.ts`, which edit these bytes in memory.

- **Recorded:** 2026-11-30, 23:23:05–23:24:13 UTC, one GET per page, about 5 s apart, with `curl` and the
  oracle's user agent `PowMarketsOracle/1.0 (+https://pow.markets)`. No cookies were sent or kept, nothing was
  retried. `curl --compressed` was used, so each body is the decoded (identity) body; `content-length` is
  therefore not kept in the `.headers.json` files.
- **robots.txt**, read just before with the same UA (no `Crawl-delay` on any of these hosts): `www.alta.com`
  disallows only `/api/`, `/sumo/`, `/banzai/` (`/weather` allowed); `jacksonhole-prod.zaneray.com` lists only
  site paths (no `/api`); `api.snowbird.com`, `api.mtbachelor.com`, `api.coppercolorado.com` redirect robots.txt
  to their `www` home page (no rules), and the `www` hosts allow everything; `www.whistlerblackcomb.com` and
  `www.stevenspass.com` `Allow: /` with a few utility disallows; `www.grand-hirafu.jp` and `sapporo-teine.com`
  answer 404 (no rules); `www.snowtomamu.jp` disallows only `/wp-admin/`; `www.snowbasin.com` and
  `www.sunvalley.com` only `/cmsctx/`, `/Settings/`, `/?URL=*`; `wolfcreekski.com` and `www.skilouise.com` allow
  everything. No bot wall: every page answered 200 with its data. Telluride was not fetched.
- **Files:** `<key>/<UTC time>-<sha256 first 8>.<ext>` plus `.headers.json` (`url`, `final_url`, `status`,
  `headers` = the kept subset `content-type`, `date`, `last-modified`, `etag`, and `fetched_at_ms` = our clock
  just before the request). The entries that read them are in `sources.r2b.yaml`: **test-only** automatic copies
  of the manual entries of `oracle/sources.yaml` (same ids and keys, `status: recording`, full `parser` blocks,
  `report.field: value`, `report.stamp: stamp`). The live `oracle/sources.yaml` stays manual.

| Key (id)                 | File                             |  Bytes | sha256                                                             | Value as the page shows it                                                                                                                                          | Stamp as printed                                            | Result                                                              |
| ------------------------ | -------------------------------- | -----: | ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- | ------------------------------------------------------------------- |
| alta-report (100)        | `20261130T232305Z-21105a90.html` | 182857 | `21105a90d9421262bec0f9b15b3c41e51a44ee78ed525e91b6cd5d6dfe162377` | `window.Alta` `weather.snowfall.history[]`: 50 rows 2026-10-11 … 2026-11-29, e.g. 22 Oct 1.5, 1 Nov 13.5, 17 Nov 19, 19 Nov 9.5, 20 Nov 11, 28 Nov 4, 29 Nov 0 (in) | rows carry `reported_at`                                    | series, 50 days, 1898 mm in total (75.0 in = the page's `ytd_snow`) |
| snowbird-report (101)    | `20261130T232314Z-dd31e563.txt`  |   1761 | `dd31e56381ec47f91926ac19014df64d298b53a20431e403bd02c139666ed43c` | `24 Hour Total: 0 inches`                                                                                                                                           | `Published Date: 2026-11-30 05:30:00`                       | 2026-11-30, 0 mm                                                    |
| snowbasin-report (104)   | `20261130T232357Z-237b9737.html` | 691130 | `237b9737c9f8bdf4cf60eccc7638cba06ccb493492778e353ff33c724e441aa8` | header widget `1”` before `24 hours`                                                                                                                                | `Last Updated: Nov 30 6:32 AM MT` (no year)                 | 2026-11-30, 25 mm                                                   |
| copper-report (110)      | `20261130T232324Z-5523bf67.txt`  |   1092 | `5523bf6788a44a219b0719717c393af0a574dc3e8173c7de33d0c7710b6860f8` | `24 Hour Total: 0 inches`                                                                                                                                           | `Published Date: 2026-11-30 05:00:38`                       | 2026-11-30, 0 mm                                                    |
| wolfcreek-report (112)   | `20261130T232403Z-6b2ec879.html` | 134393 | `6b2ec87936d6e14ef70f3540749db064c96b4947b4a11003787017928a022e01` | `24 hours` `0"`                                                                                                                                                     | `Updated: Nov 30, 2026 - 06:11`                             | 2026-11-30, 0 mm                                                    |
| jacksonhole-report (113) | `20261130T232310Z-f9e97717.json` |   2952 | `f9e97717da289b3e505d2984e059341b5206bddefffd298e516690017e36e1cd` | `snow.tramSummit.newSnowLast24H` `"1"` `INCH`                                                                                                                       | `lastModified` `2026-11-30T06:15:00.000-07:00`              | 2026-11-30, 25 mm                                                   |
| sunvalley-report (114)   | `20261130T232408Z-786ad167.html` | 617760 | `786ad16790b682b969c79f597d320a2529692341729811bd6e5c0caa9ba20485` | Bald Mountain `3”` (Dollar Mountain `2”`)                                                                                                                           | `Last Updated: Nov 30, 12:47 PM MT`                         | intraday (afternoon)                                                |
| stevens-report (115)     | `20261130T232334Z-dc7c8a99.html` | 407111 | `dc7c8a999d7f807d1b79c159b7fb4e62195093d991d3bcab9b97ec5d9f847608` | `FR.snowReportData` `TwentyFourHourSnowfall.Inches` `"0"`                                                                                                           | `Updated November 29, 2026 at 8:13 AM PST` (31 h old)       | 2026-11-29, 0 mm                                                    |
| whistler-report (117)    | `20261130T232328Z-40a19a72.html` | 498041 | `40a19a72924e1dd39437e2b9ecda5eee74c100aa3cb3f7de47e60f56ab3470c0` | `TwentyFourHourSnowfall.Inches` `"1"`                                                                                                                               | `Updated November 30, 2026 at 2:01 PM PST`                  | intraday (afternoon rewrite)                                        |
| lakelouise-report (120)  | `20261130T232413Z-fea46cac.html` | 286689 | `fea46cacd6e158facb893a8223d72ff3e8c9e67d832d2bf96c9cb2b4797179bc` | Upper Mountain Snowfall, Last 24 Hours `0cm`                                                                                                                        | `Updated:` `Monday, November 30, 2026 at 5:05 AM`           | 2026-11-30, 0 mm                                                    |
| bachelor-report (121)    | `20261130T232319Z-166c3d74.txt`  |   1793 | `166c3d74357d1b19077a3985ad8d3c6c49dfdf072563a5924baa6f2e449d3ec8` | `24 Hour Total: 0 inches`                                                                                                                                           | `Published Date: 2026-11-30 07:00:00`                       | 2026-11-30, 0 mm                                                    |
| hirafu-report (300)      | `20261130T232340Z-6436abc1.html` | 304576 | `6436abc1be76dcfd8a2b473821a3a307c7d7f77d0ad094fe7e59f8786371b87f` | `24時間降雪` `data-snow-cm="1"` (`1cm`)                                                                                                                             | `<time datetime="2026-12-01T07:10">2026.12.1 7:10AM</time>` | 2026-12-01, 10 mm                                                   |
| tomamu-report (302)      | `20261130T232347Z-5f70d427.html` |  69334 | `5f70d4272b79ba739f0d6c8f6361ae384a7aefbcd29fe647fe0071984dbf1db3` | `24時間降雪` `10 cm`                                                                                                                                                | `2026.11.30 17:07 更新` (first `condition-update`)          | refused (R2b review 1), see below; the page shows 10 cm            |
| teine-report (303)       | `20261130T232352Z-cd41799a.html` | 154466 | `cd41799a822a5b88c3817ef4413bc64630d1658de3ff2495d77337f84afe0428` | `0cm` before `24時間降雪量`                                                                                                                                         | `UPDATED<br>2026.12.01 7:56`                                | 2026-12-01, 0 mm                                                    |

Each value and stamp in this table was read by eye from the recorded bytes (the lines quoted above), not from a
parser's output. Inches convert by §3.7 (1 in → 25 mm, 9.5 in → 241 mm, rounded down once).

**Backtest: snapshot-based.** Resort pages have no multi-season history (Alta's page holds the current season
only), so there is no seasons backtest for these sources; the tests replay our own recorded snapshots, as §12.1
says for resort reports, and every resort still needs the §3.8 "record before listing" recording (3 days, at
least 3 dated morning reports, committed as fixtures with hand-checked values) by the released parser before it
can be enabled. These single snapshots only pin the parsers and their drift behaviour.

**What the recordings showed (differs from the catalog notes of 2026-11-30):**

- Alta: the catalog said no history rows exist for 5–12 Nov; this page has a row for every day from 11 Oct to
  29 Nov (5–12 Nov all 0, created at 00:10 the next day), so the recorded series has no gap.
- Whistler: at 23:23 UTC the stamp had been rewritten to `2:01 PM PST` with the same 24 h value, so the
  snapshot is intraday (the morning report is gone from the page by the afternoon).
- Snowbasin: two widgets print the weather stamp, `Nov 30 6:32 AM MT` (header dropdown, used) and
  `Nov 30, 6:32 AM MT` (page body, with a comma), plus the lifts stamp `Nov 30, 7:42 AM MT`.
- Sun Valley: the stamp is `Last Updated: Nov 30, 12:47 PM MT` (catalog: `5:10 AM` / `10:15 AM`), so this
  snapshot is intraday.
- Lake Louise: the stamp next to "Updated:" reads `Monday, November 30, 2026 at 5:05 AM`; the snowfall table
  header prints `November 30, 2026 | 5:05 am` (the sources.yaml note quotes the second form).
- Grand Hirafu: the visible stamp has no leading zeros (`2026.12.1 7:10AM`), so a text format needs `M`/`D`.
- Mt. Bachelor posted a 30 Nov 07:00 report (the catalog expected none before opening on 4 Dec); its opening
  is now postponed.
- Tomamu: the page is byte-identical to the listing snapshot (sha256 `5f70d427…`): not updated since 30 Nov
  17:07 JST, although it said it opens on 1 Dec.

Do not edit these files. A new recording is a new file with its own row in this README.

Note (2026-12-01): `jacksonhole-report/20261130T232310Z-f9e97717.json.headers.json` was accidentally overwritten
during review and rebuilt by hand from the known recording facts (url, status 200, fetch time; `date` derived from
`fetched_at_ms`). The original `etag` header is lost and is omitted; `content-type` is the feed's JSON type. The
response body file itself (sha256 f9e97717…) is untouched.

**R2b review 1 (2026-12-01): fixture entry changes.** `sources.r2b.yaml` was edited (the recordings were not):
- Stamp windows now satisfy the loader rule `from ≥ ends_at − 60 min`, `to ≤ ends_at + 8 h`: Snowbasin 05:30,
  Wolf Creek 05:00, Sun Valley 04:00, Stevens 07:00, Whistler 03:00, Lake Louise 04:00, Mt. Bachelor 06:00,
  Grand Hirafu 06:30 (window starts; ends unchanged). Every recorded morning stamp is still inside its window.
- Sapporo Teine: the recorded stamp `UPDATED 2026.12.01 7:56` is the morning report, so the day now ends at 08:00
  (`ends_at: "08:00"`, window 07:00–11:00) instead of the first guess 15:00 / 05:00–20:00 (refused by the rule).
- Tomamu moved to `sources.refused.yaml` (kept as first drafted): its window 05:00–20:00 around `ends_at` 17:00 is
  refused, its only recorded stamp is an afternoon one (17:07), and its value element holds the unit as a child
  element (`10 <div class="condition-item-unit">cm</div>`), which `html-fields@1` now refuses. A new entry needs a
  morning recording and a value element that holds the number alone.
- A value element must hold one text node, so four extracts now select the element holding the number: Snowbasin and
  Sun Valley read `p.mc__num` inside the `24 hours` cell (`has`); Wolf Creek reads the `span.ct-span` inside the
  `24 hours` row, so its inch mark `"` (outside the span) is no longer checked; Lake Louise reads the `strong` of
  the Upper `Last 24 Hours` metric cell and anchors its `small` unit `cm`. Values and stamps are unchanged.
