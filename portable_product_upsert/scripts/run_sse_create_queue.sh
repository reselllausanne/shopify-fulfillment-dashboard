#!/usr/bin/env bash
# Shopify create queue from the SSE DB buffer.
#
# Safe to cron often (hourly). flock skips overlap. No local create counter —
# main_from_db.py probes Shopify and stops only when Shopify returns the
# daily variant-create limit (cooldown marker then makes later ticks no-op
# until the wait expires).
set -u
ROOT="/opt/shopify-automation"
LOCK="/tmp/sse_create_queue.lock"
LOG="${ROOT}/logs/sse_create_queue.log"
PYTHON="${ROOT}/venv/bin/python3"
if [[ ! -x "${PYTHON}" ]]; then PYTHON="$(command -v python3)"; fi
[[ -f "${ROOT}/.env.sse" ]] && set -a && source "${ROOT}/.env.sse" && set +a
API="${KICKDB_BUFFER_BASE:-${RESELL_API_BASE:-http://127.0.0.1:3002}}"
# Product creates are the heaviest Shopify writes — keep reserve + smaller bursts.
export SHOPIFY_API_RESERVE_POINTS="${SHOPIFY_CREATE_API_RESERVE_POINTS:-1200}"
CREATE_LIMIT="${SSE_CREATE_QUEUE_LIMIT:-80}"

mkdir -p "${ROOT}/logs"
exec 9>"${LOCK}"
flock -n 9 || exit 0

cd "${ROOT}"
{
  echo "=== $(date -Is) create queue run reserve=${SHOPIFY_API_RESERVE_POINTS} limit=${CREATE_LIMIT} ==="
  # Hard cap: a stuck Shopify socket once held this flock for 9 days.
  timeout --kill-after=60 "${SSE_CREATE_QUEUE_TIMEOUT_SEC:-10800}" \
    "${PYTHON}" main_from_db.py --db-api "${API}" --status untracked --limit "${CREATE_LIMIT}"
  echo "=== exit=$? ==="
} >> "${LOG}" 2>&1
