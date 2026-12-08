# Pricing: calibration study and proposed line/opening-odds rule

Erratum 2026-12-02 (§12): the Rockies SNOTEL rows below were read 1 h late; corrected numbers in §12.

Maintained by the pricing role. Status: **study done; rule APPROVED 2026-12-01.** Research only;
no live-system code. Date 2026-12-01. Reproduce: `research/pricing/` (scripts + dataset, §9).

## 0. Answer first (plain words)

**Do the models over-predict? Not in general.** Over 422 past storm windows at 14 stations (Feb 2024 – Nov
2026), the station's depth gain (counted by the approved §20 rule) was on median **1.13 × the four models'
average** forecast issued a day before (corrected for the 2026-12-02 SNOTEL time-zone erratum, §12; the live
table `factors.json` v3 uses the corrected numbers).
The models were *under* the station's number in 56% of storms.

- **Where they over-predict:** the Alaska coast (Turnagain Pass 0.63, region 0.72), the wet low PNW site Wells
  Creek (0.34), and any storm that is warm at the station (+0.5 °C or warmer: 0.27, with zero gain in a third of
  them).
- **Where they under-predict:** the Rockies (Utah 1.36, Colorado 1.23, Wyoming 1.17; §12), the Sierra (1.22) and
  Hokkaido Sounkyo (1.19). Cold storms more so: below −8 °C it is 1.74.
- **Alyeska's own station (SNOTEL 1103) ran 1.18**, unlike Turnagain Pass 15 km away (0.63). Stations differ a lot,
  even close together.
- **How sure:** the pooled median is solid (90% range 1.02–1.15). Region numbers are ±15–25%. Station numbers
  rest on 7–55 storms each. One storm on its own is very uncertain: a typical miss is ×/÷ 1.5, and 10% of
  storms come in below 0.22 × the forecast or above 2.2 ×.
- **The 0.6 guess was too low nearly everywhere.** A line at 0.6 × forecast was beaten by YES in 79% of storms
  (Alaska coast 67%, Utah 88%, Sounkyo 90%). Priced as "0.6 × each model", it scored worse than a coin flip
  (§6).

**Two effects, measured separately (SNOTEL snow water, WTEQ):**
(a) **Water.** The stations gained 1.23 × the snow water the models forecast: the models are too *dry*,
most in Utah (1.74, mountain uplift the coarse models miss). Alaska coast is the exception (0.88: too wet; GFS
and ICON 0.71).
(b) **Settling and density.** 10 mm of new snow water gave 6.3 cm of §20 depth gain on median, against the 7 cm
the forecast assumes: about 10% lost to settling and the daily counting. Storm length barely changes this (2, 3
and 4 days: 6.3, 6.3, 6.4). It depends on temperature: cold (< −6 °C) 8.0 cm, around freezing 6.1 cm, above
0 °C 3.5 cm.

## 1. Data

| What | Source | Period | Notes |
|---|---|---|---|
| Forecasts | Open-Meteo **Previous Runs** API (`previous-runs-api.open-meteo.com`), `snowfall_previous_dayN`, `precipitation_previous_dayN`, `temperature_2m_previous_day1`; models `ecmwf_ifs025, gfs_seamless, icon_seamless, gem_seamless` (the four the web app uses) at station lat/lon/**elevation** | Feb 2024 → Nov 2026 | `previous_dayN` = the run issued N days before that hour. Not available before ~Feb 2024. GFS had gaps in early 2024 (3-model mean then). |
| ECMWF snowfall | not stored for past runs; rebuilt as 0.7 × precipitation when model T2m < 0 °C | | Checked against the live ECMWF snowfall: matches within 0.2% (Nov 2025, Nov 2026). Exactly Open-Meteo's own method. |
| Ensembles | Open-Meteo Ensemble API | **only the last ~3 months** | No ensemble history for winters: the ensemble pricing rule could not be back-tested directly; the 4 deterministic models stand in (§6). |
| Depth, temp, gauge, snow water | NRCS SNOTEL hourly CSV (reportGenerator), `SNWD, TOBS, PREC, WTEQ`; time = local standard time | same | 14 stations (table §3). Depth whole inches. |
| Hokkaido | JMA past-weather hourly pages (`etrn hourly_a1.php`, prec 12, block 1049 = AMeDAS 12471 Sounkyo) | Feb–Mar 2024, mid-Nov → Mar 2024/25, 2025/26, Nov 2026 | Hourly depth (cm) and precipitation; no temperature, no snow water at this station. |

**Counting (as settlement):** §20 with the ±120 min window: the 08:00 local anchor is the lower median of the
06:00–10:00 hourly readings (5 readings), at least 3 valid, half within 100 mm; a day's rise under 20 mm = 0;
a rise over 1000 mm = no value; window = sum of daily rises.

**Storm windows:** chosen *by forecast*, as markets are: every window whose 4-model mean ≥ 10 cm, largest first,
not overlapping. Main sample: 3-day windows, forecast issued 1 day before the window opens. Lead is kept
consistent (hour h of the window uses the run issued 1 + ⌊h/24⌋ days earlier). 2- and 4-day windows and leads
0 and 2 are checked too (§4).

**Sample sizes, honestly.** 2.3 winters. 587 3-day windows were selected, and 423 have a value (Paradise WA
dropped: its sensor gave no value in 59 of 67 storms). Neighbouring stations share storms, so the effective
sample is smaller than 423. Per region n = 28–90, from **1–3 stations each**. Sierra, Wyoming, Alaska interior
and Hokkaido are one station each.

## 2. Factor by region (3-day, forecast 1 day ahead)

Factor = station §20 gain ÷ 4-model average forecast. "Shrunk" pulls a small region toward the pooled value
(15-storm weight); it is what the rule uses.

**Corrected 2026-12-02 (§12):** the All, Utah, Colorado and Wyoming rows and the Rockies stations below carry the
corrected median, CI and shrunk values. Their 10–90%, YES-rate and zero-gain columns are still from before the
erratum. The live table is `oracle/tools/opening-odds/data/factors.json` (v3); where this section and the table
differ, the table wins.

| Region (stations) | n | Median factor (90% CI) | Shrunk | 10–90% of storms | YES rate at line 0.6× | Zero gain |
|---|---|---|---|---|---|---|
| **All** (14) | 422 | **1.13** (1.03–1.18) | 1.12 | 0.22–2.20 | 79% | 6% |
| Alaska coast (Alyeska, Turnagain) | 90 | 0.72 (0.64–0.80) | 0.78 | 0.00–1.85 | 67% | 12% |
| Alaska interior (Independence Mine) | 32 | 0.94 (0.79–1.31) | 0.99 | 0.29–2.10 | 84% | 3% |
| PNW (Stevens, Hood, Wells Ck) | 80 | 0.93 (0.74–1.02) | 0.96 | 0.12–1.73 | 68% | 10% |
| Utah (Snowbird, Atwater) | 83 | 1.36 (1.25–1.62) | 1.31 | 0.53–2.99 | 88% | 2% |
| Colorado (Vail, Butte, Wolf Ck) | 50 | 1.23 (1.10–1.33) | 1.19 | 0.25–2.27 | 82% | 4% |
| Wyoming (Phillips Bench) | 30 | 1.17 (1.02–1.51) | 1.14 | 0.53–2.24 | 83% | 3% |
| Sierra (Heavenly Valley) | 28 | 1.22 (1.08–1.58) | 1.17 | 0.69–2.13 | 93% | 0% |
| Hokkaido (Sounkyo) | 29 | 1.19 (1.13–1.42) | 1.15 | 0.58–2.14 | 90% | 0% |

**Per station** (median, n): Alyeska 1.18 (35) · Turnagain Pass 0.63 (55) · Independence Mine 0.94 (32) ·
Stevens Pass 1.15 (11) · Mt Hood Test Site 1.14 (43) · Wells Creek 0.34 (26) · Snowbird 1.28 (41) · Atwater
1.54 (43) · Vail Mountain 0.88 (16) · Butte 1.20 (7) · Wolf Creek Summit 1.29 (27) · Phillips Bench 1.17 (30) ·
Heavenly 1.22 (28) · Sounkyo 1.19 (29).

## 3. What moves the factor

| Driver | Finding | n |
|---|---|---|
| **Temperature** (models' precip-weighted 2 m temp at station height) | < −8 °C 1.74 · −8…−4 1.30 · −4…−1.5 1.14 · −1.5…+0.5 0.80 · > +0.5 **0.27** (zero gain 32%) | 21/152/115/107/28 |
| Region / site | see §2; the spread between neighbouring stations is as large as between regions | |
| **Model** (factor vs each model alone) | ECMWF 1.15 · GFS 1.12 · ICON 1.28 · GEM 1.00 pooled, but strongly regional: GFS and ICON are wet on the Alaska coast (GFS 1.30 × the 4-model mean; factor vs GFS 0.57), GEM is very dry in the Sierra (factor 5.0) and on the Alaska coast it is dry too (1.67), ECMWF is dry in Utah (2.6). Correcting each model separately did **not** predict better out of sample than one factor on the average (typical miss ×/÷1.58 both), so the rule keeps one factor. | |
| Storm size (4-model mean) | 10–20 cm 1.09 · 20–35 cm 1.16 · 35–60 cm 0.93 · > 60 cm n = 3. No strong trend. | 281/95/44/3 |
| Storm length | 2-day 1.15 · 3-day 1.10 · 4-day 1.09 (lead 1; before the §12 erratum, 3-day now 1.13). Small. | ~400 each |
| **Lead time** | the run issued the same day reads drier (factor 1.34) than 1 day ahead (1.10) or 2 days (1.07). Use the factor that matches when the line is set. | |
| Winter | 2023/24 0.94 · 2024/25 1.08 · 2025/26 1.17 · Nov 2026 0.96: ±10–15% year to year | |

## 4. Two effects separated (SNOTEL snow water)

| Region | n | (a) station snow water ÷ model snow water (ECMWF / GFS / ICON / GEM) | (b) cm depth per 10 mm water, median (25–75%) | (a)×(b)÷7 |
|---|---|---|---|---|
| All | 361 | **1.23** (1.24 / 1.24 / 1.54 / 1.20) | **6.3** (4.4–8.6) | 1.10 |
| Alaska coast | 79 | 0.88 (0.84 / 0.71 / 0.72 / 1.83) | 6.5 (4.2–10.0) | 0.81 |
| Alaska interior | 28 | 1.10 | 7.4 | 1.17 |
| PNW | 70 | 1.32 | 5.1 (3.1–6.8) | 0.96 |
| Colorado | 47 | 1.30 | 7.0 | 1.30 |
| Utah | 79 | 1.74 (ECMWF 2.86) | 6.5 | 1.61 |
| Wyoming | 30 | 1.27 | 6.4 | 1.16 |
| Sierra | 28 | 1.35 (GEM 7.4) | 6.3 | 1.21 |

By station temperature: < −6 °C water 1.64, 8.0 cm/10 mm · −6…−2 water 1.29, 6.4 · −2…0 water 1.11, 6.1 · > 0 °C
water 0.84, 3.5. So **cold storms are under-forecast on both counts; warm storms lose on both.** SNOTEL pillows
and gauges have their own errors (wind undercatch, bridging), so (a) is "station water", not truth. Sounkyo has
no snow-water sensor: its 1.19 cannot be split.

## 5. Outliers and when not to open

Of 587 selected 3-day windows (all stations):

| Kind | How detected | How often | Effect / treatment |
|---|---|---|---|
| **Station gives no value** (missing readings at an 08:00 anchor) | §20 rule fails | 27% of windows overall, but concentrated: Paradise 59/67, Wells Creek 33/59, Stevens Pass 24/35, Butte 16/23; **Alyeska 2/37, Sounkyo 1/30** | A VOID risk (resolves 50/50: each YES and NO share pays 50¢). Gaps come in long outages, often in big storms. **Do not open** on a station with a missing anchor in the last 3 mornings; an older gap within 14 days is a warning, and last winter's < 90% anchor success is a manual check (A16.1). |
| **Rain on snow** | gauge ≥ 10 mm and station mean temp > +0.5 °C | 11% (66) | Factor 0.38, zero gain in 26%. **Do not open** when the models' precip-weighted temperature at the station is ≥ +0.5 °C; between −1.5 and +0.5 °C apply the mild-band multiplier (§7). |
| **Sensor spikes** (hour-to-hour jump ≥ 150 mm) | hourly series | 15% (86), mostly Mt Hood and Snowbird | The median anchor absorbs them: removing these windows changes the median factor by < 0.03 except at Snowbird (1.28 vs 1.12). No action beyond §20. |
| **Wind loading** (≥ 100 mm gain with < 3 mm gauge water) | gauge vs depth | 1% (5) | Factor 1.6. Too rare to model; it is inside the spread. |
| **Scouring** (≥ 20 mm cold gauge water, < 20 mm gain) | gauge vs depth | 0 windows | Not seen at these sheltered plots. |
| **1-inch steps (SNOTEL)** | a day's rise of exactly 1 inch passes the 2 cm floor | 18% of rising days, but **3.4% of total gain** | Minor; no action. |

Also do not open when the 4-model mean is < 10 cm. The 2 cm floor and 1-inch steps then dominate, and none
of these windows were studied.

## 6. Pricing methods tested out of sample

Leave-one-station-out (a station never helps fit its own factor), 3-day windows, forecast 1 day ahead, four
possible lines per storm (0.5, 0.8, 1.0 and 1.3 × the forecast, min 5 cm). Brier score: lower is better, 0.25 =
always saying 50%.

| Method | Brier | When it said ~0–20%, YES happened | When it said ~80–100% |
|---|---|---|---|
| 0.6 × each of the 4 models, share at/above line | **0.375** (worse than a coin flip) | 50% | 89% |
| Fitted factor × each of the 4 models (≈ "share of ensemble members", point factor) | 0.244 | 38% | 86% (said 100%) |
| Fitted factor **with the historical spread of storms** | **0.224** | 38% (said 10%) | 85% (said 85%) |
| Fitted factor × each model × historical spread | 0.224 | 36% | 92% |

Plain words: a single factor times the ensemble is **overconfident**. The members agree with each other far
more than the snow agrees with them. The factor has to be treated as a spread, not a number. Even then, the
low end is too low: "10%" came true 36–38% of the time. Opening prices below ~30% are not supported by this
data.

Station-own history vs region (leave-one-winter-out): typical miss ×/÷ 1.50 using the pooled or region factor,
1.48 using the station's own past shrunk to its region, and **2.06 with the flat 0.6**.

## 7. Proposed rule (replaces D53's "0.6 everywhere"; needs approval)

**P1. Forecast at open.** The four models (ECMWF IFS 0.25, GFS, ICON, GEM) from Open-Meteo at the station's
lat/lon/**elevation**, window = the market window, latest runs. `F` = equal-weight average. Record each model's
total and the precip-weighted 2 m temperature `T`.

**P2. Temperature band** from `T`: cold < −1.5 °C, mild −1.5…+0.5 °C, **warm ≥ +0.5 °C → do not open.**

**P3. Factor `f`** (data, versioned table, written into the market record):
1. Start from the region's shrunk factor (§2) × the band multiplier (cold ×1.10, mild ×0.74, measured on all
   422 windows). Region × band values (cold / mild, 3-day windows; live `factors.json` v3, corrected per §12):
   Alaska coast 0.86 / 0.58 · Alaska interior 1.10 / 0.74 · PNW 1.05 / 0.71 · Utah 1.44 / 0.97 ·
   Colorado 1.31 / 0.88 · Wyoming 1.25 / 0.85 · Sierra 1.29 / 0.87 · Hokkaido 1.27 / 0.86 ·
   **unknown region: pooled 1.12 → 1.23 / 0.83**. Other window lengths use their own table (A15); the tool
   prints the factor it used.
2. If the station has its own history (SNOTEL: the tool pulls its last two winters; JMA: past pages), blend it
   in **within the same temperature band**: `log f = (n·station_band + 15·region_band) / (n + 15)`, where
   `station_band` is the median over the station's past storms in that band, `region_band` the value from
   step 1, and `n` their count. Do not stack the band multiplier on a station's all-weather median: that
   double-counts. (Alyeska: all storms 1.17, but cold 2.01 (n 8), near-freezing 1.18 (n 18), warm 0.63 (n 9).)
3. Use the factor for the lead the market is opened at (the table is for 1–2 days ahead; same day, add ×1.2).

**P4. Line.** Line = `f × F` rounded to whole cm, so the opening price lands near 50%. If the admin prefers a
round line, keep it and let P5 price it.

**P5. Opening odds** = the share of (ensemble member × past storm) pairs whose total reaches the line:
for each member of `ecmwf_ifs025, gfs025, icon_seamless, gem_global` (each model weighted equally,
whatever its member count) and each past storm ratio `e` of the region (its spread around the factor),
the adjusted total is `exp(log f + e) × member_total`. **Clamp to 30–70%**, the program's range. An admin
trade outside 30–70% happens only when the tool's raw fair value is outside that range, moves the price to that
fair value and is logged (A16.2 replaces the earlier "no admin trade until ≥ 20 settled").

**P6. Don't open** (any of): warm band; 4-model mean < 10 cm; station missing an anchor reading in the last
3 mornings (an older gap within 14 days is a warning; A16.1); snow depth within 30 cm of the sensor's maximum
(§20.6 item 16). Last winter's ≥ 90% anchor success is a manual check, not a block (A16.1).

**P7. Learning from our markets.** Each market record keeps: window, station, region, band, `F` and each
model's total, the ensemble's quantiles, `f` and the table version, line, opening price, and later the settled
value. After every settlement, the ratio (settled ÷ `F`, VOID and `F` = 0 excluded) joins that region's and
station's history with the same weight as a past storm. The table is refit monthly, and a region factor
moving more than ±20% in one refit is flagged to the project lead. Our own markets are the best data because they
are exactly the product; history gives the starting point.

**P8. Web copy.** The D53 sentence "Lines are set at X% of the model forecast (models usually overpredict)"
is wrong by the data. Proposed: "Lines are set at X% of the model forecast, from how this station has compared
with the models in past storms."

## 8. The first two markets, priced by this rule (forecasts pulled 2026-12-01 ~14:45Z)

`research/pricing/price_now.py` (P5 with ensembles; the factor overridden to the P3.2 station-band value).

| | Alyeska (SNOTEL 1103), Dec 2 08:00 → Dec 5 08:00 AKST | Kurodake (JMA 12471 Sounkyo), Dec 3 08:00 → Dec 5 08:00 JST |
|---|---|---|
| Models (IFS / GFS / ICON / GEM), cm | 16.4 / 45.9 / 29.9 / 7.3, mean 24.9 | 22.9 / 19.6 / 20.8 / 14.2, mean 19.4 |
| Band (precip-weighted temp) | near-freezing (−0.5 °C; max +1.6 °C; freezing level ~400 m vs station 457 m) | cold (−3.1 °C) |
| Factor | 0.85 (station near-freezing 1.18, n 18, blended with region 0.57) | 1.34 (station cold 2-day 1.42, n 25, blended with pooled) |
| Median expected gain | ≈ 16 cm | ≈ 19 cm (deterministic models alone ≈ 22) |
| ~50% line | 15–16 cm | 19–20 cm |
| 25–35% "big dump" line | 25 cm ≈ 32% | 25 cm ≈ 31% (ensemble) – 50% (deterministic) |
| Interim proposal | 20 cm at 15% → worth ≈ 41% | 10 cm at 40% → worth ≈ 88–99% |
| Rain/warm | not a block; 0–34% of precip (by model) at ≥ +0.5 °C; priced via the band | none |

## 9. Reproduce

`research/pricing/`: `stations.py` (station list), `fetch.py` / `fetch_wteq.py` / `fetch_jma.py` (downloads,
resumable, ~350 JMA pages at 3 s), `build.py` (dataset), `analyze.py`, `analyze2.py` (out-of-sample test),
`analyze3.py` (per-model correction), `analyze4.py` (station vs region), `dataset.csv` (all windows: 2/3/4
days × lead 0/1/2), `results*.md` (full tables). Pure Python standard library.

## 10. Limits

- Two and a bit winters. One station for four of the eight regions. Neighbouring stations are not independent.
- No ensemble history, so P5's ensemble part is tested only through the four deterministic models.
- Forecast-selected windows ≥ 10 cm; small storms and missed storms (forecast none, snow came) are not
  in the sample. They do not matter for opening markets, but they do for "how often do we miss a storm".
- SNOTEL snow water and gauge have their own biases; the (a)/(b) split is relative to the station's own
  instruments.
- Sounkyo hourly history from JMA pages; the JMA live feed's anchor gaps (09:00/10:00 missing, see the
  depth-verify note) were rare in the history pages (1 of 30 storms with no value).

## 11. Opening-odds tool (spec)

> Status: **spec, for review.** Implements the approved rule P1–P8 (§7, 2026-12-01) as an
> off-chain admin tool. No program change, no report change, no settlement change. Forecasts still never
> settle anything (O12 unchanged).

**In plain words**

1. Before a market opens, the admin runs one command. It fetches the four weather models and their
   ensembles for the station and the window, checks that the station has been reporting, and prints:
   the forecast, how warm the storm is, the reality factor it used and where that factor came from, a
   line that should open near 50%, a "big dump" line around 30%, and the opening price for any line the
   admin asks about. It says **OPEN** or **DO NOT OPEN**, and why.
2. Everything it saw and computed is saved in one file. After the market is created, a second command
   copies the important parts into that market's record, so every line and every price can be checked later.
3. After markets settle, a third command adds each result to the history (with the same weight as one
   past storm), refits the table, shows what changed, and flags any region whose factor moved more than 20%.
4. The tool only reads public web data and writes files. It never touches a key, never sends a
   transaction, and never reads the chain.
5. Opening prices always stay between 30% and 70% (the program's own range), as approved.

### 11.1 Files

```
oracle/tools/opening-odds/
  cli.ts          entry: `price | attach | learn | fit`; cliMain(run); exit codes §11.8
  args.ts         flag parsing (§11.2), pure
  maths.ts        lr, median, r1/r2/r4/r6, roundHalfUpBps, P(YES), line search (§11.4), pure
  fit.ts          fit(history) -> factors (§11.5), pure
  factor.ts       factor selection P3 for one pricing (§11.4.4), pure
  openmeteo.ts    URL builders and response validators (§11.6), pure
  station.ts      pure anchor rule, two station readers, station URL builders, gap check (§11.4.7)
  schema.ts       strict validators for pricing file, record block, factors.json, history.json (§11.3)
  price.ts        runPrice(io)      (network + one write)
  attach.ts       runAttach(io)     (no network)
  learn.ts        runLearn(io), runFit(io) (no network)
  data/factors.json   the fitted table (data; = fit(history.json), checked in CI)
  data/history.json   the windows the table is fitted from (data)
oracle/test/unit/pricing/*.test.ts      unit tests (offline; fetch and clock injected)
oracle/test/fixtures/pricing/            recorded Open-Meteo, SNOTEL and JMA bodies; small histories
research/pricing/export_history.py       one-off: dataset.csv -> history.json v1 (provenance only)
```

- Run: `node oracle/tools/opening-odds/cli.ts <command> …` (Node 24 runs `.ts` directly). `oracle/tsconfig.json`
  `include` gains `"tools/**/*.ts"` so typecheck, lint and prettier cover it. Same conventions as the admin tools:
  ESM, `.ts` import extensions, erasable syntax only, strict TS, typescript-eslint strict, prettier.
- **Imports allowed** (static test, PO1): `node:crypto`, `node:fs`, `node:path`; `oracle/src/sources.ts`
  (`loadSources`), `oracle/src/days.ts` (`windowDays`), `oracle/src/parser-id.ts` (`canonical`), and
  from `oracle/src/admin/shared.ts` exactly `readRecordFile, writeJsonAtomic, writeFileAtomic, ensureDir,
  localToInstant, instantToLocal, lockPathFor, cliMain, LocalRecordError, type AdminIo`. Nothing else: no
  `keys.ts`, `cluster.ts`, `config.ts`, `idl.ts`, `solana.ts`, `services/**`, no `@solana/*`.
- The §20.10 phase-2 settlement modules (`oracle/src/depth.ts`, `depth-readers.ts`) do not exist on main yet, so
  `station.ts` ships its own pure anchor rule and two small readers (§11.4.7). **Follow-up:** once the phase-2
  modules land, the tool switches to them and deletes its copies; until then test 14b pins that the two give the
  same anchors on shared vectors (the test is written now against the tool's copy and gains the settlement
  module as a second implementation when it lands).

### 11.2 CLI grammar

Flags are `--name value` pairs or bare flags, in any order. Unknown flag, repeated single flag, missing
value, missing required flag, malformed value → `refused: …`, exit 2 (same tokenizer rules as §18.3).

```
price  --source <id> --window-start "YYYY-MM-DD HH:MM" --window-end "YYYY-MM-DD HH:MM" --records <dir>
       [--line-cm <n>]... [--region <name>|none] [--sources <path>] [--table <path>] [--dry-run]
attach --market <id> --pricing <file> --records <dir> [--dry-run]
learn  --records <dir> --history <path> --table <path> --out-dir <dir> [--dry-run]
fit    --history <path> --out <path>
```

| Flag | Rule |
|---|---|
| `--source` | `^\d+$`, ≤ 65535 |
| `--window-start`, `--window-end` | `^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$`, local wall time in the source's `tz` (`localToInstant`; gap/fold refused) |
| `--line-cm` | repeatable, at most 10, `^[1-9]\d{0,2}$`, 1..300, no duplicates |
| `--region` | `none` or `^[A-Za-z0-9-]{1,32}$`; checked against the table in §11.4.4 |
| `--sources` | default `oracle/sources.yaml` (lock beside it, `lockPathFor`) |
| `--table` | default `oracle/tools/opening-odds/data/factors.json` |
| `--market` | canonical decimal `^(0|[1-9]\d*)$`, ≤ 2^64−1 |
| `--pricing` | a path that resolves to a regular file (not a symlink) directly inside `<records>/pricing/`, whose base name matches the §11.3.1 name pattern |
| `--records` | an existing directory |
| `--out-dir` (learn), `--out` (fit) | must not resolve to the input `--history` / `--table` paths; learn's two output files must not exist yet |
| `--dry-run` | bare; computes and prints everything, writes nothing (no pricing file, no raw bodies, no record, no table) |

There is **no `--now` flag**: the clock is `io.wallNowMs` (tests inject it). A CLI clock would let a pricing
file be back-dated past the attach time check (§11.4.9).

### 11.3 File formats

All JSON written by the tool: `JSON.stringify(v, null, 2) + "\n"`, keys in the order listed here, written with
`writeJsonAtomic`. Numbers are rounded **before** they are used and stored (§11.4.1), so a stored value is
exactly the value that was used. u64/i64 instants are decimal strings, as in §18.6.

#### 11.3.1 Pricing file `<records>/pricing/<name>.json`

`<name>` = `<source_id>-<window_start UTC YYYYMMDDTHHMMZ>-<window_end UTC YYYYMMDDTHHMMZ>-<run_at UTC
YYYYMMDDTHHMMSSZ>`, pattern `^\d{1,5}-\d{8}T\d{4}Z-\d{8}T\d{4}Z-\d{8}T\d{6}Z\.json$`. Built only from validated
integers and instants, never from typed text. An existing file of that name → refused (never overwritten).

```jsonc
{
  "kind": "pow.opening-odds/1",
  "run_at": "2026-12-01T14:45:07Z",          // wall clock, whole seconds (floor)
  "source_id": 410,
  "floor_mm": 20,                            // A18: the source entry depth_floor_mm (absent = 20)
  "station": { "key": "nrcs-snotel:1103:AK:SNTL", "name": "…", "network": "nrcs-snotel",
               "lat": 60.95842, "lon": -149.08858, "elevation_m": 457 },
  "tz": "America/Anchorage",
  "window": { "start_local": "2026-12-02 08:00", "end_local": "2026-12-05 08:00",
              "start": "1796230800", "end": "1796490000", "n_days": 3 },
  "lead_h": 26.25,                            // r2((window.start − run_at) / 3600)
  "table": { "version": 1, "sha256": "<64 hex of the factors.json bytes>", "n_days_table": "3" },
  "forecast": {
    "deterministic": [                         // fixed order ecmwf_ifs025, gfs_seamless, icon_seamless, gem_seamless
      { "model": "ecmwf_ifs025", "snow_mm": 164.0, "precip_mm": 23.4, "t_wet_c": -0.61 }   // t_wet_c null if precip 0
    ],
    "F_mm": 248.8,                             // r1(mean of the 4 snow_mm)
    "T_c": -0.5,                               // r2(mean of the non-null t_wet_c); null if all null
    "band": "mild",                            // from T_c (§11.4.3); null if T_c null
    "ensemble": [                              // fixed order ecmwf_ifs025, gfs025, icon_seamless, gem_global
      { "model": "ecmwf_ifs025", "members_mm": [ /* r1 totals, in response key order */ ], "dropped": 0 }
    ]
  },
  "factor": {
    "region": "AK-coastal",                    // or "none" (pooled)
    "region_from": "table",                    // "table" | "flag"
    "how": "station+region",                   // "station+region" | "region" | "pooled"
    "station_n": 18,                           // station's windows in this band (0 if none)
    "station_band_log": 0.165514,              // null if station_n = 0
    "region_band_log": -0.562119,
    "same_day": false,                          // lead_h < 12 → true and same_day_log added
    "log_f": -0.165228,                        // r6
    "f": 0.8477                                // r4(exp(log_f)), display only
  },
  "residuals": { "from": "pooled", "values": [ /* r6, ascending */ ] },   // from: region name or "pooled"
  "lines": [                                   // ascending line_mm, unique
    { "line_mm": 150, "why": ["nearest_50", "point"],
      "ens": [ { "model": "ecmwf_ifs025", "hits": 1234, "pairs": 4590, "bps": 2688 } ],   // 4 entries
      "det": [ { "model": "ecmwf_ifs025", "hits": 40, "pairs": 90, "bps": 4444 } ],        // 4 entries
      "p_ens_bps": 5012, "p_det_bps": 4870,
      "opening_raw_bps": 5012, "opening_bps": 5012, "clamped": false }
  ],
  "line_scan": [                               // 10 rows: pooled ens, pooled det, then each ens and det model
    { "set": "ens", "model": "pooled", "nearest_50_mm": 150, "band_25_35_mm": [240, 250, 260] }
  ],
  "station_check": {
    "anchors": [ { "local": "2026-11-30 08:00", "at": "1796058000", "mm": 830, "n_valid": 5, "why": null } ],  // newest first
    "held_back_to": null,                      // JMA only: local date of the first 404 going back, else null
    "latest_mm": 830, "max_hs_mm": 4000
  },
  "blocks": [ { "code": "warm", "text": "warm storm: T = +0.80 °C (≥ +0.5 °C)" } ],
  "warnings": [ "lead 64 h: the table is for 1–2 days ahead" ],
  "decision": "open",                          // "open" iff blocks = []
  "responses": [                               // in fetch order
    { "name": "deterministic", "url": "https://api.open-meteo.com/v1/forecast?…", "status": 200,
      "bytes": 51234, "sha256": "<64 hex of the body bytes>" }
  ]
}
```

Raw bodies are kept content-addressed at `<records>/pricing/raw/<sha256>` (write-once; an existing file with
that name is left as is; a symlink there → refused). The pricing file plus the raw bodies make every number
reproducible offline. (No replay command: §11.12.)

#### 11.3.2 Record block `pricing` in `<records>/markets/<id>.json`

Added by `attach` as the record's new last key, like `opening_trade` (§18.8a): `{...record, pricing: block}`.

```jsonc
"pricing": {
  "kind": "pow.opening-odds-attach/1",
  "pricing_file": "pricing/410-20261202T1700Z-20261205T1700Z-20261201T144507Z.json",
  "pricing_sha256": "<64 hex of the pricing file bytes>",
  "floor_mm": 20,                            // A18, = pricing file floor_mm
  "run_at": "2026-12-01T14:45:07Z",
  "lead_h": 26.25,
  "table_version": 1, "table_sha256": "<64 hex>",
  "responses_sha256": ["<64 hex>", "…"],       // = pricing.responses[].sha256, same order
  "station_key": "nrcs-snotel:1103:AK:SNTL", "region": "AK-coastal", "n_days": 3,
  "F_mm": 248.8,
  "models_mm": { "ecmwf_ifs025": 164.0, "gfs_seamless": 459.0, "icon_seamless": 299.0, "gem_seamless": 73.0 },
  "T_c": -0.5, "band": "mild",
  "ensemble_quantiles_mm": [ { "model": "ecmwf_ifs025", "n": 51, "p10": 80.1, "p50": 150.2, "p90": 260.0 } ],
  "factor": { "how": "station+region", "station_n": 18, "region": "AK-coastal", "same_day": false,
              "log_f": -0.165228, "f": 0.8477 },
  "lines": [ { "line_mm": 150, "why": ["nearest_50", "point"], "p_ens_bps": 5012, "p_det_bps": 4870,
               "opening_raw_bps": 5012, "opening_bps": 5012, "clamped": false } ],
  "at_threshold": { "line_mm": 200,          // = record.inputs.threshold_mm
                    "ens": [ /* 4 × {model, hits, pairs, bps} */ ], "det": [ /* 4 × … */ ],
                    "p_ens_bps": 3810, "p_det_bps": 3600,
                    "opening_raw_bps": 3810, "opening_bps": 3810, "clamped": false },
  "market_opening_p_bps": 5000,              // = record.inputs.opening_p_bps (copied, for comparison)
  "decision": "open", "blocks": [],
  "attached_at": "2026-12-01T15:02:11Z"
}
```

Quantiles: nearest rank on the sorted member totals, `sorted[max(1, ceil(p/100 · n)) − 1]` (as the web app).

#### 11.3.3 `history.json`

```jsonc
{
  "format": "pow.pricing-history/1",
  "version": 1,                 // the table version this history produces
  "fitted_on": "2026-12-01",    // UTC date of the fit that made this version
  "rows": [
    { "origin": "research",     // "research" | "market:<market_id>"
      "key": "nrcs-snotel:1103:AK:SNTL", "region": "AK-coastal", "start": "2024-02-03",
      "n_days": 3, "band": "cold", "fc_mean_mm": 123.4, "obs_mm": 150, "partial": false }
      // optional last key "note": plain text, 1..200 characters, no Unicode Cc/Cf/Zl/Zp
  ]
}
```

- `key` `^(nrcs-snotel|jma-amedas):[A-Za-z0-9:]{1,40}$` = `<station.network>:<station.station_id>`; research
  keys: SNOTEL `nrcs-snotel:<triplet>` (e.g. `nrcs-snotel:1103:AK:SNTL`), Sounkyo `jma-amedas:12471` (the
  research read JMA etrn block 1049, the same station). `region` `^[A-Za-z0-9-]{1,32}$` or `none`. `start` the
  local date of the window start. `n_days` 2..4. `band` cold|mild|warm. `fc_mean_mm` r1, 0..20000. `obs_mm`
  integer 0..4000. `partial` true only for an early-YES market (§11.4.10). `note` optional, display and
  provenance only (never used by the fit; part of `history_sha256`).
- **Hand-added rows.** Markets 1 and 2 were priced with `price_now.py` and cannot be attached. Once settled they
  are added by hand as rows with `origin "market:<id>"` and `note "manual: priced by
  research/pricing/price_now.py"`. `learn` keeps a `market:*` row that has a `note` starting `manual:` as is
  (it is not rebuilt from the records and not dropped); if the records also yield a row for that id, refused
  (`market <id> is both hand-added and attached`).
- Rows sorted by `(n_days, key, start, origin)` (string order for strings); a duplicate `(origin, key, start,
  n_days)` → refused. One station key has exactly one region across all rows, else refused.
- **v1 content** (`export_history.py`): every row of `dataset.csv` with `lead == 1`, `obs_mm` present,
  station ≠ Paradise, `n_days` ∈ {2, 3, 4}; `band` from `tw(r)` exactly as `analyze2.py` (mean of the available
  per-model `twet_*`, 0 if none) with the §11.4.3 limits; `fc_mean_mm`, `obs_mm` as in the dataset; `origin
  "research"`, `partial false`, `version 1`, `fitted_on "2026-12-01"`.

#### 11.3.4 `factors.json` (= `fit(history.json)`, never edited by hand)

```jsonc
{
  "format": "pow.pricing-factors/1",
  "version": 1, "fitted_on": "2026-12-01",            // copied from history.json
  "history_sha256": "<sha256 hex of canonical(history)>",   // canonical() from parser-id.ts, UTF-8
  "stations": { "nrcs-snotel:1103:AK:SNTL": { "region": "AK-coastal" } },   // keys sorted
  "tables": {
    "2": { … }, "3": {
      "n": 423,
      "pooled_log": 0.095310,
      "band": { "cold": { "n": 288, "adj_log": 0.104360 }, "mild": { … }, "warm": { … } },
      "regions": { "AK-coastal": { "n": 90, "median_log": -0.328504, "shrunk_log": -0.248461 } },
      "stations": { "nrcs-snotel:1103:AK:SNTL":
                    { "n": 35, "bands": { "cold": { "n": 8, "median_log": 0.698135 }, "mild": { … } } } },
      "residuals": { "pooled": [ /* ascending */ ], "AK-coastal": [ … ] }   // regions with n ≥ 15 only
    }, "4": { … }
  }
}
```

A table key exists only for an `n_days` with at least one row. Region `none` never appears under `regions`
(its rows count in `pooled`, `band` and `stations` only). Bands with no rows are absent from `band` and
`bands`. All `*_log` values r6.

### 11.4 Exact behaviour

#### 11.4.1 Numbers and rounding

- Floats are IEEE doubles. `r1(x) = Math.round(x * 10) / 10`, `r2` with 100, `r4` with 10 000, `r6` with
  10^6 (`Math.round`: half toward +∞). Rounded values are what later steps use.
- `lr(o, f) = Math.log((o + 10) / (f + 10))` (o, f in mm; the +10 mm offset keeps zero gains finite).
- `median(xs)`: sort ascending (numeric); odd n → middle; even n → mean of the two middle values (Python
  `statistics.median`, so the table matches the research). Empty → not called (callers check).
- Probabilities are **exact rationals** `hits / pairs` (integers). `roundHalfUpBps(num, den)` =
  `floor((20000·num + den) / (2·den))` in BigInt. The pooled probability `(1/4)·Σ_m hits_m/pairs_m` is formed as
  one rational with BigInt (`num = Σ hits_m · D/pairs_m`, `den = 4·D`, `D = Π pairs_m`), then rounded once.
  Comparisons of probabilities (nearest 50%, the 25–35% band) use these exact rationals by cross-multiplication.
- Clamp: `opening_bps = min(7000, max(3000, opening_raw_bps))`; `clamped = opening_bps ≠ opening_raw_bps`.

#### 11.4.2 Forecast window and totals (P1)

- `ws = localToInstant(--window-start, tz)`, `we` likewise; `windowDays(source.day, ws, we)` must be non-null
  (both ends on the day boundary); `n_days` = its length, must be 2..4. `ws` and `we` must be whole UTC hours.
  `ws > now`, else refused (the window has started).
- Window hours: every whole UTC hour `t` with `ws < t ≤ we` (an hourly value at `t` covers `(t − 1 h, t]`), so
  `24·n_days` hours except across a DST change. Requests use `start_date` = UTC date of `ws`, `end_date` = UTC
  date of `we`, `timezone=GMT`.
- Deterministic models, fixed order `ecmwf_ifs025, gfs_seamless, icon_seamless, gem_seamless`; for each model and
  each window hour, `snowfall` (cm), `precipitation` (mm) and `temperature_2m` (°C) must be numbers (finite;
  snowfall and precipitation ≥ 0). A null or missing value in any window hour → refused (`forecast incomplete:
  <model>`). Sums run in ascending hour order: `snow_mm = r1(10 · Σ snowfall)`, `precip_mm = r1(Σ precipitation)`.
- `t_wet_c` per model = `r2(Σ p·t / Σ p)` over the window hours with `p > 0`; null when `Σ p = 0`.
- `F_mm = r1((s1 + s2 + s3 + s4) / 4)` of the four `snow_mm`.
- `T_c = r2(mean of the non-null t_wet_c)`; null when all four are null. This is the **mean of the per-model
  precipitation-weighted temperatures**, the same definition the table's bands were computed with
  (`analyze2.py tw()`); not the pooled `Σpt/Σp` across models that `price_now.py` printed.
- Ensembles: one request per model, fixed order `ecmwf_ifs025, gfs025, icon_seamless, gem_global`. Every hourly key
  `snowfall` or `snowfall_member\d{2}` is one member, in response key order. A member with a null or missing value
  in any window hour is dropped (`dropped` counts them); `members_mm` = `r1(10 · Σ snowfall)` per kept member. A
  model with fewer than 10 kept members → refused (`ensemble <model>: only <k> complete members`).

#### 11.4.3 Band (P2)

From `T_c`: `cold` if `T_c < −1.5`; `mild` if `−1.5 ≤ T_c < 0.5`; `warm` if `T_c ≥ 0.5`. `T_c` null → band null
(blocked by `no_precip`, §11.4.8). The history rows carry their band as data; the limits are the same.

#### 11.4.4 Factor (P3)

Let `t = tables[str(n_days)]` (absent → refused `no table for <n>-day windows`), `b` = band (for a warm or null
band the factor is still computed with `b = warm` / `mild` respectively, for display; the market is blocked).

1. **Region.** If the station key is in `stations`: region = its region (`region_from "table"`); a `--region`
   that differs → refused. Else `--region` is required (refused if absent; `region_from "flag"`), and must be
   `none` or a key of `t.regions` (else refused, naming the known regions).
2. **Region-band value** `RB = shrunk_log(region) + adj_log(b)`; for region `none`: `RB = pooled_log + adj_log(b)`.
   `adj_log(b)` = 0 when band `b` has no rows. (`shrunk_log = (n·median_log + 15·pooled_log)/(n + 15)`, §11.5.)
3. **Station within band** (P3.2): if `t.stations[key].bands[b]` exists with `n ≥ 1`:
   `log_f = (n·median_log + 15·RB) / (n + 15)`, `how "station+region"` (or `"pooled"` when region is `none`).
   Otherwise `log_f = RB`, `how "region"` (or `"pooled"`). **The band adjustment is never added to a station
   term** (no stacking).
4. **Lead** (P3.3): if `lead_h < 12`, `log_f += 0.182322` (= r6(ln 1.2)), `same_day true`. If `lead_h > 60`, a
   warning (not a block).
5. `log_f = r6(log_f)`; `f = r4(exp(log_f))`.
6. **Residuals** (P5 spread): `t.residuals[region]` if present (regions with n ≥ 15), else `t.residuals.pooled`.

#### 11.4.5 Probability at a line (P5)

For a line `L` (integer mm) and one model with totals `v_1..v_k` (mm) and residuals `e_1..e_R`:
`hits = #{(i, j) : Math.exp(log_f + e_j) * (v_i + 10) − 10 >= L}`, `pairs = k·R`, evaluated with exactly this
expression and order of operations on the stored (rounded) values.

- `ens[m]`: the model's kept ensemble members. `det[m]`: `k = 1`, `v_1 = snow_mm` of that model.
- `p_ens_bps` = pooled over the 4 ensemble models with **equal weight per model** (whatever the member count);
  `p_det_bps` likewise over the 4 deterministic models. `opening_raw_bps = p_ens_bps` (P5 is ensemble-based);
  `opening_bps` = clamped.
- Monotone: for fixed inputs `hits` is non-increasing in `L`.

#### 11.4.6 Lines (P4)

- Grid: `L = 10·c`, `c = 1..300` (whole cm, 1–300 cm).
- `nearest_50` (per set: pooled ens, pooled det, each of the 8 models): the grid line minimizing `|P − 1/2|`;
  ties → the lower line. `band_25_35`: every grid line with `1/4 ≤ P ≤ 7/20` (inclusive), ascending.
- `point` line (P4): `10 · floor((exp(log_f)·(F_mm + 10) − 10) / 10 + 0.5)`, at least 10 mm.
- `lines[]` = the union of the pooled-ens `nearest_50`, the `point` line and every `--line-cm`·10, ascending,
  unique; `why` lists `"nearest_50"`, `"point"`, `"requested"` in that order where they apply.
- (Superseded by A20.7: the summary now suggests the fair line at 50%, or an unclamped fair-up line.) The
  summary prints the suggested `create-market` inputs for the requested line (or `nearest_50` if none):
  `--threshold-mm <L> --opening-p-bps <opening_bps>`. Because the opening is clamped to 30–70%, no
  `set-opening-price` trade is needed for a tool-priced market.

#### 11.4.7 Station gap check (P6)

P6 as amended by the operator 2026-12-01 (within the approved intent): **every morning anchor of the last 14
days must have a depth** (SNOTEL), or every morning the JMA site still holds (up to 8). Eligible anchors are the
day boundaries `a` of the source (`day.ends_at`, `day.tz`) with `now − 14·24 h ≤ a` and `a + 180 min ≤ now`,
newest first.

**Anchor rule** (`anchorValue(readings, aMs, maxHsMm)`, pure, integers only; exactly §20.3 items 1–2):
a reading is valid if it has a number; `−50 ≤ mm ≤ 0` → `0`; `mm < −50` or `mm > max_hs_mm` → invalid. Take the
valid readings with `a − 120 min ≤ at ≤ a + 120 min` (both ends included); `n` = their count; sort ascending;
`m = v[floor((n − 1) / 2)]` (lower median). Depth `m` if `n ≥ 3` and at least `ceil(n / 2)` readings satisfy
`|v − m| ≤ 100`; else no depth, `why` `few` (`n < 3`) or `spread`. Returns `{mm, n_valid}` or `{why, n_valid}`.

**Readers** (pure; any format violation rejects the whole body):
- `snotelHourlyCsv(text, units, standardOffsetMin)`: lines starting `#` are skipped; the first other line is the
  header and must have exactly two comma-separated columns, the second containing `SNWD`; each further non-empty
  line is `YYYY-MM-DD HH:MM,<value>` with `<value>` empty (missing) or `^-?\d{1,5}(\.\d{1,3})?$`. Times are the
  station's **local standard time** (no DST): `at = local − standardOffsetMin`, where `standardOffsetMin` = the
  smaller of the source `tz`'s UTC offsets on 15 January and 15 July of the reading year (AK: −540). Timestamps
  strictly ascending, on whole hours. Value → mm with exact decimal arithmetic, floored once toward −∞:
  `units: in` → `floor(value × 25.4)`, `units: cm` → `floor(value × 10)` (the source's `units`).
- `jmaAmedasPoint(json)`: a JSON object whose keys are `YYYYMMDDHHmmss` (JST, UTC+9). Only keys with `mm = 00` and
  `ss = 00` are used (10-minute entries ignored). A used key without `snow` is missing; `snow` must be a
  2-element array `[cm, flag]`: `flag === 0` and `cm` a finite number → `mm = floor(cm × 10)` (exact decimal);
  any other flag or `cm === null` → invalid (absent). Anything else in `snow` → the body is rejected.

**Fetching:**
- `nrcs-snotel`: one GET `https://wcc.sc.egov.usda.gov/reportGenerator/view_csv/customSingleStationReport/hourly/start_of_period/<station_id URL-encoded>%7Cid=%22%22%7Cname/-340,0/SNWD::value`
  (last 340 hours = 14 days + the ±2 h of the oldest anchor). `station_id` is the triplet (source 410:
  `1103:AK:SNTL`).
- `jma-amedas`: going back morning by morning from the newest eligible anchor, at most 8 mornings: GET the `09`
  block then the `06` block of that JST date,
  `https://www.jma.go.jp/bosai/amedas/data/point/<station_id>/<YYYYMMDD>_<HH>.json` (`HH` = the 3-hour blocks
  overlapping `a ± 120 min`; for 08:00 these are `06` and `09`), at least 1 s between any two JMA requests.
  **The first 404 stops the walk**: that morning and all older ones are "not held" (not checked, not a gap);
  `held_back_to` records the date. Readings of the two blocks are merged per anchor.
- At least **3** mornings must be checked (JMA: held; SNOTEL: always 13–14); fewer → block `station_gap`
  (`the station site holds only <k> mornings`).
- A failed station request other than the stopping 404 (network, timeout, status, size, a body the reader
  rejects) is **not** a run failure: the anchors it should have served get `mm null`, `why "no_data"`, which
  blocks. Every response is still hashed and listed in `responses`.
- `latest_mm` = the newest anchor with a depth (null if none).

Not automated: P6's "≥ 90% anchor success last winter" is printed as a manual-check line every run, with the
station's windows per band from the factor table as a hint.

#### 11.4.8 Blocks (P6) and decision

Every check is evaluated (not first-fail); `blocks` lists all that apply, in this order:

| code | condition | text |
|---|---|---|
| `warm` | band = warm | `warm storm: T = <T_c signed, 2 dp> °C (≥ +0.5 °C)` |
| `no_precip` | `T_c` null | `no precipitation in any model` |
| `small` | `F_mm < 100` | `forecast <F_mm/10, 1 dp> cm is under 10 cm` |
| `station_gap` | any checked anchor has `mm = null`, or fewer than 3 mornings checked | `station has no depth at <local list> (<why list>)` / `the station site holds only <k> mornings` |
| `near_max` | `latest_mm ≥ max_hs_mm − 300` | `snow depth <latest_mm> mm is within 300 mm of the sensor maximum <max_hs_mm> mm` |

`decision = "open"` iff `blocks` is empty. Blocked runs still compute and write everything (an honest record).

Manual check (printed every run): last winter's ≥ 90% anchor success (§11.4.7).

#### 11.4.9 `attach`

In order; the first failing step refuses (exit 2), nothing written:

1. Read `markets/<id>.json` (`readRecordFile`; missing → `no local record for market <id>`; unreadable →
   `local record unreadable`). `kind` must be `pow.create-market/1`; `inputs.source_id`, `inputs.window_start`,
   `inputs.window_end`, `inputs.threshold_mm`, `inputs.opening_p_bps`, `written_at` present and well-formed.
2. Read and validate the pricing file (§11.3.1 schema, strict: unknown keys refused).
3. **Recompute**: every `lines[]` entry (all `hits`, `pairs`, `bps`, pooled, raw, clamped) from the file's own
   `members_mm`, `snow_mm`, `residuals.values` and `factor.log_f`; any difference → `the pricing file does not
   recompute (line <L>)`.
4. Match: `source_id` equal; `window.start` = `inputs.window_start` and `window.end` = `inputs.window_end`
   (decimal strings); else `the pricing file is for another source or window`.
5. Time order: `run_at ≤ written_at ≤ run_at + 24 h` (both from the files, whole seconds). Pricing after the
   record → `the pricing was made after the market record was written; it cannot be its opening pricing`;
   more than 24 h before → `the pricing is more than 24 h older than the market record`.
6. Compute `at_threshold` at `L = inputs.threshold_mm` (§11.4.5) and build the block (§11.3.2), `attached_at` =
   now.
7. Existing `pricing` key: deep-equal to the new block ignoring `attached_at` → print `already attached
   (identical)`, exit 0, nothing written. Different → refused `the record already has a different pricing
   block`.
8. Print the block summary; warn (not refuse) when `decision` is `do_not_open` (`WARNING: this market was
   opened against a DO NOT OPEN pricing: <codes>`) and when `|at_threshold.opening_bps −
   market_opening_p_bps| > 100`. `--dry-run` stops here. Write `{...record, pricing: block}` with
   `writeJsonAtomic`. No other key of the record changes.

#### 11.4.10 `learn` and `fit`

`fit --history h --out f`: validate `h`, write `fit(h)` (§11.5) to `f`. Used to make v1 and by CI.

`learn`, in order:

1. Validate `--history` and `--table`; `--table` must deep-equal `fit(--history)` (else refused: `the table is
   not the fit of this history`).
2. For every file `markets/<id>.json` with `<id>` canonical decimal, that has a `pricing` block: eligible iff
   `pricing.F_mm ≥ 100` (the history's own population; `F = 0` is a subset) and `settlements/<id>.json` passes
   **all** of these field tests (landed, past the dispute deadline, never disputed):
   - `kind === "pow.settle-manual/1"`; `market_id === "<id>"`; `rules_hash` = the market record's `rules_hash`;
   - `state === "landed"` exactly (`"pending"` or any other value, e.g. one a later dispute tool might write,
     excludes);
   - `tx` a non-empty string;
   - `dispute_deadline` a canonical decimal string (not `null`) with `dispute_deadline ≤ now` (unix seconds);
   - `outcome` exactly `"YES"` or `"NO"`; `value_mm` an integer 0..4000;
   - **no dispute trace:** every top-level key is one of the §18.6 settle-manual keys (`kind cluster program_id
     market market_id state rules_version rules_hash outcome threshold_mm value_mm observed_until nonce days
     series_text raw_data_hash evidence signers fee_payer tx dispute_deadline written_at`). Any other key (for
     example `dispute`, `disputed`, `dispute_tx`, `admin_decision`) excludes the market as `possibly disputed`.
   VOID markets have no settlement record (the keeper voids them), so they never qualify. Every skipped market is
   printed with its reason. A dispute raised after the record was written leaves no trace in this file; the
   project lead reviews the printed list before committing (§11.11). An early YES (`observed_until < inputs.window_end`) is included with `partial true`:
   its `value_mm` is a lower bound that is already at or above the line, which was set near the median, so
   including it moves the median less than dropping it would.
3. Row per eligible market: `origin "market:<id>"`, `key`/`region`/`n_days`/`band` from the block,
   `start` = date part of `inputs.window_start_local`, `fc_mean_mm = F_mm`, `obs_mm = value_mm`. Same weight as
   a research row.
4. New history = the input's `research` rows + its hand-added `manual:` rows + the new market rows (other input
   `market:*` rows are rebuilt from the records each time; one that is no longer eligible is printed as
   `dropped market <id>`). `version` = input + 1,
   `fitted_on` = today (UTC). Validate (one region per station, §11.3.3).
5. New table = `fit(new history)`. Print the diff per `n_days` table: rows added/dropped (market ids), pooled
   and band multipliers old → new, each region's `exp(shrunk_log)` old → new with % change, each station's
   band `n` changes. **`FLAG`** line for every region with `|exp(new − old) − 1| > 0.20` (a new region is
   flagged too). Print the count of learned markets and their Brier score of `at_threshold.p_ens_bps` against
   the outcome (the evidence on how reliable the tails below 30% are; A16.2).
6. `--dry-run` stops here. Else write `<out-dir>/history.json` and `<out-dir>/factors.json`. The project lead reviews
   the diff and commits them as data (the tool never writes into the repo's `data/` or the records).

### 11.5 Fit (exact)

For each `n` ∈ {2, 3, 4} with rows; `x = lr(obs_mm, fc_mean_mm)` per row (unrounded inside the fit):

- `pooled_log = median(x over all rows of n)`.
- `band[b].adj_log = median(x over rows with band b) − pooled_log`, `band[b].n` = their count.
- Region `r` (≠ `none`): `n_r`, `median_log = median(x of r)`, `shrunk_log = (n_r·median_log + 15·pooled_log) /
  (n_r + 15)`.
- Station `s`: `n` = its rows; `bands[b] = {n, median_log = median(x of s in b)}` for bands with rows.
- Residuals: `pooled` = `x − pooled_log` over all rows; region `r` with `n_r ≥ 15`: `x − median_log(r)` over its
  rows; each list r6 and sorted ascending (after rounding).
- Every `*_log` stored r6. `stations` (top level) maps every key to its single region.

This is `analyze2.py` section O (pooled, K = 15, band adjustment vs pooled) per window length, with the
station-within-band blend of P3.2 and the region spread of `price_now.py`. The research Python stays for
provenance; the TS fit is the only source of the table.

### 11.6 Network rules

- Hosts, https only, port 443: `api.open-meteo.com` (deterministic), `ensemble-api.open-meteo.com` (ensemble),
  and the station host pinned by network (`wcc.sc.egov.usda.gov` for `nrcs-snotel`, `www.jma.go.jp` for
  `jma-amedas`), which must also be in the source's `allowed_hosts` (else refused). No other host, ever.
  Open-Meteo is forbidden in `sources.yaml`; that rule is about settlement sources and stays.
- Fetch: `io.fetch` (default global `fetch`), `redirect: "error"`, `AbortSignal.timeout(30_000)`, method GET, no
  cookies, header `User-Agent: pow-markets-opening-odds/1 (non-commercial)`. Requests run one at a time, in the
  order deterministic, 4 ensembles, station (JMA: ≥ 1 s apart, at most 16 requests). No retries (the admin
  reruns).
- Body: read as bytes, at most 8 MiB (more → that request failed), then hashed, then parsed. Status must be 200.
- Deterministic URL: `latitude`, `longitude` (station, as in sources.yaml), `elevation` (station
  `elevation_m`), `hourly=snowfall,precipitation,temperature_2m`, `models=<4 ids>`, `timezone=GMT`,
  `start_date`, `end_date`. Ensemble: the same with `hourly=snowfall`, `models=<one id>`. Query parameter
  order as listed (so URLs and their hashes are stable).
- **Open-Meteo shape** (else refused `malformed <name> response: <what>`): a JSON object; no `error: true`
  (refused `Open-Meteo error: <reason, control characters removed, ≤ 200 chars>`); `utc_offset_seconds === 0`;
  `|elevation − requested| ≤ 1`; `hourly.time` an array of `YYYY-MM-DDTHH:MM` strings, strictly ascending by
  exactly 3600 s, covering every window hour; every needed key present with an array of the same length,
  entries number or null; `hourly_units` gives `cm` for snowfall keys, `mm` for precipitation, `°C` for
  temperature.
- Failures: a forecast request that fails (network, timeout, status, size) → exit 1, nothing written. Station
  failures → `no_data` anchors (§11.4.7).

### 11.7 Refusals (exit 2, one line `refused: …`)

| Step | Message (fragment tested) |
|---|---|
| flags | as §18.3 tokenizer; `--line-cm must be 1..300`, `--line-cm given more than 10 times`, `duplicate --line-cm` |
| sources | loader message (`config: …`) |
| source | `source <id> does not exist`, `source <id> is not DEPTH_GAIN`, `source <id> is retired`, `source <id> has no station` |
| window | `not YYYY-MM-DD HH:MM`, `does not exist or occurs twice`, `the window is not on the source's day boundary`, `no table for <n>-day windows (2–4 only)`, `the window is not on whole UTC hours`, `the window has started` |
| table | `cannot read the table`, `the table is malformed: <what>` |
| region | `--region is required for a station not in the table`, `--region <r> differs from the table's region <t> for this station`, `unknown region <r> (known: …, or none)` |
| hosts | `host <h> is not in allowed_hosts of source <id>` |
| forecast | `malformed <name> response: <what>`, `Open-Meteo error: …`, `forecast incomplete: <model>`, `ensemble <model>: only <k> complete members` |
| output | `pricing file <name> already exists`, `<path> is a symlink` |
| attach | §11.4.9 messages |
| learn/fit | `the history is malformed: <what>`, `station <key> has two regions`, `the table is not the fit of this history`, `output <path> already exists`, `output would overwrite an input` |

### 11.8 Exit codes and output

| Code | `price` | `attach` | `learn` / `fit` |
|---|---|---|---|
| 0 | priced, decision `open` (file written unless dry run) | attached, or identical no-op | done |
| 3 | priced, decision `do_not_open` (file written unless dry run) | – | – |
| 1 | network or file I/O error, nothing written | I/O error | I/O error |
| 2 | refused | refused | refused |

`price` prints plain lines, in this order: `OPEN` or `DO NOT OPEN: <codes>`; station, window (local and UTC),
`n_days`, lead; each model's total cm and `T`; `F`, `T`, band; factor (`f`, how, station n, region, table
version); for each line: `<cm> cm: ensemble <p>% / models <p>% → opening <p>%[ (clamped from <p>%)]`; the
50% and 25–35% lines per set; the checked anchors (one line each, newest first, and `held_back_to` for JMA); block texts; warnings; the manual-check line; the pricing
file path. Percentages printed from bps with two decimals.

### 11.9 Invariants

- **PO1 (no keys, no chain)** The tool's modules import only the §11.1 list; none names `Keypair`, `Connection`,
  `loadKeypairFile`, `RPC_URL`, `sendRawTransaction`, `@solana`. It reads no key file and no `.env`.
- **PO2 (hosts)** Every request goes to one of the three hosts of §11.6, over https, without redirects.
- **PO3 (writes)** `price` writes only `<records>/pricing/<name>.json` and `<records>/pricing/raw/*`; `attach`
  only `<records>/markets/<id>.json`, adding the `pricing` key; `learn` and `fit` only their output paths. Nothing
  under `settlements/`, `evidence/`, `sources.*`, pins or any settlement input (forecasts never settle, O12).
- **PO4 (stored = used)** Every number in a pricing file is the rounded value the later steps used; recomputing
  `lines[]` from the file reproduces it exactly (attach step 3).
- **PO5 (equal model weight)** Each of the 4 ensemble models (and each of the 4 deterministic models) has weight
  1/4, whatever its member count.
- **PO6 (clamp)** Every `opening_bps` is in 3000..7000; `opening_raw_bps` is kept beside it.
- **PO7 (blocks)** `decision = "open"` iff no block applies; all blocks are listed.
- **PO8 (no drift)** `data/factors.json` deep-equals `fit(data/history.json)` (CI test).
- **PO9 (no stacking, P3.2)** A station's own history enters only through its same-band median, blended with the
  region-band value; the band adjustment is applied once, to the region term.
- **PO10 (record)** `attach` never replaces or removes a different `pricing` block and never changes another key.
- **PO11 (order)** An attached pricing was run before the record was written, by at most 24 h.
- **PO12 (learning)** One history row per market id; only landed, never-disputed YES/NO settlements past their
  dispute deadline, with `F ≥ 100`; inputs are never overwritten; a > 20% region move is always flagged.
- **PO13 (names)** File names are built only from validated integers and instants.
- **PO14 (monotone)** For fixed inputs, P(YES) is non-increasing in the line.
- **PO15 (one anchor rule)** The tool's anchor rule is §20.3 exactly (O38 as a function of one set of
  readings); while two implementations exist, they agree on the shared vectors (test 14b).

### 11.10 Tests (`oracle/test/unit/pricing/`)

Hand-computable vectors (all offline; `io.fetch` returns fixture bodies; `io.wallNowMs` fixed):

1. **lr**: `lr(90, 40) = ln 2`; `lr(0, 0) = 0`; `lr(0, 90) = ln 0.1`.
2. **median**: `[3,1,2] → 2`; `[4,1,3,2] → 2.5`.
3. **roundHalfUpBps**: `(1,32) → 313`, `(1,3) → 3333`, `(2,3) → 6667`, `(1,2) → 5000`, `(0,5) → 0`.
4. **Probability, equal weight**: `log_f = 0`, residuals `[0, 1]`; ens models A `[0, 90]`, B `[90]`, C `[0]`, D `[0]`
   (mm). Adjusted totals: v=0 → 0 / 17.18…; v=90 → 90 / 261.83…. `L = 50`: A 2/4, B 2/2, C 0/2, D 0/2 →
   **3750** (member-pooled would be 4000: must not be). `L = 10`: 3/4, 2/2, 1/2, 1/2 → **6875**. `L = 100`:
   1/4, 1/2, 0, 0 → **1875**, opening **3000**, clamped. `L = 270`: 0 → opening 3000. `nearest_50` (pooled ens) =
   **20 mm** (L=10: 0.6875; L=20..90 all 0.375, a tie broken to the lowest line); `band_25_35` = [] (0.375 > 0.35 on 20..90, 0.1875 at 100).
   Rounding boundary: residual `0.693147` (r6 of ln 2), v = 40, L = 90 → adjusted 89.99998 → **not** a hit.
5. **Window hours**: Asia/Tokyo `2026-12-03 08:00`..`2026-12-05 08:00` → hours `2026-12-03T00:00Z` ..
   `2026-12-04T23:00Z`, 48 of them; `2026-12-02T23:00Z` excluded; request dates `2026-12-02`..`2026-12-04`.
   A window on a 30-minute-offset zone → `whole UTC hours` refusal.
6. **T and band**: A p=[2,0,1], t=[−3,5,0] → −2.00; B p=[1], t=[1] → 1.00; C all p=0 → null; D p=[1,1],
   t=[−2,−1] → −1.50. `T_c = −0.83`, mild. Limits: −1.5 → mild, −1.51 → cold, 0.49 → mild, 0.5 → warm. All 4
   null → `no_precip` block.
7. **F**: totals 164.0/459.0/299.0/73.0 → F 248.8; `F = 99.9` → `small`; `100.0` → no block.
8. **Fit vector** (n_days 2): 5 rows R1 (fc 90, obs 190, x = ln 2; 3 of them station s1), 6 rows R2 (fc 90, obs 90,
   x = 0), all cold. `pooled_log = 0`; `adj cold = 0`; R1 `shrunk_log = 5·ln2/20 = 0.173287`; R2 `0`; s1 cold
   `n 3, median ln 2`; s1's `log_f = (3·ln2 + 15·0.173287)/18 = 0.259930` (f 1.2968); an unknown station with
   `--region R1` → `0.173287`; `--region none` → `0`. Residuals: R1 and R2 have n < 15 → only `pooled` = six
   `0` and five `0.693147`.
9. **No stacking**: same as 8 but s1's rows are `mild` and a separate mild band adj ≠ 0: `log_f` uses `RB = shrunk
   + adj_mild` once and s1's mild median unadjusted.
10. **Lead**: lead 11:59 → `+0.182322`, `same_day true`; 12:00 → none; 60:01 → warning.
11. **Research parity** (real `data/` files): table `"3"`: `exp(pooled)` 1.10, AK-coastal `exp(shrunk)` 0.78, cold
    multiplier 1.11, mild 0.74 (2 dp); station 1103 mild `n 18`, `exp(median)` 1.18; Alyeska mild `log_f` → f
    0.85 (2 dp); unknown region cold/mild 1.22/0.81. And `deepEqual(fit(history), factors)` (PO8).
12. **Open-Meteo validation**: fixture OK; each of: missing key, length mismatch, non-hourly step, `utc_offset_seconds
    3600`, wrong unit, elevation off by 2, a string value, `error: true`, body > 8 MiB, status 500, timeout, a
    redirect → the right refusal or exit 1. A null in a deterministic hour → `forecast incomplete`. One
    ensemble member with a null → dropped, counted; 9 kept → refused.
13. **Hosts**: an injected fetch records every URL: only the three hosts; a source whose `allowed_hosts` lacks
    the station host → refused before any request.
14. **Gap check**: SNOTEL: URL ends `/-340,0/SNWD::value`; a 14-day fixture with 5 readings at each anchor → 13–14
    depths, no block; one anchor with only 2 readings → `few`, block `station_gap`. JMA: with 8 held mornings →
    16 requests (`09` then `06` per date, newest first), injected sleep sees ≥ 1 s gaps; a 404 on the 5th morning
    → walk stops, 4 checked, `held_back_to` = that date, no block; a 404 on the 3rd → 2 checked → block `holds
    only 2 mornings`; a 500 on one block → that anchor `no_data`, block, exit 3, file written.
    `latest_mm = max_hs_mm − 300` → `near_max`; `− 301` → none.
14a. **Anchor rule and readers** (the §20.8 median vectors): odd/even n; n = 2 → `few`; 1 of 3 spikes passes; 2 of
    3 → `spread`; readings at exactly `a ± 120 min` included, one minute outside excluded; −50 → 0, −51 invalid;
    `max_hs_mm` valid, +1 invalid. SNOTEL: `1` in → 25 mm, `-0.1` in → −3 mm → 0, empty → missing, header without
    `SNWD` / descending or off-hour time / `1,5` value → body rejected; AK `2026-12-01 08:00` → `17:00Z` in July
    and January alike (standard time). JMA: `[12, 0]` → 120 mm; `[12, 1]` and `[null, 0]` → invalid; a
    `…0810 00` key ignored; `snow: "12"` → body rejected.
14b. **Parity**: a shared vector file `test/fixtures/pricing/anchor-vectors.json` (readings, anchor, max_hs_mm →
    expected `{mm | why, n_valid}`) passes the tool's `anchorValue`; when `oracle/src/depth.ts` lands, the same
    test runs it on the same file (follow-up, §11.1).
15. **End to end `price`**: Alyeska fixture → exit 0, file name pattern, all §11.3.1 keys in order, `responses`
    hashes = sha256 of the fixture bytes, raw files written; same inputs twice with different clocks → two
    files, identical except `run_at`, `lead_h`, name. `--dry-run` → nothing on disk. Existing name → refused.
16. **attach**: record-2 copy + matching pricing → block added, all other keys unchanged (deep-equal); rerun →
    `already attached (identical)`, file bytes unchanged; altered block → refused; source/window mismatch,
    `run_at` 1 s after `written_at`, `written_at − run_at = 24 h` (ok) and `24 h + 1 s` (refused); a pricing file
    with one edited `hits` → `does not recompute`; `--pricing` outside `pricing/`, a symlink, a `..` path →
    refused; `at_threshold` for threshold 200 equals `price` at line 200.
17. **learn**: markets with: no settlement; `state pending`; `state "disputed"`; `tx null`; `dispute_deadline null`
    or in the future (and `= now`, which counts); an extra key `dispute`; outcome YES full window; early YES
    (`partial true`); `F_mm 99.9`; mismatched `rules_hash` → only the eligible ones become rows, each skip printed.
    A hand-added `manual:` row for market 1 is kept unchanged; a `pricing` block on market 1 as well → refused.
    A `note` of 201 characters or with a TAB → history refused. Rerun → same output bytes. A region moved from exp 1.00 to 1.21 → `FLAG`; to 1.20 → no
    flag. Version +1, `fitted_on` = injected date. Outputs equal to inputs → refused.
18. **Static (PO1)**: parse every `oracle/tools/opening-odds/*.ts`; imports ⊆ the §11.1 list; forbidden names absent.
19. **Property (PO14)**: random members/residuals/log_f → `hits(L)` non-increasing over the grid.

### 11.11 Threats

- **Back-dated or edited pricing.** No CLI clock; attach recomputes every line, requires `run_at ≤ written_at ≤
  run_at + 24 h`, and stores the file's sha256. The admin controls the machine's clock: residual risk,
  accepted (the admin is trusted with the market anyway).
- **Edited table.** The record stores the table version and sha256; CI checks `factors = fit(history)`; learn
  refuses a table that is not the fit of its history.
- **Bad or hostile upstream data.** Strict shape checks, fixed hosts, no redirects, size and time limits. The
  worst a wrong forecast can do is a poor opening price inside 30–70%; it has no path into settlement.
- **Learning poisoning.** Only landed settlements past their dispute deadline, one row per market, each with the
  weight of one past storm (1/(n + 15) of a region's pull at most); any settlement record with a field outside the
  settle-manual set is excluded as possibly disputed; the diff and the > 20% flag go to the project lead, who commits the
  new table by hand. Residual: a dispute that leaves no trace in `settlements/<id>.json` is not seen.
- **Second anchor implementation.** Until §20.10 phase 2 lands, the tool's anchor code is a copy of the rule, not
  the settlement code; a divergence could only mis-block or mis-open a market (never settle one). Test 14b and the
  switch-over follow-up close it.
- **Path tricks.** Names derived from integers; `--pricing` confined to `<records>/pricing/`; temp files
  `O_EXCL|O_NOFOLLOW` via `writeFileAtomic`; symlinks refused.
- **Information.** The requests tell Open-Meteo, NRCS and JMA which station and dates are being looked at,
  before a market opens. Public data, no account, no identifying header: accepted.

### 11.12 Out of scope (to §10 / SPEC §9)

Per-model factor correction (tested, no gain, §3); separate tables per lead time beyond the P3.3 ×1.2;
1-day and 5+-day windows; reading model run times (Open-Meteo metadata endpoints); a replay command from saved
raw bodies; automatic monthly refits or committing tables; reading the chain or creating markets; showing
odds on the web app; P6's last-winter ≥ 90% anchor statistic (manual check, §11.4.7); converting the first two
markets' `price_now.py` pricing into a pricing file (they join the history as hand-added rows, §11.3.3).

### 11.13 Resolved (2026-12-01)

1. P6 gap check: every morning anchor of the last 14 days (SNOTEL, one request); JMA every morning still held,
   up to 8, stopping at the first 404; last winter's ≥ 90% stays a printed manual check.
2. Source 410 `station.station_id` is `"1103:AK:SNTL"`.
3. Disputes: only never-disputed, landed settlements past `dispute_deadline` count (exact field test §11.4.10).
4. Markets 1 and 2: added later by hand as history rows with `note "manual: priced by
   research/pricing/price_now.py"`.
5. Attach window 24 h; same-day threshold `lead_h < 12` kept.
6. Known, no action: §8's Kurodake factor 1.34 was blended with pooled-cold (≈ 1.22) rather than P3's
   Hokkaido region-band (≈ 1.27); P3 as specified here gives ≈ 1.36 on the 3-day numbers. T stays the mean of each
   model's own precipitation-weighted temperature; tables stay per window length.

Changelog: pricing.md §11 added (opening-odds tool spec), 2026-12-01; header status line changed to "rule
APPROVED 2026-12-01".

### 11.14 Review amendments (2026-12-01, reviewer + security-auditor; binding, supersedes earlier text where they differ)

**A1. Keyless by construction (PO1 rewritten).** The tool no longer imports `oracle/src/admin/shared.ts` (it loads
`@solana/*` and `services/**` transitively). It ships its own `tools/opening-odds/files.ts`: `readRecordFile`,
`writeJsonAtomic` / `writeFileAtomic` (temp file opened `O_CREAT|O_EXCL|O_NOFOLLOW`, fsync, rename), `ensureDir`,
`localToInstant`, `instantToLocal` (Intl only), `toolMain(run)` (its own CLI wrapper; passes no environment
variables to the tool). From `oracle/src/` it may import only modules whose **full transitive import graph** is
chain-free (`sources.ts`, `days.ts`, `parser-id.ts` if so; otherwise copy what is needed). The PO1 static test walks
the transitive graph from `cli.ts` (static `import`/`export … from` and any `import(`), and fails if it reaches
`@solana/*`, `services/**`, `oracle/src/admin/**`, `keys/`, `signer`, `keyd`, or any package other than `yaml`. It
scans **every** file in `tools/opening-odds/` (any extension) and forbids `require(`, `getBuiltinModule`,
`Function(`, `eval(`.

**A2. The table is pinned.** `price` refuses (`table is not fit(history): <path>`) unless the table it uses is
byte-equal to `fit(history.json)` with the `history.json` in the same directory as the table (default
`data/`). `--table` may name another directory's `factors.json` only under the same rule. The pricing file
records `table_sha256` and `history_sha256`.

**A3. `attach` re-derives, never trusts the file.** Besides §11.4.9 it (a) loads the table whose sha256 equals the
file's `table_sha256` (default `data/factors.json`, or `--table`; else `table <sha> not found`); (b) re-runs the
factor choice and requires the same `log_f`, `f`, residual source and station/region counts; (c) requires each raw
body under `pricing/raw/<sha256>` to exist, hash to its name, and re-parse to the stored per-model totals, members
and T (else `raw body <sha> missing or different`); (d) re-derives F_mm from the 4 totals, the band from T, `f` =
r4(exp(log_f)), `lead_h` from `run_at` and window start, `decision` ⇔ (`blocks` empty), and the file name from the
contents. Any mismatch: `refused: pricing file does not re-derive: <field>` (exit 2).

**A4. `learn` re-derives too.** For each record it re-reads `pricing/<file>` named in the block, requires its
sha256 = the block's `pricing_sha256` and the block = the attach block derived from it; settlement checks add:
`market`, `cluster`, `rules_hash` match the record; `outcome` agrees with `value_mm` vs `threshold_mm` (YES ⇔
value ≥ threshold); `threshold_mm` equals the record's. A failing market is skipped with a printed reason.
`rows added` lists only ids not already in the input history; changed rows are listed separately; a region that
disappears is FLAGged. An early NO (`observed_until` before window end) and a block with band null are skipped
with a reason (documented, tested).

**A5. Lookups.** Every table lookup uses `Object.hasOwn` (or null-prototype objects). Region names `pooled`,
`__proto__`, `constructor`, `prototype` are refused in the table and on `--region`. A region known to the table but
without rows for the window's `n_days` is refused **before any request**: `region <r> has no rows for <n>-day
windows`.

**A6. Writes.** Right before writing, `price` lstat-checks `<records>/pricing` and `pricing/raw` again (not
symlinks, are directories). An existing `raw/<sha>` file must hash to its name (else refused). The final pricing
file is created with `O_EXCL` (link/excl-create), never by a rename over an existing name. `attach` lstat-checks
`<records>/pricing` and `<records>/markets` (not symlinks).

**A7. Plausibility bounds** (Open-Meteo; refused as `forecast implausible: <model>`): hourly snowfall 0..30 cm
(ensemble: −0.1..30, negative members summed as given, §dev-4), hourly precipitation 0..100 mm, temperature
−60..50 °C, window total < 20000 mm; ensemble member count per model 10..80.

**A8. SNOTEL header.** The depth column header must be `SNWD` or `Snow Depth (<u>)` where `<u>` is `in` or `cm`
and equals the source's `units` (else `station body has an unexpected header`).

**A9. Text.** The `small` block text floors F to one decimal (so 99.9 mm prints "9.9 cm"). Block and warning
strings are ASCII, ≤ 200 characters. A programming error (TypeError etc.) exits 1 with `internal error:` (not
`error:`). `fit` refuses an existing `--out` (documented). Test 11's 1.18 reads 1.17 (exact §11.5 fit).

**A10. New messages in §11.7:** `network/units not supported`, `source <id> has no max_hs_mm`, `--records must be an
existing directory`, `--out-dir must be an existing directory`, and those in A2–A8.

New tests (regression): A1 transitive graph (a planted import of `@solana/web3.js` through a helper fails; a
`.js` sibling is scanned; `getBuiltinModule` is caught); A2 a table ≠ fit(history) refused before any request;
A3 an edited `log_f` with consistent lines refused, an edited `run_at`, `decision`, `F_mm`, a missing/edited raw
body each refused; A4 an edited record `F_mm` skipped, an outcome/value mismatch skipped, "rows added" only new;
A5 `--region constructor` / `pooled` refused before any request, missing n_days refused before any request; A6 a
planted raw/<sha> with a wrong body refused, an existing final name not overwritten; A7 each bound; A8 `Snow Depth
(cm)` on an `in` source refused; early-NO and band-null skips.

**A11. Round 2 (2026-12-01, reviewer + security re-check; binding).**
1. `attach` re-derives the **blocks** exactly from the re-derived F, T, band and `station_check` (warm, small,
   no_precip, station_gap, near_max, no_data), and `station_check` itself by re-parsing the station raw bodies
   (`price` stores every station response under `raw/<sha256>` like the forecasts, with its URL) with the §20.3
   anchor rule at the file's `run_at`. It loads sources.yaml and requires `station`, `tz`, `window.start_local`,
   `window.end_local` and every `responses[].url` to equal what `price` builds for `source_id` and that window.
   Any mismatch: `pricing file does not re-derive: <field>`.
2. `learn` re-derives each pricing file the same way (lines, factor, blocks, station check, URLs) with the table
   whose sha256 equals the file's `table_sha256`, found among the `--table` files given (repeatable) and the
   default `data/factors.json`; if none matches, the market is skipped with `table <sha> not available`. It
   lstat-checks `<records>/pricing` (not a symlink). `learn` and `fit` write their outputs with the exclusive
   write (never over an existing name, even under a race).
3. On read (attach and learn), every string copied into a record (`blocks[].code`, `blocks[].text`, `warnings[]`,
   station and anchor text) must be printable ASCII (0x20–0x7E), ≤ 200 characters, and `blocks[].code` one of the
   known codes; else `pricing file does not re-derive: <field>`.
4. Documentation: the attach help says a table refit after a pricing needs `--table <old factors.json>` (the old
   file is in git history).
5. **Residual risk (stated):** raw bodies cannot be authenticated offline. Someone who can write the records
   directory can fetch real responses for a different place and rebuild a consistent file (the URL check in 1
   forces it to be the same lat/lon/elevation and models, which limits this to editing response bodies by hand).
   Closing it fully needs the pricing file's sha256 recorded at price time somewhere the records writer cannot
   edit (out of scope on devnet, where the admin controls the machine; listed for mainnet). Likewise the table is
   pinned to fit(history) beside it, not to the committed git version.
Tests: warm fixture edited to `blocks: []`/`decision: "open"` refused; deleted `station_check.anchors` refused;
`responses[0].url` with another latitude refused; edited `station`/`tz`/window local refused; `learn` with file +
block + `pricing_sha256` edited together skipped; `learn` with an unknown table sha skipped; `<script>` or a
control character in `blocks[].text` or `warnings[]` refused; `learn`/`fit` never overwrite an output created
between the check and the write.

**A12. Settlement anchor rule (2026-12-01, follow-up (c) done; supersedes §11.1's "ships its own pure anchor
rule" and the follow-up paragraph).** Depth phase 2 is on main. `station.ts` now uses the settlement anchor rule
`anchorValue` from `oracle/src/depth.ts` through a thin adapter on its own reading shape (null and non-integer
readings left out; `{mm, used}` → `{mm, n_valid}`, `{none, used}` → `{why, n_valid}`). There is one anchor
rule in the code base. The tool keeps its own SNOTEL/JMA readers, with parity tests against
`oracle/src/depth-readers.ts` on the recorded real bodies (identical readings and anchors). A static test pins
that `station.ts` imports the rule and defines no copy. The §11.11 "second anchor implementation" threat is closed.

**A13. Line labels and station renames (2026-12-01, follow-ups (a) and (b)).**
1. `attach` and `learn` re-derive the **line set**: the lines listed, their order, their `why` labels (`nearest_50`,
   `point`, `requested`, exactly as `price` builds them from the pooled ensemble scan, the point line and the
   requested `--line-cm` values) and `line_scan`. Any difference (a relabelled,
   dropped or added line, or an edited `line_scan`) → `pricing file does not re-derive: lines` (resp.
   `line_scan`). The pricing file gains `requested_mm` (the `--line-cm` values × 10, in the order given, deduplicated; `[]`
   if none), validated against the §11.2 limits; a file without it is refused (`pricing file does not re-derive:
   requested_mm`; no real pricing file predates this).
2. `learn` identifies a station by `key` (`<network>:<station_id>`), `lat`, `lon`, `elevation_m` and `tz`, and no
   longer by `station.name`: a cosmetic rename in sources.yaml does not make earlier markets skip. `attach` (run
   within 24 h of `price`) still compares the name. If `key`, position, elevation or tz changed, `learn` skips
   with the reason `station changed since pricing (pass --sources <old sources.yaml>)`; `learn` accepts
   `--sources`.
Tests: a relabelled `why`, a dropped nearest_50 line, an added line with correct numbers and an edited
`line_scan` are each refused by attach and skipped by learn; an untouched file still attaches; learn with a
sources.yaml where only the station name differs learns the market; with a moved station (lat) it skips with the
reason above, and learns it again with `--sources <old>`.

## 12. Erratum 2026-12-02: SNOTEL data time zone (Rockies stations)

**What was wrong.** NRCS publishes SNOTEL hourly CSV times in each station's fixed `dataTimeZone` (AWDB station
metadata): **UTC−8 for every lower-48 station** in this study, UTC−9 for Alaska. The study read the Utah, Colorado
and Wyoming stations as Mountain standard time (UTC−7), so their 08:00 anchors were taken at 09:00 local and
their observation windows sat 1 h off the forecast windows. Alaska, PNW, Sierra (already UTC−8 = local) and
Sounkyo (JMA) were right; the two live markets (Alyeska, Kurodake) are unaffected. Found by the maintainers of that component.

**Fix.** `research/pricing/build.py` converts SNOTEL times from the station's data time zone to local standard
time; `dataset.csv`, `results*.md` and the tool's `data/history.json` (version 2, 1235 rows, 175 Rockies rows
changed) and `data/factors.json` (refitted with `fit`) are regenerated.

**Corrected numbers** (3-day windows, forecast 1 day ahead; replaces the Rockies rows of §0, §2 and §4):

| | before | corrected | n |
|---|---|---|---|
| All stations, median factor (90% CI) | 1.10 (1.02–1.15) | **1.13 (1.03–1.18)** | 422 |
| Utah (Snowbird, Atwater) | 1.40 | **1.36** (1.25–1.62) | 83 |
| Colorado (Vail, Butte, Wolf Creek) | 1.20 | **1.23** (1.10–1.33) | 50 |
| Wyoming (Phillips Bench) | 1.07 | **1.17** (1.02–1.51) | 30 |
| Stations: Snowbird / Atwater / Vail / Butte / Wolf Creek / Phillips Bench | 1.28 / 1.51 / 0.84 / 1.20 / 1.30 / 1.07 | 1.28 / 1.54 / 0.88 / 1.20 / 1.29 / 1.17 | |
| Shrunk region factors UT / CO / WY (all temps) | 1.33 / 1.16 / 1.08 | 1.31 / 1.19 / 1.14 | |
| Pooled (shrunk input), band multipliers cold / mild / warm | 1.10, ×1.11 / ×0.74 / ×0.29 | 1.12, ×1.10 / ×0.74 / ×0.32 | |
| Snow water (a) UT / CO / WY; depth per water (b) | 1.74 / 1.30 / 1.27; 6.5 / 7.0 / 6.4 | 1.74 / 1.36 / 1.19; 6.5 / 7.3 / 6.3 | |
| Out-of-sample Brier: fixed 0.6 / point factor / with spread | 0.375 / 0.244 / 0.224 | 0.378 / 0.245 / 0.224 | |

Conclusions unchanged: the models are not generally too wet (pooled 1.13); the Rockies, Sierra and Hokkaido run
above 1, the Alaska coast and warm storms below; a flat 0.6 is worse than a coin flip; the factor must carry
the spread of past storms. The tool's own SNOTEL reader switches to `station.data_tz` in a follow-up commit,
once the oracle's sources change is on main.

**A14. SNOTEL data time zone (2026-12-02; follows main 5f29ac2).** SNOTEL CSV times are in the station's NRCS
`dataTimeZone`, given in sources.yaml as `station.data_tz` (`Etc/GMT±n`, required for `nrcs-snotel` DEPTH_GAIN
sources by the loader). The tool's SNOTEL reader converts row times with the offset of `station.data_tz` (e.g.
`Etc/GMT+8` = UTC−8), never with the standard offset of `day.tz`. Anchors stay at `day.ends_at` in `day.tz`, so for a
Utah station (`day.tz` America/Denver, `data_tz` Etc/GMT+8) the 08:00 MST anchor is the CSV's 07:00 row. `attach`
and `learn` replay the station check the same way. JMA is unchanged (JST keys).
Tests: Utah-like fixture source: the CSV 07:00 row is the 08:00 anchor, and a reading at CSV 09:00 is outside a
06:00–10:00 MST window only where expected; Alaska (`Etc/GMT+9`) unchanged; parity with
`oracle/src/depth-readers.ts snotelHourlyCsv(text, dataTz, {stationId})` on the real SNOTEL fixture and on the
Utah-like fixture; attach replays with data_tz (a pricing made with the wrong offset does not re-derive).

**A15. One-day windows (2026-12-03: 24 h markets, one measuring day 08:00 → 08:00 local).**
1. The research build adds 1-day storm windows (same method: forecast-selected, 4-model mean ≥ 10 cm, largest
   first, not overlapping, lead 1 day). `history.json` **version 3** (`fitted_on` 2026-12-03) = v2's 1235 rows
   unchanged + 304 one-day rows (1539). `n_days` is 1..4 everywhere (history rows, `factors.json` tables "1".."4",
   validators, `fit`, `learn`).
2. `price` accepts a window of exactly 1 measuring day (it previously refused anything but 2–4) and uses table "1";
   everything else (bands, station blend K = 15, residual spread, clamps, blocks incl. "forecast under 10 cm",
   station check over the last 14 mornings) is unchanged. `attach` and `learn` accept 1-day pricing files.
3. One-day factors (for the record; the table is the fit): pooled 1.10 (90% CI 1.01–1.19, n 304) vs 2-day
   1.16 (1.08–1.22, n 401); a single day is noisier (typical miss ×/÷ 1.61 vs 1.48; zero gain 8% vs 6%); band
   multipliers cold ×1.18, mild ×0.78, warm ×0.37 (2-day ×1.12 / ×0.76 / ×0.35). Hokkaido has only 4 one-day rows,
   so its 1-day factor is mostly the pooled value (shrunk 1.24).
Tests: a 1-day window is priced with table "1" (independently computed parity numbers for pooled, a region and a
band on data/history.json v3); a 0-day and a 5-day window are refused; history validator accepts `n_days` 1 and
refuses 0 and 5; `fit` emits table "1"; a 1-day pricing file attaches and is learned; PO8 holds for v3.

**A16. Gap rule, opening-price wording, create-market check (2026-12-03; independent rule audit).**
1. **Gap rule (P6), decision recorded.** Snow under 10 cm is not worth a market, so the **`small` block (4-model mean under 10 cm) stays a
   block for every window length, 1-day included.** Gap rule refined 2026-12-03: a morning anchor without a depth **in the last 3 mornings** blocks (`station_gap`, it
   predicts a failed anchor in the market); a missing anchor **4–14 mornings back** is a warning only
   (`station_gap_old: <n> of the 4-14 day mornings had no depth (<dates>)`, ASCII, ≤ 200 characters); fewer than 3
   mornings checked still blocks (`no_data`). `attach` and `learn` re-derive blocks and warnings with this rule.
   Last winter's ≥ 90% anchor success is a **manual check** (printed every run), not a block; §5 and P6 are read
   with that meaning.
2. **Opening price (P5) wording, replaces "no admin trade … until ≥ 20 settled".** The opening price comes from
   this tool (the pricing step sets odds; the operator runs the tools). A market
   opens at the tool's clamped price (30–70 %) at its line, which `create-market` enforces (A16.3). An admin trade
   outside 30–70 % (`set-opening-price`, docs/oracle.md §18.8a, 1–99 %) happens only when the tool's **raw** fair
   value at that line is outside 30–70 %; it moves the price to that fair value (never beyond) and is logged in the
   market record. The out-of-sample evidence that the tails below ~30 % are less reliable (§6) stays a caution
   to read with every such trade; `learn` prints the Brier score of the tails as settled markets accumulate.
3. **`create-check.ts` (new, for `create-market --pricing <file>`).** Export
   `checkPricingForCreate(inp: {pricingPath, recordsDir, sourcesPath?, tablePaths?: string[]}, want: {sourceId,
   windowStart, windowEnd /* unix s */, thresholdMm, openingPBps, nowMs /* chain time */})` → `{ok: true, block,
   pricingSha256} | {ok: false, reason}`. It never throws for bad input (returns `ok: false` with an ASCII
   reason ≤ 200 characters). It performs exactly `attach`'s checks (file location, name, schema, raw bodies,
   table by sha, sources, station check replay, lines, blocks; A3, A11, A13, A14) and in addition requires:
   `decision` OPEN; `source_id`, `window` equal to `want`; `thresholdMm` ∈ the file's `requested_mm`;
   `openingPBps` = the file's clamped opening at that line; `nowMs − run_at ≤ 24 h` and `run_at ≤ nowMs`.
   `block` = what `attach` writes, plus `pricing_sha256`, `table_sha256`, `run_utc`, `line_mm`, `opening_p_bps`,
   `decision` (field names fixed; the oracle stores `block` verbatim as the record's `pricing`). **Import closure:**
   `create-check.ts` and everything it imports transitively must be network-free and keyless: the admin static
   rules apply (no module named fetch/archive/adapter/snapshot(s)/pins/settle, no undici/node-fetch/axios/got, no
   `fetch(` / `globalThis.fetch(` call, no `@solana/*`, no `services/**`, no key/signer/keyd/inbox modules); pure
   parts of `attach.ts`/`price.ts` move to a shared module if needed. `attach` keeps working for old markets.
   eccc-swob sources are not supported yet (`ok: false`, `network not supported`; the oracle's
   `--owner-exception` covers them). A pricing file made before A16 with a gap 4–14 mornings back carried a
   `station_gap` block that is now a warning, so it no longer re-derives in `attach`/`learn`; no such file exists.
Tests: gap in the last 3 mornings blocks, gap only 4–14 mornings back warns (text, ASCII) and still OPEN; under
10 cm blocks for n_days 1; create-check: a genuine OPEN file passes and returns the block with the six fields;
each of wrong source, window, threshold not requested, opening ≠ clamped, decision DO NOT OPEN, stale (> 24 h),
future run_at, edited file (any attach re-derivation failure) → `ok: false`; never throws on garbage input;
static: the transitive closure of `create-check.ts` obeys the admin import rules.

**A17. create-check hardening (2026-12-03, security audit of A16).**
1. A table found by `table_sha256` among `tablePaths` must also pass the A2 pin (byte-equal to `fit(history.json)`
   beside it); else `ok: false`, `table is not fit(history): <path>`. (Attach and learn get the same rule.)
2. Every path the check opens (pricing file, raw bodies, tables, histories, sources) must be a regular file
   (lstat, not a symlink, not a FIFO/device); else `ok: false`, `not a regular file: <name>`.
3. **One pricing, one market:** if any `<records>/markets/*.json` already holds a `pricing` block with the same
   `pricing_sha256`, `ok: false`, `pricing already used by market <id>`. (A record that cannot be read is skipped
   with its name in the reason only if it is the one that matches; unreadable others are ignored.)
Tests: a self-made history + table passed in `tablePaths` with a matching sha → refused; a FIFO or a symlinked
table → refused without hanging; a pricing file already attached to market 7 → refused for a second market;
the genuine case still passes.
4. **Canonical bytes and reuse by name** (security re-check). A pricing file is accepted (create-check, attach,
   learn) only if its bytes equal the tool's own serialisation of its parsed content (`JSON.stringify(v, null, 2)
   + "\n"`, as `price` writes it); else `pricing file is not in canonical form`. The reuse check of A17.3 matches
   a record whose `pricing` block has the same `pricing_sha256` **or** the same `pricing_file` name. Tests: after
   market 7 holds a file, the same file with an added trailing newline and the same file minified are refused
   (canonical form), and a byte-identical copy under the same name is refused (already used).
5. **Reuse by forecast responses** (security re-check). The A17.3 reuse check also refuses (`pricing already used
   by market <id>`) when any market record's `pricing` block shares **any forecast response sha256** (deterministic
   or ensemble) with the file. A genuine new pricing run fetches new bodies; one that returns byte-identical
   forecast bodies (same model runs, same station and window) would open a duplicate market on the same storm,
   which is refused on purpose. If the block does not yet list the response hashes, it gains `responses_sha256`
   (the file's forecast responses, in file order). Tests: after market 7 holds a pricing, a copy with `run_at`
   +1 s and the name renamed to match is refused; a genuinely different pricing (other window) passes.

**A18. The daily floor of rules v4.1 (2026-12-03, docs/oracle.md §20.17).** New markets count a day's rise from
10 mm (`depth_floor_mm: 10` on the source entry; absent = 20 = rules v4). The pricing records which floor a market
uses; the table is **not** refitted.
1. **Effect on the table (measured, documented).** The research history rebuilt with a 10 mm floor
   (`research/pricing/build.py` with the floor at 10, same anchors and windows): 13 of 1,581 storm windows change,
   all at JMA Sounkyo (whole-cm depth), each by +10 or +20 mm. SNOTEL depth comes in whole inches (25.4 mm), so
   every non-zero SNOTEL rise passes both floors and no SNOTEL window changes. `fit` on that history: table "1"
   (24 h) is identical apart from `history_sha256`; tables "2"–"4" keep every region factor; the one station factor
   that moves is Sounkyo cold, 4 days (log 0.035 → 0.047, ×1.012); a few pooled and Hokkaido residual quantiles move
   by at most 0.1 in log. That is far inside the typical miss (×/÷ 1.6), so the table stays fitted on 20 mm gains.
   A station that reports finer than 10 mm (e.g. a sensor in mm) would gain more from the lower floor on quiet
   days; when such a station is priced, the pricing maintainer measures it before trusting the table there.
2. **`price`** reads the source entry's `depth_floor_mm` (absent → 20) and writes it as the pricing file's
   top-level `floor_mm` (10 or 20), right after `source_id`. The schema requires it (no pricing file made by the
   tool exists yet, so there is no older form to accept).
3. **`attach` and `create-check`** re-derive `floor_mm` from the source entry as they re-derive `data_tz`; a
   mismatch fails re-derivation (`floor_mm`). The attach block (and so the create-check block) carries `floor_mm`, right after
   `pricing_sha256`. In `learn`, a floor that differs from the sources file gives the "changed since pricing (pass
   --sources <old sources.yaml>)" reason, as station and tz do. **For the create-market wiring:** create-check must
   get the same sources file that create-market builds the rules text from (else a 20 mm pricing could re-derive
   against another sources copy and open a 10 mm market).
4. **`learn`** reads the block's `floor_mm` (always 10 or 20: the block must re-derive from its pricing file, so a block
   without it is skipped as malformed). A learned row from a 10 mm
   market gets `floor_mm: 10`; a 20 mm row has no `floor_mm` key, so the research rows and their bytes are unchanged
   and `factors.json` stays `fit(history.json)` byte for byte. The history schema accepts an optional `floor_mm`
   whose only allowed value is 10. `fit` ignores it (item 1).
Tests: a 10 mm source writes `floor_mm: 10`, a source without the key writes 20, a source with 20 writes 20; the
pricing schema refuses a file without `floor_mm` or with any other value; attach and create-check refuse a file
whose `floor_mm` differs from the source entry, and their block carries it; learn adds `floor_mm: 10` to a row
from a 10 mm market and no key for a 20 mm market; the history schema refuses `floor_mm: 20` or any other value;
`fit` gives the same table with and without `floor_mm: 10` on a row.

**A19. `learn` reads the settled result from the chain (2026-12-03: the table learns from every
settlement, automatic or by hand).** Automatic settlements (docs/oracle.md §20.15b) leave no admin settlement record:
the keeper proposes and finalises, and the checkers' series stay in their private state. The settled total and how
far it reaches are on the Market account (SPEC.md §5.2, §6.1), so `learn` takes them from there for every market; a
settle-manual record, when there is one, becomes a cross-check.
1. **Inputs and reading.** `learn` gains `--config <admin config>` and `--idl <idl>` (as the other admin tools; RPC URL
   from `RPC_URL`). `config.cluster` must be `devnet` or `mainnet-beta` (a `localnet` config is refused: a
   local validator can hold forged accounts). Before reading, `assertAllowedCluster` (services/common/src/cluster.ts)
   must pass for `config.cluster`. It reads the Market account only for priced records whose `cluster` equals `config.cluster`, whose file
   id is at most 2^64 − 1 and equals the record's `market_id`, and whose `market` is the PDA of that id under
   `config.programId` (others are skipped with their reason, unread), at that address with
   `getMultipleAccountsInfo` (≤ 100 per call) at **`finalized`** commitment through `Connection` from
   services/common/src/solana.ts, decoding with `createCoder(loadIdl(idl, config.programId)).decodeMarket` (checks the
   discriminator). Read-only: no key, no transaction; `--dry-run` reads too. A missing `RPC_URL`, a cluster check
   failure or any RPC error refuses the whole run (exit 2, nothing written; the error text printed is the
   HTTP status or error class only, never the response body or URL); a reader reply of the wrong length refuses
   too; an account that does not exist (null) is a
   per-market skip (`no market account on chain`). A Market account is never closed, so when a
   market already learned in the input history (`market:<id>`) is now missing or not this program's, the run is
   refused (`a learned market vanished from the chain: <id>`), not silently dropped. A learned row whose market
   record no longer has a priced, readable record is not read and is dropped with a `dropped market <id>` line, as
   before A19 (hand-added `manual:` rows are kept as they are).
2. **A market is learned only when all hold**, else it is skipped with the named reason:
   - the record's `cluster` equals `config.cluster` (`market record is for another cluster`);
   - the account is owned by `config.programId`, decodes, and its address equals the PDA
     `["market", market_id u64 LE]` of the record's `market_id` (`not this program's market account`);
   - `market_id`, `source_id`, `threshold_mm` (whole mm), `window_start`, `window_end` (unix seconds; the record's
     decimal strings compared as integers), `rules_hash` (32 bytes vs the record's lowercase hex) equal the record's,
     and `metric` is `HnSum` (`the chain market differs from the record: <field>`). A record priced before a failed or
     retried create that points at another market id is caught here;
   - `status` is `Finalized` (`not finalized`);
   - `outcome` is not `Void` (`void (resolves 50/50: each YES and NO share pays 50¢)`), and `outcome` equals
     `report_outcome` (`overturned by ruling`);
   - not disputed: `disputed_at = 0` and `disputer` is the default key, else skipped (`disputed; value not ruled on`)
     whatever records exist. A ruling upholds or changes the outcome only, never the value, and a settle-manual
     record is written before any dispute, so nothing can confirm a disputed value (review 2026-12-03);
   - `report_value_mm` is 0..4000 (4 days × the 1000 mm daily cap of §20, the history schema's bound) and
     `report_value_mm ≥ threshold_mm` exactly when the outcome is Yes;
   - `window_start < report_observed_until ≤ window_end`, and `report_observed_until = window_end` for a No
     (`observed_until outside the window`).
   The row: `obs_mm = report_value_mm`, `partial = report_observed_until < window_end` (an early Yes stops counting at
   the day the line was reached; a Yes reached on the last day is the full total), the rest from the pricing block as
   today (A18: `floor_mm`). The learned probability is the tool's `p_ens_bps` from the pricing block (the model
   forecast), not the on-chain `opening_p_bps`; the chain price is not used.
3. **Settle-manual record, when present** (`<records>/settlements/<id>.json`, kind `pow.settle-manual/1`): it must
   agree with the chain (`kind`, `market_id`, `state` landed, same `market`, `cluster`, `rules_hash`, `outcome`, `value_mm`,
   `observed_until`, and `raw_data_hash` = `report_raw_data_hash`), else the market is skipped (`the settlement
   record differs from the chain: <field>`). Its absence is not a reason to skip. The old record-only checks (dispute
   deadline, `tx`, keys outside the settle-manual set) are replaced by the chain checks of item 2. Records of an
   earlier program id or a reset devnet are skipped (no account, or not this program's); no market was learned that
   way before A19, so nothing is lost.
4. **Import closure.** `learn` may import services/common `config.ts`, `idl.ts`, `cluster.ts`, `solana.ts` and
   `types.ts`. Static test: the repo-local transitive closure of `learn.ts` contains no `services/common/src/keys.ts`,
   nothing under `keys/`, and no keyd, signer or inbox module; `learn.ts` and the tool's own files do not reference
   `Keypair`, `AnchorProvider`, `Wallet`/`NodeWallet`, `sendTransaction` or `signTransaction`. `create-check.ts`'s
   closure is unchanged (still network-free). The chain read goes through an injected reader on `ToolIo`
   (`readMarkets(addresses) → Promise<({owner, data} | null)[]>`: base58 owner and the account bytes, so the owner
   check of item 2 can run; plus `assertCluster(configCluster)`) so tests use account bytes
   built with the real IDL encoder and no network.
5. **Output text** gives each skipped market's reason; a summary line counts learned rows as `auto` (no settle-manual
   record) or `hand` (one that agrees).
Tests: an auto-settled market (no settlement record) is learned with obs and partial from the account; a Yes with
`report_observed_until` before the window end gives `partial: true`, one at the window end `partial: false`; skipped,
each with its reason: a no-data void (`report_outcome` null, outcome Void), a stale-dispute void, an overturned
outcome, an upheld dispute without a record, a status other than Finalized, a wrong owner, an address that is not the
PDA, another `rules_hash`, `market_id`, threshold, window or source, a value that disagrees with the outcome, a Yes
with `observed_until` after the window end, a No observed early, a record cluster other than `config.cluster`; an upheld dispute is skipped even with an agreeing settle-manual record; a localnet config is refused; a
file id over 2^64 − 1, a record market that is not the PDA, or another cluster is skipped unread; a learned market
that vanished refuses the run; RPC error bodies are not printed; more than 100 addresses are batched; a reader
reply of the wrong length refuses; record `kind`, `market_id` and `observed_until` mismatches are skipped; a settle-manual record that disagrees with the chain
is skipped, one that agrees is learned once (counted `hand`); a null account is a skip; a reader error or a failing
cluster check refuses the run and writes nothing; static: the closure rule of item 4 and `create-check`'s unchanged
closure.
6. **Erratum to §11 / PO1 / PO12 / §11.4.10 step 2:** PO12, §11.4.10 step 2 and the residual-risk text that
   describe learning from settle-manual records only are replaced by items 2–3 (chain first; record optional;
   disputed markets never). The services modules are loaded by `learn` only, through a dynamic `import()` of a
   learn-only module, so the static import closure of `cli.ts` (and so of `price`, `attach`, `fit`) has none of
   them; `fit` lives outside `learn.ts`. The allowed modules are exactly the static closure of the five named
   ones (an explicit allowlist in the static test). `learn` (only `learn`) now reads the chain, read-only, through the modules of item 4;
   §11's "never reads the chain" and PO1's ban on services modules, `Connection` and `RPC_URL` apply to every other
   part of the tool (create-check, price, attach, fit) and to `learn` except for those modules.
Changelog: A19 added 2026-12-03 (learn reads the chain; architect review folded in).

**A20. Default opening 50/50 at the fair line ** A market
opens at 50% with its line at the model's median for the window ("fair line"), on a round step. Model-priced
percentages are used only when the station's one market is set at a higher line instead ("bigger dump"). Every do-not-open
rule stays (A16, warm, under 10 cm forecast, gaps, data).
1. **Station step grid** (`lineGrid(units)` → `{grid, lines: [{line_mm, label}]}`):
   Chosen by the source entry's `units` (sources.yaml), not by network.
   - `units: in` (e.g. SNOTEL; depth read as `floor(inches × 25.4)` mm, so an N-inch gain can settle as
     N×25.4 ± 1 mm per counted day): "N inches or more" is the threshold `floor((2N − 1) · 127 / 10)` mm (integer
     form of `floor((N − 0.5) × 25.4)`; never a whole number, so no ties), N = 1..118 (1 in → 12, 10 in → 241,
     118 in → 2984 mm). With per-day errors of at most ±1 mm, every whole-inch total stays on its side of the line
     for windows of up to 11 counted days; the tool's windows are 1–4 days (n_days ≤ 4). Labels assume whole-inch
     data (SNOTEL SNWD); a fractional total of 9.5–9.99 in is YES on the "10 in" line, as its threshold says. The
     rules text shows the mm value. Label `N in (X.X cm)`, X.X = the threshold mm / 10 (e.g. `10 in (24.1 cm)`).
   - every other unit (cm or finer): `50·k` mm, k = 1..60 (5 cm steps up to 300 cm; whole-cm totals land exactly on
     a line, which is YES by `≥`). Label `K cm`.
2. **Fair line** = the grid line whose pooled-ensemble P (`p_ens_bps`, the P the opening already uses, §11.4.5) is
   nearest 1/2: compare `|P − 1/2|` in exact rationals as `scanLines` does; a tie (equal distance, including a flat
   run of equal P) → the lowest such line (its P ≥ 1/2, a slight YES lean, accepted). **Fair-up lines** = the next 4 grid lines
   above it (fewer near the top of the grid; none when the fair line is the last grid line). All 5 join `lines[]` with `why` `"fair"` / `"fair_up"`, and so do the existing `nearest_50`, `point`
   and `requested` lines. A line that is several kinds is one entry whose `why` lists each, in the
   order `nearest_50, point, requested, fair, fair_up`. The pricing file gains the
   top-level `fair` = `{ "line_mm", "label", "grid": "inch" | "5cm", "p_raw_bps" }` after `lines`.
3. **New blocks** (decision DO NOT OPEN, ASCII ≤ 200 characters as A9; appended after the existing blocks in
   this order):
   - `fair_line_off`: the fair line's exact pooled P is under 2/5 or over 3/5 (the step is too coarse around the
     median to open fairly at 50%; P = 2/5 or 3/5 exactly is allowed). A median above the top of the grid gives
     this block when P at the top line is over 3/5; between 1/2 and 3/5 the top line is the fair line, unblocked;
   - `fair_line_under_10cm`: the fair line is under 100 mm (e.g. 3 in = 63 mm and 4 in = 88 mm are blocked; the
     first inch line that can open is 5 in = 114 mm). This is the "no markets under 10 cm" rule,
     applied to the line as well as the forecast.
   `low_confidence` (display only) is still set from model disagreement, independently of these blocks.
4. **Opening price per line:** at the fair line the opening is exactly 5000 bps; at a fair-up line it is that line's
   clamped model `opening_bps` (30–70%, as the approved rule of §7 does today).
   A station has **one** market per storm (rule, SPEC §6.5: never two open markets on one station or within
   15 km). Its line is either the fair line at 50% (the default) or, chosen instead of it, a fair-up line at the
   model's price (a "bigger dump" market), only when that price is inside 30–70% unclamped (a clamped fair-up
   line cannot open: `the model price at this line is outside 30-70%`). Never both. Every `lines[]` entry, the fair line included, keeps its model numbers (`opening_bps` clamped); the 50% is a
   create-check/attach rule, not a stored value. Other lines (`nearest_50`, `point`, `requested`) are information
   only and cannot open a market.
5. **create-check (A16.3 changed; replaces its "threshold ∈ `requested_mm`" rule):** `thresholdMm` must be the fair line with `openingPBps = 5000`, or a fair-up line
   with `openingPBps` = its `opening_bps`; else `ok: false` with `line is not the fair line or above it` or
   `the opening price is not <n> bps at this line`. The returned block gains `opening_rule`: `"fair_50"` or
   `"model"`. The other A16/A17/A18 requirements are unchanged.
6. **attach:** the "differs by more than 1 point" warning compares the market's opening with 5000 at the fair line
   and with `opening_bps` elsewhere. The block gains `opening_rule` as in item 5: `"fair_50"` at the fair line,
   `"model"` at a fair-up line, `"other"` for any other line (a `nearest_50`, `point` or `requested` line of an A20 file). A pricing file made
   before A20 (no `fair`) no longer parses; none was ever attached (checked 2026-12-03: no market record holds a
   `pricing` block; only throwaway smoke files exist).
7. **Summary text** (price): first `Fair line: <label> (<mm> mm): model <p>% -> open at 50%` and the
   `create-market` inputs `--threshold-mm <mm> --opening-p-bps 5000`; then `Bigger dump lines:` with each fair-up
   line's label, model % and clamped opening, and its inputs. `--line-cm` stays optional (information).
8. **learn:** unchanged (pre-A20 pricing files: see item 6). Rows still use `p_ens_bps` at the market's line for the Brier text, so a 50/50 market
   still measures the model.
Tests: snotel grid (1 in → 12 mm, 10 in → 241 mm, 118 in) and cm grid (50..3000); the fair line is the grid line
nearest P = 1/2 with ties lower; fair-up = the next 4 grid lines (fewer at the top of the grid); `fair` written
after `lines`; `why` order; the `fair_line_off` block at 39.99% and 60.01%, none at 40.00% and 60.00%;
`fair_line_under_10cm` for 3 in (63 mm) and 4 in (88 mm), none for 5 in (114 mm);
the grid follows the source's `units` (an `in` source not on SNOTEL uses the inch grid, a `cm` source the cm grid);
the integer inch form equals the float form for N = 1..118; N-inch totals built from k one- and two-inch days
(k = 1..4) with the real oracle conversion land at or above the N line and N−1 totals below it; a median above
300 cm gives `fair_line_off` and no fair-up lines; the guard at exactly P = 2/5 and 3/5 (no block) with member
counts that are not decimal-friendly; a flat-P tie picks the lowest line; a line both `nearest_50` and `fair` is
one entry; create-check: the fair line at 5000 passes (`opening_rule`
`fair_50`), the fair line at its model %≠50 refused, a fair-up line at its clamped opening passes (`model`), a
fair-up line at 5000 refused, a nearest_50 / point / requested line that is not fair or fair-up refused, a line
below the fair line refused; the attach warning and `opening_rule` for each kind; schema: a file missing `fair`,
with two `fair` lines, or with `fair.line_mm` not matching the line tagged `fair` is refused (re-derivation).

**A21. Network `nwac` (for the PNW pricing of Dec 6).** NWAC telemetry stations
(docs/oracle.md §20.18; sources 412 Baker Heather Meadows, 413 Crystal Green Valley, 414 Stevens Grace Lakes) are
priced like SNOTEL: hourly depth in whole inches (`units: in`, so the A20 inch grid), DEPTH_GAIN, the entry's
floor (A18; 10 mm), 08:00 local anchors.
1. **Station key** `nwac:<nwac_id>` (`STATION_KEY_RE` gains `nwac`). No NWAC station is in the history, so the region
   comes from `--region` (A2/§11.4.3 as today; PNW for these three).
2. **Station check (P6/A16).** `price` reads the station with **one** request per run:
   `nwacEndpointFor(nwac_id)` with `FROM_ISO` = the earliest eligible anchor − 120 min and `TO_ISO` = run time, both
   whole-hour UTC, parsed with the oracle's `nwacDepth` (oracle/src/depth-readers.ts) and anchored with the
   settlement anchor rule (A14/`depth.ts`). Times are UTC ms, so the entry's `tz` gives the anchors (`data_tz` is
   not used). The raw body is kept content-addressed like every other response (A3) and re-parsed offline by
   attach/create-check/learn (no fetch there).
   - **Consent:** an entry without `consent` is refused (`refused: nwac source <id> has no recorded consent`), as the
     oracle's runtime guard does.
   - **Request cap (our promise to NWAC, docs/oracle.md §20.18; review 2026-12-04):** `price` is its own client with
     **one persistent ledger per host**, not per `--records` folder: `$XDG_STATE_HOME/pow-pricing/nwac-requests.json`
     (default `~/.local/state/pow-pricing/`; tests inject the path through `ToolIo`), shaped
     `{ "nwac:<nwac_id>": ["<YYYY-MM-DDTHH:MM:SSZ>", …] }` (keyed by **station**, oldest first, whole seconds), last 48 h
     kept. At most **1 request per station per rolling 60 min**, and none in the local 11:00–11:59 and 13:00–13:59
     hours of the entry's `tz` (the checkers' slots). The rules are checked twice: at run start (to block early) and
     again **at send time**, under an exclusive lock file beside the ledger (`O_EXCL`; a lock older than 10 min is
     stale and removed), re-reading the ledger, recording the **actual send time**, then sending; the lock is released
     in `finally`. A ledger that is malformed, or holds an entry more than 5 min in the future, refuses the run and is
     never overwritten. A failed request is recorded (never retried). When a rule blocks, the run is DO NOT OPEN with
     the last block `rate_limited`, text `nwac request limit: next request for this station allowed at
     <YYYY-MM-DD HH:MM> <tz> (<YYYY-MM-DDTHH:MM:SSZ>)` (newest + 60 min, moved to 12:00/14:00 local out of 11:xx/13:xx);
     forecasts are still fetched and the file written, with no NWAC response. `--dry-run` obeys and records the same
     ledger.
3. **Station proxy.** A reviewed data file `data/station-proxies.json` (`{"nwac:5": {"proxy":
   "nrcs-snotel:909:WA:SNTL", "why": "…"}, "nwac:20": {…}}`) names a history station whose station factor stands in,
   within the same temperature band (P3.2). Keys must be `nwac:` stations; the proxy must be a table station whose
   region equals the region used (else refused); its `why` gives the distance and elevation. Baker (`nwac:5`) → Wells
   Creek 909, Stevens (`nwac:14`, source 414) → Stevens Pass 791; Crystal (413) has **no proxy** (main: Paradise is not
   representative; Morse Lake 642 joins the history in the next refit) and uses the PNW region factor. Only an **`nwac`** pricing file's `factor` carries `station_proxy` (the proxy key or `null`) and
   `proxies_sha256` (and its block carries `station_proxy`); SNOTEL/JMA files and blocks are unchanged from A20 and
   never read the proxies file, so a later proxies edit cannot break them. An nwac file made with an older proxies
   file re-derives only with that file beside its table (from git history). the factor's
   `how`/`station_n` are the proxy's. A proxy is used only when the station itself has no history rows; when the proxy has no row for the
   window length or band, the factor falls back to the region (`how: "region"`) and `station_proxy` still names it. The file is
   read by re-derivation like the table (its sha256 is recorded as `factor.proxies_sha256`; a different file refuses).
4. **create-check / attach / learn** accept `nwac` with the same rules (re-derivation from the kept body; no
   fetch). Learned rows use the NWAC key (not the proxy's), so the station builds its own history.
Tests: key and region; one request with the exact URL and window; the body parsed and anchored as the settlement
rule; missing consent refused; the ledger: a second run within 60 min → `rate_limited` and no request, a run in the
local 11:xx or 13:xx hour → `rate_limited`, a run 61 min later fetches, the ledger written before the request and
pruned to 48 h; the proxy factor for Baker/Stevens (`station_proxy` set, same band) and the region factor for
Crystal (`station_proxy: null`); a station with its own rows ignores its proxy; an edited proxies file or
`station_proxy` refuses re-derivation; create-check and attach accept an NWAC pricing offline (no fetch); the inch
grid applies.

**A22. Opening odds from the validated deterministic method; ensembles information only (2026-12-04).** First real PNW pricing (2026-12-04): the GFS and GEM *ensembles* were far drier
than their own deterministic runs (Baker GFS ensemble median 16 cm vs GFS 94 cm; Crystal GEM ensemble 50% line 7 cm
vs GEM 60 cm), so the ensemble-based fair lines were about half of what the validated method expects (YES 64–70%
there). Only the deterministic method was validated out of sample (§6 row 4, "fitted factor × each model ×
historical spread", Brier 0.224); the ensemble method never was (≈ 3 months of ensemble history).
1. **Opening probability = `p_det_bps`** (§11.4.5: equal weight per deterministic model, share of (model × residual)
   pairs at or above the line). For every line: `opening_raw_bps = p_det_bps`, `opening_bps = clamp(p_det_bps)`,
   `clamped` accordingly. `p_ens_bps` is still computed and recorded (information only).
2. **A20 on the deterministic P:** the fair line is the grid line whose exact pooled deterministic P is nearest 1/2
   (same tie rule); `fair.p_raw_bps` is that line's `p_det_bps`; the `fair_line_off` guard (2/5…3/5) uses the exact
   deterministic P; fair-up lines open at `opening_bps` only when not clamped (as A20). The pooled-ensemble
   `nearest_50` line and the per-set `line_scan` stay as information.
3. **Model spread (new, information for the operator, no block):** the pricing file gains top-level `model_spread`
   after `fair`: `{ "min": {"model", "cm"}, "max": {"model", "cm"}, "ratio" }` over the four deterministic models'
   window snowfall (`forecast.deterministic[].snow_mm`, cm with one decimal; `ratio` = max / max(min, 1 cm) computed from
   those stored one-decimal cm values, two decimals; ties → the first model in the fixed order). The attach / create-check block carries `model_spread`.
   The summary prints `models range: <MIN model> <cm> cm to <MAX model> <cm> cm (x<ratio>)` right after the
   forecast lines. Re-derivation recomputes it.
4. **learn:** the Brier text and the learned probability use `p_det_bps` at the market's line (the opening model).
   History rows are unchanged.
5. A pricing file made before A22 no longer re-derives (none was attached; the three 2026-12-04 PNW files were never
   used to create a market).
Tests: on a fixture where the ensemble is much drier than the deterministic models, the fair line follows the
deterministic P (and differs from the ensemble's `nearest_50`); `opening_raw_bps = p_det_bps` on every line;
`fair_line_off` and the fair-up clamp rule judged on the deterministic P; create-check accepts the deterministic fair
line at 5000 and a fair-up line at its deterministic opening, and refuses the ensemble's line; `model_spread` values,
ratio with a model at 0 cm (divides by 1 cm), ties, its place after `fair`, carried in the block, and an edited
`model_spread` refuses re-derivation; the summary line; learn's Brier uses `p_det_bps`.

**A23. The built create-market finds the repo's table, and refuses a stale build (2026-12-04, after
opening markets 3 and 4).** The first real create from `oracle/dist` refused: `PRICING_TABLE` was found relative
to the running file, so from `oracle/dist/oracle/src/admin/` it pointed at `oracle/dist/oracle/tools/opening-odds/data/`,
which `npm run build` never made ("table … not found", then "cannot read the history beside the table"). A stale
`dist` also refused the A22 key `model_spread` as unknown until it was rebuilt. The stamp guards against
accidents (a forgotten rebuild, an edit during a build), not against someone who can write the repo or `dist`.
1. **The table is the source tree's (A16.3, A17.1 kept):** `PRICING_TABLE` = `<repo root>/oracle/tools/opening-odds/data/factors.json`,
   where `<repo root>` is the first directory above the running file that holds both `services/package.json` and
   `config/` (the same rule as `services/common/src/paths.ts`; one helper `findRepoRoot` exported from `shared.ts`,
   also used for the lock directory). The same path whether create-market runs from `oracle/src` or from
   `oracle/dist`. Never a flag, an environment variable or the working directory. The history and
   `station-proxies.json` are read beside it as before. Nothing is copied into `dist`, so a refit can never leave a
   stale copy there.
2. **Clean build:** `npm run build` first removes `oracle/dist/oracle`, `oracle/dist/services` and
   `oracle/dist/build-stamp.json` (old files never linger, and a build that fails at any later step leaves no
   stamp); `dist/node_modules` links are re-made as today.
3. **Build stamp:** `oracle/dist/build-stamp.json` =
   `{ "kind": "pow.oracle-build/1", "sources": { "<repo-relative .ts path>": "<sha256 hex of its bytes>", … } }`,
   one entry for every `.js` file under `oracle/dist/oracle` and `oracle/dist/services` (its source is the same
   repo-relative path with `.ts`), keys sorted, written atomically (temp file + rename). The writer is
   `oracle/src/admin/build-stamp.ts` (pure functions plus a CLI the build runs with `node`), in two steps:
   **before `tsc`** it records the sha256 of every `.ts` under `oracle/src`, `oracle/tools` and `services/*/src`
   (no `node_modules`, `dist` or `test`) in `oracle/dist/.build-sources.json`; **after `tsc`** it writes the stamp
   with those recorded hashes, and refuses (exit 1, no stamp) when a built `.js` has no `.ts` source, when a
   source was not recorded, or when a source's bytes now differ from the recorded hash (edited during the
   build). The stamp step removes the record file either way (a failed `tsc` leaves it for the next build's record step
   to overwrite; the check never reads it). An older stamp is removed on any refusal.
   A stamp is "unreadable" when its kind or shape is wrong, a hash is not 64 lowercase hex, or a key is not of
   the form `oracle/….ts` or `services/….ts` (plain relative path, no `.`/`..` segments). Only `.js` output is
   stamped; if a `.json` import ever makes `tsc` copy JSON into `dist`, extend the stamp first.
4. **Freshness check (create-market only):** create-market skips the check only when its own file is under
   `<repo root>/oracle/src/`. In every other case (`oracle/dist`, a copied or renamed build such as
   `oracle/dist.bak`) it checks the stamp of the build it runs from: the directory three levels above
   `oracle/src/admin/` of its own file. This is the first thing `runCreateMarket` does (before the lock, flag
   parsing, source/region loading, key files, chain reads or prompts); module load does only the root walk.
   Refused with exit 2 and the one line
   `refused: oracle/dist is out of date (<reason>); run: cd oracle && npm run build`
   when the stamp is missing (`no build stamp`); unreadable, malformed, or not listing
   `oracle/src/admin/create-market.ts` (`build stamp unreadable`); or when a listed source is missing or not a
   regular file (`<path> is gone since the build`) or its sha256 differs (`<path> changed since the build`), the
   first in key order. Each listed source is checked with `lstat` first (a symlink, directory or FIFO counts as
   gone) and read only if it is a regular file under the repo root. The check never runs a build itself.
5. Other built tools (settle-manual, admin-resolve, …) and the installed services (which run staged copies under
   `/opt`) are unchanged; extending the check to them is a separate decision.
Tests: the built create-market's `PRICING_TABLE` is the source tree's `factors.json` (and the src one is the same
path); the root walk ignores a directory with `services/package.json` but no `config/` (a planted
`oracle/dist/services/package.json` changes nothing); a clean build has no `oracle/dist/oracle/tools/opening-odds/data`,
a file planted under `dist/oracle` before the build is gone after it, and no temp or record file is left; a build
whose `tsc` fails leaves no stamp; the stamp lists exactly the built `.js` files' sources with correct hashes,
sorted; a source edited between the record step and the stamp step makes the writer refuse; the check (pure
functions on temp layouts) passes a fresh stamp and refuses a missing stamp, a malformed stamp, an empty stamp
or one without create-market's source, keys outside `oracle/`/`services/` or not `.ts` (e.g. `keys/admin.json`,
never opened), a symlinked or non-regular source, a changed source and a deleted source, with the exact
reasons; the built create-market refuses a stale stamp with exit 2 and the exact line before it parses flags,
also when the build was copied to `oracle/dist.bak` (temp copies of the built tree, never the real `dist` or
sources); the writer refuses a `.js` with no source.

**A25. Opening odds from the four-model mean (after the fair-line check).** The
factor is fitted on `lr(obs, fc_mean_mm)` (§11.5), the four-model **mean**, but A22 applied it to each model
separately and blended the four results. Because snow amounts are right-skewed, a dry model pulls the blend's
middle down more than a wet one pushes it up, so the blended 50% line sat about 10% low, and much lower when the
models disagree. Check with the tool's own code (fit, factor, grid, fair line), each season predicted from a
table fitted without it, 2024–26 history: YES at the A22 fair line 61.9% (95% CI 59.1–64.7) at 1 day ahead,
61.8% (58.8–64.6) at 2 days; the inch grid is not the cause (62.3% at the exact 50% line). From the mean: YES
55.7% (52.8–58.5), Brier over the 10/20/30/40/60 cm lines 0.1166 vs 0.1216 (lower at 2 days ahead too, and in
almost every region). Market 4 (Crystal, 241 mm, opened at 50% under A22) is 68.7% under this rule.
1. **The mean part:** for every line, `mean` = `{ "model": "mean", "hits", "pairs", "bps" }` with
   hits = #{e ∈ residuals : exp(logF + e)·(F + 10) − 10 ≥ line} (the `hitsAt` expression with `totals = [F]`,
   `F = forecast.F_mm`), pairs = the number of residuals, bps rounded half up once. `p_mean_bps` = its bps.
2. **Opening probability = `p_mean_bps`:** `opening_raw_bps = p_mean_bps`, `opening_bps = clamp(p_mean_bps)`,
   `clamped` accordingly. `p_det_bps` (the A22 per-model blend) and `p_ens_bps` stay, as information only.
3. **A20 on the mean P:** the fair line is the grid line whose exact mean P is nearest 1/2 (same tie rule: the
   lower line); `fair.p_raw_bps` is that line's `p_mean_bps`; the `fair_line_off` guard (2/5…3/5) and the
   fair-up clamp rule use the mean P; create-check accepts the fair line at 5000 or a non-clamped fair-up line at
   its `opening_bps`, as A20/A22.
4. **Pricing file:** each line gains `mean` (after `det`) and `p_mean_bps` (after `p_det_bps`); `line_scan` gains
   `{ "set": "mean", "model": "mean", … }` after the pooled det entry. The summary per line prints
   `<line>: ensemble <x>% / models <y>% / mean <z>% → opening <z>%`. `model_spread` is unchanged.
5. **learn:** the Brier text and the learned probability use the line's opening model: `p_mean_bps` when the
   market's block has it, else `p_det_bps` (markets opened under A22). History rows are unchanged.
6. A pricing file made before A25 (its lines have no `mean`) no longer re-derives for attach or create-check.
   learn (which re-derives every file, A4) re-derives such a file with the A22 rule (opening and fair line from
   `p_det_bps`, no `mean`, no mean `line_scan` entry), so markets 3 and 4 (created under A22) are still learned,
   with `p_det_bps` (item 5). A file mixing the two forms (some lines with `mean`, some without) is refused.
Tests: `mean` hits equal `hitsAt(logF, residuals, [F], line)` on every line; `opening_raw_bps = p_mean_bps`; on a
fixture where the models disagree strongly, the fair line follows the mean P and is higher than the A22 blend's
line; `fair_line_off` and the fair-up clamp judged on the mean P; create-check accepts the mean fair line at 5000
and a fair-up line at its mean opening, and refuses the A22 blend's fair line; `line_scan`'s mean entry; the
summary line; re-derivation refuses an edited `mean` or `p_mean_bps`; learn uses `p_mean_bps` when present and
`p_det_bps` for an A22 block.

**A27. Every depth network the oracle reads (2026-12-04).** `price`, `attach`, `create-check` and `learn` accepted only `nrcs-snotel`, `jma-amedas` and `nwac`, so an
SLF, South Tyrol or ECCC station could not be priced at all ("network not supported"). A27 adds `slf-imis`,
`suedtirol-meteo` and `eccc-swob` through one network table, and a test that fails as soon as the oracle gains a depth
network the table does not cover. No region rows exist for these stations yet: they are priced with `--region none`
(pooled factor + band, §11.4.4) or a known region chosen by the operator, until their history is fitted.
1. **Network table** (`oracle/tools/opening-odds/networks.ts`, new): `NETWORK_PLANS`, one plan per depth network:
   `{ host, keyRe, units, check }`. SNOTEL, JMA and NWAC keep their current code paths (A16, A21; their files and
   bodies re-derive exactly as before) and are listed in the table only by name, host and key pattern. Every new
   network uses the **generic round check** (item 3). `price.ts`'s `STATION_HOST` and the `NETWORKS` list of
   `create-check.ts` are read from the table (no second list anywhere).
2. **Station keys** (`STATION_KEY_RE` gains them): `slf-imis:<code>` (`^[A-Z]{3,4}[0-9]$`),
   `suedtirol-meteo:<scode>` (`^[0-9]{5}[A-Z]{2}$`), `eccc-swob:<station_id>` (the oracle loader's own pattern for
   that network). Hosts, pinned exactly as the oracle pins them (docs/oracle.md §20.4) and required in the entry's
   `allowed_hosts`: `measurement-api.slf.ch`, `geoservices.buergernetz.bz.it`, `dd.weather.gc.ca`. A test checks each
   plan host against the host of the oracle's own endpoint for that network (`slfImisEndpointFor`, `suedtirolUrl`, the
   SWOB endpoint of an oracle test entry). Fewer than 3 mornings held (SWOB 404 stop) blocks as JMA does today
   (`no_data`, text `the station site holds only <k> mornings`); a checked morning without depth is `station_gap`. Units: the entry's `units`
   as the oracle loader accepted it (`cm` for all three); the A20 grid follows the units as today.
3. **Generic round check (P6 for new networks).** The check covers the **newest 3 eligible mornings** (§11.4.7
   eligibility unchanged; 3 is P6's minimum). For each such anchor `a`, the plan asks for **exactly the URLs the
   oracle's own checker fetches for the round at slot `s = a + 180 min`**, built by the oracle's functions from the
   entry's `endpoint`, never by this tool:
   - `slf-imis`: the entry's `endpoint` with its final `period_in_days=3` replaced by `period_in_days=7` (the API's
     enum allows 1, 3, 7; about 336 rows, inside the reader's 400-row limit). A 3-day body misses the oldest of the
     three mornings for runs between about 08:30Z and 10:00Z, which would be a false gap. An entry endpoint that does
     not end exactly in `period_in_days=3` is refused. One URL serves all three anchors.
   - `suedtirol-meteo`: `suedtirolRoundUrl(endpoint, s)`.
   - `eccc-swob`: `swobRoundUrls(endpoint, s)` (6 hourly files; the 5 that intersect `a ± 120 min` are enough, but
     the round is fetched whole, as the checker does, so `swobHourId` binds each body to its hour).
   Identical URLs are fetched once. Requests run one at a time, **≥ 1 s apart**, at most **24 per run** (SWOB: 3
   rounds × 6 = 18). Each body is parsed with the oracle's reader (`slfImisDepth`, `suedtirolDepth` with the request
   URL, `swobDepth` with the hour from `swobHourId(url)`), its `readings` mapped to this tool's `Reading` (`at` =
   `at_ms`, `mm`), and every anchor is resolved with the settlement anchor rule (`anchorValue`, A14) over the
   readings of **all** bodies of that anchor's round. A request that fails or a body the reader rejects makes the
   anchors of that round `no_data` (blocks, as §11.4.7); it is not a run failure. Mornings older than the newest 3
   are not checked and not gaps (`held_back_to` = the date of the 4th newest eligible morning, so the block text
   reads as for JMA). `latest_mm` as §11.4.7.
   **SWOB only:** the datamart `today/` tree keeps a few days; a 404 on a round of an older anchor stops the walk as
   JMA's first 404 does (that morning and older are "not held", `held_back_to` = its date), so a short archive
   yields `station_gap` (fewer than 3 mornings), never a false depth.
4. **Kept bodies and re-derivation.** Every response is kept content-addressed and listed in `responses` with its
   URL (A3). `attach`, `create-check` and `learn` re-derive offline: the same plan rebuilds the URL list from the
   stored entry and run time, each stored body is re-parsed with the same reader and URL, and the anchors are
   recomputed; any difference refuses as today. No fetch outside `price`.
5. **Network-specific guards stay.** NWAC's consent and ledger (A21) are unchanged; since the merge of the consent-network readers (docs/oracle.md §20.23-§20.25) they apply to every network of `CONSENT_NETWORKS` in `oracle/src/sources.ts` (`nwac`, `lwd-bayern`, `arpav`, `lwd-smet`, `avalanche-canada`). The
   new open-data networks need no consent field; their request count per run (≤ 24) is far inside each
   provider's published rules (docs/oracle.md §20.11, §20.19, §20.21).
6. **Completeness test (the "never again" rule).** `oracle/src/sources.ts` exports its depth-network list
   (`DEPTH_ONLY_NETWORKS`, today a private const: the only change outside this tool, an `export` keyword). A unit
   test asserts that the keys of `NETWORK_PLANS` equal that list exactly. A new oracle depth reader without a pricing
   plan therefore fails the oracle test suite at its own commit, with the message `pricing has no plan for depth
   network <n>: add it to oracle/tools/opening-odds/networks.ts (docs/pricing.md A27)`. Adding a plan for a network
   with a round URL builder and a reader is one table entry.
7. **Region and history.** A new-network station is never in `factors.json` until fitted, so `--region` is
   required (A2): `none` (pooled) or a known region. `learn` writes rows under the station's own key and the region
   used, so these stations build their own history. `create-check` accepts the three networks with the same rules.
Tests (unit, saved bodies only; **no test or tool run contacts `measurement-api.slf.ch`,
`geoservices.buergernetz.bz.it` or the SWOB host**): keys and hosts per network; the exact URL list for a fixed run
time (SLF one URL; South Tyrol three round URLs from `suedtirolRoundUrl`; SWOB 18 URLs, duplicates fetched once);
≥ 1 s spacing and the 24 cap; anchors from real saved bodies (the oracle's fixtures under
`oracle/test/fixtures/depth/`) equal the settlement rule; a failed request or a rejected body → that round's anchors
`no_data`; fewer than 3 mornings with depth → `station_gap`; host not in `allowed_hosts` refused; `--region`
required, `none` priced with the pooled factor; attach / create-check / learn re-derive a priced file offline and
refuse an edited body or URL; SNOTEL, JMA and NWAC files of A16-A25 re-derive unchanged; the completeness test
(and that it fails, with the message above, when the oracle list gains a name).
**A27 note: `arpav` (2026-12-04, docs/oracle.md §20.25).** The plan table has the network `arpav`
(host `api.arpa.veneto.it`, key `^3[0-9]{8}$` = the `codseqst`, units cm, generic round check). The round check makes
ONE request per run, the entry endpoint itself (the table of all sensors, about 60 h, no window parameter), read with
`arpavDepth` (fetch time = the run time); the three newest mornings come from that one body. A `price` run before
about 11:00 local blocks: its newest three eligible mornings reach one day further back than the ~60 h body, so the
oldest morning has no data (`station_gap`); run it between 12:00 and 12:59 or after 14:00 local (the ledger blocks the 11:xx and 13:xx hours). The source needs its recorded `consent` (as
`nwac`): `price` and `attach` refuse without it. The A21.2 request ledger serves every consent network (the merged rule, one `CONSENT_NETWORKS` list), so a `price` run for `arpav` also falls in the ledger's allowed hours (1 request per station per 60 minutes, none in the local 11:00-11:59 and 13:00-13:59 hours). Bodies of summer time are
refused by the reader (winter-only clock rule), so no price in summer.

**A27 note: meteofrance-obs** (docs/oracle.md section 20.22): the network has a plan entry (host `public-api.meteofrance.fr`, key `^[0-9]{8}$`, check `round`) so the completeness test holds, but its `units` list is EMPTY: the sensor reads in metres and has no metre step grid, so `price` and `attach` refuse an entry of this network (`network/units not supported`) and no opening odds are derived from it by these tools. The entry's own units (`m`) are not accepted by any grid.

**A27 note: lwd-smet** (docs/oracle.md section 20.23): generic round check, one URL per run (the entry endpoint), gunzipped by the oracle reader before parsing; hosts wiski.tirol.gv.at / lawinen.at (the entry own host must be one of them and in allowed_hosts); units cm; key lwd-smet:<ID>. Like nwac it needs the entry recorded consent and, as every consent network, goes through the A21.2 request ledger (one request per run). The completeness test (A27 item 6) covers it.

**A27 note: bc-asws and swob-bc-tran** (docs/oracle.md, the BC readers): each has one plan entry in `NETWORK_PLANS` (own host and key pattern, units as the oracle reader documents), no consent field, and the completeness test (A27 item 6, now 12 networks: the keys of `NETWORK_PLANS` equal `DEPTH_ONLY_NETWORKS`) covers them.

**A27 note: `avalanche-canada` (2026-12-05, docs/oracle.md §20.30).** The plan table has the network `avalanche-canada`
(host `weather.prod.avalanche.ca`, key `^[1-9][0-9]{0,3}$` = the service's `stationId`, units cm, generic round check,
`consent: true`). The round check makes ONE request per run: the entry endpoint with `FROM_ISO` / `TO_ISO` filled by
one window that covers the newest three eligible mornings (the oldest anchor minus 2 h, floored to the hour, to the run
time floored to the hour, at most 8 days); the three anchors share that one URL, which is fetched once. An anchor whose
newest row up to anchor + 120 min has no `snowHeight` key does not qualify (docs/oracle.md §20.30), and `price` takes
the same cap of 10 live entries and the same never-fetched hosts as the oracle loader. It is read with
`avalancheCanadaDepth` (the URL binds the station and the window). The source needs its recorded `consent` as `nwac`
(`price` and `attach` refuse without it), and `price` goes through the A21.2 request ledger (1 request per station per
60 minutes, none in the local 11:00-11:59 and 13:00-13:59 hours of the entry's `tz`; the key is
`avalanche-canada:<id>`). The service keeps history, so unlike the 60-hour networks a run at any hour sees three
mornings. The completeness test (A27 item 6, now 13 networks) covers it.

**Evidence bodies and UTF-8.** The display recorder and `verify-evidence` decode every stored body through the one `decodeBody` (src/evidence-bodies.ts) and reject invalid UTF-8; a body that does not decode is no value, never a lossy guess.

**A27 review amendments (2026-12-04, reviewer + security-auditor; binding).**
1. **SWOB newest hour:** a 404 on the **last** URL of a SWOB round (its newest hour, not yet published), with the other
   files 200, is left out as the oracle engine does (`engines/depth/v1.ts`): not a failure, not a stop. A 404 on any
   other file of a round counts as before.
2. **`held_back_to`** is set only when a SWOB 404 stops the walk (the date of that morning); otherwise `null`, so SLF
   and South Tyrol never print "station site does not hold ...".
3. **One decoding, the settlement engine's:** `price` and re-derivation (`attach` / `create-check` / `learn`) decode
   every station body exactly as the oracle engine does (`new TextDecoder("utf-8", { fatal: true })`: a leading BOM is
   stripped, invalid UTF-8 is a rejected body, so that round's mornings are `no_data`). Forecast bodies use the same
   BOM-stripping decoder in both places (non-fatal, as today), so a body `price` reads is read identically on re-derivation.
4. **Host assert:** every round URL must be `https:` with hostname exactly the plan's host, else refused before any
   station request (defence in depth beside the loader's endpoint pins).
5. **Exhaustive by type:** `NETWORK_PLANS` is typed `Record<DepthNetwork, NetworkPlan>` (type-only import of the
   oracle's network type) and the round URL / reader dispatch is an exhaustive switch, so a new depth network without
   its round code fails at compile time (the six listed networks); a new oracle depth network without a plan is
   caught by the completeness test (item 6 of A27) in the full suite. `attach` dispatches on `plan.check` like `price`.
6. **Frozen tables:** `DEPTH_ONLY_NETWORKS`, `NETWORK_PLANS`, each plan and each `units` array are frozen; every
   `keyRe` is anchored `^...$` with no flags (asserted).
7. The SLF `period_in_days=3` check runs before any station request.
8. **`geosphere-tawes` (2026-12-04, docs/oracle.md §20.20).** One more table entry: host `dataset.api.hub.geosphere.at`,
   key `geosphere-tawes:<station_id>` (`^[1-9][0-9]{3,6}$`), units `cm`, generic round check. Round URL
   `tawesRoundUrl(endpoint, s)` at slot `s = a + 180 min` (the 32 h window ending at the slot's hour), body read with
   `tawesDepth`; no consent field (open licence, CC BY 4.0); 3 requests per run. The completeness test now lists seven
   networks. Test: `oracle/test/unit/pricing/a27-tawes.test.ts` (saved data only; no request to the host).

**A27 addendum: `lwd-bayern` (2026-12-04; docs/oracle.md §20.24).** A depth network, consent-gated like
`nwac`: its plan is `{ host: api-la-dok.bayern.de, keyRe: ^[1-9][0-9]{0,2}$, units: [cm], check: round }`. The round
check asks for the entry's one fixed URL (the same for every anchor, fetched once) and parses with `lwdBayernDepth`,
the run time standing for the capture (the reader's clock guard: newest row at most 5 min after and at most 50 min
before it). `price` and `attach` refuse a source without `consent`. **The A21.2 ledger serves both consent networks**
(key `lwd-bayern:<id>`, file name and `nwacLedgerPath` unchanged): at most 1 request per station per rolling 60 minutes and
none in the local 11:00-11:59 and 13:00-13:59 hours, so run `price` for an `lwd-bayern` station between 12:00 and
12:59 or after 14:00 local. The body holds only 48-60 hours, so a run before 11:00 local sees two eligible mornings
and blocks as a station gap. A limited run makes no request, reads every anchor as no data and carries the
`rate_limited` block (`lwd-bayern request limit: ...`, re-validated with the network label on `attach`).
**Open gap:** the "attach dispatches on every plan" round trip of `a27.test.ts` does not build a full priced
`lwd-bayern` file (normal and rate-limited paths); that test lists the network as covered elsewhere and
`a27-lwd-bayern.test.ts` covers its plan, URL, ledger key and rate-limit text. Add the round trip when the first
`lwd-bayern` entry is written.
