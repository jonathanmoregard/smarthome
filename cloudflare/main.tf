# Cloudflare edge rules in front of the Home Assistant tunnel. The tunnel
# itself, its DNS record and the path allowlist live in Nix
# (nixos/modules/home-assistant.nix); these are only the rules that must run
# at Cloudflare's edge. Apply by hand: docs/home-server/home-assistant.md.

terraform {
  required_providers {
    cloudflare = {
      # Pinned by nixpkgs-system through the flake; see the cloudflare-apply app.
      source = "cloudflare/cloudflare"
    }
  }
}

provider "cloudflare" {
  # Reads CLOUDFLARE_API_TOKEN from the environment.
}

variable "zone_id" {
  type        = string
  description = "Zone ID of the domain the hostname is in (dashboard → domain → Overview)."
}

variable "hostname" {
  type        = string
  description = "The tunnel's public hostname; must match homeServer.homeAssistantTunnel.hostname."
}

locals {
  # Anthropic's published outbound ranges for calls to MCP servers:
  # https://platform.claude.com/docs/en/api/ip-addresses
  anthropic_outbound = "{160.79.104.0/21 153.61.208.0/20}"
}

resource "cloudflare_ruleset" "firewall" {
  zone_id = var.zone_id
  name    = "home-assistant"
  kind    = "zone"
  phase   = "http_request_firewall_custom"

  rules = [
    {
      # The token exchange and the MCP calls come from Anthropic's servers,
      # never from a browser; the authorize page and login flow stay open
      # because they run in the user's own browser.
      description = "Token and MCP endpoints: Anthropic only"
      expression  = "(http.host eq \"${var.hostname}\" and http.request.uri.path in {\"/auth/token\" \"/api/mcp/assist\"} and not ip.src in ${local.anthropic_outbound})"
      action      = "block"
      enabled     = true
    },
  ]
}

resource "cloudflare_ruleset" "rate_limit" {
  zone_id = var.zone_id
  name    = "home-assistant-login"
  kind    = "zone"
  phase   = "http_ratelimit"

  rules = [
    {
      # A login is about three requests (start, password, code). The free
      # plan allows a 10 s period and mitigation only.
      description = "Login flow rate limit"
      expression  = "(http.request.uri.path contains \"/auth/login_flow\")"
      action      = "block"
      enabled     = true
      ratelimit = {
        characteristics     = ["ip.src", "cf.colo.id"]
        period              = 10
        requests_per_period = 5
        mitigation_timeout  = 10
      }
    },
  ]
}

# Bot Fight Mode and "Block AI bots" stop claude.ai connectors outright
# (their User-Agent is Claude-User); keep both off for this zone.
resource "cloudflare_bot_management" "zone" {
  zone_id            = var.zone_id
  fight_mode         = false
  ai_bots_protection = "disabled"
}
