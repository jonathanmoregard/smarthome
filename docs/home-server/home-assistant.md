# Home Assistant

Home Assistant (HA) runs on home-server through the NixOS module in
[`nixos/modules/home-assistant.nix`](../../nixos/modules/home-assistant.nix).
Nix owns only infrastructure: the service, its built-in integrations, HACS and
HTTPS access. Everything residents may want to change lives in HA's own state
under `/var/lib/hass` and is changed in the web UI, without a pull request:
accounts, home name, location and time zone, the MQTT connection, HACS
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

From anywhere else: <https://home-server.tailbebb40.ts.net>. Tailscale Serve
terminates TLS for that name on the tailnet, with a certificate Tailscale
issues, so browsers accept a password and `Secure` cookies. Port 443 is open on
`tailscale0` only and 8123 is never open there.

The same URL is also public on the Internet through Tailscale Funnel, which
`tailscale-serve-home-assistant.service` turns on after Serve, because claude.ai connectors call
from Anthropic's cloud and accept only a public HTTPS endpoint (see
[Claude connector](#claude-connector)). That puts Home Assistant's login page
in front of anyone who has the URL, so three things carry the security:

- every account has a long password and two-factor authentication
  (Profile → Multi-factor authentication modules → Authenticator app);
- Home Assistant stays current: a public instance needs security releases
  promptly, which here means bumping `nixpkgs-system`;
- the connector's own account is non-admin. Its MCP tools are only the
  scripts exposed to Assist, but the token Claude holds is an ordinary
  Home Assistant user token: over the REST and WebSocket APIs it can read
  every state and call any non-admin service in the house. Home Assistant has
  no per-user entity permissions to narrow that.

Login banning (`http.ip_ban_enabled`) stays off. Bans are permanent, and the
connector's OAuth discovery starts with an unauthenticated 401 from
Anthropic's rotating addresses, so it could ban the connector itself.

To withdraw Funnel, remove the `funnel` node attribute below from the tailnet
policy: the node can no longer publish, whatever it has stored, and tailnet
Serve is untouched. Check from off the tailnet (mobile data) that the URL no
longer answers. Then remove the `tailscale funnel` loop from
`nixos/modules/home-assistant.nix`, or it keeps retrying. Avoid
`tailscale funnel --https=443 off` on the node: it can remove the 443 handler
that tailnet Serve uses too. One-time, in the tailnet policy, give
the node the `funnel` attribute:

```json
"nodeAttrs": [
  { "target": ["100.87.199.107"], "attr": ["funnel"] }
]
```

Until then the unit retries Funnel every 60 s while tailnet Serve keeps
working.

Be precise about what keeps 8123 off the tailnet, because the two address
families are protected differently. Home Assistant binds the IPv4 wildcard,
which includes the tailnet address, so on IPv4 the firewall rule is the only
thing standing between the tailnet and plain HTTP: it is a rule, not a
property of the listener. On IPv6 there is no listener to reach at all, since
Home Assistant binds only `::1`, so a router that ever delegates a routable
IPv6 prefix cannot carry plain 8123 out with it. IPv4 reaches the Internet
only through NAT, which no router here forwards inbound.

In the companion app, set the internal URL to the LAN address, the external
URL to the `ts.net` one, and the home network SSID, so it switches by itself.

One-time, in the Tailscale admin console: DNS, then enable **HTTPS
Certificates**. Until then `tailscale-serve-home-assistant.service` fails and
retries every 30 s. Check it with
`systemctl status tailscale-serve-home-assistant`.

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

With Funnel on, Home Assistant is reachable without the share too, so the
share now only governs tailnet access. Revoke a housemate by deleting their
Home Assistant account; removing the share alone leaves the public URL working
for them.

## Phones

1. Install the Home Assistant Companion app (iOS or Android). Enter
   `http://192.168.0.148:8123` while on the home wifi and log in with your HA
   account.
2. In the app, under Settings → Companion app → Server, set the **internal**
   URL to `http://192.168.0.148:8123`, the **external** URL to
   `https://home-server.tailbebb40.ts.net`, and the **home network SSID** to
   your wifi. The app then uses the LAN at home and the tailnet elsewhere,
   without being asked.
3. Tailscale on the phone is optional. Funnel makes the external URL public,
   so the app reaches it from mobile data without a VPN session.
4. The mobile browser works at either URL, under the same conditions.

At home the app uses the LAN path. Away from home it uses Funnel, so Android
battery management killing a Tailscale session no longer breaks it. The
`mobile_app` integration is already enabled in Nix.

## Claude connector

The Claude apps (claude.ai, desktop, mobile) reach Home Assistant's built-in
MCP server through Funnel, and through it the phone: the Assist-exposed
scripts send companion-app commands to the phone (Do Not Disturb, alarms via a
Tasker profile). Set it up once:

1. Create a dedicated person and user, `claude`, **not** an administrator,
   with a long password and two-factor authentication.
2. Settings → Voice assistants → Expose: turn **Expose new entities** off and
   expose only the scripts meant for Claude. Exposure is global for Assist, so
   anything exposed here is visible to every Assist client.
3. Settings → Devices & services → Add integration → Model Context Protocol
   Server, with the Assist API.
4. In Claude: Customize → Connectors → Add custom connector, URL
   `https://home-server.tailbebb40.ts.net/api/mcp/assist`, and choose Claude's
   published identity for OAuth. Sign in as `claude` in a private window.
5. In the connector's permissions, set the alarm-deleting tool to **Always
   ask**, and keep this connector out of chats that also use web or
   email connectors.

Revoke by deleting the `claude` user.

## First-time setup

Do these steps once per install, in order.

1. **Onboarding.** The first visit asks for an owner account. Create it, then
   add one account per resident under Settings → People.
2. **MQTT.** Go to Settings → Devices & services → Add integration → MQTT.
   Broker `127.0.0.1`, port `1883`, no username or password. Zigbee2MQTT
   devices then appear on their own through MQTT discovery.
3. **HACS.** Go to Settings → Devices & services → Add integration → HACS and
   finish the GitHub device login. Through HACS, install **Variables+History**
   (`variable`) and restart HA; it provides the override store
   `sensor.ls_overrides`. A HACS integration's Python requirements must first
   be added to `extraPackages` in the Nix module, since NixOS cannot
   pip-install them.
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
