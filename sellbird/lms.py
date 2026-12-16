"""Lead Management System (LMS) domain engine: scoring, notes, tasks, lists, 360 timeline, and dedup merge."""

from __future__ import annotations

import json
import re
from datetime import date, datetime, timezone
from typing import Any

import aiosqlite

from sellbird.state import StateManager, _new_id, _norm, _utcnow

_CSUITE_RE = re.compile(
    r"\b(founder|co-founder|ceo|cto|cfo|coo|cmo|cro|cio|ciso|chief\s+\w+\s+officer|owner|president|managing\s+partner)\b",
    re.I,
)
_VP_RE = re.compile(r"\b(vp|vice president|svp|evp)\b", re.I)
_DIR_RE = re.compile(r"\b(director|head of)\b", re.I)
_MGR_RE = re.compile(r"\b(manager|lead|supervisor)\b", re.I)

VALID_NOTE_KINDS = ("note", "call", "meeting", "email_manual", "system")
VALID_TASK_PRIORITIES = ("low", "medium", "high")
VALID_LIST_COLORS = ("#0d9488", "#0284c7", "#d97706", "#dc2626", "#4f46e5", "#475569")


def _infer_seniority(seniority: str, title: str) -> str:
    sen = (seniority or "").strip().lower()
    if sen in ("c_suite", "vp", "director", "manager", "individual"):
        return sen
    t = (title or "").strip()
    if not t:
        return ""
    if _CSUITE_RE.search(t):
        return "c_suite"
    if _VP_RE.search(t):
        return "vp"
    if _DIR_RE.search(t):
        return "director"
    if _MGR_RE.search(t):
        return "manager"
    return "individual"


def compute_lead_grade(prospect: dict[str, Any], company: dict[str, Any] | None = None) -> dict[str, Any]:
    """Deterministically score a lead (0-100) and assign A/B/C/D quality grade with transparent factors."""
    score = 0
    factors: list[dict[str, Any]] = []

    est = str(prospect.get("email_status") or "").strip().lower()
    st = str(prospect.get("status") or "").strip().lower()
    if st in ("opted_out", "bounced") or est == "invalid":
        score -= 25
        factors.append({"label": "Invalid / bounced / opted out", "points": -25})
    elif est == "verified":
        score += 30
        factors.append({"label": "Verified work email", "points": 30})
    elif est == "risky":
        score += 12
        factors.append({"label": "Catch-all email (moderate deliverability)", "points": 12})
    elif prospect.get("email"):
        score += 4
        factors.append({"label": "Unverified email present", "points": 4})

    sen = _infer_seniority(str(prospect.get("seniority") or ""), str(prospect.get("title") or ""))
    sen_pts = {"c_suite": 25, "vp": 20, "director": 16, "manager": 10, "individual": 4}.get(sen, 0)
    if sen_pts:
        score += sen_pts
        factors.append({"label": f"Seniority ({sen.replace('_', ' ').title()})", "points": sen_pts})

    if str(prospect.get("phone") or "").strip():
        pts = 12 if prospect.get("phone_verified") else 8
        score += pts
        factors.append({"label": "Direct phone present", "points": pts})

    if str(prospect.get("linkedin_url") or "").strip():
        score += 8
        factors.append({"label": "LinkedIn profile present", "points": 8})

    if company:
        comp_score = int(company.get("score") or 0)
        fit_pts = 10 + min(10, round(comp_score / 10))
        score += fit_pts
        factors.append({"label": "Matched company & ICP fit", "points": fit_pts})
    elif str(prospect.get("company") or "").strip():
        score += 6
        factors.append({"label": "Company associated", "points": 6})

    if str(prospect.get("personalization_notes") or "").strip():
        score += 5
        factors.append({"label": "Personalization intel recorded", "points": 5})

    if float(prospect.get("deal_value") or 0) > 0:
        score += 5
        factors.append({"label": "Qualified deal value assigned", "points": 5})

    bounded = max(0, min(100, int(score)))
    if bounded >= 75:
        grade = "A"
    elif bounded >= 50:
        grade = "B"
    elif bounded >= 30:
        grade = "C"
    else:
        grade = "D"

    return {"score": bounded, "grade": grade, "factors": factors, "inferred_seniority": sen}


class LeadManager:
    """CRM & Lead Management Service layered on StateManager SQLite DB."""

    def __init__(self, db_path: str):
        self.db_path = db_path
        self.state = StateManager(db_path)

    async def init(self) -> None:
        await self.state.init_db()

    def _connect(self):
        return self.state._connect()

    # ── Summary & Pipeline Revenue ──

    async def get_summary(self) -> dict[str, Any]:
        await self.init()
        today_str = date.today().isoformat()
        async with self._connect() as db:
            db.row_factory = aiosqlite.Row
            async with db.execute(
                "SELECT id, first_name, last_name, company, status, email_status, score, deal_value, lead_quality, "
                "email, created_at "
                "FROM prospects ORDER BY score DESC, created_at ASC"
            ) as cur:
                prospects = [dict(r) for r in await cur.fetchall()]

            async with db.execute(
                "SELECT status, due_at FROM lead_tasks"
            ) as cur:
                tasks = [dict(r) for r in await cur.fetchall()]

            async with db.execute("SELECT COUNT(*) FROM lead_lists") as cur:
                lists_count = int((await cur.fetchone())[0] or 0)

        grades = {"A": 0, "B": 0, "C": 0, "D": 0}
        stages_map: dict[str, dict[str, Any]] = {}
        verified = 0
        total_pipeline = 0.0
        won_value = 0.0

        for p in prospects:
            st = str(p.get("status") or "new").strip().lower() or "new"
            dv = float(p.get("deal_value") or 0.0)
            if str(p.get("email_status") or "").lower() == "verified":
                verified += 1
            if st not in ("lost", "opted_out", "bounced"):
                total_pipeline += dv
            if st in ("closed", "accepted_offer", "meeting"):
                won_value += dv

            q = str(p.get("lead_quality") or "").strip().upper()
            if q not in grades:
                sc = int(p.get("score") or 0)
                q = "A" if sc >= 75 else ("B" if sc >= 50 else ("C" if sc >= 30 else "D"))
            grades[q] += 1

            bucket = stages_map.setdefault(st, {"stage": st, "count": 0, "value": 0.0})
            bucket["count"] += 1
            bucket["value"] = round(bucket["value"] + dv, 2)

        open_tasks = 0
        overdue_tasks = 0
        for t in tasks:
            if str(t.get("status") or "open") == "open":
                open_tasks += 1
                due = str(t.get("due_at") or "").strip()[:10]
                if due and due < today_str:
                    overdue_tasks += 1

        dups = await self.find_duplicates(_prospect_rows=prospects)
        return {
            "total_leads": len(prospects),
            "verified_leads": verified,
            "grades": grades,
            "open_tasks": open_tasks,
            "overdue_tasks": overdue_tasks,
            "lists_count": lists_count,
            "duplicate_clusters": len(dups),
            "total_pipeline_value": round(total_pipeline, 2),
            "won_value": round(won_value, 2),
            "stages": list(stages_map.values()),
        }

    # ── Deterministic Lead Grading & Auto-Score ──

    async def recompute_scores(self, prospect_ids: list[str] | None = None) -> dict[str, Any]:
        await self.init()
        ids = [str(x).strip() for x in (prospect_ids or []) if str(x).strip()]
        async with self._connect() as db:
            db.row_factory = aiosqlite.Row
            if ids:
                marks = ",".join("?" for _ in ids)
                sql = f"SELECT * FROM prospects WHERE id IN ({marks})"
                cur = await db.execute(sql, ids)
            else:
                cur = await db.execute("SELECT * FROM prospects")
            rows = [dict(r) for r in await cur.fetchall()]
            await cur.close()

            cids = sorted({str(r.get("company_id") or "") for r in rows if r.get("company_id")})
            comp_map: dict[str, dict[str, Any]] = {}
            if cids:
                cmarks = ",".join("?" for _ in cids)
                async with db.execute(
                    f"SELECT * FROM companies WHERE id IN ({cmarks})", cids
                ) as ccur:
                    for cr in await ccur.fetchall():
                        comp_map[cr["id"]] = dict(cr)

            grades = {"A": 0, "B": 0, "C": 0, "D": 0}
            now = _utcnow().isoformat()
            updates = []
            for r in rows:
                comp = comp_map.get(r.get("company_id") or "")
                res = compute_lead_grade(r, comp)
                sen = res["inferred_seniority"] if not (r.get("seniority") or "").strip() else r.get("seniority")
                updates.append((res["score"], res["grade"], sen or "", now, r["id"]))
                grades[res["grade"]] += 1
            if updates:
                await db.executemany(
                    "UPDATE prospects SET score = ?, lead_quality = ?, seniority = ?, updated_at = ? WHERE id = ?",
                    updates,
                )
            await db.commit()

        await self.state.log_action(
            "lms_scores_recomputed",
            "dashboard",
            {"updated": len(rows), "grades": grades},
        )
        return {"success": True, "updated": len(rows), "grades": grades}

    # ── Notes ──

    async def list_notes(self, prospect_id: str) -> list[dict[str, Any]]:
        await self.init()
        async with self._connect() as db:
            db.row_factory = aiosqlite.Row
            async with db.execute(
                "SELECT * FROM lead_notes WHERE prospect_id = ? ORDER BY created_at DESC",
                (prospect_id,),
            ) as cur:
                return [dict(r) for r in await cur.fetchall()]

    async def add_note(
        self, prospect_id: str, content: str, *, kind: str = "note", author: str = "Operator"
    ) -> dict[str, Any]:
        await self.init()
        clean_kind = kind.strip().lower() if kind else "note"
        if clean_kind not in VALID_NOTE_KINDS:
            clean_kind = "note"
        nid = _new_id()
        now = _utcnow().isoformat()
        async with self._connect() as db:
            await db.execute(
                "INSERT INTO lead_notes (id, prospect_id, author, kind, content, created_at) "
                "VALUES (?, ?, ?, ?, ?, ?)",
                (nid, prospect_id, (author or "Operator").strip()[:60], clean_kind, content.strip(), now),
            )
            await db.execute("UPDATE prospects SET updated_at = ? WHERE id = ?", (now, prospect_id))
            await db.commit()
        return {
            "id": nid,
            "prospect_id": prospect_id,
            "author": (author or "Operator").strip()[:60],
            "kind": clean_kind,
            "content": content.strip(),
            "created_at": now,
        }

    async def delete_note(self, note_id: str) -> bool:
        await self.init()
        async with self._connect() as db:
            cur = await db.execute("DELETE FROM lead_notes WHERE id = ?", (note_id,))
            await db.commit()
            return cur.rowcount > 0

    # ── Follow-up Tasks ──

    async def _sync_next_follow_up(self, db: aiosqlite.Connection, prospect_id: str) -> None:
        async with db.execute(
            "SELECT due_at FROM lead_tasks "
            "WHERE prospect_id = ? AND status = 'open' AND due_at != '' "
            "ORDER BY due_at ASC LIMIT 1",
            (prospect_id,),
        ) as cur:
            row = await cur.fetchone()
        next_due = row[0] if row else ""
        await db.execute(
            "UPDATE prospects SET next_follow_up = ?, updated_at = ? WHERE id = ?",
            (next_due, _utcnow().isoformat(), prospect_id),
        )

    async def list_tasks(
        self, *, status_filter: str = "open", prospect_id: str = ""
    ) -> list[dict[str, Any]]:
        await self.init()
        today_str = date.today().isoformat()
        where: list[str] = []
        params: list[Any] = []
        sf = (status_filter or "open").strip().lower()
        if sf == "open":
            where.append("t.status = 'open'")
        elif sf == "done":
            where.append("t.status = 'done'")
        elif sf == "overdue":
            where.append("t.status = 'open' AND t.due_at != '' AND substr(t.due_at, 1, 10) < ?")
            params.append(today_str)
        if prospect_id.strip():
            where.append("t.prospect_id = ?")
            params.append(prospect_id.strip())
        wsql = (" WHERE " + " AND ".join(where)) if where else ""
        async with self._connect() as db:
            db.row_factory = aiosqlite.Row
            async with db.execute(
                "SELECT t.*, COALESCE(p.first_name,'') AS first_name, "
                "COALESCE(p.last_name,'') AS last_name, COALESCE(p.email,'') AS email, "
                "COALESCE(p.company,'') AS company "
                "FROM lead_tasks t LEFT JOIN prospects p ON p.id = t.prospect_id"
                f"{wsql} ORDER BY CASE WHEN t.status = 'open' THEN 0 ELSE 1 END, "
                "CASE WHEN t.due_at = '' THEN '9999-99-99' ELSE t.due_at END ASC, t.created_at DESC LIMIT 200",
                params,
            ) as cur:
                rows = [dict(r) for r in await cur.fetchall()]
        for r in rows:
            due = str(r.get("due_at") or "").strip()[:10]
            r["overdue"] = r.get("status") == "open" and bool(due) and due < today_str
        return rows

    async def add_task(
        self,
        prospect_id: str,
        title: str,
        *,
        due_at: str = "",
        priority: str = "medium",
        assigned_to: str = "",
    ) -> dict[str, Any]:
        await self.init()
        prio = priority.strip().lower() if priority else "medium"
        if prio not in VALID_TASK_PRIORITIES:
            prio = "medium"
        tid = _new_id()
        now = _utcnow().isoformat()
        async with self._connect() as db:
            await db.execute(
                "INSERT INTO lead_tasks "
                "(id, prospect_id, title, due_at, priority, status, assigned_to, created_at, completed_at) "
                "VALUES (?, ?, ?, ?, ?, 'open', ?, ?, '')",
                (tid, prospect_id, title.strip(), (due_at or "").strip(), prio, (assigned_to or "").strip(), now),
            )
            await self._sync_next_follow_up(db, prospect_id)
            await db.commit()
        return {
            "id": tid,
            "prospect_id": prospect_id,
            "title": title.strip(),
            "due_at": (due_at or "").strip(),
            "priority": prio,
            "status": "open",
            "assigned_to": (assigned_to or "").strip(),
            "created_at": now,
            "completed_at": "",
        }

    async def update_task(self, task_id: str, **kwargs) -> dict[str, Any] | None:
        await self.init()
        async with self._connect() as db:
            db.row_factory = aiosqlite.Row
            async with db.execute("SELECT * FROM lead_tasks WHERE id = ?", (task_id,)) as cur:
                existing = await cur.fetchone()
            if not existing:
                return None
            ex = dict(existing)
            sets: dict[str, Any] = {}
            if "title" in kwargs and kwargs["title"] is not None:
                t = str(kwargs["title"]).strip()
                if t:
                    sets["title"] = t
            if "due_at" in kwargs and kwargs["due_at"] is not None:
                sets["due_at"] = str(kwargs["due_at"]).strip()
            if "priority" in kwargs and kwargs["priority"] is not None:
                p = str(kwargs["priority"]).strip().lower()
                if p in VALID_TASK_PRIORITIES:
                    sets["priority"] = p
            if "assigned_to" in kwargs and kwargs["assigned_to"] is not None:
                sets["assigned_to"] = str(kwargs["assigned_to"]).strip()
            if "status" in kwargs and kwargs["status"] is not None:
                ns = "done" if str(kwargs["status"]).strip().lower() in ("done", "completed", "closed") else "open"
                sets["status"] = ns
                sets["completed_at"] = _utcnow().isoformat() if ns == "done" else ""
            if sets:
                sql_sets = ", ".join(f"{k} = ?" for k in sets)
                await db.execute(
                    f"UPDATE lead_tasks SET {sql_sets} WHERE id = ?",
                    (*sets.values(), task_id),
                )
                await self._sync_next_follow_up(db, ex["prospect_id"])
                await db.commit()
            async with db.execute("SELECT * FROM lead_tasks WHERE id = ?", (task_id,)) as cur2:
                row = await cur2.fetchone()
                return dict(row) if row else None

    async def delete_task(self, task_id: str) -> bool:
        await self.init()
        async with self._connect() as db:
            async with db.execute("SELECT prospect_id FROM lead_tasks WHERE id = ?", (task_id,)) as cur:
                row = await cur.fetchone()
            if not row:
                return False
            pid = row[0]
            await db.execute("DELETE FROM lead_tasks WHERE id = ?", (task_id,))
            await self._sync_next_follow_up(db, pid)
            await db.commit()
            return True

    # ── Static Lead Lists ──

    async def list_lists(self) -> list[dict[str, Any]]:
        await self.init()
        async with self._connect() as db:
            db.row_factory = aiosqlite.Row
            async with db.execute(
                "SELECT l.*, COUNT(m.prospect_id) AS member_count "
                "FROM lead_lists l LEFT JOIN lead_list_members m ON m.list_id = l.id "
                "GROUP BY l.id ORDER BY l.created_at DESC"
            ) as cur:
                return [dict(r) for r in await cur.fetchall()]

    async def create_list(
        self, name: str, *, description: str = "", color: str = "#0d9488"
    ) -> dict[str, Any]:
        await self.init()
        clean_name = name.strip()
        col = color.strip() if color and color.strip().startswith("#") else "#0d9488"
        lid = _new_id()
        now = _utcnow().isoformat()
        async with self._connect() as db:
            db.row_factory = aiosqlite.Row
            await db.execute(
                "INSERT INTO lead_lists (id, name, description, color, created_at) "
                "VALUES (?, ?, ?, ?, ?)",
                (lid, clean_name, description.strip(), col, now),
            )
            await db.commit()
        return {
            "id": lid,
            "name": clean_name,
            "description": description.strip(),
            "color": col,
            "created_at": now,
            "member_count": 0,
        }

    async def delete_list(self, list_id: str) -> bool:
        await self.init()
        async with self._connect() as db:
            await db.execute("DELETE FROM lead_list_members WHERE list_id = ?", (list_id,))
            cur = await db.execute("DELETE FROM lead_lists WHERE id = ?", (list_id,))
            await db.commit()
            return cur.rowcount > 0

    async def update_list(
        self,
        list_id: str,
        *,
        name: str | None = None,
        description: str | None = None,
        color: str | None = None,
    ) -> dict[str, Any] | None:
        await self.init()
        sets: list[str] = []
        params: list[Any] = []
        if name is not None:
            clean = str(name).strip()
            if not clean:
                raise ValueError("List name cannot be empty.")
            sets.append("name = ?")
            params.append(clean[:80])
        if description is not None:
            sets.append("description = ?")
            params.append(str(description).strip()[:400])
        if color is not None:
            col = str(color).strip()
            if col.startswith("#") and len(col) in (4, 7, 9):
                sets.append("color = ?")
                params.append(col)
        async with self._connect() as db:
            db.row_factory = aiosqlite.Row
            if sets:
                cur = await db.execute(
                    f"UPDATE lead_lists SET {', '.join(sets)} WHERE id = ?",
                    (*params, list_id),
                )
                await db.commit()
                if cur.rowcount == 0:
                    return None
            async with db.execute(
                "SELECT l.*, COUNT(m.prospect_id) AS member_count "
                "FROM lead_lists l LEFT JOIN lead_list_members m ON m.list_id = l.id "
                "WHERE l.id = ? GROUP BY l.id",
                (list_id,),
            ) as gcur:
                row = await gcur.fetchone()
                return dict(row) if row else None

    async def get_list_members(self, list_id: str) -> list[dict[str, Any]] | None:
        await self.init()
        async with self._connect() as db:
            db.row_factory = aiosqlite.Row
            async with db.execute("SELECT 1 FROM lead_lists WHERE id = ?", (list_id,)) as chk:
                if not await chk.fetchone():
                    return None
            async with db.execute(
                "SELECT p.*, m.added_at AS list_added_at FROM prospects p "
                "INNER JOIN lead_list_members m ON m.prospect_id = p.id "
                "WHERE m.list_id = ? ORDER BY p.score DESC, m.added_at DESC",
                (list_id,),
            ) as cur:
                return [dict(r) for r in await cur.fetchall()]

    async def set_list_members(
        self, list_id: str, prospect_ids: list[str], *, action: str = "add"
    ) -> int:
        await self.init()
        ids = list(dict.fromkeys(str(x).strip() for x in prospect_ids if str(x).strip()))
        async with self._connect() as db:
            async with db.execute("SELECT 1 FROM lead_lists WHERE id = ?", (list_id,)) as chk:
                if not await chk.fetchone():
                    return -1
            if not ids:
                return 0
            now = _utcnow().isoformat()
            if action == "remove":
                marks = ",".join("?" for _ in ids)
                cur = await db.execute(
                    f"DELETE FROM lead_list_members WHERE list_id = ? AND prospect_id IN ({marks})",
                    [list_id, *ids],
                )
                await db.commit()
                return cur.rowcount
            before = db.total_changes
            await db.executemany(
                "INSERT OR IGNORE INTO lead_list_members (list_id, prospect_id, added_at) VALUES (?, ?, ?)",
                [(list_id, pid, now) for pid in ids],
            )
            await db.commit()
            return db.total_changes - before

    async def get_prospect_lists(self, prospect_id: str) -> list[dict[str, Any]]:
        await self.init()
        async with self._connect() as db:
            db.row_factory = aiosqlite.Row
            async with db.execute(
                "SELECT l.* FROM lead_lists l "
                "INNER JOIN lead_list_members m ON m.list_id = l.id "
                "WHERE m.prospect_id = ? ORDER BY l.name ASC",
                (prospect_id,),
            ) as cur:
                return [dict(r) for r in await cur.fetchall()]

    # ── Unified Lead 360 Activity Timeline ──

    async def get_timeline(self, prospect_id: str) -> list[dict[str, Any]]:
        await self.init()
        prospect = await self.state.get_prospect(prospect_id)
        if not prospect:
            return []
        events: list[dict[str, Any]] = []
        async with self._connect() as db:
            db.row_factory = aiosqlite.Row
            async with db.execute(
                "SELECT * FROM lead_notes WHERE prospect_id = ? ORDER BY created_at DESC LIMIT 40",
                (prospect_id,),
            ) as cur:
                for r in await cur.fetchall():
                    events.append({
                        "type": "note",
                        "kind": r["kind"],
                        "title": f"{str(r['kind']).replace('_', ' ').title()} by {r['author'] or 'Operator'}",
                        "detail": r["content"],
                        "at": str(r["created_at"] or ""),
                    })
            async with db.execute(
                "SELECT * FROM lead_tasks WHERE prospect_id = ? ORDER BY created_at DESC LIMIT 40",
                (prospect_id,),
            ) as cur:
                for r in await cur.fetchall():
                    events.append({
                        "type": "task",
                        "kind": r["status"],
                        "title": f"Task ({r['priority']}): {r['title']}",
                        "detail": f"Status: {r['status']}" + (f" · Due {r['due_at']}" if r["due_at"] else ""),
                        "at": str(r["completed_at"] or r["created_at"] or ""),
                    })
            async with db.execute(
                "SELECT id, step, kind, variant, subject, status, sent_at, send_at, created_at "
                "FROM outbox WHERE prospect_id = ? ORDER BY created_at DESC LIMIT 40",
                (prospect_id,),
            ) as cur:
                for r in await cur.fetchall():
                    events.append({
                        "type": "email",
                        "kind": r["status"],
                        "title": f"Step {r['step']} ({r['variant'] or 'A'}): {r['subject']}",
                        "detail": f"Status: {r['status']}",
                        "at": str(r["sent_at"] or r["send_at"] or r["created_at"] or ""),
                    })
            async with db.execute(
                "SELECT id, status, stage, intent, updated_at FROM conversations WHERE prospect_id = ? ORDER BY updated_at DESC LIMIT 20",
                (prospect_id,),
            ) as cur:
                for r in await cur.fetchall():
                    events.append({
                        "type": "reply",
                        "kind": r["intent"] or r["status"],
                        "title": f"Conversation ({r['intent'] or 'reply'})",
                        "detail": f"Stage: {r['stage'] or r['status']}",
                        "at": str(r["updated_at"] or ""),
                    })
            if prospect.company_id:
                async with db.execute(
                    "SELECT signal_code, value_text, observed_at, evidence_url FROM observations "
                    "WHERE company_id = ? ORDER BY observed_at DESC LIMIT 25",
                    (prospect.company_id,),
                ) as cur:
                    for r in await cur.fetchall():
                        events.append({
                            "type": "signal",
                            "kind": r["signal_code"],
                            "title": f"Signal: {r['signal_code']}",
                            "detail": str(r["value_text"] or r["evidence_url"] or ""),
                            "at": str(r["observed_at"] or ""),
                        })
        events.sort(key=lambda e: str(e.get("at") or ""), reverse=True)
        return events[:80]

    # ── Duplicate Lead Detection & Safe Merge ──

    async def find_duplicates(self, _prospect_rows: list[dict[str, Any]] | None = None) -> list[dict[str, Any]]:
        if _prospect_rows is not None:
            rows = _prospect_rows
        else:
            await self.init()
            async with self._connect() as db:
                db.row_factory = aiosqlite.Row
                async with db.execute(
                    "SELECT id, first_name, last_name, email, title, company, phone, linkedin_url, "
                    "score, status, email_status, deal_value, created_at FROM prospects ORDER BY score DESC, created_at ASC"
                ) as cur:
                    rows = [dict(r) for r in await cur.fetchall()]

        clusters: list[dict[str, Any]] = []
        seen_ids: set[str] = set()

        def _collect(by_key: dict[str, list[dict]], reason: str) -> None:
            for k, grp in by_key.items():
                fresh = [p for p in grp if p["id"] not in seen_ids]
                if len(fresh) < 2:
                    continue
                for p in fresh:
                    seen_ids.add(p["id"])
                clusters.append({
                    "key": k,
                    "reason": reason,
                    "primary_id": fresh[0]["id"],
                    "members": fresh,
                })

        by_email: dict[str, list[dict]] = {}
        by_name_co: dict[str, list[dict]] = {}
        for r in rows:
            em = _norm(r.get("email") or "")
            if em and "@" in em:
                by_email.setdefault(em, []).append(r)
            fn = str(r.get("first_name") or "").strip().lower()
            ln = str(r.get("last_name") or "").strip().lower()
            co = str(r.get("company") or "").strip().lower()
            if fn and ln and co:
                by_name_co.setdefault(f"{fn} {ln} @ {co}", []).append(r)

        _collect(by_email, "Same email address")
        _collect(by_name_co, "Same name and company")
        return clusters

    async def merge_duplicates(self, primary_id: str, merge_ids: list[str]) -> dict[str, Any]:
        await self.init()
        pid = primary_id.strip()
        secondaries = [str(x).strip() for x in merge_ids if str(x).strip() and str(x).strip() != pid]
        if not secondaries:
            return {"success": False, "message": "Provide at least one secondary contact id to merge."}

        async with self._connect() as db:
            db.row_factory = aiosqlite.Row
            async with db.execute("SELECT * FROM prospects WHERE id = ?", (pid,)) as cur:
                prim_row = await cur.fetchone()
            if not prim_row:
                return {"success": False, "message": "Primary contact not found."}
            prim = dict(prim_row)

            marks = ",".join("?" for _ in secondaries)
            async with db.execute(
                f"SELECT * FROM prospects WHERE id IN ({marks})", secondaries
            ) as cur:
                sec_rows = [dict(r) for r in await cur.fetchall()]
            if not sec_rows:
                return {"success": False, "message": "No secondary contacts found."}

            # Consolidate scalar CRM & contact fields onto primary
            tags_set = {t.strip().lower() for t in str(prim.get("tags") or "").split(",") if t.strip()}
            deal_total = float(prim.get("deal_value") or 0.0)
            updates: dict[str, Any] = {}
            for s in sec_rows:
                tags_set.update(t.strip().lower() for t in str(s.get("tags") or "").split(",") if t.strip())
                deal_total += float(s.get("deal_value") or 0.0)
                for col in ("phone", "linkedin_url", "title", "seniority", "company", "owner", "next_follow_up"):
                    if not (updates.get(col) or prim.get(col)) and s.get(col):
                        updates[col] = s[col]
                if (prim.get("email_status") != "verified") and s.get("email_status") == "verified" and s.get("email"):
                    updates["email"] = s["email"]
                    updates["email_status"] = "verified"
                    updates["email_verified"] = 1
                if int(s.get("score") or 0) > int(updates.get("score", prim.get("score") or 0)):
                    updates["score"] = int(s["score"])

            updates["tags"] = ", ".join(sorted(tags_set))
            updates["deal_value"] = round(deal_total, 2)
            updates["updated_at"] = _utcnow().isoformat()
            set_sql = ", ".join(f"{k} = ?" for k in updates)
            await db.execute(f"UPDATE prospects SET {set_sql} WHERE id = ?", (*updates.values(), pid))

            # Reassign child records cleanly (deduplicating tables with UNIQUE constraints first)
            for tbl in ("lead_notes", "lead_tasks", "conversations", "observations"):
                await db.execute(
                    f"UPDATE {tbl} SET prospect_id = ? WHERE prospect_id IN ({marks})",
                    [pid, *secondaries],
                )
            await db.execute(
                f"UPDATE feedback SET entity_id = ? WHERE entity_type = 'contact' AND entity_id IN ({marks})",
                [pid, *secondaries],
            )
            # Reassign prospect-scoped enrichment_values while preserving uq_enrichment_values_col_entity
            await db.execute(
                f"DELETE FROM enrichment_values "
                f"WHERE entity_type = 'prospect' AND entity_id IN ({marks}) "
                f"AND column_id IN (SELECT column_id FROM enrichment_values WHERE entity_id = ?)",
                [*secondaries, pid],
            )
            await db.execute(
                f"UPDATE enrichment_values SET entity_id = ? "
                f"WHERE entity_type = 'prospect' AND entity_id IN ({marks})",
                [pid, *secondaries],
            )

            # outbox has uq_outbox_campaign_step on (campaign_id, prospect_id, step) for sequence rows
            all_ids = [pid, *secondaries]
            all_marks = ", ".join("?" for _ in all_ids)
            async with db.execute(
                f"SELECT id, prospect_id, campaign_id, step, kind FROM outbox "
                f"WHERE prospect_id IN ({all_marks}) ORDER BY "
                f"CASE WHEN prospect_id = ? THEN 0 ELSE 1 END, created_at ASC",
                [*all_ids, pid],
            ) as ocur:
                seen_seq_keys: set[tuple[str, int]] = set()
                drop_outbox_ids: list[str] = []
                for ob in await ocur.fetchall():
                    if (ob["campaign_id"] or "") and (ob["kind"] or "sequence") == "sequence":
                        key = (str(ob["campaign_id"]), int(ob["step"] or 1))
                        if key in seen_seq_keys:
                            drop_outbox_ids.append(str(ob["id"]))
                            continue
                        seen_seq_keys.add(key)
                if drop_outbox_ids:
                    d_marks = ", ".join("?" for _ in drop_outbox_ids)
                    await db.execute(f"DELETE FROM outbox WHERE id IN ({d_marks})", drop_outbox_ids)
            await db.execute(
                f"UPDATE outbox SET prospect_id = ? WHERE prospect_id IN ({marks})",
                [pid, *secondaries],
            )

            # linkedin_touches has UNIQUE index on prospect_id
            async with db.execute(
                f"SELECT id, prospect_id FROM linkedin_touches WHERE prospect_id IN ({all_marks}) "
                f"ORDER BY CASE WHEN prospect_id = ? THEN 0 ELSE 1 END, created_at ASC",
                [*all_ids, pid],
            ) as ltcur:
                lt_rows = await ltcur.fetchall()
                if len(lt_rows) > 1:
                    drop_lt = [str(r["id"]) for r in lt_rows[1:]]
                    lt_marks = ", ".join("?" for _ in drop_lt)
                    await db.execute(f"DELETE FROM linkedin_touches WHERE id IN ({lt_marks})", drop_lt)
            await db.execute(
                f"UPDATE linkedin_touches SET prospect_id = ? WHERE prospect_id IN ({marks})",
                [pid, *secondaries],
            )

            # Replace secondary IDs inside campaigns.prospect_ids_json without dangling references
            sec_set = set(secondaries)
            async with db.execute("SELECT id, prospect_ids_json FROM campaigns WHERE prospect_ids_json IS NOT NULL") as ccur:
                for crow in await ccur.fetchall():
                    try:
                        c_pids = json.loads(crow["prospect_ids_json"] or "[]")
                    except Exception:
                        continue
                    if not isinstance(c_pids, list) or not any(x in sec_set for x in c_pids):
                        continue
                    merged_list: list[str] = []
                    seen_c: set[str] = set()
                    for x in c_pids:
                        mapped = pid if x in sec_set else x
                        if mapped and mapped not in seen_c:
                            seen_c.add(mapped)
                            merged_list.append(mapped)
                    await db.execute(
                        "UPDATE campaigns SET prospect_ids_json = ? WHERE id = ?",
                        (json.dumps(merged_list), crow["id"]),
                    )
            async with db.execute(
                f"SELECT DISTINCT list_id FROM lead_list_members WHERE prospect_id IN ({marks})",
                secondaries,
            ) as lcur:
                for lr in await lcur.fetchall():
                    await db.execute(
                        "INSERT OR IGNORE INTO lead_list_members (list_id, prospect_id, added_at) VALUES (?, ?, ?)",
                        (lr["list_id"], pid, _utcnow().isoformat()),
                    )
            await db.execute(
                f"DELETE FROM lead_list_members WHERE prospect_id IN ({marks})",
                secondaries,
            )
            await db.execute(
                f"DELETE FROM prospects WHERE id IN ({marks})",
                secondaries,
            )
            await self._sync_next_follow_up(db, pid)
            async with db.execute("SELECT * FROM prospects WHERE id = ?", (pid,)) as pcur:
                merged_row = await pcur.fetchone()
            if merged_row:
                m_dict = dict(merged_row)
                comp_dict = None
                if m_dict.get("company_id"):
                    async with db.execute(
                        "SELECT * FROM companies WHERE id = ?", (m_dict["company_id"],)
                    ) as ccur2:
                        crow2 = await ccur2.fetchone()
                        if crow2:
                            comp_dict = dict(crow2)
                grade_res = compute_lead_grade(m_dict, comp_dict)
                await db.execute(
                    "UPDATE prospects SET score = ?, lead_quality = ?, updated_at = ? WHERE id = ?",
                    (
                        max(int(m_dict.get("score") or 0), grade_res["score"]),
                        grade_res["grade"],
                        _utcnow().isoformat(),
                        pid,
                    ),
                )
            await db.commit()

        await self.state.log_action(
            "leads_merged",
            "dashboard",
            {"primary_id": pid, "merged_ids": secondaries},
        )
        return {"success": True, "primary_id": pid, "merged_count": len(sec_rows)}
