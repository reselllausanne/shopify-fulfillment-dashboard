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
export NEXT_TELEMETRY_DISABLED=1
case "$MODE" in
  build) exec npx next build ;;
  start) exec npx next start -p "$PORT" ;;
  *) echo "usage: $0 build|start [port]" >&2; exit 1 ;;
esac
