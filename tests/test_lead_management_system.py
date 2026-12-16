"""Comprehensive tests for Lead Management System (LMS), Lead Gen APIs, and Email Finders/Verifiers."""

from __future__ import annotations

import json
import subprocess
from pathlib import Path
from types import SimpleNamespace

import httpx
import pytest
from fastapi.testclient import TestClient

import sellbird.dashboard as dash
from sellbird.collectors.discover import (
    PROVIDERS,
    ApolloSearch,
    BraveSearch,
    DiscoveryQuery,
    ExaSearch,
    GooglePlaces,
    SerperMaps,
)
from sellbird.integrations.email_finder import (
    find_apollo_email,
    find_email,
    find_prospeo_email,
    verify_millionverifier,
)
from sellbird.models.prospect import Prospect
from sellbird.state import StateManager

REPO_ROOT = Path(__file__).resolve().parent.parent
WEB_DIR = REPO_ROOT / "sellbird" / "web"


@pytest.fixture
def lms_client(tmp_path, monkeypatch):
    import asyncio
    (tmp_path / "data").mkdir()
    db = tmp_path / "data" / "sellbird.db"
    env_file = tmp_path / ".env"
    env_file.write_text("GEMINI_API_KEY=AIza-test-key\n", encoding="utf-8")
    cfg_file = tmp_path / "sellbird.local.yaml"
    cfg_file.write_text(
        """persona:
  name: Ali Tariq
  company: LeadGen Labs
  role: Founder
  email: ali@leadgen.io
  linkedin: https://linkedin.com/in/alitariq
  tone: direct
product:
  name: LeadGen
  description: B2B outbound intelligence
  pricing: Open
  key_benefits:
    - Lead management and verified outreach
  objection_responses:
    too expensive: Self-hosted with zero per-seat markup
icp:
  industries:
    - saas
  company_size: 1-100 employees
  titles:
    - Founder
  geography:
    - United States
""",
        encoding="utf-8",
    )
    origin = "http://127.0.0.1:5555"
    monkeypatch.setattr(dash, "PROJECT_ROOT", tmp_path)
    monkeypatch.setattr(dash, "ENV_FILE", env_file)
    monkeypatch.setattr(dash, "CONFIG_FILE", cfg_file)
    monkeypatch.setattr(dash, "DB_PATH", db)
    monkeypatch.setattr(dash, "PID_FILE", tmp_path / "data" / "sellbird.pid")
    monkeypatch.setattr(dash, "LOG_FILE", tmp_path / "data" / "sellbird.log")
    monkeypatch.setattr(dash, "_resolve_config_file", lambda: cfg_file)
    monkeypatch.setattr(dash, "_offer_config_file", lambda: cfg_file)
    dash.token_store.configure(tmp_path / "data" / "dashboard-token")
    sm = StateManager(db_path=str(db))
    asyncio.run(sm.init_db())
    token = dash.token_store.get()
    headers = {"Authorization": f"Bearer {token}", "Origin": origin}
    with TestClient(dash.app, base_url=origin, headers=headers) as client:
        yield client, db


def test_lms_notes_tasks_lists_timeline_grade_and_merge(lms_client):
    client, _db = lms_client

    # Create primary high-intent lead and duplicate lead + closed deal
    r1 = client.post("/api/prospects", json={
        "first_name": "Nadia",
        "last_name": "Khan",
        "email": "nadia@acmescale.io",
        "title": "Chief Executive Officer",
        "seniority": "c_suite",
        "company": "Acme Scale",
        "domain": "acmescale.io",
        "email_status": "verified",
        "phone": "+1 512 555 0101",
        "linkedin_url": "https://linkedin.com/in/nadiakhan",
        "tags": "saas, priority",
    })
    assert r1.status_code == 200
    p1 = r1.json()["id"]

    r2 = client.post("/api/prospects", json={
        "first_name": "Nadia",
        "last_name": "Khan",
        "email": "nadia.k@acmescale.io",
        "title": "Founder",
        "company": "Acme Scale",
        "domain": "acmescale.io",
        "email_status": "guess",
        "tags": "inbound",
    })
    assert r2.status_code == 200
    p2 = r2.json()["id"]

    # Update CRM fields via PATCH /api/prospects/{id}
    up = client.patch(f"/api/prospects/{p1}", json={
        "email": "nadia@acmescale.io",
        "deal_value": 12500,
        "owner": "Ali",
        "status": "interested",
    })
    assert up.status_code == 200
    assert up.json()["prospect"]["deal_value"] == 12500
    assert up.json()["prospect"]["owner"] == "Ali"

    # Recompute deterministic grades
    sc = client.post("/api/lms/score-recompute", json={})
    assert sc.status_code == 200
    assert sc.json()["updated"] >= 2
    assert sc.json()["grades"]["A"] >= 1

    # Notes CRUD
    n1 = client.post(f"/api/lms/leads/{p1}/notes", json={"content": "Intro discovery call went great.", "kind": "call"})
    assert n1.status_code == 200
    nid = n1.json()["note"]["id"]
    notes = client.get(f"/api/lms/leads/{p1}/notes").json()["items"]
    assert any(n["id"] == nid for n in notes)

    # Tasks CRUD (one overdue, verify next_follow_up & completion)
    t1 = client.post(f"/api/lms/leads/{p1}/tasks", json={
        "title": "Send custom proposal PDF",
        "due_at": "2020-01-15",
        "priority": "high",
    })
    assert t1.status_code == 200
    tid = t1.json()["task"]["id"]

    t_overdue = client.get("/api/lms/tasks?status=overdue").json()["items"]
    assert any(t["id"] == tid and t["overdue"] is True for t in t_overdue)

    # Lists CRUD & member assignment + filtered Apollo search
    lst = client.post("/api/lms/lists", json={"name": "Q4 VIP Accounts"})
    assert lst.status_code == 200
    lid = lst.json()["list"]["id"]
    upd_lst = client.patch(f"/api/lms/lists/{lid}", json={"name": "Q4 Enterprise VIP", "color": "#4f46e5"})
    assert upd_lst.status_code == 200 and upd_lst.json()["list"]["name"] == "Q4 Enterprise VIP"
    mem = client.post(f"/api/lms/lists/{lid}/members", json={"prospect_ids": [p1], "action": "add"})
    assert mem.status_code == 200 and mem.json()["count"] == 1
    members_res = client.get(f"/api/lms/lists/{lid}/members")
    assert members_res.status_code == 200 and len(members_res.json()["items"]) == 1
    assert client.post("/api/lms/lists/nonexistent-list-id/members", json={"prospect_ids": [p1]}).status_code == 404
    bulk_stage = client.post("/api/prospects/bulk", json={"ids": [p1], "action": "status", "status": "interested"})
    assert bulk_stage.status_code == 200 and bulk_stage.json()["count"] == 1
    bulk_owner = client.post("/api/prospects/bulk", json={"ids": [p1], "action": "owner", "owner": "Ali"})
    assert bulk_owner.status_code == 200 and bulk_owner.json()["count"] == 1

    search_res = client.get(f"/api/apollo/search?list_id={lid}&lead_quality=A")
    assert search_res.status_code == 200
    assert search_res.json()["total"] == 1
    assert search_res.json()["items"][0]["id"] == p1

    # Summary KPIs
    summary = client.get("/api/lms/summary").json()
    assert summary["total_pipeline_value"] >= 12500
    assert summary["open_tasks"] >= 1
    assert summary["overdue_tasks"] >= 1
    assert summary["lists_count"] >= 1
    assert summary["duplicate_clusters"] >= 1

    # Lead 360 Timeline + GET detail
    tl = client.get(f"/api/lms/leads/{p1}/timeline").json()
    assert tl["success"] is True
    assert tl["score_breakdown"]["grade"] == "A"
    ev_types = {e["type"] for e in tl["events"]}
    assert "note" in ev_types and "task" in ev_types

    # Add note/deal on duplicate p2 then merge into p1
    client.patch(f"/api/prospects/{p2}", json={"email": "nadia.k@acmescale.io", "deal_value": 2500})
    client.post(f"/api/lms/leads/{p2}/notes", json={"content": "Secondary email note.", "kind": "note"})

    dups = client.get("/api/lms/duplicates").json()["clusters"]
    assert len(dups) >= 1
    merge_res = client.post("/api/lms/merge", json={"primary_id": p1, "merge_ids": [p2]})
    assert merge_res.status_code == 200 and merge_res.json()["merged_count"] == 1

    merged_detail = client.get(f"/api/prospects/{p1}").json()
    assert merged_detail["prospect"]["deal_value"] == 15000
    assert len(merged_detail["notes"]) == 2
    assert "inbound" in merged_detail["prospect"]["tags"]

    # Complete task & delete note cleanup
    done_t = client.patch(f"/api/lms/tasks/{tid}", json={"status": "done"})
    assert done_t.status_code == 200 and done_t.json()["task"]["status"] == "done"
    assert done_t.json()["task"]["completed_at"] != ""
    del_n = client.delete(f"/api/lms/notes/{nid}")
    assert del_n.status_code == 200


@pytest.mark.asyncio
async def test_new_lead_gen_discovery_providers_and_email_finders(monkeypatch, tmp_path):
    assert {"serper_maps", "exa", "brave", "google_places", "apollo"} <= set(PROVIDERS.keys())

    class _MockResp:
        def __init__(self, status_code: int, payload: dict):
            self.status_code = status_code
            self._payload = payload

        def json(self):
            return self._payload

        def raise_for_status(self):
            if self.status_code >= 400:
                raise httpx.HTTPStatusError("err", request=None, response=self)

    class _FakeClient:
        def __init__(self, *args, **kwargs):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            return False

        async def post(self, url, headers=None, json=None):
            if "serper.dev/maps" in url:
                return _MockResp(200, {"places": [{"title": "Summit Dental", "website": "https://summitdental.io", "phoneNumber": "+15125551234", "address": "100 Main St", "rating": 4.9, "ratingCount": 120, "position": 2}]})
            if "api.exa.ai/search" in url:
                return _MockResp(200, {"results": [{"title": "Beacon Analytics", "url": "https://beaconanalytics.ai"}]})
            if "places.googleapis.com" in url:
                return _MockResp(200, {"places": [{"id": "gp1", "displayName": {"text": "Austin Ortho"}, "websiteUri": "https://austinortho.com", "nationalPhoneNumber": "(512) 555-8899", "rating": 4.8, "userRatingCount": 88}]})
            if "mixed_companies/search" in url:
                return _MockResp(200, {"organizations": [{"id": "ap1", "name": "VectorFlow", "primary_domain": "vectorflow.io", "industry": "Software", "city": "Austin", "state": "TX", "country": "US"}]})
            if "prospeo.io/email-finder" in url:
                return _MockResp(200, {"response": {"email": "jane.doe@vectorflow.io", "email_status": "valid"}})
            if "apollo.io/api/v1/people/match" in url:
                return _MockResp(200, {"person": {"email": "alex.lin@vectorflow.io", "email_status": "verified", "title": "VP Sales", "seniority": "vp", "linkedin_url": "https://linkedin.com/in/alexlin"}})
            return _MockResp(404, {})

        async def get(self, url, headers=None, params=None):
            if "api.search.brave.com" in url:
                return _MockResp(200, {"web": {"results": [{"title": "Harbor SaaS", "url": "https://harborsaas.io"}]}})
            if "millionverifier.com" in url:
                return _MockResp(200, {"result": "ok", "credits": 950})
            return _MockResp(404, {})

    q = DiscoveryQuery(term="dental clinic", location="Austin, TX")
    async with _FakeClient() as client:
        sm = await SerperMaps().fetch(client, {"serper_api_key": "k"}, q)
        ex = await ExaSearch().fetch(client, {"exa_api_key": "k"}, q)
        br = await BraveSearch().fetch(client, {"brave_api_key": "k"}, q)
        gp = await GooglePlaces().fetch(client, {"google_places_api_key": "k"}, q)
        ap = await ApolloSearch().fetch(client, {"apollo_api_key": "k"}, q)

    assert sm[0].domain == "summitdental.io" and sm[0].rating == 4.9 and sm[0].maps_rank == 2
    assert ex[0].domain == "beaconanalytics.ai"
    assert br[0].domain == "harborsaas.io"
    assert gp[0].domain == "austinortho.com" and gp[0].review_count == 88
    assert ap[0].domain == "vectorflow.io" and ap[0].category == "Software"

    monkeypatch.setattr(httpx, "AsyncClient", _FakeClient)
    mv = await verify_millionverifier("alex@vectorflow.io", "mv-key")
    assert mv == {"status": "valid", "catch_all": False}

    pr = await find_prospeo_email("Jane", "Doe", "vectorflow.io", "pr-key")
    assert pr and pr["email"] == "jane.doe@vectorflow.io" and pr["status"] == "verified"

    ap_hit = await find_apollo_email("Alex", "Lin", "vectorflow.io", "ap-key")
    assert ap_hit and ap_hit["email"] == "alex.lin@vectorflow.io" and ap_hit["status"] == "verified"

    # End-to-end find_email using Apollo + MillionVerifier with mocked MX host
    import sellbird.integrations.email_finder as ef
    async def _fake_mx(_domain):
        return "aspmx.l.google.com"
    monkeypatch.setattr(ef, "get_mx_host", _fake_mx)
    sm_db = StateManager(str(tmp_path / "ef.db"))
    await sm_db.init_db()
    env = SimpleNamespace(apollo_api_key="ap-key", prospeo_api_key="", millionverifier_api_key="mv-key", reoon_api_key="", zerobounce_api_key="", hunter_api_key="", reacher_url="")
    res = await find_email("Alex", "Lin", "vectorflow.io", verify=True, env=env, state=sm_db)
    assert res.email == "alex.lin@vectorflow.io" and res.status == "verified"


def test_settings_lead_api_test_endpoint(lms_client, monkeypatch):
    client, _ = lms_client

    class _Resp:
        status_code = 200
        def json(self):
            return {"result": "ok", "credits": 420}

    class _Client:
        def __init__(self, *a, **kw):
            pass
        async def __aenter__(self):
            return self
        async def __aexit__(self, *a):
            return False
        async def get(self, *a, **kw):
            return _Resp()
        async def post(self, *a, **kw):
            return _Resp()

    monkeypatch.setattr("sellbird.integrations.lead_apis.httpx.AsyncClient", _Client)
    ok = client.post("/api/settings/test-lead-api", json={"service": "millionverifier", "api_key": "mv-123"})
    assert ok.status_code == 200
    assert ok.json()["success"] is True and "420 credits" in ok.json()["message"]

    missing = client.post("/api/settings/test-lead-api", json={"service": "apollo", "api_key": ""})
    assert missing.status_code == 200
    assert missing.json()["success"] is False


def test_lms_frontend_vm_contracts():
    app_js = WEB_DIR / "app.js"
    vm_script = r"""
const fs = require('fs');
const vm = require('vm');
const code = fs.readFileSync(process.argv[1], 'utf8');
const els = new Map();
function mkEl(id) {
  if (els.has(id)) return els.get(id);
  const el = {
    id, value: '', innerHTML: '', textContent: '', checked: false, disabled: false,
    open: false, style: {}, dataset: {},
    classList: { _s: new Set(), add(c){this._s.add(c)}, remove(c){this._s.delete(c)}, toggle(c,f){ if(f===undefined)f=!this._s.has(c); if(f)this._s.add(c); else this._s.delete(c); }, contains(c){return this._s.has(c)} },
    getAttribute() { return ''; }, setAttribute() {}, removeAttribute() {}, addEventListener() {},
    showModal() { this.open = true; }, close() { this.open = false; }, querySelectorAll: () => [], querySelector: () => null, focus() {},
  };
  els.set(id, el);
  return el;
}
async function mockFetch(url) {
  if (url.includes('/api/lms/tasks')) return { ok: true, status: 200, json: async () => ({ items: [{ id: 't1', prospect_id: 'p1', title: 'Call founder', first_name: 'Ana', last_name: 'Lee', email: 'ana@x.io', company: 'X', due_at: '2020-01-01', overdue: true, priority: 'high', status: 'open' }] }) };
  if (url.includes('/api/lms/lists')) return { ok: true, status: 200, json: async () => ({ items: [{ id: 'l1', name: 'VIP SaaS', member_count: 4 }] }) };
  if (url.includes('/api/lms/duplicates')) return { ok: true, status: 200, json: async () => ({ clusters: [{ key: 'ana@x.io', reason: 'Same email address', primary_id: 'p1', members: [{ id: 'p1', first_name: 'Ana', last_name: 'Lee', score: 90 }, { id: 'p2', first_name: 'Ana', last_name: 'Lee', score: 40 }] }] }) };
  if (url.includes('/api/lms/leads/p1/timeline')) return { ok: true, status: 200, json: async () => ({ success: true, score_breakdown: { score: 85, grade: 'A', factors: [{ label: 'Verified work email', points: 30 }] }, events: [{ type: 'note', title: 'Discovery Call', detail: 'Qualified', at: '' }] }) };
  return { ok: true, status: 200, json: async () => ({}) };
}
const ctx = {
  console, setTimeout, clearTimeout, setInterval: () => 0, clearInterval: () => {},
  URLSearchParams, encodeURIComponent, decodeURIComponent, Math, Date, JSON, Set, Map, Array, Object, String, Number, Boolean,
  fetch: mockFetch, authFetch: mockFetch, authToken: () => 't',
  window: { location: { hash: '', search: '', pathname: '/' }, addEventListener(){}, history: { replaceState(){} }, scrollTo(){} },
  document: { documentElement: mkEl('html'), getElementById: mkEl, querySelector: () => null, querySelectorAll: () => [], addEventListener(){}, createElement: () => mkEl('div'), body: mkEl('body') },
};
ctx.globalThis = ctx;
vm.createContext(ctx);
vm.runInContext(code, ctx);
(async () => {
  if (ctx.lmsGradeOf({ score: 82 }) !== 'A') throw new Error('Grade A mismatch');
  if (ctx.fmtUsd(12500) !== '$12,500') throw new Error('fmtUsd mismatch');
  await ctx.loadLmsTasksView();
  if (!mkEl('prospects-tasks-view').innerHTML.includes('Call founder')) throw new Error('Tasks view failed');
  await ctx.loadLmsListsAndDedupView();
  if (!mkEl('prospects-lists-view').innerHTML.includes('VIP SaaS') || !mkEl('prospects-lists-view').innerHTML.includes('Merge (2)')) throw new Error('Lists/Dedup view failed');
  ctx.openBrainInlineKey('APOLLO_API_KEY', 'apollo');
  if (mkEl('brain-inline-key-box').style.display !== 'block') throw new Error('Inline AI key box failed');
  console.log('LMS_VM_OK');
})().catch(e => { console.error(e); process.exit(1); });
"""
    proc = subprocess.run(["node", "-e", vm_script, str(app_js)], capture_output=True, text=True, timeout=15)
    assert proc.returncode == 0, f"VM failed: {proc.stderr}\n{proc.stdout}"
    assert "LMS_VM_OK" in proc.stdout
