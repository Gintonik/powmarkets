#!/bin/bash
# busctl for the oracle installer (docs/oracle.md section 20.22 rounds 6 and 7): the calls `verify` makes, printing the
# shapes of systemd 259.9 (measured live).
#   Manager.LoadUnit s <unit>   o "<escaped object path>"   (works for any unit, loaded or not, as on a real host)
#   Manager.GetUnit s <unit>    the same, but it FAILS for a unit that is not active (a real host fails for a unit
#                               that is not in memory); `verify` must not use it
#   Manager.ListUnits           (with --json=short) the loaded units: every oracle unit, the keeper and the display
#                               recorder when their files are installed, a failed transient probe unit, and the units
#                               of STUB_EXTRA_UNITS: comma-separated "name|description|activestate|kind:value" (the
#                               last three optional; defaults "stub <name>", active). kind is `load` (a LoadCredential id, "load:ID" or
#                               "load:ID:PATH"), `loadenc` (the same for LoadCredentialEncrypted), `import` (an
#                               ImportCredential glob) or `importex` (an ImportCredentialEx glob)
#   Service.<Property>          SetCredential, SetCredentialEncrypted        a(say) 0
#                               LoadCredentialEncrypted, ImportCredentialEx  a(ss) 0
#                               ImportCredential                             as 0
#                               LoadCredential   a(ss) N "name" "path" ...   (the path of a plain name is the name)
# A non-empty value is printed for a property whose directive is in the installed unit file. Knob STUB_BUSCTL_FAIL=1:
# every call fails.
__STUB_NAME=busctl
. "$(dirname "$0")/_header.sh"
[ "$(knob STUB_BUSCTL_FAIL 0)" = 0 ] || exit 1
# STUB_LISTUNITS_FAIL=1: only ListUnits fails; STUB_PROP_FAIL_UNIT=<unit>: every get-property of that unit fails
# (the foreign-unit scan must say it could not read, in its own words)
json=0
args=()
for a in "$@"; do
  case "$a" in --json=*) json=1 ;; -*) ;; *) args+=("$a") ;; esac
done
set -- "${args[@]}"

# systemd's unit-name path escaping: every byte but [A-Za-z0-9] becomes _xx (lower-case hex)
esc() {
  local s="$1" out="" c i
  for ((i = 0; i < ${#s}; i++)); do
    c="${s:i:1}"
    case "$c" in [A-Za-z0-9]) out+="$c" ;; *) out+="$(printf '_%02x' "'$c")" ;; esac
  done
  printf '%s' "$out"
}
unesc() { # the object path's last element back to the unit name
  local s="${1##*/}"
  printf '%b' "$(printf '%s' "$s" | sed -E 's/_([0-9a-f]{2})/\\x\1/g')"
}
extra_entry() { # <unit name> <field number, 1-based, of name|desc|state|kind:value>: that field, else nothing
  local IFS=, e
  for e in $(knob STUB_EXTRA_UNITS ""); do
    if [ "${e%%|*}" = "$1" ]; then
      IFS='|' read -r -a fl <<< "$e"
      printf '%s' "${fl[$(($2 - 1))]:-}"
      return
    fi
  done
}
extra_names() {
  local IFS=, e
  for e in $(knob STUB_EXTRA_UNITS ""); do printf '%s
' "${e%%|*}"; done
}
iface_of() { # the D-Bus interface of a unit name
  case "$1" in
    *.mount) echo Mount ;; *.socket) echo Socket ;; *.swap) echo Swap ;; *) echo Service ;;
  esac
}

case "$1" in
  call)
    [ "$2" = org.freedesktop.systemd1 ] || exit 1
    case "$5" in
      LoadUnit | GetUnit)
        u="$(norm_unit "$7")"
        if [ "$5" = GetUnit ]; then
          [ "$(u_state "$u")" = active ] || { echo "Call failed: Unit $u not loaded." >&2; exit 1; }
        fi
        printf 'o "/org/freedesktop/systemd1/unit/%s"\n' "$(esc "$u")" ;;
      ListUnits)
        [ "$(knob STUB_LISTUNITS_FAIL 0)" = 0 ] || exit 1
        names=()
        for u in pow-oracle-signer@a.service pow-oracle-signer@b.service pow-oracle-signer@c.service \
          pow-oracle-key@a.service pow-oracle-key@b.service pow-oracle-key@c.service pow-keeper.service \
          pow-display-recorder.service ssh.service; do
          case "$u" in
            ssh.service) names+=("$u") ;;
            *) [ -f "$(unit_file "$u")" ] && names+=("$u") ;;
          esac
        done
        body=""
        for u in "${names[@]}"; do
          body+="${body:+,}[\"$u\",\"stub $u\",\"loaded\",\"active\",\"running\",\"\",\"/org/freedesktop/systemd1/unit/$(esc "$u")\",0,\"\",\"/\"]"
        done
        while IFS= read -r u; do
          [ -n "$u" ] || continue
          desc="$(extra_entry "$u" 2)"; st="$(extra_entry "$u" 3)"
          names+=("$u")
          body+="${body:+,}[\"$u\",\"${desc:-stub $u}\",\"loaded\",\"${st:-active}\",\"running\",\"\",\"/org/freedesktop/systemd1/unit/$(esc "$u")\",0,\"\",\"/\"]"
        done < <(extra_names)
        # a transient probe unit as a real host has hundreds of: it is described "[systemd-run] ..."
        body+="${body:+,}[\"run-p1-i1.service\",\"[systemd-run] /usr/bin/test -e /etc/credstore/x\",\"loaded\",\"failed\",\"failed\",\"\",\"/org/freedesktop/systemd1/unit/run_2dp1_2di1_2eservice\",0,\"\",\"/\"]"
        if [ "$json" = 1 ]; then printf '{"type":"a(ssssssouso)","data":[[%s]]}\n' "$body"; else echo "a(ssssssouso) ${#names[@]}"; fi ;;
      *) exit 1 ;;
    esac ;;
  get-property)
    u="$(unesc "$3")"
    [ -z "$(knob STUB_PROP_FAIL_UNIT "")" ] || [ "$u" != "$(knob STUB_PROP_FAIL_UNIT "")" ] || exit 1
    prop="$5"
    case "$prop" in
      SetCredential | SetCredentialEncrypted)
        if [ -n "$(unit_prop "$u" "$prop")" ]; then echo 'a(say) 1 "x" 1 0'; else echo 'a(say) 0'; fi ;;
      LoadCredentialEncrypted)
        x="$(extra_entry "$u" 4)"
        if [[ $x == loadenc:* ]]; then
          v="${x#loadenc:}"
          case "$v" in *:*) echo "a(ss) 1 \"${v%%:*}\" \"${v#*:}\"" ;; *) echo "a(ss) 1 \"$v\" \"$v\"" ;; esac
        elif [ -n "$(unit_prop "$u" LoadCredentialEncrypted)" ]; then echo 'a(ss) 1 "x" "y"'; else echo 'a(ss) 0'; fi ;;
      ImportCredentialEx)
        if [[ "$(extra_entry "$u" 4)" == importex:* ]]; then
          x="$(extra_entry "$u" 4)"; echo "a(ss) 1 \"${x#importex:}\" \"\""
        elif [ -n "$(unit_prop "$u" ImportCredential)" ]; then echo 'a(ss) 1 "x" "y"'; else echo 'a(ss) 0'; fi ;;
      ImportCredential)
        x="$(extra_entry "$u" 4)"
        if [ -n "$(unit_prop "$u" ImportCredential)" ]; then echo 'as 1 "*"'
        elif [[ $x == import:* ]]; then echo "as 1 \"${x#import:}\""
        else echo 'as 0'; fi ;;
      LoadCredential)
        out=()
        while IFS= read -r v; do
          [ -n "$v" ] || continue
          case "$v" in *:*) out+=("\"${v%%:*}\" \"${v#*:}\"") ;; *) out+=("\"$v\" \"$v\"") ;; esac
        done < <(
          unit_props_all "$u" LoadCredential
          x="$(extra_entry "$u" 4)"
          case "$x" in load:*) echo "${x#load:}" ;; esac
        )
        echo "a(ss) ${#out[@]}${out[*]:+ ${out[*]}}" ;;
      *) exit 1 ;;
    esac ;;
  *) exit 1 ;;
esac
