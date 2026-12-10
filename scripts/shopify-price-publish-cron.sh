#!/usr/bin/env bash
# Shopify price publisher (VPS cron, every 5 min).
#
# The daily KickDB pass (worker-shopify-stx-price-sync) and the Galaxus STX refresh
# only write SupplierVariant. This pushes every size whose DB price changed since our
# last Shopify push, one bulk mutation per product, at the highest Shopify priority
# (lowest reserve). A deploy kills a running pass; the next tick resumes because
# pushed sizes are stamped and the 6h window covers the gap.
#
#   */5 * * * * /opt/resell/scripts/shopify-price-publish-cron.sh
set -euo pipefail
cd /opt/resell
LOG=/var/log/resell/shopify-price-publish.log
mkdir -p /var/log/resell
exec 9>/tmp/shopify-price-publish.lock
if ! flock -n 9; then
  exit 0
fi
{
  echo "[$(date -Iseconds)] publish start"
  # `timeout` runs INSIDE the container: a host-side timeout only kills the compose client and
  # leaves the pass running as an orphan, so passes piled up (3 at once on 2026-12-07) and drained
  # the Shopify bucket + DB IO for everyone (scan rail 504s).
  docker compose exec -T \
      -e SHOPIFY_ALLOW_PARALLEL=1 \
      -e SHOPIFY_API_RESERVE_POINTS="${SHOPIFY_PRICE_PUBLISH_RESERVE:-100}" \
      web timeout --kill-after=60 "${SHOPIFY_PRICE_PUBLISH_TIMEOUT_SEC:-3000}" \
      npx tsx scripts/reprice-shopify-fast.ts \
      --apply --only-drifted --skip-fresh-hours=0 \
      --drift-window-hours="${SHOPIFY_PRICE_PUBLISH_WINDOW_HOURS:-6}" \
      --limit=500000 --concurrency="${SHOPIFY_PRICE_PUBLISH_CONCURRENCY:-8}" --progress-every=500 \
    || echo "[$(date -Iseconds)] publish exit=$?"
  echo "[$(date -Iseconds)] publish end"
} >> "$LOG" 2>&1
