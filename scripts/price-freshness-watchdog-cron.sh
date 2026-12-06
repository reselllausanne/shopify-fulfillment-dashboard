#!/usr/bin/env bash
# Price freshness watchdog (VPS cron, every 15 min). Mails STOCKX_ALERT_EMAIL.
#   */15 * * * * /opt/resell/scripts/price-freshness-watchdog-cron.sh
set -euo pipefail
cd /opt/resell
LOG=/var/log/resell/price-watchdog.log
mkdir -p /var/log/resell
exec 9>/tmp/price-watchdog.lock
flock -n 9 || exit 0
# The SSE listener runs on the host and stamps this file on every event.
SSE_FILE="${SSE_LAST_EVENT_FILE:-/opt/sse-listener/sse_db_last_event_id.txt}"
SSE_ARG=()
if [[ -f "$SSE_FILE" ]]; then
  SSE_ARG=("--sse-age-min=$(( ($(date +%s) - $(stat -c %Y "$SSE_FILE")) / 60 ))")
fi
timeout 300 docker compose exec -T web npx tsx scripts/price-freshness-watchdog.ts --send "${SSE_ARG[@]}" >> "$LOG" 2>&1 \
  || echo "[$(date -Iseconds)] watchdog exit=$?" >> "$LOG"
