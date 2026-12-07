# Review round 3: fix decisions (system units, commit 2467f54)

Sources: the reviewer and security-auditor re-check of commit 2467f54 (system units, `scripts/devnet-services-system.sh`,
relaxed key owner check). The operator approved every item below on the project lead's behalf. These are technical
decisions; product policy is unchanged. IDs: F1 to F20. Tests reference these IDs.

## Install script `scripts/devnet-services-system.sh`

Subcommands: `check`, `install`, `status`, `stop`. No `confirm()` prompt; the operator asks the project lead first.

- **F1 (H1) Node binary.** `NODE_DIR` comes from `command -v node`, and it must be:
  - non-empty;
  - matching `"$HOME"/.nvm/versions/node/v24.*`;
  - holding an executable `"$NODE_DIR/bin/node"`.

  Otherwise the script refuses before anything is copied. Only the single file `bin/node` is copied, to
  `$OPT.new/node/bin/node`. The rest of the Node install directory is never copied.

- **F2 (H1, M2) Staging and allowlist.** The release is first built in a user-owned staging dir (`mktemp -d`,
  mode 0700).
  - **Allowlist, and nothing else:**
    - `services/package.json` and `services/package-lock.json`
    - `services/{common,keeper,faucet}/package.json`
    - `services/{common,keeper,faucet}/dist/**`
    - `config/devnet.json`
    - `target/idl/pow_markets.json`
    - the node binary (F1)
  - **Dependencies:** `npm ci --omit=dev --ignore-scripts` then runs in `staging/services`. This replaces shipping
    devDependencies, `src/` and tests.
  - **Scan staging before any sudo.** Any hit aborts.
    - **By name** (`find ... -print -quit`, never `| grep -q`):
      - `*keypair*`, `id.json`, `.env`, `.env.*`, `*.env`, `*.sqlite*`, `*.db`, `*.log`
      - `.npmrc`, `*.pem`, `*.key`
      - any path containing `/keys/` or `test-ledger`
    - **By content:**
      - any file holding a 64-number JSON array (`grep -rlE` for 64 comma-separated integers 0-255 inside
        brackets);
      - any file holding the literal API key value of `RPC_URL` or `KEEPER_RPC_URL`. The pattern is fed with
        `grep -F -f <(printf ...)`, so the key never appears in argv.
- **F3 (H1) Root copy.**
  - `$OPT.new` is created root 0700 (`sudo install -d -m 0700 -o root -g root`).
  - The scanned staging tree is copied in, then chown root:root.
  - The scan from F2 runs again on `$OPT.new`, and only after that comes `chmod -R go-w,a+rX`. Then `$OPT.new`
    itself is chmod 0755.
  - A `trap ... EXIT` removes both staging and `$OPT.new` on any exit, until the final swap clears it.
- **F4 (M1) Sandbox probe = `check` subcommand.** It is also run by `install` before the swap. For each unit, it
  starts a transient `sudo systemd-run --wait --pipe --quiet -p DynamicUser=yes` with every line from that unit's
  hardening block passed as `-p` (see F12).
  - **Positive control:** `test -r /etc/os-release` must exit exactly 0.
  - **Negative probe:** `test -e "$HOME"` must exit exactly 1. `/home` is 0755, so without `ProtectHome` the home
    folder is visible.
  - **Faucet only:** `test -r /etc/pow-markets/keeper.env` must exit exactly 1. This probe runs only when that file
    exists.
  - **Exit codes:**
    - Any other exit code, including a failure to start the probe, means the check fails and the script exits
      non-zero.
    - stderr is not discarded.
    - `check` exits 0 only when every probe passed.
- **F5 (M1) Post-start check in the real units.** After start, for each unit it reads `MainPID`, then runs
  `sudo nsenter -t <pid> -m -- test -e "$HOME"`, which must exit exactly 1. Anything else is a failure and leads to
  F6.
- **F6 (M4) Health and rollback.**
  - **What is backed up.** Before writing anything under `/etc`, the script copies the current
    `/etc/systemd/system/pow-{keeper,faucet}.service` and `/etc/pow-markets/{keeper,faucet}.env`, if present, to
    `/etc/pow-markets/prev/` (root 0700). Keys are never backed up.
  - **What counts as healthy.** After `enable` then `restart` (F7), the script polls for up to 30 s. It needs all of:
    - `systemctl is-active --quiet` for both units;
    - faucet `curl -s --max-time 5 http://127.0.0.1:8787/health`, with JSON `"ok":true`;
    - F5 passing.
  - **On failure:**
    - stop both units;
    - `mv $OPT $OPT.failed` (replacing an older `.failed`), then `mv $OPT.old $OPT`;
    - restore `prev/` units and env files, `daemon-reload`, restart;
    - print "rolled back" and exit 1.
  - **First install.** If there is no `$OPT.old`, it stops and disables both units and exits 1.
  - **Exit code.** `install` exits 0 only when healthy. `status` keeps `|| true` because it only displays.
- **F7 (INFO) Start.** `systemctl enable $UNITS`, then `systemctl restart $UNITS`. Never `enable --now` followed by
  `restart`.
- **F8 (L1) Env values validated before writing.** Values pass validation only from the guarded `.env`:
  - `RPC_URL`, and `KEEPER_RPC_URL` if set: `^https://[A-Za-z0-9.:/?=_-]+$`, plus the same devnet host rule as
    `lib.sh`;
  - `FAUCET_TRUST_PROXY` if set: `^[01]$`;
  - `FAUCET_ALLOWED_ORIGIN` if set: `^https?://[A-Za-z0-9.:-]+$`.

  A value with a newline or any other character fails and the script refuses.

- **F9 (L2, L3) Env file contents.** Written with `sudo install -m 600 -o root -g root /dev/stdin <dir>/.<name>.new`,
  then `sudo mv -f` onto the final name. The files are never 0644, not even briefly, and the replace is atomic.
  (The host's `/usr/bin/install` is uutils, which fails when a `/dev/stdin` target already exists, so we always
  write to a fresh temp name.)
  - **`keeper.env`:**
    - `RPC_URL`
    - `KEEPER_RPC_URL` (if set in `.env`)
    - `LOG_LEVEL=info`
  - **`faucet.env`:**
    - `RPC_URL=https://api.devnet.solana.com`
    - `LOG_LEVEL=info`
    - `FAUCET_TRUST_PROXY` and `FAUCET_ALLOWED_ORIGIN` (each only if set in `.env`)
  - **Faucet isolation.** `faucet.env` never contains the Helius host, or any value of `RPC_URL` or
    `KEEPER_RPC_URL` from `.env`.
- **F10 (L4) Credstore.** The script creates `/etc/credstore` as root 0700, then runs
  `sudo install -m 0400 -o root -g root` for each key:

  | Key file                          | Copied to                           |
  | --------------------------------- | ----------------------------------- |
  | `keys/keeper.json`                | `/etc/credstore/keeper-key`         |
  | `keys/powusd-mint-authority.json` | `/etc/credstore/mint-authority-key` |
  | `keys/faucet-wallet.json`         | `/etc/credstore/faucet-wallet-key`  |
  - **Source checks.** Each source must be a regular file (not a symlink: `[ -L ]` refuses), owned by the invoking
    user, with mode 600 or 400.
  - **Never copied.** `keys/dev-wallet.json`, `oracle-*` and any other key.

- **F11 (L5) Paths.** The units contain no `/home` path at all, and the script uses `$REPO`/`$HOME`, never a
  hard-coded `/home/pow`.
- **Test seam.** `POW_SYS_ROOT` (default empty) is prefixed to every system path the script writes or checks:
  - `/opt/pow-markets*`
  - `/etc/pow-markets`
  - `/etc/credstore`
  - `/etc/systemd/system`

  It is for tests only, and the script prints a warning when it is set. Probes still use the real `$HOME`.
  External commands (`sudo`, `systemctl`, `systemd-run`, `nsenter`, `curl`, `npm`, `install`, `chown`) are
  resolved via `PATH`, so tests stub them. Tests copy `scripts/` into a temporary fake repo with a fake `.env` and
  a temporary `HOME`, and never touch the real repo's `.env`, `keys/`, or the network.

## Units `services/systemd/system/pow-{keeper,faucet}.service`

- **F12 (M1, M3, L9) Hardening block.** Everything from the marker line `# --- hardening` up to `[Install]` is the
  hardening block, which the F4 probe replays. It holds the existing directives plus:
  - **Both units:** `SystemCallFilter=~@privileged` (in addition to `@system-service`) and `PrivateIPC=yes`.
  - **Keeper:** `IPAddressDeny=localhost link-local multicast` and `IPAddressAllow=127.0.0.53 127.0.0.54`
    (systemd-resolved stub).
  - **Faucet:** `IPAddressDeny=link-local multicast`. It keeps loopback for the proxy and DNS.

  `MemoryDenyWriteExecute` is not added, because it breaks V8.

- **F13 (L4) Credentials.** Keys are loaded by credstore lookup, with no path:
  - **Keeper:** `LoadCredential=keeper-key`.
  - **Faucet:** `LoadCredential=mint-authority-key` and `LoadCredential=faucet-wallet-key`.
  - **Key env vars:** still `%d/<name>`.
  - **Never named:** `dev-wallet` or `oracle`.

## Old user units and `scripts/devnet-services.sh`

- **F14 (M5) Old user units removed.** `services/systemd/pow-{keeper,faucet}.service` (user units) are deleted.
- **F15 (M5) User-unit subcommands refuse.** `devnet-services.sh` `install`, `start`, `stop` and `status` always
  refuse (exit 1) with a pointer to `scripts/devnet-services-system.sh`. They can no longer work, and they must
  never start a second keeper or faucet. `check`, `keys`, `fund` and `build` stay.
  - **`check` output.** `check` no longer reports the user env file.
  - **Old probe removed.** The `POW_ALLOW_UNSANDBOXED` probe is removed with `install`.
- **F16 (M6) Test retargeting.** The unit-file tests in `services/common/test/unit/review1.test.ts` (D15/D5) and
  `review2.test.ts` (E1) are retargeted to the system units.
  - Every assertion that still applies is kept: S7 (no admin or oracle key named), the exact credential set, the
    key env vars at `%d/<name>`, `RestartPreventExitStatus=2`, and the hardening directives.
  - Each user-unit-only assertion is replaced by its system equivalent: `ProtectHome=tmpfs`/`BindReadOnlyPaths` by
    `ProtectHome=yes`, `DynamicUser=yes`, `PrivateUsers=yes` and `ProtectSystem=strict`, and `%h` paths by no
    `/home`.
  - **New assertions:**
    - the F12 additions;
    - the `# --- hardening` marker;
    - `ExecStart` under `/opt/pow-markets/node/bin/node`;
    - the correct `EnvironmentFile` per unit;
    - `StateDirectory`;
    - no `LoadCredential` with a path.

## Key loader `services/common/src/keys.ts`

- **F17 (L10, auditor hardening) Load sequence.** `loadKeypairFile(path, opts = {})` follows this order:
  1. **Credentials directory.** If `CREDENTIALS_DIRECTORY` is set and non-empty:
     - it must match `opts.credentialsDirPattern ?? /^\/run\/credentials\/[^\/]+$/`, and its realpath must equal
       itself;
     - it must be a directory owned by `opts.credentialsDirOwner ?? 0`, with no group or other write bit.

     Otherwise this is a refusal "CREDENTIALS_DIRECTORY is not a systemd credentials directory".

  2. **Open once.** `openSync(path, O_RDONLY | O_NONBLOCK)`, then `fstatSync(fd)`. If it is not a regular file
     (FIFO, directory, device), this is a refusal "not a regular file".
  3. **Real path.** From `readlinkSync('/proc/self/fd/<fd>')`.
  4. **E8.** If the credentials directory is set and the real path is not inside it, this is a refusal.
  5. **Modes.**
     - Owned by the service user: 0600 or 0400 anywhere, and 0440 only inside the credentials directory (E4).
     - Root-owned: 0440 only, and only inside the credentials directory. The root 0400 branch is dropped.
  6. **Read and close.** Read with `readFileSync(fd)`, and always close the fd.

  `opts` also takes `getuid?: () => number`. `opts` is for tests only: no file under `services/*/src` passes a
  second argument to `loadKeypairFile` (a test greps for this). `ownershipOk(fileUid, mode, inCreds, uid)` stays
  exported, with the root branch at 0440 only.

- **F18 (L10) Tests.**
  - **Through `loadKeypairFile`, with `getuid` stubbed:**
    - root 0600 inside the credentials directory is refused;
    - root 0400 inside it is refused;
    - a FIFO is refused promptly (no hang);
    - a symlink inside the credentials directory pointing outside it is refused;
    - `CREDENTIALS_DIRECTORY=/`, `/etc`, a relative path and a non-matching dir are refused;
    - a group- or world-writable credentials directory is refused.
  - **Wiring:** a key owned by the test user but seen as "foreign" (stubbed `getuid`) is refused.
  - **Cleanup:** the duplicate assertion is removed and the misleading "service group" test name is fixed.
  - **Existing E4/E8 tests:** they keep their intent and pass `opts` for the temp credentials directory.

## Docs only

- **F19 (L5, L6, L7, L8) Documented in `docs/services.md`:**
  - **L5:** the units no longer depend on the repo path, because they use the credstore.
  - **L6:** the RPC URL is still in curl's argv in `lib.sh` (pre-existing; local-user visibility only).
  - **L7:** the log redaction in `status` is a backstop, and the services log redacted URLs.
  - **L8:** the faucet DB moved to `/var/lib/pow-faucet` without migration, so claim history reset once.
- **F20 (M5) Spec and decision.** `docs/services.md` §5 is rewritten for the system units, and §8 decision 8 is
  marked decided: each service as its own system user (DynamicUser), with keys in `/etc/credstore`. The operator
  and the project lead approved this. The faucet uses the public devnet RPC. A SPEC.md changelog line records this.

## Round 3b: findings from the re-review of the fixes (G1 to G14)

Sources: the reviewer (R) and security-auditor (A) on the uncommitted F1 to F20 implementation. These are
technical decisions taken by the operator.

- **G1 (R-H1, A-1) IP lists.** `systemd-run -p` rejects a keyword (`any`, `localhost`, `link-local`,
  `multicast`) mixed with other entries in one value, so the probe could never pass.
  - **Units:** one keyword per line. Keeper: `IPAddressDeny=localhost`, `IPAddressDeny=link-local`,
    `IPAddressDeny=multicast`, then `IPAddressAllow=127.0.0.53 127.0.0.54`. Faucet: `IPAddressDeny=link-local`,
    `IPAddressDeny=multicast`.
  - **Tests:** a static test asserts that no `IPAddress(Allow|Deny)=` line mixes a keyword with any other word.
    The `systemd-run` stub rejects such a value (exit 1, systemd's message).
- **G2 (R-M1, A-7) Per-unit active check.** Health checks each unit separately with
  `systemctl is-active --quiet <unit>`, never several units in one call. The stub takes per-unit values, and a
  test where only the keeper is inactive must roll back.
- **G3 (R-M2) Stable health.** Health must hold on two polls at least 10 s apart (`sleep 10` between them).
  Between those polls, each unit's `MainPID` and `NRestarts` (from `systemctl show`) must be unchanged. A test where
  `NRestarts` or `MainPID` changes between the polls must roll back.
- **G4 (A-2) Post-start check per unit (all must pass, else roll back).**
  - **Positive control:** `sudo nsenter -t <pid> -m -- test -e /opt/pow-markets/node/bin/node` must exit exactly 0.
  - **Separate namespace:** `sudo readlink /proc/<pid>/ns/mnt` must differ from `sudo readlink /proc/1/ns/mnt`.
  - **No drop-ins:** `systemctl show -p DropInPaths --value <unit>` must be empty.
  - **Effective settings:** `systemctl show -p ProtectHome --value` is `yes`, `-p DynamicUser --value` is `yes`,
    and `-p PrivateUsers --value` is `yes`.
  - **Then:** the F5 negative probe (exactly 1).
- **G5 (A-3, R-L2) Phase-aware trap.** The script keeps a phase variable:
  - `pre`: cleanup of staging and `$OPT.new` only.
  - `etc`: after `backup_etc`; the trap also runs `restore_etc` and `daemon-reload`.
  - `swapped`: after `mv $OPT $OPT.old`; the trap runs the full rollback (G6).
  - `done`: nothing.

  This also covers INT, TERM and HUP. At start, if `$OPT` is missing and `$OPT.old` exists, the script refuses
  with "previous install was interrupted" and a hint (`mv $OPT.old $OPT`), never deletes `$OPT.old`, and changes
  nothing. Test: a `sudo` stub that sends TERM to the script right after `mv $OPT $OPT.old`; afterwards `$OPT` holds
  the old release, and a second run does not delete it.

- **G6 (A-4) Rollback.** The rollback runs with `set +e` and checks every step. After it, the script runs the
  health check (G2 to G4) again on the old release.
  - **Success:** print "rolled back" and exit 1.
  - **Failure** (any step fails, or the old release is not healthy): print "rollback FAILED" with what is known
    (which step, and the unit states) and exit 3.
  - **Test:** a stubbed `mv` to `.failed` that fails gives exit 3 and "rollback FAILED".
- **G7 (A-5) Key copy through the user's own file descriptor.**
  - **Right before each copy:** refuse if the key directory itself or the file is a symlink.
  - **Copy:** inside one `{ ...; } < "$f"` block, check the open descriptor with `stat -L -c '%F %u %a %s' /dev/stdin`:
    a regular file, owned by the invoking user, mode 600 or 400, and 4096 bytes or less. Then run
    `sudo install -m 0400 -o root -g root /dev/stdin "$CREDSTORE/.<name>.new"` and `sudo mv -f` onto the final
    name.
  - **Result:** root never opens a path in the repo's key directory. Tests assert that no `sudo` argv contains a
    path into that directory.
- **G8 (A-6) No test seam from `.env`.** `POW_SYS_ROOT` and `HOME` are captured before `lib.sh` is sourced, and the
  script refuses if `.env` changed either one.
  - **`POW_SYS_ROOT`:** honoured only when `POW_TEST_ALLOW_SYS_ROOT=1` is also set in the environment, and not by
    `.env` either. Otherwise the script refuses.
  - **`HOME` (no `POW_SYS_ROOT`, i.e. production):** taken from `getent passwd "$(id -u)"`, and `[ -d "$HOME" ]`
    is required.
  - **Tests:** they set both variables. Setting `POW_SYS_ROOT` or `HOME` in `.env` is refused.
- **G9 (A-8, R-L4) Scan robustness.**
  - **Content scan:** uses `grep -rlzE`, so a key array spread over several lines is caught.
  - **Symlink listing:** read with `mapfile -d ''` from `find -print0`, and the `find` exit status is checked. A
    failed listing aborts.
  - **Tests:** a pretty-printed key array in `dist` aborts.
- **G10 (R-M3) Service-level E8 tests.** The keeper and faucet E8 tests assert which refusal they hit. New wiring
  tests run without `CREDENTIALS_DIRECTORY`: each oracle key path (keeper) and each faucet key at mode 0644 must
  refuse with `key`. This keeps the proof that every key path goes through `loadKeypairFile`.
- **G11 (R-L1) Root copy.** The copy uses `sudo cp -a --no-preserve=ownership "$STAGE/." "$OPT.new/"`, so
  `$OPT.new` is root 0700 the whole time.
- **G12 (R-L5) Name rule exceptions.** The `*keypair*` name-rule exceptions also cover `*.mts` and `*.cts`.
  F2 now also records the outside-symlink rule and the code-file exception.
- **G13 (R-L6) User-unit subcommands.** `devnet-services.sh install|start|stop|status` refuse before `lib.sh` is
  sourced, so there is no curl, `cfg_set` or key-directory chmod.
- **G14 (A-9, R-INFO) Probe before `/etc`.** The F4 probe (`cmd_check`) runs before `backup_etc`, so nothing in
  `/etc` is written when the probe fails. The docs move the restore sentence to the probe row.

Not done here (follow-ups): `SocketBindDeny`/`SocketBindAllow` (A-10) need a live check that Node's DNS and outbound
sockets still work. The root-only F18 tests stay skipped when not running as root (R-L3).

## Round 3c: last security items (H1 to H4)

- **H1 (A-Low-1) Signals around the rollback.** On the unhealthy path, `trap '' INT TERM HUP` comes before
  `PHASE=done`, so a signal can no longer slip in between and skip the rollback.
  - **Test:** the stub sends TERM when it sees the "not healthy" message. The run must end with "rolled back" or
    "rollback FAILED", and `$OPT` must hold the old release.
- **H2 (A-Low-2, R-1) Marker after a failed rollback.** A failed rollback (exit 3), or a failed `etc` restore in the
  trap, writes the marker `$OPT.INSTALL-BROKEN` (root-owned, in world-readable `/opt`) through sudo. The marker sits outside `$ETC` so it can be checked with a plain `[ -e ]`: F2's rule of no sudo before the scan stays as it is.
  - **`install`:** refuses while the marker exists, with "a previous rollback failed" and a hint to fix things by
    hand and remove the marker. It runs no sudo at all before the refusal, and leaves `$OPT.old` and `prev/` untouched.
  - **`check`** still works while the marker exists.
  - **Test:** after an exit 3, a second `install` is refused and `$OPT.old` and `prev/` are unchanged.
- **H3 (A-Info-1, R-2) Read-only captured values.** `readonly SYS ORIG_HOME` (the captured values) is set right
  after the capture and before `lib.sh`. A `.env` that assigns them aborts the script.
  - **Test:** a `.env` that sets both `SYS=` and `POW_SYS_ROOT=` is refused, with nothing written.
- **H4 (A-Info-2) Moves into `$OPT` never nest.** Every `mv` onto `$OPT`, `$OPT.old` or `$OPT.failed` uses
  `mv -T`.
  - **Test:** a static check that each of these moves has `-T`.

Follow-ups (not fixed in this round):

- **getent:** a `getent` failure in production exits without a message (R-3).
- **Docs vs code:** the docs say the `stat` format is `'%F %u %a %s'`, while the code uses `|` as the separator
  (R-4). The docs also say `swapped` is set "after" the move, while the code sets it just before (R-4).
- **Nits:** the duplicate header paragraphs in `devnet-services.sh`, and the empty reason in "first install not
  healthy ()" (R-5).
- **Live check of the hardening replay:** needs sudo. Run `scripts/devnet-services-system.sh check` first.
- **The flaky two-process keeper DB test:** `database is locked` on the WAL pragma; set a busy timeout before it.
- **Long installs:** document running `install` inside tmux (A-Info-3).
