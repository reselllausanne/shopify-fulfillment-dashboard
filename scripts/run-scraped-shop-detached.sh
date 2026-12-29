#!/usr/bin/env bash
# Daily read of a shop we resell on Galaxus only, in its own container (a `web` restart does not cut it).
#   20 1 * * * /opt/resell/scripts/run-scraped-shop-detached.sh companys >> /var/log/resell/scraped-shops-cron.log 2>&1
#   40 5 * * * /opt/resell/scripts/run-scraped-shop-detached.sh tally    >> /var/log/resell/scraped-shops-cron.log 2>&1
# Extra arguments go to the reader; default --write.
set -euo pipefail
REPO_DIR="${REPO_DIR:-/opt/resell}"
cd "$REPO_DIR"
SHOP="${1:-}"
case "$SHOP" in
  companys | tally) shift ;;
  *) echo "usage: $0 companys|tally [reader arguments]" >&2; exit 64 ;;
esac
mkdir -p logs ".data/$SHOP"
NAME="resell-$SHOP-read"
LOG="${REPO_DIR}/logs/$SHOP-$(date -u +%Y%m%dT%H%M%SZ).log"

if [ "$(docker inspect -f '{{.State.Running}}' "$NAME" 2>/dev/null)" = "true" ]; then
  echo "[$(date -Is)] $SHOP read still running, skip"
  exit 0
fi
docker rm -f "$NAME" >/dev/null 2>&1 || true
find logs -name "$SHOP-*.log" -mtime +14 -delete 2>/dev/null || true

[ "$#" -gt 0 ] || set -- --write
echo "[$(date -Is)] $SHOP read $* -> $LOG"
nohup docker compose run --name "$NAME" --rm --no-deps -T \
  -e NODE_OPTIONS=--max-old-space-size=2048 \
  -v "${REPO_DIR}/.data:/app/.data" \
  web npx tsx "scripts/run-$SHOP-scrape.ts" "$@" >>"$LOG" 2>&1 &
