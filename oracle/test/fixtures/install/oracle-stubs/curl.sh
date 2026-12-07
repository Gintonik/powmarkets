#!/bin/bash
# (copied from ../display-stubs/curl.sh) curl OUTSIDE any sandbox: records "METHOD URL" to $STUB_LOG.requests and never reaches the network.
# A public host (anything not loopback/private) is the outbound positive control (§14.6/§14.7): it
# answers 301 while STUB_OUTSIDE_NET=ok (default) and times out (exit 28, %{http_code} 000) while
# STUB_OUTSIDE_NET=fail; each such connect is also recorded to $STUB_LOG.outside as "host:port".
# 127.0.0.1:2019 answers only while STUB_CADDY_ADMIN=1; :8788 answers 404 (the inbox runs here).
# lib.sh's getGenesisHash gets the devnet genesis. -f/--fail behaves as the real one.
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
    -f|--fail|-sf|-fs|-fsS|-sSf|-Sf|-fS|--fail-with-body) fail=1; shift ;;
    http://*|https://*) url="$1"; shift ;;
    *) shift ;;
  esac
done
if [[ $data == *getGenesisHash* ]]; then
  printf '{"jsonrpc":"2.0","result":"%s","id":1}' "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG"; exit 0
fi
echo "$method $url" >> "$STUB_LOG.requests"
refused() { [ -n "$fmt" ] && printf '%b' "${fmt//%\{http_code\}/000}"; echo "curl: (7) Failed to connect: Connection refused" >&2; exit 7; }
hostport="${url#*://}"; hostport="${hostport%%/*}"
host="${hostport%%:*}"; port="${hostport#*:}"
[ "$port" = "$hostport" ] && { [[ $url == https://* ]] && port=443 || port=80; }
code=404
case "$host" in
  127.*|localhost)
    case "$port" in
      2019) [ "$(knob STUB_CADDY_ADMIN 0)" = 1 ] || refused; code=200 ;;
      8788) code=404 ;;
      *) refused ;;
    esac ;;
  10.*|192.168.*|172.1[6-9].*|172.2[0-9].*|172.3[01].*) refused ;;
  *)
    echo "$host:$port" >> "$STUB_LOG.outside"
    if [ "$(knob STUB_OUTSIDE_NET ok)" != ok ]; then
      [ -n "$fmt" ] && printf '%b' "${fmt//%\{http_code\}/000}"
      echo "curl: (28) Connection timed out after 5001 milliseconds" >&2
      exit 28
    fi
    code=301 ;;
esac
if [ "$method" != HEAD ] && [ -n "$out" ]; then printf 'body' > "$out"; fi
[ -n "$hdr" ] && printf 'HTTP/1.1 %s\r\n\r\n' "$code" > "$hdr"
[ -n "$fmt" ] && printf '%b' "${fmt//%\{http_code\}/$code}"
if [ "$fail" = 1 ] && [ "$code" -ge 400 ]; then exit 22; fi
exit 0
