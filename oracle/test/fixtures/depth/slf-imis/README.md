# SLF IMIS samples (docs/oracle.md §20.19)

Data: WSL Institute for Snow and Avalanche Research SLF (slf.ch), CC BY 4.0.

## Real responses (the 2026-12-04 research run; never re-fetched by tests)

- `measurements-WFJ2-3d-20261204.json`: `GET https://measurement-api.slf.ch/public/api/imis/station/WFJ2/measurements?period_in_days=3`
  (Weissfluhjoch, 2536 m), saved about 11:45Z. A compact JSON array of 144 rows, 2026-12-01T12:00:00Z to
  2026-12-04T11:30:00Z every 30 min, no gap, no null `HS`; 15 keys per row (`station_code`, `measure_date`, `HS`
  and 12 others). `HS` tokens in cm with 3 decimals (43.422 .. 49.002); contains the spec's example 44.792.
- `measurements-GOR2-3d-20261204.json`: the same for GOR2 (Gornergratsee, 2953 m); `HS` 56.653 .. 59.213.
- `stations-20261204.json`: the IMIS station list (207 entries: `code`, `label`, `lat`, `lon`, `elevation`,
  `country_code`, `canton_code`, `type`).

Hand-checked anchors (08:00 Europe/Zurich = 07:00Z, nine readings 05:00..09:00Z, lower median):
WFJ2 2026-12-02 483, 12-03 484, 12-04 472 mm; GOR2 581, 576, 571 mm.

## Derived copies of the WFJ2 body (one edit each)

Generated from `measurements-WFJ2-3d-20261204.json` by `DERIVED` in `test/helpers/slf-imis.ts`; the reader test
checks each file byte for byte against that derivation. Row i is 2026-12-01T12:00Z + i x 30 min.

| File | Edit | Expected |
|---|---|---|
| `ok-null-hs-WFJ2.json` | row 140 (2026-12-04T10:00Z) `HS` null | ok, that reading missing |
| `ok-negative-hs-WFJ2.json` | row 140 `HS` -0.4 | ok, -4 mm (then §20.3 item 1 reads it as 0) |
| `ok-above-max-hs-WFJ2.json` | row 140 `HS` 9999.9 | ok, the reading invalid (above `max_hs_mm`) |
| `refuse-not-array-WFJ2.json` | the array wrapped in `{"data": ...}` | `format` |
| `refuse-empty-array.json` | `[]` | `format` |
| `refuse-duplicate-time-WFJ2.json` | row 100 repeated | `format` |
| `refuse-unordered-WFJ2.json` | rows 50 and 51 swapped | `format` |
| `refuse-off-grid-WFJ2.json` | row 60 at 18:15:00Z | `format` |
| `refuse-non-utc-WFJ2.json` | row 60 as 2026-12-02T19:00:00+01:00 | `format` |
| `refuse-exponent-hs-WFJ2.json` | last `HS` 4.4752e1 | `format` |
| `refuse-string-hs-WFJ2.json` | last `HS` "44.752" | `format` |
| `refuse-nan-hs-WFJ2.json` | last `HS` NaN | `format` |
| `refuse-hs-missing-WFJ2.json` | row 10 without `HS` | `format` |
| `drift-station-code-WFJ2.json` | row 70 `station_code` GOR2 | `parser_drift` |
