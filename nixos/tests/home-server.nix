# vm-home-server: complete standalone host, trust, and service-stack contract.
#
# Run after flake wiring:
#   nix build --no-link .#checks.x86_64-linux.vm-home-server -L
{
  pkgsSystem,
  agenix,
}:

let
  physicalCoordinator =
    "/dev/serial/by-id/usb-Itead_Sonoff_Zigbee_3.0_USB_Dongle_Plus_V2_94b12b3f9478f011aba8a3e70ba521c7-if00-port0";
  projectCache = "https://jonathanmoregard.cachix.org";
  projectKey = "jonathanmoregard.cachix.org-1:dx2ddtW26xQClPgpJYu0ba6B3n/2FGGLw96vpREEw7w=";
  nixosCache = "https://cache.nixos.org";
  nixosKey = "cache.nixos.org-1:6NCHdD59X431o0gWypbMrAURkbJ16ZPMQFGspcDShjY=";
  zigbeeTestAgenix = pkgsSystem.runCommand "home-server-vm-zigbee-agenix"
    {
      nativeBuildInputs = [
        pkgsSystem.age
        pkgsSystem.openssh
      ];
    }
    ''
      mkdir -p "$out"
      ssh-keygen -q -t ed25519 -N "" -C "standalone home-server VM identity" \
        -f "$out/id_ed25519"
      recipient="$(cat "$out/id_ed25519.pub")"
      printf '%s' '[7,1,255,0,42,9,100,3,200,17,66,5,250,13,77,1]' \
        | age -r "$recipient" -o "$out/zigbee2mqtt-network-key.age"
      printf '%s\n' 'lighting-port-test-token' \
        | age -r "$recipient" -o "$out/lighting-port-ha-token.age"
      printf '%s' '{"AccountTag":"00000000000000000000000000000000","TunnelSecret":"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=","TunnelID":"00000000-0000-0000-0000-000000000000"}' \
        | age -r "$recipient" -o "$out/cloudflared-home-assistant.age"
    '';
in
pkgsSystem.testers.runNixOSTest {
  name = "vm-home-server";
  skipTypeCheck = true;

  nodes.home-server =
    {
      config,
      lib,
      options,
      ...
    }:
    {
      _module.args.self = { rev = "home-server-vm-test"; };

      imports = [
        agenix.nixosModules.default
        ../hosts/home-server
      ];

      disabledModules = [ ../hosts/home-server/hardware-configuration.nix ];
      fileSystems."/" = {
        device = "none";
        fsType = "tmpfs";
      };
      boot.loader.systemd-boot.enable = lib.mkForce false;
      boot.loader.efi.canTouchEfiVariables = lib.mkForce false;

      # QEMU has no appliance SMART device. The Zigbee unit remains loaded and
      # fully rendered, but a null serial device is not a useful radio, so its
      # runtime is covered by the focused service VM rather than started here.
      systemd.services.smartd.wantedBy = lib.mkForce [ ];
      systemd.services.zigbee2mqtt.wantedBy = lib.mkForce [ ];

      # Supply the production by-id path with a real character device. This
      # checks that no /dev/ttyUSB* shortcut slips into the host configuration.
      virtualisation.qemu.options = [
        "-device qemu-xhci,id=zigbee-xhci"
        "-chardev null,id=zigbee-radio"
        "-device usb-serial,bus=zigbee-xhci.0,chardev=zigbee-radio,always-plugged=on"
      ];
      services.udev.extraRules = ''
        SUBSYSTEM=="tty", ATTRS{idVendor}=="0403", ATTRS{idProduct}=="6001", SYMLINK+="serial/by-id/usb-Itead_Sonoff_Zigbee_3.0_USB_Dongle_Plus_V2_94b12b3f9478f011aba8a3e70ba521c7-if00-port0"
      '';

      age.identityPaths = lib.mkForce [ "${zigbeeTestAgenix}/id_ed25519" ];
      age.secrets.zigbee2mqtt-network-key.file =
        lib.mkForce "${zigbeeTestAgenix}/zigbee2mqtt-network-key.age";
      age.secrets.lighting-port-ha-token.file =
        lib.mkForce "${zigbeeTestAgenix}/lighting-port-ha-token.age";
      # No network here, so cloudflared never connects: the state every
      # deploy must survive.
      age.secrets.cloudflared-home-assistant.file =
        lib.mkForce "${zigbeeTestAgenix}/cloudflared-home-assistant.age";

      # Keep the real timer loaded and active while ensuring this composition
      # smoke never reaches external GitHub. Transaction behavior has its own VM.
      systemd.timers.system-deploy.timerConfig = {
        OnBootSec = lib.mkForce "1h";
        OnUnitActiveSec = lib.mkForce "1h";
      };
      services.system-auto-deploy.testRepository =
        "file:///var/empty/home-server-vm-system-origin.git";

      assertions = [
        {
          assertion = !(builtins.hasAttr "buildCoordination" options.services);
          message = "legacy build coordination must not enter the standalone host";
        }
        {
          assertion = !(builtins.hasAttr "nixos-auto-deploy" options.services);
          message = "legacy nixos-auto-deploy must not enter the standalone host";
        }
        {
          assertion = !(builtins.hasAttr "smarthome-auto-deploy" options.services);
          message = "legacy smarthome-auto-deploy must not enter the standalone host";
        }
      ];

      environment.systemPackages = with pkgsSystem; [
        curl
        gnugrep
        jq
        mosquitto
      ];

      environment.etc."home-server-contract.json".text = builtins.toJSON {
        sshPasswordAuthentication = config.services.openssh.settings.PasswordAuthentication;
        sshKeyboardInteractiveAuthentication =
          config.services.openssh.settings.KbdInteractiveAuthentication;
        sshRootLogin = config.services.openssh.settings.PermitRootLogin;
        sshAuthorizedKeys = config.users.users.jonathan.openssh.authorizedKeys.keys;
        nixMaxJobs = config.nix.settings.max-jobs;
        nixBuilders = config.nix.settings.builders;
        nixFallback = config.nix.settings.fallback;
        nixKeepDerivations = config.nix.settings.keep-derivations;
        nixKeepOutputs = config.nix.settings.keep-outputs;
        nixSubstituters = config.nix.settings.substituters;
        nixTrustedPublicKeys = config.nix.settings.trusted-public-keys;
        systemDeployProgram = config.systemd.services.system-deploy.serviceConfig.ExecStart;
        systemRestartIfChanged = config.systemd.services.system-deploy.restartIfChanged;
        zigbeeSerialPort = config.services.zigbee2mqtt.settings.serial.port;
        zigbeeAdapter = config.services.zigbee2mqtt.settings.serial.adapter;
        zigbeePermitJoin = config.services.zigbee2mqtt.settings.permit_join;
        deploySecretDeclared = builtins.hasAttr "deploy-ssh-key" config.age.secrets;
        appDeploySecretDeclared =
          builtins.hasAttr "smarthome-deploy-ssh-key" config.age.secrets;
        haLanInterface = config.homeServer.homeAssistantLanInterface;
        haServerHost = config.services.home-assistant.config.http.server_host;
        haTrustedProxies = config.services.home-assistant.config.http.trusted_proxies;
        haLanPorts =
          config.networking.firewall.interfaces
            .${config.homeServer.homeAssistantLanInterface}
            .allowedTCPPorts;
        haTailnetPorts = config.networking.firewall.interfaces.tailscale0.allowedTCPPorts;
        haTrustedInterfaces = config.networking.firewall.trustedInterfaces;
      };

      virtualisation = {
        memorySize = 3072;
        cores = 2;
        diskSize = 6144;
      };
    };

  testScript = ''
    import json
    import shlex

    start_all()
    home_server.wait_for_unit("multi-user.target")

    contract = home_server.succeed("cat /etc/home-server-contract.json")
    print("[diag] standalone home-server contract:\n" + contract)
    values = json.loads(contract)

    assert values["sshPasswordAuthentication"] is False, values
    assert values["sshKeyboardInteractiveAuthentication"] is False, values
    assert values["sshRootLogin"] == "no", values
    assert values["sshAuthorizedKeys"] == [
        "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIPf3ZLrzmf0pNSTJS603CaNb6in/ctXc0hZSJ9BflOVl jonathan@nixos-vm",
        "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAINT9HeHhu82OoNsAHe/QAh116pSEANuZUr1h5m8R8kpp jonathan@dellan",
        "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAINy+08a1zu6ndn5RQ5TDV2uNrXJ+4lPmlcmmWXI8XH/8 jonathan@tuxedo",
    ], values

    assert values["nixMaxJobs"] == 0, values
    assert values["nixBuilders"] == "", values
    assert values["nixFallback"] is False, values
    assert values["nixKeepDerivations"] is False, values
    assert values["nixKeepOutputs"] is False, values
    assert values["nixSubstituters"] == [
        "${projectCache}",
        "${nixosCache}",
    ], values
    assert values["nixTrustedPublicKeys"] == [
        "${projectKey}",
        "${nixosKey}",
    ], values

    assert values["systemRestartIfChanged"] is False, values

    deploy_lock = "/run/smarthome-deploy/deploy.lock"
    lock_ready = "/run/smarthome-deploy/lock-holder-ready"
    home_server.succeed("install -d -m 0700 /run/smarthome-deploy")
    home_server.succeed(
        "systemd-run --quiet --collect --unit=home-server-lock-holder.service "
        "--property=Type=exec ${pkgsSystem.util-linux}/bin/flock --exclusive "
        + shlex.quote(deploy_lock)
        + " /bin/sh -c "
        + shlex.quote(
            "${pkgsSystem.coreutils}/bin/touch "
            + lock_ready
            + "; exec ${pkgsSystem.coreutils}/bin/sleep 60"
        )
    )
    home_server.wait_until_succeeds("test -e " + shlex.quote(lock_ready))

    probe_log = "/tmp/system-deploy-lock-probe.log"
    status = home_server.succeed(
        "set +e; "
        "STATE_DIRECTORY=/tmp/system-deploy-lock-state "
        "RUNTIME_DIRECTORY=/run/smarthome-deploy "
        "timeout --signal=TERM --kill-after=1s 2s "
        + shlex.quote(values["systemDeployProgram"])
        + " >"
        + shlex.quote(probe_log)
        + " 2>&1; printf '%s' \"$?\""
    ).strip()
    assert status == "124", (status, home_server.succeed("cat " + probe_log))

    home_server.succeed("test ! -e /var/lib/smarthome-system-deploy/source/.git")
    home_server.succeed("systemctl stop home-server-lock-holder.service")

    must_not_build_drv = home_server.succeed(
        "nix-instantiate --expr "
        + shlex.quote(
            'derivation { name = "home-server-must-not-build"; '
            'system = builtins.currentSystem; builder = "/bin/sh"; '
            'args = [ "-c" "mkdir -p $out; '
            'printf local-builder-ran > $out/sentinel" ]; }'
        )
    ).strip()
    must_not_build_output = home_server.succeed(
        "nix-store --query --outputs " + shlex.quote(must_not_build_drv)
    ).strip()
    no_build_log = "/tmp/home-server-must-not-build.log"
    home_server.succeed("test -e " + shlex.quote(must_not_build_drv))
    home_server.succeed("test ! -e " + shlex.quote(must_not_build_output))
    no_build_status = home_server.succeed(
        "set +e; timeout --signal=TERM --kill-after=1s 5s "
        "nix-store --option substituters \"\" --realise "
        + shlex.quote(must_not_build_drv)
        + " >"
        + shlex.quote(no_build_log)
        + " 2>&1; printf '%s' \"$?\""
    ).strip()
    assert no_build_status == "100", (
        no_build_status,
        home_server.succeed("cat " + shlex.quote(no_build_log)),
    )
    home_server.succeed("test ! -e " + shlex.quote(must_not_build_output))
    home_server.succeed(
        "grep -F 'local builds are disabled (max-jobs = 0)' "
        + shlex.quote(no_build_log)
    )

    assert values["zigbeeSerialPort"] == "${physicalCoordinator}", values
    assert values["zigbeeAdapter"] == "ember", values
    assert values["zigbeePermitJoin"] is False, values
    assert values["deploySecretDeclared"] is False, values
    assert values["appDeploySecretDeclared"] is False, values

    # Home Assistant answers plain HTTP on the wired LAN so the household
    # keeps working without Tailscale, while the tailnet keeps getting TLS
    # from Tailscale Serve and never plain 8123.
    assert values["haLanInterface"] == "enp1s0", values
    # Only the IPv4 wildcard widens. A per-interface firewall rule does not
    # restrict the source, and IPv6 has no NAT, so binding a routable IPv6
    # address would leave "not exposed to the Internet" resting on the
    # router's inbound filter instead of on this configuration.
    assert values["haServerHost"] == ["0.0.0.0", "::1"], values
    assert values["haLanPorts"] == [8123], values
    assert 443 in values["haTailnetPorts"], values
    assert 8123 not in values["haTailnetPorts"], values
    # A trusted interface takes a blanket accept ahead of the per-port rule.
    assert "tailscale0" not in values["haTrustedInterfaces"], values
    # LAN clients connect directly, so no LAN address may forge X-Forwarded-For.
    assert values["haTrustedProxies"] == ["127.0.0.1", "::1"], values

    home_server.wait_for_unit("sshd.service")
    # switch-to-configuration activates every logind user and exits 4 if a
    # user manager is mid-teardown (operator logging out during a deploy).
    # Lingering keeps the operator's manager up so logouts cannot race it.
    home_server.succeed("loginctl show-user jonathan -P Linger | grep -Fx yes")
    operator_uid = home_server.succeed("id -u jonathan").strip()
    home_server.wait_for_unit(f"user@{operator_uid}.service")
    home_server.wait_for_unit("tailscaled.service")
    home_server.wait_for_unit("mosquitto.service")
    home_server.wait_for_unit("postgresql.service")
    home_server.wait_for_unit("system-deploy.timer")

    home_server.succeed("systemctl show agenix.service -P Result | grep -Fx success")

    # Without network the tunnel never connects. It must keep retrying and
    # never end up failed, or every deploy would roll back while Cloudflare is
    # unreachable.
    tunnel_unit = "cloudflared-home-assistant.service"
    home_server.wait_for_unit(tunnel_unit)
    home_server.sleep(90)
    home_server.succeed(f"systemctl show {tunnel_unit} -P SubState | grep -Fx running")
    print("[diag] tunnel: " + home_server.succeed(
        f"systemctl show {tunnel_unit} -P ActiveState -P NRestarts"
    ))
    home_server.wait_until_succeeds("test -L '${physicalCoordinator}'", timeout=30)
    home_server.succeed("test -c '${physicalCoordinator}'")
    home_server.succeed(
        "test \"$(stat -c '%U:%G %a' /run/agenix/zigbee2mqtt-network-key)\" "
        "= 'root:root 400'"
    )
    home_server.succeed(
        "test \"$(cat /run/agenix/zigbee2mqtt-network-key)\" "
        "= '[7,1,255,0,42,9,100,3,200,17,66,5,250,13,77,1]'"
    )
    home_server.succeed("systemctl show zigbee2mqtt.service -P LoadState | grep -Fx loaded")
    home_server.succeed("systemctl show zigbee2mqtt.service -P ActiveState | grep -Fx inactive")

    store_config = home_server.succeed(
        "systemctl show zigbee2mqtt.service -P ExecStartPre | "
        "grep -o '/nix/store/[^ ;]*[.]yaml' | head -1"
    ).strip()
    rendered = home_server.succeed("cat " + shlex.quote(store_config))
    print("[diag] rendered Zigbee2MQTT configuration:\n" + rendered)
    assert "adapter: ember" in rendered, rendered
    assert "permit_join: false" in rendered, rendered
    assert "network_key" not in rendered, rendered

    for unit in (
        "app-deploy.service",
        "app-deploy.timer",
        "nixos-deploy.service",
        "nixos-deploy.timer",
        "smarthome-deploy.service",
        "smarthome-deploy.timer",
    ):
        home_server.fail("systemctl cat " + shlex.quote(unit))
    home_server.succeed("test ! -e /run/agenix/deploy-ssh-key")
    home_server.succeed("test ! -e /run/agenix/smarthome-deploy-ssh-key")
    home_server.fail(
        "find -L /run/agenix -maxdepth 1 -type f -name '*deploy*' -print -quit | grep -q ."
    )

    # Operators (and agents using their SSH login) may trigger the signed
    # deployer and reboot without a password; nothing else is widened.
    # Wheel membership still permits everything *with* a password, so the
    # contract is the exact passwordless set, not `sudo -l CMD`.
    listing = home_server.succeed("runuser -u jonathan -- sudo -n -l")
    print("[diag] operator sudo listing:\n" + listing)
    nopasswd_lines = [line.strip() for line in listing.splitlines() if "NOPASSWD:" in line]
    assert len(nopasswd_lines) == 1 and nopasswd_lines[0].startswith("(root) NOPASSWD:"), (
        nopasswd_lines
    )
    passwordless = sorted(
        command.strip() for command in nopasswd_lines[0].split("NOPASSWD:", 1)[1].split(",")
    )
    assert passwordless == [
        "/run/current-system/sw/bin/systemctl reboot",
        "/run/current-system/sw/bin/systemctl start system-deploy.service",
    ], passwordless
    denied = home_server.fail("runuser -u jonathan -- sudo -n /run/current-system/sw/bin/true 2>&1")
    assert "a password is required" in denied, denied

    failed_units = home_server.succeed("systemctl --failed --no-legend")
    print("[diag] failed units:\n" + failed_units)
    assert failed_units.strip() == "", failed_units
  '';
}
