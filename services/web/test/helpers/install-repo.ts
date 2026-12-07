// A temporary fake repo for testing scripts/devnet-web-system.sh without sudo, systemd, Caddy, apt,
// the network, the real .env or the real keys/ (same approach as services/common/test/helpers/
// fake-repo.ts for devnet-services-system.sh, services/REVIEW-3-DECISIONS.md F11).
//
// The real script, scripts/devnet/lib.sh, the real units (pow-web, pow-relay, pow-faucet) and the
// real Caddyfile are copied in. Everything else is fake: a .env with a fake Helius key, config, IDL,
// built dist/ trees, app/out, oracle data, throwaway keys generated in-process, a temp HOME with a
// fake nvm Node 24, a temp TMPDIR, a POW_SYS_ROOT, and a stub bin dir first on PATH whose commands
// record their argv (and working directory) to a log file.
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { userInfo } from "node:os";
import { dirname, join } from "node:path";
import { Keypair } from "@solana/web3.js";
import { GENESIS, REPO_ROOT, SERVICES_ROOT } from "../../../common/test/helpers/env.ts";
import { parseCalls, type StubCall } from "../../../common/test/helpers/fake-repo.ts";
import { makeTmpDir } from "../../../common/test/helpers/tmp.ts";

export { parseCalls, type StubCall };
export const SOURCE_ROOT = process.env.POW_TEST_SOURCE_ROOT ?? REPO_ROOT;
export const FAKE_KEY = "FAKEKEYWEB42";
export const FAKE_RPC_URL = `https://devnet.helius-rpc.com/?api-key=${FAKE_KEY}`;
export const PUBLIC_DEVNET_RPC = "https://api.devnet.solana.com";
export const ACME = "ops@example.com";
export const UNIT_NAMES = ["pow-web.service", "pow-relay.service"] as const;
export const CADDY_FPR = "65760C51EDEA2017CEA2CA15155B6D79CA56EA34";
export const WEB_PID = "5151";
export const RELAY_PID = "5252";
export const WEB_UID = "61001";
export const RELAY_UID = "61002";
/** The apt package's own Caddyfile, present before the first install. */
export const APT_CADDYFILE = "# apt default\n:80 {\n\troot * /usr/share/caddy\n\tfile_server\n}\n";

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
  "caddy",
  "apt-get",
  "gpg",
  "stat",
] as const;

export interface RunResult {
  status: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  output: string;
  calls: StubCall[];
}

export interface FakeRepoOptions {
  env?: string[];
  /** false: no caddy on PATH (apt-get install puts it there). */
  caddy?: boolean;
}

export interface FakeRepo {
  root: string;
  home: string;
  tmp: string;
  sysRoot: string;
  stubBin: string;
  nodeDir: string;
  log: string;
  keys: Record<
    "relay" | "keeper" | "faucetWallet" | "mintAuthority" | "devWallet" | "oracle1",
    { path: string; keypair: Keypair }
  >;
  sys: {
    opt: string;
    optNew: string;
    optOld: string;
    optFailed: string;
    broken: string;
    etc: string;
    prev: string;
    credstore: string;
    units: string;
    caddy: string;
    /** The apt package's caddy binary under POW_SYS_ROOT (the stub, unless `caddy: false`). */
    caddyBin: string;
    dropin: string;
    feed: string;
    varlib: string;
  };
  write(rel: string, text: string, mode?: number): void;
  writeDotEnv(lines: string[]): void;
  run(args: string[], extraEnv?: Record<string, string | undefined>): RunResult;
}

const LOG_HEADER = `#!/bin/bash
__stub_log() {
  { printf '%s\\037' "$__STUB_NAME" "$PWD" "$@"; printf '\\036'; } >> "$STUB_LOG"
}
# Fault knobs apply only while STUB_FAULT_WHEN_FILE holds STUB_FAULT_WHEN_TEXT (when that is set).
__fault_on() {
  [ -z "\${STUB_FAULT_WHEN_FILE:-}" ] && return 0
  grep -qF -- "\${STUB_FAULT_WHEN_TEXT:-}" "$STUB_FAULT_WHEN_FILE" 2>/dev/null
}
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

const stub = (name: string, body: string) =>
  `${LOG_HEADER}__STUB_NAME=${name}\n__stub_log "$@"\n${body}\n`;

const STUB_BODIES: Record<(typeof STUBBED)[number], string> = {
  // Runs the rest of argv unprivileged. Refuses an absolute path to a stubbed command and any real
  // system path the script forgot to prefix with POW_SYS_ROOT.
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
case "\${args[0]##*/}" in
  systemd-run|nsenter|systemctl|journalctl|curl) ;;
  *)
    for a in "\${args[@]}"; do
      case "$a" in
        /opt/pow-*|/etc/pow-markets*|/etc/credstore*|/etc/systemd/system*|/etc/caddy*|/etc/apt*|/usr/share/keyrings*|/var/lib/pow-*|/var/log/caddy*|/run/caddy*)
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
if [ "$b0" = readlink ]; then
  for a in "\${args[@]:1}"; do
    if [[ $a =~ ^/proc/([0-9]+)/ns/mnt$ ]]; then
      p="\${BASH_REMATCH[1]}"
      if [ "$p" = 1 ]; then knob STUB_NS_INIT 'mnt:[4026531841]'; echo; exit 0; fi
      knob STUB_NS_UNIT 'mnt:[4026532999]'; echo; exit 0
    fi
  done
fi
last="\${args[\${#args[@]}-1]}"
last="\${last%/}"
if [ "$b0" = mv ] && [ -n "\${STUB_MV_FAIL_DEST:-}" ] && [ "$last" = "\${STUB_MV_FAIL_DEST%/}" ]; then
  echo x >> "$STUB_LOG.mvfail"
  if [ "$(wc -l < "$STUB_LOG.mvfail")" -gt "\${STUB_MV_FAIL_SKIP:-0}" ]; then
    echo "mv: cannot move to '$last': STUB-MV-FAIL" >&2
    exit 1
  fi
fi
if [ -n "\${STUB_SIGNAL_AFTER_CMD:-}" ] && [ "$b0" = "$STUB_SIGNAL_AFTER_CMD" ] &&
  [ "$last" = "\${STUB_SIGNAL_AFTER_ARG%/}" ] && [ ! -e "$STUB_LOG.signalled" ]; then
  rc=0
  "\${args[@]}" || rc=$?
  : > "$STUB_LOG.signalled"
  kill -s "\${STUB_SIGNAL:-TERM}" "$PPID"
  exit "$rc"
fi
exec "\${args[@]}"`,
  // is-active <one unit>: STUB_IS_ACTIVE_<WEB|RELAY|CADDY> (default STUB_IS_ACTIVE, default 0);
  // pow-inbox follows a state file that stop/start change (initial STUB_INBOX_INITIAL, default
  // inactive). show: STUB_SHOW_<PROP>_<UNIT>, else STUB_SHOW_<PROP>, else the defaults below.
  systemctl: `
sub=""; skip=0; units=(); props=(); value=0; prev=""
for a in "$@"; do
  if [ "$skip" = 1 ]; then
    skip=0
    case "$prev" in -p|-P|--property) IFS=, read -r -a ps <<< "$a"; props+=("\${ps[@]}") ;; esac
    continue
  fi
  prev="$a"
  case "$a" in
    -P) skip=1; value=1 ;;
    -p|-n|-t|-H|-M|--property|--lines|--type) skip=1 ;;
    --property=*) IFS=, read -r -a ps <<< "\${a#--property=}"; props+=("\${ps[@]}") ;;
    --value) value=1 ;;
    -*) ;;
    *) if [ -z "$sub" ]; then sub="$a"; else units+=("$a"); fi ;;
  esac
done
key() { case "$1" in pow-web|pow-web.service) echo WEB ;; pow-relay|pow-relay.service) echo RELAY ;; caddy|caddy.service) echo CADDY ;; pow-inbox|pow-inbox.service) echo INBOX ;; *) echo OTHER ;; esac; }
inbox_state() { [ -f "$STUB_LOG.inbox-state" ] || printf '%s' "\${STUB_INBOX_INITIAL:-inactive}" > "$STUB_LOG.inbox-state"; cat "$STUB_LOG.inbox-state"; }
active_code() {
  local u v
  u="$(key "$1")"
  if [ "$u" = INBOX ]; then [ "$(inbox_state)" = active ] && echo 0 || echo 3; return; fi
  v="STUB_IS_ACTIVE_$u"
  if [ -n "\${!v+x}" ]; then knob "$v" 0; else knob STUB_IS_ACTIVE 0; fi
}
case "$sub" in
  is-active)
    [ "\${#units[@]}" -eq 1 ] || { echo "systemctl stub: is-active needs exactly one unit" >&2; exit 3; }
    exit "$(active_code "\${units[0]}")" ;;
  show)
    u=OTHER
    [ "\${#units[@]}" -gt 0 ] && u="$(key "\${units[\${#units[@]}-1]}")"
    for p in "\${props[@]}"; do
      P="\${p^^}"
      case "$p:$u" in
        MainPID:WEB) d=${WEB_PID} ;; MainPID:RELAY) d=${RELAY_PID} ;; MainPID:*) d=0 ;;
        UID:WEB|GID:WEB) d=${WEB_UID} ;; UID:RELAY|GID:RELAY) d=${RELAY_UID} ;;
        NRestarts:*) d=0 ;; DropInPaths:*) d="" ;;
        ProtectHome:*|DynamicUser:*|PrivateUsers:*) d=yes ;;
        *) d="" ;;
      esac
      g="STUB_SHOW_$P"; [ -n "\${!g+x}" ] && d="$(knob "$g" "$d")"
      k="STUB_SHOW_\${P}_$u"; [ -n "\${!k+x}" ] && d="$(knob "$k" "$d")"
      v="$(seq_pick "$d")"
      if [ "$value" = 1 ]; then printf '%s\\n' "$v"; else printf '%s=%s\\n' "$p" "$v"; fi
    done
    exit 0 ;;
  stop|start)
    for x in "\${units[@]}"; do
      [ "$(key "$x")" = INBOX ] && { [ "$sub" = start ] && echo active || echo inactive; } > "$STUB_LOG.inbox-state"
    done
    exit "$(knob STUB_SYSTEMCTL_EXIT 0)" ;;
  reload-or-restart) exit "$(knob STUB_CADDY_RELOAD_EXIT 0)" ;;
  status) exit 0 ;;
  *) exit "$(knob STUB_SYSTEMCTL_EXIT 0)" ;;
esac`,
  "systemd-run": `
args=("$@")
for ((i = 0; i < \${#args[@]}; i++)); do
  a="\${args[$i]}"
  case "$a" in
    -p|--property) v="\${args[$((i + 1))]:-}" ;;
    --) break ;;
    *) continue ;;
  esac
  case "$v" in
    IPAddressAllow=*|IPAddressDeny=*)
      read -r -a ws <<< "\${v#*=}"
      if [ "\${#ws[@]}" -gt 1 ]; then
        for w in "\${ws[@]}"; do
          case "$w" in any|localhost|link-local|multicast) echo "Failed to parse IP address prefix '$w'" >&2; exit 1 ;; esac
        done
      fi ;;
  esac
done
if [ -n "\${STUB_SYSTEMD_RUN_EXIT:-}" ]; then echo "STUB-SDRUN: failed to start transient service" >&2; exit "$STUB_SYSTEMD_RUN_EXIT"; fi
cmd=()
while [ $# -gt 0 ]; do
  case "$1" in
    --) shift; cmd=("$@"); break ;;
    -p|--property|-u|--unit) shift 2 ;;
    -*) shift ;;
    *) cmd=("$@"); break ;;
  esac
done
c="\${cmd[*]}"
case "$c" in
  "test -r /etc/os-release") code="$(knob STUB_SDRUN_POSITIVE 0)" ;;
  "test -e $HOME") code="$(knob STUB_SDRUN_HOME 1)" ;;
  "test -r /etc/credstore/relay-key") code="$(knob STUB_SDRUN_CRED 1)" ;;
  "test -r /etc/pow-markets/web.env") code="$(knob STUB_SDRUN_WEBENV 1)" ;;
  "test -r /var/lib/pow-relay") code="$(knob STUB_SDRUN_RELAYSTATE 1)" ;;
  "test -r /var/lib/pow-web") code="$(knob STUB_SDRUN_WEBSTATE 1)" ;;
  *) echo "systemd-run stub: unknown probe: $c" >&2; code=0 ;;
esac
exit "$code"`,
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
  "test -e $HOME") exit "$(knob STUB_NSENTER_EXIT 1)" ;;
  "test -e /opt/pow-web/node/bin/node") exit "$(knob STUB_NSENTER_POSITIVE 0)" ;;
  *) echo "nsenter stub: unknown command: $c" >&2; exit 99 ;;
esac`,
  // Answers the URLs the script uses; records "METHOD URL" lines to $STUB_LOG.requests.
  curl: `
url=""; out=""; hdr=""; fmt=""; method=GET; data=""
while [ $# -gt 0 ]; do
  case "$1" in
    -o) out="$2"; shift 2 ;;
    -D) hdr="$2"; shift 2 ;;
    -w) fmt="$2"; shift 2 ;;
    -X) method="$2"; shift 2 ;;
    -d|--data) data="$2"; shift 2 ;;
    -H|--resolve|--max-time|--proto) shift 2 ;;
    http://*|https://*) url="$1"; shift ;;
    *) shift ;;
  esac
done
if [[ $data == *getGenesisHash* ]]; then
  printf '{"jsonrpc":"2.0","result":"%s","id":1}' "\${STUB_GENESIS:-${GENESIS.devnet}}"; exit 0
fi
echo "$method $url" >> "$STUB_LOG.requests"
code=404; body=""; extra=""; extra2=""; redir=""
inbox="$(cat "$STUB_LOG.inbox-state" 2>/dev/null || printf '%s' "\${STUB_INBOX_INITIAL:-inactive}")"
case "$url" in
  http://127.0.0.1:8789/api/health) code="$(knob STUB_WEB_HEALTH_CODE 200)"; body="$(knob STUB_WEB_HEALTH_BODY '{"ok":true}')" ;;
  http://127.0.0.1:8790/health)
    code="$(seq_pick "$(knob STUB_RELAY_HEALTH_CODE 200)")"
    body="$(knob STUB_RELAY_HEALTH_BODY '{"ok":true,"fee_payer_lamports":3000000000}')" ;;
  http://127.0.0.1/) code="$(knob STUB_PORT80_CODE 308)"; redir="https://pow.markets/" ;;
  https://pow.markets/) code=200; body='<!DOCTYPE html><html><body>pow</body></html>'
    extra="content-security-policy: \${STUB_SITE_CSP-default-src 'self'; frame-ancestors 'none'}"; extra2="\${STUB_SITE_CACHE-cache-control: no-cache}" ;;
  https://pow.markets/api/health) code=200; body='{"ok":true}' ;;
  https://pow.markets/api/relay/info) code=200; body='{"fee_payer":"Relay111"}' ;;
  https://pow.markets/api/relay/health) code="\${STUB_PUBLIC_RELAY_HEALTH_CODE:-404}"; body='{"error":"not_found","message":"No such route."}' ;;
  https://pow.markets/in/x)
    if [ "$inbox" = active ]; then code=404; body='{"error":"not_found"}'; extra="x-inbox: 1"; else code="\${STUB_INBOX_DOWN_CODE:-404}"; body=''; fi ;;
  https://pow.markets/*) code=404; body='Not Found' ;;
  https://map.pow.markets/) code=200; body='<!doctype html><html><head><script src="/assets/index-abc.js"></script></head></html>'; extra="cache-control: no-cache" ;;
  https://map.pow.markets/assets/index-abc.js) code=200; body='x'; extra="cache-control: public, max-age=31536000, immutable" ;;
  https://map.pow.markets/api/markets) if [ "$method" = POST ]; then code=404; else code=200; body='{"markets":[]}'; fi ;;
  https://map.pow.markets/*) code=404; body='' ;;
  http://127.0.0.1:2019/*|"http://[::1]:2019/"*) exit "$(knob STUB_ADMIN_TCP_EXIT 7)" ;;
  https://dl.cloudsmith.io/*) code=200; body='-----BEGIN PGP PUBLIC KEY BLOCK-----FAKE' ;;
  *) exit 7 ;;
esac
if [ -n "$out" ]; then printf '%s' "$body" > "$out"; else printf '%s' "$body"; fi
if [ -n "$hdr" ]; then
  { printf 'HTTP/2 %s\\r\\n' "$code"; printf 'date: today\\r\\n'; [ -z "$extra" ] || printf '%s\\r\\n' "$extra"; [ -z "$extra2" ] || printf '%s\\r\\n' "$extra2"; printf '\\r\\n'; } > "$hdr"
fi
if [ -n "$fmt" ]; then
  f="\${fmt//%\\{http_code\\}/$code}"
  f="\${f//%\\{redirect_url\\}/$redir}"
  printf '%b' "$f"
fi
exit 0`,
  npm: `
for a in "$@"; do
  if [ "$a" = "--omit=dev" ]; then
    for p in prod-dep yaml @solana/web3.js @solana/spl-token; do
      mkdir -p "node_modules/$p"
      echo "{\\"name\\":\\"$p\\",\\"version\\":\\"1.0.0\\"}" > "node_modules/$p/package.json"
    done
    stat -c %a .. > "$STUB_LOG.staging-mode"
  fi
done
exit "\${STUB_NPM_EXIT:-0}"`,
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
  // -u caddy.service --since: Caddy's log in the window, built from the recorded requests.
  // STUB_JOURNAL_MODE: redacted (default; inbox spellings appear as /in/[redacted]), leak (raw
  // paths), unredacted (a %49n spelling without the token), swallow (the /iNn/ lookalike is
  // hidden too), empty.
  journalctl: `
case " $* " in
  *" caddy.service "*)
    mode="\${STUB_JOURNAL_MODE:-redacted}"
    [ "$mode" = empty ] && exit 0
    [ -f "$STUB_LOG.requests" ] || exit 0
    while read -r m u; do
      case "$u" in https://pow.markets/*) ;; *) continue ;; esac
      p="/\${u#https://pow.markets/}"
      if [ "$mode" = leak ]; then printf '{"msg":"handled request","request":{"uri":"%s"}}\\n' "$p"; continue; fi
      case "$p" in
        /iNn/*) if [ "$mode" = swallow ]; then printf '{"request":{"uri":"/in/[redacted]"}}\\n'; else printf '{"msg":"handled request","request":{"uri":"%s"}}\\n' "$p"; fi ;;
        /nope*|/|/api/*) printf '{"msg":"handled request","request":{"uri":"%s"}}\\n' "$p" ;;
        *) if [ "$mode" = unredacted ]; then printf '{"request":{"uri":"/%%49n/zz"}}\\n'; else printf '{"request":{"uri":"/in/[redacted]"}}\\n'; fi ;;
      esac
    done < "$STUB_LOG.requests"
    ;;
esac
exit 0`,
  sleep: `
n="\${1:-0}"; n="\${n%s}"
if [[ $n =~ ^[0-9]+$ ]] && [ "$n" -ge 10 ]; then echo "$n" >> "$STUB_LOG.sleep10"; fi
exit 0`,
  caddy: `
case "\${1:-}" in
  version) echo "\${STUB_CADDY_VERSION:-v2.10.2 h1:fakefakefake=}"; exit 0 ;;
  validate) printf '%s' "\${POW_ACME_EMAIL:-}" > "$STUB_LOG.caddy-email"; exit "$(knob STUB_CADDY_VALIDATE_EXIT 0)" ;;
esac
exit 0`,
  "apt-get": `
case " $* " in
  *" install "*) mkdir -p "$POW_SYS_ROOT/usr/bin" && cp "$(dirname "$0")/.caddy-template" "$POW_SYS_ROOT/usr/bin/caddy" ;;
esac
exit "\${STUB_APT_EXIT:-0}"`,
  gpg: `
case " $* " in
  *" --show-keys "*) printf 'pub:-:4096:1:155B6D79CA56EA34:1459530465:::-:::scSC:\\nfpr:::::::::%s:\\n' "\${STUB_GPG_FPR:-${CADDY_FPR}}" ;;
  *" --dearmor "*) cat ;;
esac
exit 0`,
  // stat of Caddy's admin socket and its directory (owner|mode|type); anything else is the real stat.
  stat: `
last="\${@: -1}"
case "$last" in
  */run/caddy/admin.sock) printf '%s\n' "\${STUB_SOCK_STAT-caddy|755|socket}"; exit 0 ;;
  */run/caddy) printf '%s\n' "\${STUB_RUNDIR_STAT-caddy|750|directory}"; exit 0 ;;
esac
exec /usr/bin/stat "$@"`,
};

/** Every path the real code may import; the fake dist imports a subset in the same shapes. */
function fakeTree(w: (rel: string, text: string, mode?: number) => void): void {
  w(
    "services/package.json",
    JSON.stringify({
      name: "pow-markets-services",
      private: true,
      workspaces: ["common", "keeper", "faucet", "web", "relay"],
      devDependencies: { typescript: "5.9.3" },
    }),
  );
  w("services/package-lock.json", '{"lockfileVersion":3}\n');
  for (const p of ["common", "keeper", "faucet", "web", "relay"]) {
    w(`services/${p}/package.json`, JSON.stringify({ name: `@pow/${p}` }));
    w(`services/${p}/src/main.ts`, "// source, must not ship\n");
    w(`services/${p}/test/unit/x.test.ts`, "// test, must not ship\n");
  }
  w("services/common/dist/common/src/log.js", "export const log = 1;\n");
  w("services/keeper/dist/keeper/src/main.js", "// keeper, must not ship here\n");
  // pow-web builds with rootDir = repo root: its dist mirrors the repo and carries the compiled
  // oracle modules (dist/oracle/src) and its own copies of common and faucet/ip.
  w(
    "services/web/dist/services/web/src/main.js",
    [
      "// release v1",
      'import { log } from "../../common/src/log.js";',
      'import { ip } from "../../faucet/src/ip.js";',
      'import { rules } from "./oracle.js";',
      "export const main = [log, ip, rules];",
      "",
    ].join("\n"),
  );
  w(
    "services/web/dist/services/web/src/oracle.js",
    'export const rules = await import("../../../oracle/src/rules.js");\n',
  );
  w("services/web/dist/services/common/src/log.js", "export const log = 1;\n");
  w("services/web/dist/services/faucet/src/ip.js", "export const ip = 1;\n");
  w(
    "services/web/dist/oracle/src/rules.js",
    'import YAML from "yaml";\nimport { days } from "./days.js";\nexport const r = [YAML, days];\n',
  );
  w("services/web/dist/oracle/src/days.js", "export const days = 1;\n");
  w("services/web/data/blocked-words.txt", "badword\n");
  w("services/web/data/hidden-markets.txt", "# none\n");
  w(
    "services/relay/dist/relay/src/main.js",
    [
      "// relay v1",
      'import { Connection } from "@solana/web3.js";',
      'import { log } from "../../common/src/log.js";',
      'import { createServer } from "node:http";',
      "export const main = [Connection, log, createServer];",
      "",
    ].join("\n"),
  );
  w("services/relay/dist/common/src/log.js", "export const log = 1;\n");
  w("services/.env.local", `RPC_URL=${FAKE_RPC_URL}\n`, 0o600);
  w("services/web/web.sqlite", "sqlite\n");

  w("app/package.json", '{"name":"pow-markets-app"}\n');
  w("app/src/page.tsx", "// app source, must not ship\n");
  w("app/out/index.html", "<!DOCTYPE html><html><body>pow</body></html>\n");
  w("app/out/m/index.html", "<!DOCTYPE html><html><body>market</body></html>\n");
  // A bundle with an all-zero 64-byte constant (e.g. a default public key buffer): not a key.
  w(
    "app/out/_next/static/chunks/main.js",
    `const ZERO = [${Array(64).fill("0").join(",")}];\nexport default ZERO;\n`,
  );
  w(
    "app/out-meta/csp.caddy",
    `Content-Security-Policy "default-src 'self'; frame-ancestors 'none'"\n`,
  );
  w("app/out-meta/notes.txt", "build notes, must not ship\n");

  w("oracle/sources.yaml", "sources: []\n");
  w("oracle/sources.lock.json", "{}\n");
  w("oracle/display.yaml", "entries: []\n");
  w("oracle/src/rules.ts", "export const rules = 1;\n");
  w("oracle/src/inbox/main.ts", "// inbox, must never ship with pow-web\n");
  w("config/regions.yaml", "regions: []\n");
  w(
    "config/web-devnet.json",
    JSON.stringify({
      siteOrigin: "https://pow.markets",
      privyAppId: "PRIVY_APP_ID_PLACEHOLDER",
      relayFeePayer: null,
      walletConnect: false,
    }) + "\n",
  );
  w("target/idl/pow_markets.json", '{"address":"fake-idl"}\n');
}

export function buildFakeRepo(opts: FakeRepoOptions = {}): FakeRepo {
  const base = makeTmpDir("web-sys");
  const root = join(base, "repo");
  const home = join(base, "home");
  const tmp = join(base, "tmp");
  const sysRoot = join(base, "sys");
  const stubBin = join(base, "stub-bin");
  const log = join(base, "stub.log");
  for (const d of [root, home, tmp, sysRoot, stubBin]) mkdirSync(d, { recursive: true });
  writeFileSync(log, "");

  const write = (path: string, text: string, mode = 0o644) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text, { mode });
    chmodSync(path, mode);
  };
  const w = (rel: string, text: string, mode = 0o644) => {
    write(join(root, rel), text, mode);
  };

  for (const rel of [
    "scripts/devnet-web-system.sh",
    "scripts/devnet/lib.sh",
    "services/systemd/system/pow-web.service",
    "services/systemd/system/pow-relay.service",
    "services/systemd/system/pow-faucet.service",
    "services/caddy/Caddyfile",
  ]) {
    w(rel, readFileSync(join(SOURCE_ROOT, rel), "utf8"), rel.endsWith(".sh") ? 0o755 : 0o644);
  }
  fakeTree(w);
  // The import check parses with the repo's own TypeScript (a devDependency after `build`).
  mkdirSync(join(root, "services/node_modules"), { recursive: true });
  symlinkSync(
    join(SERVICES_ROOT, "node_modules/typescript"),
    join(root, "services/node_modules/typescript"),
  );
  w("services/node_modules/.bin/tsc", '#!/bin/sh\necho tsc "$@" >> "$STUB_LOG.tsc"\n', 0o755);

  const gen = (rel: string) => {
    const keypair = Keypair.generate();
    w(rel, JSON.stringify(Array.from(keypair.secretKey)), 0o600);
    return { path: join(root, rel), keypair };
  };
  const keys = {
    relay: gen("keys/relay.json"),
    keeper: gen("keys/keeper.json"),
    faucetWallet: gen("keys/faucet-wallet.json"),
    mintAuthority: gen("keys/powusd-mint-authority.json"),
    devWallet: gen("keys/dev-wallet.json"),
    oracle1: gen("keys/oracle-1.json"),
  };
  chmodSync(join(root, "keys"), 0o700);
  const oracle2 = Keypair.generate().publicKey.toBase58();
  w(
    "config/devnet.json",
    JSON.stringify(
      {
        admin: keys.devWallet.keypair.publicKey.toBase58(),
        cluster: "devnet",
        faucetWallet: keys.faucetWallet.keypair.publicKey.toBase58(),
        keeper: keys.keeper.keypair.publicKey.toBase58(),
        oracleSigners: `${keys.oracle1.keypair.publicKey.toBase58()},${oracle2}`,
        powusdMintAuthority: keys.mintAuthority.keypair.publicKey.toBase58(),
      },
      null,
      2,
    ) + "\n",
  );

  const nodeDir = join(home, ".nvm/versions/node/v24.0.0");
  write(
    join(nodeDir, "bin/node"),
    `#!/bin/sh\n# fake-node-binary\nexec ${JSON.stringify(process.execPath)} "$@"\n`,
    0o755,
  );
  write(join(nodeDir, "lib/node_modules/npm/index.js"), "// npm\n");

  for (const name of STUBBED) write(join(stubBin, name), stub(name, STUB_BODIES[name]), 0o755);
  // Caddy lives where apt puts it, under POW_SYS_ROOT. A `caddy` found on PATH (the host's, or
  // this guard) means the script ignored the seam: the guard fails loudly.
  const caddyBin = join(sysRoot, "usr/bin/caddy");
  mkdirSync(dirname(caddyBin), { recursive: true });
  copyFileSync(join(stubBin, "caddy"), join(stubBin, ".caddy-template"));
  if (opts.caddy !== false) copyFileSync(join(stubBin, "caddy"), caddyBin);
  write(
    join(stubBin, "caddy"),
    stub(
      "caddy-via-path",
      'echo "caddy stub: resolved via PATH, not $POW_SYS_ROOT/usr/bin/caddy" >&2\nexit 96',
    ),
    0o755,
  );

  const sys = {
    caddyBin,
    opt: join(sysRoot, "opt/pow-web"),
    optNew: join(sysRoot, "opt/pow-web.new"),
    optOld: join(sysRoot, "opt/pow-web.old"),
    optFailed: join(sysRoot, "opt/pow-web.failed"),
    broken: join(sysRoot, "opt/pow-web.INSTALL-BROKEN"),
    etc: join(sysRoot, "etc/pow-markets"),
    prev: join(sysRoot, "etc/pow-markets/prev-web"),
    credstore: join(sysRoot, "etc/credstore"),
    units: join(sysRoot, "etc/systemd/system"),
    caddy: join(sysRoot, "etc/caddy"),
    dropin: join(sysRoot, "etc/systemd/system/caddy.service.d"),
    feed: join(sysRoot, "var/lib/pow-oracle-feed"),
    varlib: join(sysRoot, "var/lib"),
  };
  // What a host with the apt Caddy and the running services looks like.
  write(join(sys.caddy, "Caddyfile"), APT_CADDYFILE);
  mkdirSync(join(sys.varlib, "pow-web"), { recursive: true });
  mkdirSync(join(sys.varlib, "pow-relay"), { recursive: true });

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
    write: w,
    writeDotEnv(lines) {
      w(".env", lines.join("\n") + "\n", 0o600);
    },
    run(args, extraEnv = {}) {
      const before = readFileSync(log, "utf8").length;
      for (const s of ["sleep10", "signalled", "mvfail", "requests", "caddy-email"])
        rmSync(`${log}.${s}`, { force: true });
      const merged: Record<string, string | undefined> = {
        PATH: [stubBin, join(nodeDir, "bin"), "/usr/bin", "/bin"].join(":"),
        HOME: home,
        TMPDIR: tmp,
        LANG: "C",
        LC_ALL: "C",
        USER: userInfo().username,
        LOGNAME: userInfo().username,
        POW_SYS_ROOT: sysRoot,
        POW_TEST_ALLOW_SYS_ROOT: "1",
        STUB_LOG: log,
        ...extraEnv,
      };
      const env: Record<string, string> = {};
      for (const [k, v] of Object.entries(merged)) if (v !== undefined) env[k] = v;
      const r = spawnSync("/bin/bash", [join(root, "scripts/devnet-web-system.sh"), ...args], {
        cwd: root,
        encoding: "utf8",
        timeout: 90_000,
        env,
      });
      return {
        status: r.status,
        signal: r.signal,
        stdout: r.stdout,
        stderr: r.stderr,
        output: `${r.stdout}\n${r.stderr}`,
        calls: parseCalls(readFileSync(log, "utf8").slice(before)),
      };
    },
  };
  repo.writeDotEnv([`RPC_URL=${FAKE_RPC_URL}`, `POW_ACME_EMAIL=${ACME}`]);
  return repo;
}

export function inboxState(repo: FakeRepo): string | undefined {
  const p = `${repo.log}.inbox-state`;
  return existsSync(p) ? readFileSync(p, "utf8").trim() : undefined;
}
