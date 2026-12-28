#!/bin/bash
# Runs stockx-selfheal.sh against a fake `docker` (Linux: GNU date). Usage: bash scripts/stockx-selfheal.test.sh
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
FAILED=0
check() { if eval "$2"; then echo "ok   $1"; else echo "FAIL $1"; FAILED=1; fi; }

setup() {
  T=$(mktemp -d); mkdir -p "$T/bin" "$T/data/stockx-buyer" "$T/helpers"
  touch "$T/data/stockx-buyer/buyer.on"
  echo 12 > "$T/hours"; echo REMINT_OK > "$T/remint"; echo ok > "$T/login"; : > "$T/calls"
  cat > "$T/bin/docker" <<'FAKE'
#!/bin/bash
echo "$*" >> "$T/calls"
paused() { [ -f "$T/data/stockx-buyer/buyer.pause" ] && echo paused || echo running; }
case "$*" in
  inspect*) echo "2026-01-01T00:00:00Z" ;;
  "exec "*" true") [ ! -f "$T/gone" ] ;;
  cp*) [ ! -f "$T/gone" ] ;;
  *"node -e"*) cat "$T/hours" ;;
  *"tockx-buyer.ts run"*) exit 1 ;;
  *"stockx-buyer.ts resume"*) rm -f "$T/data/stockx-buyer/buyer.halt" ;;
  *_tmp162*) echo "RESULT idx1 $(cat "$T/remint")" >> "$T/data/galaxus-selfheal.log"; grep -q REMINT_OK "$T/remint" && echo 12 > "$T/hours"; exit 0 ;;
  *_tmp159*) echo "login while $(paused)" >> "$T/seen"; [ -f "$T/kill" ] && { rm "$T/kill"; kill -TERM "$PPID"; exit 1; }
             [ "$(cat "$T/login")" = ok ] && touch "$T/data/galaxus-login.proven"; exit 0 ;;
  *_tmp161*) echo "swap while $(paused)" >> "$T/seen"; echo 12 > "$T/hours" ;;
esac
FAKE
  chmod +x "$T/bin/docker"
}
run() { T="$T" PATH="$T/bin:$PATH" STOCKX_SELFHEAL_DATA="$T/data" STOCKX_SELFHEAL_HELPERS="$T/helpers" STOCKX_SELFHEAL_READY_TRIES=2 STOCKX_SELFHEAL_READY_WAIT_S=0 timeout 20 bash "$HERE/stockx-selfheal.sh" --once; RC=$?; }
B() { echo "$T/data/stockx-buyer/$1"; }

setup; run
check "enough token left: nothing done" '[ $RC = 0 ] && ! grep -q _tmp "$T/calls"'

setup; echo 2 > "$T/hours"; run
check "2 h left: renewed, the buyer is not paused, no login" '[ $RC = 0 ] && grep -q _tmp162 "$T/calls" && [ ! -f "$T/seen" ]'

setup; echo 2 > "$T/hours"; echo auth0_session_dead_login_wall > "$T/remint"; run
check "login asked with a token still good: the buyer runs during the login, is paused for the swap" '[ $RC = 0 ] && [ "$(cat "$T/seen")" = "$(printf "login while running\nswap while paused")" ]'
check "the switch is untouched and the pause is gone" '[ -f "$(B buyer.on)" ] && [ ! -f "$(B buyer.pause)" ]'

setup; echo -1 > "$T/hours"; echo auth0_session_dead_login_wall > "$T/remint"; run
check "token dead: paused during the login too" 'grep -q "login while paused" "$T/seen" && [ ! -f "$(B buyer.pause)" ]'

setup; echo -1 > "$T/hours"; echo auth0_session_dead_login_wall > "$T/remint"; echo no > "$T/login"; run
check "login failed: the buyer is given back, another try soon" '[ $RC = 1 ] && [ -f "$(B buyer.on)" ] && [ ! -f "$(B buyer.pause)" ]'

setup; echo -1 > "$T/hours"; echo auth0_session_dead_login_wall > "$T/remint"; touch "$T/kill"; run
check "2026-12-28: stopped in the middle of a login, the buyer is still switched on and not paused" '[ $RC != 0 ] && [ -f "$(B buyer.on)" ] && [ ! -f "$(B buyer.pause)" ]'

setup; touch "$T/gone"; echo -1 > "$T/hours"; run
check "container gone (deploy): nothing is tried, nothing is switched off" '[ $RC = 1 ] && [ -f "$(B buyer.on)" ] && ! grep -q _tmp "$T/calls"'

setup; rm "$T/data/stockx-buyer/buyer.on"; echo -1 > "$T/hours"; echo auth0_session_dead_login_wall > "$T/remint"; run
check "switched off by a person: stays off" '[ $RC = 0 ] && [ ! -f "$(B buyer.on)" ] && ! grep -q "stockx-buyer.ts start" "$T/calls"'

setup; echo "x manual: stop" > "$(B buyer.halt)"; echo -1 > "$T/hours"; echo auth0_session_dead_login_wall > "$T/remint"; run
check "a halt set by a person stays" '[ -f "$(B buyer.halt)" ]'
setup; echo "x session dead" > "$(B buyer.halt)"; echo -1 > "$T/hours"; echo auth0_session_dead_login_wall > "$T/remint"; run
check "a halt left by the dead session goes" '[ ! -f "$(B buyer.halt)" ]'
exit $FAILED
