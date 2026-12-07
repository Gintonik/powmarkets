# Oracle readers

**Status:** live. Entries with `settlement: auto` in `sources.yaml` are read by the checkers to settle markets;
the same engines also run inside the display recorder, for display.

## In plain words

The readers are the part of the oracle that downloads a weather station's file or a resort's snow report and
turns it into "on this day, this many millimetres of new snow". They keep a copy of every download, and the
first complete value they see for a day is the one that counts. Forecasts and scouting reports never go through
a reader and never settle a market.

## Where it lives

Folder: [`oracle/src/`](../../oracle/src) (engines in [`oracle/src/engines/`](../../oracle/src/engines)).

- [`oracle/sources.yaml`](../../oracle/sources.yaml): the registry. One entry per settlement source: reader, URL, time zone, measuring day, units, schedule.
- [`oracle/sources.lock.json`](../../oracle/sources.lock.json): SHA-256 of the frozen fields of every enabled or retired entry; written by [`oracle/scripts/lock-sources.ts`](../../oracle/scripts/lock-sources.ts).
- [`oracle/src/sources.ts`](../../oracle/src/sources.ts): loads and validates `sources.yaml` and checks it against the lock.
- [`oracle/src/adapter.ts`](../../oracle/src/adapter.ts): reader interface and the engine registry (`ENGINES`).
- [`oracle/src/engines/`](../../oracle/src/engines): `meteoswiss-nime`, `geosphere-klima`, `meteofrance-quot`, `jma-etrn`, `acis-stndata` (national stations); `json-path`, `html-fields`, `text-regex` (resort pages); `station-depth` (depth stations for display, not in `ENGINES`).
- [`oracle/src/fetch.ts`](../../oracle/src/fetch.ts): the only network module: polite HTTPS fetching.
- [`oracle/src/archive.ts`](../../oracle/src/archive.ts): stores every body by SHA-256 before it is parsed.
- [`oracle/src/pins.ts`](../../oracle/src/pins.ts), [`schedule.ts`](../../oracle/src/schedule.ts), [`depth-readers.ts`](../../oracle/src/depth-readers.ts): "first publication wins" pins, the fetch schedule, and the snow-depth readers.

## Inputs and outputs

- **Reads:** `sources.yaml` and its lock; public station files and resort pages over HTTPS.
- **Writes:** raw bodies to `<state>/archive/<sha[0:2]>/<sha>.bin`, fetch rows and parse results to
  `archive.sqlite`, and pins (one value per source and day) for the settlement step.
- **Sends:** nothing to the chain. It holds no key.

Talks to:
- [settlement-tools.md](settlement-tools.md): pins are the only input of the automatic settlement computation.
- [checkers-and-key-holders.md](checkers-and-key-holders.md): each checker runs the readers on its own archive.
- [display-recorder.md](display-recorder.md): reuses `fetch.ts`, `archive.ts` and the engines for "snow so far".
- [admin-clis.md](admin-clis.md): `create-market` and `settle-manual` load `sources.yaml` through `sources.ts`.

## Run and test

Prerequisites: Node.js 24 and the oracle packages (`cd oracle && npm ci`). No keys, no chain.

```bash
cd oracle && npm test                                           # all oracle unit tests
cd oracle && node --test --test-reporter=spec "test/unit/readers/**/*.test.ts"   # readers and backtests only
cd oracle && node scripts/lock-sources.ts --dry-run sources.yaml sources.lock.json   # print the lock diff
```

Without `--dry-run`, `lock-sources.ts` writes the lock. It adds new entries, keeps unchanged ones, and refuses
(exit 2, nothing written) if a locked entry's frozen fields changed or the entry vanished. Its diff is reviewed
before commit.

## Security boundaries

- **Network:** only `fetch.ts` talks to the network. HTTPS GET only, the fixed user agent
  `PowMarketsOracle/1.0 (+https://pow.markets)`, `robots.txt` honoured, hosts limited to the entry's
  `allowed_hosts` on every redirect hop (at most 3), 30 s timeout, 5 MiB body cap, and resolved addresses must
  be public (private, loopback and link-local refused). `assertTlsEnv` refuses to start with
  `NODE_TLS_REJECT_UNAUTHORIZED` other than 1, `NODE_EXTRA_CA_CERTS`, or TLS-weakening flags
  ([oracle.md §3.5](../oracle.md), [`fetch.ts`](../../oracle/src/fetch.ts)).
- **No bypassing:** no bot-challenge solving, no browser impersonation, no proxies, no cookies. A site that
  blocks the user agent is dropped ([oracle.md §3.5](../oracle.md), decision D27).
- **Registry checks:** the loader refuses unknown keys, IP-literal or local hosts, ports other than 443,
  forecast services (`snow-forecast.com`, `snowly.eu` and others) and DST-unsafe day boundaries. Frozen fields
  cannot change without a new source id; the lock check enforces it ([oracle.md §3.9](../oracle.md)).
- **Pure parsing:** no clock, network, files or floating point on values. Any deviation from the expected layout
  fails the whole response; a missing value is never read as zero ([oracle.md §3.3, §3.7](../oracle.md)).
- **Archive before parse:** a body that could not be archived is not parsed. A pinned day never changes; a later
  different value only records a revision and raises an alert ([oracle.md §4.1](../oracle.md)).

## Spec and tests

- [docs/oracle.md](../oracle.md) §3 (sources, adapters, cadence, archive, `sources.yaml`), §4.1 (pins),
  §11 (source catalog), §12 (backtests), §20.4 (depth readers).
- [docs/oracle-decisions.md](../oracle-decisions.md): D20–D28 (stamps, stations, backups, retention, cadence,
  user agent), D38 (manual sources).
- [SPEC.md](../../SPEC.md) §6 (data sources), §6.4 (source checklist).
- [oracle/TEST-CONTRACT.md](../../oracle/TEST-CONTRACT.md): milestones R1, R2a and R2b.
- Tests: [`oracle/test/unit/readers/`](../../oracle/test/unit/readers) (about 630 tests, including backtests
  against stored copies in [`oracle/test/fixtures/sources/`](../../oracle/test/fixtures/sources)); with
  `sources*.test.ts`, `lock-sources.test.ts`, `depth-readers.test.ts` and `checker/{pins,schedule,prune}.test.ts`,
  about 950 in all.
