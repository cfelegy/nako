#!/usr/bin/env bash
# Packages a built `nako-desktop-rune` macOS binary into a signed `Nako.app` bundle zip.
#
# Required env:
#   VERSION                        App version string (e.g. 0.1.0-canary.20261208175528.e4c6aac)
#   BIN_PATH                       Path to built nako-desktop-rune binary
#   OUT_ZIP                        Output path for the packaged .zip containing Nako.app
#   NAKO_MACOS_DEVELOPER_ID_CERT   Apple Developer ID Application certificate (PEM or base64 PEM)
#   NAKO_MACOS_DEVELOPER_ID_KEY    Matching private key (PKCS#8 PEM or base64 PEM)
# Optional env:
#   ICON_PATH                      Path to .icns app icon (defaults to clients/icons/icon.icns)
#   ALLOW_ADHOC_SIGN               Set to 1 to allow ad-hoc signing for local dev builds only
set -euo pipefail

: "${VERSION:?VERSION required}"
: "${BIN_PATH:?BIN_PATH required}"
: "${OUT_ZIP:?OUT_ZIP required}"

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
ICON_PATH="${ICON_PATH:-$ROOT/clients/icons/icon.icns}"
BUNDLE_ID="bot.nako.desktop.rune"

if [ ! -f "$BIN_PATH" ]; then
  echo "macOS binary not found: $BIN_PATH" >&2
  exit 1
fi
if [ ! -f "$ICON_PATH" ]; then
  echo "macOS app icon not found: $ICON_PATH" >&2
  exit 1
fi

HAS_CERT=0
HAS_KEY=0
[ -n "${NAKO_MACOS_DEVELOPER_ID_CERT:-}" ] && HAS_CERT=1
[ -n "${NAKO_MACOS_DEVELOPER_ID_KEY:-}" ] && HAS_KEY=1

if [ "$HAS_CERT" -ne "$HAS_KEY" ]; then
  echo "Both NAKO_MACOS_DEVELOPER_ID_CERT and NAKO_MACOS_DEVELOPER_ID_KEY must be set together" >&2
  exit 1
fi
if [ "$HAS_CERT" -eq 0 ] && [ "${ALLOW_ADHOC_SIGN:-0}" != "1" ]; then
  echo "NAKO_MACOS_DEVELOPER_ID_CERT and NAKO_MACOS_DEVELOPER_ID_KEY are required for macOS release signing (set ALLOW_ADHOC_SIGN=1 only for local dev builds)" >&2
  exit 1
fi

xml_escape() {
  printf '%s' "$1" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g'
}

write_pem_secret() {
  local value=$1
  local out=$2
  (
    umask 077
    if [[ "$value" == *"-----BEGIN "* ]]; then
      printf '%s\n' "$value" > "$out"
    else
      (printf '%s' "$value" | base64 -d 2>/dev/null || printf '%s' "$value" | base64 -D) > "$out"
    fi
  )
}

verify_designated_requirement() {
  local req=$1
  if ! grep -Fq "identifier \"$BUNDLE_ID\"" <<<"$req"; then
    echo "Signed macOS bundle is missing expected identifier \"$BUNDLE_ID\"" >&2
    exit 1
  fi
  if ! grep -Fq "anchor apple generic" <<<"$req"; then
    echo "Signed macOS bundle is missing Apple generic anchor requirement" >&2
    exit 1
  fi
  if ! grep -Fq "1.2.840.113635.100.6.1.13" <<<"$req"; then
    echo "Signed macOS bundle is missing Developer ID Application OID requirement" >&2
    exit 1
  fi
  if ! grep -Fq "subject.OU" <<<"$req"; then
    echo "Signed macOS bundle is missing Team ID (subject.OU) requirement" >&2
    exit 1
  fi
  if grep -Fqi "cdhash" <<<"$req"; then
    echo "Signed macOS bundle unexpectedly pins cdhash in its designated requirement" >&2
    exit 1
  fi
}

ESC_VERSION="$(xml_escape "$VERSION")"

WORK="$(mktemp -d)"
chmod 700 "$WORK"
KEYCHAIN=""
ORIG_KEYCHAINS=()

cleanup() {
  if [ -n "$KEYCHAIN" ]; then
    if [ "${#ORIG_KEYCHAINS[@]}" -gt 0 ]; then
      security list-keychains -d user -s "${ORIG_KEYCHAINS[@]}" >/dev/null 2>&1 || true
    fi
    security delete-keychain "$KEYCHAIN" >/dev/null 2>&1 || true
  fi
  rm -rf "$WORK"
}
trap cleanup EXIT

APP_DIR="$WORK/Nako.app"
mkdir -p "$APP_DIR/Contents/MacOS" "$APP_DIR/Contents/Resources"

cp "$BIN_PATH" "$APP_DIR/Contents/MacOS/nako-desktop-rune"
chmod 755 "$APP_DIR/Contents/MacOS/nako-desktop-rune"
cp "$ICON_PATH" "$APP_DIR/Contents/Resources/AppIcon.icns"

cat > "$APP_DIR/Contents/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>CFBundleDevelopmentRegion</key>
	<string>en</string>
	<key>CFBundleDisplayName</key>
	<string>Nako</string>
	<key>CFBundleExecutable</key>
	<string>nako-desktop-rune</string>
	<key>CFBundleIconFile</key>
	<string>AppIcon</string>
	<key>CFBundleIdentifier</key>
	<string>${BUNDLE_ID}</string>
	<key>CFBundleInfoDictionaryVersion</key>
	<string>6.0</string>
	<key>CFBundleName</key>
	<string>Nako</string>
	<key>CFBundlePackageType</key>
	<string>APPL</string>
	<key>CFBundleShortVersionString</key>
	<string>${ESC_VERSION}</string>
	<key>CFBundleVersion</key>
	<string>${ESC_VERSION}</string>
	<key>LSApplicationCategoryType</key>
	<string>public.app-category.productivity</string>
	<key>LSMinimumSystemVersion</key>
	<string>11.0</string>
	<key>NSHighResolutionCapable</key>
	<true/>
	<key>NSMicrophoneUsageDescription</key>
	<string>Nako uses the microphone for voice dictation and Skydive calls.</string>
	<key>NSSupportsAutomaticGraphicsSwitching</key>
	<true/>
</dict>
</plist>
EOF

if [ "$HAS_CERT" -eq 1 ]; then
  ENTITLEMENTS_PLIST="$WORK/entitlements.plist"
  cat > "$ENTITLEMENTS_PLIST" <<'EOF'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>com.apple.security.device.audio-input</key>
	<true/>
</dict>
</plist>
EOF

  write_pem_secret "$NAKO_MACOS_DEVELOPER_ID_CERT" "$WORK/cert.pem"
  write_pem_secret "$NAKO_MACOS_DEVELOPER_ID_KEY" "$WORK/key.pem"

  if [ "$(uname -s)" = "Darwin" ]; then
    OPENSSL_BIN="/usr/bin/openssl"
    [ -x "$OPENSSL_BIN" ] || OPENSSL_BIN="openssl"
    KC_PASS="$("$OPENSSL_BIN" rand -hex 24)"
    P12_ARGS=(-export -inkey "$WORK/key.pem" -in "$WORK/cert.pem" -out "$WORK/signing.p12" -passout "pass:$KC_PASS")
    OPENSSL_HELP="$("$OPENSSL_BIN" pkcs12 -help 2>&1 || true)"
    if grep -Fq -- '-legacy' <<<"$OPENSSL_HELP"; then
      P12_ARGS+=(-legacy)
    fi
    (umask 077 && "$OPENSSL_BIN" pkcs12 "${P12_ARGS[@]}")

    while IFS= read -r line; do
      kc="${line#*\"}"
      kc="${kc%\"*}"
      [ -n "$kc" ] && ORIG_KEYCHAINS+=("$kc")
    done < <(security list-keychains -d user)

    KEYCHAIN="$WORK/signing.keychain-db"
    security create-keychain -p "$KC_PASS" "$KEYCHAIN"
    security set-keychain-settings -lut 21600 "$KEYCHAIN"
    security unlock-keychain -p "$KC_PASS" "$KEYCHAIN"
    if [ "${#ORIG_KEYCHAINS[@]}" -gt 0 ]; then
      security list-keychains -d user -s "$KEYCHAIN" "${ORIG_KEYCHAINS[@]}"
    else
      security list-keychains -d user -s "$KEYCHAIN"
    fi
    security import "$WORK/signing.p12" -k "$KEYCHAIN" -P "$KC_PASS" -T /usr/bin/codesign -T /usr/bin/security >/dev/null
    security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$KC_PASS" "$KEYCHAIN" >/dev/null

    CERT_SHA1="$("$OPENSSL_BIN" x509 -in "$WORK/cert.pem" -noout -fingerprint -sha1 | sed -E 's/^.*=//; s/://g')"
    codesign --force --deep --options runtime --timestamp \
      --entitlements "$ENTITLEMENTS_PLIST" \
      --keychain "$KEYCHAIN" \
      --sign "$CERT_SHA1" \
      "$APP_DIR"
    codesign --verify --deep --strict --verbose=2 "$APP_DIR"

    REQ_OUT="$(codesign -d -r - "$APP_DIR" 2>/dev/null)"
    verify_designated_requirement "$REQ_OUT"

    VERIFY_OUT="$(codesign -dv --verbose=4 "$APP_DIR" 2>&1)"
    if grep -Fqi "adhoc" <<<"$VERIFY_OUT" || ! grep -Eqi "flags=.*runtime" <<<"$VERIFY_OUT"; then
      echo "Signed macOS bundle is missing hardened runtime or is ad-hoc signed" >&2
      exit 1
    fi
    if ! grep -Fq "Timestamp=" <<<"$VERIFY_OUT"; then
      echo "Signed macOS bundle is missing a secure timestamp" >&2
      exit 1
    fi
    ENT_OUT="$(codesign -d --entitlements - --xml "$APP_DIR" 2>/dev/null || codesign -d --entitlements :- "$APP_DIR" 2>/dev/null)"
    if ! grep -aFq "com.apple.security.device.audio-input" <<<"$ENT_OUT"; then
      echo "Signed macOS bundle is missing audio-input entitlement" >&2
      exit 1
    fi
  elif command -v rcodesign >/dev/null 2>&1; then
    (umask 077 && cat "$WORK/cert.pem" "$WORK/key.pem" > "$WORK/signing.pem")
    rcodesign sign \
      --for-notarization \
      --pem-file "$WORK/signing.pem" \
      --entitlements-xml-file "$ENTITLEMENTS_PLIST" \
      "$APP_DIR"

    rcodesign verify "$APP_DIR/Contents/MacOS/nako-desktop-rune"

    REQ_OUT="$(rcodesign extract requirements "$APP_DIR/Contents/MacOS/nako-desktop-rune")"
    verify_designated_requirement "$REQ_OUT"

    rcodesign print-signature-info "$APP_DIR" > "$WORK/siginfo.yaml"
    if grep -Fq "ADHOC" "$WORK/siginfo.yaml" || ! grep -Fq "CodeSignatureFlags(RUNTIME)" "$WORK/siginfo.yaml"; then
      echo "Signed macOS bundle is missing hardened runtime or is ad-hoc signed" >&2
      exit 1
    fi
    if ! grep -Fq "com.apple.security.device.audio-input" "$WORK/siginfo.yaml"; then
      echo "Signed macOS bundle is missing audio-input entitlement" >&2
      exit 1
    fi

    CMS_OUT="$(rcodesign extract cms-info "$APP_DIR/Contents/MacOS/nako-desktop-rune")"
    if ! grep -Fq "signer #0: signature valid: true" <<<"$CMS_OUT" || ! grep -Fq "signer #0: time-stamp token present: true" <<<"$CMS_OUT"; then
      echo "Signed macOS bundle is missing a valid CMS signature or timestamp token" >&2
      exit 1
    fi
  else
    echo "rcodesign is required to sign Nako.app on $(uname -s)" >&2
    exit 1
  fi
else
  echo "Ad-hoc signing Nako.app (ALLOW_ADHOC_SIGN=1)" >&2
  if [ "$(uname -s)" = "Darwin" ]; then
    codesign --force --deep --sign - "$APP_DIR"
    codesign --verify --deep --strict "$APP_DIR"
  elif command -v rcodesign >/dev/null 2>&1; then
    rcodesign sign "$APP_DIR"
  else
    echo "rcodesign is required to ad-hoc sign Nako.app on $(uname -s)" >&2
    exit 1
  fi
fi

OUT_ZIP_ABS="$(mkdir -p "$(dirname "$OUT_ZIP")" && cd "$(dirname "$OUT_ZIP")" && pwd)/$(basename "$OUT_ZIP")"
rm -f "$OUT_ZIP_ABS"
(cd "$WORK" && zip -r -y -q "$OUT_ZIP_ABS" Nako.app)

echo "Packaged macOS app bundle zip: $OUT_ZIP_ABS ($(wc -c < "$OUT_ZIP_ABS" | tr -d ' ') bytes)"
