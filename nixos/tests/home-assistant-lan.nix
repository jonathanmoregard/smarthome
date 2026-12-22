# home-assistant-lan: the firewall rule for the LAN path admits traffic on the
# named interface and refuses it on every other. The server has eth1 as the
# LAN and eth2 standing in for any other, a client on each, and a stand-in
# listener on Home Assistant's wildcard address.
#
#   nix build --no-link .#checks.x86_64-linux.home-assistant-lan -L
{
  pkgsSystem,
}:

pkgsSystem.testers.runNixOSTest {
  name = "home-assistant-lan";
  skipTypeCheck = true;

  nodes = {
    server =
      { lib, pkgs, ... }:
      {
        imports = [ ../modules/home-assistant.nix ];

        virtualisation.vlans = [ 1 2 ];

        homeServer.homeAssistantLanInterface = "eth1";

        networking.firewall.enable = true;

        # Home Assistant is slow to start, and the rule only needs something bound
        # to the wildcard address.
        systemd.services.home-assistant.wantedBy = lib.mkForce [ ];
        systemd.services.stand-in-home-assistant = {
          wantedBy = [ "multi-user.target" ];
          after = [ "network.target" ];
          serviceConfig = {
            ExecStart = "${pkgs.python3}/bin/python3 -m http.server 8123 --bind 0.0.0.0";
            Restart = "always";
          };
        };
      };

    # The driver exposes node names to the test script verbatim, so these are
    # snake_case to be addressable from Python.
    lan_client =
      { ... }:
      {
        virtualisation.vlans = [ 1 ];
        environment.systemPackages = [ pkgsSystem.curl ];
      };

    other_client =
      { ... }:
      {
        virtualisation.vlans = [ 2 ];
        environment.systemPackages = [ pkgsSystem.curl ];
      };
  };

  testScript = ''
    start_all()
    server.wait_for_unit("multi-user.target")
    server.wait_for_unit("stand-in-home-assistant.service")
    server.wait_for_open_port(8123)

    lan_client.wait_for_unit("multi-user.target")
    other_client.wait_for_unit("multi-user.target")

    # The emitted rule must name the configured interface and nothing wider.
    rules = server.succeed("iptables -S nixos-fw")
    print("[diag] nixos-fw rules mentioning 8123:\n" + "\n".join(
        line for line in rules.splitlines() if "8123" in line
    ))
    port_rules = [line for line in rules.splitlines() if "--dport 8123" in line]
    assert port_rules, rules
    for line in port_rules:
        # Shape, not identity: a rule without -i opens the port on every
        # interface. Matching this node's own interface name would only restate
        # its setting; the reachability checks below prove the right one.
        assert " -i " in line, line

    server_lan_ip = server.succeed(
        "ip -4 -o addr show eth1 | awk '{print $4}' | cut -d/ -f1"
    ).strip()
    server_other_ip = server.succeed(
        "ip -4 -o addr show eth2 | awk '{print $4}' | cut -d/ -f1"
    ).strip()
    print(f"[diag] server lan={server_lan_ip} other={server_other_ip}")

    lan_client.wait_until_succeeds(
        f"curl -fsS --max-time 5 http://{server_lan_ip}:8123/ -o /dev/null", timeout=60
    )

    # Refused across any other interface, though the listener answers on the
    # wildcard address; a rule without an interface match would let this in.
    other_client.fail(
        f"curl -fsS --max-time 5 http://{server_other_ip}:8123/ -o /dev/null"
    )

    # The server reaches its own wildcard listener regardless; this separates
    # "the filter blocked it" from "nothing was listening".
    server.succeed(f"curl -fsS --max-time 5 http://{server_other_ip}:8123/ -o /dev/null")
  '';
}
