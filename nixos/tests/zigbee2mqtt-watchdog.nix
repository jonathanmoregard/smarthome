# Contract for the Zigbee2MQTT watchdog, against stubbed systemctl and
# mosquitto_sub. No VM: its Zigbee radio would be a null character device, so
# the bridge would never come online.
{ pkgs, script, driver }:

pkgs.runCommand "zigbee2mqtt-watchdog-contract"
{
  nativeBuildInputs = [ pkgs.bash pkgs.coreutils ];
}
''
  # Not piped into tee: a pipeline reports tee's status, so every failing
  # check would pass.
  if bash ${driver} ${script} > "$out"; then
    cat "$out"
  else
    cat "$out"
    exit 1
  fi
''
