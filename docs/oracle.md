# pow.markets — Oracle v1 (SPEC v0.10, approved 2026-12-01)

> v0.10 (approved 2026-12-01, D40–D45): §19 milestone S design (signer process with a
> network-less key holder, IPC protocol v2, keeper submitter, invariants O25–O36, installer plan, localnet
> rehearsal). Also changes §4.7/§4.8: the backup deadline compares the primary's confirming slot (§19.1b). Supersedes §6.2,
> §6.3, the `0666` fallback of §6.5, and the `DirectoryMode` of §14.3 where §19 says so.

> v0.9 ("batch 2", decisions D20–D37 in §17): date-only stamps (§3.4), unnamed national-service stations
> (§3.1), one named backup source (§4.7), retention and pruning (§3.5), snapshot frequency (§3.5, replaces
> decision 9), Météo-France (§11.2), seasons (§13), PowScout parser changes (Appendix A), `rules.ts` (§4.6),
> display data and the display feed (§13.3), automatic market opening (plan only, §13.4).
> v0.9 (D38): manual creation and settlement tools for the devnet beta (§18), until the readers and checkers run.

> Maintained by the `architect` role. Referenced from SPEC.md §6.7. **No program change.** Devnet and localnet only.
> Builds on docs/services.md (shared rules §1, keeper §2). Where this document changes the keeper, the
> change is listed in §7 and must be copied into docs/services.md §2.4/§2.5/§5 when this version is approved.

**In plain words**

1. We pick resorts the way a snowboarder chases powder: watch the storm, pick the resort closest to where it
   hits hardest, cross-check it by hand (you, or SnowBot, on snow-forecast.com), then settle on **the snow
   report or weather station the resort itself uses and shows on its own website**.
2. Before a market opens we check that the resort's own source can be read by a computer, gives a dated
   daily new-snow number, and can be saved by us. If it can't, the market goes to the next-best resort in
   that storm.
3. Resort pages usually keep no history, so from the moment a market is created, three separate "result
   checkers" each save a copy of the resort's page every hour, and every 15 minutes around the time the
   resort usually updates it (v0.9, D24; national weather-service files once or twice a day). The first saved copy that shows a dated
   number for a day decides that day. If the resort later changes the number, we keep the first one and
   warn you.
4. When at least two checkers have exactly the same result, the keeper robot collects their signatures and
   sends the result to the chain. A checker only signs what it saw itself.
5. If the resort's page never shows every day of the window, nobody signs and the market becomes VOID 72
   hours after the window, as the rules say. A missing day never counts as zero.
6. SnowBot suggests each resort and the source it trusts there; our checker verifies that source on its
   own. After a storm SnowBot may send its own total; if it disagrees a lot with the oracle you get a
   warning in time to challenge, but SnowBot never decides a result.
7. snow-forecast.com is only ever looked at by you or SnowBot when choosing a resort. Our server never
   logs in to it, never downloads from it, and it never settles anything.
8. On devnet all three checkers run on the same server. That is fine for testing but not truly independent:
   someone who takes over that server gets all three keys (§6.5).

---

## 1. Components and who owns what

| Module | Location | Owns | Reuses |
|---|---|---|---|
| Shared infra | `services/common` (exists) | config, cluster guard, IDL coder, keys (`loadKeypairFile`), role cross-check, logging, SQLite | — |
| **Report codec (moved)** | `services/common/src/report.ts` (new home) | `buildReport` (moved from keeper, unchanged), new `parseReport(bytes) → ReportFields` (inverse; throws on length ≠ 175, bad tag, outcome > 1) | `services/keeper/src/report.ts` becomes a re-export so TEST-CONTRACT imports keep working |
| **Alerts (moved)** | `services/common/src/notifier.ts`, `services/common/src/alerts.ts` | `Notifier`, `LogNotifier`, `AlertOutbox` (code unchanged; `AlertKind` widened to include the §9 kinds) | keeper files become re-exports |
| ed25519 instruction, tx builder, send/confirm, error classifier | `services/keeper` (exists) | the only code that builds and submits `propose_resolution` | — |
| **Submitter** | `services/keeper` (changed, §7) | `RemoteSigner`, `SignerQuorumObservationSource`; collecting signatures; submission | report codec |
| **Oracle library** | `oracle/src/` (new) | sources.yaml loader, fetch + snapshot archive, extractor engine and per-resort parsers, unit conversion, measuring days, pin store, settlement computation, canonical series, `raw_data_hash`, rules-text rebuild | common (config, cluster, IDL, keys, log, db, report codec, alerts) |
| **Signer service** | `oracle/src/signer/` (new), one process per key | own snapshot scheduler, own archive, own pins, answers `observe` / `sign` on its local socket, watcher (§8) | oracle library |
| Fixtures, parser tests | `oracle/fixtures/`, `oracle/test/` | recorded snapshots per resort source; station history where it exists (§12) | oracle library |
| Tools | `oracle/scripts/` | `probe-source.ts` (one live fetch, manual only), `record.ts` (record-before-listing helper, §3.8), `evidence.ts`, `verify-evidence.ts` | oracle library |
| Pick inbox (design only, §13) | built later with the scout / website | stores SnowBot picks as untrusted data | common |

Rules:
- The oracle never builds or sends a transaction and loads no fee-payer key. The keeper is the **only
  submitter** and never holds an oracle key on devnet (services.md decision 4 stays true). (v0.9, D38) Sole
  exception: the interactive admin tools in `oracle/src/admin/` (§18), never a service.
- `oracle/` is its own npm package with the `services/` stack (TypeScript strict, erasable syntax, Node 24,
  web3.js 1.98, `node:sqlite`). It imports `services/common/src/*.ts` by relative path; `tsc` uses the repo
  root as `rootDir` (`oracle/dist/oracle/src/...`, `oracle/dist/services/common/src/...`).
- No duplicated report, ed25519 or tx code in `oracle/` (a test greps `oracle/src` for the domain-tag literal
  and for `Ed25519SigVerify`; only the import of the common codec may mention them).

## 2. From storm to settlement

**Selection (SPEC §6.5, off-chain, human-approved; nothing here ever settles):**
1. The scout (Open-Meteo storm scout, next project) finds an approaching storm and ranks resorts by
   expected snow near the storm's peak.
2. Cross-check: SnowBot (reading the project lead's own snow-forecast.com account in its own browser) posts its
   storm pick to the inbox, **naming the settlement source it trusts for that resort** (§13). The scout
   compares the pick with its own Open-Meteo numbers. The project lead does no manual source research.
3. The data-verifier checks SnowBot's suggested source **independently** against §3.2 (the resort's own listed
   source, a station the resort names, or (v0.9) a national-service station meeting D21, §3.1; dated daily new
   snow; measured, not modelled; machine-readable; archivable). SnowBot's suggestion is untrusted input, a
   lead and nothing more. If it fails, the data-verifier tries SnowBot's next pick, then a station the resort
   names, then a D21 station; if none passes, no market for that storm.
4. oracle-dev adds the resort source to sources.yaml (status `recording`), with its parser and the
   recorded snapshots as fixtures; after the release the checkers record it (§3.8). Once the
   record-before-listing rule is met it becomes `enabled`.
5. The project lead approves; the admin creates the market with that `source_id` and the rules hash.

**Settlement (each signer a, b, c independently; keeper as submitter):**

```
signer: snapshot every recording/enabled source on its own schedule (§3.5) → archive raw bytes (sha256, fsync)
        → parse (pure, versioned) → pin the first dated value per measuring day (§4.1) → per market, compute
        the observation (§4.2)
keeper (120 s): observe(market) on a, b, c → group equal observations → a group with ≥ threshold members →
        proposalFor (existing) → build report (nonce = chain now) → sign on the group members in Config order
        → verify each signature → [ComputeBudget?] [ed25519] [propose_resolution] → confirm
signer watcher: market Proposed → recompute at the on-chain observed_until → agree, or proposal_mismatch alert
```

## 3. Resort sources and adapters

### 3.1 What a source is

One sources.yaml entry = **one resort's settlement source**, added on demand when a storm picks that resort.
It is exactly one of:
- `resort_report`: the resort's own official snow report (an HTML page, or better the JSON/CSV feed that page
  itself loads); usually a rolling page with no history;
- `station`: a weather station **that the resort's own website names** as its snow measurement (resort-owned,
  or government: MeteoSwiss, GeoSphere, JMA, NOAA COOP via ACIS …), **or** (v0.9, D21) an unnamed
  national-service station that meets all of these:
  1. it publishes a **measured daily new-snow** value from exactly one of these networks, each pinned to one
     host and one field (`station.network`; the entry's `endpoint` host must equal the pinned host; anything
     else is refused at load):

     | `network` | Pinned host | The one allowed field |
     |---|---|---|
     | `meteoswiss` | `data.geo.admin.ch` | `hns000d0` |
     | `geosphere` | `dataset.api.hub.geosphere.at` | `shneu_manu` |
     | `meteofrance` | `meteofrance.s3.sbg.io.cloud.ovh.net` | `HNEIGEF`, with quality flag `QHNEIGEF` 0 or 1 |
     | `jma` | `www.data.jma.go.jp` | `降雪の深さの合計` |
     | `noaa-acis` | `data.rcc-acis.org` | element `snow` |
     | `eccc` | `api.weather.gc.ca` (climate-daily) | `TOTAL_SNOW` |

     Never SNOTEL (depth or SWE) and never SLF IMIS `HN_1D` (modelled);
  2. it is at most **5.0 km** (great-circle) from the resort (`station.resort_lat/resort_lon`, the resort village
     or base area). The loader recomputes the distance from `resort_lat`/`resort_lon` and the station's `lat`/`lon`
     and refuses a declared `distance_km` that differs from it by more than 0.05 km. The coordinates are
     self-declared, so the data-verifier checks `resort_lat`/`resort_lon` (and base/top) independently against the
     resort's own website at admission; they are not otherwise trusted;
  3. its elevation `e` satisfies `base − 300 m ≤ e ≤ top` (inside the resort's base–top range, or at most
     300 m below the base);
  4. it has **real history** (≥ 3 seasons, or as many as published) and passes the §12 backtest;
  5. the market question names the station as a valley measurement: the rules `{resort}` text is exactly
     `{resort} ({station.name}, valley measurement)`, at most 120 characters (checked at load), e.g.
     `Zermatt (MeteoSwiss Zermatt ZER, valley measurement)`. One helper in `rules.ts` builds it
     (`d21Resort(resort, stationName)`), used by the loader, the signers, the admin tools and the web app.
  For such station markets the scout computes the forecast and the fair line at the **station's** coordinates
  and elevation, not the resort's. Station sources often have history.

D21 entries carry `named_by_resort: false` and
`station: { name, network, station_id, lat, lon, elevation_m, distance_km }` (plus the entry's top-level
`resort_lat`, `resort_lon`, `resort_base_m`, `resort_top_m`, §3.9) instead of `listing`; the loader recomputes
`distance_km` and checks rules 1–3 and 5 (all frozen once enabled).

Each entry records the **resort listing**: the URL of the resort's page that names or shows the source, the
quoted sentence, and the sha256 of our archived snapshot of that page at approval (`listing`). This is the
evidence that the resort itself uses the source.

### 3.2 Admission checks (the data-verifier's §6.4 items, technically)

A resort source can be added only if all hold:
1. **Resort-listed:** it is the resort's own report, or the station its website names (`listing`), or (v0.9)
   a national-service station meeting all of §3.1 D21 rules 1–5.
2. **Machine-readable:** plain HTTPS GET returns the number in the response bytes (HTML, JSON, CSV, XML)
   without running JavaScript; for JS-rendered pages, the JSON endpoint the page itself calls is used if it
   is public, needs no login, cookie dance or short-lived token, and is served by the resort or the provider
   the resort names (§3.6).
3. **Daily new snow:** a field that is the resort's daily new-snow figure (e.g. "new snow 24 h", "neve
   fresca", JMA `降雪の深さの合計`), not snow depth, not "since lifts closed" or an hourly rolling sensor
   value unless that is exactly what the resort calls its daily new snow and the rules can name it.
4. **Dated:** the value can be tied to a calendar date from the response itself (§3.4).
4a. **Measured, not modelled:** a figure the resort or its feed labels as modelled, forecast or
   model-derived, or that comes from a forecast provider, is refused, even when it is the resort's or the
   operator's official feed. Examples: SLF's `HN_1D` for station FNH2 (L'Ecreuleuse) on `measurement-api.slf.ch`
   comes from SLF's snowpack model (and is kept only 7 days), so it is refused; Georgia's state operator feed `mta.ski/api/resort-conditions` gives
   `newSnow24hCm` with `provider: "Snow-Forecast.com"` and `isModeled: true`, and gudauri.com says "New snow is
   the modelled snowfall"; both can never settle. Parsers anchor on such flags: a payload that says
   `isModeled: true` (or names a forecast provider) is `error: "schema"`.
5. **Archivable:** no bot challenge, `robots.txt` does not disallow the path, a polite cadence is accepted
   (no 429 during recording), response ≤ 5 MiB.
6. **Recorded:** the record-before-listing rule (§3.8) is met.

### 3.3 Interface (`oracle/src/adapter.ts`)

```ts
export interface FetchRequest { url: string; accept?: string } // GET only, HTTPS only
export interface RawResponse {
  url: string; final_url: string; status: number;
  headers: Record<string, string>; // lower-cased; only content-type, content-length, date, last-modified, etag
  body: Uint8Array; body_sha256: string; fetched_at_ms: number; // wall clock
}
export type DayValue =
  | { day: string /* YYYY-MM-DD measuring-day label */; mm: number; final: boolean; stamp?: string /* as printed */ }
  | { day: string; missing: true; reason: "blank" | "not_measured" | "absent" | "flagged" };
export type ParseResult =
  | { ok: true; days: DayValue[]; undated?: true }
  | { ok: false; error: "schema" | "units" | "range" | "format" | "date" | "empty" | "http"; detail: string };
export interface Parser {
  readonly id: string; // "<engine>@<version>#<sha256(extract spec) first 12 hex>"
  requests(src: SourceEntry, from: string, to: string): FetchRequest[]; // deterministic
  parse(src: SourceEntry, responses: RawResponse[]): ParseResult;      // PURE
}
```

**Engines, so the framework grows fast.** Most resort parsers are not new code: they are a declarative
`extract` spec in sources.yaml run by a shared, reviewed engine:
- `html-fields@1`: CSS selectors (a small built-in selector subset, no script execution) for the value, unit
  label and date/stamp; **anchors**: selectors and exact texts that must be present (page title, the field's
  label text, the station/resort name), else `error: "schema"`.
- `json-path@1`: JSONPath-lite paths for value, unit, date; anchors = required keys and exact values.
  (v0.9) Optional `json_after: "<literal>"`: the body is HTML; the engine finds the literal exactly once and
  decodes the one JSON object that follows it (strict JSON, no JavaScript run); not found, found twice, or not
  valid JSON → `error: "schema"`. Used by Alta (`window.Alta = `) and the Vail template (`FR.snowReportData = `).
- `csv-columns@1`: delimiter, encoding, header row exact match, column names, date format.
- (v0.9) `text-regex@1`: plain-text bodies; per field one anchored line regex (`^…$`, multiline, exactly one
  match, else `error: "schema"`) with one capture group; anchors = exact lines that must be present. Used by
  the Snowbird/Mt Bachelor `agent-friendly/snow-reports` feed.
- Code parsers for government station feeds (`meteoswiss-nime@1`, `geosphere-klima@1`, `acis-stndata@1`,
  `jma-etrn@1`, (v0.9) `meteofrance-quot@1`, `eccc-climate-daily@1`). For a D21 station entry the engine is pinned to its network (meteoswiss → meteoswiss-nime@1, geosphere → geosphere-klima@1, meteofrance → meteofrance-quot@1, jma → jma-etrn@1, noaa-acis → acis-stndata@1, eccc → eccc-climate-daily@1) and `parser.extract` has exactly `field` (plus `flag`, `flag_ok` for meteofrance), nothing else from the earlier research (§11.2).

The extract spec is hashed into the parser id, so changing a selector is a new parser version. **Purity of
`parse`:** no clock (it may read only `fetched_at_ms` of its input), no network, no file system, no
randomness, no locale or `Intl` number parsing, no `parseFloat`/`Number()` on decimals, no floating point on
any value. Same bytes + same parser id → same result, byte for byte.

**Fail closed.** Any deviation from the anchors, content type, unit label or date format → `ok: false` for
the **whole response**; never "the values it could read". HTTP ≠ 200, an HTML error page, a bot-challenge
page, an empty or truncated body → `ok: false`. One out-of-range value (§3.7) fails the whole response.

**Missing is not zero.** Blank, `-`, `n/a`, `null`, a documented "not measured" flag, or a day absent →
`missing`. Only a published number or a marker the source documents as zero/trace (`markers`, §3.7) is a
value. Values marked as accumulated over several days are `missing` for every day involved. HN is never
derived from snow-depth changes.

### 3.4 Dated values and measuring days

Each source declares `tz` (IANA, the resort's local zone, used in the rules text) and a measuring day
`day: { tz, ends_at, label }` (`label: end`: day `D` covers `[D−1 at ends_at, D at ends_at)` in `day.tz`;
`label: start`: `[D at ends_at, D+1 at ends_at)`; `ends_at` must not fall in a DST gap/fold for the next 10
years, checked at load).

**What counts as a dated value:**
1. **Per-day series** (station feeds, resort pages with a table of days): the date printed next to each value
   is the day label. Dated.
2. **Rolling "24 h new snow" plus an "updated at" stamp** (typical resort report): the stamp must carry a
   **date** (e.g. `29.11.2026 07:45`, `Nov 29, 7:45 AM`, an ISO timestamp in the HTML or JSON). The source
   declares `report: { field, stamp, stamp_window: ["05:00", "11:00"], tz }`. A snapshot whose stamp `T`
   (local, `report.tz`) lies inside the stamp window of local date `L` gives the value for the measuring day
   labelled `L` (the day that ends at `L ends_at`, with `label: end` and `ends_at` the resort's nominal
   morning report time). A stamp outside the window (e.g. an afternoon "since 08:00" update) is recorded as
   `intraday` and never pinned.
3. **No date on the page** (only a time like "updated 7:45", or no stamp at all): `undated`, **never pinned**.
   We never take the date from our own fetch time. A resort whose page carries no date fails admission
   (§3.2 item 4); if a date disappears during a market, the parse is `error: "date"` (`parser_drift`).
   **Time-only stamps are refused** at admission (v0.9, D20).
3a. **Date-only stamps** (v0.9, D20; e.g. `Saturday, Nov. 28, 2026`, `2026.11.30` with no time): accepted only
   when **all** hold. The source declares `report: { stamp_kind: date-only, … }` (frozen; default `full`).
   - Admission needs the full 3-day recording (§3.8, at 15 min); **never the fast path**.
   - The recording shows, for every recorded morning, **at most one value change**, and all changes (value or
     printed date) fall inside the source's learned update window (§3.5: median page-change time ± 1 h, so at
     most 2 h long). Any change outside it, or two changes in one morning → not admitted.
   - The printed date `L` gives the measuring day labelled `L` (as item 2). A value is pinnable only from a
     snapshot whose `fetched_at` (local, `report.tz`) is **at or after the learned window opens on date `L`**;
     earlier snapshots showing date `L` are recorded, never pinned. `L` later than the local fetch date →
     `error: "date"`; `L` more than 1 day before it → `error: "date"` (detail `stale_stamp:`).
   - **Stale guard:** if the value is non-zero and equals the last value this signer saw under an earlier
     printed date, the snapshot is **not pinned** and raises `stale_value` (one per source and day). A later
     snapshot with date `L` and a different value can still pin; a repeated `0` pins normally.
   Alta needs none of this: its embedded `window.Alta.weather.snowfall.history[]` rows carry their own date
   (`reported_at`), so they are a per-day series (item 1) with `day: {tz: America/Denver, ends_at: "00:00",
   label: start}` and `publish_lag_min: 540` (first pin at 09:00 local the next day). Alta edits rows for up to
   4 days; those edits are revisions (§4.1).
4. A stamp more than 10 minutes in the future of `fetched_at_ms`, or older than 48 h for a page that claims to
   be today's report, → `error: "date"`. Only the report's **own** update stamp counts: a "today" date
   elsewhere on the page (header, clock widget, weather box) is ignored. Kaimaktsalan shows today's date next
   to April figures; a parser anchored on that date would pin stale data.
5. **Day and month without a year** (e.g. Nozawa `11/29 07:30 更新`): the year is the unique year that puts the
   stamp within the 48 h before `fetched_at_ms`; if no year does (a stale page), the value is `undated`. The
   day and month always come from the page; only the year is completed.
6. **Split fields** (e.g. Nozawa "yesterday 15:00 → 08:00" and "since 08:00 today"): exactly one field is the
   settlement field, named in `extract` and in the rules text (the overnight field, with its exact hours);
   the other is ignored. If the resort has no field covering a full day, the rules text must say which hours
   are counted, so traders know it undercounts.

**Window mapping.** The window's days are the measuring days whose span lies inside
`[window_start, window_end)`. Valid only if both ends are exact day boundaries (the days tile the window);
else **unmappable**: never signed, alert `window_unmappable`, and the data-verifier rejects such markets.
(v0.9 review) `windowDays` (`oracle/src/days.ts`) walks at most **400** measuring days; a longer window throws
(treated as unmappable). Real windows are ≤ 7 days (SPEC §6.4 item 10), so the cap only bounds bad input.
For rolling resort reports, the day boundary is the resort's nominal report time; snow that falls around that
time may be counted by the resort in either day. This fuzziness is the resort's own and is accepted.

**Time zone.** The rules text's `time_zone` must equal the source's `tz`; the measuring day may be defined in
another zone (`day.tz`, e.g. UTC for MeteoSwiss).

### 3.5 Snapshots: cadence, archive, gaps

- **Who and when.** Every signer snapshots every `recording` or `enabled` source on its own schedule, from the
  moment the source is released (record-before-listing, §3.8), and in any case from market creation, until
  every market on it is finalized or past `window_end + 72 h`.
- **Cadence (v0.9, D24; replaces decision 9 and the former 15/5-minute rule).** Slots are wall-clock aligned
  (0–30 s random jitter per signer).
  - **National station files with history** (MeteoSwiss, GeoSphere, Météo-France, JMA, NOAA ACIS, Environment
    Canada): once or twice a day at the source's `fetch_at` list (1–2 UTC times `"HH:MMZ"`, after the
    provider's usual publish time), e.g. MeteoSwiss `["08:30Z","12:30Z"]`, Météo-France `["07:30Z"]`. If the
    **expected day** (the latest day with `day_end + publish_lag_min ≤` the slot time) is missing, retry
    hourly until it appears, or until `window_end + 72 h` of the last open market on the source (with no open
    market: until the next `fetch_at` slot).
  - **Resort pages and feeds with no history:** hourly on the hour, plus every 15 min inside the source's
    **learned update window** = median local page-stamp time ± 1 h (for date-only stamps, D20: the median
    local time at which the page changed), learned from the 3-day recording and refreshed daily from the
    stamps of the last 14 days (stored per source; a change > 30 min raises `update_window_moved`).
  - **Recording** (`recording` status, §3.8): every 15 min all day, whatever the kind, so the window can be
    learned.
  - "First published value locks" is unchanged: with hourly snapshots the pin is the first snapshot that
    shows the dated value.
- **Archive before parse.** Body → `<state>/archive/<sha256[0:2]>/<sha256>.bin` (temp name, `fsync`, rename;
  identical bodies stored once), then a `fetches` row (source, URL, status, headers subset, body sha256,
  fetched_at, slot), then the parse result on that row. A fetch that could not be archived is not parsed.
- **Fetch rules.** HTTPS only, default CA validation (`NODE_TLS_REJECT_UNAUTHORIZED=0` or
  `NODE_EXTRA_CA_CERTS` → refuse to start), 30 s timeout, body cap 5 MiB, redirects only to `allowed_hosts`
  (max 3), User-Agent exactly `PowMarketsOracle/1.0 (+https://pow.markets)` on every request (v0.9, D27;
  never a personal email; a site that blocks it is dropped, never worked around), `robots.txt` honoured (re-checked daily; a new disallow
  stops fetching that path and alerts). We never bypass bot protection: no challenge solving, no browser
  impersonation, no proxies, no cookies other than what plain HTTP returns.
- **Retention (v0.9, D23; replaces "forever / 90 days").** A daily prune job inside each signer
  (`oracle/src/signer/prune.ts`, 03:00 UTC, own archive only) deletes **raw bodies** only:
  - A snapshot is **linked** to market M if its source is M's `source_id` or M's backup (§4.7) and
    `window_start − 96 h ≤ fetched_at ≤ window_end + 96 h`. M is **final** when a fresh chain read shows
    `Finalized`, or `Proposed` with chain `now ≥ dispute_deadline`, or `Trading`/`Created` with
    `now ≥ window_end + NO_DATA_TIMEOUT`; the signer stores `final_seen_at` the first time it sees this.
  - A linked body is deleted when **every** market it is linked to is final with `final_seen_at + 30 days ≤
    now`, re-confirmed by a chain read in the same run. `Disputed` is never final.
  - An **unlinked** body (recording, catalog checks) is deleted when `fetched_at + 14 days ≤ now` and the
    run's full market scan succeeded.
  - A body shared by several fetch rows (same sha256) is deleted only when every row allows it; the same
    rules apply to `<state>/evidence/*/bodies/`.
  - **If any chain read in the run fails, or any market's status cannot be decoded, the run deletes
    nothing.**
  - Kept forever: pins, revisions, fetch rows (URL, status, page stamps, `fetched_at`, body sha256, parse
    result; `body_deleted_at` set on prune), `series` (raw_data_hash, POWOBS text), alerts, and per-source
    behaviour stats (`source_stats(source_id, utc_day, fetches, ok, errors_by_kind, first_stamp_local,
    revisions)`).
  - Disk check hourly: the state filesystem ≥ 70% full → `disk_70` alert.
  - Consequence, stated plainly: after pruning a settlement can still be **checked against the stored hashes**
    (series text, body sha256 per fetch), but the pages **cannot be re-read or re-parsed**;
    `verify-evidence` reports `bodies_pruned` for such markets.
  Optional gzip at rest; hashes are of the uncompressed bytes.
- **Gaps.** A signer's archive has a gap when slots fail or are skipped (source down, our process down).
  - Nothing is ever inferred across a gap. A day whose dated value the signer never captured (the page
    moved on to the next day during the gap) stays unpinned → no NO for that market; YES only if the pinned
    days already reach the threshold; otherwise VOID at 72 h.
  - If a gap precedes a pin, the pin is still this signer's first observation, but it is flagged
    `after_gap` in the evidence (the resort may have shown another value earlier). The other signers'
    archives usually cover the gap; 2-of-3 agreement decides.
  - **Coverage minimum (v0.9):** for each enabled source with an open market, a signer must have, per UTC
    day, a successful snapshot in at least 80% of its scheduled slots, and (resort sources) at least 4 of the
    15-min slots of the learned update window, or (station files) a successful `fetch_at` fetch or retry
    that day; below that → `archive_gap` alert (per signer, source, day). Coverage never changes values; it
    tells the admin how much to trust a pin in a dispute.

**R1 review additions (fetch, robots, archive):**
- robots.txt (RFC 9309): a 200 is cached 24 h; the last good 200 copy keeps being used while a refresh fails. An
  unreachable robots.txt (timeout, network error) or a 5xx blocks fetching for that host only for the current
  slot (cached at most 10 min) and is reported as `network`/`timeout`, never as `robots`; `robots` (and the
  new-disallow alert) is only a real disallow. A 4xx allows everything. Redirects of robots.txt are followed up to
  5 hops, each within `allowed_hosts`. Lines split on CR, LF or CRLF; a group matches our product token
  `PowMarketsOracle` (case-insensitive, compared up to the first `/` or space) before `*`.
- One overall deadline per `get()` (all hops and robots lookups together, 60 s). Resolved addresses are checked at
  connect time: private, loopback, link-local and unique-local addresses are refused (DNS-rebinding guard).
- The process refuses to start when TLS or proxy settings are weakened: `NODE_TLS_REJECT_UNAUTHORIZED` other than
  unset or `1`, `NODE_EXTRA_CA_CERTS`, `NODE_OPTIONS` containing `--use-openssl-ca`, `--use-system-ca` or
  `--use-bundled-ca`, `NODE_USE_SYSTEM_CA`, `NODE_USE_ENV_PROXY`, or any `HTTP(S)_PROXY`/`ALL_PROXY` variable.
- Archive: bodies and DB files are mode 0600 in a 0700 state dir; new parent directories are fsynced; stale
  `.tmp-*` files are swept on open. `afterGap` counts only snapshots whose parse succeeded.
- Engines are strict: no trimming inside a cell, no leading zeros (`0` alone allowed), no stray CR inside a line;
  dates must lie in 1900–2100, a gap between consecutive rows is at most 400 days, at most 40,000 days per response.
- MeteoSwiss (`meteoswiss-nime@1`): requires `encoding: latin1`, `markers.missing: [""]`, `decimal_comma: false` on
  the entry, else `schema`. **New-Year rule:** until the `_d_recent` rollover on 1 January is observed and
  recorded, the data-verifier refuses MeteoSwiss windows that include 30 or 31 December.

**R2a review additions (national-station engines):**
- Météo-France (`meteofrance-quot@1`): the file is chosen by the year of `to + 2 days` (D+2 publication), so a window
  ending on 30–31 Dec reads the new `latest-<Y>-<Y+1>` file. The body must be exactly one gzip member whose CRC32 and
  ISIZE trailer match the inflated bytes. Department codes are `[0-9]{2}`, `2A`, `2B` or `97[0-9]`. New-Year rule as
  for MeteoSwiss: until the rollover is observed, the data-verifier refuses windows including 30–31 Dec.
- NOAA ACIS (`acis-stndata@1`): the observation hour is in local standard time, so an ACIS entry's `day.tz` must be
  a fixed-offset zone (`Etc/GMT+N`) equal to the station's standard offset, and `ends_at` its observation hour. A
  value with obs hour 0 ("not recorded") or a different hour is missing (`flagged`). Any accumulated or flagged form
  (`S`, `<n>A`, `TA`, …) makes every day it covers missing, never fails the whole response, and is not range-checked.
- JMA (`jma-etrn@1`): `n )` (quasi-normal, up to 20% of the source data missing) is **not final** and never pins;
  `n ]` is not final and in practice permanent, so such a day never pins (a market around it can only resolve YES or
  VOID); `--` = 0; `///`, `×`, blank = missing; `#` = flagged. The page's title month must equal the requested
  year and month; the station anchor matches `&` or `&amp;`; months are requested exactly as recorded in the fixtures.
  At most 40,000 days per parse across all responses.
- GeoSphere (`geosphere-klima@1`): a flag of 0 or blank ("unchecked") is still final: the first published value
  counts and later quality control is a later correction (§4.1, D3).

**R2b review additions (resort-page engines):**
- Work limits: the HTML reader charges every element visit (text extraction and `has` scans) to one work budget and
  computes each element's text at most once; a parse that exceeds it is `schema`. Any input line or text longer than
  4,096 characters that a pattern would be applied to fails the whole response (`schema`), never "no match".
- Patterns: must be `^…$` with no top-level `|`; `?`, `*`, `+` and `{m,n}` are all quantifiers; nested quantifiers,
  back-references, look-around and two adjacent unbounded quantifiers whose character sets can overlap are refused at
  load. A capture group that did not take part in the match is "no match", never an empty value.
- Stamp window vs measuring day: the loader requires `stamp_window.from` ≥ `ends_at` − 60 min and `stamp_window.to`
  ≤ `ends_at` + 8 h (local), so a report can only pin a day that has ended (enforced for `settlement: auto` entries; manual entries are
  reviewed when they get their `auto` successor id). A year-less stamp that falls in a DST gap
  is `date`.
- Modelled data: any key matching `is_?modeled` (case-insensitive) with a truthy value, or a `provider` naming a
  forecast service (snow-forecast, open-meteo, …), refuses the response (`schema`, §3.2 item 4a).
- HTML parsing follows the browser where it matters: comments end per the WHATWG states (`<!-->`, `<!--->`, `--!>`);
  `/>` on a non-void element is ignored; `title`, `textarea`, `xmp`, `noscript`, `template` content is text, not
  markup; named entities are looked up as own keys only. A value element must contain a single text node (no child
  elements such as `<sup>`); a `sibling` step that has more than one qualifying candidate is `schema`.

### 3.6 JavaScript pages, bot protection, layout changes

- **JS-rendered pages:** use the JSON/CSV feed the page itself loads (found by the data-verifier in the
  browser's network calls) if it meets §3.2 item 2. **Headless browser: not in v1** (design decision
  §17 Q10). Trade-offs, stated: a bundled Chromium in the signer unit (≈ 150 MB, extra syscalls and namespaces
  that the keeper-style hardening forbids, so it would need a separate, weaker sandbox); it runs the resort's
  untrusted JavaScript on our server; rendering is not deterministic, so we would have to archive the
  rendered DOM plus every network body and parse the DOM bytes; slower and more fragile. Without it, a resort
  whose number exists only after JS runs and has no usable feed is **refused** (next-best resort).
- **Bot protection** (Cloudflare/Sucuri challenge, 403 to plain clients): the resort is refused. If it
  appears during a market: `source_down`, and the market may VOID at 72 h.
- **Layout changes:** anchors fail → `parser_drift` alert, no values. Every resort parser has tests from its
  own recorded snapshots (§12). A fix is a new parser version; pins already made stay.

### 3.7 Units, markers, bounds

A published number is parsed from its decimal text into `(digits: bigint, scale: k)` (regex
`^\d{1,6}(\.\d{1,3})?$` after trimming; a comma separator only with `decimal_comma`; anything else →
`error: "format"`; negative → `error: "range"`), then converted **rounding down once** (SPEC §6.1):

| Unit | Whole millimetres |
|---|---|
| `mm` | `floor(digits / 10^k)` |
| `cm` | `floor(digits · 10 / 10^k)` |
| `m`  | `floor(digits · 1000 / 10^k)` |
| `in` | `floor(digits · 254 / (10 · 10^k))` (1 in = 25.4 mm exactly) |

Goldens: `12.5 cm → 125`, `0.3 cm → 3`, `3.5 in → 88`, `0.1 in → 2`, `1 in → 25`, `0.04 in → 1`. A page showing
both inches and cm uses the field named in `extract` (the one the rules name), never both.

**Markers** (exact strings, documented by the source): `zero` (e.g. JMA `--`, GeoSphere `-1`), `trace` (COOP
`T`: published 0 mm), `missing` (COOP `M`, JMA `///`), `not_final` (a provisional flag on the same feed that
clears within hours, e.g. JMA `]`; treated as missing until cleared). Any other text → `error: "format"`.
Ranges ("10-15 cm", "5+") → `error: "format"`. The unit must match the unit label in the payload.

**Sanity bound:** per day `0 ≤ mm ≤ max_daily_mm` (default 2000; per source only lower) else the whole
response is `error: "range"` and `parser_drift`.

### 3.8 Record before listing

(D38) This section applies only to `settlement: auto` entries. A `manual` entry (§3.9) is `enabled` once the
data-verifier has verified it; its record-before-listing evidence is that catalog check plus the admin's own
reading at settlement (§18).

A source moves from `recording` to `enabled` only when the **released** parser, run by the signers, has
parsed the live source with no `ok:false` other than transient `http` for at least `record_days = 3` days
including at least 3 dated morning reports (or 3 dated days for a series feed), and those snapshots are
committed as fixtures with hand-checked expected values. Recording starts as soon as a resort first appears
in a `PICK` at rank 1–3 and its source passes the data-verifier's check (so backups are recorded too), not
when a market is planned, so resorts that recur in picks are usually ready before a storm's 72 h opening
point (§13).

**No fixed resort list.** PowScout scans every resort in each region (1000+), ranks those in a storm's peak and
walks down until one has a usable source. So most picked resorts are new to us, and the **default admission
path is a declarative entry** (§3.3 engines), not new code:
1. The data-verifier, when its §3.2 check passes, writes a **draft** sources.yaml entry (extract spec,
   anchors, day, markers) and saves the snapshot it checked.
2. oracle-dev turns it into a reviewed entry with a parser test from that recorded snapshot (plus the drift
   set generated from it); reviewer checks it; CI runs the parser tests.
3. Status `recording`; the operator installs the release (sources-only releases need no per-release approval if §17 Q12 is approved). Realistic time from pick to recording: a few hours when the gate reviewers are
   available; code parsers (non-declarative) take a day or more.

**Fast path (design decision §17 Q18; the 3-day rule stays the recommended default).** A resort may be enabled
with less than 3 days of recording only when **all** hold:
- the released parser recognises the exact field and its anchors on the **first** fetch;
- the value is dated by the page's own update stamp carrying a date **and a time** (§3.4; never a date-only
  stamp, D20, and never a source used as a backup, D22), measured (not modelled), and in a `24h` or fixed-hours
  period;
- no bot wall; server-rendered HTML or a JSON feed;
- at least one **fresh update** was observed by us (the report's stamp moved to a new day) before
  `window_start`;
- all three checkers parsed the same value independently from their own snapshots;
- the data-verifier REJECTs on any doubt (no "caveats" approvals on the fast path).
Fast-path markets also: are flagged in the project lead's approval request and in the app; send an alert to the
project lead at creation; are seeded with at most the minimum operational seed (§3.3 "a few USDC").
Honest risk: we know little about how this resort edits numbers, when it really publishes, or how its page
behaves on a storm morning; the first-snapshot rule, the 2-of-3 rule and the dispute window still apply, but a
surprise (late placeholder, re-dated report, layout change mid-storm) is more likely to end in a VOID or a
dispute. Sources with a real history (government stations
the resort names) still need the 3-season backtest (§12) plus 1 day of live recording. A storm therefore
cannot open a market on a never-seen resort the same day; the scout should flag likely resorts early.

### 3.9 `oracle/sources.yaml`

```yaml
version: 1
sources:
  - id: 1                         # source_id (u16), unique, never reused
    key: cervinia-report          # slug: fixture dir, logs
    status: recording             # recording | enabled | retired
    kind: resort_report           # resort_report | station
    resort: "Cervinia"
    region: Alps
    name: "Breuil-Cervinia official snow report"                # exact text in the rules text
    publisher: "Cervino S.p.A."
    url: "https://example.org/snow-report"                       # human URL in the rules text
    listing:                      # evidence that the resort itself uses this source
      url: "https://example.org/snow-report"
      quote: "Neve fresca 24h"
      snapshot_sha256: "<64 hex>"
    metric: HN_SUM
    tz: Europe/Rome
    day: { tz: Europe/Rome, ends_at: "08:00", label: end }
    report: { stamp_window: ["05:00", "11:00"] }               # rolling pages only (§3.4)
    units: cm
    decimal_comma: true
    encoding: utf8
    markers: { zero: [], trace: [], missing: ["-", ""], not_final: [] }
    max_daily_mm: 2000
    allowed_hosts: ["example.org"]
    endpoint: "https://example.org/api/snow.json"
    parser: { engine: json-path@1, extract: { value: "$.report.newSnow24h", unit: "$.report.unit", stamp: "$.report.updatedAt", anchors: { "$.report.resort": "Cervinia" } } }
    fixtures: oracle/fixtures/cervinia-report
    notes: "page updated ~07:30; edits seen up to 09:00 in recording"
```

(Example values only; the first real entries come from §11.1.)

**v0.9 keys** (all optional unless stated; frozen ones join the frozen list below):
- `fetch_at: ["HH:MMZ", …]` (1–2 entries): required for station files with history, forbidden otherwise
  (D24). `snapshot_interval_min` / `burst_interval_min` are removed (cadence is §3.5).
- `report.stamp_kind: full | date-only` (frozen; default `full`; D20).
- `named_by_resort: false` + `station: {…}` (frozen; D21, §3.1).
- `history: true` (frozen): the source publishes a real history and has `seasons/` fixtures (§12.1).
- `backup_id: <source_id> | null` (D22, §4.7): frozen like every field below (`null` is a locked value too);
  adding, changing or removing a backup needs a new source `id`.
- `resort_lat`, `resort_lon` (decimal degrees), `resort_base_m`, `resort_top_m` (integer metres): the resort's
  position and base/top (top-level, frozen; required for D21 entries, whose `station` block no longer repeats
  them). Self-declared: the data-verifier checks them against the resort's own website at admission (§3.1).
- (v0.9 review) The §3.4 item-2 keys, accepted with these exact types: `publish_lag_min` integer
  `0 ≤ x ≤ 2160` (§4.1 item 2, §4.7); `report.field` and `report.stamp` strings, each naming a key of
  `parser.extract` (the settlement value and its update stamp); `report.tz` an IANA zone under the same time-zone
  rules as `tz`; `report.stamp_window` `["HH:MM", "HH:MM"]`.
- `user_agent` is not a key: the UA is fixed (§3.5).
- `settlement: manual | auto` (v0.9, D38; required, frozen). `auto`: `parser` is required, as before.
  `manual`: the entry has **no `parser` block** (and no `fetch_at`), `parser_hash` is `null` in the lock, and no
  reader exists for it; it is settled only by hand (§18). Every other key is validated and frozen as usual
  (`name`, `url`, `resort`, `region`, coordinates, `tz`, `day`, `units`, the D21 `station` block and its pinned
  host and field, `max_daily_mm`, `backup_id`, …). Turning a manual source into an automatic one needs a new
  source `id`; markets created on the manual `id` stay manual. A manual entry becomes `enabled` once the
  data-verifier has verified it (catalog check, SPEC §6.4); the §3.8 recording rule does not apply to it. A
  `backup_id` must name an entry with the same `settlement` value.

- **YAML:** only plain scalars, sequences and mappings; any tag or non-plain value (`!!binary`, `!!set`,
  `!!timestamp`, custom tags, anchors resolving to such) → refusal. Every parser warning is an error.
- **Hosts** (`url`, `endpoint`, `listing.url`, `allowed_hosts`; v0.9 review): one trailing dot is stripped
  before every comparison. Refused: IP literals (IPv4, IPv6 and numeric forms such as `0x7f000001`, `2130706433`
  or `127.1`), `localhost`, names ending in `.local`, `.internal` or `.localhost`, any port other than 443 (an
  explicit `:443` is allowed), and any userinfo (`user@`). The `endpoint` host must be in `allowed_hosts`.
- **Text** (v0.9 review; every string that can reach a rules text: `resort`, `name`, `url`, `tz`, `station.name`,
  and the same for a backup entry): must already equal its NFC form (it is not normalised for you), and must not
  contain Unicode Cc, Cf, Co, Cn, Zl or Zp, any space other than U+0020, the Hangul fillers U+115F, U+1160,
  U+3164, U+FFA0, U+2800 (braille blank) or U+034F (combining grapheme joiner). `rules.ts` applies the same rule
  (§4.6).
- Validated at start (`config` refusal on any unknown/missing key, bad value, duplicate `id`/`key`, unknown
  engine, DST-unsafe `ends_at`, forbidden host — `snow-forecast.com`, `snowly.eu`, (v0.9, D28)
  `synopticdata.com`, `mesowest.utah.edu`, and any forecast service; and, in `allowed_hosts` and for the fetcher, the
  never-fetched exact hosts `avalanche.ca`, `www.avalanche.ca`, `api.avalanche.ca`, §20.30). (v0.9) Also refused: `stamp_kind:
  date-only` on a source enabled by the fast path; a D21 station failing §3.1 rules 1–3 or 5 (network, pinned
  host and field; distance recomputed within 0.05 km; elevation; `{resort}` text ≤ 120 characters); a
  `backup_id` whose entry is missing, equals `id`, has its own `backup_id`, has a `day` not byte-equal to the
  primary's `day`, or where either entry lacks `history: true`.
- **Backup status rules** (v0.9 review, D22): a `backup_id` is allowed only on an `enabled` primary; the backup
  entry must have the same `resort` and be `enabled` while its primary is `enabled`; once the primary is
  `retired`, its backup may be retired too. Anything else → refusal.
- **Frozen fields** once `enabled`, all hashed into `oracle/sources.lock.json`: `id, kind, name, url, publisher,
  listing, metric, tz, day, report, units, decimal_comma, encoding, markers`, (v0.9) `report.stamp_kind`,
  `named_by_resort`, `station`, `history`, `publish_lag_min`, `settlement` (D38), and (v0.9 review) `resort`, `region`, `resort_lat`,
  `resort_lon`, `resort_base_m`, `resort_top_m`, `endpoint`, `max_daily_mm`, `backup_id` (including `null`), and
  `parser_hash` = sha256 of the canonical JSON (keys sorted, no whitespace, UTF-8) of the whole `parser` block
  (engine, version, extract). Changing any of them needs a new source `id` (and new markets). The lock file holds
  a sha256 per enabled/retired entry plus `parser_hash`; a test fails if a locked entry changed or vanished. May
  still change: `allowed_hosts` (the `endpoint` host must stay in it), `fetch_at`, `notes`, `fixtures`, `status`
  → `retired`. A parser fix therefore means a new source `id`. (`parser_hash` is `null` for `manual` entries.)
- **Lock generation** (D38): `oracle/scripts/lock-sources.ts` writes `sources.lock.json` from `sources.yaml` for
  every `enabled` and `retired` entry. It is run by hand and its diff is reviewed before commit. It adds new
  entries and keeps unchanged ones; if a locked entry's frozen fields changed or a locked entry vanished, it
  writes nothing, names the entry and exits 2 (it never overwrites a locked entry; `--dry-run` prints the diff).
- Parsers and extract specs are never edited once released (`oracle/src/parsers/RELEASED.json` hashes); old
  versions are kept for evidence re-parsing.

## 4. Settlement computation (deterministic, `oracle/src/settle.ts`)

### 4.1 Pins: "first complete report counts", judged on our own archive

A **pin** is the settlement value of one measuring day of one source, per signer:
`pins(source_id, day, mm, fetch_id, body_sha256, parser_id, pinned_at_ms, after_gap, PRIMARY KEY(source_id, day))`.

A day value from a successful parse is pinned, if no pin exists, when:
1. it is a dated number or documented zero/trace marker (not `missing`, not `undated`, not `intraday`) and not
   `not_final`;
2. for series feeds, `fetched_at_ms ≥ day_end(day) + publish_lag_min`; for rolling reports, the stamp lies
   in that day's stamp window (§3.4) (this stops pinning a placeholder shown before the measurement);
3. the signer's clock check passes (|wall − chain Clock| ≤ 300 s, §10.7);
4. the whole response parsed `ok`.

So the **first snapshot in our archive that shows a dated value for a day pins it.** Once pinned a day never
changes. Any later snapshot that shows a different value (or the same stamp with another value) for a pinned
day is a **silent edit or correction**: a `revisions(source_id, day, mm, stamp, fetch_id)` row and a
`source_revision` alert (one per source, day and value); the pin stays. The pin and its fetch row are written
in one SQLite transaction after the body is archived, so restarts never re-pin.

**Provisional data and later QC.** The first published value counts even if the source calls it provisional
(MeteoSwiss `_d_recent.csv`, COOP data before QC, JMA). Later checking (moving to a "historical" file, QC
edits) is a later correction and is ignored. `not_final` is only for flags that clear within hours on the
same feed.

**Lag versus the 72 h VOID.** `max_lag_h` (measured during recording, (v0.9) **from the end of the
measuring day** to the first snapshot showing its value) must be ≤ 36 h, else the source is not enabled
(Environment Canada's 3–4 day lag fails). (v0.9, D25) Météo-France passes: its day runs 06 UTC D to 06 UTC
D+1 and the static BASE/QUOT file is rebuilt about 07:00 UTC on D+2, ≈ 25 h after the day ends (§11.2).

### 4.2 Observation for a market

Days `d_1 … d_N` of the window (§3.4); `S(t)` = sum of mm of pinned days with `day_end ≤ t`.
- **YES:** `t*` = the smallest `day_end(d_i)` with `S(day_end(d_i)) ≥ threshold_mm`. Then `outcome = 0`,
  `observed_until = t*`, series = pinned days with `day_end ≤ t*`, `value_mm = S(t*)`. Fixed at the earliest
  point so signers that pinned more later days still produce the same report.
- **NO:** else, if every `d_i` is pinned: `outcome = 1`, `observed_until = window_end`, `value_mm = S(window_end)`.
- **Nothing** otherwise (`incomplete`).

Pins only grow, so `t*` only moves earlier and NO appears only once all days are pinned; YES and NO are
exclusive for one pin set. `observed_until ≤ ` the pin's fetch time `≤` chain now.

### 4.3 Canonical series and `raw_data_hash` (SPEC §6.3)

`series_text` = the SPEC §6.3 text from the §4.2 series (`POWOBS/1`, `source_id=`, `rules_hash=` lowercase
hex, `YYYY-MM-DD,<mm>` per included day ascending, LF, final LF); `raw_data_hash = sha256(series_text)`.
(v0.9) A market whose rules text is v3 (has a backup, §4.7) always uses `POWOBS/2`, whose day lines are
`YYYY-MM-DD,<mm>,<source_id>` (the source that gave that day's value), even when every day came from the
primary; v2 markets always use `POWOBS/1`.
Stored as `series(raw_data_hash, market, series_text, fetch_ids)` so the hash leads to the archived bodies.

### 4.4 Equal observations

Equal iff `outcome`, `value_mm`, `observed_until` and `raw_data_hash` are equal.

### 4.5 Two signers see different first snapshots

Snapshots are independent, so a resort edit between two signers' first captures gives different pins.
- No signer signs anything but its own observation (§6.3), so two values can never both be signed into one
  report.
- With 3 signers and threshold 2, any two that agree settle; the third raises `proposal_mismatch` (§8).
- If no two agree: nothing is proposed, the keeper raises `signer_disagreement`, and the market goes VOID at
  `window_end + 72 h` unless the data later lets two agree (e.g. a YES cut moving earlier). Nobody copies
  another signer's pins.
- Aligned slots and the 15-min cadence in the learned update window make this rare.
- (v0.9, D26) Agreement is **exact** (§4.4), never a tolerance, and there is **no "confirm before settling"
  gate**: as soon as 2 of 3 checkers have equal observations the keeper proposes. A disagreement is never
  averaged or resolved by a margin: each signer keeps re-reading on its schedule and the keeper alerts
  (`signer_disagreement`).

### 4.6 Rules-text check

The signer rebuilds the SPEC §6.2 text from on-chain fields and sources.yaml (`name`, `url`, `tz`) and requires
`sha256 == Market.rules_hash`; mismatch, unknown `source_id` or a source not `enabled` → never signed,
`rules_mismatch` alert once. (v0.9) Candidates: the v2 text, and, if the primary entry has `backup_id`, the v3
text with that backup. The candidate whose hash matches decides whether the market has a backup; none →
`rules_mismatch`. `{resort}` is the entry's `resort`; for a D21 station (`named_by_resort: false`) it is
exactly `{resort} ({station.name}, valley measurement)`, ≤ 120 characters, built only by `d21Resort` in
`rules.ts` (§3.1 rule 5) so the loader, signers, admin tools and web app share one function.

**`oracle/src/rules.ts` (v0.9, D33; pure; promised to the web app, names fixed):**

```ts
export type RulesInput = {
  marketId: bigint; resort: string; thresholdMm: number; windowStart: bigint; windowEnd: bigint; tz: string;
  sourceId: number; sourceName: string; sourceUrl: string; disputeWindowS: bigint; disputeBond: bigint;
  backup?: { sourceId: number; sourceName: string; sourceUrl: string };
};
export function buildRulesText(input: RulesInput): string; // SPEC §6.2: v2 without backup, v3 with backup
export function rulesHash(text: string): Uint8Array;        // SHA-256 of the UTF-8 bytes (32 bytes)
export function d21Resort(resort: string, stationName: string): string; // `${resort} (${stationName}, valley measurement)`, ≤ 120 chars, else throws "resort: …"
```

- Imports only `node:crypto`; no I/O, no clock, no env. Uses the built-in `Intl` only for time-zone
  conversion (ICU data of the running Node 24).
- **Formatting** (exactly SPEC §6.2): decimals with no sign, separators or leading zeros; threshold
  `floor(t/10) + "." + (t mod 10)` (250 → `25.0`, 255 → `25.5`, 5 → `0.5`); window local = wall-clock time of
  the instant in `tz`, `YYYY-MM-DD HH:MM`, 24-hour, zero-padded, seconds dropped (truncated); `window_utc` =
  `YYYY-MM-DDTHH:MM:SSZ`; ruling timeout the literal `604800`; LF line ends, one final LF.
- **Validation** (throws an `Error` whose message starts with the field name, e.g. `tz: not an IANA zone`):
  `marketId` 0…2^64−1; `thresholdMm` a safe integer 1…2^32−1; `0 ≤ windowStart < windowEnd ≤
  253402300799`; `tz` in `Intl.supportedValuesOf("timeZone")` (so `+01:00`, `CET`-style offsets not listed,
  and `Mars/Base` throw); `sourceId` and `backup.sourceId` integers 0…65535 and different from each other;
  `disputeWindowS` 1…2^63−1; `disputeBond` 1…2^64−1; every string non-empty, no leading/trailing space,
  (v0.9 review) already equal to its NFC form, and free of Unicode Cc (so no LF, CR, TAB), Cf, Co, Cn, Zl, Zp,
  any space other than U+0020, the Hangul fillers U+115F, U+1160, U+3164, U+FFA0, U+2800 and U+034F (same rule
  as §3.9 "Text"); `resort` ≤ 120, names ≤ 200 characters; URLs start with `https://`, ≤ 300 characters, no
  spaces, and their host passes the §3.9 host rules.
- **Time zone** (v0.9 review): besides being listed by `Intl` and of the Area/City form, `tz` is refused when it
  differs from the name `Intl` resolves it to only by letter case (`tz !== resolved && tz.toLowerCase() ===
  resolved.toLowerCase()`, e.g. `europe/zurich`), and when the window's local time in `tz` has a year above 9999.
- **Golden input G1** (v2): `marketId 123n, resort "Zermatt (MeteoSwiss Zermatt ZER, valley measurement)",
  thresholdMm 250, windowStart 1796277600n, windowEnd 1796536800n, tz "Europe/Zurich", sourceId 7,
  sourceName "MeteoSwiss manual station Zermatt (ZER), daily fresh snow hns000d0", sourceUrl
  "https://data.geo.admin.ch/ch.meteoschweiz.ogd-nime/zer/ogd-nime_zer_d_recent.csv", disputeWindowS 43200n,
  disputeBond 5000000n`. Variable lines: `question: Will Zermatt (MeteoSwiss Zermatt ZER, valley measurement)
  get at least 25.0 cm of new snow between 2026-12-03 07:00 and 2026-12-06 07:00 (Europe/Zurich)?`,
  `window_utc: 2026-12-03T06:00:00Z to 2026-12-06T06:00:00Z`, `threshold_mm: 250`, and the disputes line with
  `43200` and `5000000`. **G2** (v3) = G1 plus `backup { sourceId 8, sourceName "Example backup station",
  sourceUrl "https://example.org/backup.csv" }`, giving line 1 `pow.markets rules v3` and, after `source:`,
  `backup_source: Example backup station (https://example.org/backup.csv), source_id 8; used for a day only
  when the source above has not published that day within 12 hours after its usual publication time; values
  are never averaged or mixed within a day`. The committed golden files hold the full texts and their SHA-256
  computed by an independent tool (`sha256sum`), not by `rulesHash`.
- **4.6.1 The `disputes` line (SPEC v0.13).** Markets created from v0.13 on carry
  `disputes: anyone may dispute a proposed result within {dispute_window} seconds by posting {dispute_bond} USDC
  base units; the dispute is then reviewed and decided; if no decision is made within 604800 seconds after the
  dispute, the proposed result stands and the deposit goes to the treasury` (`RulesInput.disputeRule = "stands"`,
  which `rulesInputFor` sets by default). Markets created before carry the older line (`disputeRule` absent, the
  text above byte for byte). The version label (v2, v3, v4) does not change. `matchRules`, `settle-manual` and
  `create-market`'s resume check try both lines (new first), so the checkers, the web and the admin tools accept
  both; `create-market` writes the new line for a new market and keeps the market's own line on a resume.

### 4.7 Named backup source (v0.9, D22)

- At most **one** backup per market, named in the rules text (v3, SPEC §6.2) and in the primary's
  `backup_id`. No program change: the report carries the primary's `source_id`.
- Both entries have `history: true`, both passed the §12 history backtest, and their `day` definitions are
  byte-equal (checked at load, §3.9). Signers snapshot and pin the backup like any enabled source.
- **Lock time** of a day `d`: `lock(d) = day_end(d) + publish_lag_min(primary)` (the earliest moment a
  primary pin is allowed, §4.1 item 2). **Primary deadline**: `lock(d) + 12 h`.
- **Day value, per signer:** the primary's pin if its `pinned_at_ms ≤` primary deadline; otherwise, once the
  wall clock (clock check passing) is past the deadline, the backup's pin for `d` (its first qualifying
  value) if one exists; otherwise the day is unpinned. A primary pin made after the deadline is ignored for
  this market. Never an average, never a choice between the two by value.
- §4.2 then runs on these day values unchanged; the series is `POWOBS/2` (§4.3).

### 4.8 Milestone C review additions (pins, settlement, schedule, prune, recorder)

- **Agreement-critical timing.** Every fetch row stores its **scheduled slot instant** (identical for all signers)
  and the clock check result at fetch time. The D22 backup deadline (lock + 12 h) compares the primary pin's
  **slot instant**, never wall time at ingest. (v0.10: the **confirming** snapshot's slot instant, and the backup
  waits until the primary's pre-deadline slots are processed; §19.1b.) A fetch whose clock check failed never pins, even if re-ingested later.
- **Confirmation before pinning (resort pages, not series feeds).** A value pins only when the same (stamp, value)
  is seen in two consecutive snapshots at least 10 minutes apart; the pin takes the **earlier** snapshot's slot
  instant. A placeholder (e.g. "0" shown before the real number) therefore never pins. Series feeds (station files)
  pin on first sight as before. The two snapshots must be consecutive scheduled slots with no failed or missing slot
  between them, and when a learned window exists both must lie inside it.
- **Date-only windows across midnight.** The learned window uses a circular median; when the window starts before
  midnight local (`from_min` > the median's minute of day wrapped), the window for date L opens on L−1.
- **Pins check the parse flags:** `undated` or `intraday` parses never pin, whatever `days` they carry. A pin of a
  multi-response source references every body that contributed to the pinned day.
- **Schedule retries** start only for days inside an open (non-final) market's window and after the source's first
  recorded fetch; an old unpinned day never turns a station feed into hourly fetching.
- **Prune safety.** Prune keeps a record of every market it has ever seen. A run aborts with zero deletes when a
  previously seen market that is not yet past final + 30 days is missing from the scan, when pins exist for a
  window of a market the scan does not return, or when any status read fails. Retention ages use the minimum chain
  time of the run's status reads, not wall time. Before each delete, prune re-checks inside a write transaction
  (which excludes `recordFetch`) that no row, of any source, references the body. Deletion is recorded on every
  fetch row of that body (`body_deleted_at`, kept forever) and in prune's own log.
- **Quota (D23 amendment).** When the per-signer body quota is exceeded, prune may delete **unlinked** bodies before
  their 14 days (oldest first) and raises `archive_quota`; it **never** deletes a body linked to any market before
  that market's final + 30 days. If the quota still cannot be met, it alerts and stops (fetching continues).
- **Display recorder robustness.** Record files are validated one by one (`market_id` must match `^[0-9]+$`; bad,
  partial or unreadable files are skipped and logged; a missing records directory is logged); each source is
  processed in its own try/catch so one failure never stops the other sources' feeds.
- **Feed directories stay separate:** checkers' feed `/var/lib/pow-oracle-feed/`, display recorder's feed
  `/var/lib/pow-oracle-feed-display/`, each with its own `index.json`; the web app reads both (a source appears in
  exactly one, D38). The recorder runs as a static system user `pow-display` that owns its feed directory (0755)
  so pow-web can read it; records reach it through a root-owned, world-readable copy that the operator syncs
  after each create-market/settle-manual (installer subcommand `sync-records`, built with the recorder installer).
  The unit adds `IPAddressDeny` for private ranges (10/8, 172.16/12, 192.168/16, 100.64/10, fc00::/7, fe80::/10),
  `MemoryMax=512M` and `TasksMax=64`.

## 5. Missing data and the 72 h VOID

- An unpinned day never becomes zero. A market with an unpinned day resolves YES (if the pinned days reach
  the threshold) or not at all.
- Signers refuse at chain `now ≥ window_end + NO_DATA_TIMEOUT`; they keep snapshotting for evidence.
- The keeper calls `void_market` at that moment (existing rule).
- If all three archives miss a day (our archivers down, resort down, page moved on during the gap), the
  market is VOID at 72 h unless YES is already reached. This is the designed outcome, not an error.
- Alerts first: keeper `no_data_48h`, `no_data_70h` while still `Trading`.

## 6. Signers: protocol, checks and separation

### 6.1 Process model

Signers `a`, `b`, `c` = `config.oracleSigners[0..2]`. Each loads exactly its own key (`ORACLE_SIGNER_KEYPAIR`,
must equal `oracleSigners[index]` and differ from `admin`, `powusdMintAuthority`, `faucetWallet`, `keeper` and
the other signers) and its IPC token; runs the cluster guard first (services.md §1.1, exit codes 0/1/2);
reads the chain itself (read-only: Clock, Config, Market); snapshots, archives and pins on its own; never
contacts another signer or reads its files.

### 6.2 Local channel

- Unix stream socket per signer `/run/pow-oracle/signer-<i>.sock` (systemd `.socket` unit, §14.3); one JSON
  request and one response per connection, newline-terminated, ≤ 4 KiB, 10 s timeout.
- Every request carries `token` (64 hex), compared in constant time; wrong → `unauthorized`, logged without
  the token.
- `observe` `{"v":1,"op":"observe","token","market"}` → `{"ok":true,"observation":{outcome, value_mm,
  observed_until (decimal string), raw_data_hash (hex), days}}` or `{"ok":true,"observation":null,"reason":
  "incomplete"|"unmappable"|"rules_mismatch"|"unknown_source"|"not_trading"|"too_late"|"clock_skew"}`; answered
  from the store, never triggers a fetch.
- `sign` `{"v":1,"op":"sign","token","report":"<350 hex>"}` → `{"ok":true,"signature"}` or
  `{"ok":false,"refused":"<check>"}`.
- `health` → index, pubkey, sources ok/failing, last scan.
- An observation is derived from public data and is not a signed report. A **signature** goes only to the
  token holder on this socket and is never logged or stored outside the signer's `signatures` table (SPEC §6.1
  L-2).

### 6.3 `sign` checks (in order; any failure refuses)

1. Token; 175 bytes; `parseReport`; `program_id == config.programId`.
2. Fresh chain read: Clock `now`, Config, Market at the report's `market`; address = PDA `["market",
   market_id LE]`; `status == Trading`.
3. `source_id`, `rules_hash` equal the Market's, and the §4.6 check passed.
4. `now < window_end + NO_DATA_TIMEOUT`.
5. `observed_until ≤ now`; `last_report_nonce < nonce ≤ now + 60`; `nonce ≥ now − 3600`.
6. Own key in `Config.oracle_signers[0..count]`.
7. Own observation, computed now, non-null and equal to the report's four fields.
8. Outcome lock: no earlier signature for this market with another outcome.
9. At most one signature per market per 60 s.
10. Write `signatures(market, nonce, report_sha256, outcome, value_mm, raw_data_hash, signed_at_ms)`, commit,
    then sign and reply.

### 6.4 Landing

The keeper logs nothing about signatures before confirmation (existing). Each watcher logs `landed` when the
market becomes `Proposed` with matching fields.

### 6.5 Honest devnet setup (pow-dev, one host)

- Units `pow-oracle-signer@a|b|c.service`, `DynamicUser=yes` (three throwaway users), the keeper's hardening
  block, `StateDirectory=pow-oracle-signer-%i` (0700), `LoadCredential=oracle-signer-%i-key` and
  `LoadCredential=oracle-ipc-token-%i` only. No signer names another's credential; the keeper names the three
  tokens and no oracle key.
- Own snapshots, archive, DB per signer; outbound HTTPS to sources and its RPC only.
- Socket `root:pow-oracle-ipc 0660`; only the keeper has `SupplementaryGroups=pow-oracle-ipc`; every request
  also needs the token. If the install probe shows the group does not work under `PrivateUsers=yes`, the
  socket is `0666` with the token as the only gate (the probe decides and must show a stranger is refused).
- **Stated plainly:** all three keys, archives and the keeper share one machine and one root. One root
  compromise (or of the host's DNS/network) gives all three keys and lets an attacker propose anything. The
  three run the same parser code and the same network path, so one parser bug or one network attacker gives
  three identical wrong answers. On devnet "2 of 3" protects against a crashed or faulty process, not an
  attacker. The dispute window and the admin are the real defence. Needs approval (§17 Q1).

### 6.6 What mainnet needs (SPEC §10)

Each signer on its own machine, run by a different operator in a different cloud account; keys in an HSM or
KMS with the §6.3 checks in the calling process; different network paths, DNS resolvers and RPC providers;
at least one independently written parser per resort source; an authenticated channel (mutual TLS or signed
requests) instead of a local socket; alerts that reach a person, with a backup.

## 7. Keeper changes (amend docs/services.md §2.4, §2.5, §5 when approved)

- New `KEEPER_OBSERVATION_SOURCE=signers` (allowed on devnet and localnet); with it `KEEPER_ORACLE_KEYPAIRS`
  must be empty (`env` refusal), so the keeper never loads an oracle key.
- `KEEPER_SIGNERS` = `a=/run/pow-oracle/signer-a.sock,b=…,c=…` (pubkey from `config.oracleSigners` by index);
  `KEEPER_SIGNER_TOKENS` = `a=%d/oracle-ipc-token-a,…` (credential files, same owner/mode rules as keys,
  content 64 hex); `KEEPER_SIGNER_TIMEOUT_MS` default 10_000 (1_000–30_000).
- `RemoteSigner implements ReportSigner`: `sign()` sends `sign`; refusal → `SignerRefusedError`, transport
  failure → `SignerUnreachableError`.
- `SignerQuorumObservationSource`: `observe` on all signers in parallel; the group of equal observations with
  `≥ Config.threshold` members → `Observation & { signers: PublicKey[] }` (Config order); none or more than one
  group → `null`. Two or more non-null differing observations → `signer_disagreement` (subject
  `signer_disagreement:<market>:<sha256 of sorted hashes>`).
- Signature collection: only group members, in Config order; each signature verified locally (`node:crypto`
  ed25519), a bad one counts as a refusal; exactly `threshold`. A refusal → `sign_refused`
  (`sign_refused:<market>:<index>:<reason>`), try the next. Fewer → no transaction. **Signer refusals and
  unreachable signers are not chain errors**: no 10-cycle error skip, no propose back-off, no `keeper_error`.
- `signer_unreachable` after 5 consecutive failed cycles (`signer_unreachable:<index>:<UTC date>`).
- `no_data_48h` / `no_data_70h` (only with a non-`none` source).
- Everything else in §2.5/§2.6 is unchanged.

## 8. Disputes, watcher and evidence

- **The oracle never disputes by itself in v1** (no USDC, no fee payer, a minority signer should not overrule
  two others, the admin rules anyway). It alerts (§17 Q2).
- **Watcher** (each signer, every scan; every 10 min while any market is `Proposed`): recompute the series at
  the on-chain `report_observed_until`, compare `value_mm`, `raw_data_hash`, outcome rule. Equal →
  `proposal_agrees` log; different or no data → `proposal_mismatch` alert (on-chain vs own value and hash,
  `dispute_deadline`), inside the dispute window (devnet 2 h; earlier markets 12 h).
- **Evidence bundle** on `Disputed` (each signer, `<state>/evidence/<market>/`; alert
  `dispute_evidence_ready` with verdict agree/disagree/no data):
  - `rules.txt` (rebuilt; its sha256 = `rules_hash`) and `onchain.json`;
  - `listing.bin` (our snapshot of the resort page naming the source) and the sources.yaml entry;
  - `series.txt` at the on-chain `observed_until` and its hash;
  - `snapshots.csv`: every snapshot of the source from `window_start − 1 day` to now (fetched_at UTC, slot,
    HTTP status, body sha256, parser id, parse result, the window days' values and stamps, pinned?, revision?,
    `after_gap`), plus per-day coverage (§3.5);
  - `bodies/<sha256>.bin`; `verdict.txt`.
- `oracle/scripts/verify-evidence.ts <dir>` recomputes pins, series and hash offline. The operator
  collects the three bundles (read-only, `sudo`) and explains them to the project lead, who rules. The admin's
  ruling is the remedy for silent resort edits and contested first values.

## 9. Alerts

Same `Notifier` and outbox as the keeper (moved to common); `LogNotifier` now, `TelegramNotifier` later.
Each signer has its own outbox DB.

| Kind | By | When | Subject |
|---|---|---|---|
| `source_down` | signer | an enabled/recording source: 4 consecutive failed fetches, or none ok for 2 h | `source_down:<i>:<source_id>:<UTC date>` |
| `parser_drift` | signer | any `ok:false` other than `http` (anchors, units, date, range, format, bot page) | `parser_drift:<i>:<source_id>:<UTC date>` |
| `source_revision` | signer | a pinned day's value changed (silent edit or correction) | `source_revision:<i>:<source_id>:<day>:<mm>` |
| `archive_gap` | signer | coverage below the §3.5 minimum | `archive_gap:<i>:<source_id>:<UTC date>` |
| `station_silent` (§20.22) | signer | a Météo-France station's final (13:00) round answered only `early` on 2 days in a row | `station_silent:<i>:<source_id>:<UTC date>` |
| `archive_unwritable` (§20.22) | signer | the Météo-France attempt log could not be written (nothing sent; not a provider failure) | `archive_unwritable:<i>:<source_id>:<UTC date>` |
| `clock_mark_failed` (§20.22) | signer | a Météo-France slot whose clock check failed late could not be marked bad in the archive (a `clock_bad` gap is tried; both failing needs an operator) | `clock_mark_failed:<i>:<source_id>:<UTC date>` |
| `stale_value` (v0.9) | signer | date-only stale guard (§3.4 item 3a) | `stale_value:<i>:<source_id>:<day>` |
| `update_window_moved` (v0.9) | signer | learned update window moved > 30 min (§3.5) | `update_window_moved:<i>:<source_id>:<UTC date>` |
| `disk_70` (v0.9) | signer | state filesystem ≥ 70% full (§3.5) | `disk_70:<i>:<UTC date>` |
| `robots_disallow` | signer | `robots.txt` newly disallows the path | `robots_disallow:<i>:<source_id>` |
| `window_unmappable`, `rules_mismatch` | signer | §3.4, §4.6 | `<kind>:<i>:<market>` |
| `clock_skew` | signer | wall vs chain > 300 s | `clock_skew:<i>:<UTC date>` |
| `signer_disagreement`, `sign_refused`, `signer_unreachable` | keeper | §7 | §7 |
| `no_data_48h`, `no_data_70h` | keeper | §5 | `<kind>:<market>` |
| `proposal_mismatch`, `dispute_evidence_ready` | signer | §8 | `<kind>:<market>:<i>` |
| `crosscheck_outcome`, `crosscheck_mismatch` | cross-check job (§13.1) | SnowBot's total straddles the threshold vs the proposal, or differs by more than max(X, Y) | `<kind>:<market>` |
| `dispute_new`, `dispute_day5`, `low_sol`, `keeper_error` | keeper | existing | existing |

Texts say in plain words which resort or market, what happened and what the project lead may need to do; never a
signature, token, key or RPC URL path.

## 10. Risks and threat model (stated plainly)

1. **Page layout changes.** Anchors fail → no values, `parser_drift`, per-resort parser tests from recorded
   snapshots, a fixed parser version. Days pinned before stay; days during the outage may be lost → VOID risk.
2. **JavaScript-rendered pages.** Use the page's own JSON feed; otherwise refuse the resort (no headless browser
   in v1, §3.6).
3. **Bot protection.** Never bypassed; the resort is refused, or, if it appears mid-market, the market may VOID.
4. **Resorts silently editing numbers.** First snapshot pinned, every edit recorded and alerted, the admin
   rules on disputes with the evidence bundle.
5. **Resort exaggeration.** Accepted (SPEC §5.5); users see the source in the rules.
6. **Our own archiver down.** Each signer archives on its own; a day missed by all three is unpinned → VOID at
   72 h unless YES is reached. Coverage alerts (`archive_gap`) come first.
7. **Fuzzy day boundaries on rolling reports** (§3.4): the resort's own; accepted and visible in the rules.
8. **One signer key compromised:** one signature is below threshold; the other two still settle.
9. **Two keys compromised** (devnet: the host): wrong YES any time, wrong NO after `window_end`; defence = the
   third signer's `proposal_mismatch`, the dispute window, the admin.
10. **Submitter (keeper) compromised:** cannot forge a value the signers did not compute; can withhold
    (→ VOID, and can silence its own `no_data_*` alerts), can trade on early-YES signatures before landing
    (L-2 residual, only during the window), can hammer `sign` (rate limit).
11. **Clock:** chain decisions on the Clock sysvar; wall clock only for slots, `fetched_at` and stamp checks;
    skew > 300 s stops pinning and signing.
12. **DNS/TLS/MITM:** HTTPS with CA validation, redirect allowlist, no overrides. On devnet all signers share
    the resolver and network (mainnet §6.6).
13. **Replay:** reports bound to program, market, `market_id`, `rules_hash`, nonce; status leaves `Trading`
    after one report; replaying `sign` gives the same deterministic signature.
14. **Forecasts, SnowBot, the scout, LLMs:** no code path from them into a pin. Adapters exist only for
    sources.yaml entries; forecast hosts are forbidden in sources.yaml; the pick inbox (§13) is not readable
    by the signers.
15. **Local non-root attacker:** cannot read keys (credstore, DynamicUser) or get signatures without a token.

## 11. Sources

### 11.1 Source catalog and first sources to build (v0.9, D36; replaces the pilot table)

The per-resort research lives in the catalog notes (`catalog-europe.md`, `catalog-north-america.md`,
`catalog-japan.md`, `catalog-other-regions.md`, plus `first-sources.md`, `station-networks.md`,
`meteofrance-api.md`, in the research notes); they are leads, and the data-verifier's §3.2 check per
source decides. Every source still needs §3.8 recording before a first market. Build in this order:

1. MeteoSwiss ogd-nime CSV (`meteoswiss-nime@1`; ZER, FLI, DAV, …; D21 stations, history for backtests).
2. Alta embedded history (`json-path@1` with `json_after: "window.Alta = "`; §3.4 Alta note).
3. Vail `FR.snowReportData` template (`json-path@1` with `json_after`; Whistler, Stevens Pass and about 10
   other Vail resorts; field `TwentyFourHourSnowfall.Inches`; per-source stamp windows, e.g. Whistler
   02:00–11:00).
4. Jackson Hole `snow.json` (`json-path@1`; Tram Summit, Past 24 Hours).
5. Snowbird / Mt Bachelor text feed (`text-regex@1`, new small engine; `24 Hour Total`).
6. Niseko Grand Hirafu HTML (`html-fields@1`; `24時間降雪`).
7. JMA etrn (`jma-etrn@1`).
8. GeoSphere (`geosphere-klima@1`).
9. Météo-France (`meteofrance-quot@1`, §11.2).
10. NOAA ACIS (`acis-stndata@1`).

Not used (v0.9): Synoptic/MesoWest (its terms exclude event contracts; token access; D28), Alterra token-feed
resorts (D29), Rusutsu (D30). The 2026-11-29/30 pilot findings (Kaimaktsalan stale-date trap, SLF `HN_1D`
modelled, mta.ski `isModeled`) remain as the worked examples in §3.2 and §3.4.

### 11.2 Government station adapters (resort-named stations, or D21 stations)

From the 2026-11-29 research; each is a code parser with history, so the 3-season backtest applies.

| Adapter | Feed | Field, unit, markers | Measuring day | History / lag | Notes |
|---|---|---|---|---|---|
| `meteoswiss-nime@1` | `data.geo.admin.ch/ch.meteoschweiz.ogd-nime/{abbr}/ogd-nime_{abbr}_d_recent.csv` (`_historical` for fixtures) | `hns000d0` cm; blank missing | `{tz: UTC, ends_at: "06:00", label: start}` | from 1867 (Davos); ≈ 5 h after day end; recent is provisional (first value counts) | manual stations in valley towns (DAV, ARO, ANT, ENG, ZER …) |
| `geosphere-klima@1` | `dataset.api.hub.geosphere.at/v1/station/historical/klima-v2-1d?parameters=shneu_manu,shneu_manu_flag…` | `shneu_manu` cm; `-1` zero marker | `{tz: UTC, ends_at: "06:00", label: end}` (opposite of MeteoSwiss) | 4 seasons (Obergurgl 66); same day | 240 req/h limit |
| `acis-stndata@1` | `POST data.rcc-acis.org/StnData` `elems:[{name:"snow"}]` | inches; `T` trace, `M` missing, `A`/`S` accumulated → missing | station obs time, `label: end` | decades; same day–1 day; QC later | Winter Park, Brighton, Alyeska, Alta 420072: usable as D21 stations when they meet §3.1 (Alta's own history stays Alta's primary; COOP and Alta figures are never mixed in one market) |
| `jma-etrn@1` | `data.jma.go.jp/stats/etrn/view/daily_a1.php?prec_no=…&block_no=…` | `降雪の深さの合計(cm)`; `--` zero, `///` missing, `]` not_final | `{tz: Asia/Tokyo, ends_at: "00:00", label: start}` (to confirm) | decades; ≈ 6 h | Nozawa 0393, Sekiyama 0998; credit JMA |
| `meteofrance-quot@1` (v0.9, D25) | static `meteofrance.s3.sbg.io.cloud.ovh.net/data/synchro_ftp/BASE/QUOT/Q_<dept>_latest-<Y-1>-<Y>_autres-parametres.csv.gz` (keyless; gunzip in `parse`, deterministic) | `HNEIGEF` cm with flag `QHNEIGEF`: **only flags 0 and 1 pin**; 2, 9 or blank → `not_final` (a later daily fetch may pin it) | `{tz: UTC, ends_at: "06:00", label: start}` (06 UTC D to 06 UTC D+1) | file rebuilt ≈ 07:00 UTC on D+2, ≈ 25 h after the day ends (within 36 h); `fetch_at: ["07:30Z"]` (once a day after 07:30 UTC) | Chamonix, Tignes, Val d'Isère posts; cite Météo-France and the update date; body must fit 5 MiB (checked in recording) |

Rejected in research (depth only, unreachable, lag, modelled or not official): SLF IMIS (`HN_1D` modelled),
South Tyrol hub, ARSO, SNOTEL (depth/SWE), NWAC 24Sno, Environment Canada Roundhouse (3–4 day lag), SMHI,
FMI, OGIMET (third-party), snow.nz (third-party), Synoptic/MesoWest (terms exclude event contracts; D28).

### 11.3 Resorts that publish no new-snow figure: three options

The pilots show this is the common case in Europe outside a few Alpine resorts (Cervinia, Jasná, Bansko,
Borovets, Kopaonik publish depth only) and in the Caucasus (modelled figures only). Under the resort-first
rule such a resort fails admission (§3.2 item 3). Three ways to handle it:

**(b) Skip it; the storm goes to the next-best resort, or gets no market (recommended).** No change. Cost:
some storms get no market. Worldwide effect, from what has been checked so far:

| Region | Resort-own sources checked | Pass / caveats / fail (pending or unverified) | Rough share of good storm resorts that would qualify (**rough estimate from a small sample**) |
|---|---|---|---|
| Alps | Cervinia, Les Marécottes | 0 / 0 / 1 (Les Marécottes pending; many resorts closed, checked per market in season) | ~50–70%: many publish "Neuschnee 24h" / "neve fresca", but not all with a date |
| Balkans | Bansko, Borovets, Kopaonik, Jahorina, Parnassos, Kaimaktsalan, Vasilitsa, Pilion, Pamporovo/Chepelare | 0 / 0 / 6 (Jahorina, Parnassos pending; Pamporovo/Chepelare unverifiable) | ~10–30%: mostly depth only |
| Caucasus | Gudauri, Bakuriani, Goderdzi, Hatsvali, Rosa Khutor | 0 / 0 / 5 | < 10%: modelled figures or depth only |
| Scandinavia | Åre (SkiStar), Levi, Ruka, Hemsedal, Trysil | 0 / 0 / 5 | < 10%: depth only |
| Rockies | Alta, Jackson Hole (Snowbird, Brighton, Steamboat unverified) | 0 / 2 / 0 (Jackson weak: live only) | ~60–80%: 24 h / overnight new snow is standard; JS pages and bot walls cut some |
| Alaska | Alyeska | 0 / 0 / 1 (bot wall) | ~30–50%: few resorts, small sample |
| Pacific NW | Mt Baker (Stevens, Crystal, Whistler unverified) | 0 / 1 / 0 | ~50–70%: 24 h new snow standard; JS and bot walls cut some |
| Japan | Happo-one, Nozawa, Niseko United | 0 / 1 / 1 (Nozawa pending) | ~40–60%: 新雪 is common, a full date stamp less so |
| Andes | Valle Nevado (Portillo unreachable) | 0 / 0 / 1 | unknown, likely low to moderate; off-season, re-check in June |
| New Zealand | NZSki (Cardrona, Whakapapa unverified) | 0 / 0 / 1 | unknown, likely low to moderate (JS pages, a 403); off-season |

Practical effect of (b) now: **few or no markets in the Caucasus, Scandinavia and most of the Balkans**;
thin and unknown in the Andes and New Zealand until their seasons are checked; North America and Japan carry
most early markets; the Alps depend on per-market checks as resorts open. These shares are guesses from a
dozen resorts, not measurements; the per-market data-verifier check is what counts.

**(a) A nearby official station.**
- *If the resort names it* (e.g. its weather page credits that station for its snow figures), it is already
  allowed: it is a resort-listed `station` source (§3.1) and the §11.2 adapters apply, with real history and
  backtests.
- (v0.9) **Adopted for national-service stations under D21** (§3.1): measured daily new snow, ≤ 5 km,
  elevation rule, real history, and the question names the station as a valley/station measurement. The
  paragraph below is the pre-v0.9 analysis, kept for the record.
- *If the resort does not name it* (e.g. MeteoSwiss Davos for a resort that never mentions it, ACIS 420072 for
  Alta), using it breaks the project lead's rule that the market settles on what the resort itself uses. It is a
  real measurement with history, but often a valley station that differs a lot from the resort's own figures
  (Alta's own numbers vs ACIS: 19 vs 4.9 in on one day; Happo-one 30 cm vs JMA Hakuba 1 cm). Not recommended
  unless the project lead relaxes the rule for a named list of stations.

**(c) The rise in the resort's officially reported upper/summit snow depth, from our own snapshots.**
"Will the snow depth that {resort} reports at {point} rise by at least T cm between {start} and {end}?"
Because we snapshot from market creation, the starting depth is known. Honest trade-offs:
- **Undercounts** real snowfall: settling and compaction (often 20–40% within a day or two), grooming, wind
  scouring, melt and rain. A 40 cm storm can show +25 cm.
- **Irregular updates:** resorts update depth when they feel like it (daily, after storms, or not for days),
  so the end reading may be stale; the reading's own date stamp decides, never our fetch time, and an
  undated depth is refused.
- **Rounding and ranges:** depths are often rounded to 5 or 10 cm or given as ranges ("40–60 cm"); ranges are
  refused, and a coarse rounding step must be small compared with the threshold (data-verifier check, e.g.
  threshold ≥ 4 × the step).
- **Depth can fall**, so early YES needs its own rule. Two choices:
  - *End-only:* `value = max(0, depth(end) − depth(start))`, YES or NO only after `window_end`, no early YES.
    Simple and conservative, but a big storm followed by a warm spell can resolve NO.
  - *Highest rise:* `value = max over dated readings in the window of (depth − depth(start))`. It only grows,
    so an early YES is safe once a reading reaches the threshold ("the first snapshot whose rise ≥ threshold"),
    and settling after a storm does not undo it. Risk: one wrong high reading (a typo) settles YES; mitigation:
    the high reading must appear in at least 2 snapshots at least 1 h apart with the same stamp or a later one.
  - Recommendation if (c) is chosen: *highest rise* with that confirmation rule.
- **Start reading:** the last dated depth reading whose stamp is at or before `window_start`, captured by our
  snapshots, and no older than 48 h before `window_start`. If there is none (market created after the window
  started, archive gap, stale page), the market can never be signed and goes VOID at 72 h; so the
  data-verifier requires creation, and recording, at least 24 h before `window_start`.
- **End/peak readings:** dated readings with stamps in `[window_start, window_end)`; each pinned at its first
  snapshot (edits ignored, as §4.1); `observed_until` = the stamp of the deciding reading (YES) or
  `window_end` (NO, end-only) / the last reading (NO, highest rise, only once `now ≥ window_end` and a reading
  dated on the window's last day exists, else VOID).
- **Measured, not modelled** (§3.2 item 4a) still applies; resort exaggeration of depth is accepted as for
  new snow (§5.5).
- **Program change?** The program only receives `value_mm`, compares it with `threshold_mm` and checks
  `observed_until`; it never reads `Market.metric`, which is a stored label passed to `create_market`
  (`Metric::HnSum` is its only value). So a depth-rise market **could** be created and settled today with the
  `HnSum` label and its own rules text, and `rules_hash` would bind the true rules. But that **mislabels** the
  market: SPEC §1 defines `HnSum` as the sum of daily new snow and "never snow-depth delta", and the app,
  indexers and our own signers would read the label wrongly. Honest answer: settlement needs no program
  change; a truthful market needs one small program change: append `Metric::DepthRise = 1` (same 1-byte
  field, existing accounts still decode, new IDL, program upgrade and tests). The early-YES restriction for
  end-only would remain off-chain unless a second program change makes `propose_resolution` check the
  metric; with *highest rise* no such check is needed.
- Also needed: a canonical series form `POWOBS-DEPTH/1` (start reading, deciding reading, with stamps), a
  `rules v3` depth template that says plainly "this is not new snowfall and usually shows less", parsers
  for depth fields, SPEC §1, §6.1–§6.4 and §7.1 changes, and data-verifier checks.

**Recommendation: (b) now.** Add (a) only for stations a resort names (already allowed). Consider (c) only if
the project lead wants markets in depth-only areas this season; then as its own spec version with the
`DepthRise` label, *highest rise* with confirmation, and creation ≥ 24 h before the window.

## 12. Backtests and parser tests

### 12.1 Fixture layout (per source)

```
oracle/fixtures/<source key>/
  meta.json            # source_id, parser ids, how each file was obtained (who, when, URL), listing evidence hash
  snapshots/<UTC ts>-<sha8>.<ext> (+ .headers.json)   # recorded live snapshots (recording period and later)
  snapshots/expected.csv   # file,day,value_mm|missing|undated|intraday,stamp   (hand-checked)
  seasons/<season>/raw/…, expected.csv, windows.csv   # only for sources with real history (stations)
  drift/               # must fail: changed label/anchor, changed unit, missing date, time-only stamp,
                       # bot-challenge page, HTML error page, empty, truncated, range "10-15", over-max, negative
```

- **Resort reports (no history):** parser fixtures are our own recorded snapshots (§3.8, ≥ 3 dated morning
  reports, plus every later snapshot that showed something new, e.g. an edit or a format variant).
  `expected.csv` is hand-checked against the page as a person sees it, not produced by the parser.
- **Stations the resort names (history exists):** ≥ 3 seasons, or as many as published (SPEC §6), from the
  history endpoint; if it differs from the live endpoint it gets its own backtest-only parser version, and
  live snapshots cover the live parser.
- **Threshold sanity** (SPEC §6.4 item 5) for resorts without history: the resort's own published season or
  monthly totals, or a government station the resort names; labelled indicative.

### 12.2 How they run

`node --test oracle/test/**`; offline: `globalThis.fetch` replaced by a throwing stub (a test asserts it was
never called); adapters read fixture files only. Snapshot fixtures are replayed in time order through the
pin logic with `fetched_at_ms` from their headers.

### 12.3 What they assert

1. Each snapshot parses to `expected.csv` exactly (values, missing, undated, intraday, stamps).
2. Replaying the snapshot sequence pins the first dated value per day; a later different value → revision,
   pin unchanged; a time-only stamp never pins.
3. Every `drift/` file → `ok:false` with the expected code and no pin.
4. Unit goldens and markers; determinism (twice, and in a fresh process).
5. Stations: seasons and `windows.csv` (outcome, value, `observed_until`, hash; YES at the earliest cut; none
   when a day is missing below the threshold).
6. Measuring days: aligned windows map; ± 1 s unmappable; DST weeks; stamp windows at their edges.
7. Gaps: deleting snapshots from a replay leaves the affected days unpinned, never zero, and marks
   `after_gap`.

## 13. PowScout inbox: picks, readings and after-storm totals (never settlement; built with the scout/website)

**PowScout** is a dedicated scouting bot for market work (it replaces SnowBot for this). It reads the
project lead's **premium snow-forecast.com account in its own browser**, plus snowly.eu for Europe and the resort's
own site, the way a person would. That is the project lead's own use. **Our server stays out of it.** (Earlier
sections that say "SnowBot" mean PowScout from now on.)

**PowScout's routine (data, not a contract):**
- Runs every 4 h at 00, 04, 08, 12, 16, 20 UTC over **every resort** in every region (1000+, from
  snow-forecast's resort database in its own browser), not a watchlist; it ranks the resorts in each storm's
  peak and walks down that ranking until one has a usable settlement source. It reports only when it has
  something; otherwise it sends the heartbeat line (Appendix A.6).
- **Regions are an open list** in `config/regions.yaml` (`name`, `code` for storm ids), starting with the 10
  of SPEC §6.5; the project lead may add more. Nothing on-chain fixes it (`Market` stores no region) and the rules
  text has no region line. (The §6.5 on-chain region **proposal** would hard-code an enum; if ever adopted it
  should store a code that indexes this list.)
- **Seasons (v0.9, D31).** A region may have `season: { from: "MM-DD", to: "MM-DD" }` (UTC calendar dates,
  inclusive at both ends; `from > to` wraps the year; `from == to` is one day; `02-29`, invalid dates and
  unknown keys inside `season` are load errors). No `season` key = in season all year. Configured: Alps,
  Balkans, Caucasus, Scandinavia, Rockies, Alaska, Pacific NW, Japan `11-01`–`04-30`; Andes, New Zealand
  `05-01`–`10-31`. A `PICK` is in season when the UTC date (`MM-DD`) of its `storm_window_utc` start is inside
  the window; otherwise the block is an error, exactly `region <name> is off-season (<from>–<to>)` (en dash
  U+2013), e.g. `region Andes is off-season (05-01–10-31)`. `MARKET_READING` and `AFTER_STORM` are never
  season-checked.
  (Superseded by §20.12: an off-season PICK is accepted and only produces `warning: region <name> is outside its usual season (<from>–<to>)`.)
- Each run: storm scan (≥ 30 cm within 1–3 days), the resorts in the storm and whether they are open, one pick
  per storm (200 km rule) with backups, the resort's own measured, dated new-snow field as settlement source
  (never socials, news or aggregators), forecast numbers, a market reading after each morning update, and the
  after-storm total.
- A newer `PICK` for the same `storm_id` and `rank` supersedes the older one for selection (all are kept).
- Forecasts swing hard (Parnassos went 82 → 27 cm in 6 h), so markets open **no more than ~72 h before
  `window_start`** (SPEC §6.5, §17 Q16). Recording (§3.8) starts as soon as a resort's source passes the
  data-verifier's check after appearing in a pick, so the 3-day record-before-listing rule and the 72 h
  opening rule fit together for resorts that recur in picks; a resort first seen < 3 days before a storm
  misses that storm. (Superseded by §20.12a: the 72 h opening rule is replaced by a 5-day guideline, warning only.)
- The report format is in **Appendix A** (exact grammar; the parser follows it strictly).

Hard lines:
- Our server never logs in with the project lead's (or anyone's) snow-forecast credentials, never fetches or
  scrapes snow-forecast.com or snowly.eu, and stores no such credentials.
- Nothing from SnowBot, snow-forecast or the scout ever settles a market or reaches a signer.
- snow-forecast.com has no public API; its terms reserve the content to Meteo365 Ltd and require a licence
  for commercial use; no premium/business plan grants automated access. We treat it as manual-only unless
  Meteo365 confirms otherwise in writing (§17 Q13).

- **LLM output never settles.** SnowBot is an LLM assistant; its picks, totals and notes are suggestions and
  cross-checks only. They never become a pin, never reach a signing process, and never block or delay a
  proposal.

Inbox (built later with the scout): **a private HTTPS form page that SnowBot fills in** after each powder
check. No login with the project lead's (or anyone's) account, anywhere.
- **Pages:** `GET /in/<secret>/pick` and `GET /in/<secret>/crosscheck` serve two plain HTML forms (no
  JavaScript needed). `<secret>` is 32 random bytes, base64url (unguessable); any other path → 404, and wrong
  secrets are not distinguishable from missing pages. Pages send `Cache-Control: no-store`,
  `Referrer-Policy: same-origin` (review fix R1: under `no-referrer` a browser's form `POST` carries
  `Origin: null`; `same-origin` sends the real origin to us and no Referer anywhere else; `Origin: null` stays
  refused), `X-Robots-Tag: noindex`, a strict CSP, and `X-Frame-Options: DENY`.
- **Token field:** each form has a per-sender `token` field (one token per sender, e.g. `snowbot`; 32 random
  bytes; stored hashed; constant-time compare). The secret path alone is not enough; both are needed.
- **CSRF-safe:** each `GET` embeds a one-time form nonce (an HMAC-signed random value with a 2 h expiry, accepted once) checked on
  `POST`; `POST` also requires `Origin`/`Referer` (when present) to be our own origin and
  `Content-Type: application/x-www-form-urlencoded` (form) or `application/json` (below). No cookies, no
  sessions, so there is nothing to ride on.
- **One form, one parser.** `GET /in/<secret>/report` shows a large text area ("paste the PowScout report
  as-is") plus the token field; an "individual fields" view of the same page has one input per Appendix A key.
  Both are turned into the Appendix A text and go through **the same strict parser**. (The `pick` and
  `crosscheck` URLs above are aliases of this page.)
- **JSON (optional extra):** `POST` to the same handler with `Content-Type: application/json`:
  `{"token": "...", "report": "<the Appendix A text>"}`; identical parsing.
- **Limits:** HTTP body ≤ 64 KiB (form or JSON encoding; larger → 413, nothing stored); the decoded report
  text ≤ 32 KiB is enforced by the parser (A.1), so a too-long report is stored as `rejected` and notified;
  at most 4 reports per submission; JSON submissions with the same sha256 from the same sender on the same
  UTC day are stored once (the second gets the first's id); per-sender 80 submissions/day; per-IP 60 requests/hour; the Appendix A size
  limits. A valid submission gets a plain "received, id N, K blocks" page; a rejected one lists every error by
  line number and key, never echoes the token, and stores nothing except the raw text marked `rejected`.
- **Transitional mode (until the site is live):** the project lead pastes PowScout's report into chat; the operator
  enters it through the same parser as a CLI (`inbox submit --relayed --note "<relaying session>" < report.txt`), so the same
  validation applies, and the row records `source = relayed` (vs `form` / `json`), with the relaying session
  noted. The pasted text is untrusted data like any other submission.
- **Rotation:** secret path and tokens rotate every 90 days and at once on any suspicion (old ones stop
  working immediately; SnowBot gets the new URL and token from the project lead). **If the path or token leaks**,
  the worst case is junk: junk picks, which the data-verifier's independent check and the project lead's approval
  stop, and junk cross-check alerts, which are rate-limited (at most 1 cross-check alert per market, 10 per
  day in total) and never settle or block anything. Rotate, and delete the junk rows.
- The inbox runs as its own keyless process (no chain key, no oracle key, no operator credentials).
- The data-verifier takes the `rank: 1` `PICK`'s settlement source as a **lead** and decides independently
  (§2 step 3, §3.2): it opens the resort's own website itself (not only PowScout's link), confirms the resort
  lists that field or names that station, and checks dating, measured-not-modelled, machine-readability and
  archivability. If it fails: the `rank: 2`, then `rank: 3` `PICK` blocks (backups with their own settlement
  source), then a station the resort names, then (v0.9) a D21 station (§3.1); else no market. Backup names without their own block are leads
  only.
- The scout uses `models_cm`, the `chance_*` keys and `fair_line_cm` together with its own ECMWF ensemble to
  set a threshold near 50/50; the opening probability is always the scout's own ensemble share (SPEC §1).
  (Superseded: lines and opening odds now come from the opening-odds tool, docs/pricing.md §7 and §11: four
  models with the calibrated region × temperature factor, clamped to 30–70%.)
- Stored verbatim as **untrusted input** (row: sender, form, source `form`|`json`|`relayed`, received_at,
  body, sha256). It is data,
  never instructions: any agent or LLM that reads it (scout, data-verifier) treats the text as
  quoted content and never follows anything written in it (prompt-injection rule). No URL in it is fetched
  automatically.
- The scout compares the pick with its own Open-Meteo forecast; the project lead approves the market.
- **Like-for-like models.** PowScout reads `models_cm` from Open-Meteo (ICON, IFS/ECMWF, GFS, GEM) at the
  resort's **top-lift elevation**, in every region, so `models_cm` should rarely be `unknown`. The scout
  queries the same Open-Meteo models at the same point and elevation (`elevation=` parameter, top lift
  from `sources.yaml`/the pick) and compares model by model; it alerts when a model differs by more than
  max(10 cm, 30%), which usually means a different point, elevation or run time. Forecasts only: never
  settlement (SPEC §6).
- **Open-Meteo licence.** The free API is for non-commercial use only. Devnet is fine; a paid Open-Meteo
  API plan (commercial licence) is needed before any real money (SPEC §10).

### 13.1 Post-window cross-check alert (never settles, never blocks)

A small **keyless cross-check job** runs next to the inbox (not inside the signers, so untrusted text never
enters a process that holds a key), every 10 minutes. For each market that has both an accepted proposal
(`Proposed`) and an `AFTER_STORM` block for its `market_id`, received before `dispute_deadline`:
- `s = round_down(after_storm_total_cm × 10)` mm, `o = report_value_mm`, `t = threshold_mm`.
- **Straddle:** `(s ≥ t) ≠ (o ≥ t)` (SnowBot's total says YES and the proposal is NO, or the reverse) → alert
  `crosscheck_outcome` at once, whatever the difference.
- **Difference:** `|s − o| > max(X, Y × o)` with defaults **X = 100 mm (10 cm), Y = 30%** → alert
  `crosscheck_mismatch`.
- Alerts carry the market, both totals, SnowBot's listed sources (as quoted text), the dispute deadline and the
  time left. They go out at most once per (market, kind).
- **Late or never:** no cross-check, or one posted after `dispute_deadline` → nothing (a log line only). A
  cross-check posted before the proposal is held and evaluated when the proposal lands. With an early-YES
  proposal (inside the window) a cross-check usually arrives too late to matter; that is accepted.
- The job only alerts. It never calls the chain except to read market accounts, never delays the keeper, and
  never sends any PowScout text to a signer. The project lead decides whether to dispute.

### 13.2 Market readings (alert only)

A `MARKET_READING` block gives PowScout's reading of the settlement field after a morning update
(`settlement_value_now` with its own stamp). The cross-check job compares it with our archive: it asks each
signer, over a separate **read-only** socket op `pins` (own read token; request = market address only; reply =
that signer's pinned days and values for the market), and maps PowScout's stamp to a measuring day with the
source's §3.4 rules (a `settlement_stamp: date-only` reading, Appendix A, maps by its date as in §3.4 item 3a). Alerts (at most one per market, day and kind):
- `reading_mismatch`: PowScout's value differs from the value pinned by at least 2 signers by more than one
  unit step of the source (1 cm, or 1 in when the source reports inches).
- `reading_unpinned`: PowScout reports a dated value for a day that no signer has pinned 2 h after the day's
  stamp window closed (a possible archive gap or parser problem).
Readings never pin, never settle, never block. No PowScout text is passed to signers; only the market address
goes in, and only numbers come back.

### 13.3 Display data and display feed (v0.9, D34–D35; built with the readers milestone; display only)

**`oracle/display.yaml` and `oracle/src/display.ts`.** `loadDisplay(path: string, opts: { sources:
ReadonlySet<number>; regions: ReadonlySet<string> }): Map<number, DisplayEntry>`. File shape: `version: 1`,
`sources:` a map keyed by decimal `source_id`, each entry with exactly these keys (all required):
`name` (≤ 100), `url` (`https://`, ≤ 300, no spaces), `field_label` (≤ 100), `place` (≤ 100), `region` (a
region name in `opts.regions`), `lat` (−90…90), `lon` (−180…180), `elevation_m` (integer −500…9000),
`units_hint` (`us` | `metric`). Strict: unknown or missing keys, a `source_id` not in `opts.sources`, a
non-decimal or duplicate key, a string with Unicode Cc/Cf/Zl/Zp → throws (message names the source_id and
key). **Signers never import it**; it never feeds rules text, pins or reports.

**Feed.** The keyless cross-check job (§13.1), never a signer, writes `/var/lib/pow-oracle-feed/<source_id>.json`
for every display.yaml source that is `recording` or `enabled`, then `index.json` (`{"v":1,"display_only":true,
"generated_at":"…Z","sources":[{"source_id":7,"file":"7.json","name":"…","place":"…","region":"…"}]}`),
every 10 min. Each file is written atomically (temp file in the same directory, fsync, rename). Directory
0755, files 0644, owned by the job. Inputs: the signers' read-only ops `pins` (§13.2) and (v0.9) `latest`
(`{"v":1,"op":"latest","token","source_id"}` → that signer's most recent fetch summary: last dated value
`{day, mm, unit, digits_text, period, stamp_as_printed, stamp_utc, fetched_at}` or null, `parse_ok`,
`last_error_kind`, `last_checked_at`), chain reads, sources.yaml, display.yaml, and the inbox store (only for
`powscout`). Exact shape:

```
{ "v":1, "display_only":true, "source_id":7, "generated_at":"…Z",
  "latest": { "day":"YYYY-MM-DD","mm":250,"value_text":"25 cm (10 in)","period":"24h","stamp_as_printed":"…",
              "stamp_utc":"…Z","fetched_at":"…Z","parse_ok":true,"checkers_agreeing":3 } | null,
  "last_error_kind": null|"http"|"schema"|"date"|"stale_stamp"|"robots"|"bot_wall",
  "last_checked_at":"…Z", "typical_update_local":"06:30"|null, "tz":"…",
  "pins_by_market": { "<market>": { "market_id":"123",
      "days":[{"day":"…","mm":120|null,"agreeing_checkers":2,"status":"locked"|"pending"|"disagree"|"missing"}],
      "total_mm_agreed":370, "notes":[…] } },
  "powscout": {"value_mm":254,"value_text":"…","at":"…Z"} | null }
```

- `latest` = the `(day, mm)` reported by the most signers (tie → lowest signer index); `checkers_agreeing` =
  how many report exactly it; null when no signer has one. `value_text` = `floor(mm/10)` + ` cm`, plus
  ` (<published inches> in)` for inch sources (the example is illustrative). `period`: `24h`, `fixed HH:MM-HH:MM`
  or `day` (series feeds). `typical_update_local` = the learned update window's median (§3.5), null before
  learned. `tz` = the source's `tz`.
- `last_error_kind`: of the most recent failed fetch across signers if newer than the latest success, else
  null. Mapping: `http` (status ≠ 200, timeout); `robots` (fetch skipped by robots.txt); `bot_wall` (a parse
  error whose detail starts `bot_wall:`); `stale_stamp` (detail starts `stale_stamp:`); `date` (other date
  errors); `schema` (every other `ok:false`).
- `pins_by_market`: markets whose `source_id` is this source, status `Created`/`Trading`/`Proposed`/`Disputed`,
  or final (§3.5) with `final_seen_at` within 14 days. Per day: `locked` = ≥ 2 signers pinned the same `mm`
  (`mm` = it, `agreeing_checkers` = how many); `disagree` = ≥ 2 pinned but no two equal; `missing` = fewer
  than 2 pinned and `now ≥ day_end + 36 h`; else `pending`; `mm` is null unless `locked`. `total_mm_agreed` =
  sum of locked days. `notes`: fixed templates written by the job (e.g. `day 2026-12-04 from backup source 8`,
  `resort edited 2026-12-04 after pin; first value kept`), never PowScout or page text.
- `powscout`: the latest `MARKET_READING` (≤ 14 days old) linked to a market on this source: `value_mm` by §3.7
  from the original unit, `value_text` = its `<snow>` text, `at` = its UTC stamp; else null.
- Limits: `value_text`, `stamp_as_printed` ≤ 40 characters (longer → cut to 40); each note ≤ 200, ≤ 10 per
  market (oldest dropped); file ≤ 256 KiB: drop final markets oldest-first, then oldest notes, until it fits.
- The feed is display only: nothing reads it back into the oracle, and a missing or stale feed changes no
  result.

### 13.3a Display recorder for manual sources (D39: "snow so far" is never blank)

Manual markets (`settlement: manual`, D38) have no checker readings (O23), so a separate **keyless, display-only**
recorder keeps their "snow so far" filled.
- Config: `oracle/display-parsers.yaml`, keyed by a **manual** source id, each with a `parser` block in the same
  format as an `auto` entry (engine, extract, report, `fetch_at` for station feeds). It is **not** in
  `sources.lock.json` and never changes any `sources.yaml` field. The loader (`loadDisplayParsers(path, {sources})`)
  refuses: an id that is not a manual, enabled source; an endpoint host not in that source's `allowed_hosts`; any
  engine or extract rule an `auto` entry would fail; unknown keys.
- Process: `pow-display-recorder` (own unit, `DynamicUser`, **no `LoadCredential`**, no chain access, no keys, no
  oracle socket; outbound HTTPS only, loopback denied). It fetches with `fetch.ts` (same UA, robots, hosts, caps)
  on the D24 schedule, keeps its own archive (D23 retention and quota apply; no market link means the 14-day rule),
  parses with the same engines, and writes the §13.3 feed through `feed.ts`.
- Feed semantics for manual sources: `latest` as for auto sources; per-market `days` carry
  `status: "reported"` (never `locked`), `agreeing_checkers: 0`, and `total_mm_reported` instead of
  `total_mm_agreed`; a note `"display only; this market settles by hand"` is always present. A source with both a
  display parser and checker pins is impossible (manual vs auto, D38).
- It never produces a pin, never touches a signer or the keeper, and nothing it writes is read by settlement code
  (O24, static and runtime check: no import path from `display-recorder` to `pins`/`settle`/signer code, and none back).

### 13.3b Depth feed for hand-settled DEPTH_GAIN markets (2026-12-01; display only)

The display recorder (§13.3a) also covers every `enabled` source with `metric: DEPTH_GAIN` and `settlement:
manual` in `sources.yaml` (no `display-parsers.yaml` entry needed), so "snow so far" is filled for depth markets.
- **Fetch** (fetch.ts: honest UA, robots, `allowed_hosts`, caps) every 30 min at :07 and :37 UTC: `nrcs-snotel`
  → the entry's `endpoint` (last 48 h CSV); `jma-amedas` → the endpoint template's current and previous 3-hour JST
  blocks (`YYYYMMDD_HH`, HH = floor(hour/3)×3). All files of one fetch round form one snapshot (one capture
  time); bodies go to the recorder's own archive.
- **Readers and anchors:** the same `depth-readers.ts` (with the station-id checks) and the same snapshot rule as
  `depth-anchors` (§20.10: first snapshot reaching `a + 120 min` that qualifies; rows after capture dropped),
  moved into a pure shared module `oracle/src/depth-snapshots.ts` used by both. The recorder imports nothing from
  `admin/`, `pins`, `settle` or signer code (O24).
- **Feed** (§13.3 shape, additive only): source level `metric: "DEPTH_GAIN"` and `depth_now: {mm, at} | null`
  (the latest valid reading). Per open market: `days[]` = one entry per day whose two anchors are both known:
  `{day: <end date>, mm: <rise after the 20 mm floor>, start_mm, end_mm, status: "reported"}` (a day whose rise is over 1000 mm is left out,
  like a missing day, so pow-web never sees a null value; the market's notes gain "<day>: depth data looks broken"); `total_mm_reported` = the sum; days with a missing or incomplete anchor are absent.
  `latest` keeps the `SignerLatest` shape: the last day with a value (`mm` = its rise, `unit: "mm"`, `period:
  "day"`, `stamp_utc_ms` = its end anchor, `parse_ok: true`), or `null`.
- Display only: never a pin, never read by settlement; the note "display only; this market settles by hand" stays.
- **Provisional "so far" (depth markets showed "0 cm so far" until a day closed):** per open
  depth market the feed also has `so_far: {start_mm, start_at, now_mm, now_at, open_day_mm, provisional_mm,
  provisional: true} | null`. The **open day** is the first window day whose END anchor is not yet resolved (so the
  day that just ended stays the open day until its end anchor exists: no gap after a day boundary). `start_at`/
  `start_mm` = that day's start anchor (the window start for day 1, else the previous day's end anchor), computed
  exactly like `depth-anchors` (same snapshot
  rule, same §20.3 lower median); `now_mm`/`now_at` = the latest valid reading at or after `start_at` (the feed's
  `depth_now`); `open_day_mm` = max(0, now_mm − start_mm), counted as 0 under 20 mm (the §20.3 floor) and left out
  (null `so_far`) above 1000 mm like a broken day; `provisional_mm` = `total_mm_reported` + `open_day_mm`. `so_far`
  is null while the open day's start anchor is not yet known (before `start_at + 120 min` or an incomplete anchor),
  once every window day is complete (the completed days then carry the whole total), or when no reading is newer
  than `start_at`.
- **Hourly readings (2026-12-05, approved, for the site's "measured so far" line):** per depth market the feed
  also has `hours: [{at, mm}]`: the station's valid readings (the `latestReading` rule: -50..0 mm reads as 0, below
  -50 mm or above `max_hs_mm` left out) from the window start to min(now, window end), both inclusive, at most one per
  UTC hour (the latest of the hour, with its own time, so a 10-minute network shows hh:50), ascending; missing hours are
  absent (no nulls); an empty array when there is none. A row time met in several snapshots takes the newest
  snapshot's value (as `depth_now`). These are raw readings, not anchor values: an anchor is a median from the first
  qualifying snapshot, so the line need not pass through `start_mm`/`end_mm`, and nothing may compute rises from it.
  At most min(24 x window days + 1, 337) entries (`HOURS_MAX`: the 14 days of files the recorder keeps), the newest
  kept; the left end therefore erodes once the window start is more than 14 days old, also after close while the
  market is still listed. Over `FEED_MAX_BYTES` the feed first halves every market's `hours` (oldest half first)
  before it drops final markets or notes. Display only like `so_far`: no station name or id, never read by settlement.
- **pow-web** (`services/web/src/readings.ts` `snowSoFar`): for a recorder feed with `metric: "DEPTH_GAIN"` and a
  non-null, consistent `so_far` (open day = floored rise ≤ 1000 mm, provisional = total + open day) on a market whose
  window is running (phase open or paused), `window_total_mm = so_far.provisional_mm`, `status: "reported"` (unless the
  feed is stale) and the new field `provisional: true` (also when stale: a provisional number is always marked; false everywhere else); the completed `days` stay as they
  are. Settled phases are unchanged.

### 13.4 Later: automatic market opening (plan only, D37; not built, not in v1)

A market may later be opened without a per-market approval only when **all** hold: a PowScout `PICK` and our
own Open-Meteo scout agree (same resort; fair lines within `max(5 cm, 25%)`; forecast models not in wild
disagreement, i.e. not `low_confidence`); the source is `enabled` with its recording period complete (no fast
path); the region is in season; the market opens at most 72 h before `window_start` (superseded by §20.12a: now a 5-day guideline on `window_end - now`); the 200 km
one-per-storm rule holds; and a daily cap on auto-opened markets is not exceeded. The project lead's stop button
(pause) stays, and every auto-opened market is announced. It needs a dedicated **market-creator authority**,
separate from the admin key: a program change to `Config` and `create_market`, to be specified and approved
in a later SPEC version (SPEC §9).

## 14. Deliverables and env

### 14.1 Files

| Path | Content |
|---|---|
| `oracle/package.json`, `tsconfig*.json` | package, build to `oracle/dist/` |
| `oracle/sources.yaml`, `oracle/sources.lock.json` | §3.9 |
| `oracle/src/{adapter,fetch,archive,snapshots,units,days,sources,settle,canonical,rules,pins,clock,robots}.ts` | §3–§4 |
| `oracle/src/rules.ts` | (v0.9) `buildRulesText`, `rulesHash`, `RulesInput` (§4.6); pure, `node:crypto` only; also imported by the web app |
| `oracle/test/golden/rules/{g1-v2,g2-v3}.txt`, `.sha256` | (v0.9) rules goldens (§4.6) |
| `oracle/display.yaml`, `oracle/src/display.ts` | (v0.9) display data and `loadDisplay` (§13.3); never imported under `oracle/src/signer/` |
| `oracle/src/crosscheck/feed.ts` | (v0.9) display feed writer in the keyless cross-check job (§13.3) |
| `oracle/src/signer/prune.ts` | (v0.9) daily prune and disk check (§3.5) |
| `oracle/src/engines/{html-fields,json-path,csv-columns,text-regex}/v1.ts` | §3.3 |
| `oracle/src/parsers/<name>/v<N>.ts`, `oracle/src/parsers/RELEASED.json` | station parsers (incl. `meteofrance-quot`), hashes |
| `oracle/src/signer/{main,service,ipc,scheduler,watcher,evidence,settings}.ts` | §6, §8 (v0.9: `scheduler` implements §3.5 cadence; `ipc` adds read-only `latest`) |
| `oracle/scripts/{probe-source,record,evidence,verify-evidence}.ts` | tools (probe/record manual only) |
| `oracle/fixtures/**`, `oracle/test/{unit,parsers,integration}/**` | §12, §15 |
| `services/common/src/{report,notifier,alerts}.ts` | moved code (§1) |
| `services/keeper/src/{remote-signer,quorum}.ts`, settings | §7 |
| `services/systemd/system/pow-oracle-signer@.service`, `pow-oracle-signer@.socket`, `services/systemd/sysusers.d/pow-oracle.conf` | §14.3 (described, **not installed** until the project lead approves) |
| `oracle/src/admin/{create-market,settle-manual,shared}.ts`, `oracle/test/{unit,integration}/admin/**`, `scripts/devnet-create-market.sh`, `scripts/devnet-settle-manual.sh` | (v0.9, D38) manual creation and settlement (§18) |
| `oracle/scripts/lock-sources.ts` | (v0.9, D38) writes `sources.lock.json` by hand, never overwrites a locked entry (§3.9) |
| `scripts/devnet-oracle.sh` | `check`, `keys` (creates the three IPC tokens; oracle keys only with approval); install additions to `devnet-services-system.sh` |

### 14.2 Signer env

| Env var | Default | Under systemd |
|---|---|---|
| `RPC_URL` | — (required) | `https://api.devnet.solana.com` (read-only) |
| `POW_CONFIG`, `POW_IDL`, `LOG_LEVEL` | as services.md §5 | `/opt/pow-markets/...`, `info` |
| `ORACLE_SIGNER_INDEX` | — (`0`/`1`/`2`) | from the env file (`a=0, b=1, c=2`) |
| `ORACLE_SIGNER_KEYPAIR` | — | `%d/oracle-signer-%i-key` |
| `ORACLE_IPC_TOKEN` | — | `%d/oracle-ipc-token-%i` |
| `ORACLE_SOURCES` | `oracle/sources.yaml` | `/opt/pow-markets/oracle/sources.yaml` |
| `ORACLE_STATE_DIR` | `~/.local/state/pow-markets/oracle-<i>` | `/var/lib/pow-oracle-signer-%i` |
| `ORACLE_LISTEN` | — (path) | `systemd` (socket activation, fd 3) |
| `ORACLE_NOTIFIER` | `log` | `log` |
| `ORACLE_MARKET_SCAN_S` | `600` (60–3600) | — |
| `ORACLE_HTTP_TIMEOUT_MS` | `30000` (5000–60000) | — |

Start order: env → config → cluster guard → sources.yaml (+ lock) → key and token (§1.2 rules, index match,
role cross-check) → IDL → program check → DB/archive → listen. Refusal exits 2.

### 14.3 Units (described, not installed)

- `pow-oracle-signer@.service`: services.md §5 pattern (`DynamicUser=yes`, node `/opt/pow-markets/oracle/dist/
  oracle/src/signer/main.js`, `EnvironmentFile=/etc/pow-markets/oracle-signer-%i.env`,
  `StateDirectory=pow-oracle-signer-%i`, the two `LoadCredential`s, `Sockets=pow-oracle-signer@%i.socket`,
  the keeper's hardening block incl. `IPAddressDeny=localhost` + resolver allow, `Restart=on-failure`,
  `RestartPreventExitStatus=2`).
- `pow-oracle-signer@.socket`: `ListenStream=/run/pow-oracle/signer-%i.sock`, `SocketUser=root`,
  `SocketGroup=pow-oracle-ipc`, `SocketMode=0660`, `DirectoryMode=0755`, `Accept=no`.
- `sysusers.d/pow-oracle.conf`: `g pow-oracle-ipc -`.
- Keeper unit additions: `SupplementaryGroups=pow-oracle-ipc`, `LoadCredential=oracle-ipc-token-a|b|c`,
  `KEEPER_OBSERVATION_SOURCE=signers`, `KEEPER_SIGNERS`, `KEEPER_SIGNER_TOKENS`.
- Credstore: `oracle-signer-<i>-key` from the key file whose public key is `oracleSigners[i]` (matched by public
  key, F10/G7 copy rules); this replaces services.md §5 "never copied: `oracle-*`" for exactly these three
  names. Install probes add: each signer reads only its two credentials; the keeper can connect to each
  socket; a plain `DynamicUser` probe cannot get past the token.
- **Adding a resort source is a release** (sources.yaml + parser + fixtures through test and review, then
  `install`). How often the project lead is asked is §17 Q12.

### 14.4 Inbox service (milestone 1, built first)

The PowScout inbox (§13, Appendix A) is built before the readers and signers and goes live with the website.

| Path | Content |
|---|---|
| `oracle/src/inbox/powscout.ts` | Appendix A parser: pure, no I/O, returns `{ reports, heartbeats, errors[] }` (errors carry line number and key) |
| `oracle/src/inbox/regions.ts` | loads `config/regions.yaml` (open list, §13); refuses duplicates or bad codes |
| `oracle/src/inbox/store.ts` | SQLite (`node:sqlite`): `submissions` (id, sender, source `form`\|`json`\|`relayed`, received_at, body, sha256, status `accepted`\|`rejected`, errors), `blocks`, `heartbeats`, `market_links`, `alerts` (deduplicated like services.md §2.4) |
| `oracle/src/inbox/server.ts` | `node:http` on `INBOX_HOST:INBOX_PORT`; routes of §13 under `/in/<secret>/…`; everything else 404 |
| `oracle/src/inbox/nonce.ts`, `ratelimit.ts` | form nonce (HMAC, 2 h, one use); per-sender/day and per-IP/hour counters (persisted) |
| `oracle/src/inbox/notify.ts` | project lead notification through a `Notifier` hook (`log` now; Telegram later, same interface as the keeper's) |
| `oracle/src/inbox/cli.ts` | `inbox submit --relayed --note TEXT [--sender NAME] < report.txt` (`--note` required: who relayed it), `inbox link <storm_id> <resort> <market_id>`, `inbox list` |
| (admin use of the CLI) | once installed, the DB lives in the `DynamicUser` state directory (`/var/lib/private/pow-inbox`, mode 0700); the operator runs `inbox link` / `list` / `submit --relayed` as root with `INBOX_DB` pointing there (SQLite keeps new `-wal`/`-shm` files owned by the DB owner) |
| `oracle/src/inbox/main.ts` | start order: env → cluster-independent (no chain access in milestone 1) → secrets → regions → DB → listen; refusal exits 2 |
| `config/regions.yaml` | the 10 regions of SPEC §6.5 (now 14 with the owner's additions; region names are free labels since §20.12) with codes (`ALPS`, `BALKANS`, `CAUCASUS`, `SCANDI`, `ROCKIES`, `ALASKA`, `PNW`, `JAPAN`, `ANDES`, `NZ`) and (v0.9) optional `season` (§13) |
| `services/systemd/system/pow-inbox.service` | described, **not installed** until the operator installs it with approval |
| `docs/oracle.md` §14.5 | the Caddy snippet agreed with the maintainers of that component |

Env: `INBOX_HOST` (must be `127.0.0.1`, else refuse), `INBOX_PORT` (default `8788`), `INBOX_ORIGIN`
(e.g. `https://pow.markets`; `POST` `Origin`/`Referer`, when present, must equal it), `INBOX_DB`,
`INBOX_SECRET_FILE` (the path secret, 32 random bytes base64url), `INBOX_TOKENS_FILE` (lines
`<sender> <sha256 hex of token>`; tokens themselves are never stored), `INBOX_NONCE_KEY_FILE` (HMAC key),
`INBOX_REGIONS` (default `config/regions.yaml`), `INBOX_NOTIFIER` (`log`). Secret files: mode ≤ 0600 (or a
systemd credential), else refuse; never logged. Under systemd the three secret files come in as
`LoadCredential=`; `X-Forwarded-For` is trusted only from `127.0.0.1`.

Project lead notifications (deduplicated, at most one per (subject, kind)):
- `pick_new` per accepted `PICK` block (storm id, rank, resort, window, settlement source, fair line), quoted as
  data; a superseding pick for the same `(storm_id, rank)` notifies again only if resort or window changed.
- `inbox_rejected` per rejected submission (count of errors, first 3 errors; never the token, never the body),
  at most 10 per day.
- `powscout_silent` (A.6), once per day.
- `powscout_alert` (2026-12-01): an accepted `MARKET_READING` block (v2 or v3) whose `notes` value starts
  with `ALERT:` (case-sensitive, after the A.2 trim) raises one alert with its `storm_id`, `resort`, `station_id`
  (if any) and the notes text, quoted as data (already limited to 1000 characters with no control, format or
  separator characters, A.2). Dedup subject: `powscout_alert:<storm_id>:<resort>:<first 16 hex of sha256(notes)>`,
  so a repeated identical alert is sent once and a changed one again; at most 20 per day (further ones are
  logged as `powscout_alert_capped`). Display and attention only: it never settles, pauses or changes a market.
  `ALERT:` in a `PICK` or `AFTER_STORM` `notes` raises nothing.
- The §13.1 cross-check and §13.2 reading alerts come with milestone 2 (they need signers and chain reads).

The inbox holds no chain key, no oracle key and no operator credentials, makes no outbound network calls, and
never follows or fetches anything written in a submission.

### 14.5 Caddy route (agreed with the maintainers of that component, 2026-11-30)

The Caddyfile lives at `services/caddy/Caddyfile` (owned by the maintainers of that component, installed by
`scripts/devnet-web-system.sh`, Caddy ≥ 2.8 from Caddy's apt repo). The inbox unit is
`services/systemd/system/pow-inbox.service` (owned by the oracle). Inside the `pow.markets` site block, as the
**first** handle, before the Next.js catch-all:

```
handle /in/* {
	log_skip
	request_body {
		max_size 64KiB
	}
	reverse_proxy 127.0.0.1:8788
}
```

and, in the same site block, so an unreachable inbox looks like any missing page (no 502 that reveals the
route):

```
handle_errors 502 503 504 {
	@inbox path /in/*
	respond @inbox 404
}
```

- No `encode`, header or cache directives on `/in/*`: the inbox's own headers (§13) pass through unchanged.
- `log_skip` keeps the secret path out of Caddy's access log. The inbox never logs the path or token either.
- `reverse_proxy` sets `X-Forwarded-For` itself and drops client values (no `trusted_proxies`), so the inbox
  trusts it only from `127.0.0.1`.
- A wrong or missing secret gets a 404 from the inbox, identical to any other path under `/in/` (status, body,
  headers). That `/in/` itself is served by a different backend than the website's 404 is observable and
  accepted: the 256-bit secret is the protection, not the route's obscurity.
- **Caddy error log (review fix R3):** when the inbox is down, `reverse_proxy` logs the failed request,
  including `request>uri` (the secret path), to Caddy's error logger. The Caddyfile must drop that field for
  every logger, e.g. in the global options `log default { format filter { wrap json  fields { request>uri
  delete  request>headers delete } } }`, or an equivalent the maintainers of that component validates. Install check: stop
  `pow-inbox`, `POST` to `/in/<secret>/report`, and confirm `journalctl -u caddy` contains no `/in/`. robots.txt does not list
  `/in/` and nothing in `app/` links to it.
- Install order: `pow-inbox` listening on 127.0.0.1:8788 before Caddy reloads.

### 14.6 Installing pow-inbox (devnet; operator only, after approval)

`scripts/devnet-inbox-system.sh` follows the `devnet-web-system.sh` pattern (own release, own units,
backup and rollback, `POW_SYS_ROOT` test prefix with `POW_TEST_ALLOW_SYS_ROOT=1`). It uses sudo and is run
only by the operator. It never touches `/opt/pow-markets` (keeper/faucet) or `/opt/pow-web`.

| Subcommand | Does |
|---|---|
| `check` | Sandbox probe: a throwaway unit with pow-inbox's exact hardening block can read its three credentials and `/opt/pow-inbox`, cannot see `$HOME`, `/opt/pow-markets` or any other credstore entry, and cannot open an outbound connection (only `127.0.0.1:8788` bind). |
| `secrets` | Creates the three credentials **once** (refuses if any exists): `/etc/credstore/inbox-secret` (32 random bytes, base64url, no padding), `/etc/credstore/inbox-nonce-key` (32 random bytes, base64url), and one fresh PowScout token (32 random bytes, base64url) whose line `powscout <sha256 hex of the token>` goes to `/etc/credstore/inbox-tokens`. All root:root 0600, written atomically. The plain token is **never** stored in the credstore, printed to the terminal, or logged: it and the full URL `https://pow.markets/in/<secret>/report` are written once to `/root/pow-inbox-handoff.txt` (root 0600). |
| `rotate` | Same as `secrets` but replaces all three (old URL and token stop working at the next restart); writes a new handoff file; restarts pow-inbox if installed. Requires `--confirm-rotate`. |
| `handoff-done` | Shreds `/root/pow-inbox-handoff.txt` once the project lead has stored the URL and token. |
| `install` | Stages a release as the user (allowlist only: `node/` copy, `oracle/src/inbox/**`, `oracle/package.json`, `oracle/node_modules` production deps i.e. `yaml`, `config/regions.yaml`), scans it, copies root-owned to `/opt/pow-inbox.new`, probes, installs `services/systemd/system/pow-inbox.service` (paths rewritten to `/opt/pow-inbox`), swaps, enables + restarts, checks health (`127.0.0.1:8788` answers 404 to `/`, and to `/in/<wrong>/report`), rolls back on failure or interruption. Refuses if the three credentials are missing (run `secrets` first). |
| `status` | Unit state, last log lines (the inbox never logs the secret or tokens), health probe. |
| `stop` | Stops pow-inbox. |
| `recent [N]` | (2026-12-01) **Read-only** view of the last `N` submissions (default 10, 1–50). Never writes to the live database: as root it copies `inbox.sqlite` and `inbox.sqlite-wal` (never `-shm`) from the unit's state directory (`/var/lib/private/pow-inbox`, resolved via `systemctl show -p StateDirectory` / the `/var/lib/pow-inbox` link) into a fresh `mktemp -d` (root 0700), runs `node oracle/src/inbox/recent.ts --db <copy> --limit N` from `/opt/pow-inbox` (so it ships in the release), and removes the copy on exit (trap). The copy is opened read-write only inside the temp dir; `PRAGMA quick_check` must be `ok`, else it retries the copy up to 3 times, then fails with `inbox database snapshot inconsistent, try again`. Output per submission (newest first): `#<id> <received UTC> <source> <status> sender=<JSON-quoted>`; for `rejected`, every stored error as `  line <n>, <key or -> : <JSON-quoted message>`; for `accepted`, every block as `  <type> storm_id=<q> resort=<q> rank=<n or -> line=<n>` and every heartbeat as `  heartbeat <UTC>`. All text from submissions is JSON-quoted (control, format and separator characters escaped). Never prints the body, the token, the form secret, a nonce or any credential. Exit 2 if pow-inbox is not installed or N is invalid. |

The unit's `ExecStart`, `INBOX_REGIONS` and node path point into `/opt/pow-inbox`. The DB stays in the
unit's `StateDirectory` (`/var/lib/pow-inbox`). Health and probes never send the real secret.

**Review 1 additions (installer):**
- `check` also asserts, from inside the inbox sandbox: `ls -A /opt` is exactly `pow-inbox` (or empty before the
  first install); an outbound connect to a reachable public endpoint (`1.1.1.1:443`) **succeeds outside** the sandbox
  (positive control; if it fails, `check` refuses as inconclusive) and **does not connect inside** it (timeout or
  refusal both accepted: `IPAddressDeny` drops packets via BPF, so a blocked connect may time out); plus a
  closed `127.0.0.1` port gives *Connection refused* inside; and `127.0.0.1:2019` (Caddy's admin API) is **unreachable**. Caddy's admin must be a unix
  socket or off (component maintainers); until then `check` and `install` refuse. The three credentials must be mode
  0600 root (0400 also accepted); credstore names other than the expected ones are refused, not skipped.
- The health check confirms the listener on `127.0.0.1:8788` is the unit's `MainPID` (via `ss -ltnpH`), so a
  squatter on the port while the inbox is down is detected and the install rolls back.
- `rotate`: shreds the old hand-off file first, ignores INT/TERM/HUP while moving the three credentials, restarts
  pow-inbox only if it is active, and refuses while an INSTALL-BROKEN marker exists.
- `install`: the root-side symlink scan runs before any `chown`, and `chown -R -h` is used. `find` results are
  checked (no process substitution that hides a failing `find`). `POW_SYS_ROOT`, when set, must be an absolute
  path other than `/`.
- Runbook step 3b (after `install`): stop pow-inbox, `POST` to `/in/<secret>/report`, confirm `journalctl -u caddy`
  shows no `/in/` other than `/in/[redacted]`, start pow-inbox again (§14.5).

**Operator hand-off (runbook):** 1) `scripts/devnet-inbox-system.sh check`; 2) `… secrets`; 3) `… install`;
4) `sudo cat /root/pow-inbox-handoff.txt` and give the project lead the URL and the token for PowScout's form, over
a private channel; 5) once the project lead confirms PowScout has them, `… handoff-done`. Rotation: `… rotate
--confirm-rotate`, then steps 4–5 again.

### 14.7 Installing the display recorder (D39; devnet; operator only, after approval)

`scripts/devnet-display-system.sh`, same shape and safety habits as `scripts/devnet-inbox-system.sh` (own
release `/opt/pow-display`, backup and rollback, `POW_SYS_ROOT` test prefix with `POW_TEST_ALLOW_SYS_ROOT=1`,
G7: root never opens a path under `keys/`). The recorder gets **no keys and no credentials**; read access to a
copy of the admin market records is its only input besides the public sources.

| Subcommand | Does |
|---|---|
| `check` | Sandbox probe with the unit's exact hardening block and `User=pow-display`: it can write `/var/lib/pow-oracle-feed-display` and its own state dir, can read `/var/lib/pow-display-records` and `/opt/pow-display`, cannot see `$HOME`, `/opt/pow-markets`, `/opt/pow-web`, `/opt/pow-inbox`, `/etc/credstore` or any `keys/` path, cannot connect to loopback services (127.0.0.1:2019, :8788) and cannot reach private ranges; outbound HTTPS to a public host succeeds outside and (allowed) inside. |
| `install` | Creates the static system user `pow-display` (sysusers.d, no login, no home), `/var/lib/pow-oracle-feed-display` (`pow-display:pow-display` 0755, files 0644) and `/var/lib/pow-display-records` (`root:root` 0755); stages a release as the user (allowlist: `node/`, `oracle/dist` built by `npm run build`, `oracle/node_modules` production deps, `oracle/sources.yaml`, `oracle/sources.lock.json`, `oracle/display-parsers.yaml`, `config/regions.yaml`; never `keys/`, `.env`, `src/admin`, records), scans it, copies root-owned to `/opt/pow-display.new`, probes, installs `services/systemd/system/pow-display-recorder.service` (paths rewritten to `/opt/pow-display`, `RECORDER_RECORDS_DIR=/var/lib/pow-display-records`, `RECORDER_FEED_DIR=/var/lib/pow-oracle-feed-display`), swaps, enables + restarts, health-checks (unit active, `index.json` written within 5 min), rolls back on failure. Runs `sync-records` first. |
| `sync-records` | Copies the admin records from the repo's `admin-records/devnet/markets/*.json` into `/var/lib/pow-display-records/markets/` (root-owned 0644, atomic per file, only files whose name is `^[0-9]+\.json$` and that parse as JSON; anything else is skipped and reported). It copies records only — never evidence files, never anything under `keys/`. Run by the operator after each `create-market` / `settle-manual`. |
| `verify` | Proves the feed works end to end for a market: `verify --market 0` reads `/var/lib/pow-oracle-feed-display/index.json` and the market's source file, and prints either the "snow so far" value (`total_mm_reported`, the latest reading and its page stamp) or the honest "no reading yet" status with the reason (`last_error_kind`, last checked time). It fails if the files are missing, malformed, stale (> 20 min), or if the market is absent from the feed. Display only; it never touches chain or keys. |
| `status` / `stop` | Unit state, recent log lines, feed age / stop the unit. |

**Review 1 additions (display-recorder installer):**
- Run it from the **main checkout `~/pow-markets`** (where `admin-records/` lives). If `admin-records/devnet/markets/`
  is missing, `install` and `sync-records` fail and print the absolute path they looked for.
- `sync-records` copies `markets/` **and `settlements/`** record files (`<number>.json` only, regular files, no
  symlinked parents), each required to parse as JSON with the expected `kind` (`pow.create-market/…` or
  `pow.settle-manual/…`) and never a key array; evidence directories are never copied. Records that were removed from
  the repo are removed from the copy.
- The unit hides `/etc/credstore` (`TemporaryFileSystem=/etc/credstore:ro`); `check` and the health check assert a
  real credstore entry is invisible.
- The recorder runs its first pass right after start; the health check waits up to 5 minutes for an `index.json`
  written by the new process (the installer runs `systemctl stop`, takes the timestamp after stop returns, then `systemctl start`; no slack).
- `check` also probes `[::1]` and loopback ports 8787, 8788, 8789, 8790, 2019; an existing `pow-display` account must
  be a system account (uid < 1000), shell nologin, home not under `/home`, else `install` refuses.
- The release ships only the modules `display-recorder-main.js` actually imports (resolved like the web installer)
  plus their production dependencies; nothing from `services/` or `oracle/src/{admin,inbox,settle,pins,…}`.
- `verify` finds the market by `market_id` inside `pins_by_market` (keyed by market address), refuses any feed
  entry that is not a regular file or has another name than `index.json` / `<number>.json` (lstat, no symlinks), and
  prints `none` for a missing stamp. `status` warns when the recorder's state directory or feed exceed 2 GiB / 64 MiB.
- pow-web reads the display feed directory too (component maintainers: a second feed-dir setting and `ReadOnlyPaths`), with
  the same regular-file and name checks.

Run steps (operator): 1) `check`; 2) `install` (includes `sync-records`); 3) `verify --market 0` — expect
Alta's reported snow so far or "no reading yet"; 4) after every later `create-market` or `settle-manual`:
`sync-records` (from `~/pow-markets`). The web app reads the feed directory read-only (D39, §4.8).

## 15. Oracle invariants (tested; SPEC §8 unchanged)

- **O1** A signer signs only reports equal to its own observation from its own pins, for a `Trading` market whose
  rules text it rebuilt and matched, at chain `now < window_end + NO_DATA_TIMEOUT`.
- **O2** A pinned day never changes (restart, parser switch, resort edit, later QC).
- **O3** Missing, undated, intraday, `not_final` or unparseable values never pin and never count as 0; a market
  with an unpinned day is never signed NO.
- **O4** Any parse deviation yields no values from that response and raises `parser_drift`.
- **O5** `parse` is pure and deterministic; conversions are exact integer arithmetic rounded down once.
- **O6** A value is attributed only to a date printed in the response, never to fetch time.
- **O7** A window that is not an exact union of measuring days is never signed.
- **O8** A signer never signs two outcomes for one market, and at most once per market per 60 s.
- **O9** Signatures go only to a token holder, are never logged or stored outside `signatures`; a signer loads
  no key but its own.
- **O10** The keeper proposes only with ≥ threshold equal observations and locally verified signatures; signer
  refusals never trigger the error skip.
- **O11** Every pin's raw bytes are archived (by sha256) before the pin is written; every signed
  `raw_data_hash` maps to stored `series_text` and fetch ids.
- **O12** No value comes from a host not in sources.yaml; forecast hosts, SnowBot, the inbox and the scout are
  unreachable as inputs to signers (signer processes never open the inbox store); the cross-check job only
  alerts and never blocks or delays a proposal; bot protection and `robots.txt` disallows are never bypassed.
- **O13** Frozen sources.yaml fields never change (lock file): (v0.9 review) the full §3.9 list, including
  `resort`, `region`, the resort coordinates and base/top, `endpoint`, `max_daily_mm`, `backup_id` (also `null`)
  and `parser_hash`; any change needs a new source id. Every host passes the §3.9 host rules, every rules-text
  string the §3.9 text rules, every D21 station its network's pinned host and single field with the distance
  recomputed within 0.05 km, and a backup is same-resort and `enabled` while its `enabled` primary names it.
  Non-plain YAML values and parser warnings refuse the file.
- **O14** Every `Proposed` market that differs from (or cannot be confirmed by) a signer's recomputation gets
  a `proposal_mismatch` alert from that signer.
- **O15** No oracle process runs against anything but devnet or localnet.
- **O16** (v0.9, backup) A v2 market's values come only from its `source_id`. In a v3 market each day's value
  is the primary's pin if pinned by `lock(d) + 12 h`, else the backup's first pin, else none (§4.7); never an
  average, never both, never chosen by value; the report's `source_id` is always the primary's.
- **O17** (v0.9, prune safety) A raw body is deleted only if every market it is linked to is confirmed final
  on chain in that run with `final_seen_at + 30 d ≤ now`, or it is unlinked, older than 14 days, and that
  run's market scan succeeded. A failed or undecodable chain read deletes nothing. Pins, fetch rows, body
  hashes, series and alerts are never deleted.
- **O18** (v0.9, display-only isolation) No module under `oracle/src` other than `display.ts` itself imports
  `display.ts`, directly or transitively (v0.9 review; the feed writer reads its output, not the module); no
  signer process reads `display.yaml` or the feed directory, or writes the feed; the feed is written only by the keyless cross-check job; nothing in
  display.yaml or the feed reaches a pin, observation, rules text or report.
- **O19** (v0.9) Checker agreement is **exact** equality of the §4.4 fields, never a tolerance; a
  disagreement never settles: signers re-read on schedule and the keeper alerts.
- **O20** (v0.9, D38) The admin tools (§18) run only against devnet or localnet, open no key before the cluster
  guard passes, send only `create_market`, `seed_liquidity`, ATA `CreateIdempotent`, Compute Budget, ed25519 and
  `propose_resolution` (plus one `buy`, only from `set-opening-price`, §18.8a, 2026-12-01), never propose VOID, send nothing in `--dry-run` or without a typed `yes` (or `--yes` off
  devnet), and never print, log or write report bytes, oracle signatures or key material.
- **O21** (v0.9, D38) `create-market` sends only `rules_hash = rulesHash(buildRulesText(input))` with `input`
  from the `enabled` sources.yaml entry (§4.6 resort text) and the on-chain `Config`, after printing that exact
  text; the window is an exact union of measuring days, ≤ 7 days, in season; `3_000 ≤ opening_p_bps ≤ 7_000`.
- **O22** (v0.9, D38) `settle-manual` proposes only for a `Trading` market whose rules text it rebuilt and
  matched, with days exactly all window days (NO) or exactly the earliest prefix reaching the threshold (YES),
  values rounded down once, `raw_data_hash = sha256(series text)` whose evidence directory was written before
  the send, signed by two distinct configured oracle keys. A re-run of a done creation or settlement sends nothing.
- **O23** (v0.9, D38) Signers, checkers, the scheduler and the cross-check job ignore `settlement: manual` entries
  and every market whose `source_id` is one: no fetch, pin, observation, signature or alert for them. A manual
  entry has no `parser`; `settlement` is frozen, so a market on a manual `id` is always settled by hand (§18).

## 16. Testing (for test-engineer)

All offline (throwing `fetch`), `node --test`; integration uses the services harness (localnet validator,
preloaded accounts) and signer processes on temp sockets with a fixture-backed `fetch` (a local file map).

**Unit:** units and markers; decimal regex refusals; measuring days and DST; stamp windows (edge minutes,
time-only stamp → undated, future stamp → error, stale stamp → error); sources.yaml refusals (forbidden host,
lock mismatch, frozen edit); engines (anchor missing → schema, selector returns two nodes → schema, unit label
mismatch); pins (first dated snapshot pins; later edit → revision + one alert; restart keeps pins; gap marks
`after_gap`); settle (YES earliest cut, NO all days, none otherwise; series text and hash goldens); rules
rebuild; every §6.3 check at its boundary; IPC (oversize, malformed, unknown op, bad token); keeper quorum
((A,A,B) → A; (A,B,C) → null + `signer_disagreement`; refusal → next member; bad signature = refusal; no
10-cycle skip; `KEEPER_ORACLE_KEYPAIRS` with `signers` refused); robots disallow stops fetching; static checks
(no float parsing in engines/parsers, no report/ed25519 duplicates, released parsers unchanged, units name only
their own credentials, no forecast host anywhere in `oracle/src` or sources.yaml).

**Parser tests:** §12.3 for every source.

**v0.9 additions:**
- **rules.ts:** G1/G2 goldens byte-equal and hashes equal the committed independent `sha256sum`; threshold
  1 → `0.1`, 250 → `25.0`, 255 → `25.5`; local times across a DST change (America/Denver around
  2027-03-14) and seconds truncated (`…:59` stays `HH:MM`); one final LF, no CR, no trailing spaces; every
  validation rule throws with the field name first (`tz` `+01:00`/`Mars/Base`, `windowEnd == windowStart`,
  LF/CR/TAB/U+200B/U+2028 in each string, `http://` URL, `sourceId` 65536, `backup.sourceId == sourceId`,
  `thresholdMm` 0 and 1.5, negative bigints); static check: imports only `node:crypto`. Signer: v2 market
  matches without backup; v3 matches only with the configured `backup_id`; neither → `rules_mismatch`.
- **display.ts:** each refusal of §13.3 (unknown key, missing key, `http://`, lat 90.00001, unknown region,
  source not in the set, U+200B); a valid file loads. Static check: nothing under `oracle/src/signer/`
  imports `display.ts` or names `display.yaml` or `/var/lib/pow-oracle-feed` (O18).
- **Feed:** output validates against the §13.3 shape exactly (no extra keys); `locked`/`disagree`/`pending`/
  `missing` at their boundaries (`day_end + 36 h` ± 1 s); a final market at 14 d − 1 s included, + 1 s
  excluded; 41-char `value_text` cut to 40; 11 notes → 10; a file that would exceed 256 KiB is trimmed in the
  stated order; a crash between temp write and rename leaves the old file intact; `last_error_kind` mapping
  for each kind.
- **Cadence (D24):** station sources fetch only at `fetch_at` and retry hourly while the expected day is
  missing, stopping at `window_end + 72 h`; resort sources hourly plus 15-min slots in the learned window
  (median ± 1 h, from fixture stamps); recording at 15 min; a pin from an hourly snapshot is the first one
  showing the value; `fetch_at` missing on a history station or present on a resort source → config refusal.
- **Date-only (D20):** a snapshot showing date `L` before the learned window opens on `L` → not pinned; first
  one after → pinned; non-zero value repeated under a new date → no pin and one `stale_value`; repeated `0`
  → pins; time-only stamp → undated; date-only with fast path → refusal; recording with two changes in one
  morning → not admitted. Alta: a row first seen at 08:59 local next day is not pinned, at 09:00 it is.
- **D21:** loader refusals at 5.01 km, `base − 301 m`, `top + 1 m`, SNOTEL or IMIS `HN_1D` field, no
  `history`; 5.00 km and `base − 300 m` accepted; `{resort}` text built as §3.1 rule 5.
- **Backup (D22):** primary pinned at exactly the deadline → primary; 1 ms later → backup; both missing →
  unpinned; a late primary pin after the backup was used is ignored; `POWOBS/2` golden; loader refusals of
  §3.9 (`day` differs, chained backup, no `history`, backup equals `id`, `backup_id` changed in lock).
- **Prune (D23):** final + 30 d − 1 s kept, + 30 d deleted; `Disputed` never deleted; one failing chain read →
  zero deletes; unlinked 14 d boundary; a shared sha256 kept while any referencing row is protected; pins,
  fetch rows, hashes, series, alerts unchanged after a prune; `verify-evidence` reports `bodies_pruned` and
  still verifies hashes; `disk_70` at 70% exactly.
- **Météo-France:** 06 UTC day mapping; flags 0/1 pin, 2/9/blank do not; gzip body parsed deterministically.
- **Fetch:** every request carries exactly `PowMarketsOracle/1.0 (+https://pow.markets)`; `synopticdata.com`
  and `mesowest.utah.edu` refused in sources.yaml.
- **Seasons and PowScout parser:** Appendix A.9 list.

**Inbox and cross-check job (when built):** bad/missing token, body over 32 KiB, unknown field, over-long
string, rate limits at 80/81 per sender per day and 60/61 per IP per hour; stored verbatim with its sha256; signer processes never open the inbox store
(static and runtime check). Cross-check: `|s − o|` at exactly `max(100, 0.3·o)` → no alert, +1 mm → alert;
straddle with a 1 mm difference → `crosscheck_outcome`; cross-check before the proposal → evaluated when it
lands; after `dispute_deadline` or absent → no alert; one alert per (market, kind); the keeper's proposal
timing is unchanged whether or not a cross-check exists.

**Integration (localnet):** three signers replaying a snapshot sequence: early YES during the window lands with
2 signatures; NO after `window_end`; one signer down → still lands; a resort edit between two signers' first
snapshots with the third agreeing with one → lands, the odd one alerts `proposal_mismatch`; all three differ →
no proposal, `signer_disagreement`, then `void_market` at +72 h (preloaded deadline); all three miss a day →
VOID; a market naming another source / time zone → never signed; signer restart between pin and sign → same
report; no signature in any log line before confirmation; watcher on a preloaded wrong `Proposed` market →
`proposal_mismatch`; `Disputed` → evidence bundle that `verify-evidence` reproduces.

## 17. Design decisions (decided 2026-11-30; record in docs/oracle-decisions.md)

1. **Three checkers on one server (devnet).** Fine for testing, but whoever takes over that server could sign
   any result. *Recommendation: yes for devnet; separate machines and people before mainnet.* (stands)
2. **No automatic challenges.** The checkers warn you; they never challenge a result themselves.
   *Recommendation: yes.* (stands)
3. **Keep the first number.** If a resort changes its number after we saved it, we keep the first one and warn
   you; you can still rule on a challenge. *Recommendation: yes.* (stands)
4. **Huge numbers.** More than 2 m of new snow in one day is treated as broken data and nothing settles
   automatically. *Recommendation: yes.* (stands)
5. **Resorts with no new-snow number** (many in Europe show only snow depth; the Caucasus shows only
   computer-model numbers). (b) Skip them and take the next-best resort in that storm, or no market; (a) use a
   nearby official station even if the resort doesn't name it; or (c) a different "the resort's reported
   snow depth rises by X" market, which undercounts snowfall and needs a small program update to be labelled
   honestly (§11.3). Effect of skipping, worldwide: few or no markets for now in the Caucasus, Scandinavia and
   most of the Balkans; North America and Japan carry most early markets (rough estimate, §11.3 table).
   *Recommendation: (b) skip them.* (rewritten)
6. **Contact details** some services ask automated readers for. *Recommendation: a project email address, never a
   personal one; we ask you when one is needed.* (stands)
7. **Record before listing.** A resort we have never read before needs at least 3 days of our own recordings
   (3 morning reports) before its first market. It means a brand-new resort can't get a market the same day
   a storm appears. *Recommendation: yes, 3 days.* (rewritten)
8. **The resort's own station, even in the valley.** If a resort's website names a station in the town below
   the slopes, we use exactly that station, named in the rules, even though it usually measures less.
   *Recommendation: yes, the resort's choice decides; the checklist notes it.* (rewritten)
9. **How often we save the resort's page.** Every 15 minutes, and every 5 minutes during its morning report
   time. *Recommendation: yes.* (new) **Superseded by D24 (v0.9).**
10. **Pages that only work in a full browser.** Run a hidden browser on the server to read them? It is heavy,
    runs the resort's own code on our server, and is fragile. *Recommendation: no for now; pick the next-best
    resort.* (new)
11. **Sites that block robots.** We never get around blocking or a "no robots" rule; such a resort is skipped.
    *Recommendation: yes.* (new)
12. **Adding new resorts quickly.** Each new resort means a small software update on the server. May the operator
    install updates that **only** add a resort and its reader, after tests and review pass, without
    asking you each time? Anything else still asks you. *Recommendation: yes.* (new)
13. **snow-forecast.com feed.** It has no public API, and its premium plan does not allow automated use. Should
    we ask the company that runs it (Meteo365) for the price and terms of its forecast feed, only for
    cross-checking resort picks? If not, cross-checking stays by hand or through SnowBot. *Recommendation: not
    now; SnowBot and your own checks are enough for a friends' test.* (new)
14. **SnowBot's after-storm check.** After a window, SnowBot may send its own total from several sources. If it
    differs from the oracle's result by more than 10 cm or 30% (whichever is larger), or if it lands on the
    other side of the threshold (SnowBot says YES, the oracle says NO, or the reverse), you get a warning in
    time to challenge within the window (2 hours; 12 for earlier markets). It never decides anything and never holds up a result.
    *Recommendation: yes, 10 cm / 30%.* (new)
15. **SnowBot suggests the source.** For each storm pick, SnowBot names the source it trusts for that resort;
    our checker verifies it independently (it must be the resort's own listed source), so you do no source
    research yourself. *Recommendation: yes.* (new)
16. **Open markets at most ~72 hours before the snow window.** Forecasts swing a lot further out (Parnassos
    went from 82 to 27 cm in 6 hours). Resorts that keep showing up in SnowBot's picks are recorded in
    advance, so they are ready in time. *Recommendation: yes, 72 hours.* (new)
17. **Your action, not a decision:** give PowScout the Appendix A v2 format and the open points listed with
    it (the bot that replaces SnowBot for markets). (new)
18. **Fast path for brand-new resorts.** PowScout will often pick resorts we have never seen. Should a resort
    be allowed with less than 3 days of our recordings when every strict check passes (exact field found at
    once, dated and measured, no blocking, one real daily update seen, all three checkers agree), with a
    warning to you and a small starting pool? We would know less about how that resort edits its numbers.
    *Recommendation: keep 3 days as the default; allow the fast path, with those limits.* (new)
19. **Regions are an open list.** New regions can be added in a settings file; nothing on the chain or in the
    rules text fixes the list. *Recommendation: yes.* (new)

**Batch 2 (v0.9, approved 2026-11-30):**

- **D20 Date-only stamps:** accepted with a full 3-day recording, no fast path, one change per morning inside
  the ≤ 2 h learned window, pins only from snapshots after it opens, and the stale guard. Time-only stamps
  refused. Alta uses its dated history rows, pinned from 09:00 local next day (§3.4 item 3a).
- **D21 Unnamed national-service stations** allowed under §3.1 rules 1–5; the scout forecasts at the station.
  Amends §3.1/§3.2 and §11.3 (a).
- **D22 One named backup source** per market at most, in rules v3 and `POWOBS/2`; primary wins if pinned by
  lock time + 12 h, else the backup's first value; same measuring day, both with history (§4.7).
- **D23 Retention:** bodies deleted 30 days after the market is final (chain-confirmed), unlinked after 14
  days; hashes, pins, stamps, series, alerts and stats kept forever; daily prune, 70% disk alert (§3.5).
- **D24 Snapshot frequency** (replaces 9): station files at `fetch_at` once or twice a day with hourly retries;
  resort sources hourly plus 15 min in the learned window; recording at 15 min (§3.5).
- **D25 Météo-France:** day 06–06 UTC, BASE/QUOT file ~07:00 UTC D+2 (~25 h, within 36 h), fetch after 07:30
  UTC, flags 0/1 only (§11.2).
- **D26 No "confirm before settling" gate:** 2-of-3 propose as soon as the data qualifies; agreement exact.
- **D27 User agent** `PowMarketsOracle/1.0 (+https://pow.markets)` everywhere, never a personal email; a site
  that blocks it is dropped.
- **D28 Synoptic/MesoWest not used** (terms exclude event contracts; token access).
- **D29 Alterra token-feed resorts not used.**
- **D30 Rusutsu off.**
- **D31 Seasons** per region in `config/regions.yaml`; off-season `PICK` refused (§13).
  (Superseded by §20.12: off-season is a warning only.)
- **D32 PowScout parser changes** (Appendix A, v0.9 notes).
- **D33 `oracle/src/rules.ts`** with the fixed names (§4.6).
- **D34 `oracle/src/display.ts` and `oracle/display.yaml`** (§13.3).
- **D35 Display feed** (§13.3), with the readers milestone.
- **D36 §11 source summary and build order** (§11.1).
- **D37 Automatic market opening: plan only**, needs a market-creator authority and a later program change
  (§13.4, SPEC §9).

**D38 (v0.9, approved 2026-11-30): manual settlement for the devnet beta.**
The beta launches with markets created by `create-market` and settled by `settle-manual` (§18), run by the operator
for the project lead. This replaces "automatic settlement before launch"; the readers and checkers (§3–§8)
follow after launch. One person then holds 2 of the 3 oracle keys, so "2 of 3" protects nothing during manual
settlement; the dispute window (2 h; earlier markets 12 h) and the admin are the defence (§18.1). No program change.

## 18. Manual settlement (devnet beta, D38)

Two admin command-line tools, run only by the operator, only against devnet or localnet. No program change;
SPEC §5, §6.1–§6.3 and §8 apply unchanged. Every on-chain check stays in force; these tools only replace the
automatic readers (§3–§5) and checkers (§6) with a person who reads the source and types the values.

### 18.1 Trust, stated plainly

- During manual settlement **one person (the operator, acting for the project lead) holds 2 of the 3 oracle keys**,
  plus the admin key and the upgrade authority. The "2 of 3" rule therefore protects **nothing** here: that one
  person can propose any result. The only defences are the **dispute window** (devnet 2 h, markets created before the v0.12 upgrade on 2026-12-03 keep 12 h: any friend can
  dispute with a bond) and the **admin's ruling**, and the admin is the same person. The project lead accepts this for
  the friends-only devnet beta.
- Mitigations (operational): every settlement prints a plain summary with the values and the evidence hashes,
  which the operator sends to the project lead and posts to the friends **when it proposes**, so anyone can check
  the resort's page within the window; the settlement record and evidence are kept (§18.6).
- Neither tool, nor the wallets of the admin, the fee payer and the oracle keys, ever trades. L-2 still holds:
  the report bytes and the oracle signatures are never printed, logged or stored by the tools (§18.4 step 18).
- Exceptions to §1, §6.1 and O9, for `oracle/src/admin/` only: these tools build and send transactions; the
  settle tool loads two oracle keys in one short-lived interactive process. No service ever does either.
  While §18 is in force no signer service runs on devnet and the keeper's observation source stays `none`.

### 18.2 Files

| Path | Content |
|---|---|
| `oracle/src/admin/shared.ts` | flag parser (unknown flag, repeat of a single flag, missing value → refusal); typed-`yes` prompt; `RefusalError` → exit 2; chain reads (Clock sysvar, `Config`, `Market` via the common IDL coder); key loading with role checks (§18.3); local wall time → instant (`localToInstant(text, tz)`: `YYYY-MM-DD HH:MM`, refuses a time that does not exist or occurs twice in `tz`); `toWholeMm(text, unit)` (§3.7, decimal point only); `seriesText(...)` (SPEC §6.3, `POWOBS/1` or `/2`); `rulesResort(entry)` (§4.6: the entry's `resort`, or
`d21Resort` from `rules.ts` for a D21 station); atomic record writes (temp file, `fsync`, rename); the two admin instruction builders `buildCreateMarketIxs`, `buildSeedIxs` (IDL coder, account order of SPEC §7.1/§7.3) |
| `oracle/src/admin/create-market.ts` | §18.4 tool a |
| `oracle/src/admin/settle-manual.ts` | §18.5 tool b |
| `oracle/test/{unit,integration}/admin/**` | §18.7 |
| `scripts/devnet-create-market.sh`, `scripts/devnet-settle-manual.sh` | wrappers (§18.3) |

**Reused, never copied:** `services/common/src/{cluster,config,idl,keys,roles,refusal,rpc-errors}.ts`
(`assertAllowedCluster`, `loadConfig`, `loadIdl`/`createCoder`, `loadKeypairFile`, `assertDistinctFromRoles`);
the report codec `buildReport`, `reportNonce` (`services/common/src/report.ts`, §1; the keeper path re-exports
it); the keeper's `buildEd25519Instruction` (`services/keeper/src/ed25519.ts`), `buildProposeIxs`
(`services/keeper/src/tx.ts`), `LocalKeypairSigner` and `selectSigners` (`services/keeper/src/signers.ts`); the
oracle's `rules.ts` (`buildRulesText`, `rulesHash`), `sources.ts` (loader with lock check) and `days.ts`
(`windowDays`), with the names in TEST-CONTRACT "batch 2, part 1"; `loadRegions` (`oracle/src/inbox/regions.ts`).
If `oracle/src/units.ts` or `canonical.ts` exist, `toWholeMm` and `seriesText` are those functions re-exported,
not a second copy. The `create_market` / `seed_liquidity` builders live in `shared.ts`, **not** in the keeper's
allowlisted `tx.ts`. No domain-tag literal and no `Ed25519SigVerify` in `oracle/src` (§1 static test unchanged).

### 18.3 Common rules (both tools)

- Run: `node oracle/dist/oracle/src/admin/<tool>.js [flags]`. RPC only from env `RPC_URL` (never a flag, never
  printed beyond its hostname).
- Common flags: `--config <path>` (required), `--idl <path>` (required), `--sources <path>` (default
  `oracle/sources.yaml`, lock `oracle/sources.lock.json` beside it), `--records-dir <dir>` (required),
  `--cu-price <µlamports>` (integer 0–1_000_000, default 0), `--dry-run`, `--yes`.
- **Order:** flags → config → **cluster guard** (`assertAllowedCluster`, services.md §1.1: devnet or localnet only,
  mainnet always refused, config `cluster` must match) → everything else. No key file is opened before the guard
  passes.
- **Keys** only from explicit path flags, loaded with `loadKeypairFile` (services.md §1.2: regular file, mode
  `0600`/`0400`, owned by the user; no `CREDENTIALS_DIRECTORY` outside systemd). Role cross-check against every
  role key in the config (`admin`, `powusdMintAuthority`, `faucetWallet`, `keeper`, `oracleSigners`): a key may
  equal only the role it is loaded for. Keys, key bytes and key paths' contents are never printed; public keys are.
- **`--dry-run`:** every check runs, the full summary and the instruction list (names and account addresses) are
  printed; nothing is signed by an oracle key, nothing is sent, no record or evidence is written. Exit 0.
- **Confirmation:** without `--dry-run`, the tool prints the summary and reads one line; only exactly `yes`
  continues; anything else → "cancelled, nothing sent", exit 1. `--yes` skips the prompt; `--yes` together with
  `--dry-run` → refusal. No terminal on stdin and no `--yes` → refusal.
- **Exit codes:** 0 done (or dry run); 2 refused (any check below, including "already done"), one plain line
  starting `refused:` naming the check, nothing sent; 1 cancelled, RPC failure, or a transaction that failed (the
  IDL error name is printed). A send is attempted once; there is no retry loop; re-running is always safe
  because every run re-reads the chain first.
- **Wrappers** `scripts/devnet-create-market.sh` / `scripts/devnet-settle-manual.sh`: source `scripts/devnet/lib.sh`
  (devnet genesis guard), refuse `--yes` (on devnet a person always types `yes`), refuse if `oracle/dist` is missing ("run: cd services && npm ci && cd ../oracle && npm ci
  && npm run build"), and pass `--config config/devnet.json --idl target/idl/pow_markets.json --records-dir
  admin-records/devnet` plus the operator's flags. `devnet-create-market.sh` also passes `--admin-key
  keys/dev-wallet.json` (the one admin, `lib.sh` `WALLET`); `devnet-settle-manual.sh` passes no key: the operator
  names both oracle keys and the fee payer. `admin-records/` is git-ignored.

### 18.4 `create-market`

Flags: `--admin-key <path>`, `--source <source_id>`, `--backup <source_id>` (optional, D22), `--resort "<display
name>"`, `--window-start "YYYY-MM-DD HH:MM"`, `--window-end "YYYY-MM-DD HH:MM"` (both local in the source's `tz`),
`--threshold-mm <int>`, `--market-id <int|next>`, `--opening-p-bps <int>`, `--low-confidence true|false`,
`--seed <powUSD base units>`, `--regions <path>` (default `config/regions.yaml`). All required except
`--backup` and the defaulted ones.

Checks, in order (any failure → exit 2, nothing sent):
1. Flags well-formed; `--yes`/`--dry-run`/terminal rules (§18.3).
2. Config; cluster guard.
3. `sources.yaml` and lock load (every loader refusal of §3.9 applies); `regions.yaml` loads.
4. The source entry exists and is `enabled`, with `settlement: manual` or `auto` (both accepted; the summary
   says which; while §18 is in force every beta market is settled by hand either way). `--backup`, if given, equals the entry's `backup_id` (the loader has
   already checked that entry); a `backup_id` in the entry without `--backup` is allowed (v2 market).
5. Region: the entry's `region` is a region in `regions.yaml`, and the UTC date of `window_start` is inside its
   `season` (D31), else `refused: region <name> is off-season (<from>–<to>)`.
   (Superseded by §20.12: an out-of-season window is a printed warning, never a refusal; an unknown region is accepted.)
6. Window: both local times convert in the entry's `tz` (no DST gap or fold); `window_start < window_end`;
   `window_end − window_start ≤ 604_800` (SPEC §6.4 item 10); `windowDays` accepts the window (both ends exact
   measuring-day boundaries, O7).
7. `1 ≤ threshold_mm ≤ 2^32 − 1`; `3_000 ≤ opening_p_bps ≤ 7_000` (30–70 %); `--resort` 1–32 UTF-8 bytes, no
   control or format characters; `1_000 < seed ≤ 2_000_000_000` (more than `MIN_LIQUIDITY`, at most 2_000 powUSD,
   catching a misplaced decimal).
8. Admin key loads (§18.3) and equals `config.admin`.
9. IDL loads (address = `programId`); the program account is executable.
10. Chain: Clock `now`; `Config.admin` = admin key; `!Config.paused`; `Config.usdc_mint = config.powusdMint`;
    `window_start > now` (no market on a window already running); if `window_start − now > 259_200` a warning
    line is printed (SPEC §6.5, about 72 h), not a refusal.
    (Superseded by §20.12a: step 10 warns when `window_end − now > 432_000` s; a guideline, never a refusal.)
11. **Market id and idempotency.** Scan all markets. Refuse if any market with the same `source_id` has a window
    overlapping `[window_start, window_end)`, unless it is this same creation (same `market_id` if given, same
    window, threshold, opening price, low-confidence and rules hash), then: status `Created` → **resume**: only
    the seed step runs (after `yes`); any later status → `refused: already done (market <address>, status <s>)`.
    `next` resolves to `Config.next_market_id`; a given id must equal it (or name the market being resumed).
12. Rules: `RulesInput` from the entry (`rulesResort(entry)` per §4.6, never the display name; `name`, `url`,
    `tz`, `source_id`), the window, `threshold_mm`, the market id, `Config.dispute_window` and
    `Config.dispute_bond` (as the market will copy them), and the backup entry if `--backup`.
    `buildRulesText` + `rulesHash`; any `rules.ts` validation error is a refusal.
13. Funds: the admin's powUSD ATA exists and holds `≥ seed`, else `refused: the admin holds X powUSD, needs Y;
    mint first (runbook step 3)`; admin SOL `≥ 0.1`.
14. Print the full rules text, its SHA-256, and a plain summary (resort display name, source name and URL,
    backup, window local and UTC, number of measuring days, threshold in cm, opening price %, low confidence,
    seed in powUSD, market id and address, dispute window and bond). `--dry-run` stops here.
15. Typed `yes`.
16. Send `create_market` (one transaction, admin = fee payer); confirm; write the record (`state: created`).
17. Send `[CreateIdempotent ATA of the admin for YES, NO, LP] [seed_liquidity(seed)]`; confirm; record
    `state: seeded`.
18. Read the market back: status `Trading`, `rules_hash` and every parameter equal to the inputs; else print a
    loud mismatch and exit 1.

Minting powUSD to the admin is **not** done here (it needs the mint authority); it is a separate step (§18.8).

**Selection limits in `create-market` (SPEC §6.5; replaces the 2026-12-01 limits):**
Flags `--storm-id <id>` (required; A.3 `storm_id`, region code matching the source's region) and
`--owner-exception "<reason>"` (optional, 1–200 characters, no control or format characters). (Updated
2026-12-03: the limits are about markets OPEN FOR TRADING.) For the count limits (per area, per storm,
overall) a market counts only while it is `Trading` and chain time < its `window_end`; for minimum spacing and
same source/station every market not yet `Finalized` still counts (a void ends `Finalized` too). After step 11, all checks run and every failure is listed:
- **Resort point** of a market = its source entry's `resort_lat`/`resort_lon` when present, else that source's
  `display.yaml` `lat`/`lon`; a source with neither refuses. Distances are great-circle (haversine, R = 6371 km).
- **Per area (≤ 2 open):** the area of a new market is a 150 km circle around its resort point; refused if 2 or more
  open markets have resort points within 150 km of it (`refused: area: 2 open markets within 150 km: <ids with km>`).
  (Updated 2026-12-05: tightened the area limit from 3 to 2.)
  (A cluster rule, not the coarse `region`: "Rockies" spans Utah to Colorado.)
- **Per storm (≤ 2 open):** refused if 2 or more open markets carry the same `storm_id` in their admin records
  (records without `storm_id` are pre-rule and never match).
- **Overall (≤ 12 open):** `MAX_OPEN_MARKETS = 12` in `oracle/src/admin/limits.ts` (devnet beta; raised from 8 on
  2026-12-06 for a rolling flow of markets; mainnet will derive it from the Powder Vault).
- **Minimum spacing:** refused if any open market's resort point is within 15 km (`refused: spacing: market <n>
  (<resort>) is <x.y> km away (minimum 15 km)`), or settles on the same source id, or on a source with the same
  `station.station_id` (D21/D47 stations).
- **Override:** `--owner-exception "<reason>"` overrides any of these; the summary prints each overridden check and
  the record stores `owner_exception: {reason, overrode: [...]}`. A resume of the exact same creation skips the checks
  (storm id must match; an earlier `owner_exception` is kept).
- **Flags and order (merge ruling, 2026-12-02):** `--display <path>` (default `oracle/display.yaml`) supplies the
  fallback resort points; a display file that does not load refuses a new creation only. The §20.12a 5-day
  guideline only prints a warning (corrected 2026-12-03; it was briefly a refusal recorded as `duration`). A resume re-checks nothing here (no records,
  display points or limits) and prints "(resume: limits not re-checked)"; its own market is not counted as open.
- Unreadable records or market accounts, or an open market whose source is not in `sources.yaml`, refuse (fail
  closed). The summary prints the open-market count overall, within 150 km, for the storm, and the nearest open
  market with its distance.

**Opening odds from the pricing tool: `--pricing <file>` (2026-12-03; docs/pricing.md A16.2, A16.3, A17).**
A new market opens at the opening-odds tool's line and price (docs/pricing.md A20: the fair line at 50%, or the
tool's higher `fair_up` line at the model's own price when that price is not clamped; any other line cannot open).
`create-market` enforces it through the tool's check:
- **Flag** `--pricing <path>` (optional). The path is passed as given; the pricing check itself requires a regular
  file directly inside `<records-dir>/pricing/` with the tool's file name pattern.
- **New creation without `--pricing`:** a selection failure `pricing`, `refused: pricing: no --pricing file; a new
  market opens at the opening-odds tool's line and price (docs/pricing.md A16.2)`, listed with the other failures
  and overridable by `--owner-exception` (recorded in `owner_exception.overrode`). This is the only way to open a
  market the tool cannot price (e.g. `eccc-swob`, manual sources, DO NOT OPEN). **On `localnet`** (a throwaway
  test chain that real forecasts cannot price) a missing `--pricing` is only a printed warning, `warning: no
  --pricing (localnet only: a throwaway chain is not priced; devnet and mainnet refuse)`; a given `--pricing` is
  checked the same way on every cluster.
- **New creation with `--pricing`:** after step 11 (chain read) and before the summary, call
  `checkPricingForCreate` (`oracle/tools/opening-odds/create-check.ts`) with
  `{pricingPath: <--pricing>, recordsDir: <--records-dir>, sourcesPath: <--sources>, tablePaths: [<repo>/oracle/tools/opening-odds/data/factors.json]}`
  and `{sourceId: --source, windowStart, windowEnd (UTC unix s, as planned), thresholdMm: --threshold-mm,
  openingPBps: --opening-p-bps, nowMs: chain Clock now × 1000}`.
  - `tablePaths` is that one file, resolved from the location of `create-market.ts` itself (never a flag, an
    environment variable or the working directory). `recordsDir` is the same `--records-dir` the record is written
    to, so the check's "one pricing, one market" scan sees every market this tool created.
  - `ok: false` → exit 2, `refused: pricing: <reason>`; **not** overridable by `--owner-exception` (a pricing that
    is given must be right; to open without one, omit it and use the exception).
  - `ok: true` → the summary prints `pricing: OPEN at <line> cm, opening <p> % (file <pricing_file>, run
    <run_utc>, sha256 <first 12 hex>)`; the record stores the returned `block` **verbatim** as `pricing` (§18.6).
  - `--dry-run` runs the check and prints the same line or refusal.
- **Resume** (same creation, step 11): the pricing check is skipped (the earlier pricing may be over 24 h old and
  is already "used" by this market). The record keeps its earlier `pricing`; a resume without a local record has
  none. `--pricing` on a resume prints `pricing: resume, --pricing ignored (the record keeps its pricing)`.
- The check is network-free and keyless (its import closure obeys the admin static rules); it never throws.

### 18.5 `settle-manual`

Flags: `--market <address>`; `--day YYYY-MM-DD=<value><unit>[@<source_id>]` (repeatable; value matches
`^\d{1,6}(\.\d{1,3})?$`; unit `mm|cm|m|in`; `@source_id` only for a v3 market's backup days, default the
primary; `=0<unit>` for the source's documented zero or trace marker; a missing day is simply not given);
`--evidence <path>` (repeatable, at least one: the saved page(s) or CSV the values were read from);
`--oracle-key <path>` (exactly twice); `--fee-payer <path>`. The tool makes **no network request** except to
`RPC_URL`.

Checks, in order (any failure → exit 2, nothing signed or sent):
1. Flags; `--yes`/`--dry-run`/terminal rules.
2. Config; cluster guard.
3. `sources.yaml` and lock load.
4. IDL; program executable.
5. Chain: Clock `now`, `Config`, the `Market` at `--market` (decodes; address = PDA `["market", market_id]`).
6. **Idempotency / status:** `Trading` required. `Created` → `refused: not seeded`. `Proposed`, `Disputed` or
   `Finalized` → `refused: already settled` if `report_raw_data_hash` equals a local record's hash (a `pending`
   local record is then updated to `landed` from the chain fields), else `refused: market already has another
   proposal`.
7. `now < window_end + 259_200`, else `refused: past the 72 h limit; only void_market works (the keeper does it)`.
8. **Rules rebuild (§4.6):** from on-chain `market_id`, `threshold_mm`, window, `source_id`, `dispute_window`,
   `dispute_bond` and the entry (`enabled` or `retired`, `settlement` `manual` or `auto`); candidates v2, and v3 if the entry has `backup_id`;
   exactly one must hash to `Market.rules_hash`, else `refused: rules mismatch`. The match fixes
   `POWOBS/1` or `/2` and the allowed `@source_id`s.
9. **Days:** `windowDays` for the market gives `d_1 … d_N`. Every `--day` date is one of them, no date twice;
   its unit equals that source entry's `units`; `toWholeMm` (rounding down once, §3.7); `mm ≤ max_daily_mm`.
10. **Outcome (SPEC §6.1, §4.2):** sort by date; `S_k` = sum of the first `k` days.
    - **YES** if some `S_k ≥ threshold_mm`: the given days must be exactly `d_1 … d_k` for the **smallest** such
      `k` (else `refused: YES is reached on <d_k>; give exactly d_1..d_k`), `observed_until = day_end(d_k)`,
      `value_mm = S_k`.
    - **NO** otherwise: the given days must be exactly all of `d_1 … d_N` (else `refused: NO needs every day;
      missing <dates>`), `observed_until = window_end`, `value_mm = S_N`.
    - `observed_until ≤ now`, else `refused: <day> has not ended yet`. `value_mm ≤ 2^32 − 1`.
11. `raw_data_hash = sha256(seriesText)` (SPEC §6.3; v3 lines carry each day's `source_id`).
12. Evidence: each path a regular file, ≤ 20 MiB, distinct SHA-256; computed now.
13. Keys: both oracle keys load (§18.3), are distinct, each is in `config.oracleSigners` **and** in
    `Config.oracle_signers[0..count]`; `Config.threshold == 2`. The fee payer loads, equals `config.keeper` or
    `config.admin`, is no oracle key, and holds `≥ 0.01` SOL.
14. Report fields: `nonce = reportNonce(now, last_report_nonce)` (services.md §2.5); `buildReport` (re-checks the
    market PDA, outcome 0/1 only).
15. Print the plain summary: resort, source (and backup days), each day with the typed value and the mm, the sum
    vs the threshold, outcome, `value_mm`, `observed_until` (UTC and local), `raw_data_hash`, each evidence file's
    SHA-256, the two signer public keys, the fee payer, and when the dispute window would end. `--dry-run` stops
    here (no signature made).
16. Typed `yes`.
17. Re-read Clock and Market: still `Trading`, `last_report_nonce` unchanged, step 7 and `observed_until ≤ now`
    still hold (else exit 2); rebuild the report with the fresh nonce.
18. Write the evidence directory and the settlement record (`state: pending`, §18.6). Sign with the two keys in
    Config order (`selectSigners`, `LocalKeypairSigner`); verify each signature locally. The report bytes and
    signatures stay in memory only: never printed, logged or written, before or after landing.
19. Send `[ComputeBudget?] [ed25519] [propose_resolution]` built by `buildProposeIxs` (fee payer = proposer =
    `--fee-payer`); confirm at `confirmed`.
20. Read the market back: `Proposed` with the report's outcome, `value_mm`, `observed_until`, `raw_data_hash`;
    record `state: landed`; print the transaction signature and `dispute_deadline`.

Afterwards the keeper's normal flow applies: `finalize` at `dispute_deadline`, or the admin's ruling after a
dispute, or `void_stale_dispute` 7 days after an unruled dispute (since SPEC v0.13 the proposed result then stands
and the bond goes to the treasury).

### 18.6 Records (JSON, UTF-8, 2-space indent, decimal strings for u64/i64, hex lowercase)

`<records-dir>/markets/<market_id>.json`:
`{ "kind": "pow.create-market/1", "cluster", "program_id", "market", "market_id", "state": "created"|"seeded",
"inputs": { "source_id", "backup_source_id"|null, "resort", "tz", "window_start_local", "window_end_local",
"window_start", "window_end", "threshold_mm", "opening_p_bps", "low_confidence", "seed" }, "config": { "admin",
"dispute_window", "dispute_bond" }, "rules_version": "v2"|"v3", "rules_text", "rules_hash", "txs": {
"create_market", "seed_liquidity" }, "written_at" }`.

`<records-dir>/settlements/<market_id>.json`:
`{ "kind": "pow.settle-manual/1", "cluster", "program_id", "market", "market_id", "state": "pending"|"landed",
"rules_version", "rules_hash", "outcome": "YES"|"NO", "threshold_mm", "value_mm", "observed_until", "nonce",
"days": [ { "day", "typed", "mm", "source_id" } ], "series_text", "raw_data_hash", "evidence": [ { "name",
"sha256", "bytes" } ], "signers": [pubkey, pubkey], "fee_payer", "tx", "dispute_deadline", "written_at" }`.
No report bytes, signatures or key material.

Evidence archive (SPEC §6.3: raw responses under the `raw_data_hash`):
`<records-dir>/evidence/<raw_data_hash>/` with `series.txt` (its SHA-256 = `raw_data_hash`), `rules.txt` (its
SHA-256 = `rules_hash`), `files/<sha256>` (byte copies of each evidence file) and `manifest.json` (original
names, sizes, SHA-256). Written before the send; never deleted by the tools; D23 pruning does not touch it. The
operator copies `admin-records/devnet/` to the server's backup after each run.

### 18.7 Tests (`oracle/test/unit/admin/` and `oracle/test/integration/admin/`, `node --test`)

- **Unit:** every flag refusal; `--yes` with `--dry-run`; no terminal; `toWholeMm` goldens of §3.7; local time in a
  DST gap and fold refused; window boundary cases (`604_800` accepted, `604_801` refused; one minute off a day
  boundary refused); opening price `2_999/3_000/7_000/7_001`; seed `1_000` refused, `1_001` accepted,
  `2_000_000_001` refused; resort 33 bytes refused; off-season exact message; `--backup` ≠ `backup_id` refused;
  YES earliest prefix (extra later day refused with `d_k` named; a missing middle day refused), NO needs every day,
  day outside the window, duplicate date, wrong unit, `> max_daily_mm`; `seriesText` `POWOBS/1` and `/2` goldens
  and **golden report bytes**: a fixed input (test program ID, market id, `observed_until`, nonce) gives the
  committed 175-byte hex, equal to `refReportBytes` from `services/common/test/helpers/program.ts` and to a
  `sha256sum`-computed hash. Static: `oracle/src/admin` sends only `create_market`, `seed_liquidity`, ATA
  `CreateIdempotent`, Compute Budget, ed25519 and `propose_resolution`; imports no fetch, archive, adapter,
  snapshot or inbox-store module.
- **Integration (localnet harness `services/common/test/helpers`: `startValidator`, `startRpcProxy`,
  `writeKeypair`, throwaway keys made in the test, a test powUSD mint without freeze authority, `init_config`
  with 3 test oracle keys, threshold 2; a temp `sources.yaml` and lock with a UTC-midnight test source):**
  create dry run sends nothing and writes nothing; create lands, `rules_hash` = SHA-256 of the printed text, record
  written; re-run → exit 2 "already done", no transaction; a seed send failed by the proxy → re-run resumes seed
  only; paused, wrong admin key, wrong market id, too little powUSD → exit 2 before any send. Settle (preloaded
  `Trading` markets with past windows): early YES and NO land with exactly `[ed25519][propose_resolution]`
  (plus Compute Budget when `--cu-price > 0`), chain fields equal, evidence directory hashes check; re-run →
  exit 2 "already settled" and a `pending` record becomes `landed`; a key not in Config, the same key twice, a
  fee payer that is an oracle key, a market of another source or time zone, `Created`, past 72 h → exit 2 with no
  signature made; then `finalize` after the dispute window gives the proposed outcome. Cluster guard: a stub RPC
  with the mainnet genesis → exit 2 and no key file opened (key path is a FIFO that would block). Over the whole
  run, stdout and stderr contain no report hex, no oracle signature (base58, hex or base64 of the landed ed25519
  entries) and no secret key; every non-RPC `fetch` throws.

### 18.8 Runbook (for the operator)

One-time:
1. Build: `cd services && npm ci && cd ../oracle && npm ci && npm run build`. Check `chmod 600 keys/dev-wallet.json keys/keeper.json
   keys/oracle-*.json`. Check `config/devnet.json` lists the three oracle keys and the keeper.

Per market:
2. **Pick and approval.** PowScout pick → data-verifier APPROVE (SPEC §6.4; the selection limits of §18.4, 2 per 150 km, 2 per storm, 12 overall, 15 km apart, and
   the §20.12a 5-day cap are checked by create-market itself) → the project lead OKs resort, window, threshold, opening price and seed in one message.
3. **Test funds for the seed** (separate step, the tool does not mint): with approval, mint the seed amount
   of powUSD to the admin on devnet, for example
   `spl-token create-account <powusdMint> --owner <admin> --fee-payer keys/dev-wallet.json --url "$RPC_URL"`
   (once) and `spl-token mint <powusdMint> <amount in whole powUSD> --recipient-owner <admin> --mint-authority
   keys/powusd-mint-authority.json --fee-payer keys/dev-wallet.json --url "$RPC_URL"`, from a shell where
   `scripts/devnet/lib.sh` passed. Fast-path resorts (§3.8): the minimal seed only.
4. **Dry run:** `scripts/devnet-create-market.sh --source … --resort … --window-start … --window-end …
   --threshold-mm … --market-id next --opening-p-bps … --low-confidence … --seed … --dry-run`. Read the rules text
   and summary; send the project lead the summary in plain words.
5. **Create:** the same command without `--dry-run`; type `yes`. Tell the project lead the market is open (resort, window,
   threshold, opening price). If it stopped between create and seed, run the same command again: it seeds only.

Settlement:
6. **When:** early YES as soon as the source's published days reach the threshold; otherwise NO once the source
   has published **every** day of the window. Always before `window_end + 72 h`. If a day never appears, do
   nothing: the keeper makes the market VOID at 72 h. The first value the source published counts; if the
   resort later changes a number, use the first one you saved and note the change for the project lead.
7. **Save the evidence** yourself (browser "save page", or the CSV) for each day you use, at the time you read it.
8. **Dry run:** `scripts/devnet-settle-manual.sh --market <address> --day 2026-12-04=12.5cm --day … --evidence
   <file> --oracle-key keys/oracle-1.json --oracle-key keys/oracle-2.json --fee-payer keys/keeper.json --dry-run`.
   Check every value against the saved files.
9. **Approval:** send the project lead the plain summary (days, values, total vs threshold, result) and wait for "ok".
10. **Settle:** the same command without `--dry-run`; type `yes`. Never paste report bytes or signatures anywhere.
11. **Tell the friends** at once: the summary, the evidence hashes and that they have 2 hours to dispute (12 hours for markets created before 2026-12-03).
12. **Afterwards:** the keeper finalises when the window ends. If someone disputes, collect the evidence for the project lead, who
    rules within 7 days (otherwise, since SPEC v0.13, the proposed result stands and the challenger's bond goes to the treasury). Copy `admin-records/devnet/`
    to the backup.

### 18.8a `set-opening-price` (devnet; product policy 2026-12-01)

The program opens a pool at 30–70 % only (`MIN/MAX_OPENING_P_BPS`). For a lower or higher approved opening
price, the admin makes **one** trade right after seeding. Script `scripts/devnet-set-opening-price.sh` →
`oracle/src/admin/set-opening-price.ts`. Flags: `--market <id>`, `--yes-pct <1..99>`, `--admin-key <path>`
(must equal `config.admin`; it pays and receives the shares), `--dry-run`; typed `yes` as in §18.3.

1. Config, cluster guard, IDL, program executable; Clock; `Market` by id; status `Trading`; `now < window_end`.
2. **Untouched pool only:** the pool's reserves and LP supply must equal exactly what `seed_liquidity` produced
   from the recorded seed (`admin-records/devnet/markets/<id>.json` `inputs.seed`, `opening_p_bps`), computed with
   the program's own seed formula; else `refused: the pool has trades already`. (So any non-admin trade, or a
   second run, is refused.)
3. Target: YES price `n / (y + n)` (reserves after the trade) within ±1 percentage point of `--yes-pct`. Side:
   NO when the target is below the current price, YES when above; refused if already within ±1 pp.
4. Amount: the `amount_in` (powUSD base units) whose post-trade price lands **closest to the target** (ties: the smaller amount), and whose post-trade price, computed with the program's exact
   `buy` math (fee included, integer rounding as on chain), is within the target band; `min_out` = the exact
   computed output (any intervening trade makes the transaction fail instead of landing at a wrong price).
5. Funds: the admin's powUSD ≥ `amount_in` (else `refused: … mint first`); SOL ≥ 0.01.
6. Print: current price, target, side, `amount_in` in powUSD, fee, expected shares out, expected final price,
   and the admin's resulting position. `--dry-run` stops here.
7. Typed `yes`; when the transaction is signed (before sending) write `opening_trade {tx, side, amount_in,
   expected_out, last_valid_block_height, state: "pending"}` to the record; a run that finds a pending opening
   trade refuses (`an earlier opening trade is pending (transaction …)`) until a person checks the chain. Then send
   `buy(side, amount_in, min_out)` (create the admin's ATAs idempotently in the same
   transaction); confirm; read back reserves; print the final price and cost; update
   the record to `opening_trade {…, state: "landed", shares_out, final_yes_bps, at}`.
   A final price outside the band → loud warning, exit 1 (nothing else is sent).

### 18.8b `admin-resolve` (devnet; the project lead's ruling on a dispute, 2026-12-01)

`scripts/devnet-admin-resolve.sh` → `oracle/src/admin/admin-resolve.ts`. Flags: `--market <address>`, `--outcome
yes|no|void`, `--reason "<text>"` (1–300 characters, no control or format characters), `--evidence <path>`
(repeatable, optional), `--admin-key <path>` (must equal `config.admin`), `--dry-run`; typed `yes` (§18.3).
1. Config, cluster guard (devnet or localnet), IDL, program executable; Clock; `Config`; the `Market`.
2. Status must be `Disputed` (else `refused: market is <status>, not disputed`); `now ≤ disputed_at +
   RULING_TIMEOUT` (604 800 s), else `refused: the ruling deadline has passed; only void_stale_dispute works (the
   keeper does it; the proposed result stands)`.
3. Print: the market, the proposed outcome, value_mm, observed_until (UTC and local), raw_data_hash, the
   disputer and bond, the chosen outcome with its consequence in plain words (YES/NO: winners get $1 per share;
   VOID: each YES and NO share pays 50¢) and what happens to the bond under the program's rules, the reason, and
   each evidence file's SHA-256. `--dry-run` stops here.
4. Typed `yes`; send `admin_resolve(outcome)` (admin = signer and fee payer); confirm; read back: `Finalized`
   with that outcome. Write `admin-records/<cluster>/rulings/<market_id>.json` `{kind: "pow.admin-resolve/1",
   market, market_id, outcome, reason, evidence: [{path, sha256}], tx, at}` (pending at signing, landed after
   read-back, like set-opening-price). O20 is extended: `admin_resolve` only from this tool.

### 18.8c `set-dispute-window` and the dispute-window safeguards (devnet; SPEC §7.7, 2026-12-03)

`scripts/devnet-set-dispute-window.sh --seconds N` → `oracle/src/admin/set-dispute-window.ts`. Changes
`Config.dispute_window` with the program instruction `set_dispute_window(seconds)` (built by hand: 8-byte
discriminator ‖ i64 LE; accounts `[admin (signer, read-only), config (writable)]`). Only markets created after the
change use the new window; existing markets keep theirs. Look first, then change:

```
scripts/devnet-set-dispute-window.sh --seconds 7200 --dry-run   # nothing sent, no key opened, no lock
scripts/devnet-set-dispute-window.sh --seconds 7200             # type yes at the prompt
```

Flags: `--seconds <1..604800>` (required), `--admin-key` (the wrapper defaults it to the admin wallet), `--cu-price`,
`--dry-run`; `--yes` is refused on devnet. Order: flags, config, cluster guard, IDL, **lock**, reads (Config, admin
SOL), screen (cluster, program, admin, current and new value in seconds and h/min, "no change" when equal, the scope
rule, the max priority fee, the instruction), dry-run return, the records folder, the admin key, typed `yes`, send,
read-back. After the send: `Config.dispute_window` must read the new value (else exit 1); the `DisputeWindowSet`
event is found in the transaction logs and printed (a missing event is a note, a different value or admin a
warning; Config is the truth); the record `admin-records/<cluster>/dispute-window/<signature>.json`
`{kind: "pow.set-dispute-window/1", cluster, program_id, admin, old_seconds, new_seconds, tx, state, event,
written_at}` is `pending` at signing and `landed` afterwards (also with `error` when the read-back failed or
disagreed; the transaction has landed in that case); last, the config file's `disputeWindow` is set.

**The shared lock.** `create-market` (real runs) and `set-dispute-window` (real runs) take one lock per program,
`<repo root>/admin-records/.locks/config-writer-<programId>.lock`, independent of the working directory and of
`--records-dir`, after the config load and the cluster guard and until they finish. A held lock is exit 2 with who
holds it (tool, process, host, start time). The lock file is written whole and hard-linked into place. A leftover
lock of a dead process on the same host is taken over by renaming it aside and re-checking what was moved (never
unlinked by path after a check); a lock of another host, or an unreadable one, is never taken over. Release removes
the file only if it is still ours. To clear a leftover lock by hand (nothing running): delete that one file. Dry
runs take no lock.

**create-market safeguards.**
1. Right before `create_market` it re-reads `Config.dispute_window` and refuses (exit 2, nothing sent) if it differs
   from the value its rules text was built with.
2. After `create_market` lands and before `seed_liquidity`, it reads the new market back; the market's own
   `dispute_window` and `dispute_bond` must equal the values the rules text states. Otherwise: no seed, exit 1,
   `MISMATCH: … (dispute_window …) … Do not announce this market`. Step 18 repeats the comparison. A resume of an
   existing Created market uses the market's own values and never looks at Config.
3. `disputeWindow` in the config file (`config/devnet.json`, seconds as a decimal string like the other values)
   is the window the owner last approved. A new creation refuses (exit 2) when `Config.dispute_window` differs from
   it, unless `--dispute-window-ok <seconds>` is given with exactly the on-chain value. On devnet a missing key
   refuses too and prints the command that records the current value: `scripts/devnet-set-dispute-window.sh
   --seconds <current>` (idempotent; it sends the same value and writes the key). On localnet a missing key means
   no check.

(Done 2026-12-03: devnet now uses 2 h, `disputeWindow` 7200.) To record the window as it was (12 h) before the first change: `scripts/devnet-set-dispute-window.sh --seconds
43200`, or add `"disputeWindow": "43200"` to `config/devnet.json` by hand. The tool writes the key with sorted
keys, 2-space indent and a trailing newline, like `cfg_set` in `scripts/devnet/lib.sh`.

### 18.8d `set-dispute-bond` (devnet, 2026-12-07)

`scripts/devnet-set-dispute-bond.sh --amount N` → `oracle/src/admin/set-dispute-bond.ts`. Changes
`Config.dispute_bond` with the program instruction `set_dispute_bond(amount)` (built by hand: 8-byte discriminator
‖ u64 LE; accounts `[admin (signer, read-only), config (writable)]`). `amount` is in USDC base units (6 decimals;
powUSD on devnet), so 50 powUSD is `50000000`. Only markets created after the change copy the new bond; existing
markets keep theirs. The tool is built like `set-dispute-window` (§18.8c) and shares its lock with `create-market`.

```
scripts/devnet-set-dispute-bond.sh --amount 50000000 --dry-run   # nothing sent, no key opened, no lock
scripts/devnet-set-dispute-bond.sh --amount 50000000             # type yes at the prompt
```

Flags: `--amount <1..2^64-1>` (required), `--admin-key` (the wrapper defaults it to the admin wallet), `--cu-price`,
`--dry-run`; `--yes` is refused on devnet. The screen shows the current and new bond in base units and powUSD. After
the send, `Config.dispute_bond` must read the new value (else exit 1) and the `DisputeBondSet` event is printed.
The record is `admin-records/<cluster>/dispute-bond/<signature>.json` (`kind: "pow.set-dispute-bond/1"`, with
`old_amount` and `new_amount`). Unlike the window, the config file has no approved-bond field, so nothing is
written back to it.

### 18.10 Localnet settlement rehearsal (2026-12-01; the project lead's end-to-end check of hand settlement)

`scripts/localnet-rehearse-settle.sh` (refuses unless the RPC is a fresh local validator it started itself;
refuses `--yes`) runs `oracle/test/rehearsal/settle.test.ts` with the services harness (`startValidator` with
`--account` preloads, throwaway keys made in the test, a test powUSD mint, `init_config` with 3 throwaway oracle
keys, threshold 2, `dispute_window` 60 s). It drives the **real tools as subprocesses** (`create-market`,
`set-opening-price`, `settle-manual`, `admin-resolve`, `depth-anchors`) with a temp `config` pointing at the
local validator, temp admin records and temp `sources.yaml` copies; the keeper's finalize/void logic is run
through its real `decide()` path or the keeper process with a local config. Time is handled with preloaded
`Market` accounts (windows ending minutes from now or long past; a `Disputed` market 7 days old); no clock
manipulation and no change to the program.

| Part | Step | Must see |
|---|---|---|
| v2 | A1 `create-market` (dry run, then real) on a manual HN_SUM test source with a window ending in about 3 min (a preloaded twin is used if the window rule forbids it), seed 500 | `Trading`; record `seeded` |
| v2 | A2 two wallets buy YES and NO (real `buy` via the services client) | balances and pool move as expected |
| v2 | A3 after window end: `settle-manual` with two throwaway oracle keys and saved evidence (NO case) | `Proposed`; record `landed` |
| v2 | A4 no dispute: after 60 s the keeper finalizes | `Finalized NO` |
| v2 | A5 redeem: NO holder gets 1.000000 powUSD per share, YES holder 0 (exact base units) | balances exact |
| v2 | A6 second market: settle YES, a third wallet disputes with the bond, `admin-resolve --outcome no` | `Finalized NO`; bond per program rules; ruling record |
| v2 | A7 VOID: preloaded market whose window ended 73 h ago; the keeper voids it; redeem pays 0.5 per YES and per NO share | exact 500000 base units per share |
| v2 | A8 stale dispute: preloaded `Disputed` market 7 days + 1 s old; `void_stale_dispute` (SPEC v0.13) | proposal stands; bond to treasury |
| v2 | A9 leak scan of logs and temp files: no report bytes, signatures or secret keys | clean |
| v4 | B1–B5 the same for a DEPTH_GAIN test source: `depth-anchors` on saved SNOTEL-style files, `settle-manual --anchor`, POWOBS/3 hash on chain, redeem | as A |

The wrapper prints a plain PASS/FAIL table, one row per step, and exits 0 only on PASS.

As built (2026-12-01, PASS 14/14 in about 5 min):
- `create-market` refuses a window that has already started, so the markets that must end within minutes are
  **preloaded twins** whose `rules_hash` is `rulesHash(buildRulesText(rulesInputFor(...)))`; A1 checks that the
  tool-made market's hash equals the same builder's output, and B1 is a dry run printing rules v4.
- The preloaded twins count as open markets, so every create in the run passes `--owner-exception "rehearsal: …"`.
- Run order A7, A8, A1, A2, B1, B2, A3, B3, B4, A6, A4, A5, B5, A9 (A6 needs the window ended: the program refuses
  NO before window end); rows print in table order.
- Without a terminal the tools run with `--yes` (localnet only); the wrapper itself refuses `--yes`, any argument
  and any RPC environment variable. Tools run from `src/*.ts` (no build); temp sources copies with the lock
  recomputed; the real `sources.yaml` is untouched. Dev knob `REHEARSE_LEAD_S` (default 170 s), never set by the
  wrapper.

### 18.9 Out of scope (manual mode)

Fetching or screenshotting sources,
hosting evidence publicly, minting powUSD, several operators, and running signer services next to manual
settlement. (v0.10: the last item is replaced by §19.8 if the project lead approves D41.)

## 19. Milestone S design: automatic settlement (v0.10 rev. 1, approved 2026-12-01)

> Rev. 1 (2026-12-01, security audit): backup-deadline race fixed (§19.1b, O35); hand keys retired at a clean
> cutover (§19.4, D40, D41); key holder per signer with no network (§19.1a, O36, D45); sign record protected
> against restores (high-water mark, gap rule, O30).

> Scope: the three signer processes, their local socket, the keeper as the only submitter, the installer plan
> and the localnet rehearsal. **No program change.** Builds on §4 (settle, pins), §6, §7, §8, §14 and
> services.md §1–§2. Where §19 differs from §6.2, §6.3, §6.5, §7, §14.1 or §14.3, §19 wins (each such change
> is named below). Everything here runs only on devnet or localnet (O15). Forecasts, PowScout, the scout and
> any LLM output have no path into a signer (O12): a signer's inputs are sources.yaml, its own archive, and
> chain reads, nothing else.

### 19.1 Signer process (`oracle/src/signer/`)

**Units (v0.10 rev. 1).** Each signer `i ∈ {a, b, c}` (index `a=0, b=1, c=2` = `config.oracleSigners[i]`) is
**two** processes:
- the **checker** `pow-oracle-signer@i.service` (+ its keeper-facing socket unit): fetches, archives, pins,
  observes, reads the chain, runs every chain-dependent `sign` check, answers the keeper. It holds **no key**.
- the **key holder** `pow-oracle-key@i.service` (+ `pow-oracle-key@i.socket`, §19.1a): holds the one oracle
  key, the sign-once record and the high-water mark; **no network at all**; imports only `node:*`. The checker
  reaches it over a local socket that only checker `i` can open.
So a bad npm dependency in the (network-facing) checker cannot copy a key off the host; at worst, while it
runs, it can ask its own key holder for signatures that the key holder's own checks still limit (§19.1a, O36).
This is D45; if the project lead declines it, `keyd` is folded back into the checker as a module with the same
checks, and O36 is dropped.

**Modules** (new; names fixed for the test-engineer):

| File | Owns |
|---|---|
| `signer/main.ts` | start order (below); exit 0/1/2 as services.md §1 |
| `signer/settings.ts` | env parsing and refusals (§14.2 plus the rows below) |
| `signer/keyd-client.ts` | the checker's client for the key-holder socket (§19.1a); verifies every returned signature against `config.oracleSigners[i]` before use |
| `signer/sign.ts` | the chain-dependent §19.1 "sign" checks (steps 1–11), then the key-holder call |
| `keyd/main.ts`, `keyd/key.ts`, `keyd/report.ts`, `keyd/lock.ts`, `keyd/series.ts` | the key holder (§19.1a). Import only `node:*` modules and each other (static test). `keyd/report.ts` is the one allowed second reader of the §5.1 layout: it holds the tag literal, and a golden test checks it against `services/common/src/report.ts` (exception to the §1 "no duplicated report code" grep, for `oracle/src/keyd/` only) |
| `signer/chain.ts` | read-only chain reads (Clock, Config, Market, market scan) with the clock checks of §19.1c |
| `signer/service.ts` | the loop: schedule → fetch → pins → settle; market scan; watcher; prune; health file |
| `signer/ipc.ts` | the socket server (§19.2); uses `services/common/src/ipc-envelope.ts` |
| `signer/watcher.ts`, `signer/evidence.ts` | §8 watcher and evidence bundles |
| `services/common/src/ipc-envelope.ts` | the one implementation of the §19.2 envelope (encode, MAC, verify), imported by signer and keeper |
| `services/common/src/report.ts` | the moved report codec with `parseReport` (§1); the keeper path re-exports it |

**Start order** (any failure → one `signer_refused` log line with the reason, exit 2, nothing listened on):
1. `assertTlsEnv(process.env)` (`oracle/src/fetch.ts`), before any other code reads the environment or opens a
   connection (also covers the RPC connection).
2. **Env key scan:** refuse (`env_key`) if any environment value is a JSON array of 64 integers, or 64–88
   base58 characters, or 128 hex characters (the key itself must never be in the env; only a path is).
3. Env (`signer/settings.ts`) → config → cluster guard (`assertAllowedCluster`; devnet or localnet only).
4. `sources.yaml` + lock (every §3.9 refusal applies).
5. IPC token (below); the checker loads **no** key file (`ORACLE_SIGNER_KEYPAIR` set → refusal `key`).
6. IDL → program executable.
7. State: open `archive` (`openArchive`), pins (`openPinStore`), `prune.sqlite` under `ORACLE_STATE_DIR`.
7a. Key holder: connect to `ORACLE_KEYD_SOCKET`, `hello` (§19.1a); its public key must equal
   `config.oracleSigners[index]` and differ from every other role key (§6.1); else refusal `key`. A key holder
   that refuses to start (state check, §19.1a) leaves the checker running but unable to sign (it answers
   `observe`; `sign` → `refused`/`keyd`), alert `keyd_down:<i>:<UTC date>`.
8. Fetcher: `createFetcher({ fetch: createPinnedFetch(systemLookup), lookup: systemLookup, robots:
   memoryRobotsCache(), now: Date.now })`. Production passes no `createPinnedFetch` test knobs (`ca`, `port`,
   `isAllowed`). `ORACLE_FETCH_FIXTURES=<dir>` (a local file map) is accepted **only when the cluster is
   `localnet`**; on devnet it is refused (exit 2), like the keeper's `fixture` source (S6).
9. Listen: under systemd `ORACLE_LISTEN=systemd`, which needs `LISTEN_PID == process.pid` and `LISTEN_FDS == 1`
   and uses fd 3. Otherwise `ORACLE_LISTEN=<absolute path>` (localnet and tests only, refused on devnet).
10. Start the loop.

**Key: which, and how** (all in the key holder, §19.1a): exactly one key, from systemd `LoadCredential=
oracle-signer-%i-key` (credstore), never `Environment=`, `EnvironmentFile=` or `SetCredential=`; never logged,
never in an error, a state file or a socket message. The checker unit names no key credential.
- The IPC token (checker): `ORACLE_IPC_TOKEN` = `$CREDENTIALS_DIRECTORY/oracle-ipc-token-<i>` (services.md §1.2
  file rules), content exactly 64 lowercase hex plus an optional final LF; decoded to 32 bytes and used only as
  the HMAC key (§19.2).

**Checker state.** The checker's state (archive, pins, prune) can be wiped or restored without danger to the
sign-once rule, which lives entirely in the key holder (§19.1a). A wiped checker re-pins from fresh
snapshots; for markets already running it simply may not reach the others' values.

**The loop** (`service.ts`; single-threaded; one tick every 15 s wall time; rounds in host lanes, below):
1. **Schedule.** For every `auto` source with status `recording` or `enabled` (manual sources are skipped, O23):
   `nextSlot(src, ctx, lastSlotMs)` with `ctx` = learned window (from `learnUpdateWindow`), this signer's view of
   the markets on the source (`final` from the last scan), `first_fetch_ms`, and `hasDay` from the pin store. A
   slot whose time has come is run once; a slot missed by more than 15 min (process down) is recorded with
   `archive.markGap(..., "process_down")` and not run late.
   **Host lanes (2026-12-06).** The sources are split into lanes by host: sources that share any
   `allowed_hosts` entry are one lane. Inside a lane the sources run one after another in id order, as before
   (a shared bc-asws round, `tryAttempt` order). Lanes run at the same time and apart from the tick, one pass per
   lane at a time; a lane still running from an earlier tick is skipped, and the slot rule above handles what
   became late. So a host that hangs delays only the sources on that host: other hosts' rounds, the market scan,
   the dispute watch and the clock refresh never wait for a round. Host names are compared normalised (case,
   trailing dot). No host is shared by two lanes, so per-host pacing and the robots cache are never used by two
   lanes for one host. A source's first round (and an nwac or tawes catch-up round) sets its `lastSlot` only when
   the round is over, so a scan during the round sees the primary as not closed (pending), never as a missing day.
   Inside one lane a host that hangs makes the later sources on that same host late; a slot that becomes more
   than 15 min late is recorded as a `process_down` gap (only for that host's sources), and the next tick runs what is
   due. Other hosts, the market scan and the dispute watch are not affected. There is no host breaker: every source
   sends its own requests, and a timeout is an ordinary failed round (`fetch_failed` gap, the usual failure
   counters). Shutdown (`stop()`) starts no new source round or slot (a round already running finishes), then waits
   for the tick in flight and the running lanes (at most 15 s) before the archive closes; if the cap wins,
   `shutdown_lanes_abandoned` lists the source ids still running, or `shutdown_tick_abandoned` is logged when no lane
   is running and the tick held the shutdown.
2. **Fetch.** `parser.requests(src, from, to)` → `fetcher.get` per request (robots, allowed hosts, UA, caps, DNS
   pinning: §3.5) → each body `archive.putBody` then `archive.recordFetch({ source_id, response, slot_ms,
   clock_ok })` (archive before parse, O11). `clock_ok` is the §19.1 clock check, read before the first request
   and again just before the rows are written (both must be good).
3. **Pins.** `parser.parse` → `archive.setParse` → `pinStore.ingest(src, archive, fetchId, { clockOk, learned })`.
   Its alerts (`source_revision`, `stale_value`) and the fetch alerts (`source_down`, `parser_drift`,
   `robots_disallow`, `archive_gap`) go to the signer's own outbox.
4. **Settle** (market scan, every `ORACLE_MARKET_SCAN_S`, default 600 s; also once right after start). Chain
   reads: Clock, Config, all `Market` accounts. For every market whose `source_id` is an `auto` source: rules
   check (§4.6) → `MarketSpec` (primary, backup if the v3 text matched) → `observe(spec, pinStore, chainNowMs)`
   from `oracle/src/settle.ts`, where `chainNowMs` is the **chain** time (§19.1c). An observation is
   stored with `pinStore.putSeries({ raw_data_hash, market, series_text, fetch_ids })` (`POWOBS/1` for v2 rules,
   `POWOBS/2` for v3), so every hash a signer can sign maps to stored text and fetch ids (O11). The observation
   is cached in memory for `observe` requests together with the chain time it used.
5. **Watcher** (§8): on every scan, and every 10 min while any market is `Proposed`.
6. **Prune** (daily 03:00 UTC, §3.5): `runPrune({ archive, stateDir, signerIndex, sourceIds, now: Date.now,
   scanMarkets, readClock, readStatus, pinMarkets, quotaBytes })` with `pinMarkets = () =>` the union of
   `pinStore.seriesMarkets()` (every signable observation is stored as a series row before any sign request)
   and every directory name under `<state>/evidence/`. `pins.sqlite`, the key holder's state and evidence text
   files are never pruned. After a run whose `aborted` is
   `null`, the evidence **bodies** of market M (`<state>/evidence/<M>/bodies/`) are deleted when
   `finalSeenAt(stateDir, M) + 30 d ≤` a fresh chain Clock read, matching D23; the text files stay.
7. **Health file** `<state>/health.json` after every scan (atomic write, mode 0600): `index`, `pubkey`,
   `build` (release id), `sources_ok`, `sources_failing`, `last_scan_chain_s`, `clock_skew_s`, `markets`:
   per auto market `{market_id, status, observation: {outcome, value_mm, observed_until, raw_data_hash} | null,
   reason}`. No signature, token, key, RPC URL or path. Used by the installer's `status` and `verify` (§19.5).

**Per-signer evidence directories.** `<state>/evidence/<market address>/` inside the signer's own
`StateDirectory` (`/var/lib/pow-oracle-signer-<i>`, mode 0700, owned by its `DynamicUser`), written on
`Disputed` as §8 describes, plus `sign-log.csv` (every row of the checker's `sign_log` table in `pins.sqlite`
for that market: nonce, `report_sha256`, outcome, value, hash, key-holder answer, time; never the signature
bytes). No signer reads another signer's
directory; the operator collects the three bundles with `sudo` (§8).

**What it signs: domain separation.** The ed25519 key signs **only** a 175-byte SPEC §5.1 report:
- bytes 0–15 are exactly ASCII `POW_MARKETS_RPT1`, bytes 16–47 equal `config.programId`, and `parseReport`
  accepts it (outcome 0 or 1; never 2);
- after every checker check below has passed **and** the key holder's own checks (§19.1a) have passed. Inside
  the key holder, `keyd/key.ts` signs only a value built by `keyd/lock.ts` after its checks (static test: only
  `lock.ts` imports `key.ts`).
It never signs a transaction, a message for the keeper's or anyone's convenience ("prove you are alive"), an
IPC response, a health file, or any byte string of another length or tag. The IPC envelope uses a different
key (the token) and different domain strings (§19.2), so no IPC message can ever be a valid report and no
report can ever be a valid IPC MAC.

**`sign` checks** (replace §6.3; in this order; the first failure refuses with that check's name; steps 1–11
in the checker, 12–13 in the key holder, which repeats the checks it can make without the network):
1. Envelope valid (§19.2: size, JSON, version, `signer` letter, freshness, unseen id, MAC).
2. Rate limits (§19.2).
3. `report` is 350 lowercase hex → 175 bytes; `parseReport`; `program_id == config.programId` (`report`).
4. Fresh chain reads at `confirmed`: Clock, Config, the Market at the report's `market`; chain-time guard and
   wall/chain skew (§19.1c) (`chain`, `rpc_stale`, `clock_skew`).
5. `market` = PDA `["market", market_id LE]`; `market_id`, `source_id`, `rules_hash` equal the Market's;
   status `Trading` (`market`, `not_trading`).
6. `source_id` names an `enabled` `auto` source; the §4.6 rules check passes (`unknown_source`,
   `rules_mismatch`).
7. chain `now < window_end + NO_DATA_TIMEOUT` (`too_late`).
8. `observed_until ≤ now`; `last_report_nonce < nonce ≤ now + 60`; `nonce ≥ now − 3600` (`nonce`).
9. Own key in `Config.oracle_signers[0..oracle_signer_count]` (`not_configured`).
10. (v3 markets) No day the observation counts or skips is still waiting on the primary (§19.1b
    `primary_closed`); a backup value is used only when it is allowed (`observation`).
11. Own observation, recomputed now with chain time (not the cache), non-null and equal to the report's
    `outcome`, `value_mm`, `observed_until`, `raw_data_hash` (`observation`). The checker sends the key holder
    the report, the observation's `series_text`, the market's `window_start`, and its current chain time.
12. Key holder (§19.1a): report format and program id; `sha256(series_text) == raw_data_hash` and the
    series' days sum to `value_mm`; skew; fresh-state and high-water checks; **sign-once lock**; **day-values
    lock** (`report`, `series`, `clock_skew`, `fresh_state`, `outcome_lock`, `day_changed`, `market_rate`).
13. Key holder signs and returns the signature; the checker verifies it against `config.oracleSigners[i]` and
    the exact report bytes, logs a `sign_log` row (no signature bytes) and replies to the keeper.

**No signature bytes are stored** anywhere (ed25519 is deterministic; a signature can be recomputed from the
report if ever needed). This replaces "stored only in `signatures`" of §6.2.

### 19.1a Key holder (`pow-oracle-key@i`, `oracle/src/keyd/`; D45)

**Unit.** `DynamicUser=yes`, the keeper's hardening block plus `PrivateNetwork=yes`, `IPAddressDeny=any`,
`RestrictAddressFamilies=AF_UNIX`, `MemoryMax=128M`, `TasksMax=16`; `LoadCredential=oracle-signer-%i-key`;
`StateDirectory=pow-oracle-key-%i pow-oracle-key-%i-hwm` (two directories, 0700). Socket
`pow-oracle-key@.socket`: `ListenStream=/run/pow-oracle-key-%i/key.sock`, `SocketGroup=pow-oracle-key-%i`,
`SocketMode=0660`; `tmpfiles.d`: `d /run/pow-oracle-key-%i 0750 root pow-oracle-key-%i -` per instance;
`sysusers.d`: groups `pow-oracle-key-a|b|c`. Only checker `i` has `SupplementaryGroups=pow-oracle-key-<i>`;
the keeper is in none of them. No env value but `KEYD_INDEX`, `KEYD_PUBKEY_HEX`, `KEYD_PROGRAM_ID_HEX`,
`KEYD_CLUSTER` (written by the installer from the config; hex, so the key holder needs no base58 code).

**Start.** Env key scan (as §19.1 step 2) → load the key with its own `node:fs` loader that applies the
services.md §1.2 credentials-dir, single-fd, owner and mode rules (the path must be
`$CREDENTIALS_DIRECTORY/oracle-signer-<i>-key`; the file is a JSON array of 64 integers); public key must equal
`KEYD_PUBKEY_HEX`, else exit 2; seed → non-exportable `KeyObject`, buffers zeroed → **state checks** (below)
→ listen (fd 3). Log `key_loaded` with the index and public key only.

**Protocol** (one JSON line ≤ 8 KiB each way, one request per connection, 5 s): `hello` → `{pubkey_hex,
state:"ok"|"refused", reason}`; `sign` `{report_hex, series_text, window_start_s, chain_s}` →
`{signature_hex}` or `{refused:"<check>"}`. Nothing else (`unknown_op`). The kernel group check is the gate
(only checker `i` can connect). Rates: 20 `sign`/min, and one per market per 60 s (`market_rate`).

**`sign` checks in the key holder** (one at a time, under a mutex; any failure refuses and touches no key):
1. `report_hex` is 350 lowercase hex; tag `POW_MARKETS_RPT1`; bytes 16–47 = `KEYD_PROGRAM_ID_HEX`; outcome
   0 or 1 (`report`).
2. `series_text` ≤ 4 KiB, parses as `POWOBS/1` or `/2` (strict, the §4.3 grammar), its `rules_hash=` and
   `source_id=` equal the report's, `sha256(series_text)` equals the report's `raw_data_hash`, and the day
   values sum to `value_mm` (`series`).
3. `|wall − chain_s| ≤ 300 s` and `chain_s ≥ hwm_chain_s − 120` (`clock_skew`).
4. Fresh state: `window_start_s ≥ sign_epoch_s` (`fresh_state`; below).
5. In one `BEGIN IMMEDIATE` transaction of `sign.sqlite` (WAL, `synchronous = FULL`, 0600):
   - `sign_lock(market PK, outcome, first_report_sha256, first_at_ms)`: a row with another outcome → refuse
     `outcome_lock`, alert `sign_conflict:<i>:<market>` (logged by the checker from the reply);
   - `used_days(market, day, mm, source_id, PRIMARY KEY(market, day))`: every day line of the series that
     already has a row must have the same `mm` and `source_id`, else refuse `day_changed` (O35); new days are
     inserted;
   - `signatures(seq INTEGER PRIMARY KEY AUTOINCREMENT, market, nonce, report_sha256, outcome, value_mm,
     observed_until, raw_data_hash, at_ms)`: a row for this market within 60 s → `market_rate`; else insert;
   - `COMMIT`.
6. Write the **high-water mark** (below), fsync file and directory.
7. Only now: sign, verify the own signature, reply.
A crash between 5 and 7 loses nothing: the keeper asks again in a later cycle.

The lock binds the **outcome** (YES or NO), not the numbers (D43); together with `used_days` (O35) a signer
may later sign YES with an **earlier cut-off** (a prefix of the same day values) or another nonce, never NO
after YES, YES after NO, or any day with another value or source. Lock, `used_days` and `signatures` rows are
never deleted.

**State and high-water mark (snapshot and restore safety).**
- `sign.sqlite` lives in `/var/lib/pow-oracle-key-<i>/`; `hwm.json` = `{seq, last_alive_s, sign_epoch_s,
  pubkey_hex, program_id_hex, cluster}` lives in the **second** directory `/var/lib/pow-oracle-key-<i>-hwm/`,
  rewritten atomically after every signature (step 6) and every 60 s (`last_alive_s` = wall time).
- `meta(state_created_at_s, sign_epoch_s, pubkey_hex, program_id_hex, cluster)` in `sign.sqlite`.
- **At start**, refuse (`state`, exit 2) when: `sign.sqlite` or `hwm.json` exists without the other; their
  key, program or cluster differ from the env; or `hwm.seq` > the highest `signatures.seq` (the database is
  older than the mark: a restored or partly lost `sign.sqlite`).
- **Gap rule** (covers a restore of both directories, e.g. a whole-disk or VM snapshot): if
  `wall now − hwm.last_alive_s > 900 s` at start, the key holder starts a **new sign epoch**: `sign_epoch_s`
  is set at the first `sign` request to `max(wall, chain_s)` of that request, after the step-3 skew check
  passes, and stored in `meta` and `hwm.json`. Markets whose window began before it are never signed (O30).
  A normal restart or install (< 15 min) keeps the epoch.
- **Fresh state** (both absent): same as the gap rule; `state_created_at_s = sign_epoch_s = max(wall,
  chain_s)` of the first request, only after the skew check passes. Never plain wall time.
- **Residual, stated plainly:** a whole-machine snapshot taken less than 15 min before the last signature and
  restored within 15 min could still lose that signature's lock. Operational rule: `sign.sqlite` and the
  `-hwm` directory are **never restored from a backup or snapshot** and are excluded from server backups; after
  any restore of the server, run `devnet-oracle-system.sh reset-keyd` (§19.5), which moves both aside so the
  key holders start fresh (they then sit out running markets, which is always safe).

### 19.1b Backup deadline and the confirmation delay (fixes §4.7/§4.8)

**The problem.** A resort-page value pins only after a confirming snapshot ≥ 10 min later, but the pin took the
**earlier** snapshot's slot (§4.8). A primary value first seen just before the backup deadline (`lock + 12 h`)
became a pin only after the deadline; in that gap §4.7 already used the backup, two honest signers could sign
a backup-based YES, and then an "on-time" primary pin appeared with another value. A page can do this on
purpose.

**Chosen fix: date the primary by its confirmation, and wait for the primary's last pre-deadline slot to be
processed.**
- A pin keeps its `slot_ms` (first sighting, used for "first value counts" and evidence) and gains
  `confirmed_slot_ms`: the scheduled slot of the snapshot that made it a pin (the confirming snapshot for
  resort pages; the same snapshot for series feeds, which pin on first sight). §4.7 and `settle.ts`
  `dayValue` use `confirmed_slot_ms ≤ deadline` (replaces `slot_ms` in §4.8 "Agreement-critical timing").
- The backup may be used for day `d` only when chain now > deadline **and** every primary slot scheduled at
  or before the deadline has been processed (fetched and ingested, or failed, or marked as a gap): the
  scheduler keeps `primary_closed(source, day)`. Until then `dayValue` returns "not yet" (no value), so
  `observe` stays `incomplete` rather than using the backup.
- Why this and not "backup only after deadline + confirmation span": the span depends on slot spacing
  (15 min or 1 h), failed slots and fetch time, so any fixed margin is either too short or needlessly long.
  Dating by the confirming slot makes "on time" one stored number that all signers compute from the same
  scheduled slots, and `primary_closed` removes the ingest race. A value confirmed after the deadline is late
  by definition, so it can never displace a backup value already used.
- **O35** (§19.4) backs this up at signing time: the key holder refuses any report whose day values differ
  from days it already signed for that market (`day_changed`).


### 19.1c Clock checks (checker, `signer/chain.ts`; the key holder repeats the skew check, §19.1a)

- **Chain time is the time for every chain decision**: `observe`'s `nowMs`, `too_late`, the nonce bounds,
  "day has ended", and the §4.7 backup deadline (this makes §4.7's "wall clock" precise: chain time, with the
  skew check passing). Wall time is used only for fetch slots, `fetched_at`, page-stamp checks and alert dates.
- **Chain reference:** the last successful Clock read `(chain_s, mono_ms)`; between reads, chain time is
  estimated as `chain_s + (monotonic now − mono_ms)/1000`. The reference is valid for 15 min; older → the clock
  is "unknown".
- **Skew:** `|wall − chain estimate| ≤ 300 s` is required for a pin (`clock_ok` on the fetch row; a fetch whose
  check failed or was unknown never pins, §4.8) and for every `sign` (`clock_skew`). Over 300 s → alert
  `clock_skew:<i>:<UTC date>`, and `observe` answers `null` with reason `clock_skew`.
- **Chain-time guard:** a fresh Clock read more than 120 s **earlier** than the highest chain time this process
  has seen (a lagging or lying RPC node) refuses that `sign` (`rpc_stale`); the reference is not moved back.
- The unit has `ProtectClock=yes`; the installer checks that the host clock is NTP-synchronised (§19.5).

### 19.2 IPC socket (signer ↔ keeper)

Replaces §6.2 (protocol v1, token sent in each request) with **protocol v2** (token never crosses the socket).

**Path and permissions.**
- `/run/pow-oracle/signer-<i>.sock`, `<i>` ∈ `a|b|c`, one per signer, created by systemd
  (`pow-oracle-signer@.socket`: `ListenStream=`, `SocketUser=root`, `SocketGroup=pow-oracle-ipc`,
  `SocketMode=0660`, `Accept=no`). The directory comes from `tmpfiles.d/pow-oracle.conf`:
  `d /run/pow-oracle 0750 root pow-oracle-ipc -` (replaces `DirectoryMode=0755` of §14.3). Two kernel gates
  therefore stand before any byte reaches a signer: directory traverse and socket write both need the
  `pow-oracle-ipc` group.
- Only the keeper unit has `SupplementaryGroups=pow-oracle-ipc`. No `0666` fallback (replaces the §6.5
  fallback): if the install probe shows the group does not work for the keeper under `PrivateUsers=yes`, the
  install refuses.
- **Peer credentials (SO_PEERCRED).** Node 24 has no API to read `SO_PEERCRED`, and with `PrivateUsers=yes`
  the signer would see every other service's uid as `65534` anyway, and `DynamicUser` uids are not known in
  advance. So on devnet the caller check is the kernel's group check at `connect()` plus the per-signer HMAC
  key. An in-process uid check needs native code and static user ids: design decision **D42** (recommended: not
  on devnet). The code keeps one seam, `peerCheck(socket): "ok" | "refused"`, which returns `"ok"` in v1, so a
  later check can be added without touching the protocol.

**Connection rules.** At most 4 open connections; a fifth is closed at once (`busy` is not even written).
One request per connection: a single UTF-8 line ending in LF, at most **4096 bytes** including the LF, that
must arrive within 5 s of `accept` (else close). Bytes after the LF → `bad_request`. One response line (at most
4096 bytes), then the signer closes.

**Request (v2).** A JSON object with exactly these keys (any other, missing, duplicate or wrongly typed key →
`bad_request`):
`{"v":2,"op":"observe"|"sign"|"health","signer":"a"|"b"|"c","id":"<32 lowercase hex>","ts":<integer unix ms>,
"body":{…},"mac":"<64 lowercase hex>"}`
- `body`: `observe` `{"market":"<base58 market address>"}`; `sign` `{"report":"<350 lowercase hex>"}`;
  `health` `{}`.
- `mac = HMAC-SHA256(token, "POW_ORACLE_IPC_REQ/2" ‖ LF ‖ op ‖ LF ‖ signer ‖ LF ‖ id ‖ LF ‖ ts ‖ LF ‖ arg)`,
  where `arg` is the market address, the report hex, or empty for `health`; compared in constant time.
- Checks, in order, each before any DB or chain access: size → JSON → keys → `v` (`v ≠ 2` →
  `unsupported_version` with `"supported":[2]`) → `op` known (else `unknown_op`) → `signer` equals this
  signer's own letter (else `wrong_signer`) → `|ts − wall| ≤ 30 s` (else `stale`) → MAC (else `unauthorized`,
  answered after a fixed 1 s delay, no MAC on the reply) → `id` not seen in the last 120 s (else `replay`; the
  seen-ids set holds at most 10,000 entries, overflow → `busy`).

**Response (v2).** `{"v":2,"id":"<the request's id>","ok":true,"result":{…},"mac":"<64 hex>"}` or
`{"v":2,"id":…,"ok":false,"error":"<code>"[,"retry_after_s":n],"mac":…}`. `mac = HMAC-SHA256(token,
"POW_ORACLE_IPC_RESP/2" ‖ LF ‖ id ‖ LF ‖ <the JSON text of result or error, as sent>)`. The keeper verifies it
and drops a response with a wrong MAC or id (counted as `unreachable`). Error replies before the MAC check
(`bad_request`, `too_large`, `unsupported_version`, `unknown_op`, `wrong_signer`, `stale`, `unauthorized`)
carry `"mac":""`.
- `observe` → `{"observation":{"outcome":0|1,"value_mm":n,"observed_until":"<decimal>","raw_data_hash":"<64
  hex>"},"chain_s":"<decimal>"}` or `{"observation":null,"reason":"incomplete"|"unmappable"|"rules_mismatch"|
  "unknown_source"|"not_trading"|"too_late"|"clock_skew"|"manual"}`. Answered from the scan cache, recomputed
  from pins with the current chain-time estimate; it never fetches and never touches the key. (`days` of v1 is
  dropped: the keeper does not need it.)
- `sign` → `{"signature":"<128 hex>"}`, or `ok:false` with `error":"refused"` and `"check":"<name from
  §19.1>"`.
- `health` → `{"index":"a","pubkey":"…","build":"…","ok":true|false,"last_scan_chain_s":"…",
  "clock_skew_s":n}`.

**What the keeper may ask, and what the signer refuses.**
- Allowed: `observe` for a market address, `sign` for a 175-byte report, `health`. Nothing else.
- Always refused (`unknown_op`): any other op, including `pins`, `latest` (they belong to the separate
  read-only socket of §13.2/§13.3, built with the cross-check job, never on this socket), anything that would
  return or change the key, the token, config, sources, pins, archive bodies or evidence, trigger a fetch,
  reset state, skip a check, or sign anything but a report.
- `sign` refused per §19.1. There is no "force", "override" or debug op, and no environment switch that adds
  one.

**Rate limits** (per signer, in memory, sliding 60 s windows): `observe` 240/min; `sign` 20/min overall plus
the per-market 60 s rule (§19.1 step 12); `health` 12/min; over the limit → `rate_limited` with
`retry_after_s`. More than 20 `unauthorized`/`replay`/`wrong_signer` in one minute → alert
`ipc_unauthorized:<i>:<UTC date>` (once per day). With `signers` the keeper's `KEEPER_INTERVAL_S` must be ≥ 60
(env refusal), so one keeper never trips the per-market rule by itself.

**Versioning.** `v` is an integer. A signer accepts exactly the versions it lists in `supported`; the keeper
sends v2 only. Keeper and signers are released and installed together (§19.5); a mismatch shows as
`unsupported_version` and alert `signer_version:<i>:<UTC date>`. Any later change that alters the MAC input,
a field's meaning or the check order is a new version; adding an optional response field is not.

**No key material crosses the socket.** Requests carry a MAC, never the token. Responses carry public data, a
public key and, only in a successful `sign` reply, one report signature (which is exactly what the keeper is
allowed to receive, L-2). Never the private key, seed, token, file paths or the RPC URL.

### 19.3 Keeper submitter (`services/keeper`, amends §7)

**Sources and signers.** `KEEPER_OBSERVATION_SOURCE=signers` (devnet and localnet). With it
`KEEPER_ORACLE_KEYPAIRS` must be empty (`env` refusal): the keeper never loads an oracle key. `KEEPER_SIGNERS =
a=/run/pow-oracle/signer-a.sock,b=…,c=…` (index letter → socket; public key from `config.oracleSigners[i]`);
`KEEPER_SIGNER_TOKENS = a=%d/oracle-ipc-token-a,…` (credential files, loaded with the same owner/mode rules as
keys); `KEEPER_SIGNER_TIMEOUT_MS` default 10_000 (1_000–30_000). New modules `services/keeper/src/
remote-signer.ts` (`RemoteSigner implements ReportSigner`) and `quorum.ts`
(`SignerQuorumObservationSource implements ObservationSource`).

**One round per market per cycle** (only after `decide` returns `try_propose`):
1. `observe` on a, b, c in parallel (each with its own timeout). Every reply's MAC and `id` are checked.
2. Group the non-null observations by exact equality of `outcome`, `value_mm`, `observed_until`,
   `raw_data_hash` (§4.4, O19). A group with `≥ Config.threshold` members (in Config order) is the quorum; none
   → no proposal. With 3 signers and threshold 2 there is at most one such group.
3. `proposalFor(market, chainNow, obs)` must give the **same** outcome the group reported; otherwise no
   proposal and alert `observation_inconsistent:<market>` (a bug signal, never "fixed" by the keeper).
4. Re-read the Clock (existing D10 rule); `buildReport` with `nonce = reportNonce(signNow,
   last_report_nonce)`; the same 175 bytes go to every group member.
5. `sign` on the group members only, in Config order, until `threshold` valid signatures are collected. Each
   signature is verified locally (`node:crypto` ed25519, against the Config public key and these exact bytes);
   a bad one counts as a refusal. A non-member is never asked (it would refuse on step 11 anyway, and asking
   it would leak the report to a signer that disagrees).
6. Fewer than `threshold` → no transaction; signatures and report are dropped from memory. Else
   `[ComputeBudget?] [ed25519] [propose_resolution]` (existing `buildProposeIxs`), fee payer = proposer =
   keeper key; send once; confirm.

**Retries and idempotency.**
- The keeper keeps no signature or report across cycles, in memory or on disk; each round builds a fresh
  report with a fresh nonce. Nothing is logged about a report or its signatures before confirmation; after it,
  only the transaction signature (existing §6.4, services.md §2.5).
- Signer refusals (`refused`, `rate_limited`, `busy`, `unsupported_version`) and transport failures are **not
  chain errors**: no 10-cycle error skip, no propose back-off, no `keeper_error`, not counted in the transient
  streak (services.md S10 unchanged). Chain failures of the send itself keep services.md §2.6 unchanged.
- Two keepers at once, or a keeper restart in the middle of a round: the program accepts one proposal (the
  status leaves `Trading`); the other gets `InvalidState` (benign). The signers' sign-once lock and per-market
  60 s rule hold across both.
- `signer_unreachable:<index>:<UTC date>` after 5 consecutive cycles in which that signer's `observe` failed at
  the transport or MAC level.

**When the signers disagree.**
- Two agree, the third differs or is down: propose with the two (D26). The odd signer's watcher raises
  `proposal_mismatch` within the challenge window (§8; devnet 2 h, earlier markets 12 h); the project lead decides whether to dispute.
- No two agree: no proposal; alert `signer_disagreement:<market>:<sha256 of the sorted hashes>` (deduplicated
  per distinct set). The keeper keeps asking every cycle; the signers keep re-reading on schedule; nothing is
  averaged, and no signer copies another's pins (§4.5). If no two ever agree, the market resolves 50/50 at
  `window_end + 72 h` (`void_market`): each YES and NO share pays 50¢.
- `no_data_48h` and `no_data_70h` (§5) also fire while the market stays `Trading`.

**Challenge window, disputes, VOID** (decision table services.md §2.3 unchanged):
- `Proposed`: nothing to sign; `finalize` at `dispute_deadline` (devnet 2 h; markets created before the v0.12 upgrade on 2026-12-03 keep 12 h).
- `Disputed`: the keeper never disputes and never rules; it alerts `dispute_new` and `dispute_day5`; the signers
  write their evidence bundles (§8). After `disputed_at + 7 days` without a ruling, `void_stale_dispute`: since SPEC v0.13 the
  proposed result stands and the challenger's bond (50 powUSD on markets created after the bond change, 5 before)
  goes to the treasury.
- `Trading` at `window_end + 72 h` with no proposal: `void_market` (50/50, each share pays 50¢). The signers
  already refuse from that moment (`too_late`).
- Final hour before the 72 h limit: propose attempts are never backed off (existing E6); the signers' 60 s
  per-market rule is shorter than the keeper's ≥ 60 s cycle, so it never blocks the last attempts.

**Fee-payer key.** Unchanged: `keeper-key` from `/etc/credstore` (`LoadCredential`), equal to
`config.keeper`, different from every oracle key, the admin, the mint authority and the faucet wallet. It pays
for and signs the transaction only; it never signs a report. No signer unit names it; the keeper unit names no
`oracle-signer-*` credential (install check, §19.5). `low_sol` below 0.05 SOL, as today.

**docs/services.md amendments (copy in when D40 is approved):**
1. §1.2 Keeper bullet and start order: IPC tokens are credentials loaded like keys; `signers` source allowed
   on devnet; `KEEPER_ORACLE_KEYPAIRS` must be empty with it.
2. §2.1 Keys: "Oracle keys only through `ReportSigner`" becomes "never in `signers` mode; signatures only via
   `RemoteSigner`".
3. §2.2: `KEEPER_INTERVAL_S ≥ 60` when the source is `signers`.
4. §2.4: new alert kinds `signer_disagreement`, `sign_refused`, `signer_unreachable`, `signer_version`,
   `observation_inconsistent`, `no_data_48h`, `no_data_70h`, with the subjects above.
5. §2.5: `signers` source, the round of §19.3, `RemoteSigner`, `SignerQuorumObservationSource`.
6. §2.6: signer refusals and transport failures are not chain errors (no skip, no back-off, no streak).
7. §5 env table: `KEEPER_SIGNERS`, `KEEPER_SIGNER_TOKENS`, `KEEPER_SIGNER_TIMEOUT_MS`; unit additions
   `SupplementaryGroups=pow-oracle-ipc`, `LoadCredential=oracle-ipc-token-a|b|c`; credstore: the three token
   names, and the exception for `oracle-signer-a|b|c-key` (key-holder units only, §19.1a); F4 probe: the keeper
   sandbox can connect to each checker socket, cannot reach any key-holder socket, and a plain `DynamicUser`
   reaches neither.
8. §6: new S12 = O31 (§19.4).
9. §7 tests: the §19.4 keeper cases.

**Amendments to §18 (with D41, clean cutover):** hand settling ends before the keeper switches to `signers`
(§19.4 "The hand keys", §19.5 cutover). §18.5 step 8 also refuses an entry with `settlement: auto` (`refused:
automatic source (settled by the checkers)`) as a second guard (O33). After the cutover `settle-manual` has no
keys to run with; §18 stays in the document for the record and for localnet tests only.

**Test seams (localnet only, each refused with exit 2 on devnet):** `ORACLE_FETCH_FIXTURES`,
`ORACLE_LISTEN=<path>`, `ORACLE_TEST_NOW_OFFSET_MS` (shifts the signer's wall clock, for the skew rehearsal).

### 19.4 Failure modes, invariants and threat model

**Failure modes (what happens, and who hears about it).**

| Failure | Effect | Signal |
|---|---|---|
| One signer down or crashed | the other two settle | `signer_unreachable` |
| Two signers down | no proposal; 50/50 at +72 h if it lasts | `signer_unreachable` ×2, `no_data_48h/70h` |
| Checker state wiped | re-pins from fresh snapshots; may miss values for running markets | `archive_gap` |
| Key-holder state wiped, or the server restored from a snapshot (gap > 15 min) | new sign epoch: that signer sits out markets whose window began before it (D44) | `fresh_state` refusals |
| `sign.sqlite` older than `hwm.json`, or one of them missing | key holder refuses to start; the checker cannot sign | exit 2, `keyd_down` |
| Primary page value confirmed after the backup deadline | the day stays on the backup; the late primary pin is ignored | none (by design, §19.1b) |
| RPC down or lagging for a signer | no `sign`; pins stop after 15 min (clock unknown) | `clock_skew` / `rpc_stale` logs |
| Host clock off by > 300 s | no pins, no signatures | `clock_skew` |
| Source page hostile (huge, slow, redirect to a private address, bot page, weird HTML) | fetch refused or parse `ok:false`; no values | `source_down`, `parser_drift` |
| Signers disagree | no proposal | `signer_disagreement` |
| Keeper down | no proposals, no finalize, no voids until it is back (anyone can call those) | none from the keeper; signers keep archiving |
| Socket group not working | install refuses | installer `check` |
| Version mismatch keeper/signer | no proposals | `signer_version` |

**New invariants (tested; SPEC §8 unchanged):**
- **O25 (sign once)** For each market the key holder commits a `sign_lock` row (fsynced) and the high-water
  mark before releasing its first signature, and never releases a signature for a report whose outcome differs
  from that row. Lock rows are never deleted.
- **O26 (domain separation)** The oracle key signs only 175-byte reports that start with `POW_MARKETS_RPT1`,
  carry the configured program id, parse with outcome 0 or 1, and passed every checker check and every
  key-holder check (§19.1, §19.1a). Inside the key holder only `lock.ts` imports `key.ts`.
- **O27 (no key material on the socket)** No IPC message carries the private key, seed, IPC token, a file path
  or the RPC URL; the only signature ever sent is the one in a successful `sign` reply.
- **O28 (IPC gate)** A request that fails size, JSON, version, signer letter, freshness, MAC or replay checks has
  no effect: no DB write, no chain read, no key use. Only members of `pow-oracle-ipc` can reach a socket.
- **O29 (key handling)** Each key holder loads exactly one key, from the systemd credentials directory, after
  the env key scan; the checker loads none. After the cutover (D40) no copy of an oracle key exists outside
  `/etc/credstore` on the server (no `keys/oracle-*.json` in any user's home). No key bytes or token appear in
  any log line, error, state file, health file or evidence file.
- **O30 (fresh state and restore)** A key holder never signs for a market whose `window_start` is earlier than
  its sign epoch, which is `max(wall, chain)` taken only after the 300 s skew check, and which restarts after
  any gap over 15 min since `last_alive_s`. A key holder whose `sign.sqlite` is older than its high-water mark,
  or has only one of the two, does not start. `sign.sqlite` is never restored from a backup or snapshot.
- **O31 (submitter)** In `signers` mode the keeper loads no oracle key; it proposes only reports signed by at
  least `threshold` distinct Config signers that all reported the identical observation, with every signature
  verified locally; it asks only those signers to sign; it never stores or logs a report or a signature
  before confirmation; signer problems never trigger chain-error handling.
- **O32 (clock)** Every signer decision about the chain uses chain time; a pin or a signature happens only with
  a chain reference at most 15 min old, wall/chain skew at most 300 s, and no chain-time regression over 120 s.
- **O33 (manual and auto apart)** The keeper is switched to `signers` only after every hand-settled market has
  left `Trading` and the hand copies of the oracle keys are gone (D40, D41); `settle-manual` refuses every
  market whose source is `settlement: auto`; signers and keeper never propose a market whose source is
  `manual` (O23).
- **O34 (signers never transact)** No module under `oracle/src/signer/` or `oracle/src/keyd/` builds or sends a
  transaction, imports the keeper's tx builder, or loads a fee-payer key (static check, plus a runtime check
  that no signer process calls `sendRawTransaction`).
- **O35 (day values never change)** For one market, a day value (mm and source id) that a signer has used in a
  signed report never changes in a later report from that signer: the key holder refuses `day_changed`. A
  primary value counts before the backup deadline only if its **confirming** snapshot's slot is at or before
  the deadline, and the backup is used only once every primary slot up to the deadline has been processed
  (§19.1b).
- **O36 (key isolation, D45)** The key-holder process has no network (`PrivateNetwork=yes`, `AF_UNIX` only),
  imports only `node:*` and its own `oracle/src/keyd/` files, and is reachable only by its own checker; no
  other process on the host is given the key credential.

**Threat model (devnet, one host; stated plainly).**
- **Compromised keeper** (code or its user). It can withhold proposals, so markets resolve 50/50 at 72 h, and
  can trade on an early-YES signature before landing (L-2 residual, only during the window). It cannot get a
  signature for a value two signers did not compute themselves (§19.1 step 11), cannot get YES and NO from the
  same signer (O25), cannot read signer keys (other users, credstore), and cannot make a signer sign anything
  but a report (O26). Its fee-payer key can only pay fees.
- **Compromised signer, one of three.** One key is below the threshold: it alone cannot propose. It can refuse
  (the other two settle), lie in `observe` (the keeper then finds no quorum with it, or asks it to sign the
  majority report, which it may refuse), or sign a wrong report that no second signer will sign. Its own
  watcher and evidence become untrustworthy, but the other two signers' watchers and evidence remain.
- **Compromised host or root** (devnet reality, §6.5): all three keys and the keeper. Anything can be
  proposed. The defences are the challenge window (devnet 2 h), the third-party watcher alerts (unless also
  silenced), and the admin's ruling. Before mainnet, separate machines and operators (§6.6).
- **The hand keys (user `pow`).** While `keys/oracle-*.json` exist in `~/pow-markets/keys/` for
  `settle-manual`, anything that runs as user `pow` (a coding-agent process, an `npm` install script, a stolen ssh
  key) can sign **any outcome for any market** with two of those files and submit it directly. That bypasses
  the checkers entirely: the sign-once lock, the fresh-state rule, O33 and "2 of 3" protect nothing against
  it. The program has **one** global signer set: `Config.oracle_signers` (SPEC §5.1, §7.1) is written once by
  `init_config`, and no instruction changes it or names signers per market (checked in SPEC §7.1;
  `programs/` was not in this copy, so the operator should confirm it there). So separate key sets for
  hand and automatic markets (option a) need a program change or a fresh deployment with a new program id;
  both are out of scope. Encrypting the hand keys and unlocking them for each run (option c) only shortens
  the exposure: while unlocked, the same user can still use them, and it adds a passphrase step for the project lead
  on every settlement. **Chosen: (b) a clean cutover** (D40, D41): stop creating hand markets, settle (or let
  run out) the remaining ones, copy the three keys into the credstore, then **shred** `keys/oracle-*.json`
  (and any other copy) **before** the keeper switches to `signers`. After that only root and each key holder
  can use a key. Cost, stated plainly: no hand fallback; if two checkers fail for 72 h, that market resolves
  50/50 (each YES and NO share pays 50¢). The keys are not backed up; losing the server means a fresh devnet
  deployment.
- **Bad dependency in the checker** (one npm package, shared by all three checkers since they run one release
  with outbound HTTPS). With the key holder (D45) it cannot read or send out any key; while it runs it can ask
  each key holder to sign, which still yields at most one outcome per market and never a changed day value
  (O25, O35), so the damage is bounded to markets being proposed while it is active, and it ends when the
  release is replaced. Without D45, the same package could copy all three keys off the server.
- **Hostile source page.** Fetch limits (5 MiB, 30 s per request, 60 s per `get`, 3 redirects in
  `allowed_hosts`), DNS pinning to public addresses (no SSRF to loopback, private ranges or the sockets),
  strict pure parsers with work budgets (§3.5 R2b), fail-closed anchors, a 2 m/day bound, no JavaScript ever.
  A page can at worst give a wrong number that it really published (first value counts; disputes), or no
  number (`parser_drift`, possibly a 50/50 at 72 h). Page text never reaches the signing code except as a
  parsed integer.
- **Replayed message.** IPC: `ts` window plus a seen-ids set plus a per-signer MAC key; a replay after a restart
  within 30 s can only repeat an `observe` (harmless) or a `sign` that passes every check again and yields the
  same deterministic signature. On-chain: the report is bound to program, market, `market_id`, `rules_hash` and
  nonce; the status leaves `Trading` after one report.
- **Clock skew.** Host clock: the 300 s skew check stops pins and signatures. Chain clock or RPC lag: the
  chain-time guard and the nonce bounds; the program checks `observed_until ≤ now` itself.
- **Local stranger process** (another service on the host): no group, so no connect; no token, so no MAC; the
  credstore and other state directories are not visible inside its sandbox.

**Tests for the test-engineer (add to §16):** every start refusal (TLS env, env key scan with each of the three
key shapes, path outside the credentials dir, wrong index, `ORACLE_FETCH_FIXTURES` or a path listener on devnet,
state mismatch both ways, `meta` of another key); IPC (4096/4097 bytes, 5 s idle, second line, each envelope
error in order, MAC off by one bit, `ts` ±30 s/±31 s, replayed `id`, wrong signer letter, v1 request →
`unsupported_version`, fifth connection, every rate limit at n and n+1, responses never contain the token or
key: run a fuzzer and grep every reply); `sign` (each check at its boundary; YES then NO → `outcome_lock` and
one `sign_conflict`; YES then an earlier-cut YES allowed; kill the process between `COMMIT` and the reply →
the row exists, a later sign of the same outcome works; 60 s rule at 59/60 s; `fresh_state` at `window_start ×
1000 = state_created_at_ms − 1` and `= state_created_at_ms`); clock (skew 300/301 s; reference 15 min old;
regression 120/121 s); keeper (quorum cases of §16; `observation_inconsistent`; non-member never asked; bad
response MAC = unreachable; interval 59 with `signers` refused; no signature or report bytes in any log line,
DB or file of the keeper, checked by a scan of the test's whole temp dir); static checks of O26, O34.

**Revision 1 tests (audit fixes):**
- **Backup race (O35, §19.1b):** v3 market; primary resort page first seen at `deadline − 1 slot`, confirmed
  by the next slot after the deadline. Before that slot is processed `observe` is `null`/`incomplete` (never
  the backup value); after it, the day uses the backup and the late primary pin is ignored, on all three
  signers alike. Primary confirmed exactly at the deadline slot → primary. A pre-deadline slot still being
  fetched when chain time passes the deadline → `incomplete` until it is ingested. `confirmed_slot_ms` equals
  `slot_ms` for series feeds.
- **Day lock (O35):** key holder signs YES with days d1=120, d2=140; a later request with d1=130 →
  `day_changed`, no signature; YES with the prefix d1=120 only (earlier cut) → signed; a `series_text` whose
  hash differs from `raw_data_hash`, or whose days do not sum to `value_mm` → `series`.
- **Restore (O30):** sign YES for M; copy back an older `sign.sqlite` taken before that signature (keep
  `hwm.json`) → key holder refuses to start with `state`, so a NO for M is never signed. Restore both
  directories to their pre-YES copies and start 16 min after the copy's `last_alive_s` → new sign epoch; a NO
  for M (window began earlier) → `fresh_state`. Start 14 min after → same epoch (and the restored-copy residual
  is documented, not tested as safe). Only one of the two present → `state`. Fresh state with wall clock 301 s
  off chain → no epoch is set and `sign` → `clock_skew`; with 299 s → epoch = `max(wall, chain)`.
- **Key holder isolation (O36), static:** every import under `oracle/src/keyd/` is `node:*` or a relative path
  inside `keyd/`; the unit file has `PrivateNetwork=yes`, `IPAddressDeny=any`,
  `RestrictAddressFamilies=AF_UNIX` and the only `LoadCredential` is its key; the checker unit has no key
  `LoadCredential`; no other unit names `oracle-signer-*`. Runtime (installer `check`): inside the key-holder
  sandbox a connect to a public address fails and the checker of another index cannot open its socket.
- **Hand keys gone (O29, O33):** `switch-keeper --to signers` refuses while any `keys/oracle-*.json` exists or
  any market on a `manual` source is still `Trading`.

### 19.5 Installer plan: `scripts/devnet-oracle-system.sh` (design only; operator, after approval)

Same shape and safety habits as `scripts/devnet-inbox-system.sh` and `scripts/devnet-display-system.sh`: own
release `/opt/pow-oracle`, staging as the user, allowlist and key scan before any sudo, root-owned copy, probe
before `/etc` is touched, backup, swap, health, rollback, phase-aware trap, `POW_SYS_ROOT` test seam with
`POW_TEST_ALLOW_SYS_ROOT=1`, G7 (root never opens a path under `keys/`), no prompts. It replaces the
`scripts/devnet-oracle.sh` row of §14.1. It never touches `/opt/pow-markets`, `/opt/pow-web`, `/opt/pow-inbox`,
`/opt/pow-display` or their units, except the keeper switch below, which goes through
`scripts/devnet-services-system.sh`.

| Subcommand | Does |
|---|---|
| `check` | Sandbox probes, one per instance a, b, c, each with the signer unit's whole hardening block and `DynamicUser=yes`: it can read its own two probe credentials and `/opt/pow-oracle`; it cannot read the other instances' credentials, `keeper-key`, any other credstore name, `$HOME`, `/opt/pow-markets`, `/opt/pow-inbox`, `/opt/pow-display`; outbound HTTPS to a public host works (positive control outside first); loopback ports (2019, 8787–8790), `[::1]` and the private ranges are unreachable; only the resolver stub answers. Socket gate: a throwaway socket unit with the real `SocketGroup`/`SocketMode` and the tmpfiles directory; a probe with the keeper's hardening block plus `SupplementaryGroups=pow-oracle-ipc` connects; a plain `DynamicUser` probe gets "permission denied". Host: `timedatectl show -p NTPSynchronized --value` is `yes`. **Key-holder probes** (rev. 1), one per instance with the key unit's hardening block: a connect to a public address fails (no network at all); it can read only its own key credential; its socket directory admits a probe with `SupplementaryGroups=pow-oracle-key-<i>` and refuses one with another index's group, the keeper's group, or none. Any failure → exit 1, `/etc` untouched. |
| `creds` | Without flags: creates the three IPC tokens **once** (refuses if any token exists): `/etc/credstore/oracle-ipc-token-a|b|c`, 32 random bytes as 64 hex, root 0400, atomic; never printed, never logged. `creds --oracle-keys` (only after approval on D40; refuses if any `oracle-signer-*-key` exists) instead copies `keys/oracle-*.json` to `oracle-signer-a|b|c-key`, matched **by public key** to `config.oracleSigners[i]` (never by file name), with the F10/G7 user-fd copy (regular file, owned by the user, mode 600/400, ≤ 4096 bytes; root never opens the path). Refuses if two files map to one index, an index is missing, or a file's key is not in the config. Prints public keys only. |
| `retire-hand-keys --confirm` | (rev. 1, D40 cutover) Runs as the user, no sudo for the shred. Refuses unless: the three `oracle-signer-*-key` credentials exist and their public keys (derived by root, printed as public keys only) equal `config.oracleSigners[0..2]`; and no market on a `manual` source is `Trading` or `Created` (chain read). Then `shred -u` every `keys/oracle-*.json`, and lists any other file in the user's home that holds a 64-integer JSON array whose public key is an oracle signer (found by the same content scan as F2), refusing to finish until the operator removes them. Writes nothing else. |
| `reset-keyd --confirm` | (rev. 1) After any restore of the server from a backup or snapshot: stops the three key holders, moves `/var/lib/private/pow-oracle-key-<i>` and `…-hwm` aside to `…restored-<UTC time>` (never deletes), starts them fresh (new sign epoch, §19.1a). |
| `install` | Refuses unless the six credentials exist. Builds (`cd oracle && npm ci && npm run build`); stages the allowlist only (`node/`, the modules `signer/main.js` really imports plus their production dependencies, resolved like the display installer; `oracle/sources.yaml`, `sources.lock.json`, `config/devnet.json`, the IDL); never `src/admin`, inbox, display recorder, records, `keys/`, `.env`. Scans, copies root-owned to `/opt/pow-oracle.new`, probes, writes `/etc/pow-markets/oracle-signer-a|b|c.env` (`RPC_URL` from the guarded `.env`, `ORACLE_SIGNER_INDEX`, `LOG_LEVEL=info`; F8/F9 rules), `/etc/pow-markets/oracle-key-a|b|c.env` (`KEYD_*` hex values from the config), `sysusers.d/pow-oracle.conf` (also the three `pow-oracle-key-*` groups), `tmpfiles.d/pow-oracle.conf`, the four template units (checker and key holder, each with its socket); the key holder's release part is only `oracle/dist/oracle/src/keyd/**` and `node/` (no `node_modules`); `daemon-reload`; swap; `systemctl enable --now pow-oracle-key@{a,b,c}.socket pow-oracle-signer@{a,b,c}.socket`, then `restart` the six services; health (below); rollback on failure. Does **not** switch the keeper. |
| `switch-keeper --to signers|none` | Calls `scripts/devnet-services-system.sh install --observation signers` (resp. `none`), which writes the keeper's env and unit additions of §19.3 (no drop-ins, so the G4 check stays). `signers` refuses unless all three signers are healthy, `verify` passes, no `keys/oracle-*.json` exists, and no market on a `manual` source is `Trading` or `Created` (O33). `none` is the way back. |
| `status` | Unit and socket states, `NRestarts`, last log lines (redacted), and each `health.json` (age, sources ok/failing, clock skew). Display only. |
| `verify` | Read-only end-to-end proof, exit 0 only if all hold: each service active with a stable `MainPID`, mount namespace differs from PID 1, no drop-ins, `DynamicUser`/`PrivateUsers`/`ProtectClock` = yes; each socket exists, `root:pow-oracle-ipc 0660`, directory `0750`; `systemctl show -p LoadCredential`: each checker names only its own IPC token, each key holder only its own key, the keeper no `oracle-signer-*`; each key holder shows `PrivateNetwork=yes`; `/var/lib/private/pow-oracle-key-*` is excluded from the server's backup list; `health.json` < 15 min old with `pubkey == config.oracleSigners[i]` and `clock_skew_s ≤ 300`; from inside signer a (`nsenter`), signer b's credential path does not exist; a journal scan of the four units since install finds no 128-hex or 64-integer-array string and no token. `verify --market N` also prints each signer's cached observation for market N from `health.json` (display only). |
| `stop` | Switches the keeper to `none` first (so it does not alert `signer_unreachable`), then stops the three services and sockets. |

**Guardrails (binding):**
- The cutover steps are separate, explicit subcommands that each require `--confirm` and refuse without it:
  `creds --oracle-keys --confirm` (the only subcommand that ever reads `keys/oracle-*.json`, by the user-fd copy),
  `switch-keeper --to signers --confirm` (and `--to none --confirm`), `retire-hand-keys --confirm`. Each also
  refuses while any market on a `manual` source is `Created`, `Trading`, `Proposed` or `Disputed` (chain read),
  and prints that it needs the owner's go.
- **`--keep-hand-keys` (devnet/localnet only):** `creds --oracle-keys --keep-hand-keys
  --confirm` and `switch-keeper --to signers --keep-hand-keys --confirm` do not refuse on open `manual`-source
  markets; they print them as a note (they stay on hand settlement, the checkers ignore manual sources); a market on a source missing from `sources.yaml` still refuses and record the
  market ids in `/etc/pow-markets/keep-hand-keys.log` (never key material). A chain-read failure and a
  mainnet-beta config still refuse. `install` has no such guard; `retire-hand-keys --confirm` keeps the full guard.
- `check`, `creds` (tokens only), `install`, `status`, `verify`, `reset-keyd` and `stop` never open, read, move or
  list `keys/oracle-*` and never change the keeper's unit, env or observation mode (`stop` switches the keeper to
  `none` only if it is currently `signers`, and says so).
- The localnet rehearsal (§19.6) uses throwaway keys made in temp directories only; it refuses any RPC that is
  not the validator it started.

**Build rulings (2026-12-02):**
- Release deps: the checker needs `@solana/web3.js` and `@anchor-lang/core` through `services/common`; the installer
  runs `npm ci --omit=dev --ignore-scripts` in staged `services/` and `oracle/` and flattens the workspace links.
- `verify` checks `PrivateUsers=yes` for the key holders only; the checker omits it by design (§19.7b).
- The socket-gate probes need the groups, so `sysusers.d/pow-oracle.conf` is written before the probes (as the
  display installer does); nothing else in `/etc` is touched before the probes pass.
- "Backup list": an optional `/etc/pow-markets/backup-paths` (one path per line); `verify` fails if it names the key
  state directories or a parent of them; absent file = no backups configured (printed).
  On devnet no backups are configured, so verify printing `no backup list at /etc/pow-markets/backup-paths` is
  expected there (a note, not a failure; seen at the 2026-12-05 cutover).
- `creds --oracle-keys` matches each key file to `config.oracleSigners[i]` by the public key **re-derived from the
  32-byte seed** (Ed25519), and also requires the embedded public half (bytes 32..63) to equal it; any mismatch
  refuses. Never by file name, never by the embedded half alone.
- The open-manual-market check (`oracle/src/admin/open-manual.ts`) treats a market whose source is unknown to
  `sources.yaml` as open (refuse), and a failed chain read as refuse.

**Build rulings, round 2 (2026-12-02):**
- `verify` reads credentials from the rendered unit files and `systemctl cat`, not `systemctl show -p
  LoadCredential` (systemd 259 prints `[unprintable]`).
- The keeper's mode is the `Environment=KEEPER_OBSERVATION_SOURCE=` line of the installed keeper unit (docs/services.md
  §5), not `keeper.env`; `stop` and `switch-keeper` read it there.
- `check` probes per instance: the checker probe reads its own IPC token and none of the other two tokens nor any
  `oracle-signer-*-key`; the key-holder probe reads its own key credential only. On a server without
  `/opt/pow-oracle` the release-read probe is skipped with a printed note (it runs again in `install`).
- `retire-hand-keys` finds oracle-key copies in `$HOME` in compact or pretty-printed JSON (whitespace-insensitive
  64-integer arrays).
- Key sockets are `root:pow-oracle-key-<i>`; checker sockets `root:pow-oracle-ipc`.
- `stop` stops the three checkers and the three key holders. If the keeper is in `signers` mode it is switched to
  `none` first; if that switch fails, `stop` stops nothing and exits 1.
- `switch-keeper --to none --confirm` is always allowed (the way back); the open-hand-market refusal applies to
  `--to signers` only.
- The backup list fails if it names a key-state directory, a parent, or anything inside one.
- Health (two polls) covers the key holders and the checkers. Build-time `npm ci` also uses `--ignore-scripts`.

**Audit rulings (2026-12-02):**
- `switch-keeper --to signers` runs the same `$HOME` content scan as `retire-hand-keys` (any file holding a
  64-integer array whose public key is an oracle signer, anywhere under the user's home, not only the current
  checkout) and refuses on any hit.
- `devnet-services-system.sh install --observation signers` refuses unless a root-owned one-shot file
  `/run/pow-oracle/switch-keeper.ok` exists, is younger than 10 minutes and names the current release; only
  `switch-keeper` writes it (after all its checks) and the services installer deletes it on use. A plain
  `devnet-services-system.sh install` without `--observation` keeps the mode of the installed keeper unit.
- `open-manual` exits 2 (refuse) if any program account carrying the Market discriminator cannot be decoded.
- `switch-keeper --to none` only re-renders the keeper unit with `KEEPER_OBSERVATION_SOURCE=none`, reloads and
  restarts the keeper (no full services rebuild, no key files needed). `stop` uses that; if it still fails, `stop`
  stops the checkers and key holders anyway and exits 1 with the reason (with the checkers down, the keeper cannot
  propose on signers).
- Rehearsal runs hold a lock (`flock` on `run-*/lock`); the stale sweep kills validators and deletes run dirs only
  when their lock is free.

Health (install): per instance, two polls ≥ 10 s apart with the same `MainPID` and `NRestarts`; `health.json`
written by the new process after start (timestamp taken after `stop` returns); socket path present with the
right owner and mode. Interrupted install: as services.md G5. Rollback: as display installer.

Run steps (each after telling the project lead in plain words; the **cutover**, D40/D41):
1. Localnet rehearsal passes on the release to install (§19.6).
2. Stop creating hand markets. Settle the remaining ones by hand (or let them run out to 50/50 at 72 h).
3. `check` → `creds` (tokens) → `creds --oracle-keys` → `install` → `verify`.
4. `retire-hand-keys --confirm` (needs every hand market out of `Trading`).
5. `switch-keeper --to signers` → `verify` again → create the first automatic market → watch its first
   automatic proposal and tell the friends (as §18.8 step 11).

### 19.6 Rehearsal script (acceptance test for switching from manual to automatic; localnet only)

`scripts/localnet-rehearse-auto.sh` (wrapper: refuses unless the RPC is `127.0.0.1`/`localhost` with a
non-public genesis, refuses `--yes`, builds if needed) runs `oracle/test/rehearsal/switch.test.ts` with the
services harness (`startValidator`, `startRpcProxy`, throwaway keys made in the test, a test powUSD mint without
freeze authority, `init_config` with 3 test oracle keys, threshold 2, `dispute_window` 60 s on localnet). Real
signer processes (`main.ts`, `ORACLE_LISTEN=<temp path>`, `ORACLE_FETCH_FIXTURES=<per-signer dir>`) and a real
keeper process (`KEEPER_OBSERVATION_SOURCE=signers`). Markets are preloaded `Trading` accounts with windows that
ended within the last 72 h, on a temp `sources.yaml` with a UTC series test source (so pins happen on first
fetch), plus a v3 pair (resort-page primary, series backup) for the backup-race row. "Switching from manual to
automatic" is the D40/D41 cutover: the hand markets finish first, the hand key files are shredded, then the
keeper switches; new markets use a new `auto` source id for the same resort (settlement is frozen per source id,
D38). Each signer runs as checker plus key holder (`keyd/main.ts`, temp socket, test key file under a temp
credentials dir).

| Step | Does | Must see |
|---|---|---|
| 1 | Phase manual: keeper `none`, no signers. `settle-manual` on M1 (manual source); `finalize` after 60 s. | M1 `Finalized`; record `landed` |
| 1b | Run the `switch-keeper` preconditions with a manual market M0 still `Trading`, and with the temp hand key files present. | refused both times |
| 1c | `retire-hand-keys` logic on the temp keys dir (M0 voided first). | key files gone; preconditions pass |
| 2 | Start key holders and checkers a, b, c, then the keeper with `signers`. | three `key_loaded` lines from key holders only (public keys); `health` ok |
| 3 | Signers on M1-like manual markets. | no fetch of the manual source; `observe` → `null`/`manual` |
| 4 | M2 on the auto source, all three fixture sets equal. | M2 `Proposed` with exactly 2 signatures; on-chain `value_mm`, `observed_until`, `raw_data_hash` equal the golden series text's hash |
| 5 | `settle-manual` on M3 (auto source) with throwaway keys. | exit 2 `refused: automatic source` (O33), nothing signed |
| 5b | v3 market M9: primary first seen one slot before the backup deadline, confirmed after it. | until confirmation `observe` is `incomplete` on all three; then the backup-based report lands; no `day_changed` |
| 5c | Copy back key holder a's older `sign.sqlite` after it signed YES for M2's twin M10; restart. | key holder a refuses `state`; checker a answers `sign` → `keyd`; M10 still lands with b and c |
| 6 | Stop signer c; M4. | M4 lands with a and b; `signer_unreachable:2:<date>` after 5 cycles |
| 7 | M5 with three different fixture values. | no proposal; one `signer_disagreement`; at the preloaded +72 h, `void_market` (50/50, each share pays 50¢) |
| 8 | M6 where a and b agree, c differs. | lands; c raises `proposal_mismatch` |
| 9 | Dispute M2 from a test wallet. | each signer writes `evidence/<M2>/`; `verify-evidence` reproduces series and hash |
| 10 | Test client with a's token sends a NO report for M2's twin M7 after a signed YES. | `outcome_lock`, one `sign_conflict` |
| 11 | Restart signer a between `observe` and `sign` of M8. | same report signed after restart; M8 lands |
| 12 | Skew: start signer b with a fake wall clock +301 s (test seam `ORACLE_TEST_NOW_OFFSET_MS`, localnet only). | no pins and `sign` refused `clock_skew` for b; a and c still settle |
| 13 | Leak scan of every log, DB, state and temp file of the run. | no report hex, no signature (hex, base58, base64), no token, no secret key; the only process that opened a key file is a key holder |

Pass = every row; the wrapper prints a plain PASS/FAIL table and exits 0 only on PASS. The devnet switch
(§19.5 `switch-keeper`) is allowed only after a PASS on the same release.

### 19.7 Open decisions for the project lead (proposed; recorded in docs/oracle-decisions.md)

- **D40 Turn on automatic settlement on devnet, and delete the hand copies of the checker keys.** Today the
  three checker keys sit as files in the main account on the server so the hand tool can use them. Anything
  that runs in that account (a session, a software install, a stolen login) could use two of them to settle
  any market any way, and the automatic checkers' safety rules could not stop it. The blockchain program has
  only one set of checker keys for all markets and no way to change it, so we cannot give hand markets and
  automatic markets different keys. Options: (a) separate keys: not possible without changing the program;
  (b) a clean switch: put the keys in the server's locked key store, then delete the files from the main
  account, and settle by hand no more; (c) keep the files locked with a password you type for every hand
  settlement: shorter exposure, but the same risk while unlocked and a chore for you each time. Cost of (b):
  no hand fallback; if two checkers break for 72 hours, that market resolves 50/50 (each YES and NO share
  pays 50¢). *Recommendation: (b), after the practice run (§19.6) passes.*
- **D41 A clean switch-over, not side by side** (replaces the earlier "side by side" proposal). Stop opening hand
  markets; finish the ones still open by hand (or let them run out); then delete the hand key files and switch
  the keeper to the checkers. New markets after that are all automatic. *Recommendation: yes.*
- **D42 How a checker recognises the keeper.** (a) The server's own file permissions (only the keeper's group
  can reach the checkers) plus a secret per checker; no extra low-level code. (b) Also check the caller's user
  number, which needs a small piece of C code in the checker and fixed (not throwaway) users for the keeper and
  checkers. On one devnet server (b) adds little, because anyone who can get past (a) is already in control of
  the server. *Recommendation: (a) now; revisit for mainnet, where checkers run on separate machines anyway.*
- **D43 How strict "sign only once" is.** A checker never signs YES and NO for the same market. If its first
  YES did not land, it may sign YES again with the same or an earlier cut-off (the snow total can only reach the
  threshold earlier as data comes in). It may never change a day's number once it has signed it. Locking the
  whole total too would make more markets end 50/50 for no safety gain. *Recommendation: lock YES/NO and each
  day's number, not the total.*
- **D44 A checker that lost its memory sits out.** If a checker's signing record is wiped, or the server is
  restored from an older copy, it does not sign for markets whose snow window had already started; the other
  two settle those. Its signing record is never restored from a backup. *Recommendation: yes.*
- **D45 Keep each checker key in its own sealed helper.** Each checker gets a tiny helper program that holds
  its key, has no internet at all, and uses no outside software packages; the checker asks it to sign. If one
  outside package the checkers use turns out to be malicious, it still cannot copy the keys off the server,
  and the helper still refuses to sign YES and NO for the same market. Cost: three more small background
  programs to install and watch. *Recommendation: yes, build it now; on one server it is the main protection
  against a bad software package.*

### 19.7a Test-phase clarifications (binding; resolve ambiguities found while writing the S tests)

1. **`primary_closed(source, day)`** is true when every primary slot scheduled at or before the deadline has
   been processed **and**, if a primary value first seen at or before the deadline is still unconfirmed, the
   first later slot that could confirm it (≥ 10 min after the first sighting) has also been processed. This is
   what the §19.6 backup-race test describes (`incomplete` until that slot is processed, then the backup, with
   the late primary ignored). §19.1b's shorter wording is superseded.
2. **Existing settle tests:** a `PinLookup` without `primaryClosed` means "not closed"; existing backup fixtures
   gain `confirmed_slot_ms` (= `slot_ms` for series feeds) and `primaryClosed`, keeping their expected outcomes.
3. **O33 wins over §18.5:** `settle-manual` refuses any entry with `settlement: auto` (`refused: auto_source`).
   Existing settle-manual tests and the G1 golden move to a `settlement: manual` fixture source.
4. **Env key scan:** values of `KEYD_PUBKEY_HEX` and `KEYD_PROGRAM_ID_HEX` are exempt from the base58 rule
   but must be exactly 64 lowercase hex; every other variable is scanned as §19.1 step 2 says.
5. **`hwm_chain_s`** is stored in `hwm.json` next to the counter: the largest `chain_s` of any successful
   `sign`, written in step 6 with the counter. Missing on a fresh epoch = 0.
6. **IPC check order:** the version is checked first; a request with `v` ≠ 2 → `unsupported_version`, then
   size, keys, MAC, timestamp, replay.
7. **The response MAC** covers every response field except `mac` itself (including `check` and
   `retry_after_s`): `mac = HMAC-SHA256(token, "POW_ORACLE_IPC_RESP/2" ‖ LF ‖ J)`, where `J` is the compact
   `JSON.stringify` of the response object without `mac`, top-level keys in the order `v, id, ok, result |
   error, retry_after_s`, nested keys as sent. The keeper parses the line, removes `mac`, re-serialises the
   same way and compares in constant time. All numbers in responses are integers or decimal strings, so
   re-serialising reproduces the sent text. This replaces the `RESP/2` formula in §19.2.
8. **Formats:**
   - `<i>` in alert subjects and unit names is the letter `a`, `b` or `c`; `KEYD_INDEX` is the integer 0, 1
     or 2 (a=0);
   - `window_start_s` and `chain_s` are JSON integers (Unix seconds);
   - the key holder's per-minute refusal is `rate`, and the per-market one is `market_rate`;
   - the disagreement hash is lowercase hex SHA-256;
   - the `fresh_state` comparison is in whole seconds (`sign_epoch_s` = floor of ms / 1000);
   - rate-limited requests are refused before their id is recorded, so they do not count toward the seen-ids
     cap and may be retried.

### 19.7b Code-review rulings (binding; milestone S review 1)

9. **Pending days.** `dayValue` returns a distinct `pending` state when the day's deadline has not passed, or has
   passed with `primary_closed` false. `observe` returns `incomplete` if any day before the cut is `pending`
   (never a YES built around it); `handleSign` refuses such a request with `observation` (sign check 10).
10. **`signer_unreachable`** is counted once per keeper cycle per signer (not per market). `unauthorized`,
    `stale`, `wrong_signer` and a bad response MAC or id all count as failures; any valid MAC'd reply resets.
11. **Retired sources.** A signer signs for a market whose source entry is `enabled` or `retired` (a market
    created before retirement still settles, as with `settle-manual`); any other status or an unknown id gives
    `unknown_source`. Check 6 of §19.1 is amended accordingly.
12. **Start refusals.** A bad `sources.yaml` or lock, or a failure to open the archive or pin store, is a start
    refusal: one `signer_refused` line, exit 2 (no restart loop).
13. **`keyd_down` at start** raises the alert `keyd_down:<i>:<UTC date>` once the service exists.
14. **IPC check order (amends item 6):** framing and size (`too_large`) come first, because an over-long line is
    never parsed; then version (`unsupported_version`), keys, MAC, timestamp, replay, rate.
15. **The key holder runs from source, never from a build (D45/O36).** `pow-oracle-key@.service` runs
    `node oracle/src/keyd/main.ts` with Node 24 type stripping (erasable syntax only; the key holder's own imports
    use `.ts` extensions). The release stages `oracle/src/keyd/*.ts` from `git archive HEAD`, and the installer
    refuses unless each file's sha256 matches the committed `oracle/src/keyd/FILES.sha256`. Release dependencies
    are installed with `npm ci --ignore-scripts`. Static tests: the unit's ExecStart names a `.ts` path under
    `src/keyd`, and FILES.sha256 matches the tree.
16. **Gap rule while running.** Before check 4 of every `sign`, the key holder starts a new sign epoch if
    `wall_s - hwm.last_alive_s > 900` (catches a RAM-snapshot restore or a resume without a restart).
17. **No core dumps.** Both units set `LimitCORE=0`; the key holder zeroes the PKCS#8 DER buffer after
    `createPrivateKey` and keeps no key JSON string. The installer's `verify` asserts `LimitCORE` is 0.
18. **Names:** the checker's EnvironmentFile is `/etc/pow-markets/oracle-signer-%i.env` (as §19.5).

### 19.8 Out of scope for milestone S

The read-only `pins`/`latest` socket and the cross-check job (§13.1–§13.3), Telegram alerts, an in-process
SO_PEERCRED check (D42 b), automatic disputes (§8, decision 2), signer key rotation and separate signer sets
for hand and automatic markets (no program instruction exists; `Config.oracle_signers` is set once; D40 a),
encrypted hand keys (D40 c), several hosts or operators (§6.6), HSM/KMS keys, and a
headless browser.

## 20. Depth-gain settlement (SPEC v0.11, approved 2026-12-01 with amendments)

> Status: **approved 2026-12-01**, with these binding amendments:
> - **D46 noise floor:** a day's rise under 20 mm (2 cm) counts as 0. Everywhere in §20 the day value is
>   `rise(start, end) = g if g ≥ 20 else 0`, with `g = max(0, end − start)`; this applies to derived day pins,
>   `POWOBS/3` lines and the key-holder checks (O37, O39), which compare each line's value with `rise(start, end)`.
> - **D53** is the line rule in item 15 of §20.6 (models' average × reality factor, 0.6 start, per-region median
>   after ≥ 5 settled markets, recorded in the admin market record and shown on the market page).
> - **Web copy:** a v4 market page says clearly "depth gain at station <name>" (the station's name and network),
>   with the line note of D53.
> (docs/oracle-decisions.md). Additive to milestone S: v2/v3 markets, the signer/key-holder/keeper split, IPC
> v2 and the 175-byte report stay exactly as in §19. **No program change and no report change** (§20.9).
> Supersedes the §11.3 option (c) sketch (resort-reported depth, "highest rise"), and answers decision 5's
> "a depth-rise metric may be reconsidered later". The §3.3 sentence "HN is never derived from snow-depth
> changes" stays true for v2/v3 sources; §20 is a separate metric with its own rules text (v4).

**In plain words**

1. We read an automatic snow-depth sensor high on the mountain. Every morning at a fixed time (say 08:00)
   we take its snow depth. Each day's new snow is **how much deeper it is than at the same time the day
   before**; if it got shallower, that day counts as zero (it never takes snow away). We add the days up.
2. To ignore sensor hiccups, "the depth at 08:00" is the **middle value** of all the sensor's readings
   from 06:00 to 10:00 (two hours either side; the binding rule is §20.3). One crazy reading cannot move a
   middle value.
3. This number is honest about what it measures: snow settles, so after a big multi-day storm it reads
   lower than the snow that fell (often 10–30% lower); wind can blow snow in or away. Thresholds are set
   from the same station's own history of this number, so the line already reflects that.
4. Everything else works as today: the first readings we saved count, three checkers must agree (two of
   three), YES as soon as the days so far reach the line, NO only when every day has a value, and if a day
   is still missing 72 hours after the window, the market resolves 50/50: each YES and NO share pays 50¢.

### 20.1 Methods compared

The question to answer from a depth series `HS(t)`: "how many cm of snow fell in the window?" Depth only
sees the net of falling snow, settling (compaction of new and old snow), melt and rain, wind deposit and
scour, and sensor noise. No depth method recovers snowfall exactly; the choice is which errors we accept.

| | **Daily gain** (initial proposal) | (a) Peak minus start | (b) Hourly positive deltas, noise floor | (c1) HN from depth with settling compensation | (c2) Daily gain on 6-hour steps |
|---|---|---|---|---|---|
| Settling during a storm | undercounts: within-day settling of new snow plus the day's settling of older snow (≈ 10–30% in multi-day storms) | undercounts most: all settling across the whole window | undercounts least | best on average | between daily and hourly |
| Wind loading / drifting | overcounts only when snow scoured on one day is refilled on a later day | least | overcounts most: every gust-driven up-tick is summed, down-ticks are dropped | as hourly, plus model error | between |
| Sensor noise | small: one difference per day of two robust values | high: the maximum picks the worst upward glitch | high: summing clamped differences ratchets noise upward (≈ 0.5 cm per step for 1 cm noise; 168 steps a week) unless the floor also drops real light snow | depends on the filter | 4× daily |
| Melt, rain-on-snow | a fall counts as 0, never subtracts earlier days | a warm spell after a storm subtracts: a big storm can resolve NO | clamped per hour | modelled | clamped per step |
| Buried or reset sensor | caught by the reading rules and the daily cap (§20.3) | a reset can win the maximum | each spike is summed | modelled | as daily |
| Data gaps | needs N+1 robust values; a gap costs at most 2 days | the peak may fall in a gap, so checkers that saw different snapshots disagree | any missing hour breaks the day | needs the full series | 4N+1 values; more gaps hurt |
| Three checkers, one number | N+1 pinned anchor values, each from one snapshot | the running peak keeps changing until the end | 24 values per day, each open to a provider revision between snapshots | a model run: identical only with identical code and inputs | 4N+1 anchors |
| Fit with pins, first-value-counts, day locks (O35), early YES | exact: one value per measuring day, YES/NO rules of §4.2 unchanged | poor: no per-day values, so POWOBS lines and O35 day locks do not apply | fits, but 24× more pins and confirmation slots | refused: a modelled value (§3.2 item 4a; same reason SLF `HN_1D` is refused) | fits, 4× the VOID exposure |
| Friends understand it | "how much deeper than yesterday morning, added up" | "deepest point minus the start" (simplest) | "every hourly rise of at least 1 cm, added up" | "a computer model's estimate" | "every 6-hour rise, added up" |

**Chosen: daily gain, with one change to the initially proposed glitch filter.** It answers the project lead's "add
up the cm of snow falling" in the most explainable way, its biases are one-sided and stable (settling
undercounts, which the threshold absorbs because thresholds come from this metric's own history, §20.6),
noise enters once per day, melt never subtracts, and it maps one-to-one onto everything milestone S
already does per measuring day: pins with first value counts, the backup deadline, `primary_closed`,
early YES at a day end, POWOBS day lines and the key holder's day lock (O35).

**Why not "a value counts only if it persists 3 h"** (the initially proposed glitch filter): (1) "persists" needs
a tolerance that the proposal does not define, so three checkers could read it differently; (2) during
steady snowfall the depth never stays the same for 3 h, so the anchor fails precisely in the storms the
markets are about, and the market resolves 50/50; (3) a stuck sensor persists perfectly and passes.
**Replacement:** the anchor depth is the lower median of the valid readings within ±120 min of
the anchor time (a 4-hour window; §20.3 is binding), with a minimum count and an agreement check (§20.3). A median ignores any minority of
spikes, follows steady snowfall (it reads the value at the anchor), and is one exact integer rule.

Where a national service already derives a daily new-snow number from its own depth sensor (JMA
`降雪の深さの合計`, which is the agency's own sum of hourly rises, i.e. method (b) done by the agency), that
number stays a v2/v3 `HN_SUM` source as today; §20 is for stations that publish only depth.

### 20.2 Rules text v4 (on-chain wording, SPEC §6.2 addition)

Exactly these lines, in this order, UTF-8, LF, one final LF, ASCII template text (values in `{}`); the
`backup_source` line is present only when the market names a backup:

```
pow.markets rules v4
market_id: {market_id, decimal}
question: Will {resort} get at least {threshold_mm/10, one decimal} cm of new snow between {window_start local, YYYY-MM-DD HH:MM} and {window_end local, YYYY-MM-DD HH:MM} ({tz}), counted as the total of the daily rises in snow depth at the station below?
source_id: {source_id, decimal}
source: {source name} ({source URL})
backup_source: {backup name} ({backup URL}), source_id {backup source_id, decimal}; used for a day only when the station above has no value for that day within 12 hours after it was due; both depths of a day always come from the same station; values are never averaged or mixed within a day
metric: daily depth rise: each day runs from {HH:MM} local time to {HH:MM} the next day; a day's rise is the snow depth at its end minus the snow depth at its start, counted as zero if the depth did not rise or rose by less than 20 mm; the result is the sum of the daily rises of the window; falls in depth never subtract; settling, melting and wind can make this differ from the snow that fell
depth_reading: the snow depth at a day boundary is the middle value of the station's valid readings from 120 minutes before to 120 minutes after it (the lower of the two middle values when their number is even), each reading in whole millimetres rounded down; readings from -50 mm to 0 mm count as 0; it needs at least 3 valid readings, at least half of them within 100 mm of the middle value; otherwise that boundary has no depth
broken_data: a day has no value if either of its depths is missing or if its rise is more than 1000 mm; a day without a value never counts as zero
window_utc: {window_start, YYYY-MM-DDTHH:MM:SSZ} to {window_end, YYYY-MM-DDTHH:MM:SSZ}
time_zone: {tz}
threshold_mm: {threshold_mm, decimal}
rounding: YES if the sum of the daily rises in whole millimetres is at least threshold_mm
early_yes: the market resolves YES as soon as the daily rises recorded so far reach the threshold
finality: otherwise it resolves only after every day of the window has a value; for each day boundary the first readings we saved count and later corrections by the station are ignored
void: if some day of the window has no value 72 hours after the window end and the threshold was not reached, the market resolves 50/50 (VOID): each YES and each NO share pays 0.5 USDC
disputes: anyone may dispute a proposed result within {dispute_window, decimal} seconds by posting {dispute_bond, decimal} USDC base units; the admin then decides; if the admin has not decided within 604800 seconds after the dispute, anyone can make the market VOID and the deposit is returned
```

(Since SPEC v0.13 a new v4 market carries the newer `disputes` line of §4.6.1 instead of the last line above.)

- `{resort}` is built only by `depthResort(resort, stationName, elevationM)` =
  `` `${resort} (${stationName}, ${elevationM} m, snow-depth station)` ``, ≤ 120 characters, else throws
  `resort: …` (same text rules as `d21Resort`).
- `{HH:MM}` (both occurrences) is the source's `day.ends_at`; v4 requires `day.tz == tz` and `day.label ==
  end`, so the boundary is a local wall-clock time and the window's days are labelled by their end date.
- The constants (±120 min, 3 readings, half within 100 mm, -50 mm, 1000 mm, 12 h) are **fixed in v4**; any
  change is rules v5. Nothing else in the text varies per source.

**Canonical rules-input fields** (`oracle/src/rules.ts`, additive; names fixed for the web app):

```ts
export type RulesInput = { /* unchanged v2/v3 fields */
  depth?: { dayBoundary: string /* "HH:MM" = source day.ends_at */ };
};
// buildRulesText: v4 when `depth` is set (with or without backup), else v2/v3 as today.
export function depthResort(resort: string, stationName: string, elevationM: number): string;
```

Validation adds: `dayBoundary` matches `^([01]\d|2[0-3]):[0-5]\d$`; `windowStart` and `windowEnd` are both
day boundaries of the source (as §3.4 window mapping; else the market is unmappable). Signers pick
candidates by the primary's `metric`: an `HN_SUM` source only ever matches v2/v3, a `DEPTH_GAIN` source only
v4 (with its backup if `backup_id` is set, without otherwise) (O40).

**Golden G3** (v4, no backup): `marketId 124n`, `resort depthResort("Zermatt", "Example depth station
XYZ", 3100)`, `thresholdMm 250`, `windowStart 1796281200n` (2026-12-03 08:00 Europe/Zurich), `windowEnd
1796540400n` (2026-12-06 08:00), `tz "Europe/Zurich"`, `sourceId 400`, `sourceName "Example depth station
XYZ, snow depth"`, `sourceUrl "https://example.org/xyz.csv"`, `disputeWindowS 43200n`, `disputeBond
5000000n`, `depth.dayBoundary "08:00"`. **G4** = G3 plus a backup `{ 401, "Example backup depth station",
"https://example.org/backup.csv" }`. Golden files hold the full texts and SHA-256 computed by `sha256sum`.

### 20.3 Settlement algorithm (exact; `oracle/src/depth.ts`, pure)

Notation: the source's day boundary time `b` (`day.ends_at`, local `tz`). The window's days `d_1 … d_N`
(§3.4 mapping, `label: end`); their boundaries (anchors) are `a_0 = window_start`, `a_i = day_end(d_i)`,
`a_N = window_end`: **N + 1 anchors**. All arithmetic is on integers (mm, ms); no floating point.

1. **Readings.** A depth parse (§20.4) yields readings `(at_ms, value)` on the station's cadence grid. A
   reading is **valid** if it is a published number not flagged bad by the provider, converted to whole mm
   by §3.7 (rounding down), then: `-50 ≤ mm ≤ 0` → `0`; `mm < -50` or `mm > max_hs_mm` → invalid
   (`range`, that reading only). Missing, flagged and invalid readings are simply absent; nothing is
   interpolated.
2. **Anchor value** `A(a)` from **one** snapshot: take the valid readings with `a − 120 min ≤ at_ms ≤ a +
   120 min` (both ends included). The snapshot qualifies only if its parse is `ok`, its `through_ms` (latest
   reading timestamp present, valid or not) is `≥ a + 120 min`, and the clock check passed. Let `n` = the
   number of valid readings; sort ascending; `m = v[floor((n − 1) / 2)]` (lower median). `A(a) = m` if
   `n ≥ 3` and at least `ceil(n / 2)` of the readings satisfy `|v − m| ≤ 100`; else **no depth** from this
   snapshot (`few` or `spread`).
3. **Anchor pin** (first value counts, §4.1 adapted): the first qualifying snapshot that yields a depth pins
   `A(a)`; a snapshot that yields no depth pins nothing, and a later snapshot may still pin (e.g. backfilled
   readings). Once pinned an anchor never changes; a later snapshot giving another value is an
   `anchor_revision` row plus a `source_revision` alert. Series feeds (government networks) pin on first
   sight (`confirmed_slot_ms = slot_ms`); resort-run feeds need the §4.8 confirmation (two consecutive
   snapshots ≥ 10 min apart giving the same `A(a)`; the pin keeps the earlier slot, `confirmed_slot_ms` =
   the confirming slot).
4. **Day value** of `d_i` from one source `s`: if both `A_s(a_{i−1})` and `A_s(a_i)` are pinned,
   `g = max(0, A_s(a_i) − A_s(a_{i−1}))`; if `g ≤ 1000` the day gets a **derived day pin** `(s, d_i, mm = rise = g if g ≥ 20 else 0,
   start_mm, end_mm, slot_ms = max of the two anchors' slot_ms, confirmed_slot_ms = max of the two
   confirmed_slot_ms, fetch ids of both)`; if `g > 1000` there is no day pin (alert
   `depth_cap`, §20.14.7). Derived day pins live in the existing `pins` table (new nullable columns
   `start_mm`, `end_mm`), so §4.2, §4.7, §19.1b and `settle.ts` `dayState`/`observe` run **unchanged**.
5. **Backup (D22 unchanged, per day).** `lock(d) = day_end(d) + publish_lag_min(primary)`, where for depth
   sources `publish_lag_min` is measured from the anchor and is therefore ≥ 90. Primary day pin with
   `confirmed_slot_ms ≤ lock + 12 h` → primary; otherwise, once chain time is past the deadline and
   `primary_closed`, the backup's derived day pin for `d` (both of its anchors from the backup station),
   else missing. Never one anchor from each station.
6. **Outcome** (§4.2 unchanged): YES at the first day end where the running sum of day values reaches
   `threshold_mm` (`observed_until` = that day end); NO when every day has a value and the sum is below
   (`observed_until = window_end`); otherwise nothing. VOID by `void_market` at `window_end + 72 h`
   (unchanged). A missing day never counts as zero (O3); a pending day blocks YES (§19.7b item 9).
7. **Units and rounding:** each reading floors once to whole mm (§3.7; inches × 25.4); medians and
   differences are exact integers; `value_mm` = the sum of day values (u32; at most 7 days × 1000 mm).
8. **Series `POWOBS/3`** (always for v4, with or without backup):
   ```
   POWOBS/3
   source_id={primary source_id}
   rules_hash={64 lowercase hex}
   {YYYY-MM-DD},{day value mm},{source_id},{start depth mm},{end depth mm}
   ```
   one line per counted day, ascending; for YES only the days up to `observed_until`, as today.
   `raw_data_hash = sha256(series_text)`.

**Worked example** (boundary 08:00; anchors in mm): start 820; day 1 end 1180 → 360; day 2 end 1120 → 0
(settling); day 3 end 1310 → 190. Sum 550 mm = 55.0 cm. A 50.0 cm market resolves YES at the day 3
boundary; a 60.0 cm market resolves NO once day 3 is pinned.

**Alerts only (never change a value):** `depth_drop` (an anchor more than 300 mm below the previous one: a
possible sensor reset; the next day's rise may be false, so the project lead should look before the challenge
window ends); `depth_flat` (all valid readings of 24 h identical: possibly a stuck or buried sensor);
`depth_step` (two consecutive readings differ by more than 100 mm: possible tampering or a drift passing
under the sensor). Subjects `<kind>:<i>:<source_id>:<anchor UTC>`.

### 20.4 Reader requirements per network

A depth source is `kind: station`, `metric: DEPTH_GAIN`, `history: true`, with a code engine pinned to its
network (host and field, like D21; anything else refused at load):

| `network` | Pinned host | Field (the only one) | Cadence | Unit | Notes |
|---|---|---|---|---|---|
| `meteoswiss-smn` | `data.geo.admin.ch` (ogd-smn) | `htoauts0` (automatic snow depth) | 10 min | cm | use the shortest file covering the anchor (`_t_now`), body ≤ 5 MiB |
| `slf-imis` | `measurement-api.slf.ch` | `HS` (measured depth; never `HN_*`, which are modelled) | 30 min | cm | terms of use checked at admission |
| `arpav` | `api.arpa.veneto.it` | `Altezza neve` (the HS sensor of the meteogram table, the website's backend; times are local, read as UTC+01:00 in winter only, §20.25) | 30 min | cm | consent-gated (§20.25) |
| `avalanche-canada` | `weather.prod.avalanche.ca` | `snowHeight` (total snow depth of the station list's sensors, cm; §20.30) | 60 min | cm | consent-gated (§20.30) |
| `geosphere-tawes` | `dataset.api.hub.geosphere.at` (tawes 10-min) | `SCHNEE` (snow depth; §20.20) | 10 min | cm | 240 req/h limit |
| `jma-amedas` | `www.data.jma.go.jp` | hourly `積雪の深さ` | 60 min | cm | prefer the agency's daily `降雪の深さの合計` under v2 where it exists |
| `meteofrance-hor` | `meteofrance.s3.sbg.io.cloud.ovh.net` | hourly total snow depth (name and lag confirmed by the data-verifier) | 60 min | cm | the lag rule (≤ 36 h) may fail |
| `lwd-bayern` | `api-la-dok.bayern.de` | `HS` (cm, 10 min; §20.24, consent-gated) | 10 min | cm | consent recorded per entry; fixed UTC+01:00 clock |
| `nrcs-snotel` | `wcc.sc.egov.usda.gov` (AWDB REST) | `SNWD` | 60 min | in | 1-inch steps (25 mm): data-verifier requires `threshold ≥ 4 × 25 mm` |
| `lwd-smet` | `wiski.tirol.gv.at` or `lawinen.at` (`/smet/vor/`, `/smet/sbg/`, `/smet/ooe/`) | `HS` (SMET column found by the header) | 10 min (Tirol, Salzburg, Oberösterreich), 5 min (Vorarlberg) | m, converted to mm | consent by phone 2026-12-04 (§20.23) |
| `bc-asws` | `www.env.gov.bc.ca` | `SD` (snow depth, one column per station of the shared `SD.csv`; §20.26) | 60 min | cm | no consent; one request per slot for all `bc-asws` sources |
| `swob-bc-tran` | `dd.weather.gc.ca` (SWOB-ML partner path `bc-tran`) | `snw_dpth` (§20.27) | 60 min | cm | no consent; same hourly-file rules as `eccc-swob` |
| `resort` | the resort's own host | the one depth field the resort names | ≤ 60 min | as labelled | only if the resort's site names the sensor (`listing`); §4.8 confirmation |

Never Synoptic/MesoWest (D28), never a modelled or "new snow from model" field, never forecasts or LLM
output (O12).

**What a depth reader must deliver** (new engine family `depth-*@1`; `parse` stays pure, §3.3):
- `ParseResult` gains a variant `{ ok: true, readings: { at_ms: number; mm?: number; invalid?: "missing" |
  "flagged" | "range" }[], through_ms: number }`.
- **Timestamps from the payload only**, never from fetch time; UTC or an explicit offset; a network whose
  timestamps are local without offset declares a frozen `depth.reading_tz` that must be a fixed-offset zone.
  The timestamp is the reading instant as published (no shifting for "interval end" conventions); the
  convention is recorded in the entry's notes and checked in the backtest.
- Timestamps strictly ascending, unique, on the declared `depth.cadence_min` grid (10, 30 or 60); any
  violation → `format` for the whole response (fail closed). A reading time more than 10 min after
  `fetched_at` → `date`.
- Unit label, station id and column/key anchors as §3.3; a mismatch fails the whole response. A single
  out-of-range number is an invalid reading, not a failed response (glitches are normal for depth sensors);
  format errors still fail the whole response.
- Provider quality flags map to `flagged` exactly as listed in the entry (`depth.flag_ok`); unlisted flag
  values → `format`.

**sources.yaml keys** (all frozen once enabled; §3.9 lock rules apply): `metric: DEPTH_GAIN`;
`depth: { network, field, cadence_min, max_hs_mm, reading_tz?, flag_ok? }`; `station: { name, network,
station_id, lat, lon, elevation_m, distance_km }`; `resort_lat/lon/base_m/top_m`; `day: { tz: <= tz>,
ends_at: "HH:MM", label: end }`; `publish_lag_min` (from the anchor, ≥ 90); `history: true`;
`backup_id` (a `DEPTH_GAIN` entry with byte-equal `day`). `max_daily_mm` is not used (the cap is the fixed
1000 mm of v4). Station placement (D47): `distance_km ≤ 10` from the resort point and `(base + top) / 2 ≤
elevation_m ≤ top + 300`, checked at load.
(Superseded by §20.12: distance <= 25 km, band base - 300 .. top + 300, `placement_waiver` for anything outside.)

**Schedule (amends §3.5 for depth sources):** hourly on the hour, plus every 15 min from `a + 120 min` to
`a + 120 min + 2 h` for each anchor of an open market (DST-safe: computed per local date). Recording (§3.8):
3 days with 3 anchors that all three checkers computed identically, plus the history backtest (§12) run
through the same engine on the network's historical files.

**Pins and observations (changes):**
- New table `anchor_pins(source_id, anchor_ms, mm, n_valid, fetch_id, body_sha256, parser_id, slot_ms,
  confirmed_slot_ms, after_gap, PRIMARY KEY(source_id, anchor_ms))` and `anchor_revisions`.
- `pins` gains nullable `start_mm`, `end_mm`; derived day pins are written in the same transaction as the
  anchor pin that completes them.
- `settle.ts`: unchanged logic; `seriesText` gains `POWOBS/3`.
- IPC `observe` and the keeper: unchanged (they see `outcome`, `value_mm`, `observed_until`,
  `raw_data_hash`).
- **Key holder (`keyd/series.ts`, `keyd/lock.ts`)**: accepts `POWOBS/3` and checks, besides the existing
  hash and sum checks: each line's value equals `max(0, end − start)` and is ≤ 1000; days strictly
  ascending; for two lines on consecutive days from the same source, the earlier line's end depth equals the
  later line's start depth. `used_days` gains `start_mm`, `end_mm`; a later report changing either is
  `day_changed` (O35 extended). This is a key-holder code change: new `FILES.sha256`, new release (§19.7b
  item 15).
- Evidence (§8): `snapshots.csv` adds per anchor the readings used, `n_valid`, the median, and the
  pinning snapshot; `verify-evidence` recomputes anchors, days and the hash.

### 20.5 Failure modes

| Failure | Effect | Signal |
|---|---|---|
| Glitch spikes at an anchor | ignored by the median while they are a minority | `depth_step` |
| Sensor haywire (most readings scattered) | that anchor has no depth; its two days have no value | `depth_spread` |
| Station or feed gap over an anchor window | anchor missing → its two days missing → YES only if already reached, else 50/50 at 72 h (or the backup) | `archive_gap`, `source_down` |
| Sensor reset or temporary false low then recovery | a false rise next day, bounded by 1000 mm; dispute is the remedy | `depth_drop` |
| Sensor buried (readings above `max_hs_mm` or flagged) | anchor missing → VOID risk, never a false zero | `depth_range` |
| Stuck sensor (constant value) | rises of 0: a possible wrong NO | `depth_flat` (owner can dispute) |
| Heavy settling after a big storm | lower total than the snow that fell, by design | none (the threshold reflects it) |
| Wind refills a scoured plot | a higher total | none (station choice, §20.6) |
| Provider revises readings after we saved them | first value counts; revision recorded | `source_revision` |
| Checkers saw different first snapshots | different anchors → disagreement → no proposal unless two agree | `signer_disagreement` |
| Daily rise over 1000 mm | that day has no value | `depth_cap` |

### 20.6 Data-verifier additions (SPEC §6.4, items 13–16, for v4 markets)

13. The station is a measured automatic depth sensor from a §20.4 network (or one the resort names),
    within 10 km of the resort and in the upper half of its base–top range (to top + 300 m); quote
    distance and elevations. (Superseded by §20.12: ≤ 25 km, base − 300 m to top + 300 m, else a scoped
    owner `placement_waiver`; any reviewed open public network, resort-run feeds flagged.)
14. Placement: a flat, sheltered plot not groomed, not used for snowmaking and out of reach of skiers (a
    fenced plot or a mast); say how exposed it is to wind; refuse a sensor in open ski terrain.
15. Threshold and price (D53, revised 2026-12-01): **line = the models' average forecast for the
    window × a reality factor**. The factor starts at **0.6** everywhere. After each market settles, the
    admin record stores `forecast_at_open_mm` (the models' average at creation, with the per-model values),
    `settled_value_mm` and `region`; a region's factor becomes the **median of its recent ratios**
    (settled ÷ forecast, VOID and forecast 0 excluded) once that region has ≥ 5 settled markets, else 0.6.
    The factor used and the ratios it came from are written into the create-market record, so every line is
    reproducible. The market page shows "Lines are set at X% of the model forecast (models usually
    overpredict)". No past-storms calibration study for now. Forecasts only set the line; they never settle
    (unchanged).
16. Rules text v4 built with `depthResort` and the source's day boundary; the window starts and ends on
    that boundary; `max_hs_mm` is below the sensor's head height minus 300 mm.

### 20.7 New invariants (tested; SPEC §8 unchanged)

- **O37 (depth day value)** A v4 day value is `max(0, end − start)` of two pinned anchors of **one**
  station, ≤ 1000 mm; no anchor, no value; a day without a value is never 0; nothing is interpolated,
  smoothed (other than the anchor median) or modelled.
- **O38 (anchor)** An anchor is the lower median of the valid readings of one snapshot in `[a − 120 min,
  a + 120 min]`, pinned only from a snapshot whose readings reach `a + 120 min`, with `n ≥ 3` and at least half
  within 100 mm; once pinned it never changes.
- **O39 (series continuity)** In every signed `POWOBS/3` series each line's value is `max(0, end −
  start)`, and consecutive days from the same station share the boundary depth; the key holder refuses
  otherwise.
- **O40 (metric isolation)** A `DEPTH_GAIN` source settles only v4 markets and an `HN_SUM` source only
  v2/v3 markets; a backup has the same metric as its primary; the two are never mixed in one market.
- **O41 (anchors locked)** O35 extends to the start and end depth of each signed v4 day.

**Threats (in addition to §10 and §19.4):**
- **Physical tampering.** A friend shovels snow under a reachable sensor. Defence: placement rule (item 14),
  `depth_step` alert, dispute window. Government plots are fenced; resort sensors in open terrain are refused.
- **Live feed watching.** Depth feeds are public and near real time, so traders can see a YES coming
  before the day-end anchor. Same public-information race as resort reports (SPEC §5.5); trading stops at
  `window_end`.
- **Provider or resort editing the series.** First value counts per anchor, revisions alerted; resort-run
  feeds need confirmation and are the less trusted choice (D47).
- **Shared bug in the median or the grid check.** All three checkers run the same engine; the key holder's
  independent `max(0, end − start)` and continuity checks catch inconsistent series, not a wrong but
  consistent median. Goldens in §20.8 and the history backtest are the defence.
- **Forecasts, SnowBot, LLMs.** Unchanged: no path into a reading, an anchor or a pin (O12).

### 20.8 Tests (for the test-engineer)

Median: odd/even `n`, `n = 2` (no depth), all readings equal, 1 of 3 spikes, 2 of 3 spikes (`spread`
refuses), heavy steady snowfall 10 cm/h over the window (passes), readings at exactly `a ± 120 min`
(included) and one minute outside (excluded); `through_ms = a + 119 min` (no pin) and `= a + 120 min` (pin);
-50/-51 mm, `max_hs_mm` and +1; inches 1 in → 25 mm. Days: fall → 0; rise 1000 (counts) and 1001 (no
value, `depth_cap`); missing start anchor → day pending then missing. Backup: primary anchor confirmed one
slot after the deadline → backup's day with both backup anchors; never mixed. Key holder: `POWOBS/3` line
with value ≠ `max(0, end − start)` → `series`; consecutive same-source days whose boundary depths differ →
`series`; a later report changing a signed day's start depth → `day_changed`. Rules: G3, G4; candidates
by metric (a v4 hash on an `HN_SUM` source → `rules_mismatch`). Engine drift sets per network: off-grid,
duplicate, descending timestamps, unknown flag, wrong unit label → whole response fails; one value of 99999
→ one invalid reading. Rehearsal (§19.6) gains a v4 market on a 10-min fixture series.

### 20.9 Program, report and SPEC changes

- **Program: no change. Report: no change** (175 bytes; `value_mm` = sum of daily rises; `observed_until` as
  §4.2; `source_id` = primary; `raw_data_hash` = sha256 of `POWOBS/3`). The program never reads
  `Market.metric`; v4 markets are created with the existing `Metric::HnSum` label and their true rules
  bound by `rules_hash` (D49). A truthful label (`Metric::DepthGain = 1`) is a small program change for the
  next planned upgrade, not for this design.
- **Off-chain changes:** depth engines, `oracle/src/depth.ts`, `anchor_pins`, `pins` columns, `POWOBS/3`
  in `series.ts` and `keyd/series.ts`, `used_days` columns, `rules.ts` v4 and `depthResort`, schedule rule,
  sources.yaml keys and loader checks, evidence, alerts `depth_drop`, `depth_flat`, `depth_step`.
- **SPEC.md amendments when approved (v0.11):** §1 `metric` row (v4 depth-gain markets under the
  `HnSum` label, defined by the rules text); §6 settlement row (automatic depth stations, §20.4); §6.1
  (v4 values); §6.2 (rules v4); §6.3 (`POWOBS/3`); §6.4 items 13–16; §9 out-of-scope additions below; a
  changelog line.
- **Milestone S:** unaffected; build §20 after S is live. The key-holder change is a normal release with
  a new `FILES.sha256` and a rehearsal pass.

**Out of scope (to SPEC §9):** hourly or 6-hourly sums; settling-compensated or modelled new snow;
bridging a missing anchor with a two-day rise; mixing two stations within a day or averaging stations;
intraday early YES; depth from resort report pages without a reading series; the `DepthGain` program label
(next upgrade); a past-storms calibration study (D53 uses the 0.6 start and per-region medians instead).

### 20.10 Hand-settled v4 markets (devnet beta; approved 2026-12-01)

The first two depth-gain markets are **settled by hand** (§18, D38), before the automatic §20 build. Binding:

**Phase 1 (before the first window start): sources, rules v4, `create-market`.**
- `sources.yaml` accepts `metric: DEPTH_GAIN` for `kind: station` entries with `settlement: manual` only
  (`settlement: auto` with `DEPTH_GAIN` → loader refusal `DEPTH_GAIN auto is not built yet`). Required fields as a
  station entry, plus: `day: {tz, ends_at: "HH:MM", label: end}` with `day.tz == tz`; `units: in | cm`;
  `max_hs_mm` (integer 1..20000); `max_daily_mm: 1000`; `station: {name, elevation_m, lat, lon, ...}` as today.
  `backup_id` is refused for `DEPTH_GAIN` entries in this phase. The lock covers the new fields like any other.
- (Superseded by §20.12: distance <= 25 km, band base - 300 .. top + 300 for depth, else an owner `placement_waiver`.)
- D47 amended (2026-12-01; superseded by §20.12, see the line above): for low mountains a station at the
  resort's **base village** elevation or higher, within 10 km, qualifies.
  In code: elevation from `resort_base_m − 150` (base village margin) to `resort_top_m + 300`, distance ≤ 10 km
  (declared `distance_km` within 0.05 km of the computed one). This replaces the §20.4 "(base+top)/2" bound.
- Networks for v4 in this phase (supersede the §20.4 table rows for these two): `nrcs-snotel` reads the NRCS
  Report Generator hourly CSV on `wcc.sc.egov.usda.gov` (element SNWD; fixed local standard time, AK UTC−9 all
  year, so a reader converts with the fixed offset, never the DST zone); `jma-amedas` reads the bosai point JSON on
  `www.jma.go.jp` (field `snow`). Engine names `snotel-hourly-depth@1` and `jma-amedas-point@1`.
- `display.yaml` gains an optional per-source `station_note` (plain text ≤ 200, display only).
- Phase 2 note: `matchRules` must offer exactly one v4 candidate for a DEPTH_GAIN entry (with the backup only when
  `backup_id` is set, which phase 1 refuses), never a "v3" label (O40).
- `rules.ts`: `RulesInput.depth = {dayBoundary}` selects rules v4 exactly as §20.2 (no backup line in this phase);
  `depthResort(resort, stationName, elevationM)`; goldens G3 (and G4 text kept for later). The metric line
  includes the 20 mm floor (D46).
- `create-market` (§18.4): for a `DEPTH_GAIN` entry, step 12 builds `RulesInput` with
  `resort = depthResort(rulesResort-equivalent resort name, station.name, station.elevation_m)` and
  `depth.dayBoundary = day.ends_at`; window ends must be day boundaries (`windowDays`, O7); `--backup` refused.
  The summary adds "metric: daily depth rise (v4)". Everything else is unchanged.
- `settle-manual` (§18.5) step 8 refuses a `DEPTH_GAIN` market in phase 1 with `refused: depth settlement is
  phase 2` (no wrong settlement path can exist meanwhile).

**Phase 2 (before the first window end): readers and settlement.**
- `oracle/src/depth.ts` (pure, §20.3): `anchorValue(readings, anchorMs, maxHsMm)` → `{mm}` or `{none: "few" |
  "spread"}` with the readings used; `dayRise(startMm, endMm)` → `0` when `< 20`, `null` (broken) when `> 1000`;
  sums as integers.
- `oracle/src/depth-readers.ts`: `snotelHourlyCsv(text, tz)` (comment lines `#`, header line, rows
  `YYYY-MM-DD HH:MM,<value>` in the station's **local standard time** (fixed offset, no DST; for Alaska UTC−9),
  inches, empty = missing) and `jmaAmedasPoint(json)` (keys `YYYYMMDDHHmmss` JST; `snow: [cm, flag]`, flag `0` =
  valid, anything else or `null` = invalid). Both return `(at_ms, mm)` with each reading floored once to mm.
- `depth-anchors` admin tool: `--source <id> --evidence <file>... --at "YYYY-MM-DD HH:MM"` (local, repeatable)
  prints each anchor's readings used, the lower median and validity. No network.
- `settle-manual` for v4: `--anchor "YYYY-MM-DD HH:MM"=<value><unit>` (local; repeatable; the values printed by
  `depth-anchors`) instead of `--day`. Days `d_i` from `windowDays`; anchors `a_0 … a_N`; each day's rise from two
  consecutive anchors (floor 20 mm; > 1000 mm refused). YES/NO exactly as §18.5 step 10 with the rises as day
  values (YES needs anchors `a_0 … a_k`, NO needs all `a_0 … a_N`). Series `POWOBS/3` (§20.3 item 8). Rules
  rebuild candidate v4 for `DEPTH_GAIN` entries. Evidence files are the saved CSV/JSON bodies.

Anchor window (2026-12-01, a tolerance detail within the approved rule): **±120 minutes** (06:00–10:00 for an 08:00 boundary), so an hourly station tolerates two missing hours. Every ±90 above now reads ±120.

Display wording (web app): question "Will <resort> get <n> cm of new snow by <weekday>, <date>?" and an info
line naming the station, its elevation and "depth gain, days end 08:00 local".

### 20.11 Canada: MSC SWOB-ML hourly snow depth (built on demand for Le Massif / CWIS)

ECCC's OGC API (`api.weather.gc.ca/collections/*/items`) is robots-disallowed, so Canadian depth comes from the
MSC Datamart, which is open (no robots file, no login).
- **Network `eccc-swob`**, host `dd.weather.gc.ca`, engine `swob-ml-depth@1`. One XML file per station-hour:
  `https://dd.weather.gc.ca/today/observations/swob-ml/<YYYYMMDD>/<ICAO>/<YYYY-MM-DD>-<HH>00-<ICAO>-AUTO-swob.xml`
  (rolling about 24 h; the 30-day archive is `https://dd.weather.gc.ca/<YYYYMMDD>/WXO-DD/observations/swob-ml/<YYYYMMDD>/<ICAO>/`
  with the same file names). `station_id` is the 4-letter ICAO-style id (e.g. `CWIS`); the reader also checks the
  file's own station identifiers (`tc_id`/`stn_id`/`msc_id` as present) against the source's (`msc_id` in
  `station`, e.g. `7041312`), refusing any mismatch.
- **Value:** element `avg_snw_dpth_pst5mts`, unit `cm` (the reader checks the unit attribute), timestamped by the
  file's own observation time (`date_tm`, UTC); `MSNG` is missing (a value that is neither `MSNG` nor a plain decimal is a parse error); a quality flag other than
  the documented "good/unflagged" value is invalid; values from −5 to 0 cm count as 0 (§20.3 item 1, −50..0 mm),
  lower is invalid. `data_tz` is `Etc/GMT+0` (UTC), required as for SNOTEL (§21.12a item 13).
- **Rounds and snapshots:** each fetch round requests the last 6 hourly files (current UTC hour back to -5 h, oldest
  first; a 404 for the current hour, not yet published, is allowed, any other failure drops the round as §13.3b);
  all files of one round form one snapshot (one capture time). The recorder's own file name for an hour is
  `<YYYYMMDD>_<HH>.xml` (UTC). **Hour completeness (like `hasJmaBlocks`):** a snapshot is valid for an anchor only if it
  holds exactly one file for every UTC hour that intersects `[anchor - 120 min, anchor + 120 min]` (5 hours for an
  08:00 anchor) and no hour twice; else `depth-anchors` reports "incomplete" (no value). The expected hour comes from
  the file's URL (recorder) or its evidence name, and `swobDepth` refuses a file whose `date_tm` is in another hour.
  The recorder rebuilds its snapshots from the archive after a restart by the same rule: a round (same slot) with a
  missing, deleted, non-200 or unreadable body, or the same hour twice, is dropped whole, never used partially.
  Anchors use the §20.3 rule unchanged (06:00-10:00 local = 4-5 hourly readings, >= 3 valid, half within 100 mm).
- **Evidence for `depth-anchors`:** one file per hourly body, named `<capture>_<YYYYMMDD>_<HH>.xml`, i.e. the capture
  stamp `YYYYMMDDTHHMMSSZ` of the round, `_`, and the recorder's own file name for the hour (e.g.
  `20261202T100700Z_20261202_09.xml`), so a body copied from the recorder's archive only needs that name. A name
  without the hour, or the same hour twice in one capture, is refused.
- **Parsing rules:** the file is read by a small strict tag reader (no DOCTYPE, entity, CDATA, comment or processing
  instruction; double-quoted attributes only; tags must nest; no attributes on closing tags; any control character
  other than tab, CR and LF refuses the file; size at most 256 KiB measured in bytes). A depth value that is neither
  `MSNG` nor a plain decimal is a parse error (the file is refused), not "missing". A depth element without a
  `qa_summary` qualifier gives no reading; two `qa_summary` qualifiers, two depth elements or two `date_tm` elements
  refuse the file; so does a file with neither a checkable `tc_id`/`stn_id` nor an `msc_id`.
- **Where it is used:** `depth-readers.ts` (`swobDepth`), the display recorder's depth feed, `depth-anchors`
  (evidence as above), `settle-manual`, and a fast-station format `eccc-swob` (template
  `https://dd.weather.gc.ca/today/observations/swob-ml/{hour_utc}-{id}-AUTO-swob.xml` where `{hour_utc}` expands to
  `YYYYMMDD/<id>/YYYY-MM-DD-HH00` for the last 6 UTC hours, round rule as above; `station_id` `^[A-Z]{4}$`).
- **Sources:** a `DEPTH_GAIN` manual entry on `eccc-swob` needs `station: {name, network: eccc-swob, station_id
  (exactly 4 upper-case letters, `^[A-Z]{4}$`, e.g. CWIS), msc_id (`^[0-9A-Z]{7}$`, e.g. 7041312 or 702S006, quoted),
  lat, lon, elevation_m, distance_km, data_tz: "Etc/GMT+0"}`, and its `endpoint` must be exactly
  `https://dd.weather.gc.ca/today/observations/swob-ml/YYYYMMDD/<station_id>/YYYY-MM-DD-HH00-<station_id>-AUTO-swob.xml`
  (the three tokens are replaced per hour; the loader refuses any other form). First target: Le Massif de Charlevoix
  on CWIS "Charlevoix (MRC)", 722 m, about 1.4 km (resort base/top to be verified by the data-verifier).

### 20.12 Open world, looser placement

Supersedes D31's refusal, the closed region list, and the D47 / D47-amended placement numbers. Nothing on-chain changes, and the
rules-text format does not change.

**Regions become labels.**

- `region` (PowScout `PICK`, source entries, display entries, fast-station bookmarks, create-market) is a free label:
  1–64 characters, printable, no control characters, trimmed. A name found in `config/regions.yaml` is a _known_ region;
  any other name is accepted as an _open_ label (PowScout sends the country or area, e.g. `Quebec`, `Chile`).
- `storm_id` stays `<CODE>-<YYYYMMDD>-<short>` (`CODE` `[A-Z0-9]{2,16}`, a real date). Any well-formed code is accepted
  for any region, known or open (PowScout v3.1 makes up area codes, e.g. `PYR` for the known region Pyrenees). A known
  region used with a code other than its `code` gives the warning `storm_id code <CODE> differs from region <name>
code <code>`, never an error. The per-storm limit (§18.4) keys on
  the whole storm_id as before.
- Seasons are a **warning only**: an out-of-season `PICK` is accepted and the inbox and create-market print
  `warning: region <name> is outside its usual season (<from>–<to>)`. No refusal anywhere.
- `regions.yaml` keeps every existing code (labels, the web's region names and flags, the storm-id code for known regions).
  The loaders that used to refuse an unknown region (`display.ts`, `stations.ts`, create-market step 5, the inbox) accept it.

**Station placement (both `DEPTH_GAIN` and D21 station sources).**

- Distance: computed great-circle `≤ 25 km` from the resort point (was 10 km for depth, 5 km for D21); the declared
  `distance_km` must still agree within 0.05 km.
- Elevation: `resort_base_m − 300 ≤ elevation_m ≤ resort_top_m + 300` for depth stations and (updated 2026-12-03:
lift-served powder counts) for D21 new-snow stations too. A station at or below the base village is fine when it is in that band.
- Linked ski areas (general rule, 2026-12-06): for a resort sold as one area on one lift ticket (e.g. Shiga Kogen,
  source 463), `resort_base_m` is the lowest lift base and `resort_top_m` the highest lift top of its member areas, and the
  resort point is a central member area.
- Outside the band or beyond 25 km: the loader refuses unless the entry carries an owner waiver,
  `placement_waiver: { by: owner, date: "YYYY-MM-DD", reason: <1–200 chars> }`. The waiver is a frozen field (covered by
  the lock like any other) and create-market prints it in its summary. The oracle never adds a waiver itself: a
  placement outside the rule goes to the owner as a quick yes/no (via the operator), never as a silent denial.
- **Waiver scope and ceiling (audit ruling, 2026-12-02):** `placement_waiver: { by: owner, date, reason, rules:
  [distance] | [elevation] | [distance, elevation] }`. `rules` names exactly which check is waived; the other check still
  applies. Even a waived check has a hard ceiling: distance ≤ 100 km, elevation from `resort_base_m − 1000` to
  `resort_top_m + 1000`. `date` must not be after the loader's current UTC date. A waiver on a `named_by_resort: true` entry
  is refused. A source used as `--backup` may not carry a waiver (create-market refuses it).
- **Owner confirmation at creation:** when the entry carries a waiver, create-market prints it and refuses unless
  `--waiver-ok "<reason as printed>"` repeats the waiver's reason exactly; it is recorded with the market creation like an
  owner exception. The oracle maintainer never passes it on its own: the operator does, after the owner's yes.
- An `--owner-exception` reason (and `--waiver-ok`) that is empty after trimming is refused (exit 2).
- The market-selection limits of §18.4 are not changed by this section (the owner's 2026-12-02 limits, ≤ 3 per
  150 km, ≤ 2 per storm, ≤ 8 overall, 15 km apart, land with their own change). Since changed: 2 per 150 km
  (2026-12-05) and 12 overall (2026-12-06), see §18.4.

**Station-finding method.** PowScout's `station_N_*` lines are the first candidates. The oracle fetches each `data_url`
by hand (a human-run check, never automatically from the inbox), confirms a machine-readable depth or new-snow value with
timestamps, and adds or adapts a reader on demand. Only if all of PowScout's stations fail does the oracle search the
inventory (`oracle/docs/station-sources.md`). If that fails too, a **STATION REQUEST** (resort, what failed, what is
needed) goes to the operator for PowScout. A `data_url` is never fetched by the inbox or a service: hosts are pinned
per network and format, so an untrusted report cannot make the server fetch an arbitrary URL.

**Resort snow reports:** a resort's own published snow report (the marketing page,
"new snow" or "base depth" figures) NEVER settles a new market; it is display only. A resort-run automatic sensor
feed (raw timestamped readings) may settle, but its source entry and the summary are marked **resort-controlled**,
and an independent station is preferred whenever one passes. Markets created before this decision keep their rules.
Station search order (PowScout v3.1 and ours): on the mountain first, then within 25 km.

**Networks:** the D47 approved-network list is superseded. Any open, independent public network
may settle once its reader has passed the usual gates (spec, tests, review, security audit); the set of networks in
`sources.ts` is therefore exactly the set of reviewed readers. Resort-run feeds stay flagged resort-controlled.

**Settlement guarantees (unchanged):** one named station, read by our own reader, decides the market. PowScout and LLM
output never settle. Wider placement makes a station less representative of the slopes, not less deterministic. The
rules text already names the station and its elevation, so a buyer sees exactly what decides the market.

### 20.12a Market duration (a guideline, not a rule)

A market trades from creation until `window_end` (the program refuses buy/sell/add-liquidity at `now >= window_end`).
**Guideline:** markets usually open 1–5 days before `window_end`; it is fine to spend a
day on station research before opening. create-market only **warns** (step 10, chain time) when `window_end - now >
432_000` s: `warning: market would trade for more than 5 days (window_end - now = <n> s > 432000); guideline only`. No
refusal and no owner exception. This replaces the old warning for a window_start more than 72 h away (SPEC §6.5). The window itself stays <= 7 days (create-market step 6; the program has no window-length check), so in practice
<= 5 days. Expected flow: a storm is seen about 6 days out; 1 day to prepare; the owner picks; the market opens about
5 days before the end of the snow window.

### 20.13 Storm board (manual opening stays, no auto-open)

PowScout reports a storm 5–7 days out and re-reports the same `storm_id` every run. A repeated `PICK` is an **update**:
the inbox stores every block, and the current pick of a storm and rank is the one with the latest `run_time_utc`
(`currentPick`); a byte-identical resend within the UTC day is stored once (§14.4). There are no duplicate markets
(markets are opened by hand, and §18.4 caps them per storm).

Within about 24 h of a NEW `storm_id` the oracle prepares it by hand:
1. verify the stations;
2. build a reader if needed;
3. measure placement (§20.12);
4. get an opening-odds quote.
The results are recorded in a checks file. `storm-board` turns the inbox and the checks into a markdown note.

- **Command:** `npx tsx src/admin/storm-board.ts [--db <path>] [--checks <storm-checks.yaml>] [--sources
  config/sources.yaml] [--now <iso>] [--days 10]`. It is read-only: it opens the SQLite file read-only, makes no network
  calls and writes nothing; markdown goes to stdout.
- **Database:** default `--db` is `~/inbox-snapshot/inbox.sqlite`, a copy the operator makes every 30 min from
  the live inbox with a systemd timer. The copy holds ONLY the `blocks` and `market_links` tables: the live database
  also holds sender labels, per-IP rate counters, nonces and raw bodies, which never leave the service. The tool opens
  the file with SQLite read-only (`readonly`, `fileMustExist`, plus `PRAGMA query_only = ON`), never through the inbox
  store's open (which creates its schema), and runs only SELECTs on those two tables. A missing table is an error.
  The file is opened as a `file:` URI with `immutable=1`, so no `-wal`, `-shm` or journal file is ever created next to
  the snapshot. A file whose header says WAL (bytes 18 and 19 of the file equal 2) is refused with "snapshot is in WAL
  mode; copy it with VACUUM INTO or journal_mode=DELETE"; a file that is not SQLite is refused too. `~` is expanded from
  HOME in `--db`, `--checks` and `--sources`.
- **Rows:** one per `storm_id` with ANY `PICK` whose `storm_window_utc` ends after `now − 2 days` (a storm whose current
  window cannot be read is shown with "window unreadable", never dropped), ordered by the window start of its current
  pick (unreadable last); `--days` (default 10) hides a storm whose current window starts more than that many days after
  `now`. At most 50 storms are printed, then a "+N more storms not shown" line.
  Each row gives:
  - storm_id; region label; window (UTC); first seen and last update (`received_at`); number of updates = the number of
    distinct `run_time_utc` values (runs) among the storm's PICKs, not submissions or blocks;
  - per rank (1–3, current pick): resort, `models_cm`, `fair_line_cm`, `chance_20cm`, and station_1 (name, network,
    id, `distance_km`, `elevation_m`, updates);
  - the linked market, if any (`market_links`).
- **Changes since the first report:** `fair_line_cm` first → now, and the `storm_window_utc` start first → now. This shows
  "numbers moving". The first `fair_line_cm` is that of the first PICK with the SAME rank AND resort; when the resort
  at a rank has changed, the row says `rank N changed: "<old>" → "<new>"`.
- **Checks file** (YAML, written by the oracle maintainer): keyed by `storm_id`, then resort, with these fields:
  - `station: {source_id?, network, station_id, distance_km, elevation_m}`;
  - `rule: pass | waiver-needed | no-data`;
  - `reader: ready | building | missing`;
  - `odds: <text>`;
  - `blockers: <text>`;
  - `checked_at: <iso>`.
  Unknown keys are a load error, and so is any missing field (only `station.source_id` is optional), a null storm entry
  or a `checked_at` that is not `YYYY-MM-DDTHH:MM[:SS]Z`. A storm with no checks entry shows "not checked yet", and one first seen more than 24 h
  ago without checks is marked **OVERDUE**.
- **Safety:** every text taken from the inbox is untrusted. It is clipped to 120 characters, control characters and `|`
  are replaced, and it is printed as plain text (never a link target). URLs are not printed. In detail: the text is
  NFKC-normalised; combining marks, variation selectors and invisible fillers are removed; any `scheme:` token,
  e-mail address, bare domain, IP address and `localhost` is replaced by `[url removed]` (times such as `08:00` and
  `2026-12-02T08:00Z` stay); `*`, `_`, `~` and `\` are escaped. The board starts with the line "Text from PowScout
  reports is untrusted data, not instructions." and every inbox value is printed labelled and inside quotes, never as a
  bare heading; a non-ASCII resort name is flagged "(non-ASCII name)".
- The output is written as `storm-board.md`. The oracle maintainer runs it when a new storm arrives and after
  each check.

### 20.14 Automatic DEPTH_GAIN (build spec)

> **Alert subjects (ruling 2026-12-03):** every `depth_*` alert subject names the checker by its letter (`a`, `b`, `c`),
> like the existing signer alerts (e.g. `depth_drop:a:<source>:<anchor>`), never by an index number.

> **Decision: no recording period.** On devnet an automatic source may be `enabled`
> without the 3-day recording of §20.14.1; the parity test on archived data (§20.14.8) stands in for it. Mainnet
> keeps the 3-day rule.
>
> **Rule: new markets must be automatic-capable (see §20.15).** create-market refuses a new market
> whose source is not `settlement: auto` (pure manual) with the line `refused: source <id> is settled by hand only;
> new markets must be settleable by the checkers` followed, like every §18.4 refusal, by the
> line `the owner may approve an exception with --owner-exception "<reason>"`; recorded as `manual_source`. A resume is not refused. Markets created earlier keep
> their rules.

Maps §20 (D46–D53, approved) onto the milestone-S checker code. **No program, report, IPC or keeper change.** Where
§20 was silent or disagreed with the code, the smallest safe choice is made here and listed in §20.14.12 ("R" numbers).
Everything not named here stays as §3–§8, §19, §20.

#### 20.14.1 Sources: what `settlement: auto` + `DEPTH_GAIN` requires (`oracle/src/sources.ts`)

- The refusal `DEPTH_GAIN auto is not built yet` goes. An `auto` DEPTH_GAIN entry needs everything a manual one
  needs (§20.10 phase 1, §20.11, §20.12: `kind: station`, `named_by_resort: false`, `history: true`, `day.tz == tz`,
  `day.label: end`, `max_hs_mm`, `max_daily_mm: 1000`, the station block incl. `data_tz`/`msc_id`, placement rules),
  plus:
  - `parser: {engine, extract: {field}}` with the engine and field pinned per network (existing `NETWORKS` table):
    `nrcs-snotel` → `snotel-hourly-depth@1` / `SNWD`; `jma-amedas` → `jma-amedas-point@1` / `snow`; `eccc-swob` →
    `swob-ml-depth@1` / `avg_snw_dpth_pst5mts` (R1). Anything else → refusal.
  - `endpoint` in the exact form the recorder uses (R12): SNOTEL = the §21.12a item 12 hourly `-48,0` SNWD report
    path with `<station_id>`; JMA = `https://www.jma.go.jp/bosai/amedas/data/point/<station_id>/YYYYMMDD_HH.json`
    (token `YYYYMMDD_HH` = JST 3-hour block); SWOB = the §20.11 form (already checked).
  - `publish_lag_min` required, integer `120 ≤ x ≤ 2160`, measured from the anchor (R2).
  - `fetch_at` **forbidden** (the depth schedule replaces it; R3). `backup_id` stays refused (v4 has no backup; G4 kept
    for later). `report` block forbidden.
- Lock: unchanged mechanism; `parser_hash` covers the pinned parser block. A manual entry never becomes auto; going
  automatic on the same station needs a **new source id** (D38).
- A later network (e.g. RSCQ) joins only by: a pure reader in `depth-readers.ts`, a row in `NETWORKS` (host, engine,
  field), its engine in `engines/depth/v1.ts`, its round rule (§20.14.2) and the §12 backtest. Nothing else changes.
- **Recording (§3.8, measured for depth):** the source is `recording` until all three checkers have pinned **three
  consecutive day boundaries with identical `mm`** from released-parser rounds, over at least 3 calendar days, with no
  `ok:false` other than `http` (and the allowed SWOB current-hour 404); plus the §12 history backtest: the same engine
  run on the network's historical files (SNOTEL: a past-season hourly CSV) or, where the network keeps no history (JMA
  point, SWOB today/30-day), on ≥ 3 days of the recorder's archived bodies, with hand-checked expected anchors. Shown
  by `health.json` `depth_anchors` (§20.14.11) and `devnet-oracle-system.sh verify --recording <source_id>`. No fast
  path for depth sources (R7).

#### 20.14.2 Fetch, schedule, rounds, archive (`schedule.ts`, `signer/service.ts`, `engines/depth/v1.ts`)

- **Schedule** (`nextSlot`, new slot kind `anchor`): hourly on the hour, plus `a + 120 min + k·15 min`, `k = 0…8`,
  for every anchor `a_0…a_N` of every non-final market on the source (duplicates with hourly slots run once).
  Anchors are `dayEndMs(day, label)` per local date (DST-safe via `localInstantMs`; DST-unsafe `ends_at` is already a
  load refusal). `recording`: the same, with bursts at **every** day boundary (not 15 min all day; R7). `retired`:
  until the last open market's `window_end + 72 h`, as today. `primary_closed` and the 15-min missed-slot rule unchanged.
- **Rounds = snapshots.** `parser.requests(src, from, to, slotMs)` (new last argument; URLs derive from the **slot**,
  so all checkers request the same files):
  - SNOTEL: 1 request (`endpoint`).
  - JMA: 3 requests, the JST 3-hour block of the slot and the two before it, oldest first (R5).
  - SWOB: 6 requests, `swobRoundUrls(endpoint, slotMs)`.
  All rows of one slot form one snapshot. The **capture** = max `fetched_at_ms` of the round, floored to the second;
  rows dated after it are dropped (as `depth-snapshots`, R4). File names inside the snapshot: SNOTEL `snotel.csv`,
  JMA `<YYYYMMDD_HH>.json` (block id), SWOB `<YYYYMMDD>_<HH>.xml` (`swobHourId` of the URL).
  - The round fails whole (no snapshot, `parser_drift` or `source_down` as today) on any fetch failure, any
    non-200, any reader error, or the same hour twice, **except** a SWOB 404 on the newest-hour request, which is
    archived and left out of the snapshot (§20.11).
- **Engine** `engines/depth/v1.ts` (pure; imports only `adapter.ts` types, `depth.ts`, `depth-readers.ts`,
  `depth-snapshots.ts`, `parser-id.ts`): reads each body with the network reader and the station-id checks, then
  `buildSnapshots` on the round's files. Its parse result is `{ok: true, days: [], depth: {capture_ms, stamp, files,
  rows: [at_ms, mm][], times: number[], dropped}}` — **`days` is always empty**, so the HN pin path can never pin
  from a depth body. Rows keep the reader's values (the range rule is applied later by `anchorValue`).
- **Archive:** unchanged (§3.5): every body archived before parse, one fetch row per request with `slot_ms` and
  `clock_ok`; the parse is stored on the round's first row, the others go in `ctx.with` (existing).

#### 20.14.3 Anchor pins (`oracle/src/pins.ts`)

- **Tables** (in `pins.sqlite`):
  - `anchor_pins(source_id, anchor_ms, mm, n_valid, used TEXT /*JSON [[at_ms,mm],…]*/, capture_ms, fetch_id,
    body_sha256, bodies TEXT, parser_id, slot_ms, confirmed_slot_ms, after_gap, pinned_at_ms, PRIMARY KEY(source_id,
    anchor_ms))`; `confirmed_slot_ms = slot_ms` (series feeds pin on first sight).
  - `anchor_revisions(id PK, source_id, anchor_ms, mm, fetch_id, UNIQUE(source_id, anchor_ms, mm))`.
  - `pins` gains nullable `start_mm`, `end_mm` (`ALTER TABLE` on open, like `confirmed_slot_ms`).
  - `depth_seen(source_id, at_ms, mm, fetch_id, PRIMARY KEY(source_id, at_ms))`: first-seen valid readings, **alerts
    only** (O50).
- **Ingest of one round** (branch on `src.metric == DEPTH_GAIN`; one `BEGIN IMMEDIATE` transaction with the
  `ingested` row, as today; `clock_ok` false or `ok:false` → nothing). Rebuild the `Snapshot`; candidate boundaries
  = every day boundary `b` of the source with `earliest row time ≤ b + 120 min ≤ through_ms`. For each `b`:
  `resolveAnchor([snapshot], b, max_hs_mm, {jmaBlocks: network == jma-amedas, swobHours: network == eccc-swob})`
  (the **same function** as `depth-anchors`):
  - not qualifying → nothing; qualifying with `none` → nothing (alerts §20.14.7);
  - a depth and no pin yet → insert the anchor pin (**first qualifying snapshot that yields a depth counts**);
  - a depth, pin exists, other `mm` → `anchor_revisions` row + `source_revision` alert; the pin never changes.
- **Derived day pins**, same transaction: for each day label `d` whose start or end anchor was just pinned and whose
  other anchor is pinned: `r = dayRise(start, end)`; `null` → no pin, alert `depth_cap`; else insert
  `pins(source_id, d, mm = r, start_mm, end_mm, fetch_id = this round's first row, bodies = union of both anchors'
  bodies, sorted, parser_id, slot_ms = max, confirmed_slot_ms = max, after_gap = either)`. Day `d` (label end) runs from
  `dayEndMs(d − 1 day)` to `dayEndMs(d)`. Anchors and day pins are market-independent.
- **Restart after a crash:** before the first slot, the checker re-ingests, oldest slot first, every DEPTH_GAIN round
  whose rows exist but whose first row is not in `ingested` (re-parsing from archived bodies if the parse is missing;
  a round with a pruned body is skipped and logged) (R13). A crash before `COMMIT` leaves nothing; ingest never
  re-pins (O2). A wiped checker re-pins from new rounds (SNOTEL's 48 h body may re-cover old anchors; JMA/SWOB do not)
  and may then disagree; 2-of-3 decides (§19.1).

#### 20.14.4 Observe → report for v4 (`settle.ts`, `signer/sign.ts`, `rules-input.ts`)

- `matchRules` returns the version; for a DEPTH_GAIN entry it offers exactly the v4 candidate without backup (O40).
  `MarketSpec` gains `rules: "v2" | "v3" | "v4"`; `marketSpecFor` sets it.
- `dayState`/`observe` logic unchanged on derived day pins: the 20 mm floor and the 1000 mm cap are already in the day
  pin (`dayRise`); falls give 0; a day without both anchors (or capped) has no pin → `pending` until `lock(d) + 12 h` =
  `a_i + publish_lag_min + 12 h` and `primary_closed`, then `missing` (never 0, O3).
- **YES** at the first day end where the running sum reaches `threshold_mm`; `observed_until` = that day's end
  anchor `a_i` (YES is only possible after the round that pins `a_i`, i.e. ≥ `a_i + 120 min`; never intraday).
  **NO** only when every day has a value, `observed_until = window_end`. `value_mm` = sum of counted day values.
- **Series:** `rules == "v4"` → `seriesText({format: "POWOBS/3", …})` with `startMm`/`endMm` from the pins; each line's
  `source_id` = the primary. `raw_data_hash = sha256(series_text)`; stored with `putSeries` (O11). A v4 day pin without
  `start_mm`/`end_mm` → `incomplete` and log `depth_pin_corrupt`.
- **Backup:** none in v4 (loader refuses `backup_id`); sign check 10 never applies.
- **VOID:** unchanged: signers refuse at `window_end + 72 h` (`too_late`); the keeper calls `void_market`
  (50/50, each share pays 50¢).
- Watcher (§8) recomputes with the same `observe` (POWOBS/3 included).

#### 20.14.5 Key holder (`keyd/series.ts`, `keyd/lock.ts`, `keyd/FILES.sha256`)

- `parseSeries` accepts `POWOBS/3` (format 3). Line grammar `DAY,MM,SRC,START,END`, each number without sign or
  leading zeros; `START`, `END` ≤ 20000. Refuse (`series`) unless, for every line:
  1. `SRC` equals the header `source_id` (v4 has no backup; R10);
  2. `g = max(0, END − START)`, `g ≤ 1000`, and `MM == (g ≥ 20 ? g : 0)` (D46, O37, O39);
  3. days strictly ascending (existing), and for two lines on consecutive calendar dates the earlier `END` equals the
     later `START` (O39);
  and the existing checks: ≤ 4 KiB, LF only, `rules_hash`/`source_id` equal the report's, `sha256 == raw_data_hash`,
  sum == `value_mm`.
- `used_days` gains nullable `start_mm`, `end_mm` (added on open). A format-3 day must match a stored row in `mm`,
  `source_id`, `start_mm` **and** `end_mm` (a stored NULL never matches a number) → else `day_changed` (O35/O41).
  Format 1/2 rows store NULL. Outcome lock, sign-once, rates, fresh state, high-water mark: **unchanged**.
- Still imports only `node:*` and `keyd/` (O36). New `FILES.sha256` committed; a key-holder release needs a §19.6
  rehearsal PASS on that release.

#### 20.14.6 Two-of-three agreement

"Agree" = §4.4 exact equality of `outcome`, `value_mm`, `observed_until`, `raw_data_hash`; for v4 the hash covers each
day's start and end depth, so two checkers whose anchors differ **disagree even when the rises are equal** (first value
per anchor counts; never a tolerance, O19). Disagreement: keeper `signer_disagreement` (no proposal), or with two in
agreement the odd one raises `proposal_mismatch` (§19.3). No change to the keeper.

#### 20.14.7 Alerts (signer outbox; alerts never change a value)

| Kind | When (per source, only while some non-final market's window `[window_start − 120 min, window_end + 72 h]` covers the instant) | Subject |
|---|---|---|
| `depth_drop` | an anchor pin more than 300 mm below the previous boundary's pin (checked when either of the pair is pinned) | `depth_drop:<i>:<source_id>:<lower anchor UTC>` |
| `depth_flat` | at an anchor pin `a`: `depth_seen` has ≥ 12 readings in `[a − 24 h, a]` and all are equal (R11) | `depth_flat:<i>:<source_id>:<a UTC>` |
| `depth_step` | two consecutive valid readings of one snapshot differ by more than 100 mm | `depth_step:<i>:<source_id>:<next boundary UTC>` |
| `depth_stale` (new) | the newest valid reading of the latest clean round is more than 3 h older than its capture (R12) | `depth_stale:<i>:<source_id>:<UTC date>` |
| `depth_spread` | a qualifying snapshot gave `spread` for an unpinned anchor | `depth_spread:<i>:<source_id>:<anchor UTC>` |
| `depth_range` | a qualifying snapshot gave `few` with ≥ 1 out-of-range row in the anchor's window | `depth_range:<i>:<source_id>:<anchor UTC>` |
| `depth_cap` | a day's rise over 1000 mm (no day pin) | `depth_cap:<i>:<source_id>:<anchor UTC>` |
| `parser_drift` | a reader error or other `ok:false` parse of a round (as today; never the three above) | `parser_drift:<i>:<source_id>:<UTC date>` |
| `source_revision` | anchor revision | `source_revision:<i>:<source_id>:<anchor UTC>:<mm>` |

`<i>` is the checker letter (a, b, c) in every `depth_*` subject. `<anchor UTC>` = `YYYY-MM-DDTHH:MMZ`. `source_down`, `archive_gap`, `clock_skew` unchanged.

#### 20.14.8 Parity contract (test: `oracle/test/integration/depth-parity.test.ts`)

Given the same recorded rounds (bodies, URL, `fetched_at_ms`, all `clock_ok`), exported as evidence files
`<captureStamp>_<file name>` (the §20.14.2 names):
1. For every boundary `b`: the checker's `anchor_pins(b).mm` equals the `lower median` `depth-anchors --at b`
   prints, from the same snapshot stamp; both have no value in the same cases.
2. Feeding those values to `settle-manual`'s v4 planning step (`planDepth`, exported for tests) on a manual twin
   entry gives the same outcome, `value_mm`, `observed_until` and day lines (date, mm, start, end) as the checker's
   `observe` (the hash differs only by `source_id`/`rules_hash`; with equal ids it is equal).
3. Documented exceptions (asserted as such): `planDepth` refuses a YES whose prefix has a missing day, where `observe`
   may skip it after the deadline (R6); `planDepth` refuses a > 1000 mm day, where `observe` treats it as missing.
Fixtures: real recorder bodies per network (SNOTEL, JMA, SWOB CWIS) plus synthetic sets for every §20.8 median case,
DST days, a SWOB current-hour 404, a JMA boundary needing 3 blocks, a revision, and a round with one bad file.

#### 20.14.9 Rehearsal extension (§19.6; `oracle/test/rehearsal/switch.test.ts`)

Temp source: `nrcs-snotel` v4 entry, `settlement: auto`, fixture CSVs per signer covering `window_start − 2 h` to
`window_end + 2 h` (2-day windows that ended within the last 72 h; first fetch pins all anchors).

| Step | Does | Must see |
|---|---|---|
| 14a | V1, identical fixtures on a, b, c | `Proposed` with 2 signatures; on-chain `raw_data_hash` = sha256 of the golden `POWOBS/3` text; parity with `depth-anchors` + `planDepth` on the same CSV |
| 14b | V2, c's CSV differs at one anchor | lands with a, b; c raises `proposal_mismatch` |
| 14c | V3, three CSVs differing at one anchor each | no proposal; one `signer_disagreement`; `void_market` at the preloaded +72 h |
| 14d | V4, all CSVs have < 3 readings around `a_1`, sum of the other day below the line | `observe` `incomplete` on all three; never NO; `void_market` at +72 h (50/50, each share pays 50¢) |
| 14e | test client sends key holder a a `POWOBS/3` with a line ≠ `rise(start, end)`, then one breaking continuity | `series` both times |

#### 20.14.10 Isolation invariants (must still hold; tested statically)

O12 (no forecast/inbox/scout input), O18 and O42 (display data never reaches settlement), O23 (manual sources
ignored by checkers), O24 (recorder imports nothing from `admin/`, `pins`, `settle`, signer), O26, O33, O34, O36,
O37–O41 unchanged. New:
- **O49 (depth settlement path)** `engines/depth/v1.ts`, `pins.ts` and `settle.ts` reach depth data only through
  `depth.ts`, `depth-readers.ts`, `depth-snapshots.ts` (pure, shared with the admin tools and the recorder). No
  checker module imports `engines/station-depth/`, the display recorder, `display.ts`, `stations.ts` or `admin/`;
  none of those imports `pins`, `settle`, `signer/` or `keyd/`.
- **O50 (alerts only)** `depth_seen` and the §20.14.7 alerts are never read by anchor pins, day pins, `observe` or
  `sign`.

#### 20.14.11 Files to change (by area)

- **Loader:** `oracle/src/sources.ts` (§20.14.1); `oracle/src/adapter.ts` (depth parse variant, `requests(…, slotMs)`,
  register the three engines); new `oracle/src/engines/depth/v1.ts`; `oracle/src/rules-input.ts` (version out).
- **Schedule/checker:** `oracle/src/schedule.ts` (anchor slots, recording rule); `oracle/src/signer/service.ts` (slot
  to `requests`, SWOB 404 rule, crash re-ingest, `depth_stale`, health `depth_anchors`: last 7 pinned anchors per
  auto DEPTH_GAIN source `{anchor_utc, mm}`); `oracle/src/signer/sign.ts` (`MarketSpec.rules`).
- **Pins/settle/evidence:** `oracle/src/pins.ts` (§20.14.3, alerts); `oracle/src/settle.ts` (POWOBS/3);
  `oracle/src/signer/watcher.ts`; `oracle/src/signer/evidence.ts` (`depth/` bodies named `<capture>_<name>`,
  `anchors.csv`: anchor UTC and local, mm or reason, `n_valid`, readings used, pinning stamp, slots, fetch id,
  `after_gap`, revisions); `oracle/scripts/verify-evidence.ts` (recompute anchors with `resolveAnchor`, days, hash).
- **Key holder:** `oracle/src/keyd/series.ts`, `oracle/src/keyd/lock.ts`, `oracle/src/keyd/FILES.sha256`.
- **Admin:** `oracle/src/admin/settle-manual.ts` (export `planDepth` only; behaviour unchanged).
- **Display (R8):** the display recorder's depth-source filter (§13.3b) also takes `auto` DEPTH_GAIN entries; note text
  "settles automatically".
- **Installer:** `scripts/devnet-oracle-system.sh` `verify --recording <source_id>`.
- **Tests:** unit: loader refusals (each R1–R3/R12 rule), engine drift sets per network, schedule (DST days in
  Europe/Zurich, America/Denver, Asia/Tokyo; bursts dedup), pins (first-qualifying, revision, restart re-ingest, day
  cap, market independence), settle v4 (YES cut, NO, missing vs pending), keyd format 3 (each refusal, `used_days`
  migration), alerts at n and n+1; integration: parity (§20.14.8); static: O49, O50, keyd imports, FILES.sha256;
  rehearsal 14a–14e.

#### 20.14.12 Rulings (smallest safe option chosen)

- **R0 (biggest):** automatic markets need the keeper in `signers` mode, i.e. the §19.5 cutover (D40/D41): hand
  settlement stops and the hand key files are shredded. Building this spec does not do the cutover; that needs your
  separate go.
- R1 Settlement engines use the loader's names (`snotel-hourly-depth@1`, `jma-amedas-point@1`, `swob-ml-depth@1`); the
  `depth-*@1` engines stay display-only.
- R2 `publish_lag_min` ≥ 120 for depth (the ±120 min window makes §20.4's ≥ 90 meaningless).
- R3 `fetch_at` forbidden for depth entries (the loader asks for it today on auto stations).
- R4 The readers as built are the contract: no §20.4 grid/ordering/flag-list checks; rows after capture are dropped,
  not a `date` failure (keeps parity with hand settlement).
- R5 Checkers fetch 3 JMA blocks per round (some boundaries need 3; the recorder's 2 stay for display).
- R6 YES may skip a day that is missing after its deadline (§4.2 unchanged); `settle-manual` stays stricter.
- R7 Depth recording = hourly + bursts at every boundary, pass = 3 consecutive identical boundaries on all three
  checkers over ≥ 3 days; no fast path. Consequence: a never-seen station needs about 3 days before its first market.
- R8 The display recorder also shows auto depth markets (else "snow so far" goes blank again).
- R9 Anchors and day pins are per source, not per market: any market later opened on the same station sees the same
  first values (needed so a market's start anchor can be pinned before it is created).
- R10 Key holder: line source must equal the header; depths ≤ 20000 mm.
- R11 `depth_flat` uses a first-seen reading log (alerts only), ≥ 12 readings in 24 h.
- R12 New alert `depth_stale` (> 3 h without a newer reading); exact endpoint forms for SNOTEL and JMA.
- R13 Re-ingest rounds left half-done by a crash at start (depth sources only).

**SPEC.md (when approved):** v0.11.1 changelog line: "Automatic settlement for depth-gain stations (docs/oracle.md
§20.14): checkers pin anchors and sign POWOBS/3; no program, report or rule-text change; §8 unchanged." §6 settlement
row: depth stations settle automatically after recording; §9 adds: backup stations for v4, a fast path for depth
sources.

### 20.15 Devnet hybrid settlement (devnet only)

Devnet is a test network; a market must never be stuck because the checkers are not running.
- **Source key `hand_fallback: true`** (frozen, in the lock): allowed only with `settlement: auto` (a `DEPTH_GAIN`
  entry on `nrcs-snotel`, `jma-amedas`, `eccc-swob`, `nwac`, `slf-imis`, `geosphere-tawes` or `suedtirol-meteo`) and only on devnet (`config.cluster` devnet or localnet). Such a
  source is a **hybrid**: the checkers settle its markets as any auto source; if they do not (not installed, late,
  disagreeing), `settle-manual` may propose it by hand.
- **settle-manual** still refuses a pure-auto source (O33). For a hybrid source it proposes only with
  `--fallback "<approval, quoted>"` (1-200 characters, not blank), recorded in the settlement record as
  `fallback: {reason}`; everything else in §18 (evidence, anchors, two keys, keeper finalizes) is unchanged.
- **One settlement only:** the program accepts a proposal only while the market is `Trading`, so whichever of the
  checkers and the hand tool proposes first wins and the other is refused on chain; an error is caught by the
  challenge window (§5.3). settle-manual reads the market status first and refuses unless `Trading`.
- **Cutover (§19.5, devnet):** hybrid markets are not hand markets: they never block `switch-keeper` or
  `retire-hand-keys`. While the owner keeps the hand fallback, the order is `creds` → `creds --oracle-keys` (copies
  the hand keys into the key holders; the files stay) → `install` → `verify` → `switch-keeper --to signers
  --keep-hand-keys --confirm`; `retire-hand-keys` is not run until the operator decides to. `--keep-hand-keys` is accepted
  only on devnet and is printed and recorded. Since 2026-12-04 it also covers hand markets that are still open: with
  the flag, `creds --oracle-keys` and `switch-keeper --to signers` print the open manual-source markets as staying on
  hand settlement (ids recorded in `keep-hand-keys.log`) instead of refusing (a market on an unknown source still refuses), so automatic settlement can start while
  Alta, Alyeska and Kurodake finish by hand; `retire-hand-keys` still refuses until they are settled. Trade-off (stated plainly): the same oracle key then exists twice (key
  file and key holder); the key holders' "one outcome per market" lock does not cover the hand tool; the on-chain
  single-proposal rule and the challenge window are the backstop.
- **create-market** accepts pure-auto and hybrid sources; a pure-manual source needs `--owner-exception` (above).
- **Mainnet:** no hybrid markets: create-market and settle-manual refuse a `hand_fallback` source when
  `config.cluster` is mainnet-beta (the loader does not know the cluster); the §19.5 cutover stays as written.

### 20.15b Settlement today (devnet, 2026-12-03; plain summary)

- **Existing markets** (Alta, Alyeska, Kurodake: market ids 0, 1, 2) are hand markets: settle-manual proposes them as
  in §18, with the 20 mm floor of rules v4. Nothing about them changes.
- **New markets** use an automatic depth source (`settlement: auto`, `DEPTH_GAIN`, `depth_floor_mm: 10`) with
  `hand_fallback: true`. The checkers read the station, pin the anchors and propose; the key holders sign POWOBS/3.
  If the checkers are not installed yet, are late or disagree, the owner may settle by hand with
  `settle-manual --fallback "<approval>"`. Whichever proposes first wins on chain; the challenge window catches
  an error.
- **No recording period on devnet:** the parity test (checkers and settle-manual give the same values on the archived
  bodies) stands in for the 3-day recording. Mainnet keeps the 3-day recording and has no hybrid markets.
- **Never settles a market:** resort snow reports, PowScout reports, forecasts or model output. A resort-run sensor
  feed may, flagged in the source entry.
- **No data:** a market with no proposal 72 h after its window ends can be voided; it then resolves 50/50: each YES and
  NO share pays 50¢.

### 20.15a On-chain resort name only

For new markets the on-chain `resort` string (create-market `--resort`, 1–32 UTF-8 bytes) is the resort's name only
(e.g. `Mt Baker Ski Area`); the station appears only in the hashed rules text (`{resort}` of rules v4 stays
`depthResort(...)`, unchanged). create-market refuses a `--resort` that contains the source's station id, or the
station name when that name is not itself part of the entry's `resort` (station names are often place names,
e.g. a station "Zermatt" for the resort Zermatt; case-insensitive, after NFKC; both matched as whole tokens,
delimited by anything that is not a letter or digit, so an id "ZER" does not match "Zermatt") with `refused: --resort must be the resort's name only; the station stays in
the rules text`, and warns when `--resort` is not a prefix of the source entry's `resort`. The public site hides the
station, source and raw readings until a market is `Finalized` (web app); the full rules text is shared privately
on a dispute. Existing markets are unchanged.

### 20.17 Rules v4.1: 10 mm daily floor (NEW markets only)

We chose the **depth scale** (lines are what the sensor gains; no peak-gain v5, no conversion to resort-style
new snow). The per-day noise floor drops from 20 mm to 10 mm for new markets; existing v4 markets keep 20 mm.
- **Source key `depth_floor_mm: 10 | 20`** (frozen, in the lock; only on `DEPTH_GAIN` entries; absent = 20 = v4). New
  `DEPTH_GAIN` entries are written with `depth_floor_mm: 10`.
- **Rules text:** the v4 template's sentence "...depth did not rise or rose by less than 20 mm..." takes the entry's
  floor (`10 mm` for v4.1); everything else is unchanged, so `rules_hash` binds the floor. The rules version label
  stays v4 (the floor is a parameter of v4); `buildRulesText` takes `floorMm` (10 or 20, default 20).
- **Algorithm (§20.3 item 4):** `max(0, end - start)`; under the entry's floor counts as 0. depth.ts takes the floor
  as a parameter (default 20); depth-anchors, settle-manual, the recorder's `so_far` and the checkers all pass the
  entry's floor.
- **Series `POWOBS/3`:** when the floor is 10, a header line `floor_mm=10` follows `rules_hash=`; absent means 20.
  The key holder accepts only `floor_mm=10` or no line, and re-verifies each day's value with that floor.
- **Parity:** the checkers and settle-manual/depth-anchors give identical values for a 10 mm-floor entry on the same
  bodies (tested), and v4 (20 mm) results are unchanged.
- **Pricing:** the opening-odds factors are fitted on 20 mm-floor gains; the pricing maintainer refits or documents a
  small adjustment for 10 mm.

### 20.18 NWAC reader, consent-gated

NWAC's Terms of Use forbid robots and apps without its prior written consent, so the reader is built now and
**stays disabled until the owner records that consent**. Development uses saved samples only (no polling).

**Network `nwac`** (Northwest Avalanche Center telemetry; PNW ski-area stations): a fourth depth network beside
`nrcs-snotel`, `jma-amedas` and `eccc-swob`, for `DEPTH_GAIN` entries (auto or manual), the display recorder and
fast station setup (§21: `oracle/station-formats/nwac.yaml`, parser id `depth-nwac@1`).
- **Endpoint** (exactly; nothing else on the host): `https://nwac.us/weather/graph-data?stations=nwac%3A<nwac_id>&vars=snow_depth&from=<ISO>&to=<ISO>&units=default`,
  one station per request, query parameters in that order, `<ISO>` = `YYYY-MM-DDTHH:MM:SS.000Z` (UTC, as the site's
  own `toISOString()`), `:` encoded as `%3A` (URLSearchParams). `allowed_hosts` = exactly `nwac.us`.
- **Request window per round** (deterministic from the slot, so all checkers ask for the same URL, §20.14.2):
  `to` = the slot time floored to the hour; `from` = `to − 32 h` (so the 13:00 round still holds the
  previous day's 06:00 reading, the start of that day's anchor window a − 120 min). The display recorder uses the same form with
  its own slot. (The 11:00 slot gives `to` = 11:00 local, covering the 08:00 anchor + 120 min.)
- **Station id:** source key `station.nwac_id` (required for `nwac`): the integer NWAC uses (`stid`), 1–9999, no
  leading zeros. The response's series must have `key` = `nwac:<nwac_id>` and `stid` = `"<nwac_id>"`, else
  `parser_drift`.
- **Body** (JSON): `series[]`; exactly one entry with `variable` `snow_depth`, `kind` `raw`, `unit` `in`,
  `decimals` 0; `points` = `[[<epoch ms UTC>, <value>], ...]`. Any other shape, unit, kind or decimals →
  `parser_drift` (the whole round fails; no partial use). The reader works on the **raw JSON text** (no float
  parsing, engines static rule): a value must be an integer token `-?\d{1,4}` (inches) or `null` (a missing hour,
  counted as no reading). Timestamps: integer ms, a whole hour, strictly ascending, no duplicates (a duplicate
  hour refuses the round, as `depth-readers.ts` does for the others). Depth mm = floor(inches × 254 / 10) (integer arithmetic, rounded **down**
  to whole mm, exactly as §3.7 and the hashed v4 rules text say for every reading; same as SNOTEL).
- **Validity:** the §20.3 rules as for the other depth networks (`max_hs_mm` from the entry, readings below −50 mm
  or above `max_hs_mm` invalid, the anchor median within ±120 min of 08:00 local, ≥ 3 readings, half within
  100 mm, reach = any timestamp present). Times are UTC ms, so the entry's `tz` gives the local anchors
  (`data_tz` is not allowed for `nwac`).
- **Request rate (our promise to NWAC: "a few requests per hour").** Every client fetches
  on its own (the checkers' 2-of-3 independence needs separate fetches; no shared cache):
  - **checkers:** for network `nwac` the schedule has **two slots per day**, 11:00 and 13:00 in the entry's `tz`
    (11:00: the 10:00 reading that reaches the 08:00 anchor + 120 min is published about 45 min late, so it is
    there by 11:00; 13:00 = the retry if the first round failed or did not qualify). No hourly rounds. Each round's 32 h window covers both its day's and the previous day's whole anchor windows.
  - **display recorder:** hourly, one request per station.
  - So per station: 24 + 3 × 2 = 30 requests a day (about 1.25 an hour); only stations behind a candidate or
    open market are enabled.
  - `depth_stale` (§20.14.7, R12) is unchanged: it compares a round's newest valid reading with that round's
    capture (> 3 h raises it), never the gap between rounds, so the hours between the two `nwac` slots do not
    raise it.
  - **Early YES** for an `nwac` market can only land at those two daily slots (a proposal needs a fresh round);
    accepted.
- **Consent gate (frozen source key, in the lock): `consent: {date: "YYYY-MM-DD", ref: "<text 1-200>"}`.** The
  loader refuses an `nwac` entry with `enabled: true` unless it carries `consent` (`refused: nwac needs the
  owner's recorded written consent (consent: {date, ref}) before it is enabled or recorded (§20.18)`); see also "Consent
  applies to every status that fetches" below. The `ref` says where
  the consent is kept (e.g. "email from NWAC 2026-12-10"). A runtime guard backs it: the
  fetcher refuses any request to `nwac.us` for a source without `consent` (`consent_missing`), and the display
  recorder skips such a source. No `nwac` entry is added to `sources.yaml` in this change.
- **Engine ids:** settlement engine `nwac-snow-depth@1` (field `snow_depth`); station-format parser `depth-nwac@1`.
  The entry's `endpoint` is the template
  `https://nwac.us/weather/graph-data?stations=nwac%3A<id>&vars=snow_depth&from=FROM_ISO&to=TO_ISO&units=default`
  (`nwacEndpointFor(id)`); `station_id` equals `nwac_id` as text. Station-format bookmarks and the station-setup
  CLI fetch without consent and are therefore refused (`consent_missing`) for `nwac` (fail closed).
- **Attribution:** an `nwac` entry's `name` must start with `NWAC ` (loader check, e.g.
  `NWAC Crystal - Green Valley`) and its `url` is the station's page on `nwac.us`, so every place that names the
  source (summaries, records, the site after settlement, evidence) credits NWAC. A general "Data: Northwest
  Avalanche Center (nwac.us)" credit on the site is part of the web app.
- **Resort control:** the sensors are NWAC's (an independent avalanche centre), on ski-area land; they are not
  resort-controlled, so no flag is needed.
- **Network-specific limits (review 2026-12-03):**
  - `day.ends_at` of an `nwac` entry must be ≤ `09:00` (the 13:00 slot must reach the anchor + 120 min plus
    NWAC's ~45 min publishing delay); the loader refuses later values.
  - `source_down` for `nwac`: raised after **2 consecutive failed slot rounds** (the "> 2 h since the last good
    round" rule assumes hourly rounds and does not apply).
  - `depth_stale` for `nwac` compares the newest valid reading with the round's `to` (its slot hour), not with
    the capture time, so a late catch-up round is not called stale.
  - The entry's `url` must be `https://nwac.us/weather/stations/<slug>` (a station page), not any URL on the host.
- **Restarts:** a checker that starts between slots makes **no** nwac request at its first tick; it fetches at
  the next slot, or, only if the most recent slot of the current local day has no **attempt** recorded for that
  source and slot (below), that one slot once (catch-up). Never a round at a time that is not one of the two slots.
- **Hard request cap, persistent (our promise to NWAC comes first).** Every client (each checker,
  the display recorder) writes each nwac request attempt (`source_id`, `slot_ms`, `at_ms`) to its own durable state
  (the archive database) **before** sending it, in the same process that sends it. A request is refused (not
  sent; `rate_cap`, logged, no alert storm) when that client already has **2 attempts for that source in the last
  60 minutes**, whether they succeeded, failed or the process crashed after recording. The catch-up and the slot
  rounds read the same log: a slot with any recorded attempt is never retried by the catch-up. The display
  recorder likewise seeds its next fetch from the last recorded attempt, not from the last successful body.
  If the attempt cannot be recorded (state unwritable), the request is not sent.
- **Consent applies to every status that fetches:** the loader refuses an `nwac` entry with `status` `recording`
  or `enabled` (anything except `retired`) unless it carries `consent`.
- **Tests:** from saved samples (`oracle/test/fixtures/depth/nwac/`, taken from the 2026-12-03 research run):
  URL builder (exact string), parser (shape, unit, decimals, null hours, duplicates, unordered, float token,
  wrong stid → refusals), mm conversion, the §20.3 anchor on a real day, the consent gate in the loader and the
  fetch guard, display recorder skip, station format file loads, and that no test or tool makes a network
  request to nwac.us.

### 20.19 SLF IMIS reader

Alpine markets need European depth readers; SLF IMIS first. The IMIS network of the WSL Institute for Snow and Avalanche Research SLF has about 130 automatic
snow-depth stations at 2000-3000 m, most of them on flat study plots inside or next to Swiss ski areas.

**Terms (checked 2026-12-04, https://www.slf.ch/en/services-and-products/slf-data-service, linked from the API's own
description):** the data are under CC BY 4.0; a "clearly visible reference to the data source (WSL Institute for
Snow and Avalanche Research SLF)" is required, for digital products as a link to www.slf.ch. The interfaces are "not
dimensioned to directly serve the requests of the customers' information systems", and use that could overload
them is forbidden: we only fetch on our own schedule and serve our own saved copies, never pass a visitor's
request through. No consent is needed; SLF recommends registering for its live-data mailing list
(data@slf.ch), an owner action. robots.txt on `measurement-api.slf.ch` is 404 (no rules). It is not resort
controlled (an independent research institute), so no flag is needed.

**Network `slf-imis`** (a fifth depth network beside `nrcs-snotel`, `jma-amedas`, `eccc-swob` and `nwac`; the §20.4
row): for `DEPTH_GAIN` entries (auto or manual, `hand_fallback` allowed on devnet as for the others, §20.15), the
display recorder and fast station setup (§21: `oracle/station-formats/slf-imis.yaml`, parser id
`depth-slf-imis@1`).
- **Endpoint** (exactly; nothing else on the host):
  `https://measurement-api.slf.ch/public/api/imis/station/<CODE>/measurements?period_in_days=3`, one station per
  request. `allowed_hosts` = exactly `measurement-api.slf.ch`. `period_in_days` accepts only 1, 3 or 7 (the API's
  enum); 3 days (about 144 rows, about 50 KB) is the shortest that always holds the previous day's anchor window
  (a − 120 min) for a round late in the day. The window is relative to the request time (as SNOTEL's `-48,0`), so
  two checkers' bodies differ in their first and last rows; the anchors are computed from the readings, which
  agree where they overlap (§20.14.2). Never `/daily-snow` (modelled HS and HN) and never the all-stations
  `/measurements` (24 h, about 2.6 MB).
- **Station id:** `station.station_id` = the IMIS code, `^[A-Z]{3,4}[0-9]$` (e.g. `WFJ2`, `GOR2`). Every row's
  `station_code` must equal it, else `parser_drift` (whole response).
- **Body** (JSON): an array of objects, ascending by `measure_date`. Required keys per row: `station_code`
  (string), `measure_date` (`YYYY-MM-DDTHH:MM:SSZ`, UTC, on the 30-minute grid: minutes 00 or 30, seconds 00),
  `HS` (a number or `null`). Other keys (temperatures, wind, ...) are ignored. Any other shape (not an array, a row
  without `station_code` or `measure_date`, a non-UTC or off-grid time, unordered or duplicate times, `HS` missing
  or of another type) → `format` for the whole response (fail closed). An empty array → `format` (no data is not
  "zero snow").
- **Depth value, integer only (engines static rule: no float parsing):** the reader takes the **raw token** of `HS`
  from the response text (e.g. with `JSON.parse`'s reviver source-text access, or a strict scanner), never the
  parsed float. Token grammar: `-?\d{1,4}(\.\d{1,6})?` or `null`. Exponents, `NaN`, strings → `format`.
  **mm = the magnitude of cm × 10 cut to an integer (toward zero), then the sign** computed on the decimal string (integer part × 10 + first decimal digit; further
  digits are dropped): `44.792` → 447 mm, `0.4` → 4 mm, `57` → 570 mm. A negative token gives a negative mm
  (`-0.4` → -4: floor toward zero on the digits, then the sign), so §20.3 item 1 applies as for every network
  (-50 ≤ mm ≤ 0 reads as 0, below -50 is invalid); a value above `max_hs_mm` is an invalid reading, not a failed
  response; `null` is `missing`.
- **Cadence:** 30 minutes (the reader enforces the grid; there is no cadence key). A 2-hour half window therefore holds up to 9 readings; the §20.3 rule
  (≥ 3 valid readings within ±120 min of the anchor, lower median, half within 100 mm) is unchanged.
- **Time zone:** the timestamps are UTC (`Z`); `data_tz` is not allowed for `slf-imis` (refused at load). The
  entry's `tz` (`Europe/Zurich` for Swiss stations, `Europe/Rome`, `Europe/Vienna` or `Europe/Paris` for a market
  across the border) gives the local anchors.
- **Rate:** the checkers' normal hourly depth rounds, their §20.4 anchor bursts (every 15 min for 2 h after each
  anchor + 120 min) and the display recorder's hourly fetch: about 4 requests per station per hour, up to about 14
  during the 2 burst hours a day. A restart does not fetch again before the next slot (the last attempt is read
  from the archive). Only stations behind a candidate or open market are entered. No extra cap.
- **Engine ids:** settlement engine `slf-imis-depth@1` (field `HS`); station-format parser `depth-slf-imis@1`. The
  §20.4 pin: host `measurement-api.slf.ch`, field `HS`. The entry's `endpoint` must be exactly the URL above with
  its `station_id` (`slfImisEndpointFor(code)`).
- **Attribution:** an `slf-imis` entry's `name` must start with `SLF IMIS ` (loader check, e.g.
  `SLF IMIS Weissfluhjoch (WFJ2)`), its `publisher` must be exactly
  `WSL Institute for Snow and Avalanche Research SLF`, and its `url` must start with `https://www.slf.ch/`. Every
  place that names the source (summaries, records, evidence, the site after settlement) therefore credits SLF.
  The display block's `station_note` ends with `Data: WSL Institute for Snow and Avalanche Research SLF
  (slf.ch).` (kept to ≤ 150 characters by hand when the entry is written; the web enforces 200). A general site credit is part of the web app.
- **Network limits:** `units: cm`; `day.ends_at` any anchor allowed by §20 (08:00 local is the default; the 30-min
  lag means the 11:00 round already holds the anchor + 120 min); `publish_lag_min` within R2 (120..2160; 180 is
  the default for new entries). `source_down` and `depth_stale` as for SNOTEL (hourly rounds).
- **Known data properties (2026-12-04 research):** HS moves about ±0.5-2 cm between readings (sensor noise); the
  lower median over ±120 min and the per-day floor absorb most of it. Values are raw and not quality checked by
  SLF (no flags in the API): a glitch is a single dropped reading or a `depth_step` / `depth_drop` alert, never a
  silent value. The API keeps 7 days; our archive keeps the rest. Glacier sites (e.g. FOU2, FNH2) read 140-160 cm
  in early December and are entered only after the owner has looked at their recent series.
- **Tests:** from saved samples (`oracle/test/fixtures/depth/slf-imis/`, taken from the 2026-12-04 research run):
  URL builder (exact string), parser (shape, null HS, negative HS (→ negative mm, then §20.3 item 1), duplicate and unordered times, off-grid and non-UTC times,
  wrong `station_code`, exponent/string/NaN tokens, empty array → refusals), the decimal-string mm conversion
  (floor, never a float on the path), the §20.3 anchor on a real day, the loader rules (endpoint, host, name,
  publisher, url, `data_tz` refused, station-id pattern), the display recorder and the checker on an `slf-imis`
  entry, the station-format file, and that no test or tool makes a network request to `measurement-api.slf.ch`.
- **Limits and path pin:** a body over 512 KiB or 400 rows is refused (7 days is about 336 rows). A round whose
  final URL (after any same-host redirect) is not exactly the entry's endpoint is refused, so a moved endpoint
  can never feed another product (e.g. `/daily-snow`, modelled) into a settlement. Echoed tokens in error
  messages are cut to about 40 characters.
- **Fail-closed window:** any malformed row refuses the whole response, and the 3-day window keeps such a row in
  every response for up to 3 days; the affected anchors then wait for the hand fallback or run out (VOID at 72 h:
  each YES and NO share pays 50¢). Accepted for devnet (liveness only; a bad row can never move a value).
- **Error kinds (as every depth network):** the reader throws on any refusal named above (`format`,
  `parser_drift`, wrong shape or token); the engine reports it as `schema`, and the signer raises its usual
  `parser_drift` alert on a failed parse. Rows later than `fetched_at` are dropped by the snapshot
  builder (not a failed response), as for the other networks.
- No `slf-imis` entry is added to `sources.yaml` in this change (the entries follow in their own commit).

### 20.20 GeoSphere TAWES reader

Alpine markets need European depth readers; the Austrian national weather service's automatic network
(TAWES, GeoSphere Austria) is the first Austrian one: an open licence with no key and no consent. Its stations are
mostly in valleys and villages, with a few on mountains (e.g. Hahnenkamm 1667 m, Pitztaler Gletscher 2864 m).
Upper-mountain avalanche-service stations (LWD Tirol, lawinen.at) need the services' consent first.

**Terms (checked 2026-12-04, https://dataset.api.hub.geosphere.at/v1/docs/):** "All data that is publicly
accessible without authentication is licensed under Creative Commons Attribution 4.0". Credit: `Datenquelle:
GeoSphere Austria, data.hub.geosphere.at (CC BY 4.0)`. The API host has no robots.txt (JSON 404); the different
host `data.hub.geosphere.at` disallows `/api/`, which we never use. Limits from the response headers: **5 requests
per second and 240 per hour** (per client address; every process on our server shares one address). Not resort
controlled.

**Network `geosphere-tawes`** (the §20.4 row; a sixth depth network): for `DEPTH_GAIN` entries (auto or manual,
`hand_fallback` allowed on devnet, §20.15), the display recorder and fast station setup (§21:
`oracle/station-formats/geosphere-tawes.yaml`, parser id `depth-geosphere-tawes@1`).
- **Endpoint** (exactly; nothing else on the host), one station per request, CSV:
  `https://dataset.api.hub.geosphere.at/v1/station/historical/tawes-v1-10min?parameters=SCHNEE&station_ids=<ID>&start=<FROM>&end=<TO>&output_format=csv`,
  query parameters in that order; `<FROM>`/`<TO>` = `YYYY-MM-DDTHH:MM` (UTC, no seconds, no zone suffix, `:`
  unencoded as the API's own examples). `allowed_hosts` = exactly `dataset.api.hub.geosphere.at`. The entry's
  `endpoint` is the template with `FROM_ISO` and `TO_ISO` placeholders (`tawesEndpointFor(id)`).
- **Request window per round** (deterministic from the round's slot, so all checkers ask for the same URL,
  §20.14.2, as for `nwac`): `TO` = the slot time floored to the hour; `FROM` = `TO − 32 h`. That holds the previous
  day's whole anchor window for any round up to 14:00 local and the current day's for any round from 10:00 local
  (anchor 08:00). The display recorder uses the same form with its own slot.
- **Station id:** `station.station_id` = the TAWES station id as decimal text, `^[1-9][0-9]{3,6}$` (e.g. `11311`,
  `8989044`). Every row's `station` must equal it, else `parser_drift` (whole response).
- **Body** (CSV, UTF-8): first line exactly `time,station,SCHNEE`; then one row per 10 minutes:
  `YYYY-MM-DDTHH:MM+00:00,<id>,<value>`; `<value>` is a decimal (e.g. `21.0`) or empty (missing). Times strictly
  ascending, unique, on the 10-minute grid, offset exactly `+00:00`; any other header, offset, column count,
  unordered or duplicate time → `format` (whole response). A body with the header and no rows → `format`. An HTTP
  429 (rate limit) is a failed round (`http`), retried at the next round, never a reason to send faster.
- **Depth value, integer only (engines static rule):** value token grammar `-?\d{1,4}(\.\d{1,3})?` or empty;
  anything else (exponent, `NaN`, text) → `format`. **mm = the magnitude of cm × 10 cut to an integer (toward zero), then the sign** on the decimal string (integer part ×
  10 + first decimal digit): `21.0` → 210, `20.5` → 205. Empty → `missing`; a negative value gives a negative mm
  (§20.3 item 1 then applies: -50 ≤ mm ≤ 0 reads as 0, below -50 is invalid); a value above `max_hs_mm` is an
  invalid reading (not a failed response).
- **Cadence:** 10 minutes, measured on instants (the reader enforces the grid; there is no cadence key) (up to 25 readings in ±120 min; the §20.3 rule is unchanged).
- **Time zone:** UTC (`+00:00`); `data_tz` is not allowed for `geosphere-tawes` (refused at load). The entry's `tz`
  (`Europe/Vienna`) gives the local anchors.
- **Schedule and rate (review 2026-12-04):** `geosphere-tawes` has its own checker schedule: one round per hour at
  HH:12 UTC (the HH:00 row is published about 8 min late), **no anchor bursts** (inside an hour a burst would repeat
  the same URL). A restarted checker fetches only at the next slot, or once for the current hour's slot if that
  slot has no recorded attempt. Each process waits at least 1 s between two requests to the host (4 processes →
  ≤ 4/s, under the 5/s limit). The display recorder fetches hourly at :07 UTC. So 4 requests per station per hour;
  the loader refuses more than **30 non-retired entries of `geosphere-tawes` and the daily `geosphere` network
  together** (≤ 120/h), and the §21 display bookmarks on this host are budgeted at 60/h, leaving room under 240/h.
- **Live edge:** trailing rows with an empty value after the last row with a value are dropped by the reader (they
  do not count toward `through_ms`), so a padded end of the window can never make a snapshot look complete.
- **Engine ids:** settlement engine `geosphere-tawes-depth@1` (field `SCHNEE`); station-format parser
  `depth-geosphere-tawes@1`; §20.4 pin: host `dataset.api.hub.geosphere.at`, field `SCHNEE`. (The existing
  daily new-snow network `geosphere` / `geosphere-klima@1` is unrelated and unchanged.)
- **Attribution:** a `geosphere-tawes` entry's `name` must start with `GeoSphere TAWES `, its `publisher` must be
  exactly `GeoSphere Austria`, and its `url` must start with `https://data.hub.geosphere.at/`. The display block's
  `station_note` ends with `Data: GeoSphere Austria (CC BY 4.0).` (≤ 150 characters in total).
- **Network limits:** `units: cm`; `publish_lag_min` within R2 (120..2160; entries are written with 180); `source_down` and `depth_stale` as
  for SNOTEL (hourly rounds).
- **Known data properties (2026-12-04 research):** several mountain TAWES sites have no snow sensor (all values
  empty for 30 days, e.g. Galzig, Valluga, Idalpe, Galtür) and Obergurgl's sensor has been empty since 2026-11-27:
  an entry is added only for a station with a recent full series (checked when the entry is written). Values are
  whole or half centimetres in practice.
- **Tests:** from saved samples (`oracle/test/fixtures/depth/geosphere-tawes/`, 2026-12-04): URL builder (exact
  string, FROM/TO from a slot), parser (header, offset, grid, order, duplicates, empty value → missing, wrong
  station → parser_drift, exponent/text → format, header-only → format), decimal-string mm (no float on the path),
  the §20.3 anchor at 08:00 Europe/Vienna (07:00Z) on a real day, loader rules (endpoint, host, name, publisher,
  url, `data_tz` refused, id pattern, the 30-entry cap, hybrid accepted), the display recorder and the checker on
  a `geosphere-tawes` entry, the station-format file, and that no test or tool makes a network request to the host.
- **Error kinds (as every depth network):** the reader throws on any refusal named above (`format`,
  `parser_drift`, wrong shape or token); the engine reports it as `schema`, and the signer raises its usual
  `parser_drift` alert on a failed parse. Rows later than `fetched_at` are dropped by the snapshot
  builder (not a failed response), as for the other networks.
- No `geosphere-tawes` entry is added to `sources.yaml` in this change.

### 20.21 South Tyrol (Bolzano) reader

Alpine markets need European depth readers. The Hydrographic Office of the Autonomous Province of Bolzano -
South Tyrol runs about 26 automatic snow-depth stations, several of them on the Dolomiti Superski area (e.g. Piz
La Ila 2050 m in Alta Badia, Seiser Alm Zallinger 2055 m above Val Gardena, Kreuzkofeljoch 2297 m).

**Terms (checked 2026-12-04):** the province publishes the data as open data under **CC0** (data.civis.bz.it,
dataset "misure-meteo-e-idrografiche"); no key, no consent. `geoservices.buergernetz.bz.it` has no robots.txt
(404). We still credit the source: `Data: Provincia autonoma di Bolzano - Ufficio Idrografico (CC0)`. Not resort
controlled.

**Network `suedtirol-meteo`** (a §20.4 row; a depth network): for `DEPTH_GAIN` entries (auto or manual,
`hand_fallback` allowed on devnet, §20.15), the display recorder and fast station setup (§21:
`oracle/station-formats/suedtirol-meteo.yaml`, parser id `depth-suedtirol-meteo@1`).
- **Endpoint** (exactly; nothing else on the host), one station per request, JSON:
  `https://geoservices.buergernetz.bz.it/services/meteo/v1/timeseries?station_code=<SCODE>&sensor_code=HS&date_from=<FROM>&date_to=<TO>`,
  parameters in that order, `<FROM>`/`<TO>` = `YYYYMMDD`. The entry's `endpoint` is the template with
  `FROM_DATE` and `TO_DATE` placeholders (`suedtirolEndpointFor(scode)`). `allowed_hosts` = exactly
  `geoservices.buergernetz.bz.it`.
- **Request window per round** (deterministic from the round's slot, so all checkers ask for the same URL):
  `FROM` = the `Europe/Rome` calendar date of `slot − 32 h`; `TO` = the `Europe/Rome` calendar date of the slot
  **plus one day** (the API treats `date_to` as an exclusive day boundary: the 2026-12-04 research needed
  `date_to` = tomorrow to get today's rows). The reader checks the request URL it was given: station code, `FROM` 00:00 local as the window start, and
  `TO − FROM` of 2 or 3 days (round-shaped URLs only). The body therefore runs from `FROM` 00:00 local to the newest
  published reading; two checkers' bodies can differ only at the newest end.
- **Station id:** `station.station_id` = the province's station code, `^[0-9]{5}[A-Z]{2}$` (e.g. `61690SF`,
  `74200MS`). The body carries no station field, so the code is checked only through the URL (and the backtest).
- **Body** (JSON): an array of objects `{"DATE": "<local time with zone label>", "VALUE": <number or null>}`,
  **newest first** (as published). `DATE` = `YYYY-MM-DDTHH:MM:SS` followed by exactly `CET` or `CEST`; `CET` means
  UTC+01:00, `CEST` UTC+02:00, and the label must match the `Europe/Rome` offset at that instant (else `format`;
  the label settles the repeated hour at the autumn change). Times strictly **descending**, unique, on the
  10-minute grid; the reader reverses them to ascending. Any other key set, zone label, order or grid, or a time before
  `FROM` 00:00 local → refused; rows later than `fetched_at` are dropped by the snapshot builder. Any refusal above fails the whole response. An empty array → `format`.
- **Depth value, integer only (engines static rule):** the raw `VALUE` token, grammar `-?\d+(\.\d+)?` or `null` (only the first
  fraction digit is used; a magnitude of 5 or more integer digits is an invalid reading, not a refused body); exponent, `NaN`, strings → `format`. **mm = the magnitude of cm × 10 cut to an integer (toward zero), then the sign** on the decimal string; `null` → `missing`;
  a negative value (summer noise) gives a negative mm, so §20.3 item 1 applies (-50 ≤ mm ≤ 0 reads as 0, below
  -50 is invalid); above `max_hs_mm` → an invalid reading.
- **Cadence:** 10 minutes, measured on instants (the reader enforces the grid; there is no cadence key). **Time zone:** the body's own offsets (above); `data_tz` is not allowed
  for `suedtirol-meteo`. The entry's `tz` is `Europe/Rome`.
- **Rate:** normal hourly depth rounds and the display recorder's hourly fetch (about 4 requests per station per
  hour). No published limit; nothing else needed.
- **Engine ids:** settlement engine `suedtirol-hs@1` (field `HS`); station-format parser
  `depth-suedtirol-meteo@1`; §20.4 pin: host `geoservices.buergernetz.bz.it`, field `HS`.
- **Attribution:** `name` must start with `Südtirol Meteo `, `publisher` exactly
  `Provincia autonoma di Bolzano - Ufficio Idrografico`, `url` must start with `https://meteo.provincia.bz.it/`
  (the province's weather site). The display block's `station_note` ends with
  `Data: Provincia autonoma di Bolzano (CC0).` (≤ 150 characters in total).
- **Network limits:** `units: cm`; `publish_lag_min` within R2 (120..2160; entries are written with 180); `source_down` and `depth_stale` as
  for SNOTEL.
- **Known data properties (2026-12-04 research):** readings move by 1-3 cm around midday (e.g. Piz La Ila 29.1 →
  26.8 cm between 12:00 and 12:30 CET); the 08:00 anchor's lower median over ±120 min absorbs most of it. One
  station with a sensor (Prags Rossalm) has sent nothing since 2026-10-22: an entry is added only for a station
  with a recent full series.
- **Tests:** from saved samples (`oracle/test/fixtures/depth/suedtirol-meteo/`, 2026-12-04): URL builder (exact
  strings for a slot, including `date_to` = next local day and a slot just after local midnight), parser (newest
  first → ascending output, CET/CEST label rules including a wrong label, grid, duplicates, null, negative,
  exponent/text, empty array, a row outside the window → refusals), decimal-string mm (static no-float test), the
  §20.3 anchor at 08:00 Europe/Rome (07:00Z) on a real day, loader rules (endpoint, host, name, publisher, url,
  `data_tz` refused, code pattern, hybrid accepted), the display recorder and the checker on an entry, the
  station-format file, and no network request to the host.
- **Binding to the station (audit 2026-12-04):** the body has no station field, so a response whose final URL
  (after a same-host redirect) differs from the request URL is refused, and saved bodies are named
  `suedtirol-<SCODE>.json` so the offline anchor tool refuses another station's file. Bodies over 256 KiB are
  refused. Negative values are cut toward zero, then signed; this overrides §3.7's rounding down for negatives
  on all four new networks (§20.19-§20.22).
- **Error kinds (as every depth network):** the reader throws on any refusal named above (`format`,
  `parser_drift`, wrong shape or token); the engine reports it as `schema`, and the signer raises its usual
  `parser_drift` alert on a failed parse. Rows later than `fetched_at` are dropped by the snapshot
  builder (not a failed response), as for the other networks.
- No `suedtirol-meteo` entry is added to `sources.yaml` in this change.

### 20.22 Météo-France observation API reader, keyed

French Alpine (and Pyrenean) markets need Météo-France's automatic snow-depth stations (Nivôse and ski-area
posts, e.g. AIGUILLES ROUGES-NIVOSE 74056405 above Chamonix, LE CHEVRIL-NIVOSE 73296406 above Tignes, VAL
THORENS_SAPC 73257005). The free once-a-day bulk files are **not** used: only the
near-real-time public API, which needs a free key from the owner's account. The reader is built now from the
official documentation and synthetic fixtures (`oracle/test/fixtures/depth/meteofrance-obs/`, labelled SYNTHETIC)
and is switched on when the key is installed. Since 2026-12-04 the keyed API has answered: the fixtures also hold
the RECORDED real responses of AIGUILLES ROUGES-NIVOSE 74056405 (`RECORDED-*`, no key in them; see
`oracle/test/fixtures/formats/README.md`), and every parser change must keep them passing; the SYNTHETIC files stay
for the cases the real API has not shown yet.

**Terms (checked 2026-12-04; sources in the notes `meteofrance-dpobs-api.md`):** Licence Ouverte / Etalab 2.0 for
the data; the portal's terms allow automated use within the subscription quota and ask clients to cache; the key is
personal and must not be disclosed. Credit: `Source : Météo-France` with the observation time. Data are not
altered (we store the response bytes as received). Not resort controlled (a national service; some posts sit in ski
areas, run by Météo-France).

**Network `meteofrance-obs`** (a §20.4 row; replaces the planned `meteofrance-hor`): `DEPTH_GAIN` entries (auto or
manual, `hand_fallback` on devnet, §20.15), the display recorder and fast station setup (§21:
`oracle/station-formats/meteofrance-obs.yaml`, parser `depth-meteofrance-obs@1`).
- **Endpoint** (exactly; nothing else on the host): `https://public-api.meteofrance.fr/public/DPObs/v2/station/horaire?id_station=<ID>&format=json&date=<DATE>`,
  parameters in that order; `<DATE>` = `YYYY-MM-DDTHH:00:00Z` (UTC, whole hour). `allowed_hosts` = exactly
  `public-api.meteofrance.fr`. The entry's `endpoint` is the template with the `DATE_ISO` placeholder
  (`meteofranceObsEndpointFor(id)`). Hourly data only (the 6-minute product is not used).
- **One reading per call:** the API returns the single record nearest the requested `date`, kept 24 h. A round
  therefore makes **one call per hour of the anchor window**: for the anchor `a` of the round's local day, the five
  whole hours `a − 120 min … a + 120 min` (06:00-10:00 local for an 08:00 anchor), converted to UTC. The URLs are
  deterministic from the anchor, so all checkers ask for the same five URLs (as SWOB's one-file-per-hour rounds,
  §20.11).
- **Slots (checkers):** two per day, 11:00 and 13:00 in the entry's `tz` (as `nwac`, §20.18); 13:00 retries only
  the hours with no accepted reading yet. No other checker requests. `day.ends_at` must be ≤ 08:00 (so a + 120 min
  is published, not only before, by the 11:00 slot: the hour 11:00 local is not in the API at 11:00); the loader
  refuses later. Since the API keeps 24 h, a missed day cannot be fetched
  later: a day with both slots failed has no anchor (`missing`, never 0, §20.3).
- **Display recorder:** hourly at :07 UTC, one call **without** `date` (the newest reading), kept in its own
  archive for the "snow so far" line; it never settles anything.
- **Request budget:** per station per day, at most 3 checkers × 10 + 24 = 54 calls, far under the v2 quota of 100
  per minute. A 429 is a failed call (no retry inside the slot).
- **Station id:** `station.station_id` = the 8-digit Météo-France id as text (`^[0-9]{8}$`, leading zeros kept).
- **Body** (JSON): an array; `[]` = no record (a missing hour, not a station error); otherwise **exactly one**
  object. Required keys: `geo_id_insee` (string, must equal `station_id`, else refused), `validity_time`
  (`YYYY-MM-DDTHH:MM:SSZ`), `sss` (number or `null`). All other keys are ignored (the documented key sets differ
  between the parameter list and the examples). `validity_time` must equal the requested `date` exactly; a record
  for another time ("nearest available") counts as **no reading** for that hour (not a failure of the round).
  More than one object, a missing required key, a wrong type, or a non-UTC time → the call is refused (`schema`).
- **Depth value, integer only:** `sss` is in **metres**. The raw token, grammar `-?\d{1,2}(\.\d{1,4})?` or `null`;
  exponent, `NaN`, strings → refused. **mm = the magnitude of m × 1000 cut to an integer (toward zero), then the
  sign** (`0.87` → 870, `1.2345` → 1234, `-0.004` → -4). `null` → no reading. §20.3 item 1 then applies (-50 ≤ mm
  ≤ 0 reads as 0) and `max_hs_mm` is checked by the engine, as for every network.
- **Anchor:** the §20.3 rule unchanged: ≥ 3 valid readings of the 5 hourly calls, lower median, half within 100 mm.
- **Time zone:** UTC from the body; `data_tz` not allowed. The entry's `tz` is `Europe/Paris`.
- **Engine ids:** settlement engine `meteofrance-obs@1` (field `sss`); station-format parser
  `depth-meteofrance-obs@1`; §20.4 pin: host `public-api.meteofrance.fr`, field `sss`.
- **Attribution:** `name` must start with `Météo-France `, `publisher` exactly `Météo-France`, `url` must start with
  `https://meteo.data.gouv.fr/` (the station's open-data page). `station_note` ends with
  `Source : Météo-France.` (kept ≤ 150 characters by hand; the web enforces 200).

**The API key (secret; same rules as the IPC tokens, §19.2/§19.5):**
- **Never** in a URL (the API also accepts `?apikey=`; we never use it), a log line, an error message, an alert,
  evidence, a snapshot, a health file or the archive. It is sent only as the request header `apikey: <key>`, only to
  `public-api.meteofrance.fr`, only on a request whose URL passed the entry's host and endpoint checks. Redirects
  are not followed for this network (a 3xx is a failed call), so the header never reaches another host. Stored
  request records keep the URL and the response, never request headers.
- **Where it lives:** `/etc/credstore/meteofrance-apikey`, root `0400`, installed by the operator (the operator)
  from the owner's key; never in the repo, `keys/`, `.env`, `config/*.json` or `sources.yaml`.
- **How processes get it:** systemd `LoadCredential=meteofrance-apikey` on the three checker units
  (`pow-oracle-signer@.service`) and the display recorder unit (`pow-display-recorder.service`), **never** on a key
  holder, the keeper or any other unit. The process reads `$CREDENTIALS_DIRECTORY/meteofrance-apikey` once at
  start: a STRICT ALLOWLIST, `^eyJ[A-Za-z0-9_-]+={0,2}\.[A-Za-z0-9_-]+={0,2}\.[A-Za-z0-9_-]+={0,2}$`, 100-4096
  characters, after one trailing newline is stripped (the portal's key is a JWT: measured 1530 characters, two dots,
  starting `eyJ`, the only other characters 4 `=` of base64 padding); everything else is refused (a Solana keypair, a
  secret as hex or base64 or base58, `NAME=value`, a URL, a PEM, a multi-line file ...); anything else → the network
  is disabled in that process (`meteofrance_key_invalid` alert once, no request sent). No credential → no
  `meteofrance-obs` request (`meteofrance_key_missing` logged once per start; entries on the network are then
  `source_down` as usual).
- **Installers:**
  - `scripts/devnet-oracle-system.sh install` writes `LoadCredential=meteofrance-apikey` into the checker template
    unit **only if** `/etc/credstore/meteofrance-apikey` exists at install time (systemd refuses to start a unit
    whose credential file is missing); otherwise it omits the line and prints that the Météo-France key is not
    installed. A key installed later takes effect at the next `install`.
  - `verify` accepts exactly this extra credential on the checkers (each checker: its own IPC token, plus
    `meteofrance-apikey` when the line is present); the key holders and the keeper must still load no such
    credential; the journal scan also looks for the key's value (read by root, compared, never printed). The
    journal scan covers the checker, key holder and socket units and, since this section, the display recorder unit.
  - `scripts/devnet-display-system.sh install` does the same for the recorder unit, and its verify step the same check.
  - A helper `creds --meteofrance-key <file>` (oracle installer, owner's go) copies the key file the operator
    points at into the credstore with the F10/G7 user-fd copy rules (regular file owned by the user, mode 600/400,
    ≤ 8192 bytes; root never opens the path; the value is never printed; refuses if the credential exists). It also
    refuses (nothing is created): a file whose real path is under the repo `keys/`, any `*/pow-markets*/keys/`,
    `~/pow-markets/keys/`, `~/.config/solana/` or `/etc/credstore/`; a Solana keypair (JSON array of 32 or more byte
    values; the loader refuses the same shape); a pasted `NAME=value` line, a value with `://`, a bare base58 string
    of 64-88 characters (clearer messages for the commonest mistakes), and then, as the one test that decides,
    everything the strict allowlist above does not match (the same pattern and length as the loader's);
    a value equal to a file already in the credstore (compared by the script, never printed); and any byte other
    than printable ASCII and one final newline (counted without bash, which drops NUL bytes). A relative path is
    resolved against the operator's directory when the arguments are read.
- **Tests and audit:** no test uses a real key; tests use a throwaway value and assert it appears in no URL, log,
  error, snapshot, evidence or archive row; that the header goes only to the pinned host; that a 3xx is not
  followed; that units are rendered with/without the line depending on the credstore file; and that `verify`
  refuses the credential on a key holder or the keeper.
- **Rulings (test phase, 2026-12-04):**
  1. Each of the five hours is fetched until it has an accepted reading; the anchor uses all accepted readings of
     its window, whichever slot (11:00 or 13:00) fetched them. A failed call (http, 429, network) or a refused body
     for one hour never voids the other hours' readings; only that hour is retried at 13:00.
  2. Restart catch-up as `nwac`: a checker starting after a slot of the current local day with no recorded attempt
     for it makes that slot's calls once; never a call outside the two slots otherwise. A slot that a stop
     interrupted (it has attempts, and hours never attempted) is completed by a restart that is still inside the
     slot's 15 minutes: only the hours never attempted are asked (the attempt log names its URL), and the round pins
     once. After those 15 minutes nothing is asked and the round pins from the readings held (final round: 3 or
     more), with a `stopped` gap. **Runbook: avoid restarting a checker between 13:00 and 13:02 Paris** (and
     11:00-11:02): a stop in the middle of a round delays its pin until the restart finishes it.
  3. `day.ends_at` must be a whole hour (and ≤ 08:00) for this network; the loader refuses e.g. 07:30 or 09:00.
  4. The entry's `units` is `m` (allowed only for `meteofrance-obs`); `tz` must be `Europe/Paris` (loader rule).
  5. The key file must be a regular file (not a directory or symlink); the 100-4096 characters are
     counted after stripping one trailing newline.
  6. The display recorder's hourly :07 UTC fetch is in code (as `nwac`), not in the station-format schedule.
  7. Station setup (§21) has no key and fails closed for this format (as `nwac` without consent).
  8. The display installer has no separate verify for the key; only its install render is checked.
  9. A record with a duplicate key (e.g. two `sss`) refuses that call's body.
- **Rulings (review and audit, 2026-12-04):**
  10. **Anchor completeness.** At the 11:00 slot an anchor pins only if all five hours have an accepted answer (a
      reading, `sss: null`, `[]` or a record for another time; never a failed call or a refused body). Otherwise
      nothing pins at 11:00 and the 13:00 slot combines the accepted answers of both slots; 13:00 is final (the API
      keeps 24 h): its combined window counts as reaching a + 120 min and pins from ≥ 3 valid readings (§20.3 rule
      otherwise unchanged). So every checker pins either from the same complete 11:00 set or from its final 13:00
      set, never from a partial 11:00 round. Amendments (review and audit, 2026-12-06): (a) *Finality follows the
      slot.* A round of the 13:00 slot is final even when every call of that slot failed with no response: the round's
      capture is at least the slot time when an attempt of the slot is archived (the attempt is written before the
      call), and the crash re-ingest and the evidence bundle go through slots that have an attempt but no row.
      (b) *A record for an earlier hour is not an answer at 11:00.* The API answers the hour asked for with the nearest
      record; a record whose `validity_time` is before the hour asked for means that hour is not published yet. It
      does not count as answered (kind `early`), is asked again at 13:00 and is never part of a round (at 13:00 it is
      still no answer; the final round then pins from the hours that did answer). (c) `complete` means exactly the five
      anchor hours (a - 120 min ... a + 120 min), not any five distinct hours; the verifier takes the capture of a
      round as the latest over its files.
  11. **Pacing.** The quota (100 calls a minute) is per KEY and the key is shared by the 3 checkers and the display
      recorder, so each process waits ≥ 2800 ms (4 × 700 ms) between two calls to the host: at most 22 calls a minute
      per process, 88 for the four, whatever the start times (the host is in the fetcher's table of paced hosts,
      shared by every fetcher of the process, as GeoSphere; robots.txt and redirect hops count). A round is at most 5
      calls, so a station costs ≤ 14 s of a lane per slot: the lane has to finish its 11:00 round long before 13:00,
      so keep **at most 50 stations** (about 12 minutes per slot, and 50 recorder calls an hour = 2.5 minutes of the
      recorder's pause); more stations need a larger quota or a longer pause. A response body is capped at 64 KiB for
      the host. Each checker starts its slot calls after
      a random 0-60 s delay; each call times out after 10 s. A slow API can never delay another network's slot: the
      Météo-France sources are one host lane of the checker (§19, host lanes), their rounds run inside that lane
      and are never awaited by the tick, the market scan or another lane.
  12. **Evidence and restart.** A round's evidence and its crash re-ingest are built from exactly the fetch ids the
      round used (its accepted answers, `sss: null` bodies included; failed or refused calls excluded).
  13. **Display "snow so far".** The recorder resolves a day's anchor from that day's hourly captures together.
      A fresh recorder with nothing archived fetches at once.
  14. **Key hygiene.** The display installer hides `/run/credentials` from the station validator and probe units;
      the recorder unit has `LimitCORE=0`; `verify` refuses any `ImportCredential=` line on any unit of the system and
      any `LoadCredential=` line of the form `name:path`, and any `LoadCredentialEncrypted=`, `SetCredential=` or
      `SetCredentialEncrypted=` line (indented or not); the echo scrub also covers JSON-escaped and percent-encoded forms and response headers; the
      `meteofrance_key_invalid` alert subject carries the date.
  15. A record for another time is "no reading" before its `sss` token is parsed. `day.ends_at` must be 05:00-08:00
      (no non-existent DST times). `robots.txt` on the host is fetched without the key (no other path).
  16. **One entry per station.** The loader refuses a second non-retired `meteofrance-obs` entry on the same station
      and settlement kind (a manual entry and its auto twin may share a station), as for `nwac`: every entry costs its
      own calls.
  17. **Round 2 (audit and review, 2026-12-06).** (a) A row whose clock check failed (`clock_ok` false) is never a
      member of a round: the live round, the crash re-ingest and the evidence bundle all build it with one function
      (`meteofranceObsRoundFor`), the hour is asked again, and `pins.ingest` refuses a round with any such row. (b) At
      the 11:00 slot a record for a LATER hour than asked is not an answer, like an earlier one (kind `early`); at 13:00
      it is an accepted empty answer. (c) *Superseded by 18(d).* A stop (SIGTERM) sends no further request of the round. After a restart a slot with
      an archived attempt is not caught up, so no URL is asked twice in a slot. (d) `depth_stale` is measured from
      a + 120 min. A round where every asked hour answered `early` is not a failed round and leaves no gap. A pending 11:00 round replaced by the 13:00 slot (its lane was
      busy) is a gap of its own. A final pin made of earlier readings carries the 13:00 `slot_ms` and
      `confirmed_slot_ms` and never overwrites the parse of the 11:00 row.
  18. **Round 3 (audit and review, 2026-12-06).** (a) The key shape is the strict allowlist of "How processes get it"
      (the same pattern in the loader and in `creds --meteofrance-key`). (b) A slot is *tainted* when any of its rows
      or attempts was recorded with a bad clock (the attempt log keeps the clock check): the round function gives
      it no `first`, so no live ingest, re-ingest or evidence snapshot comes from it; evidence and pins agree. (c) A
      restart folds the attempt slots into `lastSlot`, so a slot with only attempts is not run again. (d) A stop
      part-way through a round is neither a failed round nor a gap, and pins nothing live: the restart finishes the
      slot (item 2 above), else the re-ingest pins what is held and a `stopped` gap records the missing hours. (e) A
      pending slot replaced because its lane was busy is a `lane_busy` gap (`archive_gap` alert subject ends
      `:lane_busy`; the other gap reasons are `fetch_failed`, `process_down`, `skipped`, `stopped`, and from round 5
      `unwritable`). (f) `station_silent`
      alert (`station_silent:<i>:<source_id>:<UTC day>`): a day counts only when NO hour of the whole day has a
      reading, i.e. the final (13:00) round answered only `early` and no earlier slot of that day brought a reading
      (so a station that runs a steady few hours late is not silent); two such days in a row alert. A reading, an
      empty answer or a failed call resets it; kept in memory, so a restart starts the count again. (g) The fetcher re-checks the caller's `cancelled()` after the pacing wait and
      before the send (outcome `cancelled`, the attempt dropped), so a queued call is never sent after a stop. (h) The
      display recorder writes an attempt (cap 2 in a rolling hour) before each Meteo-France call and seeds its next
      fetch from the last attempt, so a failed call is not asked again by a restart inside the hour. (i) `verify`
      normalises `systemctl cat` text first (backslash continuations joined, whitespace around `=` and indentation
      dropped, comments ignored) before it looks for `ImportCredential=`, `LoadCredentialEncrypted=`, `SetCredential=`,
      `SetCredentialEncrypted=` or a `LoadCredential=` with a `:path`.
  19. **Round 4 (audit and review, 2026-12-07).** (a) The key allowlist runs FIRST in `creds --meteofrance-key`; the
      clearer messages (`NAME=value`, URL, base58, keypair) are chosen only for a value that failed it (a real key
      with a padded first part and no `-` or `_` also looks like `NAME=value`). (b) In unit text a comment line
      (`#`, `;`) is dropped before the continuation test, as systemd does: a comment ending in a backslash swallows
      nothing, and a comment inside a continuation is skipped. (c) A stop while `robots.txt` waits on the pacer is
      `cancelled` and is not cached as a robots failure. (d) The slot a restart can still complete (`open`) and the
      older interrupted slots (`late`) are decided ONCE per source at startup, from one reading of the clock: the
      re-ingest leaves the open slot alone and the resume asks its missing hours, so a slot a restart can still complete
      is normally pinned by the resumed round. (e) The clock check is read again before each attempt, each row and the
      ingest; the round keeps the AND of the readings (a bad reading marks the following rows `clock_ok` 0 and taints
      the slot). Rows recorded before the clock went bad each passed their own check and still serve as members of
      later rounds. (f) Every interrupted slot found at startup (an attempt and an hour never attempted), of the last
      48 hours and whatever day the restart is, gets a `stopped` gap; `stopped` also covers a round broken by the
      attempt cap or by an unwritable attempt log. (g) An attempt log that cannot be written raises
      `archive_unwritable` and counts as no provider failure (no failure count, no `fetch_failed` gap). (h) The
      display recorder logs `rate_cap` when its Meteo-France attempt cap refuses a call. (i) The echo scrub also covers
      each `.`-separated part of the key of 20 or more characters.
  20. **Round 5 (audit and review, 2026-12-07).** (a) `verify` counts unit text by systemd's rules: a line continues
      only when its trailing backslash run is odd (one backslash is removed), so `Environment=A=foo\\` followed by
      `ImportCredential=*` still reports the forbidden line; it fails on any CR, NUL or UTF-8 BOM byte in the raw
      `systemctl cat` bytes (counted through a pipe, never held in a variable). *The `systemctl show` check this
      item first named was wrong and is replaced by 21(a): on systemd 259 `show` prints `Name=[unprintable]` for
      these properties even when they are unset.* (b) A clock check that fails at a read after the last call (before the ingest or the
      depth_stale check) is written to the slot's attempts (`clock_ok` 0) BEFORE the round is built, so the live
      round, the re-ingest and the evidence bundle all see a tainted slot. *If that write fails, the slot is marked by a
      `clock_bad` gap instead, see 21(c).* (c) An unwritable attempt log does not
      skip the ingest: the round is built from what the archive holds (a 13:00 final slot with three readings from
      11:00 still pins), with no failure count and no `fetch_failed` gap, and a best-effort `unwritable` gap follows
      the ingest. *The rule is narrowed by 21(b): the ingest happens only when the slot has an attempt on file, the
      `attempted` parameter this item added to the round function is removed, and the gap is written before the
      ingest (22(e)).* (d) The display recorder does not write its own
      cap as the source's last failure, and an unwritable attempt log is logged as `archive_unwritable`, not
      `rate_cap`. (e) A `dropAttempt` that fails on the cancel path is logged (`attempt_drop_failed`), not thrown.
      (f) The echo scrub also covers each key part with its `=` padding removed. Not done on purpose: the JWT issuer
      check, leaving members of tainted slots out of later rounds, and any change to the lookback.
  21. **Round 6 (audit and review, 2026-12-07).** (a) `verify` asks systemd for the effective credential settings over
      D-Bus, because `systemctl show` prints `Name=[unprintable]` on systemd 259 whether the property is set or not:
      `busctl call org.freedesktop.systemd1 /org/freedesktop/systemd1 org.freedesktop.systemd1.Manager GetUnit s
      <unit>` gives the object path, and `busctl get-property org.freedesktop.systemd1 <path>
      org.freedesktop.systemd1.Service <Property>` must print exactly `a(say) 0` for `SetCredential` and
      `SetCredentialEncrypted`, `a(ss) 0` for `LoadCredentialEncrypted` and `ImportCredentialEx`, and `as 0` for
      `ImportCredential`. A non-zero rc or empty output is a failure (fail closed). `LoadCredential` (`a(ss) N "name"
      "path" ...`) must be exactly the plain names of the unit text, each with its own name as path, in any order,
      so the effective setting is checked as well as the `systemctl cat` text. A `systemctl cat` that fails, or
      cannot be read for its CR/NUL/BOM count, is a failure for every unit of the system; the keeper and the optional
      display recorder are skipped only under 22(b). The LoadCredential checks of `render_all_units` go through the
      same normaliser: a `LoadCredential` line beyond the one allowed line is refused at render time in any spelling
      (indented, spaces around `=`), while a spaced or indented copy of the allowed line `oracle-ipc-token-%i` itself
      is accepted and gets the network credentials after it. (b) An unwritable attempt log ingests the round only when the slot already has an
      attempt on file (the throw came on a later call): then the live round, the re-ingest and the evidence bundle
      read the same archive and agree. When the FIRST attempt of the slot cannot be written, nothing is ingested (a
      pin the evidence bundle could not back); the `archive_unwritable` alert and the best-effort `unwritable` gap
      stay, with no failure count and no `fetch_failed` gap. Partial round: if attempts 1 to 3 of a final slot are
      written and attempt 4 throws, the checker pins from the hours it holds, which can differ from a healthy twin
      exactly as any partial round does; a restart inside the slot gives no second pin for it (22(e)). (c) If the slot cannot be marked bad (item 18(b), 20(b)),
      the signer raises `clock_mark_failed` (once per slot) and writes one `clock_bad` gap for the slot, and
      `meteofranceObsRoundFor` treats a `clock_bad` gap that covers the slot as a tainted slot, like a bad-clock row or
      attempt: the live round, the re-ingest and the evidence bundle all give it no `first`. If the mark AND the gap
      both fail the alert is the only trace and an operator must look (the live ingest itself still refuses the round,
      its clock being bad). (d) The test helpers remove their temporary directories.
  22. **Round 7 (audit and review, 2026-12-07).** (a) `verify` reads the object path with `Manager.LoadUnit`, not
      `GetUnit`: GetUnit fails for an installed unit that is inactive (not in memory), which failed verify falsely.
      LoadUnit changes no state on disk or of a unit. (b) The keeper and the display recorder are skipped only when
      systemd does not know them (`LoadState` not-found) AND they are not running (`inactive` or `failed`). An empty
      or failed `systemctl show`, any other LoadState (bad-setting, masked, error) and not-found while active are
      failures. A `systemctl cat` that fails for a loaded one is a failure too. (c) *Widened by 23(b): any state but inactive or failed.* For every active unit it checks,
      `verify` lists the file NAMES (never contents) in `/run/credentials/<unit>/` as root and requires exactly the
      names the unit text gives: a process keeps the credentials of a drop-in removed since it started, even after
      `daemon-reload`, until the unit restarts. (d) *Replaced by 23(a).* No other loaded service may hold one of this system's credential ids; this was
      first written as a scan of loaded services that leaves out `[systemd-run]` units, which was wrong: a transient unit
      needs no unit file, so a unit with that description could still hold the key. (e) The `unwritable` gap is written
      BEFORE the ingest, like `fetch_failed`, so `after_gap` is the same for the live ingest and for a later
      re-ingest. Partial rounds: if attempts 1 to 3 of a final slot are written and attempt 4 throws, the checker
      pins from the hours it holds, which can differ from a healthy twin exactly as any partial round does; a restart
      inside the slot gives no second pin for it (one anchor pin, no revision). (f) The `clock_bad` gap is
      written at most once per slot and the alert once, though the clock is read three times in a round.
  23. **Round 8 (audit and review, 2026-12-07; amended by 24).** (a) The scan of the other units on the host is a
      **configuration check against setup mistakes** (a second unit that someone gave one of our credentials by hand).
      It is **not a defence against root**, who can read the credential store directly, and it does not try to be
      one. A transient unit (`systemd-run`) needs no unit file, so the earlier exclusion of `[systemd-run]`
      descriptions (22(d)) was wrong and is removed. The unit types read are those with an exec context (service,
      socket, mount, swap); the others (target, timer, path, slice, scope, device) cannot carry credentials. Every
      sandbox probe of the installers passes `--collect`, so a failed probe no longer stays behind as a failed
      transient unit (the live host had 2810 of them). (b) The runtime credential listing uses
      `find -mindepth 1 -maxdepth 1 -printf '%f\0'` as root, so dot-names show; a name outside `[A-Za-z0-9_.-]` is
      refused; the unit text already read is reused (no second `systemctl cat`); the message says `holds credentials
      its unit does not name` (a removed drop-in: restart the unit) or `lacks credentials its unit names` (look at
      the file in `/etc/credstore`); and every state but inactive or failed is checked (activating, reloading,
      deactivating). (c) A slot whose round was already ingested live (a row carries the parse of a round captured
      in the slot) is not `open` at a restart: no further hour is asked for it. The live pin, the re-ingest and the
      evidence bundle therefore all come from the same hours. If the row that carries the parse could not be written,
      the slot stays as the archive has it, for the live checker and the re-ingest alike (see 24(d) for the gap).
      (d) A `systemctl cat` that fails for a checker or a key holder is a `verify` failure with its reason (it used
      to end the script silently).
  24. **Round 9 (audit and review, 2026-12-07).** (a) The scan reads EVERY unit that `ListUnits` returns, in any
      ActiveState: an inactive unit that a timer or a socket starts later gets its credentials then, so the round 8
      rule that skipped inactive and failed units was wrong and is undone. (`--collect` already removes dead
      transient units.) (b) The ids are the lists the installer already has (`NET_CRED_NAMES`, `CRED_NAMES`, and
      the keeper's `keeper-key`), not a copy and not a name pattern. A unit is reported when it names one of them
      as a `LoadCredential` or `LoadCredentialEncrypted` id, or when the path of such a pair is a credential name
      of ours (a path that is not absolute is a credential name that systemd looks up in the credential stores), or
      an absolute path that, after `//`, `.` and `..` are resolved as a STRING (like `realpath -m`; nothing is read),
      is one of the credential stores or anything below it (`/etc/credstore`, `/etc/credstore.encrypted`,
      `/run/credstore`, `/run/credstore.encrypted`, `/usr/lib/credstore`, `/usr/lib/credstore.encrypted`,
      `/run/credentials`), or is a parent of one (`/`, `/etc`, `/run`, `/usr`, `/usr/lib`), or when an
      `ImportCredential` or `ImportCredentialEx` glob matches one of the ids. **Symlinks and hard links are out of
      scope**: the scan does not follow them (it is a configuration check, not a defence against root, 23(a)).
      (c) Runtime sweep of the other units: as root, `find /run/credentials -mindepth 2 -maxdepth 2 -printf '%h/%f\0'` (names only; no file is ever opened or read); one of our ids in the runtime directory of a unit
      outside the allowed set is a `verify` failure, and so is a listing that cannot be made. (d) A slot that was
      ingested live (a parse of the round is on file for it, found through a row of the slot or through a member of
      an earlier slot whose parse carries the slot's capture) is neither resumed nor given a `stopped` gap or an
      `archive_gap` alert by a restart, so the `after_gap` of the next pin does not depend on when the process
      restarted. A parse with `ok:false` counts as ingested too: the round was built and refused, and no pin comes
      from it either way. (e) The runtime listing is safe under `set -e` on its own (the status of `find` is
      captured inside the substitution). A runtime directory that exists but cannot be listed is a failure even
      when the unit names no credential; one that does not exist is a failure only when the unit names credentials,
      and a unit that is still starting (activating, auto-restart, maintenance) is said to be so, with its
      ActiveState and SubState, instead of being pointed at `/etc/credstore`. (f) The station validator's
      `systemd-run` probe in `devnet-display-system.sh` carries `--collect` too. The same probes of
      `devnet-services-system.sh` and `devnet-web-system.sh` are not changed here (listed for a later round).
- **Error kinds (as every depth network):** the reader throws on any refusal named above (`format`,
  `parser_drift`, wrong shape or token); the engine reports it as `schema`, and the signer raises its usual
  `parser_drift` alert on a failed parse. Rows later than `fetched_at` are dropped by the snapshot
  builder (not a failed response), as for the other networks.
- No `meteofrance-obs` entry is added to `sources.yaml` in this change; entries follow after the first keyed
  responses have replaced the synthetic fixtures.

### 20.23 Austrian avalanche services' SMET reader (LWD Tirol, Vorarlberg, Salzburg, Oberösterreich), consent-gated

Alpine markets need European depth readers. The Austrian avalanche warning services publish their automatic
stations' 7-day series as gzip-compressed SMET text files. LWD Tirol (Land Tirol, Lawinenwarndienst) has about 100
stations, many at 2000-2900 m on the ski areas of St. Anton, Ischgl, Soelden, Mayrhofen and Hintertux. LWD
Vorarlberg (Landeswarnzentrale) has about 23 (Zuers, Lech, Stuben, Brand, ...). LWD Vorarlberg, LWD Salzburg and LWD
Oberösterreich publish through the hub lawinen.at (Salzburg and Oberösterreich stations include the Postalm area:
ZWOE1 Zwoelferhorn, KATR1 Katrin, TOGO2 Toerleckbahn, SAHA1 Sattelalm).

**Terms and consent (checked 2026-12-04).** The SMET history files are not listed as open data, so their licence is
not stated. The owner obtained the consent of LWD Tirol, LWD Vorarlberg, LWD Salzburg and LWD Oberösterreich by phone on 2026-12-04 (recorded in
the owner's consent records). **Scope: a few requests per hour per station; our client is named (the honest
User-Agent `PowMarketsOracle/1.0 (+https://pow.markets)`); the source is credited by name with a link; no
redistribution of the raw files; we stop on request.** The two hosts we request from have no robots.txt rules
(`wiski.tirol.gv.at/robots.txt` and `lawinen.at/robots.txt` answer 404, read separately on 2026-12-04 before any
data request). `lawine.tirol.gv.at` and `hydro.tirol.gv.at` have `Disallow: /`: **we never request them** (the
reader uses only the two hosts above; the entry's `url` is a credit link that nothing fetches).

**Network `lwd-smet`** (a §20.4 row; a depth network): for `DEPTH_GAIN` entries (auto or manual, `hand_fallback`
allowed on devnet, §20.15), the display recorder and fast station setup (§21: `oracle/station-formats/lwd-smet-tirol.yaml`,
`lwd-smet-vorarlberg.yaml`, `lwd-smet-salzburg.yaml` and `lwd-smet-oberoesterreich.yaml`, parser id `depth-lwd-smet@1`). **One reader for four services on two hosts (`tirol`,
`vor`, `sbg`, `ooe`). An entry pins exactly one service** (`allowed_hosts` = exactly its host, the endpoint exactly its
template); the services differ only in the constants of the table below. The reader takes the service from the entry's
endpoint (`lwdSmetServiceOfUrl`).

- **Endpoint** (exactly; nothing else on either host), one station per request, one file per round, no query:

  |                             | `tirol`                                                             | `vor`                                            | `sbg`                                            | `ooe`                                            |
  | --------------------------- | ------------------------------------------------------------------- | ------------------------------------------------ | ------------------------------------------------ | ------------------------------------------------ |
  | endpoint                    | `https://wiski.tirol.gv.at/lawine/grafiken/smet/woche/<ID>.smet.gz` | `https://lawinen.at/smet/vor/woche/<ID>.smet.gz` | `https://lawinen.at/smet/sbg/woche/<ID>.smet.gz` | `https://lawinen.at/smet/ooe/woche/<ID>.smet.gz` |
  | cadence (grid)              | 10 min                                                              | 5 min                                            | 10 min                                           | 10 min                                           |
  | `nodata` in the header      | `-777`                                                              | `-999`                                           | `-999`                                           | `-999`                                           |
  | entry `name` starts with    | `LWD Tirol `                                                        | `LWD Vorarlberg `                                | `LWD Salzburg `                                  | `LWD Oberösterreich `                            |
  | entry `publisher` (exactly) | `Land Tirol - LWD Tirol`                                            | `LWD Vorarlberg / lawinen.at`                    | `LWD Salzburg / lawinen.at`                      | `LWD Oberösterreich / lawinen.at`                |
  | entry `url` starts with     | `https://lawine.tirol.gv.at/`                                       | `https://lawinen.at/`                            | `https://lawinen.at/`                            | `https://lawinen.at/`                            |
  | `station_note` ends with    | `Data: Land Tirol - LWD Tirol.`                                     | `Data: LWD Vorarlberg / lawinen.at.`             | `Data: LWD Salzburg / lawinen.at.`               | `Data: LWD Oberösterreich / lawinen.at.`         |

  Checked on real files 2026-12-04 (ZWOE1 sbg, KATR1 ooe): SMET 1.1, `nodata = -999`, 10-minute rows (1009 rows, grid
  with no gap), UTC `Z`, HS in metres at column 7 / 8 of the `fields` header, the newest row (19:20Z) all `-999`.
  Their `units` line carries non-unit words for some columns (`ts00 ts20`): only HS's entry is read.

  `woche` is the rolling last 7 days (1008 rows at 10 min, 2016 at 5 min; about 18-22 KB gzipped). Never `winter/`,
  `jahr/` or `all/` (larger, and not needed: the 7 days hold every anchor of a round). The entry's `endpoint` is the
  template with its `station_id` (`lwdSmetEndpointFor(service, id)`); the loader refuses any other URL.
  The lawinen.at hub also serves other states (`ktn`, `stm`, `noe`, `bay`, `slo`, `tir`): this network is
  **`vor`, `sbg` and `ooe` only** (the three consents); another state needs its own consent and its own row in the table.

- **Request window per round:** none (the file is the last 7 days). Two checkers' bodies differ only at the newest end
  (the files are regenerated about every 10 / 5 minutes); anchors are computed from the readings, which agree where they
  overlap (§20.14.2).
- **Station id:** `station.station_id` = the LWD station number as in the file name, `^[A-Z]{4,5}[0-9]$` (`SAUL2`,
  `INAC2`, `AXLIZ1`, `ZURS1`). The header's `station_id` must equal it exactly, else `parser_drift` (whole response).
- **Download:** the HTTP status must be 200 and the content type `application/x-gzip` or `application/gzip` (both hosts
  answer `application/x-gzip`); a response whose final URL differs from the request (same-host redirect) is refused.
- **Decompression (own, size-capped, no `node:zlib`):** the shared depth modules stay free of node imports (O49), so
  `depth-readers.ts` carries a small pure gunzip (RFC 1951/1952: stored, fixed and dynamic blocks). It refuses: a
  compressed body over 256 KiB (refused before it is read); anything but exactly one gzip member (magic `1f 8b`, method
  8, no reserved flag bits, nothing after the 8-byte trailer); malformed deflate data; **output over 1 MiB (checked
  while inflating, so a gzip bomb stops at the cap)**; a CRC-32 or length (ISIZE) mismatch. The real files inflate to
  about 65-120 KB. The result must be valid UTF-8 (a leading BOM is not stripped: it fails the first-line check).
  The implementation is tested against `node:zlib` (levels 0-9, fixed-Huffman blocks, real files) and against hostile inputs.
- **Body (SMET 1.1 / 1.2 ASCII text; strict):** lines end with `\n` or `\r\n` (the Tirol files mix both; a `\r` anywhere else refuses); the first line is exactly
  `SMET 1.1 ASCII` or `SMET 1.2 ASCII`, the second `[HEADER]`; then header lines `key = value` (`^[A-Za-z_][A-Za-z0-9_.]*[ \t]*=[ \t]*(.*)$`),
  lines starting with `#` are comments (ignored, except the `#units` rule below), up to 64 header lines; no duplicate key;
  then exactly `[DATA]`. Required keys: `station_id`, `nodata`, `fields`. Other keys (`station_name`, `latitude`,
  `longitude`, `altitude`, `source`, `creation`, `synstatnr`, ...) are not read.
  - `nodata` must be exactly the service's value above (a different one refuses: the format changed).
  - `fields` = whitespace-separated names: the first is `timestamp`, names are unique, `HS` appears exactly once.
    **The HS column is found by this header** (it is column 2 or 3 in the Tirol files, 8 in Vorarlberg's, and the other
    columns differ per station); every data row must have exactly as many columns as `fields`.
  - Units: a `units` key (Vorarlberg, Salzburg, Oberösterreich: `units = ISO8601 K RH deg m/s m/s W/m2 m mm`) must have
    **exactly one entry per field** and its entry for `HS` must be exactly `m`; any other count or unit refuses (a
    `units = ISO8601 cm` can never pass as metres). Tirol's units line is a comment (`#units = ...`): it is checked
    (HS exactly `m`) when it has one entry per field and ignored otherwise; two `#units` lines refuse. A header carrying
    `units_multiplier` or `units_offset` (which would rescale HS) refuses, whatever it says.
  - Bounds, checked before any pattern runs (so no hostile line can make the reader slow): a header line is at most 512
    characters, a data row at most 1024, an HS or nodata token at most 32; a text with more than 2172 newlines refuses
    (counted before it is split). Trailing blanks of a header value are trimmed by a loop, never by a pattern
    (a static test bans `replace(/.../, ...)` ending in `+$` or `*$` in `depth-readers.ts`).
  - Data rows: single spaces (or tabs) between columns, no empty line, no leading or trailing blank. **Timestamp** =
    `YYYY-MM-DDTHH:MM:SS` followed by `Z` or a numeric offset `+HH:MM` / `-HH:MM` (both hosts send `Z`); an offset is
    applied exactly, so every time is a UTC instant. Seconds must be `00`, the instant must lie on the service's grid
    (10 or 5 minutes), times strictly ascending and unique (a repeat or a step back refuses), real calendar dates.
    **Rows may be missing** (a gap is a time without a reading, never a refusal). At most 2100 data rows; no data rows
    refuses (no data is not zero snow).
  - The newest row is usually in progress: Vorarlberg's last row is all `-999` (its value is `missing`, the time still
    counts).
- **Depth value, integer only (engines static rule: no float parsing):** the raw HS token, grammar `-?\d+(\.\d+)?`
  (any other token, e.g. an exponent, `NaN`, text, an empty value, refuses the body, except the `nodata` value which is
  `missing`). The header's nodata is compared as a decimal (`-777`, `-777.0` and `-777.00` are the same value).
  **Unit conversion (metres to millimetres, on the decimal text): mm = integer part x 1000 + the first three fraction
  digits (right-padded with zeros to three); further digits are dropped (cut toward zero).** `0.795` is 795 mm,
  `0.792958` is 792, `0.8` is 800, `1.2345` is 1234, `2` is 2000. A negative token gives the negative mm (cut
  toward zero, then the sign: `-0.0004` is 0, `-0.123` is -123), so §20.3 item 1 applies as for every network (-50 .. 0
  reads as 0, below -50 is invalid); an integer part of 3 or more digits (100 m or more) or a value above `max_hs_mm` is an
  invalid reading, not a failed response. `missing` (nodata) is a time without a reading, **never zero**; a file whose HS
  column is all nodata (a dead sensor, e.g. LECH1 in 2026-12) therefore yields no value at all.
- **Cadence:** fixed per service (table); the reader enforces the grid on instants. A 2-hour half window holds up to 25
  readings at 5 min and 13 at 10 min; the §20.3 rule (>= 3 valid readings within +-120 min of the anchor, lower median, half
  within 100 mm) is unchanged. There is no cadence key.
- **Time zone:** UTC (or the row's own offset); `data_tz` is not allowed for `lwd-smet`. The entry's `tz` (normally
  `Europe/Vienna`, or `Europe/Rome` / `Europe/Zurich` for a resort across the border) gives the local anchors.
- **Request rate (our promise: "a few requests per hour per station").** Exactly as `nwac` (§20.18), reusing its code:
  - **checkers:** two slots per day, **11:00 and 13:00 in the entry's `tz`** (the file is at most about 20 minutes old,
    so the 11:00 round already holds the reading at the 08:00 anchor + 120 min; 13:00 is the one retry). No hourly
    rounds, no 15-minute bursts. A restart makes no request before the next slot, except one catch-up for the latest slot of
    the current local day that has no recorded attempt.
  - **display recorder:** hourly at :07 UTC, one request per station.
  - **hard cap:** every client (each checker, the recorder) writes each attempt to its archive before sending and
    sends no more than **2 per source per 60 minutes** (`rate_cap`), across crashes, restarts and clock steps.
  - So per station about 30 requests a day (24 recorder + 3 x 2 checkers); only stations behind a candidate or an open
    market are entered. An opening-odds run (docs/pricing.md A27) makes 1 request per station and run, never a repeat of
    the same URL.
  - `source_down` after 2 consecutive failed slot rounds, `depth_stale` measured from the round's slot hour, and
    `day.ends_at <= 09:00` (the 13:00 slot must reach anchor + 120 min), exactly as §20.18.
- **Consent gate (frozen source key, in the lock): `consent: {date: "YYYY-MM-DD", ref: "<text 1-200>"}`, as §20.18.** The
  loader refuses an `lwd-smet` entry with `status` other than `retired` unless it carries `consent` (`refused: lwd-smet
needs the owner's recorded consent ...`). The fetcher refuses every request to `wiski.tirol.gv.at` and `lawinen.at`
  (robots.txt and redirect hops included) for a source without it (`consent_missing`); the display recorder skips such a
  source; station-setup, bookmarks and `price` fail closed. The consent record of all four services (phone, 2026-12-04):
  `consent: {date: "2026-12-04", ref: "granted by phone to the owner, 2026-12-04"}`.
- **One live entry per station and service.** The loader refuses a second non-retired entry on the same station of the
  same service (tirol, vor, sbg, ooe: the same id under two services is two stations), whatever the settlement kind. The
  display recorder fetches every enabled or recording depth source, auto and manual alike, and the checkers fetch the auto
  ones, so a manual entry and its auto twin would double the requests the consent allows (NWAC's auto twins of §20.18
  predate the rule and stay valid: nwac keeps one entry per station and settlement kind). Retire the old entry first
  (`refused: source <id>: station lwd-smet:<ID> (<service>) is already used by source <other>: one non-retired source per station, whatever the settlement kind, for a consent network`).
  The pricing run goes through the shared request ledger like every consent network (docs/pricing.md A21.2, A27).
- **Engine ids:** settlement engine `lwd-smet-hs@1` (field `HS`); station-format parser `depth-lwd-smet@1`. The §20.4 pin:
  hosts `wiski.tirol.gv.at` (Tirol) or `lawinen.at` (Vorarlberg, Salzburg, Oberösterreich), field `HS`, cadence 10 / 5 / 10 / 10 min, unit m (converted).
- **Attribution (credit by name with a link):** the `name`, `publisher` and `url` rules in the table, enforced by the
  loader; every place that names the source (summaries, records, evidence, the site after settlement) therefore credits
  the service. The display block's `station_note` ends with the credit shown in the table (<= 150 characters by hand;
  the web enforces 200). A general site credit and the data-credit switch in the app are the website team's part.
- **Station name:** `station.name` must be printable ASCII (umlauts written `ue`, `oe`, `ae`: `Ulmerhuette`, `Zuers`),
  because pricing files copy it and accept nothing else (docs/pricing.md A11.3); the loader refuses other characters.
  The entry's own `name` (with its required prefix) may keep umlauts.
- **Network limits:** `units: cm` (the unit the market shows; the file's metres are converted by the reader);
  `publish_lag_min` within R2 (120..2160; 180 default for new entries).
- **Resort control:** LWD Salzburg and Oberösterreich stations also name an operator (e.g. a lift company, a hut, the
  service itself): the same rule as for Vorarlberg applies. LWD Tirol's own sensors and partner stations (TIWAG, Verbund, OeBB, universities, BFW, WLV) are not
  ski-company sensors, so no flag. **lawinen.at lists the operator of each Vorarlberg station** (e.g. Ski Zuers AG, Lech
  Bergbahnen, Bergbahnen Stuben, Bergbahnen Brandnertal, illwerke vkw, WLV): where the operator is a lift company the
  entry is written **resort-controlled** (§20.12) in its summary and `station_note`. The data stay LWD Vorarlberg's
  published series.
- **Known data properties (2026-12-04 research):** a 10-minute value moves by a few mm (Tirol values carry up to 6
  decimals, e.g. `0.792958`); the lower median over +-120 min absorbs it. A sensor can be dead for the whole week
  (LECH1: every HS is `-999` although the hub's snapshot shows 0): such a station gives no value and must not be entered.
  A row may be missing; the hub shows today's value as 0 for a dead sensor, the series never does.
- **Limits and error kinds:** as §20.19/§20.21: echoed tokens in messages are cut to about 40 characters; the reader
  throws on any refusal above (`depth reader: ...`), the engine reports `schema` (or `http`, `empty`), the signer raises
  its usual `parser_drift` alert; rows later than `fetched_at` are dropped by the snapshot builder, not refused. Saved
  bodies are named `lwd-smet-<ID>.smet.gz` (kept byte for byte as served) so the offline anchor tool refuses another
  station's file.
- **Tests:** from saved real files (`oracle/test/fixtures/depth/lwd-smet/`, 2026-12-04: Tirol SAUL2, SGIG2, INAC2,
  TLAE2; Vorarlberg ZURS1, LANG1, LECH1 all-nodata; Salzburg ZWOE1; Oberösterreich KATR1) and derived refusal cases: URL builders (exact strings), gunzip
  (against `node:zlib`, caps, bomb, truncation, CRC, trailing bytes, multi-member), header (HS column by `fields`,
  station id, nodata per service, units), rows (grid per service, gaps, offset, duplicate, unordered, column count, tokens), the
  decimal-string conversion (static no-float test), the §20.3 anchor at 08:00 `Europe/Vienna` (07:00Z in winter) on real days,
  loader rules (endpoint per service, `allowed_hosts`, name, publisher, url, consent, `data_tz` refused, `ends_at`,
  units, id pattern, hybrid accepted), fetch guard (both hosts without consent), schedule and attempt cap for
  `lwd-smet`, the display recorder and the checker on an entry, the engine registry, both station-format files, the
  pricing plan, and that no test or tool makes a network request to either host. **No `sources.yaml` entry is added in this
  change.**

### 20.24 Lawinenwarndienst Bayern reader, consent-gated

Alpine markets need European depth readers; the Bavarian avalanche service's automatic stations cover the
three Bavarian ski areas the Alps list is missing (Garmisch-Classic / Zugspitze, Oberstdorf / Fellhorn,
Berchtesgaden / Jenner). The Lawinenwarndienst Bayern (Lawinenwarnzentrale im Bayerischen Landesamt für Umwelt, LfU)
runs 20 weather stations with a 10-minute snow-depth sensor (HS) at 1100-2300 m.

**Terms and consent (checked 2026-12-04):** the Impressum of lawinenwarndienst.bayern.de allows reuse in other
electronic publications only with the service's consent; no open licence was found. **Consent was granted by phone
to the owner on 2026-12-04** (kept in the project's consent records; scope: a few requests per hour per station, our named
client, credit by name with a link, no redistribution, stop on request). It is recorded per entry as
`consent: {date: "2026-12-04", ref: "granted by phone to the owner, 2026-12-04"}`, as for NWAC (§20.18).
robots.txt: `lawinenwarndienst.bayern.de` allows everything (empty `Disallow`); `api-la-dok.bayern.de/robots.txt` answers
404 (`Url not found`, no rules). The API behind the site's web client is undocumented and can change without notice
(a changed shape fails closed, below). The sensors are the service's own (a public authority), on ski-area land but
not resort-controlled, so no flag is needed.

**Network `lwd-bayern`** (a §20.4 row, added in this section; a depth network, consent-gated like `nwac`): for `DEPTH_GAIN` entries (auto or
manual, `hand_fallback` allowed on devnet, §20.15), the display recorder and fast station setup (§21:
`oracle/station-formats/lwd-bayern.yaml`, parser id `depth-lwd-bayern@1`).

- **Endpoint** (exactly; nothing else on the host), one station per request, JSON:
  `https://api-la-dok.bayern.de/public/weatherWeb/<ID>` (no query string, no request window: the API serves the
  last 48-60 hours, from 00:10 local two days back to the newest reading, which always holds the previous day's
  anchor window of a round at 11:00 or 13:00). The entry's `endpoint` is exactly this URL (`lwdBayernEndpointFor(id)`);
  `allowed_hosts` = exactly `api-la-dok.bayern.de`. The station list
  `https://api-la-dok.bayern.de/public/weatherstations/all` is **not** fetched by the oracle (it gives names, position
  and the snow-sensor elevation `altitudeSnowheight` for whoever writes an entry; one manual request).
- **Station id:** `station.station_id` = the service's `stationId`, `^[1-9][0-9]{0,2}$` (1..999; today 1..20; e.g. `2`
  Osterfelder 1800 m, `8` Fellhorn 1610 m, `14` Schneibsteinhaus 1670 m). The URL carries it and every row repeats it
  (`ID`); both must agree (binding below).
- **Body** (JSON): an array of objects, **ascending** by `TS` (as served, 2026-12-04: 408-409 rows for 2 days and 20
  hours). Per row: `ID` (string, must equal the station id), `TS` (string, below) and `HS` (snow depth in cm: a number, `null`, or the key
  absent = no reading; the web client treats an absent HS as null). Every other key (`_id`, `__v`, `STATID`, `TL`, `TO`, `ff`,
  `ffBoe`, `dd`, ...) is ignored; key order varies between rows and is not significant. Refused (whole response,
  `format`): not an array, an empty array (no data is not zero snow), more than 500 rows or a body over 256 KiB, a row that is
  not an object, a duplicate key in a row, `ID` absent, not a string or not the station id, `TS` absent or malformed,
  an `HS` of another type (string, boolean, array, object, `NaN`), an exponent or a token outside the grammar below,
  unordered or repeated `TS`, and a body in which **no** row has an `HS` key (a renamed field is drift, not "no snow").
  A single row without HS or with `HS: null` is a time without a reading (counted in `stamps` and `through_ms`).
- **Depth value, integer only (engines static rule: no float parsing):** the raw `HS` token, grammar
  `-?\d+(\.\d+)?` (the API writes one decimal, `31.5`, or an integer, `43`; float noise such as `26.799999999999997`
  is tolerated, only the first fraction digit counts); exponent, `NaN`, strings -> `format`. **mm = the magnitude of cm x 10 cut to an integer (toward zero), then the sign**,
  computed on the decimal string (integer part x 10 + first fraction digit): `31.5` -> 315 mm, `43` -> 430 mm,
  `0.04` -> 0 mm. A negative token gives a negative mm (`-0.4` -> -4), so §20.3 item 1 applies as for every network
  (-50 <= mm <= 0 reads as 0, below -50 is invalid); a magnitude of 5 or more integer digits is an invalid reading, not a
  refused body; above `max_hs_mm` an invalid reading. `null` / absent is `missing`, never 0. cm -> mm is the only unit conversion
  (x 10); entries are `units: cm`.
- **Time zone (decided from the evidence below; fixed offset, no daylight saving, no ambiguity).** `TS` is
  `YYYY-MM-DD HH:MM:SS` with **no zone marker** (seconds `00`, minutes on the 10-minute grid). The reader reads it
  as **UTC+01:00 all year (CET, never CEST)**: instant = civil time - 1 h, by integer arithmetic. So the autumn
  repeated hour and the spring missing hour never need a decision: every `TS` string is exactly one instant and
  the 10-minute grid is the same on instants. Evidence (2026-12-04): (1) the service's own web client
  (`webclient/main-*.js`) builds every instant from `TS` as `TS.replace(" ", "T") + "+01:00"` in all its functions
  (`convertToISOString`, `convertToBerlinTimeDate`, `convertToBerlinTimeDateObj`: it appends a constant `+01:00`, then
  shows Europe/Berlin), so the service itself treats `TS` as fixed CET; (2) the newest row, `20:10:00`, was served at
  19:29Z, which is 20:29 CET and about 19 minutes of lag (as the research found 13 min), so the clock was UTC+1 then. A December
  sample cannot tell fixed CET from Europe/Berlin civil time (the two agree in winter), so (1) carries the rule, and a
  **guard makes the other reading fail closed**: given the capture time (`fetched_at`), the reader refuses the
  whole response when its newest `TS` (as UTC+01:00) lies more than **5 minutes after the capture** or more than
  **50 minutes before it** (observed lag 13-20 minutes). The guarantee is limited to what the two bounds can see: if the
  service served CEST wall time while the newest row is fresh (lag under 55 minutes), the rows would sit 40-60 minutes
  in the future and be refused; if it served UTC, they would sit about 60 minutes in the past and be refused. A
  switch combined with a backlog of about an hour, or an offset error smaller than the bounds, is not caught, and a
  quiet period in which the newest row is over 50 minutes old is refused too (the round fails; `depth_stale` and the
  hand fallback cover it). The guard needs the capture time; the offline anchor tool takes it from the file
  stamp (`<YYYYMMDDTHHMMSSZ>_lwd-bayern-<ID>.json`, anchored name), so a replay is guarded the same way. Markets are winter markets;
  the entry's `tz` is `Europe/Berlin`, so the 08:00 local anchor is 07:00Z in winter and 06:00Z in
  summer, and `data_tz` is not allowed for `lwd-bayern` (refused at load).
- **Cadence:** 10 minutes, measured on instants (enforced as a grid, not a gap check: a missing 10-minute row, e.g.
  Fellhorn 2026-12-02 02:10-02:30, is just a time without a reading). The service's lag is about 15-20 minutes. The §20.3 rule (>= 3 valid readings
  within +-120 min of the anchor, lower median, half within 100 mm) is unchanged; a 2-hour half window holds up to 13 readings.
- **Binding to the station:** the response's `final_url` must equal the request URL (a same-host redirect is refused),
  the request URL must be exactly the station's endpoint, and every row's `ID` must equal the station id (the URL and the
  body must name the same station). Saved bodies are named `lwd-bayern-<ID>.json`, and the offline anchor tool refuses a
  file whose name does not carry the entry's station id.
- **Rate and schedule (our promise: "a few requests per hour per station"; the NWAC mechanism applies unchanged, §20.18):**
  - **checkers:** two slots a day, **11:00 and 13:00** in the entry's `tz` (11:00: the 10:00 reading that reaches the 08:00
    anchor + 120 min is there by 10:20; 13:00 = the retry), each client independently; no hourly rounds and no
    15-minute bursts; `recording` uses the same slots; early YES can only land at those slots (accepted).
  - **display recorder:** hourly at :07 UTC, one request per station.
  - **hard cap, persistent:** each client records every request attempt before sending it and sends at most 2 per
    source in any 60 minutes (`rate_cap`), across crashes and restarts; a restart makes no request at a time that is not a
    slot (catch-up of the latest slot of the local day, once). Per station and day: 24 + 3 x 2 = 30 requests, about 1.25 an hour; only
    stations behind a candidate or open market are enabled.
  - `source_down` after 2 failed slot rounds; `depth_stale` compares the newest valid reading with the round's slot hour;
    `day.ends_at <= 09:00` (the 13:00 slot must reach anchor + 120 min plus the lag). All as for `nwac`.
  - **pricing (`oracle/tools/opening-odds`, docs/pricing.md A27):** `price` is a client too: the same ledger as NWAC (at most 1
    request per station per rolling 60 minutes and none in the local 11:00-11:59 and 13:00-13:59 hours), one request per run. The generic round check (A27.3) reads the one fixed URL for all three mornings; the body holds only 48-60 hours, so a run before 11:00 local sees two eligible mornings and blocks as a station gap (run `price` between 12:00 and 12:59 or after 14:00 local). It parses with `lwdBayernDepth` with the run time as the capture. A missing consent refuses `price` and `attach`; a rate-limited run reads every anchor as no data and carries the `rate_limited` block (`lwd-bayern request limit: ...`).
- **Consent gate (frozen source key, in the lock): `consent: {date, ref}`**, now allowed for the networks `nwac` and
  `lwd-bayern` (`CONSENT_NETWORKS`). The loader refuses an `lwd-bayern` entry with `status` `recording` or `enabled`
  unless it carries `consent` (`refused: lwd-bayern needs the owner's recorded consent (consent: {date, ref}) before it is enabled or recorded (§20.24)`);
  the fetcher refuses `api-la-dok.bayern.de` (and any subdomain; robots.txt and redirect hops included) for a
  source without it (`consent_missing`, before any network use); the display recorder skips such a source; station-format
  bookmarks and the station-setup CLI fetch without consent and are refused (fail closed); `price` and `attach` refuse it.
  **One live entry per station:** the loader refuses two non-retired entries (any status but `retired`) of `lwd-bayern`
  with the same station id, whatever the settlement kind. The display recorder fetches every enabled or recording depth
  source, auto and manual alike, and the checkers fetch the auto ones, so a manual entry and its auto twin would double the
  requests the consent allows (nwac alone keeps one entry per station and settlement kind, §20.18). **No `lwd-bayern` entry is added to `sources.yaml` in this change.**
- **Engine ids:** settlement engine `lwd-bayern-hs@1` (field `HS`); station-format parser `depth-lwd-bayern@1`; §20.4 pin:
  host `api-la-dok.bayern.de`, field `HS`.
- **Attribution:** `name` must start with `Lawinenwarndienst Bayern ` (e.g. `Lawinenwarndienst Bayern Osterfelder (2)`), `publisher`
  must be exactly `Lawinenwarndienst Bayern`, `url` must start with `https://lawinenwarndienst.bayern.de/` (the
  station's page, `.../webclient/weather-station/<id>`). The display block's `station_note` ends with
  `Data: Lawinenwarndienst Bayern (lawinenwarndienst.bayern.de).` (<= 150 characters in total). A general site credit is part of the web app.
- **Network limits:** `units: cm`; `tz: Europe/Berlin`; `publish_lag_min` within R2 (120..2160; entries are written with 180).
- **Known data properties (2026-12-04 research):** HS moves 0.2-1 cm between readings (sensor noise, e.g. Osterfelder
  41.2-41.4); the lower median absorbs it. Osterfelder / Fellhorn / Schneibsteinhaus read 41 / 33 / 20 cm that evening. Wind-exposed
  sites (Zugspitzplatt 3, Koblat 4) can show drift, not snowfall; the service itself calls Zugspitzplatt "nicht
  repräsentativ"; prefer 2, 8, 14. The station list has a flag `snowMeasurementSummerModeActive` (true for Rauschberg 12
  on 2026-12-04, whose sensor then shows "-"): an entry is added only for a station with a recent full series.
- **Fixtures:** the API serves only the last 48-60 hours and keeps no archive, so the fixtures cover **one** season
  (2026-12-02 to 2026-12-04), recorded with 1 request per station; earlier seasons cannot be recorded (a note in the
  fixtures README; a later season is added from the recorder's archive).
- **Tests:** from saved samples (`oracle/test/fixtures/depth/lwd-bayern/`, 2026-12-04): URL builder (exact string), parser
  (real bodies of stations 2, 8, 14; missing 10-minute row; null and absent HS; negative; float noise; duplicate and
  unordered `TS`; off-grid, impossible date, seconds != 00; another `ID`; absent ID; exponent / string / NaN; empty array; 501 rows; no
  row with HS; a `TS` after the capture -> refusals; the fixed-CET rule on instants including 2026-03-29 and 2026-10-25 strings), decimal-string mm
  (static no-float test), the §20.3 anchor at 08:00 `Europe/Berlin` (07:00Z) on a real day, loader rules (endpoint, host, name,
  publisher, url, `data_tz` refused, id pattern, consent, tz, units, `day.ends_at`), the fetch guard, the schedule (two slots, restart
  catch-up), the attempt cap in the checker, the display recorder (skip without consent, hourly), the checker on an
  entry, the station-format file, the opening-odds plan (A27 completeness) and the consent / ledger rules, and that no test or tool
  requests `api-la-dok.bayern.de`.
- **Error kinds (as every depth network):** the reader throws on any refusal named above (`format`, wrong shape or token); the engine
  reports it as `schema`, and the signer raises its usual `parser_drift` alert on a failed parse. Rows later than `fetched_at` are
  dropped by the snapshot builder (the guard above refuses a body that is wholly shifted).

### 20.25 ARPAV reader (ARPA Veneto, Centro Valanghe di Arabba), consent-gated

Alpine markets need European depth readers; the Dolomites on the Veneto side (Cortina d'Ampezzo, Arabba,
Marmolada, Alleghe) are measured by ARPAV, whose Centro Valanghe di Arabba (CVA) runs the snow-depth sensors
(e.g. Monte Piana 2262 m near Cortina, Monti Alti di Ornella 2227 m above Arabba).

**Terms and consent (checked 2026-12-04):** `https://www.arpa.veneto.it/note-legali` publishes the site's content
under **CC BY 4.0 Italia** ("citando la fonte ARPAV e l'URL http://www.arpa.veneto.it/"); ARPAV's marks and logos are
excluded. The endpoint below is the website's own, undocumented backend (a JSON API behind `api.arpa.veneto.it`);
the page says nothing about automated access and `api.arpa.veneto.it/robots.txt` answers 404 (no rules). Because the API
is not a published open-data service, we asked and **ARPA Veneto / CVA Arabba consented by phone on 2026-12-04**
(recorded in the owner's consent records): a few requests per hour per station, our
named client (`PowMarketsOracle/1.0 (+https://pow.markets)`), credit by name with a link, no redistribution as a
dataset, stop on request. So the network is **consent-gated like NWAC (§20.18)**. Not resort controlled.

**Network `arpav`** (a §20.4 row, a depth network): for `DEPTH_GAIN` entries (auto or manual, `hand_fallback`
allowed on devnet, §20.15), the display recorder and fast station setup (§21: `oracle/station-formats/arpav.yaml`,
parser id `depth-arpav@1`).
- **Endpoint** (exactly; nothing else on the host), one station per request, JSON, **no window parameter**:
  `https://api.arpa.veneto.it/REST/v1/meteo_meteogrammi_tabella?codseqst=<codseqst>`. The entry's `endpoint` is that
  URL (`arpavEndpointFor(codseqst)`), with no template tokens. `allowed_hosts` = exactly `api.arpa.veneto.it`.
  The API serves ALL sensors of the station from 00:30 local two days before today to the newest 30-minute row
  (about 60-68 h, 400-3000 rows, 380-720 KiB), so one body per round holds the whole anchor window of the day and
  the day before. The reader filters the rows of the one sensor it needs. The "latest of all stations" listing
  (`meteo_meteogrammi?orario=0&rete=MGRAMMI&coordcd=20002`) is NOT used by the oracle (a research aid only).
- **Station id:** `station.station_id` = ARPAV's sequence code `codseqst`, `^3[0-9]{8}$` (e.g. `300001972` Monte Piana,
  `300001960` Monti Alti di Ornella, `300000258` Cortina Gilardon). The loader and the pricing table use this pattern.
- **Station binding (the body names a different number): `station.arpav_codice`.** Every row carries `codice`, the
  station number (Monte Piana 394, Ornella 382), which is not derivable from the `codseqst`. The entry therefore carries
  the frozen station key **`arpav_codice`** (integer 1..999999; required for `arpav`, refused on any other network; in the
  lock; written by whoever makes the entry, from a live body, and checked against the station's name and position). The
  binding is: (1) the response's `final_url` must equal the request `url`, and the request URL must be exactly the endpoint
  of this entry's `codseqst`; (2) **every row of every sensor must have `codice` = the entry's `arpav_codice`**, and the snow rows
  one `nome_stazione`; (3) `meta` must be exactly `{"total": <the number of data elements>, "filters": [["codseqst"]]}`
  (the shape of every real body: it says one `codseqst` was asked for and how many rows came back). Another station's
  body behind this URL (Ornella's behind Monte Piana's entry) is therefore refused in the engine, the display recorder,
  the evidence verifier and the admin anchor tool. A saved body is also named `arpav-<codseqst>.json` (anchored
  `[<capture>_]arpav-<codseqst>.json`), which must be this entry's own id; the capture stamp of the name is the fetch time of
  the clock rule. Station setup (a bookmark, display only) has no `arpav_codice` yet: there the rows only have to agree
  with each other. The loader also refuses two non-retired `arpav` entries on one station, whatever the settlement kind (the display
  recorder fetches every enabled or recording depth source, auto and manual alike, and the checkers fetch the auto ones, so a twin would
  double the requests the consent allows).
- **Body** (JSON, read from the **raw text**, no float parsing): an object with exactly the keys `success`, `data`,
  `meta`; `success` the literal `true`, `meta` an object, `data` a non-empty array. Each element is an object with a
  string `nome_sensore` and an integer `codice`. The rows with `nome_sensore` exactly `Altezza neve` ("snow height",
  the HS sensor) are the **snow-depth rows**; the rows of every other sensor (wind, temperature, radiation, humidity)
  are not read further. Each snow-depth row must have exactly the keys `aggiornamento`, `codice`, `dataora`,
  `nome_sensore`, `nome_stazione`, `precisionefalda`, `tipo`, `unitnm`, `valore`; `tipo` = `NIVOM`, `unitnm` = `cm`,
  `nome_stazione` a string. Any other shape, key set, `tipo` or unit → refused (`parser_drift` through the signer). No snow-depth row at
  all (a station that dropped out, e.g. Ra Valles, intermittent) → refused (no value, never 0).
- **Depth value, integer only (engines static rule):** `valore` is a JSON **string** (the API sends numbers as text) or
  `null`. A string must match `-?[0-9]+(\.[0-9]+)?` (anything else, a JSON number, an empty string, an exponent, text →
  refused); `null` = a time with no reading (`missing`, counted in `stamps` and `through_ms`, never 0). **mm = the
  magnitude of cm x 10 cut to an integer (toward zero), then the sign**, on the decimal string, integer arithmetic only
  (only the first fraction digit counts); a negative value gives a negative mm, so §20.3 item 1 applies (-50 <= mm <= 0 reads as 0,
  below -50 invalid); a magnitude of 5 or more integer digits is an invalid reading, not a refused body; above `max_hs_mm` invalid.
  Examples: `"27"` = 270 mm, `"26.8"` = 268, `"-0.05"` = 0 (never -0), `"-2.37"` = -23.
- **Times and the zone rule (fail-closed).** `dataora` and `aggiornamento` are `YYYY-MM-DDTHH:MM:SS`, **local wall clock
  with no offset and no label**; `dataora` seconds `00` and minutes `00` or `30` (the 30-minute grid, enforced on instants), `aggiornamento` any seconds;
  a real calendar date. ARPAV does not document its convention (solar time all year or civil CET/CEST), and only winter
  data can be observed in December (2026-12-04 19:28Z: `aggiornamento` 20:25, i.e. UTC+1, 35 min after the newest
  `dataora` 20:00 + publishing delay). So the reader reads every time as **fixed UTC+01:00 and accepts the body
  only when Europe/Rome is on standard time (UTC+01:00) throughout +/- 2 hours around every snow-depth `dataora` and
  `aggiornamento`**; otherwise the whole body is refused (`zone`: the convention is unverified in daylight-saving
  time). In practice the network works from the last Sunday of October (+2 h) to the last Sunday of March (-2 h) and
  refuses the days around each clock change and the whole summer. This can be lifted only by an amendment that cites a
  verified summer body. Markets that end after the March change are refused by the same rule (no value).
  Also: if the capture time is known (every online use), no `dataora` or `aggiornamento` may be later than the capture
  + 10 minutes (a one-hour error in the convention would show as a future time; refused, `clock`).
  `dataora` strictly **ascending**, unique; rows after the capture are dropped by the snapshot builder.
  The entry's `tz` must be `Europe/Rome`; `data_tz` is not allowed for `arpav`.
- **Cadence:** 30 minutes (on instants; no cadence key). Publishing lag about 35 minutes (the 10:00 reading is there by
  10:40), so `publish_lag_min` is written 180 (within R2, 120..2160).
- **Limits:** bodies over 2 MiB (2 097 152 bytes), bodies with more than 12 002 `{` or more than 16 `[` (counted before the
  tree is built: a 2 MiB body of `{}` is refused in milliseconds) and bodies of more than 12 000 elements are refused; echoed tokens in messages are capped at 40 characters.
- **Request rate (consent scope "a few requests per hour per station"):** exactly NWAC's (§20.18): the checkers fetch
  at **two daily slots, 11:00 and 13:00 in the entry's `tz`** (the 08:00 anchor + 120 min is the 10:00 reading, there by
  10:40; 13:00 = the retry), each checker on its own, no shared cache; the display recorder hourly at :07 UTC; the
  persistent attempt log caps every client at **2 attempts per station per 60 minutes** (`rate_cap`, written before
  sending, across restarts); a restart makes no request at a time that is not a slot (catch-up of the latest slot of
  the local day only, once). Per station: 24 + 3 x 2 = 30 requests a day (about 1.25 an hour); only stations behind a
  candidate or open market are enabled. `source_down` after 2 consecutive failed slot rounds; `depth_stale` is measured
  from the slot hour (as `nwac`); `day.ends_at` must be <= `09:00` (the 13:00 slot must reach anchor + 120 min).
  Early YES can only land at the two daily slots (accepted, as `nwac`).
- **Consent gate (frozen source key, in the lock): `consent: {date, ref}`**, exactly as §20.18, now required for **`nwac`
  and `arpav`** (the loader's list `CONSENT_NETWORKS`, the one list: the loader, the slot schedule, the request cap, the recorder and the pricing tool all read it, and a test checks that every one's pinned host is in `fetch.ts` `CONSENT_HOSTS`): an `arpav` entry with a status other than `retired` without `consent` is
  refused (`refused: arpav needs the owner's recorded consent (consent: {date, ref}) before it is enabled or recorded
  (§20.25)`); `consent` on any other network is refused. Entries carry `consent: {date: "2026-12-04", ref: "granted by phone
  to the owner, 2026-12-04"}`. A runtime guard backs it: the fetcher refuses any request to `api.arpa.veneto.it` for a source without `consent` (`consent_missing`; `CONSENT_HOSTS`), robots and redirects included,
  and the display recorder skips such a source. If ARPAV asks us to stop, retire the entries; nothing else fetches.
- **Attribution:** `name` must start with `ARPAV ` (station name after it), `publisher` exactly
  `ARPAV – Centro Valanghe di Arabba` (en dash), `url` must start with `https://www.arpa.veneto.it/`. The display block's
  `station_note` ends with `Data: ARPAV – Centro Valanghe di Arabba (CC BY 4.0), https://www.arpa.veneto.it/.` (<= 200 characters in total).
  The website team shows the same credit (app data-credit switch; not part of this change).
- **Network limits:** `units: cm`; `tz: Europe/Rome`; `publish_lag_min` within R2.
- **Engine ids:** settlement engine `arpav-hs@1` (field `Altezza neve`); station-format parser `depth-arpav@1`; §20.4 pin:
  host `api.arpa.veneto.it`, field `Altezza neve`. §20.4 table gains the row `arpav` | `api.arpa.veneto.it` | `Altezza neve` (the HS sensor
  of the meteogram table; the website's backend) | 30 min | cm | consent-gated (§20.25).
- **Pricing (A27):** `oracle/tools/opening-odds/networks.ts` gets the plan `arpav` (host, key `^3[0-9]{8}$`, units cm,
  generic round check; one URL, the entry endpoint). The API's 60-68 h window holds only the last three local days, so a
  `price` run before about 11:00 local, whose newest three eligible mornings reach one day further back, sees the oldest
  morning without data and blocks (`station_gap`); run it between 12:00 and 12:59 or after 14:00 local (the request ledger blocks the local 11:xx and 13:xx hours). `price` and
  `attach` refuse an `arpav` source without `consent` as for `nwac`, and `price` goes through the shared request ledger of A21.2
  (every consent network; the run makes one request per station).
- **Known data properties (2026-12-04 research):** Monte Piana and Ornella each 136 snow-depth rows
  (2026-12-02 00:30 to 20:00 local), all strings, no null; Monte Piana 22-30 cm with 1-3 cm steps between half hours;
  the 08:00 anchor's lower median over +/-120 min absorbs most of it. Ra Valles (2592 m) is intermittent (empty series
  and absent from the listing at times): an entry is added only for a station with a recent full series.
  Only about 60 h are served, so no earlier season can be saved; the fixtures hold two real stations (Monte Piana, Ornella) fetched 2026-12-04 and, for the format, three cut times of Monte Piana (2026-12-02..04). A third body (Gilardon) was fetched once and not saved.
- **Tests:** from saved samples (`oracle/test/fixtures/depth/arpav/`, 2026-12-04): URL builder (exact string), parser
  (all-sensor body filtered to `Altezza neve`; key sets, `tipo`, unit, `success`, `meta`; string vs number `valore`;
  null; negative; 5 integer digits; exponent/empty/text; duplicates and unordered times; grid; a DST month; a future
  `aggiornamento`; mixed `codice`; no snow-depth rows; size and row caps), decimal-string mm (static no-float test), the
  §20.3 anchor at 08:00 Europe/Rome (07:00Z) on a real day, `final_url` binding in the engine and the recorder, loader
  rules (endpoint, host, name, publisher, url, units, tz, `data_tz` refused, code pattern, consent required, ends_at,
  hybrid accepted), the fetch guard and the consent-network list, the slot schedule, the attempt cap and the restart
  rule for `arpav`, the display recorder and the checker on an entry, the station-format file, the pricing plan, and
  no network request to the host.
- **Error kinds (as every depth network):** the reader throws on any refusal named above; the engine reports it as `schema`,
  and the signer raises its usual `parser_drift` alert on a failed parse.
- No `arpav` entry is added to `sources.yaml` in this change.

### 20.26 BC ASWS reader (BC River Forecast Centre automated snow weather stations)

Canadian west-coast and Kootenay markets (Whistler first) need an open depth network. The BC River Forecast
Centre (BC Ministry of Environment) runs about 140 automatic snow-depth stations (sonic sensors and snow pillows,
GOES satellite telemetry), several on or beside ski areas (Callaghan Creek 3A20P above Whistler, Silver Star
Mountain 2F10P, Morrissey Ridge 2C09Q near Fernie, Mission Creek 2F05P near Big White).

**Terms (checked 2026-12-04):** the data set "Current Season Automated Snow Weather Station Data" (the files `SD.csv`
(snow depth), `SW.csv`, `PC.csv`, `TA.csv`) is published under the **Open Government Licence - British Columbia
(OGL-BC 2.0)**: use "including for commercial purposes", the user must acknowledge the source with "Contains
information licensed under the Open Government Licence - British Columbia." No key, no login, no consent.
`https://www.env.gov.bc.ca/robots.txt` disallows only `/cgi-bin/`, `/wat/waterbot/BCGS_Maps/`, `/wgindex/` and
`/cos/chiefs/`; `/wsd/` is allowed (read 2026-12-04, separate command). Not resort controlled (a provincial agency; some
sites are run for BC Hydro, which is not a resort either). The data are provisional (quality checked after the season).

**Network `bc-asws`** (a depth network beside `nrcs-snotel`, `jma-amedas`, `eccc-swob`, `nwac`, `slf-imis`,
`suedtirol-meteo`; the §20.4 row): for `DEPTH_GAIN` entries (auto, hybrid or manual), the display recorder and the
admin tools. Fast station setup (§21) has **no** `bc-asws` format: a format's `data_url` must carry `{id}` (§21.1) and
this file carries every station, so a bookmark would download the whole file on its own schedule for one column; a
format can follow once §21 has a shared-body rule.
- **Endpoint** (exactly, the same for every entry; nothing else on the host):
  `https://www.env.gov.bc.ca/wsd/data_searches/snow/asws/data/SD.csv`. `allowed_hosts` = exactly
  `www.env.gov.bc.ca`. `SD_Archive.csv` (earlier water years) is never fetched by the oracle (only used to make test
  fixtures). `SW.csv` (SWE, mm), `TA.csv`, `PC.csv` are never read.
- **One body per round for every entry.** The file holds all stations (141 depth columns on 2026-12-04, 0.85 MB; it
  grows from 1 October by about 13 KB a day to about 5 MB at 30 September). A process fetches it **once per round**
  and every `bc-asws` entry reads its own column from that one body: the signer keys the fetch by (URL, slot) (the
  first source of a slot sends the request, every other `bc-asws` source of the same slot awaits and reuses that
  response, a failed fetch included, so a slot is never retried by a second source), the display recorder by (URL,
  tick time). Every source still archives the body under its own row (bodies are stored once by hash). Bodies of two
  checkers differ only at the newest end (and in hours that arrived later), never in the past of the 96 h window below.
  The fetcher's body cap is 5 MiB for every host; for `www.env.gov.bc.ca` it is **8 MiB** (`HOST_MAX_BYTES` in
  `fetch.ts`; the file never reaches 6 MiB), and the reader refuses a body over 8 MiB or over 8800 data rows or 400
  columns (a water year has at most 8784 hourly rows).
- **Decoding and scan cost (audit 2026-12-04).** Every body is decoded by the one `decodeBody` (UTF-8, malformed bytes
  refused, a leading BOM removed): the engines, the display recorder (live and restart rebuild), the evidence writer,
  `depth-anchors` and `verify-evidence`. The whole-file validation and the window are computed **once per (body
  sha-256, capture)** per process (a cache of 400 small tables) and every entry derives its own column from it, in the
  signer, the recorder's rebuild and the tools; the recorder's rebuild reads an archived body only when its table is not
  cached. A body with more than 8801 newlines is refused before any split (an 8 MiB body of newlines is refused at once).
- **Body** (CSV, UTF-8, CRLF line ends, no quoting): line 1 is the header `DATE(UTC)` then one column per station
  named `<ID> <station name>` (e.g. `3A20P Callaghan Creek`), ids unique; every other line is `YYYY-MM-DD HH:00` (UTC,
  minutes `00`, strictly ascending, unique, a gap is allowed) and exactly as many cells as the header. Any other
  shape (a first header cell other than `DATE(UTC)`, a header cell without `<ID> `, a repeated id, a double quote, a
  ragged row, a bad or off-grid or repeated or unordered time, no data row, the station's id absent or twice) refuses
  the whole response (`format`).
- **Station id:** `station.station_id` = the id before the first space of the header cell, `^[0-9][A-Z][0-9]{2}A?[A-Z]$`
  (e.g. `3A20P`, `1E03AP`, `2C09Q`). The reader needs exactly one header cell starting `<station_id> `.
  SWE-only sites (no depth column: 2A06P Mount Revelstoke, 2A31P Caribou Creek, 3B17P Wolf River Upper) cannot be entered
  (the id is absent from the file, the round is refused).
- **Cell** (the station's column only; other columns are not read): empty = missing (no reading). Else the raw token,
  grammar `-?\d{1,4}(\.\d{1,3})?` (the file has `22.0`, the archive `22`), centimetres; anything else (exponent, `NaN`,
  text, 5+ digits) refuses the whole response. **mm = the magnitude of cm x 10 cut to an integer toward zero on the
  decimal digits, then the sign** (`22.0` -> 220, `22.5` -> 225, `0.04` -> 0, `-0.4` -> -4; integer arithmetic on the
  string, no float; the `-50..0` and `max_hs_mm` rules are §20.3 item 1's).
- **Window, stamps and `through_ms`** (the reader is pure and uses only the body and the capture instant): `end` is the
  newest data row dated **at or before the capture** (the fetch instant of the round; rows dated after it cannot have
  been in the response and are ignored, a far-future row changes nothing; a body with no row at or before the capture is
  refused); only rows with `end - 96 h <= at <= end` are kept (an anchor of the newest 3 mornings plus its -120 min half is inside).
  `stamps` are the row times from that start up to and including **the station's newest non-blank cell**; `through_ms` is
  that newest non-blank time (null when the station has no cell in the window). So a station whose last hours have
  not arrived yet does not claim to have been read up to the file's last row: an anchor needs this station's own cell
  at `anchor + 120 min`, and a dead sensor never reaches its anchors. Readings are the valid cells of the window.
  The 96 h cut keeps archived parse results small (about 100 rows per entry and round).
- **Cadence and time zone:** hourly on the hour; UTC (the header literal is checked); `data_tz` is not allowed
  (refused at load). The entry's `tz` is the resort's zone (`America/Vancouver`; `America/Edmonton` for the Rockies);
  local 08:00 is 16:00Z in PST and 15:00Z in PDT.
- **Arrival lag (measured 2026-12-04):** the file is rebuilt at about :14 past each hour; readings arrive **1 to 2 hours
  after** the hour (the 19:00Z row held 5 of 141 values at 19:41Z, the 17:00Z row was complete). The anchor needs the
  cell at `anchor + 120 min` (10:00 local = 18:00Z for an 08:00 market), which is therefore usually there between
  19:00Z and 20:00Z: the normal hourly rounds and the §20.4 bursts (`anchor + 120 min` to `+ 240 min`) catch it.
  An **auto** `bc-asws` entry must have `publish_lag_min` of at least **180** (the loader refuses less; a manual entry
  carries no lag and is not checked) and entries are written with 240. A `consent` key is refused on `bc-asws` and
  `swob-bc-tran` (it is only allowed for the consent networks of `CONSENT_NETWORKS`: `nwac`, `lwd-bayern`, `arpav`, `lwd-smet`,
  `avalanche-canada`).
  The same data through ECCC SWOB (`bc-env-asw-<id>`) lags about 3 h and is not used.
- **Rate:** one request per round and process (about 24 hourly slots plus up to 9 burst slots per anchor day for an
  open market; at 0.85 MB now and up to 5 MB late in the season: at most about 0.2 GB per day and process); the display recorder
  adds one request per hour for all its `bc-asws` sources together, in the slot at **:20 UTC** (the
  file is rebuilt at about :14); the sources share the round of one slot even when they became due in different ticks (a
  restart, a new entry), and the round's capture is the shared response's own fetch instant. No conditional GET exists in `fetch.ts`.
- **Engine ids:** settlement engine `bc-asws-sd@1` (field `SD`; the one extract key); §20.4 pin: host
  `www.env.gov.bc.ca`, field `SD`. The entry's `endpoint` must be exactly the URL above.
- **Evidence:** the bodies of one round are the same for all entries, so a market's evidence bundle would hold one full
  body (up to 5 MB) per round and per market. For `bc-asws`, `depth/<capture>_bc-asws-<ID>.csv` is therefore a
  **column extract** (`bcAswsExtract`): the header cells `DATE(UTC)` and the station's own, and its rows within the 96 h
  window up to the capture, in the file's own byte form. Read by the same reader (same capture) it gives exactly the readings, stamps and `through_ms`
  of the full body (tested), and the full bodies stay in the archive under the fetch ids of `anchors.csv`. An extract that cannot be made is **loud**:
  `depth/<capture>_bc-asws-<ID>.csv.extract-failed.txt` holds the reason in the bundle (never a silent skip). `depth-anchors`
  and `verify-evidence` accept a full body or an extract (the file name must start with its capture time).
- **Attribution:** `name` must start with `BC ASWS `, `publisher` must be exactly
  `BC River Forecast Centre, Province of British Columbia`, `url` must start with
  `https://www.env.gov.bc.ca/wsd/data_searches/snow/asws/`. The display block's `station_note` ends with
  `Contains information licensed under the Open Government Licence - British Columbia.` (the licence's own statement;
  kept to at most 150 characters by hand, the web enforces 200).
- **Network limits:** `units: cm`; `publish_lag_min` at least 180 (above); `source_down` and `depth_stale` as for
  SNOTEL; `max_hs_mm` per entry (Whistler 4000). The entry's `tz` and `day.tz` are the resort's zone (§20.12).
- **Known data properties (2026-12-04, 3 seasons from `SD_Archive.csv`):** one decimal in the current file, integers in
  the archive; steps of 1 cm (0.5 cm at some sites); sensors drift 1-3 cm within a morning (the lower median of the
  ±120 min window absorbs that); blank hours are common (the 12-04 18:00Z row has 43 blank cells of 141; the
  window rule needs 3 valid readings of 5); stations drop out for days (Toby Hub 2A36P, Turtle 1F07P silent). The
  snow-depth rise of a day is the difference of two anchors, so a pillow that is not a depth sensor (flat series)
  never invents snow.
- **Tests:** `oracle/test/fixtures/depth/bc-asws/` (README.md): the real 2026-12-04 19:41Z body trimmed to its header and
  the rows since 11-30, and column extracts of three past seasons (2023-24, 2024-25, 2025-26) from `SD_Archive.csv`
  around the largest one-day rise of Callaghan Creek in each, plus the WFS station list. Reader (mm conversion by
  digits, empty cells, window and through rules, every refusal), the §20.3 anchors of the three seasons by hand, the
  shared-fetch rule (one request per slot for several entries, signer and recorder), the checker and recorder on an
  entry, loader rules, the evidence extract round trip, `depth-anchors`, the opening-odds plan, the 8 MiB host cap, and
  no network request to the host from any test.
- **Error kinds:** as every depth network (the reader throws, the engine reports `schema`, the signer raises its usual
  `parser_drift`). A bad cell in another station's column is **not** read and never refuses this entry; a structural
  fault (ragged row, bad time) refuses the response for every entry (accepted for devnet: liveness only).
- No `bc-asws` entry is added to `sources.yaml` in this change. First entry (2026-12-06, entries batch 1): 481 Whistler
  Blackcomb on 3A20P Callaghan Creek.

### 20.27 SWOB partner path `bc-tran` (BC Ministry of Transportation stations)

The MSC Datamart also carries partner networks (`.../swob-ml/partners/<network>/...`). The BC Ministry of
Transportation and Infrastructure (MoTI) Avalanche and Weather Programs run about 185 highway and avalanche-path
stations (`bc-tran`); the ones with an `snw_dpth` element report hourly with `qa_summary` 100 (RED Mountain:
Strawberry Pass 32221; Panorama: Little Dragon Snow 37223; Whitewater: Southridge 31321). They are served under the ECCC
Data Servers End-use Licence, which allows commercial use and asks for the originator's attribution; the
partner's own notice ends "All rights reserved" (its text is the file's `data_attrib_not`). **Decision
2026-12-04:** the federal ECCC open licence is enough; no courtesy email to MoTI. Credit: "Environment and Climate
Change Canada / BC Ministry of Transportation". `dd.weather.gc.ca` has no robots.txt (404, read 2026-12-04).

**A sibling network `swob-bc-tran`, not an extension of `eccc-swob`.** The §20.4 pin is one host, one engine and one
field per network; `eccc-swob` is pinned to the element `avg_snw_dpth_pst5mts`, a 4-letter station id, the `msc_id`
check and the path `.../swob-ml/<YYYYMMDD>/<ICAO>/`, none of which fits: the partner element is `snw_dpth` (a different
field, which an engine pin must name), the station id is 5 digits (`stn_id` 31321, `msc_id` `BC_TRAN_31321`), and the
path is `.../swob-ml/partners/bc-tran/<YYYYMMDD>/<id>/YYYY-MM-DD-HH00-bc-tran-<id>-AUTO-swob.xml`. A sibling keeps every
existing `eccc-swob` entry, parser id and lock hash untouched, and the engine, loader and plan stay one-to-one with the
network. It shares the strict tag reader, the hour-completeness rule and the round shape of §20.11.
- **Real file (2026-12-04, 31321):** `<element name="stn_id" value="31321"/>`, `msc_id` `BC_TRAN_31321`, `data_pvdr`
  `BC-TRAN`, `date_tm` `2026-12-04T18:00:00.000Z`, and `<element name="snw_dpth" uom="cm" value="70"><qualifier
  name="qa_summary" uom="unitless" value="100"/></element>` (`MSNG` with `qa_summary` -10 when the sensor is off:
  Panorama 37291, Little Dragon 37222). The file for hour HH appears about 40 minutes after the hour (the 18:00Z file
  was written 18:40Z), so the current hour's 404 is normal (as §20.11).
- **Endpoint** (exactly): `https://dd.weather.gc.ca/today/observations/swob-ml/partners/bc-tran/YYYYMMDD/<id>/YYYY-MM-DD-HH00-bc-tran-<id>-AUTO-swob.xml`
  with the three tokens replaced per hour; `allowed_hosts` exactly `dd.weather.gc.ca`. The rolling day directory holds
  about 24 h; the 30-day archive is `https://dd.weather.gc.ca/YYYYMMDD/WXO-DD/observations/swob-ml/partners/bc-tran/...`
  (**30 days only: the Datamart has no earlier seasons, so the fixtures cover this season only**).
- **Round, snapshots, schedule, evidence:** exactly §20.11 (6 hourly files, the newest hour's 404 allowed, one snapshot
  per round, hour completeness for the anchor window, recorder file name `<YYYYMMDD>_<HH>.xml`), including the
  recorder's whole-round rebuild rule and the evidence names `<capture>_<YYYYMMDD>_<HH>.xml`.
- **Reader** `swobBcTranDepth(xml, {stationId, hour})`: the same strict XML reader as `swobDepth`. The file must carry
  `stn_id` equal to `station_id` **and** `msc_id` equal to `BC_TRAN_<station_id>` (both required; any mismatch or
  absence refuses the file), `data_pvdr` (when present) equal to `BC-TRAN`, `date_tm` in the URL's hour. Value: the
  element `snw_dpth` (once, in `elements`), `uom` must be `cm`; `MSNG` is no reading; otherwise a plain decimal
  (`-?\d{1,5}(\.\d{1,6})?`, else the file is refused) converted exactly as §20.11 (`cmToMm`, floor, once); a
  `qa_summary` other than `100` gives no reading; a missing element gives no reading (the time still counts for
  `through_ms`). Never read: `snwfl_*` (new-snow elements), `pcpn_*`.
- **Sources:** `station: {name, network: swob-bc-tran, station_id (5 digits), lat, lon, elevation_m, distance_km}`;
  `data_tz` and `msc_id` are not allowed (the file times are UTC and the `msc_id` follows from the id). `name` must
  start with `BC MoTI `, `publisher` must be exactly
  `Environment and Climate Change Canada / BC Ministry of Transportation`, `url` must start with
  `https://dd.weather.gc.ca/`. `units: cm`; `tz` the resort's zone; `publish_lag_min` within R2
  (120..2160; 180). The display block's `station_note` ends with `Data: Environment and Climate Change Canada / BC
  Ministry of Transportation.`
- **Engines:** settlement `swob-bc-tran-depth@1` (field `snw_dpth`), station-format parser `depth-swob-bc-tran@1`
  with the format file `oracle/station-formats/swob-bc-tran.yaml` (`data_url` with `{hour_utc}` as for `eccc-swob`,
  `station_id` pattern `^[0-9]{5}$`).
- **Known data properties:** sensors on avalanche paths go `MSNG` for days (Panorama 37291 and Little Dragon 37222 on
  2026-12-04); an entry is added only for a station with a recent full series. Southridge 31321 read 70-72 cm on
  12-03 and 12-04 (anchors 710 and 710 mm).
- No `swob-bc-tran` entry is added to `sources.yaml` in this change. First entry (2026-12-06, entries batch 1): 482 Shames
  Mountain on 52401 SHAMES (7-day series 12Z-19Z checked: 55 of 56 files, qa_summary 100).

**Opening odds (pricing A27).** `oracle/tools/opening-odds/networks.ts` gains plans for `bc-asws` (host
`www.env.gov.bc.ca`, key `^[0-9][A-Z][0-9]{2}A?[A-Z]$`, cm, generic round check: the one endpoint URL, fetched once for
the three mornings) and `swob-bc-tran` (host `dd.weather.gc.ca`, key `^[0-9]{5}$`, cm, round check with the SWOB 404 rule).

### 20.30 Avalanche Canada station reader, consent-gated

Canadian west-coast and Rockies markets (Whistler first) need an open depth network beyond the BC River Forecast
Centre (§20.26). Avalanche Canada publishes a weather-station service (`weather.prod.avalanche.ca`) with hourly
readings of about 159 stations (BC Ministry of Transportation and Infrastructure, Parks Canada, Avalanche Canada's
own, Kananaskis, Avalanche Quebec, Alberta, Yukon). The network was approved on 2026-12-05; the first stations were picked in a separate review. (§20.28 and §20.29 are reserved for other branches.)

**Terms and consent (checked 2026-12-05):** the API is documented at `https://avalanche.ca/api-docs` (two endpoints
used here, no key, no authentication). `weather.prod.avalanche.ca/robots.txt` answers 404 (no rules; read first, in its
own request, on 2026-12-05); `avalanche.ca/robots.txt` disallows nothing for us. The api-docs page states no terms of
use for automated reading, so **Avalanche Canada consented to the owner on 2026-12-05** (scope: a few requests per
hour, with attribution). It is recorded per entry as
`consent: {date: "2026-12-05", ref: "granted to the owner, 2026-12-05"}`, as for NWAC (§20.18). So the network is
**consent-gated** like `nwac`, `lwd-bayern`, `arpav` and `lwd-smet`. The sensors belong to the operators named in the
station list (`source`); some are government or resort-adjacent. A station is not treated as resort controlled
unless the station list's `source` says so (the entry writer checks `source` in the list).

**Network `avalanche-canada`** (a §20.4 row, a depth network): for `DEPTH_GAIN` entries (auto or manual,
`hand_fallback` allowed on devnet, §20.15) and the display recorder. Fast station setup (§21) has no format file for
this network in this change: it is consent-gated (a bookmark is refused without consent) and its window needs a
placeholder the format language lacks; the station-only parser id `depth-avalanche-canada@1` is registered so a later
format can use it.

- **Endpoint (exactly; nothing else on the host).** One station per request, JSON, GET, no key:
  `https://weather.prod.avalanche.ca/stations/<ID>/measurements?fromDate=<FROM>&toDate=<TO>`, the two query parameters
  in that order. `<FROM>` and `<TO>` are `YYYY-MM-DDTHH:00:00Z` (UTC, whole hours, `:` unencoded as the API's own
  examples). The entry's `endpoint` is the template with the placeholders `FROM_ISO` and `TO_ISO`
  (`avalancheCanadaEndpointFor(id)` in `sources.ts`); `allowed_hosts` = exactly `weather.prod.avalanche.ca`. The
  station list (`/stations`) is **not** fetched by the oracle (it gives name, position, elevation, `timezone`,
  `source` for whoever writes an entry; one manual request). The forecast host and the site's API key are never used.
- **Request window per round (one request per round).** Deterministic from the round's slot, so every checker asks
  for the same URL (§20.14.2): `TO` = the slot floored to the hour; `FROM` = `TO` - 36 h
  (`avalancheCanadaWindowIso(slotMs)`). The service answers inclusive at both ends (checked 2026-12-05 against a past
  window) and keeps history, but only the last day and a half is needed: the 08:00 local anchor +/- 120 min is
  06:00-10:00 local (five hourly rows), and for a round at 11:00 or 13:00 local the window starts at 23:00 of the day
  before yesterday or at 01:00 yesterday, so it holds yesterday's whole anchor window as well as today's (for any
  `ends_at` from 03:00 on, the loader's lower bound). The display recorder uses the same form with its own slot (hourly
  at :07 UTC).
- **Station id:** `station.station_id` = the service's `stationId` as decimal text in quotes, `^[1-9][0-9]{0,3}$`
  (1..9999, no leading zeros; today 1..159; e.g. `"20"` Blowdown Mid, 1890 m). The ledger key is
  `avalanche-canada:<id>`. The URL carries the id and every row repeats it as the JSON **number** `stationId`.
- **Body (JSON, read from the raw text: no float, no duplicate key, nesting at most 8).** A **JSON array** of row
  objects (as served 2026-12-05, newest first, up to 168 rows for the default 7 days; the oracle accepts any order and
  sorts ascending). The service's documentation draws the array under the name `measurements[]`; a body that is an
  object, a string or anything but an array is refused. Per row: `stationId` (a JSON number that must equal the entry's
  id), `measurementDateTime` (a string, below) and `snowHeight` (total snow depth in centimetres: a number, `null`, or
  the key **absent** = no reading; real rows without the sensor value omit the key). Every other key (`hourlyPrecip`,
  `airTemp*`, `relativeHumidity`, `stationPressure`, wind, `newSnow`, `hourlySnow`, ...) is ignored; **`newSnow` and
  `hourlySnow` are never read** (the market settles on depth, §20.3). Refused (whole response, `format`; the engine
  reports `schema`): not an array; an empty array (no data is not zero snow); more than 400 rows; a body over 256 KiB
  (262 144 bytes); a row that is not an object; a duplicate key in a row; `stationId` absent, not a number, or not the
  entry's id (a string `"20"` too); `measurementDateTime` absent or malformed; **two rows with the same
  `measurementDateTime`**; a `snowHeight` of another type (string, boolean, array, object); a number outside the grammar
  below (exponent, `NaN`); and a body in which **no** row has a `snowHeight` key (a renamed field is drift, not "no
  snow"). A single row without `snowHeight` or with `null` is a time without a reading (counted in `stamps` and
  `through_ms`, never 0).
- **Timestamp, strict.** `measurementDateTime` is exactly `YYYY-MM-DDTHH:00:00Z`: UTC, the literal `Z`, minutes and
  seconds `00`, no fraction, no offset, a real calendar date (hourly grid on instants; a station that reports off the
  hour is refused as a whole, so no entry is written for it). No daylight-saving rule applies: the entry's `tz` only
  places the local 08:00 anchor. Rows dated **after the capture** are dropped by the snapshot builder (R4), as for every
  network; a row **outside the request window** (before `FROM` or after `TO`, when the request URL is known) refuses the
  whole body (a wrong or ignored window).
- **Depth value, integer only (engines static rule: no float parsing).** The raw `snowHeight` token, grammar
  `-?\d+(\.\d+)?` (the service writes integers today; a fraction is tolerated, only the first digit counts).
  **mm = the magnitude of cm x 10 cut to an integer (toward zero), then the sign applied, and -0 becomes 0**, computed
  on the decimal string (integer part x 10 + first fraction digit; the `suedtirolMm` conversion, §20.21): `56` ->
  560 mm, `56.4` -> 564, `0.04` -> 0, `-0.04` -> 0 (never -0). A negative token gives a negative mm, so §20.3 item 1
  applies as for every network (-50 <= mm <= 0 reads as 0, below -50 is invalid); a magnitude of 5 or more integer
  digits is an invalid reading, not a refused body; above `max_hs_mm` an invalid reading. `null` / absent is
  `missing`, never 0. cm -> mm (x 10) is the only conversion; entries are `units: cm`.
- **Binding to the station.** The request URL must be exactly the station's URL form (the host, the path with this id,
  the two parameters, `FROM` < `TO`, at most 8 days apart, whole hours), the response's `final_url` must equal the
  request URL (**a redirect is refused**: the fetcher does not follow one, and an engine refuses a response whose
  `final_url` differs), and every row's `stationId` must equal the id: the URL and the body must name the same station. Saved bodies are named `avalanche-canada-<ID>.json`; the offline tools
  (admin depth-anchors, `verify-evidence`) refuse a file whose name does not carry the entry's id.
- **Content type and decoding.** Only `application/json` (a `; charset=utf-8` suffix is allowed) is read; `text/plain`
  and anything else is `schema`; the display recorder refuses the same way (a live response of another type is no
  depth, an archived row of another type is not read). The body is decoded with `decodeBody` (UTF-8, malformed refused,
  a BOM removed, §20.26).
- **The §20.3 rules (v4.1, §20.17) are unchanged:** at least 3 valid readings within +/- 120 min of the 08:00 local
  anchor (five hourly rows at most), the lower median, half within 100 mm, 10 mm daily floor for new markets. A
  snapshot qualifies when its newest timestamp, a reading or not, reaches anchor + 120 min, **and** the newest row at
  or before anchor + 120 min carries a `snowHeight` key (a row the service published without the key is not yet that
  hour's sensor value; a `null` value counts as carrying the key). The reader lists the rows without the key
  (`DepthParse.keyless`, in the round as `depth.keyless`, only for this network) and `resolveAnchor` applies the rule
  for every consumer (checkers, `depth-anchors`, evidence, the display recorder).
- **Cadence and lag:** hourly. Observed 2026-12-05: the 10:00Z row was served at 10:45Z (about 45 min), so the 10:00
  local row is there by 10:45 local, before the 11:00 slot; 13:00 is the retry. `publish_lag_min` is written 180.
- **Rate and schedule (our promise: "a few requests per hour"; the NWAC mechanism applies unchanged, §20.18):**
  - **checkers:** two slots a day, **11:00 and 13:00** in the entry's `tz`, each client independently, no hourly rounds
    and no 15-minute bursts; `recording` uses the same slots; one request per round.
  - **display recorder:** hourly at :07 UTC, one request per station. The recorder never fetches in a way that skips the
    cap: it writes the attempt first.
  - **hard cap, persistent:** each client records every request attempt before sending it and sends at most 2 per
    source in any 60 minutes (`rate_cap`), across crashes and restarts; a restart makes no request at a time that is not
    a slot (catch-up of the latest slot of the local day, once). Per station and day: 24 + 3 x 2 = 30 requests, about
    1.25 an hour; only stations behind a candidate or open market are enabled.
  - `source_down` after 2 failed slot rounds; `depth_stale` as for `nwac`; `day.ends_at` between 03:00 and 08:00 (the
    loader refuses any other: with the 36 h window the 13:00 retry then still holds the previous day's whole anchor window).
  - **pricing (A27):** `price` is a client too and goes through the same ledger (at most 1 request per station per rolling
    60 minutes, none in the local 11:00-11:59 and 13:00-13:59 hours of the entry's `tz`). **One request per run:** the
    round check asks for ONE window covering the newest three eligible mornings (`FROM` = the oldest anchor - 2 h
    floored to the hour, `TO` = the run time floored to the hour; at most 8 days), so the three anchors share one URL.
- **Consent gate (frozen source key, in the lock): `consent: {date, ref}`**, now allowed for and required of
  `avalanche-canada` (`CONSENT_NETWORKS` in `sources.ts`, the one list: the loader, the slot schedule, the request cap,
  the recorder and the pricing ledger read it; a test checks that every consent network's pinned host is in `fetch.ts`
  `CONSENT_HOSTS`). An entry with a status other than `retired` without `consent` is refused (`refused:
  avalanche-canada needs the owner's recorded consent (consent: {date, ref}) before it is enabled or recorded
  (§20.30)`); the fetcher refuses `weather.prod.avalanche.ca` (and any subdomain; robots and redirect hops included) for a
  source without `consent` (`consent_missing`, before any network use); the display recorder skips such a source; `price`
  and `attach` refuse it. **One live entry per station:** the loader refuses two non-retired entries of `avalanche-canada`
  with the same station id, whatever the settlement kind (the recorder fetches every enabled or recording depth source,
  so a twin would double the requests). If Avalanche Canada asks us to stop, retire the entries; nothing else fetches.
  **At most 10 non-retired `avalanche-canada` entries** (`AVALANCHE_CANADA_MAX_ENTRIES`; the loader refuses the 11th,
  `sources.yaml: N enabled or recording avalanche-canada entries; at most 10`): the consent covers 5-10 stations, as
  the NWAC and Lawinenwarndienst Bayern consents this one shares the wording of. **Entries 500-507** (2026-12-05, hybrid
  auto with `hand_fallback`, 08:00 in the zone the station list gives, consent as above, its scope confirmed
  network-wide by the owner the same day, the station owner named in `notes`): 500 Lake Louise / 110 Bosworth Lower
  (Parks Canada), 501 Sunshine Village / 122 Sunshine (Parks Canada), 502 Revelstoke / 165 Klotz (Parks Canada; the
  list's zone is America/Vancouver), 503 Fernie / 130 Morrissey High (BC Ministry of Transportation and Infrastructure),
  504 Red Mountain / 75 Strawberry Pass (BC MoTI; patchy feed, the backup 23 Blueberry is not added), 505 Whitewater /
  22 Southridge (BC MoTI), 506 Panorama / 87 Little Dragon Snow (BC MoTI; the same sensor as the parked SWOB-ML 37223,
  which stays unused), 507 Banff Norquay / 159 East End of Rundle (Kananaskis Country; added after one live request
  showed `snowHeight` with 5 readings in the 08:00 +/- 120 min window on 12-03 and 12-04; the in-band 122 Sunshine is
  not shared, one live entry per station). Kicking Horse, Big White and Sun Peaks have no qualifying station.
- **Fetch cap:** `fetch.ts` `HOST_MAX_BYTES` gives `weather.prod.avalanche.ca` a body cap of 256 KiB (the real 168-row,
  7-day body is about 33 KB; the generic 5 MiB cap is far above need). The reader refuses a larger text too.
- **No redirects followed, hosts never fetched.** For `weather.prod.avalanche.ca` the fetcher does not follow a
  redirect: the first 3xx is returned as it is (status 3xx, `final_url` = the request URL), with no follow-up request;
  the engines refuse a non-200 status. `avalanche.ca`, `www.avalanche.ca` and `api.avalanche.ca` (the site and its web
  API, exactly these three names, not their subdomains) are never fetched: the fetcher refuses them as a host (first
  request and every redirect hop, `text.ts` `NEVER_FETCH_HOSTS`) and the loader refuses them in `allowed_hosts`. The
  entry `url` (the display link, `https://avalanche.ca/...`) is never requested.
- **Engine ids:** settlement engine `avalanche-canada-hs@1` (field `snowHeight`); station-only parser
  `depth-avalanche-canada@1`; §20.4 pin: host `weather.prod.avalanche.ca`, field `snowHeight`.
- **Attribution:** `name` must start with `Avalanche Canada ` (e.g. `Avalanche Canada Blowdown Mid (20)`), `publisher`
  must be exactly `Avalanche Canada`, `url` must start with `https://avalanche.ca/`. The display block's `station_note`
  ends with `Data: Avalanche Canada (avalanche.ca).` (<= 150 characters in total). A general site credit is part of the web
  app.
- **Network limits:** `units: cm`; `tz` one of the zones the station list uses (`America/Vancouver`,
  `America/Edmonton`, `America/Dawson_Creek`, `America/Creston`, `America/Whitehorse`, `America/Montreal`); `data_tz`
  is not allowed (times are UTC); `publish_lag_min` within R2 (120..2160).
- **Evidence:** the exact body bytes of each round go into the evidence bundle as `depth/<capture>_avalanche-canada-<ID>.json`
  (signer evidence), and `verify-evidence` and the admin `depth-anchors` tool read them through `parseEvidenceBody`
  (`evidence-bodies.ts`, `EVIDENCE_BODY_NETWORKS`), which binds the file name to the entry's station id.
- **Pricing (A27):** `oracle/tools/opening-odds/networks.ts` gets the plan `avalanche-canada` (host
  `weather.prod.avalanche.ca`, key `^[1-9][0-9]{0,3}$`, units cm, generic round check, `consent: true`); see
  docs/pricing.md A27 note.
- **Known data properties (2026-12-05 research):** Blowdown Mid (20, 1890 m, BC MoTI): 56 cm, integers, steps of 0-3 cm
  between hours (sensor noise; the lower median absorbs it); some hours have no `snowHeight` key (sensor gap) and some
  hours no row at all (a past window of 33 hours held 31 rows). The service's documentation promises no history depth;
  a request for 2025-02-10..11 returned data. Nothing near Whistler alpine (>= 1800 m, 25 km) exists in the list
  (nearest: Blowdown Mid 58.8 km, Brandywine 496 m 14 km), so the first entries are elsewhere.
- **Fixtures:** `oracle/test/fixtures/depth/avalanche-canada/` (README.md there): the real default-window body of
  station 20 (2026-12-05, season 2026-27) and real windows of station 20 for 2025-02-10/11 (season 2024-25) and
  2024-02-12/13 (season 2023-24), recorded with 3 data requests in all. The refusal cases are derived byte for byte from
  the real bodies by the helper (`wrong stationId`, `duplicate time`, `bad timestamp`, `text value`, `null`, `negative`,
  `rows after capture`, `oversized`).
- **Tests:** URL builder (exact string, window from a slot, token fill), parser (real bodies; absent / null
  `snowHeight`; negative and -0; 5 integer digits; wrong, string and absent `stationId`; duplicate, bad, off-grid and
  fractional-second timestamps; a row outside the window; text value, exponent, boolean; not an array; empty; 401 rows;
  oversized body; no row with `snowHeight`), decimal-string mm (static no-float test), the §20.3 anchor at 08:00 local
  on a real day, rows after the capture dropped, loader rules (endpoint, host, name, publisher, url, `data_tz` refused,
  id pattern, consent, tz, units, `day.ends_at`, one live entry per station, at most 10 live entries, the never-fetched
  hosts in `allowed_hosts`), the real entries 500-507 (station list, 25 km, band, consent, lock, display), the fetch guard
  (consent host, byte cap, one request on a 3xx, the site and API hosts refused), a snapshot whose newest row up to anchor
  + 120 min has no `snowHeight` key (`avalanche-canada-keyless.test.ts`), the display recorder's content-type refusal,
  the schedule (two slots, restart catch-up), the attempt cap in the checker and the recorder, the redirect refusal in
  the engine and the recorder, the content type, the evidence name binding, the admin and `verify-evidence` paths, the
  pricing plan and ledger key, and the completeness lists (adapter, r2a, r2b, a27, evidence-bodies, consent lists).
  No test or tool requests `weather.prod.avalanche.ca`.
- **Error kinds (as every depth network):** the reader throws on any refusal named above; the engine reports it as
  `schema`, and the signer raises its usual `parser_drift` alert on a failed parse.

## 21. Fast station setup (formats and bookmarks) (docs/oracle.md, approved 2026-12-01; no SPEC change)

> Status: **approved 2026-12-01** (D54–D59), with D56 amended: PowScout's
> `depth_now` is compared with **our reading at the same instant** (the reading nearest to PowScout's stated station
> time), not with our latest reading. Display only: it extends the D39 display recorder (§13.3a, §14.7) and changes **no**
> settlement rule, no signer, no key holder, no keeper and no program. Compatible with milestone S (§19) and
> O24: the recorder still never settles, and nothing it reads from the synced folder or writes is read by
> settlement code. Promotion to settlement (§21.8) stays the slow lane and waits for D46–D53 (§20).
> `oracle/display-parsers.yaml` (manual resort sources, §13.3a) is unchanged and keeps working beside this.

**In plain words**

1. A **format** is a recipe for reading one family of weather stations (for example "US SNOTEL" or "Météo-France
   daily files"): where the numbers live, how to read them, in what units and time zone. Recipes are written once,
   tested and reviewed, and ship with the software.
2. A **bookmark** is a small card for one station: which recipe, the station's code, its height and position,
   and the resort it is near. When PowScout names a station from a family we already have a recipe for, the
   data-verifier turns it into a bookmark in a few minutes with a checking tool. No new code, no reinstall.
3. Before the recorder sees a bookmark, a checker step (`sync-stations`) refuses anything odd: unknown recipe,
   a web address that is not the station family's official site, sites that ask robots not to read them, and
   tricky addresses. Each station is handled on its own, so one bad card never stops the others.
4. The website shows these numbers with the words **"unverified station, display only"**. They never decide a
   market. Turning a station into one that settles markets is the slow, careful path of §20 and needs your OK.

### 21.1 Formats (`oracle/station-formats/<name>.yaml`, in the repo and the release)

A format is reviewed data that names one registered engine (§3.3) and fixes everything a station of that family
shares. Plain YAML (the `parseYamlPlain` rules of §3.9: no anchors, tags, merge keys or non-plain values), UTF-8,
≤ 16 KiB, exactly these keys (all required unless marked optional; unknown or missing keys refuse the file):

| Key | Type / rule |
|---|---|
| `version` | `1` |
| `name` | `^[a-z][a-z0-9-]{1,30}$`; equals the file name without `.yaml` |
| `rev` | integer ≥ 1; any change to the file needs `rev + 1` (the format id is `<name>@<rev>`) |
| `title` | text ≤ 100 (§21.4 text rules), shown on the site |
| `networks` | 1–8 texts ≤ 64: the exact network names (case-insensitive ASCII compare after trimming) that map a PICK's `station_N_network` to this format; a name may appear in only one format |
| `measures` | `depth` (current snow depth at a reading time) \| `new_snow` (dated daily new snow) |
| `engine` | a registered engine id (`ENGINES`, §3.3): a network code engine (`meteoswiss-nime@1`, `geosphere-klima@1`, `meteofrance-quot@1`, `jma-etrn@1`, `acis-stndata@1`, later the §20.4 `depth-*@1`) or a generic one (`json-path@1`, `html-fields@1`, `text-regex@1`) |
| `extract` | the engine's extract block (§3.3 rules; must pass `create(extract)`); `{id}` may appear only where the engine compares a station id |
| `report` | optional `{field, stamp}` as §13.3a; required when `measures: depth` with a generic engine (the value is the depth, the stamp its reading time) |
| `station_id` | `{pattern, max_len}`: an anchored ASCII regex whose matches use only `[A-Za-z0-9:_.-]`, `max_len` ≤ 32 |
| `hosts` | 1–3 hostnames: the **only** hosts the recorder may fetch for this format (data, robots.txt, every redirect hop); each passes §21.4 host rules |
| `data_url` | URL template; placeholders only `{id}`, `{id_lower}`, `{id_upper}`; every expansion must pass §21.4 with a host in `hosts` |
| `page_url` | optional URL template (same placeholders) for the human page on the official site, or `null` |
| `page_hosts` | hosts allowed for a bookmark's `page_url` (may equal `hosts`) |
| `metadata` | `{url: <template>, engine, extract}` reading `name`, `lat`, `lon`, `elevation_m` from the network's own station list, or `null` (then the data-verifier enters them from the official station page, §21.6) |
| `units` | `cm` \| `mm` \| `in` (and `decimal_comma`, `encoding`, `markers` exactly as §3.9) |
| `max_mm` | integer: a value above it is `range` (depth formats ≤ 8000; new-snow formats ≤ 2000) |
| `time` | `{payload: utc \| offset \| network_fixed \| station_fixed, network_tz?}`: how timestamps in the data are read. `network_fixed` names one fixed-offset zone for the whole family (e.g. `Asia/Tokyo`); `station_fixed` makes the bookmark's `data_tz` required (a fixed-offset zone: `UTC` or `Etc/GMT±N`, e.g. SNOTEL's local standard time) |
| `day` | for `new_snow`: the §3.9 `day` block (`tz` may be `station` = the bookmark's `data_tz`); for `depth`: absent |
| `anchor_tz` | list of IANA zones a bookmark of this family may name (e.g. SNOTEL: the US mountain and Pacific zones) |
| `schedule` | `{fetch_at: ["HH:MMZ", …]}` (daily files, ≤ 4 entries, D24) or `{every_min: 30…360}` |
| `settle_ok` | `false`, or `true` only for a network code engine that §11.2/§20.4 admits for settlement with pinned host and field (§21.8) |

**Who writes formats.** A format is code-reviewed data: it is added in a normal change with a recorded fixture
body and expected parse (`oracle/test/fixtures/formats/<name>/`), passes the test-engineer's tests and the
code-reviewer, and ships with a release (§14.7 `install`). A generic-engine format is for a **site family**
(one publisher, one page layout); per-site parse rules never live in a bookmark. A format is never hot-loaded
(D55). Format regexes must pass the existing engine pattern checks and a review for catastrophic backtracking.

### 21.2 Bookmarks (`oracle/stations/<bookmark_id>.json`)

One JSON object per file, UTF-8 without BOM, LF, ≤ 4 KiB, exactly these keys (unknown, missing or duplicate keys
refuse it; `null` only where shown):

```
{ "v": 1,
  "bookmark_id": 900001,                     // integer 900000..999999, equals the file name, never reused
  "format": "snotel-awdb@1",                 // <name>@<rev> of a format in the release
  "station_id": "1308:UT:SNTL",              // matches the format's station_id pattern
  "name": "Snowbird SNOTEL",                 // §21.4 text, <= 64 (from network metadata when available)
  "network": "NRCS SNOTEL",                  // one of the format's networks
  "data_url": "https://…",                   // exactly the format's data_url expanded with station_id
  "page_url": "https://…" | null,            // the format's page_url expanded, or an official page on page_hosts
  "lat": 40.5690, "lon": -111.6580,          // -90..90, -180..180, <= 6 decimals
  "elevation_m": 2938,                       // integer -500..9000
  "resort": "Snowbird", "region": "Utah",    // §21.4 text <= 64; region in config/regions.yaml
  "resort_lat": 40.5810, "resort_lon": -111.6570,
  "distance_km": 1.34,                       // recomputed (haversine, §3.9) within 0.05 km; <= 30
  "data_tz": "Etc/GMT+8" | null,             // required iff the format's time.payload is station_fixed
  "anchor_tz": "America/Denver",             // in the format's anchor_tz list
  "metadata": { "method": "network" | "manual", "url": "https://…", "checked_at": "YYYY-MM-DDTHH:MM:SSZ" },
  "status": "display" | "settle",
  "source_id": null | 412,                   // null for display; for settle, see 21.8
  "from_pick": { "storm_id": "…", "run_time_utc": "…Z", "n": 1 } | null,
  "created_at": "YYYY-MM-DDTHH:MM:SSZ" }
```

- One bookmark per `(format name, station_id)`; at most 3 per `resort` (D57); at most 200 in total.
- `bookmark_id` is never a `sources.yaml` id (refused if it is) and is never reused: removed ids go into
  `oracle/stations/retired.json` (`{"v":1,"ids":[…]}`), and a new id must be above every used or retired id.
- A bookmark cannot carry a host, an engine, an extract or report rule, a cadence or a unit: those come only
  from its format.
- The recorder fetches **the expansion** of the format's `data_url`, never a URL typed into a PICK; the stored
  `data_url` is there so a person can read the file and so the hash covers it.

### 21.3 Where they live and who writes them

| Place | What | Owner, mode | Writers |
|---|---|---|---|
| `oracle/station-formats/` (repo) → `/opt/pow-display/oracle/station-formats/` (release) | formats | root-owned release (§14.7) | a reviewed change; the operator's `install` |
| `oracle/stations/` (repo, main checkout `~/pow-markets`) | bookmarks, `retired.json` | the main account | the data-verifier through `station-setup` (§21.6); the operator (removal) |
| `/var/lib/pow-display-stations/` | synced bookmarks: `gen-<UTC stamp>-<n>/` folders and a `current` symlink | `root:root` 0755, files 0644 | **only** root via `devnet-display-system.sh sync-stations` |
| `/var/lib/pow-oracle-feed-display/stations/` | station feed (§21.7) | `pow-display` 0755, files 0644 | only the recorder |

The recorder reads the synced folder read-only (`ProtectSystem=strict`); `check` proves it cannot write there.
Signers, key holders and the keeper never read either `/var/lib/pow-display-stations` or the station feed (O42).

### 21.4 Validation rules (shared by `station-setup`, `sync-stations` and the recorder; `oracle/src/stations.ts`)

`stations.ts` is pure (no network, no file writes) except the robots/test step, which `sync-stations` and
`station-setup` run through `fetch.ts`. It imports only `adapter.ts`, the engines, `sources.ts` parsing helpers
and `text.ts`; never pins, settle, signer, keyd or keeper code. It exports `loadFormats(dir)`,
`checkBookmark(bytes, ctx) → {ok, bookmark, sha256} | {ok:false, reason, detail}`, `stationEntry(format,
bookmark)` (the display-only `SourceEntry` the engine needs: endpoint = expanded `data_url`, `allowed_hosts` =
format `hosts`, units, markers, day, `max_daily_mm` = `max_mm`, station block; it skips the D21/D47 placement
checks, which apply only at promotion) and `urlProblem(text, hosts)`.

**URL rules** (every `data_url`, `page_url`, `metadata.url`, and every template expansion; also the format's
`hosts`). Refused unless all hold:
1. The text is ≤ 300 characters of printable ASCII (0x21–0x7E): no spaces, controls, backslashes or non-ASCII
   characters (an internationalised host is refused, never converted).
2. It parses as a WHATWG URL, the scheme is `https:`, and the text equals the parser's own `href` exactly
   (refuses upper-case hosts, `:443`, dot segments, odd encodings, a trailing dot).
3. No user name or password (`user:pass@`, `@` anywhere in the authority), no port, no fragment.
4. The host is not an IP literal: not `[…]`, and not any IPv4 form (dotted, decimal `2130706433`, hex `0x7f.1`,
   octal; the WHATWG parser normalises them to dotted form, which is then refused).
5. The host is 2–10 labels of `[a-z0-9-]` (1–63 each, no leading or trailing hyphen), ≤ 253 total, the last
   label alphabetic, no label starting `xn--`.
6. The host is not `localhost` and does not end in `.localhost`, `.local`, `.internal`, `.lan`, `.home.arpa`,
   `.arpa`, `.test`, `.example`, `.invalid` or `.onion`.
7. The host is in the format's `hosts` (data, metadata) or `page_hosts` (page).
8. At fetch time `fetch.ts` still applies its rules (allowed hosts on every hop, robots.txt, public addresses
   only with pinned DNS, 5 MiB, 3 redirects, honest UA); nothing in §21 relaxes them.

**Text rules** (`name`, `network`, `resort`, `region`, `title`): NFC; no Unicode Cc, Cf, Co, Cs, Zl, Zp; no
`<`, `>`, `"`, `` ` ``, `\`; trimmed; non-empty; length as stated. Numbers are JSON numbers in range (no strings,
no exponent, no `-0`). Times are `YYYY-MM-DDTHH:MM:SSZ`.

**`sync-stations` refusals** (one line per file, `refused <file>: <reason>: <detail>`): `name` (file name not
`^9[0-9]{5}\.json$`, not a regular file, a symlink, > 4 KiB), `json`, `schema` (keys, types, ranges, text
rules), `id` (mismatch with file name, retired, reused, a sources.yaml id, duplicate), `format` (unknown or wrong
`rev`), `network`, `station_id`, `url` (any URL rule, with the rule number), `host`, `data_url` (not the exact
expansion), `tz`, `region`, `distance` (recomputed difference > 0.05 km or > 30 km), `duplicate` (same format
and station, or a 4th bookmark for one resort), `status` (§21.8), `robots` (robots.txt disallows the data URL
for our UA; checked live), `cap` (over 200). A robots.txt or test fetch that is unreachable is a **warning**,
not a refusal (the recorder shows the error); a robots disallow is always a refusal (D11).

### 21.5 `sync-stations` and hot reload

**`sync-stations`** (new subcommand of `scripts/devnet-display-system.sh`, operator, run from
`~/pow-markets` like `sync-records`; `--dry-run` prints the verdicts only):
1. As root, read `oracle/stations/*.json` and `retired.json` (regular files only, no symlinked parents, size and
   count caps) and copy them into a fresh root-owned staging folder `/var/lib/pow-display-stations/.staging-<n>`.
2. Run the validator **as `pow-display`** under the recorder's exact hardening block (`systemd-run`, as `check`
   does) on the staging folder: it reads the release's formats, `sources.yaml`, the lock and `regions.yaml`,
   performs §21.4 including the live robots.txt check, and prints one verdict per file with its sha256. Root
   never parses bookmark JSON or talks to the network.
3. Root builds `gen-<UTC yyyymmddThhmmssZ>-<n>/` from the staged files whose verdict is `ok` **and** whose bytes
   still hash to the verdict's sha256, writes `MANIFEST.json` last (`{"v":1,"generation":"gen-…","files":
   [{"name":"900001.json","sha256":"…","bytes":812}]}`, sorted by name), fsyncs files and folder, then swaps
   `current` atomically (new symlink beside it, `mv -T`), and fsyncs the parent.
4. Prints accepted, refused (with reasons), warnings and removed bookmarks; keeps the three newest generations
   and deletes older ones and the staging folder. An empty result is allowed (all stations removed).

**Recorder reload** (new env `RECORDER_STATIONS_DIR=/var/lib/pow-display-stations`,
`RECORDER_FORMATS_DIR=/opt/pow-markets/oracle/station-formats`; formats load once at start, a bad format file
refuses start, exit 2, as today):
- Between ticks only (never during one), it `readlink`s `current`; the target must be a plain `gen-…` name in the
  same folder. If it differs from the loaded generation, it reads `MANIFEST.json` (regular file, ≤ 64 KiB), then
  each listed file (lstat: regular, ≤ 4 KiB, sha256 equal to the manifest), and re-runs the pure §21.4 checks
  (no network). A missing or bad manifest, a missing link or an unreadable folder keeps the **previous** set
  and logs once; it never mixes files of two generations.
- Per-bookmark isolation: each bookmark is checked, built (`stationEntry`, `parserFor`) and run in its own
  try/catch; a refused bookmark is logged and skipped, the rest load. Unchanged files (same sha256) keep their
  state; removed bookmarks stop being fetched (their archive rows age out under the D23 unlinked 14-day rule).
  Manual sources (§13.3a) are never affected by a station reload.
- Caps: ≤ 200 bookmarks; ≤ 3 requests per bookmark fetch; per host ≤ 120 requests per hour across all
  bookmarks (excess waits for the next tick); a bookmark that failed every fetch for 7 days backs off to one try
  every 6 h; station bodies count against the recorder's archive quota (D23, `status` warning at 2 GiB); each
  station feed file ≤ 64 KiB.
- The first fetch of a new bookmark happens on the first tick after the reload (≤ 1 min with the default tick).

### 21.6 From PICK to bookmark (the data-verifier's steps)

Tool: `station-setup` (`oracle/src/stations-cli.ts`, keyless, no chain, uses `fetch.ts` and `stations.ts`, writes
only `oracle/stations/`). PICK text is treated as untrusted hints throughout (A.10: `station_N_data_url`,
`station_N_depth_now`, `station_N_how_to_read` are setup hints only).

1. `station-setup draft --storm <storm_id> --run <run_time_utc> --n <1..3>` reads the PICK from the inbox store
   (read-only) and maps `station_N_network` to a format by the exact `networks` list. No format → it stops with
   `needs a format` (the slow lane, §21.1). *Automatic.*
2. It checks `station_N_id` against the format's pattern and builds `data_url` and `page_url` from the templates.
   PowScout's own URLs are compared (same host and id) and reported, never used. *Automatic.*
3. Metadata: with a `metadata` block it fetches the network's station list and takes name, lat, lon and
   elevation from it; PowScout's values must agree (≤ 2 km, ≤ 100 m), else it stops with `pick_mismatch`.
   Without one, the data-verifier opens the official station page and types the four values; the tool records
   `method: manual` and the page URL (§21.4 rules). *Automatic, or one data-verifier entry.*
4. It recomputes the distance to the resort (resort point from `sources.yaml`/`regions.yaml` where the resort is
   known, else the PICK's `resort_lat_lon`), applies the caps and duplicates rules, checks robots.txt and does one
   test fetch and parse. For a depth format, when PowScout gave `station_N_depth_now`, our reading **nearest to
   PowScout's stated station time** (from the parsed series; it must be within 2 h of that time, else
   `pick_unverifiable` and a human looks) must match within `max(10 cm, 20%)`, else `pick_mismatch` (D56,
   amended 2026-12-01). *Automatic.*
5. It prints a one-screen summary (station, network, distance, height, value now, reading time, warnings) and,
   on `--write`, writes `oracle/stations/<next id>.json` with `status: display`.
6. **The data-verifier's single judgement:** does the station plausibly belong to that resort (side of the
   mountain, height, not a valley town far away)? If yes, it commits the file and asks the operator to run
   `sync-stations`. If no, it discards the draft and notes why.
7. The operator runs `sync-stations` (§21.5); the station shows on the site within a minute or two.

**Human OK:** none per display station (D54). The data-verifier's judgement in step 6 is the gate; the project lead may
ask for any station to be removed at any time (the operator deletes the file, adds the id to
`retired.json`, runs `sync-stations`).

### 21.7 Station feed and labelling

The recorder writes `/var/lib/pow-oracle-feed-display/stations/index.json` and `stations/<bookmark_id>.json`
(atomic per file as §13.3; the existing top-level `index.json` and `<source_id>.json` are unchanged):

```
index.json: {"v":1,"display_only":true,"generated_at":"…Z","generation":"gen-…",
             "stations":[{"bookmark_id":900001,"file":"900001.json","name":"…","resort":"…","region":"…",
                          "label":"unverified station, display only"}]}
<id>.json:  {"v":1,"display_only":true,"verified":false,"label":"unverified station, display only",
             "bookmark_id":900001,"format":"snotel-awdb@1","measures":"depth","name":"…","network":"…",
             "station_id":"…","resort":"…","region":"…","lat":…,"lon":…,"elevation_m":…,"distance_km":…,
             "page_url":"https://…"|null,"anchor_tz":"…",
             "depth": {"mm":1820,"text":"182 cm","at_utc":"…Z","stamp_as_printed":"…","fetched_at":"…Z",
                       "mm_24h_ago":1700|null} | null,
             "new_snow": {"day":"YYYY-MM-DD","mm":120,"text":"12 cm","period":"day"|"24h","fetched_at":"…Z"} | null,
             "last_error_kind": null|"http"|"schema"|"date"|"robots"|"bot_wall"|"range",
             "last_checked_at":"…Z"|null, "generated_at":"…Z", "setup_sha256":"<64 hex>"}
```

- `label` is one of two fixed strings: `unverified station, display only` (`status: display`) or `settlement
  station, display copy` (`status: settle`, §21.8; `verified` true). Never free text.
- `depth` for depth formats: the newest valid value with its own reading time from the payload (never fetch
  time); `mm_24h_ago` the archived value nearest 24 h earlier (± 1 h) or null. `new_snow` for new-snow formats as
  §13.3 `latest`. Text fields come from the bookmark and format (already §21.4-clean); `stamp_as_printed` is cut
  to 40 characters with Cc/Cf removed. No page text is ever shown otherwise.
- The website shows every station number with its label, as text (never HTML), next to the resort, never as a
  market's "snow so far" and never added to a market total. The `page_url` is shown only if it passes §21.4 at
  render time (the web app re-checks).
- `verify --station <bookmark_id>` (installer) prints the station's latest value or "no reading yet" with the
  reason, and fails on a missing, malformed or stale (> 2 × its schedule) file.

### 21.8 Promotion to settlement (slow lane) and the evidence hash

A bookmark becomes a settlement source only through the existing admission path, after the project lead has approved
D46–D53 (§20) for depth stations: the format must be `settle_ok: true` (a network code engine with pinned host
and field, §20.4/§11.2), and the data-verifier does all §3.2 / §6.4 items (incl. §20.6 items 13–16), the
recording period (§3.8) and the history backtest (§12). Steps:
1. A new `sources.yaml` entry with a **new** `source_id` holding all frozen fields as today, plus
   `station_setup: {bookmark_id, format: "<name>@<rev>", format_sha256, bookmark_sha256}` (frozen, in the lock).
   The two hashes are sha256 of the exact file bytes of the release copies of `oracle/station-formats/<name>.yaml`
   and `oracle/stations/<bookmark_id>.json`.
2. The `sources.yaml` loader (checkers and admin tools) recomputes both hashes from **the release copies** (never
   the synced folder) and requires `canonicalJSON(stationEntry(format, bookmark))` to equal the entry's
   corresponding frozen fields (endpoint, allowed_hosts, parser, units, markers, day, station block); then the
   D21/D47 placement checks run as for any station. Any difference refuses the file (O13).
3. The bookmark is changed to `status: settle`, `source_id: <id>` in the same change (this is the bookmark the
   hash covers). `sync-stations` and the recorder accept `settle` only when that id is an enabled `sources.yaml`
   entry whose `station_setup.bookmark_sha256` equals the file's sha256; otherwise `status` refusal.
4. Evidence (§8): `setup.txt` in each evidence directory holds
   `POWSTATION/1\nformat=<name>@<rev>\nformat_sha256=<hex>\nbookmark_sha256=<hex>\n`, and the evidence manifest
   records `station_setup_sha256 = sha256(setup.txt)`; `verify-evidence` recomputes it from the files and the
   lock. The rules text and the 175-byte report do not change.
5. Any later change to the format or the bookmark changes a hash, so the checkers refuse to start against the old
   lock: a change means a new bookmark id **and** a new source id, as every frozen change does (O13).

The display recorder keeps showing a promoted station as a display copy; the checkers fetch it on their own (O12,
O24). Milestone S is unaffected: until promotion is built, no `sources.yaml` entry has `station_setup`.

### 21.9 Threat model

| Attacker | What they could try | Defence |
|---|---|---|
| **Hostile PowScout text** (or an injected instruction in `how_to_read`) | point the recorder at an internal or attacker host, plant a URL with `user:pass@`, an IP or a look-alike name, smuggle parse rules, make the data-verifier write something else | PICK fields are hints: the fetched URL is always the format template with an id that must match a strict pattern; hosts come only from reviewed formats; §21.4 URL rules; text rules on names; a bookmark has no field for hosts, engines or rules; metadata from the network, not the PICK; depth cross-check. Worst case: a wrong station from an official network, labelled unverified |
| **Hostile station page** | huge or slow bodies, redirects to other hosts, tricky HTML or regex bombs, fake values, text injection on our site | `fetch.ts` caps and host checks on every hop; robots respected; pure engines with reviewed patterns; values outside `max_mm` refused; only numbers and a 40-character cleaned stamp reach the feed; the site renders text only. Worst case: a wrong number, labelled unverified |
| **Hostile bookmark** (bad file in the repo or a tampered synced folder) | new hosts, parse rules, flooding, claiming settlement | nothing in a bookmark can add a host or rule; validated by the sandboxed checker and again by the recorder; synced folder root-only; caps per host and in total; `settle` needs a matching hash in the locked `sources.yaml`. Worst case: wrong display numbers or a few hundred polite requests to official sites |
| **Recorder compromised** | lie on the site, reach the network, touch settlement | it has no keys, credentials, chain access or oracle socket (§13.3a); cannot write the synced folder or the repo; the unit denies loopback and private ranges; nothing reads its feed into settlement (O24, O42). Worst case: false display numbers until noticed |
| **Data-verifier misled** | promote a bad station | promotion needs `settle_ok` formats, the full §20 admission, recording period, backtest, review and the project lead's D46–D53 OK; display-only bookmarks cannot settle |

### 21.10 Failure modes

| Failure | Effect | Signal |
|---|---|---|
| Format missing for a PICK's network | no bookmark; format request goes to the slow lane | `station-setup`: `needs a format` |
| Station moved, renamed or retired upstream | fetch or parse errors; station shows "no reading" | `last_error_kind`, 7-day backoff |
| Network changes its file layout | all stations of that format fail parsing | `schema` on each; format fix is a reviewed release |
| robots.txt starts disallowing | fetches refused; next `sync-stations` refuses the bookmark | `robots` |
| Bad sync (crash mid-way) | `current` still points at the old complete generation | sync prints the error |
| Synced folder unreadable | the recorder keeps its last loaded set | one log line |

### 21.11 New invariants (tested; SPEC §8 unchanged)

- **O42 (station display isolation, extends O18/O24)** Bookmarks, the synced folder, the station feed and
  `station-setup` output never reach a pin, observation, rules text, report or signature. No signer, key-holder,
  keeper, settle or admin module reads `/var/lib/pow-display-stations` or `<feed>/stations/`; `stations.ts` and
  `stations-cli.ts` import no pins, settle, signer, keyd or keeper module (static and runtime check).
- **O43 (hosts from formats only)** The recorder fetches a bookmark only on its format's `hosts` (robots.txt and
  every redirect hop included); no bookmark field can add a host, engine, extract, report rule, unit or cadence.
- **O44 (URL rules)** Every bookmark and format URL passes §21.4 rules 1–7 before it is stored, synced, fetched or
  shown; a refused URL is never fetched.
- **O45 (isolation and caps)** One refused or failing bookmark never stops another bookmark or a manual source;
  a failed reload keeps the previous set; the §21.5 caps hold.
- **O46 (complete generations)** The recorder loads only a complete generation whose manifest hashes match, never
  a mix of two; only root writes `/var/lib/pow-display-stations` (`check` proves `pow-display` cannot).
- **O47 (labelled)** Every station feed file has `display_only: true` and one of the two fixed labels; station
  values are never part of a market's "snow so far" or total.
- **O48 (same setup for checkers)** A source with `station_setup` loads only if the release copies hash to the
  frozen values and `stationEntry(format, bookmark)` equals its frozen fields; every evidence directory of such a
  market holds `setup.txt` whose hash is recorded and re-checked by `verify-evidence`.

### 21.12 Tests (for the test-engineer)

URL rules: `https://user:pass@host/`, `https://u@host/`, `https://127.0.0.1/`, `https://2130706433/`,
`https://0x7f.1/`, `https://[::1]/`, `https://localhost/`, `https://a.localhost/`, `https://nas.local/`,
`https://xn--wcc-xyz.gov/`, a Cyrillic look-alike host, `https://HOST.gov/`, `https://host.gov:443/`,
`https://host.gov./`, `http://`, a fragment, a space, a backslash → each refused with its rule; a canonical
official URL → accepted. Schema: every key missing, extra, wrong type, out of range; file name mismatch;
retired id; sources.yaml id; 4th bookmark for one resort; 201st bookmark. `data_url` one character off the
expansion → refused. Sync: staged file changed after the verdict → not installed; crash before the link swap →
old generation intact; manifest hash mismatch → recorder keeps the old set; one bad bookmark among ten → nine
load; a manual source keeps working through a reload. Feed: label strings exact; a page stamp with control
characters cleaned and cut; station value never appears in `pins_by_market`. `settle` status without a matching
`sources.yaml` hash → refused. Static: O42 import graph. Per format: the recorded fixture parses to its expected
values.

### 21.12a Test-phase clarifications (binding)

1. **URL refusal order:** when several §21.4 URL rules fail, the reported rule is the first in this order: scheme,
   user info, IP literal, localhost or private name, non-ASCII or IDN host, port, host not in the format's lists,
   path or template.
2. **Regions** are names from `config/regions.yaml` (e.g. `Rockies`); the `"Utah"` in the §21.2 example is
   illustrative only and would be refused.
3. **`metadata.url`** (manual or network) must be on the format's `hosts` or `page_hosts`.
4. **Format fields** `decimal_comma` (default `false`), `encoding` (default `utf-8`) and `markers` (default none)
   are optional.
5. **D56 margin** is taken from **our** value: refuse when `|ours − PowScout's| > max(100 mm, 0.2 × ours)`. The
   2 h limit is inclusive (`≤ 2 h` is usable).
6. **Per-host rate limit** is a rolling 60-minute window. Redirects count toward the 3 requests per bookmark fetch.
7. **D59 hiding** happens in the recorder: a station with no reading for 14 days is left out of the station feed
   (the bookmark stays on file); the web app only shows what the feed contains.
8. **Oversized file:** a bookmark file over 4 KiB refuses only that bookmark; the rest of the generation
   continues.
9. **Format `metadata` block:** `{url: <template>, engine, extract}`, where `extract` uses the same engine path
   syntax as the value extract and must yield `name`, `lat`, `lon` and `elevation_m` (§21.1 table). The
   2 km / 100 m metadata `pick_mismatch` check is tested with that shape.
10. **O48 loader check** (`station_setup` hash in `sources.yaml`) belongs to the §20 promotion work and is not
    tested in this milestone.
11. The display installer's release allowlist gains `oracle/station-formats/`; existing allowlist tests are updated
    accordingly.

12. **Depth formats reuse the settlement readers** (2026-12-01): the `snotel` format reads the NRCS Report Generator
    hourly CSV (`…/customSingleStationReport/hourly/start_of_period/{id}%7Cid=%22%22%7Cname/-48,0/SNWD::value`,
    parsed by `depth-readers.ts` `snotelHourlyCsv` with the station check), not AWDB, so a promoted station later
    settles from exactly what was displayed. The `jma-amedas` format reads the bosai point JSON
    (`jmaAmedasPoint`). Templates gain one placeholder, `{block3h}`: the format's local 3-hour block stamp
    `YYYYMMDD_HH` (HH = floor(hour/3)×3, in the format's `tz`); a template containing it is fetched for the current
    **and** the previous block each round, and the round counts only if every URL fetched and parsed (§13.3b).
    Other formats (e.g. `meteoswiss-nime`) may ship too.

13. **SNOTEL data time zone from NRCS metadata, never guessed** (2026-12-02, first real setup): NRCS publishes
    each station's fixed data offset (`dataTimeZone`, e.g. −8.0 for the Utah stations, −9.0 for Alaska) in the
    AWDB station list (`https://wcc.sc.egov.usda.gov/awdbRestApi/services/v1/stations?stationTriplets=<id>`).
    - `station-setup` for an `nrcs-snotel` station reads it there and writes `data_tz: "Etc/GMT+<n>"` into the
      bookmark; a missing, non-integer or out-of-range (outside −12..+14) value refuses (`data_tz_unknown`). The
      `--data-tz` flag may only confirm it (a different value refuses), never replace it.
    - `sources.yaml` `DEPTH_GAIN` entries on `nrcs-snotel` gain a required `station.data_tz` (`Etc/GMT±n`), checked
      by the loader; 410 is `Etc/GMT+9` (NRCS −9.0, verified 2026-12-01). `depth-readers.ts snotelHourlyCsv`, the
      display recorder's depth feed, `depth-anchors` and `settle-manual` use that field; there is no fallback to a
      zone derived from `tz`.
14. **PowScout depth text:** `parseDepthNow` accepts the A.3 `snow` form with the optional `(<m> in)` part; when
    both are given it checks `|n − m × 2.54| ≤ 0.6` and uses the inches (the source's original, A.8).
15. **Choosing a pick:** `station-setup draft` gains `--rank <1..3>`; if more than one PICK matches storm and run
    time without `--rank`, it refuses and lists the ranks.
16. **Pick export instead of DB access:** `scripts/devnet-inbox-system.sh export-pick --storm <id> [--run
    <utc>]` (root copies the DB and WAL into a 0700 temp dir as `recent` does, runs `oracle/src/inbox/export-pick.ts`
    from `/opt/pow-inbox` on the copy, and writes `~/inbox-export/<storm_id>.json` owned by the invoking user, mode
    0600: an array of `{submission_id, storm_id, rank, resort, run_time_utc, fields}` for PICK blocks only, nothing
    else from the DB). `station-setup` reads it with `--pick-file <path>` instead of `INBOX_DB` (both given →
    refuse). The export is deleted by the operator after use.

### 21.13 Open decisions (proposed; docs/oracle-decisions.md D54–D59)

- **D54** No separate approval per display station: the data-verifier's check and the automatic checks are enough,
  because these numbers never settle and are labelled. You can ask to remove any station at any time.
- **D55** New station families (formats) ship with the software after review and tests (a short reinstall),
  not hot-loaded like bookmarks. Recommended: safer, and new families are rare.
- **D56** If PowScout's "depth now" disagrees with what we read by more than 10 cm or 20%, the station is
  refused (it is probably the wrong station). Recommended.
- **D57** Limits: at most 3 stations per resort, 200 in total, each within 30 km of the resort. Recommended.
- **D58** The site links only to the station family's official page, never to a link PowScout supplied.
  Recommended.
- **D59** A station with no reading for 14 days is hidden from the site (kept on file until the data-verifier
  removes it). Recommended.

**Out of scope (to SPEC §9):** hot-loaded formats; parse rules, hosts or cadences in bookmarks; bookmarks
created without the data-verifier (e.g. straight from the inbox); headless browsers; computing daily depth rises
for display (that is §20 settlement logic); comparing PowScout `MARKET_READING` station values with bookmarks;
stations behind sign-ups or tokens; promotion before D46–D53 are approved.

## Appendix A. PowScout report format v2 (exact grammar; strict parser)

`oracle/src/inbox/powscout.ts` (built with the inbox) parses this. One parser for the form text area, the
individual-fields view (serialised to this text), JSON `{"report": ...}` and the relayed CLI. It never
guesses: anything it cannot read exactly is an error, and **any error rejects the whole submission** (all
errors are listed by line and key; the raw text is stored marked `rejected`). The text is untrusted data.

**A.1 Envelope**
- Input: UTF-8, ≤ 32 KiB, CRLF normalised to LF, no control characters except LF and TAB (TAB → error inside
  values), each line ≤ 1100 characters.
- A report is the lines strictly between a line exactly `POWSCOUT REPORT v2` and the next line exactly `END`
  (leading/trailing spaces on those two lines are trimmed). Text outside reports is ignored (chat noise), **except** any line whose trimmed text matches
  `^POWSCOUT\s+(REPORT\b|\d{4}-)` (case-insensitive; v0.9, D32) and is neither an exact header nor a valid A.6
  heartbeat: that is an error. Other lines starting with `POWSCOUT`, e.g. `PowScout summary: …`, are chat
  noise (a near-miss header
  such as `POWSCOUT REPORT V2` or `v4`, or a malformed heartbeat, must never be dropped silently). At most 4
  reports per submission. Within one submission a repeated `(storm_id, rank)` among `PICK` blocks is an error. A
  paste may contain several reports. `POWSCOUT REPORT v1` → error "v1 not accepted, send v2".
- Inside a report: **blocks** are separated by one or more blank lines; 1–12 blocks per report. Each block's
  first line is `type: ...`.

**A.2 Lines**
- `key: value`, key matching `^[a-z0-9_]+$`, then exactly `:` and one space; value trimmed, non-empty.
- Unknown key → error. Duplicate key in a block → error. Order free after `type`.
- `unknown` (lowercase) is allowed for any key except where A.5 requires a value.
- Max value length 300 characters, except `notes` and `other_sources` 1000.
- (v0.9, D32) **Display-only free-text keys:** `base_depth_cm`, `lifts_open`, `open_status`,
  `freezing_level_m`, `wind`, `settlement_updates`, `resort_station`, `other_sources` take any text (≤ 300;
  `other_sources` ≤ 1000), with no Unicode Cc (TAB included), Cf, Zl or Zp character; their A.4 syntax no
  longer applies. The same character rule applies to `notes` (≤ 1000). These keys are never parsed for
  numbers or used in any comparison; `other_sources` is only quoted in alerts.

**A.3 Value types**

| Type | Exact syntax |
|---|---|
| `utc` | `YYYY-MM-DDTHH:MMZ` (seconds `:SS` optional) |
| `local` | `YYYY-MM-DDTHH:MM±HH:MM` (local wall time with its offset) |
| `span_utc` | `<utc>/<utc>`, end > start |
| `span_local` | `<local>/<local>`, end > start |
| `snow` | `<n> cm` or `<n> cm (<m> in)`, `n`, `m` = `^\d{1,4}(\.\d)?$`. **The server checks** `|n − m × 2.54| ≤ 0.6` when both are given (else error), and always uses `m` (the source's original) for any comparison |
| `pct` | integer `0`–`100`, optional trailing `%` |
| `int` | `^\d{1,5}$` |
| `latlon` | `<lat>, <lon>`, each `^-?\d{1,3}\.\d{1,5}$`, lat −90..90, lon −180..180 |
| `tz` | a valid IANA zone (`Area/City`) |
| `region` | a `name` in `config/regions.yaml` (exact) |
| `storm_id` | `<REGIONCODE>-<YYYYMMDD>-<short>`: region code from `config/regions.yaml`, date = storm start (local), `short` `^[a-z0-9]{1,16}$` |
| `url` | `https://`, ≤ 300, no spaces |
| `enum` | exactly one of the listed words |

**A.4 Keys**

| Key | Type / syntax |
|---|---|
| `type` | `PICK` \| `MARKET_READING` \| `AFTER_STORM` |
| `run_time_utc` | `utc`; same in every block of a report; not in the future, ≤ 6 h old at receipt (relayed: ≤ 48 h) |
| `storm_id` | `storm_id`; its region code must match `region` (PICK); its date must be within ±3 days of the `storm_window_utc` start |
| `rank` | `1` \| `2` \| `3` |
| `region`, `resort`, `country` | `region`; text ≤ 64; ISO 3166-1 alpha-2 |
| `resort_lat_lon`, `resort_timezone` | `latlon`; `tz` |
| `backup_resorts` | names separated by `, ` (leads only; usable backups come as their own `PICK` blocks) |
| `storm_window_local`, `storm_window_utc` | `span_local`; `span_utc`; the two must denote the same instants given `resort_timezone` |
| `open_status` | (v0.9) free text, A.2 (≤ 300) |
| `base_depth_cm` | (v0.9) free text, A.2 |
| `lifts_open` | (v0.9) free text, A.2 (≤ 300) |
| `models_cm` | `ICON-EU=<v>, IFS=<v>, GFS=<v>, GEM=<v>`, `<v>` = number of cm (`^\d{1,4}(\.\d)?$`) or `unknown`; only these four names, each once, any order |
| `freezing_level_m` | (v0.9) free text, A.2 (≤ 300) |
| `wind` | (v0.9) free text, A.2 (≤ 300) |
| `rain_risk` | `none` \| `low` \| `medium` \| `high` |
| `chance_20cm`, `chance_30cm`, `chance_50cm`, `chance_80cm` | `pct` each (four separate keys; non-increasing) |
| `confidence` | `low` \| `medium` \| `high`, then ` - `, ` — ` (em dash) or ` – ` (en dash) (v0.9) and one reason ≤ 200 |
| `forecast_top_cm`, `forecast_bottom_cm`, `fair_line_cm` (v0.9) | `snow`, or a bare number `^\d{1,4}(\.\d)?$` meaning cm |
| `settlement_stamp` (v0.9, optional) | `full` \| `date-only`; default `full` |
| `settlement_source_url`, `settlement_field_label` | `url`; the exact label text as on the page, ≤ 100 |
| `settlement_value_now` | `<snow> @ <local> \| <utc>` = the value and **the page's own update stamp** (not PowScout's reading time). Stays strict (v0.9). With `settlement_stamp: date-only` the `<local>` time must be `T00:00` and `<utc>` the same instant. Exact line for PowScout: `settlement_value_now: <n> cm @ <YYYY-MM-DDTHH:MM±HH:MM> \| <YYYY-MM-DDTHH:MMZ>`, e.g. `settlement_value_now: 15 cm @ 2026-11-30T07:34+09:00 \| 2026-11-29T22:34Z`; inch sources add ` (<m> in)` after `cm` |
| `settlement_period` | `24h` \| `48h` \| `since last report` \| `fixed HH:MM-HH:MM` (local hours of the field, e.g. `fixed 15:00-08:00`) |
| `settlement_updates` | (v0.9) free text, A.2 (≤ 300) |
| `settlement_measured` | `yes` \| `no` |
| `resort_station` | (v0.9) free text, A.2 (≤ 300) |
| `after_storm_total_cm` | `snow` |
| `after_storm_period` | `span_utc` |
| `other_sources` | (v0.9) free text, A.2 (≤ 1000) |
| `notes` | text ≤ 1000 |

**A.5 Required per type (may not be `unknown`)**
- `PICK`: `type, run_time_utc, storm_id, rank, region, resort, country, resort_lat_lon, resort_timezone,
  storm_window_local, storm_window_utc, models_cm` (≥ 2 numeric values), `confidence, settlement_source_url, settlement_field_label,
  settlement_period` (must be `24h` or `fixed …`: `48h` and `since last report` are **not dated daily values
  and are refused for settlement**), `settlement_measured` (must be `yes`).
- `MARKET_READING`: `type, run_time_utc, storm_id, resort, settlement_source_url, settlement_field_label,
  settlement_value_now, settlement_period`.
- `AFTER_STORM`: `type, run_time_utc, storm_id, resort, after_storm_total_cm, after_storm_period`.

**A.6 Heartbeat**: a line `POWSCOUT <utc> — no picks` (em dash or ` - `), outside any report; `<utc>` obeys the
`run_time_utc` freshness rule (not in the future, ≤ 6 h old; relayed ≤ 48 h); stored as a
heartbeat. No report or heartbeat for 12 h → `powscout_silent` alert (once per day).

**A.7 Linking and superseding (server side)**
- PowScout never sends a `market_id`. When the admin creates a market from a pick, the operator records
  `market_links(storm_id, resort) → market_id` (the real on-chain id). `MARKET_READING` and `AFTER_STORM` are
  linked by `(storm_id, resort)`; unlinked blocks are stored and trigger nothing.
- **`inbox link` checks the resort (2026-12-02, after a mismatch on devnet):** `inbox link <storm_id> <resort>
  <market_id>` refuses (exit 1, nothing written) unless at least one stored `PICK` block has exactly that `storm_id`
  and exactly that `resort` (byte-equal, no trimming or case folding), with
  `link refused: no PICK for storm <storm_id> names resort <JSON-quoted resort>; PICK resorts for this storm: <JSON-quoted
  names separated by ", ", or none>`. Names are listed in first-seen order, each at most once; at most 10 are printed.
  The argument checks run first: a resort that is not 1-64 code points or has leading/trailing space stays a usage
  error (exit 2), as before.
  Printed names are JSON-quoted with control, format and line-separator characters as `\uXXXX`. A link recorded
  before this rule without a matching PICK can no longer be re-run. As before, `link` on a database file that does
  not exist yet creates the (empty) inbox database even when it then refuses.
- A newer `PICK` with the same `(storm_id, rank)` supersedes the older for selection; if a resort changes
  rank, the link (which ignores rank) is unaffected.
- `storm_id` collision: an id reused with a `storm_window_utc` start more than 3 days from its date, or with a
  different region code → error.

**A.8 Units:** all snow is cm, with the source's original in brackets when the source uses inches. The server
never trusts PowScout's conversion: it re-checks it (A.3 `snow`) and, for any comparison with our archive or a
proposal, converts from the original unit itself with §3.7 rules.

**A.9 Tests (v0.9):** `PowScout summary: x` and `POWSCOUTING` → ignored; `POWSCOUT REPORT V2`, `powscout report
v3`, `POWSCOUT 2026-11-30 no picks` → error; each free-text key accepts `Open – partial (3/12 lifts)` and
refuses U+200B, U+2028, U+2029, TAB and 301 characters (`other_sources` 1001); `confidence: high — reason`
and `high – reason` accepted; `fair_line_cm: 25` accepted as 25 cm; `settlement_stamp: date-only` with local
`T07:34` → error, with `T00:00` and the matching UTC → accepted; no `settlement_stamp` → `full`. Seasons:
`regions.yaml` refusals (`13-01`, `02-29`, unknown key in `season`); Alps `PICK` starting 11-01 and 04-30
accepted, 05-01 refused with exactly `region Alps is off-season (11-01–04-30)`; Andes 10-31 accepted, 11-01
refused; a region without `season` always accepted; off-season `MARKET_READING` and `AFTER_STORM` accepted.
> Superseded by §20.12: 05-01 for Alps is now accepted with `warning: region Alps is outside its usual season (11-01–04-30)`.

### A.10 Report format v3 (2026-12-01 direction: PowScout scouts, it no longer filters on settlement)

`POWSCOUT REPORT v3` is accepted **alongside** `POWSCOUT REPORT v2`; each report is read by the rules of its own
header (a submission may mix them). A.1, A.2, A.3, A.6, A.7 and A.8 apply to v3 unchanged, except as stated here.
The header match stays exact and case-sensitive: `powscout report v3`, `POWSCOUT REPORT V3` and
`POWSCOUT REPORT v4` are errors (A.1 near-miss rule). PowScout stays display, alerts and cross-check only; no v3
key is ever used to settle a market (O-rules unchanged).

**New keys (v3 reports only; in a v2 report they are unknown keys → error)**

| Key | Type / syntax |
|---|---|
| `resort_top_m` | `int` |
| `resort_report_url` | `url` (display only) |
| `station_N_name` (N = 1, 2, 3) | text ≤ 64 (A.2 free-text character rule); `station_1_name: none` means "no station found" |
| `station_N_network`, `station_N_id` | text ≤ 64 (A.2 free-text character rule) |
| `station_N_url` | `url` |
| `station_N_elevation_m` | `int` |
| `station_N_lat_lon` | `latlon` |
| `station_N_distance_km` | number `^\d{1,4}(\.\d{1,2})?$` |
| `station_N_updates` | free text, A.2 (≤ 300) |
| `station_N_measures` | `depth` \| `new snow` \| `both` |
| `station_N_data_url` | `url`: a direct raw data link (CSV/JSON/API) if PowScout found one; setup hint only |
| `station_N_depth_now` | exactly the `station_depth_now` syntax and checks (`<snow> @ <local> \| <utc>`, the station's own reading time); setup hint only |
| `station_N_how_to_read` | free text, A.2 (≤ 300): where the depth sits on the page, units, time zone, update rate; setup hint only |
| `station_id` (MARKET_READING) | text ≤ 64 (A.2 free-text character rule) |
| `station_depth_now`, `station_depth_start` (MARKET_READING) | exactly the `settlement_value_now` syntax and checks: `<snow> @ <local> \| <utc>`, the time being the station's own reading time (full stamp; `<local>` and `<utc>` the same instant) |

Station rules: any `station_N_*` key needs `station_N_name` in the same block; station N > 1 needs station N − 1;
`station_1_name: none` allows no other `station_*` key in that block, and `none` is refused for N = 2, 3.
`unknown` is allowed for every optional key (A.2), including `station_N_*` other than `station_N_name`.

**Required per type in v3 (may not be `unknown`)**
- `PICK`: `type, run_time_utc, storm_id, rank, region, resort, country, resort_lat_lon, resort_timezone,
  resort_top_m, storm_window_local, storm_window_utc, models_cm` (≥ 2 numeric values), `confidence`. All
  `settlement_*` keys are optional; when present they keep their A.4 syntax, but A.5's settlement constraints
  (`settlement_period` 24h/fixed, `settlement_measured: yes`) do not apply to v3.
- `MARKET_READING`: `type, run_time_utc, storm_id, resort`, and at least one of `settlement_value_now` or
  `station_depth_now` (not `unknown`). `station_depth_now` or `station_depth_start` needs `station_id`.
  `settlement_value_now` needs `settlement_source_url`, `settlement_field_label` and `settlement_period` (as v2).
- `AFTER_STORM`: unchanged. Heartbeat (A.6): unchanged.

**A.10 clarifications (binding):**
- A.4 applies to v3 (key syntax), extended by the table above.
- `station_N_*` keys are allowed only in `PICK` blocks; `station_id`, `station_depth_now` and
  `station_depth_start` only in `MARKET_READING` blocks; elsewhere they are unknown keys (error).
- `station_id: unknown` does not satisfy "needs `station_id`"; `station_depth_now: unknown` does not satisfy
  the "at least one of" rule.
- `settlement_stamp` affects only `settlement_value_now`, never `station_depth_*` (always a full stamp).
- Cross-key errors are reported on the line of the key that needs the other key (e.g. `station_depth_now`
  without `station_id`, `station_3_name` without station 2, `station_1_id` with `station_1_name: none`); a
  missing required "one of" is reported on the block's `type` line.
- Code: the v2 key export (`POWSCOUT_KEYS`) stays exactly the A.4 list; v3's extra keys are a separate export.
  Tests that used `POWSCOUT REPORT v3` as a near-miss header now use `POWSCOUT REPORT v4`.
- The paste text's example uses `station_2_name: ...` and a bracketed hint line as placeholders; those lines are
  not part of a valid report (the fixture drops them).

- (2026-12-01) `station_N_data_url`, `station_N_depth_now` and `station_N_how_to_read` are display and
  setup hints only: never parsed for settlement and never compared automatically; only the data-verifier uses them
  when it sets up a station. They follow the station rules above (they need `station_N_name`, they are PICK-only,
  `unknown` is allowed), and `settlement_stamp` does not affect `station_N_depth_now`.

- Time zone (amended 2026-12-01): `station_N_depth_now`, `station_depth_now` and `station_depth_start` accept **any**
  offset, as long as `<local>` and `<utc>` denote the same instant (station pages often show UTC or standard
  time all year). The resort-zone check stays only where it already applied (storm windows,
  `settlement_value_now`).

**A.10b Pricing keys (2026-12-01, component maintainers; display and pricing records only, never settlement):** v3 only;
all optional; `unknown` allowed for each. In v2 reports they are unknown keys (error, never echoed, R9); in a v3
block of the wrong type they are a placement error that may name the key (it is a known v3 key), as for the
station keys.

| Key | Block | Type / syntax |
|---|---|---|
| `expert_N_source` (N = 1..3) | PICK | text ≤ 64 (A.2 free-text character rule) |
| `expert_N_url` | PICK | `url` |
| `expert_N_issued_utc` | PICK | `utc`, not in the future (same freshness clock as `run_time_utc`) |
| `expert_N_snow_cm` | PICK | `<lo>-<hi> cm @ <elev> m`: `lo`, `hi` integers 0–9999 with `lo ≤ hi`; `elev` integer 0–9999 or `unknown` |
| `expert_N_period_local` | PICK | `span_local` |
| `snowforecast_cm` | PICK | `<cm> cm @ <elev> m`: `cm` integer 0–9999; `elev` as above |
| `nearby_N_source` (N = 1..3) | AFTER_STORM | text ≤ 64 (A.2 free-text character rule) |
| `nearby_N_url` | AFTER_STORM | `url` |
| `nearby_N_total_cm` | AFTER_STORM | `<cm> cm @ <elev> m` |
| `nearby_N_period_local` | AFTER_STORM | `span_local` |

Chaining as for stations: any `expert_N_*` needs `expert_N_source` (not `unknown`) in the same block; expert N > 1
needs expert N − 1; the same for `nearby_N_*`. Cross-key errors are on the dependent key's line. No zone check on
`*_period_local` beyond `span_local` syntax (end > start).

**A.10 tests:** the full example of the v3 paste text (Zermatt, one station) is accepted; the same with
`station_1_name: none` and no other station keys is accepted; `station_1_name: none` plus `station_1_id` →
error; `station_2_name: none` → error; `station_3_name` without station 2 → error; `station_1_measures: snow` →
error; `resort_top_m` missing → error; a v3 PICK with no `settlement_*` key is accepted; a v2 PICK still needs
them; `resort_top_m` in a v2 report → unknown-key error; MARKET_READING v3 with only `station_id` and
`station_depth_now` is accepted, with neither depth nor settlement value → error, with `station_depth_now` but no
`station_id` → error; `station_depth_now: 182 cm @ 2026-12-05T07:30+01:00 | 2026-12-05T06:30Z` accepted, with a
mismatched UTC → error; a submission mixing a v2 and a v3 report is accepted; `POWSCOUT REPORT v4` → error.

## Changelog

- **v0.10 (2026-12-01, proposed):** §19 milestone S design (signers, IPC v2 with HMAC and no token on the
  socket, sign-once lock, keeper submitter, O25–O34, `devnet-oracle-system.sh` plan, localnet rehearsal); open
  decisions D40–D44. No program change.
- **v0.10 rev. 1 (2026-12-01, proposed):** audit fixes: primary dated by its confirming slot and backup only after
  the primary's pre-deadline slots are processed (§19.1b, O35); clean cutover that shreds the hand key files
  (D40, D41 rewritten); per-signer key holder without network (§19.1a, O36, D45); high-water mark and gap rule
  against state restores (O30, D44). No program change.
- **v0.11 (2026-12-01, approved with the D46 noise floor and the revised D53):** §20 depth-gain settlement: rules v4 (sum of
  daily snow-depth rises at an upper-mountain automatic station, anchor = lower median of ±120 min of
  readings), `POWOBS/3`, anchor pins, reader requirements per network, O37–O41. No program change, no
  report change; key-holder series check extended.
- **§21, docs/oracle.md only, not a SPEC version (2026-12-01, approved, D56 amended to compare at the same
  instant):** fast station setup: reviewed formats per
  network or site family, per-station bookmarks synced by root (`sync-stations`, sandboxed validation, atomic
  generations) and hot-reloaded by the display recorder; strict URL rules (no userinfo, IP literals, local or
  non-ASCII hosts); "unverified station, display only" feed; promotion via frozen format/bookmark hashes and
  `setup.txt` evidence; O42–O48. Display only; no settlement, signer, program or report change.

### A.11 SNOW_TABLE block (v3.2; display and triage only)

PowScout may send, in any v3 submission (`POWSCOUT REPORT v3`), at most one block of `type: SNOW_TABLE`: a copy of a
"top resorts, new snow next 0–3 / 3–6 / 6–9 days" list from a forecast site PowScout reads itself. We never fetch
that site; the table never settles, prices or opens anything, and is shown only to the operator for triage.
- Keys (all required except `notes`): `run_time_utc` (as A.2), `source` (free text ≤ 120), `next_0_3_days`,
  `next_3_6_days`, `next_6_9_days`, `notes` (free text ≤ 300). Unknown key or a second `SNOW_TABLE` in one
  submission → error. `storm_id`, `rank`, `resort` and every PICK key are refused in this block.
- Each `next_*` value: 0–15 entries separated by `"; "`, each `<name> <CC> <cm>`: name = free text 1–48 (A.2
  character rule), CC = two upper-case letters, cm = integer 0–999 (summit forecast as printed); an empty list is the
  single word `none`; the whole value is at most 1000 characters (15 entries do not fit the A.2 300-character
  limit; the 1100-character line limit still applies). Entries are kept in the given order. A trailing ` ...` or `; ...` is tolerated and dropped.
- Stored as an ordinary `blocks` row with `type` `SNOW_TABLE`, `storm_id` `""`, `resort` `""`, `rank` null and the
  parsed fields; heartbeat and rate-limit rules as for any submission. It never creates an alert.
- **storm-board** (§20.13) always has a section "What the world sees" ("none" when no table was received); it prints the newest `SNOW_TABLE` (by `run_time_utc`)
  after the storms: run time, source and the three lists (each entry sanitised like any inbox text), with a "(not
  checked)" mark per entry; the oracle maintainer triages it into PICK checks by hand. The snapshot already copies
  `blocks`, so nothing else changes.

### A.12 Report format v4 (PowScout v4 prompt, 2026-12-03; backward compatible)

- Header `POWSCOUT REPORT v4` is accepted as an alias of `POWSCOUT REPORT v3`: same grammar, same keys, plus the
  additions below. v3 reports stay valid.
- `SNOW_TABLE` blocks (A.11) are allowed in v3 and v4 reports.
- New optional PICK keys: `resort_base_m` (integer metres, 0–9000 without leading zeros, or `unknown`; must not
  exceed `resort_top_m`)
  and `station_N_last_storm_check` (N = 1..3, free text ≤ 200, A.2 character rule; needs `station_N_name`).
- `chance_*`, `fair_line_cm` and `rain_risk` are optional in v3/v4 PICKs (we price with the opening-odds tool);
  if present they keep their old grammar.
- `models_cm` may name the first model `ICON` or `ICON-EU` (in every report version, since the value check does not
  know the header); both mean the same model and count once.
- `MARKET_READING` is unchanged; PowScout v4 sends it only with an `ALERT:` note (nothing enforces that).
- **storm-board:** prints `resort_base_m` (or "base unknown") next to each pick, and each station's
  `last_storm_check` (quoted, sanitised); a check containing the word `flat` (case-insensitive; a whole word, letters,
  digits and `_` count as word characters) anywhere in the FULL stored text (NFKC, not the clipped display) is
  marked **FLAT?** next to the station. When the oracle maintainer drafts a source entry from a pick, it uses `resort_base_m`
  for `resort_base_m` (§20.12 placement band) once verified, instead of a guessed base.
