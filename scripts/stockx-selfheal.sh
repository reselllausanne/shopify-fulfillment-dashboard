#!/bin/bash
# Keeps the StockX session of the buyer alive without a person. Runs on the HOST (systemd unit stockx-selfheal), not in
# a container: deploys recreate the containers, and this loop has to outlive them.
#
# Every 20 min: under 3 h of token left → a real renewal (8 s, the buyer keeps running). If StockX asks for a login →
# a login in a throwaway browser profile, then the new session is put in place. The buyer is paused only while the
# session is swapped, or for the whole login when the old token is already dead.
#
# The pause is a file that expires by itself (buyer.pause, 45 min, lib/stockxBuyer/ledger.ts). This script never removes
# or writes buyer.on: on 2026-12-28 it had removed it, a deploy cut it off before it was written back, and the buyer
# stayed off. Whoever switches the buyer off by hand stays obeyed.
#
# The three helpers run inside the web container and live on the host only: $H.
C=${STOCKX_SELFHEAL_CONTAINER:-resell-web-1}
D=${STOCKX_SELFHEAL_DATA:-/opt/resell/.data}
H=${STOCKX_SELFHEAL_HELPERS:-/root/galaxus-login}
PAUSE=$D/stockx-buyer/buyer.pause
LOG=$D/galaxus-selfheal.sup.log
EVERY_S=${STOCKX_SELFHEAL_EVERY_S:-1200}
RETRY_S=${STOCKX_SELFHEAL_RETRY_S:-300}
READY_TRIES=${STOCKX_SELFHEAL_READY_TRIES:-60}
READY_WAIT_S=${STOCKX_SELFHEAL_READY_WAIT_S:-10}

log() { echo "$(date -u +%FT%TZ) $*" >> "$LOG"; }

# The web container is up for 30 s at least. A deploy recreates it: wait for the new one (10 min at most).
ready() { docker exec "$C" true 2>/dev/null && [ "$(docker inspect -f '{{.State.StartedAt}}' "$C" | xargs -I{} date -u -d {} +%s)" -lt "$(( $(date -u +%s) - 30 ))" ]; }
wait_ready() { for _ in $(seq 1 "$READY_TRIES"); do ready && return 0; sleep "$READY_WAIT_S"; done; log "web container not ready"; return 1; }

# Hours of token left; "x" when it cannot be read (container just gone): not a reason to log in again.
left_h() {
  local h
  h=$(docker exec "$C" node -e '
const j=JSON.parse(require("fs").readFileSync("/app/.data/stockx-token-galaxus.json","utf8"));
const t=j.token||"";try{const e=JSON.parse(Buffer.from(t.split(".")[1].replace(/-/g,"+").replace(/_/g,"/"),"base64").toString()).exp*1000;console.log(Math.floor((e-Date.now())/3600000));}catch{console.log(-1)}' 2>/dev/null)
  [[ "$h" =~ ^-?[0-9]+$ ]] && echo "$h" || echo x
}

# run_helper <file> <error log>: copied in, run, removed. Fails when the container goes away meanwhile.
run_helper() {
  docker cp -q "$H/$1" "$C:/app/scripts/$1" 2>/dev/null || return 1
  docker exec -w /app "$C" sh -c "npx tsx scripts/$1 >> /app/.data/$2 2>&1; rm -f scripts/$1"
}

pause_buyer() {
  echo "$(date -u +%FT%TZ) reconnexion StockX" > "$PAUSE"
  for _ in $(seq 1 60); do docker exec "$C" sh -c 'ps -eo args | grep -q "[s]tockx-buyer.ts run"' 2>/dev/null || break; sleep 5; done
}
resume_buyer() { rm -f "$PAUSE"; }
trap resume_buyer EXIT
trap 'exit 1' INT TERM

# After a new login: a halt left by the dead session goes. A halt set by a person or by the card stays.
clear_session_halt() {
  local halt=$D/stockx-buyer/buyer.halt
  [ -f "$halt" ] || [ -f "$D/night-buyer.halt" ] || return 0
  grep -q "manual:" "$halt" 2>/dev/null && { log "halt set by a person: kept"; return 0; }
  grep -q '"active": true' "$D/stockx-buyer/card-alert.json" 2>/dev/null && { log "card alert active: halt kept"; return 0; }
  for _ in 1 2 3; do
    wait_ready && docker exec -w /app "$C" npx tsx scripts/stockx-buyer.ts resume >/dev/null 2>&1 && return 0
  done
  log "halt not cleared"
}

# One pass. 0: nothing to do or repaired; 1: to try again soon.
heal() {
  local h res n
  wait_ready || return 1
  h=$(left_h)
  [ "$h" = x ] && return 1
  [ "$h" -ge 3 ] && return 0
  log "token left ${h}h -> remint"
  run_helper _tmp162.ts galaxus-selfheal.err || { log "remint cut off"; return 1; }
  res=$(grep RESULT "$D/galaxus-selfheal.log" | tail -1)
  log "remint: $res"
  echo "$res" | grep -q REMINT_OK && return 0
  echo "$res" | grep -q auth0_session_dead || return 1

  log "login asked by StockX -> autonomous login"
  [ "$h" -lt 0 ] && pause_buyer
  rm -f "$D/galaxus-login.proven" "$D/galaxus-profile.proven"; rm -rf "$D/galaxus-login.lock"
  for n in 1 2 3 4 5 6; do
    wait_ready || continue
    # Still working on it: the pause starts again from now.
    [ -f "$PAUSE" ] && touch "$PAUSE"
    run_helper _tmp159.ts galaxus-login.err
    [ -f "$D/galaxus-login.proven" ] && break
  done
  if [ ! -f "$D/galaxus-login.proven" ]; then
    log "autonomous login FAILED after 6 runs (see galaxus-login.log)"
    resume_buyer
    return 1
  fi
  pause_buyer
  for n in 1 2 3; do
    wait_ready || continue
    touch "$PAUSE"
    run_helper _tmp161.ts galaxus-activate.err
    h=$(left_h)
    [ "$h" != x ] && [ "$h" -ge 3 ] && break
  done
  log "login+activate done, token left ${h}h"
  clear_session_halt
  resume_buyer
  [ "$h" != x ] && [ "$h" -ge 3 ]
}

if [ "${1:-}" = "--once" ]; then heal; exit $?; fi
log "selfheal start"
while true; do
  if heal; then sleep "$EVERY_S"; else sleep "$RETRY_S"; fi
done
