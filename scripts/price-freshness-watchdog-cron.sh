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
set +e
docker compose exec -T web timeout 300 npx tsx scripts/price-freshness-watchdog.ts --send "${SSE_ARG[@]}" >> "$LOG" 2>&1
rc=$?
set -e
# 124 = killed by `timeout`: the script never got to its own ntfy. Say so once per 6 h.
if [[ "$rc" -ne 0 ]]; then
  echo "[$(date -Iseconds)] watchdog exit=$rc" >> "$LOG"
  if [[ "$rc" -eq 124 && -n "${NTFY_TOPIC:-}" ]]; then
    curl -sS --max-time 10 -H "Title: Watchdog prix: timeout 300 s" -H "Priority: high" \
      -d "price-freshness-watchdog tué par timeout (base saturée ?)" "${NTFY_SERVER:-https://ntfy.sh}/$NTFY_TOPIC" >/dev/null 2>&1 || true
  fi
fi
exit "$rc"
