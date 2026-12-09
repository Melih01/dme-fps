#!/usr/bin/env bash
# Builds the Skirmish Godot extension (crates/godot) and copies it to godot/bin/.
#   scripts/build-godot.sh            this machine (macOS .dylib, Linux .so, Windows .dll)
#   scripts/build-godot.sh android    Android arm64 (needs cargo-ndk and the Android NDK)
#   scripts/build-godot.sh ios        iOS device + simulator .xcframework (macOS + Xcode only)
set -euo pipefail
cd "$(dirname "$0")/.."
export CARGO_NET_GIT_FETCH_WITH_CLI=true
LIB=skirmish_godot
OUT=godot/bin
mkdir -p "$OUT"
case "${1:-host}" in
  host)
    cargo build --release -p skirmish-godot
    cp -f "target/release/$LIB.dll" "$OUT/" 2>/dev/null \
      || cp -f "target/release/lib$LIB.dylib" "$OUT/" 2>/dev/null \
      || cp -f "target/release/lib$LIB.so" "$OUT/"
    ;;
  android)
    [ -d "${ANDROID_NDK_HOME:-}" ] || { echo "set ANDROID_NDK_HOME to your Android NDK" >&2; exit 2; }
    rustup target add aarch64-linux-android
    mkdir -p "$OUT/android"
    cargo ndk -t arm64-v8a -o "$OUT/android" build --release -p skirmish-godot
    # Strip debug info so it does not end up in the package.
    STRIP="$(ls "$ANDROID_NDK_HOME"/toolchains/llvm/prebuilt/*/bin/llvm-strip* | head -1)"
    "$STRIP" --strip-unneeded "$OUT/android/arm64-v8a/lib$LIB.so"
    ;;
  ios)
    # Layout from the godot-rust book: the dynamic library goes into a .framework folder with an
    # Info.plist, one framework for devices (arm64) and one for the simulator (arm64 + x86_64),
    # combined into an .xcframework that Godot puts into the exported Xcode project.
    [ "$(uname)" = "Darwin" ] || { echo "the iOS build needs macOS and Xcode" >&2; exit 2; }
    rustup target add aarch64-apple-ios aarch64-apple-ios-sim x86_64-apple-ios
    for TRIPLE in aarch64-apple-ios aarch64-apple-ios-sim x86_64-apple-ios; do
      cargo build --release --target "$TRIPLE" -p skirmish-godot
    done
    STAGE=target/ios-frameworks
    rm -rf "$STAGE" "$OUT/ios"
    mkdir -p "$OUT/ios"
    for PLATFORM in iphoneos iphonesimulator; do
      FW="$STAGE/$PLATFORM/lib$LIB.ios.framework"
      mkdir -p "$FW"
      if [ "$PLATFORM" = iphoneos ]; then
        cp -f "target/aarch64-apple-ios/release/lib$LIB.dylib" "$FW/lib$LIB.ios"
      else
        lipo -create "target/aarch64-apple-ios-sim/release/lib$LIB.dylib" \
          "target/x86_64-apple-ios/release/lib$LIB.dylib" -output "$FW/lib$LIB.ios"
      fi
      strip -x "$FW/lib$LIB.ios"
      # The library's install name must match its path inside the framework.
      install_name_tool -id "@rpath/lib$LIB.ios.framework/lib$LIB.ios" "$FW/lib$LIB.ios"
      cat > "$FW/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple Computer//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>CFBundleInfoDictionaryVersion</key><string>6.0</string>
    <key>CFBundleDevelopmentRegion</key><string>en</string>
    <key>CFBundleExecutable</key><string>lib$LIB.ios</string>
    <key>CFBundleName</key><string>SkirmishGodot</string>
    <key>CFBundleIdentifier</key><string>com.example.skirmish.simext</string>
    <key>CFBundleVersion</key><string>0.1.0</string>
    <key>CFBundleShortVersionString</key><string>0.1.0</string>
    <key>CFBundlePackageType</key><string>FMWK</string>
    <key>CFBundleSupportedPlatforms</key>
    <array><string>$( [ "$PLATFORM" = iphoneos ] && echo iPhoneOS || echo iPhoneSimulator )</string></array>
    <key>DTPlatformName</key><string>$PLATFORM</string>
    <key>MinimumOSVersion</key><string>12.0</string>
</dict>
</plist>
PLIST
    done
    xcodebuild -create-xcframework \
      -framework "$STAGE/iphoneos/lib$LIB.ios.framework" \
      -framework "$STAGE/iphonesimulator/lib$LIB.ios.framework" \
      -output "$OUT/ios/lib$LIB.ios.xcframework" >/dev/null
    ;;
  *) echo "unknown target: $1 (host, android or ios)" >&2; exit 2 ;;
esac
ls -la "$OUT"
