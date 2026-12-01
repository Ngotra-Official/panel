#!/usr/bin/env bash
#
# External health check for the Loopix panel.
#
# pm2 only notices a process that exits. A panel whose event loop is wedged, or
# whose listener was closed, stays "online" forever while the site is down.
# This script asks /healthz and restarts the app when the answer stops coming.
#
#   chmod +x panel-watchdog.sh
#   crontab -e
#   * * * * * /root/panel/panel-watchdog.sh
#
# Optional overrides:
#   LOOPIX_HEALTH_URL   full health URL
#   LOOPIX_PM2_NAME     pm2 app name (default: loopix)

set -u

APP="${LOOPIX_PM2_NAME:-loopix}"
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# Read the port from .env when it is not exported.
PORT=""
if [ -f "$DIR/.env" ]; then
  PORT="$(sed -n 's/^[[:space:]]*LOOPIX_PORT[[:space:]]*=[[:space:]]*//p' "$DIR/.env" | head -n 1 | tr -d '"'"'"'[:space:]')"
fi
PORT="${PORT:-8080}"

URL="${LOOPIX_HEALTH_URL:-http://127.0.0.1:${PORT}/healthz}"

if curl -fsS -m 8 "$URL" >/dev/null 2>&1; then
  exit 0
fi

echo "$(date -Is) health check failed: $URL" >> /var/log/loopix-watchdog.log 2>/dev/null || true
pm2 restart "$APP" --update-env >/dev/null 2>&1 || true
