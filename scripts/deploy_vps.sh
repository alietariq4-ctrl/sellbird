#!/usr/bin/env bash
set -euo pipefail

APP_DIR="${APP_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
PORT="${PORT:-5555}"
BRANCH="${DEPLOY_BRANCH:-main}"

cd "$APP_DIR"
echo "[deploy] Deploying VeloReach LeadGen in $APP_DIR (branch: $BRANCH)"

if [ -d .git ]; then
  git fetch origin "$BRANCH"
  git checkout "$BRANCH"
  git pull --ff-only origin "$BRANCH"
fi

if command -v docker >/dev/null 2>&1 && docker compose version >/dev/null 2>&1; then
  echo "[deploy] Building and starting Docker Cloud stack..."
  docker compose -f docker-compose.cloud.yml up -d --build --remove-orphans
  for _ in $(seq 1 30); do
    if curl -fsS "http://127.0.0.1:${PORT}/health" >/dev/null 2>&1; then
      echo "[deploy] Healthy on http://127.0.0.1:${PORT}/health"
      exit 0
    fi
    sleep 2
  done
  echo "[deploy] ERROR: Container did not pass /health check in time" >&2
  docker compose -f docker-compose.cloud.yml logs --tail=50 >&2
  exit 1
fi

echo "[deploy] Docker not found; using Python virtualenv + systemd fallback..."
PYTHON_BIN="${PYTHON_BIN:-python3}"
if [ ! -d .venv ]; then
  "$PYTHON_BIN" -m venv .venv
fi
.venv/bin/pip install --upgrade pip
.venv/bin/pip install -r requirements.txt
.venv/bin/pip install -e . --no-deps

if command -v systemctl >/dev/null 2>&1 && systemctl list-unit-files | grep -q '^veloreach\.service'; then
  sudo systemctl restart veloreach
  sudo systemctl is-active --quiet veloreach
  curl -fsS "http://127.0.0.1:${PORT}/health" >/dev/null
  echo "[deploy] Healthy via systemd veloreach.service"
else
  echo "[deploy] Dependencies installed in .venv."
  echo "[deploy] Start backend with: SELLBIRD_CLOUD=1 .venv/bin/python -m sellbird dashboard --cloud --host 127.0.0.1 --port ${PORT}"
fi
