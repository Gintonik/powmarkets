# NWAC fixtures (docs/oracle.md section 20.18)

Saved responses of `https://nwac.us/weather/graph-data` from the 2026-12-03 research run (real data, saved once;
nothing here is fetched by any test or tool).

`graph-nwac-<stid>.json` (stid 5, 14, 27, 50, 54) are single-station bodies in the one-station-per-request form of
section 20.18. They were DERIVED from the real multi-station response `graph-all.json` (5 stations in one request,
10 days of hourly points, series stations nwac:5, 27, 54, 14, 50): the entry of `series` for the station was kept
untouched (points, key, stid, unit `in`, decimals 0, kind `raw`, variable `snow_depth`), and the other top-level
keys (`aggregated`, `timezone`, `range`) were kept; `latest` was cut to the station's own key. The body was
re-serialised compactly (JSON.stringify, integers unchanged). Station 27 matches the points of the real
single-request sample `graph-crystal.json`.

Window of the saved points: 2026-11-23T00:00Z .. 2026-12-03T19:00Z, hourly, no null values. Response header:
`content-type: application/json`.

Cases with a null hour, a duplicate hour, unordered times, a float token or a wrong stid are built by the tests
from these bodies (they are not real responses).
