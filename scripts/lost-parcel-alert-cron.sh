#!/usr/bin/env bash
# Lost-parcel alert (VPS cron, weekdays 08:30 and 15:30). Pushes to ntfy (NTFY_TOPIC).
#   30 8,15 * * 1-5 /opt/resell/scripts/lost-parcel-alert-cron.sh
set -euo pipefail
cd /opt/resell
LOG=/var/log/resell/lost-parcel.log
mkdir -p /var/log/resell
exec 9>/tmp/lost-parcel.lock
flock -n 9 || exit 0
timeout 600 docker compose exec -T web npx tsx scripts/lost-parcel-alert.ts >> "$LOG" 2>&1 \
  || echo "[$(date -Iseconds)] lost-parcel exit=$?" >> "$LOG"
