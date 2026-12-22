#!/usr/bin/env bash
# Sign Rune ZIPs and APKs with minisign and upload them before replacing latest.json.
# Merge the supplied platforms into the release manifest when a valid one is available.
#
# Required env:
#   GH_TOKEN, GH_REPO, RELEASE_TAG, VERSION, PUBLISHED_AT,
#   NAKO_UPDATER_KEY, NAKO_UPDATER_KEY_PASSWORD
# Optional env:
#   NOTES               release notes (default: empty)
#   IS_PRERELEASE       set to false for a stable release (default: true)
#   GITHUB_SHA          target commit when creating a release
#   STABLE_LATEST_TAG   also update this rolling release's latest.json pointing at RELEASE_TAG assets
#
# Args:
#   <platform>=<artifact_path> ...   e.g. android-arm64=dist/nako-desktop-rune-0.1.0-android-arm64.apk
set -euo pipefail

if [ "$#" -lt 1 ]; then
  echo "usage: $0 <platform>=<zip_path>..." >&2
  exit 1
fi

: "${GH_TOKEN:?GH_TOKEN required}"
: "${GH_REPO:?GH_REPO required}"
: "${RELEASE_TAG:?RELEASE_TAG required}"
: "${VERSION:?VERSION required}"
: "${PUBLISHED_AT:?PUBLISHED_AT required}"
: "${NOTES:=}"
: "${IS_PRERELEASE:=true}"
: "${NAKO_UPDATER_KEY:?NAKO_UPDATER_KEY required}"
: "${NAKO_UPDATER_KEY_PASSWORD:?NAKO_UPDATER_KEY_PASSWORD required}"

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

key_file="$work/updater.key"
printf '%s' "$NAKO_UPDATER_KEY" | base64 -d > "$key_file"
chmod 600 "$key_file"

ensure_release() {
  local tag=$1
  local title=$2
  local prerelease=$3
  if gh release view "$tag" -R "$GH_REPO" >/dev/null 2>&1; then
    return 0
  fi
  local flags=(--title "$title" --notes "$NOTES" --latest=false)
  if [ "$prerelease" = "true" ]; then
    flags+=(--prerelease)
  fi
  if [ -n "${GITHUB_SHA:-}" ]; then
    flags+=(--target "$GITHUB_SHA")
  fi
  gh release create "$tag" -R "$GH_REPO" "${flags[@]}"
}

if [ "$IS_PRERELEASE" = "true" ]; then
  release_title="Desktop Rune Canary"
else
  release_title="Desktop Rune $VERSION"
fi

ensure_release "$RELEASE_TAG" "$release_title" "$IS_PRERELEASE"

manifest="$work/latest.json"
if gh release download "$RELEASE_TAG" -R "$GH_REPO" -p "latest.json" -O "$manifest" 2>/dev/null; then
  jq -e '.platforms | type == "object"' "$manifest" >/dev/null 2>&1 || printf '{"version":"","platforms":{}}\n' > "$manifest"
else
  printf '{"version":"","platforms":{}}\n' > "$manifest"
fi

updated_platforms=()
upload_files=()
sign_pids=()
specs=("$@")

for spec in "${specs[@]}"; do
  platform=${spec%%=*}
  zip_path=${spec#*=}
  if [ -z "$platform" ] || [ -z "$zip_path" ] || [ ! -f "$zip_path" ]; then
    echo "invalid artifact spec: $spec" >&2
    exit 1
  fi
  updated_platforms+=("$platform")
  upload_files+=("$zip_path")
done

for i in "${!specs[@]}"; do
  zip_path="${upload_files[$i]}"
  (
    asset_name=$(basename "$zip_path")
    sig_file="$work/${i}.minisig"
    trusted_comment=$(printf 'timestamp:%s\tfile:%s\tversion:%s' "$(date -u +%s)" "$asset_name" "$VERSION")
    printf '%s\n' "$NAKO_UPDATER_KEY_PASSWORD" | minisign -Sm "$zip_path" -s "$key_file" -x "$sig_file" -t "$trusted_comment" >/dev/null
    base64 -w0 "$sig_file" > "$work/${i}.sig"
    sha256sum "$zip_path" | cut -d' ' -f1 > "$work/${i}.sha"
    stat -c %s "$zip_path" > "$work/${i}.size"
  ) &
  sign_pids+=("$!")
done

sign_failed=0
for pid in "${sign_pids[@]}"; do
  if ! wait "$pid"; then
    sign_failed=1
  fi
done
if [ "$sign_failed" -ne 0 ]; then
  echo "artifact signing failed" >&2
  exit 1
fi

for i in "${!specs[@]}"; do
  platform="${updated_platforms[$i]}"
  zip_path="${upload_files[$i]}"
  asset_name=$(basename "$zip_path")
  sig_b64=$(cat "$work/${i}.sig")
  sha=$(cat "$work/${i}.sha")
  size=$(cat "$work/${i}.size")
  url="https://github.com/$GH_REPO/releases/download/$RELEASE_TAG/$asset_name"

  tmp_manifest="$work/latest.next.json"
  jq \
    --arg ver "$VERSION" \
    --arg pub "$PUBLISHED_AT" \
    --arg notes "$NOTES" \
    --arg plat "$platform" \
    --arg url "$url" \
    --arg sig "$sig_b64" \
    --arg sha "$sha" \
    --argjson size "$size" \
    '.version = $ver
     | .published_at = $pub
     | .notes = $notes
     | .platforms[$plat] = {
         version: $ver,
         url: $url,
         signature: $sig,
         sha256: $sha,
         size: $size,
         notes: $notes
       }' "$manifest" > "$tmp_manifest"
  mv "$tmp_manifest" "$manifest"
done

# Wait for all asset uploads to succeed before advertising their URLs.
upload_pids=()
for zip_path in "${upload_files[@]}"; do
  gh release upload "$RELEASE_TAG" -R "$GH_REPO" "$zip_path" --clobber &
  upload_pids+=("$!")
done
upload_failed=0
for pid in "${upload_pids[@]}"; do
  if ! wait "$pid"; then
    upload_failed=1
  fi
done
if [ "$upload_failed" -ne 0 ]; then
  echo "one or more asset uploads failed" >&2
  exit 1
fi

# Replace the manifest, then refresh the release notes.
gh release upload "$RELEASE_TAG" -R "$GH_REPO" "$manifest" --clobber
gh release edit "$RELEASE_TAG" -R "$GH_REPO" --notes "$NOTES" >/dev/null

# If configured, merge these platforms into the rolling stable manifest too.
if [ -n "${STABLE_LATEST_TAG:-}" ] && [ "$STABLE_LATEST_TAG" != "$RELEASE_TAG" ]; then
  ensure_release "$STABLE_LATEST_TAG" "Desktop Rune Latest" "false"
  stable_manifest="$work/stable-latest.json"
  if gh release download "$STABLE_LATEST_TAG" -R "$GH_REPO" -p "latest.json" -O "$stable_manifest" 2>/dev/null; then
    jq -e '.platforms | type == "object"' "$stable_manifest" >/dev/null 2>&1 || printf '{"version":"","platforms":{}}\n' > "$stable_manifest"
  else
    printf '{"version":"","platforms":{}}\n' > "$stable_manifest"
  fi
  mkdir -p "$work/stable"
  jq -s '.[0] * .[1] * { platforms: ((.[0].platforms // {}) * (.[1].platforms // {})) }' \
    "$stable_manifest" "$manifest" > "$work/stable/latest.json"
  gh release upload "$STABLE_LATEST_TAG" -R "$GH_REPO" "$work/stable/latest.json" --clobber
fi

# On prereleases, try to prune all but the two most recently updated assets per supplied platform.
if [ "$IS_PRERELEASE" = "true" ]; then
  assets_json=$(gh release view "$RELEASE_TAG" -R "$GH_REPO" --json assets)
  delete_pids=()
  for plat in "${updated_platforms[@]}"; do
    mapfile -t stale < <(
      printf '%s' "$assets_json" | jq -r --arg pat "-${plat}." '
        [.assets[] | select(.name | contains($pat))]
        | sort_by(.updatedAt) | reverse
        | .[2:] | .[].name
      '
    )
    for old_name in "${stale[@]}"; do
      [ -n "$old_name" ] || continue
      gh release delete-asset "$RELEASE_TAG" "$old_name" -R "$GH_REPO" --yes &
      delete_pids+=("$!")
    done
  done
  if [ "${#delete_pids[@]}" -gt 0 ]; then
    for pid in "${delete_pids[@]}"; do
      wait "$pid" || true
    done
  fi
fi
