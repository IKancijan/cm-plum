#!/usr/bin/env bash
# Installs the dashboard as a systemd service on a Raspberry Pi (or any systemd Linux box).
# Run from the repository:  sudo ./deploy/install.sh
set -euo pipefail

SERVICE=econet-dashboard
ENV_FILE=/etc/${SERVICE}.env
UNIT_FILE=/etc/systemd/system/${SERVICE}.service
APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
RUN_USER="${SUDO_USER:-$(id -un)}"

if [[ $EUID -ne 0 ]]; then
  echo "Run with sudo: sudo $0" >&2
  exit 1
fi

NODE_BIN="$(command -v node || true)"
if [[ -z "$NODE_BIN" ]]; then
  echo "Node.js not found. Install it first, e.g.: sudo apt install -y nodejs" >&2
  exit 1
fi
NODE_MAJOR="$("$NODE_BIN" -p 'process.versions.node.split(".")[0]')"
if (( NODE_MAJOR < 18 )); then
  echo "Node.js 18 or newer is required (found $("$NODE_BIN" -v))." >&2
  exit 1
fi

if [[ ! -f "$ENV_FILE" ]]; then
  install -m 600 -o root -g root "$APP_DIR/deploy/${SERVICE}.env.example" "$ENV_FILE"
  echo "Created $ENV_FILE - edit it to set your controller's address and login."
else
  echo "Keeping existing $ENV_FILE"
fi

install -d -o "$RUN_USER" "$APP_DIR/data"

sed -e "s|@APP_DIR@|$APP_DIR|g" \
    -e "s|@RUN_USER@|$RUN_USER|g" \
    -e "s|@NODE_BIN@|$NODE_BIN|g" \
    -e "s|@ENV_FILE@|$ENV_FILE|g" \
    "$APP_DIR/deploy/${SERVICE}.service" > "$UNIT_FILE"

systemctl daemon-reload
systemctl enable "$SERVICE" >/dev/null
systemctl restart "$SERVICE"

echo
echo "Service installed and started (runs as $RUN_USER from $APP_DIR)."
echo "  status:  systemctl status $SERVICE"
echo "  logs:    journalctl -u $SERVICE -f"
echo "  config:  sudo nano $ENV_FILE && sudo systemctl restart $SERVICE"
IP="$(hostname -I 2>/dev/null | awk '{print $1}')"
[[ -n "$IP" ]] && echo "  open:    http://$IP:$(grep -E '^PORT=' "$ENV_FILE" | cut -d= -f2 || echo 8080)"
