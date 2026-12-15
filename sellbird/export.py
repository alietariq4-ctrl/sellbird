"""Prospect-list export — the list itself is the product.

Produces a CSV that drops straight into Instantly, Smartlead, or any
sequencer (email / first_name / last_name / company_name / personalization
columns), plus Sellbird's own quality columns (score, email_status, signals)
so a human can eyeball what they're getting.
"""

import csv
import inspect
import io
import logging

from sellbird.gate import do_not_contact_match
from sellbird.state import StateManager

logger = logging.getLogger("sellbird.export")

# Column order chosen so the file imports cleanly into cold-email tools
# without remapping; extra columns are simply available as custom variables.
CSV_COLUMNS = [
    "email", "first_name", "last_name", "company_name", "title",
    "website", "linkedin_url", "industry", "personalization",
    "email_status", "score", "seniority", "source", "status", "created_at",
]

DEFAULT_EMAIL_STATUSES = ["verified", "risky"]


async def collect_prospects(
    state: StateManager,
    email_statuses: list[str] | None = None,
    min_score: int = 0,
    statuses: list[str] | None = None,
    include_all: bool = False,
    config=None,
    *,
    q: str = "",
    seniority: list[str] | str | None = None,
    tech: str = "",
    tag: str = "",
    location: str = "",
    industry: str = "",
    list_id: str = "",
    lead_quality: list[str] | str | None = None,
) -> list[dict]:
    """Fetch prospects matching the filters as export-ready dicts.

    Default view is the *deliverable* list (verified + risky emails).
    Outreach exports exclude opted-out prospects even with explicit filters.
    ``include_all`` disables every filter for a full dump.
    """
    import aiosqlite

    from sellbird import storage

    where = []
    params: list = []
    if not include_all:
        # Opt-outs must not be reintroduced by an outreach filter. IS NOT also
        # preserves legacy NULL statuses; only known opt-outs are suppressed.
        where.append("p.status IS NOT ?")
        params.append("opted_out")
        wanted = email_statuses if email_statuses is not None else DEFAULT_EMAIL_STATUSES
        if wanted:
            placeholders = ",".join("?" for _ in wanted)
            where.append(f"p.email != '' AND LOWER(COALESCE(p.email_status, '')) IN ({placeholders})")
            params.extend(str(w).strip().lower() for w in wanted)
        if min_score > 0:
            where.append("COALESCE(p.score, 0) >= ?")
            params.append(int(min_score))
        if statuses:
            placeholders = ",".join("?" for _ in statuses)
            where.append(f"LOWER(COALESCE(p.status, '')) IN ({placeholders})")
            params.extend(str(s).strip().lower() for s in statuses)
        if (q or "").strip():
            like = f"%{q.strip().lower()}%"
            where.append(
                "(LOWER(COALESCE(p.first_name,'') || ' ' || COALESCE(p.last_name,'')) LIKE ? "
                "OR LOWER(COALESCE(p.email,'')) LIKE ? OR LOWER(COALESCE(p.title,'')) LIKE ? "
                "OR LOWER(COALESCE(p.company,'')) LIKE ? OR LOWER(COALESCE(c.domain,'')) LIKE ? "
                "OR LOWER(COALESCE(p.tags,'')) LIKE ?)"
            )
            params.extend([like] * 6)
        sen_list = [s.strip().lower() for s in (seniority.split(",") if isinstance(seniority, str) else (seniority or [])) if str(s).strip()]
        if sen_list:
            placeholders = ",".join("?" for _ in sen_list)
            where.append(f"LOWER(COALESCE(p.seniority, '')) IN ({placeholders})")
            params.extend(sen_list)
        if (tech or "").strip():
            where.append("LOWER(COALESCE(c.tech_stack_json, '')) LIKE ?")
            params.append(f"%{tech.strip().lower()}%")
        if (tag or "").strip():
            where.append("LOWER(COALESCE(p.tags, '')) LIKE ?")
            params.append(f"%{tag.strip().lower()}%")
        if (location or "").strip():
            where.append("LOWER(COALESCE(c.location, '')) LIKE ?")
            params.append(f"%{location.strip().lower()}%")
        if (industry or "").strip():
            ind_like = f"%{industry.strip().lower()}%"
            where.append("(LOWER(COALESCE(p.industry, '')) LIKE ? OR LOWER(COALESCE(c.industry, '')) LIKE ?)")
            params.extend([ind_like, ind_like])
        if (list_id or "").strip():
            where.append(
                "EXISTS (SELECT 1 FROM lead_list_members llm WHERE llm.prospect_id = p.id AND llm.list_id = ?)"
            )
            params.append(list_id.strip())
        lq_list = [g.strip().upper()[:1] for g in (lead_quality.split(",") if isinstance(lead_quality, str) else (lead_quality or [])) if str(g).strip()]
        if lq_list:
            placeholders = ",".join("?" for _ in lq_list)
            where.append(f"UPPER(COALESCE(p.lead_quality, '')) IN ({placeholders})")
            params.extend(lq_list)

    sql = "SELECT p.* FROM prospects p LEFT JOIN companies c ON c.id = p.company_id"
    if where:
        sql += " WHERE " + " AND ".join(where)
    sql += " ORDER BY p.score DESC, p.created_at DESC"

    async with storage.connect(state.db_path) as db:
        db.row_factory = aiosqlite.Row
        async with db.execute(sql, params) as cursor:
            rows = [dict(r) for r in await cursor.fetchall()]

    if not include_all:
        # A list for another sequencer is still contact: leave out anyone on
        # compliance.do_not_contact, as the send gate would, plus DB suppressions.
        rows = [r for r in rows
                if not do_not_contact_match(r.get("email") or "", _do_not_contact(config))]
        suppressed_among = getattr(state, "suppressed_among", None)
        if callable(suppressed_among) and rows:
            res = suppressed_among([r.get("email") or "" for r in rows])
            if inspect.isawaitable(res):
                res = await res
            suppressed = res or {}
            if suppressed:
                rows = [
                    r for r in rows
                    if (r.get("email") or "").strip().lower() not in suppressed
                ]

    out = []
    for r in rows:
        out.append({
            "email": r.get("email", ""),
            "first_name": r.get("first_name", ""),
            "last_name": r.get("last_name", ""),
            "company_name": r.get("company", ""),
            "title": r.get("title", ""),
            "website": r.get("source_url", ""),
            "linkedin_url": r.get("linkedin_url", ""),
            "industry": r.get("industry", ""),
            "personalization": r.get("personalization_notes", ""),
            "email_status": r.get("email_status", ""),
            "score": r.get("score", 0),
            "seniority": r.get("seniority", ""),
            "source": r.get("source", ""),
            "status": r.get("status", ""),
            "created_at": r.get("created_at", ""),
        })
    return out


def _do_not_contact(config) -> list[str]:
    from sellbird.config import (
        ConfigError, ConfigFileNotFoundError, do_not_contact_from_file, live_do_not_contact,
    )
    if config is not None:
        return live_do_not_contact(config)
    try:
        return do_not_contact_from_file()
    except (ConfigFileNotFoundError, FileNotFoundError):
        return []
    except Exception as e:
        # Never export the people the list was meant to keep out.
        raise ConfigError(f"compliance.do_not_contact couldn't be read ({e}). "
                          "Fix it before exporting.") from e


def _safe_csv_cell(val: object) -> str:
    """Neutralize spreadsheet formula prefixes (=, +, -, @, tab, CR, LF) including leading spaces."""
    s = "" if val is None else str(val)
    if s and (s.lstrip().startswith(("=", "+", "-", "@")) or s.startswith(("\t", "\r", "\n"))):
        return "'" + s
    return s


def to_csv(rows: list[dict]) -> str:
    buf = io.StringIO()
    writer = csv.DictWriter(buf, fieldnames=CSV_COLUMNS, extrasaction="ignore")
    writer.writeheader()
    for row in rows:
        safe_row = {col: _safe_csv_cell(row.get(col, "")) for col in CSV_COLUMNS}
        writer.writerow(safe_row)
    return buf.getvalue()


async def export_prospects_csv(
    state: StateManager,
    out_path: str | None = None,
    email_statuses: list[str] | None = None,
    min_score: int = 0,
    statuses: list[str] | None = None,
    include_all: bool = False,
    config=None,
    *,
    q: str = "",
    seniority: list[str] | str | None = None,
    tech: str = "",
    tag: str = "",
    location: str = "",
    industry: str = "",
    list_id: str = "",
    lead_quality: list[str] | str | None = None,
) -> tuple[int, str]:
    """Export prospects to CSV. Returns (row_count, csv_text).

    Writes to ``out_path`` when given; caller handles printing/serving.
    """
    rows = await collect_prospects(
        state,
        email_statuses=email_statuses,
        min_score=min_score,
        statuses=statuses,
        include_all=include_all,
        config=config,
        q=q,
        seniority=seniority,
        tech=tech,
        tag=tag,
        location=location,
        industry=industry,
        list_id=list_id,
        lead_quality=lead_quality,
    )
    text = to_csv(rows)
    if out_path:
        with open(out_path, "w", newline="", encoding="utf-8") as f:
            f.write(text)
        logger.info(f"Exported {len(rows)} prospects to {out_path}")
    return len(rows), text
