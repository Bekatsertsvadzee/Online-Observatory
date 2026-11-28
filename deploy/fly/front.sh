#!/bin/bash
# A front machine: Caddy alone (Caddyfile), and the watchdog that restarts the machine if
# Caddy stops answering. Two of these run; Fly routes around one that is down.
set -eu
: "${API_UPSTREAM:?}" "${WEB_UPSTREAM:?}" "${REALTIME_UPSTREAM:?}"
trap 'kill 0' TERM INT
caddy run --config /etc/caddy/Caddyfile --adapter caddyfile &
/app/watchdog.sh 127.0.0.1 8080 &
wait -n
exit 1
