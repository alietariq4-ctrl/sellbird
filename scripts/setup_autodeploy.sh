#!/usr/bin/env bash
# One-command self-deploying server setup for Ubuntu / Debian / Hostinger KVM VPS.
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/DevTeamIT/leadgen-inspiretechnology/main/scripts/setup_autodeploy.sh | sudo bash
set -euo pipefail

APP_DIR="${APP_DIR:-/opt/leadgen}"
REPO_URL="${REPO_URL:-https://github.com/DevTeamIT/leadgen-inspiretechnology.git}"
BRANCH="${DEPLOY_BRANCH:-main}"
PUBLIC_URL="${PUBLIC_URL:-https://leadgen.inspiretechnology.org}"
PORT="${PORT:-5555}"

if [ "$(id -u)" -ne 0 ]; then
  echo "Run as root (sudo bash setup_autodeploy.sh)." >&2
  exit 1
fi

export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq git curl ca-certificates >/dev/null

if ! command -v docker >/dev/null 2>&1; then
  echo "[setup] Installing Docker..."
  curl -fsSL https://get.docker.com | sh
fi

if [ ! -d "$APP_DIR/.git" ]; then
  echo "[setup] Cloning $REPO_URL -> $APP_DIR"
  mkdir -p "$(dirname "$APP_DIR")"
  git clone --branch "$BRANCH" "$REPO_URL" "$APP_DIR"
else
  git -C "$APP_DIR" fetch origin "$BRANCH"
  git -C "$APP_DIR" checkout "$BRANCH"
  git -C "$APP_DIR" pull --ff-only origin "$BRANCH"
fi

if [ ! -f "$APP_DIR/.env" ]; then
  cp "$APP_DIR/.env.example" "$APP_DIR/.env"
  {
    echo ""
    echo "LEADGEN_CLOUD=1"
    echo "PORT=${PORT}"
    echo "PUBLIC_URL=${PUBLIC_URL}"
    echo "LEADGEN_ALLOW_SIGNUP=${LEADGEN_ALLOW_SIGNUP:-false}"
    if [ -n "${LEADGEN_ADMIN_EMAIL:-}" ]; then echo "LEADGEN_ADMIN_EMAIL=${LEADGEN_ADMIN_EMAIL}"; fi
    if [ -n "${LEADGEN_ADMIN_PASSWORD:-}" ]; then echo "LEADGEN_ADMIN_PASSWORD=${LEADGEN_ADMIN_PASSWORD}"; fi
  } >> "$APP_DIR/.env"
fi

chmod +x "$APP_DIR/scripts/deploy_vps.sh"

# Initial build & launch
APP_DIR="$APP_DIR" DEPLOY_BRANCH="$BRANCH" PORT="$PORT" bash "$APP_DIR/scripts/deploy_vps.sh"

# Self-deploy watcher script (runs every 60s via systemd timer; rebuilds only when origin/main advances)
cat >/usr/local/bin/leadgen-autodeploy.sh <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
APP_DIR="${APP_DIR:-/opt/leadgen}"
BRANCH="${DEPLOY_BRANCH:-main}"
cd "$APP_DIR"
git fetch -q origin "$BRANCH"
LOCAL=$(git rev-parse HEAD)
REMOTE=$(git rev-parse "origin/${BRANCH}")
if [ "$LOCAL" != "$REMOTE" ]; then
  echo "[autodeploy] Update detected ($LOCAL -> $REMOTE); deploying..."
  APP_DIR="$APP_DIR" DEPLOY_BRANCH="$BRANCH" bash "$APP_DIR/scripts/deploy_vps.sh"
fi
EOF
chmod +x /usr/local/bin/leadgen-autodeploy.sh

cat >/etc/systemd/system/leadgen-autodeploy.service <<EOF
[Unit]
Description=LeadGen Git Auto-Deploy Runner
After=network-online.target docker.service
Wants=network-online.target

[Service]
Type=oneshot
Environment=APP_DIR=${APP_DIR}
Environment=DEPLOY_BRANCH=${BRANCH}
Environment=PORT=${PORT}
ExecStart=/usr/local/bin/leadgen-autodeploy.sh
EOF

cat >/etc/systemd/system/leadgen-autodeploy.timer <<EOF
[Unit]
Description=Check GitHub every 60s and auto-deploy LeadGen on new commits

[Timer]
OnBootSec=45s
OnUnitActiveSec=60s
AccuracySec=5s

[Install]
WantedBy=timers.target
EOF

systemctl daemon-reload
systemctl enable --now leadgen-autodeploy.timer

echo ""
echo "[setup] LeadGen is running and auto-deploying automatically from ${REPO_URL} (${BRANCH})."
echo "[setup] Next: point your reverse proxy (Nginx/Caddy) for ${PUBLIC_URL} to http://127.0.0.1:${PORT}"
echo "[setup] Watch timer status: systemctl status leadgen-autodeploy.timer"
