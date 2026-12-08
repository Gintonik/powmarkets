# Station format fixtures (docs/oracle.md §21.1)

One folder per format in `oracle/station-formats/`: `bookmark.json` (a valid bookmark of the format),
`expected.json` (one body and the ParseResult the format's parser must return) and `seasons.json` (every recorded
body with its result; checked by `test/unit/stations/format-seasons.test.ts`).

- `snotel/`: NRCS Report Generator hourly CSV (element SNWD) of Snowbird 766:UT:SNTL for 9-10 February of 2023,
  2024 and 2025, fetched once on 2026-12-01 with the oracle's user agent (robots.txt answers 404). Public domain
  (US Government data).
- `jma-amedas/`: the recorded AMeDAS point files of Sounkyo 12471 (blocks 18 and 21 of 2026-12-01, copied from
  `test/fixtures/depth/jma-12471`). The site keeps only about 9 days, so no earlier season can be recorded; add one
  from the logger when a season has passed.
- `meteoswiss-nime/`: MeteoSwiss OGD daily files of Zermatt ZER (CC BY 4.0, "Source: MeteoSwiss"): the last 11 rows
  of the recent file and ten-day windows of the 2023, 2024 and 2025 winters of the historical file
  (`test/fixtures/sources/meteoswiss`).
- `eccc-swob/`: MSC SWOB-ML hourly files of CWIS "CHARLEVOIX (MRC)" (msc_id 7041312) for 2026-12-02 03:00, 05:00,
  08:00 and 10:00 UTC, fetched once on 2026-12-02 about 10:23Z from `https://dd.weather.gc.ca/today/observations/swob-ml/`
  with the oracle's user agent (robots.txt answers 404); copies of `test/fixtures/depth/swob-cwis`. The Datamart keeps
  about 30 days, so no earlier season can be recorded yet. `bookmark.json` data_url assumes a template; it must equal
  the shipped `station-formats/eccc-swob.yaml` data_url with `{id}` = CWIS.
- `nwac/`: NWAC graph-data bodies of Crystal - Green Valley (stid 27), derived from the real 2026-12-03 response
  (`test/fixtures/depth/nwac/`, see its README): the full 10-day body captured 2026-12-03 19:44Z and two 30 h windows
  (ending 2026-12-02 13:00Z and 2026-11-26 11:00Z) cut from the same real points in the shape a round asks for. Only
  one day could be recorded (no earlier season exists for this endpoint yet). The bookmark's position is the resort's,
  not the station's (the saved response carries none): fixture only, the data-verifier enters the real one.
- `slf-imis/`: SLF IMIS measurements of Weissfluhjoch (WFJ2), derived from the real 2026-12-04 response
  (`test/fixtures/depth/slf-imis/`, see its README; CC BY 4.0, "WSL Institute for Snow and Avalanche Research SLF"):
  the full 3-day body (144 rows, captured about 11:45Z) and two cuts of its first 96 and 48 rows (ending
  2026-12-03 11:30Z and 2026-12-02 11:30Z). The API keeps 7 days, so no earlier season exists yet. Expected values
  hand-computed from the raw tokens (mm = integer part x 10 + first decimal digit): 44.752 -> 447, 43.592 -> 435,
  48.312 -> 483. The bookmark's resort point is illustrative (fixture only).
- `suedtirol-meteo/`: South Tyrol timeseries (sensor HS) of Abtei Piz La Ila 61690SF (CC0, "Data: Provincia
  autonoma di Bolzano - Ufficio Idrografico"): the real body saved 2026-12-04 (`test/fixtures/depth/suedtirol-meteo/`,
  see its README; fetch time assumed 11:40Z) and two rounds (2026-12-03 09:07Z and 2026-12-04 09:07Z) cut from the
  same real rows in the window each round asks for. Each record carries its request `url` (the reader checks the
  station code and window start from it). Only these days exist in the saved sample; no earlier season. The
  expected results assume the station-depth convention of the other depth formats (newest valid reading, its
  Europe/Rome date, which equals the UTC date for these times).
- `geosphere-tawes/`: GeoSphere Austria dataset API TAWES 10-minute CSV (parameter SCHNEE, CC BY 4.0, "Datenquelle:
  GeoSphere Austria, data.hub.geosphere.at") of HAHNENKAMM/SONNENRAST (8989044), from the 2026-12-04 research run
  (`test/fixtures/depth/geosphere-tawes/`, see its README): the real body (2026-12-02T07:00..2026-12-04T11:00Z) and
  two round windows (ending 2026-12-04T09:00Z and 2026-12-03T09:00Z) cut from the same real rows. The 10-minute
  dataset keeps about 3 months, so earlier seasons can be added later. ASSUMED by the tests: the format data_url uses {id}, {tawes_from}
  and {tawes_to}, and its networks include "GeoSphere TAWES"; the bookmark resort point is illustrative (Kitzbuehel).
- `lwd-bayern/`: Lawinenwarndienst Bayern weatherWeb bodies of Osterfelder (station 2; consent-gated, "Data:
  Lawinenwarndienst Bayern (lawinenwarndienst.bayern.de)"): the real body saved 2026-12-04 19:29:14Z
  (`test/fixtures/depth/lwd-bayern/`, see its README) and two rounds (2026-12-02 and 2026-12-03 10:07Z) cut from the
  same real rows (those published 15 minutes before the fetch). The API keeps only 48-60 hours, so all three come from one
  run (no earlier season can be recorded). Each record carries its request `url` (the station's endpoint). Expected
  values hand-computed from the raw tokens (mm = integer part x 10 + first decimal digit): 42.2 -> 422, 41.3 -> 413,
  41.2 -> 412; the stamp is the newest row in UTC (the local clock is read as UTC+01:00).
- `arpav/`: ARPAV meteogram table of Monte Piana (300001972; `test/fixtures/depth/arpav/`, see its README; CC BY 4.0,
  "ARPAV - Centro Valanghe di Arabba"): three bodies derived from the real 2026-12-04 response, cut to the rows up to
  2026-12-02 12:00, 12-03 11:00 and 12-04 11:00 local (snow depth and air temperature only; `aggiornamento` rewritten to
  newest + 25 min so each fits its assumed fetch time of newest + 28 min). Only about 60 h are served, so no earlier season exists.
  Expected values from the raw strings: 23 cm -> 230, 27 -> 270, 27 -> 270.
- `lwd-smet-tirol/`, `lwd-smet-vorarlberg/`, `lwd-smet-salzburg/`, `lwd-smet-oberoesterreich/`: weekly SMET gzip files
  of SAUL2 (Ulmerhuette), ZURS1 (Zuers Hexenboden), ZWOE1 (Zwoelferhorn) and KATR1 (Katrin) of the Austrian avalanche
  services (docs/oracle.md section 20.23; consent by phone to the owner 2026-12-04; see `test/fixtures/depth/lwd-smet/README.md`).
  Each folder holds the real file as served (saved 2026-12-04 19:29Z, newest row 19:20Z) and two cuts of the same real rows
  (up to 2026-12-03 19:20Z and 2026-12-02 19:20Z, re-gzipped by a one-off script, so derived, with the file's own header),
  because the `woche` endpoint only holds 7 days and no earlier season exists. Expected values: the newest valid reading
  in whole mm by decimal-string arithmetic (0.667 m -> 667 mm); for ZURS1 the newest row is all nodata, so 18:55Z (350 mm).
  The bookmark's resort points are illustrative (fixture only).
- `swob-bc-tran/`: SWOB-ML partner files of the BC Ministry of Transportation station Southridge 31321 (Whitewater), the
  real files of 2026-12-03 16:00 and 18:00 UTC and 2026-12-04 14:00, 16:00 and 18:00 UTC (copies of
  `test/fixtures/depth/swob-bc-tran`, see its README), fetched once on 2026-12-04 with the oracle's user agent
  (robots.txt answers 404). Credit: Environment and Climate Change Canada / BC Ministry of Transportation. The Datamart
  keeps about 30 days, so no earlier season can be recorded. Expected values: snw_dpth 71, 70, 72, 71, 70 cm -> 710,
  700, 720, 710, 700 mm.
- `meteofrance-obs/`: Meteo-France DPObs v2 `station/horaire` bodies of AIGUILLES ROUGES-NIVOSE (74056405), the REAL
  responses recorded on 2026-12-04 (`test/fixtures/depth/meteofrance-obs/RECORDED-*`, no key in them): the hours
  06:00Z, 07:00Z and 08:00Z (requested with `date`) and the no-date call (12:00Z). The API keeps only 24 h, so no
  earlier season can ever be recorded; the display format reads the no-date form (`date` null, any validity_time).
  sss is in metres (0.41 -> 410 mm, 0.4 -> 400 mm). The bookmark position is the station record's; the resort
  point and the elevation are illustrative (fixture only). Licence Ouverte / Etalab 2.0, "Source : Meteo-France".
