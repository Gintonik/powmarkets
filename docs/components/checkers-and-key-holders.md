# Checkers and key holders

**Status:** live on devnet. The three `pow-oracle-signer@` checkers and three `pow-oracle-key@` key holders run on
the server and the keeper submits their signed results; settling by hand stays available as a devnet fallback.

## In plain words

For automatic settlement, three independent "checkers" each read the weather sources, keep their own copies,
and work out the result on their own. Each checker has a small sealed "key holder" next to it that has no
internet at all and holds one of the three oracle keys. When the keeper asks, a checker that agrees with the
result asks its key holder to sign; two matching signatures are needed. Forecasts and scouting reports have no
path into a checker or a key holder.

## Where it lives

Folders: [`oracle/src/signer/`](../../oracle/src/signer) (checker) and [`oracle/src/keyd/`](../../oracle/src/keyd) (key holder).

- [`oracle/src/signer/main.ts`](../../oracle/src/signer/main.ts): checker start order: TLS and environment checks, config, cluster guard, sources, IPC token, chain, state, key holder `hello`, listen.
- [`oracle/src/signer/service.ts`](../../oracle/src/signer/service.ts): the loop: schedule, fetch, archive, parse, pins, market scan, watcher, daily prune, IPC handlers.
- [`oracle/src/signer/sign.ts`](../../oracle/src/signer/sign.ts): the checks before a signature is requested; verifies the returned signature.
- [`oracle/src/signer/ipc.ts`](../../oracle/src/signer/ipc.ts): keeper-facing socket, protocol v2 (HMAC, timestamp, replay and rate checks).
- [`oracle/src/signer/watcher.ts`](../../oracle/src/signer/watcher.ts): compares a proposed result with its own; raises `proposal_mismatch` inside the dispute window.
- [`oracle/src/keyd/main.ts`](../../oracle/src/keyd/main.ts), [`lock.ts`](../../oracle/src/keyd/lock.ts), [`key.ts`](../../oracle/src/keyd/key.ts): key holder: one key, `hello` and `sign` only, the sign-once record and high-water mark.
- [`oracle/src/keyd/FILES.sha256`](../../oracle/src/keyd/FILES.sha256): hashes of the key holder's source files, to be checked by the planned installer (oracle.md §19.5).
- Units: [`pow-oracle-signer@.service`/`.socket`](../../services/systemd/system/pow-oracle-signer@.service), [`pow-oracle-key@.service`/`.socket`](../../services/systemd/system/pow-oracle-key@.service) (instances `a`, `b`, `c`).

## Inputs and outputs

- **Checker reads:** `sources.yaml` and lock, public sources over HTTPS, chain state (read only), and keeper
  requests on `/run/pow-oracle/signer-<i>.sock`.
- **Checker writes:** its own archive, pins, evidence bundles for disputed markets, and a health file
  (`health.json`). It answers the keeper with a signature and evidence; it never sends a transaction.
- **Key holder:** receives `sign {report_hex, series_text, window_start_s, chain_s}` on
  `/run/pow-oracle-key-<i>/key.sock`, returns `{signature_hex}` or `{refused: "<check>"}`. Writes only
  `sign.sqlite` and `hwm.json` in its two state directories.

Talks to:
- [keeper.md](keeper.md): the only caller of the checkers; it collects two matching signatures and submits the report.
- [oracle-readers.md](oracle-readers.md), [settlement-tools.md](settlement-tools.md): the checker runs both on its own archive.
- [anchor-program.md](anchor-program.md): the program verifies the 2-of-3 ed25519 signatures on the 175-byte report.
- [ops-scripts.md](ops-scripts.md): the units live in `services/systemd/system/`; the installer is not built yet.

## Run and test

Prerequisites: Node.js 24, `cd services && npm ci`, `cd oracle && npm ci`. Unit tests need no keys and no network.

```bash
cd oracle && node --test --test-reporter=spec "test/unit/signer/**/*.test.ts" "test/unit/keyd/**/*.test.ts" "test/unit/checker/**/*.test.ts"
cd oracle && npm run keyd:hashes     # rewrite oracle/src/keyd/FILES.sha256 after any change under src/keyd/
```

The installer `scripts/devnet-oracle-system.sh` is design only ([oracle.md §19.5](../oracle.md)) and does not exist
in the repo. Switching on follows decision D41: stop opening hand markets, finish the open ones, delete the hand
key files, then switch the keeper to the checkers. That needs the project lead's approval.

## Security boundaries

- **Checker holds no key** (O34): it reads the chain and the web and never sends a transaction. Its one
  credential is the IPC token, used only as the HMAC key of the keeper socket; it refuses to start if a key is
  named in its environment ([`main.ts`](../../oracle/src/signer/main.ts)).
- **Key holder has no network:** `PrivateNetwork=yes`, `IPAddressDeny=any`, `RestrictAddressFamilies=AF_UNIX`,
  and it imports only `node:*` and its own files; its source is to be checked against `FILES.sha256` by the planned installer
  ([`pow-oracle-key@.service`](../../services/systemd/system/pow-oracle-key@.service), D45, O36).
- **One key each:** the key arrives only as a systemd credential (`LoadCredential=oracle-signer-%i-key`), is
  held as a non-exportable key object, and is never logged. Only checker `i` is in the group that can open key
  holder `i`'s socket; the keeper is in none ([oracle.md §19.1a](../oracle.md)).
- **Sign once:** the key holder re-checks the report layout, program id, series hash and day sum, the clock
  skew (≤ 300 s), and its record: it never signs NO after YES (or the reverse) and never a changed day value
  (D43, O35). Rates: 20 signs per minute, one per market per 60 s.
- **Restore safety:** a high-water mark in a second directory detects a restored or partial record; after a gap
  of more than 15 minutes the key holder starts a new epoch and sits out markets already running (D44, O30).
- **Sandbox:** both units use `DynamicUser`, `ProtectSystem=strict`, `ProtectHome`, an empty `/opt` except their
  own release, and no capabilities; the checker may reach only public addresses and the DNS stub.

## Spec and tests

- [docs/oracle.md](../oracle.md) §6 (signers), §8 (disputes and watcher), §19 (automatic settlement: §19.1
  checker, §19.1a key holder, §19.2 IPC, §19.4 threat model, §19.5 installer plan, §19.6 rehearsal).
- [docs/oracle-decisions.md](../oracle-decisions.md): D40–D45. [SPEC.md](../../SPEC.md) §5.1 (signers and report).
- Tests: [`oracle/test/unit/signer/`](../../oracle/test/unit/signer) (about 90),
  [`oracle/test/unit/keyd/`](../../oracle/test/unit/keyd) (about 75), and `checker/feed` and `checker/static`
  (about 35). The keeper side is tested under `services/keeper/test/`.
