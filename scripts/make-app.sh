#!/bin/sh
# scripts/make-app.sh — build the AI Hub menu-bar app and put it in ~/Applications/AIHub.app, so it opens from
# Spotlight / Launchpad like any other app. Also writes the `aihub` launcher the app calls for read-only commands
# (<hub home>/bin/aihub → this checkout's CLI). Run it from your own Terminal, not from an AI agent: the hub's hook
# blocks agents from writing into the hub folder. Safe to re-run after `git pull`.
set -eu

REPO=$(cd "$(dirname "$0")/.." && pwd)
HUB="${AIHUB_HOME:-$HOME/Library/Application Support/AIHub}"
APPS="$HOME/Applications"
APP="$APPS/AIHub.app"
NODE=$(command -v node)

echo "== building the menu-bar app (release)"
(cd "$REPO/swift/AIHubApp" && swift build -c release --product AIHubApp)

echo "== writing $APP"
rm -rf "$APP.tmp"
mkdir -p "$APP.tmp/Contents/MacOS" "$APPS"
cp "$REPO/swift/AIHubApp/.build/release/AIHubApp" "$APP.tmp/Contents/MacOS/AIHubApp"
cat > "$APP.tmp/Contents/Info.plist" <<'EOF'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>AI Hub</string>
  <key>CFBundleDisplayName</key><string>AI Hub</string>
  <key>CFBundleIdentifier</key><string>local.aihub.app</string>
  <key>CFBundleExecutable</key><string>AIHubApp</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>0.1</string>
  <key>CFBundleVersion</key><string>1</string>
  <key>LSMinimumSystemVersion</key><string>15.0</string>
  <key>LSUIElement</key><true/>
</dict>
</plist>
EOF
codesign --force --sign - "$APP.tmp" >/dev/null 2>&1 || true   # ad-hoc signature so Gatekeeper lets it start
if [ -d "$APP" ]; then mv "$APP" "$APP.old.$$"; fi
mv "$APP.tmp" "$APP"
rm -rf "$APP.old.$$"

echo "== writing $HUB/bin/aihub"
mkdir -p "$HUB/bin"
printf '#!/bin/sh\nexec "%s" "%s/packages/cli/src/main.ts" "$@"\n' "$NODE" "$REPO" > "$HUB/bin/aihub.tmp"
chmod 755 "$HUB/bin/aihub.tmp"
mv "$HUB/bin/aihub.tmp" "$HUB/bin/aihub"

echo
echo "done. Open it:  open \"$APP\"   (or Spotlight: AI Hub)"
echo "start at login: System Settings > General > Login Items > + > AIHub.app"
