# ha-tunnel-ingress: what the Cloudflare Tunnel lets through to Home Assistant.
#
# Runs the host's own cloudflared against the host's rendered tunnel config,
# offline, and checks each path lands on the rule it should: the connector's
# sign-in and MCP paths reach Home Assistant, the REST and WebSocket APIs and
# everything else get the 404. Dot segments (`/auth/../api/states`) match the
# allowed rule here; they stay harmless because aiohttp routes paths literally.
#
#   nix build --no-link -L .#checks.x86_64-linux.ha-tunnel-ingress
{
  pkgsSystem,
  host,
}:

let
  inherit (host) config;
  tunnel = config.homeServer.homeAssistantTunnel;
  unit = config.systemd.services.cloudflared-home-assistant;
  configFile = config.environment.etc."cloudflared/home-assistant.json".source;
in
assert tunnel != null;
assert unit.unitConfig.StartLimitIntervalSec == 0;
pkgsSystem.runCommand "ha-tunnel-ingress" { } ''
  ${pkgsSystem.bash}/bin/bash ${./ha-tunnel-ingress.sh} \
    ${pkgsSystem.cloudflared}/bin/cloudflared ${configFile} ${tunnel.hostname}
  touch $out
''
