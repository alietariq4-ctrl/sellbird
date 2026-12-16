"""SQLite state manager. All of Sellbird's memory lives here.

Concurrency: the DB runs in WAL mode (set persistently at init) so the
dashboard can read while the agent writes. Every connection gets a busy
timeout so concurrent writers wait instead of raising "database is locked".

Migrations: schema changes are applied via a linear, idempotent migration
list tracked with SQLite's ``PRAGMA user_version`` so existing user DBs
upgrade cleanly in place.
"""

import asyncio
import json
import sqlite3
import uuid
import weakref
from collections.abc import Awaitable, Callable
from contextlib import asynccontextmanager
from datetime import datetime, date, timedelta, timezone
from pathlib import Path
from typing import Any

import aiosqlite

from sellbird.models.company import Company
from sellbird.models.prospect import Prospect
from sellbird.models.campaign import Campaign, EmailStep  # noqa: F401 (EmailStep re-exported)
from sellbird.models.conversation import Conversation, Message  # noqa: F401

from sellbird.paths import PROJECT_ROOT
from sellbird.startups import parse_funding

DB_PATH = PROJECT_ROOT / "data" / "sellbird.db"

# How long (seconds) a connection waits on a locked database before failing.
from sellbird import storage  # noqa: E402
from sellbird.storage import BUSY_TIMEOUT_SECONDS  # noqa: E402,F401 (re-exported)

# Email statuses the Writer drafts for. Shared with the heartbeat so it only
# chooses write_campaign when there is something the Writer will act on.
WRITABLE_EMAIL_STATUSES = ("verified", "risky")
# Settings key, per prospect: the user emailed them by hand from the
# dashboard. Its value is the status they had before, so undo is exact; its
# presence tells the Sender never to email them as well.
MANUAL_SEND_KEY = "manual_send:"
# Outbox cancel reason for mail the user sent by hand instead; undo restores it.
HAND_SENT_REASON = "sent_by_hand"
# Set when you undo someone's opt-out: Sellbird's first reply to them after
# that waits for your approval, even on autopilot. Cleared once it has.
REVIEW_NEXT_REPLY_KEY = "review_next_reply:"
# Outbox error prefix for an email autopilot held for a human (gate.
# autopilot_review): approve-all skips these, they're approved one by one.
HELD_FOR_REVIEW = "held for your review: "
# Set while the heartbeat holds sending because replies couldn't all be read
# (JSON: since, last_seen, reason), so Today and `sellbird status` can say so.
SENDS_HELD_KEY = "sends_held"
# Outbox error on a sequence email cancelled because someone else at the
# company replied: one answer from a company stops the cold email to all of it.
COLLEAGUE_REPLIED = "a colleague replied"
# Setting set (to their name) when someone's reply stops their company.
# An out-of-office or a "wrong person" doesn't set it.
COMPANY_STOP_KEY = "company_stop:"
# Shared mailbox providers: two people on one aren't colleagues.
FREE_MAIL_DOMAINS = frozenset({
    "gmail.com", "googlemail.com", "yahoo.com", "ymail.com", "hotmail.com",
    "outlook.com", "live.com", "msn.com", "aol.com", "icloud.com", "me.com",
    "mac.com", "proton.me", "protonmail.com", "gmx.com", "gmx.de", "web.de",
    "mail.com", "zoho.com", "yandex.com", "yandex.ru", "qq.com", "163.com",
    "comcast.net", "att.net", "verizon.net", "sbcglobal.net", "bellsouth.net",
    "cox.net", "charter.net", "hey.com", "fastmail.com", "pm.me", "rr.com",
    "earthlink.net", "frontier.com", "frontiernet.net", "windstream.net",
    "centurylink.net", "optonline.net", "roadrunner.com", "juno.com",
    "netzero.net", "mindspring.com", "embarqmail.com", "suddenlink.net",
    "yahoo.co.uk", "yahoo.ca", "yahoo.com.au", "hotmail.co.uk", "hotmail.ca",
    "live.co.uk", "live.ca", "btinternet.com", "sky.com", "virginmedia.com",
    "talktalk.net", "ntlworld.com", "shaw.ca", "rogers.com", "sympatico.ca",
    "telus.net", "bigpond.com", "optusnet.com.au", "orange.fr", "free.fr",
    "wanadoo.fr", "laposte.net", "t-online.de", "libero.it", "mail.ru",
    "naver.com", "seznam.cz", "wp.pl", "o2.pl", "tutanota.com", "tuta.io",
})


def _email_domain(alias: str) -> str:
    return f"lower(substr({alias}.email, instr({alias}.email, '@') + 1))"


def _colleagues(p: str, c: str) -> str:
    """SQL: prospect ``c`` works with prospect ``p``. The same company; or,
    when either has no company, the same email domain, never a shared one
    and never one that isn't the known side's own company domain."""
    domain = _email_domain(p)
    free = ", ".join(f"'{d}'" for d in sorted(FREE_MAIL_DOMAINS))
    own = ("(SELECT lower(co.domain) FROM companies co WHERE co.id = {x}.company_id)")
    return (
        f"{c}.id != {p}.id AND ("
        f"({p}.company_id != '' AND {c}.company_id = {p}.company_id) OR "
        f"(({p}.company_id = '' OR {c}.company_id = '') "
        f"AND instr({p}.email, '@') > 0 AND {domain} != '' AND {domain} NOT IN ({free}) "
        f"AND {_email_domain(c)} = {domain} "
        f"AND ({p}.company_id = '' OR {domain} = {own.format(x=p)}) "
        f"AND ({c}.company_id = '' OR {domain} = {own.format(x=c)})))"
    )


def _company_answered(p: str) -> str:
    """SQL: someone at prospect ``p``'s company has replied."""
    return (f"EXISTS (SELECT 1 FROM prospects c, settings s "
            f"WHERE s.key = '{COMPANY_STOP_KEY}' || c.id AND {_colleagues(p, 'c')})")
# Outbox error on what autopilot had approved when it was turned off.
AUTOPILOT_OFF_REASON = "waiting for you: autopilot was turned off before it went out"
# Outbox error on an approved cold email the compliance check couldn't answer
# for: it was moved back and is tried again then (sender: _retry_later).
RECHECK_PREFIX = "Precleared couldn't check this address; trying again after "
# Outbox error on an approved cold email Precleared answered "unknown" for (a
# fact it couldn't establish): moved back and asked again then, with what
# would settle it (sender: _retry_later).
UNKNOWN_HOLD_PREFIX = "Precleared couldn't settle this address; trying again after "
# Both notes mean "moved back by the check", and are cleared the same way.
MOVED_BACK_PREFIXES = (RECHECK_PREFIX, UNKNOWN_HOLD_PREFIX)
# Outbox errors starting with this: the send was cut off and the email may
# have reached them. Never retried, and counted as Sellbird's mail, so the
# dashboard never offers a second one by hand.
MAYBE_SENT_PREFIX = "may have gone out: "
STALE_SENDING_ERROR = (
    MAYBE_SENT_PREFIX + "Sellbird stopped in the middle of sending it; check "
    "your Sent folder before emailing them again"
)
# A claimed email still not finished after this long was cut off mid-send (a
# send itself takes seconds, and a whole cycle is stopped after 10 minutes).
# Long enough never to catch another sender's email in flight.
STALE_SENDING_AFTER = timedelta(minutes=15)


def _new_id() -> str:
    return uuid.uuid4().hex[:12]


def _utcnow() -> datetime:
    """Naive UTC now (matches how timestamps are stored in the DB)."""
    return datetime.now(timezone.utc).replace(tzinfo=None)


def _norm(value: str | None) -> str:
    """Normalize an identity key (email/domain) for dedup: strip + lowercase."""
    return (value or "").strip().lower()


# ── Schema migrations ─────────────────────────────────────────────────
# Each entry is an idempotent SQL script. The index into this list + 1 is
# the schema version stored in PRAGMA user_version. Never edit or reorder
# released migrations — append new ones.

MIGRATIONS: list[str] = [
    # ── v1: base schema (idempotent, so pre-migration DBs adopt cleanly) ──
    """
    CREATE TABLE IF NOT EXISTS companies (
        id TEXT PRIMARY KEY,
        name TEXT DEFAULT '',
        domain TEXT DEFAULT '',
        website TEXT DEFAULT '',
        description TEXT DEFAULT '',
        industry TEXT DEFAULT '',
        company_size TEXT DEFAULT '',
        location TEXT DEFAULT '',
        source TEXT DEFAULT '',
        source_url TEXT DEFAULT '',
        notes TEXT DEFAULT '',
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS prospects (
        id TEXT PRIMARY KEY,
        company_id TEXT DEFAULT '' REFERENCES companies(id),
        first_name TEXT DEFAULT '',
        last_name TEXT DEFAULT '',
        email TEXT DEFAULT '',
        email_verified INTEGER DEFAULT 0,
        phone TEXT DEFAULT '',
        phone_verified INTEGER DEFAULT 0,
        linkedin_url TEXT DEFAULT '',
        title TEXT DEFAULT '',
        seniority TEXT DEFAULT '',
        department TEXT DEFAULT '',
        source TEXT DEFAULT '',
        source_url TEXT DEFAULT '',
        status TEXT DEFAULT 'new',
        score INTEGER DEFAULT 0,
        personalization_notes TEXT DEFAULT '',
        company TEXT DEFAULT '',
        industry TEXT DEFAULT '',
        company_size TEXT DEFAULT '',
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS campaigns (
        id TEXT PRIMARY KEY,
        name TEXT DEFAULT '',
        channel TEXT DEFAULT 'email',
        instantly_campaign_id TEXT DEFAULT '',
        sequence_json TEXT DEFAULT '[]',
        prospect_ids_json TEXT DEFAULT '[]',
        status TEXT DEFAULT 'draft',
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS conversations (
        id TEXT PRIMARY KEY,
        prospect_id TEXT REFERENCES prospects(id),
        campaign_id TEXT DEFAULT '',
        channel TEXT DEFAULT 'email',
        thread_json TEXT DEFAULT '[]',
        intent TEXT DEFAULT '',
        stage TEXT DEFAULT 'initial_outreach',
        status TEXT DEFAULT 'open',
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS feedback (
        id TEXT PRIMARY KEY,
        entity_type TEXT DEFAULT '',
        entity_id TEXT DEFAULT '',
        comment TEXT DEFAULT '',
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS actions (
        id TEXT PRIMARY KEY,
        action_type TEXT,
        agent TEXT,
        details_json TEXT DEFAULT '{}',
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS usage_log (
        id TEXT PRIMARY KEY,
        date TEXT UNIQUE,
        claude_calls INTEGER DEFAULT 0,
        usage_percent REAL DEFAULT 0.0,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS processed_replies (
        reply_id TEXT PRIMARY KEY,
        processed_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );

    CREATE INDEX IF NOT EXISTS idx_companies_domain ON companies(domain);
    CREATE INDEX IF NOT EXISTS idx_prospects_company_id ON prospects(company_id);
    CREATE INDEX IF NOT EXISTS idx_prospects_status ON prospects(status);
    CREATE INDEX IF NOT EXISTS idx_prospects_email ON prospects(email);
    CREATE INDEX IF NOT EXISTS idx_campaigns_status ON campaigns(status);
    CREATE INDEX IF NOT EXISTS idx_conversations_status ON conversations(status);
    CREATE INDEX IF NOT EXISTS idx_feedback_entity ON feedback(entity_type, entity_id);
    CREATE INDEX IF NOT EXISTS idx_usage_date ON usage_log(date);
    """,
    # ── v2: normalize identity keys, dedup, uniqueness, hot-path indexes ──
    """
    -- Normalize emails/domains so uniqueness is case-insensitive going forward.
    UPDATE prospects SET email = LOWER(TRIM(email)) WHERE email != LOWER(TRIM(email));
    UPDATE companies SET domain = LOWER(TRIM(domain)) WHERE domain != LOWER(TRIM(domain));

    -- Dedup existing rows (keep the earliest) so unique indexes can be built.
    DELETE FROM prospects WHERE email != '' AND rowid NOT IN (
        SELECT MIN(rowid) FROM prospects WHERE email != '' GROUP BY email
    );
    DELETE FROM prospects WHERE linkedin_url != '' AND rowid NOT IN (
        SELECT MIN(rowid) FROM prospects WHERE linkedin_url != '' GROUP BY linkedin_url
    );
    DELETE FROM companies WHERE domain != '' AND rowid NOT IN (
        SELECT MIN(rowid) FROM companies WHERE domain != '' GROUP BY domain
    );

    -- Enforce uniqueness at the DB level (partial: blank values allowed).
    CREATE UNIQUE INDEX IF NOT EXISTS uq_prospects_email
        ON prospects(email) WHERE email != '';
    CREATE UNIQUE INDEX IF NOT EXISTS uq_prospects_linkedin
        ON prospects(linkedin_url) WHERE linkedin_url != '';
    CREATE UNIQUE INDEX IF NOT EXISTS uq_companies_domain
        ON companies(domain) WHERE domain != '';

    -- Hot-path indexes: campaign stats subqueries, reply handling, dedup checks.
    CREATE INDEX IF NOT EXISTS idx_conversations_campaign_id ON conversations(campaign_id);
    CREATE INDEX IF NOT EXISTS idx_conversations_prospect_id ON conversations(prospect_id);
    CREATE INDEX IF NOT EXISTS idx_conversations_intent ON conversations(intent);
    CREATE INDEX IF NOT EXISTS idx_prospects_name_company
        ON prospects(LOWER(first_name), LOWER(last_name), LOWER(company));
    CREATE INDEX IF NOT EXISTS idx_prospects_status_updated ON prospects(status, updated_at);
    CREATE INDEX IF NOT EXISTS idx_actions_created_at ON actions(created_at);
    """,
    # ── v3: per-call usage accounting (tokens, cost, attribution) ──
    """
    CREATE TABLE IF NOT EXISTS usage_events (
        id TEXT PRIMARY KEY,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        agent TEXT DEFAULT '',
        task TEXT DEFAULT '',
        session_id TEXT DEFAULT '',
        request_key TEXT DEFAULT '',
        model TEXT DEFAULT '',
        input_tokens INTEGER DEFAULT 0,
        output_tokens INTEGER DEFAULT 0,
        cache_read_tokens INTEGER DEFAULT 0,
        cache_creation_tokens INTEGER DEFAULT 0,
        cost_usd REAL DEFAULT 0.0,
        duration_ms INTEGER DEFAULT 0,
        num_turns INTEGER DEFAULT 0,
        is_error INTEGER DEFAULT 0,
        source TEXT DEFAULT 'result_json'
    );

    CREATE INDEX IF NOT EXISTS idx_usage_events_created ON usage_events(created_at);
    CREATE INDEX IF NOT EXISTS idx_usage_events_agent ON usage_events(agent);
    CREATE INDEX IF NOT EXISTS idx_usage_events_session ON usage_events(session_id);
    -- Transcript-backfilled rows carry a request_key; uniqueness makes
    -- reconciliation idempotent (INSERT OR IGNORE).
    CREATE UNIQUE INDEX IF NOT EXISTS uq_usage_events_request
        ON usage_events(request_key) WHERE request_key != '';
    """,
    # ── v4: honest email statuses + per-domain pattern cache ──
    """
    -- verified: a provider confirmed the mailbox exists
    -- risky:    catch-all / accept-all domain — sendable only in low volume
    -- guess:    pattern guess, never verified — never auto-sent
    -- invalid:  provider said undeliverable
    ALTER TABLE prospects ADD COLUMN email_status TEXT DEFAULT '';

    -- Backfill: the old email_verified flag over-reported (pattern guesses
    -- at any MX-bearing domain were marked verified), so every existing
    -- address is downgraded to an honest 'guess' and must re-verify.
    UPDATE prospects SET email_status = 'guess', email_verified = 0
        WHERE email != '';

    CREATE TABLE IF NOT EXISTS email_patterns (
        domain TEXT PRIMARY KEY,
        pattern TEXT DEFAULT '',
        source TEXT DEFAULT '',
        confidence REAL DEFAULT 0.0,
        mx_type TEXT DEFAULT '',
        is_catch_all INTEGER DEFAULT -1,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
    """,
    # ── v5: buying signals on companies (tech stack, hiring, etc.) ──
    """
    ALTER TABLE companies ADD COLUMN tech_stack_json TEXT DEFAULT '[]';
    ALTER TABLE companies ADD COLUMN signals_json TEXT DEFAULT '[]';
    """,
    # ── v6: outbox (approval ladder + native sending) and settings KV ──
    """
    -- Every outgoing email becomes an outbox row first. Status ladder:
    --   pending_review -> approved -> sent
    --   (or rejected / cancelled / failed)
    -- The unique index on (campaign_id, prospect_id, step) is the
    -- double-send guard: retries and re-stages physically cannot
    -- duplicate a send.
    CREATE TABLE IF NOT EXISTS outbox (
        id TEXT PRIMARY KEY,
        campaign_id TEXT DEFAULT '',
        prospect_id TEXT DEFAULT '',
        conversation_id TEXT DEFAULT '',
        step INTEGER DEFAULT 1,
        kind TEXT DEFAULT 'sequence',
        to_email TEXT DEFAULT '',
        subject TEXT DEFAULT '',
        body TEXT DEFAULT '',
        status TEXT DEFAULT 'pending_review',
        send_at TIMESTAMP,
        sent_at TIMESTAMP,
        provider TEXT DEFAULT '',
        message_id TEXT DEFAULT '',
        thread_ref TEXT DEFAULT '',
        in_reply_to TEXT DEFAULT '',
        error TEXT DEFAULT '',
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );

    CREATE UNIQUE INDEX IF NOT EXISTS uq_outbox_campaign_step
        ON outbox(campaign_id, prospect_id, step)
        WHERE campaign_id != '' AND kind = 'sequence';
    CREATE INDEX IF NOT EXISTS idx_outbox_status_send_at ON outbox(status, send_at);
    CREATE INDEX IF NOT EXISTS idx_outbox_prospect ON outbox(prospect_id);

    -- Simple key/value store for operational flags (kill switch, counters).
    CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT DEFAULT '',
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
    """,
    # ── v7: observation model — every fact is a row, never a column ──
    """
    -- The governed vocabulary. A collector may only emit a code that exists
    -- here (enforced by the observations FK), so a typo fails loudly instead
    -- of quietly inventing a junk signal. `status` is the user-confirmation
    -- gate: Sellbird PROPOSES signals, the user confirms which ones to
    -- prospect against, and only confirmed signals get collected.
    CREATE TABLE IF NOT EXISTS signal_codes (
        code TEXT PRIMARY KEY,
        label TEXT DEFAULT '',
        description TEXT DEFAULT '',
        category TEXT DEFAULT '',
        value_type TEXT DEFAULT 'text',
        collector TEXT DEFAULT '',
        cost_note TEXT DEFAULT '',
        status TEXT DEFAULT 'proposed',
        confidence_floor REAL DEFAULT 0.0,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );

    -- One row per fact. Confidence and provenance travel WITH the fact, and
    -- re-observing the same signal over time is a free time series.
    CREATE TABLE IF NOT EXISTS observations (
        id TEXT PRIMARY KEY,
        company_id TEXT DEFAULT '',
        prospect_id TEXT DEFAULT '',
        signal_code TEXT NOT NULL,
        collector TEXT DEFAULT '',
        value_num REAL,
        value_text TEXT DEFAULT '',
        confidence REAL DEFAULT 1.0,
        evidence_url TEXT DEFAULT '',
        observed_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        run_id TEXT DEFAULT ''
    );

    CREATE INDEX IF NOT EXISTS idx_obs_company ON observations(company_id);
    CREATE INDEX IF NOT EXISTS idx_obs_signal ON observations(signal_code);
    CREATE INDEX IF NOT EXISTS idx_obs_company_signal
        ON observations(company_id, signal_code, observed_at);
    CREATE INDEX IF NOT EXISTS idx_obs_run ON observations(run_id);

    -- The governed-vocabulary guarantee. A trigger (not a foreign key) so it
    -- holds regardless of the per-connection foreign_keys pragma, and applies
    -- only here: the legacy tables default several id columns to '' and would
    -- break under blanket FK enforcement.
    CREATE TRIGGER IF NOT EXISTS trg_observations_signal_known
    BEFORE INSERT ON observations
    FOR EACH ROW
    WHEN NEW.signal_code NOT IN (SELECT code FROM signal_codes)
    BEGIN
        SELECT RAISE(ABORT, 'unknown signal_code: not in signal_codes vocabulary');
    END;

    -- A log of what ran, when, how much it produced and cost. Purely a
    -- record: spend is capped inside the collector, never here.
    CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY,
        stage TEXT DEFAULT '',
        status TEXT DEFAULT 'running',
        provider TEXT DEFAULT '',
        records INTEGER DEFAULT 0,
        cost_usd REAL DEFAULT 0.0,
        params_json TEXT DEFAULT '{}',
        error TEXT DEFAULT '',
        started_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        ended_at TIMESTAMP
    );

    CREATE INDEX IF NOT EXISTS idx_runs_stage_started ON runs(stage, started_at);
    """,
    # ── v8: discovery — entity resolution for businesses without a website ──
    """
    -- The best prospect for anyone selling websites is a business that has
    -- none, so `domain` cannot be the only identity key. `external_id` holds
    -- the provider's stable id ("dataforseo:ChIJ...", "osm:node/123") and is
    -- what dedups a re-run for those records.
    ALTER TABLE companies ADD COLUMN external_id TEXT DEFAULT '';
    ALTER TABLE companies ADD COLUMN phone TEXT DEFAULT '';

    CREATE UNIQUE INDEX IF NOT EXISTS uq_companies_external
        ON companies(external_id) WHERE external_id != '';
    """,

    # ── v9: track prospect-backfill attempts on known companies ──
    """
    -- Without this, a company that gets scraped for contacts and comes up
    -- empty (no team page, site blocked, etc.) is indistinguishable from one
    -- never attempted, so the backfill pass would retry the same handful of
    -- companies forever instead of rotating through the rest.
    ALTER TABLE companies ADD COLUMN prospects_checked_at TIMESTAMP DEFAULT NULL;
    """,

    # ── v10: same fix, for the profile collector ──
    """
    -- The profile collector only ever wrote an observation on a SUCCESSFUL
    -- fetch; an unreachable site produced zero rows despite the code's own
    -- comment claiming "a failure IS an observation." Staleness was judged
    -- purely from observations, so an unreachable company never looked
    -- checked and the same handful got retried every cycle forever.
    -- Backfill from existing observations so already-profiled companies
    -- aren't treated as unchecked just because this column is new.
    ALTER TABLE companies ADD COLUMN profile_checked_at TIMESTAMP DEFAULT NULL;

    UPDATE companies SET profile_checked_at = (
        SELECT MAX(observed_at) FROM observations
        WHERE observations.company_id = companies.id
          AND observations.collector = 'profile'
    ) WHERE id IN (
        SELECT DISTINCT company_id FROM observations WHERE collector = 'profile'
    );
    """,
    # ── v11: which subscription each call ran on (claude | codex) ──
    """
    -- Every row before this migration was a Claude call.
    ALTER TABLE usage_events ADD COLUMN provider TEXT DEFAULT 'claude';
    CREATE INDEX IF NOT EXISTS idx_usage_events_provider ON usage_events(provider);

    -- claude_calls keeps meaning Claude calls; Codex calls count separately
    -- so one subscription's budget never consumes the other's.
    ALTER TABLE usage_log ADD COLUMN codex_calls INTEGER DEFAULT 0;
    """,
    # ── v12: look actions up by type (opt-out history, undone opt-outs) ──
    """
    CREATE INDEX IF NOT EXISTS idx_actions_type_created ON actions(action_type, created_at);
    """,
    # ── v13: who approved an outbox row: 'you' (a human), 'autopilot',
    # 'earlier' (approved before this was recorded), '' (not approved) ──
    """
    ALTER TABLE outbox ADD COLUMN approved_by TEXT DEFAULT '';
    UPDATE outbox SET approved_by = 'earlier' WHERE status IN ('approved', 'sending');
    """,
    # ── v14: each recipient's time zone, for the send window ──
    """
    -- An IANA name such as 'Europe/Oslo', worked out once from what Sellbird
    -- knows about the recipient. Empty until then.
    ALTER TABLE prospects ADD COLUMN timezone TEXT DEFAULT '';
    """,
    # ── v15: suppressions ──
    # Addresses and whole domains that are never emailed, whoever asks:
    # opt-outs, bounces, complaints, and what the user (or their agent)
    # adds. A suppressed domain covers its subdomains. Only the user removes
    # one. compliance.do_not_contact in sellbird.yaml is the hand-kept list;
    # this is the one Sellbird keeps itself.
    """
    CREATE TABLE IF NOT EXISTS suppressions (id TEXT PRIMARY KEY, kind TEXT NOT NULL,
      value TEXT NOT NULL, reason TEXT DEFAULT 'manual', source TEXT DEFAULT '',
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP);
    CREATE UNIQUE INDEX IF NOT EXISTS uq_suppressions_kind_value ON suppressions(kind, value);
    """,
    # ── v16: several sending inboxes ──
    # Inboxes the user already owns, besides the main mailbox (channels.email
    # .provider). The main mailbox is never a row: an outbox row or
    # conversation with mailbox_id '' is the main mailbox's, so an install
    # with one inbox is unchanged. Sign-ins and passwords live in the system
    # keychain; credential_ref names the entry and settings_json keeps only
    # public server settings. A campaign with rows in campaign_mailboxes
    # sends from those inboxes only ('' = the main mailbox).
    """
    CREATE TABLE IF NOT EXISTS mailboxes (id TEXT PRIMARY KEY, address TEXT NOT NULL UNIQUE,
      display_name TEXT DEFAULT '', provider TEXT NOT NULL, connection TEXT NOT NULL,
      state TEXT DEFAULT 'active', paused_reason TEXT DEFAULT '', cap_override INTEGER,
      credential_ref TEXT DEFAULT '', settings_json TEXT DEFAULT '{}',
      warmup_started_at TIMESTAMP, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE IF NOT EXISTS campaign_mailboxes (campaign_id TEXT NOT NULL,
      mailbox_id TEXT NOT NULL, PRIMARY KEY (campaign_id, mailbox_id));
    ALTER TABLE outbox ADD COLUMN mailbox_id TEXT DEFAULT '';
    ALTER TABLE conversations ADD COLUMN mailbox_id TEXT DEFAULT '';
    CREATE INDEX IF NOT EXISTS idx_outbox_mailbox_sent ON outbox(mailbox_id, status, sent_at);
    """,
    # ── v17: a per-token transport's daily call counter ──
    # Claude and Codex calls are capped by their plan's quota, so a count
    # per day is all their budget needs. A transport is billed per token and
    # capped in dollars (usage.max_daily_usd, read from usage_events
    # .cost_usd), which already exists; this column only keeps the call
    # count that `sellbird status` and the dashboard report alongside the
    # other two providers'.
    """
    ALTER TABLE usage_log ADD COLUMN openrouter_calls INTEGER DEFAULT 0;
    """,
    # ── v18: Clay-style custom AI enrichment columns & per-entity values ──
    """
    CREATE TABLE IF NOT EXISTS enrichment_columns (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        entity_type TEXT DEFAULT 'company',
        prompt TEXT NOT NULL DEFAULT '',
        value_type TEXT DEFAULT 'text',
        model TEXT DEFAULT '',
        enabled INTEGER DEFAULT 1,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );

    CREATE UNIQUE INDEX IF NOT EXISTS uq_enrichment_columns_entity_name
        ON enrichment_columns(entity_type, LOWER(name));

    CREATE TABLE IF NOT EXISTS enrichment_values (
        id TEXT PRIMARY KEY,
        column_id TEXT NOT NULL REFERENCES enrichment_columns(id) ON DELETE CASCADE,
        entity_type TEXT DEFAULT 'company',
        entity_id TEXT NOT NULL,
        value TEXT DEFAULT '',
        confidence REAL DEFAULT 1.0,
        source_url TEXT DEFAULT '',
        status TEXT DEFAULT 'completed',
        error TEXT DEFAULT '',
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );

    CREATE UNIQUE INDEX IF NOT EXISTS uq_enrichment_values_col_entity
        ON enrichment_values(column_id, entity_id);
    CREATE INDEX IF NOT EXISTS idx_enrichment_values_entity
        ON enrichment_values(entity_type, entity_id);
    """,
    # ── v19: LinkedIn touchpoints between email steps ──
    # When a sequence's first email goes out and the prospect has a LinkedIn
    # profile, a light touch (profile view, optional connection request) is
    # scheduled so the follow-up lands from a familiar name. One touch per
    # prospect, ever: the unique index is the idempotence guard. The heartbeat
    # drains due touches inside the automation's own daily caps.
    """
    CREATE TABLE IF NOT EXISTS linkedin_touches (
        id TEXT PRIMARY KEY,
        prospect_id TEXT NOT NULL,
        linkedin_url TEXT NOT NULL,
        action TEXT DEFAULT 'view',
        status TEXT DEFAULT 'pending',
        due_at TIMESTAMP,
        done_at TIMESTAMP,
        error TEXT DEFAULT '',
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
    CREATE UNIQUE INDEX IF NOT EXISTS uq_linkedin_touches_prospect
        ON linkedin_touches(prospect_id);
    CREATE INDEX IF NOT EXISTS idx_linkedin_touches_due
        ON linkedin_touches(status, due_at);
    """,
    # ── v20: which copywriting framework a campaign used (bandit) ──
    # The Thompson sampler (sellbird/bandit.py) reads reply outcomes per
    # framework from the campaigns and prospects tables; this column is the
    # join key. '' means the built-in shape.
    """
    ALTER TABLE campaigns ADD COLUMN framework TEXT DEFAULT '';
    """,
    # ── v21: outbox/conversation hot-path indexes (+ safe enrichment cols) ──
    """
    CREATE INDEX IF NOT EXISTS idx_outbox_message_id
        ON outbox(message_id) WHERE message_id != '';
    CREATE INDEX IF NOT EXISTS idx_outbox_thread
        ON outbox(prospect_id, campaign_id, kind, step);
    CREATE INDEX IF NOT EXISTS idx_conversations_prospect_updated
        ON conversations(prospect_id, updated_at DESC, created_at DESC);
    """,
    # ── v22: audience segmentation tags on prospects and campaigns ──
    """
    ALTER TABLE prospects ADD COLUMN tags TEXT DEFAULT '';
    ALTER TABLE campaigns ADD COLUMN target_tags TEXT DEFAULT '';
    """,
    # ── v23: A/B outbox variant tracking & reusable email templates ──
    """
    ALTER TABLE outbox ADD COLUMN variant TEXT DEFAULT 'A';
    CREATE TABLE IF NOT EXISTS email_templates (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        category TEXT DEFAULT 'general',
        subject TEXT NOT NULL DEFAULT '',
        body TEXT NOT NULL DEFAULT '',
        tags TEXT DEFAULT '',
        usage_count INTEGER DEFAULT 0,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_outbox_campaign_step
        ON outbox(campaign_id, step, variant, status);
    """,
    # ── v24: saved Apollo smart lists / segments ──
    """
    CREATE TABLE IF NOT EXISTS saved_segments (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        entity_type TEXT DEFAULT 'prospect',
        filters_json TEXT NOT NULL DEFAULT '{}',
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
    CREATE UNIQUE INDEX IF NOT EXISTS uq_saved_segments_name
        ON saved_segments(entity_type, LOWER(name));
    """,
    # ── v25: campaign delivery schedule & guardrail policy ──
    """
    ALTER TABLE campaigns ADD COLUMN schedule_json TEXT DEFAULT '{}';
    """,
    # ── v26: Lead Management System (CRM deal value, tasks, notes, static lists) ──
    """
    ALTER TABLE prospects ADD COLUMN deal_value REAL DEFAULT 0;
    ALTER TABLE prospects ADD COLUMN owner TEXT DEFAULT '';
    ALTER TABLE prospects ADD COLUMN lead_quality TEXT DEFAULT '';
    ALTER TABLE prospects ADD COLUMN next_follow_up TEXT DEFAULT '';
    ALTER TABLE prospects ADD COLUMN lost_reason TEXT DEFAULT '';
    ALTER TABLE prospects ADD COLUMN custom_fields_json TEXT DEFAULT '{}';
    CREATE TABLE IF NOT EXISTS lead_notes (
        id TEXT PRIMARY KEY,
        prospect_id TEXT NOT NULL,
        author TEXT DEFAULT '',
        kind TEXT DEFAULT 'note',
        content TEXT NOT NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (prospect_id) REFERENCES prospects(id)
    );
    CREATE INDEX IF NOT EXISTS idx_lead_notes_prospect
        ON lead_notes(prospect_id, created_at);
    CREATE TABLE IF NOT EXISTS lead_tasks (
        id TEXT PRIMARY KEY,
        prospect_id TEXT NOT NULL,
        title TEXT NOT NULL,
        due_at TEXT DEFAULT '',
        priority TEXT DEFAULT 'medium',
        status TEXT DEFAULT 'open',
        assigned_to TEXT DEFAULT '',
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        completed_at TEXT DEFAULT '',
        FOREIGN KEY (prospect_id) REFERENCES prospects(id)
    );
    CREATE INDEX IF NOT EXISTS idx_lead_tasks_prospect
        ON lead_tasks(prospect_id, status);
    CREATE INDEX IF NOT EXISTS idx_lead_tasks_due
        ON lead_tasks(status, due_at);
    CREATE TABLE IF NOT EXISTS lead_lists (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT DEFAULT '',
        color TEXT DEFAULT '#0d9488',
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
    CREATE UNIQUE INDEX IF NOT EXISTS uq_lead_lists_name
        ON lead_lists(LOWER(name));
    CREATE TABLE IF NOT EXISTS lead_list_members (
        list_id TEXT NOT NULL,
        prospect_id TEXT NOT NULL,
        added_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (list_id, prospect_id),
        FOREIGN KEY (list_id) REFERENCES lead_lists(id),
        FOREIGN KEY (prospect_id) REFERENCES prospects(id)
    );
    """,
    # ── v27: Hot query & sorting indexes across contacts, companies, outbox, lists & observations ──
    """
    CREATE INDEX IF NOT EXISTS idx_lead_list_members_prospect ON lead_list_members(prospect_id, list_id);
    CREATE INDEX IF NOT EXISTS idx_prospects_created ON prospects(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_prospects_score ON prospects(score DESC);
    CREATE INDEX IF NOT EXISTS idx_prospects_quality_status ON prospects(lead_quality, email_status);
    CREATE INDEX IF NOT EXISTS idx_companies_created ON companies(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_outbox_status_sent ON outbox(status, sent_at DESC);
    CREATE INDEX IF NOT EXISTS idx_outbox_status_updated ON outbox(status, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_outbox_conv_kind ON outbox(conversation_id, kind, status);
    CREATE INDEX IF NOT EXISTS idx_observations_company_at ON observations(company_id, observed_at DESC);
    CREATE INDEX IF NOT EXISTS idx_observations_prospect_at ON observations(prospect_id, observed_at DESC);
    """,
]

BRAIN_PROVIDERS = ("claude", "codex", "openrouter")
_USAGE_LOG_COLUMN = {"claude": "claude_calls", "codex": "codex_calls",
                     "openrouter": "openrouter_calls"}

# When a company was last profiled: the newer of the explicit check stamp
# (set on every attempt, reachable or not) and its latest profile observation
# (written by any path, including ones that never stamp the column).
_LAST_PROFILED_JOIN = """LEFT JOIN (
                       SELECT company_id, MAX(observed_at) AS last_seen
                       FROM observations WHERE collector = 'profile'
                       GROUP BY company_id
                   ) p ON p.company_id = c.id"""
_LAST_PROFILED = (
    "(CASE WHEN p.last_seen IS NULL OR c.profile_checked_at > p.last_seen"
    " THEN c.profile_checked_at ELSE p.last_seen END)"
)

# Column whitelists for dynamic UPDATEs (prevents SQL injection via kwargs).
_CAMPAIGN_COLUMNS = frozenset({
    "name", "channel", "instantly_campaign_id",
    "sequence_json", "prospect_ids_json", "status", "framework", "target_tags", "schedule_json",
})
_CONVERSATION_COLUMNS = frozenset({
    "prospect_id", "campaign_id", "channel",
    "thread_json", "intent", "stage", "status", "mailbox_id",
})


_INIT_LOCKS_BY_LOOP: weakref.WeakKeyDictionary = weakref.WeakKeyDictionary()
_INIT_DONE_PATHS: dict[str, tuple[int, int, int]] = {}


def _init_lock_for(key: str) -> asyncio.Lock:
    """Per-DB-path asyncio lock scoped to the running event loop."""
    loop = asyncio.get_running_loop()
    locks = _INIT_LOCKS_BY_LOOP.get(loop)
    if locks is None:
        locks = {}
        _INIT_LOCKS_BY_LOOP[loop] = locks
    lock = locks.get(key)
    if lock is None:
        lock = asyncio.Lock()
        locks[key] = lock
    return lock


def _split_sql(script: str) -> list[str]:
    """Split a migration script into individual SQL statements (trigger-safe)."""
    stmts: list[str] = []
    buf = ""
    for line in script.splitlines(keepends=True):
        buf += line
        if sqlite3.complete_statement(buf):
            stmt = buf.strip()
            if stmt and any(
                ln.strip() and not ln.lstrip().startswith("--")
                for ln in stmt.splitlines()
            ):
                stmts.append(stmt)
            buf = ""
    tail = buf.strip()
    if tail and any(
        ln.strip() and not ln.lstrip().startswith("--")
        for ln in tail.splitlines()
    ):
        stmts.append(tail)
    return stmts


async def _ensure_enrichment_columns_v21(db) -> None:
    """Safely add v21 columns on enrichment_columns when missing."""
    async with db.execute("PRAGMA table_info(enrichment_columns)") as cur:
        cols = {row[1] for row in await cur.fetchall()}
    if not cols:
        return
    if "col_key" not in cols:
        await db.execute("ALTER TABLE enrichment_columns ADD COLUMN col_key TEXT DEFAULT ''")
    if "output_format" not in cols:
        await db.execute(
            "ALTER TABLE enrichment_columns ADD COLUMN output_format TEXT DEFAULT 'text'"
        )
        if "value_type" in cols:
            await db.execute(
                "UPDATE enrichment_columns SET output_format = value_type "
                "WHERE COALESCE(value_type, '') != '' AND value_type != 'text'"
            )
    if "use_web_search" not in cols:
        await db.execute(
            "ALTER TABLE enrichment_columns ADD COLUMN use_web_search INTEGER DEFAULT 0"
        )


class StateManager:
    def __init__(self, db_path: str | None = None):
        if not db_path:
            # A bare StateManager() inside a home uses that home's database,
            # never the process default (a server's other workspaces).
            from sellbird.workspace_home import _HOME
            home = _HOME.get()
            db_path = str(home.db_path) if home is not None else str(DB_PATH)
        self.db_path = db_path
        self._mem_anchor: sqlite3.Connection | None = None
        if str(db_path) == ":memory:":
            # Each StateManager(":memory:") gets its own shared-cache in-memory
            # SQLite URI with an open anchor connection so tables survive across
            # _connect() calls without leaking between test instances.
            self._sqlite_locator = f"file:sellbird_mem_{uuid.uuid4().hex}?mode=memory&cache=shared"
            anchor = sqlite3.connect(self._sqlite_locator, uri=True, check_same_thread=False)
            self._mem_anchor = anchor
            weakref.finalize(self, anchor.close)
            weakref.finalize(self, storage._MEM_LOCKS.pop, self._sqlite_locator, None)
        else:
            self._sqlite_locator = str(db_path)

    @asynccontextmanager
    async def _connect(self):
        """Open a connection with sane concurrency settings.

        `timeout` maps to SQLite's busy handler, so writers wait for locks
        (e.g. while the dashboard holds a read) instead of erroring. The
        locator may also name a registered storage backend (sellbird.storage).
        """
        async with storage.connect(self._sqlite_locator, timeout=BUSY_TIMEOUT_SECONDS) as db:
            yield db

    async def init_db(self):
        """Create/upgrade the schema. Safe to call on every startup."""
        if storage.manages_schema(self._sqlite_locator):
            # A backend that owns its schema is only checked, never migrated here.
            await storage.check_schema(self._sqlite_locator)
            return
        is_mem = (
            str(self.db_path) == ":memory:"
            or (self._sqlite_locator.startswith("file:") and "mode=memory" in self._sqlite_locator)
        )
        if not is_mem:
            db_file = Path(self.db_path)
            db_file.parent.mkdir(parents=True, exist_ok=True)
            try:
                lock_key = str(db_file.resolve())
            except OSError:
                lock_key = self._sqlite_locator
            try:
                st = db_file.stat()
                sig = (len(MIGRATIONS), st.st_dev, st.st_ino)
                if st.st_size > 0 and _INIT_DONE_PATHS.get(lock_key) == sig:
                    return
            except OSError:
                pass
        else:
            lock_key = self._sqlite_locator

        async with _init_lock_for(lock_key):
            if not is_mem:
                try:
                    st = Path(self.db_path).stat()
                    sig = (len(MIGRATIONS), st.st_dev, st.st_ino)
                    if st.st_size > 0 and _INIT_DONE_PATHS.get(lock_key) == sig:
                        return
                except OSError:
                    pass
            async with self._connect() as db:
                # Fast read-only version check avoids taking an exclusive write lock on every GET.
                async with db.execute("PRAGMA user_version") as cursor:
                    (version,) = await cursor.fetchone()
                if version >= len(MIGRATIONS):
                    if not is_mem:
                        try:
                            st = Path(self.db_path).stat()
                            if st.st_size > 0:
                                _INIT_DONE_PATHS[lock_key] = (len(MIGRATIONS), st.st_dev, st.st_ino)
                        except OSError:
                            pass
                    return

                if not is_mem:
                    # WAL is persistent in the DB file: readers (dashboard) never
                    # block the writer (agent) and vice versa.
                    await db.execute("PRAGMA journal_mode=WAL")
                await db.execute("PRAGMA synchronous=NORMAL")
                await db.execute("PRAGMA busy_timeout=5000")

                await db.execute("BEGIN IMMEDIATE")
                try:
                    async with db.execute("PRAGMA user_version") as cursor:
                        (version,) = await cursor.fetchone()

                    for target, script in enumerate(MIGRATIONS, start=1):
                        if version < target:
                            for stmt in _split_sql(script):
                                await db.execute(stmt)
                            if target == 21:
                                await _ensure_enrichment_columns_v21(db)
                            await db.execute(f"PRAGMA user_version = {target}")
                    await db.commit()
                    if not is_mem:
                        try:
                            st = Path(self.db_path).stat()
                            if st.st_size > 0:
                                _INIT_DONE_PATHS[lock_key] = (len(MIGRATIONS), st.st_dev, st.st_ino)
                        except OSError:
                            pass
                except Exception:
                    await db.rollback()
                    raise

    # ── Companies ──

    @staticmethod
    def _company_from_row(row: aiosqlite.Row) -> Company:
        d = dict(row)
        for json_col, field in (("tech_stack_json", "tech_stack"), ("signals_json", "signals")):
            raw = d.pop(json_col, None)
            try:
                parsed = json.loads(raw) if raw else []
            except (json.JSONDecodeError, TypeError):
                parsed = []
            d[field] = parsed if isinstance(parsed, list) else []
        return Company(**d)

    async def add_company(self, company: Company) -> str:
        """Insert a company, or return the id of the one already recorded.

        Identity is the normalised domain when there is one, and the
        provider's ``external_id`` when there isn't — a business with no
        website still has to dedup across re-runs, and for anyone selling
        websites those are the best prospects on the list.
        """
        if not company.id:
            company.id = _new_id()
        company.domain = _norm(company.domain)
        async with self._connect() as db:
            cursor = await db.execute(
                """INSERT OR IGNORE INTO companies
                   (id, name, domain, website, description, industry,
                    company_size, location, phone, source, source_url,
                    external_id, notes, tech_stack_json, signals_json,
                    created_at, updated_at)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                (
                    company.id, company.name, company.domain, company.website,
                    company.description, company.industry, company.company_size,
                    company.location, company.phone, company.source,
                    company.source_url, company.external_id, company.notes,
                    json.dumps(company.tech_stack), json.dumps(company.signals),
                    company.created_at.isoformat(),
                    company.updated_at.isoformat(),
                ),
            )
            await db.commit()
            if cursor.rowcount == 0:
                # Uniqueness conflict: hand back the existing record's id.
                for column, value in (("domain", company.domain),
                                      ("external_id", company.external_id)):
                    if not value:
                        continue
                    async with db.execute(
                        f"SELECT id FROM companies WHERE {column} = ?", (value,)
                    ) as cur:
                        row = await cur.fetchone()
                        if row:
                            company.id = row[0]
                            break
        return company.id

    async def update_company_signals(
        self,
        company_id: str,
        tech_stack: list[str] | None = None,
        new_signals: list[dict] | None = None,
    ):
        """Merge freshly-detected tech + signals into a company record.

        Signals are appended with dedup on (type, detail) so re-scans
        don't multiply the same finding.
        """
        async with self._connect() as db:
            db.row_factory = aiosqlite.Row
            async with db.execute(
                "SELECT tech_stack_json, signals_json FROM companies WHERE id = ?",
                (company_id,),
            ) as cursor:
                row = await cursor.fetchone()
            if not row:
                return

            def _load(raw):
                try:
                    parsed = json.loads(raw) if raw else []
                except (json.JSONDecodeError, TypeError):
                    parsed = []
                return parsed if isinstance(parsed, list) else []

            tech = _load(row["tech_stack_json"])
            signals = _load(row["signals_json"])

            for t in tech_stack or []:
                if t not in tech:
                    tech.append(t)
            seen = {(s.get("type"), s.get("detail")) for s in signals if isinstance(s, dict)}
            for s in new_signals or []:
                if not isinstance(s, dict):
                    continue
                if (s.get("type"), s.get("detail")) in seen:
                    continue
                signals.append(s)
                seen.add((s.get("type"), s.get("detail")))

            await db.execute(
                "UPDATE companies SET tech_stack_json = ?, signals_json = ?, "
                "updated_at = ? WHERE id = ?",
                (json.dumps(tech), json.dumps(signals),
                 _utcnow().isoformat(), company_id),
            )
            await db.commit()

    async def get_company(self, company_id: str) -> Company | None:
        async with self._connect() as db:
            db.row_factory = aiosqlite.Row
            async with db.execute(
                "SELECT * FROM companies WHERE id = ?", (company_id,)
            ) as cursor:
                row = await cursor.fetchone()
                return self._company_from_row(row) if row else None

    async def get_companies_with_domains(self, limit: int = 200) -> list[Company]:
        """Companies that have a domain, most recently updated first — the
        candidates for an outbound CRM sync, which matches records by domain."""
        async with self._connect() as db:
            db.row_factory = aiosqlite.Row
            async with db.execute(
                "SELECT * FROM companies WHERE domain != '' "
                "ORDER BY updated_at DESC LIMIT ?",
                (max(1, min(int(limit), 5000)),),
            ) as cursor:
                return [self._company_from_row(r) for r in await cursor.fetchall()]

    async def get_company_by_domain(self, domain: str) -> Company | None:
        async with self._connect() as db:
            db.row_factory = aiosqlite.Row
            async with db.execute(
                "SELECT * FROM companies WHERE domain = ?", (_norm(domain),)
            ) as cursor:
                row = await cursor.fetchone()
                return self._company_from_row(row) if row else None

    async def get_company_by_external_id(self, external_id: str) -> Company | None:
        """Look a company up by its provider-stable id.

        The identity path for businesses with no website — which is exactly
        the cohort worth the most to anyone selling one.
        """
        if not external_id:
            return None
        async with self._connect() as db:
            db.row_factory = aiosqlite.Row
            async with db.execute(
                "SELECT * FROM companies WHERE external_id = ?", (external_id,)
            ) as cursor:
                row = await cursor.fetchone()
                return self._company_from_row(row) if row else None

    async def get_contacts_for_company(self, company_id: str) -> list[Prospect]:
        async with self._connect() as db:
            db.row_factory = aiosqlite.Row
            async with db.execute(
                "SELECT * FROM prospects WHERE company_id = ? ORDER BY score DESC",
                (company_id,),
            ) as cursor:
                rows = await cursor.fetchall()
                return [self._prospect_from_row(r) for r in rows]

    async def company_exists(self, domain: str) -> bool:
        async with self._connect() as db:
            async with db.execute(
                "SELECT 1 FROM companies WHERE domain = ?", (_norm(domain),)
            ) as cursor:
                return bool(await cursor.fetchone())

    # ── Prospects (Contacts) ──

    @staticmethod
    def _prospect_from_row(row: aiosqlite.Row) -> Prospect:
        d = dict(row)
        d["email_verified"] = bool(d.get("email_verified", 0))
        d["phone_verified"] = bool(d.get("phone_verified", 0))
        d["email_status"] = d.get("email_status") or ""
        d["timezone"] = d.get("timezone") or ""
        d["deal_value"] = float(d.get("deal_value") or 0.0)
        d["owner"] = d.get("owner") or ""
        d["lead_quality"] = d.get("lead_quality") or ""
        d["next_follow_up"] = d.get("next_follow_up") or ""
        d["lost_reason"] = d.get("lost_reason") or ""
        d["custom_fields_json"] = d.get("custom_fields_json") or "{}"
        return Prospect(**d)

    async def add_prospect(self, prospect: Prospect) -> str:
        """Insert a prospect. Duplicates (same email or LinkedIn URL) are not
        re-inserted; the existing record's id is returned instead."""
        if not prospect.id:
            prospect.id = _new_id()
        prospect.email = _norm(prospect.email)
        prospect.linkedin_url = (prospect.linkedin_url or "").strip()
        async with self._connect() as db:
            cursor = await db.execute(
                """INSERT OR IGNORE INTO prospects
                   (id, company_id, first_name, last_name, email, email_verified,
                    email_status, phone, phone_verified, linkedin_url, title,
                    seniority, department, source, source_url, status, score,
                    personalization_notes, tags, deal_value, owner, lead_quality,
                    next_follow_up, lost_reason, custom_fields_json,
                    company, industry, company_size, created_at, updated_at)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                (
                    prospect.id, prospect.company_id,
                    prospect.first_name, prospect.last_name,
                    prospect.email, int(prospect.email_verified),
                    prospect.email_status,
                    prospect.phone, int(prospect.phone_verified),
                    prospect.linkedin_url, prospect.title,
                    prospect.seniority, prospect.department,
                    prospect.source, prospect.source_url,
                    prospect.status, prospect.score,
                    prospect.personalization_notes,
                    getattr(prospect, "tags", "") or "",
                    float(getattr(prospect, "deal_value", 0.0) or 0.0),
                    getattr(prospect, "owner", "") or "",
                    getattr(prospect, "lead_quality", "") or "",
                    getattr(prospect, "next_follow_up", "") or "",
                    getattr(prospect, "lost_reason", "") or "",
                    getattr(prospect, "custom_fields_json", "{}") or "{}",
                    prospect.company, prospect.industry, prospect.company_size,
                    prospect.created_at.isoformat(),
                    prospect.updated_at.isoformat(),
                ),
            )
            await db.commit()
            if cursor.rowcount == 0:
                # Unique-constraint conflict: resolve to the existing record.
                for column, value in (
                    ("email", prospect.email),
                    ("linkedin_url", prospect.linkedin_url),
                    ("id", prospect.id),
                ):
                    if not value:
                        continue
                    async with db.execute(
                        f"SELECT id FROM prospects WHERE {column} = ?", (value,)
                    ) as cur:
                        row = await cur.fetchone()
                        if row:
                            prospect.id = row[0]
                            break
        return prospect.id

    async def get_prospect(self, prospect_id: str) -> Prospect | None:
        async with self._connect() as db:
            db.row_factory = aiosqlite.Row
            async with db.execute(
                "SELECT * FROM prospects WHERE id = ?", (prospect_id,)
            ) as cursor:
                row = await cursor.fetchone()
                return self._prospect_from_row(row) if row else None

    async def get_prospects_by_status(self, status: str) -> list[Prospect]:
        async with self._connect() as db:
            db.row_factory = aiosqlite.Row
            async with db.execute(
                "SELECT * FROM prospects WHERE status = ? ORDER BY created_at DESC",
                (status,),
            ) as cursor:
                rows = await cursor.fetchall()
                return [self._prospect_from_row(r) for r in rows]

    async def set_prospect_timezone(self, prospect_id: str, zone: str):
        """Remember a recipient's time zone. Leaves updated_at alone: it
        isn't a change anyone made to the prospect."""
        async with self._connect() as db:
            await db.execute(
                "UPDATE prospects SET timezone = ? WHERE id = ?", (zone, prospect_id)
            )
            await db.commit()

    async def update_prospect_status(self, prospect_id: str, status: str):
        # An opt-out is permanent: nothing Sellbird does later (a reply, a
        # send, a retry) may move someone off it and back into outreach.
        async with self._connect() as db:
            await db.execute(
                "UPDATE prospects SET status = ?, updated_at = ? "
                "WHERE id = ? AND status IS NOT 'opted_out'",
                (status, _utcnow().isoformat(), prospect_id),
            )
            await db.commit()

    async def undo_opt_out(self, prospect_id: str, details: dict | None = None) -> bool:
        """A human's undo of an opt-out: the one way off 'opted_out'.

        They go to 'replied', not back into the sequence: Sellbird sends
        nothing new on its own (the sender never stages 'replied'), and what
        the opt-out cancelled stays cancelled. Sellbird's first reply to them
        after this waits for approval even on autopilot (REVIEW_NEXT_REPLY_KEY).
        The status, that flag, lifting their opt-out suppression and the
        opt_out_undone log entry are one write (a bounce or a suppression the
        user added stays). False, and nothing written, when they weren't
        opted out."""
        async with self._connect() as db:
            cursor = await db.execute(
                "UPDATE prospects SET status = 'replied', updated_at = ? "
                "WHERE id = ? AND status = 'opted_out'",
                (_utcnow().isoformat(), prospect_id),
            )
            if cursor.rowcount != 1:
                await db.rollback()
                return False
            async with db.execute("SELECT email FROM prospects WHERE id = ?",
                                  (prospect_id,)) as cur:
                row = await cur.fetchone()
            if row and row[0]:
                await db.execute(
                    "DELETE FROM suppressions WHERE kind = 'address' AND value = ? "
                    "AND reason = 'opted_out'", (self.suppression_key("address", row[0]),))
            await db.execute(
                """INSERT INTO settings (key, value, updated_at)
                   VALUES (?, '1', CURRENT_TIMESTAMP)
                   ON CONFLICT(key) DO UPDATE SET
                       value = excluded.value, updated_at = CURRENT_TIMESTAMP""",
                (REVIEW_NEXT_REPLY_KEY + prospect_id,),
            )
            await db.execute(
                "INSERT INTO actions (id, action_type, agent, details_json) VALUES (?, ?, ?, ?)",
                (_new_id(), "opt_out_undone", "dashboard",
                 json.dumps({"prospect_id": prospect_id, **(details or {})})),
            )
            await db.commit()
            return True

    async def opt_out_history(self, prospect_id: str) -> list[dict]:
        """Every opt-out and undo recorded for this person, oldest first."""
        async with self._connect() as db:
            async with db.execute(
                "SELECT action_type, details_json, created_at FROM actions "
                "WHERE action_type IN ('opt_out', 'opt_out_undone') "
                "AND json_valid(details_json) "
                "AND json_extract(details_json, '$.prospect_id') = ? "
                "ORDER BY created_at, rowid",
                (prospect_id,),
            ) as cursor:
                rows = await cursor.fetchall()
        return [{**json.loads(d), "action": a, "at": str(at or "")} for a, d, at in rows]

    async def queue_prospect_if_unsent(self, prospect_id: str) -> bool:
        """Mark a prospect 'queued' unless something moved them on meanwhile.

        Conditional, so a status set while a campaign was being staged (the
        user marking them sent by hand, a reply) is never overwritten.
        """
        async with self._connect() as db:
            cursor = await db.execute(
                "UPDATE prospects SET status = 'queued', updated_at = ? "
                "WHERE id = ? AND status IN ('new', 'queued')",
                (_utcnow().isoformat(), prospect_id),
            )
            await db.commit()
            return cursor.rowcount > 0

    async def get_prospect_by_email(self, email: str) -> Prospect | None:
        """Look up a prospect by email address (indexed, case-insensitive)."""
        email = _norm(email)
        if not email:
            return None
        async with self._connect() as db:
            db.row_factory = aiosqlite.Row
            async with db.execute(
                "SELECT * FROM prospects WHERE email = ?", (email,)
            ) as cursor:
                row = await cursor.fetchone()
                return self._prospect_from_row(row) if row else None

    async def delete_prospect(self, prospect_id: str) -> bool:
        """Cancel queued outbox items and remove a prospect record."""
        async with self._connect() as db:
            now = _utcnow().isoformat()
            await db.execute(
                "UPDATE outbox SET status = 'cancelled', error = ?, updated_at = ? "
                "WHERE prospect_id = ? AND status IN ('pending_review', 'approved')",
                ("contact_deleted", now, prospect_id),
            )
            for tbl in ("linkedin_touches", "lead_notes", "lead_tasks", "lead_list_members"):
                await db.execute(f"DELETE FROM {tbl} WHERE prospect_id = ?", (prospect_id,))
            await db.execute(
                "DELETE FROM settings WHERE key IN (?, ?, ?)",
                (
                    f"ooo_until:{prospect_id}",
                    REVIEW_NEXT_REPLY_KEY + prospect_id,
                    f"handoff:{prospect_id}",
                ),
            )
            cursor = await db.execute("DELETE FROM prospects WHERE id = ?", (prospect_id,))
            await db.commit()
            return cursor.rowcount > 0

    async def delete_prospects(self, prospect_ids: list[str]) -> int:
        """Cancel queued outbox items and delete multiple contacts in one batch."""
        ids = [str(pid).strip() for pid in prospect_ids if str(pid).strip()]
        if not ids:
            return 0
        placeholders = ",".join("?" for _ in ids)
        setting_keys = [
            k for pid in ids
            for k in (f"ooo_until:{pid}", REVIEW_NEXT_REPLY_KEY + pid, f"handoff:{pid}")
        ]
        s_placeholders = ",".join("?" for _ in setting_keys)
        now = _utcnow().isoformat()
        async with self._connect() as db:
            await db.execute(
                f"UPDATE outbox SET status = 'cancelled', error = ?, updated_at = ? "
                f"WHERE prospect_id IN ({placeholders}) AND status IN ('pending_review', 'approved')",
                ["contact_deleted", now, *ids],
            )
            for tbl in ("linkedin_touches", "lead_notes", "lead_tasks", "lead_list_members"):
                await db.execute(
                    f"DELETE FROM {tbl} WHERE prospect_id IN ({placeholders})",
                    ids,
                )
            if setting_keys:
                await db.execute(
                    f"DELETE FROM settings WHERE key IN ({s_placeholders})",
                    setting_keys,
                )
            cursor = await db.execute(
                f"DELETE FROM prospects WHERE id IN ({placeholders})",
                ids,
            )
            await db.commit()
            return cursor.rowcount

    async def update_prospect_tags(
        self,
        prospect_ids: list[str],
        *,
        add_tags: list[str] | tuple[str, ...] = (),
        remove_tags: list[str] | tuple[str, ...] = (),
    ) -> int:
        """Add or remove normalized audience tags on selected contacts."""
        ids = [str(pid).strip() for pid in prospect_ids if str(pid).strip()]
        if not ids:
            return 0
        adds = [t.strip().lower() for t in add_tags if str(t).strip()]
        rems = {t.strip().lower() for t in remove_tags if str(t).strip()}
        placeholders = ",".join("?" for _ in ids)
        now = _utcnow().isoformat()
        updated = 0
        async with self._connect() as db:
            db.row_factory = aiosqlite.Row
            async with db.execute(
                f"SELECT id, COALESCE(tags, '') AS tags FROM prospects WHERE id IN ({placeholders})",
                ids,
            ) as cursor:
                rows = [dict(r) for r in await cursor.fetchall()]
            for r in rows:
                current = [
                    x.strip().lower() for x in (r.get("tags") or "").split(",") if x.strip()
                ]
                merged: list[str] = []
                for t in [*current, *adds]:
                    if t not in rems and t not in merged:
                        merged.append(t)
                new_val = ", ".join(merged)
                await db.execute(
                    "UPDATE prospects SET tags = ?, updated_at = ? WHERE id = ?",
                    (new_val, now, r["id"]),
                )
                updated += 1
            await db.commit()
        return updated

    async def update_prospect_email(
        self, prospect_id: str, email: str, email_status: str
    ):
        """Set a prospect's email + honesty status (verified/risky/guess/invalid)."""
        async with self._connect() as db:
            await db.execute(
                """UPDATE prospects
                   SET email = ?, email_status = ?, email_verified = ?, updated_at = ?
                   WHERE id = ?""",
                (
                    _norm(email), email_status,
                    1 if email_status == "verified" else 0,
                    _utcnow().isoformat(), prospect_id,
                ),
            )
            await db.commit()

    # ── Email pattern cache (per-domain) ──

    async def get_email_pattern(self, domain: str) -> dict | None:
        async with self._connect() as db:
            db.row_factory = aiosqlite.Row
            async with db.execute(
                "SELECT * FROM email_patterns WHERE domain = ?", (_norm(domain),)
            ) as cursor:
                row = await cursor.fetchone()
                return dict(row) if row else None

    async def save_email_pattern(
        self,
        domain: str,
        pattern: str = "",
        source: str = "",
        confidence: float = 0.0,
        mx_type: str = "",
        is_catch_all: int | None = None,
    ):
        """Upsert what we've learned about a domain's email conventions.

        Only overwrites the stored pattern when the new one has equal or
        higher confidence; mx_type/is_catch_all always refresh.
        """
        domain = _norm(domain)
        if not domain:
            return
        async with self._connect() as db:
            await db.execute(
                """INSERT INTO email_patterns
                       (domain, pattern, source, confidence, mx_type, is_catch_all, updated_at)
                   VALUES (?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
                   ON CONFLICT(domain) DO UPDATE SET
                       pattern = CASE WHEN excluded.confidence >= email_patterns.confidence
                                       AND excluded.pattern != ''
                                      THEN excluded.pattern ELSE email_patterns.pattern END,
                       source = CASE WHEN excluded.confidence >= email_patterns.confidence
                                      AND excluded.pattern != ''
                                     THEN excluded.source ELSE email_patterns.source END,
                       confidence = MAX(email_patterns.confidence, excluded.confidence),
                       mx_type = CASE WHEN excluded.mx_type != ''
                                      THEN excluded.mx_type ELSE email_patterns.mx_type END,
                       is_catch_all = CASE WHEN excluded.is_catch_all != -1
                                           THEN excluded.is_catch_all
                                           ELSE email_patterns.is_catch_all END,
                       updated_at = CURRENT_TIMESTAMP""",
                (
                    domain, pattern, source, float(confidence), mx_type,
                    -1 if is_catch_all is None else int(is_catch_all),
                ),
            )
            await db.commit()

    async def invalidate_email_pattern(self, domain: str) -> None:
        """Clear a guessed/unconfirmed domain email pattern after a hard bounce."""
        domain = _norm(domain)
        if not domain:
            return
        async with self._connect() as db:
            await db.execute(
                "UPDATE email_patterns SET pattern = '', confidence = 0.0, "
                "source = 'bounce_invalidated', updated_at = CURRENT_TIMESTAMP "
                "WHERE domain = ? AND source != 'published_verified'",
                (domain,),
            )
            await db.commit()

    # ── Outbox (approval ladder + native sending) ──

    async def add_outbox_item(
        self,
        *,
        prospect_id: str,
        to_email: str,
        subject: str,
        body: str,
        send_at: str,
        status: str = "pending_review",
        campaign_id: str = "",
        conversation_id: str = "",
        step: int = 1,
        kind: str = "sequence",
        provider: str = "",
        thread_ref: str = "",
        in_reply_to: str = "",
        approved_by: str = "",
        mailbox_id: str = "",
        variant: str = "A",
    ) -> str | None:
        """Queue one outgoing email. Returns its id, or None when the
        (campaign, prospect, step) slot already exists — the double-send guard.
        ``approved_by="autopilot"`` when it's queued approved on autopilot.
        ``mailbox_id`` is the inbox it leaves from ('' = the main mailbox)."""
        item_id = _new_id()
        clean_variant = "B" if str(variant or "A").strip().upper() == "B" else "A"
        async with self._connect() as db:
            cursor = await db.execute(
                """INSERT OR IGNORE INTO outbox
                   (id, campaign_id, prospect_id, conversation_id, step, kind,
                    to_email, subject, body, status, send_at, provider,
                    thread_ref, in_reply_to, mailbox_id, variant)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                (
                    item_id, campaign_id, prospect_id, conversation_id,
                    int(step), kind, _norm(to_email), subject, body,
                    status, send_at, provider, thread_ref, in_reply_to,
                    mailbox_id or "", clean_variant,
                ),
            )
            if cursor.rowcount > 0 and approved_by:
                await db.execute("UPDATE outbox SET approved_by = ? WHERE id = ?", (approved_by, item_id))
            await db.commit()
            return item_id if cursor.rowcount > 0 else None

    async def get_outbox(
        self,
        status: str | None = None,
        due_before: str | None = None,
        limit: int = 200,
        exclude_kind: str | None = None,
        skip_unready_follow_ups: bool = False,
        kind: str | None = None,
        follow_ups_only: bool = False,
        active_campaigns_only: bool = False,
        exclude_mailbox_ids: tuple[str, ...] | list[str] = (),
    ) -> list[dict]:
        """skip_unready_follow_ups: leave out sequence follow-ups whose
        previous step hasn't gone out yet, so they can't fill the page.
        kind: only that kind ("sequence" for cold email).
        follow_ups_only: only sequence emails after the first step.
        active_campaigns_only: skip sequence items tied to paused/completed campaigns."""
        where, params = [], []
        if kind:
            where.append("o.kind = ?")
            params.append(kind)
        if status:
            where.append("o.status = ?")
            params.append(status)
        if due_before:
            where.append("(o.send_at IS NULL OR datetime(o.send_at) <= datetime(?))")
            params.append(due_before)
        if exclude_kind:
            where.append("(o.kind IS NULL OR o.kind != ?)")
            params.append(exclude_kind)
        if follow_ups_only:
            where.append("o.kind = 'sequence' AND o.step > 1")
        if active_campaigns_only:
            where.append(
                "(o.kind != 'sequence' OR COALESCE(o.campaign_id, '') = '' "
                "OR NOT EXISTS (SELECT 1 FROM campaigns c WHERE c.id = o.campaign_id "
                "AND c.status IN ('paused', 'completed')))"
            )
        excl_mb = [str(m).strip() for m in (exclude_mailbox_ids or ()) if str(m).strip()]
        if excl_mb:
            marks = ",".join("?" for _ in excl_mb)
            where.append(f"COALESCE(o.mailbox_id, '') NOT IN ({marks})")
            params.extend(excl_mb)
        if skip_unready_follow_ups:
            where.append(
                "NOT (o.kind = 'sequence' AND o.step > 1 AND EXISTS ("
                "SELECT 1 FROM outbox p WHERE p.prospect_id = o.prospect_id "
                "AND p.campaign_id = o.campaign_id AND p.kind = 'sequence' "
                "AND p.step = o.step - 1 "
                "AND p.status IN ('pending_review', 'approved', 'sending')))")
        sql = "SELECT * FROM outbox o"
        if where:
            sql += " WHERE " + " AND ".join(where)
        sql += " ORDER BY o.send_at ASC, o.created_at ASC LIMIT ?"
        params.append(int(limit))
        async with self._connect() as db:
            db.row_factory = aiosqlite.Row
            async with db.execute(sql, params) as cursor:
                return [dict(r) for r in await cursor.fetchall()]

    async def get_texts_for_prospect(self, prospect_id: str, limit: int = 50) -> list[str]:
        """Everything Sellbird wrote for this person, which a reply may quote
        back: their Outbox emails (a sent one with its footer, whatever it
        said then) and the templates of campaigns they're in (Instantly and
        hand sends never pass through the Outbox; merge tags unfilled)."""
        texts: list[str] = []
        async with self._connect() as db:
            async with db.execute(
                "SELECT body FROM outbox WHERE prospect_id = ? "
                "ORDER BY created_at DESC LIMIT ?",
                (prospect_id, int(limit)),
            ) as cursor:
                texts += [r[0] or "" for r in await cursor.fetchall()]
            async with db.execute(
                "SELECT sequence_json, prospect_ids_json FROM campaigns "
                "WHERE prospect_ids_json LIKE ? ORDER BY created_at DESC LIMIT ?",
                ("%" + prospect_id + "%", int(limit)),
            ) as cursor:
                rows = await cursor.fetchall()
        for sequence_json, ids_json in rows:
            try:
                if prospect_id not in json.loads(ids_json or "[]"):
                    continue
                texts += [str(step.get("body") or "") for step in json.loads(sequence_json or "[]")
                          if isinstance(step, dict)]
            except (json.JSONDecodeError, TypeError, AttributeError):
                continue
        return texts

    async def count_due_cold_outbox(
        self,
        due_before: str,
        stored_verdicts: tuple[str, str, str] | None = None,
        moved_back_prefix: str = "",
        has_cached_verdict: Callable[[dict], Awaitable[bool]] | None = None,
    ) -> int:
        """Approved cold email due by ``due_before``, leaving out follow-ups
        whose previous step hasn't gone out yet (as get_outbox's
        skip_unready_follow_ups does).

        stored_verdicts: (settings key prefix, inputs, checked after) of the
        compliance check's stored verdicts; email to an address with one
        still usable doesn't wait on the check, so it's left out.
        moved_back_prefix: also count approved cold email whose error starts
        with it (moved back by the check), due or not.
        has_cached_verdict: optional per-recipient cache check, for facts
        such as country that differ between recipients. Never calls an API."""
        due = "(o.send_at IS NULL OR o.send_at <= ?)"
        params: list = [due_before]
        if moved_back_prefix:
            due = f"({due} OR substr(COALESCE(o.error, ''), 1, ?) = ?)"
            params += [len(moved_back_prefix), moved_back_prefix]
        sql = ("SELECT COUNT(*) FROM outbox o WHERE o.status = 'approved' "
               f"AND o.kind = 'sequence' AND {due} "
               "AND NOT (o.step > 1 AND EXISTS ("
               "SELECT 1 FROM outbox p WHERE p.prospect_id = o.prospect_id "
               "AND p.campaign_id = o.campaign_id AND p.kind = 'sequence' "
               "AND p.step = o.step - 1 "
               "AND p.status IN ('pending_review', 'approved', 'sending')))")
        if stored_verdicts:
            # A verdict is stored as JSON under prefix + the lower-cased
            # address, with the facts it was decided on and when.
            sql += (" AND NOT EXISTS (SELECT 1 FROM settings s "
                    "WHERE s.key = ? || lower(trim(o.to_email)) "
                    "AND CASE WHEN json_valid(s.value) "
                    "THEN json_extract(s.value, '$.inputs') END = ? "
                    "AND CASE WHEN json_valid(s.value) "
                    "THEN json_extract(s.value, '$.verdict') END "
                    "IN ('ok_to_email', 'consent_needed', 'blocked') "
                    "AND CASE WHEN json_valid(s.value) "
                    "THEN julianday(json_extract(s.value, '$.checked_at')) END >= julianday(?))")
            params += list(stored_verdicts)
        async with self._connect() as db:
            if has_cached_verdict is not None:
                db.row_factory = aiosqlite.Row
                sql = sql.replace("SELECT COUNT(*)", "SELECT o.prospect_id, o.to_email", 1)
                async with db.execute(sql, params) as cursor:
                    items = [dict(row) for row in await cursor.fetchall()]
            else:
                async with db.execute(sql, params) as cursor:
                    return (await cursor.fetchone())[0]
        # Close the query connection before the callback reads recipient facts.
        waiting = 0
        for item in items:
            if not await has_cached_verdict(item):
                waiting += 1
        return waiting

    async def get_outbox_item(self, item_id: str) -> dict | None:
        async with self._connect() as db:
            db.row_factory = aiosqlite.Row
            async with db.execute(
                "SELECT * FROM outbox WHERE id = ?", (item_id,)
            ) as cursor:
                row = await cursor.fetchone()
                return dict(row) if row else None

    _OUTBOX_COLUMNS = frozenset({
        "status", "error", "message_id", "thread_ref", "sent_at",
        "subject", "body", "send_at", "provider", "mailbox_id", "variant",
    })

    async def update_outbox_item(self, item_id: str, **kwargs):
        fields = {k: v for k, v in kwargs.items() if k in self._OUTBOX_COLUMNS}
        if not fields:
            return
        sets = ", ".join(f"{k} = ?" for k in fields)
        async with self._connect() as db:
            await db.execute(
                f"UPDATE outbox SET {sets}, updated_at = ? WHERE id = ?",
                (*fields.values(), _utcnow().isoformat(), item_id),
            )
            await db.commit()

    async def claim_outbox_item(self, item_id: str) -> bool:
        """Take an approved item for sending: approved → sending, atomically.

        False when it is no longer approved and due (cancelled by a reply,
        bounce or hand send, rejected, rescheduled, or taken by another
        sender), so it must not go out now. Cancels never touch a claimed item: it is already on its way.
        """
        now = _utcnow().isoformat()
        async with self._connect() as db:
            cursor = await db.execute(
                "UPDATE outbox SET status = 'sending', updated_at = ? "
                "WHERE id = ? AND status = 'approved' "
                "AND (send_at IS NULL OR send_at <= ?)",
                (now, item_id, now),
            )
            await db.commit()
            return cursor.rowcount == 1

    async def fail_stale_sending_outbox(
        self, older_than: timedelta = STALE_SENDING_AFTER
    ) -> int:
        """Items claimed long ago and never finished (Sellbird stopped mid-send).

        Whether they went out is unknown, so they are never retried: they
        become failed with a note to check the Sent folder.
        """
        cutoff = (_utcnow() - older_than).isoformat()
        async with self._connect() as db:
            cursor = await db.execute(
                "UPDATE outbox SET status = 'failed', error = ?, updated_at = ? "
                "WHERE status = 'sending' AND datetime(updated_at) < datetime(?)",
                (STALE_SENDING_ERROR, _utcnow().isoformat(), cutoff),
            )
            await db.commit()
            return cursor.rowcount

    async def edit_outbox_draft(self, item_id: str, subject: str, body: str) -> int:
        """Rewrite a draft's subject and body — only while it awaits review.

        Atomic on status, like approve: an item already approved, sent or
        rejected is never changed. Editing never approves; that stays a
        separate, explicit step. Returns the number of rows changed (0/1).
        """
        async with self._connect() as db:
            cursor = await db.execute(
                "UPDATE outbox SET subject = ?, body = ?, updated_at = ? "
                "WHERE id = ? AND status = 'pending_review'",
                (subject, body, _utcnow().isoformat(), item_id),
            )
            await db.commit()
            return cursor.rowcount

    async def restore_hand_cancelled_outbox(self, prospect_id: str, reason: str) -> int:
        """Undo a cancel made with `reason`: those items go back for review.

        Always to pending_review, even if they were approved before: a human
        decides again. They're rescheduled from now with their original gaps,
        so a late undo never releases a whole sequence at once. Items
        cancelled for any other reason stay cancelled.
        """
        async with self._connect() as db:
            db.row_factory = aiosqlite.Row
            async with db.execute(
                "SELECT id, send_at FROM outbox WHERE prospect_id = ? "
                "AND status = 'cancelled' AND error = ? ORDER BY send_at",
                (prospect_id, reason),
            ) as cursor:
                rows = [dict(r) for r in await cursor.fetchall()]
            if not rows:
                return 0
            now = _utcnow()

            def _at(value):
                try:
                    return datetime.fromisoformat(str(value))
                except (TypeError, ValueError):
                    return now
            first = _at(rows[0]["send_at"])
            for r in rows:
                send_at = now + max(timedelta(0), _at(r["send_at"]) - first)
                await db.execute(
                    "UPDATE outbox SET status = 'pending_review', error = '', send_at = ?, "
                    "updated_at = ? WHERE id = ?",
                    (send_at.isoformat(), now.isoformat(), r["id"]),
                )
            await db.commit()
            return len(rows)

    async def reject_outbox_item(self, item_id: str) -> int:
        """Reject an item still waiting to go out. Mail already on its way
        or sent is never relabelled. Releases 'queued' prospect back to 'new'
        when no active outbox rows remain for them. Returns rows changed (0/1)."""
        now = _utcnow().isoformat()
        async with self._connect() as db:
            async with db.execute("SELECT prospect_id FROM outbox WHERE id = ?", (item_id,)) as cur:
                row = await cur.fetchone()
            pid = row[0] if row else ""
            # A note that the check will try it again no longer applies.
            cursor = await db.execute(
                "UPDATE outbox SET status = 'rejected', updated_at = ?, "
                "error = CASE WHEN substr(COALESCE(error, ''), 1, ?) = ? "
                "OR substr(COALESCE(error, ''), 1, ?) = ? THEN '' ELSE error END "
                "WHERE id = ? AND status IN ('pending_review', 'approved')",
                (now, len(RECHECK_PREFIX), RECHECK_PREFIX,
                 len(UNKNOWN_HOLD_PREFIX), UNKNOWN_HOLD_PREFIX, item_id),
            )
            if cursor.rowcount > 0 and pid:
                await db.execute(
                    "UPDATE prospects SET status = 'new', updated_at = ? "
                    "WHERE id = ? AND status = 'queued' "
                    "AND NOT EXISTS (SELECT 1 FROM outbox o WHERE o.prospect_id = ? "
                    "AND o.status IN ('pending_review', 'approved', 'sending'))",
                    (now, pid, pid),
                )
            await db.commit()
            return cursor.rowcount

    async def approve_outbox(self, item_id: str | None = None) -> int:
        """Approve one pending item, or ALL pending when item_id is None.

        A human's approval (dashboard or CLI): marked approved_by 'you', so
        the autopilot review (gate.autopilot_review) doesn't hold it again,
        and any reason it was held is cleared."""
        async with self._connect() as db:
            if item_id:
                cursor = await db.execute(
                    "UPDATE outbox SET status = 'approved', approved_by = 'you', error = '', "
                    "updated_at = ? WHERE id = ? AND status = 'pending_review'",
                    (_utcnow().isoformat(), item_id),
                )
            else:
                # Not the ones autopilot held for a look (possible planted
                # links or a leak): those are approved one at a time.
                cursor = await db.execute(
                    "UPDATE outbox SET status = 'approved', approved_by = 'you', error = '', "
                    "updated_at = ? WHERE status = 'pending_review' "
                    "AND COALESCE(error, '') NOT LIKE ?",
                    (_utcnow().isoformat(), HELD_FOR_REVIEW + "%"),
                )
            await db.commit()
            return cursor.rowcount

    async def note_sends_held(self, reason: str):
        """The heartbeat held sending this cycle. Keeps when it started."""
        now = _utcnow().isoformat()
        # A hold that went stale (Sellbird stopped) doesn't date a new one.
        since = ((await self.current_sends_held()) or {}).get("since") or now
        await self.set_setting(SENDS_HELD_KEY, json.dumps(
            {"since": since, "last_seen": now, "reason": str(reason)[:500]}))

    async def clear_sends_held(self):
        if await self.get_setting(SENDS_HELD_KEY):
            await self.delete_setting(SENDS_HELD_KEY)

    async def current_sends_held(self, max_age_hours: float = 12) -> dict | None:
        """The hold, unless Sellbird hasn't seen it for ``max_age_hours`` (it
        stopped, or the hold lifted without a cycle saying so)."""
        try:
            hold = json.loads(await self.get_setting(SENDS_HELD_KEY) or "null")
            seen = datetime.fromisoformat(hold["last_seen"])
        except (json.JSONDecodeError, TypeError, KeyError, ValueError):
            return None
        if _utcnow() - seen > timedelta(hours=max_age_hours):
            return None
        return hold

    async def requeue_autopilot_approved(self) -> int:
        """Autopilot was turned off: everything it approved that hasn't gone
        out waits for you instead, and so does what was approved before
        Sellbird recorded who approved ('earlier'; it can't tell). Yours stays
        approved. Returns how many."""
        async with self._connect() as db:
            cursor = await db.execute(
                "UPDATE outbox SET status = 'pending_review', approved_by = '', "
                "error = ?, updated_at = ? WHERE status = 'approved' "
                "AND approved_by IN ('autopilot', 'earlier')",
                (AUTOPILOT_OFF_REASON, _utcnow().isoformat()),
            )
            await db.commit()
            return cursor.rowcount

    async def count_held_for_review(self) -> int:
        """Emails autopilot sent back for a human, still waiting."""
        async with self._connect() as db:
            async with db.execute(
                "SELECT COUNT(*) FROM outbox WHERE status = 'pending_review' AND error LIKE ?",
                (HELD_FOR_REVIEW + "%",),
            ) as cursor:
                return (await cursor.fetchone())[0]

    async def cancel_pending_outbox_for_prospect(
        self,
        prospect_id: str,
        reason: str = "stop_on_reply",
        *,
        respect_stop_on_reply: bool = False,
    ) -> int:
        """Stop-on-reply: cancel everything queued for a prospect who replied.
        When ``respect_stop_on_reply`` is True, keep sequence items belonging to
        campaigns whose saved ``schedule_json`` explicitly sets ``stop_on_reply`` to false."""
        now_iso = _utcnow().isoformat()
        async with self._connect() as db:
            if not respect_stop_on_reply:
                cursor = await db.execute(
                    "UPDATE outbox SET status = 'cancelled', error = ?, updated_at = ? "
                    "WHERE prospect_id = ? AND status IN ('pending_review', 'approved')",
                    (reason, now_iso, prospect_id),
                )
                await db.commit()
                return cursor.rowcount
            db.row_factory = aiosqlite.Row
            async with db.execute(
                "SELECT o.id, c.schedule_json FROM outbox o "
                "LEFT JOIN campaigns c ON o.campaign_id = c.id "
                "WHERE o.prospect_id = ? AND o.status IN ('pending_review', 'approved')",
                (prospect_id,),
            ) as cursor:
                rows = await cursor.fetchall()
            cancel_ids: list[str] = []
            for r in rows:
                raw_sched = (r["schedule_json"] or "").strip()
                keep = False
                if raw_sched and raw_sched != "{}":
                    try:
                        parsed = json.loads(raw_sched)
                        if isinstance(parsed, dict) and parsed.get("stop_on_reply") is False:
                            keep = True
                    except (ValueError, TypeError):
                        pass
                if not keep:
                    cancel_ids.append(r["id"])
            if not cancel_ids:
                return 0
            placeholders = ",".join("?" for _ in cancel_ids)
            cursor = await db.execute(
                f"UPDATE outbox SET status = 'cancelled', error = ?, updated_at = ? "
                f"WHERE id IN ({placeholders})",
                (reason, now_iso, *cancel_ids),
            )
            await db.commit()
            return cursor.rowcount

    async def stop_company(self, prospect_id: str) -> int:
        """Someone replied: mark their company as answered and cancel the
        sequence emails queued for everyone else there. Replies Sellbird owes
        a colleague who wrote in themselves are not touched."""
        async with self._connect() as db:
            db.row_factory = aiosqlite.Row
            async with db.execute(
                "SELECT first_name, last_name, email FROM prospects WHERE id = ?",
                (prospect_id,),
            ) as cursor:
                row = await cursor.fetchone()
            if row is None:
                return 0
            who = " ".join(x for x in (row["first_name"], row["last_name"]) if x) or row["email"]
            await db.execute(
                "INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES (?, ?, ?)",
                (COMPANY_STOP_KEY + prospect_id, who, _utcnow().isoformat()),
            )
            cursor = await db.execute(
                "UPDATE outbox SET status = 'cancelled', error = ?, updated_at = ? "
                "WHERE kind = 'sequence' AND status IN ('pending_review', 'approved') "
                "AND prospect_id IN (SELECT c.id FROM prospects c, prospects p "
                f"WHERE p.id = ? AND {_colleagues('p', 'c')})",
                (f"{COLLEAGUE_REPLIED} ({who})", _utcnow().isoformat(), prospect_id),
            )
            await db.commit()
            return cursor.rowcount

    # ── Suppressions: addresses and domains never emailed ──

    SUPPRESSION_KINDS = ("address", "domain")
    SUPPRESSION_REASONS = ("opted_out", "bounced", "complaint", "manual", "imported")

    @staticmethod
    def suppression_key(kind: str, value: str) -> str:
        """The stored value: a lower-cased address, or a bare lower-cased domain."""
        value = _norm(value)
        if kind == "domain":
            # "https://www.Example.org/contact", "pat@example.org" and "example.org." all mean example.org.
            value = value.split("@")[-1]
            for prefix in ("https://", "http://"):
                value = value.removeprefix(prefix)
            value = value.split("/")[0].split("?")[0].split("#")[0].split(":")[0]
            value = value.removeprefix("www.").strip(".")
            if "." not in value or " " in value:
                return ""
        return value

    async def add_suppression(self, kind: str, value: str, reason: str = "manual",
                              source: str = "") -> bool:
        """Suppress an address or a domain. True if it is new; adding twice is harmless."""
        if kind not in self.SUPPRESSION_KINDS:
            raise ValueError("kind must be address or domain")
        if reason not in self.SUPPRESSION_REASONS:
            reason = "manual"
        key = self.suppression_key(kind, value)
        if not key or (kind == "address" and "@" not in key):
            raise ValueError("not an address or domain")  # also a domain that normalises to nothing
        async with self._connect() as db:
            cursor = await db.execute(
                "INSERT OR IGNORE INTO suppressions (id, kind, value, reason, source) VALUES (?, ?, ?, ?, ?)",
                (uuid.uuid4().hex, kind, key, reason, source[:200]))
            await db.commit()
            return cursor.rowcount > 0

    async def suppressed_among(self, emails) -> dict[str, str]:
        """{email: reason} for each address that is suppressed, itself or by its domain. One query."""
        wanted = {_norm(e) for e in emails if _norm(e)}
        if not wanted:
            return {}

        def parents(domain: str) -> list[str]:
            """mail.sales.example.org -> itself, sales.example.org, example.org: a suppressed
            domain covers its subdomains."""
            labels = domain.split(".")
            return [".".join(labels[i:]) for i in range(len(labels) - 1)]

        def split_addr(addr: str) -> tuple[str, str]:
            if "@" not in addr:
                return "", addr
            local, _, host = addr.rpartition("@")
            base_local = local.split("+", 1)[0]
            return f"{base_local}@{host}", host

        domains = {d for e in wanted for d in parents(split_addr(e)[1])}
        key_set: list[tuple[str, str]] = []
        seen_keys: set[tuple[str, str]] = set()
        for e in wanted:
            base_addr, _ = split_addr(e)
            for pair in (("address", e), ("address", base_addr)) if base_addr else (("address", e),):
                if pair not in seen_keys:
                    seen_keys.add(pair)
                    key_set.append(pair)
        for d in domains:
            pair = ("domain", d)
            if pair not in seen_keys:
                seen_keys.add(pair)
                key_set.append(pair)

        found: dict[tuple[str, str], str] = {}
        async with self._connect() as db:
            for start in range(0, len(key_set), 400):
                chunk = key_set[start:start + 400]
                where = " OR ".join("(kind = ? AND value = ?)" for _ in chunk)
                params = [x for pair in chunk for x in pair]
                async with db.execute(f"SELECT kind, value, reason FROM suppressions WHERE {where}",
                                      params) as cursor:
                    for kind, value, reason in await cursor.fetchall():
                        found[(kind, value)] = reason
        out = {}
        for e in wanted:
            base_addr, host = split_addr(e)
            reason = (
                found.get(("address", e))
                or (found.get(("address", base_addr)) if base_addr else None)
                or next(
                    (found[("domain", d)] for d in parents(host) if ("domain", d) in found),
                    None,
                )
            )
            if reason:
                out[e] = reason
        return out

    async def is_suppressed(self, email: str) -> str | None:
        """The reason an address won't be emailed (itself or its domain), or None."""
        return (await self.suppressed_among([email])).get(_norm(email))

    async def list_suppressions(self, limit: int = 200, offset: int = 0) -> list[dict]:
        async with self._connect() as db:
            db.row_factory = aiosqlite.Row
            async with db.execute(
                "SELECT id, kind, value, reason, source, created_at FROM suppressions"
                " ORDER BY created_at DESC, id LIMIT ? OFFSET ?", (int(limit), int(offset))) as cursor:
                return [dict(r) for r in await cursor.fetchall()]

    async def remove_suppression(self, suppression_id: str) -> bool:
        async with self._connect() as db:
            cursor = await db.execute("DELETE FROM suppressions WHERE id = ?", (suppression_id,))
            await db.commit()
            return cursor.rowcount > 0

    async def suppress_matching_prospects(
        self, kind: str, value: str, reason: str = "manual"
    ) -> int:
        """Mark prospects matching a newly suppressed address/domain opted_out and cancel queued mail."""
        key = self.suppression_key(kind, value)
        if not key:
            return 0
        async with self._connect() as db:
            db.row_factory = aiosqlite.Row
            if kind == "address":
                local, _, host = key.rpartition("@")
                base_local = local.split("+", 1)[0]
                async with db.execute(
                    "SELECT id, email FROM prospects WHERE LOWER(email) LIKE ?",
                    (f"{base_local}%@{host}",),
                ) as cursor:
                    candidates = [dict(r) for r in await cursor.fetchall()]
            else:
                async with db.execute(
                    "SELECT id, email FROM prospects WHERE LOWER(email) LIKE ?",
                    (f"%@{key}" if "." in key else "%",),
                ) as cursor:
                    rows = [dict(r) for r in await cursor.fetchall()]
                async with db.execute(
                    "SELECT id, email FROM prospects WHERE LOWER(email) LIKE ?",
                    (f"%.{key}",),
                ) as cursor:
                    rows.extend(dict(r) for r in await cursor.fetchall())
                seen_ids: set[str] = set()
                candidates = []
                for r in rows:
                    if r["id"] not in seen_ids:
                        seen_ids.add(r["id"])
                        candidates.append(r)

        if not candidates:
            return 0
        matched_map = await self.suppressed_among([c["email"] for c in candidates])
        matched_ids = [
            c["id"] for c in candidates if _norm(c["email"]) in matched_map
        ]
        if not matched_ids:
            return 0

        now = _utcnow().isoformat()
        cancel_reason = f"suppressed:{reason or 'manual'}"
        placeholders = ",".join("?" for _ in matched_ids)
        async with self._connect() as db:
            await db.execute(
                f"UPDATE prospects SET status = 'opted_out', updated_at = ? "
                f"WHERE id IN ({placeholders}) AND status NOT IN ('opted_out', 'bounced')",
                [now, *matched_ids],
            )
            await db.execute(
                f"UPDATE outbox SET status = 'cancelled', error = ?, updated_at = ? "
                f"WHERE prospect_id IN ({placeholders}) AND status IN ('pending_review', 'approved')",
                [cancel_reason, now, *matched_ids],
            )
            await db.commit()
        return len(matched_ids)


    async def colleague_who_replied(self, prospect_id: str) -> str | None:
        """The name of someone at this prospect's company who has replied,
        or None. A cold email to them is no longer cold: the company answered."""
        async with self._connect() as db:
            async with db.execute(
                "SELECT s.value FROM prospects p, prospects c, settings s "
                f"WHERE p.id = ? AND s.key = '{COMPANY_STOP_KEY}' || c.id "
                f"AND {_colleagues('p', 'c')} LIMIT 1",
                (prospect_id,),
            ) as cursor:
                row = await cursor.fetchone()
        return row[0] if row else None

    async def count_outbox_sent(self) -> int:
        async with self._connect() as db:
            async with db.execute(
                "SELECT COUNT(*) FROM outbox WHERE status = 'sent'"
            ) as cursor:
                return (await cursor.fetchone())[0]

    async def count_outbox_sent_today(self, kind: str | None = None,
                                      since: str | None = None,
                                      mailbox_id: str | None = None,
                                      campaign_id: str | None = None) -> int:
        """Emails sent today (the UTC day, or since `since`, a naive UTC
        ISO time); filtered by kind, mailbox_id, or campaign_id if given."""
        if since:
            sql = "SELECT COUNT(*) FROM outbox WHERE status = 'sent' AND datetime(sent_at) >= datetime(?)"
            params: tuple = (since,)
        else:
            sql = ("SELECT COUNT(*) FROM outbox WHERE status = 'sent' "
                   "AND date(sent_at) = date('now')")
            params = ()
        if kind:
            sql += " AND kind = ?"
            params += (kind,)
        if mailbox_id is not None:
            sql += " AND COALESCE(mailbox_id, '') = ?"
            params += (mailbox_id,)
        if campaign_id is not None:
            sql += " AND COALESCE(campaign_id, '') = ?"
            params += (campaign_id,)
        async with self._connect() as db:
            async with db.execute(sql, params) as cursor:
                return (await cursor.fetchone())[0]

    async def bounce_rate_window(self, hours: int = 4) -> tuple[int, int]:
        """(bounces, sends) in the rolling window ending now.

        The bounce kill switch used to watch the all-time rate, so one bad
        list early on kept tripping it long after the list was cleaned. The
        window reads bounces from the actions log and sends from the outbox,
        both by their own timestamps, so it needs no new table. Both are
        compared through SQLite's datetime(), which normalises the two
        timestamp styles the tables carry ('2026-11-21 09:43:46' from
        CURRENT_TIMESTAMP, '2026-11-21T09:43:46' from Python's isoformat).
        """
        since = (_utcnow() - timedelta(hours=max(1, int(hours)))).isoformat()
        async with self._connect() as db:
            async with db.execute(
                "SELECT COUNT(*) FROM actions WHERE action_type = 'bounce' "
                "AND datetime(created_at) >= datetime(?)",
                (since,),
            ) as cursor:
                bounces = (await cursor.fetchone())[0]
        # count_outbox_sent_today compares sent_at as a raw string, and the
        # outbox carries both timestamp styles ('T' from Python, ' ' from
        # SQLite) — 'T' sorts after ' ', so a naive compare would miss
        # Python-written sends. Normalise both sides through datetime().
        async with self._connect() as db:
            async with db.execute(
                "SELECT COUNT(*) FROM outbox WHERE status = 'sent' "
                "AND datetime(sent_at) >= datetime(?)",
                (since,),
            ) as cursor:
                sends = (await cursor.fetchone())[0]
        return bounces, sends

    async def get_step_delay_days(self, campaign_id: str, step: int) -> int | None:
        """The campaign's planned wait before `step` (days after the step
        before it), or None when the campaign or step isn't known."""
        async with self._connect() as db:
            async with db.execute(
                "SELECT sequence_json FROM campaigns WHERE id = ?", (campaign_id or "",)
            ) as cursor:
                row = await cursor.fetchone()
        try:
            for s in json.loads((row[0] if row else None) or "[]"):
                if isinstance(s, dict) and int(s.get("step", 0)) == int(step):
                    return max(0, int(s.get("delay_days") or 0))
        except (json.JSONDecodeError, TypeError, ValueError):
            pass
        return None

    async def get_previous_step(self, item: dict) -> dict | None:
        """The email a sequence follow-up follows (same campaign and person,
        one step earlier), or None."""
        async with self._connect() as db:
            db.row_factory = aiosqlite.Row
            async with db.execute(
                "SELECT * FROM outbox WHERE prospect_id = ? AND campaign_id = ? "
                "AND kind = 'sequence' AND step = ? ORDER BY created_at DESC LIMIT 1",
                (item["prospect_id"], item.get("campaign_id") or "", int(item["step"]) - 1),
            ) as cursor:
                row = await cursor.fetchone()
                return dict(row) if row else None

    async def find_outbox_by_message_id(self, message_id: str) -> dict | None:
        if not message_id:
            return None
        async with self._connect() as db:
            db.row_factory = aiosqlite.Row
            async with db.execute(
                "SELECT * FROM outbox WHERE message_id = ?", (message_id,)
            ) as cursor:
                row = await cursor.fetchone()
                return dict(row) if row else None

    async def get_latest_sent_outbox_for_recipient(self, to_email: str) -> dict | None:
        """Return the most recent sent outbox row with a non-empty campaign_id for `to_email`."""
        email = _norm(to_email)
        if not email:
            return None
        async with self._connect() as db:
            db.row_factory = aiosqlite.Row
            async with db.execute(
                "SELECT * FROM outbox "
                "WHERE status = 'sent' AND LOWER(TRIM(to_email)) = ? "
                "AND COALESCE(campaign_id, '') != '' "
                "ORDER BY datetime(sent_at) DESC, rowid DESC LIMIT 1",
                (email,),
            ) as cursor:
                row = await cursor.fetchone()
                return dict(row) if row else None

    # ── Signal vocabulary (governed; user-confirmed before collection) ──

    async def upsert_signal_code(
        self,
        code: str,
        *,
        label: str = "",
        description: str = "",
        category: str = "",
        value_type: str = "text",
        collector: str = "",
        cost_note: str = "",
        confidence_floor: float = 0.0,
        status: str | None = None,
    ):
        """Register a signal in the vocabulary. Never downgrades a user's
        decision: an existing row's ``status`` is preserved unless explicitly
        passed, so re-seeding can't silently re-enable a rejected signal."""
        async with self._connect() as db:
            await db.execute(
                """INSERT INTO signal_codes
                       (code, label, description, category, value_type,
                        collector, cost_note, confidence_floor, status)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, 'proposed'))
                   ON CONFLICT(code) DO UPDATE SET
                       label = excluded.label,
                       description = excluded.description,
                       category = excluded.category,
                       value_type = excluded.value_type,
                       collector = excluded.collector,
                       cost_note = excluded.cost_note,
                       confidence_floor = excluded.confidence_floor,
                       status = COALESCE(?, signal_codes.status),
                       updated_at = CURRENT_TIMESTAMP""",
                (code, label, description, category, value_type, collector,
                 cost_note, float(confidence_floor), status, status),
            )
            await db.commit()

    async def get_signal_codes(self, status: str | None = None) -> list[dict]:
        sql = "SELECT * FROM signal_codes"
        params: list = []
        if status:
            sql += " WHERE status = ?"
            params.append(status)
        sql += " ORDER BY category, code"
        async with self._connect() as db:
            db.row_factory = aiosqlite.Row
            async with db.execute(sql, params) as cursor:
                return [dict(r) for r in await cursor.fetchall()]

    async def set_signal_status(self, code: str, status: str) -> bool:
        """Confirm / reject a proposed signal. Only confirmed signals are
        collected — Sellbird proposes, the user decides."""
        if status not in ("proposed", "confirmed", "rejected"):
            raise ValueError(f"invalid signal status: {status}")
        async with self._connect() as db:
            cursor = await db.execute(
                "UPDATE signal_codes SET status = ?, updated_at = CURRENT_TIMESTAMP "
                "WHERE code = ?",
                (status, code),
            )
            await db.commit()
            return cursor.rowcount > 0

    async def confirmed_signal_codes(self) -> set[str]:
        return {r["code"] for r in await self.get_signal_codes(status="confirmed")}

    # ── Observations (every fact is a row, never a column) ──

    async def add_observation(
        self,
        signal_code: str,
        *,
        company_id: str = "",
        prospect_id: str = "",
        collector: str = "",
        value_num: float | None = None,
        value_text: str = "",
        confidence: float = 1.0,
        evidence_url: str = "",
        run_id: str = "",
        observed_at: str | None = None,
    ) -> str:
        """Record one fact. Raises if signal_code isn't in the vocabulary —
        a typo must fail loudly rather than create a junk signal."""
        obs_id = _new_id()
        async with self._connect() as db:
            await db.execute(
                """INSERT INTO observations
                       (id, company_id, prospect_id, signal_code, collector,
                        value_num, value_text, confidence, evidence_url,
                        observed_at, run_id)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?,
                           COALESCE(?, CURRENT_TIMESTAMP), ?)""",
                (obs_id, company_id, prospect_id, signal_code, collector,
                 value_num, value_text, float(confidence), evidence_url,
                 observed_at, run_id),
            )
            await db.commit()
        return obs_id

    async def add_observations(self, rows: list[dict], run_id: str = "") -> int:
        """Batch insert. Flushed per batch by callers — a long run that dies
        must not lose everything it observed."""
        if not rows:
            return 0
        payload = [
            (
                _new_id(), r.get("company_id", ""), r.get("prospect_id", ""),
                r["signal_code"], r.get("collector", ""), r.get("value_num"),
                r.get("value_text", ""), float(r.get("confidence", 1.0)),
                r.get("evidence_url", ""), r.get("observed_at"),
                r.get("run_id", run_id),
            )
            for r in rows
        ]
        async with self._connect() as db:
            await db.executemany(
                """INSERT INTO observations
                       (id, company_id, prospect_id, signal_code, collector,
                        value_num, value_text, confidence, evidence_url,
                        observed_at, run_id)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?,
                           COALESCE(?, CURRENT_TIMESTAMP), ?)""",
                payload,
            )
            await db.commit()
        return len(payload)

    async def yc_batch(self, company_id: str) -> str | None:
        """The YC batch the company says it's in ("" when it doesn't say
        which), or None when it isn't YC-backed or nobody checked. The
        latest reading wins; profiling never writes "no" over a YC-preset
        search hit, but does over its own earlier "yes"."""
        if not company_id:
            return None
        rows = await self.get_observations(company_id=company_id, signal_code="YC_BACKED",
                                           latest_only=True, limit=1)
        if rows and rows[0].get("value_num") == 1:
            return rows[0].get("value_text") or ""
        return None

    async def yc_search_hit(self, company_id: str) -> bool:
        """Did a YC-preset search find this company (its latest YC reading
        is a discovery hit)?"""
        return await self.search_hit(company_id, "YC_BACKED")

    async def search_hit(self, company_id: str, signal_code: str) -> bool:
        """Is the company's latest reading of ``signal_code`` a preset
        search's hit (collector "discover")? Profiling doesn't write "not
        stated" over one."""
        rows = await self.get_observations(company_id=company_id, signal_code=signal_code,
                                           latest_only=True, limit=1)
        return bool(rows and rows[0].get("collector") == "discover" and rows[0].get("value_num") == 1)

    async def _latest_yes(self, company_id: str, signal_code: str) -> dict | None:
        if not company_id:
            return None
        rows = await self.get_observations(company_id=company_id, signal_code=signal_code,
                                           latest_only=True, limit=1)
        return rows[0] if rows and rows[0].get("value_num") == 1 else None

    async def accelerator(self, company_id: str) -> str | None:
        """The accelerator(s) the company says it went through ("Techstars
        2024; Antler", or "" for a search hit that didn't say which), or
        None. YC is yc_batch's."""
        row = await self._latest_yes(company_id, "ACCELERATOR")
        return (row.get("value_text") or "") if row else None

    async def funding_round(self, company_id: str) -> dict | None:
        """The latest raise the company announced on its own site, as
        {"round", "amount", "date"} (any may be ""), or None."""
        row = await self._latest_yes(company_id, "FUNDING_ROUND")
        return parse_funding(row.get("value_text") or "") if row else None

    _OBS_COLUMNS = (
        "id, company_id, prospect_id, signal_code, collector, "
        "value_num, value_text, confidence, evidence_url, observed_at, run_id"
    )

    async def get_observations(
        self,
        company_id: str = "",
        signal_code: str = "",
        latest_only: bool = False,
        limit: int = 500,
    ) -> list[dict]:
        where, params = [], []
        if company_id:
            where.append("company_id = ?")
            params.append(company_id)
        if signal_code:
            where.append("signal_code = ?")
            params.append(signal_code)
        where_sql = (" WHERE " + " AND ".join(where)) if where else ""
        if latest_only:
            # Newest observation per (company, signal) — the current view of
            # the world, with history still on disk underneath.
            sql = (
                f"SELECT {self._OBS_COLUMNS} FROM ("
                "SELECT *, ROW_NUMBER() OVER ("
                "PARTITION BY company_id, signal_code "
                "ORDER BY observed_at DESC, rowid DESC"
                f") AS rn FROM observations{where_sql}"
                ") WHERE rn = 1 ORDER BY observed_at DESC"
            )
        else:
            sql = f"SELECT * FROM observations{where_sql} ORDER BY observed_at DESC"
        sql += " LIMIT ?"
        params.append(int(limit))
        async with self._connect() as db:
            db.row_factory = aiosqlite.Row
            async with db.execute(sql, params) as cursor:
                return [dict(r) for r in await cursor.fetchall()]

    # A boolean signal is recorded either way: "checked, not running ads" is a
    # real finding, and a later flip from 0 to 1 is a real event. But a COHORT
    # asks who *has* the signal, so it must read the value, not merely the
    # presence of a row. Without this, "companies running Google Ads" silently
    # means "companies we checked for Google Ads" — which is everyone.
    #
    # `latest` is the current view of the world (newest observation per company
    # and signal, with history still on disk underneath). `positive` is the
    # subset where the finding is actually true — value_num IS NULL covers text
    # signals like INCUMBENT_AGENCY, where the row's existence IS the finding.
    # Rank signals are different: a company has one rank PER SEARCH PHRASE
    # (value_text), so "is it ranked" and "rank 11-30" read the newest row of
    # each phrase — #4 for one search and #18 for another is in range on the
    # second. Ties within one second (two searches in a run) go to the row
    # written last. A search that no longer finds the company writes 0 for
    # that phrase, which reads as absent. Rows from before phrases were
    # stored (empty value_text) stop counting once a phrased row exists.
    _RANK_CODES = "('SERP_RANK', 'IN_LOCAL_PACK', 'MAPS_RANK')"
    _CURRENT_CTE = f"""
    WITH latest AS (
        SELECT {_OBS_COLUMNS} FROM (
            SELECT *, ROW_NUMBER() OVER (
                PARTITION BY company_id, signal_code
                ORDER BY observed_at DESC, rowid DESC
            ) AS rn
            FROM observations
            WHERE signal_code NOT IN {_RANK_CODES}
        ) WHERE rn = 1
    ),
    ranked AS (
        SELECT o.* FROM observations o
        WHERE o.signal_code IN {_RANK_CODES}
          AND o.rowid = (
              SELECT n.rowid FROM observations n
              WHERE n.company_id = o.company_id
                AND n.signal_code = o.signal_code
                AND COALESCE(n.value_text, '') = COALESCE(o.value_text, '')
              ORDER BY n.observed_at DESC, n.rowid DESC LIMIT 1)
          AND NOT (COALESCE(o.value_text, '') = '' AND EXISTS (
              SELECT 1 FROM observations p
              WHERE p.company_id = o.company_id
                AND p.signal_code = o.signal_code
                AND COALESCE(p.value_text, '') != ''))
    ),
    positive AS (
        SELECT * FROM latest WHERE value_num IS NULL OR value_num != 0
        UNION ALL
        SELECT * FROM ranked WHERE value_num IS NOT NULL AND value_num != 0
    )
    """

    async def signal_counts(self) -> list[dict]:
        """How many entities actually carry each signal — the cohort sizes."""
        async with self._connect() as db:
            db.row_factory = aiosqlite.Row
            async with db.execute(
                self._CURRENT_CTE + """
                SELECT p.signal_code,
                       COALESCE(sc.label, p.signal_code) AS label,
                       sc.status AS status,
                       COUNT(DISTINCT p.company_id) AS companies,
                       COUNT(*) AS observations
                FROM positive p
                LEFT JOIN signal_codes sc ON sc.code = p.signal_code
                GROUP BY p.signal_code
                ORDER BY companies DESC"""
            ) as cursor:
                return [dict(r) for r in await cursor.fetchall()]

    async def cohort(
        self,
        require: list[str],
        exclude: list[str] | None = None,
        min_confidence: float = 0.0,
        limit: int = 500,
    ) -> list[str]:
        """Company IDs carrying ALL required signals and none excluded.

        Set intersection happens in SQL — doing it in application code over a
        capped SELECT silently returns the wrong cohort.
        """
        if not require:
            return []
        req_ph = ",".join("?" for _ in require)
        sql = self._CURRENT_CTE + (
            f"SELECT company_id FROM positive "
            f"WHERE signal_code IN ({req_ph}) AND company_id != '' "
            "AND confidence >= ? "
            "GROUP BY company_id HAVING COUNT(DISTINCT signal_code) = ?"
        )
        params: list = [*require, float(min_confidence), len(set(require))]
        if exclude:
            exc_ph = ",".join("?" for _ in exclude)
            sql += (
                " AND company_id NOT IN ("
                f"SELECT company_id FROM positive WHERE signal_code IN ({exc_ph})"
                ")"
            )
            params.extend(exclude)
        sql += " LIMIT ?"
        params.append(int(limit))
        async with self._connect() as db:
            async with db.execute(sql, params) as cursor:
                return [row[0] for row in await cursor.fetchall()]

    async def ranked_company_ids(self, code: str, phrase: str) -> set[str]:
        """Companies currently ranked (or in the pack) for this search phrase."""
        async with self._connect() as db:
            async with db.execute(
                self._CURRENT_CTE + " SELECT DISTINCT company_id FROM positive "
                "WHERE signal_code = ? AND value_text = ? AND company_id != ''",
                (code, phrase),
            ) as cursor:
                return {row[0] for row in await cursor.fetchall()}

    async def cohort_companies(self, require: list[str], exclude: list[str],
                               offset: int = 0, limit: int | None = None,
                               ranges: list[dict] | None = None) -> tuple[int, list[dict]]:
        """Count all matches and page company details in one read snapshot.

        ``ranges`` are numeric filters, ``[{"code", "min", "max"}]`` with
        either bound optional: organic rank 11-30 is
        ``{"code": "SERP_RANK", "min": 11, "max": 30}``. A range implies the
        signal is present, so a range alone is a cohort.
        """
        ranges = list(ranges or [])
        if not require and not ranges:
            return 0, []
        require = list(dict.fromkeys(require))
        exclude = list(dict.fromkeys(exclude))
        where, params = [], []
        if require:
            where.append(
                "id IN (SELECT company_id FROM positive WHERE company_id != '' AND "
                f"signal_code IN ({','.join('?' for _ in require)}) "
                "AND confidence >= 0 GROUP BY company_id "
                "HAVING COUNT(DISTINCT signal_code) = ?)")
            params += [*require, len(require)]
        if exclude:
            where.append("id NOT IN (SELECT company_id FROM positive "
                         f"WHERE signal_code IN ({','.join('?' for _ in exclude)}))")
            params.extend(exclude)
        for r in ranges:
            # The same current, positive, confidence >= 0 view require uses.
            sub = ("id IN (SELECT company_id FROM positive WHERE signal_code = ? "
                   "AND value_num IS NOT NULL AND confidence >= 0")
            params.append(r["code"])
            if r.get("min") is not None:
                sub += " AND value_num >= ?"
                params.append(float(r["min"]))
            if r.get("max") is not None:
                sub += " AND value_num <= ?"
                params.append(float(r["max"]))
            where.append(sub + ")")
        base = (self._CURRENT_CTE +
                " SELECT {columns} FROM companies WHERE " + " AND ".join(where))
        async with self._connect() as db:
            db.row_factory = aiosqlite.Row
            await db.execute("BEGIN")
            try:
                async with db.execute(base.format(columns="COUNT(*)"), params) as cursor:
                    size = (await cursor.fetchone())[0]
                sql = base.format(columns="id, name, domain, website, industry, location")
                sql += " ORDER BY LOWER(COALESCE(name, '')), id"
                page_params = list(params)
                if limit is not None:
                    sql += " LIMIT ? OFFSET ?"
                    page_params.extend([limit, offset])
                async with db.execute(sql, page_params) as cursor:
                    return size, [dict(row) for row in await cursor.fetchall()]
            finally:
                await db.rollback()

    async def companies_needing_profile(
        self, limit: int = 100, stale_days: int = 90, *, newest_first: bool = False
    ) -> list[dict]:
        """Companies a profile run should visit next.

        Never checked, or last checked longer ago than ``stale_days`` —
        ordered nulls-first so it rotates through the whole backlog instead
        of retrying the same top-N-by-created_at companies every cycle.
        ``profile_checked_at`` is set on every attempt regardless of outcome
        (see ProfileCollector.run), so an unreachable site still counts as
        checked and rotates out instead of being retried forever. A profile
        observation written any other way still counts too, whichever is newer.

        Businesses with no domain are excluded — there is no site to read.
        They are not a failure, they are the NO_WEBSITE cohort.
        """
        order = (
            f"({_LAST_PROFILED} IS NOT NULL), c.updated_at DESC, c.created_at DESC"
            if newest_first
            else f"{_LAST_PROFILED} IS NOT NULL, {_LAST_PROFILED}"
        )
        async with self._connect() as db:
            db.row_factory = aiosqlite.Row
            async with db.execute(
                f"""SELECT c.id, c.name, c.domain
                   FROM companies c
                   {_LAST_PROFILED_JOIN}
                   WHERE c.domain != ''
                     AND ({_LAST_PROFILED} IS NULL
                          OR {_LAST_PROFILED} < datetime('now', ?))
                   ORDER BY {order}
                   LIMIT ?""",
                (f"-{int(stale_days)} days", int(limit)),
            ) as cursor:
                return [dict(r) for r in await cursor.fetchall()]

    async def count_companies_needing_profile(self, stale_days: int = 90) -> int:
        async with self._connect() as db:
            async with db.execute(
                f"""SELECT COUNT(*) FROM companies c
                   {_LAST_PROFILED_JOIN}
                   WHERE c.domain != ''
                     AND ({_LAST_PROFILED} IS NULL
                          OR {_LAST_PROFILED} < datetime('now', ?))""",
                (f"-{int(stale_days)} days",),
            ) as cursor:
                row = await cursor.fetchone()
                return row[0] if row else 0

    async def mark_company_profiled(self, company_id: str):
        """Record that a profile pass looked at this company, whether or
        not it was reachable — advances the rotation regardless."""
        async with self._connect() as db:
            await db.execute(
                """UPDATE companies SET profile_checked_at = CURRENT_TIMESTAMP,
                       updated_at = CURRENT_TIMESTAMP WHERE id = ?""",
                (company_id,),
            )
            await db.commit()

    async def rename_company(self, company_id: str, name: str):
        """Set a company's name, and the copy each of its prospects carries."""
        async with self._connect() as db:
            await db.execute(
                "UPDATE companies SET name = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
                (name, company_id),
            )
            await db.execute(
                "UPDATE prospects SET company = ?, updated_at = CURRENT_TIMESTAMP "
                "WHERE company_id = ?",
                (name, company_id),
            )
            await db.commit()

    async def fill_company_fields(
        self,
        company_id: str,
        *,
        domain: str = "",
        website: str = "",
        phone: str = "",
        location: str = "",
    ) -> bool:
        """Populate empty metadata fields on an existing company without overwriting present values."""
        if not company_id:
            return False
        norm_dom = _norm(domain)
        async with self._connect() as db:
            db.row_factory = aiosqlite.Row
            async with db.execute(
                "SELECT domain, website, phone, location FROM companies WHERE id = ?",
                (company_id,),
            ) as cursor:
                row = await cursor.fetchone()
            if not row:
                return False
            updates: dict[str, str] = {}
            if norm_dom and not (row["domain"] or "").strip():
                async with db.execute(
                    "SELECT id FROM companies WHERE domain = ? AND id != ?",
                    (norm_dom, company_id),
                ) as dcur:
                    if not await dcur.fetchone():
                        updates["domain"] = norm_dom
            if website and not (row["website"] or "").strip():
                updates["website"] = website.strip()
            if phone and not (row["phone"] or "").strip():
                updates["phone"] = phone.strip()
            if location and not (row["location"] or "").strip():
                updates["location"] = location.strip()
            if not updates:
                return False
            set_clause = ", ".join(f"{col} = ?" for col in updates)
            try:
                await db.execute(
                    f"UPDATE companies SET {set_clause}, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
                    (*updates.values(), company_id),
                )
                await db.commit()
                return True
            except sqlite3.IntegrityError:
                return False

    async def companies_needing_prospects(
        self, limit: int = 10, stale_days: int = 14, *, newest_first: bool = False
    ) -> list[dict]:
        """Companies with a domain, zero prospects, and no recent check.

        `sellbird discover` (and other company-only sources) can add companies
        without ever finding a named contact at them. This is what lets a
        prospecting pass go back and fill that in, instead of only ever
        looking at companies it stumbles into fresh in the same cycle.

        Ordered by ``prospects_checked_at`` (nulls first) rather than
        recency, so a backfill pass rotates through the whole backlog
        instead of retrying the same top-N-by-created_at companies every
        cycle — a company a team page didn't exist for last time is worth
        another look after ``stale_days``, not a permanent skip.
        """
        order = (
            "c.prospects_checked_at IS NOT NULL, c.updated_at DESC, c.created_at DESC"
            if newest_first
            else "c.prospects_checked_at IS NOT NULL, c.prospects_checked_at"
        )
        async with self._connect() as db:
            db.row_factory = aiosqlite.Row
            async with db.execute(
                f"""SELECT c.id, c.name, c.domain, c.industry
                   FROM companies c
                   LEFT JOIN prospects p ON p.company_id = c.id
                   WHERE c.domain != ''
                     AND (c.prospects_checked_at IS NULL
                          OR c.prospects_checked_at < datetime('now', ?))
                   GROUP BY c.id
                   HAVING COUNT(p.id) = 0
                   ORDER BY {order}
                   LIMIT ?""",
                (f"-{int(stale_days)} days", int(limit)),
            ) as cursor:
                return [dict(r) for r in await cursor.fetchall()]

    async def mark_prospects_checked(self, company_id: str):
        """Record that a prospect-backfill pass looked at this company,
        whether or not it found anyone — advances the rotation regardless."""
        async with self._connect() as db:
            await db.execute(
                """UPDATE companies SET prospects_checked_at = CURRENT_TIMESTAMP,
                       updated_at = CURRENT_TIMESTAMP WHERE id = ?""",
                (company_id,),
            )
            await db.commit()

    # ── Run log (what ran, when, what it produced and cost) ──

    async def start_run(
        self, stage: str, provider: str = "", params: dict | None = None
    ) -> str:
        run_id = _new_id()
        async with self._connect() as db:
            await db.execute(
                "INSERT INTO runs (id, stage, provider, params_json, status) "
                "VALUES (?, ?, ?, ?, 'running')",
                (run_id, stage, provider, json.dumps(params or {})),
            )
            await db.commit()
        return run_id

    async def finish_run(
        self,
        run_id: str,
        status: str = "completed",
        records: int = 0,
        cost_usd: float = 0.0,
        error: str = "",
    ):
        async with self._connect() as db:
            await db.execute(
                "UPDATE runs SET status = ?, records = ?, cost_usd = ?, "
                "error = ?, ended_at = CURRENT_TIMESTAMP WHERE id = ?",
                (status, int(records), float(cost_usd), error[:500], run_id),
            )
            await db.commit()

    async def sweep_stale_runs(self, older_than_hours: int = 6) -> int:
        """A killed collector can't close its own run — never trust it to."""
        async with self._connect() as db:
            cursor = await db.execute(
                "UPDATE runs SET status = 'stale', ended_at = CURRENT_TIMESTAMP "
                "WHERE status = 'running' "
                "AND started_at < datetime('now', ?)",
                (f"-{int(older_than_hours)} hours",),
            )
            await db.commit()
            return cursor.rowcount

    async def get_runs(self, limit: int = 25) -> list[dict]:
        async with self._connect() as db:
            db.row_factory = aiosqlite.Row
            async with db.execute(
                "SELECT * FROM runs ORDER BY started_at DESC LIMIT ?", (int(limit),)
            ) as cursor:
                return [dict(r) for r in await cursor.fetchall()]

    # ── Settings (operational flags: kill switch, counters) ──

    FOOTER_HISTORY_KEY = "compliance_footer_history"

    async def remember_footer_lines(self, lines) -> None:
        """Keep every footer line Sellbird has sent under a cold email, so a
        reply quoting an old one (since reworded) is still known as ours."""
        lines = [l.strip() for l in lines if l and l.strip()]
        if not lines:
            return
        try:
            known = json.loads(await self.get_setting(self.FOOTER_HISTORY_KEY) or "[]")
        except (json.JSONDecodeError, TypeError):
            known = []
        if not isinstance(known, list):
            known = []
        merged = [l for l in known if isinstance(l, str)]
        merged += [l for l in lines if l not in merged]
        if merged != known:
            await self.set_setting(self.FOOTER_HISTORY_KEY, json.dumps(merged[-50:]))

    async def get_footer_history(self) -> list[str]:
        try:
            known = json.loads(await self.get_setting(self.FOOTER_HISTORY_KEY) or "[]")
        except (json.JSONDecodeError, TypeError):
            return []
        return [l for l in known if isinstance(l, str)] if isinstance(known, list) else []

    async def get_setting(self, key: str, default: str = "") -> str:
        async with self._connect() as db:
            async with db.execute(
                "SELECT value FROM settings WHERE key = ?", (key,)
            ) as cursor:
                row = await cursor.fetchone()
                return row[0] if row else default

    async def retry_write_failed(self) -> int:
        """Give every 'write_failed' prospect another try. Returns how many."""
        async with self._connect() as db:
            cursor = await db.execute(
                "UPDATE prospects SET status = 'new', updated_at = ? "
                "WHERE status = 'write_failed'",
                (_utcnow().isoformat(),),
            )
            await db.commit()
            return cursor.rowcount

    async def retry_no_tip(self) -> int:
        """Put every prospect writer.require_tip skipped ('no_tip') back in
        line. Returns how many."""
        async with self._connect() as db:
            cursor = await db.execute(
                "UPDATE prospects SET status = 'new', updated_at = ? WHERE status = 'no_tip'",
                (_utcnow().isoformat(),),
            )
            await db.commit()
            return cursor.rowcount

    async def delete_setting(self, key: str):
        async with self._connect() as db:
            await db.execute("DELETE FROM settings WHERE key = ?", (key,))
            await db.commit()

    async def set_setting(self, key: str, value: str):
        async with self._connect() as db:
            await db.execute(
                """INSERT INTO settings (key, value, updated_at)
                   VALUES (?, ?, CURRENT_TIMESTAMP)
                   ON CONFLICT(key) DO UPDATE SET
                       value = excluded.value, updated_at = CURRENT_TIMESTAMP""",
                (key, str(value)),
            )
            await db.commit()

    async def increment_setting(self, key: str, by: int = 1) -> int:
        delta = int(by)
        async with self._connect() as db:
            async with db.execute(
                """INSERT INTO settings (key, value, updated_at)
                   VALUES (?, ?, CURRENT_TIMESTAMP)
                   ON CONFLICT(key) DO UPDATE SET
                       value = CAST(
                           CAST(COALESCE(NULLIF(settings.value, ''), '0') AS INTEGER)
                           + CAST(excluded.value AS INTEGER)
                           AS TEXT
                       ),
                       updated_at = CURRENT_TIMESTAMP
                   RETURNING CAST(value AS INTEGER)""",
                (key, str(delta)),
            ) as cursor:
                row = await cursor.fetchone()
            await db.commit()
            return int(row[0]) if row else delta

    # ── Custom AI Enrichment Columns & Values (v18) ──

    @staticmethod
    def _normalize_enrichment_col(r: dict) -> dict:
        r["enabled"] = bool(r.get("enabled", 1))
        r["use_web_search"] = bool(r.get("use_web_search", 0))
        r["key"] = r.get("col_key") or ""
        fmt = r.get("output_format") or r.get("value_type") or "text"
        if fmt == "text" and r.get("value_type") and r["value_type"] != "text":
            fmt = r["value_type"]
        r["output_format"] = fmt
        r["value_type"] = r.get("value_type") or fmt
        return r

    async def add_enrichment_column(
        self,
        name: str,
        prompt: str = "",
        value_type: str = "text",
        entity_type: str = "company",
        *,
        key: str = "",
        output_format: str = "",
        column_type: str = "",
        use_web_search: bool = False,
        model: str = "",
        enabled: bool = True,
        column_id: str = "",
    ) -> str:
        """Create or update a custom AI enrichment column. Returns its id."""
        clean_name = (name or "").strip()
        if not clean_name:
            raise ValueError("enrichment column name cannot be empty")
        eff_entity = (entity_type or "company").strip().lower()
        eff_type = (output_format or column_type or value_type or "text").strip().lower()
        clean_key = (key or "").strip()
        col_id = column_id or _new_id()
        async with self._connect() as db:
            await db.execute(
                """INSERT INTO enrichment_columns
                       (id, name, col_key, entity_type, prompt, value_type,
                        output_format, use_web_search, model, enabled,
                        created_at, updated_at)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
                   ON CONFLICT(entity_type, LOWER(name)) DO UPDATE SET
                       name = excluded.name,
                       col_key = CASE WHEN excluded.col_key != ''
                                      THEN excluded.col_key
                                      ELSE enrichment_columns.col_key END,
                       prompt = excluded.prompt,
                       value_type = excluded.value_type,
                       output_format = excluded.output_format,
                       use_web_search = excluded.use_web_search,
                       model = excluded.model,
                       enabled = excluded.enabled,
                       updated_at = CURRENT_TIMESTAMP""",
                (
                    col_id, clean_name, clean_key, eff_entity,
                    (prompt or "").strip(), eff_type, eff_type,
                    1 if use_web_search else 0, (model or "").strip(),
                    1 if enabled else 0,
                ),
            )
            await db.commit()
            async with db.execute(
                "SELECT id FROM enrichment_columns WHERE entity_type = ? AND LOWER(name) = LOWER(?)",
                (eff_entity, clean_name),
            ) as cur:
                row = await cur.fetchone()
                return str(row[0]) if row else col_id

    async def update_enrichment_column(
        self,
        col_id: str,
        *,
        name: str | None = None,
        prompt: str | None = None,
        use_web_search: bool | None = None,
        output_format: str | None = None,
    ) -> dict | None:
        """Update an existing custom enrichment column's metadata and prompt."""
        updates: dict[str, Any] = {}
        if name is not None and name.strip():
            updates["name"] = name.strip()[:120]
        if prompt is not None and prompt.strip():
            updates["prompt"] = prompt.strip()[:2000]
        if use_web_search is not None:
            updates["use_web_search"] = 1 if use_web_search else 0
        if output_format is not None and output_format.strip():
            fmt = output_format.strip().lower()
            updates["value_type"] = fmt
            updates["output_format"] = fmt
        if not updates:
            return None
        updates["updated_at"] = _utcnow().isoformat()
        set_sql = ", ".join(f"{k} = ?" for k in updates)
        async with self._connect() as db:
            db.row_factory = aiosqlite.Row
            cur = await db.execute(
                f"UPDATE enrichment_columns SET {set_sql} WHERE id = ?",
                [*updates.values(), col_id],
            )
            await db.commit()
            if cur.rowcount == 0:
                return None
            async with db.execute("SELECT * FROM enrichment_columns WHERE id = ?", (col_id,)) as rcur:
                row = await rcur.fetchone()
                return dict(row) if row else None

    async def get_enrichment_columns(
        self,
        entity_type: str | None = None,
        *,
        enabled_only: bool = False,
    ) -> list[dict]:
        """List custom enrichment columns."""
        where: list[str] = []
        params: list[Any] = []
        if entity_type:
            where.append("entity_type = ?")
            params.append(entity_type.strip().lower())
        if enabled_only:
            where.append("enabled = 1")
        sql = "SELECT * FROM enrichment_columns"
        if where:
            sql += " WHERE " + " AND ".join(where)
        sql += " ORDER BY created_at ASC, name ASC"
        async with self._connect() as db:
            db.row_factory = aiosqlite.Row
            async with db.execute(sql, params) as cursor:
                return [
                    self._normalize_enrichment_col(dict(r))
                    for r in await cursor.fetchall()
                ]

    async def delete_enrichment_column(self, column_id: str) -> bool:
        """Delete a custom enrichment column (by id or name) and its stored values."""
        target = (column_id or "").strip()
        if not target:
            return False
        async with self._connect() as db:
            async with db.execute(
                "SELECT id FROM enrichment_columns WHERE id = ?", (target,)
            ) as cur:
                row = await cur.fetchone()
            if not row:
                async with db.execute(
                    "SELECT id FROM enrichment_columns WHERE LOWER(name) = LOWER(?)",
                    (target,),
                ) as cur:
                    row = await cur.fetchone()
            if not row:
                return False
            real_id = row[0]
            await db.execute(
                "DELETE FROM enrichment_values WHERE column_id = ?", (real_id,)
            )
            cursor = await db.execute(
                "DELETE FROM enrichment_columns WHERE id = ?", (real_id,)
            )
            await db.commit()
            return cursor.rowcount > 0

    async def set_enrichment_value(
        self,
        column_id: str,
        entity_id: str = "",
        value: Any = "",
        *,
        entity_type: str = "company",
        company_id: str = "",
        prospect_id: str = "",
        confidence: float = 1.0,
        source_url: str = "",
        status: str = "completed",
        error: str = "",
    ) -> str:
        """Upsert one enrichment cell value for a company or prospect."""
        eff_entity_id = entity_id
        eff_entity_type = entity_type
        if not eff_entity_id:
            if prospect_id:
                eff_entity_id = prospect_id
                eff_entity_type = "prospect"
            elif company_id:
                eff_entity_id = company_id
                eff_entity_type = "company"
        if not eff_entity_id:
            raise ValueError("entity_id (or company_id / prospect_id) is required")
        if isinstance(value, (dict, list)):
            stored_val = json.dumps(value)
        elif value is None:
            stored_val = ""
        else:
            stored_val = str(value)
        val_id = _new_id()
        async with self._connect() as db:
            await db.execute(
                """INSERT INTO enrichment_values
                       (id, column_id, entity_type, entity_id, value, confidence,
                        source_url, status, error, updated_at)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
                   ON CONFLICT(column_id, entity_id) DO UPDATE SET
                       entity_type = excluded.entity_type,
                       value = excluded.value,
                       confidence = excluded.confidence,
                       source_url = excluded.source_url,
                       status = excluded.status,
                       error = excluded.error,
                       updated_at = CURRENT_TIMESTAMP""",
                (
                    val_id, column_id, eff_entity_type, eff_entity_id,
                    stored_val, float(confidence), source_url or "",
                    status or "completed", (error or "")[:500],
                ),
            )
            await db.commit()
            async with db.execute(
                "SELECT id FROM enrichment_values WHERE column_id = ? AND entity_id = ?",
                (column_id, eff_entity_id),
            ) as cur:
                row = await cur.fetchone()
                return str(row[0]) if row else val_id

    async def get_enrichment_values(
        self,
        entity_id: str | None = None,
        *,
        column_id: str | None = None,
        entity_type: str | None = None,
        company_id: str | None = None,
        prospect_id: str | None = None,
    ) -> list[dict]:
        """Fetch enrichment cell values joined with column metadata."""
        eff_entity_id = entity_id or prospect_id or company_id
        where: list[str] = []
        params: list[Any] = []
        if eff_entity_id:
            where.append("v.entity_id = ?")
            params.append(eff_entity_id)
        if column_id:
            where.append("v.column_id = ?")
            params.append(column_id)
        if entity_type:
            where.append("v.entity_type = ?")
            params.append(entity_type.strip().lower())
        sql = """SELECT v.*, c.name AS column_name, c.col_key AS col_key,
                        c.value_type AS value_type, c.output_format AS output_format,
                        c.use_web_search AS use_web_search, c.prompt AS column_prompt
                 FROM enrichment_values v
                 LEFT JOIN enrichment_columns c ON c.id = v.column_id"""
        if where:
            sql += " WHERE " + " AND ".join(where)
        sql += " ORDER BY v.updated_at DESC"
        async with self._connect() as db:
            db.row_factory = aiosqlite.Row
            async with db.execute(sql, params) as cursor:
                rows = [dict(r) for r in await cursor.fetchall()]
        for r in rows:
            r["key"] = r.get("col_key") or ""
            r["use_web_search"] = bool(r.get("use_web_search", 0))
            fmt = r.get("output_format") or r.get("value_type") or "text"
            if fmt == "text" and r.get("value_type") and r["value_type"] != "text":
                fmt = r["value_type"]
            r["output_format"] = fmt
            r["value_type"] = r.get("value_type") or fmt
            if r.get("entity_type") == "company" and "company_id" not in r:
                r["company_id"] = r.get("entity_id") or ""
        return rows

    async def prospect_exists(
        self, email: str = "", linkedin_url: str = "",
        first_name: str = "", last_name: str = "", company: str = "",
    ) -> bool:
        async with self._connect() as db:
            if email:
                async with db.execute(
                    "SELECT 1 FROM prospects WHERE email = ?", (_norm(email),)
                ) as cursor:
                    if await cursor.fetchone():
                        return True
            if linkedin_url:
                async with db.execute(
                    "SELECT 1 FROM prospects WHERE linkedin_url = ?",
                    (linkedin_url.strip(),),
                ) as cursor:
                    if await cursor.fetchone():
                        return True
            # Name + company dedup (case-insensitive, expression-indexed)
            if first_name and last_name and company:
                async with db.execute(
                    """SELECT 1 FROM prospects
                       WHERE LOWER(first_name) = ? AND LOWER(last_name) = ?
                         AND LOWER(company) = ?""",
                    (first_name.lower(), last_name.lower(), company.lower()),
                ) as cursor:
                    if await cursor.fetchone():
                        return True
        return False

    async def count_writable_prospects(self, min_score: int = 0) -> int:
        """New prospects the Writer can draft for (a deliverable, unsuppressed email above min_score)."""
        marks = ",".join("?" for _ in WRITABLE_EMAIL_STATUSES)
        params: list[object] = list(WRITABLE_EMAIL_STATUSES)
        score_clause = ""
        if int(min_score or 0) > 0:
            score_clause = " AND COALESCE(score, 0) >= ?"
            params.append(int(min_score))
        async with self._connect() as db:
            async with db.execute(
                f"""SELECT email FROM prospects p
                    WHERE status = 'new' AND email != ''
                      AND email_status IN ({marks}){score_clause} AND NOT {_company_answered('p')}""",
                params,
            ) as cursor:
                emails = [row[0] for row in await cursor.fetchall()]
        if not emails:
            return 0
        suppressed = await self.suppressed_among(emails)
        return sum(1 for e in emails if _norm(e) not in suppressed)

    async def count_recent_unusable_prospects(self, hours: int = 24) -> int:
        """New prospects found in the last ``hours`` that the Writer can't use."""
        since = (_utcnow() - timedelta(hours=hours)).isoformat()
        marks = ",".join("?" for _ in WRITABLE_EMAIL_STATUSES)
        async with self._connect() as db:
            async with db.execute(
                f"""SELECT COUNT(*) FROM prospects
                    WHERE status = 'new'
                      AND NOT (COALESCE(email, '') != ''
                               AND COALESCE(email_status, '') IN ({marks}))
                      AND datetime(created_at) >= datetime(?)""",
                (*WRITABLE_EMAIL_STATUSES, since),
            ) as cursor:
                return (await cursor.fetchone())[0]

    async def count_prospects_by_status(self) -> dict[str, int]:
        async with self._connect() as db:
            async with db.execute(
                "SELECT status, COUNT(*) FROM prospects GROUP BY status"
            ) as cursor:
                rows = await cursor.fetchall()
                return {row[0]: row[1] for row in rows}

    # ── Feedback ──

    async def add_feedback(
        self, entity_type: str, entity_id: str, comment: str
    ) -> str:
        feedback_id = _new_id()
        async with self._connect() as db:
            await db.execute(
                """INSERT INTO feedback (id, entity_type, entity_id, comment)
                   VALUES (?, ?, ?, ?)""",
                (feedback_id, entity_type, entity_id, comment),
            )
            await db.commit()
        return feedback_id

    async def get_feedback(
        self, entity_type: str, entity_id: str
    ) -> list[dict]:
        async with self._connect() as db:
            db.row_factory = aiosqlite.Row
            async with db.execute(
                """SELECT * FROM feedback
                   WHERE entity_type = ? AND entity_id = ?
                   ORDER BY created_at DESC""",
                (entity_type, entity_id),
            ) as cursor:
                rows = await cursor.fetchall()
                return [dict(r) for r in rows]

    async def get_all_feedback(self) -> list[dict]:
        async with self._connect() as db:
            db.row_factory = aiosqlite.Row
            async with db.execute(
                "SELECT * FROM feedback ORDER BY created_at DESC LIMIT 100"
            ) as cursor:
                rows = await cursor.fetchall()
                return [dict(r) for r in rows]

    async def get_writing_feedback(
        self, prospect_ids: list[str] | tuple = (), limit: int = 10
    ) -> list[dict]:
        """What the owner said about past campaigns (newest first), plus
        anything said about these contacts: the Writer follows it.

        Each row: {"about": "campaign 'Denver roofers'" | "Dana Ruiz",
        "comment": ...}."""
        out: list[dict] = []
        async with self._connect() as db:
            db.row_factory = aiosqlite.Row
            async with db.execute(
                """SELECT f.comment, f.created_at, c.name FROM feedback f
                   LEFT JOIN campaigns c ON c.id = f.entity_id
                   WHERE f.entity_type = 'campaign' AND TRIM(f.comment) != ''
                   ORDER BY f.created_at DESC LIMIT ?""",
                (int(limit),),
            ) as cursor:
                for r in await cursor.fetchall():
                    about = f"campaign '{r['name']}'" if r["name"] else "a past campaign"
                    out.append({"about": about, "comment": r["comment"],
                                "created_at": r["created_at"]})
            ids = [i for i in prospect_ids if i][:50]
            if ids:
                marks = ",".join("?" * len(ids))
                async with db.execute(
                    f"""SELECT f.comment, f.created_at, p.first_name, p.last_name FROM feedback f
                        JOIN prospects p ON p.id = f.entity_id
                        WHERE f.entity_type = 'contact' AND f.entity_id IN ({marks})
                          AND TRIM(f.comment) != ''
                        ORDER BY f.created_at DESC LIMIT ?""",
                    (*ids, int(limit)),
                ) as cursor:
                    for r in await cursor.fetchall():
                        name = " ".join(x for x in (r["first_name"], r["last_name"]) if x)
                        out.append({"about": name or "this contact", "comment": r["comment"],
                                    "created_at": r["created_at"]})
        out.sort(key=lambda n: str(n.get("created_at") or ""), reverse=True)  # newest first
        return out

    # ── Reply Deduplication ──

    async def is_reply_processed(self, reply_id: str) -> bool:
        """Check if a reply has already been processed."""
        if not reply_id:
            return False
        async with self._connect() as db:
            async with db.execute(
                "SELECT 1 FROM processed_replies WHERE reply_id = ?", (reply_id,)
            ) as cursor:
                return bool(await cursor.fetchone())

    async def mark_reply_processed(self, reply_id: str):
        """Mark a reply as processed to avoid double-handling."""
        if not reply_id:
            return
        async with self._connect() as db:
            await db.execute(
                "INSERT OR IGNORE INTO processed_replies (reply_id) VALUES (?)",
                (reply_id,),
            )
            await db.commit()

    # ── Campaigns ──

    async def add_campaign(self, campaign: Campaign) -> str:
        if not campaign.id:
            campaign.id = _new_id()
        async with self._connect() as db:
            await db.execute(
                """INSERT INTO campaigns
                   (id, name, channel, instantly_campaign_id, sequence_json,
                    prospect_ids_json, status, framework, target_tags, schedule_json, created_at)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                (
                    campaign.id, campaign.name, campaign.channel,
                    campaign.instantly_campaign_id, campaign.sequence_json(),
                    json.dumps(campaign.prospect_ids), campaign.status,
                    getattr(campaign, "framework", "") or "",
                    getattr(campaign, "target_tags", "") or "",
                    campaign.schedule_json() if hasattr(campaign, "schedule_json") else "{}",
                    campaign.created_at.isoformat(),
                ),
            )
            await db.commit()
        return campaign.id

    async def get_campaign(self, campaign_id: str) -> dict | None:
        async with self._connect() as db:
            db.row_factory = aiosqlite.Row
            async with db.execute(
                "SELECT * FROM campaigns WHERE id = ?", (campaign_id,)
            ) as cursor:
                row = await cursor.fetchone()
                if not row:
                    return None
                d = dict(row)
                d["sequence"] = json.loads(d.get("sequence_json") or "[]")
                d["prospect_ids"] = json.loads(d.get("prospect_ids_json") or "[]")
                d["schedule"] = Campaign.schedule_from_json(d.get("schedule_json"))
                return d

    async def delete_campaign(self, campaign_id: str) -> bool:
        """Cancel queued campaign outbox drafts, release orphaned queued prospects, and delete the campaign."""
        now = _utcnow().isoformat()
        async with self._connect() as db:
            async with db.execute(
                "SELECT prospect_ids_json FROM campaigns WHERE id = ?", (campaign_id,)
            ) as cur:
                row = await cur.fetchone()
            pids = []
            if row and row[0]:
                try:
                    pids = [str(p) for p in json.loads(row[0] or "[]") if str(p).strip()]
                except Exception:
                    pids = []
            await db.execute(
                "UPDATE outbox SET status = 'cancelled', error = ?, updated_at = ? "
                "WHERE campaign_id = ? AND status IN ('pending_review', 'approved')",
                ("campaign_deleted", now, campaign_id),
            )
            cursor = await db.execute("DELETE FROM campaigns WHERE id = ?", (campaign_id,))
            if pids:
                marks = ",".join("?" for _ in pids)
                await db.execute(
                    f"UPDATE prospects SET status = 'new', updated_at = ? "
                    f"WHERE id IN ({marks}) AND status = 'queued' "
                    "AND NOT EXISTS (SELECT 1 FROM outbox o WHERE o.prospect_id = prospects.id "
                    "AND o.status IN ('pending_review', 'approved', 'sending'))",
                    [now, *pids],
                )
            await db.commit()
            return cursor.rowcount > 0

    async def get_campaigns_by_status(self, status: str) -> list[Campaign]:
        async with self._connect() as db:
            db.row_factory = aiosqlite.Row
            async with db.execute(
                "SELECT * FROM campaigns WHERE status = ?", (status,)
            ) as cursor:
                rows = await cursor.fetchall()
                campaigns = []
                for r in rows:
                    d = dict(r)
                    d["sequence"] = Campaign.sequence_from_json(d.pop("sequence_json"))
                    d["prospect_ids"] = json.loads(d.pop("prospect_ids_json") or "[]")
                    campaigns.append(Campaign(**d))
                return campaigns

    async def update_campaign(self, campaign_id: str, **kwargs):
        """Update whitelisted campaign columns in a single atomic statement."""
        if not kwargs:
            return
        invalid = set(kwargs) - _CAMPAIGN_COLUMNS
        if invalid:
            raise ValueError(f"Invalid campaign column(s): {sorted(invalid)}")
        set_clause = ", ".join(f"{key} = ?" for key in kwargs)
        async with self._connect() as db:
            await db.execute(
                f"UPDATE campaigns SET {set_clause} WHERE id = ?",
                (*kwargs.values(), campaign_id),
            )
            await db.commit()

    # ── Conversations ──

    async def add_conversation(self, convo: Conversation) -> str:
        if not convo.id:
            convo.id = _new_id()
        async with self._connect() as db:
            await db.execute(
                """INSERT INTO conversations
                   (id, prospect_id, campaign_id, channel, mailbox_id, thread_json,
                    intent, stage, status, created_at, updated_at)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                (
                    convo.id, convo.prospect_id, convo.campaign_id,
                    convo.channel, getattr(convo, "mailbox_id", "") or "",
                    convo.thread_json(), convo.intent,
                    convo.stage, convo.status, convo.created_at.isoformat(),
                    convo.updated_at.isoformat(),
                ),
            )
            await db.commit()
        return convo.id

    async def get_conversation(self, convo_id: str) -> Conversation | None:
        async with self._connect() as db:
            db.row_factory = aiosqlite.Row
            async with db.execute(
                "SELECT * FROM conversations WHERE id = ?", (convo_id,)
            ) as cursor:
                row = await cursor.fetchone()
                if not row:
                    return None
                d = dict(row)
                d["mailbox_id"] = d.get("mailbox_id") or ""
                d["thread"] = Conversation.thread_from_json(d.pop("thread_json"))
                return Conversation(**d)

    async def get_conversations_by_status(self, status: str) -> list[Conversation]:
        async with self._connect() as db:
            db.row_factory = aiosqlite.Row
            async with db.execute(
                "SELECT * FROM conversations WHERE status = ?", (status,)
            ) as cursor:
                rows = await cursor.fetchall()
                convos = []
                for r in rows:
                    d = dict(r)
                    d["mailbox_id"] = d.get("mailbox_id") or ""
                    d["thread"] = Conversation.thread_from_json(d.pop("thread_json"))
                    convos.append(Conversation(**d))
                return convos

    async def update_conversation(self, convo_id: str, **kwargs):
        """Update whitelisted conversation columns atomically (bumps updated_at)."""
        if not kwargs:
            return
        invalid = set(kwargs) - _CONVERSATION_COLUMNS
        if invalid:
            raise ValueError(f"Invalid conversation column(s): {sorted(invalid)}")
        set_clause = ", ".join(f"{key} = ?" for key in kwargs)
        async with self._connect() as db:
            await db.execute(
                f"UPDATE conversations SET {set_clause}, updated_at = ? WHERE id = ?",
                (*kwargs.values(), _utcnow().isoformat(), convo_id),
            )
            await db.commit()

    # ── Actions Log ──

    async def log_action(self, action_type: str, agent: str, details: dict | None = None):
        async with self._connect() as db:
            await db.execute(
                "INSERT INTO actions (id, action_type, agent, details_json) VALUES (?, ?, ?, ?)",
                (_new_id(), action_type, agent, json.dumps(details or {})),
            )
            await db.commit()

    # ── Analytics ──

    async def get_campaign_stats(self) -> list[dict]:
        """Get performance stats for each campaign (one indexed pass over conversations)."""
        async with self._connect() as db:
            db.row_factory = aiosqlite.Row
            async with db.execute(
                """SELECT c.id, c.name, c.status, COALESCE(c.framework, '') as framework, c.prospect_ids_json,
                          COUNT(v.id) as reply_count,
                          SUM(CASE WHEN v.intent IN ('interested', 'accepted_offer') OR v.stage = 'closing' THEN 1 ELSE 0 END) as positive_reply_count,
                          SUM(CASE WHEN v.intent = 'interested' THEN 1 ELSE 0 END) as interested_count,
                          SUM(CASE WHEN v.intent = 'objection' THEN 1 ELSE 0 END) as objection_count,
                          SUM(CASE WHEN v.intent = 'not_interested' THEN 1 ELSE 0 END) as not_interested_count
                   FROM campaigns c
                   LEFT JOIN conversations v ON v.campaign_id = c.id
                   WHERE c.status IN ('active', 'completed')
                   GROUP BY c.id
                   ORDER BY c.created_at DESC"""
            ) as cursor:
                rows = await cursor.fetchall()
                stats = []
                for r in rows:
                    d = dict(r)
                    for key in ("interested_count", "objection_count", "not_interested_count", "positive_reply_count"):
                        d[key] = d[key] or 0
                    prospect_ids = json.loads(d.get("prospect_ids_json") or "[]")
                    d["leads_count"] = len(prospect_ids)
                    d["reply_rate"] = (
                        round(d["reply_count"] / len(prospect_ids) * 100, 1)
                        if prospect_ids else 0
                    )
                    d["positive_reply_rate"] = (
                        round(d["positive_reply_count"] / len(prospect_ids) * 100, 1)
                        if prospect_ids else 0
                    )
                    stats.append(d)
                return stats

    async def get_intent_distribution(self) -> dict[str, int]:
        """Count conversations by intent."""
        async with self._connect() as db:
            async with db.execute(
                "SELECT intent, COUNT(*) FROM conversations WHERE intent != '' GROUP BY intent"
            ) as cursor:
                rows = await cursor.fetchall()
                return {row[0]: row[1] for row in rows}

    async def get_stage_distribution(self) -> dict[str, int]:
        """Count conversations by sales stage."""
        async with self._connect() as db:
            async with db.execute(
                "SELECT stage, COUNT(*) FROM conversations WHERE stage != '' GROUP BY stage"
            ) as cursor:
                rows = await cursor.fetchall()
                return {row[0]: row[1] for row in rows}

    # ── Usage Tracking ──

    async def get_usage_today(self, provider: str = "claude") -> int:
        """Brain calls made today on one provider's subscription."""
        column = _USAGE_LOG_COLUMN[provider]
        today = date.today().isoformat()
        async with self._connect() as db:
            async with db.execute(
                f"SELECT {column} FROM usage_log WHERE date = ?", (today,)
            ) as cursor:
                row = await cursor.fetchone()
                return (row[0] or 0) if row else 0

    async def increment_usage(self, provider: str = "claude"):
        column = _USAGE_LOG_COLUMN[provider]
        today = date.today().isoformat()
        async with self._connect() as db:
            await db.execute(
                f"""INSERT INTO usage_log (id, date, {column})
                   VALUES (?, ?, 1)
                   ON CONFLICT(date) DO UPDATE SET {column} = {column} + 1""",
                (_new_id(), today),
            )
            await db.commit()

    async def spend_today_usd(self) -> float:
        """Today's recorded model spend, in dollars, from usage_events.

        This is the number ``usage.max_daily_usd`` caps. It is deliberately
        the raw ledger total across every provider: a day's recorded spend
        is a day's spend, and the transport is the only writer that puts a
        non-zero cost_usd there today.
        """
        async with self._connect() as db:
            async with db.execute(
                "SELECT COALESCE(SUM(cost_usd), 0) FROM usage_events "
                "WHERE created_at >= date('now') AND created_at < date('now', '+1 day')"
            ) as cursor:
                row = await cursor.fetchone()
                return float((row[0] if row else 0.0) or 0.0)

    # ── Per-call usage accounting (usage_events) ──

    async def record_usage_event(
        self,
        *,
        agent: str = "",
        task: str = "",
        session_id: str = "",
        request_key: str = "",
        model: str = "",
        input_tokens: int = 0,
        output_tokens: int = 0,
        cache_read_tokens: int = 0,
        cache_creation_tokens: int = 0,
        cost_usd: float = 0.0,
        duration_ms: int = 0,
        num_turns: int = 0,
        is_error: bool = False,
        source: str = "result_json",
        created_at: str | None = None,
        provider: str = "claude",
    ) -> bool:
        """Insert one usage row (one model within one brain call).

        Returns False when the row was skipped as a duplicate (request_key
        uniqueness makes transcript reconciliation idempotent).
        """
        if provider not in BRAIN_PROVIDERS:
            raise ValueError(f"unknown brain provider: {provider!r}")
        async with self._connect() as db:
            cursor = await db.execute(
                """INSERT OR IGNORE INTO usage_events
                   (id, created_at, agent, task, session_id, request_key, model,
                    input_tokens, output_tokens, cache_read_tokens,
                    cache_creation_tokens, cost_usd, duration_ms, num_turns,
                    is_error, source, provider)
                   VALUES (?, COALESCE(?, CURRENT_TIMESTAMP), ?, ?, ?, ?, ?,
                           ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                (
                    _new_id(), created_at, agent, task, session_id, request_key,
                    model, int(input_tokens or 0), int(output_tokens or 0),
                    int(cache_read_tokens or 0), int(cache_creation_tokens or 0),
                    float(cost_usd or 0.0), int(duration_ms or 0),
                    int(num_turns or 0), 1 if is_error else 0, source, provider,
                ),
            )
            await db.commit()
            return cursor.rowcount > 0

    _USAGE_SUM = (
        "COUNT(DISTINCT CASE WHEN session_id != '' THEN session_id ELSE id END) AS calls, "
        "SUM(input_tokens) AS input_tokens, "
        "SUM(output_tokens) AS output_tokens, "
        "SUM(cache_read_tokens) AS cache_read_tokens, "
        "SUM(cache_creation_tokens) AS cache_creation_tokens, "
        "SUM(cost_usd) AS cost_usd"
    )

    @staticmethod
    def _usage_row_to_dict(row: aiosqlite.Row) -> dict:
        d = dict(row)
        for key, value in d.items():
            if value is None and key != "period":
                d[key] = 0
        if "cost_usd" in d:
            d["cost_usd"] = round(float(d["cost_usd"] or 0.0), 6)
        return d

    async def _usage_grouped(self, group_expr: str, alias: str, days: int) -> list[dict]:
        sql = (
            f"SELECT {group_expr} AS {alias}, {self._USAGE_SUM} "
            f"FROM usage_events "
            f"WHERE datetime(created_at) >= datetime('now', ?) "
            f"GROUP BY {alias} ORDER BY cost_usd DESC"
        )
        async with self._connect() as db:
            db.row_factory = aiosqlite.Row
            async with db.execute(sql, (f"-{int(days)} days",)) as cursor:
                return [self._usage_row_to_dict(r) for r in await cursor.fetchall()]

    async def usage_by_agent(self, days: int = 30) -> list[dict]:
        return await self._usage_grouped(
            "CASE WHEN agent = '' THEN 'other' ELSE agent END", "agent", days
        )

    async def usage_by_task(self, days: int = 30) -> list[dict]:
        return await self._usage_grouped(
            "CASE WHEN task = '' THEN 'other' ELSE task END", "task", days
        )

    async def usage_by_model(self, days: int = 30) -> list[dict]:
        return await self._usage_grouped(
            "CASE WHEN model = '' THEN 'unknown' ELSE model END", "model", days
        )

    async def usage_by_provider(self, days: int = 30) -> list[dict]:
        return await self._usage_grouped("provider", "provider", days)

    async def usage_by_day(self, days: int = 30) -> list[dict]:
        sql = (
            f"SELECT date(created_at) AS day, {self._USAGE_SUM} "
            f"FROM usage_events "
            f"WHERE datetime(created_at) >= datetime('now', ?) "
            f"GROUP BY day ORDER BY day ASC"
        )
        async with self._connect() as db:
            db.row_factory = aiosqlite.Row
            async with db.execute(sql, (f"-{int(days)} days",)) as cursor:
                return [self._usage_row_to_dict(r) for r in await cursor.fetchall()]

    async def usage_totals(self) -> dict:
        """Rollups for today / last 7 days / last 30 days (UTC)."""
        totals = {}
        async with self._connect() as db:
            db.row_factory = aiosqlite.Row
            for label, where in (
                ("today", "date(created_at) = date('now')"),
                ("week", "datetime(created_at) >= datetime('now', '-7 days')"),
                ("month", "datetime(created_at) >= datetime('now', '-30 days')"),
            ):
                async with db.execute(
                    f"SELECT {self._USAGE_SUM} FROM usage_events WHERE {where}"
                ) as cursor:
                    row = await cursor.fetchone()
                    totals[label] = self._usage_row_to_dict(row) if row else {}
        return totals

    # ── Summary for Decision Making ──

    async def get_state_summary(self, min_write_score: int = 0) -> dict:
        prospect_counts = await self.count_prospects_by_status()
        today = date.today().isoformat()
        async with self._connect() as db:
            async with db.execute(
                """SELECT
                     SUM(CASE WHEN status = 'draft' THEN 1 ELSE 0 END),
                     SUM(CASE WHEN status = 'draft' AND COALESCE(prospect_ids_json, '[]') NOT IN ('', '[]') THEN 1 ELSE 0 END),
                     SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END)
                   FROM campaigns"""
            ) as cursor:
                row = await cursor.fetchone()
                draft_campaigns = row[0] or 0
                deployable_draft_campaigns = row[1] or 0
                active_campaigns = row[2] or 0
            async with db.execute(
                "SELECT COUNT(*) FROM conversations WHERE status = 'open'"
            ) as cursor:
                open_conversations = (await cursor.fetchone())[0]
            async with db.execute(
                "SELECT COUNT(*) FROM conversations WHERE status = 'needs_human' AND intent = 'ooo'"
            ) as cursor:
                auto_reply_handoffs = (await cursor.fetchone())[0]
            async with db.execute(
                "SELECT claude_calls, codex_calls, openrouter_calls FROM usage_log WHERE date = ?",
                (today,),
            ) as cursor:
                usage_row = await cursor.fetchone()
                usage_today = (usage_row[0] or 0) if usage_row else 0
                codex_today = (usage_row[1] or 0) if usage_row else 0
                openrouter_today = (usage_row[2] or 0) if usage_row else 0

        return {
            "prospects": prospect_counts,
            # The 'new' prospects the Writer can act on. A guessed or invalid
            # address stays 'new' forever, so deciding from the raw count
            # would keep choosing write_campaign with nothing to write.
            "writable_prospects": await self.count_writable_prospects(min_score=min_write_score),
            # Unusable ones found in the last day: the heartbeat pauses
            # prospecting for the day when these alone fill the backlog.
            "recent_unusable_prospects": await self.count_recent_unusable_prospects(),
            "draft_campaigns": draft_campaigns,
            "deployable_draft_campaigns": deployable_draft_campaigns,
            "active_campaigns": active_campaigns,
            # The kill switch: native sending stages nothing while it's set.
            "sending_paused": bool(await self.get_setting("sending_paused")),
            "open_conversations": open_conversations,
            "auto_reply_handoffs": auto_reply_handoffs,
            "usage_today": usage_today,  # Claude calls (kept for compatibility)
            "openrouter_calls": openrouter_today,
            "usage_today_by_provider": (
                {"claude": usage_today, "codex": codex_today, "openrouter": openrouter_today}
                if openrouter_today
                else {"claude": usage_today, "codex": codex_today}
            ),
            # Companies discovered but not yet read. The heartbeat profiles
            # these every cycle — it is free, so it never competes with the
            # Claude budget the rest of the loop is rationing.
            "unprofiled": await self.count_companies_needing_profile(),
        }

    # ── LinkedIn touchpoints (v19) ──

    async def schedule_linkedin_touch(
        self, prospect_id: str, linkedin_url: str, *, action: str = "view",
        due_at: str = "",
    ) -> bool:
        """Queue one LinkedIn touch for a prospect. False if one already
        exists: one touch per prospect, ever (the unique index decides)."""
        url = str(linkedin_url or "").strip()
        if not url:
            return False
        async with self._connect() as db:
            cursor = await db.execute(
                "INSERT OR IGNORE INTO linkedin_touches "
                "(id, prospect_id, linkedin_url, action, status, due_at) "
                "VALUES (?, ?, ?, ?, 'pending', ?)",
                (uuid.uuid4().hex, prospect_id, url, action,
                 due_at or _utcnow().isoformat()),
            )
            await db.commit()
            return cursor.rowcount > 0

    async def due_linkedin_touches(self, limit: int = 10) -> list[dict]:
        """Pending touches whose due time has passed, oldest first."""
        async with self._connect() as db:
            db.row_factory = aiosqlite.Row
            async with db.execute(
                "SELECT * FROM linkedin_touches WHERE status = 'pending' "
                "AND (due_at IS NULL OR due_at <= ?) "
                "ORDER BY COALESCE(due_at, created_at) ASC LIMIT ?",
                (_utcnow().isoformat(), int(limit)),
            ) as cursor:
                return [dict(r) for r in await cursor.fetchall()]

    async def finish_linkedin_touch(self, touch_id: str, *, error: str = "") -> None:
        """Mark a touch done (or failed with the reason, retryable by hand)."""
        status = "failed" if error else "done"
        async with self._connect() as db:
            await db.execute(
                "UPDATE linkedin_touches SET status = ?, done_at = ?, error = ?, "
                "updated_at = ? WHERE id = ?",
                (status, _utcnow().isoformat(), error[:300], _utcnow().isoformat(), touch_id),
            )
            await db.commit()

    # ── Framework outcomes (v20, bandit) ──

    async def framework_stats(self) -> dict[str, tuple[int, int]]:
        """{framework: (replied, finished)} across all campaigns.

        A prospect counts as finished once its sequence has run its course:
        it replied, or it was contacted and then went quiet. Anyone still
        'new'/'queued' (not sent yet) or parked 'no_tip' is not counted.
        Frameworks with no history are absent — the sampler's uniform prior
        covers them.

        One query: campaigns carry their prospect ids as JSON, and
        json_each() joins them to prospects in SQL.
        """
        finished_states = ("replied", "interested", "accepted_offer", "meeting", "closed", "contacted", "lost", "opted_out")
        win_states = ("replied", "interested", "accepted_offer", "meeting", "closed")
        stats: dict[str, list[int]] = {}
        async with self._connect() as db:
            db.row_factory = aiosqlite.Row
            async with db.execute(
                "SELECT COALESCE(c.framework, '') AS fw, p.status, "
                "(SELECT v.intent FROM conversations v WHERE v.prospect_id = p.id "
                "ORDER BY v.updated_at DESC LIMIT 1) AS last_intent "
                "FROM campaigns c "
                "JOIN json_each(c.prospect_ids_json) je "
                "JOIN prospects p ON p.id = je.value"
            ) as cursor:
                rows = await cursor.fetchall()
            for row in rows:
                fw = row["fw"] or ""
                st = row["status"] or ""
                last_intent = row["last_intent"] or ""
                bucket = stats.setdefault(fw, [0, 0])
                if st in finished_states:
                    bucket[1] += 1
                    if st in win_states and last_intent not in ("unsubscribe", "not_interested", "ooo", "wrong_person"):
                        bucket[0] += 1
        # A framework with no finished prospect yet is left out, so the
        # sampler treats it as untried (uniform prior) rather than 0/0.
        return {fw: (v[0], v[1]) for fw, v in stats.items() if v[1] > 0}

    # ── Contact editing & Email Templates (v23) ──

    async def update_prospect(self, prospect_id: str, **kwargs) -> bool:
        """Update editable contact fields cleanly; preserves opted_out protection on status."""
        allowed = {
            "first_name", "last_name", "email", "title", "company",
            "phone", "email_status", "status", "tags", "linkedin_url",
            "seniority", "department", "score", "deal_value", "owner",
            "lead_quality", "next_follow_up", "lost_reason", "custom_fields_json",
        }
        fields: dict[str, object] = {}
        for k, v in kwargs.items():
            if k not in allowed or v is None:
                continue
            if k == "email":
                fields[k] = _norm(str(v))
            elif k == "tags":
                norm_tags = ", ".join(sorted({t.strip().lower() for t in str(v).split(",") if t.strip()}))
                fields[k] = norm_tags
            elif k == "deal_value":
                try:
                    fields[k] = max(0.0, float(v))
                except (TypeError, ValueError):
                    fields[k] = 0.0
            elif k == "score":
                try:
                    fields[k] = max(0, min(100, int(v)))
                except (TypeError, ValueError):
                    pass
            elif k == "lead_quality":
                qval = str(v).strip().upper()[:1]
                fields[k] = qval if qval in ("A", "B", "C", "D") else ""
            else:
                fields[k] = str(v).strip()
        if not fields:
            return False
        if "email_status" in fields:
            fields["email_verified"] = 1 if fields["email_status"] == "verified" else 0
        fields["updated_at"] = _utcnow().isoformat()
        new_status = fields.pop("status", None)

        async with self._connect() as db:
            sets = ", ".join(f"{k} = ?" for k in fields)
            cursor = await db.execute(
                f"UPDATE prospects SET {sets} WHERE id = ?",
                (*fields.values(), prospect_id),
            )
            if new_status is not None:
                await db.execute(
                    "UPDATE prospects SET status = ?, updated_at = ? "
                    "WHERE id = ? AND status IS NOT 'opted_out'",
                    (new_status, fields["updated_at"], prospect_id),
                )
            await db.commit()
            return cursor.rowcount > 0

    async def list_email_templates(self) -> list[dict]:
        """Return reusable email templates newest/most-used first."""
        async with self._connect() as db:
            db.row_factory = aiosqlite.Row
            async with db.execute(
                "SELECT * FROM email_templates ORDER BY usage_count DESC, updated_at DESC, created_at DESC"
            ) as cursor:
                return [dict(r) for r in await cursor.fetchall()]

    async def get_email_template(self, template_id: str) -> dict | None:
        async with self._connect() as db:
            db.row_factory = aiosqlite.Row
            async with db.execute(
                "SELECT * FROM email_templates WHERE id = ?",
                (template_id,),
            ) as cursor:
                row = await cursor.fetchone()
                return dict(row) if row else None

    async def add_email_template(
        self,
        *,
        name: str,
        category: str = "general",
        subject: str = "",
        body: str = "",
        tags: str = "",
    ) -> str:
        tid = _new_id()
        now = _utcnow().isoformat()
        norm_tags = ", ".join(sorted({t.strip().lower() for t in (tags or "").split(",") if t.strip()}))
        async with self._connect() as db:
            await db.execute(
                """INSERT INTO email_templates (id, name, category, subject, body, tags, created_at, updated_at)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?)""",
                (tid, name.strip(), (category or "general").strip().lower(), subject.strip(), body.strip(), norm_tags, now, now),
            )
            await db.commit()
        return tid

    async def update_email_template(self, template_id: str, **kwargs) -> bool:
        allowed = {"name", "category", "subject", "body", "tags"}
        fields = {}
        for k, v in kwargs.items():
            if k not in allowed or v is None:
                continue
            if k == "tags":
                fields[k] = ", ".join(sorted({t.strip().lower() for t in str(v).split(",") if t.strip()}))
            elif k == "category":
                fields[k] = str(v).strip().lower() or "general"
            else:
                fields[k] = str(v).strip()
        if not fields:
            return False
        fields["updated_at"] = _utcnow().isoformat()
        sets = ", ".join(f"{k} = ?" for k in fields)
        async with self._connect() as db:
            cursor = await db.execute(
                f"UPDATE email_templates SET {sets} WHERE id = ?",
                (*fields.values(), template_id),
            )
            await db.commit()
            return cursor.rowcount > 0

    async def delete_email_template(self, template_id: str) -> bool:
        async with self._connect() as db:
            cursor = await db.execute("DELETE FROM email_templates WHERE id = ?", (template_id,))
            await db.commit()
            return cursor.rowcount > 0

    async def seed_starter_templates(self) -> int:
        """Insert default high-converting cold & follow-up templates when absent by name."""
        starters = [
            {
                "name": "SaaS Product Launch Intro",
                "category": "cold",
                "tags": "saas, founder",
                "subject": "Quick idea for {{company}}",
                "body": "Hi {{first_name}},\n\nNoticed {{company}} scaling outbound right now. Most lean teams lose warm leads between initial cold touch and reply follow-up.\n\nWe help teams automate verified prospecting and personalized follow-ups in one place. Worth a quick look?",
            },
            {
                "name": "Local Business Free Audit",
                "category": "local",
                "tags": "local, service",
                "subject": "Quick question about {{company}}",
                "body": "Hi {{first_name}},\n\nI was looking up local businesses around your area and saw {{company}} has strong customer feedback.\n\nPut together a quick 2-minute breakdown on how similar local shops turn missed website visitors into booked appointments. Mind if I send it over?",
            },
            {
                "name": "Polite Value Bump (Follow-Up)",
                "category": "followup",
                "tags": "followup",
                "subject": "Re: Quick idea for {{company}}",
                "body": "Hi {{first_name}},\n\nFloating this back to the top in case this week got busy.\n\nHappy to share a 3-bullet walkthrough tailored to {{company}} if helpful, or let me know if this isn't a priority right now.",
            },
            {
                "name": "Positive Reply -> Booking Link",
                "category": "reply",
                "tags": "reply, booking",
                "subject": "Re: Quick chat",
                "body": "Sounds good {{first_name}}.\n\nDoes a quick 15-minute call later this week work to walk through how it fits {{company}}? Feel free to pick a time on my calendar or send two slots that work for you.",
            },
        ]
        existing = {t["name"].lower() for t in await self.list_email_templates()}
        added = 0
        for item in starters:
            if item["name"].lower() not in existing:
                await self.add_email_template(**item)
                added += 1
        return added

    # ── Apollo-style Saved Segments & Multi-Facet People Search (v24) ──

    async def list_saved_segments(self, entity_type: str = "") -> list[dict]:
        """Return saved filter lists ordered newest first."""
        sql = "SELECT * FROM saved_segments"
        params: list[Any] = []
        if entity_type:
            sql += " WHERE entity_type = ?"
            params.append(entity_type.strip().lower())
        sql += " ORDER BY updated_at DESC, created_at DESC"
        async with self._connect() as db:
            db.row_factory = aiosqlite.Row
            async with db.execute(sql, params) as cur:
                out = []
                for row in await cur.fetchall():
                    d = dict(row)
                    try:
                        d["filters"] = json.loads(d.get("filters_json") or "{}")
                    except Exception:
                        d["filters"] = {}
                    out.append(d)
                return out

    async def save_segment(
        self,
        name: str,
        filters: dict[str, Any],
        *,
        entity_type: str = "prospect",
        segment_id: str = "",
    ) -> str:
        """Create or update a saved Apollo smart filter segment."""
        clean_name = (name or "").strip()[:120]
        if not clean_name:
            raise ValueError("Segment name cannot be empty")
        etype = (entity_type or "prospect").strip().lower()
        sid = segment_id or _new_id()
        fjson = json.dumps(filters or {})
        async with self._connect() as db:
            await db.execute(
                """INSERT INTO saved_segments (id, name, entity_type, filters_json, created_at, updated_at)
                   VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
                   ON CONFLICT(entity_type, LOWER(name)) DO UPDATE SET
                       name = excluded.name,
                       filters_json = excluded.filters_json,
                       updated_at = CURRENT_TIMESTAMP""",
                (sid, clean_name, etype, fjson),
            )
            await db.commit()
            async with db.execute(
                "SELECT id FROM saved_segments WHERE entity_type = ? AND LOWER(name) = LOWER(?)",
                (etype, clean_name),
            ) as cur:
                row = await cur.fetchone()
                return str(row[0]) if row else sid

    async def delete_segment(self, segment_id: str) -> bool:
        async with self._connect() as db:
            cur = await db.execute("DELETE FROM saved_segments WHERE id = ?", (segment_id,))
            await db.commit()
            return cur.rowcount > 0

    async def apollo_search(
        self,
        *,
        q: str = "",
        seniority: str = "",
        email_status: str = "",
        status: str = "",
        min_score: int = 0,
        tech: str = "",
        tag: str = "",
        location: str = "",
        industry: str = "",
        list_id: str = "",
        lead_quality: str = "",
        sort: str = "score",
        page: int = 1,
        per_page: int = 50,
    ) -> dict[str, Any]:
        """Multi-facet Apollo-style contact + company intelligence search with pagination."""
        where: list[str] = []
        params: list[Any] = []
        if q.strip():
            like = f"%{q.strip().lower()}%"
            where.append(
                "(LOWER(p.first_name || ' ' || p.last_name) LIKE ? OR LOWER(p.email) LIKE ? "
                "OR LOWER(p.title) LIKE ? OR LOWER(p.company) LIKE ? OR LOWER(COALESCE(c.domain,'')) LIKE ? "
                "OR LOWER(COALESCE(p.tags,'')) LIKE ?)"
            )
            params.extend([like] * 6)
        if seniority.strip():
            levels = [s.strip().lower() for s in seniority.split(",") if s.strip()]
            if levels:
                marks = ",".join("?" for _ in levels)
                where.append(f"LOWER(COALESCE(p.seniority, '')) IN ({marks})")
                params.extend(levels)
        if email_status.strip():
            est = [s.strip().lower() for s in email_status.split(",") if s.strip()]
            if est:
                marks = ",".join("?" for _ in est)
                where.append(f"LOWER(COALESCE(p.email_status, '')) IN ({marks})")
                params.extend(est)
        if status.strip():
            sts = [s.strip().lower() for s in status.split(",") if s.strip()]
            if sts:
                marks = ",".join("?" for _ in sts)
                where.append(f"LOWER(COALESCE(p.status, '')) IN ({marks})")
                params.extend(sts)
        if int(min_score or 0) > 0:
            where.append("COALESCE(p.score, 0) >= ?")
            params.append(int(min_score))
        if tech.strip():
            tlike = f"%{tech.strip().lower()}%"
            where.append("LOWER(COALESCE(c.tech_stack_json, '')) LIKE ?")
            params.append(tlike)
        if tag.strip():
            where.append("LOWER(COALESCE(p.tags, '')) LIKE ?")
            params.append(f"%{tag.strip().lower()}%")
        if location.strip():
            where.append("LOWER(COALESCE(c.location, '')) LIKE ?")
            params.append(f"%{location.strip().lower()}%")
        if industry.strip():
            where.append("(LOWER(COALESCE(p.industry, '')) LIKE ? OR LOWER(COALESCE(c.industry, '')) LIKE ?)")
            ind_like = f"%{industry.strip().lower()}%"
            params.extend([ind_like, ind_like])
        if list_id.strip():
            where.append(
                "EXISTS (SELECT 1 FROM lead_list_members llm WHERE llm.prospect_id = p.id AND llm.list_id = ?)"
            )
            params.append(list_id.strip())
        if lead_quality.strip():
            qgrades = [g.strip().upper()[:1] for g in lead_quality.split(",") if g.strip()]
            if qgrades:
                marks = ",".join("?" for _ in qgrades)
                where.append(f"UPPER(COALESCE(p.lead_quality, '')) IN ({marks})")
                params.extend(qgrades)

        where_sql = (" WHERE " + " AND ".join(where)) if where else ""
        order_map = {
            "score": "p.score DESC, p.created_at DESC",
            "deal_value": "COALESCE(p.deal_value, 0) DESC, p.score DESC",
            "newest": "p.created_at DESC",
            "company": "LOWER(COALESCE(p.company, '')) ASC, p.score DESC",
            "name": "LOWER(p.first_name || ' ' || p.last_name) ASC",
        }
        order_sql = order_map.get(sort.strip().lower(), order_map["score"])
        cap = max(1, min(200, int(per_page or 50)))
        pg = max(1, int(page or 1))
        offset = (pg - 1) * cap

        async with self._connect() as db:
            db.row_factory = aiosqlite.Row
            async with db.execute(
                f"SELECT COUNT(*) FROM prospects p LEFT JOIN companies c ON c.id = p.company_id{where_sql}",
                params,
            ) as cur:
                total = int((await cur.fetchone())[0] or 0)
            sql = (
                "SELECT p.*, COALESCE(c.domain, '') AS company_domain, "
                "COALESCE(c.location, '') AS company_location, "
                "COALESCE(c.tech_stack_json, '[]') AS company_tech_stack_json, "
                "COALESCE(c.signals_json, '[]') AS company_signals_json, "
                "COALESCE((SELECT COUNT(*) FROM lead_tasks lt WHERE lt.prospect_id = p.id AND lt.status = 'open'), 0) AS open_tasks_count "
                "FROM prospects p LEFT JOIN companies c ON c.id = p.company_id"
                f"{where_sql} ORDER BY {order_sql} LIMIT ? OFFSET ?"
            )
            async with db.execute(sql, [*params, cap, offset]) as cur:
                items = []
                for row in await cur.fetchall():
                    d = dict(row)
                    try:
                        d["company_tech_stack"] = json.loads(d.pop("company_tech_stack_json", "[]") or "[]")
                    except Exception:
                        d["company_tech_stack"] = []
                    try:
                        d["company_signals"] = json.loads(d.pop("company_signals_json", "[]") or "[]")
                    except Exception:
                        d["company_signals"] = []
                    items.append(d)

        pages = max(1, (total + cap - 1) // cap)
        return {
            "items": items,
            "total": total,
            "page": min(pg, pages),
            "per_page": cap,
            "pages": pages,
        }

    async def apollo_facets(self) -> dict[str, Any]:
        """Return live Apollo-style filter counts across seniority, verification, scores, tech & locations."""
        async with self._connect() as db:
            db.row_factory = aiosqlite.Row
            async with db.execute(
                "SELECT p.seniority, p.email_status, p.status, p.score, p.tags, "
                "COALESCE(p.industry, c.industry, '') AS eff_industry, "
                "COALESCE(c.location, '') AS location, "
                "COALESCE(c.tech_stack_json, '[]') AS tech_stack_json "
                "FROM prospects p LEFT JOIN companies c ON c.id = p.company_id"
            ) as cur:
                rows = await cur.fetchall()

        seniority: dict[str, int] = {}
        email_status: dict[str, int] = {}
        status: dict[str, int] = {}
        industries: dict[str, int] = {}
        locations: dict[str, int] = {}
        tags: dict[str, int] = {}
        techs: dict[str, int] = {}
        score_buckets = {"50": 0, "70": 0, "85": 0}

        for r in rows:
            sen = str(r["seniority"] or "").strip().lower()
            if sen:
                seniority[sen] = seniority.get(sen, 0) + 1
            est = str(r["email_status"] or "unknown").strip().lower() or "unknown"
            email_status[est] = email_status.get(est, 0) + 1
            st = str(r["status"] or "new").strip().lower() or "new"
            status[st] = status.get(st, 0) + 1
            sc = int(r["score"] or 0)
            if sc >= 50:
                score_buckets["50"] += 1
            if sc >= 70:
                score_buckets["70"] += 1
            if sc >= 85:
                score_buckets["85"] += 1
            ind = str(r["eff_industry"] or "").strip()
            if ind:
                industries[ind] = industries.get(ind, 0) + 1
            loc = str(r["location"] or "").strip()
            if loc:
                locations[loc] = locations.get(loc, 0) + 1
            for tg in str(r["tags"] or "").split(","):
                t = tg.strip().lower()
                if t:
                    tags[t] = tags.get(t, 0) + 1
            try:
                tlist = json.loads(r["tech_stack_json"] or "[]")
                if isinstance(tlist, list):
                    for tk in tlist:
                        tk_clean = str(tk or "").strip()
                        if tk_clean:
                            techs[tk_clean] = techs.get(tk_clean, 0) + 1
            except Exception:
                pass

        def _top(d: dict[str, int], limit: int = 12) -> list[dict[str, Any]]:
            return [
                {"value": k, "count": v}
                for k, v in sorted(d.items(), key=lambda kv: (-kv[1], kv[0]))[:limit]
            ]

        return {
            "total": len(rows),
            "seniority": seniority,
            "email_status": email_status,
            "status": status,
            "score_buckets": score_buckets,
            "top_tags": _top(tags, 15),
            "top_techs": _top(techs, 12),
            "top_locations": _top(locations, 12),
            "top_industries": _top(industries, 12),
        }


