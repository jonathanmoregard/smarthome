# ha-tailscale-proxy: local-only Home Assistant accounts over the tailnet,
# and still not over the Cloudflare Tunnel.
#
# Tailscale Serve and cloudflared both reach Home Assistant from loopback with
# the client's address in X-Forwarded-For, and Home Assistant does not count a
# tailnet 100.x address as local. The tailnet proxy sits between Serve and
# Home Assistant and replaces that header with 127.0.0.1. This runs the real
# module and the real Home Assistant, creates a local-only resident, and signs
# it in both ways, as each proxy delivers the request:
#
#   1. to the port Tailscale Serve targets in production, with the device's
#      100.x address: admitted, for the login flow, REST and WebSocket;
#   2. straight to Home Assistant with a public address, as cloudflared does:
#      refused, for all three;
#   3. straight to Home Assistant with the 100.x address, as Serve did before:
#      refused, which is the fault the proxy exists for.
#
# Then it reads the proxy's device log and its listeners.
#
#   nix build --no-link -L .#checks.x86_64-linux.ha-tailscale-proxy
{
  pkgsSystem,
  host,
}:

let
  # The port production's Serve unit targets, so a Serve unit repointed at
  # Home Assistant itself makes check 1 fail rather than pass unnoticed.
  serveTarget = builtins.match ".*--https=443 http://127\\.0\\.0\\.1:([0-9]+).*"
    host.config.systemd.services.tailscale-serve-home-assistant.script;
  proxyPort = builtins.head serveTarget;
  haPort = toString host.config.services.home-assistant.config.http.server_port;
  client = pkgsSystem.python3.withPackages (ps: [ ps.aiohttp ]);
in
assert serveTarget != null;
pkgsSystem.testers.runNixOSTest {
  name = "ha-tailscale-proxy";
  skipTypeCheck = true;

  nodes.server =
    { ... }:
    {
      imports = [ ../modules/home-assistant.nix ];
      environment.systemPackages = [ pkgsSystem.curl pkgsSystem.iptables ];
      virtualisation.memorySize = 2048;
    };

  testScript = ''
    import json

    server.wait_for_unit("home-assistant.service")
    server.wait_until_succeeds(
        "curl -fsS http://127.0.0.1:${haPort}/api/onboarding", timeout=300
    )
    server.wait_for_open_port(${proxyPort})

    out = server.succeed(
        "${client}/bin/python3 ${./ha-tailscale-proxy.py} ${proxyPort} ${haPort}"
    )
    print(out)

    # One line per request, carrying which device made it. The client sent
    # every proxied request as 100.84.77.8 with that device's tailnet user.
    # nginx hands its syslog lines to journald, which stores them
    # asynchronously; sync before a read that is not retried.
    log = server.succeed(
        "journalctl --sync && journalctl -t ha_tailnet_access -o cat --no-pager"
    )
    print("[diag] device log:\n" + log)
    entries = [json.loads(line) for line in log.splitlines() if line.strip()]
    assert entries, log
    signed_in = [
        e for e in entries
        if e["path"] == "/auth/login_flow" and e["method"] == "POST"
    ]
    assert signed_in, entries
    for e in signed_in:
        assert e["device"] == "100.84.77.8", e
        assert e["login"] == "resident@example.com", e
        assert e["name"] == "Test Resident", e
        assert e["status"] == "200", e
        assert e["time"], e
    assert any(e["path"] == "/api/websocket" for e in entries), entries
    assert all("?" not in e["path"] for e in entries), entries
    # Home Assistant routes carry tokens and capability IDs from the third
    # path segment on, so the log keeps two segments and no more.
    assert all(e["path"].count("/") <= 2 for e in entries), entries
    for route in ["webhook", "hls", "tts_proxy", "hassio_ingress", "reolink", "image"]:
        assert any(e["path"] == f"/api/{route}" for e in entries), route

    # With Home Assistant down, nginx writes an error line per request on top
    # of the device log; that line must not carry the secrets either.
    server.succeed("systemctl stop home-assistant.service")
    for path in [
        "/api/webhook/WEBHOOKCANARY3318?code=QUERYCANARY4471",
        "/api/hls/HLSCANARY5521/playlist.m3u8",
    ]:
        status = server.succeed(
            "curl -s -o /dev/null -w '%{http_code}' "
            "-H 'X-Forwarded-For: 100.84.77.8' "
            f"'http://127.0.0.1:${proxyPort}{path}'"
        )
        assert status == "502", status
    server.succeed("systemctl start home-assistant.service")

    # A request body nginx cannot spool to its temp directory (a full disk,
    # here a directory it may not write) makes it log at crit, with the
    # request line. That line must not carry the secrets either.
    spool = server.succeed(
        "find /tmp -maxdepth 4 -type d -name nginx_client_body -path '*nginx.service*'"
    ).strip()
    assert spool, "nginx's body spool directory not found"
    server.succeed(f"chmod 000 '{spool}'")
    status = server.succeed(
        "head -c 65536 /dev/zero | curl -s -o /dev/null -w '%{http_code}' "
        "-H 'X-Forwarded-For: 100.84.77.8' --data-binary @- "
        "'http://127.0.0.1:${proxyPort}/api/webhook/WEBHOOKCANARY3318?code=QUERYCANARY4471'"
    )
    assert status == "500", status
    server.succeed(f"chmod 700 '{spool}'")

    # No canary anywhere the proxy writes: its device log, its error log in
    # the journal, or a file log.
    proxy_journal = server.succeed(
        "journalctl --sync && journalctl -u nginx.service -o cat --no-pager"
    )
    print("[diag] nginx journal:\n" + proxy_journal)
    assert "502" in server.succeed(
        "journalctl -t ha_tailnet_access -o cat --no-pager"
    ), "the HA-down requests never reached the proxy"
    files = server.succeed("cat /var/log/nginx/* 2>/dev/null || true")
    for canary in [
        "QUERYCANARY4471", "AUTHCANARY9902", "WEBHOOKCANARY3318", "HLSCANARY5521",
        "TTSCANARY6630", "INGRESSCANARY7714", "REOLINKCANARY8825", "IMAGECANARY9036",
    ]:
        assert canary not in log, canary
        assert canary not in proxy_journal, canary
        assert canary not in files, canary

    # Loopback only: never the LAN, the tailnet or a wildcard address.
    listeners = server.succeed("ss -Hltn 'sport = :${proxyPort}'")
    print("[diag] proxy listeners:\n" + listeners)
    local = [line.split()[3] for line in listeners.splitlines() if line.strip()]
    assert local, listeners
    for address in local:
        assert address.startswith("127.") or address.startswith("[::1]:"), address

    # The firewall knows nothing of the proxy port.
    rules = server.succeed("iptables -S; ip6tables -S")
    assert ":${proxyPort}" not in rules and " ${proxyPort} " not in rules, rules

    # The runtime error log goes nowhere, but a proxy that fails to start
    # still says why in the journal: here its port is taken.
    server.succeed("systemctl stop nginx.service")
    server.succeed(
        "systemd-run --unit=port-squatter "
        "${client}/bin/python3 -m http.server ${proxyPort} --bind 127.0.0.1"
    )
    server.wait_for_open_port(${proxyPort})
    # The unit counts as started before nginx binds, so only the journal
    # shows the failure.
    server.succeed("systemctl start nginx.service || true")
    server.wait_until_succeeds(
        "journalctl --sync && journalctl -u nginx.service -o cat --no-pager "
        "| grep -F 'Address already in use'",
        timeout=30,
    )
    server.succeed("systemctl stop port-squatter.service")
  '';
}
