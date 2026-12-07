#!/bin/bash
# npm, install, chown, journalctl, sleep, ss, stat, find, timeout, bash, systemd-sysusers, systemd-tmpfiles,
# getent, id, du, shred, timedatectl (the helper copies this file once per name; $0 picks the behaviour).
#
# npm run build (in a directory holding src/signer/main.ts, the fake oracle/): writes the compiled tree the way
#   the real build does: dist/oracle/src/**.js (signer/main.js starts "// built by npm run build from: <first line
#   of src/signer/main.ts>"), the admin/inbox/display/keyd modules too (built, but not reachable from
#   signer/main.js), dist/services/common/src/*.js, and dist/node_modules/@solana, @anchor-lang symlinks into
#   ../../../services/node_modules. The reachable set is SIGNER_CLOSURE in ../../helpers/oracle-install.ts.
#   STUB_NPM_BUILD_EXIT fails it; STUB_NPM_BUILD_PLANT=<path relative to oracle/> (+ _TEXT) adds one file.
# npm ci / npm install: needs package-lock.json (`npm ci`); installs every "dependencies" entry of package.json
#   (plus "devDependencies" unless --omit=dev / --production) as node_modules/<name>/{package.json,index.js}. With
#   "workspaces" (services/), each workspace's dependencies are installed too (hoisted), and each workspace is LINKED
#   as node_modules/<its name> -> ../<dir> (a symlink, as npm does; the installer must flatten it).
#   Without --ignore-scripts, a dependency's install script runs: it appends "<cwd>" to $STUB_LOG.install-scripts.
# install: uutils-like: `install ... /dev/stdin <target>` FAILS when <target> exists (as on this host). Owners
#   are recorded (the test user cannot chown) to $STUB_LOG.owners; chown likewise.
# stat: for a path under $POW_SYS_ROOT, %U/%G/%u/%g answer the recorded owner (else root); any other path
#   (the user's own files, /dev/stdin) is the real stat.
# systemd-sysusers [--inline LINES | - | FILES | --root=]: `g <name>` creates a group ($STUB_LOG.groups), `u <name>`
#   a user and its group ($STUB_LOG.users).
# systemd-tmpfiles --create [FILES | -]: every `d <path> <mode> <user> <group>` line creates $POW_SYS_ROOT<path>
#   with that mode, owner recorded.
# getent group|passwd <name>: created groups/users first, then the real command.
# journalctl: per -u unit, two ordinary lines (key_loaded with the public key, scan done). STUB_JOURNAL_LEAK=<text>
#   is appended as one more line of every oracle unit.
# sleep: never sleeps; adds its seconds to $STUB_LOG.slept.<i> of every running checker, records sleeps >= 10 s to
#   $STUB_LOG.sleep10, and lets checkers write health.json when due.
# shred: recorded, then the real shred.
# timedatectl show -p NTPSynchronized --value: STUB_NTP (default yes).
# timeout, bash: a /dev/tcp/<host>/<port> command line OUTSIDE any sandbox is never the network: public hosts
#   connect while STUB_OUTSIDE_NET=ok (default), recorded to $STUB_LOG.outside.
__STUB_NAME="${0##*/}"
. "$(dirname "$0")/_header.sh"
outside_connect() {
  local h="$1" p="$2"
  echo "$h:$p" >> "$STUB_LOG.outside"
  case "$h" in
    127.*|localhost|::1|10.*|192.168.*) echo "bash: connect: Connection refused" >&2; exit 1 ;;
  esac
  [ "$(knob STUB_OUTSIDE_NET ok)" = ok ] && exit 0
  [ "$__STUB_NAME" = timeout ] && exit 124
  echo "bash: connect: Connection timed out" >&2
  exit 1
}
case "$__STUB_NAME" in
  timeout|bash)
    c=" $* "
    if [[ $c =~ /dev/tcp/([^/[:space:]\'\"]+)/([0-9]+) ]]; then
      outside_connect "${BASH_REMATCH[1]}" "${BASH_REMATCH[2]}"
    fi
    if [ "$__STUB_NAME" = timeout ]; then exec /usr/bin/timeout "$@"; fi
    exec /bin/bash "$@" ;;
  npm)
    if [ "${1:-}" = run ] && [ "${2:-}" = build ]; then
      [ -n "${STUB_NPM_BUILD_EXIT:-}" ] && { echo "npm ERR! build failed (stub)" >&2; exit "$STUB_NPM_BUILD_EXIT"; }
      [ -f src/signer/main.ts ] || { echo "npm stub: no src/signer/main.ts in $PWD" >&2; exit 1; }
      rm -rf dist
      mod() { # mod <path under dist/> <import specifier>...
        local f="dist/$1" s; shift
        mkdir -p "$(dirname "$f")"
        : > "$f"
        for s in "$@"; do printf 'import * as m%s from "%s";\n' "$RANDOM" "$s" >> "$f"; done
        printf 'export const x = 1;\n' >> "$f"
      }
      mkdir -p dist/oracle/src/signer dist/node_modules
      {
        printf '// built by npm run build from: %s\n' "$(head -n1 src/signer/main.ts)"
        printf 'import { readFileSync } from "node:fs";\n'
        printf 'import { assertTlsEnv, createFetcher } from "../fetch.js";\n'
        printf 'import {\n    loadSettings,\n} from "./settings.js";\n'
        printf 'import type { Settings } from "./settings.js";\n'
        printf 'import { runService } from "./service.js";\n'
        printf 'import { listen } from "./ipc.js";\n'
        printf 'import { connectKeyd } from "./keyd-client.js";\n'
        printf 'import { loadSources } from "../sources.js";\n'
        printf 'export function main() { return [readFileSync, assertTlsEnv, createFetcher, loadSettings, runService, listen, connectKeyd, loadSources]; }\n'
      } > dist/oracle/src/signer/main.js
      mod oracle/src/signer/settings.js node:path
      mod oracle/src/signer/service.js ./sign.js ./watcher.js ./evidence.js ./chain.js ../archive.js ../pins.js ../settle.js ../prune.js ../schedule.js
      mod oracle/src/signer/sign.js ./chain.js ./keyd-client.js ../settle.js ../../../services/common/src/report.js
      mod oracle/src/signer/ipc.js node:net ../../../services/common/src/ipc-envelope.js
      mod oracle/src/signer/keyd-client.js node:net node:crypto
      mod oracle/src/signer/chain.js @solana/web3.js ../../../services/common/src/config.js ../../../services/common/src/idl.js
      mod oracle/src/signer/watcher.js ./chain.js ./evidence.js
      mod oracle/src/signer/evidence.js node:fs
      mod oracle/src/fetch.js node:crypto node:dns node:https node:net node:tls ./text.js
      mod oracle/src/sources.js node:crypto node:fs yaml ./days.js ./rules.js ./text.js ./tz.js
      mod oracle/src/settle.js ./days.js ./rules.js ./series.js
      mod oracle/src/pins.js node:sqlite ./days.js
      mod oracle/src/archive.js node:sqlite
      for m in prune schedule days rules text tz series; do mod "oracle/src/$m.js"; done
      mod services/common/src/report.js node:crypto
      mod services/common/src/ipc-envelope.js node:crypto
      mod services/common/src/config.js node:fs @solana/web3.js
      mod services/common/src/idl.js node:fs @anchor-lang/core
      # Built, but never reachable from signer/main.js.
      for m in main key lock report series errors; do mod "oracle/src/keyd/$m.js" node:crypto; done
      mod oracle/src/admin/settle-manual.js ../settle.js @solana/web3.js
      cp src/admin/open-manual.ts dist/oracle/src/admin/open-manual.js 2>/dev/null || mod oracle/src/admin/open-manual.js @solana/web3.js
      mod oracle/src/inbox/main.js node:http
      mod oracle/src/display-recorder-main.js ./fetch.js
      mod oracle/src/display.js yaml
      mod services/keeper/src/main.js ../../common/src/config.js
      ln -sfn ../../../services/node_modules/@solana dist/node_modules/@solana
      ln -sfn ../../../services/node_modules/@anchor-lang dist/node_modules/@anchor-lang
      if [ -n "${STUB_NPM_BUILD_PLANT:-}" ]; then
        mkdir -p "$(dirname "$STUB_NPM_BUILD_PLANT")"
        printf '%s\n' "${STUB_NPM_BUILD_PLANT_TEXT:-planted}" >> "$STUB_NPM_BUILD_PLANT"
      fi
      exit 0
    fi
    if [ "${1:-}" = ci ] || [ "${1:-}" = install ] || [ "${1:-}" = i ]; then
      omit=0; noscripts=0
      for a in "$@"; do
        case "$a" in
          --omit=dev|--production|--only=prod|--only=production) omit=1 ;;
          --ignore-scripts) noscripts=1 ;;
        esac
      done
      [ -f package.json ] || { echo "npm ERR! enoent Could not read package.json" >&2; exit 254; }
      if [ "$1" = ci ] && [ ! -f package-lock.json ]; then
        echo "npm ERR! The \`npm ci\` command can only install with an existing package-lock.json" >&2; exit 1
      fi
      rm -rf node_modules
      while IFS= read -r dep; do
        [ -n "$dep" ] || continue
        mkdir -p "node_modules/$dep"
        printf '{"name":"%s","version":"1.0.0","scripts":{"install":"node install.js"}}\n' "$dep" > "node_modules/$dep/package.json"
        printf 'export default {};\n' > "node_modules/$dep/index.js"
        [ "$noscripts" = 1 ] || echo "$PWD $dep" >> "$STUB_LOG.install-scripts"
      done < <(python3 -c '
import json,sys,os
p=json.load(open("package.json"))
ks=list(p.get("dependencies",{}))
if sys.argv[1]=="0": ks+=list(p.get("devDependencies",{}))
for w in p.get("workspaces",[]):
  f=os.path.join(w,"package.json")
  if os.path.isfile(f):
    q=json.load(open(f)); ks+=list(q.get("dependencies",{}))
    if sys.argv[1]=="0": ks+=list(q.get("devDependencies",{}))
print("\n".join(dict.fromkeys(ks)))' "$omit")
      # as real npm 7+: a peer dependency of a production package (typescript, named by @solana/codecs under
      # @solana/spl-token) is installed even with --omit=dev when STUB_NPM_PEER_TYPESCRIPT=1
      if [ "${STUB_NPM_PEER_TYPESCRIPT:-}" = 1 ]; then
        mkdir -p node_modules/typescript
        printf '{"name":"typescript","version":"5.9.3"}\n' > node_modules/typescript/package.json
        printf 'export default {};\n' > node_modules/typescript/index.js
      fi
      while IFS=$'\t' read -r wname wdir; do
        [ -n "$wname" ] || continue
        mkdir -p "node_modules/$(dirname "$wname")"
        rel="../$wdir"; [[ $wname == */* ]] && rel="../../$wdir"
        ln -sfn "$rel" "node_modules/$wname"
      done < <(python3 -c '
import json,os
p=json.load(open("package.json"))
for w in p.get("workspaces",[]):
  f=os.path.join(w,"package.json")
  if os.path.isfile(f): print(json.load(open(f))["name"]+"\t"+w)')
      exit "${STUB_NPM_EXIT:-0}"
    fi
    exit "${STUB_NPM_EXIT:-0}" ;;
  install)
    out=(); owner=""; group=""; dir=0
    while [ $# -gt 0 ]; do
      case "$1" in
        -o|--owner) owner="$2"; shift 2 ;;
        -g|--group) group="$2"; shift 2 ;;
        --owner=*) owner="${1#*=}"; shift ;;
        --group=*) group="${1#*=}"; shift ;;
        -d|--directory) dir=1; out+=("$1"); shift ;;
        -m|--mode) out+=("$1" "$2"); shift 2 ;;
        -*) [[ $1 =~ ^-[A-Za-z]*d ]] && dir=1; out+=("$1"); shift ;;
        *) out+=("$1"); shift ;;
      esac
    done
    files=(); skipn=0
    for a in "${out[@]}"; do
      if [ "$skipn" = 1 ]; then skipn=0; continue; fi
      case "$a" in -m|--mode) skipn=1 ;; -*) ;; *) files+=("$a") ;; esac
    done
    if [ "$dir" = 0 ] && [ "${#files[@]}" = 2 ] && [ "${files[0]}" = /dev/stdin ] && [ -e "${files[1]}" ]; then
      echo "install: cannot create regular file '${files[1]}': File exists" >&2; exit 1
    fi
    rc=0
    /usr/bin/install "${out[@]}" || rc=$?
    if [ "$rc" = 0 ]; then
      if [ "$dir" = 1 ]; then targets=("${files[@]}"); else targets=("${files[${#files[@]}-1]}"); fi
      for t in "${targets[@]}"; do
        if [ "$dir" = 0 ] && [ -d "$t" ] && [ "${#files[@]}" -gt 1 ]; then t="$t/$(basename "${files[0]}")"; fi
        record_owner "$t" "${owner:-root}:${group:-${owner:-root}}"
      done
    fi
    exit "$rc" ;;
  chown)
    rec=""; spec=""; paths=()
    for a in "$@"; do
      case "$a" in
        -R|--recursive) rec=R ;;
        --*) ;;
        -*) [[ $a == *R* ]] && rec=R ;;
        *) if [ -z "$spec" ]; then spec="$a"; else paths+=("$a"); fi ;;
      esac
    done
    case "$spec" in *:*) u="${spec%%:*}"; g="${spec#*:}"; [ -n "$g" ] || g="$u" ;; *) u="$spec"; g="" ;; esac
    for p in "${paths[@]}"; do record_owner "$p" "$u:${g:-?}" "$rec"; done
    exit 0 ;;
  systemd-sysusers)
    lines=(); files=(); root="$SYS"; inline=0
    for a in "$@"; do
      case "$a" in
        --root=*) root="${a#--root=}" ;;
        --inline) inline=1 ;;
        -) while IFS= read -r l; do lines+=("$l"); done ;;
        -*) ;;
        *) if [ "$inline" = 1 ]; then lines+=("$a"); else files+=("$a"); fi ;;
      esac
    done
    if [ "${#files[@]}" = 0 ] && [ "${#lines[@]}" = 0 ]; then
      for f in "$root"/etc/sysusers.d/*.conf; do [ -f "$f" ] && files+=("$f"); done
    fi
    for f in ${files[@]+"${files[@]}"}; do
      [ -f "$f" ] || { echo "systemd-sysusers stub: $f: No such file" >&2; exit 1; }
      while IFS= read -r l; do lines+=("$l"); done < "$f"
    done
    for line in ${lines[@]+"${lines[@]}"}; do
      if [[ $line =~ ^[ug]!?[[:space:]]+([A-Za-z0-9_-]+) ]]; then
        n="${BASH_REMATCH[1]}"
        grep -qx -- "$n" "$STUB_LOG.groups" 2>/dev/null || echo "$n" >> "$STUB_LOG.groups"
        if [[ $line == u* ]]; then
          grep -q "^$n"$'\t' "$STUB_LOG.users" 2>/dev/null || printf '%s\t%s\n' "$n" "$line" >> "$STUB_LOG.users"
        fi
      fi
    done
    exit 0 ;;
  systemd-tmpfiles)
    create=0; lines=(); files=()
    for a in "$@"; do
      case "$a" in
        --create) create=1 ;;
        -) while IFS= read -r l; do lines+=("$l"); done ;;
        -*) ;;
        *) files+=("$a") ;;
      esac
    done
    [ "$create" = 1 ] || exit 0
    if [ "${#files[@]}" = 0 ] && [ "${#lines[@]}" = 0 ]; then
      for f in "$SYS"/etc/tmpfiles.d/*.conf; do [ -f "$f" ] && files+=("$f"); done
    fi
    for f in ${files[@]+"${files[@]}"}; do
      [ -f "$f" ] || { echo "systemd-tmpfiles stub: $f: No such file" >&2; exit 1; }
      while IFS= read -r l; do lines+=("$l"); done < "$f"
    done
    for line in ${lines[@]+"${lines[@]}"}; do
      read -r t p m u g _ <<< "$line"
      [ "$t" = d ] || [ "$t" = D ] || continue
      if [ -n "$g" ] && [ "$g" != - ] && ! group_exists "$g"; then
        echo "Failed to resolve group '$g': No such process" >&2; exit 65
      fi
      mkdir -p "$SYS$p"; chmod "$m" "$SYS$p"
      record_owner "$SYS$p" "${u:-root}:${g:-root}"
    done
    exit 0 ;;
  getent)
    db="${1:-}"; key="${2:-}"
    if [ "$db" = group ] && [ -n "$key" ] && grep -qx -- "$key" "$STUB_LOG.groups" 2>/dev/null; then
      echo "$key:x:996:"; exit 0
    fi
    if [ "$db" = passwd ] && [ -n "$key" ] && grep -q "^$key"$'\t' "$STUB_LOG.users" 2>/dev/null; then
      echo "$key:x:996:996::/:/usr/sbin/nologin"; exit 0
    fi
    # Hermetic: a group or user the fake world did not create does not exist, whatever the real host has (a real
    # install on the test host once left the pow-oracle-* groups behind). Only the caller's own passwd entry (the
    # script's HOME lookup by uid) comes from the real database.
    if [ "$db" = passwd ] && [ "$key" = "$(/usr/bin/id -u)" ]; then exec /usr/bin/getent "$@"; fi
    exit 2 ;;
  id) exec /usr/bin/id "$@" ;;
  du) exec /usr/bin/du --apparent-size "$@" ;;
  shred) exec /usr/bin/shred "$@" ;;
  timedatectl)
    if [[ " $* " == *" show "* ]]; then
      v="$(knob STUB_NTP yes)"
      if [[ " $* " == *" --value "* ]] || [[ " $* " == *" --value"* ]]; then echo "$v"; else echo "NTPSynchronized=$v"; fi
      exit 0
    fi
    printf '               Local time: Wed 2026-12-02 10:00:00 UTC\nSystem clock synchronized: %s\n              NTP service: active\n' "$(knob STUB_NTP yes)"
    exit 0 ;;
  journalctl)
    us=(); prev=""
    for a in "$@"; do
      case "$prev" in -u|--unit) us+=("$a") ;; esac
      case "$a" in --unit=*) us+=("${a#--unit=}") ;; esac
      prev="$a"
    done
    cat=0; p2=""
    for a in "$@"; do
      { [ "$p2" = -o ] || [ "$p2" = --output ]; } && [ "$a" = cat ] && cat=1
      [ "$a" = --output=cat ] && cat=1
      p2="$a"
    done
    line() { # line <unit> <time> <message>; -o cat prints the message only, as journalctl does
      if [ "$cat" = 1 ]; then printf '%s\n' "$3"; else printf 'Dec 02 %s dev node[%s]: %s\n' "$2" "$(base_pid "$1")" "$3"; fi
    }
    for u in ${us[@]+"${us[@]}"}; do
      u="$(norm_unit "$u")"
      line "$u" 10:00:00 "{\"level\":\"info\",\"msg\":\"started\",\"unit\":\"$u\"}"
      line "$u" 10:00:15 '{"level":"info","msg":"scan done","markets":1}'
      if is_oracle "$u" && [ -n "${STUB_JOURNAL_LEAK:-}" ]; then
        line "$u" 10:00:30 "$(knob STUB_JOURNAL_LEAK "")"
      fi
    done
    exit 0 ;;
  sleep)
    n="${1:-0}"; n="${n%s}"; n="${n%%.*}"
    [[ $n =~ ^[0-9]+$ ]] || n=0
    [ "$n" -ge 10 ] && echo "$n" >> "$STUB_LOG.sleep10"
    for i in a b c; do
      t=0; [ -f "$STUB_LOG.slept.$i" ] && t="$(cat "$STUB_LOG.slept.$i")"
      echo $((t + n)) > "$STUB_LOG.slept.$i"
    done
    maybe_write_health
    exit 0 ;;
  ss) exit 0 ;;
  stat)
    target=""
    for a in "$@"; do case "$a" in -*) ;; *) target="$a" ;; esac; done
    out=(); own="" sysp=0
    for a in "$@"; do
      case "$a" in "$SYS"/*) [ -n "$SYS" ] && { sysp=1; own="$(owner_of "$a")"; } ;; esac
    done
    while [ $# -gt 0 ]; do
      case "$1" in
        -c|--format|--printf)
          f="$2"
          if [ "$sysp" = 1 ]; then
            u="${own%%:*}"; g="${own#*:}"
            f="${f//%U/$u}"; f="${f//%G/$g}"
            [ "$u" = root ] && f="${f//%u/0}" || f="${f//%u/996}"
            [ "$g" = root ] && f="${f//%g/0}" || f="${f//%g/996}"
          fi
          out+=("$1" "$f"); shift 2 ;;
        *) out+=("$1"); shift ;;
      esac
    done
    exec /usr/bin/stat "${out[@]}" ;;
  find)
    me="$(/usr/bin/id -un)"; mg="$(/usr/bin/id -gn)"; out=(); prev=""
    for a in "$@"; do
      case "$prev:$a" in -user:root) a="$me" ;; -uid:0) a="$(/usr/bin/id -u)" ;; -group:root) a="$mg" ;; -gid:0) a="$(/usr/bin/id -g)" ;; esac
      out+=("$a"); prev="$a"
    done
    exec /usr/bin/find "${out[@]}" ;;
esac
exit 0
