"""In-VM client for checks.ha-tailscale-proxy.

Onboards Home Assistant, creates a local-only resident, then signs that
resident in two ways: as Tailscale Serve delivers a request (to the tailnet
proxy, carrying the device's 100.x address) and as cloudflared delivers one
(straight to Home Assistant, carrying a public address). Prints one JSON
object per check and exits non-zero if any check failed.

Usage: ha-tailscale-proxy.py <proxy-port> <ha-port>
"""

import asyncio
import json
import sys

import aiohttp

TAILNET_DEVICE = "100.84.77.8"
PUBLIC_CLIENT = "203.0.113.7"
TAILNET_HOST = "home-server.tailbebb40.ts.net"
TUNNEL_HOST = "ha.example.com"
CLIENT_ID = f"https://{TAILNET_HOST}/"
REDIRECT_URI = f"{CLIENT_ID}?auth_callback=1"
RESIDENT = {"username": "resident", "password": "resident-test-password-1"}

# Values the proxy's device log must never contain.
QUERY_CANARY = "QUERYCANARY4471"
AUTH_CANARY = "AUTHCANARY9902"
WEBHOOK_CANARY = "WEBHOOKCANARY3318"
# Home Assistant routes whose path segment is a bearer token.
PATH_CANARIES = [
    f"/api/webhook/{WEBHOOK_CANARY}",
    "/api/hls/HLSCANARY5521/playlist.m3u8",
    "/api/tts_proxy/TTSCANARY6630",
    "/api/hassio_ingress/INGRESSCANARY7714/",
    "/api/reolink/hls/entry/REOLINKCANARY8825/x.m3u8",
    "/api/image/serve/IMAGECANARY9036/512x512",
]

# What Tailscale Serve adds: its own X-Forwarded-* set plus the identity of
# the tailnet user behind the device.
TAILSCALE_SERVE = {
    "X-Forwarded-For": TAILNET_DEVICE,
    "X-Forwarded-Proto": "https",
    "X-Forwarded-Host": TAILNET_HOST,
    "Host": TAILNET_HOST,
    "Tailscale-User-Login": "resident@example.com",
    "Tailscale-User-Name": "Test Resident",
}
CLOUDFLARED = {
    "X-Forwarded-For": PUBLIC_CLIENT,
    "X-Forwarded-Proto": "https",
    "Host": TUNNEL_HOST,
}

results: list[dict[str, object]] = []


def check(name: str, ok: bool, detail: object) -> None:
    results.append({"check": name, "ok": ok, "detail": detail})
    print(json.dumps(results[-1]), flush=True)


async def owner_token(session: aiohttp.ClientSession, ha: str) -> str:
    client_id = f"{ha}/"
    async with session.post(
        f"{ha}/api/onboarding/users",
        json={
            "client_id": client_id,
            "name": "Owner",
            "username": "owner",
            "password": "owner-test-password-1",
            "language": "en",
        },
    ) as resp:
        resp.raise_for_status()
        code = (await resp.json())["auth_code"]
    async with session.post(
        f"{ha}/auth/token",
        data={"grant_type": "authorization_code", "code": code, "client_id": client_id},
    ) as resp:
        resp.raise_for_status()
        return (await resp.json())["access_token"]


async def ws_commands(
    session: aiohttp.ClientSession, ha: str, token: str, commands: list[dict]
) -> list[dict]:
    replies = []
    async with session.ws_connect(f"{ha}/api/websocket") as ws:
        await ws.receive_json()
        await ws.send_json({"type": "auth", "access_token": token})
        assert (await ws.receive_json())["type"] == "auth_ok"
        for number, command in enumerate(commands, start=1):
            await ws.send_json({"id": number, **command})
            reply = await ws.receive_json()
            assert reply["success"], reply
            replies.append(reply["result"])
    return replies


async def create_local_only_resident(
    session: aiohttp.ClientSession, ha: str, token: str
) -> None:
    [created] = await ws_commands(
        session,
        ha,
        token,
        [
            {
                "type": "config/auth/create",
                "name": "Resident",
                "group_ids": ["system-users"],
                "local_only": True,
            }
        ],
    )
    user = created["user"]
    assert user["local_only"] is True, user
    await ws_commands(
        session,
        ha,
        token,
        [
            {
                "type": "config/auth_provider/homeassistant/create",
                "user_id": user["id"],
                **RESIDENT,
            }
        ],
    )


async def sign_in(
    session: aiohttp.ClientSession, base: str, headers: dict[str, str]
) -> tuple[int, dict]:
    """Runs the login flow; returns the final status and body."""
    async with session.post(
        f"{base}/auth/login_flow",
        headers=headers,
        json={
            "client_id": CLIENT_ID,
            "handler": ["homeassistant", None],
            "redirect_uri": REDIRECT_URI,
        },
    ) as resp:
        resp.raise_for_status()
        flow_id = (await resp.json())["flow_id"]
    async with session.post(
        f"{base}/auth/login_flow/{flow_id}",
        headers=headers,
        json={"client_id": CLIENT_ID, **RESIDENT},
    ) as resp:
        return resp.status, await resp.json()


async def exchange(
    session: aiohttp.ClientSession, base: str, headers: dict[str, str], code: str
) -> str:
    async with session.post(
        f"{base}/auth/token",
        headers=headers,
        data={"grant_type": "authorization_code", "code": code, "client_id": CLIENT_ID},
    ) as resp:
        resp.raise_for_status()
        return (await resp.json())["access_token"]


async def rest_status(
    session: aiohttp.ClientSession, base: str, headers: dict[str, str], token: str
) -> int:
    async with session.get(
        f"{base}/api/", headers={**headers, "Authorization": f"Bearer {token}"}
    ) as resp:
        return resp.status


async def ws_auth(
    session: aiohttp.ClientSession, base: str, headers: dict[str, str], token: str
) -> str:
    async with session.ws_connect(f"{base}/api/websocket", headers=headers) as ws:
        await ws.receive_json()
        await ws.send_json({"type": "auth", "access_token": token})
        return (await ws.receive_json())["type"]


async def main(proxy_port: str, ha_port: str) -> int:
    proxy = f"http://127.0.0.1:{proxy_port}"
    ha = f"http://127.0.0.1:{ha_port}"
    async with aiohttp.ClientSession() as session:
        await create_local_only_resident(session, ha, await owner_token(session, ha))

        # The fault this proxy exists for: Tailscale Serve pointed straight at
        # Home Assistant hands it the device's 100.x address, which Home
        # Assistant does not count as local.
        status, body = await sign_in(session, ha, TAILSCALE_SERVE)
        check("tailnet straight to HA is refused", status == 403, [status, body])

        # The cloudflared path: straight to Home Assistant with a public
        # address. A local-only account must stay out.
        status, body = await sign_in(session, ha, CLOUDFLARED)
        check(
            "tunnel path refuses a local-only sign-in",
            status == 403 and "cannot authenticate remotely" in str(body),
            [status, body],
        )

        status, body = await sign_in(session, proxy, TAILSCALE_SERVE)
        signed_in = status == 200 and body.get("type") == "create_entry"
        check("tailnet proxy admits a local-only sign-in", signed_in, [status, body])
        if not signed_in:
            return 1
        token = await exchange(session, proxy, TAILSCALE_SERVE, body["result"])

        status = await rest_status(session, proxy, TAILSCALE_SERVE, token)
        check("REST with the token through the proxy", status == 200, status)
        status = await rest_status(session, ha, CLOUDFLARED, token)
        check("REST with the same token on the tunnel path is refused", status == 401, status)

        kind = await ws_auth(session, proxy, TAILSCALE_SERVE, token)
        check("WebSocket upgrade and auth through the proxy", kind == "auth_ok", kind)
        kind = await ws_auth(session, ha, CLOUDFLARED, token)
        check("WebSocket auth on the tunnel path is refused", kind == "auth_invalid", kind)

        # Secrets the device log must leave out: a query string (Home
        # Assistant carries auth codes there), an Authorization header and the
        # bearer tokens Home Assistant routes carry in the path.
        async with session.get(
            f"{proxy}/api/?code={QUERY_CANARY}",
            headers={**TAILSCALE_SERVE, "Authorization": f"Bearer {AUTH_CANARY}"},
        ) as resp:
            check("canary request answered", resp.status == 401, resp.status)
        for path in PATH_CANARIES:
            async with session.post(f"{proxy}{path}", headers=TAILSCALE_SERVE) as resp:
                check(f"path canary answered: {path}", resp.status < 500, resp.status)

    return 0 if all(result["ok"] for result in results) else 1


if __name__ == "__main__":
    sys.exit(asyncio.run(main(sys.argv[1], sys.argv[2])))
