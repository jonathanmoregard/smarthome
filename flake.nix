{
  description = "Reproducible home-server configuration";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-26.05";
  inputs.nixpkgs-system.url =
    "github:NixOS/nixpkgs/23bf3288d87fd6d46b0f2ef6e7050b770839f5d6";
  inputs.agenix.url = "github:ryantm/agenix";
  inputs.agenix.inputs.nixpkgs.follows = "nixpkgs-system";

  outputs =
    flakeInputs@{
      self,
      nixpkgs,
      nixpkgs-system,
      agenix,
    }:
    let
      system = "x86_64-linux";
      pkgs = import nixpkgs { inherit system; };
      pkgsSystem = import nixpkgs-system { inherit system; };
      collectInputSources = input:
        let
          inputSource = if builtins.isAttrs input && input ? outPath then input.outPath else input;
          children =
            if builtins.isAttrs input && input ? inputs then
              builtins.attrValues input.inputs
            else
              [ ];
        in
        [ inputSource ] ++ pkgsSystem.lib.concatMap collectInputSources children;
      homeServerCdInputSources = pkgsSystem.lib.unique (
        pkgsSystem.lib.concatMap collectInputSources (
          builtins.attrValues (builtins.removeAttrs flakeInputs [ "self" ])
        )
      );
      pairZigbee = pkgs.callPackage ./nix/pair-zigbee.nix { };
      # OpenTofu with the Cloudflare provider pinned by nixpkgs-system, so a
      # provider bump arrives with the OS bump and its checks.
      tofu = pkgsSystem.opentofu.withPlugins (p: [ p.cloudflare_cloudflare ]);
      cloudflareApply = pkgsSystem.writeShellApplication {
        name = "cloudflare-apply";
        runtimeInputs = [ tofu pkgsSystem.git ];
        text = builtins.readFile ./cloudflare/apply.sh;
      };
    in
    {
      packages.${system} = {
        pair-zigbee = pairZigbee;
      };

      apps.${system} = {
        pair-zigbee = {
          type = "app";
          program = pkgs.lib.getExe pairZigbee;
          meta.description = pairZigbee.meta.description;
        };
        cloudflare-apply = {
          type = "app";
          program = pkgsSystem.lib.getExe cloudflareApply;
          meta.description = "Apply the Cloudflare edge rules in cloudflare/";
        };
      };

      nixosModules.system-deploy = import ./nixos/modules/system-auto-deploy.nix;

      nixosConfigurations.home-server = nixpkgs-system.lib.nixosSystem {
        system = "x86_64-linux";
        specialArgs = { inherit self; };
        modules = [
          agenix.nixosModules.default
          ./nixos/hosts/home-server
        ];
      };

      nixosConfigurations.home-server-cd =
        self.nixosConfigurations.home-server.extendModules {
          modules = [
            ./nixos/tests/fixtures/home-server-cd-module.nix
            { system.extraDependencies = homeServerCdInputSources; }
          ];
        };

      nixosConfigurations.home-server-cd-bad =
        self.nixosConfigurations.home-server-cd.extendModules {
          modules = [
            { homeServerCd.releaseState = pkgsSystem.lib.mkForce "bad"; }
          ];
        };

      nixosConfigurations.home-server-cd-v2 =
        self.nixosConfigurations.home-server-cd.extendModules {
          modules = [
            { homeServerCd.releaseState = pkgsSystem.lib.mkForce "v2"; }
          ];
        };

      devShells.${system}.default = pkgs.mkShell {
        packages = with pkgs; [
          age
          python314Packages.hypothesis
        ];
      };

      checks.${system} = {
        pair-zigbee = import ./nix/tests/pair-zigbee.nix { inherit pkgs pairZigbee; };
        standalone-host = import ./nixos/tests/standalone-host.nix {
          inherit pkgsSystem;
          host = self.nixosConfigurations.home-server;
        };
        home-server-ssh = import ./nix/tests/home-server-ssh.nix {
          inherit pkgs;
          knownHosts = ./nixos/hosts/home-server/known_hosts;
          script = ./scripts/home-server-ssh;
        };
        home-server-services = import ./nixos/tests/home-server-services.nix {
          inherit agenix pkgsSystem;
          nixosSystem = nixpkgs-system.lib.nixosSystem;
          host = self.nixosConfigurations.home-server;
        };
        vm-home-server = import ./nixos/tests/home-server.nix {
          inherit agenix pkgsSystem;
        };
        home-assistant-lan = import ./nixos/tests/home-assistant-lan.nix {
          inherit pkgsSystem;
        };
        ha-tailscale-proxy = import ./nixos/tests/ha-tailscale-proxy.nix {
          inherit pkgsSystem;
          host = self.nixosConfigurations.home-server;
        };
        lighting-port = import ./nixos/tests/lighting-port.nix {
          inherit agenix pkgsSystem;
        };
        lighting-port-host = import ./nixos/tests/lighting-port-host.nix {
          inherit pkgsSystem;
          host = self.nixosConfigurations.home-server;
        };
        vm-home-server-cd = import ./nixos/tests/home-server-cd.nix {
          inherit agenix pkgsSystem;
          inputSources = homeServerCdInputSources;
          homeServerCdSystem = self.nixosConfigurations.home-server-cd.config.system.build.toplevel;
          homeServerCdBadSystem =
            self.nixosConfigurations.home-server-cd-bad.config.system.build.toplevel;
          homeServerCdV2System =
            self.nixosConfigurations.home-server-cd-v2.config.system.build.toplevel;
        };
        system-deploy = import ./nixos/tests/system-deploy.nix {
          inherit pkgs;
          nixosSystem = nixpkgs.lib.nixosSystem;
        };
        system-activator = import ./nixos/tests/system-activator.nix {
          inherit pkgs;
          script = ./nixos/modules/activate-system.sh;
        };
        zigbee2mqtt-watchdog = import ./nixos/tests/zigbee2mqtt-watchdog.nix {
          inherit pkgs;
          script = ./nixos/modules/zigbee2mqtt-watchdog.sh;
          driver = ./nixos/tests/zigbee2mqtt-watchdog.sh;
        };
        cloudflare = pkgsSystem.runCommand "cloudflare-validate" { } ''
          HOME=$TMPDIR ${pkgsSystem.bash}/bin/bash ${./cloudflare/validate.sh} \
            ${tofu}/bin/tofu ${./cloudflare} && touch $out
        '';
        hydrator = import ./nixos/tests/hydrator.nix {
          inherit pkgs;
          script = ./nixos/modules/hydrate-release-paths.sh;
        };
      }
      # Withdrawing the tunnel (homeAssistantTunnel = null) drops this check.
      // pkgsSystem.lib.optionalAttrs
        (self.nixosConfigurations.home-server.config.homeServer.homeAssistantTunnel != null)
        {
          ha-tunnel-ingress = import ./nixos/tests/ha-tunnel-ingress.nix {
            inherit pkgsSystem;
            host = self.nixosConfigurations.home-server;
          };
        };
    };
}
