"""Regression tests for Apollo multi-facet search, saved segments, waterfall enrichment,
Spintax + fallback template rendering, DNS/DNSBL deliverability scoring, and VeloReach showcase HTML.
"""

from __future__ import annotations

import asyncio
import json
import os
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

import sellbird.dashboard as dash
import sellbird.deliverability as deliv
from sellbird.email_style import render_spintax, render_template_text
from sellbird.models.campaign import Campaign, EmailStep
from sellbird.models.company import Company
from sellbird.models.prospect import Prospect
from sellbird.state import StateManager

ORIGIN = "http://127.0.0.1:5555"
REPO_ROOT = Path(__file__).resolve().parent.parent
WEB_DIR = REPO_ROOT / "sellbird" / "web"


@pytest.fixture
def apollo_env(tmp_path, monkeypatch):
    (tmp_path / "data").mkdir()
    db = tmp_path / "data" / "sellbird.db"
    env_file = tmp_path / ".env"
    env_file.write_text("GEMINI_API_KEY=AIza-test-key\n", encoding="utf-8")
    cfg_file = tmp_path / "sellbird.local.yaml"
    cfg_file.write_text(
        """persona:
  name: Ali Tariq
  company: VeloReach Labs
  role: Founder
  email: ali@veloreach.io
  linkedin: https://linkedin.com/in/alitariq
  tone: direct
product:
  name: VeloReach
  description: Autonomous outbound intelligence & email marketing suite
  pricing: Open source
  key_benefits:
    - Autonomous lead discovery and DNS deliverability checks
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
sender:
  from_name: Ali Tariq
compliance:
  postal_address: 100 Market St, San Francisco, CA 94105
  unsubscribe_text: Reply stop to opt out.
""",
        encoding="utf-8",
    )
    monkeypatch.setattr(dash, "PROJECT_ROOT", tmp_path)
    monkeypatch.setattr(dash, "ENV_FILE", env_file)
    monkeypatch.setattr(dash, "CONFIG_FILE", cfg_file)
    monkeypatch.setattr(dash, "DB_PATH", db)
    monkeypatch.setattr(dash, "PID_FILE", tmp_path / "data" / "sellbird.pid")
    monkeypatch.setattr(dash, "LOG_FILE", tmp_path / "data" / "sellbird.log")
    monkeypatch.setattr(dash, "_resolve_config_file", lambda: cfg_file)
    monkeypatch.setattr(dash, "_offer_config_file", lambda: cfg_file)
    dash.token_store.configure(tmp_path / "data" / "dashboard-token")
    monkeypatch.setenv("GEMINI_API_KEY", "AIza-test-key")

    sm = StateManager(db_path=str(db))
    asyncio.run(sm.init_db())
    token = dash.token_store.get()
    headers = {"Authorization": f"Bearer {token}", "Origin": ORIGIN}
    orig_env = dict(os.environ)
    try:
        with TestClient(dash.app, base_url=ORIGIN, headers=headers) as client:
            yield client, headers, sm, db
    finally:
        for k in list(os.environ):
            if k not in orig_env:
                os.environ.pop(k, None)
        for k, v in orig_env.items():
            if os.environ.get(k) != v:
                os.environ[k] = v


def test_spintax_and_fallback_merge_determinism():
    tmpl = "{Hi|Hello|Hey} {{first_name|there}}, saw {{company|your team}} scaling {outbound|pipeline}."
    p_full = {"first_name": "Sarah", "company": "Northwind Labs"}
    p_blank = {"first_name": "", "company": ""}

    r1 = render_template_text(tmpl, p_full, seed="lead-1:1")
    r2 = render_template_text(tmpl, p_full, seed="lead-1:1")
    assert r1 == r2
    assert "Sarah" in r1
    assert "Northwind Labs" in r1
    assert "{{" not in r1 and "}}" not in r1
    assert "|" not in r1

    rb = render_template_text(tmpl, p_blank, seed="lead-2:1")
    assert "there" in rb
    assert "your team" in rb
    assert "{{" not in rb

    # Different seeds pick among valid options without mutating plain single-option text
    assert render_spintax("Plain {only_one} stays cleanly.", seed="x") == "Plain {only_one} stays cleanly."


def test_deliverability_audit_scoring_branches(monkeypatch):
    bad_dom = deliv.deliverability_audit("not a valid domain!!!")
    assert bad_dom["ok"] is False
    assert bad_dom["score"] == 0
    assert bad_dom["grade"] == "F"
    assert bad_dom["ready_for_cold_email"] is False

    monkeypatch.setattr(
        deliv,
        "dns_checks",
        lambda d, dkim_selector="": [
            deliv.Check("MX", deliv.OK, "mx.example.com"),
            deliv.Check("SPF", deliv.OK, "v=spf1 include:_spf.resend.com ~all"),
            deliv.Check("DKIM", deliv.OK, "selector resend._domainkey found"),
            deliv.Check("DMARC", deliv.OK, "p=quarantine"),
        ],
    )
    monkeypatch.setattr(deliv, "check_domain_blocklists", lambda d: [deliv.Check("Blocklist", deliv.OK, "clean")])
    monkeypatch.setattr(deliv, "check_domain_age", lambda d: deliv.Check("Domain age", deliv.OK, "420 days"))

    green = deliv.deliverability_audit("acme.io")
    assert green["ok"] is True
    assert green["score"] == 100
    assert green["grade"] == "A"
    assert green["ready_for_cold_email"] is True
    assert len(green["checks"]) == 6

    monkeypatch.setattr(
        deliv,
        "dns_checks",
        lambda d, dkim_selector="": [
            deliv.Check("MX", deliv.FAIL, "no MX records"),
            deliv.Check("SPF", deliv.WARN, "softfail missing"),
        ],
    )
    monkeypatch.setattr(
        deliv,
        "check_domain_blocklists",
        lambda d: [deliv.Check("DNSBL Blocklist", deliv.FAIL, "listed on dbl.spamhaus.org")],
    )
    red = deliv.deliverability_audit("badmail.io", include_age=False)
    assert red["ready_for_cold_email"] is False
    assert red["score"] < 50
    assert red["grade"] == "F"


def test_apollo_search_segments_enrich_and_launch_endpoints(apollo_env, monkeypatch):
    client, _, sm, _ = apollo_env

    async def _seed():
        await sm.add_company(
            Company(
                id="c-react",
                name="ReactFlow AI",
                domain="reactflow.ai",
                location="Austin, TX",
                industry="SaaS",
                tech_stack=["react", "hubspot"],
            )
        )
        await sm.add_company(
            Company(
                id="c-shop",
                name="ShopifyLocal",
                domain="shopifylocal.com",
                location="Chicago, IL",
                industry="Retail",
                tech_stack=["shopify"],
            )
        )
        await sm.add_prospect(
            Prospect(
                id="p1",
                company_id="c-react",
                first_name="Maya",
                last_name="Lin",
                email="maya@reactflow.ai",
                email_status="verified",
                title="Co-Founder",
                seniority="founder",
                company="ReactFlow AI",
                score=92,
                tags="saas, hot",
                status="new",
            )
        )
        await sm.add_prospect(
            Prospect(
                id="p2",
                company_id="c-shop",
                first_name="Liam",
                last_name="Brooks",
                email="",
                email_status="unknown",
                title="Marketing Manager",
                seniority="manager",
                company="ShopifyLocal",
                score=54,
                tags="retail",
                status="new",
            )
        )

    asyncio.run(_seed())

    # Multi-facet search: seniority + tech + min_score
    r = client.get("/api/apollo/search?seniority=founder&tech=hubspot&min_score=80")
    assert r.status_code == 200
    body = r.json()
    assert body["total"] == 1
    assert body["items"][0]["id"] == "p1"
    assert "hubspot" in body["items"][0]["company_tech_stack"]

    # Saved smart segments CRUD
    seg_create = client.post(
        "/api/segments",
        json={"name": "Hot Founders", "entity_type": "prospect", "filters": {"seniority": "founder", "min_score": 80}},
    )
    assert seg_create.status_code == 200
    seg_id = seg_create.json()["id"]

    segs = client.get("/api/segments?entity_type=prospect").json()
    assert segs["total"] == 1
    assert segs["items"][0]["filters"]["seniority"] == "founder"

    assert client.delete(f"/api/segments/{seg_id}").status_code == 200
    assert client.get("/api/segments?entity_type=prospect").json()["total"] == 0

    # Waterfall enrichment updates missing email for p2
    import sellbird.integrations.email_finder as ef

    async def _fake_find(first, last, domain, verify=True, env=None, state=None):
        return SimpleNamespace(email=f"{first.lower()}@{domain}", status="verified")

    monkeypatch.setattr(ef, "find_email", _fake_find)
    enr = client.post(
        "/api/apollo/enrich",
        json={"prospect_ids": ["p2"], "verify_emails": True, "profile_sites": False},
    )
    assert enr.status_code == 200
    eb = enr.json()
    assert eb["success"] is True
    assert eb["verified"] == 1

    updated_p2 = asyncio.run(sm.get_prospect("p2"))
    assert updated_p2 is not None and updated_p2.email == "liam@shopifylocal.com"

    # Deliverability endpoint
    monkeypatch.setattr(
        deliv,
        "deliverability_audit",
        lambda domain, **kw: {
            "ok": True,
            "domain": domain or "veloreach.io",
            "score": 94,
            "grade": "A",
            "ready_for_cold_email": True,
            "summary": "All core checks passed.",
            "checks": [{"name": "MX", "status": "ok", "detail": "mx1.resend.com", "unknown": False}],
        },
    )
    audit_res = client.post("/api/deliverability/audit", json={"domain": "veloreach.io"})
    assert audit_res.status_code == 200
    assert audit_res.json()["grade"] == "A"

    # Campaign launch resolves spintax + fallback deterministically
    async def _add_camp():
        c = Campaign(
            id="camp-spintax",
            name="Spintax Sequence",
            channel="email",
            sequence=[
                EmailStep(
                    step=1,
                    delay_days=0,
                    subject="{Quick note|Hello} for {{company|your team}}",
                    body="{Hi|Hey} {{first_name|there}}, let us connect about {{company}}.",
                )
            ],
            status="draft",
            prospect_ids=["p1"],
            target_tags="saas",
        )
        return await sm.add_campaign(c)

    cid = asyncio.run(_add_camp())
    launch_res = client.post(f"/api/campaigns/{cid}/launch")
    assert launch_res.status_code == 200
    assert launch_res.json()["queued_emails"] >= 1

    msgs = asyncio.run(sm.get_outbox(status="pending_review"))
    launched = [m for m in msgs if m["prospect_id"] == "p1" and m["campaign_id"] == cid]
    assert launched
    assert "{{" not in launched[0]["subject"] and "{{" not in launched[0]["body"]
    assert "|" not in launched[0]["subject"] and "|" not in launched[0]["body"]
    assert "Maya" in launched[0]["body"]


def test_welcome_showcase_served_and_csp_clean(apollo_env):
    client, _, _, _ = apollo_env
    r = client.get("/static/welcome.html")
    assert r.status_code == 200
    assert "text/html" in r.headers.get("content-type", "")
    html = r.text
    assert "veloreach" in html.lower()
    assert "https://fonts.googleapis.com" not in html
    assert "https://cdn." not in html
    assert "/static/fonts/ibm-plex-sans-latin.woff2" in html


def test_campaign_preview_and_explicit_bulk_enroll(apollo_env):
    client, _, sm, _ = apollo_env

    async def _seed():
        await sm.add_prospect(
            Prospect(
                id="prev-1",
                first_name="Nadia",
                last_name="Khan",
                email="nadia@peakcloud.io",
                email_status="verified",
                company="PeakCloud",
                score=88,
                tags="cloud",
                status="new",
            )
        )
        c = Campaign(
            id="camp-direct",
            name="Direct Enroll Test",
            channel="email",
            sequence=[
                EmailStep(
                    step=1,
                    delay_days=0,
                    subject="{Quick idea|Brief question} for {{company|your team}}",
                    body="PeakCloud's booking flow looks fast.\n\n{Hi|Hello} {{first_name|there}}, saw {{company}} scaling outbound. Open to a quick chat?",
                )
            ],
            status="draft",
            prospect_ids=[],
        )
        return await sm.add_campaign(c)

    cid = asyncio.run(_seed())

    # Clean preview passes style gate & resolves spintax/merge tags
    clean_prev = client.post(
        "/api/campaigns/preview",
        json={
            "subject": "{Quick note|Brief idea} for {{company}}",
            "body": "{{company}} launched two integrations recently.\n\n{Hi|Hey} {{first_name|there}}, noticed {{company}} shipping fast. Worth a brief chat?",
            "prospect_id": "prev-1",
            "seed": "2",
        },
    )
    assert clean_prev.status_code == 200
    cb = clean_prev.json()
    assert cb["success"] is True
    assert cb["passed"] is True
    assert "PeakCloud" in cb["subject"] and "Nadia" in cb["body"]
    assert "{{" not in cb["body"] and "|" not in cb["body"]

    # AI-slop preview catches unresolved tags & style violations
    slop_prev = client.post(
        "/api/campaigns/preview",
        json={
            "subject": "Let us revolutionize your business today with synergy!!",
            "body": "We guarantee 10x synergy!! Check {{unknown_var}} right now!",
            "prospect_id": "prev-1",
            "seed": "1",
        },
    )
    assert slop_prev.status_code == 200
    sb = slop_prev.json()
    assert sb["passed"] is False
    assert any("unresolved" in it.lower() for it in sb["issues"])
    assert any("exclamation" in it.lower() or "ai-written" in it.lower() for it in sb["issues"])

    # Direct bulk enrollment via explicit prospect_ids (used by Contacts Bulk Bar)
    enroll = client.post(f"/api/campaigns/{cid}/launch", json={"prospect_ids": ["prev-1"]})
    assert enroll.status_code == 200
    eb = enroll.json()
    assert eb["success"] is True
    assert eb["queued_prospects"] == 1
    assert eb["queued_emails"] == 1


def test_apollo_facets_batch_audit_and_campaign_schedule(apollo_env, monkeypatch):
    client, _, sm, _ = apollo_env

    async def _seed():
        await sm.add_company(
            Company(
                id="co- Austin",
                name="Austin Tech Co",
                domain="austintech.io",
                location="Austin, TX",
                industry="SaaS",
                tech_stack=["nextjs", "stripe"],
            )
        )
        await sm.add_prospect(
            Prospect(
                id="p-fac-1",
                company_id="co- Austin",
                first_name="Elena",
                last_name="Rostova",
                email="elena@austintech.io",
                email_status="verified",
                title="CEO",
                seniority="c_suite",
                company="Austin Tech Co",
                score=89,
                tags="vip, saas",
                status="new",
            )
        )
        await sm.add_prospect(
            Prospect(
                id="p-fac-2",
                company_id="co- Austin",
                first_name="Omar",
                last_name="Shah",
                email="omar@austintech.io",
                email_status="risky",
                title="VP Sales",
                seniority="vp",
                company="Austin Tech Co",
                score=72,
                tags="saas",
                status="replied",
            )
        )

    asyncio.run(_seed())

    fac_res = client.get("/api/apollo/facets")
    assert fac_res.status_code == 200
    fb = fac_res.json()
    assert fb["total"] == 2
    assert fb["seniority"]["c_suite"] == 1
    assert fb["seniority"]["vp"] == 1
    assert fb["email_status"]["verified"] == 1
    assert fb["score_buckets"]["85"] == 1
    assert fb["score_buckets"]["70"] == 2
    assert any(t["value"] == "nextjs" and t["count"] == 2 for t in fb["top_techs"])
    assert any(l["value"] == "Austin, TX" and l["count"] == 2 for l in fb["top_locations"])

    monkeypatch.setattr(
        deliv,
        "deliverability_audit",
        lambda domain, **kw: {
            "ok": True,
            "domain": domain,
            "score": 92 if "primary" in domain else 84,
            "grade": "A" if "primary" in domain else "B",
            "ready_for_cold_email": True,
            "summary": f"{domain} clean",
            "checks": [],
        },
    )
    batch_res = client.post(
        "/api/deliverability/audit-batch",
        json={"domains": ["primarymail.io", "backupmail.io"]},
    )
    assert batch_res.status_code == 200
    bb = batch_res.json()
    assert bb["ok"] is True
    assert bb["total"] == 2
    assert bb["avg_score"] == 88
    assert bb["ready_count"] == 2
    assert bb["domains"]["primarymail.io"]["grade"] == "A"

    # Create campaign with Instantly schedule_json persistence
    create_res = client.post(
        "/api/campaigns",
        json={
            "name": "Scheduled Outbound",
            "target_tags": "saas",
            "schedule": {
                "days": ["mon", "wed", "fri"],
                "start_hour": "09:00",
                "end_hour": "17:00",
                "timezone": "America/Chicago",
                "daily_limit": 25,
                "stop_on_reply": True,
                "text_only": True,
            },
            "sequence": [{"step": 1, "delay_days": 0, "subject": "Hello", "body": "Checking in cleanly."}],
        },
    )
    assert create_res.status_code == 200
    cid = create_res.json()["id"]

    camps = client.get("/api/campaigns").json()
    saved = next(c for c in camps if c["id"] == cid)
    assert saved["schedule"]["days"] == ["mon", "wed", "fri"]
    assert saved["schedule"]["daily_limit"] == 25
    assert saved["schedule"]["text_only"] is True

    patch_res = client.patch(
        f"/api/campaigns/{cid}",
        json={"schedule": {"daily_limit": 60, "days": ["tue", "thu"]}},
    )
    assert patch_res.status_code == 200
    camps2 = client.get("/api/campaigns").json()
    updated = next(c for c in camps2 if c["id"] == cid)
    assert updated["schedule"]["daily_limit"] == 60
    assert updated["schedule"]["days"] == ["tue", "thu"]


class _ScheduleCfg:
    class persona:
        name = "Ali"
        email = "ali@veloreach.io"
        company = "VeloReach"
        role = "Founder"
        tone = "direct"

    class product:
        name = "VeloReach"
        description = "Outbound suite"
        pricing = "Open"
        key_benefits = ["Speed"]
        objection_responses = {}

    class channels:
        class email:
            enabled = True
            provider = "smtp"
            max_daily_sends = 50
            send_to_risky = False
            require_approval = False
            max_bounce_rate = 0.05

        class linkedin:
            enabled = False


class _ScheduleEnv:
    instantly_api_key = ""


class _FakeScheduleProvider:
    name = "fake_smtp"
    carries_headers = False

    def __init__(self):
        self.sent: list[dict] = []

    def is_configured(self):
        return True

    async def send_email(self, to_email, subject, body, thread_ref="", in_reply_to="", **kw):
        from sellbird.integrations.mail_provider import SendResult
        self.sent.append({
            "to": to_email,
            "subject": subject,
            "body": body,
            "text_only": kw.get("text_only", False),
        })
        return SendResult(ok=True, message_id=f"<sched-{len(self.sent)}@x>", thread_ref="t1")


@pytest.mark.asyncio
async def test_sender_campaign_daily_limit_and_day_window(tmp_path):
    from datetime import datetime, timezone
    from sellbird.agents.sender import Sender

    sm = StateManager(str(tmp_path / "sched.db"))
    await sm.init_db()
    provider = _FakeScheduleProvider()
    sender = Sender(brain=None, state=sm, config=_ScheduleCfg(), env=_ScheduleEnv())
    sender.provider = provider
    sender.send_pacing = False

    p1 = await sm.add_prospect(Prospect(
        first_name="Alice", last_name="Ng", title="VP", company="Northstar",
        email="alice@northstar.test", email_status="verified", email_verified=True, status="new",
    ))
    p2 = await sm.add_prospect(Prospect(
        first_name="Bob", last_name="Lee", title="CTO", company="Beacon",
        email="bob@beacon.test", email_status="verified", email_verified=True, status="new",
    ))

    # 1. Campaign with daily_limit=1 sends only 1 item in a cycle and holds the 2nd
    all_days = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"]
    c1 = Campaign(
        id="",
        name="Capped Campaign",
        channel="email",
        sequence=[EmailStep(step=1, subject="Northstar ops update", body="Hi {{first_name}}, saw your hiring update.", delay_days=0)],
        prospect_ids=[p1, p2],
        status="draft",
        schedule={"days": all_days, "start_hour": "00:00", "end_hour": "23:59", "timezone": "UTC", "daily_limit": 1},
    )
    c1.id = await sm.add_campaign(c1)
    now_iso = datetime.now(timezone.utc).replace(tzinfo=None).isoformat()
    out_p1 = await sm.add_outbox_item(prospect_id=p1, campaign_id=c1.id, step=1, to_email="alice@northstar.test",
                                      subject="Northstar ops update", body="Hi Alice, saw your hiring update.", status="approved", send_at=now_iso)
    out_p2 = await sm.add_outbox_item(prospect_id=p2, campaign_id=c1.id, step=1, to_email="bob@beacon.test",
                                      subject="Beacon ops update", body="Hi Bob, saw your hiring update.", status="approved", send_at=now_iso)

    await sender._drain_due()
    assert len(provider.sent) == 1
    assert (await sm.get_outbox_item(out_p1))["status"] == "sent"
    assert (await sm.get_outbox_item(out_p2))["status"] == "approved"

    # 2. Campaign restricted to a weekday that is NOT today holds all items
    today_code = all_days[datetime.now(timezone.utc).weekday()]
    other_day = next(d for d in all_days if d != today_code)
    c2 = Campaign(
        id="",
        name="Off-Day Campaign",
        channel="email",
        sequence=[EmailStep(step=1, subject="Hello", body="Hi there, checking timing.", delay_days=0)],
        prospect_ids=[p2],
        status="draft",
        schedule={"days": [other_day], "start_hour": "00:00", "end_hour": "23:59", "timezone": "UTC", "daily_limit": 20},
    )
    c2.id = await sm.add_campaign(c2)
    out_off = await sm.add_outbox_item(prospect_id=p2, campaign_id=c2.id, step=1, to_email="bob@beacon.test",
                                       subject="Timing check", body="Hi there, checking timing.", status="approved", send_at=now_iso)
    # Mark p2 item from c1 as cancelled so only c2 is pending
    await sm.update_outbox_item(out_p2, status="cancelled", error="test cleanup")

    await sender._drain_due()
    assert len(provider.sent) == 1
    assert (await sm.get_outbox_item(out_off))["status"] == "approved"


@pytest.mark.asyncio
async def test_sender_campaign_stop_on_reply_false_and_text_only(tmp_path):
    from datetime import datetime, timezone
    from sellbird.agents.sender import Sender

    sm = StateManager(str(tmp_path / "stop_text.db"))
    await sm.init_db()
    provider = _FakeScheduleProvider()
    sender = Sender(brain=None, state=sm, config=_ScheduleCfg(), env=_ScheduleEnv())
    sender.provider = provider
    sender.send_pacing = False

    replied_id = await sm.add_prospect(Prospect(
        first_name="Clara", last_name="Vance", title="Head of Ops", company="Vance Co",
        email="clara@vance.test", email_status="verified", email_verified=True, status="replied",
    ))
    opted_out_id = await sm.add_prospect(Prospect(
        first_name="Dan", last_name="Roy", title="Ops", company="Roy Co",
        email="dan@roy.test", email_status="verified", email_verified=True, status="opted_out",
    ))

    all_days = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"]
    camp = Campaign(
        id="",
        name="Nurture Plain Text",
        channel="email",
        sequence=[EmailStep(step=2, subject="Following up", body="<p>Hi <b>Clara</b>, saw your team update.</p>", delay_days=2)],
        prospect_ids=[replied_id, opted_out_id],
        status="active",
        schedule={
            "days": all_days,
            "start_hour": "00:00",
            "end_hour": "23:59",
            "timezone": "UTC",
            "daily_limit": 20,
            "stop_on_reply": False,
            "text_only": True,
        },
    )
    camp.id = await sm.add_campaign(camp)
    now_iso = datetime.now(timezone.utc).replace(tzinfo=None).isoformat()
    out_replied = await sm.add_outbox_item(
        prospect_id=replied_id, campaign_id=camp.id, step=2, to_email="clara@vance.test",
        subject="Following up", body="<p>Hi <b>Clara</b>, saw your team update.</p>", status="approved", send_at=now_iso,
    )
    out_opted = await sm.add_outbox_item(
        prospect_id=opted_out_id, campaign_id=camp.id, step=2, to_email="dan@roy.test",
        subject="Following up", body="Hi Dan, saw your team update.", status="approved", send_at=now_iso,
    )

    # Handler-style reply cancellation with respect_stop_on_reply=True preserves Clara's row
    cancelled_for_replied = await sm.cancel_pending_outbox_for_prospect(replied_id, respect_stop_on_reply=True)
    assert cancelled_for_replied == 0

    await sender._drain_due()
    assert len(provider.sent) == 1
    assert provider.sent[0]["to"] == "clara@vance.test"
    assert provider.sent[0]["text_only"] is True
    assert "<p>" not in provider.sent[0]["body"]
    assert "<b>" not in provider.sent[0]["body"]
    assert "Hi Clara, saw your team update." in provider.sent[0]["body"]

    # Opted-out prospect MUST still be cancelled even when stop_on_reply=False
    opted_row = await sm.get_outbox_item(out_opted)
    assert opted_row["status"] == "cancelled"
    sent_row = await sm.get_outbox_item(out_replied)
    assert sent_row["status"] == "sent"


@pytest.mark.asyncio
async def test_sender_native_staging_renders_spintax_and_ab_split(tmp_path):
    from sellbird.agents.sender import Sender

    sm = StateManager(str(tmp_path / "native_ab.db"))
    await sm.init_db()
    provider = _FakeScheduleProvider()
    sender = Sender(brain=None, state=sm, config=_ScheduleCfg(), env=_ScheduleEnv())
    sender.provider = provider
    sender.send_pacing = False

    p1 = await sm.add_prospect(Prospect(
        first_name="Elena", last_name="Park", title="Founder", company="Park Dental",
        email="elena@parkdental.test", email_status="verified", email_verified=True, status="new",
    ))
    p2 = await sm.add_prospect(Prospect(
        first_name="", last_name="Ops", title="Director", company="Harbor Clinics",
        email="ops@harbor.test", email_status="verified", email_verified=True, status="new",
    ))

    camp = Campaign(
        id="",
        name="Native AB Spintax",
        channel="email",
        sequence=[
            EmailStep(
                step=1,
                delay_days=0,
                subject="{Idea|Note} for {{company}}",
                body="{Hi|Hello} {{first_name|there}}, noticed {{company}} opened another clinic.",
                subject_b="Different angle for {{company}}",
                body_b="{Hey|Hi} {{first_name|team}}, saw {{company}}'s hiring update.",
            )
        ],
        prospect_ids=[p1, p2],
        status="draft",
    )
    camp.id = await sm.add_campaign(camp)

    await sender._stage_campaign_native(camp)
    rows = await sm.get_outbox(status="approved")
    assert len(rows) == 2

    by_email = {r["to_email"]: r for r in rows}
    row_a = by_email["elena@parkdental.test"]
    row_b = by_email["ops@harbor.test"]

    assert row_a["variant"] == "A"
    assert row_b["variant"] == "B"
    # Spintax & fallback tags resolved completely (no braces left)
    assert "{" not in row_a["subject"] and "{" not in row_a["body"]
    assert "Park Dental" in row_a["subject"] and "Elena" in row_a["body"]
    assert row_b["subject"] == "Different angle for Harbor Clinics"
    assert "{" not in row_b["body"] and "team" in row_b["body"]
    # Possessive grammar preserved when company ends in 's'
    assert "Harbor Clinics' hiring update" in row_b["body"]


def test_pipeline_interested_and_accepted_offer_parity(apollo_env):
    client, _, sm, db = apollo_env
    import sqlite3

    async def _seed():
        await sm.add_prospect(Prospect(
            id="p-int", first_name="A", last_name="One", email="a1@x.test", status="interested",
        ))
        await sm.add_prospect(Prospect(
            id="p-acc", first_name="B", last_name="Two", email="b2@x.test", status="accepted_offer",
        ))
        await sm.add_prospect(Prospect(
            id="p-wait", first_name="C", last_name="Three", email="c3@x.test", status="contacted",
        ))
        await sm.add_prospect(Prospect(
            id="p-lost", first_name="D", last_name="Four", email="d4@x.test", status="interested",
        ))
        await sm.add_outbox_item(
            prospect_id="p-int", to_email="a1@x.test", subject="Hi", body="Body",
            send_at="2026-10-01T12:00:00", status="sent", kind="sequence",
        )
        await sm.add_outbox_item(
            prospect_id="p-acc", to_email="b2@x.test", subject="Hi", body="Body",
            send_at="2026-10-01T12:00:00", status="sent", kind="sequence",
        )
        await sm.add_outbox_item(
            prospect_id="p-wait", to_email="c3@x.test", subject="Hi", body="Body",
            send_at="2026-10-01T12:00:00", status="sent", kind="sequence",
        )

    asyncio.run(_seed())
    with sqlite3.connect(db) as conn:
        conn.execute(
            "INSERT INTO conversations (id, prospect_id, intent, stage, updated_at) "
            "VALUES ('conv-lost', 'p-lost', 'not_interested', 'closed_lost', '2026-10-05')"
        )
        conn.commit()

    stats = client.get("/api/stats").json()
    assert stats["pipeline"]["interested"] == 2
    assert stats["pipeline"]["closed_out"] == 1
    assert stats["pipeline"]["contacted"] == 1
    assert stats["funnel"]["sent"] == 4
    assert stats["funnel"]["replied"] == 3

    awaiting = client.get("/api/conversations?awaiting=true").json()
    awaiting_pids = {r["prospect_id"] for r in awaiting}
    assert "p-wait" in awaiting_pids
    assert "p-int" not in awaiting_pids
    assert "p-acc" not in awaiting_pids

    live = {s["label"]: s for s in client.get("/api/live-status").json()["steps"]}
    assert live["Replies"]["done"] == 3


def test_setup_status_verifiers_and_settings_calendar_parity(apollo_env, monkeypatch):
    client, _, _, _ = apollo_env
    for k in (
        "REOON_API_KEY", "ZEROBOUNCE_API_KEY", "HUNTER_API_KEY",
        "MILLIONVERIFIER_API_KEY", "REACHER_URL",
        "CALENDAR_PROVIDER", "CALCOM_API_URL", "GOOGLE_CALENDAR_ID",
        "GOOGLE_CALENDAR_ACCESS_TOKEN", "M365_CALENDAR_ACCESS_TOKEN",
        "FETCH_RENDER_JS", "SCAVIO_API_KEY", "TINYFISH_API_KEY",
    ):
        monkeypatch.delenv(k, raising=False)

    def _verifier_done():
        checks = {c["id"]: c for c in client.get("/api/setup-status").json()["checks"]}
        return checks["verifier"]["done"]

    assert _verifier_done() is False

    # Reacher URL alone satisfies verifier check
    assert client.post("/api/settings/env", json={"REACHER_URL": "http://127.0.0.1:8080"}).json()["success"] is True
    assert _verifier_done() is True

    # Reset Reacher and test MillionVerifier key
    assert client.post("/api/settings/env", json={"REACHER_URL": "", "MILLIONVERIFIER_API_KEY": "mv-test-123"}).json()["success"] is True
    assert _verifier_done() is True

    save_cal = client.post(
        "/api/settings/env",
        json={
            "CALENDAR_PROVIDER": "google",
            "CALCOM_API_URL": "https://cal.example.com/v2",
            "GOOGLE_CALENDAR_ID": "team@example.com",
            "GOOGLE_CALENDAR_ACCESS_TOKEN": "ya29.super-secret-google-token",
            "M365_CALENDAR_ACCESS_TOKEN": "eyJ.super-secret-m365-token",
            "FETCH_RENDER_JS": "false",
            "SCAVIO_API_KEY": "scv-secret-1",
            "TINYFISH_API_KEY": "tf-secret-2",
        },
    )
    assert save_cal.status_code == 200
    assert save_cal.json()["success"] is True

    res = client.get("/api/settings")
    assert res.status_code == 200
    assert "super-secret-google-token" not in res.text
    assert "super-secret-m365-token" not in res.text
    assert "scv-secret-1" not in res.text
    assert "tf-secret-2" not in res.text

    got = res.json()
    assert got["calendar_provider"] == "google"
    assert got["calcom_api_url"] == "https://cal.example.com/v2"
    assert got["google_calendar_id"] == "team@example.com"
    assert got["google_calendar_access_token_set"] is True
    assert got["m365_calendar_access_token_set"] is True
    assert got["fetch_render_js"] is False
    assert got["scavio_api_key_set"] is True
    assert got["tinyfish_api_key_set"] is True


def test_campaign_clone_schedule_launch_skipped_unverified_and_inbox_pool(apollo_env):
    client, _, sm, db = apollo_env
    from sellbird.mailboxes import MailboxStore

    async def _seed():
        await sm.add_prospect(Prospect(
            id="p-guess-auto", first_name="Gus", last_name="One", company="Acme Labs",
            email="gus@acme-labs.io", email_status="guess", tags="saas", status="new",
        ))
        await sm.add_prospect(Prospect(
            id="p-ver-auto", first_name="Vera", last_name="Two", company="Acme Labs",
            email="vera@acme-labs.io", email_status="verified", tags="saas", status="new",
        ))
        c = Campaign(
            id="camp-parity",
            name="Parity Sequence",
            channel="email",
            sequence=[EmailStep(step=1, delay_days=0, subject="Hi {{company}}", body="Hi {{first_name}}, quick note.")],
            status="draft",
            target_tags="saas",
            schedule={
                "days": ["tue", "thu"],
                "start_hour": "10:00",
                "end_hour": "16:00",
                "timezone": "America/Los_Angeles",
                "daily_limit": 15,
                "stop_on_reply": False,
                "text_only": True,
            },
        )
        await sm.add_campaign(c)
        mb = MailboxStore(str(db))
        return await mb.add_mailbox(
            mailbox_id="mbx_alias", address="alias@example.com",
            provider="smtp", connection="smtp", display_name="Alias",
        )

    mb_id = asyncio.run(_seed())
    assert client.post("/api/campaigns/camp-parity/inboxes", json={"inboxes": ["main", mb_id]}).json()["success"] is True

    # GET /api/campaigns exposes inboxes + inbox_ids matching POST /api/campaigns/{id}/inboxes
    camps = client.get("/api/campaigns").json()
    camp_view = next(c for c in camps if c["id"] == "camp-parity")
    assert camp_view["inboxes"] == sorted(["main", mb_id])
    assert camp_view["inbox_ids"] == sorted(["main", mb_id])

    # Clone preserves delivery schedule
    clone_res = client.post("/api/campaigns/camp-parity/clone")
    assert clone_res.status_code == 200
    cloned_id = clone_res.json()["id"]
    camps_after = client.get("/api/campaigns").json()
    cloned = next(c for c in camps_after if c["id"] == cloned_id)
    assert cloned["schedule"]["days"] == ["tue", "thu"]
    assert cloned["schedule"]["daily_limit"] == 15
    assert cloned["schedule"]["text_only"] is True
    assert cloned["schedule"]["stop_on_reply"] is False

    # Launch reports skipped_unverified in both auto and explicit modes
    explicit_skip = client.post(
        "/api/campaigns/camp-parity/launch",
        json={"prospect_ids": ["p-guess-auto"], "include_unverified": False},
    ).json()
    assert explicit_skip["queued_prospects"] == 0
    assert explicit_skip["skipped_unverified"] == 1

    auto_launch = client.post(
        "/api/campaigns/camp-parity/launch",
        json={"target_tags": "saas", "include_unverified": False},
    ).json()
    assert auto_launch["queued_prospects"] == 1
    assert auto_launch["skipped_unverified"] == 1

    include_launch = client.post(
        "/api/campaigns/camp-parity/launch",
        json={"target_tags": "saas", "include_unverified": True},
    ).json()
    assert include_launch["queued_prospects"] == 1
    assert include_launch["skipped_unverified"] == 0


def test_enrichment_matrix_returns_up_to_200_recent_companies(apollo_env):
    client, _, sm, _ = apollo_env

    async def _seed():
        for i in range(75):
            await sm.add_company(Company(id=f"c-lim-{i}", name=f"Co {i}", domain=f"co{i}.example.com"))

    asyncio.run(_seed())
    res = client.get("/api/enrichment/columns")
    assert res.status_code == 200
    body = res.json()
    assert len(body["companies"]) == 75
