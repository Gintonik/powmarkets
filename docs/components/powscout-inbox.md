# PowScout inbox

**Status:** live. `pow-inbox` is active on the server behind Caddy at a secret path; it stores scouting reports and
records a notice in the server log for new picks.

## In plain words

PowScout is the scouting bot that looks for coming storms and suggests a resort, a window and a line. The inbox
is a private web form where it drops those reports. The inbox checks each report strictly against a fixed
format, stores it, and records a notice in the server log for new picks. A report is only a suggestion: it never settles a
market, never reaches a checker or key holder, and a market opens only after an independent source check and the
project lead's approval.

## Where it lives

Folder: [`oracle/src/inbox/`](../../oracle/src/inbox).

- [`main.ts`](../../oracle/src/inbox/main.ts): start-up: environment, secret files, regions, database, listen; any refusal exits 2.
- [`server.ts`](../../oracle/src/inbox/server.ts): `node:http` on 127.0.0.1; pages and posts only under `/in/<secret>/…`, everything else 404.
- [`powscout.ts`](../../oracle/src/inbox/powscout.ts): the strict parser for report formats v2 and v3 (pure, no I/O).
- [`intake.ts`](../../oracle/src/inbox/intake.ts), [`store.ts`](../../oracle/src/inbox/store.ts): one path for form, JSON and CLI; SQLite store of submissions, blocks, heartbeats, market links and alerts.
- [`nonce.ts`](../../oracle/src/inbox/nonce.ts), [`ratelimit.ts`](../../oracle/src/inbox/ratelimit.ts), [`notify.ts`](../../oracle/src/inbox/notify.ts): one-time form nonce, persisted rate limits, project lead notifications (log for now).
- [`cli.ts`](../../oracle/src/inbox/cli.ts), [`recent.ts`](../../oracle/src/inbox/recent.ts), [`export-pick.ts`](../../oracle/src/inbox/export-pick.ts): operator views and tools (see [admin-clis.md](admin-clis.md#inbox-cli-stations-cli-and-nicknames)).
- [`config/regions.yaml`](../../config/regions.yaml): the open list of regions with codes and seasons.
- Unit: [`services/systemd/system/pow-inbox.service`](../../services/systemd/system/pow-inbox.service); installer [`scripts/devnet-inbox-system.sh`](../../scripts/devnet-inbox-system.sh).

## Inputs and outputs

- **Reads:** HTTPS form or JSON posts forwarded by Caddy (`/in/*` → `127.0.0.1:8788`), three secret files
  (path secret, token hashes, nonce key) as systemd credentials, and `config/regions.yaml`.
- **Writes:** `inbox.sqlite` in its state directory (`/var/lib/pow-inbox`). Accepted and rejected submissions
  are both kept; a rejected one stores only the raw text and its errors.
- **Sends:** log notifications (`pick_new`, `inbox_rejected`, `powscout_silent`, `powscout_alert`), deduplicated
  and capped. No outbound network.

Talks to:
- [ops-scripts.md](ops-scripts.md): Caddy routes `/in/*` to it; `devnet-inbox-system.sh` installs it.
- [display-recorder.md](display-recorder.md): `station-setup` reads PICK blocks from the store (read-only) or an `export-pick` file.
- [admin-clis.md](admin-clis.md): the inbox CLI (`submit --relayed`, `link`, `list`) and the installer's `recent` and `export-pick`.
- [pricing.md](pricing.md): a PICK's suggested line is a hint only; the opening-odds tool computes the real line.

## Run and test

Prerequisites: Node.js 24, `cd oracle && npm ci`. Tests need no network and no keys.

```bash
cd oracle && node --test --test-reporter=spec "test/unit/inbox/**/*.test.ts" "test/unit/install/inbox-system*.test.ts"
cd oracle && INBOX_DB=/tmp/inbox-test.sqlite npm run inbox -- list    # local scratch database
```

On the server (operator only, after the project lead's approval; uses sudo; touches no chain and no key):

```bash
scripts/devnet-inbox-system.sh check          # sandbox probe: no outbound network, nothing else under /opt
scripts/devnet-inbox-system.sh secrets        # once: path secret, nonce key, PowScout token hash, hand-off file
scripts/devnet-inbox-system.sh install        # staged release, unit, health check, rollback on failure
scripts/devnet-inbox-system.sh handoff-done   # shred the hand-off file once the project lead has stored it
scripts/devnet-inbox-system.sh rotate --confirm-rotate   # new URL and token; repeat the hand-off
scripts/devnet-inbox-system.sh status
```

## Security boundaries

- **Keyless and offline:** no chain key, no oracle key, no operator credentials. `IPAddressDeny=any` with only
  `127.0.0.1` allowed, bind only on TCP 8788, `DynamicUser`, an empty `/opt` except its own release
  ([`pow-inbox.service`](../../services/systemd/system/pow-inbox.service)). It never fetches anything named in a report.
- **Two secrets to post:** the 256-bit path secret and a per-sender token (stored only as a SHA-256 hash,
  compared in constant time). A wrong path gets a 404 identical to any missing page ([oracle.md §13](../oracle.md)).
- **Form safety:** one-time HMAC nonce valid 2 h, `Origin`/`Referer` must be the site, no cookies or sessions,
  strict headers (`no-store`, CSP, `X-Frame-Options: DENY`). Limits: body 64 KiB, report text 32 KiB, 30
  submissions per sender per day, 60 requests per IP per hour.
- **Secrets never logged:** Caddy skips `/in/*` in its access log and rewrites the URI in every logger; the inbox
  never logs the path, token or nonce; the installer never prints the plain token ([oracle.md §14.5–§14.6](../oracle.md)).
- **Never settlement:** reports, picks and alerts never become a pin or reach a signer; an `ALERT:` note only
  raises a notification ([oracle.md §13, §14.4](../oracle.md)).

## Spec and tests

- [docs/oracle.md](../oracle.md) §13 (inbox and PowScout routine), §14.4–§14.6 (service, Caddy route,
  installer), Appendix A (report format v2, A.10 v3).
- [docs/oracle-decisions.md](../oracle-decisions.md): D31 (seasons), D32 (parser changes).
- Tests: [`oracle/test/unit/inbox/`](../../oracle/test/unit/inbox) (about 580) and the installer tests
  `oracle/test/unit/install/inbox-system*.test.ts` (about 125).
