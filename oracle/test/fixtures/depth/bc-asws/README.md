# BC ASWS samples (docs/oracle.md §20.26)

Data: BC River Forecast Centre, Province of British Columbia. Contains information licensed under the Open
Government Licence - British Columbia (OGL-BC 2.0). No test makes a network request.

## Real data (saved 2026-12-04 by the oracle UA; robots.txt of www.env.gov.bc.ca read first, /wsd/ allowed)

- `SD-20261204T1941Z-tail.csv`: `GET https://www.env.gov.bc.ca/wsd/data_searches/snow/asws/data/SD.csv` fetched
  2026-12-04 19:41:12Z (Last-Modified 19:14:32Z), cut to the header line (all 141 station columns) and the rows from
  2026-11-30 00:00 to 2026-12-04 19:00 (117 lines, CRLF, byte form of the file). The 19:00Z row is the partial one: 3A20P
  is blank there, so its newest cell is 18:00Z.
- `SD-2023-24-2024-01-05.csv`, `SD-2024-25-2025-03-07.csv`, `SD-2025-26-2026-02-22.csv`: column extracts (DATE(UTC),
  3A20P Callaghan Creek, 2F10P Silver Star Mountain, 2C09Q Morrissey Ridge; real header cells, real cells, CRLF) of
  `SD_Archive.csv` (43.6 MB, 2003-10-01 .. 2026-09-30, fetched once 2026-12-04) for the 4 days (73 hourly rows) around the
  largest one-day rise of Callaghan Creek in each of the seasons 2023-24 (2024-01-05 -> 06, +530 mm), 2024-25 (2025-03-07
  -> 08, +330 mm) and 2025-26 (2026-02-22 -> 23, +420 mm). The archive has integer cm cells (no decimal); the current file
  has one decimal. 2C09Q is blank in these windows (a station without readings).
- `stations-20261204.json`: the DataBC WFS list of the ASWS stations with depth-file presence and last reading
  (research of 2026-12-04).

Hand-checked anchors (lower median of the readings 14Z..18Z = 06:00-10:00 PST) are in test/unit/readers/bc.test.ts.
