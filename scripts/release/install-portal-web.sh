#!/usr/bin/env bash
# Installs the newest published Rune web build for a portal to serve. Safe to run again and again:
# it does nothing when that build is already in place.
#
# Required env:
#   NAKO_PORTAL_WEB_DIR  Dir to keep builds in. Point the portal's web_root at <dir>/current.
# Env overrides:
#   GH_REPO              GitHub repo (default: QuillDev/nako)
#   RELEASE_TAG          GitHub release tag (default: desktop-rune-canary)
#   NAKO_PORTAL_WEB_CACHE_DIR  Check this cache before downloading the archive.
set -euo pipefail

: "${NAKO_PORTAL_WEB_DIR:?set it to the directory that holds the portal web builds}"
GH_REPO="${GH_REPO:-QuillDev/nako}"
RELEASE_TAG="${RELEASE_TAG:-desktop-rune-canary}"
LOCAL_WEB_CACHE_DIR="${NAKO_PORTAL_WEB_CACHE_DIR:-$HOME/.local/share/nako-desktop-release/cache/web}"
PUBKEY="$(cd "$(dirname "$0")/../.." && pwd)/clients/pubkey.txt"
COMPRESS="$(cd "$(dirname "$0")" && pwd)/compress-web.ts"

mkdir -p "$NAKO_PORTAL_WEB_DIR"
cd "$NAKO_PORTAL_WEB_DIR"
exec 9>.lock
flock 9

work=$(mktemp -d -p . .work.XXXXXX)
trap 'rm -rf "$work"' EXIT

gh release download "$RELEASE_TAG" -R "$GH_REPO" -p latest.json -O "$work/latest.json"
version=$(jq -er '.platforms.web.version | select(test("^[0-9A-Za-z.-]+$"))' "$work/latest.json")
if [ "$(readlink current || true)" = "web-$version" ]; then
  exit 0
fi

if [ ! -d "web-$version" ]; then
  asset=$(basename "$(jq -er '.platforms.web.url' "$work/latest.json")")
  jq -er '.platforms.web.signature' "$work/latest.json" | base64 -d > "$work/web.minisig"
  base64 -d "$PUBKEY" > "$work/updater.pub"
  if [ -f "$LOCAL_WEB_CACHE_DIR/$asset" ] \
    && cp "$LOCAL_WEB_CACHE_DIR/$asset" "$work/web.zip" \
    && minisign -Vqm "$work/web.zip" -p "$work/updater.pub" -x "$work/web.minisig" 2>/dev/null; then
    :
  else
    gh release download "$RELEASE_TAG" -R "$GH_REPO" -p "$asset" -O "$work/web.zip"
    minisign -Vqm "$work/web.zip" -p "$work/updater.pub" -x "$work/web.minisig"
  fi
  unzip -q "$work/web.zip" -d "$work/web"
  [ -f "$work/web/index.html" ] || { echo "web build $version has no index.html" >&2; exit 1; }
  bun "$COMPRESS" "$work/web"
  mv "$work/web" "web-$version"
fi

# Renaming over the old link swaps builds in one step.
ln -s "web-$version" "$work/current"
mv -T "$work/current" current
echo "Portal web is now $version"

# Keep the selected build and up to two other builds by modification time.
find . -maxdepth 1 -type d -name 'web-*' ! -name "web-$version" -printf '%T@ %f\n' \
  | sort -rn | tail -n +3 | cut -d' ' -f2- | xargs -r -d '\n' rm -rf --
