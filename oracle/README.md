# oracle

Everything that turns published weather observations into market results, plus the tools that open and price
markets. TypeScript on Node.js 24. Full design: [docs/oracle.md](../docs/oracle.md); decision log:
[docs/oracle-decisions.md](../docs/oracle-decisions.md). Forecasts, scouting reports and LLM output never reach
a signer.

## Layout

| Path                                                                           | What it is                                                                                                                                                                                                                |
| ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`sources.yaml`](sources.yaml), [`sources.lock.json`](sources.lock.json)       | The registry of settlement sources (reader, URL, time zone, schedule) and the lock file that pins it.                                                                                                                     |
| [`station-formats/`](station-formats), [`stations/`](stations)                 | Reviewed data formats per network (SNOTEL, JMA AMeDAS, MeteoSwiss) and display-only station bookmarks ([oracle.md §21](../docs/oracle.md)).                                                                               |
| [`display.yaml`](display.yaml), [`display-parsers.yaml`](display-parsers.yaml) | What the website shows as "snow so far" per source.                                                                                                                                                                       |
| [`src/engines/`](src/engines)                                                  | Reader engines: per-network parsers (`acis-stndata`, `geosphere-klima`, `jma-etrn`, `meteofrance-quot`, `meteoswiss-nime`, `station-depth`) and generic ones for resort pages (`html-fields`, `json-path`, `text-regex`). |
| `src/fetch.ts`, `src/archive.ts`, `src/pins.ts`, `src/schedule.ts`             | Polite fetching (fixed user agent, robots.txt), the evidence archive and the "first publication wins" pins.                                                                                                               |
| `src/settle.ts`, `src/depth.ts`, `src/days.ts`, `src/rules.ts`                 | Deterministic settlement (new-snow sum, depth gain from daily 08:00 anchors) and the canonical rules text behind `rules_hash`.                                                                                            |
| [`src/signer/`](src/signer)                                                    | The checker process: fetch, archive, settle, read the chain, answer the keeper. No key.                                                                                                                                   |
| [`src/keyd/`](src/keyd)                                                        | The key holder: no network, one oracle key, sign-once record ([oracle.md §19.1a](../docs/oracle.md)).                                                                                                                     |
| `src/display-recorder*.ts`                                                     | Keyless recorder for the "snow so far" feed of hand-settled markets.                                                                                                                                                      |
| [`src/inbox/`](src/inbox)                                                      | The PowScout inbox: private form, strict report parser, storage, alerts ([oracle.md §13–§14](../docs/oracle.md)).                                                                                                         |
| [`src/admin/`](src/admin)                                                      | Admin tools for the beta: `create-market`, `set-opening-price`, `settle-manual`, `admin-resolve`, `depth-anchors` ([oracle.md §18](../docs/oracle.md)). Run through the wrappers in [`scripts/`](../scripts).             |
| [`tools/opening-odds/`](tools/opening-odds)                                    | Opening-odds tool: `price`, `attach`, `learn`, `fit` ([docs/pricing.md §11](../docs/pricing.md)).                                                                                                                         |
| `scripts/`                                                                     | `lock-sources.ts` (refresh the lock file), `keyd-hashes.ts` (file hashes the key holder checks at start).                                                                                                                 |
| [`test/`](test)                                                                | Unit tests, golden rules texts, stored source fixtures for backtests, and the localnet settlement rehearsal.                                                                                                              |

## Commands

```bash
npm ci
npm test                  # unit tests
npm run test:integration  # admin tools against a local validator
npm run rehearse:settle   # = ../scripts/localnet-rehearse-settle.sh
npm run typecheck && npm run lint && npm run fmt:check
```

[`TEST-CONTRACT.md`](TEST-CONTRACT.md) is the interface the tests were written against before the code.
Test fixtures under `test/fixtures/sources` are stored copies of public pages and data files, used only to test
the parsers.
