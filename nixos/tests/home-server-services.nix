{
  agenix,
  nixosSystem,
  pkgsSystem,
  host,
}:

let
  physicalCoordinator =
    "/dev/serial/by-id/usb-Itead_Sonoff_Zigbee_3.0_USB_Dongle_Plus_V2_94b12b3f9478f011aba8a3e70ba521c7-if00-port0";
  zigbeeTestAgenix = pkgsSystem.runCommand "home-server-zigbee-test-agenix"
    {
      nativeBuildInputs = [
        pkgsSystem.age
        pkgsSystem.openssh
      ];
    }
    ''
      mkdir -p "$out"
      ssh-keygen -q -t ed25519 -N "" -C "home-server Zigbee test identity" \
        -f "$out/id_ed25519"
      recipient="$(cat "$out/id_ed25519.pub")"
      printf '%s' '[7,1,255,0,42,9,100,3,200,17,66,5,250,13,77,1]' \
        | age -r "$recipient" -o "$out/zigbee2mqtt-network-key.age"
      printf '%s\n' 'lighting-port-test-token' \
        | age -r "$recipient" -o "$out/lighting-port-ha-token.age"
      printf '%s' '{"AccountTag":"00000000000000000000000000000000","TunnelSecret":"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=","TunnelID":"00000000-0000-0000-0000-000000000000"}' \
        | age -r "$recipient" -o "$out/cloudflared-home-assistant.age"
    '';
  mqttUsernameAssertion = username:
    let
      evaluated = nixosSystem {
        system = "x86_64-linux";
        modules = [
          ../modules/home-server-services.nix
          {
            boot.isContainer = true;
            homeServer = {
              mqttNetworkPasswordFile = "/run/home-server-services-test-mqtt-password";
              mqttNetworkUsername = username;
            };
            system.stateVersion = "26.05";
          }
        ];
      };
      assertion = pkgsSystem.lib.findFirst
        (assertion:
          assertion.message == "homeServer.mqttNetworkUsername must be non-empty and contain neither ':' nor newlines"
        )
        (throw "homeServer.mqttNetworkUsername assertion is missing")
        evaluated.config.assertions;
    in assertion.assertion;
  registryFilesGuard = devicesFile:
    let
      evaluated = host.extendModules {
        modules = [
          { services.zigbee2mqtt.settings.devices = pkgsSystem.lib.mkForce devicesFile; }
        ];
      };
      assertion = pkgsSystem.lib.findFirst
        (assertion:
          assertion.message == "zigbee2mqtt must keep devices.yaml and groups.yaml as its device and group files so runtime renames survive restarts"
        )
        (throw "zigbee2mqtt registry file assertion is missing")
        evaluated.config.assertions;
    in assertion.assertion;
in
assert builtins.elem "home-assistant.service" host.config.services.system-auto-deploy.healthUnits;
# The declarative configuration.yaml copy must still run as a pre-start step.
# `toList` because upstream defines ExecStartPre as a bare string.
assert pkgsSystem.lib.any
  (entry: pkgsSystem.lib.hasInfix "configuration.yaml" entry)
  (pkgsSystem.lib.toList host.config.systemd.services.zigbee2mqtt.serviceConfig.ExecStartPre);
# The deployer's real schedule and wiring, asserted on the production
# configuration because the VM node below moves the timer out of this run.
assert host.config.systemd.timers.system-deploy.timerConfig.OnBootSec == "3min";
assert host.config.systemd.timers.system-deploy.timerConfig.OnUnitActiveSec == "15min";
assert host.config.systemd.timers.system-deploy.wantedBy == [ "timers.target" ];
assert registryFilesGuard "devices.yaml";
assert !(registryFilesGuard "configuration.yaml");
assert host.config.homeServer.zigbeeSerialPort == physicalCoordinator;
assert host.config.homeServer.zigbeeChannel == 25;
assert host.config.homeServer.zigbeePanId == 50324;
assert host.config.homeServer.zigbeeExtendedPanId == [ 52 207 50 36 195 122 154 61 ];
assert !(builtins.hasAttr "deployKeyFile" host.options.homeServer);
assert !(builtins.hasAttr "smarthomeDeployKeyFile" host.options.homeServer);
assert !(builtins.hasAttr "rekey" host.options.age);
assert !(builtins.hasAttr "deploy-ssh-key" host.config.age.secrets);
assert !(builtins.hasAttr "smarthome-deploy-ssh-key" host.config.age.secrets);
assert mqttUsernameAssertion "home-server-tailnet";
assert !(mqttUsernameAssertion "bad:username");
assert !(mqttUsernameAssertion "bad\rusername");
assert !(mqttUsernameAssertion "bad\nusername");
pkgsSystem.testers.runNixOSTest {
  name = "home-server-services";
  skipTypeCheck = true;

  nodes.home-server =
    {
      config,
      lib,
      options,
      ...
    }:
    {
      _module.args.self = { rev = "home-server-services-test"; };

      # The standalone host is the production base; the VM overrides only
      # physical-hardware and production-secret edges below.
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
      services.smartd.enable = lib.mkForce false;
      services.tailscale.enable = lib.mkForce false;

      # QEMU's USB serial device supplies a real tty, and the rule gives it the
      # physical coordinator's by-id name, so the exact dependency path runs
      # without the radio.
      virtualisation.qemu.options = [
        "-device qemu-xhci,id=zigbee-xhci"
        "-chardev null,id=zigbee-radio"
        "-device usb-serial,bus=zigbee-xhci.0,chardev=zigbee-radio,always-plugged=on"
      ];
      services.udev.extraRules = ''
        SUBSYSTEM=="tty", ATTRS{idVendor}=="0403", ATTRS{idProduct}=="6001", SYMLINK+="serial/by-id/usb-Itead_Sonoff_Zigbee_3.0_USB_Dongle_Plus_V2_94b12b3f9478f011aba8a3e70ba521c7-if00-port0"
      '';

      homeServer = {
        mqttNetworkPasswordFile = null;
        matrixServerName = null;
        matrixSecretFile = null;
        tellstickAddress = null;
        tellstickTokenFile = null;
        tellstickAdapterPackage = null;
      };
      age.identityPaths = lib.mkForce [ "${zigbeeTestAgenix}/id_ed25519" ];
      age.secrets.zigbee2mqtt-network-key.file =
        lib.mkForce "${zigbeeTestAgenix}/zigbee2mqtt-network-key.age";
      age.secrets.lighting-port-ha-token.file =
        lib.mkForce "${zigbeeTestAgenix}/lighting-port-ha-token.age";
      age.secrets.cloudflared-home-assistant.file =
        lib.mkForce "${zigbeeTestAgenix}/cloudflared-home-assistant.age";

      # Keep the real timer loaded and active, but out of this run's window:
      # production fires at OnBootSec=3min, inside the ~9 minutes this VM takes,
      # and with no network for the fetch system-deploy exits 1 and trips the
      # no-failed-units assertion below.
      systemd.timers.system-deploy.timerConfig = {
        OnBootSec = lib.mkForce "1h";
        OnUnitActiveSec = lib.mkForce "1h";
      };

      # The same for the watchdog: this run stops and starts Zigbee2MQTT
      # repeatedly, and a tick in between would make the cases below depend on
      # timing. checks.zigbee2mqtt-watchdog covers its behaviour.
      systemd.timers.zigbee2mqtt-watchdog.timerConfig = {
        OnBootSec = lib.mkForce "1h";
        OnUnitActiveSec = lib.mkForce "1h";
      };

      assertions = [
        {
          assertion = !(builtins.hasAttr "buildCoordination" options.services);
          message = "legacy build-coordination option must be removed";
        }
        {
          assertion = !(builtins.hasAttr "nixos-auto-deploy" options.services);
          message = "legacy nixos-auto-deploy option must be removed";
        }
        {
          assertion = !(builtins.hasAttr "smarthome-auto-deploy" options.services);
          message = "legacy smarthome-auto-deploy option must be removed";
        }
        {
          assertion = config.services.zigbee2mqtt.settings.advanced == {
            channel = 25;
            pan_id = 50324;
            ext_pan_id = [ 52 207 50 36 195 122 154 61 ];
          };
          message = "Zigbee coordinator identity must remain pinned exactly";
        }
        {
          assertion = config.services.zigbee2mqtt.settings.serial.adapter == "ember";
          message = "Zigbee coordinator must use the Ember adapter";
        }
        {
          assertion = !config.services.zigbee2mqtt.settings.permit_join;
          message = "Zigbee pairing must remain disabled";
        }
      ];

      environment.systemPackages = [
        pkgsSystem.curl
        pkgsSystem.gnugrep
        pkgsSystem.mosquitto
      ];
      virtualisation = {
        memorySize = 3072;
        diskSize = 4096;
      };
    };

  testScript = ''
    start_all()
    home_server.wait_for_unit("mosquitto.service")
    # HA and Zigbee2MQTT exchange discovery and birth messages on
    # homeassistant/# through the anonymous loopback listener.
    home_server.succeed(
        "(timeout 10 mosquitto_sub -h 127.0.0.1 -t homeassistant/status -C 1 "
        "> /tmp/ha-status &) ; sleep 1; "
        "mosquitto_pub -h 127.0.0.1 -t homeassistant/status -m online"
    )
    home_server.wait_until_succeeds("grep -Fx online /tmp/ha-status", timeout=15)
    home_server.succeed("systemctl show agenix.service -P Result | grep -Fx success")
    home_server.succeed("test -f /run/agenix/zigbee2mqtt-network-key")
    home_server.succeed("test \"$(stat -c '%U:%G %a' /run/agenix/zigbee2mqtt-network-key)\" = 'root:root 400'")
    home_server.succeed(
        "test \"$(cat /run/agenix/zigbee2mqtt-network-key)\" "
        "= '[7,1,255,0,42,9,100,3,200,17,66,5,250,13,77,1]'"
    )
    home_server.wait_until_succeeds("test -L '${physicalCoordinator}'", timeout=30)
    home_server.succeed("test -c '${physicalCoordinator}'")

    home_server.succeed("systemctl show zigbee2mqtt.service -P LoadState | grep -Fx loaded")
    # Wants= for the broker, BindsTo= for the coordinator, After= for both; the
    # module says why.
    home_server.succeed(
        "systemctl cat zigbee2mqtt.service | grep '^Wants=' | grep -F mosquitto.service"
    )
    home_server.succeed(
        "systemctl cat zigbee2mqtt.service | grep '^BindsTo=' | "
        "grep -F dev-serial-by | grep -F Itead"
    )
    home_server.succeed(
        "systemctl cat zigbee2mqtt.service | grep '^After=' | "
        "grep -F mosquitto.service | grep -F dev-serial-by | grep -F Itead"
    )
    home_server.wait_until_succeeds(
        "journalctl -u zigbee2mqtt.service --no-pager -o cat | grep -E 'Starting|Started'"
    )
    home_server.wait_until_succeeds(
        "grep -F network_key /var/lib/zigbee2mqtt/configuration.yaml && "
        "grep -F 'channel: 25' /var/lib/zigbee2mqtt/configuration.yaml"
    )
    import re
    configuration = home_server.succeed("cat /var/lib/zigbee2mqtt/configuration.yaml")
    network_key = re.search(
        r"(?m)^\s*network_key:\s*(\[[^]]*\]|(?:\n(?:\s*-\s*\d+\s*)+))",
        configuration,
    )
    assert network_key is not None, configuration
    assert [int(value) for value in re.findall(r"\d+", network_key.group(1))] == [
        7, 1, 255, 0, 42, 9, 100, 3, 200, 17, 66, 5, 250, 13, 77, 1,
    ], network_key.group(0)
    home_server.succeed("systemctl stop zigbee2mqtt.service")
    # The null QEMU radio can make Zigbee2MQTT's SIGTERM path throw "write after
    # end", a fixture-only failure; clear it before the next case.
    home_server.succeed("systemctl reset-failed zigbee2mqtt.service")
    home_server.succeed("systemctl show zigbee2mqtt.service -P ActiveState | grep -Fx inactive")

    home_server.wait_for_unit("postgresql.service")
    store_config = home_server.succeed(
        "systemctl show zigbee2mqtt.service -P ExecStartPre | "
        "grep -o '/nix/store/[^ ;]*\\.yaml' | head -1"
    ).strip()
    assert store_config.startswith("/nix/store/"), store_config
    rendered = home_server.succeed("cat " + store_config)
    assert "channel: 25" in rendered, rendered
    assert "pan_id: 50324" in rendered, rendered
    assert "ext_pan_id:" in rendered, rendered
    assert "- 52" in rendered and "- 61" in rendered, rendered
    assert "adapter: ember" in rendered, rendered
    assert "permit_join: false" in rendered, rendered
    assert "network_key" not in rendered, rendered

    # The wrapper must reject a malformed runtime credential before
    # Zigbee2MQTT can manufacture a replacement network identity.
    home_server.succeed(
        "rm -f /var/lib/zigbee2mqtt/configuration.yaml; "
        "printf '%s\\n' '[1,2,3]' > /run/agenix/zigbee2mqtt-network-key; "
        "systemctl reset-failed zigbee2mqtt.service; "
        "systemctl start zigbee2mqtt.service || true"
    )
    home_server.wait_until_succeeds(
        "journalctl -u zigbee2mqtt.service --no-pager -o cat | "
        "grep -F 'refusing to start: network key'"
    )
    # ExecStartPre copies the declarative YAML before the credential wrapper
    # runs.  Its presence therefore is not a generated network identity.
    home_server.succeed("test -e /var/lib/zigbee2mqtt/configuration.yaml")
    home_server.fail("grep -F network_key /var/lib/zigbee2mqtt/configuration.yaml")
    home_server.fail("grep -F GENERATE /var/lib/zigbee2mqtt/configuration.yaml")
    home_server.succeed("systemctl stop zigbee2mqtt.service")
    home_server.succeed("systemctl show zigbee2mqtt.service -P ActiveState | grep -Fx inactive")

    # With onboarding disabled, invalid persisted configuration must exit and
    # retry instead of parking an interactive recovery page on port 8080.
    home_server.succeed(
        "printf '%s\\n' '[7,1,255,0,42,9,100,3,200,17,66,5,250,13,77,1]' "
        "> /run/agenix/zigbee2mqtt-network-key && "
        "printf '{:' > /var/lib/zigbee2mqtt/devices.yaml && "
        "systemctl reset-failed zigbee2mqtt.service; "
        "systemctl start zigbee2mqtt.service"
    )
    home_server.wait_until_succeeds(
        "test \"$(journalctl -u zigbee2mqtt.service --no-pager -o cat | "
        "grep -c 'Refusing to start because configuration is not valid')\" -ge 2"
    )
    home_server.fail("ss -lnt | grep -F ':8080'")
    home_server.succeed("systemctl stop zigbee2mqtt.service; rm /var/lib/zigbee2mqtt/devices.yaml")

    # A broker failure must not cancel this unit's start; this fails if the
    # broker moves back to Requires=. The broker fails through a /run drop-in:
    # masking cannot work, since NixOS links every unit into /etc/systemd/system,
    # which outranks /run and which systemctl mask will not replace, while
    # drop-ins merge from every load path.
    home_server.succeed("systemctl stop mosquitto.service")
    home_server.succeed(
        "mkdir -p /run/systemd/system/mosquitto.service.d && "
        "printf '%s\\n' '[Service]' 'ExecStart=' "
        "'ExecStart=/run/current-system/sw/bin/false' 'Restart=no' "
        "> /run/systemd/system/mosquitto.service.d/fail.conf && "
        "systemctl daemon-reload"
    )
    # The broker must really be unstartable, or Zigbee2MQTT would go active for
    # the wrong reason and this would prove nothing.
    home_server.fail("systemctl start mosquitto.service")
    home_server.succeed("systemctl show mosquitto.service -P ActiveState | grep -Fx failed")
    home_server.succeed(
        "systemctl reset-failed zigbee2mqtt.service; systemctl start zigbee2mqtt.service"
    )
    home_server.wait_until_succeeds(
        "systemctl show zigbee2mqtt.service -P ActiveState | grep -Fx active", timeout=60
    )
    home_server.succeed(
        "systemctl stop zigbee2mqtt.service; systemctl reset-failed zigbee2mqtt.service"
    )
    home_server.succeed(
        "rm -f /run/systemd/system/mosquitto.service.d/fail.conf && "
        "rmdir /run/systemd/system/mosquitto.service.d && "
        "systemctl daemon-reload && "
        "systemctl reset-failed mosquitto.service"
    )
    home_server.succeed("systemctl start mosquitto.service")
    home_server.wait_for_unit("mosquitto.service")

    # Replugging the coordinator must bring the radio back with no human in the
    # loop: the unplug has to stop the service, and the re-add has to start it.
    # Each half is proven on its own, from a running service.
    device_unit = home_server.succeed(
        "systemd-escape -p --suffix=device '${physicalCoordinator}'"
    ).strip()
    home_server.succeed(
        f"test -L '/etc/systemd/system/{device_unit}.wants/zigbee2mqtt.service'"
    )
    tty = home_server.succeed("readlink -f '${physicalCoordinator}'").strip()

    # The unplug half. The real Zigbee2MQTT cannot stay up on the VM's null
    # device, so a drop-in replaces ExecStart alone and keeps the unit's
    # bindsTo/after/wantedBy wiring, the thing under test.
    home_server.succeed(
        "mkdir -p /run/systemd/system/zigbee2mqtt.service.d && "
        "printf '%s\\n' '[Service]' 'ExecStart=' "
        "'ExecStart=/run/current-system/sw/bin/sleep infinity' "
        "> /run/systemd/system/zigbee2mqtt.service.d/stub.conf && "
        "systemctl daemon-reload && "
        "systemctl reset-failed zigbee2mqtt.service && "
        "systemctl start zigbee2mqtt.service"
    )
    home_server.wait_until_succeeds(
        "systemctl show zigbee2mqtt.service -P ActiveState | grep -Fx active",
        timeout=60,
    )

    # systemctl kill signals the process without enqueueing a stop job, so
    # Restart= applies and the unit has to come back on its own.
    home_server.succeed("systemctl kill -s TERM zigbee2mqtt.service")
    home_server.wait_until_succeeds(
        "systemctl show zigbee2mqtt.service -P NRestarts | grep -vFx 0", timeout=90
    )
    home_server.wait_until_succeeds(
        "systemctl show zigbee2mqtt.service -P ActiveState | grep -Fx active",
        timeout=90,
    )

    # Nothing stops the service here but the unplug, which systemd.unit(5)
    # propagates through BindsTo= and not through Requires=.
    home_server.succeed(f"udevadm trigger --action=remove {tty}; udevadm settle")
    home_server.wait_until_succeeds(
        f"systemctl show '{device_unit}' -P ActiveState | grep -Fx inactive", timeout=60
    )
    home_server.wait_until_succeeds(
        "systemctl show zigbee2mqtt.service -P ActiveState | grep -Fx inactive",
        timeout=60,
    )
    home_server.succeed(
        "rm -f /run/systemd/system/zigbee2mqtt.service.d/stub.conf && "
        "rmdir /run/systemd/system/zigbee2mqtt.service.d && "
        "systemctl daemon-reload"
    )

    # The re-add half, with the real binary back in place. Wants= are pulled
    # in when a unit starts, so re-announcing a device that never left
    # produces no transition, and an add-only trigger proves nothing.
    starts_before = int(home_server.succeed(
        "journalctl -u zigbee2mqtt.service --no-pager -o cat | "
        "grep -c 'Starting Zigbee2MQTT version' || true"
    ).strip())
    home_server.succeed(f"udevadm trigger --action=add {tty}; udevadm settle")
    home_server.wait_until_succeeds(
        f"systemctl show '{device_unit}' -P ActiveState | grep -Fx active", timeout=60
    )
    home_server.wait_until_succeeds(
        "test \"$(journalctl -u zigbee2mqtt.service --no-pager -o cat | "
        f"grep -c 'Starting Zigbee2MQTT version')\" -gt {starts_before}",
        timeout=120,
    )
    # Leave it stopped for the composition checks below, as the cases above do.
    home_server.succeed(
        "systemctl stop zigbee2mqtt.service; systemctl reset-failed zigbee2mqtt.service"
    )

    # The watchdog's deploy check relies on a running Type=oneshot without
    # RemainAfterExit reporting activating, with is-active failing. Pinned
    # against real systemd here, since the hermetic watchdog test stubs it.
    home_server.succeed("systemctl show system-deploy.service -P Type | grep -Fx oneshot")
    home_server.succeed(
        "systemctl show system-deploy.service -P RemainAfterExit | grep -Fx no"
    )
    # --no-block: a oneshot's start job is not done until its process exits.
    # --collect: stopping a oneshot mid-run leaves it failed, which would trip
    # the no-failed-units assertion that closes this composition.
    home_server.succeed(
        "systemd-run --unit=oneshot-contract --service-type=oneshot --no-block --collect "
        "/run/current-system/sw/bin/sleep 30"
    )
    home_server.wait_until_succeeds(
        "systemctl show oneshot-contract.service -P ActiveState | grep -Fx activating",
        timeout=30,
    )
    home_server.fail("systemctl is-active --quiet oneshot-contract.service")
    home_server.succeed(
        "systemctl stop oneshot-contract.service || true; "
        "systemctl reset-failed oneshot-contract.service || true"
    )
    home_server.fail("systemctl --failed --no-legend --plain | grep -F oneshot-contract")

    # Only being wanted by multi-user.target gets an excused, stopped
    # Zigbee2MQTT a start job at the next switch; the device unit in wantedBy
    # is no target.
    home_server.succeed(
        "systemctl show zigbee2mqtt.service -P WantedBy | grep -F multi-user.target"
    )

    home_server.wait_for_unit("home-assistant.service")
    home_server.wait_until_succeeds(
        "curl -fsS http://127.0.0.1:8123/api/onboarding", timeout=300
    )
    # Observed sockets: the IPv4 wildcard and IPv6 on loopback only, so plain
    # 8123 cannot follow a delegated IPv6 prefix onto the Internet. The peer
    # column reads [::]:* and never [::]:8123, so the negative check cannot
    # match it by accident.
    listeners = home_server.succeed("ss -lnt | grep -F ':8123'")
    print("[diag] home-assistant listeners:\n" + listeners)
    assert "0.0.0.0:8123" in listeners, listeners
    assert "[::1]:8123" in listeners, listeners
    assert "[::]:8123" not in listeners, listeners
    # HA itself must accept the generated configuration, or a deploy would
    # ship a config it rejects.
    hass = home_server.succeed(
        "systemctl show home-assistant.service -P ExecStart "
        "| grep -o '/nix/store/[^ ;]*/bin/hass' | head -1"
    ).strip()
    # The unit's Environment carries PYTHONPATH with every component and
    # extra package; outside it hass cannot import them.
    home_server.succeed(
        "cd /var/lib/hass && runuser -u hass -- env "
        "$(systemctl show home-assistant.service -P Environment) "
        f"{hass} --script check_config -c /var/lib/hass"
    )
    # Every Lovelace resource HA advertises must actually be served, or
    # dashboards using those cards render "custom element doesn't exist".
    resources = home_server.succeed(
        "sed -n '/^  resources:/,/^[^ ]/p' /var/lib/hass/configuration.yaml "
        "| grep -o '/local/[^ ]*'"
    ).split()
    assert resources, "no lovelace resources declared"
    for url in resources:
        home_server.succeed(f"curl -fsS -o /dev/null 'http://127.0.0.1:8123{url}'")

    home_server.fail("systemctl list-unit-files --no-legend | grep -E 'build-coordination|nixos-auto-deploy|smarthome-auto-deploy'")
    home_server.fail("find /etc/ssh -maxdepth 1 -type f -name '*deploy*' -print -quit | grep -q .")
    home_server.succeed("test ! -e /run/agenix/deploy-ssh-key")
    home_server.succeed("test ! -e /run/agenix/smarthome-deploy-ssh-key")
    home_server.fail("find -L /run/agenix -maxdepth 1 -type f -name '*deploy*' -print -quit | grep -q .")
    failed_units = home_server.succeed("systemctl --failed --no-legend")
    assert failed_units.strip() == "", (
        "units failed in this composition; the system-deploy timer is pushed to 1h "
        "above, so this is a real failure and not the deploy timer firing mid-run:\n"
        + failed_units
    )
  '';
}
