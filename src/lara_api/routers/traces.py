from __future__ import annotations

from pathlib import Path
from typing import Any

from fastapi import APIRouter, Depends, HTTPException

from lara.core.io import read_json
from lara.runtime.model_request_journal import ModelRequestJournal
from lara.tracing import EventStore
from lara_api.dependencies import ApiContext, get_api_context
from lara_api.models.responses import (
    SessionActivityResponse,
    SessionFileChangesResponse,
    TraceEventsResponse,
    TurnPatchResponse,
)
from lara_api.services.file_changes import session_file_changes, turn_patch
from lara_api.services.session_activity import (
    ActivityCursor,
    recent_jsonl_records,
    session_activity_page,
)
from lara_api.services.session_service import session_service_for_scope

router = APIRouter(prefix="/traces", tags=["traces"])


# Declared before /{session_id}/{case_run_id} so "activity" is never read as a
# case run id.
@router.get("/{session_id}/activity", response_model=SessionActivityResponse)
def get_session_activity(
    session_id: str,
    context: ApiContext = Depends(get_api_context),
    event_limit: int | None = None,
    after: str | None = None,
    scope_id: str | None = None,
) -> SessionActivityResponse:
    try:
        manager = session_service_for_scope(context, scope_id).manager
        session = manager.load(session_id)
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    # A stale or foreign cursor is a client error: the renderer drops it and
    # reloads the initial window.
    try:
        cursor = ActivityCursor.decode(after) if after else None
        page = session_activity_page(
            Path(session.session_dir), event_limit=event_limit, after=cursor
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return SessionActivityResponse(
        session_id=session_id,
        events=page.events,
        events_total=page.events_total,
        events_truncated=page.events_truncated,
        cursor=page.cursor.encode(),
        tool_calls_total=page.tool_calls_total,
        file_events_total=page.file_events_total,
    )


@router.get("/{session_id}/file-changes", response_model=SessionFileChangesResponse)
def get_session_file_changes(
    session_id: str,
    context: ApiContext = Depends(get_api_context),
    turn_limit: int | None = None,
    scope_id: str | None = None,
) -> SessionFileChangesResponse:
    try:
        manager = session_service_for_scope(context, scope_id).manager
        session = manager.load(session_id)
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    payload = session_file_changes(Path(session.session_dir), limit=turn_limit)
    return SessionFileChangesResponse(session_id=session_id, **payload)


# Also declared before /{session_id}/{case_run_id}: "patches" is a resource
# collection, not a case run id.
@router.get("/{session_id}/patches/{diff_id}", response_model=TurnPatchResponse)
def get_turn_patch(
    session_id: str,
    diff_id: str,
    context: ApiContext = Depends(get_api_context),
    scope_id: str | None = None,
) -> TurnPatchResponse:
    try:
        manager = session_service_for_scope(context, scope_id).manager
        session = manager.load(session_id)
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    try:
        record = turn_patch(Path(session.session_dir), diff_id)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    if record is None:
        raise HTTPException(status_code=404, detail=f"Unknown diff id: {diff_id}")
    return TurnPatchResponse(session_id=session_id, **record)


@router.get("/{session_id}/{case_run_id}", response_model=TraceEventsResponse)
def get_trace_events(
    session_id: str,
    case_run_id: str,
    context: ApiContext = Depends(get_api_context),
    event_limit: int | None = None,
    context_snapshot_limit: int | None = None,
    scope_id: str | None = None,
) -> TraceEventsResponse:
    # A run directory can be missing while a turn is starting up. Report that as
    # a client error: an unhandled 500 is produced outside the CORS middleware,
    # so the renderer only sees an opaque "failed to fetch".
    try:
        manager = session_service_for_scope(context, scope_id).manager
        run_ref = manager.find_case_run(session_id, case_run_id)
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    store = EventStore(run_ref)
    events, events_total = _latest_jsonl_items(store.events_path, event_limit)
    snapshots, snapshots_total = _context_snapshots(
        manager.config.runtime_durability.history_path,
        run_ref.run_dir,
        session_id=session_id,
        case_run_id=case_run_id,
        limit=context_snapshot_limit,
    )
    return TraceEventsResponse(
        session_id=session_id,
        case_run_id=case_run_id,
        events=events,
        events_total=events_total,
        events_truncated=len(events) < events_total,
        context_snapshots=snapshots,
        context_snapshots_total=snapshots_total,
        context_snapshots_truncated=len(snapshots) < snapshots_total,
    )


def _context_snapshots(
    history_path: str,
    run_dir: str,
    *,
    session_id: str,
    case_run_id: str,
    limit: int | None = None,
) -> tuple[list[dict[str, Any]], int]:
    # The renderer passes 0 while the trace panel is collapsed: skip the read
    # entirely, because every journal snapshot row carries a full request
    # payload (hundreds of KB each). None keeps the unlimited read.
    if limit is not None and limit <= 0:
        return [], 0
    execution_id = read_json(
        Path(run_dir) / "run_metadata.json", default={}
    ).get("runtime_execution_id")
    if not execution_id:
        return [], 0
    journal = ModelRequestJournal(history_path)
    snapshots, snapshots_total = journal.list_window(execution_id, limit=limit)
    return [
        {**snapshot, "session_id": session_id, "case_run_id": case_run_id}
        for snapshot in snapshots
    ], snapshots_total


def _latest_jsonl_items(path: Any, limit: int | None) -> tuple[list[dict[str, Any]], int]:
    return recent_jsonl_records(Path(path), limit)
