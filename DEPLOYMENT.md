# VeloReach LeadGen Cloud Deployment

VeloReach is a **Python 3.12 + FastAPI + Uvicorn + SQLite** application (`python -m sellbird dashboard --cloud`).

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
docker build -t veloreach-leadgen .
docker run -d \
  --name veloreach-leadgen \
  -p 5555:5555 \
  -v veloreach_data:/app/data \
  -e SELLBIRD_CLOUD=1 \
  -e PORT=5555 \
  -e PUBLIC_URL=https://leadgen.inspiretechnology.org \
  -e SELLBIRD_ADMIN_EMAIL=admin@inspiretechnology.org \
  -e SELLBIRD_ADMIN_PASSWORD=ChangeThisStrongPassword123 \
  veloreach-leadgen
```

Mount a persistent volume at **`/app/data`** so SQLite (`data/sellbird.db` — user accounts, sessions, leads, and campaigns) survives redeployments.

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
