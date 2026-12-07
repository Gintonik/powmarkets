# ARPAV (ARPA Veneto, Centro Valanghe di Arabba) fixtures (docs/oracle.md section 20.25)

Saved responses of `https://api.arpa.veneto.it/REST/v1/meteo_meteogrammi_tabella?codseqst=<codseqst>` (the ARPAV website
backend; site content CC BY 4.0 Italia, consent by phone 2026-12-04; credit "ARPAV - Centro Valanghe di Arabba",
https://www.arpa.veneto.it/). Saved once on 2026-12-04 by the build run (user agent PowMarketsOracle/1.0, robots.txt of
the api host answers 404); nothing here is fetched by any test or tool. Unchanged bytes:

- `meteogrammi-tabella-300001972.json`: Monte Piana (codice 394, 2262 m). Fetched 2026-12-04 19:28:28Z (Date header).
  2114 rows of 6 sensors; 136 "Altezza neve" rows 2026-12-02T00:30:00 .. 2026-12-04T20:00:00 (local, UTC+01:00), all
  valore strings (23-30 cm), no null; newest aggiornamento 2026-12-04T20:25:00.
- `meteogrammi-tabella-300001960.json`: Monti Alti di Ornella (codice 382, 2227 m). Fetched 19:28:53Z; 1620 rows, 136 snow rows.

The API serves only about 60 h, so no earlier season can be saved (the spec's three-season rule cannot be met yet; the
format fixtures hold three cut times of 2026-12-02..04). Cases that need other shapes (nulls, negatives, summer time,
future times, mixed codice, caps) are built by the tests from the real rows.
