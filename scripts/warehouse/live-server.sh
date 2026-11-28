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
# Online identification of a scanned code our tables do not know (KickDB, brand page via Google). Opt-in: only
# these keys are read, by name, from the file WAREHOUSE_CATALOG_ENV_FILE points to (or already exported); nothing
# else from that file reaches the server and nothing is copied into the repo. Without them the scan still works
# on the warehouse tables and says the online search was unavailable.
if [ -n "${WAREHOUSE_CATALOG_ENV_FILE:-}" ]; then
  [ -r "$WAREHOUSE_CATALOG_ENV_FILE" ] || { echo "Refus: WAREHOUSE_CATALOG_ENV_FILE illisible" >&2; exit 1; }
  for k in KICKDB_API_KEY KICKDB_API_BASE_URL SERPAPI_KEY; do
    v="$(grep -E "^${k}=" "$WAREHOUSE_CATALOG_ENV_FILE" | tail -1 | cut -d= -f2- | sed -e "s/^[\"']//" -e "s/[\"']\$//")"
    if [ -n "$v" ]; then export "$k=$v"; fi
  done
fi
for k in KICKDB_API_KEY SERPAPI_KEY; do
  if [ -n "${!k:-}" ]; then echo "recherche en ligne : $k présent"; else echo "recherche en ligne : $k absent"; fi
done
export NEXT_TELEMETRY_DISABLED=1
case "$MODE" in
  build) exec npx next build ;;
  start) exec npx next start -p "$PORT" ;;
  *) echo "usage: $0 build|start [port]" >&2; exit 1 ;;
esac
