#!/usr/bin/env bash
# Builds an UNSIGNED mc-wasm.ipa on macOS (Xcode 15+). Same steps as the GitHub workflow.
# Optional: MCWASM_CLIENT_ID=<approved Azure app id> ./scripts/build-ipa.sh   (enables Microsoft sign-in)
# Contains no Minecraft files: the app asks for your .minecraft folder at runtime.
set -euo pipefail
cd "$(dirname "$0")/.."

[[ "$(uname)" == "Darwin" ]] || { echo "Needs macOS + Xcode. On Windows/Linux, use the GitHub Actions workflow."; exit 1; }
command -v xcodegen >/dev/null || brew install xcodegen

node scripts/setup.mjs                       # LWJGL 2.9.3 jars + Wasm natives (open source)

rm -rf ios/web && mkdir -p ios/web           # bundle the web launcher into the app
cp -R index.html css js lwjgl ios/web/

(cd ios && xcodegen generate)
xcodebuild -project ios/MCWasm.xcodeproj -scheme MCWasm -configuration Release \
  -sdk iphoneos -destination 'generic/platform=iOS' -derivedDataPath ios/build \
  CODE_SIGNING_ALLOWED=NO CODE_SIGNING_REQUIRED=NO CODE_SIGN_IDENTITY="" \
  MCWASM_CLIENT_ID="${MCWASM_CLIENT_ID:-}" build

rm -rf ios/Payload && mkdir -p ios/Payload
cp -R ios/build/Build/Products/Release-iphoneos/MCWasm.app ios/Payload/
(cd ios && rm -f ../mc-wasm-unsigned.ipa && zip -qry ../mc-wasm-unsigned.ipa Payload)
echo "Built $(pwd)/mc-wasm-unsigned.ipa"
