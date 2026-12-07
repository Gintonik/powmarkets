# GeoSphere TAWES fixtures (docs/oracle.md section 20.20)

Saved responses of the GeoSphere Austria dataset API, TAWES 10-minute stations, from the 2026-12-04 research run
(real data, saved once; nothing here is fetched by any test or tool). Licence: CC BY 4.0, "Datenquelle: GeoSphere
Austria, data.hub.geosphere.at (CC BY 4.0)".

Real bodies (one station per request, `parameters=SCHNEE`, `output_format=csv`, UTF-8, LF line ends, a final LF):

- `historical-8989044-20261202T0700-20261204T1100.csv`: HAHNENKAMM/SONNENRAST (Tirol, 1667 m), `start=2026-12-02T07:00`,
  `end=2026-12-04T11:00`; 313 rows (52 h of 10-minute rows, both ends included), no empty value; 21.0 cm and 20.0 cm.
- `historical-11311-20261203T0300-20261204T1100.csv`: ST.ANTON/ARLBERG (Tirol, 1304 m), `start=2026-12-03T03:00`,
  `end=2026-12-04T11:00`: exactly the 32 h window of section 20.20 for a round whose slot is in the hour 11:00Z of
  2026-12-04; 193 rows, no empty value; 2.0 cm and 3.0 cm (the 3.0 at 06:50 to 07:20Z on 2026-12-04 sits inside the
  08:00 Europe/Vienna anchor window; the lower median is still 20 mm).
- `metadata-20261204.json`: the dataset's metadata response (title `TAWES`, frequency `10min`, mode `historical`): parameter
  `SCHNEE` = "Schneehöhe", "Gesamtschneehöhe 10 Minuten aus Schneepegelmessung", unit `cm`; the station list (ids
  8989044 and 11311 among them, `is_active: true`).

The response headers were not saved with the bodies; the API's Content-Type is `text/csv; charset=utf-8` (observed
2026-12-04) and the tests send that.

Derived bodies (NOT real responses; built from `historical-11311-...csv` by changing exactly one thing, for the
refusal cases of section 20.20; the tests check each one against the real body):

| File                              | Change                                                        | Expected                        |
| --------------------------------- | ------------------------------------------------------------- | ------------------------------- |
| `derived-11311-header-only.csv`   | the header line and no row                                    | `format`                        |
| `derived-11311-wrong-station.csv` | the 2026-12-04T07:00 row's station is `11312`                 | `parser_drift` (whole response) |
| `derived-11311-offset-0100.csv`   | the 2026-12-04T07:00 row's offset is `+01:00`                 | `format`                        |
| `derived-11311-exponent.csv`      | the 2026-12-04T07:00 value is `3e0`                           | `format`                        |
| `derived-11311-text-value.csv`    | the 2026-12-04T07:00 value is `NaN`                           | `format`                        |
| `derived-11311-duplicate.csv`     | the 2026-12-04T07:00 row appears twice                        | `format`                        |
| `derived-11311-unordered.csv`     | the 2026-12-04T07:00 and 07:10 rows swapped                   | `format`                        |
| `derived-11311-off-grid.csv`      | the 2026-12-04T07:00 row's time is 07:05                      | `format`                        |
| `derived-11311-empty-values.csv`  | the values of 2026-12-04T06:50, 07:00, 07:10, 07:20 are empty | reads; those four are `missing` |

"Expected" is the section 20.20 wording. The reader throws on each refusal; the settlement engine reports every
reader throw as `schema` (as for the other depth readers), which the signer alerts as `parser_drift`.

Other cases (seconds in a time, other headers, column counts, value tokens) are built by the tests from the real
bodies.
