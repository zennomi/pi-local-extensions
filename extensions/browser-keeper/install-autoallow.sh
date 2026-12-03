#!/bin/bash
# Builds edge-autoallow and registers it as an on-demand launchd job (com.pi.edge-autoallow).
# The keeper starts it with `launchctl kickstart` only while the daemon is re-dialing the browser.
# Safe to re-run. Rebuilding changes the binary's code hash, which invalidates its Accessibility grant,
# so it is rebuilt only when the Swift source is newer than the binary (or with --rebuild).
# Uninstall: ./install-autoallow.sh --uninstall
set -euo pipefail

SRC_DIR="$(cd "$(dirname "$0")" && pwd)"
BIN_DIR="$HOME/.pi/agent/browser-keeper"
BIN="$BIN_DIR/edge-autoallow"
LABEL="com.pi.edge-autoallow"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
LOGS="$HOME/Library/Logs/pi-browser"
UID_NUM="$(id -u)"

if [[ "${1:-}" == "--uninstall" ]]; then
  launchctl bootout "gui/$UID_NUM/$LABEL" 2>/dev/null || true
  rm -f "$PLIST"
  echo "Removed $LABEL (binary kept at $BIN)."
  exit 0
fi

mkdir -p "$BIN_DIR" "$LOGS" "$(dirname "$PLIST")"
if [[ "${1:-}" == "--rebuild" || ! -x "$BIN" || "$SRC_DIR/edge-autoallow.swift" -nt "$BIN" ]]; then
  echo "Building $BIN ..."
  swiftc -O "$SRC_DIR/edge-autoallow.swift" -o "$BIN"
  codesign -s - -f --identifier "$LABEL" "$BIN"
fi

cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key><array><string>$BIN</string><string>--timeout</string><string>300</string></array>
  <key>RunAtLoad</key><false/>
  <key>KeepAlive</key><false/>
  <key>ProcessType</key><string>Interactive</string>
  <key>StandardOutPath</key><string>$LOGS/autoallow.stdout.log</string>
  <key>StandardErrorPath</key><string>$LOGS/autoallow.stdout.log</string>
</dict></plist>
EOF

launchctl bootout "gui/$UID_NUM/$LABEL" 2>/dev/null || true
launchctl bootstrap "gui/$UID_NUM" "$PLIST"
echo "Registered $LABEL."

# Permission check in the launchd context (the one that matters).
BEFORE=$(wc -l < "$LOGS/autoallow.log" 2>/dev/null || echo 0)
launchctl kickstart "gui/$UID_NUM/$LABEL" || true
sleep 2
launchctl kill SIGTERM "gui/$UID_NUM/$LABEL" 2>/dev/null || true
if tail -n "+$((BEFORE + 1))" "$LOGS/autoallow.log" 2>/dev/null | grep -q "NOT TRUSTED"; then
  echo ""
  echo ">>> ONE-TIME STEP: System Settings > Privacy & Security > Accessibility:"
  echo ">>>   enable 'edge-autoallow' ($BIN). If it is not listed, click + and add that file."
  echo ">>> Then re-run this script to verify."
  exit 3
fi
echo "Accessibility permission OK."
