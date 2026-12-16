"""Secret store: the system keychain, with .env values as a read fallback.

Sign-ins and passwords for extra sending inboxes must never land in SQLite
or plain files, so they live in the macOS Keychain, Windows Credential
Manager or Secret Service (via `keyring`). A headless box (Linux CI, Docker)
has no keychain: reads fall back to environment values when a caller names
one, and writes raise one plain error instead of a keyring traceback.

A home can bring its own backend (``Home.secret_backend``, anything with
keyring's get_password / set_password): tests use MemorySecretBackend, and a
server running several workspaces brings one per workspace. A hosted home
never falls back to the machine's own keychain.

There is no delete here on purpose: nothing in the engine removes a
credential.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import os
import re
import secrets as _py_secrets
from collections.abc import Mapping
from pathlib import Path

from sellbird.workspace_home import current_home

SERVICE = "sellbird"

_REF = re.compile(r"^[a-z0-9:_-]{1,128}$")
_KEYRING_MOD = None


def _keyring():
    """Lazy-load keyring only when an OS keychain operation actually runs."""
    global _KEYRING_MOD
    if _KEYRING_MOD is None:
        import keyring
        import keyring.errors

        _KEYRING_MOD = (keyring, keyring.errors)
    return _KEYRING_MOD


class SecretStoreUnavailable(Exception):
    """No keychain here. The message is safe to show to a user."""

    def __init__(self, hosted: bool = False) -> None:
        super().__init__(
            "This workspace has no secret storage configured."
            if hosted
            else "No system keychain is available here (headless or Docker), so this "
            "sign-in can't be stored safely."
        )


class SecretStoreLocked(SecretStoreUnavailable):
    """A keychain exists but is locked or refused the request."""

    def __init__(self) -> None:
        Exception.__init__(
            self, "Your system keychain is locked or refused the request. Unlock it and try again.")


def _check_ref(ref: str) -> None:
    if not isinstance(ref, str) or not _REF.match(ref):
        raise ValueError("secret ref must match ^[a-z0-9:_-]{1,128}$")


class MemorySecretBackend:
    """In-memory backend with keyring's get/set/delete_password. No persistence."""

    def __init__(self) -> None:
        self._data: dict[tuple[str, str], str] = {}

    def get_password(self, service: str, ref: str) -> str | None:
        return self._data.get((service, ref))

    def set_password(self, service: str, ref: str, value: str) -> None:
        self._data[(service, ref)] = value

    def delete_password(self, service: str, ref: str) -> None:
        self._data.pop((service, ref), None)

    def __repr__(self) -> str:
        return "MemorySecretBackend()"

    __str__ = __repr__


class CloudVaultBackend:
    """File-backed authenticated secret vault for headless Docker/Cloud nodes without OS keyring."""

    def __init__(self, data_dir: Path) -> None:
        self._dir = Path(data_dir)
        self._vault_path = self._dir / ".inbox_secrets.enc"
        self._key_path = self._dir / ".vault_key"

    def _master_key(self) -> bytes:
        self._dir.mkdir(parents=True, exist_ok=True)
        if self._key_path.is_file():
            raw = self._key_path.read_text(encoding="utf-8").strip()
            if len(raw) >= 32:
                return bytes.fromhex(raw[:64])
        key = _py_secrets.token_bytes(32)
        self._key_path.write_text(key.hex(), encoding="utf-8")
        try:
            os.chmod(self._key_path, 0o600)
        except OSError:
            pass
        return key

    @staticmethod
    def _xor_stream(key: bytes, nonce: bytes, data: bytes) -> bytes:
        out = bytearray(len(data))
        counter = 0
        pos = 0
        while pos < len(data):
            block = hashlib.sha256(key + nonce + counter.to_bytes(4, "big")).digest()
            take = min(len(block), len(data) - pos)
            for i in range(take):
                out[pos + i] = data[pos + i] ^ block[i]
            pos += take
            counter += 1
        return bytes(out)

    def _read_store(self) -> dict[str, str]:
        if not self._vault_path.is_file():
            return {}
        try:
            blob = json.loads(self._vault_path.read_text(encoding="utf-8"))
            nonce = base64.b64decode(blob["n"])
            ct = base64.b64decode(blob["c"])
            tag = blob["t"]
            key = self._master_key()
            mac_key = hashlib.sha256(b"mac:" + key).digest()
            enc_key = hashlib.sha256(b"enc:" + key).digest()
            if not hmac.compare_digest(hmac.new(mac_key, nonce + ct, hashlib.sha256).hexdigest(), tag):
                return {}
            pt = self._xor_stream(enc_key, nonce, ct)
            parsed = json.loads(pt.decode("utf-8"))
            return parsed if isinstance(parsed, dict) else {}
        except Exception:
            return {}

    def _write_store(self, data: dict[str, str]) -> None:
        key = self._master_key()
        mac_key = hashlib.sha256(b"mac:" + key).digest()
        enc_key = hashlib.sha256(b"enc:" + key).digest()
        nonce = _py_secrets.token_bytes(16)
        pt = json.dumps(data).encode("utf-8")
        ct = self._xor_stream(enc_key, nonce, pt)
        tag = hmac.new(mac_key, nonce + ct, hashlib.sha256).hexdigest()
        payload = json.dumps({"n": base64.b64encode(nonce).decode("ascii"), "c": base64.b64encode(ct).decode("ascii"), "t": tag})
        tmp = self._vault_path.with_suffix(".tmp")
        tmp.write_text(payload, encoding="utf-8")
        os.replace(tmp, self._vault_path)
        try:
            os.chmod(self._vault_path, 0o600)
        except OSError:
            pass

    def get_password(self, service: str, ref: str) -> str | None:
        return self._read_store().get(f"{service}:{ref}")

    def set_password(self, service: str, ref: str, value: str) -> None:
        store = self._read_store()
        store[f"{service}:{ref}"] = value
        self._write_store(store)

    def delete_password(self, service: str, ref: str) -> None:
        store = self._read_store()
        if store.pop(f"{service}:{ref}", None) is not None:
            self._write_store(store)


def _cloud_vault_fallback() -> CloudVaultBackend | None:
    """Enable encrypted local vault only in explicit Cloud/Docker mode without desktop keyring."""
    cloud_on = any(
        (os.getenv(k) or "").strip().lower() in ("1", "true", "yes", "on")
        for k in ("LEADGEN_CLOUD", "SELLBIRD_CLOUD", "LEADGEN_CLOUD_DATA_STATE")
    )
    if not cloud_on:
        return None
    home = current_home()
    data_dir = Path(home.data_dir)
    return CloudVaultBackend(data_dir)


class SecretStore:
    """The backend and env resolve per call, from the current home, unless
    passed explicitly (an explicit one always wins)."""

    def __init__(self, backend=None, env: Mapping[str, str] | None = None):
        self._explicit_backend = backend
        self._explicit_env = env

    @property
    def _backend(self):
        if self._explicit_backend is not None:
            return self._explicit_backend
        home = current_home()
        if home.secret_backend is not None:
            return home.secret_backend
        if home.hosted:
            raise SecretStoreUnavailable(hosted=True)
        return _keyring()[0]  # the module itself has get/set_password

    @property
    def _env(self) -> Mapping[str, str]:
        if self._explicit_env is not None:
            return self._explicit_env
        return {} if current_home().hosted else os.environ

    def get(self, ref: str, env_var: str | None = None) -> str | None:
        _check_ref(ref)
        _, kr_err = _keyring()
        try:
            value = self._backend.get_password(SERVICE, ref)
        except (SecretStoreUnavailable, kr_err.KeyringError):
            value = None
        if not value and self._explicit_backend is None and current_home().secret_backend is None:
            vault = _cloud_vault_fallback()
            if vault is not None:
                value = vault.get_password(SERVICE, ref)
        if value:
            return value
        if env_var:
            return self._env.get(env_var) or None
        return None

    def set(self, ref: str, value: str) -> None:
        _check_ref(ref)
        _, kr_err = _keyring()
        backend = self._backend
        try:
            backend.set_password(SERVICE, ref, value)
        except (kr_err.NoKeyringError, kr_err.InitError):
            if self._explicit_backend is None and current_home().secret_backend is None and not current_home().hosted:
                vault = _cloud_vault_fallback()
                if vault is not None:
                    vault.set_password(SERVICE, ref, value)
                    return
            # `from None`: the traceback never carries the value around.
            raise SecretStoreUnavailable(hosted=current_home().hosted) from None
        except kr_err.KeyringError:
            raise SecretStoreLocked() from None

    def available(self) -> bool:
        _, kr_err = _keyring()
        try:
            self._backend.get_password(SERVICE, "probe")
        except (SecretStoreUnavailable, kr_err.KeyringError):
            return False
        return True

    def __repr__(self) -> str:
        return f"SecretStore(service={SERVICE!r})"

    __str__ = __repr__
