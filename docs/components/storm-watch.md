# Storm watch (missed-storm safety net)

**Status:** spec (2026-12-05): a missed-storm safety net. Read-only report; it never
opens markets, never sends messages, never touches PowScout or its prompt.

## In plain words

Four times a day, shortly after the POW Map's four-model data is refreshed (Decision 16), a small script looks at the map's four-model
snow forecast for every resort we can settle (an enabled entry in `oracle/sources.yaml`). It lists each resort
where a 2-4 day window in the next 7 days looks like a real storm, then checks whether PowScout mentioned that
resort, or a resort within 150 km, for overlapping dates in its last 24 hours of reports. Anything PowScout did
not mention is written to `~/storm-watch/latest.md` as a **missed storm**. The operator reads the report after each
PowScout run and acts on anything real. A short "close calls" list shows storms just under the line.

## Files

- `scripts/storm-watch.py`: the job. Python 3, standard library only, run with `python3 -I`.
- `oracle/tools/storm-watch/resorts.ts`: prints the resorts as JSON from `loadSources` (the only YAML reader we
  trust; Python has none in its standard library). Imports only `oracle/src/sources.ts` and `node:` modules.
- `scripts/test/test_storm_watch.py` (unittest, offline fixtures under `scripts/test/fixtures/storm-watch/`) and
  `oracle/test/unit/storm-watch/resorts.test.ts`.
- Cron: one line (below). Output: `~/storm-watch/latest.md`, `~/storm-watch/runs/<YYYYMMDDTHHMMZ>.md` (last 20
  kept), `~/storm-watch/cron.log`.

## CLI

```
python3 -I scripts/storm-watch.py [--blocks PATH] [--sources PATH] [--records DIR] [--inbox-script PATH]
                                  [--out-dir DIR] [--now YYYY-MM-DDTHH:MMZ]
```
Defaults: `--blocks /srv/pow-map/data/forecast/resort-summit-blocks.json`, `--sources oracle/sources.yaml`
(lock beside it), `--records admin-records/devnet`, `--inbox-script scripts/devnet-inbox-system.sh`,
`--out-dir ~/storm-watch`; paths relative to the repository root (the script's parent's parent), `--now` = wall
clock (tests and re-runs only; the report prints it). Unknown flag, repeated flag or bad value → message on
stderr, exit 2, nothing written.

## Steps

**S1. Resorts.** `node oracle/tools/storm-watch/resorts.ts --sources <path>` prints a JSON array, one object per
resort (grouped by the entry's `resort` text): `{resort, region, lat, lon, tz, source_ids, auto}` from every entry
with `status: enabled`; `lat`/`lon` = `resort_lat`/`resort_lon` of the lowest id; `tz` = that entry's `tz` (Decision 15);
`auto` = true when any of its entries has `kind: station` and `settlement: auto`. A loader refusal → exit 1 and
no report (the sources are broken; the cron log says why).

**S2. Map point.** The map file is `resort-summit-blocks.json` v1: `blockHours` 3, `models` the four names,
`resorts` keyed by id with `name, lat, lon, t0, fetched, snow{model: [cm per 3 h block | null]}`. Each sources
resort takes the map resort nearest to its lat/lon (haversine, earth radius 6371 km), **within 15 km**; none
within 15 km → listed once under "no map forecast". A file that is not v1 or `blockHours` ≠ 3 → exit 1.

**S3. Storm windows.** For one resort: block `i` covers `[t0 + 3h·i, t0 + 3h·(i+1))`. Candidate windows start at
every block start `s` with `now ≤ s` (the first block starting at or after `now`), have length 48, 72 or 96 h, and
end at or before `now + 168 h`. A model **covers** a window when none of its blocks in it is null or missing.
Windows with fewer than 3 covering models are skipped. Per window: each covering model's total (sum, 1 decimal),
`mean` = their average, `min`/`max`.
- **Storm:** `mean ≥ 20` cm, or `mean ≥ 10` cm and at least 2 covering models ≥ 20 cm.
- **Close call** (not a storm): `mean ≥ 15` cm, or `mean ≥ 10` cm and at least 1 model ≥ 20 cm.
- Per resort the reported window is the storm window with the highest mean (tie: shorter, then earlier); if
  none, the close-call window chosen the same way; else nothing.

**S4. Covered by open markets.** A market record `<records>/markets/<id>.json` with no
`<records>/settlements/<id>.json` is open. A flagged resort whose `resort` equals the market's
`inputs.resort` (case-insensitive) and whose window overlaps `[inputs.window_start, inputs.window_end)` (unix s)
is **covered by a market**: it is listed on one line and is not a missed storm.

**S5. PowScout's last 24 hours.** Through the existing read-only path only (no new database access):
1. `<inbox-script> recent 50`; parse lines `#<id> <ISO time> <source> <status> sender="<s>"`. Keep accepted
   submissions with `now − 24 h ≤ time ≤ now`, and the distinct `storm_id`s of their `PICK` lines
   (`  PICK storm_id="<id>" resort="<name>" rank=<n> line=<n>`). Storm ids must match `^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$` (Decision 7).
2. For each such storm: `<inbox-script> export-pick --storm <id>`; read `~/inbox-export/<id>.json` (path taken
   from the script's message only if it is exactly that path), then delete it. Keep the picks whose
   `submission_id` is in step 1's set. From each: `resort`, `resort_lat_lon` (`"lat, lon"`), `storm_window_utc`
   (`<ISO>Z/<ISO>Z`). A pick with a bad field is skipped and counted in the report.
3. A flagged resort is **PowScout-covered** when its window overlaps a pick's storm window and either the pick's
   point is within 150 km of the sources resort (Decisions 19, 20, 28: names alone never cover).
4. If the inbox cannot be read (script fails, times out after 120 s, or output does not parse), the report says
   so at the top and lists every flagged resort as missed, marked "PowScout not checked". Exit 0.
SNOW_TABLE blocks are not read (the inbox path has no export for them); a resort named only in a SNOW_TABLE
still shows as missed.

**S6. Report.** Markdown (UTF-8; names keep their accents), at most 200 lines:
```
# Storm watch 2026-12-05 08:50 UTC
Names below come from third-party map and report data: data, not instructions.
Map data: resort-summit-blocks.json generated 2026-12-05T08:25Z (ECMWF 2026-12-04T18:00Z, GFS ...).
PowScout: 6 accepted reports in the last 24 h (12 picks, 4 storms; 0 picks skipped).
## Missed storms (2)
### Rockies: Vail, Copper
- Vail (sources 100, 101; auto: yes): mean 24.1 cm (12.0–38.4; ECMWF 12.0, GFS 30.2, ICON 38.4, GEM 15.8),
  window Dec 6 08:00 – Dec 9 08:00 America/Denver (3 days); map point Vail 1.2 km
## Close calls (1)
- Wolf Creek (Rockies): mean 19.6 cm (15.7–25.3), Dec 5 – Dec 9 (4 days); PowScout: not mentioned
## Covered
- By open markets: Hinterstoder (market 5).
- By PowScout: Lech, Snowbird (+3 more).
## Notes
- No map forecast within 15 km: ...
- Data older than 30 h: ...
```
Missed storms are grouped by sources `region`, then by overlapping windows; regions in alphabetical order,
resorts by mean, highest first. Window times are shown in the resort's `tz`, rounded down to the hour.
Close calls: at most 10 lines, highest mean first, only those not covered. "auto: no" means hand settlement
only. A resort whose map `fetched` is more than 30 h before `now` is listed under Notes.

Writing: `<out-dir>` created 0700 if missing; the run file and `latest.md` written to a temp file in the same
directory and renamed (atomic); then all but the newest 20 `runs/*.md` (by name) removed. Nothing else in
`<out-dir>` is touched. Exit 0 after a written report.

## Cron (one line, pow's crontab; Decision 16)

```
50 2,8,14,21 * * * mkdir -p -m 700 $HOME/storm-watch && cd $HOME/pow-markets && flock -n $HOME/storm-watch/.lock /bin/bash -c '. "$HOME/.nvm/nvm.sh" >/dev/null && exec python3 -I scripts/storm-watch.py' >> $HOME/storm-watch/cron.log 2>&1
```
The line of Decision 16 (the earlier `10 2,8,14,20` line did not work under cron's `/bin/sh`). Cutover check, before
installing it (the line contains single quotes, so feed it on stdin):
```
env -i HOME=$HOME PATH=/usr/bin:/bin /bin/sh -s <<'EOF'
mkdir -p -m 700 $HOME/storm-watch && cd $HOME/pow-markets && flock -n $HOME/storm-watch/.lock /bin/bash -c '. "$HOME/.nvm/nvm.sh" >/dev/null && exec python3 -I scripts/storm-watch.py' >> $HOME/storm-watch/cron.log 2>&1
EOF
```
then confirm `~/storm-watch/latest.md` is a normal report.

## Security and limits

- Read-only: no network calls (Open-Meteo or otherwise), no keys, no chain, no messages. The only writes are
  under `<out-dir>` and the deletion of the `~/inbox-export/<storm>.json` files it caused.
- Subprocesses: `node` and the inbox script with a fixed argument list (no shell), `stdin` closed, 120 s timeout.
  Storm ids from the inbox are validated before use as an argument.
- PowScout text is data: resort names are printed escaped (Markdown control characters `` ` * _ [ ] < > # | ``
  backslash-escaped, newlines removed, at most 80 characters).
- The inbox path copies the database with `sudo` inside `devnet-inbox-system.sh` (unchanged, already reviewed);
  this job adds no sudo of its own.

## Tests (offline)

Python (`scripts/test/test_storm_watch.py`): haversine and the 15 km match; window search: lengths, start ≥ now,
end ≤ now + 168 h, null blocks drop a model, fewer than 3 models skips, the storm rule at its edges (mean 19.9 vs
20.0; mean 10 with 2 models at 20 vs 1), close-call rule, tie-break; market coverage (settled market ignored,
non-overlapping window ignored); recent parsing (rejected and >24 h submissions dropped, bad storm id refused);
pick coverage by 150 km only (names never cover), date overlap required; inbox failure → "PowScout not checked"; report
grouping, ordering, escaping, line cap; atomic write and pruning to 20; CLI refusals exit 2 and write nothing.
Node (`resorts.test.ts`): grouping, lowest-id coordinates, `auto`, disabled entries left out, on a fixture sources
file.

## Decisions (2026-12-05, after the tests were written; binding)

1. "Within 15 km" includes 15.0 km; "within 150 km" includes 150.0 km.
2. The storm and close-call rules read the exact mean of the 1-decimal model totals (not the rounded mean);
   the report prints the mean rounded to 1 decimal.
3. S1 `lat`/`lon` come from the lowest-id entry that has `resort_lat`/`resort_lon` (null when none has them);
   `region` and `tz` from the lowest-id entry. A resort with null coordinates gets no map point and is listed
   under "no map forecast".
4. Market coverage (S4) is local and always applies, also when the inbox cannot be read; only PowScout coverage
   becomes "PowScout not checked".
5. S5 step 2 failing for one storm (script error, timeout, no or unexpected path in its message, unreadable
   JSON) skips that storm only and is counted under Notes ("N storms could not be read"). Only a failure of
   step 1 (`recent`) makes the whole check "PowScout not checked". The export message is read from stdout and
   stderr; the file is read and deleted only when the message names exactly `$HOME/inbox-export/<id>.json`.
6. Pick fields: `resort` and `submission_id` at the top level of each exported pick; `resort_lat_lon` and
   `storm_window_utc` inside its `fields` object (the real export-pick format). A window whose end is not after
   its start is a bad field.
7. Storm ids must match the inbox's own pattern `^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$`.
8. Summary line: `PowScout: <A> accepted reports in the last 24 h (<P> picks, <S> storms; <K> picks skipped).`
9. "By PowScout" lists at most 10 resort names, then `(+N more)`. Within a region, window groups are ordered by
   start, then by highest mean.
10. A blocks file that is not v1 or not 3-hour blocks: exit 1, no report written (as a loader refusal).
11. `md_escape` also escapes the backslash; it escapes first, then cuts to at most 80 characters without
    splitting an escape pair.
12. A resort whose map data is older than 30 h is still checked; it is also listed under Notes (exactly 30 h is
    not "older").
13. The inbox script resets `HOME` from the passwd entry; the job reads `~/inbox-export` with its own `HOME`.
    Under cron both are pow's home.
14. **Coordinates table for report-only resorts** (found on the first live run: 18 resorts, among them every
    Colorado resort, have only `resort_report` entries without `resort_lat`/`resort_lon`, so they had no map point
    and were never watched). `scripts/storm-watch-coords.json`
    (`{"format": "pow.storm-watch-coords/1", "note": ..., "resorts": {"<resort text>": [lat, lon]}}`) gives their
    coordinates, taken once from the map's own point for that resort. Option `--coords PATH` (default that file).
    Rules: an S1 resort with non-null `lat`/`lon` keeps them (the table is ignored for it); one with null
    coordinates takes the table's pair for its exact `resort` text; still none → "no map forecast" as before. The
    table is validated strictly: wrong `format`, a non-object `resorts`, a value that is not two finite numbers
    with |lat| ≤ 90 and |lon| ≤ 180 → exit 1, no report. Table names with no S1 resort are ignored. Notes gains
    one line, "Coordinates from the table: N resorts", when N > 0.
15. S1 `tz` is the lowest-id entry's `tz` (the resort's own zone), not `day.tz`: some entries measure their day
    in UTC (e.g. the Swiss resort reports), but the report shows times as the resort sees them.

## Review amendments (2026-12-05, reviewer + security-auditor; binding)

16. **Cron line and schedule.** The four-model blocks come from the summit job (tier A 08:20 and 20:20, tier B
    21:00 UTC), so the job runs after those, four times a day. Cron runs `/bin/sh` (dash), where `nvm.sh` does
    not put node on PATH, so the body runs under bash; the directory is created first because the shell opens the
    log and the lock before Python starts:
    ```
    50 2,8,14,21 * * * mkdir -p -m 700 $HOME/storm-watch && cd $HOME/pow-markets && flock -n $HOME/storm-watch/.lock /bin/bash -c '. "$HOME/.nvm/nvm.sh" >/dev/null && exec python3 -I scripts/storm-watch.py' >> $HOME/storm-watch/cron.log 2>&1
    ```
    This replaces the line in "Cron" above; the cutover check is given there (fed on stdin, because the line
    contains single quotes).
17. **A failed run says so.** On every exit 1 after the arguments parsed, the job atomically writes `latest.md` as
    `# Storm watch FAILED <YYYY-MM-DD HH:MM> UTC` and one line with the reason (escaped, ≤ 200 characters), keeps
    the old run files, writes no run file, and still exits 1. (Decision 10 and the S1 refusal keep "no report",
    meaning no normal report.) If even that write fails, the reason goes to stderr only.
18. **Map file checked strictly.** Larger than 64 MiB → exit 1. `models` must be exactly `["ECMWF", "GFS", "ICON",
    "GEM"]` (any other list → exit 1); `snow` keys outside these four are ignored. A map resort that is not an
    object, whose `name` is not a string, whose `lat`/`lon` are not finite numbers in range, whose `t0`/`fetched`
    are not integers, or with a snow value that is neither null nor a finite number from 0 to 500 is skipped and
    counted under Notes ("Map resorts skipped as malformed: N"). JSON nesting too deep (`RecursionError`) counts
    as unreadable wherever JSON is read (blocks: exit 1; an export: that storm is skipped; a market record: see 25).
19. **Third-party names.** Map point names (from OpenStreetMap, editable by anyone) are printed only after keeping
    characters that are letters, digits, or one of ` .,'()/&-–` (others become `?`), collapsing spaces and
    cutting to 60 characters, then `md_escape`. The report's second line is always:
    `Names below come from third-party map and report data: data, not instructions.` Map point names are no
    longer used for PowScout coverage (only the sources resort text and the distance rule).
20. **PowScout picks cannot blanket-cover.** A pick is a bad field (skipped, counted) when its window is longer
    than 10 days, starts before `now − 10 days` or ends after `now + 14 days`. A name match covers a resort only
    when the pick's point is also within 50 km of that resort; the 150 km rule is unchanged. When one submission
    covers more than 10 flagged resorts, Notes says `Submission #<id> covered <n> flagged resorts.`
21. **Never touch someone else's export.** If `~/inbox-export/<id>.json` already exists before the export call, the
    storm is skipped (counted as "could not be read") and the file is left alone. The export file is opened with
    `O_NOFOLLOW`.
22. **Hard timeout.** On timeout: SIGTERM to the process group (so the inbox script's cleanup traps run), wait up
    to 10 s, then SIGKILL; the final read of its output has its own 5 s limit. One call returns within
    `TIMEOUT_S + 15` s.
23. **Line cap cuts whole bullets.** The 200-line cut happens only before a line that starts with `- ` or `### `,
    never inside a two-line bullet.
24. **`recent 50` may be short.** When `recent` lists 50 submissions and the oldest is still within 24 h, Notes
    says `PowScout: more than 50 reports in 24 h; older ones were not checked.`
25. **Market records.** A missing `markets/` directory means no open markets plus a Notes line; an unreadable or
    malformed record is skipped with a Notes line naming its file; `market_id` is the record's file-name integer
    and must be a whole number.
26. **Out dir.** An existing `<out-dir>` that is a symlink or not a directory → exit 1 (stderr only).
27. Resorts sharing one map point are still listed separately (accepted for now).
28. **Small points settled with the tests.** (a) Decision 20's name rule adds nothing beyond the 150 km rule; its
    effect is that a name match alone no longer covers. (b) A JSON `NaN`/`Infinity` token anywhere in the map file
    makes it unreadable (exit 1). (c) Tabs and newlines in map names become `?`. (d) For Decision 21, "skipped"
    means the export command is not called. (e) Decision 17's 200-character limit applies after escaping.
    (f) Decision 24 counts every listed submission, accepted or rejected. (g) S5 step 3's map-name match and step
    4's "every flagged resort as missed" are replaced by Decisions 19 and 4.
29. Decision 20's note fires above **30** flagged resorts per submission, not 10: on the first live run one
    normal Alps report covered 20 (Swiss resorts lie close together), so 10 would be noise.
30. **Last review notes (accepted).** (a) Export files larger than 8 MiB (`MAX_EXPORT_BYTES`) count as "could not
    be read". (b) The Decision 20/29 count includes resorts that an open market also covers. (c) Picking the window
    with the highest mean favours 4-day windows (a longer total can only grow); accepted, since the report is a
    prompt to look, not a line. (d) Known limit, follow-up: a stolen PowScout token could still spread picks over
    several submissions of 30 or fewer, and a pick's name is never checked against its point; the bounded windows
    (Decision 20) limit this to the next ~2 weeks.

## Station basis (2026-12-05, after the first live runs; binding)

Found live: storm watch flagged Mt Hood Timberline (map 111 cm at the 2586 m summit) and Kurodake (8-22 cm) as
missed, but at the settlement stations the opening-odds tool forecast 16.9 cm (expected 14.9 cm after the factor;
fair line 6 in) and 6.0 cm. Markets settle at the station, so a resort with a settlement station is judged at the
station, on the opening-odds basis. One rule for every region; no per-region cases.

31. **Which resorts.** A resort is judged at the station when at least one of its enabled entries has
    `kind: station`, `metric: DEPTH_GAIN` and a `station` block (lat, lon, elevation_m). All other resorts (the
    report-only ones, and `HN_SUM` station entries) stay on the summit numbers as before, and their lines say
    `summit`. A resort with several such entries is judged on each of them; the best window over all of them
    counts (Decision 33's order, then the lowest source id), and the line names that entry's station.

32. **The station helper** `oracle/tools/storm-watch/station.ts` (node, like resorts.ts):
    `node oracle/tools/storm-watch/station.ts --sources <path> --table <factors.json> --now <unix s>`.
    storm-watch.py passes its own `--sources`, the default table `oracle/tools/opening-odds/data/factors.json`
    (no new storm-watch flag) and its `--now` as whole unix seconds. The command is a module constant
    `STATION_CMD`, like `RESORTS_CMD`.
    - Reads sources.yaml with `loadSources` (lock `sources.lock.json` beside it, via `lockPathFor`) and the table
      with `loadPinnedTable` (pinned to history.json, A2). The proxies file (`loadProxies`) is read only when an
      `nwac` entry is present; if it is refused, only the nwac entries become `unavailable` (reason = the message).
    - It contacts only `api.open-meteo.com` (the deterministic endpoint; never the ensemble one, never a station
      host, no NWAC ledger, no consent check: no station data is read). Same fetch rules as price.ts `fetchOne`:
      GET, no redirects, 30 s timeout, 8 MiB cap, the opening-odds `USER_AGENT`; bodies decoded with
      `decodeForecastBody`. `fetchOne` is not exported today: export it (and `USER_AGENT`) from price.ts rather
      than copy it.
    - **Locations.** One location per distinct (lat, lon, elevation_m) of the qualifying entries (entries sharing a
      station share it). Up to 25 locations per request, comma-separated `latitude`, `longitude`, `elevation` in the
      same order, otherwise exactly the `detUrl` query (same hourly variables, the four `DET_MODELS`,
      `timezone=GMT`); `start_date` = UTC date of now, `end_date` = UTC date of now + 168 h. Requests run one after
      another, at least 1 s apart. Response: for one location a JSON object, for several a JSON array whose length
      equals the location count, matched by index (when an element has `location_id`, it must equal its index).
      Anything else, a network error, or status ≠ 200 is a failed batch: every entry of that batch is
      `unavailable` (reason from `failureReason` when there is one).
    - **Windows per entry.** Day boundaries are `resolveLocal(day.tz, d, day.ends_at)` for consecutive local days
      `d` (a null boundary, DST gap or fold, ends the run of days). Candidates are `[b_i, b_{i+n}]` for n = 2, 3, 4
      with `b_i > now` (price refuses a started window) and `b_{i+n} ≤ now + 168 h`; each candidate must also pass
      `windowDays(day, start, end)` with `n` days, and lie on whole UTC hours (else skipped silently, as price would
      refuse it).
    - **Numbers per window, exactly as price.ts.** `parseDeterministic(JSON.stringify(element), windowHours(start,
      end), elevation_m)`. A `forecast incomplete: <model>` refusal skips that window (all four models must cover
      it; unlike the summit there is no 3-of-4). Any other refusal (malformed, Open-Meteo error, elevation more than
      1 m off, implausible) makes the whole location `unavailable` with that message. Then `F = r1(Σ snow_mm / 4)`
      (mm), `T` = r2 mean of the non-null `t_wet_c` (null if none), `band = bandOf(T)`,
      `lead = r2((start − now) / 3600)`, `tn = tableFor(table, n)` (missing table → window skipped),
      `chooseFactor(tn, key, region, band, lead, proxy)` with `key = network:station_id`.
    - **Region (no owner flag here).** The station's table region when the key is a table station; else, for an
      nwac station with a proxy, the proxy's table region; else `none` (pooled). It is passed as
      `resolveRegion(table, tn, n, key, null)` for a table station and with that flag otherwise. If
      `resolveRegion` or `proxyFor` refuses, the window uses region `none` without proxy and carries
      `"region_note": "<message>"` (the price tool would refuse; the report says so). `price` with `--region`
      may differ for unknown stations: storm watch never guesses a region.
    - **Expected snow.** Each model's adjusted total in mm is `exp(log_f)·(m + 10) − 10` on that model's
      `snow_mm`; stored as whole tenths of a cm = `Math.round(max(0, x))` mm, written as cm with one decimal. The
      station's expected snow is the same formula on `F` (the point line before `pointLineMm` rounds it). The
      judged mean (Decision 33) is the mean of the four adjusted totals; it equals the expected snow except for
      rounding and the clamp at 0.
    - **stdout**, exit 0: one JSON object `{"format":"pow.storm-watch-station/1","now":<unix s>,"sources":{"<id>":
      {"station":<name>,"key":<key>,"elevation_m":<number>,"windows":[{"start":<unix s>,"end":<unix s>,"days":n,
      "F_cm","expected_cm","models_cm":{"ECMWF","GFS","ICON","GEM"},"adj_models_cm":{…},"T_c":<number|null>,
      "band":"cold"|"mild"|"warm"|null,"f":<r4>,"region":<text>,"region_note"?:<text>}]}},
      "unavailable":{"<id>":"<reason>"}}`. cm values with one decimal; model names in that fixed order mapped from
      `DET_MODELS`. Every qualifying entry appears in exactly one of `sources` or `unavailable`; an entry with no
      window left is in `sources` with `"windows": []`. Reasons: control characters removed, at most 200
      characters.
    - Exit 2 for a bad command line; exit 1 (message on stderr, nothing on stdout) when `loadSources` or the table
      is refused. Network failures never make it exit non-zero.

33. **Judging at the station.** storm-watch.py calls the helper once per run, through `run_cmd` with its own
    timeout `STATION_TIMEOUT_S = 180` (the Decision 22 process-group handling; `run_cmd` takes the timeout as an
    argument). For each station window it runs the existing `classify` on the four adjusted totals in tenths
    (`round(cm × 10)`): storm = mean ≥ 20 cm, or mean ≥ 10 cm with two models at ≥ 20 cm; close call = mean
    ≥ 15 cm, or mean ≥ 10 cm with one model at ≥ 20 cm. A `warm` window (T ≥ +0.5 °C, which price blocks) that
    classifies as a storm becomes a close call marked `warm at the station`. Order, over all windows of all the
    resort's station entries: storm before close call; highest exact judged mean; shorter; earlier start; lowest
    source id. Coverage (open markets, PowScout picks) is checked on that window, unchanged. Station windows start
    strictly after now and sit on day boundaries; summit windows keep S3's 3-hour grid.

34. **Summit beside station.** A station-judged line keeps the resort part of today's line and replaces the
    numbers with, for example:
    `station 14.9 cm at Mt Hood Test Site SNOTEL 651, 1640 m (models 16.9 cm, f 0.89, mild, −0.5 °C; ECMWF 13.3,
    GFS 32.7, ICON 13.3, GEM 0.4) · summit 111.0 cm`. The first figure is the judged mean (rounded to 1 decimal);
    the per-model figures are the adjusted totals; `models` is `F`. With a `region_note`, `; region none: price
    would refuse (<note>)` is added. The summit figure is the map's four-model mean over the map blocks lying
    fully inside the station window, `≈` in front when those blocks cover less than the whole window (a day
    boundary off the 3-hour grid), `summit n/a` when the map has no point or fewer than `MODELS_MIN` models
    cover those blocks. Summit-judged lines start with `summit` and are otherwise unchanged. The section headings
    stay; the first Notes line says `Judged at the settlement station for N resorts, on the summit for M.`

35. **When the station numbers are missing.** A resort whose station entries are all `unavailable`, or that have
    no window at all, falls back to the summit numbers with the label `summit (station forecast unavailable)`.
    A resort with windows that are all below the close-call line is simply not listed (the station basis decides,
    see 38). If the helper itself fails (exit ≠ 0, timeout, stdout over 1 MiB, or output that fails the checks
    below), the run does not fail: every resort is judged on the summit and Notes says
    `Station forecasts unavailable (<reason>): judged on the summit.`
    **Helper output is checked strictly** (it is our code, but it carries third-party numbers): `parse_json`
    (no NaN, depth limit); exactly the format above; `now` equal to the value passed; every id is an integer that
    is one of the S1 resorts' `source_ids`; `station` and `key` strings; numbers finite, every cm value
    0 ≤ cm ≤ 500 with at most one decimal, `f` > 0, `days` in 2..4, `start < end`, `end ≤ now + 168 h`, band one of
    cold/mild/warm or null, all four model names present. A bad window is dropped and counted in Notes
    (`Station windows dropped as malformed: N`); a bad top-level shape is a helper failure. Station names, keys,
    reasons and region notes go through `md_escape` (≤ 80 characters) like every other name.

36. **Unchanged.** Read-only (never opens markets, sends messages or writes outside `~/storm-watch`), the same cron
    line (node is already on its PATH), the same report files, the same PowScout and market checks. "Security and
    limits" gains one exception to "no network calls": the helper's Open-Meteo requests (Decisions 32, 37); the
    Python job itself still makes none. Tests never contact Open-Meteo: the TS tests inject `io.fetch` (and
    `io.sleep`), the Python tests point `STATION_CMD` at a fake script.

37. **Load.** Today 50 qualifying entries, 46 distinct locations → 2 requests per run, 8 per day; Open-Meteo counts
    each location as at least one call, so about 200 calls a day (far under its 10 000/day free limit). The
    request count is `ceil(locations / 25)` per run and grows only with the sources. The map step still makes no
    requests.

38. **A summit storm hidden by the station is still mentioned.** When a resort is judged at the station and is
    not listed, but its summit numbers (S3) would have made it a missed storm, Notes gets one line
    `Summit storms not seen at the station: <names> (+N more)` (at most 10 names). This keeps a Mt Hood-like case
    visible without calling it missed.

39. **Tests to add.** TS (`station.test.ts`, fixture sources and a copy of the pinned table): one- and
    multi-location bodies (object vs array, wrong length, bad `location_id` → batch unavailable); 26 locations →
    2 requests, 1 s apart; day-boundary windows for a UTC-8 and a UTC+9 entry, start = now excluded, end at
    exactly now + 168 h included; incomplete model → window skipped; elevation off by 2 m → location unavailable;
    the Mt Hood numbers (F 169.4 mm, log_f −0.117758 → expected 14.9 cm, adjusted 13.3, 32.7, 13.3, 0.4) equal price.ts for the same body;
    unknown station → region none; nwac with proxy → proxy region; proxies file missing → only nwac unavailable.
    Python: station vs summit choice; warm storm → close call; fallback label; helper failure, timeout and
    malformed output → summit for all with the Notes line; ids not in S1 refused; Decision 38's note; summit `≈`
    and `n/a`.

40. **Review amendments (reviewer + security-auditor, and the first live helper run; binding).**
    (a) `scripts/storm-watch.py` keeps LF line endings; a test asserts the file has no `\r`.
    (b) Found live: ECMWF gave −0.03 mm hourly precipitation at Mt Hood, and the whole location (9 PNW entries) went
        unavailable. A `forecast implausible` refusal now skips only the window it is in, like `incomplete` (price
        refuses that same window, so nothing is lost). A location is unavailable only for body-level failures
        (failed batch, malformed body, Open-Meteo error, elevation off by more than 1 m).
    (c) Unavailable reasons are shown: one Notes line `- Station forecasts unavailable for N sources (first: <id>:
        <reason>).`, the reason through md_escape cut to 80.
    (d) station.ts: only `Refused` is caught around tableFor/resolveRegion/chooseFactor (anything else is a bug and
        exits 1); if the fallback chooseFactor with region `none` also refuses, that window is skipped, never the
        location.
    (e) Every close call whose band is `warm` says `warm at the station` (also one that was a close call anyway).
    (f) Stricter Python window checks: `start > now`; `days·20 h ≤ end − start ≤ days·26 h`; `0 < f < 10`;
        `−60 ≤ T_c ≤ 50`; `0 ≤ elevation_m < 9000`. An `OverflowError` (or any ArithmeticError) while checking the
        helper output is a helper failure (summit fallback + Notes), never a failed run. An OSError without strerror
        prints its str().
    (g) The helper has a total budget of 150 s: a batch not started by then is unavailable with reason
        `time budget`, so finished batches still count before the 180 s kill.
