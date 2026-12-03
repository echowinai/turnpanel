#!/usr/bin/env bash
# Server Edition user service on Apple-silicon macOS. Re-running updates programs and preserves data.
set -euo pipefail
case "${1:---user}" in --user) ;; *) echo 'macOS supports --user installation. Run as your own account.' >&2; exit 2 ;; esac
[ "$(uname -s)" = Darwin ] && [ "$(uname -m)" = arm64 ] || { echo 'This build requires an Apple-silicon Mac.' >&2; exit 2; }
[ "$(id -u)" != 0 ] || { echo 'Run this installer as your own account, without sudo.' >&2; exit 2; }
source_dir="$(cd "$(dirname "$0")" && pwd)"
program="$HOME/.local/share/turnpanel"
data="$HOME/.local/share/turnpanel-data"
config="$HOME/.config/turnpanel"
plist="$HOME/Library/LaunchAgents/com.turnpanel.server.plist"
logs="$HOME/Library/Logs/TurnPanel"
uid="$(id -u)"
domain="gui/$uid"
launchctl print "$domain" >/dev/null 2>&1 || domain="user/$uid"
mkdir -p "$program" "$data" "$config" "$logs" "$HOME/Library/LaunchAgents" "$HOME/.local/bin"
chmod 700 "$data" "$config"
# A key file outside the data folder avoids keychain prompts and survives program updates.
"$source_dir/node/bin/node" --input-type=module - "$config/secret.key" <<'JS'
import { randomBytes } from 'node:crypto';
import { writeFileSync, chmodSync } from 'node:fs';
const file = process.argv[2];
try { writeFileSync(file, randomBytes(32).toString("base64") + "\n", { flag: 'wx', mode: 0o600 }); }
catch (e) { if (e.code !== 'EEXIST') throw e; }
chmodSync(file, 0o600);
JS
[ -f "$config/turnpanel.toml" ] || printf '# Server Edition\n' > "$config/turnpanel.toml"
# Stop the service before replacing its binaries. The data and configuration folders are separate.
launchctl bootout "$domain/com.turnpanel.server" >/dev/null 2>&1 || true
for part in node server ui cli bin lib addon; do
  [ -d "$source_dir/$part" ] || continue
  next="$program/.$part.next"
  rm -rf "$next"
  cp -R "$source_dir/$part" "$next"
  rm -rf "$program/$part.old"
  [ ! -e "$program/$part" ] || mv "$program/$part" "$program/$part.old"
  mv "$next" "$program/$part"
done
for file in LICENSE NOTICE NOTICES.md; do
  [ ! -f "$source_dir/$file" ] || cp "$source_dir/$file" "$program/$file"
done
rm -f "$HOME/.local/bin/turnpanel"
cat > "$HOME/.local/bin/turnpanel" <<'CLI'
#!/bin/sh
export TURNPANEL_DATA_DIR="${TURNPANEL_DATA_DIR:-$HOME/.local/share/turnpanel-data}"
export TURNPANEL_CONFIG="${TURNPANEL_CONFIG:-$HOME/.config/turnpanel/turnpanel.toml}"
export TURNPANEL_SECRET_KEY_FILE="${TURNPANEL_SECRET_KEY_FILE:-$HOME/.config/turnpanel/secret.key}"
exec "$HOME/.local/share/turnpanel/bin/turnpanel" "$@"
CLI
chmod 0755 "$HOME/.local/bin/turnpanel"
xml() { printf '%s' "$1" | sed 's/\&/\&amp;/g; s/</\&lt;/g; s/>/\&gt;/g; s/"/\&quot;/g'; }
cat > "$plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>com.turnpanel.server</string>
<key>ProgramArguments</key><array><string>$(xml "$program/node/bin/node")</string><string>$(xml "$program/server/dist/main.js")</string></array>
<key>EnvironmentVariables</key><dict>
<key>TURNPANEL_DATA_DIR</key><string>$(xml "$data")</string>
<key>TURNPANEL_CONFIG</key><string>$(xml "$config/turnpanel.toml")</string>
<key>TURNPANEL_SECRET_KEY_FILE</key><string>$(xml "$config/secret.key")</string>
<key>TURNPANEL_LISTEN</key><string>127.0.0.1:7337</string>
<key>TURNPANEL_INSTALL</key><string>user</string>
<key>PATH</key><string>$(xml "$program/node/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin")</string>
</dict>
<key>WorkingDirectory</key><string>$(xml "$program")</string>
<key>RunAtLoad</key><true/><key>KeepAlive</key><true/>
<key>ThrottleInterval</key><integer>5</integer>
<key>StandardOutPath</key><string>$(xml "$logs/server.log")</string>
<key>StandardErrorPath</key><string>$(xml "$logs/server.log")</string>
</dict></plist>
EOF
plutil -lint "$plist"
launchctl bootstrap "$domain" "$plist"
launchctl kickstart "$domain/com.turnpanel.server"
printf 'Server Edition installed. Open http://127.0.0.1:7337 to set up your account.\nLogs: %s/server.log\nCLI: %s/.local/bin/turnpanel\n' "$logs" "$HOME"
