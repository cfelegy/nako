#!/usr/bin/env bash
# Packages a built `libnako_desktop_rune.so` into a signed, verified Android APK without Gradle.
#
# Required env:
#   VERSION              APK versionName (e.g. 0.1.0-canary.20261208080000.abcdef1)
#   VERSION_CODE         Monotonically increasing integer versionCode
#   SO_PATH              Path to built libnako_desktop_rune.so
#   OUT_APK              Output path for the signed .apk
# Optional env:
#   ABI                  Android ABI (default: arm64-v8a)
#   ANDROID_TARGET       Rust target triple (default: aarch64-linux-android)
#   ANDROID_API          NDK clang API level (default: 26)
#   ANDROID_DEX_CACHE_DIR Directory to cache compiled Kotlin/d8 classes*.dex by input hash
#   NAKO_RUNE_ANDROID_KEYSTORE           Base64-encoded JKS keystore for release signing
#   NAKO_RUNE_ANDROID_KEYSTORE_PASSWORD  Keystore password
#   NAKO_RUNE_ANDROID_KEY_PASSWORD       Key password (defaults to keystore password)
#   NAKO_RUNE_ANDROID_KEY_ALIAS          Key alias (default: nako-rune)
set -euo pipefail

: "${VERSION:?VERSION required}"
: "${VERSION_CODE:?VERSION_CODE required}"
: "${SO_PATH:?SO_PATH required}"
: "${OUT_APK:?OUT_APK required}"

ABI=${ABI:-arm64-v8a}
ANDROID_TARGET=${ANDROID_TARGET:-aarch64-linux-android}
ANDROID_API=${ANDROID_API:-26}

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
CRATE_DIR="$ROOT/clients"
ANDROID_DIR="$CRATE_DIR/android"

if [ ! -f "$SO_PATH" ]; then
  echo "shared library not found: $SO_PATH" >&2
  exit 1
fi

SDK="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-}}"
if [ -z "$SDK" ] || [ ! -d "$SDK" ]; then
  echo "ANDROID_HOME (or ANDROID_SDK_ROOT) is not set" >&2
  exit 1
fi

NDK="${ANDROID_NDK_LATEST_HOME:-${ANDROID_NDK_HOME:-}}"
if [ -z "$NDK" ] && [ -d "$SDK/ndk" ]; then
  NDK="$(ls -1d "$SDK"/ndk/* 2>/dev/null | sort -V | tail -n 1)"
fi
if [ -z "$NDK" ] || [ ! -d "$NDK" ]; then
  echo "Android NDK not found (set ANDROID_NDK_LATEST_HOME or ANDROID_NDK_HOME)" >&2
  exit 1
fi

PLATFORM_DIR="$(ls -1d "$SDK"/platforms/android-* 2>/dev/null | sort -V | tail -n 1)"
BUILD_TOOLS="$(ls -1d "$SDK"/build-tools/* 2>/dev/null | sort -V | tail -n 1)"
ANDROID_JAR="$PLATFORM_DIR/android.jar"
for tool in aapt2 d8 zipalign apksigner; do
  if [ ! -x "$BUILD_TOOLS/$tool" ]; then
    echo "Android build tool missing: $BUILD_TOOLS/$tool" >&2
    exit 1
  fi
done
if [ ! -f "$ANDROID_JAR" ]; then
  echo "Android platform jar missing: $ANDROID_JAR" >&2
  exit 1
fi

HOST_OS="$(uname -s)"
case "$HOST_OS" in
  Linux) PREBUILT="linux-x86_64" ;;
  Darwin) PREBUILT="darwin-x86_64" ;;
  *) echo "unsupported host OS: $HOST_OS" >&2; exit 1 ;;
esac

NDK_BIN="$NDK/toolchains/llvm/prebuilt/$PREBUILT/bin"
CC_PATH="$NDK_BIN/${ANDROID_TARGET}${ANDROID_API}-clang"
if [ ! -x "$CC_PATH" ]; then
  CC_PATH="$(ls -1 "$NDK_BIN/${ANDROID_TARGET}"*-clang 2>/dev/null | sort -V | head -n 1)"
fi
if [ -z "$CC_PATH" ] || [ ! -x "$CC_PATH" ]; then
  echo "Android NDK clang not found for $ANDROID_TARGET in $NDK_BIN" >&2
  exit 1
fi

RUNE_CRATE_DIR="$(
  cd "$CRATE_DIR" && cargo metadata --format-version 1 --offline --filter-platform "$ANDROID_TARGET" | python3 -c '
import json, os, sys
m = json.load(sys.stdin)
for p in m["packages"]:
    if p["name"] == "rune":
        print(os.path.dirname(p["manifest_path"]))
        break
'
)"
if [ -z "$RUNE_CRATE_DIR" ] || [ ! -d "$RUNE_CRATE_DIR/android/src/main/java/dev/rune" ]; then
  echo "Rune Android Kotlin host not found in cargo metadata" >&2
  exit 1
fi

CHECK_SO="$(cd "$RUNE_CRATE_DIR/../.." && pwd)/scripts/check_android_so.py"
if [ -f "$CHECK_SO" ]; then
  python3 "$CHECK_SO" \
    --so "$SO_PATH" \
    --clang "$CC_PATH" \
    --nm "$NDK_BIN/llvm-nm" \
    --readelf "$NDK_BIN/llvm-readelf" \
    --require-symbol JNI_OnLoad
fi

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
mkdir -p "$WORK/dex" "$WORK/apk/lib/$ABI"

KOTLINC_REAL="$(readlink -f "$(command -v kotlinc)")"
KOTLIN_HOME="$(cd "$(dirname "$KOTLINC_REAL")/.." && pwd)"
KOTLIN_STDLIB=""
for candidate in \
  "$KOTLIN_HOME/lib/kotlin-stdlib.jar" \
  "$KOTLIN_HOME/libexec/lib/kotlin-stdlib.jar" \
  /usr/share/kotlinc/lib/kotlin-stdlib.jar; do
  if [ -f "$candidate" ]; then
    KOTLIN_STDLIB="$candidate"
    break
  fi
done

KT_SOURCES=(
  "$RUNE_CRATE_DIR"/android/src/main/java/dev/rune/*.kt
  "$ANDROID_DIR"/src/bot/nako/rune/*.kt
)

DEX_CACHE_ENTRY=""
if [ -n "${ANDROID_DEX_CACHE_DIR:-}" ]; then
  DEX_CACHE_KEY="$(
    python3 - "$ANDROID_API" "$ANDROID_JAR" "$KOTLIN_STDLIB" "$KOTLIN_HOME" "$BUILD_TOOLS" "${KT_SOURCES[@]}" <<'PY'
import hashlib, os, sys

api, android_jar, kotlin_stdlib, kotlin_home, build_tools = sys.argv[1:6]
kt_sources = sorted(sys.argv[6:])
h = hashlib.sha256()

def hash_tag(tag, text):
    h.update(tag.encode())
    h.update(b"\0")
    h.update(text.encode())
    h.update(b"\0")

def hash_file(tag, path):
    if not path or not os.path.isfile(path):
        hash_tag(tag, "")
        return
    h.update(tag.encode())
    h.update(b"\0")
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    h.update(b"\0")

hash_tag("schema", "v1")
hash_tag("api", api)
hash_file("android.jar", android_jar)
hash_file("kotlin-stdlib", kotlin_stdlib)
hash_file("kotlinc-build", os.path.join(kotlin_home, "build.txt"))
hash_file("kotlin-compiler", os.path.join(kotlin_home, "lib", "kotlin-compiler.jar"))
hash_file("d8-bin", os.path.join(build_tools, "d8"))
hash_file("d8-jar", os.path.join(build_tools, "lib", "d8.jar"))
for src in kt_sources:
    hash_tag("kt-name", f"{os.path.basename(os.path.dirname(src))}/{os.path.basename(src)}")
    hash_file("kt-body", src)
print(h.hexdigest())
PY
  )"
  DEX_CACHE_ENTRY="$ANDROID_DEX_CACHE_DIR/$DEX_CACHE_KEY"
fi

if [ -n "$DEX_CACHE_ENTRY" ] && [ -f "$DEX_CACHE_ENTRY/.ready" ] && compgen -G "$DEX_CACHE_ENTRY/classes*.dex" >/dev/null; then
  echo "Using cached Kotlin/dex host (${DEX_CACHE_KEY::12})..."
  touch "$DEX_CACHE_ENTRY" 2>/dev/null || true
  cp "$DEX_CACHE_ENTRY"/classes*.dex "$WORK/dex/"
else
  echo "Compiling Kotlin host..."
  kotlinc \
    -cp "$ANDROID_JAR" \
    -jvm-target 11 \
    -d "$WORK/classes.jar" \
    "${KT_SOURCES[@]}"

  D8_INPUTS=("$WORK/classes.jar")
  if [ -n "$KOTLIN_STDLIB" ]; then
    D8_INPUTS+=("$KOTLIN_STDLIB")
  fi

  "$BUILD_TOOLS/d8" \
    --release \
    --lib "$ANDROID_JAR" \
    --min-api "$ANDROID_API" \
    --output "$WORK/dex" \
    "${D8_INPUTS[@]}"

  if [ -n "$DEX_CACHE_ENTRY" ]; then
    mkdir -p "$ANDROID_DEX_CACHE_DIR"
    DEX_CACHE_TMP="$(mktemp -d "$ANDROID_DEX_CACHE_DIR/.tmp.XXXXXX")"
    cp "$WORK"/dex/classes*.dex "$DEX_CACHE_TMP/"
    touch "$DEX_CACHE_TMP/.ready"
    if [ ! -e "$DEX_CACHE_ENTRY" ]; then
      mv "$DEX_CACHE_TMP" "$DEX_CACHE_ENTRY" 2>/dev/null || rm -rf "$DEX_CACHE_TMP"
    else
      rm -rf "$DEX_CACHE_TMP"
    fi
    # Keep newest 4 cached dex directories so old Rune/Kotlin revisions don't pile up.
    python3 - "$ANDROID_DEX_CACHE_DIR" <<'PY'
import os, shutil, sys
cache_dir = sys.argv[1]
entries = []
for name in os.listdir(cache_dir):
    if name.startswith(".tmp."):
        continue
    path = os.path.join(cache_dir, name)
    if os.path.isdir(path):
        entries.append((os.path.getmtime(path), path))
entries.sort(reverse=True)
for _, old_path in entries[4:]:
    shutil.rmtree(old_path, ignore_errors=True)
PY
  fi
fi

echo "Compiling Android resources and manifest..."
sed \
  -e "s/@VERSION_CODE@/$VERSION_CODE/g" \
  -e "s/@VERSION_NAME@/$VERSION/g" \
  "$ANDROID_DIR/AndroidManifest.xml" > "$WORK/AndroidManifest.xml"

"$BUILD_TOOLS/aapt2" compile \
  --dir "$ANDROID_DIR/res" \
  -o "$WORK/res.zip"

"$BUILD_TOOLS/aapt2" link \
  -I "$ANDROID_JAR" \
  --manifest "$WORK/AndroidManifest.xml" \
  --version-code "$VERSION_CODE" \
  --version-name "$VERSION" \
  --auto-add-overlay \
  -o "$WORK/unaligned.apk" \
  "$WORK/res.zip"

cp "$WORK"/dex/classes*.dex "$WORK/apk/"
cp "$SO_PATH" "$WORK/apk/lib/$ABI/libnako_desktop_rune.so"

(cd "$WORK/apk" && zip -q -r "$WORK/unaligned.apk" classes*.dex "lib/$ABI/libnako_desktop_rune.so")

"$BUILD_TOOLS/zipalign" -f -p 4 "$WORK/unaligned.apk" "$WORK/aligned.apk"

mkdir -p "$(dirname "$OUT_APK")"
if [ -n "${NAKO_RUNE_ANDROID_KEYSTORE:-}" ] && [ -n "${NAKO_RUNE_ANDROID_KEYSTORE_PASSWORD:-}" ]; then
  KEYSTORE="$WORK/release.jks"
  printf '%s' "$NAKO_RUNE_ANDROID_KEYSTORE" | base64 -d > "$KEYSTORE"
  chmod 600 "$KEYSTORE"
  export NAKO_RUNE_ANDROID_KEY_PASSWORD="${NAKO_RUNE_ANDROID_KEY_PASSWORD:-$NAKO_RUNE_ANDROID_KEYSTORE_PASSWORD}"
  KEY_ALIAS="${NAKO_RUNE_ANDROID_KEY_ALIAS:-nako-rune}"
  "$BUILD_TOOLS/apksigner" sign \
    --ks "$KEYSTORE" \
    --ks-key-alias "$KEY_ALIAS" \
    --ks-pass env:NAKO_RUNE_ANDROID_KEYSTORE_PASSWORD \
    --key-pass env:NAKO_RUNE_ANDROID_KEY_PASSWORD \
    --out "$OUT_APK" \
    "$WORK/aligned.apk"
else
  echo "Signing with ephemeral debug keystore (NAKO_RUNE_ANDROID_KEYSTORE not set)"
  KEYSTORE="$WORK/debug.keystore"
  keytool -genkeypair -noprompt \
    -keystore "$KEYSTORE" \
    -storepass android -keypass android \
    -alias androiddebugkey \
    -keyalg RSA -keysize 2048 -validity 10000 \
    -dname "CN=Nako Rune Debug,O=Nako,C=US" >/dev/null 2>&1
  "$BUILD_TOOLS/apksigner" sign \
    --ks "$KEYSTORE" \
    --ks-pass pass:android \
    --key-pass pass:android \
    --out "$OUT_APK" \
    "$WORK/aligned.apk"
fi

"$BUILD_TOOLS/apksigner" verify --print-certs "$OUT_APK"
echo "Packaged signed APK: $OUT_APK ($(stat -c %s "$OUT_APK") bytes)"
