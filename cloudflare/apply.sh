# Applies the Cloudflare edge rules in cloudflare/. Run from a checkout:
#   nix run .#cloudflare-apply
# Extra arguments go to `tofu apply` (for example -destroy). The plan is shown
# and needs a "yes" before anything changes. Commit terraform.tfstate after.

root=$(git rev-parse --show-toplevel)
cd "$root/cloudflare"

if [ -z "${CLOUDFLARE_API_TOKEN:-}" ]; then
  read -r -s -p 'Cloudflare API token (from KeePass; input hidden): ' CLOUDFLARE_API_TOKEN
  echo
  export CLOUDFLARE_API_TOKEN
fi

tofu init -input=false -no-color >/dev/null
tofu apply "$@"
