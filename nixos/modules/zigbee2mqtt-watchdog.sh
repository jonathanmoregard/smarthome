#!/usr/bin/env bash
# Restart Zigbee2MQTT when the bridge is not actually online.
#
# systemd sees only that the process exists (Type=simple: "active" means
# "execed"). The bridge's availability topic is retained and backed by an MQTT
# will, so the broker flips it to offline when Zigbee2MQTT dies or its
# connection drops; "online" proves the broker link, not that the radio passes
# traffic. Beyond Restart=always, this restarts a unit left failed and a
# Zigbee2MQTT still running with its broker connection dead or wedged.
#
# It stands down when something else owns the unit: a deploy in progress, the
# broker down, the coordinator absent (the device unit brings the service back
# when it returns), the unit stopped (inactive, not failed: somebody's decision,
# given Restart=always), or a transition under way. It acts only on a failure
# seen on two consecutive ticks, then holds a cooldown.

set -euo pipefail
umask 077

state_dir=${STATE_DIRECTORY:-/var/lib/zigbee2mqtt-watchdog}
unit=${WATCHDOG_UNIT:-zigbee2mqtt.service}
broker_unit=${WATCHDOG_BROKER_UNIT:-mosquitto.service}
deploy_unit=${WATCHDOG_DEPLOY_UNIT:-system-deploy.service}
device_unit=${WATCHDOG_DEVICE_UNIT:-}
broker_host=${WATCHDOG_BROKER_HOST:-127.0.0.1}
broker_port=${WATCHDOG_BROKER_PORT:-1883}
topic=${WATCHDOG_TOPIC:-zigbee2mqtt/bridge/state}
probe_seconds=${WATCHDOG_PROBE_SECONDS:-5}
needed_failures=${WATCHDOG_NEEDED_FAILURES:-2}
cooldown_seconds=${WATCHDOG_COOLDOWN_SECONDS:-600}

counter_file=$state_dir/consecutive-failures
stamp_file=$state_dir/last-restart

say() { printf 'zigbee2mqtt-watchdog: %s\n' "$*"; }

mkdir -p "$state_dir"

read_number() {
  local file=$1 value=0
  if [ -s "$file" ]; then
    value=$(cat "$file")
    [[ "$value" =~ ^[0-9]+$ ]] || value=0
  fi
  printf '%s' "$value"
}

# A skip is not a success: it means this tick had no opinion, so the failure
# streak is cleared rather than carried across a period the watchdog was blind.
skip() {
  say "$1"
  printf '0' > "$counter_file"
  exit 0
}

active() { systemctl is-active --quiet -- "$1"; }
state_of() { systemctl show --property=ActiveState --value -- "$1"; }

# system-deploy.service is Type=oneshot with no RemainAfterExit, so while it
# runs it is "activating" and is-active exits non-zero. Only a settled inactive
# or failed means no deploy is in flight.
case "$(state_of "$deploy_unit")" in
  inactive | failed) ;;
  *) skip 'a deploy is in progress; standing down' ;;
esac
active "$broker_unit" || skip "$broker_unit is not active; nothing to judge"
if [ -n "$device_unit" ]; then
  active "$device_unit" ||
    skip 'the coordinator is not present; its device unit restarts the service when it returns'
fi

unit_state=$(state_of "$unit")
case "$unit_state" in
  inactive)
    skip 'the unit is stopped rather than broken; leaving it alone' ;;
  activating | deactivating | reloading)
    skip "the unit is $unit_state; letting it settle" ;;
esac

healthy=0
reason=
if [ "$unit_state" = failed ]; then
  reason='the unit is failed'
else
  # The retained value is what is wanted: a healthy bridge publishes nothing for
  # hours, and the broker's will keeps it true when Zigbee2MQTT dies.
  payload=$(timeout --signal=KILL "$((probe_seconds + 5))s" \
    mosquitto_sub -h "$broker_host" -p "$broker_port" -t "$topic" \
    -C 1 -W "$probe_seconds" 2>/dev/null || true)
  case "$payload" in
    *online*) healthy=1 ;;
    '') reason="no value published on $topic" ;;
    *) reason="$topic reports ${payload//[$'\n\r']/ }" ;;
  esac
fi

if [ "$healthy" = 1 ]; then
  printf '0' > "$counter_file"
  exit 0
fi

failures=$(( $(read_number "$counter_file") + 1 ))
printf '%s' "$failures" > "$counter_file"

if [ "$failures" -lt "$needed_failures" ]; then
  say "$reason; waiting for one more tick before acting ($failures/$needed_failures)"
  exit 0
fi

now=$(date +%s)
last=$(read_number "$stamp_file")
if [ "$last" -gt 0 ] && [ "$((now - last))" -lt "$cooldown_seconds" ]; then
  say "$reason; last restart was $((now - last))s ago, holding off until ${cooldown_seconds}s"
  exit 0
fi

say "$reason after $failures consecutive checks; restarting $unit"
# reset-failed first: a unit parked by its start-limit refuses a restart.
systemctl reset-failed -- "$unit" || true
printf '%s' "$now" > "$stamp_file"
printf '0' > "$counter_file"
systemctl restart -- "$unit"
say "restart of $unit requested"
