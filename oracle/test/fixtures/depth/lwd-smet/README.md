# LWD SMET fixtures (docs/oracle.md section 20.23)

Weekly station files of the Austrian avalanche warning services, saved once on 2026-12-04 between 19:29Z and 19:41Z by
the build run (one request per station, honest User-Agent, robots.txt of both hosts read first: 404, no rules). Each
file is the gzip file exactly as served (`Content-Type: application/x-gzip`, no `Content-Encoding`). Nothing here is
fetched by any test or tool. Used by the consent granted by phone to the owner on 2026-12-04.

| file            | service             | station            | rows (time span)                                |
| --------------- | ------------------- | ------------------ | ----------------------------------------------- |
| `SAUL2.smet.gz` | LWD Tirol           | Ulmerhuette 2205 m | 1008, 10 min, 2026-11-27 19:30Z to 12-04 19:20Z |
| `SGIG2.smet.gz` | LWD Tirol           | Giggijoch          | 1008, 10 min                                    |
| `INAC2.smet.gz` | LWD Tirol           | Nachtweide         | 1007, 10 min, one nodata row                    |
| `TLAE2.smet.gz` | LWD Tirol           | Laemmerbichlalm    | 1008, 10 min, 24 nodata rows, jumpy sensor      |
| `ZURS1.smet.gz` | LWD Vorarlberg      | Zuers Hexenboden   | 2017, 5 min; newest row all nodata              |
| `LANG1.smet.gz` | LWD Vorarlberg      | Langen Blasegg     | 2017, 5 min; 3 nodata rows                      |
| `LECH1.smet.gz` | LWD Vorarlberg      | Lech Kriegerhorn   | 2017, 5 min; every HS is -999 (dead sensor)     |
| `ZWOE1.smet.gz` | LWD Salzburg        | Zwoelferhorn       | 1009, 10 min, nodata -999                       |
| `KATR1.smet.gz` | LWD Oberoesterreich | Katrin Bad Ischl   | 1009, 10 min, 8 nodata rows                     |

Facts the tests rely on (checked on these files): SMET 1.2 (Tirol) and 1.1 (lawinen.at); Tirol lines mix LF and CRLF
line ends; `nodata` -777 (Tirol) or -999 (lawinen.at); timestamps UTC with `Z`; HS in metres, up to 6 decimals; the HS
column is column 2, 3 or 8 depending on the station (found by the `fields` header); the grid has no gap.

The tests read each file with the oracle's own gunzip and, independently, with `node:zlib`; expected readings come from
decimal-string arithmetic in `test/helpers/lwd-smet.ts`, and the section 20.3 anchors at 08:00 Europe/Vienna of five days
(2026-11-30 .. 12-04) were computed once with an independent script (see `ANCHORS` in the helper).

Past seasons: the `woche` endpoint only holds the last 7 days. A multi-season backtest needs the `winter/` or `all/` files
(not requested here, consent covers a few requests per hour); it is left to the entry-writing step.
