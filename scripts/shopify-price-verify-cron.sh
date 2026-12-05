#!/usr/bin/env bash
# Full Shopify price + express verification: bulk export of every variant compared
# with the DB, only real differences are written. Catches whatever the live sync
# missed (queue lag, failed writes, other writers).
# `compose run` (not exec) so a deploy that recreates web does not kill the pass.
set -euo pipefail
cd /opt/resell
LOG=/var/log/resell/shopify-price-verify.log
mkdir -p /var/log/resell
exec 9>/tmp/shopify-price-verify.lock
if ! flock -n 9; then
  echo "[$(date -Iseconds)] shopify-price-verify SKIP already running" >> "$LOG"
  exit 0
fi
{
  echo "[$(date -Iseconds)] shopify-price-verify start"
  docker compose run --rm --no-deps -T --name shopify-price-verify \
    -e NODE_OPTIONS=--max-old-space-size=4096 \
    -e SHOPIFY_API_RESERVE_POINTS=500 \
    -e SHOPIFY_ALLOW_PARALLEL=1 \
    -e SHOPIFY_API_METRICS_LOG_MS=60000 \
    web npx tsx scripts/reprice-shopify-fast.ts \
    --apply --verify-bulk --limit=3000000 --concurrency="${SHOPIFY_PRICE_VERIFY_CONCURRENCY:-16}" --progress-every=2000
  echo "[$(date -Iseconds)] shopify-price-verify end"
} >> "$LOG" 2>&1
