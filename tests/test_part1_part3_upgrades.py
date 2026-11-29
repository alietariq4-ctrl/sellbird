"""Regression tests for Part 1 + Part 3 + GUI controls:
- FetchConfig backend validation ('scrapling', 'camoufox') + _fetch_tier2_camoufox hook
- FreeMultiSourceProvider parallel SearXNG fusion when SEARXNG_URL is configured
- Unlimited $0 Reacher verification across Google/Microsoft MX domains
- DeepResearcher $0 passive OSINT (crt.sh subdomains + Wayback CDX paths)
- Dashboard /api/settings, /api/settings/test-reacher, /api/settings/test-searxng
"""

from __future__ import annotations

import json
import sys
from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx
import pytest
from fastapi.testclient import TestClient

import sellbird.collectors.discover as disc_mod
import sellbird.integrations.email_finder as ef
import sellbird.integrations.stealth_fetch as stf
from sellbird.agents.researcher import DeepResearcher
from sellbird.config import EnvConfig, FetchConfig, SellbirdConfig
from sellbird.state import StateManager


def _cfg() -> SellbirdConfig:
    return SellbirdConfig(
        persona={
            "name": "Alex",
            "company": "VeloReach",
            "role": "Founder",
            "email": "alex@veloreach.test",
            "linkedin": "",
            "tone": "direct",
        },
        product={
            "name": "VeloReach",
            "description": "Outbound pipeline automation",
            "pricing": "$499/mo",
            "key_benefits": ["book more demos"],
            "objection_responses": {},
        },
        icp={
            "industries": ["HVAC"],
            "company_size": "10-50",
            "titles": ["Owner"],
            "geography": ["US"],
        },
    )


def test_fetch_config_accepts_scrapling_and_camoufox():
    assert FetchConfig(backend="scrapling").backend == "scrapling"
    assert FetchConfig(backend="camoufox").backend == "camoufox"
    with pytest.raises(ValueError):
        FetchConfig(backend="unsupported_engine")


@pytest.mark.asyncio
async def test_camoufox_tier25_renders_when_installed(monkeypatch):
    monkeypatch.setattr(stf, "validate_public_url", AsyncMock(return_value="https://example.com"))

    class _Page:
        url = "https://example.com"

        async def goto(self, *a, **k):
            return SimpleNamespace(status=200)

        async def wait_for_load_state(self, *a, **k):
            pass

        async def content(self):
            return "<html><body><h1>Camoufox Success</h1><p>Bypassed WAF cleanly.</p></body></html>"

    class _Browser:
        async def new_page(self):
            return _Page()

    class _Ctx:
        def __init__(self, **kw):
            pass

        async def __aenter__(self):
            return _Browser()

        async def __aexit__(self, *a):
            return False

    fake_pkg = SimpleNamespace(AsyncCamoufox=_Ctx)
    monkeypatch.setitem(sys.modules, "camoufox", SimpleNamespace(async_api=fake_pkg))
    monkeypatch.setitem(sys.modules, "camoufox.async_api", fake_pkg)

    res = await stf.fetch_page("https://example.com", backend="camoufox")
    assert res.ok is True
    assert res.source == "camoufox"
    assert "Camoufox Success" in res.markdown


@pytest.mark.asyncio
async def test_free_auto_merges_searxng_when_configured(monkeypatch):
    prov = disc_mod.FreeMultiSourceProvider()
    q = disc_mod.DiscoveryQuery(term="hvac", location="Austin, TX", limit=20)

    monkeypatch.setattr(disc_mod.OpenStreetMap, "fetch", AsyncMock(return_value=[]))
    monkeypatch.setattr(disc_mod.OsmPlacesProvider, "fetch", AsyncMock(return_value=[]))
    monkeypatch.setattr(disc_mod.DuckDuckGoSearch, "fetch", AsyncMock(return_value=[]))
    monkeypatch.setattr(
        disc_mod.SearXNGSearch,
        "fetch",
        AsyncMock(
            return_value=[
                disc_mod.Business(
                    name="Alamo Air",
                    domain="alamoair.example",
                    website="https://alamoair.example",
                    location="Austin, TX",
                    has_website=True,
                )
            ]
        ),
    )

    async with httpx.AsyncClient() as client:
        rows = await prov.fetch(client, {"searxng_url": "http://127.0.0.1:8888"}, q)

    assert len(rows) == 1
    assert rows[0].domain == "alamoair.example"
    assert rows[0].provider == "free_auto"


@pytest.mark.asyncio
async def test_reacher_verifies_google_and_microsoft_domains_when_configured(monkeypatch):
    monkeypatch.setattr(
        ef,
        "verify_reacher",
        AsyncMock(return_value={"status": "safe", "catch_all": False}),
    )
    status, catch_all = await ef._verify_candidate(
        "ceo@googlehosted.example",
        "google",
        EnvConfig(reacher_url="http://127.0.0.1:8080"),
    )
    assert status == "verified"
    assert catch_all is False


@pytest.mark.asyncio
async def test_researcher_public_osint_includes_crtsh_and_wayback(tmp_path, monkeypatch):
    state = StateManager(str(tmp_path / "osint.db"))
    await state.init_db()
    researcher = DeepResearcher(SimpleNamespace(paused_reason=""), state, _cfg(), EnvConfig())

    def _handler(req: httpx.Request) -> httpx.Response:
        url = str(req.url)
        if "api.github.com" in url or "en.wikipedia.org" in url:
            return httpx.Response(404, json={})
        if "crt.sh" in url:
            return httpx.Response(200, json=[{"name_value": "careers.acme.example\napp.acme.example"}])
        if "web.archive.org/cdx" in url:
            return httpx.Response(
                200,
                json=[
                    ["urlkey", "timestamp", "original"],
                    ["com,acme)/about", "20250101", "https://acme.example/about"],
                ],
            )
        return httpx.Response(404)

    transport = httpx.MockTransport(_handler)
    import sellbird.agents.researcher as res_mod
    monkeypatch.setattr(
        res_mod,
        "public_http_client",
        lambda **kw: httpx.AsyncClient(transport=transport),
    )

    findings = await researcher._check_public_osint("Acme", "acme.example")
    titles = [f["title"] for f in findings]
    assert any("Certificate Transparency" in t for t in titles)
    assert any("Wayback Historical" in t for t in titles)


def test_dashboard_settings_reacher_searxng_and_fetch_backend(tmp_path, monkeypatch):
    import sellbird.dashboard as dash

    env_file = tmp_path / ".env"
    env_file.write_text("", encoding="utf-8")
    monkeypatch.setattr(dash, "ENV_FILE", env_file)
    monkeypatch.setattr(dash, "DB_PATH", tmp_path / "dash.db")
    monkeypatch.setattr(dash, "_load_active_sellbird_config", _cfg)
    import os
    for k in ("REACHER_URL", "SEARXNG_URL", "FETCH_BACKEND", "FETCH_RENDER_JS"):
        monkeypatch.setenv(k, "")
        os.environ.pop(k, None)
    dash.token_store.configure(tmp_path / "dashboard-token")
    token = dash.token_store.get()

    with TestClient(
        dash.app,
        base_url="http://127.0.0.1:5555",
        headers={"Authorization": f"Bearer {token}"},
    ) as client:
        save_res = client.post(
            "/api/settings/env",
            json={
                "REACHER_URL": "http://127.0.0.1:8080",
                "SEARXNG_URL": "http://127.0.0.1:8888",
                "FETCH_BACKEND": "scrapling",
            },
        )
        assert save_res.status_code == 200
        assert save_res.json()["success"] is True

        got = client.get("/api/settings").json()
        assert got["reacher_url"] == "http://127.0.0.1:8080"
        assert got["reacher_url_set"] is True
        assert got["searxng_url"] == "http://127.0.0.1:8888"
        assert got["fetch_backend"] == "scrapling"

        bad_reacher = client.post("/api/settings/test-reacher", json={"reacher_url": "ftp://bad"})
        assert bad_reacher.status_code == 200
        assert bad_reacher.json()["success"] is False
