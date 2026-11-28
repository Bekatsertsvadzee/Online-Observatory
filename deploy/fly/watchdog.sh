#!/bin/bash
# Exits after four failed probes of http://$1:$2/healthz, fifteen seconds apart, so the
# script that started it exits and Fly restarts the machine (fly.toml, [[restart]]).
set -u
failures=0
while sleep 15; do
  if node -e "
    const r = require('http').get({ host: '$1', port: $2, path: '/healthz', timeout: 5000 },
      (res) => process.exit(res.statusCode === 204 ? 0 : 1));
    r.on('timeout', () => { r.destroy(); process.exit(1); });
    r.on('error', () => process.exit(1));
  "; then
    failures=0
  else
    failures=$((failures + 1))
    echo "watchdog: $1:$2/healthz failed ($failures/4)" >&2
    if [ "$failures" -ge 4 ]; then
      echo "watchdog: restarting the machine" >&2
      exit 1
    fi
  fi
done
