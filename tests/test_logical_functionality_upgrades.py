"""Regression tests covering logical fixes & closed-loop functionality upgrades."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
import json

import pytest
from fastapi.testclient import TestClient

from harvey_brain.profile import DEFAULT_PROFILES, select
from harvey_brain.schemas import resolve_response_format
from sellbird.agents.enricher import ClayEnricher
from sellbird.agents.handler import Handler
from sellbird.agents.researcher import DeepResearcher
from sellbird.config import EnvConfig, SellbirdConfig
from sellbird.export import to_csv
import sellbird.integrations.email_finder as ef
from sellbird.models.campaign import Campaign, EmailStep
from sellbird.models.company import Company
from sellbird.models.conversation import Conversation, Message
from sellbird.models.prospect import Prospect
from sellbird.state import HELD_FOR_REVIEW, StateManager


def _cfg(**extra) -> SellbirdConfig:
    base = {
        "product": {
            "name": "Sellbird",
            "description": "Autonomous outbound sales engine",
            "pricing": "$499/mo",
            "key_benefits": ["Books qualified B2B meetings on autopilot"],
            "objection_responses": {},
            "offer": {"entry": "a 10-minute deliverability audit", "booking_url": "https://cal.com/sellbird/15m"},
        },
        "icp": {
            "titles": ["CEO", "Founder"],
            "industries": ["SaaS"],
            "company_size": "10-50",
            "geography": ["US"],
        },
        "persona": {
            "name": "Ali",
            "email": "ali@sellbird.example",
            "company": "Sellbird",
            "role": "Founder",
            "linkedin": "",
            "tone": "direct",
        },
        "compliance": {"postal_address": "100 Market St, SF, CA"},
    }
    base.update(extra)
    return SellbirdConfig(**base)


@pytest.mark.asyncio
async def test_handler_ooo_with_return_date_preserves_outbox_and_captures_referral(tmp_path, monkeypatch):
    state = StateManager(str(tmp_path / "handler.db"))
    await state.init_db()
    pid = await state.add_prospect(Prospect(
        id="", first_name="Jane", last_name="Doe", email="jane@acme.example",
        company="Acme", status="contacted",
    ))
    await state.add_outbox_item(
        prospect_id=pid,
        campaign_id="c1",
        kind="sequence",
        step=2,
        to_email="jane@acme.example",
        subject="Following up",
        body="Just checking back in.",
        send_at=(datetime.now(timezone.utc) + timedelta(days=1)).replace(tzinfo=None).isoformat(),
        status="approved",
    )

    class StubBrain:
        paused_reason = ""
        def load_prompt(self, *a, **kw):
            return "Write a concise polite reply."
        async def think_json(self, *a, **kw):
            return {"intent": "ooo"}
        async def think(self, prompt, **kw):
            if "Classify" in prompt or "intent" in prompt.lower():
                return "ooo"
            return "Happy to reach out to them."

    handler = Handler(StubBrain(), state, _cfg(channels={"email": {"provider": "smtp"}}), EnvConfig())

    assert Handler._extract_ooo_return_date("Back after invalid-date-token") == ""
    await handler._process_reply(
        "jane@acme.example",
        "I am out of office returning on 2099-12-15.",
        "u-ooo",
    )
    assert await state.get_setting(f"ooo_until:{pid}") == "2099-12-15"
    # Pending sequence email stays approved for Sender._ooo_hold instead of being cancelled
    assert len(await state.get_outbox(status="approved", kind="sequence")) == 1
    assert (await state.get_prospect(pid)).status == "contacted"

    # Now wrong_person reply extracts warm referral at same corporate domain
    async def _wp(*a, **kw):
        return "wrong_person"
    monkeypatch.setattr(handler, "_classify_intent", _wp)
    await handler._process_reply(
        "jane@acme.example",
        "Not the right person here — please reach out to bob.smith@acme.example instead.",
        "u-wp",
    )
    ref = await state.get_prospect_by_email("bob.smith@acme.example")
    assert ref is not None
    assert ref.source == "referral"
    assert ref.company == "Acme"


@pytest.mark.asyncio
async def test_handler_auto_reply_headers_closed_thread_and_supersedes_pending_reply(tmp_path):
    state = StateManager(str(tmp_path / "hdr.db"))
    await state.init_db()
    pid = await state.add_prospect(Prospect(
        id="", first_name="Sam", last_name="Lee", email="sam@beta.example",
        company="Beta", status="contacted",
    ))
    cid = await state.add_conversation(Conversation(
        id="", prospect_id=pid, campaign_id="", channel="email",
        thread=[Message(sender="prospect", content="Initial note")],
        intent="question", stage="engaged", status="closed",
    ))
    stale_id = await state.add_outbox_item(
        prospect_id=pid, conversation_id=cid, kind="reply",
        to_email="sam@beta.example", subject="Re: Beta", body="Old draft",
        send_at=datetime.now(timezone.utc).replace(tzinfo=None).isoformat(),
        status="pending_review",
    )

    class QuestionBrain:
        paused_reason = ""
        def load_prompt(self, *a, **kw):
            return "Answer clearly and concisely."
        async def think_json(self, *a, **kw):
            return {"intent": "question"}
        async def think(self, prompt, **kw):
            if "Classify" in prompt or "intent" in prompt.lower():
                return "question"
            return "We integrate natively with HubSpot and Pipedrive in under ten minutes."

    handler = Handler(QuestionBrain(), state, _cfg(channels={"email": {"provider": "smtp"}}), EnvConfig())
    handler.provider = SimpleNamespace(name="smtp")

    # Auto-Submitted header routes straight to OOO
    await handler._process_reply(
        "sam@beta.example", "Automated notice.", "u-auto",
        reply_meta={"headers": {"Auto-Submitted": "auto-replied"}},
    )
    convos = await state.get_conversations_by_status("needs_human")
    assert len(convos) == 1 and convos[0].id == cid and convos[0].intent == "ooo"

    # Re-open and test newer reply supersedes stale pending_review reply
    await state.update_conversation(cid, status="open")
    await handler._process_reply(
        "sam@beta.example", "Do you integrate with HubSpot?", "u-q2",
        reply_meta={"subject": "Beta intro"},
    )
    stale = await state.get_outbox_item(stale_id)
    assert stale["status"] == "cancelled"
    assert len(await state.get_outbox(status="pending_review", kind="reply")) == 1


@pytest.mark.asyncio
async def test_state_paused_campaign_outbox_orphan_release_and_bandit_stats(tmp_path):
    state = StateManager(str(tmp_path / "state.db"))
    await state.init_db()
    p1 = await state.add_prospect(Prospect(
        id="", first_name="A", last_name="One", email="a@one.example",
        email_status="verified", score=90, status="new",
    ))
    p2 = await state.add_prospect(Prospect(
        id="", first_name="B", last_name="Two", email="b@two.example",
        email_status="verified", score=40, status="new",
    ))
    p3 = await state.add_prospect(Prospect(
        id="", first_name="C", last_name="Three", email="c@three.example",
        email_status="verified", score=85, status="meeting",
    ))
    assert await state.count_writable_prospects(min_score=70) == 1

    cid = await state.add_campaign(Campaign(
        id="", name="PausedCamp", status="paused", prospect_ids=[p1, p3], framework="pas",
        sequence=[EmailStep(step=1, subject="Hi", body="Body")],
    ))
    await state.queue_prospect_if_unsent(p1)
    oid = await state.add_outbox_item(
        prospect_id=p1, campaign_id=cid, kind="sequence", step=1,
        to_email="a@one.example", subject="Hi", body="Body",
        send_at=datetime.now(timezone.utc).replace(tzinfo=None).isoformat(),
        status="approved",
    )

    # Paused campaign items skipped when active_campaigns_only=True
    assert await state.get_outbox(status="approved", active_campaigns_only=True) == []
    # Rejecting the last outbox row releases orphaned 'queued' p1 back to 'new'
    await state.reject_outbox_item(oid)
    assert (await state.get_prospect(p1)).status == "new"

    # Stats & framework_stats count meeting win and expose framework
    await state.update_campaign(cid, status="active")
    cstats = await state.get_campaign_stats()
    assert cstats[0]["framework"] == "pas"
    assert "positive_reply_rate" in cstats[0]
    await state.update_prospect_status(p1, "contacted")
    fstats = await state.framework_stats()
    assert fstats["pas"] == (1, 2)  # p3 ('meeting') wins, p1 ('contacted') finishes without win


def test_harvey_brain_schema_array_tasks_and_copilot_profile():
    assert resolve_response_format("json_schema", task="write_sequence", supports_json_schema=True) is None
    assert resolve_response_format("json_schema", task="score_contacts", supports_json_schema=True) is None
    assert select("copilot", "copilot_chat", DEFAULT_PROFILES)[0] == "copilot"


@pytest.mark.asyncio
async def test_researcher_enricher_and_email_finder_cascade(tmp_path, monkeypatch):
    state = StateManager(str(tmp_path / "agents.db"))
    await state.init_db()
    cid = await state.add_company(Company(id="", name="Acme", domain="acme.example", website="https://acme.example"))

    res_brain = SimpleNamespace(paused_reason="")
    async def fake_res_json(prompt, **kw):
        return {
            "summary": "Acme ships logistics APIs.",
            "icp_fit": "Strong fit",
            "opening_hook": "Saw Series A.",
            "verified_facts": [
                {"fact": "Fact 1", "evidence_url": "https://acme.example/about"},
                {"fact": "Fact 2", "evidence_url": "https://acme.example/about"},
            ],
            "decision_makers": [{"name": "Jane Doe", "title": "CEO", "evidence_url": "https://acme.example/about"}],
            "recent_triggers": [{"type": "Funding", "detail": "Raised $5M Series A", "evidence_url": "https://acme.example/about"}],
        }
    res_brain.think_json = fake_res_json
    researcher = DeepResearcher(res_brain, state, _cfg(), EnvConfig())
    monkeypatch.setattr(researcher, "_search_web", lambda *a, **kw: _async_val([]))
    monkeypatch.setattr(researcher, "_check_public_osint", lambda *a, **kw: _async_val([]))
    monkeypatch.setattr(
        "sellbird.agents.researcher.fetch_page",
        lambda url, **kw: _async_val(SimpleNamespace(ok=True, final_url=url, markdown="Acme logistics Series A")),
    )
    out = await researcher.research_company({"id": cid, "name": "Acme", "domain": "acme.example"})
    assert out["ok"] and out["observations_written"] == 3  # REGISTRY_VERIFIED + DECISION_MAKER_TITLE + FUNDING_ROUND

    # ClayEnricher batch mode skips already populated cell on second run
    await state.add_enrichment_column(name="Pricing", prompt="What is pricing?")
    calls = 0
    enr_brain = SimpleNamespace(paused_reason="")
    async def fake_enr_json(prompt, **kw):
        nonlocal calls
        calls += 1
        return {"value": "$99/mo", "evidence_url": "https://acme.example", "confidence": 0.9}
    enr_brain.think_json = fake_enr_json
    enricher = ClayEnricher(enr_brain, state, _cfg(), EnvConfig())
    monkeypatch.setattr(
        "sellbird.integrations.stealth_fetch.fetch_page",
        lambda url, **kw: _async_val(SimpleNamespace(ok=True, final_url=url, markdown="Pricing $99/mo")),
    )
    assert await enricher.run(limit=5) == 1
    assert await enricher.run(limit=5) == 0
    assert calls == 1

    # Email finder cascades on invalid first guess to valid alternate
    monkeypatch.setattr(ef, "get_mx_host", lambda d: _async_val("aspmx.l.google.com"))
    monkeypatch.setattr(ef, "_hunter_api_key", lambda: "")
    async def fake_reoon(email, key):
        if email == "jdoe@acme.example":
            return {"status": "valid", "catch_all": False}
        return {"status": "invalid", "catch_all": False}
    monkeypatch.setattr(ef, "verify_reoon", fake_reoon)
    eres = await ef.find_email("Jane", "Doe", "acme.example", env=SimpleNamespace(reoon_api_key="rk", reacher_url="", zerobounce_api_key=""), state=state)
    assert eres.email == "jdoe@acme.example" and eres.status == "verified"


async def _async_val(v):
    return v


def test_dashboard_guardrails_inboxes_provider_awaiting_reply_and_csv_escape(tmp_path, monkeypatch):
    import sellbird.dashboard as dash
    import sellbird.inbox_routes as inbox_mod
    import asyncio

    db_path = tmp_path / "dash.db"
    env_file = tmp_path / ".env"
    env_file.write_text("", encoding="utf-8")
    monkeypatch.setattr(dash, "DB_PATH", db_path)
    monkeypatch.setattr(dash, "ENV_FILE", env_file)
    monkeypatch.setattr(dash, "_load_active_sellbird_config", lambda: _cfg(channels={"email": {"provider": "smtp"}}))
    monkeypatch.setattr(inbox_mod, "_config_env", lambda: (_cfg(channels={"email": {"provider": "smtp"}}), EnvConfig()))
    dash.token_store.configure(tmp_path / "dashboard-token")
    token = dash.token_store.get()

    state = StateManager(str(db_path))
    async def _seed():
        await state.init_db()
        pid = await state.add_prospect(Prospect(
            id="", first_name="Mia", last_name="One", email="mia@one.example",
            email_status="verified", tags="vip", score=88, status="new",
        ))
        opted = await state.add_prospect(Prospect(
            id="", first_name="Opt", last_name="Out", email="opt@out.example",
            email_status="verified", status="opted_out",
        ))
        held_id = await state.add_outbox_item(
            prospect_id=pid, kind="sequence", step=1, to_email="mia@one.example",
            subject="Hi", body="Draft",
            send_at=datetime.now(timezone.utc).replace(tzinfo=None).isoformat(),
            status="pending_review",
        )
        await state.update_outbox_item(held_id, error=HELD_FOR_REVIEW + "external link")
        tag_id = await state.add_outbox_item(
            prospect_id=pid, kind="sequence", step=2, to_email="mia@one.example",
            subject="Hi {{company}}", body="Follow up",
            send_at=datetime.now(timezone.utc).replace(tzinfo=None).isoformat(),
            status="pending_review",
        )
        cid = await state.add_campaign(Campaign(
            id="", name="Camp", status="draft", framework="pas", target_tags="nonexistent",
            sequence=[EmailStep(step=1, subject="Hi", body="Hello")],
        ))
        return pid, opted, held_id, tag_id, cid

    pid, opted, held_id, tag_id, cid = asyncio.run(_seed())

    with TestClient(dash.app, base_url="http://127.0.0.1:5555", headers={"Authorization": f"Bearer {token}"}) as c:
        # Inboxes exposes active provider
        ib = c.get("/api/inboxes").json()
        assert ib["provider"] == "smtp"

        # Approve blocked on unrendered merge tags; bulk skips held and tag leaks
        assert c.post(f"/api/outbox/{tag_id}/approve").status_code == 400
        bulk = c.post("/api/outbox/bulk", json={"action": "approve", "ids": [held_id, tag_id]}).json()
        assert bulk["count"] == 0 and bulk["skipped_held"] == 1 and bulk["skipped_tags"] == 1

        # Requeue works cleanly
        c.post(f"/api/outbox/{held_id}/reject")
        rq = c.post(f"/api/outbox/{held_id}/requeue")
        assert rq.status_code == 200 and rq.json()["status"] == "pending_review"

        # Opted out prospect rejects status reactivation
        assert c.patch(f"/api/prospects/{opted}", json={"status": "new"}).status_code == 409

        # PATCH campaign saves framework & 0-queued launch keeps draft status
        assert c.patch(f"/api/campaigns/{cid}", json={"framework": "bab"}).status_code == 200
        launch = c.post(f"/api/campaigns/{cid}/launch", json={"target_tags": "nonexistent"}).json()
        assert launch["queued_emails"] == 0 and launch["status"] == "draft"

        # awaiting-{pid} reply creates/stages cleanly instead of 404
        aw = c.post(f"/api/conversations/awaiting-{pid}/reply", json={"mode": "queue", "body": "Checking back in next week."})
        assert aw.status_code == 200 and aw.json()["success"] is True

    # CSV formula injection escaped in export.to_csv
    csv_text = to_csv([{"email": "a@b.com", "company_name": "=CMD|'/C calc'!A0", "first_name": "+Bob"}])
    assert "'=CMD" in csv_text and "'+Bob" in csv_text
