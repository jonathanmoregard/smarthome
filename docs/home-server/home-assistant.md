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

From anywhere else, over the tailnet: <https://home-server.tailbebb40.ts.net>.
Tailscale Serve terminates TLS with a certificate Tailscale issues for that
name, so browsers accept a password and `Secure` cookies. Port 443 is open on
`tailscale0` only and 8123 is never open there. Do not enable Funnel.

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

## Working with the Home Assistant MCP

Agents change the runtime state above through the Home Assistant MCP server
(`ha-mcp`). Follow these steps for every write to an automation, script,
scene, helper or dashboard.

Each object has a read tool: `ha_config_get_automation`,
`ha_config_get_script`, `ha_config_get_scene` or `ha_config_get_dashboard`.
Read a simple helper (`input_*`, `counter`, `timer`, `schedule`) with
`ha_config_list_helpers(helper_type=...)`. A flow helper (`template`, `group`,
`utility_meter` and the other config-flow types) is a config entry: read it
with `ha_get_integration(entry_id=..., include_options=True)`.
`ha_config_list_helpers` cannot read flow helpers on this server, because
that needs the `ha_mcp_tools` custom component.

1. **Read the guide.** Call `ha_get_skill_guide()` before the first write and
   read the reference file its table names for the task. The first line of
   every guide read carries an acknowledgment key. Pass it verbatim as
   `BestPracticeKey` to `ha_config_set_automation`, `ha_config_set_script`,
   `ha_config_set_scene`, `ha_config_set_helper` and
   `ha_config_set_dashboard`; without it these writes are refused. The key
   changes every hour and with every MCP server process, so never copy one
   from notes or an earlier session: when a write is refused for the key,
   read the guide again. Once you have read it, pass `MandatoryBPS=false` so
   later write responses stop repeating the reference files.
2. **Save a before-image.** Before the first write to an object in a session,
   read it with its read tool and keep the `config_hash` it returns (helpers
   have none). Then call `ha_manage_backup(scope="edits", action="create",
   domain=..., entity_id=...)`. `domain` is `automation`, `script`, `scene`,
   `dashboard` or `helper_<type>`; `entity_id` is the id the
   `ha_config_get_*` call took (`automation.<id>` for an automation, the bare
   `<id>` for a script). Write the returned `backup_name` into your notes or
   handoff. The server also snapshots an object before each write it makes,
   but that capture is best-effort and says nothing when it fails; the
   explicit one fails before anything has changed. A flow helper has no such
   backup on this server: among the flow types only `template` has one, and
   it reads through the `ha_mcp_tools` custom component, which is not
   installed. Save the output of `ha_get_integration(entry_id=...,
   include_options=True)` in your notes as its before-image instead.
3. **Dry-run first.** For the lighting engine, call
   `ha_call_service(domain="script", service="ls_apply", data={...},
   return_response=True)` with `dry_run: true`, `test_now: <ISO time>`,
   `debug: true`, and `force_all: true` to plan every lamp. A dry run changes
   no lamp. Run it before and after the edit and compare.
4. **Write.** For a small edit, use `python_transform` with the `config_hash`
   from step 2. A transform may not use `def`, `class`, `try`, `while` or
   `import`. The body of a lambda or a generator expression
   (`any(... for ...)`, `sum(... for ...)`) sees only its own parameters and
   loop variables: any other name, `config` included, raises `NameError`.
   Use a `for` loop with
   `break`, or a list comprehension. For a restructure, send the whole
   `config` with the `config_hash`. A helper has no `config_hash`: pass only
   the changed fields to `ha_config_set_helper` with its `helper_id`, as typed
   fields for a simple helper. For a flow helper, put them in `config` and
   pass its config entry id as `helper_id`; fields you leave out keep their
   values.
5. **Read back.** Read the object again with its read tool and confirm the
   change. `ha_manage_backup(scope="edits", action="diff",
   backup_name=...)` with the name from step 2 lists every difference from
   the before-image. Repeat the dry run. Every write changes the object's
   `config_hash`: a later write to the same object takes the hash from this
   read, not the one from step 2. For a flow helper, compare the read with
   the options saved in step 2 yourself.
6. **Roll back** a wrong edit with `ha_manage_backup(scope="edits",
   action="restore", backup_name=...)`. It rewrites that one object and
   restarts nothing. A flow helper has no backup to restore: write the
   options saved in step 2 back with `ha_config_set_helper`. `ha_manage_backup(scope="edits", action="list",
   domain=..., entity_id=...)` lists the earlier before-images.

A new object has nothing to read or back up. When its read tool finds
nothing, skip step 2 and write it with no `config_hash`: an automation,
script, scene or dashboard with `config`, a simple helper with `name` and
typed fields, a flow helper with `name` and `config`. `python_transform`
needs an existing object. Steps 1, 3 and 5 still apply, without the diff.
There is no before-image to restore, so remove a wrong new object instead:
`ha_config_remove_automation`, `ha_config_remove_script`,
`ha_config_remove_scene`, `ha_config_delete_dashboard` or
`ha_remove_helpers_integrations(target=..., helper_type=..., confirm=True)`.

A light call that sets brightness, colour or an effect through the MCP
carries the MCP user's id, so
`automation.lighting_schedule_lamp_change_detector` records it as a
resident's hold on that lamp. Test with dry runs instead, and never move live
lamps out of Night in the evening.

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
