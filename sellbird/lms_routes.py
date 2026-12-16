"""FastAPI APIRouter for LeadGen Lead Management System (LMS)."""

from __future__ import annotations

from fastapi import APIRouter, Query
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field

from sellbird.lms import LeadManager, compute_lead_grade

router = APIRouter(prefix="/api/lms", tags=["Lead Management System"])


def _manager() -> LeadManager:
    from sellbird import dashboard
    db_path = dashboard._db_path() if hasattr(dashboard, "_db_path") else str(dashboard.DB_PATH)
    return LeadManager(db_path=str(db_path))


class LeadNoteCreate(BaseModel):
    model_config = ConfigDict(extra="ignore")
    content: str = Field(..., min_length=1, max_length=4000)
    kind: str = "note"
    author: str = "Operator"


class LeadTaskCreate(BaseModel):
    model_config = ConfigDict(extra="ignore")
    title: str = Field(..., min_length=1, max_length=300)
    due_at: str = ""
    priority: str = "medium"
    assigned_to: str = ""


class LeadTaskUpdate(BaseModel):
    model_config = ConfigDict(extra="ignore")
    title: str | None = None
    due_at: str | None = None
    priority: str | None = None
    status: str | None = None
    assigned_to: str | None = None


class LeadListCreate(BaseModel):
    model_config = ConfigDict(extra="ignore")
    name: str = Field(..., min_length=1, max_length=80)
    description: str = ""
    color: str = "#0d9488"


class LeadListUpdate(BaseModel):
    model_config = ConfigDict(extra="ignore")
    name: str | None = Field(default=None, min_length=1, max_length=80)
    description: str | None = None
    color: str | None = None


class LeadListMembersRequest(BaseModel):
    model_config = ConfigDict(extra="ignore")
    prospect_ids: list[str] = Field(default_factory=list)
    action: str = "add"


class LeadMergeRequest(BaseModel):
    model_config = ConfigDict(extra="ignore")
    primary_id: str = Field(..., min_length=1)
    merge_ids: list[str] = Field(default_factory=list)


class ScoreRecomputeRequest(BaseModel):
    model_config = ConfigDict(extra="ignore")
    prospect_ids: list[str] | None = None


@router.get("/summary")
async def lms_summary():
    return await _manager().get_summary()


@router.post("/score-recompute")
async def lms_recompute_scores(body: ScoreRecomputeRequest | None = None):
    pids = body.prospect_ids if body else None
    return await _manager().recompute_scores(pids)


@router.get("/leads/{prospect_id}/timeline")
async def lms_lead_timeline(prospect_id: str):
    mgr = _manager()
    await mgr.init()
    p = await mgr.state.get_prospect(prospect_id)
    if not p:
        return JSONResponse({"success": False, "message": "Contact not found."}, status_code=404)
    comp = await mgr.state.get_company(p.company_id) if p.company_id else None
    grade_info = compute_lead_grade(
        p.model_dump(mode="json"),
        comp.model_dump(mode="json") if comp else None,
    )
    events = await mgr.get_timeline(prospect_id)
    return {
        "success": True,
        "prospect_id": prospect_id,
        "score_breakdown": grade_info,
        "events": events,
    }


@router.get("/leads/{prospect_id}/notes")
async def lms_list_notes(prospect_id: str):
    return {"items": await _manager().list_notes(prospect_id)}


@router.post("/leads/{prospect_id}/notes")
async def lms_create_note(prospect_id: str, body: LeadNoteCreate):
    mgr = _manager()
    await mgr.init()
    if not await mgr.state.get_prospect(prospect_id):
        return JSONResponse({"success": False, "message": "Contact not found."}, status_code=404)
    note = await mgr.add_note(prospect_id, body.content, kind=body.kind, author=body.author)
    return {"success": True, "note": note}


@router.delete("/notes/{note_id}")
async def lms_delete_note(note_id: str):
    ok = await _manager().delete_note(note_id)
    if not ok:
        return JSONResponse({"success": False, "message": "Note not found."}, status_code=404)
    return {"success": True}


@router.get("/tasks")
async def lms_list_tasks(
    status: str = Query(default="open"),
    prospect_id: str = Query(default=""),
):
    return {"items": await _manager().list_tasks(status_filter=status, prospect_id=prospect_id)}


@router.post("/leads/{prospect_id}/tasks")
async def lms_create_task(prospect_id: str, body: LeadTaskCreate):
    mgr = _manager()
    await mgr.init()
    if not await mgr.state.get_prospect(prospect_id):
        return JSONResponse({"success": False, "message": "Contact not found."}, status_code=404)
    task = await mgr.add_task(
        prospect_id,
        body.title,
        due_at=body.due_at,
        priority=body.priority,
        assigned_to=body.assigned_to,
    )
    return {"success": True, "task": task}


@router.patch("/tasks/{task_id}")
async def lms_update_task(task_id: str, body: LeadTaskUpdate):
    task = await _manager().update_task(
        task_id,
        title=body.title,
        due_at=body.due_at,
        priority=body.priority,
        status=body.status,
        assigned_to=body.assigned_to,
    )
    if not task:
        return JSONResponse({"success": False, "message": "Task not found."}, status_code=404)
    return {"success": True, "task": task}


@router.delete("/tasks/{task_id}")
async def lms_delete_task(task_id: str):
    ok = await _manager().delete_task(task_id)
    if not ok:
        return JSONResponse({"success": False, "message": "Task not found."}, status_code=404)
    return {"success": True}


@router.get("/lists")
async def lms_list_lists():
    return {"items": await _manager().list_lists()}


@router.post("/lists")
async def lms_create_list(body: LeadListCreate):
    try:
        lst = await _manager().create_list(body.name, description=body.description, color=body.color)
        return {"success": True, "list": lst}
    except Exception as exc:
        if "UNIQUE" in str(exc).upper():
            return JSONResponse({"success": False, "message": f"A list named '{body.name}' already exists."}, status_code=409)
        return JSONResponse({"success": False, "message": str(exc)}, status_code=400)


@router.patch("/lists/{list_id}")
async def lms_update_list(list_id: str, body: LeadListUpdate):
    try:
        updated = await _manager().update_list(
            list_id, name=body.name, description=body.description, color=body.color,
        )
    except ValueError as exc:
        return JSONResponse({"success": False, "message": str(exc)}, status_code=400)
    except Exception as exc:
        if "UNIQUE" in str(exc).upper():
            return JSONResponse({"success": False, "message": "A list with that name already exists."}, status_code=409)
        return JSONResponse({"success": False, "message": str(exc)}, status_code=400)
    if not updated:
        return JSONResponse({"success": False, "message": "List not found."}, status_code=404)
    return {"success": True, "list": updated}


@router.get("/lists/{list_id}/members")
async def lms_get_list_members(list_id: str):
    items = await _manager().get_list_members(list_id)
    if items is None:
        return JSONResponse({"success": False, "message": "List not found."}, status_code=404)
    return {"success": True, "items": items, "total": len(items)}


@router.delete("/lists/{list_id}")
async def lms_delete_list(list_id: str):
    ok = await _manager().delete_list(list_id)
    if not ok:
        return JSONResponse({"success": False, "message": "List not found."}, status_code=404)
    return {"success": True}


@router.post("/lists/{list_id}/members")
async def lms_update_list_members(list_id: str, body: LeadListMembersRequest):
    act = "remove" if str(body.action or "").strip().lower() == "remove" else "add"
    cnt = await _manager().set_list_members(list_id, body.prospect_ids, action=act)
    if cnt < 0:
        return JSONResponse({"success": False, "message": "List not found."}, status_code=404)
    return {"success": True, "count": cnt, "action": act}


@router.get("/duplicates")
async def lms_find_duplicates():
    clusters = await _manager().find_duplicates()
    return {"clusters": clusters, "total": len(clusters)}


@router.post("/merge")
async def lms_merge_duplicates(body: LeadMergeRequest):
    res = await _manager().merge_duplicates(body.primary_id, body.merge_ids)
    if not res.get("success"):
        return JSONResponse(res, status_code=400)
    return res
