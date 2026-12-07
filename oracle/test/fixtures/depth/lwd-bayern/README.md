# Lawinenwarndienst Bayern fixtures (docs/oracle.md section 20.24)

Saved responses of the Lawinenwarndienst Bayern (Bavarian avalanche service, LfU) API behind
lawinenwarndienst.bayern.de. Reuse needs the service's consent, granted by phone to the owner on 2026-12-04
(consent-records.md); credit "Data: Lawinenwarndienst Bayern (lawinenwarndienst.bayern.de)". Saved once by the
2026-12-04 build run (one request per file, user agent `PowMarketsOracle/1.0 (+https://pow.markets)`, robots.txt read
first: `api-la-dok.bayern.de/robots.txt` answers 404 "Url not found"); nothing here is fetched by any test or tool.

Real responses (unchanged bytes; HTTP 200, `application/json; charset=utf-8`, fetched 2026-12-04 19:29:11-19:29:14Z):

- `weatherWeb-2.json`: `https://api-la-dok.bayern.de/public/weatherWeb/2`, Osterfelder (Garmisch, 1800 m). 409 rows,
  `TS` 2026-12-02 00:10:00 to 2026-12-04 20:10:00 (local clock, read as UTC+01:00), every 10 minutes, no gap, every HS
  a number (one decimal or a whole number).
- `weatherWeb-8.json`: station 8, Fellhorn (Oberstdorf, 1610 m). 408 rows; the 10-minute row 2026-12-02 02:20:00 is missing
  (a 20-minute step), the rows also carry wind keys (`dd`, `ff`, `ffBoe`).
- `weatherWeb-14.json`: station 14, Schneibsteinhaus (Berchtesgaden, 1670 m). 409 rows.
- `stations-20261204.json`: `https://api-la-dok.bayern.de/public/weatherstations/all`, the 20 stations (names, position,
  `altitudeSnowheight`, `snowMeasurementSummerModeActive`, images, comments).

The newest row of each body is 2026-12-04 20:10:00 (19:10Z), so the tests read them as fetched at
REAL_FETCHED_AT = 2026-12-04T19:29:14Z. Real anchors (08:00 CET = 07:00Z, lower median of the 25 readings within
+-120 min), computed by hand from the rows: station 2: 12-02 427, 12-03 413, 12-04 412 mm; station 8: 345, 335, 335 mm;
station 14: 204, 203, 203 mm.

Only one season exists: the API serves only the last 48-60 hours and keeps no archive, so earlier seasons cannot be
recorded (a later season is added from the recorder's archive). `test/fixtures/formats/lwd-bayern/` therefore holds
three bodies of station 2 from three different days of this one run.

Every other case (null and absent HS, negative, float noise, unordered, duplicate, off-grid, another ID, the clock
guard, the spring and autumn change strings, ...) is built by the tests from these rows.
