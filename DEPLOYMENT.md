# LeadGen Cloud Deployment

LeadGen is a **Python 3.12 + FastAPI + Uvicorn + SQLite** application (`python -m sellbird dashboard --cloud` or `leadgen dashboard --cloud`).

## Important Note on Hostinger Shared Hosting (`hpanel`)

Hostinger Shared / Business / Cloud Web Hosting (`hpanel` + LiteSpeed) only runs PHP, Node.js, or static files from `public_html`; it cannot execute `Dockerfile` or Python FastAPI/Uvicorn daemons.

If `leadgen.inspiretechnology.org` only points to Hostinger Shared `public_html` via Git sync:
- `.htaccess` secures backend `.py`, `.env`, `.yaml`, `.db`, and `Dockerfile` files and serves the public showcase on `/`.
- Full login, database, AI enrichment, discovery, and sending require running the Docker/Python server on a compatible runtime:
  - **Hostinger KVM VPS** (Coolify or Docker Compose)
  - **Railway** (`railway.toml` included)
  - **Render** (`render.yaml` included)
  - **Fly.io / Any Linux VPS** (`Dockerfile` included)

Point the `leadgen.inspiretechnology.org` DNS `A` / `CNAME` record (or reverse proxy) to that running container/server.

## Docker Deployment (Recommended)

```bash
docker build -t leadgen-leadgen .
docker run -d \
  --name leadgen-leadgen \
  -p 5555:5555 \
  -v leadgen_data:/app/data \
  -e SELLBIRD_CLOUD=1 \
  -e PORT=5555 \
  -e PUBLIC_URL=https://leadgen.inspiretechnology.org \
  -e SELLBIRD_ADMIN_EMAIL=admin@inspiretechnology.org \
  -e SELLBIRD_ADMIN_PASSWORD=ChangeThisStrongPassword123 \
  leadgen-leadgen
```

Mount a persistent volume at **`/app/data`** so SQLite (`data/sellbird.db` — user accounts, sessions, leads, and campaigns) survives redeployments.

## Automatic Backend Deploy on VPS / Cloud Server

If your team has a Linux VPS (e.g. **Hostinger KVM VPS**) or PaaS:

### Option 1: One-Command Self-Deploying Server (No GitHub SSH Keys Needed)

Run once on Ubuntu / Debian / Hostinger KVM VPS (for the private `DevTeamIT` repo, clone with your SSH deploy key or PAT first so unattended `git fetch` works):
```bash
git clone https://github.com/DevTeamIT/leadgen-inspiretechnology.git /opt/leadgen
sudo bash /opt/leadgen/scripts/setup_autodeploy.sh
```
What it configures automatically:
- Installs Docker & Docker Compose, clones `/opt/leadgen`, sets up `.env`, and starts `docker-compose.cloud.yml` on port `5555`.
- Installs **`leadgen-autodeploy.timer`** (`systemd`), which checks GitHub `main` every **60 seconds** and automatically pulls + rebuilds + restarts the backend whenever you push new code.
- **Instant Push Webhook Alternative:** Run `GITHUB_WEBHOOK_SECRET=... python3 scripts/webhook_deploy.py` behind Nginx/Caddy at `/deploy` to trigger immediate HMAC-verified deploys on every GitHub `push` event.

### Option 2: Manual Docker Compose + GitHub Actions SSH Auto-Deploy

```bash
git clone https://github.com/DevTeamIT/leadgen-inspiretechnology.git /opt/leadgen
cd /opt/leadgen
cp .env.example .env   # set LEADGEN_CLOUD=1, PUBLIC_URL, LEADGEN_ADMIN_EMAIL, LEADGEN_ADMIN_PASSWORD
bash scripts/deploy_vps.sh
```
This builds `docker-compose.cloud.yml`, exposes port `5555`, mounts persistent `leadgen_data:/app/data`, and verifies `GET /health`.

Point Nginx / Caddy on the VPS to `http://127.0.0.1:5555`:
```nginx
server {
    server_name leadgen.inspiretechnology.org www.leadgen.inspiretechnology.org;
    location / {
        proxy_pass http://127.0.0.1:5555;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

To enable SSH deploy from `.github/workflows/deploy-vps.yml`, set in GitHub **Settings → Secrets and variables → Actions**:
- Variable: `VPS_AUTO_DEPLOY = true`, optional `VPS_APP_DIR = /opt/leadgen`
- Secrets: `VPS_HOST`, `VPS_USER`, `VPS_SSH_KEY`, optional `VPS_PORT`

### Option 3: Direct ASGI / PaaS (`uvicorn` / Railway / Render)

- **ASGI entrypoint:** `uvicorn asgi:app --host 0.0.0.0 --port ${PORT:-5555} --proxy-headers --forwarded-allow-ips="*"`
- **`Procfile` included:** `web: python -m sellbird dashboard --cloud --host 0.0.0.0 --port ${PORT:-5555}`
- **Railway / Render:** Connect the GitHub repo; `railway.toml` and `render.yaml` auto-deploy on every push to `main`. Point `leadgen.inspiretechnology.org` DNS `CNAME` / `A` record to the live deployment.

## Authentication & First Admin Setup

- **No hardcoded default password** is baked into the image.
- **Option A (Recommended on Cloud):** Set `SELLBIRD_ADMIN_EMAIL` and `SELLBIRD_ADMIN_PASSWORD` (min `8` characters) in environment variables; the admin account is created automatically at startup.
- **Option B (Browser First-Run Setup):** If `0` accounts exist in `data/sellbird.db`, opening `/login` prompts the first visitor to create the Admin account directly in the UI.
- Once an Admin exists, public self-registration is closed by default (`SELLBIRD_ALLOW_SIGNUP=false`). Admins add team accounts in **Settings → Account & Team** (or set `SELLBIRD_ALLOW_SIGNUP=true` to permit open signup).

## Required & Optional Environment Variables

```text
PORT=5555
SELLBIRD_CLOUD=1
PUBLIC_URL=https://leadgen.inspiretechnology.org
SELLBIRD_ALLOW_SIGNUP=false
SELLBIRD_ADMIN_EMAIL=admin@inspiretechnology.org
SELLBIRD_ADMIN_PASSWORD=<strong-password-8+-chars>
SELLBIRD_ADMIN_NAME=Admin
SELLBIRD_ALLOWED_HOSTS=leadgen.inspiretechnology.org
```

Healthcheck endpoint: **`GET /health`** (`200 {"ok": true, "mode": "cloud"}`).
