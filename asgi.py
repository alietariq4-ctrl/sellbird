"""ASGI entrypoint for Cloud SaaS deployments (uvicorn asgi:app / gunicorn)."""

from __future__ import annotations

import asyncio
import os

os.environ.setdefault("SELLBIRD_CLOUD", "1")

import sellbird.cloud_auth as cloud_auth
import sellbird.dashboard as dash

dash._attach_secret_redaction()
try:
    asyncio.get_running_loop()
except RuntimeError:
    try:
        asyncio.run(cloud_auth.bootstrap_admin_from_env(dash._db_path()))
    except Exception as exc:
        dash.logger.warning("Admin bootstrap skipped: %s", exc)

app = dash.build_cloud_app()
