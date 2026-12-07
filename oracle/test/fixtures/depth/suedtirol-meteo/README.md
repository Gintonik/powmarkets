# South Tyrol (Bolzano) fixtures (docs/oracle.md section 20.21)

Saved responses of the Hydrographic Office of the Autonomous Province of Bolzano - South Tyrol, open data under
CC0 (Data: Provincia autonoma di Bolzano - Ufficio Idrografico). Saved once by the 2026-12-04 research run; nothing
here is fetched by any test or tool.

Real responses (unchanged bytes):

- `timeseries-61690SF-20261202-20261205.json`: `.../services/meteo/v1/timeseries?station_code=61690SF&sensor_code=HS&date_from=20261202&date_to=20261205`,
  Abtei Piz La Ila (2050 m, Alta Badia). 364 rows, newest first, 2026-12-04T12:30:00CET back to
  2026-12-02T00:00:00CET, every 10 minutes, no gap, no null, every VALUE with one decimal (cm).
- `timeseries-74200MS-20261203-20261205.json`: the same request for 74200MS, Seiser Alm Zallinger (2055 m).
  220 rows, 2026-12-04T12:30:00CET back to 2026-12-03T00:00:00CET. This is exactly the request a round at any slot
  from 2026-12-04 07:00Z to 22:59Z makes (FROM = Europe/Rome date of slot - 32 h, TO = Europe/Rome date of the
  slot + 1 day).
- `stations-20261204.json`: the province's station list (GeoJSON FeatureCollection, EPSG:25832 coordinates plus
  `LAT`/`LONG`/`ALT`, 231 features; CRLF line ends as served).

The exact fetch time of the two timeseries bodies was not recorded. Their newest row is 12:30 CET (11:30Z); the tests
read them as fetched at 2026-12-04T11:40:00Z. The response content type was not recorded either; the tests use
`application/json`.

Derived bodies (NOT real responses; built from `timeseries-74200MS-...json` by a one-off script, in the same byte style:
one key per line, no final newline). Each is a refusal case of section 20.21; the tests check that each equals its
transformation of the real body:

- `derived-74200MS-cest-label-in-december.json`: the newest row's label `CET` changed to `CEST`
  (`2026-12-04T12:30:00CEST`: a wrong label for December).
- `derived-74200MS-ascending.json`: the 220 rows in ascending order (the API sends newest first).
- `derived-74200MS-duplicate-row.json`: the row `2026-12-04T08:00:00CET` appears twice, one after the other.
- `derived-74200MS-exponent-value.json`: the newest VALUE `29.0` written as `2.9e1`.
- `derived-empty-array.json`: `[]`.

Other cases (null, negative, grid, autumn and spring clock changes, rows outside the window) are built by the tests.
