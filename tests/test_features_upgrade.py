"""Tests for the 5 Dashboard & Full-Stack Feature Upgrades."""

from __future__ import annotations

import asyncio
import csv
import io
import shutil
import sqlite3
import subprocess
from pathlib import Path

import httpx
import pytest
from fastapi.testclient import TestClient

import sellbird.dashboard as dash
from sellbird.state import StateManager

ORIGIN = "http://127.0.0.1:5555"
REPO_ROOT = Path(__file__).resolve().parent.parent
WEB_DIR = REPO_ROOT / "sellbird" / "web"


@pytest.fixture
def env(tmp_path, monkeypatch):
    (tmp_path / "data").mkdir()
    db = tmp_path / "data" / "sellbird.db"
    env_file = tmp_path / ".env"
    cfg_file = tmp_path / "sellbird.yaml"
    cfg_file.write_text(
        "persona:\n  company: Acme\nproduct:\n  name: Widget\n"
        "compliance:\n  do_not_contact:\n    - dnc.example\n    - blocked@partner.example\n",
        encoding="utf-8",
    )
    monkeypatch.setattr(dash, "PROJECT_ROOT", tmp_path)
    monkeypatch.setattr(dash, "ENV_FILE", env_file)
    monkeypatch.setattr(dash, "CONFIG_FILE", cfg_file)
    monkeypatch.setattr(dash, "DB_PATH", db)
    monkeypatch.setattr(dash, "PID_FILE", tmp_path / "data" / "sellbird.pid")
    monkeypatch.setattr(dash, "LOG_FILE", tmp_path / "data" / "sellbird.log")
    monkeypatch.setattr(dash, "_resolve_config_file", lambda: cfg_file)
    dash.token_store.configure(tmp_path / "data" / "dashboard-token")

    asyncio.run(StateManager(db_path=str(db)).init_db())
    token = dash.token_store.get()
    client = TestClient(dash.app, base_url=ORIGIN, headers={"Authorization": f"Bearer {token}"})
    return client, tmp_path, db, cfg_file, env_file


# ── 1. Clay AI Matrix Metadata & CSV Export ──


def test_enrichment_columns_returns_companies_and_exports_safe_csv(env):
    client, _, db, _, _ = env

    async def _seed():
        sm = StateManager(db_path=str(db))
        col_id = await sm.add_enrichment_column(
            "Pricing Model", "Check pricing page", key="pricing_model", output_format="text"
        )
        # Seed 53 companies: the oldest one (c_old) is referenced in enrichment_values
        # and must still be returned alongside up to 200 recent companies.
        with sqlite3.connect(db) as conn:
            conn.execute(
                "INSERT INTO companies (id, name, domain, industry, created_at) "
                "VALUES (?, ?, ?, ?, datetime('2020-01-01'))",
                ("c_old", "=CMD|'/C calc'!A0", "old.example", "SaaS"),
            )
            for i in range(52):
                conn.execute(
                    "INSERT INTO companies (id, name, domain, industry, created_at) "
                    "VALUES (?, ?, ?, ?, datetime('2026-01-01', ?))",
                    (f"c_{i}", f"Company {i}", f"co{i}.example", "Tech", f"+{i} minutes"),
                )
            conn.commit()
        await sm.set_enrichment_value(
            col_id, "c_old", "+100/seat", source_url="https://old.example/pricing"
        )
        await sm.set_enrichment_value(
            col_id, "c_51", "Enterprise custom", source_url="https://co51.example/pricing"
        )
        return col_id

    col_id = asyncio.run(_seed())

    resp = client.get("/api/enrichment/columns")
    assert resp.status_code == 200
    payload = resp.json()
    assert len(payload["columns"]) == 1
    assert payload["values"]["c_old"][col_id]["value"] == "+100/seat"
    assert payload["values"]["c_old"][col_id]["source_url"] == "https://old.example/pricing"
    assert "companies" in payload
    assert "c_old" in payload["companies"]
    assert payload["companies"]["c_old"] == {
        "id": "c_old",
        "name": "=CMD|'/C calc'!A0",
        "domain": "old.example",
        "industry": "SaaS",
    }
    assert len(payload["companies"]) <= 201

    csv_resp = client.get("/api/export/enrichment.csv")
    assert csv_resp.status_code == 200
    assert "text/csv" in csv_resp.headers["content-type"]
    assert "enrichment-matrix.csv" in csv_resp.headers["content-disposition"]
    rows = list(csv.reader(io.StringIO(csv_resp.text)))
    assert rows[0] == ["Company", "Domain", "Industry", "Pricing Model"]
    old_row = next(r for r in rows[1:] if r[1] == "old.example")
    # Formula injection neutralization on both company name and enriched cell
    assert old_row[0] == "'=CMD|'/C calc'!A0"
    assert old_row[2] == "SaaS"
    assert old_row[3] == "'+100/seat"


# ── 2. Contacts Tab: CSV Lead Importer ──


def test_prospects_import_validation_suppression_dedup_and_company_linking(env):
    client, _, db, _, _ = env

    # Empty / missing / header-only CSV returns 400
    assert client.post("/api/prospects/import", json={}).status_code == 400
    assert client.post("/api/prospects/import", json={"csv_text": "   "}).status_code == 400
    assert client.post("/api/prospects/import", json={"csv_text": "email,first_name\n"}).status_code == 400

    async def _seed_existing():
        sm = StateManager(db_path=str(db))
        await sm.add_suppression("address", "suppressed@clean.example", reason="manual")
        with sqlite3.connect(db) as conn:
            conn.execute(
                "INSERT INTO prospects (id, first_name, last_name, email, title, status) "
                "VALUES ('existing_1', 'Existing', 'User', 'dup@acme.example', 'CEO', 'new')"
            )
            conn.commit()

    asyncio.run(_seed_existing())

    csv_text = "\n".join([
        "full_name,email,role,company_name,website,linkedin_url,industry,location,email_status",
        "Jane Doe,jane@acme.example,VP Sales,Acme Corp,https://www.acme.example/about,https://linkedin.com/in/janedoe,SaaS,Austin,verified",
        "Bob Smith,bob@beta.example,CTO,Beta Labs,beta.example,,,New York,",
        "Dup User,DUP@acme.example,CEO,Acme Corp,acme.example,,,,",
        "Dup Batch,jane@acme.example,VP Sales,Acme Corp,acme.example,,,,",
        "DNC Domain,someone@dnc.example,CEO,DNC Co,dnc.example,,,,",
        "DNC Email,blocked@partner.example,CEO,Partner,partner.example,,,,",
        "DB Suppressed,suppressed@clean.example,CEO,Clean Co,clean.example,,,,",
        "Bad Email,not-an-email,CEO,Bad Co,bad.example,,,,",
        "Missing Title,notitle@valid.example,,Valid Co,valid.example,,,,",
    ])
    resp = client.post("/api/prospects/import", json={"csv_text": csv_text})
    assert resp.status_code == 200, resp.text
    data = resp.json()
    assert data == {
        "success": True,
        "imported": 2,
        "skipped_duplicate": 2,
        "skipped_suppressed": 3,
        "skipped_invalid": 2,
    }

    with sqlite3.connect(db) as conn:
        conn.row_factory = sqlite3.Row
        jane = conn.execute("SELECT * FROM prospects WHERE email = 'jane@acme.example'").fetchone()
        bob = conn.execute("SELECT * FROM prospects WHERE email = 'bob@beta.example'").fetchone()
        assert jane is not None
        assert jane["first_name"] == "Jane"
        assert jane["last_name"] == "Doe"
        assert jane["title"] == "VP Sales"
        assert jane["source"] == "csv_import"
        assert jane["email_status"] == "verified"
        assert jane["email_verified"] == 1
        assert jane["company_id"] != ""

        assert bob is not None
        assert bob["email_status"] == "guess"
        assert bob["email_verified"] == 0

        acme_co = conn.execute("SELECT * FROM companies WHERE id = ?", (jane["company_id"],)).fetchone()
        assert acme_co["domain"] == "acme.example"
        assert acme_co["name"] == "Acme Corp"


def test_prospects_import_rejects_over_2000_rows(env):
    client, _, _, _, _ = env
    lines = ["first_name,last_name,email,title"]
    lines.extend(f"F{i},L{i},u{i}@example.com,VP" for i in range(2001))
    resp = client.post("/api/prospects/import", json={"csv_text": "\n".join(lines)})
    assert resp.status_code == 400


# ── 3. Settings: Cal.com Webhook Secret & Live Integration Testing ──


def test_calcom_webhook_secret_settings_roundtrip(env):
    client, _, _, _, _ = env
    r0 = client.get("/api/settings").json()
    assert r0["calcom_webhook_secret_set"] is False

    save = client.post("/api/settings/env", json={"CALCOM_WEBHOOK_SECRET": "whsec_test_123"})
    assert save.status_code == 200
    assert save.json()["success"] is True

    r1 = client.get("/api/settings").json()
    assert r1["calcom_webhook_secret_set"] is True
    assert "whsec_test_123" not in str(r1)


@pytest.mark.parametrize(
    "service,extra",
    [
        ("twenty", {"twenty_base_url": "http://127.0.0.1:8080", "twenty_api_key": "k"}),
        ("twenty", {"twenty_base_url": "http://169.254.169.254/latest", "twenty_api_key": "k"}),
        ("slack", {"slack_webhook_url": "https://evil.example/webhook"}),
        ("slack", {"slack_webhook_url": "http://hooks.slack.com/services/T/B/X"}),
    ],
)
def test_integrations_test_blocks_ssrf_and_bad_slack_prefix(env, service, extra):
    client, _, _, _, _ = env
    resp = client.post("/api/integrations/test", json={"service": service, **extra})
    assert resp.status_code == 400


def test_integrations_test_live_services_and_env_fallback(env, monkeypatch):
    client, _, _, _, env_file = env
    env_file.write_text(
        "TELEGRAM_BOT_TOKEN=tg_env_tok\n"
        "CALCOM_API_KEY=cal_env_key\n"
        "TWENTY_BASE_URL=https://api.twenty.com\n"
        "TWENTY_API_KEY=tw_env_key\n"
        "SLACK_WEBHOOK_URL=https://hooks.slack.com/services/T00/B00/XXX\n",
        encoding="utf-8",
    )

    calls = []

    class FakeClient:
        def __init__(self, *a, **kw):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *a):
            return False

        async def get(self, url, headers=None):
            calls.append(("GET", url, headers or {}))
            if "api.telegram.org" in url:
                return httpx.Response(200, json={"ok": True, "result": {"username": "sellbird_bot"}})
            if "api.cal.com/v2/me" in url:
                return httpx.Response(200, json={"data": {"id": 1}})
            if "/rest/people" in url:
                return httpx.Response(200, json={"data": {"people": []}})
            return httpx.Response(404)

        async def post(self, url, json=None):
            calls.append(("POST", url, json))
            return httpx.Response(200, text="ok")

    async def fake_validate_public(url):
        return None

    monkeypatch.setattr(httpx, "AsyncClient", FakeClient)
    monkeypatch.setattr("sellbird.integrations.stealth_fetch.validate_public_url", fake_validate_public)

    # Telegram
    r_tg = client.post("/api/integrations/test", json={"service": "telegram"})
    assert r_tg.status_code == 200
    assert r_tg.json()["success"] is True
    assert r_tg.json()["username"] == "sellbird_bot"

    # Cal.com
    r_cal = client.post("/api/integrations/test", json={"service": "calcom"})
    assert r_cal.status_code == 200
    assert r_cal.json()["success"] is True

    # Twenty CRM
    r_tw = client.post("/api/integrations/test", json={"service": "twenty"})
    assert r_tw.status_code == 200
    assert r_tw.json()["success"] is True

    # Slack without send_test: does NOT POST
    pre_count = len(calls)
    r_sl_dry = client.post("/api/integrations/test", json={"service": "slack", "send_test": False})
    assert r_sl_dry.status_code == 200
    assert r_sl_dry.json()["success"] is True
    assert len(calls) == pre_count

    # Slack with send_test=True: POSTs test ping
    r_sl_ping = client.post("/api/integrations/test", json={"service": "slack", "send_test": True})
    assert r_sl_ping.status_code == 200
    assert r_sl_ping.json()["success"] is True
    assert calls[-1][0] == "POST"
    assert calls[-1][2] == {"text": "LeadGen integration test"}


# ── 4. Frontend HTML, CSS Responsive Nav, & JS Runtime Verification ──


def test_html_and_css_feature_upgrades():
    html = (WEB_DIR / "index.html").read_text(encoding="utf-8")
    css = (WEB_DIR / "app.css").read_text(encoding="utf-8")

    # Feature 1: Clay matrix
    assert 'id="clay-data-matrix"' in html
    assert "/api/export/enrichment.csv" in html
    # Feature 2: Companies batch deep research
    assert "runBatchResearch" in html
    assert "Deep Research (Top 5)" in html
    # Feature 3: Contacts CSV import dialog
    assert 'id="import-csv-dialog"' in html
    assert "openImportCsvModal()" in html
    # Feature 4: Cal.com webhook secret & live integration test UI
    assert 'id="calcom-webhook-secret"' in html
    assert 'id="integration-test-service"' in html
    assert 'id="integration-test-result"' in html
    # Feature 5: Usage copy updated
    assert "no dollar costs here" not in html
    # Feature 5: Responsive nav fix covering 760-1000px without negative margin clipping
    assert "@media (max-width: 1000px)" in css
    assert "justify-content: flex-start" in css
    assert "margin: 0 calc(-1 * var(--sp-4))" not in css

    # Regression check: enrollment helpers use loadFunnel (no ReferenceError loadStats) & CSV uses same-origin cookies
    app_js = (WEB_DIR / "app.js").read_text(encoding="utf-8")
    assert "loadStats(" not in app_js
    assert "loadFunnel()" in app_js
    assert "company_ids=" in app_js


def test_prospect_unknown_status_company_ids_filter_and_uninitialized_compliance(tmp_path, monkeypatch):
    (tmp_path / "data").mkdir()
    db = tmp_path / "data" / "sellbird.db"
    env_file = tmp_path / ".env"
    missing_cfg = tmp_path / "sellbird.yaml"  # Intentionally absent (fresh workspace)

    monkeypatch.setattr(dash, "PROJECT_ROOT", tmp_path)
    monkeypatch.setattr(dash, "ENV_FILE", env_file)
    monkeypatch.setattr(dash, "CONFIG_FILE", missing_cfg)
    monkeypatch.setattr(dash, "DB_PATH", db)
    monkeypatch.setattr(dash, "PID_FILE", tmp_path / "data" / "sellbird.pid")
    monkeypatch.setattr(dash, "LOG_FILE", tmp_path / "data" / "sellbird.log")
    monkeypatch.setattr(dash, "_resolve_config_file", lambda: missing_cfg)
    dash.token_store.configure(tmp_path / "data" / "dashboard-token")
    asyncio.run(StateManager(db_path=str(db)).init_db())

    client = TestClient(dash.app, base_url=ORIGIN, headers={"Authorization": f"Bearer {dash.token_store.get()}"})

    # 1. Compliance GET/POST works even before sellbird.yaml exists
    g0 = client.get("/api/settings/compliance")
    assert g0.status_code == 200, g0.text
    p0 = client.post("/api/settings/compliance", json={"daily_limit": 42, "require_approval": False})
    assert p0.status_code == 200, p0.text
    assert p0.json()["daily_limit"] == 42
    assert (tmp_path / "sellbird.local.yaml").exists()
    assert client.get("/api/settings/compliance").json()["daily_limit"] == 42

    # 2. email_status='unknown' persists on POST create & PATCH update
    created = client.post(
        "/api/prospects",
        json={
            "first_name": "Alex",
            "last_name": "Rivera",
            "email": "alex@rivera.example",
            "email_status": "unknown",
            "company": "Rivera Co",
        },
    )
    assert created.status_code == 200, created.text
    pid = created.json()["prospect"]["id"]
    assert created.json()["prospect"]["email_status"] == "unknown"

    patched = client.patch(f"/api/prospects/{pid}", json={"email_status": "unknown", "title": "VP Growth"})
    assert patched.status_code == 200, patched.text
    assert patched.json()["prospect"]["email_status"] == "unknown"

    # 3. GET /api/prospects?company_ids=... returns contacts beyond newest 200 rows
    with sqlite3.connect(db) as conn:
        conn.execute("INSERT INTO companies (id, name, domain) VALUES ('c_target', 'TargetCo', 'target.example')")
        conn.execute("INSERT INTO companies (id, name, domain) VALUES ('c_other', 'OtherCo', 'other.example')")
        conn.execute(
            "INSERT INTO prospects (id, company_id, first_name, email, email_status, status, created_at) "
            "VALUES ('p_old_target', 'c_target', 'OldTarget', 'old@target.example', 'verified', 'new', datetime('2020-01-01'))"
        )
        for i in range(210):
            conn.execute(
                "INSERT INTO prospects (id, company_id, first_name, email, email_status, status, created_at) "
                "VALUES (?, 'c_other', ?, ?, 'verified', 'new', datetime('2026-06-01', ?))",
                (f"p_other_{i}", f"Other{i}", f"o{i}@other.example", f"+{i} minutes"),
            )
        conn.commit()

    filtered = client.get("/api/prospects?company_ids=c_target")
    assert filtered.status_code == 200
    ids = [r["id"] for r in filtered.json()]
    assert "p_old_target" in ids
    assert all(r["company_id"] == "c_target" for r in filtered.json())


def test_upgrade_js_runtime_in_node():
    node = shutil.which("node")
    if not node:
        pytest.skip("node is not installed")

    script = r"""
const fs = require('fs');
const vm = require('vm');
const code = fs.readFileSync(process.argv[1], 'utf8');

const elements = {};
function makeEl(id, initial = {}) {
  return Object.assign({
    id, value: '', checked: false, disabled: false, textContent: '', innerHTML: '',
    className: '', style: {}, dataset: {},
    querySelectorAll: () => [],
    querySelector: () => null,
    addEventListener: () => {},
    closest: () => null,
    remove: () => {},
    classList: { add: () => {}, remove: () => {}, contains: () => false },
    showModal: () => {}, close: () => {},
  }, initial);
}

for (const id of [
  'clay-column-list', 'clay-matrix-table', 'enrichment-run-btn', 'enrichment-run-status',
  'usage-quota', 'usage-stats', 'usage-daily', 'usage-tables',
  'calcom-key', 'calcom-event-type-id', 'calcom-webhook-secret',
  'twenty-url', 'twenty-key', 'telegram-token', 'telegram-chat', 'slack-webhook',
  'integration-test-service', 'integration-test-ping', 'integration-test-result',
  'import-csv-file', 'import-csv-text', 'import-csv-dialog',
  'today-queue', 'today-renamed', 'today-kpis', 'today-facts', 'today-figures',
  'today-runs', 'today-runs-block', 'today-activity', 'today-setup', 'live-status',
  'nav-today', 'nav-outbox', 'nav-signals', 'nav-conversations', 'nav-company',
  'header-dot', 'header-status-text', 'control-dot', 'control-label', 'control-meta',
  'log-viewer', 'btn-start', 'btn-stop', 'cw-enabled', 'cw-watches', 'cw-status'
]) {
  elements[id] = makeEl(id);
}

const apiCalls = [];
let nextApiResult = null;
const sandbox = {
  console, setTimeout, clearTimeout, setInterval: () => 1, clearInterval: () => {},
  confirm: () => true,
  matchMedia: () => ({ matches: false }),
  document: {
    hidden: false,
    documentElement: { attrs: {}, getAttribute() { return null; }, setAttribute() {}, removeAttribute() {} },
    body: { appendChild: () => {} },
    getElementById: (id) => elements[id] || null,
    querySelectorAll: () => [],
    createElement: (tag) => makeEl(tag),
    addEventListener: () => {},
  },
  localStorage: { store: {}, getItem(k) { return this.store[k] ?? null; }, setItem(k, v) { this.store[k] = v; }, removeItem() {} },
  window: { location: { origin: 'http://127.0.0.1:5555', pathname: '/', hash: '' }, matchMedia: () => ({ matches: false }) },
  authFetch: async () => ({ ok: true, json: async () => ({}) }),
  lockIfRefused: async () => false,
};
sandbox.globalThis = sandbox;
vm.runInNewContext(code, sandbox);

sandbox.api = async (path, opts) => {
  apiCalls.push({ path, opts });
  return typeof nextApiResult === 'function' ? nextApiResult(path, opts) : nextApiResult;
};
sandbox.loadSettings = async () => {};

(async () => {
  // 1. Clay AI matrix + Run Column + XSS-safe source_url
  nextApiResult = {
    columns: [{ id: 'col1', key: 'pricing', name: 'Pricing', prompt: 'P', output_type: 'text' }],
    companies: { c1: { id: 'c1', name: 'Acme', domain: 'acme.example', industry: 'SaaS' } },
    values: {
      c1: {
        col1: { value: '$99/mo', source_url: 'https://acme.example/pricing' }
      }
    }
  };
  await sandbox.loadEnrichment();
  if (!elements['clay-column-list'].innerHTML.includes('runEnrichmentColumn(')) {
    throw new Error('Missing Run Column button');
  }
  const mHtml = elements['clay-matrix-table'].innerHTML;
  if (!mHtml.includes('$99/mo') || !mHtml.includes('https://acme.example/pricing') || !mHtml.includes('runCompanyEnrichment(')) {
    throw new Error('Matrix missing value, source_url, or Run button: ' + mHtml);
  }

  // 2. companyInfoCard actions + REGISTRY_VERIFIED dossier
  const cardHtml = sandbox.companyInfoCard(
    { id: 'c1', name: 'Acme', domain: 'acme.example', fit: 90 },
    {
      company: { id: 'c1', name: 'Acme', domain: 'acme.example' },
      observations: [
        { signal_code: 'REGISTRY_VERIFIED', value_text: 'SOC2 Type II certified', evidence_url: 'https://acme.example/security' }
      ]
    }
  );
  if (!cardHtml.includes('runCompanyResearch(') || !cardHtml.includes('runCompanyEnrichment(') || !cardHtml.includes('SOC2 Type II certified')) {
    throw new Error('companyInfoCard missing research/enrichment buttons or dossier: ' + cardHtml);
  }

  // 3. Usage tab USD cost rendering when cost_usd > 0
  nextApiResult = {
    transport_active: true,
    totals: {
      today: { calls: 4, input_tokens: 1000, output_tokens: 500, cache_read_tokens: 0, cost_usd: 0.0125 },
      week: { calls: 10, input_tokens: 3000, output_tokens: 1500, cache_read_tokens: 0, cost_usd: 0.25 },
      month: { calls: 20, input_tokens: 6000, output_tokens: 3000, cache_read_tokens: 0, cost_usd: 0.50 },
    },
    by_day: [{ day: '2026-11-25', calls: 4, output_tokens: 500, cost_usd: 0.0125 }],
    by_provider: [{ provider: 'deepseek', calls: 4, input_tokens: 1000, output_tokens: 500, cache_read_tokens: 0, cost_usd: 0.0125 }],
    by_agent: [{ agent: 'scout', calls: 4, input_tokens: 1000, output_tokens: 500, cache_read_tokens: 0, cost_usd: 0.0125 }],
    by_task: [],
    by_model: [],
  };
  await sandbox.loadUsage();
  if (!elements['usage-stats'].innerHTML.includes('$0.0125') || !elements['usage-tables'].innerHTML.includes('Cost (USD)')) {
    throw new Error('Usage tab did not render USD costs');
  }

  // 4. Integration test + saveIntegrations includes CALCOM_WEBHOOK_SECRET
  elements['calcom-webhook-secret'].value = 'sec_123';
  nextApiResult = { success: true };
  sandbox.saveIntegrations();
  const envCall = apiCalls.find(c => c.path === '/api/settings/env');
  if (!envCall || JSON.parse(envCall.opts.body).CALCOM_WEBHOOK_SECRET !== 'sec_123') {
    throw new Error('saveIntegrations did not include CALCOM_WEBHOOK_SECRET');
  }

  elements['integration-test-service'].value = 'telegram';
  elements['telegram-token'].value = 'tg_tok';
  nextApiResult = { success: true, message: 'Connected to Telegram (@testbot).' };
  await sandbox.testIntegrationConnection();
  if (!elements['integration-test-result'].innerHTML.includes('Connected')) {
    throw new Error('testIntegrationConnection did not update result');
  }

  console.log('UPGRADE_NODE_OK');
})();
"""
    proc = subprocess.run(
        [node, "-e", script, str(WEB_DIR / "app.js")],
        capture_output=True,
        text=True,
        timeout=15,
    )
    assert proc.returncode == 0, proc.stderr + proc.stdout
    assert "UPGRADE_NODE_OK" in proc.stdout


def test_backend_fixes_resend_merge_export_seq_and_enrichment_patch(env):
    import json
    from sellbird.export import export_prospects_csv
    from sellbird.integrations.smtp_mail import SmtpImapProvider
    from sellbird.lms import LeadManager

    client, tmp_path, db, _, _ = env

    # 1. Resend SMTP-only relay must skip IMAP reply polling instead of holding sends
    from types import SimpleNamespace
    resend_prov = SmtpImapProvider(
        SimpleNamespace(sender=SimpleNamespace(from_name="Alex", from_email="a@example.com")),
        SimpleNamespace(
            smtp_host="smtp.resend.com",
            smtp_port=587,
            smtp_username="resend",
            smtp_password="k",
            imap_host="",
        ),
    )
    assert asyncio.run(resend_prov.get_replies()) == []

    # 2. Sequence step normalization preserves delay_days=0 on step 2+
    steps = dash._normalize_sequence_steps([
        {"step": 1, "delay_days": 5, "subject": "Hi", "body": "Body"},
        {"step": 2, "delay_days": 0, "subject": "Follow", "body": "Same day bump"},
    ])
    assert steps[0].delay_days == 0
    assert steps[1].delay_days == 0

    # 3. Enrichment column PATCH updates name, prompt, output_type, and use_web_search
    c_resp = client.post(
        "/api/enrichment/columns",
        json={"name": "Stack", "key": "stack", "prompt": "Old prompt", "output_type": "text", "use_web_search": False},
    )
    assert c_resp.status_code == 200
    col_id = c_resp.json()["column"]["id"]
    p_resp = client.patch(
        f"/api/enrichment/columns/{col_id}",
        json={"name": "Tech Stack", "prompt": "New prompt", "output_type": "list", "use_web_search": True},
    )
    assert p_resp.status_code == 200
    updated_col = p_resp.json()["column"]
    assert updated_col["name"] == "Tech Stack"
    assert updated_col["prompt"] == "New prompt"
    assert bool(updated_col["use_web_search"]) is True

    # 4. Duplicate merge deduplicates conflicting outbox rows & linkedin_touches + updates campaign prospect_ids
    async def _seed_and_merge():
        sm = StateManager(db_path=str(db))
        with sqlite3.connect(db) as conn:
            conn.execute("INSERT INTO companies (id, name, domain, industry, location) VALUES ('co1', 'Acme', 'acme.example', 'SaaS', 'Austin')")
            conn.execute("INSERT INTO companies (id, name, domain, industry, location) VALUES ('co2', ' =EVIL()', 'evil.example', 'Dental', 'Miami')")
            conn.execute(
                "INSERT INTO prospects (id, company_id, first_name, last_name, email, email_status, company, status, seniority, lead_quality, score, tags) "
                "VALUES ('p1', 'co1', 'Maya', 'Patel', 'maya@acme.example', 'verified', 'Acme', 'replied', 'founder', 'A', 90, 'vip,saas')"
            )
            conn.execute(
                "INSERT INTO prospects (id, company_id, first_name, last_name, email, email_status, company, status, seniority, lead_quality, score, tags) "
                "VALUES ('p2', 'co1', 'M', 'Patel', 'maya.patel@acme.example', 'verified', 'Acme', 'new', 'founder', 'B', 70, 'saas')"
            )
            conn.execute(
                "INSERT INTO prospects (id, company_id, first_name, last_name, email, email_status, company, status, seniority, lead_quality, score, tags) "
                "VALUES ('p3', 'co2', 'Bob', 'Lee', 'bob@evil.example', 'verified', ' =EVIL()', 'contacted', 'vp', 'B', 80, 'dental')"
            )
            conn.execute(
                "INSERT INTO campaigns (id, name, sequence_json, prospect_ids_json, status) "
                "VALUES ('camp1', 'C1', '[]', '[\"p1\", \"p2\"]', 'active')"
            )
            conn.execute(
                "INSERT INTO outbox (id, prospect_id, campaign_id, kind, step, subject, body, to_email, status) "
                "VALUES ('ob1', 'p1', 'camp1', 'sequence', 1, 'S1', 'B1', 'maya@acme.example', 'pending_review')"
            )
            conn.execute(
                "INSERT INTO outbox (id, prospect_id, campaign_id, kind, step, subject, body, to_email, status) "
                "VALUES ('ob2', 'p2', 'camp1', 'sequence', 1, 'S2', 'B2', 'maya.patel@acme.example', 'pending_review')"
            )
            conn.execute(
                "INSERT INTO linkedin_touches (id, prospect_id, linkedin_url, action, status) "
                "VALUES ('lt1', 'p1', 'https://linkedin.com/in/maya', 'view', 'done')"
            )
            conn.execute(
                "INSERT INTO linkedin_touches (id, prospect_id, linkedin_url, action, status) "
                "VALUES ('lt2', 'p2', 'https://linkedin.com/in/maya', 'view', 'pending')"
            )
            conn.commit()
        lms = LeadManager(str(db))
        merged = await lms.merge_duplicates("p1", ["p2"])
        assert merged["success"] is True
        assert merged["merged_count"] == 1
        with sqlite3.connect(db) as conn:
            pids = json.loads(conn.execute("SELECT prospect_ids_json FROM campaigns WHERE id='camp1'").fetchone()[0])
            assert pids == ["p1"]
            assert conn.execute("SELECT COUNT(*) FROM prospects WHERE id='p2'").fetchone()[0] == 0

    asyncio.run(_seed_and_merge())

    # 5. Export prospects CSV filters by status/location/lead_quality AND neutralizes leading-space formula injection
    csv_resp = client.get("/api/export/prospects.csv?status=contacted&lead_quality=B&location=Miami")
    assert csv_resp.status_code == 200
    csv_text = csv_resp.text
    assert "bob@evil.example" in csv_text
    assert "' =EVIL()" in csv_text
    assert "maya@acme.example" not in csv_text
    count_exported, direct_csv = asyncio.run(
        export_prospects_csv(
            StateManager(db_path=str(db)),
            statuses=["contacted"],
            lead_quality="B",
            location="Miami",
        )
    )
    assert count_exported == 1
    assert "' =EVIL()" in direct_csv


def test_frontend_p0_regressions_node():
    node = shutil.which("node")
    if not node:
        pytest.skip("node runtime unavailable")

    script = r"""
const fs = require('fs');
const vm = require('vm');
const code = fs.readFileSync(process.argv[1], 'utf8');

function makeEl(id, initial = {}) {
  return Object.assign({
    id, value: '', checked: false, disabled: false, hidden: false,
    innerHTML: '', textContent: '', dataset: {}, style: {},
    attrs: {},
    setAttribute(k, v) { this.attrs[k] = String(v); },
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null; },
    removeAttribute(k) { delete this.attrs[k]; },
    focus() {},
    classList: {
      _set: new Set(),
      add(c) { this._set.add(c); },
      remove(c) { this._set.delete(c); },
      contains(c) { return this._set.has(c); },
      toggle(c, f) { const on = typeof f === 'boolean' ? f : !this._set.has(c); if (on) this._set.add(c); else this._set.delete(c); },
    },
    showModal() { this.open = true; },
    close() { this.open = false; },
    addEventListener() {},
    removeEventListener() {},
    closest() { return null; },
    contains() { return false; },
    querySelector() { return null; },
    querySelectorAll() { return []; },
  }, initial);
}

const elements = {};
for (const id of [
  'co-p-name', 'co-p-pricing', 'co-p-desc', 'co-p-benefits',
  'co-i-industries', 'co-i-titles', 'co-i-size', 'co-i-geo',
  'co-s-name', 'co-s-role', 'co-s-company', 'co-s-email', 'co-s-linkedin', 'co-s-tone',
  'offer-entry', 'offer-booking-url', 'co-objections',
  'brain-max-usd', 'brain-chain-container', 'brain-roles-grid',
  'cb-name', 'cb-tags', 'cb-framework', 'cohort-result',
  'today-queue', 'today-renamed', 'today-kpis', 'today-facts', 'today-figures',
  'today-runs', 'today-runs-block', 'today-activity', 'today-setup', 'today-insights',
  'live-status', 'nav-today', 'nav-outbox', 'nav-signals', 'nav-conversations',
  'header-dot', 'header-status-text',
]) {
  elements[id] = makeEl(id);
}

let objectionRows = [];
let chainRows = [];
let roleBoxes = [];
let cdTabBtns = [
  makeEl('tb-emails', { attrs: { 'data-cd-tab': 'emails' } }),
  makeEl('tb-tasks', { attrs: { 'data-cd-tab': 'tasks' } }),
];

const apiCalls = [];
const sandbox = {
  console, URLSearchParams, setTimeout, clearTimeout, setInterval: () => 1, clearInterval: () => {},
  confirm: () => true,
  elements, apiCalls, objectionRows, chainRows, roleBoxes, cdTabBtns,
  document: {
    hidden: false, activeElement: null,
    documentElement: { getAttribute() { return null; }, setAttribute() {}, removeAttribute() {} },
    body: { dataset: {}, appendChild() {}, contains: () => true },
    getElementById: (id) => (elements[id] || (elements[id] = makeEl(id))),
    querySelector: () => null,
    querySelectorAll(sel) {
      if (sel === '.company-objection') return sandbox.objectionRows;
      if (sel === '#brain-chain-container .chain-row') return sandbox.chainRows;
      if (sel === '#brain-roles-grid .role-box') return sandbox.roleBoxes;
      if (sel === '#cd-tabs .subtab-btn') return sandbox.cdTabBtns;
      return [];
    },
    createElement: (tag) => makeEl(tag),
    addEventListener: () => {},
  },
  localStorage: { store: {}, getItem(k) { return this.store[k] ?? null; }, setItem(k, v) { this.store[k] = v; }, removeItem() {} },
  window: { location: { origin: 'http://127.0.0.1:5555', pathname: '/', hash: '' }, matchMedia: () => ({ matches: false }) },
  authFetch: async () => ({ ok: true, json: async () => ({}) }),
  lockIfRefused: async () => false,
};
sandbox.globalThis = sandbox;
const ctx = vm.createContext(sandbox);
vm.runInContext(code, ctx);

vm.runInContext(`
api = async (path, opts) => {
  apiCalls.push({ path, opts });
  if (path === '/api/cohort') return { size: 1, offset: 0, companies: [{ id: 'c1', name: 'Acme', domain: 'acme.io', industry: 'SaaS', location: 'NYC' }] };
  return { success: true };
};
showToast = () => {};
loadCompany = async () => {};
loadToday = async () => {};
loadBrainStudio = async () => {};

(async () => {
  _contactQuery = 'maya';
  _contactTag = 'vip';
  _contactFilter = 'replied';
  _apolloFacets.seniority = 'founder';
  const qs = buildApolloQueryParams();
  if (!qs.includes('q=maya') || !qs.includes('tag=vip') || !qs.includes('status=replied')) {
    throw new Error('Missing filter params in buildApolloQueryParams: ' + qs);
  }

  // 2. saveCompanyBlueprintAll collects objection_responses
  elements['co-p-name'].value = 'LeadGen';
  globalThis.objectionRows = [
    {
      querySelector(s) {
        if (s === '.co-ok') return { value: 'Already use Apollo' };
        if (s === '.co-ov') return { value: 'LeadGen writes & sends too.' };
        return null;
      }
    }
  ];
  await saveCompanyBlueprintAll(null);
  const prodSave = apiCalls.find(c => c.path === '/api/company' && JSON.parse(c.opts.body).section === 'product');
  if (!prodSave || JSON.parse(prodSave.opts.body).fields.objection_responses['Already use Apollo'] !== 'LeadGen writes & sends too.') {
    throw new Error('saveCompanyBlueprintAll dropped objection_responses');
  }

  // 3. saveBrainBudget preserves unsaved DOM chain rows
  elements['brain-max-usd'].value = '12';
  globalThis.chainRows = [
    {
      querySelector(s) {
        if (s === '.chain-prov') return { value: 'groq' };
        if (s === '.chain-model') return { value: 'llama-3.3-70b' };
        if (s === '.chain-url') return { value: 'https://api.groq.com/openai/v1' };
        if (s === '.chain-env') return { value: 'GROQ_API_KEY' };
        return null;
      }
    }
  ];
  _brainConfig = { chain: [{ provider: 'old', model: 'old' }], profiles: {} };
  await saveBrainBudget(null);
  const brainCall = apiCalls.find(c => c.path === '/api/brain/config');
  if (!brainCall || JSON.parse(brainCall.opts.body).chain[0].provider !== 'groq') {
    throw new Error('saveBrainBudget overwrote DOM chain with stale _brainConfig');
  }

  // 4. setContactDetailTab sets aria-selected & runCohort allows exclusion-only
  setContactDetailTab('tasks', cdTabBtns[1]);
  if (cdTabBtns[1].attrs['aria-selected'] !== 'true' || cdTabBtns[0].attrs['aria-selected'] !== 'false') {
    throw new Error('aria-selected not updated on #cd-tabs');
  }
  _cohort = { require: new Set(), exclude: new Set(['NO_WEBSITE']), ranges: {} };
  await runCohort();
  if (!apiCalls.find(c => c.path === '/api/cohort')) {
    throw new Error('Exclusion-only cohort did not trigger /api/cohort');
  }

  console.log('P0_REGRESSIONS_NODE_OK');
})();
`, ctx);
"""
    proc = subprocess.run(
        [node, "-e", script + "\n", str(WEB_DIR / "app.js")],
        capture_output=True,
        text=True,
        timeout=15,
    )
    assert proc.returncode == 0, proc.stderr + proc.stdout
    assert "P0_REGRESSIONS_NODE_OK" in proc.stdout
