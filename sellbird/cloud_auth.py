"""Cloud SaaS authentication, session management, and landing/app routing.

Used when Sellbird runs in cloud mode (`sellbird dashboard --cloud` or
``SELLBIRD_CLOUD=1`` / container ``PORT`` platforms such as Coolify, Railway,
Render, Fly, or reverse-proxied VPS). Loopback `sellbird dashboard` keeps its
strict local token guard untouched.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import ipaddress
import json
import logging
import os
import re
import secrets
import time
from collections import defaultdict
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Callable
from urllib.parse import urlparse

from fastapi import APIRouter, Request
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse, RedirectResponse

from sellbird import dashboard_auth as auth
from sellbird import storage
from sellbird.workspace_home import current_home

logger = logging.getLogger("sellbird.cloud_auth")

SESSION_COOKIE_NAME = "leadgen_session"
SESSION_TTL_DAYS = 14
_EMAIL_RE = re.compile(r"^[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}$")
_AUTH_MAX_ATTEMPTS = 10
_AUTH_IP_MAX_ATTEMPTS = 30
_AUTH_WINDOW_SECONDS = 300

# CSP allowing same-origin HTML forms (login/register) while staying locked to 'self'.
CLOUD_SECURITY_HEADERS = [
    (k, (
        b"default-src 'self'; script-src 'self' 'unsafe-inline'; "
        b"style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; "
        b"connect-src 'self'; object-src 'none'; base-uri 'none'; "
        b"form-action 'self'; frame-ancestors 'none'"
        if k == b"content-security-policy" else v
    ))
    for k, v in auth.SECURITY_HEADERS
]

_auth_attempts: dict[tuple[str, str], list[float]] = defaultdict(list)
_AUTH_TABLES_READY: dict[str, tuple[int, int]] = {}


def _auth_db_sig(db_path: Path) -> tuple[str, tuple[int, int]] | None:
    try:
        st = db_path.stat()
        if st.st_size > 0:
            return str(db_path.resolve()), (st.st_dev, st.st_ino)
    except OSError:
        pass
    return None


def _utc_now() -> datetime:
    return datetime.now(timezone.utc)


def _iso_utc(dt: datetime | None = None) -> str:
    return (dt or _utc_now()).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def _parse_iso(ts: str) -> datetime | None:
    raw = str(ts or "").strip()
    if not raw:
        return None
    try:
        dt = datetime.fromisoformat(raw.replace("Z", "+00:00"))
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt
    except ValueError:
        return None


def hash_password(password: str) -> str:
    """Hash a password with scrypt + 16-byte random salt."""
    salt = secrets.token_bytes(16)
    digest = hashlib.scrypt(password.encode("utf-8"), salt=salt, n=16384, r=8, p=1, dklen=32)
    return "scrypt${}${}".format(
        base64.urlsafe_b64encode(salt).decode("ascii"),
        base64.urlsafe_b64encode(digest).decode("ascii"),
    )


def verify_password(password: str, stored: str) -> bool:
    """Constant-time verification of scrypt password hash."""
    if not password or not stored or not stored.startswith("scrypt$"):
        return False
    parts = stored.split("$")
    if len(parts) != 3:
        return False
    try:
        salt = base64.urlsafe_b64decode(parts[1].encode("ascii"))
        expected = base64.urlsafe_b64decode(parts[2].encode("ascii"))
    except Exception:
        return False
    candidate = hashlib.scrypt(password.encode("utf-8"), salt=salt, n=16384, r=8, p=1, dklen=len(expected))
    return hmac.compare_digest(candidate, expected)


def _hash_token(raw_token: str) -> str:
    return hashlib.sha256(raw_token.encode("utf-8")).hexdigest()


def _normalize_email(email: str) -> str:
    return str(email or "").strip().lower()


def _allow_signup_flag() -> bool:
    raw = (os.getenv("LEADGEN_ALLOW_SIGNUP") or os.getenv("SELLBIRD_ALLOW_SIGNUP", "false")).strip().lower()
    return raw in ("1", "true", "yes", "on")


def _check_rate_limit(client_ip: str, email: str) -> bool:
    """Return True if request is within threshold, False if rate-limited."""
    ip = client_ip or "unknown"
    key = (ip, email or "")
    ip_key = (ip, "__ip_all__")
    now = time.monotonic()
    cutoff = now - _AUTH_WINDOW_SECONDS
    if len(_auth_attempts) > 500:
        stale = [k for k, ts in _auth_attempts.items() if not ts or ts[-1] < cutoff]
        for k in stale:
            _auth_attempts.pop(k, None)
    recent = [t for t in _auth_attempts.get(key, []) if t >= cutoff]
    if recent:
        _auth_attempts[key] = recent
    else:
        _auth_attempts.pop(key, None)
    ip_recent = [t for t in _auth_attempts.get(ip_key, []) if t >= cutoff]
    if ip_recent:
        _auth_attempts[ip_key] = ip_recent
    else:
        _auth_attempts.pop(ip_key, None)
    return len(recent) < _AUTH_MAX_ATTEMPTS and len(ip_recent) < _AUTH_IP_MAX_ATTEMPTS


def _record_failed_attempt(client_ip: str, email: str) -> None:
    ip = client_ip or "unknown"
    now = time.monotonic()
    _auth_attempts[(ip, email or "")].append(now)
    _auth_attempts[(ip, "__ip_all__")].append(now)


def _clear_failed_attempts(client_ip: str, email: str) -> None:
    _auth_attempts.pop((client_ip or "unknown", email or ""), None)


async def ensure_auth_tables(db) -> None:
    """Idempotently create auth_users and auth_sessions tables + indexes."""
    await db.execute(
        """
        CREATE TABLE IF NOT EXISTS auth_users (
            id TEXT PRIMARY KEY,
            email TEXT NOT NULL UNIQUE,
            name TEXT NOT NULL,
            role TEXT NOT NULL DEFAULT 'member',
            password_hash TEXT NOT NULL,
            is_active INTEGER NOT NULL DEFAULT 1,
            created_at TEXT NOT NULL,
            last_login_at TEXT NOT NULL DEFAULT ''
        )
        """
    )
    await db.execute(
        """
        CREATE TABLE IF NOT EXISTS auth_sessions (
            id TEXT PRIMARY KEY,
            token_hash TEXT NOT NULL UNIQUE,
            user_id TEXT NOT NULL,
            user_agent TEXT NOT NULL DEFAULT '',
            created_at TEXT NOT NULL,
            expires_at TEXT NOT NULL,
            revoked_at TEXT NOT NULL DEFAULT ''
        )
        """
    )
    await db.execute(
        "CREATE INDEX IF NOT EXISTS idx_auth_sessions_token ON auth_sessions(token_hash)"
    )
    await db.execute(
        "CREATE INDEX IF NOT EXISTS idx_auth_sessions_user ON auth_sessions(user_id)"
    )
    await db.execute(
        """
        CREATE TABLE IF NOT EXISTS auth_password_resets (
            id TEXT PRIMARY KEY,
            user_id TEXT NOT NULL,
            token_hash TEXT NOT NULL UNIQUE,
            created_at TEXT NOT NULL,
            expires_at TEXT NOT NULL,
            used_at TEXT NOT NULL DEFAULT ''
        )
        """
    )
    await db.execute(
        "CREATE INDEX IF NOT EXISTS idx_auth_resets_user ON auth_password_resets(user_id)"
    )
    await db.execute(
        """
        CREATE TABLE IF NOT EXISTS auth_audit_events (
            id TEXT PRIMARY KEY,
            actor_email TEXT NOT NULL DEFAULT '',
            action TEXT NOT NULL,
            target TEXT NOT NULL DEFAULT '',
            detail TEXT NOT NULL DEFAULT '',
            ip TEXT NOT NULL DEFAULT '',
            created_at TEXT NOT NULL
        )
        """
    )
    await db.execute(
        "CREATE INDEX IF NOT EXISTS idx_auth_audit_created ON auth_audit_events(created_at DESC)"
    )
    await db.commit()


async def _record_audit_event(
    db_path: Path,
    *,
    actor_email: str,
    action: str,
    target: str = "",
    detail: str = "",
    ip: str = "",
) -> None:
    """Best-effort security & team audit log entry (keeps last 1,000 events)."""
    try:
        db_path.parent.mkdir(parents=True, exist_ok=True)
        async with storage.connect(str(db_path)) as db:
            await ensure_auth_tables(db)
            await db.execute(
                "INSERT INTO auth_audit_events (id, actor_email, action, target, detail, ip, created_at) "
                "VALUES (?, ?, ?, ?, ?, ?, ?)",
                (
                    secrets.token_hex(8),
                    str(actor_email or "")[:160],
                    str(action or "")[:64],
                    str(target or "")[:160],
                    str(detail or "")[:300],
                    str(ip or "")[:64],
                    _iso_utc(),
                ),
            )
            await db.execute(
                "DELETE FROM auth_audit_events WHERE id NOT IN "
                "(SELECT id FROM auth_audit_events ORDER BY created_at DESC LIMIT 1000)"
            )
            await db.commit()
    except Exception:
        pass


def _public_user(row) -> dict[str, Any]:
    return {
        "id": str(row["id"]),
        "email": str(row["email"]),
        "name": str(row["name"]),
        "role": str(row["role"] or "member"),
        "is_active": bool(row["is_active"]),
        "created_at": str(row["created_at"] or ""),
        "last_login_at": str(row["last_login_at"] or ""),
    }


async def bootstrap_admin_from_env(db_path: Path) -> dict[str, Any] | None:
    """Seed an admin account if LEADGEN_ADMIN_EMAIL / SELLBIRD_ADMIN_EMAIL + password are set."""
    email = _normalize_email(os.getenv("LEADGEN_ADMIN_EMAIL") or os.getenv("SELLBIRD_ADMIN_EMAIL", ""))
    password = os.getenv("LEADGEN_ADMIN_PASSWORD") or os.getenv("SELLBIRD_ADMIN_PASSWORD", "")
    name = (os.getenv("LEADGEN_ADMIN_NAME") or os.getenv("SELLBIRD_ADMIN_NAME", "") or "Admin").strip() or "Admin"
    if not email or not _EMAIL_RE.fullmatch(email) or len(password) < 8:
        return None

    db_path.parent.mkdir(parents=True, exist_ok=True)
    async with storage.connect(str(db_path)) as db:
        db.row_factory = _dict_row_factory()
        await ensure_auth_tables(db)
        cur = await db.execute("SELECT * FROM auth_users WHERE email = ?", (email,))
        existing = await cur.fetchone()
        if existing:
            if existing["role"] != "admin" or not existing["is_active"]:
                await db.execute(
                    "UPDATE auth_users SET role = 'admin', is_active = 1 WHERE id = ?",
                    (existing["id"],),
                )
                await db.commit()
            return _public_user(existing)
        uid = "usr_" + secrets.token_hex(8)
        now = _iso_utc()
        await db.execute(
            """
            INSERT INTO auth_users (id, email, name, role, password_hash, is_active, created_at, last_login_at)
            VALUES (?, ?, ?, 'admin', ?, 1, ?, '')
            """,
            (uid, email, name, hash_password(password), now),
        )
        await db.commit()
        return {"id": uid, "email": email, "name": name, "role": "admin", "is_active": True, "created_at": now}


def _dict_row_factory():
    import aiosqlite
    return aiosqlite.Row


async def count_users(db_path: Path) -> int:
    if not db_path.exists():
        return 0
    sig_info = _auth_db_sig(db_path)
    async with storage.connect(str(db_path)) as db:
        if not sig_info or _AUTH_TABLES_READY.get(sig_info[0]) != sig_info[1]:
            await ensure_auth_tables(db)
            sig_info = _auth_db_sig(db_path)
            if sig_info:
                _AUTH_TABLES_READY[sig_info[0]] = sig_info[1]
        try:
            cur = await db.execute("SELECT COUNT(*) FROM auth_users")
        except Exception:
            await ensure_auth_tables(db)
            cur = await db.execute("SELECT COUNT(*) FROM auth_users")
        row = await cur.fetchone()
        return int(row[0]) if row else 0


VALID_ROLES = ("admin", "member", "viewer")


def _role_permissions(user: dict[str, Any] | None) -> dict[str, bool]:
    if user is None:
        return {"can_admin": True, "can_edit": True}
    role = str(user.get("role") or "member").strip().lower()
    return {
        "can_admin": role == "admin",
        "can_edit": role in ("admin", "member"),
    }


async def create_user(
    db_path: Path,
    *,
    email: str,
    password: str,
    name: str = "",
    role: str = "member",
    enforce_signup_policy: bool = False,
    allow_signup: bool = True,
) -> dict[str, Any]:
    clean_email = _normalize_email(email)
    if not _EMAIL_RE.fullmatch(clean_email):
        raise ValueError("Enter a valid email address.")
    if len(password or "") < 8:
        raise ValueError("Password must be at least 8 characters.")
    clean_name = (name or clean_email.split("@", 1)[0]).strip()[:80]
    raw_role = str(role or "member").strip().lower()
    clean_role = raw_role if raw_role in VALID_ROLES else "member"

    db_path.parent.mkdir(parents=True, exist_ok=True)
    async with storage.connect(str(db_path)) as db:
        db.row_factory = _dict_row_factory()
        await ensure_auth_tables(db)
        await db.execute("BEGIN IMMEDIATE")
        try:
            cur_cnt = await db.execute("SELECT COUNT(*) AS cnt FROM auth_users")
            cnt_row = await cur_cnt.fetchone()
            total = int(cnt_row["cnt"]) if cnt_row else 0
            if enforce_signup_policy and total > 0 and not allow_signup:
                raise PermissionError("Public sign-up is closed. Ask an admin to create your account.")
            cur = await db.execute("SELECT id FROM auth_users WHERE email = ?", (clean_email,))
            if await cur.fetchone():
                raise ValueError("An account with this email already exists.")
            if total == 0:
                clean_role = "admin"
            uid = "usr_" + secrets.token_hex(8)
            now = _iso_utc()
            await db.execute(
                """
                INSERT INTO auth_users (id, email, name, role, password_hash, is_active, created_at, last_login_at)
                VALUES (?, ?, ?, ?, ?, 1, ?, '')
                """,
                (uid, clean_email, clean_name, clean_role, hash_password(password), now),
            )
            await db.commit()
        except Exception:
            await db.rollback()
            raise
        return {
            "id": uid,
            "email": clean_email,
            "name": clean_name,
            "role": clean_role,
            "is_active": True,
            "created_at": now,
            "last_login_at": "",
        }


async def authenticate_user(db_path: Path, *, email: str, password: str) -> dict[str, Any] | None:
    clean_email = _normalize_email(email)
    if not clean_email or not password or not db_path.exists():
        return None
    async with storage.connect(str(db_path)) as db:
        db.row_factory = _dict_row_factory()
        await ensure_auth_tables(db)
        cur = await db.execute("SELECT * FROM auth_users WHERE email = ?", (clean_email,))
        row = await cur.fetchone()
        if not row or not row["is_active"]:
            return None
        if not verify_password(password, str(row["password_hash"] or "")):
            return None
        now = _iso_utc()
        await db.execute("UPDATE auth_users SET last_login_at = ? WHERE id = ?", (now, row["id"]))
        await db.commit()
        user = _public_user(row)
        user["last_login_at"] = now
        return user


async def create_session(db_path: Path, *, user_id: str, user_agent: str = "") -> str:
    raw_token = secrets.token_urlsafe(32)
    sid = "ses_" + secrets.token_hex(8)
    now = _utc_now()
    expires = now + timedelta(days=SESSION_TTL_DAYS)
    db_path.parent.mkdir(parents=True, exist_ok=True)
    async with storage.connect(str(db_path)) as db:
        await ensure_auth_tables(db)
        await db.execute(
            """
            INSERT INTO auth_sessions (id, token_hash, user_id, user_agent, created_at, expires_at, revoked_at)
            VALUES (?, ?, ?, ?, ?, ?, '')
            """,
            (sid, _hash_token(raw_token), user_id, str(user_agent or "")[:240], _iso_utc(now), _iso_utc(expires)),
        )
        await db.commit()
    return raw_token


async def resolve_session_token(db_path: Path, raw_token: str) -> dict[str, Any] | None:
    tok = str(raw_token or "").strip()
    if not tok or not auth.TOKEN_RE.fullmatch(tok) or not db_path.exists():
        return None
    token_hash = _hash_token(tok)
    sig_info = _auth_db_sig(db_path)
    async with storage.connect(str(db_path)) as db:
        db.row_factory = _dict_row_factory()
        if not sig_info or _AUTH_TABLES_READY.get(sig_info[0]) != sig_info[1]:
            await ensure_auth_tables(db)
            sig_info = _auth_db_sig(db_path)
            if sig_info:
                _AUTH_TABLES_READY[sig_info[0]] = sig_info[1]
        query = """
            SELECT u.*, s.expires_at, s.revoked_at
            FROM auth_sessions s
            JOIN auth_users u ON u.id = s.user_id
            WHERE s.token_hash = ?
            LIMIT 1
            """
        try:
            cur = await db.execute(query, (token_hash,))
        except Exception:
            await ensure_auth_tables(db)
            cur = await db.execute(query, (token_hash,))
        row = await cur.fetchone()
        if not row or row["revoked_at"] or not row["is_active"]:
            return None
        exp = _parse_iso(str(row["expires_at"] or ""))
        if exp is None or exp <= _utc_now():
            return None
        return _public_user(row)


async def revoke_session_token(db_path: Path, raw_token: str) -> None:
    tok = str(raw_token or "").strip()
    if not tok or not db_path.exists():
        return
    async with storage.connect(str(db_path)) as db:
        await ensure_auth_tables(db)
        await db.execute(
            "UPDATE auth_sessions SET revoked_at = ? WHERE token_hash = ? AND revoked_at = ''",
            (_iso_utc(), _hash_token(tok)),
        )
        await db.commit()


def _extract_cookie(headers: dict[str, list[str]], name: str) -> str:
    for raw in headers.get("cookie", []):
        for part in raw.split(";"):
            k, sep, v = part.strip().partition("=")
            if sep and k.strip() == name:
                return v.strip().strip('"')
    return ""


def _extract_bearer(headers: dict[str, list[str]]) -> str:
    auth_vals = headers.get("authorization", [])
    if len(auth_vals) != 1:
        return ""
    scheme, _, token = auth_vals[0].partition(" ")
    if scheme.lower() != "bearer":
        return ""
    return token.strip()


def _is_https_request(headers: dict[str, list[str]], scope: dict[str, Any]) -> bool:
    proto = (headers.get("x-forwarded-proto", [""])[0] or "").split(",", 1)[0].strip().lower()
    return proto == "https" or scope.get("scheme") == "https"


def _cookie_header(token: str, *, secure: bool, max_age: int = SESSION_TTL_DAYS * 86400) -> str:
    parts = [
        f"{SESSION_COOKIE_NAME}={token}",
        "Path=/",
        "HttpOnly",
        "SameSite=Lax",
        f"Max-Age={max_age}",
    ]
    if secure:
        parts.append("Secure")
    return "; ".join(parts)


def collect_cloud_allowed_hosts(extra_hosts: tuple[str, ...] | list[str] | set[str] = ()) -> tuple[frozenset[str], bool]:
    """Build allowed cloud hostnames from environment; allow_any_host=True unless pinned."""
    explicit = (os.getenv("LEADGEN_ALLOWED_HOSTS") or os.getenv("SELLBIRD_ALLOWED_HOSTS", "")).strip()
    hosts: set[str] = {str(h).strip().lower() for h in extra_hosts if str(h).strip()}
    for env_key in (
        "PUBLIC_URL",
        "APP_URL",
        "RAILWAY_PUBLIC_DOMAIN",
        "RENDER_EXTERNAL_HOSTNAME",
        "COOLIFY_FQDN",
        "COOLIFY_URL",
        "VERCEL_URL",
    ):
        raw = os.getenv(env_key, "").strip()
        if not raw:
            continue
        if "://" in raw:
            parsed = urlparse(raw)
            if parsed.hostname:
                hosts.add(parsed.hostname.lower())
        else:
            for item in raw.split(","):
                h = auth.parse_host(item.strip())
                if h:
                    hosts.add(h)
    fly_app = os.getenv("FLY_APP_NAME", "").strip().lower()
    if fly_app:
        hosts.add(f"{fly_app}.fly.dev")

    if explicit:
        pinned = {h.strip().lower() for h in explicit.split(",") if h.strip()}
        if "*" in pinned:
            return frozenset(hosts | pinned), True
        return frozenset(hosts | pinned), False
    return frozenset(hosts), True


def is_cloud_public_path(method: str, path: str) -> bool:
    if method == "POST" and path in (
        "/api/webhooks/calcom",
        "/api/auth/login",
        "/api/auth/register",
        "/api/auth/logout",
        "/api/auth/forgot-password",
        "/api/auth/reset-password",
    ):
        return True
    if method not in ("GET", "HEAD"):
        return False
    if path in ("/", "/welcome", "/app", "/workspace", "/login", "/register", "/health", "/health/ready", "/favicon.ico", "/api/instance", "/api/auth/status"):
        return True
    if not path.startswith("/static/"):
        return False
    if path.rstrip("/").lower() == "/static/index.html":
        return False
    return all(seg not in ("", ".", "..") for seg in path[len("/static/"):].split("/"))


def _rbac_denial(user: dict[str, Any] | None, method: str, path: str) -> tuple[str, str] | None:
    """Return (code, message) when an authenticated Cloud user lacks route permission."""
    if user is None:
        return None
    role = str(user.get("role") or "member").strip().lower()
    if role == "admin":
        return None

    # Everyone signed in can read/update their own profile, sessions, password, and logout.
    if path in (
        "/api/auth/me",
        "/api/auth/change-password",
        "/api/auth/logout",
        "/api/auth/exchange",
        "/api/auth/sessions",
    ) or path.startswith("/api/auth/sessions/"):
        return None
    if path == "/api/auth/users" or path.startswith("/api/auth/users/") or path == "/api/auth/audit":
        return ("admin_required", "Administrator access required to manage workspace team members.")
    if path.startswith("/api/leadgen/logs") or path.startswith("/api/sellbird/logs"):
        return ("admin_required", "Administrator access required to view process logs.")

    is_write = method in auth._UNSAFE_METHODS
    if role == "viewer":
        if is_write:
            return ("forbidden", "Read-only viewer accounts cannot modify workspace records or run actions.")
        return None

    # Member role: workspace operator; restrict sensitive infra/credential/config mutations to admins.
    if not is_write or path == "/api/brain/models":
        return None
    admin_write_paths = (
        "/api/sending-mode",
        "/api/settings/env",
        "/api/settings/email-provider",
        "/api/settings/compliance",
        "/api/settings/test-reacher",
        "/api/settings/test-searxng",
        "/api/settings/test-lead-api",
        "/api/settings/test-instantly",
        "/api/settings/test-smtp",
        "/api/trulyinbox/connect",
        "/api/trulyinbox/other",
        "/api/company",
        "/api/company/research",
        "/api/company/from-brief",
        "/api/offer",
        "/api/offer/propose",
        "/api/integrations/test",
        "/api/outbox/test-send",
    )
    admin_write_prefixes = ("/api/brain/", "/api/inboxes/", "/api/leadgen/", "/api/sellbird/")
    if path in admin_write_paths or path.startswith(admin_write_prefixes):
        return (
            "admin_required",
            "Administrator access required for workspace settings, credentials, inboxes, or engine control.",
        )
    return None


class CloudGuard:
    """ASGI authentication & security middleware for cloud SaaS deployments."""

    def __init__(
        self,
        app,
        store: auth.TokenStore,
        agent_store: auth.TokenStore | None = None,
        db_path_getter: Callable[[], Path] | None = None,
        allowed_hosts: tuple[str, ...] | list[str] | set[str] | frozenset[str] = (),
        allow_any_host: bool = True,
    ):
        self.app = app
        self.store = store
        self.agent_store = agent_store
        self._db_path_getter = db_path_getter
        self.allowed_hosts = frozenset(str(h).strip().lower() for h in allowed_hosts if str(h).strip())
        self.allow_any_host = bool(allow_any_host)

    def _get_db_path(self) -> Path:
        if self._db_path_getter is not None:
            return Path(self._db_path_getter())
        return Path(current_home().db_path)

    async def _resolve_request_principal(
        self, headers: dict[str, list[str]]
    ) -> tuple[str | None, dict[str, Any] | None, str]:
        has_auth_header = bool(headers.get("authorization"))
        bearer = _extract_bearer(headers)
        cookie_tok = "" if has_auth_header else _extract_cookie(headers, SESSION_COOKIE_NAME)
        db_path = self._get_db_path()

        # 1. Explicit Authorization Bearer (never silently fall back to cookies when header is sent)
        if has_auth_header:
            if bearer:
                user = await resolve_session_token(db_path, bearer)
                if user is not None:
                    return "user", user, bearer
                try:
                    local_tok = self.store.peek() if hasattr(self.store, "peek") else self.store.get()
                except auth.TokenError:
                    local_tok = None
                if local_tok and hmac.compare_digest(bearer.encode("utf-8", "replace"), local_tok.encode("ascii")):
                    return "user", None, bearer
                if self.agent_store is not None:
                    try:
                        agent_tok = self.agent_store.peek()
                    except auth.TokenError:
                        agent_tok = None
                    if agent_tok and hmac.compare_digest(bearer.encode("utf-8", "replace"), agent_tok.encode("ascii")):
                        return "agent", None, bearer
            return None, None, ""

        # 2. Browser same-origin HttpOnly session cookie
        if cookie_tok:
            user = await resolve_session_token(db_path, cookie_tok)
            if user is not None:
                return "user", user, cookie_tok

        return None, None, ""

    async def __call__(self, scope, receive, send):
        if scope["type"] == "lifespan":
            return await self.app(scope, receive, send)
        if scope["type"] != "http":
            if scope["type"] == "websocket":
                await send({"type": "websocket.close", "code": 1008})
            return

        headers: dict[str, list[str]] = {}
        for k, v in scope.get("headers") or []:
            headers.setdefault(k.decode("latin-1").lower(), []).append(v.decode("latin-1"))

        async def send_secured(message):
            if message["type"] == "http.response.start":
                existing = [
                    (k, v)
                    for k, v in message.get("headers", [])
                    if k.lower() not in {h for h, _ in CLOUD_SECURITY_HEADERS}
                ]
                message = {**message, "headers": existing + CLOUD_SECURITY_HEADERS}
            await send(message)

        async def deny(status: int, code: str, message: str, extra=()):
            body = json.dumps({"error": code, "message": message}).encode()
            await send_secured({
                "type": "http.response.start",
                "status": status,
                "headers": [
                    (b"content-type", b"application/json"),
                    (b"content-length", str(len(body)).encode()),
                    *extra,
                ],
            })
            await send_secured({"type": "http.response.body", "body": body})

        method = scope.get("method", "GET").upper()
        path = scope.get("path", "")

        # 1. Host header check
        hosts = headers.get("host", [])
        host = auth.parse_host(hosts[0]) if len(hosts) == 1 else None
        if host is None:
            return await deny(400, "bad_host", "Malformed Host header.")
        if not self.allow_any_host:
            host_ok = host in self.allowed_hosts or auth.is_loopback(host)
            if not host_ok:
                return await deny(400, "bad_host", "Host not permitted by LEADGEN_ALLOWED_HOSTS.")
        host_header = hosts[0].lower()

        # 2. Reverse-proxy aware same-origin provenance check
        webhook = method == "POST" and path == "/api/webhooks/calcom"
        navigation = (
            method in ("GET", "HEAD")
            and path in ("/", "/welcome", "/app", "/workspace", "/login", "/register")
            and headers.get("sec-fetch-mode", [""])[0] == "navigate"
            and headers.get("sec-fetch-dest", [""])[0] == "document"
        )
        if not webhook:
            origins = headers.get("origin", [])
            allowed_origins: set[str] = set()
            if host_header:
                allowed_origins.update((f"http://{host_header}", f"https://{host_header}"))
            configured_hosts: set[str] = set(self.allowed_hosts)
            for env_key in (
                "PUBLIC_URL",
                "LEADGEN_PUBLIC_URL",
                "SELLBIRD_PUBLIC_URL",
                "COOLIFY_FQDN",
                "RAILWAY_PUBLIC_DOMAIN",
                "RENDER_EXTERNAL_HOSTNAME",
            ):
                raw_val = (os.getenv(env_key) or "").strip()
                if not raw_val:
                    continue
                for item in raw_val.split(","):
                    item = item.strip()
                    if not item:
                        continue
                    parsed = urlparse(item if "://" in item else f"https://{item}")
                    h = (parsed.netloc or "").strip().lower()
                    if h:
                        configured_hosts.add(h)
                        configured_hosts.add(h.split(":", 1)[0])
            fly_app = (os.getenv("FLY_APP_NAME") or "").strip().lower()
            if fly_app:
                configured_hosts.add(f"{fly_app}.fly.dev")
            for h in configured_hosts:
                allowed_origins.update((f"http://{h}", f"https://{h}"))

            # Accept X-Forwarded-Host when it matches a configured public host OR
            # when the direct peer connection came through a private/loopback reverse proxy.
            xf_raw = (headers.get("x-forwarded-host", [""])[0] or "").split(",", 1)[0].strip().lower()
            if xf_raw and re.fullmatch(r"[a-z0-9.\-:\[\]]+", xf_raw):
                xf_name = xf_raw.split(":", 1)[0]
                trusted_proxy = False
                if xf_raw in configured_hosts or xf_name in configured_hosts:
                    trusted_proxy = True
                elif self.allow_any_host:
                    client = scope.get("client")
                    peer_ip = str(client[0]) if isinstance(client, (tuple, list)) and client else ""
                    try:
                        addr = ipaddress.ip_address(peer_ip)
                        trusted_proxy = addr.is_loopback or addr.is_private
                    except ValueError:
                        trusted_proxy = False
                if trusted_proxy:
                    if _is_https_request(headers, scope):
                        allowed_origins.add(f"https://{xf_raw}")
                    else:
                        allowed_origins.update((f"http://{xf_raw}", f"https://{xf_raw}"))

            if origins and (len(origins) != 1 or origins[0].lower() not in allowed_origins):
                if not navigation:
                    return await deny(403, "cross_origin", "Cross-origin requests are refused.")
            site = headers.get("sec-fetch-site", [])
            if site and site[0].lower() not in ("same-origin", "none") and not navigation:
                return await deny(403, "cross_origin", "Cross-site requests are refused.")

        principal, user, session_tok = await self._resolve_request_principal(headers)
        scope.setdefault("state", {})["principal"] = principal
        scope["state"]["user"] = user
        scope["state"]["session_token"] = session_tok
        scope["state"]["cloud_mode"] = True

        if is_cloud_public_path(method, path):
            return await self.app(scope, receive, send_secured)

        if principal is None:
            return await deny(
                401,
                "unauthorized",
                "Sign in at /login to access the LeadGen workspace.",
                extra=[(b"www-authenticate", b'Bearer realm="leadgen"')],
            )

        rbac_err = _rbac_denial(user, method, path)
        if rbac_err is not None:
            return await deny(403, rbac_err[0], rbac_err[1])

        if method in auth._UNSAFE_METHODS:
            length = headers.get("content-length", ["0"])[0].strip()
            has_body = bool(headers.get("transfer-encoding")) or length not in ("", "0")
            if has_body and not auth._is_json(headers.get("content-type", [""])[0]):
                return await deny(
                    415,
                    "unsupported_media_type",
                    "Request bodies must be application/json.",
                )

        return await self.app(scope, receive, send_secured)


def _client_ip(request: Request) -> str:
    peer = request.client.host if request.client else ""
    try:
        addr = ipaddress.ip_address(peer)
        trusted = addr.is_loopback or addr.is_private
    except ValueError:
        trusted = False
    if trusted:
        fwd = request.headers.get("x-forwarded-for", "").split(",", 1)[0].strip()
        if fwd:
            return fwd
    return peer or "unknown"


def _render_html_asset(web_dir: Path, filename: str) -> HTMLResponse:
    html = (web_dir / filename).read_text(encoding="utf-8")
    for asset in ("auth.js", "app.css", "app.js"):
        asset_path = web_dir / asset
        if asset_path.is_file():
            ver = int(asset_path.stat().st_mtime_ns)
            html = re.sub(rf'/static/{re.escape(asset)}(?:\?v=[^"]*)?"', f'/static/{asset}?v={ver}"', html)
    return HTMLResponse(html, headers={"Cache-Control": "no-store"})


def build_cloud_router(
    *,
    web_dir: Path,
    db_path_getter: Callable[[], Path],
) -> APIRouter:
    """Create the cloud landing, healthcheck, and user authentication router."""
    router = APIRouter()

    def _is_https(request: Request) -> bool:
        proto = (request.headers.get("x-forwarded-proto") or "").split(",", 1)[0].strip().lower()
        return proto == "https" or request.url.scheme == "https"

    def _is_authed(request: Request) -> bool:
        return bool(getattr(request.state, "principal", None))

    @router.get("/health")
    async def cloud_health():
        return {"ok": True, "mode": "cloud"}

    @router.get("/health/ready")
    async def cloud_health_ready():
        db_path = db_path_getter()
        try:
            db_path.parent.mkdir(parents=True, exist_ok=True)
            async with storage.connect(str(db_path)) as db:
                await db.execute("SELECT 1")
            return {"ok": True, "mode": "cloud", "db": "ok"}
        except Exception as exc:
            return JSONResponse({"ok": False, "mode": "cloud", "db": str(exc)}, status_code=503)

    @router.get("/favicon.ico", include_in_schema=False)
    async def cloud_favicon():
        ico = web_dir / "favicon.png"
        if ico.is_file():
            return FileResponse(ico, media_type="image/png", headers={"Cache-Control": "public, max-age=86400"})
        return HTMLResponse("", status_code=204)

    @router.get("/", response_class=HTMLResponse)
    async def cloud_root(request: Request):
        wants_login = request.query_params.get("login") == "1"
        wants_app = (
            request.query_params.get("app") == "1"
            or request.query_params.get("workspace") == "1"
        )
        if wants_login:
            return RedirectResponse(url="/login", status_code=302)
        if _is_authed(request):
            return _render_html_asset(web_dir, "index.html")
        if wants_app:
            return RedirectResponse(url="/login", status_code=302)
        return _render_html_asset(web_dir, "welcome.html")

    @router.get("/welcome", response_class=HTMLResponse)
    async def cloud_welcome():
        return _render_html_asset(web_dir, "welcome.html")

    @router.get("/login", response_class=HTMLResponse)
    @router.get("/register", response_class=HTMLResponse)
    async def cloud_login_entry():
        return _render_html_asset(web_dir, "login.html")

    @router.get("/app", response_class=HTMLResponse)
    @router.get("/workspace", response_class=HTMLResponse)
    async def cloud_workspace_entry(request: Request):
        if _is_authed(request):
            return _render_html_asset(web_dir, "index.html")
        return RedirectResponse(url="/login", status_code=302)

    @router.get("/api/auth/status")
    async def auth_status(request: Request):
        db_path = db_path_getter()
        total = await count_users(db_path)
        user = getattr(request.state, "user", None)
        principal = getattr(request.state, "principal", None)
        allow_signup = _allow_signup_flag() or total == 0
        return {
            "mode": "cloud",
            "authenticated": bool(principal),
            "principal": principal or "",
            "user": user,
            "permissions": _role_permissions(user) if principal else {"can_admin": False, "can_edit": False},
            "has_users": total > 0,
            "allow_signup": allow_signup,
        }

    @router.post("/api/auth/exchange")
    async def auth_exchange(request: Request):
        user = getattr(request.state, "user", None)
        tok = getattr(request.state, "session_token", "")
        if not user or not tok:
            return JSONResponse({"success": False, "message": "Not signed in."}, status_code=401)
        return {"success": True, "token": tok, "user": user}

    @router.post("/api/auth/register")
    async def auth_register(request: Request):
        try:
            body = await request.json()
        except Exception:
            return JSONResponse({"success": False, "message": "Invalid JSON body."}, status_code=400)
        if not isinstance(body, dict):
            return JSONResponse({"success": False, "message": "Invalid JSON body."}, status_code=400)

        email = _normalize_email(body.get("email", ""))
        password = str(body.get("password") or "")
        name = str(body.get("name") or "").strip()
        ip = _client_ip(request)
        if not _check_rate_limit(ip, email):
            return JSONResponse(
                {"success": False, "message": "Too many attempts. Wait 5 minutes and try again."},
                status_code=429,
                headers={"Retry-After": "300"},
            )

        db_path = db_path_getter()
        try:
            user = await create_user(
                db_path,
                email=email,
                password=password,
                name=name,
                enforce_signup_policy=True,
                allow_signup=_allow_signup_flag(),
            )
        except PermissionError as exc:
            _record_failed_attempt(ip, email)
            return JSONResponse({"success": False, "message": str(exc)}, status_code=403)
        except ValueError as exc:
            _record_failed_attempt(ip, email)
            status = 409 if "already exists" in str(exc).lower() else 400
            return JSONResponse({"success": False, "message": str(exc)}, status_code=status)

        _clear_failed_attempts(ip, email)
        tok = await create_session(db_path, user_id=user["id"], user_agent=request.headers.get("user-agent", ""))
        await _record_audit_event(db_path, actor_email=user["email"], action="user_registered", target=user["role"], ip=ip)
        resp = JSONResponse({"success": True, "token": tok, "user": user}, status_code=201)
        resp.headers["Set-Cookie"] = _cookie_header(tok, secure=_is_https(request))
        return resp

    @router.post("/api/auth/login")
    async def auth_login(request: Request):
        try:
            body = await request.json()
        except Exception:
            return JSONResponse({"success": False, "message": "Invalid JSON body."}, status_code=400)
        if not isinstance(body, dict):
            return JSONResponse({"success": False, "message": "Invalid JSON body."}, status_code=400)

        email = _normalize_email(body.get("email", ""))
        password = str(body.get("password") or "")
        ip = _client_ip(request)
        if not _check_rate_limit(ip, email):
            return JSONResponse(
                {"success": False, "message": "Too many failed sign-in attempts. Wait 5 minutes."},
                status_code=429,
                headers={"Retry-After": "300"},
            )

        db_path = db_path_getter()
        user = await authenticate_user(db_path, email=email, password=password)
        if user is None:
            _record_failed_attempt(ip, email)
            return JSONResponse(
                {"success": False, "message": "Invalid email or password."},
                status_code=401,
            )

        _clear_failed_attempts(ip, email)
        tok = await create_session(db_path, user_id=user["id"], user_agent=request.headers.get("user-agent", ""))
        await _record_audit_event(db_path, actor_email=user["email"], action="user_login", ip=ip)
        resp = JSONResponse({"success": True, "token": tok, "user": user})
        resp.headers["Set-Cookie"] = _cookie_header(tok, secure=_is_https(request))
        return resp

    @router.post("/api/auth/logout")
    async def auth_logout(request: Request):
        tok = getattr(request.state, "session_token", "") or _extract_bearer(
            {k.lower(): [v] for k, v in request.headers.items()}
        ) or request.cookies.get(SESSION_COOKIE_NAME, "")
        if tok:
            await revoke_session_token(db_path_getter(), tok)
        resp = JSONResponse({"success": True})
        resp.headers["Set-Cookie"] = _cookie_header("", secure=_is_https(request), max_age=0)
        return resp

    @router.get("/api/auth/me")
    async def auth_me(request: Request):
        user = getattr(request.state, "user", None)
        if not user:
            return JSONResponse({"success": False, "message": "Session user unavailable."}, status_code=401)
        return {"success": True, "user": user, "permissions": _role_permissions(user)}

    @router.patch("/api/auth/me")
    async def auth_update_me(request: Request):
        user = getattr(request.state, "user", None)
        if not user:
            return JSONResponse({"success": False, "message": "Session user unavailable."}, status_code=401)
        try:
            body = await request.json()
        except Exception:
            return JSONResponse({"success": False, "message": "Invalid JSON body."}, status_code=400)
        if not isinstance(body, dict):
            return JSONResponse({"success": False, "message": "Request body must be an object."}, status_code=400)
        new_name = str(body.get("name") or "").strip()[:80]
        if not new_name:
            return JSONResponse({"success": False, "message": "Display name is required."}, status_code=400)
        db_path = db_path_getter()
        async with storage.connect(str(db_path)) as db:
            db.row_factory = _dict_row_factory()
            await ensure_auth_tables(db)
            await db.execute("UPDATE auth_users SET name = ? WHERE id = ?", (new_name, user["id"]))
            await db.commit()
            cur = await db.execute(
                "SELECT id, email, name, role, is_active, created_at, last_login_at FROM auth_users WHERE id = ?",
                (user["id"],),
            )
            updated = await cur.fetchone()
        if not updated:
            return JSONResponse({"success": False, "message": "User not found."}, status_code=404)
        pub = _public_user(updated)
        return {"success": True, "user": pub, "permissions": _role_permissions(pub)}

    @router.get("/api/auth/sessions")
    async def auth_list_sessions(request: Request):
        user = getattr(request.state, "user", None)
        if not user:
            return JSONResponse({"success": False, "message": "Session user unavailable."}, status_code=401)
        cur_tok = getattr(request.state, "session_token", "") or ""
        cur_hash = _hash_token(cur_tok) if cur_tok else ""
        now_iso = _iso_utc()
        db_path = db_path_getter()
        if not db_path.exists():
            return {"sessions": []}
        async with storage.connect(str(db_path)) as db:
            db.row_factory = _dict_row_factory()
            await ensure_auth_tables(db)
            cur = await db.execute(
                "SELECT id, token_hash, user_agent, created_at, expires_at "
                "FROM auth_sessions WHERE user_id = ? AND revoked_at = '' AND expires_at > ? "
                "ORDER BY created_at DESC LIMIT 50",
                (user["id"], now_iso),
            )
            rows = await cur.fetchall()
        return {
            "sessions": [
                {
                    "id": str(r["id"]),
                    "user_agent": str(r["user_agent"] or ""),
                    "created_at": str(r["created_at"] or ""),
                    "expires_at": str(r["expires_at"] or ""),
                    "is_current": bool(cur_hash and str(r["token_hash"]) == cur_hash),
                }
                for r in rows
            ]
        }

    @router.delete("/api/auth/sessions/{session_id}")
    async def auth_revoke_session(session_id: str, request: Request):
        user = getattr(request.state, "user", None)
        if not user:
            return JSONResponse({"success": False, "message": "Session user unavailable."}, status_code=401)
        cur_tok = getattr(request.state, "session_token", "") or ""
        cur_hash = _hash_token(cur_tok) if cur_tok else ""
        db_path = db_path_getter()
        if not db_path.exists():
            return JSONResponse({"success": False, "message": "Session not found."}, status_code=404)
        async with storage.connect(str(db_path)) as db:
            await ensure_auth_tables(db)
            if session_id == "others":
                cur = await db.execute(
                    "UPDATE auth_sessions SET revoked_at = ? "
                    "WHERE user_id = ? AND revoked_at = '' AND token_hash != ?",
                    (_iso_utc(), user["id"], cur_hash),
                )
                await db.commit()
                await _record_audit_event(db_path, actor_email=user["email"], action="sessions_revoked_others", ip=_client_ip(request))
                return {"success": True, "revoked": int(cur.rowcount or 0)}
            cur = await db.execute(
                "UPDATE auth_sessions SET revoked_at = ? WHERE id = ? AND user_id = ? AND revoked_at = ''",
                (_iso_utc(), session_id, user["id"]),
            )
            await db.commit()
            if cur.rowcount == 0:
                return JSONResponse({"success": False, "message": "Session not found."}, status_code=404)
        await _record_audit_event(db_path, actor_email=user["email"], action="session_revoked", target=session_id, ip=_client_ip(request))
        return {"success": True, "revoked": 1}

    @router.post("/api/auth/change-password")
    async def auth_change_password(request: Request):
        user = getattr(request.state, "user", None)
        if not user:
            return JSONResponse({"success": False, "message": "Sign in with an account first."}, status_code=401)
        ip = _client_ip(request)
        if not _check_rate_limit(ip, user["email"]):
            return JSONResponse(
                {"success": False, "message": "Too many failed password checks. Wait 5 minutes."},
                status_code=429,
                headers={"Retry-After": "300"},
            )
        try:
            body = await request.json()
        except Exception:
            return JSONResponse({"success": False, "message": "Invalid JSON body."}, status_code=400)
        current_pw = str((body or {}).get("current_password") or "")
        new_pw = str((body or {}).get("new_password") or "")
        if len(new_pw) < 8:
            return JSONResponse({"success": False, "message": "New password must be at least 8 characters."}, status_code=400)
        db_path = db_path_getter()
        verified = await authenticate_user(db_path, email=user["email"], password=current_pw)
        if not verified:
            _record_failed_attempt(ip, user["email"])
            return JSONResponse({"success": False, "message": "Current password is incorrect."}, status_code=403)
        _clear_failed_attempts(ip, user["email"])
        async with storage.connect(str(db_path)) as db:
            await ensure_auth_tables(db)
            await db.execute(
                "UPDATE auth_users SET password_hash = ? WHERE id = ?",
                (hash_password(new_pw), user["id"]),
            )
            await db.execute(
                "UPDATE auth_sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at = ''",
                (_iso_utc(), user["id"]),
            )
            await db.commit()
        new_tok = await create_session(db_path, user_id=user["id"], user_agent=request.headers.get("user-agent", ""))
        await _record_audit_event(db_path, actor_email=user["email"], action="password_changed", ip=ip)
        resp = JSONResponse({"success": True, "token": new_tok})
        resp.headers["Set-Cookie"] = _cookie_header(new_tok, secure=_is_https(request))
        return resp

    @router.get("/api/auth/users")
    async def auth_list_users(request: Request):
        user = getattr(request.state, "user", None)
        if not user or user.get("role") != "admin":
            return JSONResponse({"success": False, "message": "Admin access required."}, status_code=403)
        db_path = db_path_getter()
        if not db_path.exists():
            return {"users": []}
        async with storage.connect(str(db_path)) as db:
            db.row_factory = _dict_row_factory()
            await ensure_auth_tables(db)
            cur = await db.execute(
                "SELECT id, email, name, role, is_active, created_at, last_login_at FROM auth_users ORDER BY created_at ASC"
            )
            rows = await cur.fetchall()
            return {"users": [_public_user(r) for r in rows]}

    @router.post("/api/auth/users")
    async def auth_create_team_user(request: Request):
        user = getattr(request.state, "user", None)
        if not user or user.get("role") != "admin":
            return JSONResponse({"success": False, "message": "Admin access required."}, status_code=403)
        try:
            body = await request.json()
        except Exception:
            return JSONResponse({"success": False, "message": "Invalid JSON body."}, status_code=400)
        if not isinstance(body, dict):
            return JSONResponse({"success": False, "message": "Invalid JSON body."}, status_code=400)
        try:
            created = await create_user(
                db_path_getter(),
                email=str(body.get("email") or ""),
                password=str(body.get("password") or ""),
                name=str(body.get("name") or ""),
                role=str(body.get("role") or "member"),
            )
        except ValueError as exc:
            status = 409 if "already exists" in str(exc).lower() else 400
            return JSONResponse({"success": False, "message": str(exc)}, status_code=status)
        await _record_audit_event(
            db_path_getter(), actor_email=user["email"], action="team_member_created",
            target=created["email"], detail=f"role={created['role']}", ip=_client_ip(request),
        )
        return JSONResponse({"success": True, "user": created}, status_code=201)

    @router.patch("/api/auth/users/{target_user_id}")
    async def auth_update_user(target_user_id: str, request: Request):
        user = getattr(request.state, "user", None)
        if not user or user.get("role") != "admin":
            return JSONResponse({"success": False, "message": "Admin access required."}, status_code=403)
        try:
            body = await request.json()
        except Exception:
            return JSONResponse({"success": False, "message": "Invalid JSON body."}, status_code=400)
        if not isinstance(body, dict) or not body:
            return JSONResponse({"success": False, "message": "Update fields required."}, status_code=400)

        db_path = db_path_getter()
        if not db_path.exists():
            return JSONResponse({"success": False, "message": "User not found."}, status_code=404)

        async with storage.connect(str(db_path)) as db:
            db.row_factory = _dict_row_factory()
            await ensure_auth_tables(db)
            await db.execute("BEGIN IMMEDIATE")
            try:
                cur = await db.execute("SELECT * FROM auth_users WHERE id = ?", (target_user_id,))
                target = await cur.fetchone()
                if not target:
                    await db.rollback()
                    return JSONResponse({"success": False, "message": "User not found."}, status_code=404)

                updates: dict[str, Any] = {}
                revoke_sessions = False

                if "name" in body and body.get("name") is not None:
                    nm = str(body.get("name") or "").strip()[:80]
                    if nm:
                        updates["name"] = nm

                if "role" in body and body.get("role") is not None:
                    new_role = str(body.get("role") or "").strip().lower()
                    if new_role not in VALID_ROLES:
                        await db.rollback()
                        return JSONResponse({"success": False, "message": "Role must be admin, member, or viewer."}, status_code=400)
                    if target_user_id == user["id"] and new_role != "admin":
                        await db.rollback()
                        return JSONResponse({"success": False, "message": "You cannot demote your own admin role."}, status_code=400)
                    updates["role"] = new_role

                if "is_active" in body and body.get("is_active") is not None:
                    active_val = 1 if bool(body.get("is_active")) else 0
                    if target_user_id == user["id"] and active_val == 0:
                        await db.rollback()
                        return JSONResponse({"success": False, "message": "You cannot deactivate your own active admin account."}, status_code=400)
                    updates["is_active"] = active_val
                    if active_val == 0:
                        revoke_sessions = True

                new_pw = body.get("new_password")
                if new_pw is not None and str(new_pw) != "":
                    pw_str = str(new_pw)
                    if len(pw_str) < 8:
                        await db.rollback()
                        return JSONResponse({"success": False, "message": "Password must be at least 8 characters."}, status_code=400)
                    updates["password_hash"] = hash_password(pw_str)
                    revoke_sessions = True

                # Ensure at least one active admin remains
                final_role = updates.get("role", target["role"])
                final_active = updates.get("is_active", target["is_active"])
                if target["role"] == "admin" and target["is_active"] and (final_role != "admin" or not final_active):
                    acur = await db.execute(
                        "SELECT COUNT(*) AS cnt FROM auth_users WHERE role = 'admin' AND is_active = 1 AND id != ?",
                        (target_user_id,),
                    )
                    if int((await acur.fetchone())["cnt"] or 0) == 0:
                        await db.rollback()
                        return JSONResponse({"success": False, "message": "Cannot remove or demote the last active admin."}, status_code=400)

                if updates:
                    set_sql = ", ".join(f"{k} = ?" for k in updates)
                    await db.execute(f"UPDATE auth_users SET {set_sql} WHERE id = ?", (*updates.values(), target_user_id))
                if revoke_sessions:
                    await db.execute(
                        "UPDATE auth_sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at = ''",
                        (_iso_utc(), target_user_id),
                    )
                cur2 = await db.execute(
                    "SELECT id, email, name, role, is_active, created_at, last_login_at FROM auth_users WHERE id = ?",
                    (target_user_id,),
                )
                updated_row = await cur2.fetchone()
                await db.commit()
            except Exception:
                await db.rollback()
                raise
        pub = _public_user(updated_row)
        await _record_audit_event(
            db_path, actor_email=user["email"], action="team_member_updated",
            target=pub["email"], detail=",".join(sorted(updates.keys())), ip=_client_ip(request),
        )
        return {"success": True, "user": pub}

    @router.delete("/api/auth/users/{target_user_id}")
    async def auth_delete_user(target_user_id: str, request: Request):
        user = getattr(request.state, "user", None)
        if not user or user.get("role") != "admin":
            return JSONResponse({"success": False, "message": "Admin access required."}, status_code=403)
        if target_user_id == user["id"]:
            return JSONResponse({"success": False, "message": "You cannot remove your own active admin account."}, status_code=400)
        db_path = db_path_getter()
        if not db_path.exists():
            return JSONResponse({"success": False, "message": "User not found."}, status_code=404)
        async with storage.connect(str(db_path)) as db:
            db.row_factory = _dict_row_factory()
            await ensure_auth_tables(db)
            cur_t = await db.execute("SELECT role, is_active FROM auth_users WHERE id = ?", (target_user_id,))
            target = await cur_t.fetchone()
            if not target:
                return JSONResponse({"success": False, "message": "User not found."}, status_code=404)
            if target["role"] == "admin" and target["is_active"]:
                acur = await db.execute(
                    "SELECT COUNT(*) AS cnt FROM auth_users WHERE role = 'admin' AND is_active = 1 AND id != ?",
                    (target_user_id,),
                )
                if int((await acur.fetchone())["cnt"] or 0) == 0:
                    return JSONResponse({"success": False, "message": "Cannot delete the last active admin."}, status_code=400)
            cur = await db.execute("DELETE FROM auth_users WHERE id = ?", (target_user_id,))
            await db.execute(
                "UPDATE auth_sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at = ''",
                (_iso_utc(), target_user_id),
            )
            await db.commit()
            if cur.rowcount == 0:
                return JSONResponse({"success": False, "message": "User not found."}, status_code=404)
        await _record_audit_event(
            db_path, actor_email=user["email"], action="team_member_removed", target=target_user_id, ip=_client_ip(request),
        )
        return {"success": True, "deleted": target_user_id}

    async def _issue_reset_token(db_path: Path, user_id: str, ttl_minutes: int = 30) -> tuple[str, str]:
        raw_tok = secrets.token_urlsafe(32)
        tok_hash = _hash_token(raw_tok)
        now = _utc_now()
        expires = _iso_utc(now + timedelta(minutes=ttl_minutes))
        async with storage.connect(str(db_path)) as db:
            await ensure_auth_tables(db)
            await db.execute(
                "UPDATE auth_password_resets SET used_at = ? WHERE user_id = ? AND used_at = ''",
                (_iso_utc(now), user_id),
            )
            await db.execute(
                "INSERT INTO auth_password_resets (id, user_id, token_hash, created_at, expires_at, used_at) "
                "VALUES (?, ?, ?, ?, ?, '')",
                (secrets.token_hex(8), user_id, tok_hash, _iso_utc(now), expires),
            )
            await db.commit()
        return raw_tok, expires

    @router.post("/api/auth/users/{target_user_id}/reset-link")
    async def auth_create_user_reset_link(target_user_id: str, request: Request):
        user = getattr(request.state, "user", None)
        if not user or user.get("role") != "admin":
            return JSONResponse({"success": False, "message": "Admin access required."}, status_code=403)
        db_path = db_path_getter()
        if not db_path.exists():
            return JSONResponse({"success": False, "message": "User not found."}, status_code=404)
        async with storage.connect(str(db_path)) as db:
            db.row_factory = _dict_row_factory()
            await ensure_auth_tables(db)
            cur = await db.execute("SELECT id, email, name, is_active FROM auth_users WHERE id = ?", (target_user_id,))
            target = await cur.fetchone()
        if not target:
            return JSONResponse({"success": False, "message": "User not found."}, status_code=404)
        raw_tok, expires = await _issue_reset_token(db_path, str(target["id"]), ttl_minutes=30)
        reset_path = f"/login?reset_token={raw_tok}"
        await _record_audit_event(
            db_path, actor_email=user["email"], action="reset_link_issued", target=str(target["email"]), ip=_client_ip(request),
        )
        return {
            "success": True,
            "reset_url": reset_path,
            "token": raw_tok,
            "expires_at": expires,
            "email": str(target["email"]),
        }

    @router.post("/api/auth/forgot-password")
    async def auth_forgot_password(request: Request):
        try:
            body = await request.json()
        except Exception:
            return JSONResponse({"success": False, "message": "Invalid JSON body."}, status_code=400)
        email = _normalize_email((body or {}).get("email", ""))
        if not email or not _EMAIL_RE.match(email):
            return JSONResponse({"success": False, "message": "Enter a valid work email address."}, status_code=400)
        ip = _client_ip(request)
        if not _check_rate_limit(ip, email):
            return JSONResponse(
                {"success": False, "message": "Too many reset requests. Wait 5 minutes."},
                status_code=429,
                headers={"Retry-After": "300"},
            )
        _record_failed_attempt(ip, email)
        db_path = db_path_getter()
        delivered = False
        if db_path.exists():
            async with storage.connect(str(db_path)) as db:
                db.row_factory = _dict_row_factory()
                await ensure_auth_tables(db)
                cur = await db.execute("SELECT id, email, name, is_active FROM auth_users WHERE email = ? LIMIT 1", (email,))
                target = await cur.fetchone()
            if target and target["is_active"]:
                raw_tok, _ = await _issue_reset_token(db_path, str(target["id"]), ttl_minutes=30)
                origin = (request.headers.get("origin") or "").strip().rstrip("/")
                if not origin:
                    host = (request.headers.get("x-forwarded-host") or request.headers.get("host") or "").strip()
                    proto = (request.headers.get("x-forwarded-proto") or "https").strip()
                    origin = f"{proto}://{host}" if host else ""
                reset_link = f"{origin}/login?reset_token={raw_tok}" if origin else f"/login?reset_token={raw_tok}"
                try:
                    from sellbird import dashboard as _dash
                    from sellbird.config import load_env
                    from sellbird.integrations.mail_provider import NATIVE_PROVIDERS, get_mail_provider
                    cfg = _dash._load_active_sellbird_config()
                    env = load_env()
                    prov = (getattr(getattr(getattr(cfg, "channels", None), "email", None), "provider", "") or "").strip().lower()
                    if prov in NATIVE_PROVIDERS:
                        mailer = get_mail_provider(cfg, env)
                        if mailer and mailer.is_configured():
                            await mailer.send(
                                to=str(target["email"]),
                                subject="LeadGen Password Reset",
                                body=(
                                    f"Hi {target['name']},\n\n"
                                    f"Use this single-use link (expires in 30 minutes) to set a new LeadGen password:\n"
                                    f"{reset_link}\n\n"
                                    "If you did not request this, you can safely ignore this email."
                                ),
                            )
                            delivered = True
                except Exception:
                    delivered = False
                await _record_audit_event(
                    db_path, actor_email=email, action="password_reset_requested",
                    detail=("email_sent" if delivered else "ask_admin_for_link"), ip=ip,
                )
        return {
            "success": True,
            "email_sent": delivered,
            "message": (
                "If an active account exists, a password reset email has been sent."
                if delivered
                else "Request recorded. If workspace email is not configured yet, ask an admin under Settings → Team Access for a one-time reset link."
            ),
        }

    @router.post("/api/auth/reset-password")
    async def auth_reset_password(request: Request):
        try:
            body = await request.json()
        except Exception:
            return JSONResponse({"success": False, "message": "Invalid JSON body."}, status_code=400)
        token = str((body or {}).get("token") or "").strip()
        new_pw = str((body or {}).get("new_password") or "")
        ip = _client_ip(request)
        if not token:
            return JSONResponse({"success": False, "message": "Reset token is required."}, status_code=400)
        if len(new_pw) < 8 or len(new_pw) > 256:
            return JSONResponse({"success": False, "message": "New password must be 8–256 characters."}, status_code=400)
        if not _check_rate_limit(ip, "__reset__"):
            return JSONResponse(
                {"success": False, "message": "Too many reset attempts. Wait 5 minutes."},
                status_code=429,
                headers={"Retry-After": "300"},
            )
        db_path = db_path_getter()
        if not db_path.exists():
            return JSONResponse({"success": False, "message": "Invalid or expired reset token."}, status_code=400)
        tok_hash = _hash_token(token)
        now = _utc_now()
        now_iso = _iso_utc(now)
        async with storage.connect(str(db_path)) as db:
            db.row_factory = _dict_row_factory()
            await ensure_auth_tables(db)
            cur = await db.execute(
                "SELECT r.id AS reset_id, r.expires_at, r.used_at, u.* "
                "FROM auth_password_resets r JOIN auth_users u ON u.id = r.user_id "
                "WHERE r.token_hash = ? LIMIT 1",
                (tok_hash,),
            )
            row = await cur.fetchone()
            exp = _parse_iso(str(row["expires_at"] or "")) if row else None
            if not row or row["used_at"] or not row["is_active"] or exp is None or exp <= now:
                _record_failed_attempt(ip, "__reset__")
                return JSONResponse({"success": False, "message": "Invalid or expired reset token."}, status_code=400)
            await db.execute("UPDATE auth_users SET password_hash = ? WHERE id = ?", (hash_password(new_pw), row["id"]))
            await db.execute("UPDATE auth_password_resets SET used_at = ? WHERE id = ?", (now_iso, row["reset_id"]))
            await db.execute(
                "UPDATE auth_sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at = ''",
                (now_iso, row["id"]),
            )
            await db.commit()
            pub_user = _public_user(row)
        _clear_failed_attempts(ip, "__reset__")
        session_tok = await create_session(
            db_path, user_id=pub_user["id"], user_agent=request.headers.get("user-agent", ""),
        )
        await _record_audit_event(db_path, actor_email=pub_user["email"], action="password_reset_completed", ip=ip)
        resp = JSONResponse({"success": True, "token": session_tok, "user": pub_user})
        resp.headers["Set-Cookie"] = _cookie_header(session_tok, secure=_is_https(request))
        return resp

    @router.get("/api/auth/audit")
    async def auth_audit_log(request: Request):
        user = getattr(request.state, "user", None)
        if not user or user.get("role") != "admin":
            return JSONResponse({"success": False, "message": "Admin access required."}, status_code=403)
        db_path = db_path_getter()
        if not db_path.exists():
            return {"events": []}
        async with storage.connect(str(db_path)) as db:
            db.row_factory = _dict_row_factory()
            await ensure_auth_tables(db)
            cur = await db.execute(
                "SELECT id, actor_email, action, target, detail, ip, created_at "
                "FROM auth_audit_events ORDER BY created_at DESC LIMIT 50"
            )
            rows = [dict(r) for r in await cur.fetchall()]
        return {"events": rows}

    return router
