# Display recorder and station bookmarks

**Status:** live. `pow-display-recorder` is active on the server; it fills "snow so far" for the hand-settled beta
markets and for display-only station bookmarks.

## In plain words

While a market is open, the website shows how much snow has fallen so far. The display recorder reads the same
public pages and station files the market will be settled from and writes those numbers into small files the
website reads. It is for display only: it holds no key, never touches the chain, and nothing it writes ever
settles a market. Station "bookmarks" let whoever checks a new source add a display-only station in minutes, without new
code.

## Where it lives

Folder: [`oracle/src/`](../../oracle/src) (files named `display-*` and `stations*`), plus the data folders below.

- [`oracle/src/display-recorder-main.ts`](../../oracle/src/display-recorder-main.ts): entry point; reads `RECORDER_*` settings, ticks on a timer, prunes daily; `--validate-stations` runs the sandboxed bookmark check.
- [`oracle/src/display-recorder.ts`](../../oracle/src/display-recorder.ts): fetch, archive, parse and feed for manual sources, including depth-gain anchors.
- [`oracle/src/display-stations.ts`](../../oracle/src/display-stations.ts): the bookmark set: hot reload, per-bookmark fetch, the station feed.
- [`oracle/src/display-parsers.ts`](../../oracle/src/display-parsers.ts) and [`oracle/display-parsers.yaml`](../../oracle/display-parsers.yaml): display-only parsers for manual resort sources; not in the lock.
- [`oracle/src/stations.ts`](../../oracle/src/stations.ts), [`oracle/src/stations-validate.ts`](../../oracle/src/stations-validate.ts): format and bookmark checks shared by every station tool.
- [`oracle/src/stations-cli.ts`](../../oracle/src/stations-cli.ts): `station-setup`, from a PowScout PICK to a bookmark file.
- [`oracle/station-formats/`](../../oracle/station-formats) (`snotel`, `jma-amedas`, `meteoswiss-nime`) and [`oracle/stations/`](../../oracle/stations) (bookmarks `9nnnnn.json`).
- [`oracle/src/feed.ts`](../../oracle/src/feed.ts), [`oracle/src/display.ts`](../../oracle/src/display.ts), [`oracle/display.yaml`](../../oracle/display.yaml): feed writer and display data per source.

## Inputs and outputs

- **Reads:** `sources.yaml` and lock, `display-parsers.yaml`, the station formats, `config/regions.yaml`, a
  root-owned copy of the admin market records (`/var/lib/pow-display-records`), the synced bookmarks
  (`/var/lib/pow-display-stations/current`), and public station and resort pages over HTTPS.
- **Writes:** its own archive (state directory) and the display feed in `/var/lib/pow-oracle-feed-display/`
  (`index.json`, one file per source, `stations/`). Every day is marked `reported`, never `locked`, with the note
  "display only; this market settles by hand". Stations are labelled "unverified station, display only".

**One tick is bounded (2026-12-06).** A website that does not answer can no longer hold the whole tick, and with it
the feed, hostage.
- Order within a tick: (1) consent (slot-capped) depth sources, least recently attempted first, ties by id (NWAC,
  Bayern, ARPAV, Tirol, Avalanche Canada: one capped request each, their hosts are rationed hardest); (2) manual sources; (3) the other depth sources;
  (4) stations; (5) the late probe below.
- One shared budget of 120 seconds (`tickBudgetMs`) covers steps 1 to 4. It is checked before each source starts and
  between the requests of a round. A source that has not started is left untouched (no attempt, no failure) and stays
  due. A consent source that cannot start (the budget is spent, which happens when slow consent hosts early in the
  rotation use it up, or its host gave no answer in this tick) waits: no request, no attempt row, no failure, and its
  last attempt is not touched, so it stays due and the next tick of the same slot tries it first. The attempt row
  (written before the request, at most 2 per rolling hour and source) stays the cap, so no consent host is asked
  without one. Over a few ticks every consent source gets its turn.
- A round the budget cuts is over for its slot. Nothing is restored: the attempt stays written, no failure is
  recorded (the feed never shows "timeout" or "http" for it), no partial body is archived, and the next try is the
  source's next slot or interval. So a source sends at most one round per slot, however slow its host is.
- A host that gave no answer (timeout, DNS or connect failure, a robots.txt fetch that timed out; never one of our own
  limits, never a robots.txt failure remembered from earlier, never a robots.txt that answered with any status such as
  5xx or 429) is asked once per tick. The fetcher marks such answers with `answered: true` on the failed outcome; the
  recorder does not read the detail text. A timeout after a redirect is blamed on the host that was asked, not the one
  the redirect led to (accepted). Nothing more is sent to it in that tick, not even the rest of a round
  already started.
- Such a host is late until one of its requests is answered. Late hosts are skipped in steps 2 to 4 so that a dead
  host does not use up the budget. After step 4, at most ONE late host is probed per tick, the one probed longest ago:
  one due source on it (manual, depth, then station), outside the budget. A round of that source starts no further
  request, and no probe starts, once the tick is 180 seconds old. A host is no longer late after any answer
  (any HTTP status, a robots.txt disallow, a refused redirect, a body that is too large), not only a 200. The other
  sources on late hosts wait, so every late host gets its turn within as many ticks as there are late hosts, even when
  normal sources spend the whole budget every tick. While they wait, such sources keep their old last_checked and
  status. A cached robots.txt 5xx/429 entry carries `answered: true` too and clears a late host without a request
  (harmless: while cached it blocks every request to that host). The late set and the last-probe record live in memory only and are empty after a restart.
- A timeout or network failure ends a depth round: its later URLs are not fetched or archived.
- Hosts are compared in normalised form (lower case, no trailing dot) and by the host a source really asks (the
  requested URL, not where a redirect ended), not by every host in its allowed list.

Worst case of one tick, about 240 seconds: the budget (120 s) plus the request still running when it ends
(`GET_DEADLINE_MS`, 60 s) takes steps 1 to 4 to at most 180 s; the late probe starts no request after the 180 s mark,
so its last request (at most 60 s) ends by 240 s. The first `index.json` after a restart therefore comes within about
240 seconds, inside the installer's 5 minute health check. One log line says how many sources were left for the next
tick and which host did not answer, how many consent sources wait for the next tick, and how many sources wait on
which late hosts (so a steady dead host still produces a line).

Talks to:
- [pow-web.md](pow-web.md): reads the display feed read-only and serves it to the site.
- [oracle-readers.md](oracle-readers.md): shares `fetch.ts`, `archive.ts`, the engines and the depth readers.
- [admin-clis.md](admin-clis.md): the market records it reads are written by `create-market` and `settle-manual`.
- [powscout-inbox.md](powscout-inbox.md): `station-setup` reads PICKs from the inbox store or an `export-pick` file.
- [ops-scripts.md](ops-scripts.md): installed and synced by `scripts/devnet-display-system.sh`.

## Run and test

Unit tests (Node.js 24, `cd oracle && npm ci` first; no keys, no network):

```bash
cd oracle && node --test --test-reporter=spec "test/unit/display-recorder/**/*.test.ts" "test/unit/stations/**/*.test.ts"
```

Draft a bookmark from a PICK (fetches only the format's public hosts; writes `oracle/stations/<id>.json` only
with `--write`):

```bash
STATION_FORMATS_DIR=oracle/station-formats STATIONS_DIR=oracle/stations \
ORACLE_SOURCES=oracle/sources.yaml ORACLE_SOURCES_LOCK=oracle/sources.lock.json REGIONS_YAML=config/regions.yaml \
node oracle/src/stations-cli.ts draft --storm <storm_id> --run <run_time_utc> --n 1 --pick-file <export.json>
```

On the server (operator only, after the project lead's approval; uses sudo; run from the main checkout
`~/pow-markets`, where `admin-records/` lives). These touch no chain and no key:

```bash
scripts/devnet-display-system.sh check                 # sandbox probe with the unit's hardening block
scripts/devnet-display-system.sh install               # build, staged release, unit, health check, rollback
scripts/devnet-display-system.sh sync-records          # after every create-market or settle-manual
scripts/devnet-display-system.sh sync-stations --dry-run   # verdicts only; drop --dry-run to publish
scripts/devnet-display-system.sh verify --market 0     # or: verify --station 900001
scripts/devnet-display-system.sh status
```

## Security boundaries

- **No keys, no chain:** the unit has no `LoadCredential`, hides `/etc/credstore` and every other `/opt`
  release, and the code has no chain access or oracle socket
  ([`pow-display-recorder.service`](../../services/systemd/system/pow-display-recorder.service), [oracle.md §13.3a](../oracle.md)).
- **Network:** outbound HTTPS to public addresses only; loopback (except the DNS stub) and private ranges are
  denied by `IPAddressDeny`; `fetch.ts` adds the host, robots and size rules.
- **Never settles (O24):** no import path from the recorder to pins, settlement, checker or keeper code, and
  nothing it writes is read by settlement code; a static and a runtime test check this.
- **Bookmarks:** root copies them to a staging folder but never parses them; the validator runs as
  `pow-display` inside the recorder's sandbox; only files whose verdict is `ok` and whose hash still matches go
  into a new generation, swapped atomically. A bad bookmark is skipped on its own ([oracle.md §21.5](../oracle.md)).
- **PICK text is untrusted:** PowScout's URLs and reading hints are never fetched or copied; data URLs come
  from the reviewed format templates ([oracle.md §21.6](../oracle.md)).

## Spec and tests

- [docs/oracle.md](../oracle.md) §13.3 (display feed), §13.3a (recorder), §13.3b (depth feed), §14.7
  (installer), §21 (fast station setup).
- [docs/oracle-decisions.md](../oracle-decisions.md): D34, D35, D39, D54–D59.
- Tests: [`oracle/test/unit/display-recorder/`](../../oracle/test/unit/display-recorder) with `display*.test.ts`
  (about 145), [`oracle/test/unit/stations/`](../../oracle/test/unit/stations) (about 260), and the installer
  tests `oracle/test/unit/install/display-system*.test.ts` (about 125).
