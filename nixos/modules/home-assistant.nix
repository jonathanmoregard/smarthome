{ config, lib, pkgs, ... }:

let
  stateDir = "/var/lib/hass";

  # Household phones reach Home Assistant over the wired LAN on plain HTTP
  # when this names an interface, so an unreachable tailnet no longer means an
  # unreachable house. Tailscale Serve keeps carrying TLS from outside.
  lanInterface = config.homeServer.homeAssistantLanInterface;
  lanEnabled = lanInterface != null;

  tunnel = config.homeServer.homeAssistantTunnel;

  # Tailscale Serve's target. Home Assistant does not count a tailnet 100.x
  # address as local, so a "local only" account could not sign in over the
  # tailnet while Serve handed that address on. This proxy replaces it with
  # 127.0.0.1 and logs the original per request, so which device made it
  # stays on record. cloudflared never comes through here: tunnel clients
  # keep their public address and stay remote.
  tailnetProxyPort = 8124;

  # What the Internet may reach through the tunnel: the claude.ai connector's
  # OAuth sign-in (discovery, the authorize page and the files it loads, the
  # login flow, the token endpoint) and the MCP endpoint. Everything else,
  # the REST and WebSocket APIs included, gets the tunnel's 404, so the
  # connector's token can do no more than the scripts exposed to Assist.
  # Go regexp, matched unanchored against the URL path.
  publicPaths =
    "^/(auth/|\\.well-known/|api/mcp/assist$|frontend_latest/|frontend_es5/|static/|manifest\\.json$)";

  tunnelConfig = pkgs.writeText "cloudflared-home-assistant.json" (builtins.toJSON {
    tunnel = tunnel.id;
    credentials-file = "/run/credentials/cloudflared-home-assistant.service/credentials.json";
    ingress = [
      {
        inherit (tunnel) hostname;
        path = publicPaths;
        service = "http://127.0.0.1:8123";
      }
      { service = "http_status:404"; }
    ];
  });

  # Wraps a group of cards in one framed card; the lighting-schedule
  # dashboard uses it to box each room. Not in nixpkgs; the release is a
  # single plain JS file, so there is nothing to build.
  vertical-stack-in-card = pkgs.stdenvNoCC.mkDerivation rec {
    pname = "vertical-stack-in-card";
    version = "1.1.4";
    src = pkgs.fetchFromGitHub {
      owner = "ofekashery";
      repo = "vertical-stack-in-card";
      rev = "v${version}";
      hash = "sha256-aLekmPUo6dxt1+abMsvn/m8hE7+epconkQ4z8x+Ayjk=";
    };
    installPhase = ''
      install -Dm644 vertical-stack-in-card.js $out/vertical-stack-in-card.js
    '';
  };
in
{
  # Declared beside its only consumer, below. The option lives in the shared
  # `homeServer` namespace, but nothing outside this file reads it, and a
  # module that declared it elsewhere would leave this one failing on an
  # option that does not exist whenever it is imported on its own.
  options.homeServer.homeAssistantLanInterface = lib.mkOption {
    type = lib.types.nullOr lib.types.str;
    default = null;
    example = "enp1s0";
    description = ''
      Wired LAN interface on which Home Assistant's plain-HTTP port is
      reachable, so household phones keep working when Tailscale does not.
      Null keeps Home Assistant's port loopback-only, reachable solely
      through Tailscale Serve and the Cloudflare Tunnel. Never name
      `tailscale0` here: the tailnet is served over TLS by Tailscale Serve,
      and opening plain HTTP there would undo that.
    '';
  };

  options.homeServer.homeAssistantTunnel = lib.mkOption {
    type = lib.types.nullOr (lib.types.submodule {
      options = {
        id = lib.mkOption {
          type = lib.types.str;
          description = "Tunnel UUID, from `cloudflared tunnel create`.";
        };
        hostname = lib.mkOption {
          type = lib.types.str;
          example = "ha.example.com";
          description = "Public hostname routed to the tunnel.";
        };
        credentialsFile = lib.mkOption {
          type = lib.types.path;
          description = "Runtime path of the tunnel's credentials JSON.";
        };
      };
    });
    default = null;
    description = ''
      Cloudflare Tunnel that publishes the claude.ai connector's paths of
      Home Assistant on the Internet. Null publishes nothing.
      docs/home-server/home-assistant.md.
    '';
  };

  config = lib.mkMerge [
  {
    services.home-assistant = {
      enable = true;
      configDir = stateDir;
      extraComponents = [
        "default_config"
        "met"
        "mqtt"
        "mobile_app"
        "backup"
        # Model Context Protocol server, the claude.ai connector's way in
        # through the Cloudflare Tunnel. docs/home-server/home-assistant.md.
        "mcp_server"
        # Local to-do lists (needs ical): the "Telefonlarm" list records the
        # phone alarms Claude sets, so it can list and remove them.
        "local_todo"
        # Onboarding creates config entries for these; without their Python
        # deps they fail with ModuleNotFoundError (gtts, radios).
        "analytics"
        "google_translate"
        "radio_browser"
        "shopping_list"
        "isal"
      ];
      # `hass --script check_config` needs colorlog; without it HA tries a
      # runtime pip install, which NixOS cannot do. The same holds for
      # custom integrations installed at runtime: their Python requirements
      # must be listed here.
      extraPackages = ps: [
        ps.colorlog
        # Variables+History (variable): runtime store for lighting overrides.
        ps.iso4217
      ];
      # Also switches lovelace.resource_mode to "yaml": resources come from
      # here, not the UI. Dashboards themselves stay UI-managed.
      customLovelaceModules = [
        vertical-stack-in-card
        pkgs.home-assistant-custom-lovelace-modules.mushroom
        # Builds the per-room dashboard rows from the rooms that exist, so a
        # new room needs no dashboard edit.
        pkgs.home-assistant-custom-lovelace-modules.auto-entities
        # Pop-ups (the per-lamp lists on /lighting-schedule).
        pkgs.home-assistant-custom-lovelace-modules.bubble-card
      ];
      config = {
        default_config = { };
        # Name, location, time zone and units stay out of YAML: set there, HA
        # locks them in the UI. Onboarding stores them in HA's own state. The
        # NixOS module defaults time_zone to time.timeZone; null drops it.
        homeassistant.time_zone = null;

        # Without a LAN interface this is loopback only, and the sole ways in
        # are Tailscale Serve and the Cloudflare Tunnel below, both of which
        # proxy from loopback.
        #
        # With one, only the IPv4 wildcard widens; IPv6 stays on loopback. A
        # per-interface firewall rule does not restrict the source address, and
        # IPv6 has no NAT to fall back on, so a router that ever delegates a
        # routable prefix would otherwise put plain 8123 on the Internet and
        # leave "not exposed" resting on that router's inbound filter. Not
        # binding a routable IPv6 address keeps that true by construction.
        # IPv4 reaches the LAN alone via the firewall rule below, behind NAT.
        # Binding the wildcard rather than the lease keeps a DHCP renewal from
        # breaking startup. `trusted_proxies` stays loopback-only: LAN clients
        # connect directly, so no LAN address may forge an X-Forwarded-For.
        http = {
          server_host =
            if lanEnabled then [ "0.0.0.0" "::1" ] else [ "127.0.0.1" "::1" ];
          server_port = 8123;
          use_x_forwarded_for = true;
          trusted_proxies = [ "127.0.0.1" "::1" ];
        };
        # UI-managed files next to the declarative configuration.
        "automation ui" = "!include automations.yaml";
        "scene ui" = "!include scenes.yaml";
        "script ui" = "!include scripts.yaml";
      };
    };

    # Create the UI-owned include files once; tmpfiles `f` never truncates.
    systemd.tmpfiles.rules =
      map (file: "f ${stateDir}/${file} 0644 hass hass - []")
        [
          "automations.yaml"
          "scenes.yaml"
          "scripts.yaml"
        ];

    # HTTPS for the web UI over the tailnet, with a certificate Tailscale issues
    # for `<node>.<tailnet>.ts.net`. Serve listens on tailscale0:443 only. Port
    # 8123 is opened on the wired LAN alone, so plain HTTP never reaches the
    # tailnet. Needs "HTTPS Certificates" enabled once in the Tailscale admin
    # console. The Cloudflare Tunnel needs no port: cloudflared dials out.
    networking.firewall.interfaces = lib.mkMerge [
      { tailscale0.allowedTCPPorts = [ 443 ]; }
      (lib.mkIf lanEnabled { ${lanInterface}.allowedTCPPorts = [ 8123 ]; })
    ];

    # Home Assistant binds the IPv4 wildcard, which includes the tailnet
    # address, so on IPv4 only the firewall keeps plain 8123 off the tailnet.
    # That makes it a rule rather than a property of the listener, and these
    # assertions guard the three ways the rule is lost by accident.
    assertions =
      let
        # iptables reads a trailing `+` as a prefix wildcard, so `tailscale+`
        # matches tailscale0 while comparing unequal to it, and a bare `+`
        # matches everything.
        reachesTailnet =
          name:
          name == "tailscale0"
          || (
            lib.hasSuffix "+" name
            && lib.hasPrefix (lib.removeSuffix "+" name) "tailscale0"
          );
        firewall = config.networking.firewall;
        # The global list renders with no `-i`, so it opens a port on every
        # interface, tailscale0 included.
        globallyOpen =
          builtins.elem 8123 firewall.allowedTCPPorts
          || builtins.any (range: range.from <= 8123 && 8123 <= range.to)
            firewall.allowedTCPPortRanges;
      in
      [
        {
          assertion = !lanEnabled || !(reachesTailnet lanInterface);
          message =
            "homeServer.homeAssistantLanInterface must name a wired LAN interface."
            + " It may not be tailscale0, nor an iptables `+` wildcard that"
            + " matches it: the tailnet is served over TLS by Tailscale Serve.";
        }
        {
          # A trusted interface takes a blanket accept ahead of any per-port
          # rule. The common NixOS snippet that adds tailscale0 is exactly how
          # this would happen by accident.
          assertion =
            !lanEnabled || !(builtins.any reachesTailnet firewall.trustedInterfaces);
          message =
            "networking.firewall.trustedInterfaces must not reach tailscale0 while"
            + " homeServer.homeAssistantLanInterface is set: a blanket accept there"
            + " would expose Home Assistant's plain-HTTP port on the tailnet, which"
            + " Tailscale Serve already carries over TLS on 443.";
        }
        {
          assertion = !lanEnabled || !globallyOpen;
          message =
            "networking.firewall.allowedTCPPorts/allowedTCPPortRanges must not open"
            + " 8123 while homeServer.homeAssistantLanInterface is set: the global"
            + " list renders without an interface match, so it would publish Home"
            + " Assistant's plain-HTTP port on the tailnet as well as the LAN.";
        }
      ];

    # The tailnet proxy, see tailnetProxyPort. Loopback only: whatever reaches
    # it is taken for local, so it must never listen where the LAN, the
    # tailnet or the tunnel could reach it. X-Forwarded-Proto and
    # X-Forwarded-Host from Serve pass through untouched, so Home Assistant
    # still sees https and the tailnet hostname.
    services.nginx = {
      enable = true;
      # nginx error lines, whatever their level, quote the full request,
      # query string and path tokens included. Startup and config failures
      # still reach the journal on stderr; at runtime the device log's
      # status codes stand in.
      logError = "/dev/null";
      # The device log: one JSON line per request with the address and
      # tailnet user Serve reported. No query string (Home Assistant puts
      # auth codes there), no Authorization header, and only the first two
      # path segments: Home Assistant routes carry tokens and capability IDs
      # (webhook IDs, stream, TTS and image tokens) from the third on.
      commonHttpConfig = ''
        map $uri $ha_tailnet_path {
          "~^(/[^/]*(/[^/]*)?)" $1;
        }
        log_format ha_tailnet escape=json '{"time":"$time_iso8601","device":"$http_x_forwarded_for","login":"$http_tailscale_user_login","name":"$http_tailscale_user_name","method":"$request_method","path":"$ha_tailnet_path","status":"$status"}';
      '';
      virtualHosts.home-assistant-tailnet = {
        default = true;
        listen = [ { addr = "127.0.0.1"; port = tailnetProxyPort; } ];
        extraConfig = ''
          access_log syslog:server=unix:/run/systemd/journal/dev-log,tag=ha_tailnet_access,nohostname ha_tailnet;
        '';
        locations."/" = {
          proxyPass = "http://127.0.0.1:8123";
          proxyWebsockets = true;
          # Sessions stay open for hours and backups upload in one request.
          extraConfig = ''
            proxy_set_header Host $host;
            proxy_set_header X-Forwarded-For 127.0.0.1;
            proxy_read_timeout 1d;
            proxy_send_timeout 1d;
            proxy_buffering off;
            client_max_body_size 0;
          '';
        };
      };
    };

    systemd.services.tailscale-serve-home-assistant = lib.mkIf config.services.tailscale.enable {
      description = "Serve Home Assistant over HTTPS on the tailnet";
      wantedBy = [ "multi-user.target" ];
      after = [ "tailscaled.service" "home-assistant.service" "nginx.service" ];
      wants = [ "tailscaled.service" ];
      path = [ config.services.tailscale.package ];
      # Type=simple retrying in the script, never Restart=on-failure: a node
      # that is not enrolled yet, or has HTTPS certificates disabled, must not
      # leave a failed or restarting unit behind, because switch-to-configuration
      # would count that as a failed deploy and roll back.
      serviceConfig = {
        Type = "simple";
        RemainAfterExit = true;
      };
      script = ''
        until tailscale status --json | grep -q '"BackendState": "Running"' \
          && timeout 30 tailscale serve --bg --yes --https=443 http://127.0.0.1:${toString tailnetProxyPort}; do
          echo "tailscale serve not ready (node not enrolled or HTTPS certificates disabled?); retrying in 30s" >&2
          sleep 30
        done
      '';
    };
  }

  (lib.mkIf (tunnel != null) {
    # Its own unit rather than services.cloudflared: switch-to-configuration
    # counts a unit waiting to auto-restart as failed, and cloudflared exits
    # on errors such as bad credentials, so a deploy would roll back. The
    # retry stays inside the unit instead, like the Serve unit above.
    environment.etc."cloudflared/home-assistant.json".source = tunnelConfig;

    systemd.services.cloudflared-home-assistant = {
      description = "Publish the claude.ai connector's paths of Home Assistant via Cloudflare Tunnel";
      wantedBy = [ "multi-user.target" ];
      after = [ "network-online.target" "home-assistant.service" ];
      wants = [ "network-online.target" ];
      serviceConfig = {
        Type = "simple";
        DynamicUser = true;
        LoadCredential = [ "credentials.json:${tunnel.credentialsFile}" ];
        Restart = "always";
        RestartSec = 30;
      };
      unitConfig.StartLimitIntervalSec = 0;
      script = ''
        while true; do
          ${lib.getExe pkgs.cloudflared} tunnel --config=${tunnelConfig} --no-autoupdate run \
            || echo "cloudflared exited ($?); retrying in 30s" >&2
          sleep 30
        done
      '';
    };
  })
  ];
}
