#!/usr/bin/env bash
# Dump Galaxus master+specs snapshot tables to CSV via Postgres COPY (fast, flat memory).
# Usage: bash scripts/dump-galaxus-master-specs-snapshot-csv.sh /path/to/outdir
#
# Headers MUST match MASTER_CSV_HEADERS / SPECS_CSV_HEADERS — bare expressions with
# HEADER true produce coalesce,?column? and Galaxus rejects the file.
set -euo pipefail

OUT_DIR="${1:?outdir required}"
mkdir -p "$OUT_DIR"

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

# Load DB URLs without sourcing the whole .env (unquoted values break `source`).
DATABASE_URL="$(grep -E '^DATABASE_URL=' .env | head -1 | cut -d= -f2- | sed 's/\r$//' | sed 's/^"//;s/"$//')"
DIRECT_URL="$(grep -E '^DIRECT_URL=' .env | head -1 | cut -d= -f2- | sed 's/\r$//' | sed 's/^"//;s/"$//' || true)"
URL="${DIRECT_URL:-$DATABASE_URL}"
if [[ -z "$URL" ]]; then
  echo "FATAL: DATABASE_URL/DIRECT_URL missing" >&2
  exit 1
fi

NETWORK="${GALAXUS_COPY_DOCKER_NETWORK:-resell_default}"
PSQL_IMAGE="${GALAXUS_COPY_PSQL_IMAGE:-postgres:16-alpine}"

# Hard-removed suppliers (galaxus/exports/hardRemovedSuppliers.ts) must never reach the CSV,
# even if the snapshot still holds old rows (rebuild failed / not yet run). Keep in sync.
# Override: GALAXUS_HARD_REMOVED_REGEX='^$' to disable.
HARD_REMOVED_RE="${GALAXUS_HARD_REMOVED_REGEX:-^(ALT|HAW|EXL|VEN|WRK|FAN|BAE|BWZ)_}"

# Galaxus refuses WebP pictures. This file is the one Galaxus receives every day, so the rule of
# galaxus/images/feedJpeg.ts (toGalaxusJpegUrl) is applied here too, in SQL. Keep both in sync:
# galaxus/images/feedJpegDump.test.ts fails when they differ.
FEED_IMAGE_BASE_URL="$(grep -E '^NEXT_PUBLIC_BASE_URL=' .env | head -1 | cut -d= -f2- | tr -d '"\r' | sed 's:/*$::' || true)"
[[ "$FEED_IMAGE_BASE_URL" == https://* ]] || FEED_IMAGE_BASE_URL="https://solution.resell-lausanne.ch"
jpeg_sql() {
  local col="\"rowJson\"->>'$1'"
  local tradeinn='^https://www[.]tradeinn[.]com/f/([0-9]{1,10})/([0-9]{1,12})/([0-9]{1,12}(_[0-9]{1,3})?)[.]webp$'
  local twin='^(https://(images-[0-9][.]cdn[.]hhv[.]de|www[.]gigasport[.]ch|www[.]kastner-oehler[.]ch|titoloshop[.]com|static[.]ftshp[.]digital)/[^?#]*)[.]webp($|[?])'
  printf '%s' "regexp_replace(regexp_replace($col, '$tradeinn', '$FEED_IMAGE_BASE_URL/api/feed-image/tradeinn/\\1/\\2/\\3.jpg', 'i'), '$twin', '\\1.jpg\\3', 'i')"
}

echo "[dump-master-specs-csv] out=$OUT_DIR network=$NETWORK hard_removed_re=$HARD_REMOVED_RE"

# One line per product, in the order of the table: sorting by key made Postgres follow the index, one disk read per
# product (55 minutes on 29.12.2026). The properties stay sorted, a product's lines together, but from a plain reading.
docker run --rm --network "$NETWORK" -v "$OUT_DIR:/out" "$PSQL_IMAGE" \
  psql "$URL" -v ON_ERROR_STOP=1 \
  -c "SET statement_timeout=0" \
  -c "\\copy (
    SELECT
      COALESCE(\"rowJson\"->>'ProviderKey', \"providerKey\") AS \"ProviderKey\",
      \"rowJson\"->>'Gtin' AS \"Gtin\",
      \"rowJson\"->>'ManufacturerKey' AS \"ManufacturerKey\",
      \"rowJson\"->>'BrandName' AS \"BrandName\",
      \"rowJson\"->>'ProductCategory' AS \"ProductCategory\",
      \"rowJson\"->>'ProductTitle_de' AS \"ProductTitle_de\",
      \"rowJson\"->>'ProductTitle_en' AS \"ProductTitle_en\",
      \"rowJson\"->>'ProductTitle_ch' AS \"ProductTitle_ch\",
      \"rowJson\"->>'VariantName' AS \"VariantName\",
      \"rowJson\"->>'LongDescription_de' AS \"LongDescription_de\",
      $(jpeg_sql MainImageUrl) AS \"MainImageUrl\",
      $(jpeg_sql ImageUrl_1) AS \"ImageUrl_1\",
      $(jpeg_sql ImageUrl_2) AS \"ImageUrl_2\"
    FROM \"GalaxusFeedMasterSnapshot\"
    WHERE \"providerKey\" !~ '$HARD_REMOVED_RE'
  ) TO '/out/ProductData_resell_lausanne.csv' WITH (FORMAT csv, HEADER true)"

docker run --rm --network "$NETWORK" -v "$OUT_DIR:/out" "$PSQL_IMAGE" \
  psql "$URL" -v ON_ERROR_STOP=1 \
  -c "SET statement_timeout=0" \
  -c "BEGIN" \
  -c "SET LOCAL work_mem='256MB'" \
  -c "SET LOCAL enable_indexscan=off" \
  -c "\\copy (
    SELECT
      COALESCE(\"rowJson\"->>'ProviderKey', \"providerKey\") AS \"ProviderKey\",
      COALESCE(\"rowJson\"->>'SpecificationKey', \"specificationKey\") AS \"SpecificationKey\",
      COALESCE(\"rowJson\"->>'SpecificationValue', '') AS \"SpecificationValue\"
    FROM \"GalaxusFeedSpecsSnapshot\"
    WHERE \"providerKey\" !~ '$HARD_REMOVED_RE'
    ORDER BY \"providerKey\", \"specificationKey\"
  ) TO '/out/SpecificationData_resell_lausanne.csv' WITH (FORMAT csv, HEADER true)" \
  -c "COMMIT"

# Sanity: Galaxus requires real header names (not coalesce/?column?).
head -1 "$OUT_DIR/ProductData_resell_lausanne.csv" | grep -q '^ProviderKey,' \
  || { echo "FATAL: master CSV header invalid: $(head -1 "$OUT_DIR/ProductData_resell_lausanne.csv")" >&2; exit 4; }
head -1 "$OUT_DIR/SpecificationData_resell_lausanne.csv" | grep -q '^ProviderKey,' \
  || { echo "FATAL: specs CSV header invalid: $(head -1 "$OUT_DIR/SpecificationData_resell_lausanne.csv")" >&2; exit 4; }

# Refuse half-wiped snap dumps (rebuild deleteMany then crash left ~300k master).
master_lines="$(wc -l < "$OUT_DIR/ProductData_resell_lausanne.csv" | tr -d ' ')"
specs_lines="$(wc -l < "$OUT_DIR/SpecificationData_resell_lausanne.csv" | tr -d ' ')"
min_master="${GALAXUS_MASTER_DUMP_MIN_LINES:-1500000}"
min_specs="${GALAXUS_SPECS_DUMP_MIN_LINES:-5000000}"
if (( master_lines < min_master || specs_lines < min_specs )); then
  echo "FATAL: dump too small master_lines=$master_lines specs_lines=$specs_lines (min $min_master / $min_specs) — snap tables likely wiped mid-rebuild" >&2
  exit 5
fi

ls -lah "$OUT_DIR"
wc -l "$OUT_DIR"/ProductData_resell_lausanne.csv "$OUT_DIR"/SpecificationData_resell_lausanne.csv
echo "[dump-master-specs-csv] done"
