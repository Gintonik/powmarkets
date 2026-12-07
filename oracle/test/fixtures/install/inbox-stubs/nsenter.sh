#!/bin/bash
# nsenter -t <pid> -m -- <cmd>: a command inside the running pow-inbox's mount namespace. $HOME,
# /opt/pow-markets and /opt/pow-web are invisible there (exit 1); everything else exists (exit 0).
__STUB_NAME=nsenter
. "$(dirname "$0")/_header.sh"
cmd=()
while [ $# -gt 0 ]; do
  case "$1" in
    --) shift; cmd=("$@"); break ;;
    -t|--target) shift 2 ;;
    -*) shift ;;
    *) cmd=("$@"); break ;;
  esac
done
c=" ${cmd[*]} "
if [[ $c == *"$HOME"* ]]; then exit "$(knob STUB_NSENTER_HOME 1)"; fi
if [[ $c == *"/opt/pow-markets"* || $c == *"/opt/pow-web"* ]]; then exit 1; fi
exit 0
