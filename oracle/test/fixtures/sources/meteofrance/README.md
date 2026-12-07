# Météo-France BASE/QUOT fixtures (`meteofrance-quot@1`)

Real daily climatological files ("autres paramètres": HNEIGEF fresh snow and others) from Météo-France's
public data bucket, used by `test/unit/readers/meteofrance-backtest.test.ts` (docs/oracle.md §4.1, §11.2,
§12).

- **Source:** Météo-France, `https://meteofrance.s3.sbg.io.cloud.ovh.net/data/synchro_ftp/BASE/QUOT/`
  (the files behind data.gouv.fr "Données climatologiques de base - quotidiennes").
- **Licence:** Licence Ouverte / Etalab 2.0. Attribution: "Météo-France", with the file's update date.
- **Fetched:** 2026-11-30, 21:53–21:54 UTC, with `curl` and the oracle's user agent
  `PowMarketsOracle/1.0 (+https://pow.markets)`. `https://meteofrance.s3.sbg.io.cloud.ovh.net/robots.txt`
  answered 404 (S3 `NoSuchKey`: no restrictions). Eight requests in total: robots.txt, two bucket listings
  (`?prefix=…/Q_7` and `?prefix=…/Q_d`), the four files below and the field description.

**File names (checked in the bucket listing):** per department `Q_<dept>_avant-1949_…`,
`Q_<dept>_previous-1950-2024_…` (10.9 MB for 73, rebuilt 2026-11-03) and `Q_<dept>_latest-2025-2026_…`
(the current and previous year, rebuilt daily: `Last-Modified: Mon, 30 Nov 2026 06:59:02 GMT`, rows up to
AAAAMMJJ 20261128, i.e. ≈ 07:00 UTC on D+2 as §4.1 says). Only the `latest` file is fetched by the engine;
`previous` is larger than the 5 MiB fetch cap and is used here for history only. The engine picks the year of
`to + 2 days` (D+2 publication), so a window ending 30–31 Dec reads `latest-<Y>-<Y+1>`; when Météo-France
rolls the file over is not yet observed (New-Year rule, docs/oracle.md R2a review additions).

| File (as served)                                   | Server `Date`                 | Served size, sha256                                                            |
| -------------------------------------------------- | ----------------------------- | ------------------------------------------------------------------------------ |
| `Q_73_latest-2025-2026_autres-parametres.csv.gz`   | Mon, 30 Nov 2026 21:53:26 GMT | 427383 B, `4c7b4edd00404576c4bf9b083815cab9388e5dbb8ddb59e90f4bda80ec9164bf`   |
| `Q_74_latest-2025-2026_autres-parametres.csv.gz`   | Mon, 30 Nov 2026 21:53:28 GMT | 352344 B, `c90a923f7a26a4dc069349be5c1c9f951e9011af8afd3f519945e51f63c3cb86`   |
| `Q_73_previous-1950-2024_autres-parametres.csv.gz` | Mon, 30 Nov 2026 21:53:31 GMT | 10857539 B, `8811588b5f0b924272da153ee92a5713f9984bb1a266d0d5d170b4b7a4ab15b2` |
| `Q_74_previous-1950-2024_autres-parametres.csv.gz` | Mon, 30 Nov 2026 21:53:34 GMT | 6807999 B, `535457580827ca633c6df84d94167fccceb5619784ca3f2ed7247ecb9ad6f900`  |
| `Q_descriptif_champs_autres-parametres.csv`        | Mon, 30 Nov 2026 21:54:06 GMT | 4158 B, `82087b31d3622c11916daec13bef9f42dc59a3f82779e301589cb63e0de4312d`     |

All `.csv.gz` are served as `content-type: application/gzip`. Inflated: `;`-separated, ASCII in these
rows, LF line ends with a final LF, 88 columns
(`NUM_POSTE;NOM_USUEL;LAT;LON;ALTI;AAAAMMJJ;…;HNEIGEF;QHNEIGEF;…`), HNEIGEF at index 50 and QHNEIGEF at 51
(0-based). `Q_73_latest` inflates to 6273149 B (sha256 `cfccea62d93b31c95107218256847547eb2112dbfc19d2610d83b4e606cf4bb8`),
88 stations, 40741 data rows.

**Committed files.** `Q_73_latest-2025-2026_autres-parametres.csv.gz` is the served file, untouched. The other
three are trimmed to keep the repository small: the inflated header line plus the station's rows,
byte-identical lines in the original order, re-compressed with `gzip -n -9`:

| Committed file                                             | Kept rows                                | Rows | Inflated sha256                                                    | Committed sha256                                                   |
| ---------------------------------------------------------- | ---------------------------------------- | ---- | ------------------------------------------------------------------ | ------------------------------------------------------------------ |
| `Q_74_latest-2025-2026_autres-parametres.trimmed.csv.gz`   | 74056400 (Chamonix), all                 | 693  | `1788093cd2eed3cd2714ed9cb8d975bf1eaadec1b9461d72a45da58abbe59361` | `ff480eec991048a04eaf86e808138eba4377c7d5c9b3164553b837188790c164` |
| `Q_73_previous-1950-2024_autres-parametres.trimmed.csv.gz` | 73296400 (Tignes), AAAAMMJJ ≥ 20220701   | 388  | `61c1af25594eab373ef853cc1ce92e004e8b6a70a98b1d534243260748fc80c2` | `310d9aad930cd6d49b5c43fc0441e0010262e1081d706121d5183199671637c1` |
| `Q_74_previous-1950-2024_autres-parametres.trimmed.csv.gz` | 74056400 (Chamonix), AAAAMMJJ ≥ 20220701 | 915  | `7f07378c99acff9fa9afb5790773afae88b961cf782eb269da4cfc42f965e713` | `09fc81c8f409fd0d4030b7af1c1529fa54c22eb5df0eafdaf5dda8375b2dbbdb` |

**Field semantics (`Q_descriptif_champs_autres-parametres.csv`, committed):** "HNEIGEF : hauteur de neige
fraîche tombée en 24 heures (de 06h FU le jour J à 06h FU le jour J+1) qui reste au sol à 06h FU. La valeur
relevée à J+1 est affectée au jour J (en cm)" — the day **starts** at 06 UTC on the AAAAMMJJ date
(`label: start`). Quality codes: "9 : filtrée (…premiers niveaux)", "0 : donnée protégée (validée
définitivement)", "1 : validée", "2 : douteuse en cours de vérification". Only 0 and 1 are final (§11.2).
In the recording the newest rows already carry flag 1; Chamonix has flag-9 rows in 2025/26 (e.g.
2026-02-09 = 1 cm, flag 9) and the history has many.

Coverage: Tignes winters 2022/23 and 2023/24 (previous), 2024/25 (Dec 2024 previous + Jan–Apr 2025 latest),
2025/26 (latest); the same for Chamonix; Val d'Isère Joseray (73304404) is in the untouched Q_73 file.
Golden winter totals are in the backtest (computed with Python at recording time).

Do not edit these files. A new recording is a new file with its own row in this README.
