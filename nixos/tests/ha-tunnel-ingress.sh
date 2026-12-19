#!/usr/bin/env bash
# Asks the production cloudflared which ingress rule each URL meets.
# Usage: ha-tunnel-ingress.sh <cloudflared> <config> <hostname>
set -euo pipefail

cloudflared=$1
config=$2
host=$3
failed=0

"$cloudflared" tunnel --config "$config" ingress validate

rule() {
  "$cloudflared" tunnel --config "$config" ingress rule "https://$1" 2>&1 \
    | sed -n 's/^Matched rule #\([0-9]*\)$/\1/p'
}

expect() {
  local want=$1 url=$2 got
  got=$(rule "$url")
  if [ "$got" = "$want" ]; then
    echo "ok   rule #$got  $url"
  else
    echo "FAIL rule #${got:-?} (want #$want)  $url" >&2
    failed=1
  fi
}

# Rule 0 forwards to Home Assistant; rule 1 is the 404 catch-all.
for path in \
  /auth/authorize /auth/providers /auth/login_flow /auth/token \
  /.well-known/oauth-authorization-server /.well-known/oauth-protected-resource \
  /api/mcp/assist /frontend_latest/authorize.js /frontend_es5/authorize.js \
  /static/icons/favicon.ico /manifest.json; do
  expect 0 "$host$path"
done

for path in \
  / /api/ /api/states /api/services/light/turn_on /api/websocket /api/mcp \
  /api/mcp/assist/extra /api/webhook/x /config /lovelace /local/x \
  /hacsfiles/x /manifest.json.bak /xauth/ /static; do
  expect 1 "$host$path"
done

# Another hostname on the same tunnel reaches nothing.
expect 1 "other.invalid/auth/authorize"

exit "$failed"
