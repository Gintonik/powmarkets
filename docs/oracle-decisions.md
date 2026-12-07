# Oracle v1: design decisions (SPEC v0.8, batch 2 in v0.9)

The project lead approved the oracle design (docs/oracle.md, SPEC v0.8) on 2026-11-30,
taking every recommendation in docs/oracle.md §17.

| # | Decision | Outcome |
|---|---|---|
| 1 | Three checkers (oracle signers) on the one devnet server, as separate locked-down users | Yes, devnet only. Separate machines and operators before mainnet (SPEC §10). |
| 2 | Checkers never challenge a result themselves; they only alert | Yes |
| 3 | The first saved number for a day locks; later resort edits are recorded and alerted, never applied | Yes |
| 4 | More than 2 m (2_000 mm) of new snow in one day = broken data; nothing settles automatically | Yes |
| 5 | Resorts with no dated new-snow figure (depth only, or modelled) | Option A: skip them; the storm goes to the next-best resort. A depth-rise metric may be reconsidered later, once our own archive has data. |
| 6 | Project contact email for services that ask for one | Not now |
| 7 | Record a new resort for 3 days (3 dated morning reports) before its first market | Yes, with the fast path of #18 |
| 8 | Use a valley station when the resort itself names it | Yes |
| 9 | Snapshot cadence: every 15 min, every 5 min in the morning report window | Yes. **Superseded by D24 (v0.9).** |
| 10 | Headless browser for JS-only pages | No; such resorts are skipped unless a plain JSON/HTML endpoint exists |
| 11 | Never get around bot walls or robots.txt rules | Yes |
| 12 | New resort readers go live after tests and review pass, without a separate approval each time | Yes; the operator still does every deploy |
| 13 | Ask Meteo365 (snow-forecast.com) for data-feed terms | Not now |
| 14 | After-storm cross-check alert: totals straddle the threshold, or differ by more than max(10 cm, 30%) | Yes; it never settles and never blocks a proposal |
| 15 | PowScout/SnowBot names the source it trusts; the data-verifier checks it independently | Yes |
| 16 | Markets open at most about 72 h before the window (superseded by §20.12a of oracle.md: a 5-day cap on trading time) | Yes |
| 17 | Project lead action: give PowScout the Appendix A v2 format | Done by the project lead (PowScout REPORT v2) |
| 18 | Fast path for brand-new resorts under the strict conditions of docs/oracle.md §3.8 | Allowed; the 3-day rule stays the default |
| 19 | Regions are an open list (`config/regions.yaml`) | Yes |

Also not now: the MET Norway Frost sign-up.

## Batch 2 (SPEC v0.9, approved 2026-11-30)

Details in docs/oracle.md (sections given); summary in docs/oracle.md §17.

| # | Decision | Outcome |
|---|---|---|
| D20 | Date-only page stamps | Allowed with a full 3-day recording (never the fast path), one value change per morning inside a learned window of ≤ 2 h, pins only from snapshots after that window opens, and a stale guard (a non-zero value repeated under a new date is not pinned and alerts). Time-only stamps refused. Alta: dated history rows, pinned from 09:00 local next day (§3.4) |
| D21 | Unnamed national-service stations | Allowed: measured daily new snow from the six listed feeds (never SNOTEL, never SLF IMIS `HN_1D`), ≤ 5 km, elevation in base–top or ≤ 300 m below base, real history, question names the station as a valley/station measurement; scout forecasts at the station (§3.1) |
| D22 | Named backup source | At most one per market, in rules v3 and POWOBS/2; primary wins if pinned by lock time + 12 h, else the backup's first value; never averaged or chosen; same measuring day, both with history; no program change (§4.7) |
| D23 | Retention | Raw bodies deleted 30 days after the market is final (chain-confirmed only), unlinked after 14 days; hashes, pins, stamps, series, alerts, stats kept forever; daily prune; 70% disk alert. After pruning, results can be checked against hashes but pages cannot be re-read (§3.5) |
| D24 | Snapshot frequency (replaces 9) | Station files with history: `fetch_at` once or twice a day after publication, hourly retry while the expected day is missing (up to the 72 h limit). Resort sources: hourly, plus every 15 min in the learned update window (median stamp ± 1 h). Recording stays at 15 min. First published value still locks (§3.5) |
| D25 | Météo-France | Day 06 UTC D to 06 UTC D+1; file ~07:00 UTC D+2 (~25 h, within 36 h); fetch after 07:30 UTC; pin only flags 0/1 (§11.2) |
| D26 | "Confirm before settling" gate | None: 2 of 3 checkers propose as soon as the data qualifies; agreement is exact |
| D27 | User agent | `PowMarketsOracle/1.0 (+https://pow.markets)` everywhere, never a personal email; sites that block it are dropped |
| D28 | Synoptic/MesoWest | Not used (terms exclude event contracts; token access) |
| D29 | Alterra token-feed resorts | Not used |
| D30 | Rusutsu | Off |
| D31 | Seasons per region | `season: {from, to}` in `config/regions.yaml`; off-season PICKs refused (§13) |
| D32 | PowScout parser changes | Narrower near-miss rule, free-text display keys, dash variants, bare-number forecasts, `settlement_stamp` (Appendix A) |
| D33 | `oracle/src/rules.ts` | Pure rules-text builder with fixed names for the web app (§4.6) |
| D34 | `oracle/src/display.ts`, `oracle/display.yaml` | Display-only data, strict loader, never used by signers (§13.3) |
| D35 | Display feed | JSON files per source, written by the keyless cross-check job (§13.3) |
| D36 | Sources section | Summary pointing to the catalogs and a 10-step build order (§11.1) |
| D37 | Automatic market opening | Plan only, not built; needs a separate market-creator authority (program change, later) (§13.4) |
| D38 | Manual settlement for the devnet beta | Approved 2026-11-30: the beta launches with two admin tools, `create-market` and `settle-manual`, run by the operator (§18); this replaces automatic settlement as a launch condition; readers and checkers follow after launch. One person holds 2 of the 3 oracle keys, so 2-of-3 protects nothing; the 12 h dispute window and the admin are the defence. No program change |

Build order requested by the project lead: (1) the PowScout inbox (private form with a
secret path and per-sender token, strict v2 block parser, storage, project lead notification), to go live with
the website behind Caddy; (2) then the source readers, checkers and signing.

**D39 (2026-12-01, ):** manual markets get a keyless, display-only recorder so "snow so far" is never blank (docs/oracle.md §13.3a). It never settles, holds no keys, and is outside the lock.

## Milestone S (SPEC v0.10): approved 2026-12-01

Details in docs/oracle.md §19 (summary for the project lead in §19.7). All approved on 2026-12-01. The switch date is the project lead's call; hand settling continues until then, and the operator moves or deletes keys only after the practice run passes and the project lead OKs the switch.

| # | Decision | Recommendation | Status |
|---|---|---|---|
| D40 | Turn on automatic settlement on devnet and delete the hand copies of the checker keys. The program has one set of checker keys for all markets, so hand and automatic markets cannot have different keys; while the key files sit in the main account, anything running there could settle any market any way. Options: (a) separate keys (needs a program change, not possible now); (b) move the keys into the locked key store, delete the files, no more hand settling; (c) password-lock the files and unlock per hand settlement | (b), after the practice run (§19.6) passes. Cost: no hand fallback; a market whose checkers fail for 72 h resolves 50/50 (each YES and NO share pays 50¢) | approved 2026-12-01 |
| D41 | Clean switch-over instead of side by side: stop opening hand markets, finish the open ones, delete the hand key files, then switch the keeper to the checkers | Yes | approved 2026-12-01 (replaces the earlier "side by side" proposal) |
| D42 | How a checker recognises the keeper: (a) server file permissions (only the keeper's group can reach the checkers) plus a secret per checker; (b) also check the caller's user number, which needs a small piece of C code and fixed users | (a) now; revisit for mainnet, where the checkers run on separate machines | approved 2026-12-01 |
| D43 | "Sign only once": a checker never signs YES and NO for one market and never changes a day's number once signed; it may sign the same result again (same or earlier cut-off) if the first attempt did not land | Lock YES/NO and each day's number, not the total | approved 2026-12-01 |
| D44 | A checker whose signing record was wiped, or whose server was restored from an older copy, does not sign for markets whose snow window had already started; the other two settle those; the signing record is never restored from a backup | Yes | approved 2026-12-01 |
| D45 | Each checker's key lives in its own small sealed helper with no internet and no outside software packages; the checker asks it to sign | Yes, build it now: it stops one bad software package from copying all three keys off the server | approved 2026-12-01 |

## Depth-gain settlement (SPEC v0.11): approved 2026-12-01

Details in docs/oracle.md §20. Nothing here is in force until the project lead says OK. No change to the blockchain program.

| # | Decision | Recommendation | Status |
|---|---|---|---|
| D46 | **How we count snow from a depth sensor.** Every morning at the same time we take the snow depth; each day's new snow is how much deeper it is than the morning before (a drop counts as zero, never minus); we add the days up. Rejected: "deepest point minus start" (a warm spell after a storm can wipe out the storm), "every hourly rise added up" (sensor jitter and wind add fake snow), "computer-corrected for settling" (that is a model, and models never settle our markets). Honest cost: after a big multi-day storm this reads lower than the snow that fell, often 10–30% lower. | Yes, daily rises added up | approved 2026-12-01, amended: a daily rise under 2 cm counts as 0 |
| D47 | **Which sensors.** Automatic depth stations from MeteoSwiss, SLF (its measured depth only), GeoSphere Austria, JMA, Météo-France and US SNOTEL, plus a resort's own sensor only if the resort's website names it. The station must sit in the upper half of the resort (between the middle and the top), at most 10 km away, in a fenced or out-of-reach plot. This lifts the old "never SNOTEL" rule for depth only. | Yes; government stations first, a resort's own sensor only when nothing else qualifies | approved 2026-12-01 |
| D48 | **The daily reading time.** One fixed local time per station, the same every day. To ignore glitches, the depth at that time is the middle value of all readings from 90 minutes before to 90 minutes after (this replaces the "value must last 3 hours" idea, which would fail during exactly the heavy snowfall we bet on). | 08:00 local, middle value of 06:30–09:30 | approved 2026-12-01 |
| D49 | **The market's label on the blockchain.** The program stores one fixed label, "new snow", for every market. Depth markets can use it as is: the rules text (locked into each market) says exactly how they settle, and the app shows "depth rise". A correct "depth rise" label needs a small program upgrade. | Keep the current label now; add the new label at the next planned program upgrade | approved 2026-12-01 |
| D50 | **Backup station.** At most one named backup depth station per market, same rule as today: used for a day only if the main station has no value for that day 12 hours after it was due. A day's two readings always come from the same station; never averaged. | Yes, optional per market | approved 2026-12-01 |
| D51 | **Depth or new-snow numbers for new markets.** Depth stations high on the mountain become the first choice where one qualifies; otherwise we keep using the resort's daily new-snow number or a weather-service station as today. Never both in one market. Markets already open are unchanged. | Yes, depth first where a good station exists | approved 2026-12-01 |
| D52 | **Broken data.** A daily rise above 100 cm is treated as broken (that day has no value, so the market can only end YES or 50/50). A sudden big drop, a sensor that stops changing, or a sudden jump only send you a warning so you can challenge within the 12 hours; they never change the number by themselves. | Yes | approved 2026-12-01 |
| D53 | **Setting the line** (revised 2026-12-01): line = the models' average forecast for the window × a reality factor; the factor starts at 0.6 everywhere and, once a region has 5 or more settled markets, becomes the median of that region's recent settled ÷ forecast ratios. Each admin market record keeps the forecast at open, the settled value, the region and the factor used, so every line can be reproduced. The market page says "Lines are set at X% of the model forecast (models usually overpredict)". No past-storms study for now. | Project lead's direction; part of the held D46–D53 package | approved 2026-12-01 |

## Fast station setup (docs/oracle.md §21; no SPEC change): approved 2026-12-01

Details in docs/oracle.md §21. Display only: none of these numbers ever settles a market. Nothing here is in force until the project lead says OK.

| # | Decision | Recommendation | Status |
|---|---|---|---|
| D54 | **Your OK per new station.** Should you approve each new display station, or is the data-verifier's check plus the automatic checks enough? These stations never decide a market and are labelled "unverified station, display only". | No OK per station; you can ask for any station to be removed at any time | approved 2026-12-01 |
| D55 | **New station families.** A recipe for a new family of stations (a new weather service or website layout) is reviewed, tested and shipped with the software (a short reinstall), rather than loaded on the fly like a single station. | Ship with the software | approved 2026-12-01 |
| D56 | **PowScout's number does not match.** If PowScout's "depth now" differs from what we read by more than 10 cm or 20%, we likely have the wrong station, so it is refused. | Refuse | approved 2026-12-01, amended: compare with our reading nearest PowScout's stated time |
| D57 | **Limits.** At most 3 stations per resort, 200 in total, each within 30 km of the resort. | Yes | approved 2026-12-01 |
| D58 | **Links on the site.** The site links only to the weather service's own station page, never to a link PowScout supplied. | Yes | approved 2026-12-01 |
| D59 | **Dead stations.** A station with no reading for 14 days is hidden from the site; it stays on file until the data-verifier removes it. | Yes | approved 2026-12-01 |
