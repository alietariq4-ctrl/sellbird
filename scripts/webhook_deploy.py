"""Zero-dependency GitHub webhook listener that auto-deploys main via deploy_vps.sh.

Verify HMAC-SHA256 signatures from GitHub before running a deploy. Refuses to
run unsigned or without GITHUB_WEBHOOK_SECRET configured.
"""

from __future__ import annotations

import hashlib
import hmac
import json
import os
import subprocess
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

_DEPLOY_LOCK = threading.Lock()


def verify_github_signature(secret: str, body: bytes, header_sig: str) -> bool:
    """Return True when X-Hub-Signature-256 matches HMAC-SHA256(secret, body)."""
    if not secret or not header_sig or not header_sig.startswith("sha256="):
        return False
    expected = "sha256=" + hmac.new(secret.encode("utf-8"), body, hashlib.sha256).hexdigest()
    return hmac.compare_digest(expected, header_sig.strip())


def run_deploy_script(app_dir: Path, branch: str) -> int:
    script = app_dir / "scripts" / "deploy_vps.sh"
    env = {**os.environ, "APP_DIR": str(app_dir), "DEPLOY_BRANCH": branch}
    proc = subprocess.run(["bash", str(script)], cwd=str(app_dir), env=env)
    return int(proc.returncode)


class WebhookHandler(BaseHTTPRequestHandler):
    app_dir: Path = Path("/opt/leadgen")
    branch: str = "main"
    secret: str = ""

    def log_message(self, fmt: str, *args) -> None:
        sys.stderr.write("[webhook] " + (fmt % args) + "\n")

    def _send_json(self, code: int, payload: dict) -> None:
        raw = json.dumps(payload).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def do_GET(self) -> None:
        if self.path == "/health":
            self._send_json(200, {"ok": True, "service": "leadgen-webhook"})
            return
        self._send_json(404, {"error": "not_found"})

    def do_POST(self) -> None:
        if self.path not in ("/deploy", "/webhook"):
            self._send_json(404, {"error": "not_found"})
            return
        secret = self.secret or os.getenv("GITHUB_WEBHOOK_SECRET", "").strip()
        if not secret:
            self._send_json(503, {"error": "missing_secret"})
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            length = 0
        if length <= 0 or length > 2_000_000:
            self._send_json(400, {"error": "bad_content_length"})
            return
        body = self.rfile.read(length)
        sig = self.headers.get("X-Hub-Signature-256", "")
        if not verify_github_signature(secret, body, sig):
            self._send_json(403, {"error": "invalid_signature"})
            return
        event = (self.headers.get("X-GitHub-Event") or "").strip().lower()
        if event == "ping":
            self._send_json(200, {"ok": True, "event": "ping"})
            return
        if event and event != "push":
            self._send_json(202, {"ok": True, "ignored_event": event})
            return
        try:
            payload = json.loads(body.decode("utf-8"))
        except Exception:
            self._send_json(400, {"error": "invalid_json"})
            return
        ref = str(payload.get("ref") or "")
        if ref and ref != f"refs/heads/{self.branch}":
            self._send_json(202, {"ok": True, "ignored_ref": ref})
            return

        if not _DEPLOY_LOCK.acquire(blocking=False):
            self._send_json(202, {"ok": True, "status": "deploy_already_in_progress"})
            return

        def _bg():
            try:
                rc = run_deploy_script(self.app_dir, self.branch)
                sys.stderr.write(f"[webhook] deploy finished rc={rc}\n")
            finally:
                _DEPLOY_LOCK.release()

        threading.Thread(target=_bg, daemon=True).start()
        self._send_json(202, {"ok": True, "status": "deploy_started", "branch": self.branch})


def main() -> None:
    bind = os.getenv("WEBHOOK_BIND", "127.0.0.1")
    port = int(os.getenv("WEBHOOK_PORT", "9000"))
    WebhookHandler.app_dir = Path(os.getenv("APP_DIR", str(Path(__file__).resolve().parent.parent))).resolve()
    WebhookHandler.branch = os.getenv("DEPLOY_BRANCH", "main").strip() or "main"
    WebhookHandler.secret = os.getenv("GITHUB_WEBHOOK_SECRET", "").strip()
    if not WebhookHandler.secret:
        raise SystemExit("Set GITHUB_WEBHOOK_SECRET before starting webhook_deploy.py")
    srv = ThreadingHTTPServer((bind, port), WebhookHandler)
    sys.stderr.write(f"[webhook] Listening on http://{bind}:{port}/deploy for branch {WebhookHandler.branch}\n")
    srv.serve_forever()


if __name__ == "__main__":
    main()
