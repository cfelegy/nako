#!/usr/bin/env bash
# Check the front settings and backend build before starting this release's Portal server.
set -uo pipefail
release=$(cd "$(dirname "$0")/.." && pwd)
config=$1
export PATH=$HOME/.bun/bin:$PATH
bun=$(command -v bun || echo "$HOME/.bun/bin/bun")
why=$("$bun" "$release/portal/server/serve.ts" --check "$config" 2>&1) || {
  echo "portal: the Bun server can't start: $(printf '%s' "$why" | grep -v '^\s*$' | tail -n1)" >&2
  exit 1
}
exec "$bun" "$release/portal/server/serve.ts" "$config"
