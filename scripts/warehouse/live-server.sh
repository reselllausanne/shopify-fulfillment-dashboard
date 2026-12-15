#!/usr/bin/env bash
# Production-mode server on the EMPTY live-test database (warehouse_live): real pairs, no demo data.
# Needs a build first:  scripts/warehouse/live-server.sh build   then   scripts/warehouse/live-server.sh start [port]
# Never reads a production .env; refuses any non-local database.
set -euo pipefail
cd "$(dirname "$0")/../.."
MODE="${1:-start}"
PORT="${2:-3112}"
DB_URL="$(WAREHOUSE_PG_DB=warehouse_live scripts/warehouse/dev-db.sh url)"
case "$DB_URL" in *@127.0.0.1:*|*@localhost:*) ;; *) echo "Refus: base non locale" >&2; exit 1;; esac
export DATABASE_URL="$DB_URL" DIRECT_URL="$DB_URL"
export JWT_SECRET="local-warehouse-live-secret" ADMIN_PASSWORD="admin-local" LOGISTICS_PASSWORD="logistics-local"
export WAREHOUSE_MODULE_ENABLED="true" WAREHOUSE_WRITES_ENABLED="true" WAREHOUSE_PARTNER_ALLOWLIST="*"
export WAREHOUSE_LABEL_JOURNAL_DIR="${WAREHOUSE_LABEL_JOURNAL_DIR:-$HOME/.cache/resell-warehouse-journal-live}"
# This server runs on the Mac the label printer is plugged into: it may hand label PDFs to its CUPS queues
# (printers of adapter CUPS_LOCAL), exactly like the packing-station auto-print. Never set this on a VPS.
export LOCAL_STATION=1
# Nobody types a password on the warehouse Macs: every request is staff (app/lib/openAccess.ts, local database only).
export LOCAL_OPEN_ACCESS_ROLE="${LOCAL_OPEN_ACCESS_ROLE:-admin}"
export PORT="$PORT"
export BARCODES_GG_ORIGIN="http://localhost:${PORT}"
# Market price reference ("Mes prix" screen): the supplier offers (StockX and others) are in the MAIN database, not in
# this local one. It is read from there READ ONLY (lib/warehouseMarketSource.ts: one SELECT on SupplierVariant, a
# session that refuses writes). WAREHOUSE_MARKET_DATABASE_URL overrides it, "none" disables it.
MAIN_ENV_FOR_MARKET="$(cd "$(git rev-parse --git-common-dir)/.." && pwd)/.env"
if [ "${WAREHOUSE_MARKET_DATABASE_URL:-}" = "none" ]; then
  unset WAREHOUSE_MARKET_DATABASE_URL
elif [ -z "${WAREHOUSE_MARKET_DATABASE_URL:-}" ] && [ -r "$MAIN_ENV_FOR_MARKET" ]; then
  # DIRECT_URL (session mode), never DATABASE_URL (transaction pooler): a read-only session opened through the
  # transaction pooler is handed to the production app afterwards and its writes fail ("read-only transaction").
  mv_url="$(grep -E "^DIRECT_URL=" "$MAIN_ENV_FOR_MARKET" | tail -1 | cut -d= -f2- | sed -e "s/^[\"']//" -e "s/[\"']\$//" || true)"
  if [ -n "$mv_url" ]; then export WAREHOUSE_MARKET_DATABASE_URL="$mv_url"; fi
fi
# Orders and StockX tracking (parcel numbers, delivered, cancelled) are written in the MAIN database by the VPS (hourly
# StockX cron, EDI, Decathlon). This server copies what changed there into the local database every 10 minutes, READ
# ONLY on the main side (lib/localChannelMirror.ts). WAREHOUSE_CHANNEL_MIRROR_URL overrides it, "none" disables it.
if [ "${WAREHOUSE_CHANNEL_MIRROR_URL:-}" = "none" ]; then
  unset WAREHOUSE_CHANNEL_MIRROR_URL
elif [ -z "${WAREHOUSE_CHANNEL_MIRROR_URL:-}" ] && [ -n "${WAREHOUSE_MARKET_DATABASE_URL:-}" ]; then
  export WAREHOUSE_CHANNEL_MIRROR_URL="$WAREHOUSE_MARKET_DATABASE_URL"
fi
# The real shop token is read below for the shop barcode lookup: this server never writes to the shop.
export SHOPIFY_READ_ONLY=1
# Sizes of a scanned code come from StockX's own catalogue through pckt.sh (the barcode's own EU/UK/US), never a conversion.
export STX_DATA_SOURCE="${STX_DATA_SOURCE:-pckt}"
# Online identification of a scanned code our tables do not know (lib/warehouseGtinLookup.ts): StockX catalogue via
# pckt.sh, Barcodes.gg, the shop barcode, Google (SerpAPI) + brand page. The subscriptions those calls need are read BY NAME from the
# main checkout's .env (override with WAREHOUSE_CATALOG_ENV_FILE, "none" to disable). Nothing else from that file
# reaches this server (never its database, passwords, mail, carrier, SFTP or marketplace keys) and nothing is copied
# into the repo.
CATALOG_KEYS="PCKT_API_KEY PCKT_API_BASE_URL PCKT_MARKET PCKT_RPS BARCODES_GG_API_KEY KICKDB_API_KEY KICKDB_API_BASE_URL KICKDB_API_KEY_HEADER KICKDB_API_KEY_PREFIX SERPAPI_KEY SHOP_NAME_SHOPIFY API_VERSION_SHOPIFY ACCESS_TOKEN_SHOPIFY SHOPIFY_ADMIN_ACCESS_TOKEN GOOGLE_ADS_CLIENT_ID GOOGLE_ADS_CLIENT_SECRET"
MAIN_ENV="$(cd "$(git rev-parse --git-common-dir)/.." && pwd)/.env"
CATALOG_ENV_FILE="${WAREHOUSE_CATALOG_ENV_FILE:-$MAIN_ENV}"
if [ "$CATALOG_ENV_FILE" != "none" ] && [ -r "$CATALOG_ENV_FILE" ]; then
  for k in $CATALOG_KEYS; do
    v="$(grep -E "^${k}=" "$CATALOG_ENV_FILE" | tail -1 | cut -d= -f2- | sed -e "s/^[\"']//" -e "s/[\"']\$//" || true)"
    if [ -n "$v" ]; then export "$k=$v"; fi
  done
fi
for k in PCKT_API_KEY BARCODES_GG_API_KEY KICKDB_API_KEY SERPAPI_KEY ACCESS_TOKEN_SHOPIFY; do
  if [ -n "${!k:-}" ]; then echo "recherche en ligne : $k présent"; else echo "recherche en ligne : $k absent"; fi
done
export NEXT_TELEMETRY_DISABLED=1
export NEXT_DIST_DIR=".next-live"  # own build dir: a `next dev` on this checkout rewrites .next and kills the build
case "$MODE" in
  build) exec npx next build ;;
  # WAREHOUSE_HOST=127.0.0.1 keeps the site off the wifi (default: reachable from the other devices).
  start) exec npx next start -p "$PORT" ${WAREHOUSE_HOST:+-H "$WAREHOUSE_HOST"} ;;
  *) echo "usage: $0 build|start [port]" >&2; exit 1 ;;
esac
