// Review round 3 (services/REVIEW-3-DECISIONS.md F11): a temporary fake repo for testing
// scripts/devnet-services-system.sh and scripts/devnet-services.sh without sudo, systemd, the
// network, the real .env or the real keys/.
//
// The real scripts (scripts/devnet-services-system.sh, scripts/devnet-services.sh,
// scripts/devnet/lib.sh) and the real system units (services/systemd/system/*.service) are copied
// in. Everything else is fake: a .env with a fake Helius key, config/devnet.json, the IDL, a
// services/ tree with built dist/, throwaway keys generated in-process, a temp HOME with a fake
// nvm Node 24, a temp TMPDIR, a POW_SYS_ROOT, and a stub bin dir first on PATH whose commands
// record their argv (and working directory) to a log file.
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { userInfo } from "node:os";
import { dirname, join, relative } from "node:path";
import { Keypair } from "@solana/web3.js";
import { GENESIS, REPO_ROOT } from "./env.ts";
import { makeTmpDir } from "./tmp.ts";

/** Where scripts and units are copied from (POW_TEST_SOURCE_ROOT: harness self-check only). */
export const SOURCE_ROOT = process.env.POW_TEST_SOURCE_ROOT ?? REPO_ROOT;
export const FAKE_KEY = "FAKEKEY123";
export const FAKE_RPC_URL = `https://devnet.helius-rpc.com/?api-key=${FAKE_KEY}`;
export const PUBLIC_DEVNET_RPC = "https://api.devnet.solana.com";
export const UNIT_NAMES = ["pow-keeper.service", "pow-faucet.service"] as const;

/** Every command the stubs replace (resolved via PATH by the scripts, F11). */
export const STUBBED = [
  "sudo",
  "systemctl",
  "systemd-run",
  "nsenter",
  "curl",
  "npm",
  "install",
  "chown",
  "journalctl",
  "sleep",
  "solana-keygen",
  "solana",
] as const;

export interface StubCall {
  /** Stub name (argv[0] basename). */
  cmd: string;
  /** Working directory of the call. */
  cwd: string;
  /** argv[1..]. */
  args: string[];
}

export interface RunResult {
  status: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  /** stdout + stderr, for messages and "printed" assertions. */
  output: string;
  calls: StubCall[];
}

export interface FakeRepoOptions {
  /** Lines of the fake .env (written verbatim; bash-sourced by lib.sh). */
  env?: string[];
  /** Node install dir name under $HOME/.nvm/versions/node (default v24.0.0). */
  nodeVersion?: string;
  /** false: no fake node at all on PATH. A string: an absolute Node install dir to use instead. */
  node?: false | string;
}

export interface RunOptions {
  /**
   * H1: the script's stderr goes through a watcher that sends `signal` (default TERM) to the
   * script once, as soon as a stderr line containing `text` is read (`at: "now"`, the default), or
   * right after the first `sudo` command that starts after that line (`at: "next-sudo"`, sent by
   * the sudo stub to its caller). `${STUB_LOG}.signalled-out` is created when it was sent.
   */
  signalOnStderr?: { text: string; signal?: string; at?: "now" | "next-sudo" };
}

/** Runs "$@" with stderr through a FIFO; on the first line holding $1, sends $2 to the script. */
const SIGNAL_ON_STDERR = `#!/bin/bash
# The script runs in the foreground (so it can trap INT; a background job starts with SIGINT
# ignored); a background reader copies its stderr and signals only the script's own pid.
pat="$1"; sig="$2"; at="$3"; shift 3
fifo="$STUB_LOG.stderr-fifo"
pidf="$STUB_LOG.script-pid"
rm -f "$fifo" "$pidf"; mkfifo "$fifo"
(
  sent=0
  while IFS= read -r line || [ -n "$line" ]; do
    printf '%s\\n' "$line" >&2
    if [ "$sent" = 0 ] && [[ $line == *"$pat"* ]]; then
      sent=1
      if [ "$at" = next-sudo ]; then
        printf '%s' "$sig" > "$STUB_LOG.saw-text"
      else
        pid="$(cat "$pidf")"
        [[ $pid =~ ^[0-9]+$ ]] && kill -s "$sig" "$pid" 2>/dev/null && : > "$STUB_LOG.signalled-out"
      fi
    fi
  done < "$fifo"
) &
reader=$!
rc=0
bash -c 'echo "$$" > "$0"; exec "$@"' "$pidf" "$@" 2>"$fifo" || rc=$?
wait "$reader"
rm -f "$fifo" "$pidf"
exit "$rc"
`;

export interface FakeRepo {
  root: string;
  home: string;
  tmp: string;
  sysRoot: string;
  stubBin: string;
  /** The Node install dir whose bin/ is on PATH (undefined when node is not on PATH). */
  nodeDir: string | undefined;
  log: string;
  keys: Record<
    "keeper" | "mintAuthority" | "faucetWallet" | "devWallet" | "oracle",
    { path: string; keypair: Keypair }
  >;
  /** Absolute paths of the system locations under POW_SYS_ROOT. */
  sys: {
    opt: string;
    optNew: string;
    optOld: string;
    optFailed: string;
    etc: string;
    prev: string;
    credstore: string;
    units: string;
  };
  writeDotEnv(lines: string[]): void;
  /** Runs `bash <repo>/scripts/<script> ...args` with a minimal env (extra vars merged in; undefined = unset). */
  run(
    script: string,
    args: string[],
    extraEnv?: Record<string, string | undefined>,
    opts?: RunOptions,
  ): RunResult;
  readCalls(): StubCall[];
  clearCalls(): void;
}

const LOG_HEADER = `#!/bin/bash
__stub_log() {
  { printf '%s\\037' "$__STUB_NAME" "$PWD" "$@"; printf '\\036'; } >> "$STUB_LOG"
}
# Fault knobs apply only while STUB_FAULT_WHEN_FILE holds STUB_FAULT_WHEN_TEXT (when that is set),
# e.g. "only while the new release is in $OPT", so a rollback to the old release can be healthy.
__fault_on() {
  [ -z "\${STUB_FAULT_WHEN_FILE:-}" ] && return 0
  grep -qF -- "\${STUB_FAULT_WHEN_TEXT:-}" "$STUB_FAULT_WHEN_FILE" 2>/dev/null
}
# knob NAME DEFAULT: the knob's value (set-but-empty counts as set) while faults are on, else DEFAULT.
knob() {
  if __fault_on && [ -n "\${!1+x}" ]; then printf '%s' "\${!1}"; else printf '%s' "$2"; fi
}
# seq_pick "a,b,c": element number <sleeps of 10 s or more so far in this run>, the last one repeats.
seq_pick() {
  local IFS=, n=0 vals
  read -r -a vals <<< "$1"
  [ -f "$STUB_LOG.sleep10" ] && n="$(wc -l < "$STUB_LOG.sleep10")"
  [ "\${#vals[@]}" -eq 0 ] && { printf ''; return; }
  [ "$n" -ge "\${#vals[@]}" ] && n=$(( \${#vals[@]} - 1 ))
  printf '%s' "\${vals[$n]}"
}
`;

function stub(name: string, body: string): string {
  return `${LOG_HEADER}__STUB_NAME=${name}\n__stub_log "$@"\n${body}\n`;
}

const STUB_BODIES: Record<(typeof STUBBED)[number], string> = {
  // Runs the rest of argv unprivileged. Refuses an absolute path to a stubbed command (the script
  // must resolve them via PATH, F11), so a test never reaches the real systemctl & co.
  sudo: `
args=("$@")
while [ \${#args[@]} -gt 0 ]; do
  case "\${args[0]}" in
    --) args=("\${args[@]:1}"); break ;;
    -u|-g|-C|-D|-h|-p|-r|-t|-U) args=("\${args[@]:2}") ;;
    -*) args=("\${args[@]:1}") ;;
    *) break ;;
  esac
done
[ \${#args[@]} -eq 0 ] && exit 0
# Never let a test reach a real system path (one the script forgot to prefix with POW_SYS_ROOT).
# (Probe commands are stubs themselves and may name the real paths, so they are exempt.)
case "\${args[0]##*/}" in
  systemd-run|nsenter|systemctl|journalctl|test|curl) ;;
  *)
    for a in "\${args[@]}"; do
      case "$a" in
        /opt/pow-markets*|/etc/pow-markets*|/etc/credstore*|/etc/systemd/system*)
          echo "sudo stub: unprefixed system path (not under POW_SYS_ROOT): $a" >&2; exit 98 ;;
      esac
    done ;;
esac
case "\${args[0]}" in
  */*)
    b="\${args[0]##*/}"
    case " ${STUBBED.join(" ")} " in
      *" $b "*) echo "sudo stub: absolute path to a stubbed command: \${args[0]}" >&2; exit 97 ;;
    esac ;;
esac
b0="\${args[0]##*/}"
# G4: readlink of a mount namespace link (/proc/1 = init; any other pid = the unit's own).
if [ "$b0" = readlink ]; then
  for a in "\${args[@]:1}"; do
    if [[ $a =~ ^/proc/([0-9]+)/ns/mnt$ ]]; then
      p="\${BASH_REMATCH[1]}"
      if [ "$p" = 1 ]; then knob STUB_NS_INIT 'mnt:[4026531841]'; echo; exit 0; fi
      v="$(knob STUB_NS_UNIT 'mnt:[4026532999]')"
      pv="STUB_NS_PID_$p"
      [ -n "\${!pv+x}" ] && v="$(knob "$pv" "$v")"
      printf '%s\n' "$v"; exit 0
    fi
  done
fi
last="\${args[\${#args[@]}-1]}"
last="\${last%/}"
# G6: STUB_MV_FAIL_DEST makes an mv whose last argument is that path fail, after letting the first
# STUB_MV_FAIL_SKIP (default 0) such calls of this run through.
if [ "$b0" = mv ] && [ -n "\${STUB_MV_FAIL_DEST:-}" ] && [ "$last" = "\${STUB_MV_FAIL_DEST%/}" ]; then
  echo x >> "$STUB_LOG.mvfail"
  if [ "$(wc -l < "$STUB_LOG.mvfail")" -gt "\${STUB_MV_FAIL_SKIP:-0}" ]; then
    echo "mv: cannot move to '$last': STUB-MV-FAIL" >&2
    exit 1
  fi
fi
# G5: STUB_SIGNAL_AFTER_CMD + STUB_SIGNAL_AFTER_ARG: once, after that command (basename) with that
# last argument has run, send STUB_SIGNAL (default TERM) to the calling script ($PPID).
if [ -n "\${STUB_SIGNAL_AFTER_CMD:-}" ] && [ "$b0" = "$STUB_SIGNAL_AFTER_CMD" ] &&
  [ "$last" = "\${STUB_SIGNAL_AFTER_ARG%/}" ] && [ ! -e "$STUB_LOG.signalled" ]; then
  rc=0
  "\${args[@]}" || rc=$?
  : > "$STUB_LOG.signalled"
  kill -s "\${STUB_SIGNAL:-TERM}" "$PPID"
  exit "$rc"
fi
# H1: the stderr watcher saw its text: once, after this command, signal the calling script.
if [ -e "$STUB_LOG.saw-text" ] && [ ! -e "$STUB_LOG.signalled-out" ]; then
  sig="$(cat "$STUB_LOG.saw-text")"
  rc=0
  "\${args[@]}" || rc=$?
  kill -s "$sig" "$PPID" && : > "$STUB_LOG.signalled-out"
  exit "$rc"
fi
exec "\${args[@]}"`,
  // is-active: one unit = STUB_IS_ACTIVE_<KEEPER|FAUCET> (default STUB_IS_ACTIVE, default 0); several
  // units = like the real systemctl, exit 0 when at least one is active (G2).
  // show: per property P (upper-cased) and unit U, STUB_SHOW_<P>_<U>, else STUB_SHOW_<P>, else the
  // default (MainPID: STUB_MAINPID or 4242; NRestarts 0; DropInPaths empty; ProtectHome,
  // DynamicUser, PrivateUsers yes). A value "a,b,c" is a sequence picked by seq_pick (it moves on
  // at each sleep of 10 s or more). With --value, one value per line in the requested order.
  systemctl: `
sub=""
skip=0
units=()
props=()
value=0
prev=""
for a in "$@"; do
  if [ "$skip" = 1 ]; then
    skip=0
    case "$prev" in -p|-P|--property) IFS=, read -r -a ps <<< "$a"; props+=("\${ps[@]}") ;; esac
    continue
  fi
  prev="$a"
  case "$a" in
    -P) skip=1; value=1 ;;
    -p|-n|-t|-H|-M|--property|--lines|--type|--host|--machine|--signal|-s) skip=1 ;;
    --property=*) IFS=, read -r -a ps <<< "\${a#--property=}"; props+=("\${ps[@]}") ;;
    -p?*) IFS=, read -r -a ps <<< "\${a#-p}"; props+=("\${ps[@]}") ;;
    --value) value=1 ;;
    -*) ;;
    *) if [ -z "$sub" ]; then sub="$a"; else units+=("$a"); fi ;;
  esac
done
unit_key() { case "$1" in pow-keeper|pow-keeper.service) echo KEEPER ;; pow-faucet|pow-faucet.service) echo FAUCET ;; *) echo OTHER ;; esac; }
active_code() {
  local u v
  u="$(unit_key "$1")"
  v="STUB_IS_ACTIVE_$u"
  if [ -n "\${!v+x}" ]; then knob "$v" 0; else knob STUB_IS_ACTIVE 0; fi
}
case "$sub" in
  is-active)
    [ "\${#units[@]}" -eq 0 ] && exit 3
    any=1
    for u in "\${units[@]}"; do
      c="$(active_code "$u")"
      if [ "$c" = 0 ]; then echo active; any=0; else echo failed; fi
    done
    if [ "\${#units[@]}" -eq 1 ]; then exit "$(active_code "\${units[0]}")"; fi
    exit "$any" ;;
  show)
    u=OTHER
    [ "\${#units[@]}" -gt 0 ] && u="$(unit_key "\${units[\${#units[@]}-1]}")"
    [ "\${#props[@]}" -eq 0 ] && props=(MainPID)
    for p in "\${props[@]}"; do
      P="\${p^^}"
      case "$p" in
        MainPID) d="$(knob STUB_MAINPID 4242)" ;;
        NRestarts) d=0 ;;
        DropInPaths) d="" ;;
        ProtectHome|DynamicUser|PrivateUsers) d=yes ;;
        *) d="" ;;
      esac
      g="STUB_SHOW_$P"
      [ -n "\${!g+x}" ] && d="$(knob "$g" "$d")"
      k="STUB_SHOW_\${P}_$u"
      [ -n "\${!k+x}" ] && d="$(knob "$k" "$d")"
      v="$(seq_pick "$d")"
      if [ "$value" = 1 ]; then printf '%s\n' "$v"; else printf '%s=%s\n' "$p" "$v"; fi
    done
    exit 0 ;;
  status) exit "$(knob STUB_SYSTEMCTL_STATUS_EXIT 0)" ;;
  is-failed) exit 1 ;;
  *) exit "$(knob STUB_SYSTEMCTL_EXIT 0)" ;;
esac`,
  // Emulates the sandbox for the F4 probes. STUB_SYSTEMD_RUN_EXIT set = the transient unit fails
  // to start (every call exits with that code and prints to stderr). Like the real systemd-run, an
  // IPAddressAllow=/IPAddressDeny= value mixing a keyword with other entries is rejected (G1).
  "systemd-run": `
args=("$@")
for ((i = 0; i < \${#args[@]}; i++)); do
  a="\${args[$i]}"
  case "$a" in
    -p|--property) v="\${args[$((i + 1))]:-}" ;;
    --property=*) v="\${a#--property=}" ;;
    -p?*) v="\${a#-p}" ;;
    --) break ;;
    *) continue ;;
  esac
  case "$v" in
    IPAddressAllow=*|IPAddressDeny=*)
      read -r -a ws <<< "\${v#*=}"
      if [ "\${#ws[@]}" -gt 1 ]; then
        for w in "\${ws[@]}"; do
          case "$w" in
            any|localhost|link-local|multicast)
              echo "Failed to parse IP address prefix '$w'" >&2
              exit 1 ;;
          esac
        done
      fi ;;
  esac
done
if [ -n "\${STUB_SYSTEMD_RUN_EXIT:-}" ] && __fault_on; then
  echo "STUB-SDRUN-STDERR: failed to start transient service" >&2
  exit "$STUB_SYSTEMD_RUN_EXIT"
fi
cmd=()
while [ $# -gt 0 ]; do
  case "$1" in
    --) shift; cmd=("$@"); break ;;
    -p|--property|-u|--unit|-E|--setenv|-M|--machine|--uid|--gid|--working-directory|-S|--slice|--description|--service-type) shift 2 ;;
    -*) shift ;;
    *) cmd=("$@"); break ;;
  esac
done
c="\${cmd[*]}"
case "$c" in
  "test -r /etc/os-release") code="$(knob STUB_SDRUN_POSITIVE 0)" ;;
  "test -e $HOME"|"test -e $HOME/"*) code="$(knob STUB_SDRUN_HOME 1)" ;;
  "test -r "*keeper.env) code="$(knob STUB_SDRUN_KEEPERENV 1)" ;;
  *) echo "systemd-run stub: unknown probe: $c" >&2; code="\${STUB_SDRUN_OTHER:-0}" ;;
esac
exit "$code"`,
  // G4/F5: nsenter -t <pid> -m -- <cmd>. "test -e $HOME" (negative probe) = STUB_NSENTER_EXIT
  // (default 1); "test -e /opt/pow-markets/node/bin/node" (positive control: the real path, as
  // seen inside the unit's namespace) = STUB_NSENTER_POSITIVE (default 0); anything else exits 99.
  nsenter: `
cmd=()
while [ $# -gt 0 ]; do
  case "$1" in
    --) shift; cmd=("$@"); break ;;
    -t|--target) shift 2 ;;
    -*) shift ;;
    *) cmd=("$@"); break ;;
  esac
done
c="\${cmd[*]}"
case "$c" in
  "test -e $HOME"|"test -e $HOME/") exit "$(knob STUB_NSENTER_EXIT 1)" ;;
  "test -e /opt/pow-markets/node/bin/node") exit "$(knob STUB_NSENTER_POSITIVE 0)" ;;
  *) echo "nsenter stub: unknown command: $c" >&2; exit 99 ;;
esac`,
  curl: `
for a in "$@"; do
  case "$a" in
    */health)
      printf '%s' "$(knob STUB_HEALTH '{"ok":true}')"
      exit "$(knob STUB_CURL_HEALTH_EXIT 0)" ;;
  esac
done
for a in "$@"; do
  case "$a" in
    *getGenesisHash*) printf '{"jsonrpc":"2.0","result":"%s","id":1}' "\${STUB_GENESIS:-${GENESIS.devnet}}"; exit 0 ;;
  esac
done
exit 7`,
  npm: `
for a in "$@"; do
  if [ "$a" = "--omit=dev" ]; then
    mkdir -p node_modules/prod-dep
    echo 'module.exports = 1;' > node_modules/prod-dep/index.js
    echo '{"name":"prod-dep","version":"1.0.0"}' > node_modules/prod-dep/package.json
    stat -c %a .. > "$STUB_LOG.staging-mode"
  fi
done
exit "\${STUB_NPM_EXIT:-0}"`,
  // Strips -o/-g (we are not root) and delegates to the real install.
  install: `
out=()
while [ $# -gt 0 ]; do
  case "$1" in
    -o|-g|--owner|--group) shift 2 ;;
    -o*|-g*|--owner=*|--group=*) shift ;;
    *) out+=("$1"); shift ;;
  esac
done
exec /usr/bin/install "\${out[@]}"`,
  chown: `exit 0`,
  journalctl: `exit 0`,
  // No-op. Records each sleep of 10 s or more (G3) for seq_pick.
  sleep: `
n="\${1:-0}"
n="\${n%s}"
if [[ $n =~ ^[0-9]+$ ]] && [ "$n" -ge 10 ]; then echo "$n" >> "$STUB_LOG.sleep10"; fi
exit 0`,
  "solana-keygen": `[ "\${1:-}" = pubkey ] && { echo 11111111111111111111111111111111; exit 0; }; exit 1`,
  solana: `[ "\${1:-}" = balance ] && { echo "1 SOL"; exit 0; }; exit 1`,
};

function write(path: string, text: string, mode = 0o644): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, { mode });
  chmodSync(path, mode);
}

function writeKey(path: string, keypair: Keypair, mode = 0o600): void {
  write(path, JSON.stringify(Array.from(keypair.secretKey)), mode);
}

export function parseCalls(raw: string): StubCall[] {
  return raw
    .split("\x1e")
    .filter((r) => r !== "")
    .map((r) => {
      const f = r.split("\x1f");
      f.pop(); // trailing separator
      return { cmd: f[0] ?? "", cwd: f[1] ?? "", args: f.slice(2) };
    });
}

export function buildFakeRepo(opts: FakeRepoOptions = {}): FakeRepo {
  const base = makeTmpDir("r3-fake");
  const root = join(base, "repo");
  const home = join(base, "home");
  const tmp = join(base, "tmp");
  const sysRoot = join(base, "sys");
  const stubBin = join(base, "stub-bin");
  const log = join(base, "stub.log");
  for (const d of [root, home, tmp, sysRoot, stubBin]) mkdirSync(d, { recursive: true });
  writeFileSync(log, "");

  // Real scripts and units (the developer's version under test). POW_TEST_SOURCE_ROOT exists only
  // to validate this harness against a reference implementation kept outside the repo.
  const src = SOURCE_ROOT;
  for (const rel of [
    "scripts/devnet-services-system.sh",
    "scripts/devnet-services.sh",
    "scripts/devnet/lib.sh",
  ]) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    copyFileSync(join(src, rel), join(root, rel));
    chmodSync(join(root, rel), 0o755);
  }
  const realUnits = join(src, "services/systemd/system");
  for (const u of UNIT_NAMES) {
    if (existsSync(join(realUnits, u)))
      write(join(root, "services/systemd/system", u), readFileSync(join(realUnits, u), "utf8"));
  }

  // Keys (throwaway, generated here, never the real ones).
  const keys = {
    keeper: { path: join(root, "keys/keeper.json"), keypair: Keypair.generate() },
    mintAuthority: {
      path: join(root, "keys/powusd-mint-authority.json"),
      keypair: Keypair.generate(),
    },
    faucetWallet: { path: join(root, "keys/faucet-wallet.json"), keypair: Keypair.generate() },
    devWallet: { path: join(root, "keys/dev-wallet.json"), keypair: Keypair.generate() },
    oracle: { path: join(root, "keys/oracle-1.json"), keypair: Keypair.generate() },
  };
  for (const k of Object.values(keys)) writeKey(k.path, k.keypair);
  chmodSync(join(root, "keys"), 0o700);
  writeKey(join(root, "target/deploy/pow_markets-keypair.json"), Keypair.generate());

  // Public config, IDL.
  write(
    join(root, "config/devnet.json"),
    JSON.stringify(
      {
        cluster: "devnet",
        keeper: keys.keeper.keypair.publicKey.toBase58(),
        faucetWallet: keys.faucetWallet.keypair.publicKey.toBase58(),
      },
      null,
      2,
    ) + "\n",
  );
  write(join(root, "target/idl/pow_markets.json"), '{"address":"fake-idl"}\n');

  // services/ tree: allowlisted files plus things that must never ship.
  write(
    join(root, "services/package.json"),
    JSON.stringify({
      name: "pow-markets-services",
      private: true,
      workspaces: ["common", "keeper", "faucet"],
      devDependencies: { typescript: "5.9.3" },
    }),
  );
  write(join(root, "services/package-lock.json"), '{"lockfileVersion":3}\n');
  for (const pkg of ["common", "keeper", "faucet"]) {
    write(join(root, `services/${pkg}/package.json`), JSON.stringify({ name: `@pow/${pkg}` }));
    write(join(root, `services/${pkg}/dist/${pkg}/src/main.js`), "// release v1\n");
    write(join(root, `services/${pkg}/src/main.ts`), "// source, must not ship\n");
    write(join(root, `services/${pkg}/test/unit/x.test.ts`), "// test, must not ship\n");
  }
  write(join(root, "services/node_modules/typescript/package.json"), '{"name":"typescript"}');
  write(join(root, "services/.env.local"), `RPC_URL=${FAKE_RPC_URL}\n`, 0o600);
  write(join(root, "services/faucet/faucet.sqlite"), "sqlite\n");
  write(join(root, "services/keeper/keeper.log"), "log\n");

  // HOME with a fake nvm Node 24 (bin/node plus siblings that must never be copied).
  let nodeDir: string | undefined;
  if (opts.node !== false) {
    nodeDir =
      typeof opts.node === "string"
        ? opts.node
        : join(home, ".nvm/versions/node", opts.nodeVersion ?? "v24.0.0");
    write(
      join(nodeDir, "bin/node"),
      `#!/bin/sh\n# fake-node-binary\nexec ${JSON.stringify(process.execPath)} "$@"\n`,
      0o755,
    );
    write(join(nodeDir, "bin/npx"), "#!/bin/sh\nexit 1\n", 0o755);
    write(join(nodeDir, "lib/node_modules/npm/index.js"), "// npm\n");
    write(join(nodeDir, "include/node/node.h"), "// header\n");
  }

  for (const name of STUBBED) write(join(stubBin, name), stub(name, STUB_BODIES[name]), 0o755);

  const sys = {
    opt: join(sysRoot, "opt/pow-markets"),
    optNew: join(sysRoot, "opt/pow-markets.new"),
    optOld: join(sysRoot, "opt/pow-markets.old"),
    optFailed: join(sysRoot, "opt/pow-markets.failed"),
    etc: join(sysRoot, "etc/pow-markets"),
    prev: join(sysRoot, "etc/pow-markets/prev"),
    credstore: join(sysRoot, "etc/credstore"),
    units: join(sysRoot, "etc/systemd/system"),
  };

  const repo: FakeRepo = {
    root,
    home,
    tmp,
    sysRoot,
    stubBin,
    nodeDir,
    log,
    keys,
    sys,
    writeDotEnv(lines) {
      write(join(root, ".env"), lines.join("\n") + "\n", 0o600);
    },
    readCalls: () => parseCalls(readFileSync(log, "utf8")),
    clearCalls: () => {
      writeFileSync(log, "");
    },
    run(script, args, extraEnv = {}, opts = {}) {
      const path = [stubBin, ...(nodeDir ? [join(nodeDir, "bin")] : []), "/usr/bin", "/bin"];
      const before = readFileSync(log, "utf8").length;
      // Per-run stub state: the sleep >= 10 s count (seq_pick), the one-shot signal marker and the
      // STUB_MV_FAIL_DEST match count.
      rmSync(`${log}.sleep10`, { force: true });
      rmSync(`${log}.signalled`, { force: true });
      rmSync(`${log}.mvfail`, { force: true });
      rmSync(`${log}.signalled-out`, { force: true });
      rmSync(`${log}.saw-text`, { force: true });
      const env: Record<string, string> = {};
      const merged: Record<string, string | undefined> = {
        PATH: path.join(":"),
        HOME: home,
        TMPDIR: tmp,
        LANG: "C",
        LC_ALL: "C",
        USER: userInfo().username,
        LOGNAME: userInfo().username,
        POW_SYS_ROOT: sysRoot,
        // G8: POW_SYS_ROOT is honoured only together with this, set in the environment.
        POW_TEST_ALLOW_SYS_ROOT: "1",
        STUB_LOG: log,
        ...extraEnv,
      };
      for (const [k, v] of Object.entries(merged)) {
        if (v !== undefined) env[k] = v;
      }
      const target = ["/bin/bash", join(root, "scripts", script), ...args];
      const sig = opts.signalOnStderr;
      const watcher = join(base, "signal-on-stderr.sh");
      if (sig) write(watcher, SIGNAL_ON_STDERR, 0o755);
      const argv = sig
        ? [watcher, sig.text, sig.signal ?? "TERM", sig.at ?? "now", ...target]
        : target.slice(1);
      const r = spawnSync("/bin/bash", argv, {
        cwd: root,
        encoding: "utf8",
        timeout: 60_000,
        env,
      });
      const calls = parseCalls(readFileSync(log, "utf8").slice(before));
      return {
        status: r.status,
        signal: r.signal,
        stdout: r.stdout,
        stderr: r.stderr,
        output: `${r.stdout}\n${r.stderr}`,
        calls,
      };
    },
  };
  repo.writeDotEnv(opts.env ?? [`RPC_URL=${FAKE_RPC_URL}`]);
  return repo;
}

/** Every path (files, symlinks, dirs) under dir, relative, sorted. */
export function walk(dir: string): { rel: string; abs: string; kind: "file" | "dir" | "link" }[] {
  const out: { rel: string; abs: string; kind: "file" | "dir" | "link" }[] = [];
  if (!existsSync(dir)) return out;
  const go = (d: string) => {
    for (const name of readdirSync(d)) {
      const abs = join(d, name);
      const st = lstatSync(abs);
      const kind = st.isSymbolicLink() ? "link" : st.isDirectory() ? "dir" : "file";
      out.push({ rel: relative(dir, abs), abs, kind });
      if (kind === "dir") go(abs);
    }
  };
  go(dir);
  return out.sort((a, b) => a.rel.localeCompare(b.rel));
}

export const KEY_ARRAY_RE = /\[\s*(?:\d{1,3}\s*,\s*){63}\d{1,3}\s*\]/;

/** Hardening block of a unit (F12): lines after `# --- hardening` up to `[Install]`. */
export function hardeningBlock(unitText: string): string[] | undefined {
  const lines = unitText.split("\n").map((l) => l.trim());
  const start = lines.findIndex((l) => l.startsWith("# --- hardening"));
  if (start < 0) return undefined;
  const out: string[] = [];
  for (const l of lines.slice(start + 1)) {
    if (l === "[Install]") break;
    if (l === "" || l.startsWith("#") || l.startsWith(";")) continue;
    out.push(l);
  }
  return out;
}

/** The `-p` / `--property` values of a systemd-run call. */
export function sdrunProperties(args: string[]): string[] {
  const props: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--") break;
    if (a === "-p" || a === "--property") props.push(args[++i] ?? "");
    else if (a.startsWith("--property=")) props.push(a.slice("--property=".length));
    else if (a.startsWith("-p") && a.length > 2) props.push(a.slice(2));
  }
  return props;
}

/** The probe command of a systemd-run call (after `--`, or the first non-option). */
export function sdrunCommand(args: string[]): string[] {
  const withValue = new Set([
    "-p",
    "--property",
    "-u",
    "--unit",
    "-E",
    "--setenv",
    "-M",
    "--machine",
    "--uid",
    "--gid",
    "--working-directory",
    "-S",
    "--slice",
    "--description",
    "--service-type",
  ]);
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--") return args.slice(i + 1);
    if (withValue.has(a)) i++;
    else if (!a.startsWith("-")) return args.slice(i);
  }
  return [];
}

/** Strips a `sudo` record down to the command it ran (argv after sudo's options). */
export function sudoTarget(c: StubCall): string[] {
  const a = [...c.args];
  while (a.length > 0) {
    const x = a[0]!;
    if (x === "--") {
      a.shift();
      break;
    }
    if (x.startsWith("-")) a.shift();
    else break;
  }
  return a;
}
