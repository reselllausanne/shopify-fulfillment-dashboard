#!/bin/sh
set -e

export DISPLAY="${DISPLAY:-:99}"
if [ "${PLAYWRIGHT_USE_XVFB:-1}" = "1" ]; then
  Xvfb "${DISPLAY}" -screen 0 1280x720x24 >/tmp/xvfb.log 2>&1 &
fi

if [ "${PLAYWRIGHT_ENABLE_REMOTE_DESKTOP:-0}" = "1" ]; then
  fluxbox >/tmp/fluxbox.log 2>&1 &
  x11vnc -display "${DISPLAY}" -forever -shared -rfbport 5900 -passwd "${VNC_PASSWORD:-1234}" >/tmp/x11vnc.log 2>&1 &
  websockify --web=/usr/share/novnc 6080 localhost:5900 >/tmp/novnc.log 2>&1 &
fi

# Vacation warm Chromium (CDP 9222/9223). Remint attaches instead of cold Turnstile launch.
# Web container only ($# = 0 -> npm start): the 13 workers share this entrypoint and each one
# used to start its own pair of headed Chromiums on the same profile dirs (2026-12-07: 336
# chrome processes, ~12 GB RSS, profile lock fights with the buyer).
# Set STOCKX_WARM_DAEMON=0 to disable (interactive login / debugging).
if [ $# -eq 0 ] && [ "${STOCKX_WARM_DAEMON:-1}" = "1" ] && [ "${PLAYWRIGHT_USE_XVFB:-1}" = "1" ]; then
  # Supervised: the daemon exits (process.exit(1)) when Chromium dies; without a relaunch the hourly remint falls
  # back to a cold Chromium that Cloudflare Turnstile blocks (2026-12-09 22:00 → whole night without a token).
  (
    sleep 8
    while true; do
      echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] warm-daemon start" >>/tmp/stockx-warm-daemon.log
      # Accounts from STOCKX_ACCOUNTS (default: galaxus only, see lib/stockxAccounts.ts).
      npx tsx scripts/stockx-warm-daemon.ts >>/tmp/stockx-warm-daemon.log 2>&1 || true
      echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] warm-daemon exited, relaunch in 60s" >>/tmp/stockx-warm-daemon.log
      sleep 60
    done
  ) &
fi

# The legacy Galaxus night-buyer loop (night-buyer.on, scripts/galaxus-night-buyer.ts, UNTIL
# 2026-11-05 hard-coded, no spend cap / live gate / ledger) was removed on 2026-12-07: the unified
# buyer below is the only purchase loop.

# Unified StockX buyer (Shopify + Galaxus): runs while .data/stockx-buyer/buyer.on exists.
# Kill switch = delete it. Halt file .data/stockx-buyer/buyer.halt pauses it. See docs/STOCKX-BUYER.md.
# Web container only ($# = 0 -> npm start). Workers share /app/.data: a loop per worker = lock fight + CPU churn + random Chrome host.
if [ $# -eq 0 ] && [ -f /app/.data/stockx-buyer/buyer.on ]; then
  (
    sleep 45
    while [ -f /app/.data/stockx-buyer/buyer.on ]; do
      # Optional run config that survives deploys (since/until/skip list/proxy file). Lives in the data volume.
      if [ -f /app/.data/stockx-buyer/buyer.env ]; then set -a; . /app/.data/stockx-buyer/buyer.env; set +a; fi
      STOCKX_PROXY_PIN="${STOCKX_PROXY_PIN:-1}" \
      STOCKX_BROWSER_PROXY_MODE="${STOCKX_BROWSER_PROXY_MODE:-on_fail}" \
      STOCKX_PROXY_FILE="${STOCKX_PROXY_FILE:-/app/.data/lemonprime-ch-sticky.txt}" \
      DISPLAY="${DISPLAY:-:99}" \
      npx tsx scripts/stockx-buyer.ts run >>/app/.data/stockx-buyer.log 2>&1
      sleep 20
    done
  ) &
fi

# Buyer heartbeat. The buyer process rewrites buyer.heartbeat every minute.
# If that file is older than 10 min while buyer.on exists, push once.
if [ $# -eq 0 ]; then
  (
    sleep 180
    while true; do
      if [ -f /app/.data/stockx-buyer/buyer.env ]; then
        set -a
        # shellcheck disable=SC1091
        . /app/.data/stockx-buyer/buyer.env
        set +a
      fi
      hb=/app/.data/stockx-buyer/buyer.heartbeat
      on=/app/.data/stockx-buyer/buyer.on
      stamp=/app/.data/stockx-buyer/ntfy-heartbeat.sent
      if [ -n "${NTFY_TOPIC:-}" ] && [ -f "$on" ] && [ -f "$hb" ]; then
        now=$(date +%s)
        mtime=$(stat -c %Y "$hb" 2>/dev/null || echo "$now")
        age=$((now - mtime))
        if [ "$age" -gt 600 ]; then
          if [ ! -f "$stamp" ]; then
            server=${NTFY_SERVER:-https://ntfy.sh}
            server=${server%/}
            curl -fsS -m 10 \
              -H "Title: Buyer arrete" \
              -H "Priority: default" \
              -H "Tags: warning" \
              -d "Pas de heartbeat depuis ${age}s" \
              "$server/$NTFY_TOPIC" >/dev/null 2>&1 || true
            echo "$now" > "$stamp"
          fi
        else
          rm -f "$stamp"
        fi
      fi
      sleep 60
    done
  ) &
fi

# StockX promo codes from the OTP Gmail box. Web container only. Does not touch buyer Chrome.
if [ $# -eq 0 ]; then
  (
    sleep 20
    while true; do
      if [ -z "${STOCKX_OTP_IMAP_USER:-}" ] && [ -f /app/.data/stockx-buyer/buyer.env ]; then
        set -a
        # shellcheck disable=SC1091
        . /app/.data/stockx-buyer/buyer.env
        set +a
      fi
      npx tsx scripts/stockx-promo-scan.ts >>/app/.data/stockx-promo-scan.log 2>&1 || true
      sleep "${STOCKX_PROMO_SCAN_INTERVAL_SEC:-1800}"
    done
  ) &
fi

if [ $# -gt 0 ]; then
  exec "$@"
else
  exec npm start
fi
