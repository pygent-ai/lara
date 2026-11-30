from __future__ import annotations

import asyncio
import hashlib
import json
import sqlite3
from contextlib import closing
from datetime import datetime, timezone
from html import unescape
from pathlib import Path
from typing import Any
from uuid import uuid4

from lara.core.io import read_json, validate_path_id
from lara.core.process import owner_is_foreign_and_alive
from lara.runtime.reminders import ReminderService
from lara.schema import case_run_resumable, AgentSession, CaseRunRef, CaseRunStatus, RunConfig
from lara.sessions import LARA_SAYS_SESSION_MODE, SessionManager
from pygent.agent.pygent_v1.runtime.delivery_store import session_delivery_path
from pygent.agent.pygent_v1.runtime.realtime.fork_agent import FORK_MAX_MODEL_ATTEMPTS
from pygent.agent.pygent_v1.tracing.events import EventStore
from lara_api.container import ApiContext
from lara_api.models.responses import (
    ModelSummaryResponse,
    SessionCompressResponse,
    SessionDetailResponse,
    SessionGroupListResponse,
    SessionGroupResponse,
    SessionRecordResponse,
    SessionScopeResponse,
)
from lara_api.project_state import GuiProjectState, active_project_scope_id, build_session_scopes


class SessionService:
    def __init__(
        self,
        manager: SessionManager,
        reminders: ReminderService | None = None,
        *,
        scope_id: str | None = None,
    ):
        self.manager = manager
        self.reminders = reminders
        self.scope_id = scope_id

    def list_chat_sessions(
        self, *, scope_id: str | None = None
    ) -> list[SessionRecordResponse]:
        sessions_root = Path(self.manager.sessions_root)
        if not sessions_root.exists():
            return []
        records: list[SessionRecordResponse] = []
        for metadata_path in sessions_root.glob("*/metadata.json"):
            if not (metadata_path.parent / "session.json").is_file():
                continue
            metadata = read_json(metadata_path)
            # The dedicated lara-says session is a first-class chat session:
            # the sidebar pulls it out of these lists into its fixed entry, so
            # excluding it here would orphan every created instance.
            if metadata.get("mode") not in ("chat", LARA_SAYS_SESSION_MODE):
                continue
            records.append(
                _record_from_metadata(metadata_path.parent, metadata, scope_id=scope_id)
            )
        return sorted(records, key=lambda record: record.updated_at, reverse=True)

    def create_session(
        self,
        *,
        case_id: str = "chat",
        mode: str = "chat",
        model_group_name: str | None = None,
        selected_model_key: str | None = None,
        eternal_memory: bool = False,
    ) -> SessionRecordResponse:
        try:
            ref = self.manager.create(
                case_id,
                mode=mode,
                model_group_name=model_group_name,
                selected_model_key=selected_model_key,
                eternal_memory=eternal_memory,
            )
        except FileExistsError:
            if mode != LARA_SAYS_SESSION_MODE:
                raise
            # The dedicated session has a fixed id: concurrent creators (the
            # sidebar entry and the Feishu bridge) converge on the same one.
            # Rebuild the record from the manager so scope_id is this scope,
            # never None — the desktop needs it to address follow-up GETs.
            session = self.manager.load(LARA_SAYS_SESSION_MODE)
            metadata = read_json(Path(session.session_dir) / "metadata.json")
            return _record_from_metadata(
                Path(session.session_dir), metadata, scope_id=self.scope_id
            )
        if self.reminders is not None:
            self.reminders.prewarm_session(ref.session_id)
        metadata = read_json(Path(ref.session_dir) / "metadata.json")
        return _record_from_metadata(
            Path(ref.session_dir), metadata, scope_id=self.scope_id
        )

    def fork_session(
        self, session_id: str, *, at_sequence: int | None = None
    ) -> SessionRecordResponse:
        """Fork a chat session into a sidebar-visible chat copy."""
        validate_path_id(session_id, "session_id")
        source_dir = Path(self.manager.sessions_root) / session_id
        source_metadata = read_json(source_dir / "metadata.json", default={})
        ref = self.manager.fork(session_id, mode="chat", at_sequence=at_sequence)
        source_title = str(source_metadata.get("title") or "").strip()
        if not source_title:
            # The fork owns the copied conversation, so derive the fallback
            # title from its own durable history rather than the source dir.
            source_title = _first_user_message_title(Path(ref.session_dir))
        if source_title:
            self.manager.save_title(ref.session_id, f"{source_title} (fork)")
        if self.reminders is not None:
            self.reminders.prewarm_session(ref.session_id)
        metadata = read_json(Path(ref.session_dir) / "metadata.json")
        return _record_from_metadata(
            Path(ref.session_dir), metadata, scope_id=self.scope_id
        )

    def load_detail(
        self,
        session_id: str,
        *,
        history_limit: int | None = None,
        history_before_sequence: int | None = None,
    ) -> SessionDetailResponse:
        session = self.manager.load(session_id)
        metadata = read_json(Path(session.session_dir) / "metadata.json")
        run_metadata = {}
        if (
            metadata.get("last_case_run_id")
            and metadata.get("last_case_run_status") == "running"
        ):
            ref = self.manager.find_case_run(session_id, metadata["last_case_run_id"])
            run_metadata = read_json(Path(ref.run_dir) / "run_metadata.json")
        history_total = self.manager.history_count(session)
        history = self.manager.history_with_run_timing(
            session,
            limit=history_limit,
            before_sequence=history_before_sequence,
        )
        if session.metadata.get("mode") == LARA_SAYS_SESSION_MODE:
            attach_realtime_receipts(
                self.manager.sessions_root, session_id, history,
                history_path=Path(self.manager.config.runtime_durability.history_path),
            )
        first_sequence = int(history[0]["checkpoint_sequence"]) if history else 0
        return SessionDetailResponse(
            session=_record_from_metadata(
                Path(session.session_dir), metadata, scope_id=self.scope_id
            ),
            history=history,
            history_total=history_total,
            history_truncated=len(history) < history_total,
            history_before_count=(
                self.manager.history_before_count(session, first_sequence)
                if first_sequence
                else 0
            ),
            metadata=session.metadata,
            runtime_execution_id=run_metadata.get("runtime_execution_id"),
            run_history_start_index=self._run_boundary_in_window(
                run_metadata.get("history_start_index", 0), history_total, history
            ),
            selectable_models=self._selectable_models(session.model_group_name),
        )

    def update_selected_model(
        self,
        session_id: str,
        selected_model_key: str,
        model_group_name: str | None = None,
    ) -> SessionRecordResponse:
        session = self.manager.set_selected_model(
            session_id, selected_model_key, model_group_name=model_group_name
        )
        metadata = read_json(Path(session.session_dir) / "metadata.json")
        return _record_from_metadata(
            Path(session.session_dir), metadata, scope_id=self.scope_id
        )

    def set_eternal_memory(
        self, session_id: str, *, enabled: bool
    ) -> AgentSession:
        return self.manager.set_eternal_memory(session_id, enabled=enabled)

    @staticmethod
    def _run_boundary_in_window(
        history_start_index: Any, history_total: int, history: list[dict[str, Any]]
    ) -> int:
        """Translate the run's absolute history boundary into the returned page.

        ``history_start_index`` counts every in-session message at run start,
        while the response carries only the newest rows of the display window.
        Desktop recovery slices the returned page, so an unreduced absolute
        index exceeds the page length for any session longer than the window
        (typical for scheduled tasks) and the client rejects the boundary.
        """
        start = int(history_start_index or 0)
        omitted = max(0, history_total - len(history))
        return max(0, start - omitted)

    def _selectable_models(self, group_name: str) -> list[ModelSummaryResponse]:
        native = self.manager.config.model_config
        if native is None or not group_name or group_name not in native.model_groups:
            return []
        return [
            ModelSummaryResponse(
                model_key=entry.key,
                provider=entry.spec.provider,
                model_id=entry.spec.model_id,
            )
            for entry in native.model_groups[group_name].models
        ]

    def delete_session(self, session_id: str) -> bool:
        validate_path_id(session_id, "session_id")
        deleted = False
        root = Path(self.manager.sessions_root)
        session_dir = (root / session_id).resolve()
        if not session_dir.is_relative_to(root.resolve()):
            raise ValueError("session_id escapes sessions root")
        if session_dir.exists():
            _delete_tree(session_dir)
            deleted = True
        return deleted

    def save_title_from_user_input(self, session_id: str, user_input: str) -> None:
        self.manager.save_title_from_user_input(session_id, user_input)


def attach_realtime_receipts(
    sessions_root: Path, session_id: str, history: list[dict[str, Any]],
    *, history_path: Path | None = None,
) -> None:
    """Attach public reply data to the checkpoints that carry fork exchanges."""
    exchanges = {}
    for message in history:
        data = message.get("data") or {}
        if message.get("kind") == "pygent.v1.realtime.exchange":
            ids = [data.get("input_id")]
        elif message.get("kind") == "pygent.v1.realtime.continuation":
            ids = data.get("opening_exchange_ids") or []
        else:
            continue
        for exchange_id in ids:
            if isinstance(exchange_id, str) and exchange_id.startswith("realtime-exchange:"):
                owner = exchange_id.removeprefix("realtime-exchange:")
                exchanges[owner] = (exchange_id, message)
    path = session_delivery_path(sessions_root)
    if not exchanges or not path.is_file():
        return
    placeholders = ", ".join("?" for _ in exchanges)
    with closing(sqlite3.connect(f"{path.as_uri()}?mode=ro", uri=True)) as db:
        db.row_factory = sqlite3.Row
        rows = db.execute(
            f"""SELECT key, payload, receipt FROM deliveries
                WHERE lane = ? AND json_extract(receipt, '$.reply_owner') IN ({placeholders})
                ORDER BY sequence""",
            (f"user:{session_id}", *exchanges),
        ).fetchall()
    request_ids = [f"fork:{row['key']}" for row in rows]
    fork_times = {}
    if request_ids and history_path is not None and history_path.is_file():
        placeholders = ", ".join("?" for _ in request_ids)
        with closing(sqlite3.connect(f"{history_path.resolve().as_uri()}?mode=ro", uri=True)) as db:
            fork_times = {
                request_id: (submitted_at, reply_at if status == "succeeded" else None)
                for request_id, submitted_at, reply_at, status in db.execute(
                    f"""SELECT request_id, submitted_at_unix_ns, updated_at_unix_ns, status
                        FROM executions WHERE request_id IN ({placeholders})
                        ORDER BY submitted_at_unix_ns""",
                    request_ids,
                )
            }
    for row in rows:
        receipt = json.loads(row["receipt"])
        owner = receipt["reply_owner"]
        exchange_id, message = exchanges[owner]
        payload = json.loads(row["payload"])
        entry = {
            "input_id": row["key"],
            "text": payload.get("message") or "",
            "attachments": payload.get("attachments") or [],
        }
        submitted_at, replied_at = fork_times.get(f"fork:{row['key']}", (None, None))
        if submitted_at:
            entry["created_at"] = submitted_at // 1_000_000
        if row["key"] == owner:
            if replied_at:
                entry["reply_at"] = replied_at // 1_000_000
            reply = (receipt.get("reply") or {}).get("data") or {}
            entry["reply"] = (
                reply.get("speak_args") or {"text": reply.get("text")}
            )
        message.setdefault("realtime_receipts", {}).setdefault(exchange_id, []).append(entry)


async def session_groups_response(context: ApiContext) -> SessionGroupListResponse:
    config = context.config
    active_scope_id = active_project_scope_id(config.workspace_root)
    collapsed_ids = set(context.project_state.collapsed_scope_ids or [])
    groups: list[SessionGroupResponse] = []
    for scope in build_session_scopes(
        context.project_state, active_workspace_root=config.workspace_root
    ):
        try:
            manager = SessionManager(_config_for_listing_scope(context, scope))
        except (OSError, ValueError):
            if scope.scope_id == active_scope_id:
                raise
            continue
        # The per-session metadata glob and reads are blocking file IO; keep
        # them off the event loop so a slow disk cannot stall concurrent
        # requests while a turn saturates the API.
        records = await asyncio.to_thread(
            SessionService(manager).list_chat_sessions, scope_id=scope.scope_id
        )
        await reconcile_stale_running_sessions(context, manager, records)
        records = _apply_session_order(context.project_state, scope.scope_id, records)
        pinned_ids = set(context.project_state.pinned_session_ids(scope.scope_id))
        if pinned_ids:
            for record in records:
                record.pinned = record.session_id in pinned_ids
        groups.append(
            SessionGroupResponse(
                scope=SessionScopeResponse(
                    scope_id=scope.scope_id,
                    label=scope.label,
                    tooltip=scope.tooltip,
                    workspace_root=scope.workspace_root,
                    pygent_root=scope.pygent_root,
                    runtime_workspace_root=scope.runtime_workspace_root,
                ),
                sessions=records,
                collapsed=scope.scope_id in collapsed_ids,
            )
        )
    return SessionGroupListResponse(active_scope_id=active_scope_id, groups=groups)

async def reconcile_stale_running_sessions(
    context: ApiContext,
    manager: SessionManager,
    records: list[SessionRecordResponse],
) -> None:
    """Finalize runs whose host process died before the run could finish.

    The sidebar renders `last_case_run_status` directly, so a crashed host
    leaves sessions spinning as running until someone opens the session and a
    resume attempt reconciles it. Probe each candidate execution here and stamp
    dead runs terminal so the list reports the real state.
    """
    grace_seconds = fork_startup_grace_seconds(manager)
    for record in records:
        if record.last_case_run_status != "running" or not record.last_case_run_id:
            continue
        try:
            run_ref = manager.find_case_run(record.session_id, record.last_case_run_id)
        except (FileNotFoundError, ValueError):
            continue
        if run_started_recently(manager, run_ref, grace_seconds):
            # Too young to rule out an in-flight fork reply, which the probes
            # below cannot see; the next rebuild re-checks it after the window.
            continue
        if await _execution_is_live(context, manager, run_ref):
            continue
        if owner_is_foreign_and_alive(manager.run_owner(run_ref)):
            # A live foreign host owns this run's terminal verdict; recording
            # error here would overwrite its later real outcome.
            continue
        try:
            finalize_dead_run(manager, run_ref)
        except OSError:
            # Metadata repair must not fail the list; the next rebuild retries.
            continue
        latest = manager.show(record.session_id)["metadata"].get("last_case_run_id")
        if latest == record.last_case_run_id:
            record.last_case_run_status = CaseRunStatus.ERROR


def fork_startup_grace_seconds(manager: SessionManager) -> float:
    """Maximum time a fork reply can still be running invisibly.

    Fork replies run outside the coordinator and never record their execution
    id (pygent stamps runtime_execution_id for turns only), so the liveness
    probes cannot see a live fork. A run younger than the fork's worst case —
    one fork_deadline_seconds slot per attempt, FORK_MAX_MODEL_ATTEMPTS slots —
    may be exactly that, so reconciliation must leave it alone.
    """

    per_attempt = manager.config.realtime_interaction.fork_deadline_seconds
    return FORK_MAX_MODEL_ATTEMPTS * per_attempt + 5.0


def run_started_recently(
    manager: SessionManager, run_ref: CaseRunRef, grace_seconds: float
) -> bool:
    """Report whether `run_ref` started recently enough to still be starting."""

    started_at = manager.run_timing(run_ref).get("started_at")
    if not isinstance(started_at, str):
        return False
    try:
        started = datetime.fromisoformat(started_at)
    except ValueError:
        return False
    if started.tzinfo is None:
        started = started.replace(tzinfo=timezone.utc)
    return (datetime.now(timezone.utc) - started).total_seconds() < grace_seconds


def finalize_dead_run(manager: SessionManager, run_ref: CaseRunRef) -> None:
    """Stamp a run whose owning execution no longer exists as an error.

    Both the sidebar listing and a resume attempt reconcile such runs; the
    shared verdict string keeps the two repair paths indistinguishable.
    """

    manager.finish_case_run(
        run_ref,
        CaseRunStatus.ERROR,
        error="reconciled as error: no live execution handle exists for the run",
    )

async def _execution_is_live(
    context: ApiContext, manager: SessionManager, run_ref: CaseRunRef
) -> bool:
    """Report whether `run_ref`'s execution is still running or recoverable.

    The coordinator covers turns this process is driving; the runtime probe is
    the authority for everything else, because an execution that is neither in
    the pool's memory nor in durable history does not exist anymore.
    """
    coordinator = context.session_coordinator
    if await coordinator.find_case_run(run_ref.case_run_id) is not None:
        return True
    run_metadata = read_json(Path(run_ref.run_dir) / "run_metadata.json", default={})
    execution_id = _optional_str(run_metadata.get("runtime_execution_id"))
    if not execution_id:
        # A run without a recorded execution died before its durable identity
        # existed, so there is nothing to recover.
        return False
    if await coordinator.find_execution(execution_id) is not None:
        return True
    lease = await context.acquire_runtime(config=manager.config, manager=manager)
    try:
        try:
            await lease.runtime.runtime_service.runtime.get_execution_handle(
                execution_id
            )
        except KeyError:
            return False
        return True
    finally:
        await lease.release()

async def run_session_compression(
    context: ApiContext, service: SessionService, session_id: str
) -> SessionCompressResponse:
    """Run one on-demand compression round on the session's restored projection."""

    validate_path_id(session_id, "session_id")
    session = service.manager.load(session_id)
    lease = await context.acquire_runtime(
        config=service.manager.config, manager=service.manager
    )
    try:
        result = await lease.runtime.runtime_service.compress_session(
            manager=service.manager,
            session_id=session_id,
            request_id=f"compress-{uuid4().hex[:12]}",
        )
    finally:
        await lease.release()
    return SessionCompressResponse(session_id=session.session_id, **result)


def session_groups_etag(context: ApiContext) -> str:
    """Stat-only fingerprint of every input `session_groups_response` reads.

    Covers the active workspace root, the persisted gui state (scopes, group
    collapse, session order) and each scope's session inventory through the
    metadata.json name/size/mtime list. Must stay in sync with the response
    inputs: a payload input missing here would serve stale sidebars.
    """
    parts: list[Any] = [context.config.workspace_root]
    state_path = Path(context.project_state.state_path)
    try:
        state_stat = state_path.stat()
        parts.append([str(state_path), state_stat.st_size, state_stat.st_mtime_ns])
    except OSError:
        parts.append(None)
    for scope in build_session_scopes(
        context.project_state, active_workspace_root=context.config.workspace_root
    ):
        try:
            sessions_root = Path(
                SessionManager(_config_for_listing_scope(context, scope)).sessions_root
            )
            root_stat = sessions_root.stat()
            entries = [[str(sessions_root), root_stat.st_mtime_ns]]
            for metadata_path in sorted(sessions_root.glob("*/metadata.json")):
                metadata_stat = metadata_path.stat()
                entries.append(
                    [metadata_path.parent.name, metadata_stat.st_size, metadata_stat.st_mtime_ns]
                )
        except OSError:
            # The response skips unreadable scopes the same way; an empty
            # inventory keeps the fingerprint stable for them.
            entries = []
        parts.append([scope.scope_id, entries])
    digest = hashlib.sha256(repr(parts).encode("utf-8")).hexdigest()
    return digest


def _apply_session_order(
    state: GuiProjectState,
    scope_id: str,
    records: list[SessionRecordResponse],
) -> list[SessionRecordResponse]:
    if not records:
        return records
    by_id = {record.session_id: record for record in records}
    ordered_ids = state.adopt_sessions(scope_id, [record.session_id for record in records])
    ordered = [by_id[session_id] for session_id in ordered_ids if session_id in by_id]
    if len(ordered) == len(records):
        return ordered
    # Sessions outside the persisted order (races, failed saves) keep the
    # recency sort behind the remembered ones instead of disappearing.
    placed = set(ordered_ids)
    return ordered + [record for record in records if record.session_id not in placed]


def workspace_root_for_scope(context: ApiContext, scope_id: str | None) -> str:
    """Resolve the workspace root a scope's uploads and turns belong to."""

    if not scope_id or scope_id == active_project_scope_id(
        context.config.workspace_root
    ):
        return str(context.config.workspace_root)
    scope = next(
        (
            item
            for item in build_session_scopes(
                context.project_state,
                active_workspace_root=context.config.workspace_root,
            )
            if item.scope_id == scope_id
        ),
        None,
    )
    if scope is None:
        raise ValueError(f"Unknown session scope: {scope_id}")
    return str(context.config_for_scope(scope).workspace_root)


def session_service_for_scope(
    context: ApiContext,
    scope_id: str | None,
    *,
    with_reminders: bool = False,
) -> SessionService:
    if not scope_id or scope_id == active_project_scope_id(
        context.config.workspace_root
    ):
        return SessionService(
            context.manager,
            context.reminders if with_reminders else None,
            scope_id=scope_id,
        )
    scope = next(
        (
            item
            for item in build_session_scopes(
                context.project_state,
                active_workspace_root=context.config.workspace_root,
            )
            if item.scope_id == scope_id
        ),
        None,
    )
    if scope is None:
        raise ValueError(f"Unknown session scope: {scope_id}")
    return SessionService(
        SessionManager(context.config_for_scope(scope)),
        scope_id=scope.scope_id,
    )


def _config_for_listing_scope(context: ApiContext, scope: Any) -> RunConfig:
    return context.config_for_scope(scope)


def _record_from_metadata(
    session_dir: Path,
    metadata: dict[str, Any],
    *,
    scope_id: str | None = None,
) -> SessionRecordResponse:
    session_id = str(metadata["session_id"])
    case_id = str(metadata.get("case_id") or "chat")
    mode = str(metadata.get("mode") or "chat")
    created_at = str(metadata.get("created_at") or "")
    updated_at = str(metadata.get("updated_at") or created_at)
    title = (
        _clean_title(str(metadata.get("title") or ""))
        or _first_user_message_title(session_dir)
        or _display_title(session_id)
    )
    status = CaseRunStatus.from_value(metadata.get("last_case_run_status"))
    return SessionRecordResponse(
        session_id=session_id,
        session_dir=str(session_dir),
        scope_id=scope_id,
        case_id=case_id,
        mode=mode,
        created_at=created_at,
        updated_at=updated_at,
        title=title,
        last_case_run_id=_optional_str(metadata.get("last_case_run_id")),
        last_case_run_status=_optional_str(metadata.get("last_case_run_status")),
        resumable=case_run_resumable(status),
        model_group_name=str(metadata.get("model_group_name") or ""),
        selected_model_key=str(metadata.get("selected_model_key") or ""),
    )


def _display_title(session_id: str) -> str:
    if session_id.startswith("chat-chat-"):
        return f"chat-{session_id.removeprefix('chat-chat-')}"
    return session_id


def _first_user_message_title(session_dir: Path) -> str:
    title = _first_user_message_from_events(session_dir)
    if title:
        return title
    title = _first_user_message_from_history_log(session_dir)
    if title:
        return title
    return _first_user_message_from_session_json(session_dir)


def _first_user_message_from_events(session_dir: Path) -> str:
    events_paths = sorted((session_dir / "cases").glob("*/runs/*/events.jsonl"))
    for events_path in events_paths:
        for row in EventStore.iter_jsonl(events_path):
            if (
                not isinstance(row, dict)
                or row.get("type") != "conversation.user_message"
            ):
                continue
            payload = row.get("payload")
            if not isinstance(payload, dict):
                continue
            title = _title_from_user_payload(payload)
            if title:
                return title
    return ""


def _first_user_message_from_history_log(session_dir: Path) -> str:
    history_path = session_dir / "context" / "history.jsonl"
    for row in EventStore.iter_jsonl(history_path):
        if not isinstance(row, dict) or row.get("role") != "user":
            continue
        title = _clean_title(_unwrap_user_message(str(row.get("content") or "")))
        if title:
            return title
    return ""


def _first_user_message_from_session_json(session_dir: Path) -> str:
    try:
        data = read_json(session_dir / "session.json")
    except (OSError, json.JSONDecodeError):
        return ""
    for message in data.get("history") or []:
        if not isinstance(message, dict) or message.get("role") != "user":
            continue
        title = _clean_title(_unwrap_user_message(str(message.get("content") or "")))
        if title:
            return title
    return ""


def _title_from_user_payload(payload: dict[str, Any]) -> str:
    raw_content = payload.get("raw_content")
    if isinstance(raw_content, str):
        title = _clean_title(raw_content)
        if title:
            return title
    content = payload.get("content")
    if isinstance(content, str):
        return _clean_title(_unwrap_user_message(content))
    return ""


def _unwrap_user_message(content: str) -> str:
    start_token = "<user-message>"
    end_token = "</user-message>"
    start = content.find(start_token)
    if start < 0:
        return content
    start += len(start_token)
    end = content.find(end_token, start)
    if end < 0:
        return content
    return unescape(content[start:end])


def _clean_title(value: str) -> str:
    return " ".join(value.split())


def _optional_str(value: Any) -> str | None:
    return str(value) if value is not None else None


def _delete_tree(path: Path) -> None:
    import shutil

    shutil.rmtree(path)
