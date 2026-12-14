#!/bin/sh
# GOAT follow, run on the Mac that is logged in to goat.com: fresh cookies from Chrome, history read, book written on the server.
set -eu
here="$(cd "$(dirname "$0")/.." && pwd)"
cd "$here"
python3 scripts/goat-chrome-session.py >/dev/null
tmp="$(mktemp)"
trap 'rm -f "$tmp"' EXIT
node scripts/goat-read.cjs >"$tmp"
ssh resell-vps 'docker exec -i resell-web-1 sh -c "cd /app && npx tsx scripts/goat-apply.ts"' <"$tmp"
