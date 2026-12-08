# Admin command-line tools

**Status:** live. The beta opens, prices and settles every market by hand with these tools; the operator runs
them after the project lead approves each step.

## In plain words

These are the commands the operator types to run the beta: open a market, nudge its opening price, settle it
from saved evidence, and record the project lead's ruling if someone disputes. Every tool that sends a
transaction first prints exactly what it will do and waits for the operator to type `yes`. Smaller tools manage
the scouting inbox, station bookmarks and nicknames on the site. Forecasts and scouting reports never settle a
market.

## Where it lives

Folder: [`oracle/src/admin/`](../../oracle/src/admin); wrappers in [`scripts/`](../../scripts).

- [`create-market.ts`](../../oracle/src/admin/create-market.ts) / [`devnet-create-market.sh`](../../scripts/devnet-create-market.sh): checks, rules text, creates and seeds one market, writes its record.
- [`set-opening-price.ts`](../../oracle/src/admin/set-opening-price.ts) / [`devnet-set-opening-price.sh`](../../scripts/devnet-set-opening-price.sh): one exact trade on an untouched pool for an approved price outside 30–70%.
- [`settle-manual.ts`](../../oracle/src/admin/settle-manual.ts) / [`devnet-settle-manual.sh`](../../scripts/devnet-settle-manual.sh): builds, signs (2 of 3) and proposes the result from typed values and saved evidence.
- [`admin-resolve.ts`](../../oracle/src/admin/admin-resolve.ts) / [`devnet-admin-resolve.sh`](../../scripts/devnet-admin-resolve.sh): the ruling (YES, NO or VOID) on a disputed market.
- [`set-dispute-window.ts`](../../oracle/src/admin/set-dispute-window.ts) / [`devnet-set-dispute-window.sh`](../../scripts/devnet-set-dispute-window.sh): changes the challenge window that new markets copy.
- [`set-dispute-bond.ts`](../../oracle/src/admin/set-dispute-bond.ts) / [`devnet-set-dispute-bond.sh`](../../scripts/devnet-set-dispute-bond.sh): changes the dispute bond (USDC base units) that new markets copy.
- [`depth-anchors.ts`](../../oracle/src/admin/depth-anchors.ts) / [`devnet-depth-anchors.sh`](../../scripts/devnet-depth-anchors.sh): offline; prints each depth anchor from saved station files.
- [`shared.ts`](../../oracle/src/admin/shared.ts): flags, typed `yes`, chain reads, key loading with role checks, atomic record writes.
- [`oracle/src/inbox/cli.ts`](../../oracle/src/inbox/cli.ts), [`oracle/src/stations-cli.ts`](../../oracle/src/stations-cli.ts), [`services/web/src/cli.ts`](../../services/web/src/cli.ts): the inbox CLI, `station-setup`, and pow-web's `nick hide|unhide` and `rebuild-index`.

## Inputs and outputs

- **Read:** `config/devnet.json`, the program IDL, `sources.yaml` and lock, `config/regions.yaml`, chain state
  over `RPC_URL`, and key files named by explicit flags.
- **Send:** `create_market` and `seed_liquidity`; one `buy`; `ed25519` plus `propose_resolution`; `admin_resolve`.
- **Write:** records under `admin-records/devnet/` (git-ignored): `markets/`, `settlements/`, `rulings/`, and
  `evidence/<raw_data_hash>/` with copies of the saved pages. Report bytes and signatures are never written.
- **Exit codes:** 0 done or dry run; 1 cancelled, RPC or transaction failure; 2 refused (one `refused:` line).

Talks to:
- [anchor-program.md](anchor-program.md): every transaction goes to the `pow_markets` program on devnet.
- [settlement-tools.md](settlement-tools.md): the computation `settle-manual` uses; [pricing.md](pricing.md): line and opening price.
- [keeper.md](keeper.md): finalizes after the challenge window (2 h; earlier markets 12 h), voids at 72 h, or makes the proposed result final after an unruled dispute.
- [display-recorder.md](display-recorder.md): reads the market records after `sync-records`; also [powscout-inbox.md](powscout-inbox.md), [pow-web.md](pow-web.md).

## Run and test

Build first: `cd services && npm ci && cd ../oracle && npm ci && npm run build`. Tests (no keys, no devnet):

```bash
cd oracle && node --test --test-reporter=spec "test/unit/admin/**/*.test.ts"
cd oracle && npm run test:integration     # admin tools against a local validator
```

Every `scripts/devnet-*.sh` command below except `devnet-depth-anchors.sh` **targets devnet and needs the
operator's keys and the project lead's approval**. Each such wrapper checks the devnet genesis, refuses `--yes`,
and asks for a typed `yes`. Always run with `--dry-run` first.

```bash
scripts/devnet-create-market.sh --storm-id <REGION-YYYYMMDD-short> --source <id> --resort "<name>" --window-start "YYYY-MM-DD HH:MM" \
  --window-end "YYYY-MM-DD HH:MM" --threshold-mm <n> --market-id next --opening-p-bps <3000..7000> \
  --low-confidence false --seed <base units> --dry-run   # optional: --backup, --owner-exception "<reason>"
scripts/devnet-set-opening-price.sh --market <id> --yes-pct <1..99> --admin-key keys/dev-wallet.json --dry-run
scripts/devnet-admin-resolve.sh --market <address> --outcome yes|no|void --reason "<text>" \
  --evidence <file> --admin-key keys/dev-wallet.json --dry-run
```

### settle-manual

Operator procedure ([oracle.md §18.8](../oracle.md); the arithmetic is on [settlement-tools.md](settlement-tools.md)):
1. Settle YES as soon as the published days reach the line, NO only once every day is published, and always
   before `window_end + 72 h`. If a day never appears, do nothing: the keeper voids the market, and it resolves
   50/50: each YES and NO share pays 50¢.
2. Save each page or CSV you read, at the time you read it. The first published value counts.
3. Dry run, check every value against the saved files, send the summary to the project lead, wait for "ok".
4. Run again without `--dry-run` and type `yes`. Post the summary and evidence hashes to the friends at once:
   they have 2 hours to dispute (12 hours for markets created before 2026-12-03). Copy `admin-records/devnet/` to the backup and run `sync-records`.

```bash
scripts/devnet-settle-manual.sh --market <address> --day 2026-12-04=12.5cm --day 2026-12-05=3cm \
  --evidence <saved file> --oracle-key keys/oracle-1.json --oracle-key keys/oracle-2.json \
  --fee-payer keys/keeper.json --dry-run
scripts/devnet-depth-anchors.sh --source <id> --evidence <files...> --at "2026-12-04 08:00"   # offline, no keys
```

For a depth-gain market, pass `--anchor "YYYY-MM-DD HH:MM"=<value><unit>` (the values `depth-anchors` prints)
instead of `--day`.

### Inbox CLI, stations CLI and nicknames

```bash
cd oracle && INBOX_DB=<path to inbox.sqlite> npm run inbox -- list    # also: link <storm_id> <resort> <market_id>
cd oracle && INBOX_DB=<path> npm run inbox -- submit --relayed --note "<who relayed it>" < report.txt
scripts/devnet-inbox-system.sh recent 10                        # server: read-only view of a private copy
scripts/devnet-inbox-system.sh export-pick --storm <storm_id>   # PICK blocks for station-setup --pick-file
node services/web/dist/services/web/src/cli.js nick hide <wallet> # also: nick unhide <wallet>, rebuild-index
```

On the server the inbox database is `/var/lib/private/pow-inbox/inbox.sqlite`, used as root. `nick hide` runs
with pow-web's environment (`WEB_DB_DIR`, `WEB_ORIGIN`, `POW_CONFIG`), by the operator after approval; it also
removes the wallet's picture ([webapp.md §4.6](../webapp.md)). `station-setup` is described on
[display-recorder.md](display-recorder.md).

## Security boundaries

- **Cluster guard:** flags, then config, then `assertAllowedCluster` (devnet or localnet only, mainnet always
  refused); no key file is opened before it passes. The wrappers also source `scripts/devnet/lib.sh`, which
  checks the devnet genesis hash ([oracle.md §18.3](../oracle.md)).
- **Typed `yes`:** no terminal and no `--yes` means refusal; the wrappers refuse `--yes`, so a person always
  types it.
- **Keys:** only from explicit paths: regular files, mode 0600 or 0400, owned by the user. Each key may equal
  only the role it is loaded for. Key bytes, report bytes and signatures are never printed, logged or stored.
- **Re-checks:** every run re-reads the chain; `settle-manual` requires the rebuilt rules text to match
  `rules_hash` and re-reads the market just before sending; `set-opening-price` refuses a pool that has trades.
- **Trust, stated plainly:** during the beta one person holds 2 of the 3 oracle keys and the admin key, so the
  2-of-3 rule protects nothing; the defences are the dispute window (2 h; earlier markets 12 h) and the published evidence
  ([oracle.md §18.1](../oracle.md)).
- `depth-anchors`, `station-setup` and the inbox CLI hold no key and send no transaction.

## Spec and tests

- [docs/oracle.md](../oracle.md) §18 (manual settlement: §18.3 common rules, §18.4–§18.5 tools, §18.6 records,
  §18.8 runbook, §18.8a–b), §20.10 (depth-gain hand settlement), §14.4 (inbox CLI), §21.6 (`station-setup`).
- [docs/oracle-decisions.md](../oracle-decisions.md): D38. [SPEC.md](../../SPEC.md) §5 (resolution), §6.4–§6.5.
- Tests: [`oracle/test/unit/admin/`](../../oracle/test/unit/admin) (about 450, including about 25 wrapper tests),
  [`oracle/test/integration/admin/`](../../oracle/test/integration/admin) (about 11), and `inbox/cli.test.ts`.
  The pow-web CLI has no dedicated test file.
