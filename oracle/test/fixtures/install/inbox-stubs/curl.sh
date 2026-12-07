#!/bin/bash
# curl: records "METHOD URL" to $STUB_LOG.requests. http://127.0.0.1:8788/... is the inbox: while
# pow-inbox is inactive (or STUB_INBOX_DOWN=1) the connection is refused (exit 7, %{http_code} 000);
# while active it answers 404 to every path (§14.6 health), unless STUB_INBOX_ROOT_CODE (for `/`) or
# STUB_INBOX_IN_CODE (for `/in/...`) says otherwise. -f/--fail behaves as the real one (exit 22 on
# >= 400). 127.0.0.1:2019 (Caddy's admin API) answers 200 only while STUB_CADDY_ADMIN=1.
# lib.sh's getGenesisHash gets the devnet genesis. Any other URL: exit 7 (no network).
__STUB_NAME=curl
. "$(dirname "$0")/_header.sh"
url=""; out=""; hdr=""; fmt=""; method=GET; data=""; fail=0
while [ $# -gt 0 ]; do
  case "$1" in
    -o|--output) out="$2"; shift 2 ;;
    -D|--dump-header) hdr="$2"; shift 2 ;;
    -w|--write-out) fmt="$2"; shift 2 ;;
    -X|--request) method="$2"; shift 2 ;;
    -d|--data|--data-raw|--data-binary) data="$2"; [ "$method" = GET ] && method=POST; shift 2 ;;
    -H|--header|--resolve|--max-time|-m|--connect-timeout|--proto|--retry|-A|--user-agent) shift 2 ;;
    -I|--head) method=HEAD; shift ;;
    -f|--fail|-sf|-fs|-fsS|-sSf|-Sf|-fS) fail=1; shift ;;
    --fail-with-body) fail=1; shift ;;
    http://*|https://*) url="$1"; shift ;;
    *) shift ;;
  esac
done
if [[ $data == *getGenesisHash* ]]; then
  printf '{"jsonrpc":"2.0","result":"%s","id":1}' "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG"; exit 0
fi
echo "$method $url" >> "$STUB_LOG.requests"
refused() { [ -n "$fmt" ] && printf '%b' "${fmt//%\{http_code\}/000}"; exit 7; }
case "$url" in
  http://127.0.0.1:8788 | http://127.0.0.1:8788/*)
    [ "$(knob STUB_INBOX_DOWN 0)" = 1 ] && refused
    [ "$(inbox_state)" = active ] || refused
    path="/${url#http://127.0.0.1:8788}"; path="${path#/}"; [ -n "$path" ] || path=/
    case "$path" in
      / | "/?"*) code="$(knob STUB_INBOX_ROOT_CODE 404)" ;;
      /in/*) code="$(knob STUB_INBOX_IN_CODE 404)" ;;
      *) code=404 ;;
    esac ;;
  http://127.0.0.1:2019 | http://127.0.0.1:2019/* | http://localhost:2019 | http://localhost:2019/*)
    [ "$(knob STUB_CADDY_ADMIN 0)" = 1 ] || refused
    code=200 ;;
  https://1.1.1.1 | https://1.1.1.1/* | https://1.1.1.1:443 | https://1.1.1.1:443/* | http://1.1.1.1 | http://1.1.1.1/* | https://one.one.one.one*)
    # The outside positive control (§14.6); never the real network. STUB_OUTSIDE_NET=fail: times out.
    echo "1.1.1.1:443" >> "$STUB_LOG.outside"
    if [ "$(knob STUB_OUTSIDE_NET ok)" != ok ]; then
      [ -n "$fmt" ] && printf '%b' "${fmt//%\{http_code\}/000}"
      echo "curl: (28) Connection timed out after 5001 milliseconds" >&2
      exit 28
    fi
    code=301 ;;
  *) refused ;;
esac
body='Not Found'
if [ "$method" != HEAD ]; then
  if [ -n "$out" ]; then printf '%s' "$body" > "$out"; else printf '%s' "$body"; fi
fi
if [ -n "$hdr" ]; then
  { printf 'HTTP/1.1 %s\r\n' "$code"; printf 'cache-control: no-store\r\n\r\n'; } > "$hdr"
fi
[ "$method" = HEAD ] && [ -z "$out" ] && printf 'HTTP/1.1 %s\r\n\r\n' "$code"
[ -n "$fmt" ] && printf '%b' "${fmt//%\{http_code\}/$code}"
if [ "$fail" = 1 ] && [ "$code" -ge 400 ]; then exit 22; fi
exit 0
