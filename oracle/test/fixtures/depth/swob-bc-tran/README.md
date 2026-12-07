# SWOB partner bc-tran samples (docs/oracle.md §20.27)

Data: Environment and Climate Change Canada / BC Ministry of Transportation (BC-TRAN). Real SWOB-ML files of the MSC
Datamart, saved 2026-12-04 with the oracle UA (dd.weather.gc.ca has no robots.txt: 404). No test makes a network request.

- Southridge 31321 (Whitewater): UTC hours 14..18 of 2026-12-03 (from the 30-day archive path
  `https://dd.weather.gc.ca/20261203/WXO-DD/observations/swob-ml/partners/bc-tran/20261203/31321/`) and of 2026-12-04
  (from `.../today/observations/swob-ml/partners/bc-tran/20261204/31321/`): snw_dpth 72, 71, 71, 71, 70 cm each day.
  UTC hour 13 of both days (saved 2026-12-06 from the same 30-day archive path; needed because from 2026 British
  Columbia keeps UTC-7 all year, so 08:00 local is 15:00Z and the anchor window 06:00-10:00 is 13Z..17Z): snw_dpth 71 cm
  on 2026-12-03 and 72 cm on 2026-12-04, qa_summary 100. Readings 13Z..17Z: 12-03 71, 72, 71, 71, 71 and 12-04 72, 72, 71,
  71, 71 (lower median 71 cm, 710 mm, both days).
- Shames 52401 (Shames Mountain, source 482): UTC hours 14..18 of 2026-12-05 from the 30-day archive path
  `https://dd.weather.gc.ca/20261205/WXO-DD/observations/swob-ml/partners/bc-tran/20261205/52401/` (saved 2026-12-06):
  snw_dpth 21, 21, 22, 21, 21 cm, qa_summary 100 on the snw_dpth element (the first qa_summary of the file belongs to
  another element and is -1). UTC hour 13 of 2026-12-05 (saved 2026-12-06 from the same path): snw_dpth 21 cm,
  qa_summary 100.
- 2026-12-04 18:00Z: Little Dragon Snow 37223 (29 cm), Strawberry Pass 32221 (33 cm), Panorama 37291 (MSNG, sensor off).

Only the current season exists on the Datamart (the archive keeps about 30 days), so there are no files of earlier seasons.
