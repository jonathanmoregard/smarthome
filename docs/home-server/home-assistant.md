# Home Assistant

Home Assistant (HA) runs on home-server through the NixOS module in
[`nixos/modules/home-assistant.nix`](../../nixos/modules/home-assistant.nix).
Nix owns only infrastructure: the service, its built-in integrations,
HTTPS access and the public tunnel. Everything residents may want to change lives in HA's own state
under `/var/lib/hass` and is changed in the web UI, without a pull request:
accounts, home name, location and time zone, the MQTT connection, custom
integrations, and the lighting schedule with its helpers, scripts,
automations and dashboards.

## Open it

From the home wifi: <http://192.168.0.148:8123>. Port 8123 is open on the
wired LAN interface (`enp1s0`) alone, so household phones keep working when
Tailscale does not.

**Reserve that address in the router before relying on it.** The lease is one
hour and the DHCP pool spans the whole subnet, so the address is stable by
accident. The companion app's internal URL is pinned to it, and the first
lease change brings back the outage this path exists to prevent.

This path is plain HTTP, and the threat is not the Internet but the wifi
itself. Under WPA2-PSK anyone who knows the passphrase can decrypt another
client's traffic, and what they lift is the companion app's long-lived
refresh token, which is durable admin over the house rather than a glimpse.
Keeping the passphrase inside the household is the actual control; this
router cannot create an isolated guest SSID, so a visitor who is given the
passphrase is inside this boundary until it is changed.

From anywhere else, over the tailnet: <https://home-server.tailbebb40.ts.net>.
Tailscale Serve terminates TLS with a certificate Tailscale issues for that
name, so browsers accept a password and `Secure` cookies. It hands requests
to the [tailnet proxy](#local-only-accounts-and-the-tailnet-proxy) on
`127.0.0.1:8124`, which passes them to Home Assistant. Port 443 is open on
`tailscale0` only and 8123 is never open there. The only public path is the
Cloudflare Tunnel described in
[Public endpoint](#public-endpoint-for-the-claude-connector); do not enable
Tailscale Funnel.

Be precise about what keeps 8123 off the tailnet, because the two address
families are protected differently. Home Assistant binds the IPv4 wildcard,
which includes the tailnet address, so on IPv4 the firewall rule is the only
thing standing between the tailnet and plain HTTP: it is a rule, not a
property of the listener. On IPv6 there is no listener to reach at all, since
Home Assistant binds only `::1`, so a router that ever delegates a routable
IPv6 prefix cannot carry plain 8123 out with it. IPv4 reaches the Internet
only through NAT, which no router here forwards inbound.

In the companion app, set the internal URL to the LAN address, the external
URL to the tailnet one, and the home network SSID, so it switches by itself.

One-time, in the Tailscale admin console: DNS, then enable **HTTPS
Certificates**. Until then `tailscale-serve-home-assistant.service` fails and
retries every 30 s. Check it with
`systemctl status tailscale-serve-home-assistant`.

### Local-only accounts and the tailnet proxy

Every resident's account has **Can only log in from the local network** on;
only `claude` (see [below](#public-endpoint-for-the-claude-connector)) does
not. That makes the Cloudflare Tunnel useless to a resident's password, and
leaves `claude`, with its two-factor login, the only account that can sign in
from the Internet.

Home Assistant decides "local" from the client address, and both proxies in
front of it say where a request came from in `X-Forwarded-For`: cloudflared
gives the visitor's public address, Tailscale Serve the device's tailnet
address (`100.x`). Home Assistant does not count `100.64.0.0/10` as local, so
with Serve pointed straight at it, local-only accounts were refused over the
tailnet too.

So Serve points at a small nginx proxy on `127.0.0.1:8124` instead. It
replaces `X-Forwarded-For` with `127.0.0.1`, keeps `X-Forwarded-Proto` and
`X-Forwarded-Host` from Serve, and passes everything, WebSocket included, on
to `127.0.0.1:8123`. Home Assistant then counts every tailnet request as
local. cloudflared does not go through it: it still talks to
`127.0.0.1:8123` with the visitor's address, so local-only accounts stay
refused there. The proxy listens on loopback alone and no firewall rule
mentions its port. `checks.ha-tailscale-proxy` signs a local-only user in
both ways against a real Home Assistant, and `checks.ha-tunnel-ingress` pins
the tunnel to port 8123.

Two consequences:

1. Home Assistant's own logs now show tailnet requests as `127.0.0.1`. Which
   device made a request is in the proxy's log instead, one JSON line per
   request with the device's tailnet address, its Tailscale user, method,
   path, status and time:

   ```console
   journalctl -t ha_tailnet_access
   ```

   Query strings (Home Assistant puts auth codes there) and the
   `Authorization` header are never logged, and the path stops after two
   segments (`/api/webhook`, `/api/services`, `/auth/token`): Home
   Assistant routes carry webhook IDs, stream, TTS and image tokens from
   the third segment on. nginx's own runtime error log is off, because
   every error line quotes the whole request; a request that failed while
   Home Assistant was down shows as a 502 in the device log, and a proxy
   that fails to start still says why in `journalctl -u nginx`.
2. Webhooks that Home Assistant restricts to the local network now answer
   tailnet devices as well.

Anything that should count as local from another machine, such as Claude's
local Home Assistant MCP server, uses the tailnet HTTPS URL above rather
than the server's `100.x` address and port 8123, which skips the proxy and
which the firewall closes on the tailnet anyway. At home the LAN URL is
local as it is.

## Give a housemate access, isolated from your other machines

Use node sharing, not an invite into your tailnet. The housemate keeps their own
tailnet and sees only `home-server`. They cannot see your laptops or any deploy
target, even if a policy is misconfigured.

1. Admin console, Machines, `home-server`, Share. Send the link to the
   housemate's own Tailscale account.
2. In the tailnet policy, limit what shared users may reach to HTTPS only:

   ```json
   "grants": [
     {
       "src": ["autogroup:shared"],
       "dst": ["100.87.199.107"],
       "ip":  ["tcp:443"]
     }
   ]
   ```

   Port 22 stays unreachable to them, so SSH access described in
   [`access.md`](access.md) remains operator-only.
3. The housemate accepts the share and opens the same URL. Create their HA
   account under Settings, People first: sharing grants reachability, not a
   login.

Revoke by removing the share. Their reachability ends at once.

## Phones

1. Install the Home Assistant Companion app (iOS or Android). Enter
   `http://192.168.0.148:8123` while on the home wifi and log in with your HA
   account.
2. In the app, under Settings → Companion app → Server, set the **internal**
   URL to `http://192.168.0.148:8123`, the **external** URL to
   `https://home-server.tailbebb40.ts.net`, and the **home network SSID** to
   your wifi. The app then uses the LAN at home and the tailnet elsewhere,
   without being asked.
3. Install the Tailscale app and sign in, for the away-from-home half.
   Housemates accept the node share in their own Tailscale account instead.
4. The mobile browser works at either URL, under the same conditions.

At home the app does not need Tailscale at all; that is the point of the LAN
path, and it is what keeps the house working when a phone's VPN session
drops. Away from home Tailscale is required. On Android, Tailscale sessions
are routinely killed by battery management — on Samsung set the app's battery
use to Unrestricted and add it to "Never sleeping apps", or the away-from-home
half will keep failing. The `mobile_app` integration is already enabled in
Nix.

## Public endpoint for the Claude connector

The Claude apps (claude.ai, desktop, mobile) call MCP servers from
Anthropic's cloud and accept only a public HTTPS endpoint, so a Cloudflare
Tunnel publishes a narrow slice of Home Assistant on the Internet.
`cloudflared` dials out to Cloudflare; no port is opened and Home Assistant
stays on loopback. Cloudflare terminates TLS, so it sees these requests in
the clear.

Three layers decide what the Internet can reach:

1. **The tunnel's path allowlist**, in Nix (`publicPaths` in
   [`home-assistant.nix`](../../nixos/modules/home-assistant.nix)). Only the
   connector's OAuth sign-in (`/.well-known/`, `/auth/`, and the files the
   authorize page loads: `/frontend_latest/`, `/frontend_es5/`, `/static/`,
   `/manifest.json`) and the MCP endpoint `/api/mcp/assist` reach Home
   Assistant. Everything else, the REST and WebSocket APIs included, gets a
   404 from the tunnel, so the token Claude holds can do no more than the
   scripts exposed to Assist. `checks.ha-tunnel-ingress` runs the real
   `cloudflared` against the rendered config to pin this. It deploys with
   the host and needs no Cloudflare apply.
2. **Cloudflare edge rules**, in [`cloudflare/`](../../cloudflare/main.tf)
   (OpenTofu): `/auth/token` and `/api/mcp/assist` answer only Anthropic's
   published outbound ranges; the login flow is rate-limited; Bot Fight Mode
   and "Block AI bots" stay off, since both stop the connector (its
   User-Agent is `Claude-User`).
3. **Home Assistant's own login**: every account except `claude` is
   local-only, so through the tunnel only `claude` can sign in (see
   [Local-only accounts](#local-only-accounts-and-the-tailnet-proxy)).
   Every account still has a long password and two-factor authentication
   (Profile → Multi-factor authentication modules → Authenticator app).
   Home Assistant cannot require either, so check each account, and turn
   local-only on for each new one. The public slice still includes the
   login page, so Home Assistant must stay current: bump `nixpkgs-system`
   for security releases.

Login banning (`http.ip_ban_enabled`) stays off. Bans are permanent, and the
connector's OAuth discovery starts with an unauthenticated 401 from
Anthropic's rotating addresses, so it could ban the connector itself.

### Set it up once

1. **Tunnel.** On an operator machine, with the zone's domain on Cloudflare:

   ```console
   nix shell nixpkgs#cloudflared --command cloudflared tunnel login
   nix shell nixpkgs#cloudflared --command cloudflared tunnel create home-assistant
   nix shell nixpkgs#cloudflared --command cloudflared tunnel route dns home-assistant <hostname>
   ```

   Encrypt `~/.cloudflared/<tunnel-id>.json` to the host recipient (see
   [`secrets.md`](secrets.md)) as
   `nixos/secrets/cloudflared-home-assistant.age`, keep the plaintext in
   KeePass and shred the file. Put the tunnel ID in
   `nixos/hosts/home-server/default.nix` and the hostname and zone ID in
   `cloudflare/terraform.tfvars.json`; both are read from there.
2. **Edge rules.** Create an API token (My Profile → API Tokens → Create
   Token → Custom) scoped to the one zone with **Zone WAF: Edit**,
   **Zone Settings: Edit** and **Bot Management: Edit**, kept in KeePass.
   Then run `nix run .#cloudflare-apply`, review the plan, answer `yes`, and
   commit `cloudflare/terraform.tfstate`. It holds only IDs, no secrets.
   Re-run after any change under `cloudflare/`.
3. **Home Assistant.**
   1. Settings → System → Network → Home Assistant URL: set the
      **Internet** URL to `https://<hostname>`. OAuth discovery
      (`/.well-known/oauth-protected-resource`) answers only for a request
      whose host and port match a configured URL, so without this the
      connector cannot sign in (404). It stays out of YAML on purpose: any
      core key there makes the whole general-settings page read-only. The
      companion app keeps its own URLs, so this does not change how phones
      connect.
   2. Create a dedicated person and user, `claude`, **not** an
      administrator, with a long password and two-factor authentication.
   3. Settings → Voice assistants → Expose: turn **Expose new entities** off
      and expose only the scripts meant for Claude. Exposure is global for
      Assist, so anything exposed here is visible to every Assist client.
   4. Settings → Devices & services → Add integration → Model Context
      Protocol Server, with the Assist API.
   5. Settings → Devices & services → Add integration → Local To-do, named
      **Telefonlarm**. The phone-alarm scripts record each alarm they set
      there, so Claude can list alarms and remove them by name. Keep the
      list unexposed: only the scripts touch it.
4. **Claude.** Customize → Connectors → Add custom connector, URL
   `https://<hostname>/api/mcp/assist`, and choose Claude's published
   identity for OAuth. Sign in as `claude` in a private window. In the
   connector's permissions, set the alarm-deleting tool to **Always ask**,
   and keep this connector out of chats that also use web or email
   connectors.

### Withdraw it

Revoke Claude alone by deleting the `claude` user. To take the endpoint off
the Internet, set `homeServer.homeAssistantTunnel = null` and deploy, then
delete the tunnel (`cloudflared tunnel delete home-assistant`) and its DNS
record, and run `nix run .#cloudflare-apply -- -destroy`.

Do not enable Tailscale Funnel: it would publish all of Home Assistant,
around every layer above.

## First-time setup

Do these steps once per install, in order.

1. **Onboarding.** The first visit asks for an owner account. Create it, then
   add one account per resident under Settings → People, each with **Can
   only log in from the local network** on.
2. **MQTT.** Go to Settings → Devices & services → Add integration → MQTT.
   Broker `127.0.0.1`, port `1883`, no username or password. Zigbee2MQTT
   devices then appear on their own through MQTT discovery.
3. **Marketplace.** HACS is built into Home Assistant as the Marketplace since
   2026.11 (its panel is at `/marketplace`, reached from Settings). Through it, install
   **Variables+History** (`variable`), then restart HA; it provides the
   override store `sensor.ls_overrides`. A custom integration's Python
   requirements must first be added to `extraPackages` in the Nix module,
   since NixOS cannot pip-install them.
4. **Lighting schedule.** The schedule's helpers, scripts, automations and
   dashboards are runtime state in `/var/lib/hass`, restored from HA's backup.
   See [Lighting schedule](#lighting-schedule).

## Lighting schedule

The day is split into three blocks: **Day**, **Cosy** and **Night**. Each block
has a start time (with separate weekend times), a fade length, and one fixed
light setting per scope: House, or a room when that room's own toggle is on.
A lamp shows its current block's setting. During the fade before a block
starts, it crossfades from the previous block's setting to the next one.

| Part | Role |
|---|---|
| `ls_*` helpers | Block start and weekend times, fade minutes, per-room own-timing and own-light toggles, block light values |
| `script.ls_apply` | The engine: picks each lamp's block from the clock and helpers and sends that block's setting |
| `automation.lighting_schedule_engine` | Runs the engine every minute, at lamp switch-on and on setting changes |
| `sensor.ls_overrides` | Override store: `block:<scope>` forces a block, `light:<entity>` holds a lamp changed by hand |
| `automation.lighting_schedule_override_store_writer` | Only writer of the store, fed by `ls_override` events |
| `script.ls_override_block` | The Day/Cosy/Night chips on the dashboards |
| `automation.lighting_schedule_lamp_change_detector` | Turns a resident's manual lamp change into a hold |
| `automation.lighting_schedule_end_overrides` | Ends overrides after the set duration or at the set time |

Dashboards: `/lighting-schedule` (every resident: block times and light per
room, when overrides end) and `/house-lights` (Day/Cosy/Night chips). Personal
wake-light settings live on an admin-only dashboard.

Test engine changes without touching lamps: call `script.ls_apply` with
`dry_run: true`, `test_now: <ISO time>` and `debug: true`.

## Pair a device from the UI

Zigbee2MQTT owns the radio, so Home Assistant's own Add device flow (ZHA)
does not apply. Pair through Zigbee2MQTT's bridge entity instead:

1. Settings → Devices & services → MQTT → device **Zigbee2MQTT Bridge** →
   switch **Permit join** on. It closes by itself after 254 seconds.
2. Factory-reset the device close to the server while the window is open.
3. Once the interview completes, the device appears under the MQTT
   integration. Rename it there, then switch **Permit join** off.

`nix run .#pair-zigbee` from the repository does the same from a terminal.

## Add a lamp to the schedule

1. Complete the pairing steps above and open the new device under Settings →
   Devices & services → MQTT.
2. Label the device `house_schedule` for a dimmable lamp, or `on_off` for a
   plug that can only switch.
3. Assign it to its room's area. A lamp outside the scheduled rooms follows
   the House blocks.

The lamp gets its block's setting at its next switch-on. No repository change
is needed.

## Backups

HA's Backup integration (Settings → System → Backups) covers `/var/lib/hass`.
Zigbee2MQTT's pairing data (`/var/lib/zigbee2mqtt`) and Mosquitto's
persistence (`/var/lib/mosquitto`) are not included yet.
