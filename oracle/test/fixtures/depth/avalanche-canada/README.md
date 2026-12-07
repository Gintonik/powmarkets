# Avalanche Canada fixtures (docs/oracle.md section 20.30)

Saved responses of `https://weather.prod.avalanche.ca/stations/<id>/measurements?fromDate=<FROM>&toDate=<TO>` (Avalanche
Canada weather station service; credit "Avalanche Canada", https://avalanche.ca/; consent granted to the owner
2026-12-05, a few requests per hour plus attribution). Saved on 2026-12-05 by the build run (user agent
PowMarketsOracle/1.0 (+https://pow.markets); robots.txt of the host answers 404, no rules; 3 data requests in all);
nothing here is fetched by any test or tool. Unchanged bytes:

- `measurements-20-default-20261205T1045Z.json`: Blowdown Mid (station 20, 1890 m, America/Vancouver), the default 7 day
  window, 168 hourly rows, newest first, fetched 2026-12-05 10:45Z (season 2026-27).
- `measurements-20-20250210T1100Z-20250211T1900Z.json`: the same station, window 2025-02-10T11:00:00Z to
  2025-02-11T19:00:00Z, 31 rows, fetched 2026-12-05 11:22:56Z (season 2024-25). Response headers: ~/avcan-live/hdr_2025.txt
  on the build host (content-type application/json; charset=utf-8).
- `measurements-20-20240212T1100Z-20240213T1900Z.json`: the same station, window 2024-02-12T11:00:00Z to
  2024-02-13T19:00:00Z, 24 rows, fetched 2026-12-05 12:01:21Z (season 2023-24; history that far back is served).
  Response headers: ~/avcan-live/hdr_2024.txt on the build host (content-type application/json; charset=utf-8).
- `stations-20261205T1044Z.json`: the station list (159 stations; fields incl. timezone and source).

Body shape: a bare JSON array, `stationId` (number), `measurementDateTime` (`YYYY-MM-DDTHH:00:00Z`), `snowHeight` (cm,
integer; the key is absent on some rows) and other sensor keys the reader ignores. Some hours have no row at all.

Hand-computed anchors (08:00 PST = 16:00Z, lower median of the readings within 120 min, mm): 2026-11-28 600, 11-29 570,
11-30 560, 12-01 590, 12-02 600, 12-03 580, 12-04 570; 2025-02-10 1090; 2025-02-11 no value (2 readings only); 2024-02-12 1060 (3 readings), 2024-02-13 1040 (4 readings).

Three seasons are saved: 2026-27, 2024-25 and 2023-24.
The refusal cases (wrong stationId, duplicate time, bad timestamp, text value, null, negative, rows after the capture,
oversized) are derived from these bodies in `test/helpers/avalanche-canada.ts`, not stored.
