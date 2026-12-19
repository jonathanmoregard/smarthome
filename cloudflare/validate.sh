#!/usr/bin/env bash
# Offline format and schema check of cloudflare/ against the pinned provider.
# Usage: validate.sh <tofu> <cloudflare-dir>
set -euo pipefail

tofu=$1
src=$2
work=$(mktemp -d)
cp "$src"/*.tf "$src"/*.tfvars.json "$work"/
cd "$work"

"$tofu" fmt -check -diff
"$tofu" init -backend=false -input=false -no-color >/dev/null
"$tofu" validate -no-color
