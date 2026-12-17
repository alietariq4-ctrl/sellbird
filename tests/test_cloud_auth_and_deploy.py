"""Tests for Cloud SaaS authentication, landing/workspace routing, proxy HTTPS, and deploy packaging."""

from __future__ import annotations

import asyncio
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

import sellbird.cloud_auth as cloud_auth
import sellbird.dashboard as dash


CLOUD_HOST = "leadgen.inspiretechnology.org"
HTTPS_ORIGIN = f"https://{CLOUD_HOST}"


@pytest.fixture
def cloud_client(tmp_path, monkeypatch):
    (tmp_path / "data").mkdir(parents=True, exist_ok=True)
    db = tmp_path / "data" / "sellbird.db"
    env_file = tmp_path / ".env"
    env_file.write_text("GEMINI_API_KEY=AIza-cloud-test\n", encoding="utf-8")

    monkeypatch.setattr(dash, "ENV_FILE", env_file)
    monkeypatch.setattr(dash, "DB_PATH", db)
    monkeypatch.setattr(dash, "PID_FILE", tmp_path / "data" / "sellbird.pid")
    monkeypatch.setattr(dash, "LOG_FILE", tmp_path / "data" / "sellbird.log")
    dash.token_store.configure(tmp_path / "data" / "dashboard-token")
    dash.agent_token_store.configure(tmp_path / "data" / "agent-token")
    cloud_auth._auth_attempts.clear()

    cloud_app = dash.build_cloud_app(allowed_hosts=(CLOUD_HOST,), allow_any_host=False)
    with TestClient(cloud_app, base_url=HTTPS_ORIGIN, headers={"X-Forwarded-Proto": "https"}) as client:
        yield client, db, tmp_path


def test_cloud_landing_and_health_routes(cloud_client):
    client, _, _ = cloud_client

    h = client.get("/health")
    assert h.status_code == 200
    assert h.json() == {"ok": True, "mode": "cloud"}
    assert client.get("/favicon.ico").status_code == 200
    assert client.get("/static/leadgen-mark.svg").status_code == 200

    # Unauthenticated `/` serves landing showcase (`welcome.html`), not locked workspace
    root = client.get("/")
    assert root.status_code == 200
    assert "Signal-grounded outbound" in root.text
    assert "/?app=1" in root.text

    # Explicit /welcome serves showcase cleanly
    wel = client.get("/welcome")
    assert wel.status_code == 200
    assert "leadgen" in wel.text.lower()

    # /login, /register, /app, and /?app=1 route unauthenticated visitors to dedicated auth page
    for path in ("/login", "/register", "/app", "/?app=1"):
        r = client.get(path)
        assert r.status_code == 200
        assert "cloud-auth-form" in r.text
        assert "Signal-grounded workspace access" in r.text

    # Protected API rejects unauthenticated access cleanly
    assert client.get("/api/companies").status_code == 401
    st = client.get("/api/auth/status").json()
    assert st["mode"] == "cloud"
    assert st["authenticated"] is False
    assert st["has_users"] is False


def test_cloud_register_login_proxy_https_and_cookie_session(cloud_client):
    client, db, _ = cloud_client

    # First user becomes admin, receives token + HttpOnly; Secure cookie behind X-Forwarded-Proto
    reg = client.post(
        "/api/auth/register",
        json={"name": "Ali Tariq", "email": "Ali@InspireTechnology.org", "password": "StrongPassword123!"},
        headers={"Origin": HTTPS_ORIGIN, "Sec-Fetch-Site": "same-origin"},
    )
    assert reg.status_code == 201
    body = reg.json()
    assert body["success"] is True
    assert body["user"]["email"] == "ali@inspiretechnology.org"
    assert body["user"]["role"] == "admin"
    assert body["token"]
    set_cookie = reg.headers.get("set-cookie", "")
    assert "leadgen_session=" in set_cookie
    assert "HttpOnly" in set_cookie
    assert "Secure" in set_cookie

    # Authenticated `/` now serves workspace (`index.html`), not landing page
    authed_root = client.get("/")
    assert authed_root.status_code == 200
    assert "topbar-search" in authed_root.text

    # Protected API calls work via cookie OR Bearer token, even with https:// Origin
    assert client.get("/api/companies").status_code == 200
    assert client.post(
        "/api/auth/exchange",
        headers={"Origin": HTTPS_ORIGIN, "Sec-Fetch-Site": "same-origin"},
    ).json()["token"] == body["token"]

    # Cross-site requests are still refused (403) even while signed in
    evil = client.get("/api/companies", headers={"Origin": "https://evil.example", "Sec-Fetch-Site": "cross-site"})
    assert evil.status_code == 403

    # Sign out revokes session
    out = client.post("/api/auth/logout", headers={"Origin": HTTPS_ORIGIN, "Sec-Fetch-Site": "same-origin"})
    assert out.status_code == 200
    assert client.get("/api/companies").status_code == 401
    # Bearer with revoked token also rejected
    assert client.get("/api/companies", headers={"Authorization": f"Bearer {body['token']}"}).status_code == 401

    # Can sign back in with valid credentials
    login = client.post(
        "/api/auth/login",
        json={"email": "ali@inspiretechnology.org", "password": "StrongPassword123!"},
        headers={"Origin": HTTPS_ORIGIN, "Sec-Fetch-Site": "same-origin"},
    )
    assert login.status_code == 200
    assert login.json()["success"] is True


def test_cloud_closed_signup_team_crud_and_password_change(cloud_client, monkeypatch):
    client, db, _ = cloud_client
    monkeypatch.delenv("SELLBIRD_ALLOW_SIGNUP", raising=False)

    # Even with default invite-only signup, user #0 bootstraps as admin cleanly
    r1 = client.post(
        "/api/auth/register",
        json={"name": "Owner", "email": "owner@inspiretechnology.org", "password": "OwnerPassword123"},
    )
    assert r1.status_code == 201
    admin_tok = r1.json()["token"]

    # Second public signup is refused by default once an admin exists
    r2 = client.post(
        "/api/auth/register",
        json={"name": "Intruder", "email": "intruder@example.com", "password": "SomePassword123"},
    )
    assert r2.status_code == 403

    # Setting SELLBIRD_ALLOW_SIGNUP=true opens self-registration
    monkeypatch.setenv("SELLBIRD_ALLOW_SIGNUP", "true")
    assert client.get("/api/auth/status").json()["allow_signup"] is True
    monkeypatch.setenv("SELLBIRD_ALLOW_SIGNUP", "false")

    # Admin can add a team member via /api/auth/users
    added = client.post(
        "/api/auth/users",
        json={"name": "Team Member", "email": "member@inspiretechnology.org", "password": "MemberPassword123", "role": "member"},
        headers={"Authorization": f"Bearer {admin_tok}", "Origin": HTTPS_ORIGIN},
    )
    assert added.status_code == 201
    member_id = added.json()["user"]["id"]
    assert added.json()["user"]["role"] == "member"

    # Admin can list users
    listed = client.get("/api/auth/users", headers={"Authorization": f"Bearer {admin_tok}"}).json()
    assert len(listed["users"]) == 2

    # Member cannot list or delete users
    mem_login = client.post(
        "/api/auth/login",
        json={"email": "member@inspiretechnology.org", "password": "MemberPassword123"},
    )
    assert mem_login.status_code == 200
    mem_tok = mem_login.json()["token"]
    assert client.get("/api/auth/users", headers={"Authorization": f"Bearer {mem_tok}"}).status_code == 403

    # Password change revokes old session token
    chg = client.post(
        "/api/auth/change-password",
        json={"current_password": "MemberPassword123", "new_password": "NewMemberPassword456"},
        headers={"Authorization": f"Bearer {mem_tok}", "Origin": HTTPS_ORIGIN},
    )
    assert chg.status_code == 200
    new_mem_tok = chg.json()["token"]
    assert new_mem_tok != mem_tok
    assert client.get("/api/auth/me", headers={"Authorization": f"Bearer {mem_tok}"}).status_code == 401
    assert client.get("/api/auth/me", headers={"Authorization": f"Bearer {new_mem_tok}"}).status_code == 200

    # Admin removes member
    rem = client.delete(
        f"/api/auth/users/{member_id}",
        headers={"Authorization": f"Bearer {admin_tok}", "Origin": HTTPS_ORIGIN},
    )
    assert rem.status_code == 200
    assert client.get("/api/auth/me", headers={"Authorization": f"Bearer {new_mem_tok}"}).status_code == 401


def test_cloud_host_restriction_rate_limit_and_admin_bootstrap(tmp_path, monkeypatch):
    (tmp_path / "data").mkdir(parents=True, exist_ok=True)
    db = tmp_path / "data" / "sellbird.db"
    monkeypatch.setattr(dash, "DB_PATH", db)
    cloud_auth._auth_attempts.clear()

    monkeypatch.setenv("SELLBIRD_ADMIN_EMAIL", "sir@inspiretechnology.org")
    monkeypatch.setenv("SELLBIRD_ADMIN_PASSWORD", "SirAdminPass99")
    seeded = asyncio.run(cloud_auth.bootstrap_admin_from_env(db))
    assert seeded is not None and seeded["role"] == "admin"

    cloud_app = dash.build_cloud_app(allowed_hosts=(CLOUD_HOST,), allow_any_host=False)
    with TestClient(cloud_app, base_url=HTTPS_ORIGIN) as client:
        # Unrecognized Host header refused when allow_any_host=False
        assert client.get("/health", headers={"Host": "evil.example"}).status_code == 400

        # Brute-force protection kicks in after 10 failures
        for _ in range(10):
            r = client.post("/api/auth/login", json={"email": "sir@inspiretechnology.org", "password": "wrong"})
            assert r.status_code == 401
        locked = client.post("/api/auth/login", json={"email": "sir@inspiretechnology.org", "password": "SirAdminPass99"})
        assert locked.status_code == 429


def test_dockerfile_dockerignore_and_cloud_env_detection(monkeypatch):
    root = Path(dash.__file__).resolve().parent.parent
    df = (root / "Dockerfile").read_text(encoding="utf-8")
    di = (root / ".dockerignore").read_text(encoding="utf-8")
    ht = (root / ".htaccess").read_text(encoding="utf-8")
    dep = (root / "DEPLOYMENT.md").read_text(encoding="utf-8")

    assert "SELLBIRD_CLOUD=1" in df
    assert 'CMD ["dashboard", "--cloud"]' in df
    assert "COPY --chown=sellbird:sellbird harvey_brain/ harvey_brain/" in df
    assert "/health" in df
    assert "!harvey_brain/" in di
    assert "!brain.yaml.example" in di
    assert "Options -Indexes" in ht
    assert "DirectoryIndex sellbird/web/welcome.html" in ht
    assert "app=1" in ht
    assert "sellbird/web/welcome.html" in ht
    assert "sellbird/web/login.html" in ht
    assert "ADMIN_EMAIL" in dep
    assert "docker-compose.cloud.yml" in dep
    assert (root / "render.yaml").is_file()
    assert (root / "railway.toml").is_file()
    assert (root / "Procfile").is_file()
    assert (root / "asgi.py").is_file()
    assert (root / "docker-compose.cloud.yml").is_file()
    assert (root / "scripts" / "deploy_vps.sh").is_file()
    assert (root / "scripts" / "setup_autodeploy.sh").is_file()
    assert (root / "scripts" / "webhook_deploy.py").is_file()
    assert (root / ".github" / "workflows" / "deploy-vps.yml").is_file()
    assert "Procfile" in ht

    import hashlib, hmac, importlib.util
    w_spec = importlib.util.spec_from_file_location("webhook_deploy", root / "scripts" / "webhook_deploy.py")
    assert w_spec and w_spec.loader
    w_mod = importlib.util.module_from_spec(w_spec)
    w_spec.loader.exec_module(w_mod)
    body = b'{"ref":"refs/heads/main"}'
    sig = "sha256=" + hmac.new(b"top-secret", body, hashlib.sha256).hexdigest()
    assert w_mod.verify_github_signature("top-secret", body, sig) is True
    assert w_mod.verify_github_signature("top-secret", body, "sha256=deadbeef") is False
    assert w_mod.verify_github_signature("", body, sig) is False

    monkeypatch.setenv("SELLBIRD_CLOUD", "1")
    spec = importlib.util.spec_from_file_location("leadgen_asgi", root / "asgi.py")
    assert spec and spec.loader
    asgi_mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(asgi_mod)
    with TestClient(asgi_mod.app, base_url=HTTPS_ORIGIN, headers={"X-Forwarded-Proto": "https"}) as client:
        assert client.get("/health").json() == {"ok": True, "mode": "cloud"}
        assert client.get("/").status_code == 200

    for k in (
        "LEADGEN_CLOUD", "SELLBIRD_CLOUD", "RAILWAY_ENVIRONMENT", "RAILWAY_PUBLIC_DOMAIN",
        "RENDER", "RENDER_EXTERNAL_HOSTNAME", "FLY_APP_NAME",
        "COOLIFY_FQDN", "COOLIFY_RESOURCE_UUID", "PUBLIC_URL",
    ):
        monkeypatch.delenv(k, raising=False)
    assert dash.is_cloud_env() is False
    monkeypatch.setenv("LEADGEN_CLOUD", "1")
    assert dash.is_cloud_env() is True
    monkeypatch.delenv("LEADGEN_CLOUD", raising=False)
    monkeypatch.setenv("RAILWAY_ENVIRONMENT", "production")
    assert dash.is_cloud_env() is True


def test_cloud_reverse_proxy_origin_and_cloud_oauth_guard(tmp_path, monkeypatch):
    (tmp_path / "data").mkdir(parents=True, exist_ok=True)
    db = tmp_path / "data" / "sellbird.db"
    env_file = tmp_path / ".env"
    env_file.write_text("GEMINI_API_KEY=AIza-cloud-test\n", encoding="utf-8")
    cfg_file = tmp_path / "sellbird.yaml"
    cfg_file.write_text(
        "persona:\n  name: Ali\n  company: Acme\n  role: Founder\n  email: ali@acme.example\n"
        "  linkedin: https://linkedin.com/in/ali\n  tone: direct\n"
        "product:\n  name: Widget\n  description: Desc\n  pricing: $99\n"
        "  key_benefits: [Fast]\n  objection_responses: {}\n"
        "icp:\n  industries: [SaaS]\n  company_size: 10-50\n  titles: [CEO]\n  geography: [US]\n"
        "channels:\n  email:\n    provider: smtp\n",
        encoding="utf-8",
    )

    monkeypatch.setattr(dash, "ENV_FILE", env_file)
    monkeypatch.setattr(dash, "CONFIG_FILE", cfg_file)
    monkeypatch.setattr(dash, "_resolve_config_file", lambda: cfg_file)
    monkeypatch.setattr(dash, "DB_PATH", db)
    monkeypatch.setattr(dash, "PID_FILE", tmp_path / "data" / "sellbird.pid")
    monkeypatch.setattr(dash, "LOG_FILE", tmp_path / "data" / "sellbird.log")
    dash.token_store.configure(tmp_path / "data" / "dashboard-token")
    dash.agent_token_store.configure(tmp_path / "data" / "agent-token")
    cloud_auth._auth_attempts.clear()

    monkeypatch.setenv("LEADGEN_CLOUD", "1")
    monkeypatch.setenv("PUBLIC_URL", "https://leadgen.inspiretechnology.org")

    cloud_app = dash.build_cloud_app(allow_any_host=True)
    with TestClient(cloud_app, base_url="http://leadgen-internal:5555") as client:
        # 1. PUBLIC_URL Origin allowed even when proxy rewrites Host to internal name
        reg = client.post(
            "/api/auth/register",
            json={"name": "Admin", "email": "admin@inspiretechnology.org", "password": "StrongPassword123!"},
            headers={"Origin": "https://leadgen.inspiretechnology.org", "X-Forwarded-Proto": "https"},
        )
        assert reg.status_code == 201, reg.text

        # 2. Untrusted spoofed X-Forwarded-Host must NOT bypass Origin check
        spoofed = client.get(
            "/api/companies",
            headers={"Origin": "https://evil.example", "X-Forwarded-Host": "evil.example"},
        )
        assert spoofed.status_code == 403

        # 3. Cloud/headless mode refuses local browser OAuth connects cleanly
        tok = reg.json()["token"]
        headers = {"Authorization": f"Bearer {tok}", "Origin": "https://leadgen.inspiretechnology.org"}
        r_main = client.post("/api/inboxes/main/connect", headers=headers)
        assert r_main.status_code == 400
        assert "Browser OAuth sign-in requires running LeadGen locally" in r_main.json()["message"]

        r_gmail = client.post(
            "/api/inboxes/connect/gmail",
            json={"address": "sales@inspiretechnology.org"},
            headers=headers,
        )
        assert r_gmail.status_code == 400
        assert "Browser OAuth sign-in requires running LeadGen locally" in r_gmail.json()["message"]

        r_ms = client.post(
            "/api/inboxes/connect/microsoft",
            json={"address": "sales@inspiretechnology.org"},
            headers=headers,
        )
        assert r_ms.status_code == 400
        assert "Browser OAuth sign-in requires running LeadGen locally" in r_ms.json()["message"]

    # 4. Private reverse-proxy peer IP (Docker bridge) forwarding X-Forwarded-Host + matching Origin is accepted
    reached = {"ok": False}

    async def inner(scope, receive, send):
        reached["ok"] = True
        body = b'{"ok":true}'
        await send({
            "type": "http.response.start",
            "status": 200,
            "headers": [(b"content-type", b"application/json"), (b"content-length", str(len(body)).encode())],
        })
        await send({"type": "http.response.body", "body": body})

    guard = cloud_auth.CloudGuard(
        inner,
        store=dash.token_store,
        db_path_getter=lambda: db,
        allow_any_host=True,
    )
    sent = []

    async def capture_send(msg):
        sent.append(msg)

    async def empty_receive():
        return {"type": "http.request", "body": b"", "more_body": False}

    scope = {
        "type": "http",
        "method": "GET",
        "path": "/health",
        "client": ("172.18.0.5", 43210),
        "headers": [
            (b"host", b"app:5555"),
            (b"x-forwarded-host", b"proxy.example"),
            (b"origin", b"https://proxy.example"),
        ],
    }
    asyncio.run(guard(scope, empty_receive, capture_send))
    assert reached["ok"] is True
    assert sent[0]["status"] == 200


def test_cloud_rbac_viewer_member_and_user_patch(cloud_client, monkeypatch):
    client, db, _ = cloud_client

    # Unauthenticated direct /static/index.html bypass attempt must be blocked
    static_bypass = client.get("/static/index.html", follow_redirects=False)
    assert static_bypass.status_code in (401, 403)

    # Register first user -> automatically admin
    reg = client.post(
        "/api/auth/register",
        json={"name": "Admin", "email": "admin@inspiretechnology.org", "password": "StrongPassword123!"},
        headers={"Origin": HTTPS_ORIGIN},
    )
    assert reg.status_code == 201, reg.text
    admin_hdr = {"Authorization": f"Bearer {reg.json()['token']}", "Origin": HTTPS_ORIGIN}

    # Admin creates member and read-only viewer users
    mem_res = client.post(
        "/api/auth/users",
        json={"name": "Rep", "email": "rep@inspiretechnology.org", "password": "MemberPass123!", "role": "member"},
        headers=admin_hdr,
    )
    assert mem_res.status_code == 201, mem_res.text

    view_res = client.post(
        "/api/auth/users",
        json={"name": "Auditor", "email": "viewer@inspiretechnology.org", "password": "ViewerPass123!", "role": "viewer"},
        headers=admin_hdr,
    )
    assert view_res.status_code == 201, view_res.text
    viewer_id = view_res.json()["user"]["id"]

    # Login as member & viewer without letting cookies bleed across identities
    client.cookies.clear()
    mem_login = client.post(
        "/api/auth/login",
        json={"email": "rep@inspiretechnology.org", "password": "MemberPass123!"},
        headers={"Origin": HTTPS_ORIGIN},
    )
    assert mem_login.status_code == 200
    mem_hdr = {"Authorization": f"Bearer {mem_login.json()['token']}", "Origin": HTTPS_ORIGIN}

    client.cookies.clear()
    view_login = client.post(
        "/api/auth/login",
        json={"email": "viewer@inspiretechnology.org", "password": "ViewerPass123!"},
        headers={"Origin": HTTPS_ORIGIN},
    )
    assert view_login.status_code == 200
    view_hdr = {"Authorization": f"Bearer {view_login.json()['token']}", "Origin": HTTPS_ORIGIN}
    client.cookies.clear()

    # Permissions flags on /api/auth/me + cloud runtime satisfies venv check cleanly
    assert client.get("/api/auth/me", headers=admin_hdr).json()["permissions"] == {"can_admin": True, "can_edit": True}
    monkeypatch.setenv("LEADGEN_CLOUD", "1")
    setup_checks = {c["id"]: c for c in client.get("/api/setup-status", headers=admin_hdr).json()["checks"]}
    assert setup_checks["venv"]["done"] is True
    assert client.get("/api/auth/me", headers=mem_hdr).json()["permissions"] == {"can_admin": False, "can_edit": True}
    assert client.get("/api/auth/me", headers=view_hdr).json()["permissions"] == {"can_admin": False, "can_edit": False}

    # Viewer can GET workspace routes, cannot mutate
    assert client.get("/api/companies", headers=view_hdr).status_code == 200
    assert client.post(
        "/api/enrichment/columns",
        json={"name": "X", "key": "x", "prompt": "p"},
        headers=view_hdr,
    ).status_code == 403

    # Member can mutate CRM/workspace objects, cannot hit admin infra/team routes
    assert client.post(
        "/api/enrichment/columns",
        json={"name": "Fit", "key": "fit_check", "prompt": "Check fit"},
        headers=mem_hdr,
    ).status_code in (200, 201)
    assert client.post("/api/settings/env", json={"OPENAI_API_KEY": "sk-bad"}, headers=mem_hdr).status_code == 403
    assert client.get("/api/auth/users", headers=mem_hdr).status_code == 403

    # Admin can PATCH viewer -> inactive (revokes sessions), change role, reset password
    patch_res = client.patch(
        f"/api/auth/users/{viewer_id}",
        json={"role": "member", "is_active": False, "new_password": "ResetViewerPass123!"},
        headers=admin_hdr,
    )
    assert patch_res.status_code == 200, patch_res.text
    assert patch_res.json()["user"]["role"] == "member"
    assert patch_res.json()["user"]["is_active"] is False

    # Viewer's old session token must now be invalid (401)
    assert client.get("/api/auth/me", headers=view_hdr).status_code == 401

    # Re-activating allows logging in with the reset password
    react = client.patch(f"/api/auth/users/{viewer_id}", json={"is_active": True}, headers=admin_hdr)
    assert react.status_code == 200
    relogin = client.post(
        "/api/auth/login",
        json={"email": "viewer@inspiretechnology.org", "password": "ResetViewerPass123!"},
        headers={"Origin": HTTPS_ORIGIN},
    )
    assert relogin.status_code == 200

    # Last-admin protection on PATCH role demotion & DELETE
    admin_id = reg.json()["user"]["id"]
    demote_self = client.patch(f"/api/auth/users/{admin_id}", json={"role": "member"}, headers=admin_hdr)
    assert demote_self.status_code == 400
    del_self = client.delete(f"/api/auth/users/{admin_id}", headers=admin_hdr)
    assert del_self.status_code == 400

    # Self-service profile name update + active sessions + RBAC matrix refinements
    prof = client.patch("/api/auth/me", json={"name": "Sales Rep Updated"}, headers=mem_hdr)
    assert prof.status_code == 200 and prof.json()["user"]["name"] == "Sales Rep Updated"

    # Read-only model discovery is permitted for members, while workspace offer/company mutations stay admin-only
    assert client.post("/api/brain/models", json={}, headers=mem_hdr).status_code != 403
    assert client.post("/api/offer", json={"entry": "Free audit"}, headers=mem_hdr).status_code == 403
    assert client.post("/api/company", json={"section": "offer", "fields": {"entry": "X"}}, headers=mem_hdr).status_code == 403

    # Session listing and revoking other sessions
    mem_login2 = client.post(
        "/api/auth/login",
        json={"email": "rep@inspiretechnology.org", "password": "MemberPass123!"},
        headers={"Origin": HTTPS_ORIGIN, "User-Agent": "SecondDevice/1.0"},
    )
    assert mem_login2.status_code == 200
    mem_hdr2 = {"Authorization": f"Bearer {mem_login2.json()['token']}", "Origin": HTTPS_ORIGIN}
    sessions = client.get("/api/auth/sessions", headers=mem_hdr2).json()["sessions"]
    assert len(sessions) >= 2 and any(s["is_current"] for s in sessions)
    rev = client.delete("/api/auth/sessions/others", headers=mem_hdr2)
    assert rev.status_code == 200 and rev.json()["revoked"] >= 1
    assert client.get("/api/auth/me", headers=mem_hdr).status_code == 401
    assert client.get("/api/auth/me", headers=mem_hdr2).status_code == 200

    # Wrong current password returns 403 without killing current session
    bad_pw = client.post(
        "/api/auth/change-password",
        json={"current_password": "WrongPassword!", "new_password": "AnotherPassword123!"},
        headers=mem_hdr2,
    )
    assert bad_pw.status_code == 403
    assert client.get("/api/auth/me", headers=mem_hdr2).status_code == 200


def test_cloud_vault_fallback_and_ssrf_guards(cloud_client, monkeypatch):
    from types import SimpleNamespace
    import sellbird.secrets as sb_secrets

    client, _, tmp_path = cloud_client
    reg = client.post(
        "/api/auth/register",
        json={"name": "Admin", "email": "sec@inspiretechnology.org", "password": "StrongPassword123!"},
        headers={"Origin": HTTPS_ORIGIN},
    )
    admin_hdr = {"Authorization": f"Bearer {reg.json()['token']}", "Origin": HTTPS_ORIGIN}

    # 1. Reacher / SearXNG URLs pointing to loopback or cloud metadata must be rejected in cloud mode
    bad_reacher = client.post(
        "/api/settings/test-reacher",
        json={"reacher_url": "http://169.254.169.254/latest/meta-data"},
        headers=admin_hdr,
    )
    assert bad_reacher.status_code == 200
    assert bad_reacher.json()["success"] is False
    assert "metadata" in bad_reacher.json()["message"].lower()
    bad_searx = client.post(
        "/api/settings/test-searxng",
        json={"searxng_url": "http://127.0.0.1:8888"},
        headers=admin_hdr,
    )
    assert bad_searx.status_code == 200
    assert bad_searx.json()["success"] is False

    # 2. Brain URL validator rejects metadata/private IPs
    with pytest.raises(ValueError):
        dash._validate_brain_base_url("http://169.254.169.254/v1", "custom")

    # 3. CloudVaultBackend persists encrypted secrets under data/ when OS keyring unavailable
    monkeypatch.setenv("LEADGEN_CLOUD", "1")
    monkeypatch.setattr(
        sb_secrets,
        "current_home",
        lambda: SimpleNamespace(data_dir=tmp_path / "data", hosted=False, secret_backend=None),
    )
    vault = sb_secrets._cloud_vault_fallback()
    assert vault is not None
    vault.set_password("leadgen", "smtp:sales@inspiretechnology.org", "secret-app-pw")
    assert vault.get_password("leadgen", "smtp:sales@inspiretechnology.org") == "secret-app-pw"
    vault.delete_password("leadgen", "smtp:sales@inspiretechnology.org")
    assert vault.get_password("leadgen", "smtp:sales@inspiretechnology.org") is None

    # 4. Readiness probe, single-use reset-link flow, forgot-password, and audit log
    ready = client.get("/health/ready")
    assert ready.status_code == 200 and ready.json()["db"] == "ok"

    mem = client.post(
        "/api/auth/users",
        json={"name": "Reset Rep", "email": "resetrep@inspiretechnology.org", "password": "OldPassword123!", "role": "member"},
        headers=admin_hdr,
    )
    assert mem.status_code == 201
    mem_id = mem.json()["user"]["id"]
    mem_tok = client.post(
        "/api/auth/login",
        json={"email": "resetrep@inspiretechnology.org", "password": "OldPassword123!"},
        headers={"Origin": HTTPS_ORIGIN},
    ).json()["token"]

    reset_link = client.post(f"/api/auth/users/{mem_id}/reset-link", headers=admin_hdr)
    assert reset_link.status_code == 200
    rtok = reset_link.json()["token"]
    assert "/login?reset_token=" in reset_link.json()["reset_url"]

    # Non-admin cannot view workspace security audit log
    assert client.get("/api/auth/audit", headers={"Authorization": f"Bearer {mem_tok}"}).status_code == 403

    # Completing reset sets password, returns valid session, revokes old session, and burns token
    done = client.post(
        "/api/auth/reset-password",
        json={"token": rtok, "new_password": "BrandNewPassword123!"},
        headers={"Origin": HTTPS_ORIGIN},
    )
    assert done.status_code == 200 and done.json()["success"] is True
    assert client.get("/api/auth/me", headers={"Authorization": f"Bearer {mem_tok}"}).status_code == 401
    assert client.post(
        "/api/auth/reset-password",
        json={"token": rtok, "new_password": "ReplayPassword123!"},
        headers={"Origin": HTTPS_ORIGIN},
    ).status_code == 400

    # Forgot-password endpoint never leaks whether an account exists
    fp = client.post(
        "/api/auth/forgot-password",
        json={"email": "doesnotexist@inspiretechnology.org"},
        headers={"Origin": HTTPS_ORIGIN},
    )
    assert fp.status_code == 200 and fp.json()["success"] is True

    audit = client.get("/api/auth/audit", headers=admin_hdr)
    assert audit.status_code == 200
    actions = {e["action"] for e in audit.json()["events"]}
    assert {"reset_link_issued", "password_reset_completed", "team_member_created"}.issubset(actions)
