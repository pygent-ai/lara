from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock
from unittest.mock import patch

import pytest
from httpx import ASGITransport, AsyncClient

from lara.core.io import read_json, write_json
from lara.schema import ResolvedAgentConfig, RunConfig
from lara.sessions import SessionManager
from pygent.agent.pygent_v1.tracing.events import EventStore
from lara_api.app import create_app
from lara_api.dependencies import ApiContext
from lara_api.services.session_service import SessionService, _first_user_message_from_events, session_service_for_scope
from tests.unit.test_session_manager import native_run_config
from tests.unit.test_model_configuration import native_runtime_config


def test_session_groups_are_partitioned_by_remembered_project(tmp_path: Path) -> None:
    from lara_api.services.session_service import session_groups_response

    project_a = tmp_path / "project-a"
    project_b = tmp_path / "project-b"
    _create_titled_chat(project_a, "Project A chat")
    _create_titled_chat(project_b, "Project B chat")

    context = ApiContext(workspace_root=str(project_a), state_path=str(tmp_path / "state.json"))
    context.remember_project(project_a)
    context.remember_project(project_b)

    response = asyncio.run(session_groups_response(context))

    groups = {group.scope.scope_id: group for group in response.groups}
    scope_a = f"project:{project_a.resolve()}"
    scope_b = f"project:{project_b.resolve()}"
    assert response.active_scope_id == scope_a
    assert groups[scope_a].scope.label == "project-a"
    assert groups[scope_b].scope.label == "project-b"
    assert groups["conversation"].scope.label == "Chat"
    assert [record.title for record in groups[scope_a].sessions] == ["Project A chat"]
    assert [record.title for record in groups[scope_b].sessions] == ["Project B chat"]


def test_conversation_scope_can_create_and_load_a_chat(tmp_path: Path, monkeypatch) -> None:
    from lara_api.models.requests import CreateSessionRequest
    from lara_api.routers.sessions import create_session, delete_session, get_session
    from lara_api.services.session_service import session_groups_response

    project = tmp_path / "project"
    project.mkdir()
    monkeypatch.setattr("lara_api.services.project_state.Path.home", lambda: tmp_path)
    config = RunConfig(workspace_root=str(project))
    context = ApiContext(workspace_root=str(project), state_path=str(tmp_path / "state.json"), _config=config)

    created = asyncio.run(create_session(CreateSessionRequest(scope_id="conversation"), context=context))
    loaded = get_session(created.session_id, scope_id="conversation", context=context)

    assert created.scope_id == "conversation"
    assert loaded.session.scope_id == "conversation"
    assert loaded.session.session_id == created.session_id
    groups = {group.scope.scope_id: group for group in asyncio.run(session_groups_response(context)).groups}
    assert [item.session_id for item in groups["conversation"].sessions] == [created.session_id]
    assert groups[f"project:{project.resolve()}"].sessions == []

    assert delete_session(created.session_id, scope_id="conversation", context=context).deleted is True
    groups = {group.scope.scope_id: group for group in asyncio.run(session_groups_response(context)).groups}
    assert groups["conversation"].sessions == []


def test_lara_says_session_lives_in_its_own_user_level_scope(tmp_path: Path, monkeypatch) -> None:
    """The dedicated realtime session ignores the requested scope entirely.

    It has the fixed id ``lara-says`` and lives under ``~/.lara/lara-says/``;
    creating it twice converges on the same session, so the sidebar entry and
    the Feishu bridge can never fork the conversation.
    """

    from lara_api.models.requests import CreateSessionRequest
    from lara_api.routers.sessions import create_session, get_session
    from lara_api.services.session_service import session_groups_response

    project = tmp_path / "project"
    project.mkdir()
    monkeypatch.setattr("lara_api.services.project_state.Path.home", lambda: tmp_path)
    config = RunConfig(workspace_root=str(project))
    context = ApiContext(workspace_root=str(project), state_path=str(tmp_path / "state.json"), _config=config)

    created = asyncio.run(create_session(CreateSessionRequest(mode="pygent.v1-says"), context=context))
    again = asyncio.run(create_session(CreateSessionRequest(mode="pygent.v1-says"), context=context))

    assert created.scope_id == "pygent.v1-says"
    assert created.session_id == "pygent.v1-says"
    assert again.session_id == "pygent.v1-says"
    dedicated_root = tmp_path / ".lara" / "pygent.v1-says"
    session_dir = dedicated_root / "sessions" / "pygent.v1-says"
    assert session_dir.is_dir()
    assert (dedicated_root / "workspace").is_dir()

    loaded = get_session("pygent.v1-says", scope_id="pygent.v1-says", context=context)
    assert loaded.session.mode == "pygent.v1-says"
    assert loaded.session.scope_id == "pygent.v1-says"

    groups = {group.scope.scope_id: group for group in asyncio.run(session_groups_response(context)).groups}
    assert groups["pygent.v1-says"].scope.label == "Lara说"
    assert groups["pygent.v1-says"].scope.workspace_root is None
    assert [item.session_id for item in groups["pygent.v1-says"].sessions] == ["pygent.v1-says"]


def test_workspace_less_scope_config_carries_eternal_conversation(tmp_path: Path, monkeypatch) -> None:
    """The says session can opt into eternal memory only if its scope config
    keeps the deployment master switch; dropping it silently disables memory."""

    from lara_api.models.requests import CreateSessionRequest
    from lara_api.routers.sessions import create_session
    from lara_api.services.project_state import LARA_SAYS_SCOPE_ID, build_session_scopes
    from pygent.agent.pygent_v1.runtime.eternal_conversation import eternal_enabled_for

    project = tmp_path / "project"
    project.mkdir()
    monkeypatch.setattr("lara_api.services.project_state.Path.home", lambda: tmp_path)
    config = RunConfig(workspace_root=str(project))
    config.eternal_conversation.enabled = True
    context = ApiContext(workspace_root=str(project), state_path=str(tmp_path / "state.json"), _config=config)

    asyncio.run(
        create_session(CreateSessionRequest(mode="pygent.v1-says", eternal_memory=True), context=context)
    )
    says_scope = next(
        scope
        for scope in build_session_scopes(context.project_state, active_workspace_root=str(project))
        if scope.scope_id == LARA_SAYS_SCOPE_ID
    )
    scope_config = context.config_for_scope(says_scope)
    session = SessionManager(scope_config).load("pygent.v1-says")

    assert scope_config.eternal_conversation.enabled is True
    assert session.metadata["eternal_memory"] is True
    assert eternal_enabled_for(session, scope_config) is True


def test_existing_conversation_scope_can_select_new_group_model(tmp_path: Path, monkeypatch) -> None:
    from lara_api.models.requests import CreateSessionRequest, UpdateSessionModelRequest
    from lara_api.routers.sessions import create_session, get_session, update_session_model

    monkeypatch.setattr("lara_api.services.project_state.Path.home", lambda: tmp_path)
    initial = native_runtime_config(tmp_path, group=("main",))
    context = ApiContext(
        workspace_root=str(tmp_path),
        state_path=str(tmp_path / "state.json"),
        _config=initial,
    )
    created = asyncio.run(
        create_session(CreateSessionRequest(scope_id="conversation"), context=context)
    )
    assert created.selected_model_key == "main"

    context._config = native_runtime_config(tmp_path, group=("main", "new"))
    detail = get_session(created.session_id, scope_id="conversation", context=context)
    assert [model.model_key for model in detail.selectable_models] == ["main", "new"]

    changed = asyncio.run(
        update_session_model(
            created.session_id,
            UpdateSessionModelRequest(selected_model_key="new"),
            scope_id="conversation",
            context=context,
        )
    )
    assert changed.selected_model_key == "new"
    assert session_service_for_scope(context, "conversation").manager.model_selection(
        created.session_id
    ) == ("coding", "new")


def test_create_session_chooses_fixed_group_and_returns_children(
    tmp_path: Path,
) -> None:
    from lara_api.models.requests import CreateSessionRequest
    from lara_api.routers.sessions import create_session, get_session

    config = native_run_config(tmp_path)
    context = ApiContext(
        workspace_root=str(tmp_path),
        state_path=str(tmp_path / "state.json"),
        _config=config,
    )
    created = asyncio.run(
        create_session(
            CreateSessionRequest(model_group_name="coding"), context=context
        )
    )
    detail = get_session(created.session_id, context=context)

    assert created.model_group_name == "coding"
    assert created.selected_model_key == "main"
    assert [item.model_key for item in detail.selectable_models] == [
        "main",
        "backup",
    ]


def test_create_session_pins_requested_model_in_group(tmp_path: Path) -> None:
    from lara_api.models.requests import CreateSessionRequest
    from lara_api.routers.sessions import create_session

    config = native_run_config(tmp_path)
    context = ApiContext(
        workspace_root=str(tmp_path),
        state_path=str(tmp_path / "state.json"),
        _config=config,
    )
    created = asyncio.run(
        create_session(
            CreateSessionRequest(
                model_group_name="coding", selected_model_key="backup"
            ),
            context=context,
        )
    )
    assert (created.model_group_name, created.selected_model_key) == (
        "coding",
        "backup",
    )


def test_create_session_rejects_model_outside_group(tmp_path: Path) -> None:
    from fastapi import HTTPException

    from lara_api.models.requests import CreateSessionRequest
    from lara_api.routers.sessions import create_session

    config = native_run_config(tmp_path)
    context = ApiContext(
        workspace_root=str(tmp_path),
        state_path=str(tmp_path / "state.json"),
        _config=config,
    )
    with pytest.raises(HTTPException) as excinfo:
        asyncio.run(
            create_session(
                CreateSessionRequest(
                    model_group_name="coding", selected_model_key="vision-only"
                ),
                context=context,
            )
        )
    assert excinfo.value.status_code == 422
    assert "is not in fixed model group" in str(excinfo.value.detail)


def test_idle_session_can_change_only_its_preferred_child(tmp_path: Path) -> None:
    from lara_api.models.requests import (
        CreateSessionRequest,
        UpdateSessionModelRequest,
    )
    from lara_api.routers.sessions import create_session, update_session_model

    config = native_run_config(tmp_path)
    context = ApiContext(
        workspace_root=str(tmp_path),
        state_path=str(tmp_path / "state.json"),
        _config=config,
    )
    created = asyncio.run(create_session(CreateSessionRequest(), context=context))
    changed = asyncio.run(
        update_session_model(
            created.session_id,
            UpdateSessionModelRequest(selected_model_key="backup"),
            context=context,
        )
    )
    assert changed.model_group_name == "coding"
    assert changed.selected_model_key == "backup"


def test_idle_session_can_switch_group_with_preferred_child(tmp_path: Path) -> None:
    from lara_api.models.requests import (
        CreateSessionRequest,
        UpdateSessionModelRequest,
    )
    from lara_api.routers.sessions import create_session, get_session, update_session_model

    mapping = native_run_config(tmp_path).model_config_mapping
    mapping["models"]["spare"] = dict(mapping["models"]["backup"])
    mapping["model_groups"]["spare-group"] = {"models": ["spare"]}
    config = RunConfig(
        workspace_root=str(tmp_path),
        pygent_root=str(Path(tmp_path) / ".lara"),
        model_config_mapping=mapping,
        resolved_agent=ResolvedAgentConfig(
            alias="default", default_model_group="coding"
        ),
    )
    context = ApiContext(
        workspace_root=str(tmp_path),
        state_path=str(tmp_path / "state.json"),
        _config=config,
    )
    created = asyncio.run(create_session(CreateSessionRequest(), context=context))
    changed = asyncio.run(
        update_session_model(
            created.session_id,
            UpdateSessionModelRequest(
                selected_model_key="spare", model_group_name="spare-group"
            ),
            context=context,
        )
    )
    assert (changed.model_group_name, changed.selected_model_key) == (
        "spare-group",
        "spare",
    )
    detail = get_session(created.session_id, context=context)
    assert [item.model_key for item in detail.selectable_models] == ["spare"]


def test_update_session_model_rejects_unknown_group(tmp_path: Path) -> None:
    from fastapi import HTTPException

    from lara_api.models.requests import (
        CreateSessionRequest,
        UpdateSessionModelRequest,
    )
    from lara_api.routers.sessions import create_session, update_session_model

    context = ApiContext(
        workspace_root=str(tmp_path),
        state_path=str(tmp_path / "state.json"),
        _config=native_run_config(tmp_path),
    )
    created = asyncio.run(create_session(CreateSessionRequest(), context=context))
    with pytest.raises(HTTPException) as excinfo:
        asyncio.run(
            update_session_model(
                created.session_id,
                UpdateSessionModelRequest(
                    selected_model_key="main", model_group_name="missing"
                ),
                context=context,
            )
        )
    assert excinfo.value.status_code == 422
    assert "unknown fixed model group" in str(excinfo.value.detail)


def test_fork_session_copies_chat_history_into_a_new_sidebar_chat(tmp_path: Path) -> None:
    from lara_api.models.requests import CreateSessionRequest, ForkSessionRequest
    from lara_api.routers.sessions import create_session, fork_session, get_session
    from lara_api.services.session_service import session_groups_response

    context = ApiContext(
        workspace_root=str(tmp_path),
        state_path=str(tmp_path / "state.json"),
        _config=RunConfig(workspace_root=str(tmp_path)),
    )
    created = asyncio.run(create_session(CreateSessionRequest(), context=context))
    manager = SessionManager(context.manager.config)
    run = manager.start_case_run(created.session_id, "chat")
    manager.append_history_checkpoint(
        run,
        turn_id="turn-1",
        checkpoint_id="checkpoint-1",
        message={"role": "user", "content": "source question"},
    )
    manager.append_history_checkpoint(
        run,
        turn_id="turn-1",
        checkpoint_id="checkpoint-2",
        message={"role": "assistant", "content": "source answer", "usage": {}},
    )
    manager.append_history_checkpoint(
        run,
        turn_id="turn-2",
        checkpoint_id="checkpoint-3",
        message={"role": "user", "content": "second question"},
    )
    manager.finish_case_run(run, "passed")
    source_sequences = [
        message["checkpoint_sequence"]
        for message in manager.history_with_run_timing(manager.load(created.session_id))
    ]

    forked = asyncio.run(
        fork_session(
            created.session_id,
            ForkSessionRequest(at_sequence=source_sequences[1]),
            context=context,
        )
    )

    assert forked.session_id != created.session_id
    assert forked.mode == "chat"
    assert forked.title.endswith("(fork)")
    detail = get_session(forked.session_id, context=context)
    assert detail.session.mode == "chat"
    assert [message["content"] for message in detail.history] == [
        "source question",
        "source answer",
    ]
    assert [message["checkpoint_sequence"] for message in detail.history] == [
        source_sequences[0],
        source_sequences[1],
    ]
    # Reloading must not resurrect the truncated tail past the rewound cursor.
    reloaded = get_session(forked.session_id, context=context)
    assert [message["content"] for message in reloaded.history] == [
        "source question",
        "source answer",
    ]
    groups = asyncio.run(session_groups_response(context))
    sidebar_sessions = [
        record.session_id for group in groups.groups for record in group.sessions
    ]
    assert forked.session_id in sidebar_sessions


def test_fork_session_rejects_unknown_checkpoint_sequence(tmp_path: Path) -> None:
    from fastapi import HTTPException
    from lara_api.models.requests import CreateSessionRequest, ForkSessionRequest
    from lara_api.routers.sessions import create_session, fork_session

    context = ApiContext(
        workspace_root=str(tmp_path),
        state_path=str(tmp_path / "state.json"),
        _config=RunConfig(workspace_root=str(tmp_path)),
    )
    created = asyncio.run(create_session(CreateSessionRequest(), context=context))
    manager = SessionManager(context.manager.config)
    run = manager.start_case_run(created.session_id, "chat")
    manager.append_history_checkpoint(
        run,
        turn_id="turn-1",
        checkpoint_id="checkpoint-1",
        message={"role": "user", "content": "source question"},
    )
    manager.finish_case_run(run, "passed")

    with pytest.raises(HTTPException) as captured:
        asyncio.run(
            fork_session(
                created.session_id,
                ForkSessionRequest(at_sequence=9999),
                context=context,
            )
        )
    assert captured.value.status_code == 422


def test_fork_session_rejects_active_executions(tmp_path: Path) -> None:
    from fastapi import HTTPException
    from lara_api.models.requests import CreateSessionRequest
    from lara_api.routers.sessions import create_session, fork_session

    context = ApiContext(
        workspace_root=str(tmp_path),
        state_path=str(tmp_path / "state.json"),
        _config=RunConfig(workspace_root=str(tmp_path)),
    )
    created = asyncio.run(create_session(CreateSessionRequest(), context=context))
    context._session_coordinator = SimpleNamespace(
        session_busy=AsyncMock(return_value=True)
    )
    with pytest.raises(HTTPException) as captured:
        asyncio.run(fork_session(created.session_id, context=context))
    assert captured.value.status_code == 409


def test_fork_session_forks_historical_turns_of_an_active_session(tmp_path: Path) -> None:
    """A running session refuses latest-forks but still forks past turns."""
    from fastapi import HTTPException
    from lara_api.models.requests import CreateSessionRequest, ForkSessionRequest
    from lara_api.routers.sessions import create_session, fork_session, get_session

    context = ApiContext(
        workspace_root=str(tmp_path),
        state_path=str(tmp_path / "state.json"),
        _config=RunConfig(workspace_root=str(tmp_path)),
    )
    created = asyncio.run(create_session(CreateSessionRequest(), context=context))
    manager = SessionManager(context.manager.config)
    run = manager.start_case_run(created.session_id, "chat")
    manager.append_history_checkpoint(
        run,
        turn_id="turn-1",
        checkpoint_id="checkpoint-1",
        message={"role": "user", "content": "source question"},
    )
    manager.append_history_checkpoint(
        run,
        turn_id="turn-1",
        checkpoint_id="checkpoint-2",
        message={"role": "assistant", "content": "source answer", "usage": {}},
    )
    # The run never finishes: from here the session counts as in-progress
    # while turn-2 is still streaming.
    manager.append_history_checkpoint(
        run,
        turn_id="turn-2",
        checkpoint_id="checkpoint-3",
        message={"role": "user", "content": "in-flight question"},
    )
    context._session_coordinator = SimpleNamespace(
        session_busy=AsyncMock(return_value=True)
    )
    source_sequences = [
        message["checkpoint_sequence"]
        for message in manager.history_with_run_timing(manager.load(created.session_id))
    ]

    with pytest.raises(HTTPException) as captured:
        asyncio.run(fork_session(created.session_id, None, context=context))
    assert captured.value.status_code == 409

    forked = asyncio.run(
        fork_session(
            created.session_id,
            ForkSessionRequest(at_sequence=source_sequences[1]),
            context=context,
        )
    )

    assert forked.session_id != created.session_id
    detail = get_session(forked.session_id, context=context)
    assert [message["content"] for message in detail.history] == [
        "source question",
        "source answer",
    ]
    # Reloading must not resurrect the in-flight turn past the boundary.
    reloaded = get_session(forked.session_id, context=context)
    assert [message["content"] for message in reloaded.history] == [
        "source question",
        "source answer",
    ]


def test_active_session_rejects_preferred_child_change(tmp_path: Path) -> None:
    from fastapi import HTTPException
    from lara_api.models.requests import (
        CreateSessionRequest,
        UpdateSessionModelRequest,
    )
    from lara_api.routers.sessions import create_session, update_session_model

    config = native_run_config(tmp_path)
    context = ApiContext(
        workspace_root=str(tmp_path),
        state_path=str(tmp_path / "state.json"),
        _config=config,
    )
    created = asyncio.run(create_session(CreateSessionRequest(), context=context))
    context._session_coordinator = SimpleNamespace(
        session_busy=AsyncMock(return_value=True)
    )
    with pytest.raises(HTTPException) as captured:
        asyncio.run(
            update_session_model(
                created.session_id,
                UpdateSessionModelRequest(selected_model_key="backup"),
                context=context,
            )
        )
    assert captured.value.status_code == 409


def test_update_settings_remembers_switched_workspace_for_project_list(tmp_path: Path) -> None:
    from lara_api.models.requests import UpdateSettingsRequest
    from lara_api.routers.projects import list_projects
    from lara_api.routers.settings import update_settings

    project_a = tmp_path / "project-a"
    project_b = tmp_path / "project-b"
    project_a.mkdir()
    project_b.mkdir()
    context = ApiContext(workspace_root=str(project_a), state_path=str(tmp_path / "state.json"))
    context.remember_project(project_a)

    asyncio.run(update_settings(UpdateSettingsRequest(workspace_root=str(project_b), max_steps=-1), context=context))

    response = list_projects(context=context)

    assert response.active.scope_id == f"project:{project_b.resolve()}"
    # Sidebar order is user-defined: switching workspaces remembers the
    # project but must not move it to the front.
    assert [project.scope_id for project in response.projects] == [
        f"project:{project_a.resolve()}",
        f"project:{project_b.resolve()}",
    ]


def test_project_list_omits_missing_recent_directories(tmp_path: Path) -> None:
    from lara_api.routers.projects import list_projects

    project = tmp_path / "project"
    missing = tmp_path / "missing"
    project.mkdir()
    context = ApiContext(workspace_root=str(project), state_path=str(tmp_path / "state.json"))
    context.project_state.recent_project_paths = [str(missing), str(project)]
    context.project_state.default_project_path = str(missing)
    context.project_state.save()

    response = list_projects(context=context)

    assert [item.scope_id for item in response.projects] == [f"project:{project.resolve()}"]


def test_non_active_project_can_be_removed_without_deleting_files(tmp_path: Path) -> None:
    from lara_api.routers.projects import delete_project, list_projects

    active = tmp_path / "active"
    removable = tmp_path / "removable"
    active.mkdir()
    removable.mkdir()
    marker = removable / "keep.txt"
    marker.write_text("keep", encoding="utf-8")
    context = ApiContext(workspace_root=str(active), state_path=str(tmp_path / "state.json"))
    context.remember_project(removable)
    context.remember_project(active)

    response = delete_project(f"project:{removable.resolve()}", context=context)

    assert response.deleted is True
    assert marker.read_text(encoding="utf-8") == "keep"
    assert [item.scope_id for item in list_projects(context=context).projects] == [
        f"project:{active.resolve()}"
    ]


def test_active_project_cannot_be_removed(tmp_path: Path) -> None:
    from fastapi import HTTPException
    from lara_api.routers.projects import delete_project

    active = tmp_path / "active"
    active.mkdir()
    context = ApiContext(workspace_root=str(active), state_path=str(tmp_path / "state.json"))
    context.remember_project(active)

    with pytest.raises(HTTPException) as exc_info:
        delete_project(f"project:{active.resolve()}", context=context)

    assert exc_info.value.status_code == 409


def test_session_groups_ignore_project_lara_yaml(tmp_path: Path) -> None:
    from lara_api.services.session_service import session_groups_response

    active_project = tmp_path / "active-project"
    invalid_project = tmp_path / "invalid-project"
    _create_titled_chat(active_project, "Active chat")
    invalid_project.mkdir()
    (invalid_project / "lara.yaml").write_text(
        "\n".join(
            [
                "agents:",
                "  - alias: dev",
                "    model_request:",
                "      routes:",
                "        - id: primary",
                "          provider: openai",
                "          model_name: test-model",
                "          base_url: https://example.test",
                "          api_key_env: TEST_KEY",
            ]
        )
        + "\n",
        encoding="utf-8",
    )
    context = ApiContext(workspace_root=str(active_project), state_path=str(tmp_path / "state.json"))
    context.remember_project(invalid_project)
    context.remember_project(active_project)

    response = asyncio.run(session_groups_response(context))

    assert [group.scope.scope_id for group in response.groups] == [
        f"project:{invalid_project.resolve()}",
        f"project:{active_project.resolve()}",
        "pygent.v1-says",
        "conversation",
    ]


def test_session_list_uses_first_user_message_as_title_when_metadata_title_is_missing(tmp_path: Path) -> None:
    manager = SessionManager(
        RunConfig(
            workspace_root=str(tmp_path),
            pygent_root=str((tmp_path / ".lara").resolve()),
        )
    )
    ref = manager.create("chat", mode="chat")
    session = manager.load(ref.session_id)
    session.history = [
        {"role": "assistant", "content": "ready"},
        {"role": "user", "content": "  Build a LoRA training script\nwith resume support  "},
    ]
    manager.save(session)

    records = SessionService(manager).list_chat_sessions()

    assert records[0].title == "Build a LoRA training script with resume support"


def test_session_list_includes_the_dedicated_lara_says_session(tmp_path: Path) -> None:
    """The fixed sidebar entry can only find its session through this list; a
    mode filter that drops lara-says would mint a new session on every click."""

    manager = SessionManager(
        RunConfig(
            workspace_root=str(tmp_path),
            pygent_root=str((tmp_path / ".lara").resolve()),
        )
    )
    manager.create("chat", mode="pygent.v1-says")
    regular = manager.create("chat", mode="chat")

    records = SessionService(manager).list_chat_sessions()

    assert {record.mode for record in records} == {"chat", "pygent.v1-says"}
    assert any(record.session_id == regular.session_id for record in records)

    # Non-chat work sessions (e.g. automation runs) stay hidden from the sidebar.
    manager.create("automation", mode="automation")
    assert all(record.mode != "automation" for record in SessionService(manager).list_chat_sessions())


def test_session_list_ignores_incomplete_metadata_only_sessions(tmp_path: Path) -> None:
    manager = SessionManager(
        RunConfig(
            workspace_root=str(tmp_path),
            pygent_root=str((tmp_path / ".lara").resolve()),
        )
    )
    valid = manager.create("chat", mode="chat")
    incomplete = Path(manager.sessions_root) / "chat-chat-incomplete"
    incomplete.mkdir(parents=True)
    write_json(
        incomplete / "metadata.json",
        {
            "session_id": incomplete.name,
            "case_id": "chat",
            "mode": "chat",
            "created_at": "2026-08-21T00:00:00Z",
            "updated_at": "2026-08-21T00:00:00Z",
        },
    )

    records = SessionService(manager).list_chat_sessions()

    assert [record.session_id for record in records] == [valid.session_id]


def test_title_lookup_stops_after_first_historical_user_message(tmp_path: Path) -> None:
    first = tmp_path / "cases" / "chat" / "runs" / "run-001" / "events.jsonl"
    later = tmp_path / "cases" / "chat" / "runs" / "run-002" / "events.jsonl"
    first.parent.mkdir(parents=True)
    later.parent.mkdir(parents=True)
    first.touch()
    later.touch()

    def iter_events(path: Path):
        if path == later:
            raise AssertionError("title lookup scanned a later run after finding the title")
        return iter(
            [
                {
                    "type": "conversation.user_message",
                    "payload": {"raw_content": "First historical message"},
                }
            ]
        )

    with patch.object(EventStore, "iter_jsonl", side_effect=iter_events) as mocked:
        assert _first_user_message_from_events(tmp_path) == "First historical message"

    mocked.assert_called_once_with(first)


def test_remember_project_keeps_existing_sidebar_order(tmp_path: Path) -> None:
    project_a = tmp_path / "project-a"
    project_b = tmp_path / "project-b"
    project_a.mkdir()
    project_b.mkdir()
    context = ApiContext(workspace_root=str(project_a), state_path=str(tmp_path / "state.json"))

    context.remember_project(project_a)
    context.remember_project(project_b)
    context.remember_project(project_a)

    assert context.project_state.recent_project_paths == [
        str(project_a.resolve()),
        str(project_b.resolve()),
    ]


def test_projects_order_can_be_rearranged_and_survives_workspace_switch(tmp_path: Path) -> None:
    from lara_api.models.requests import ReorderProjectsRequest, UpdateSettingsRequest
    from lara_api.routers.projects import list_projects, reorder_projects
    from lara_api.routers.settings import update_settings

    project_a = tmp_path / "project-a"
    project_b = tmp_path / "project-b"
    project_c = tmp_path / "project-c"
    for project in (project_a, project_b, project_c):
        project.mkdir()
    context = ApiContext(workspace_root=str(project_a), state_path=str(tmp_path / "state.json"))
    context.remember_project(project_a)
    context.remember_project(project_b)
    context.remember_project(project_c)

    reordered = reorder_projects(
        ReorderProjectsRequest(
            ordered_scope_ids=[
                f"project:{project_c.resolve()}",
                f"project:{project_a.resolve()}",
            ]
        ),
        context=context,
    )
    assert [project.scope_id for project in reordered.projects] == [
        f"project:{project_c.resolve()}",
        f"project:{project_a.resolve()}",
        f"project:{project_b.resolve()}",
    ]

    # Switching workspaces (also triggered by selecting a session in another
    # project) must keep the user-defined sidebar order intact.
    asyncio.run(
        update_settings(
            UpdateSettingsRequest(workspace_root=str(project_b), max_steps=-1),
            context=context,
        )
    )
    assert [project.scope_id for project in list_projects(context=context).projects] == [
        f"project:{project_c.resolve()}",
        f"project:{project_a.resolve()}",
        f"project:{project_b.resolve()}",
    ]


def test_sessions_follow_drag_order_and_new_sessions_land_on_top(tmp_path: Path) -> None:
    from lara_api.models.requests import ReorderSessionsRequest
    from lara_api.routers.sessions import reorder_session_groups
    from lara_api.services.session_service import session_groups_response

    context = ApiContext(workspace_root=str(tmp_path), state_path=str(tmp_path / "state.json"))
    service = SessionService(context.manager)
    first = service.create_session().session_id
    second = service.create_session().session_id
    third = service.create_session().session_id
    scope_id = f"project:{tmp_path.resolve()}"

    groups = {group.scope.scope_id: group for group in asyncio.run(session_groups_response(context)).groups}
    assert {item.session_id for item in groups[scope_id].sessions} == {first, second, third}

    asyncio.run(
        reorder_session_groups(
            ReorderSessionsRequest(
                scope_id=scope_id,
                ordered_session_ids=[first, second, third],
            ),
            context=context,
        )
    )
    groups = {group.scope.scope_id: group for group in asyncio.run(session_groups_response(context)).groups}
    assert [item.session_id for item in groups[scope_id].sessions] == [first, second, third]

    fourth = service.create_session().session_id
    groups = {group.scope.scope_id: group for group in asyncio.run(session_groups_response(context)).groups}
    assert [item.session_id for item in groups[scope_id].sessions] == [fourth, first, second, third]


@pytest.mark.asyncio
async def test_session_groups_etag_short_circuits_unchanged_polls(tmp_path, monkeypatch) -> None:
    monkeypatch.setattr(Path, "home", lambda: tmp_path)
    app = create_app(workspace_root=str(tmp_path))
    context = app.state.api_context
    ref = SessionService(context.manager).create_session().session_id
    async with AsyncClient(
        transport=ASGITransport(app=app, raise_app_exceptions=False),
        base_url="http://test",
    ) as client:
        # The first build folds new sessions into the persisted order, which
        # rotates the tag exactly once; warm up before asserting stability.
        assert (await client.get("/sessions/groups")).status_code == 200
        first = await client.get("/sessions/groups")
        assert first.status_code == 200
        etag = first.headers["ETag"]
        assert etag.startswith('"')

        cached = await client.get("/sessions/groups", headers={"If-None-Match": etag})
        assert cached.status_code == 304
        assert cached.content == b""

        metadata_path = Path(context.manager.sessions_root) / ref / "metadata.json"
        metadata = read_json(metadata_path)
        metadata["title"] = "Renamed chat"
        write_json(metadata_path, metadata)

        updated = await client.get("/sessions/groups", headers={"If-None-Match": etag})
        assert updated.status_code == 200
        assert updated.headers["ETag"] != etag
        titles = [
            item["title"]
            for group in updated.json()["groups"]
            for item in group["sessions"]
        ]
        assert "Renamed chat" in titles


@pytest.mark.asyncio
async def test_session_groups_first_inventory_pass_skips_cached_etag(
    tmp_path, monkeypatch
) -> None:
    """A restarted server must reconcile before honoring a renderer's ETag.

    The renderer keeps its ETag across an API restart, and a crash that leaves
    sessions pinned as running does not touch any stat the fingerprint covers;
    skipping the 304 on the first pass is what makes the reconcile reachable.
    """
    monkeypatch.setattr(Path, "home", lambda: tmp_path)
    app = create_app(workspace_root=str(tmp_path))
    async with AsyncClient(
        transport=ASGITransport(app=app, raise_app_exceptions=False),
        base_url="http://test",
    ) as client:
        first = await client.get("/sessions/groups")
        etag = first.headers["ETag"]
        cached = await client.get("/sessions/groups", headers={"If-None-Match": etag})
        assert cached.status_code == 304

    restarted = create_app(workspace_root=str(tmp_path))
    async with AsyncClient(
        transport=ASGITransport(app=restarted, raise_app_exceptions=False),
        base_url="http://test",
    ) as client:
        warmed = await client.get("/sessions/groups")
        assert warmed.status_code == 200
        after_warmup = await client.get(
            "/sessions/groups", headers={"If-None-Match": warmed.headers["ETag"]}
        )
        assert after_warmup.status_code == 304


@pytest.mark.asyncio
async def test_session_groups_etag_follows_gui_state_changes(tmp_path, monkeypatch) -> None:
    monkeypatch.setattr(Path, "home", lambda: tmp_path)
    app = create_app(workspace_root=str(tmp_path))
    async with AsyncClient(
        transport=ASGITransport(app=app, raise_app_exceptions=False),
        base_url="http://test",
    ) as client:
        first = await client.get("/sessions/groups")
        etag = first.headers["ETag"]

        SessionService(app.state.api_context.manager).create_session()

        updated = await client.get("/sessions/groups", headers={"If-None-Match": etag})
        assert updated.status_code == 200
        assert updated.headers["ETag"] != etag


def test_pin_session_flags_the_record_and_persists_across_contexts(tmp_path: Path) -> None:
    from lara_api.models.requests import PinSessionRequest
    from lara_api.routers.sessions import pin_session
    from lara_api.services.session_service import session_groups_response

    context = ApiContext(workspace_root=str(tmp_path), state_path=str(tmp_path / "state.json"))
    service = SessionService(context.manager)
    oldest = service.create_session().session_id
    newest = service.create_session().session_id
    scope_id = f"project:{tmp_path.resolve()}"

    pinned = asyncio.run(pin_session(oldest, PinSessionRequest(pinned=True), context=context))
    records = {
        record.session_id: record
        for group in pinned.groups if group.scope.scope_id == scope_id
        for record in group.sessions
    }
    assert records[oldest].pinned is True
    assert records[newest].pinned is False

    # The pin lives in the gui state, so a fresh context reads the same flag.
    reloaded = ApiContext(workspace_root=str(tmp_path), state_path=str(tmp_path / "state.json"))
    groups = {group.scope.scope_id: group for group in asyncio.run(session_groups_response(reloaded)).groups}
    records = {record.session_id: record for record in groups[scope_id].sessions}
    assert records[oldest].pinned is True

    unpinned = asyncio.run(pin_session(oldest, PinSessionRequest(pinned=False), context=context))
    records = {
        record.session_id: record
        for group in unpinned.groups if group.scope.scope_id == scope_id
        for record in group.sessions
    }
    assert records[oldest].pinned is False


def test_deleting_a_session_drops_its_pin_entry(tmp_path: Path) -> None:
    from lara_api.models.requests import PinSessionRequest
    from lara_api.routers.sessions import delete_session, pin_session

    context = ApiContext(workspace_root=str(tmp_path), state_path=str(tmp_path / "state.json"))
    session_id = SessionService(context.manager).create_session().session_id
    scope_id = f"project:{tmp_path.resolve()}"

    asyncio.run(pin_session(session_id, PinSessionRequest(pinned=True), context=context))
    assert context.project_state.pinned_session_ids(scope_id) == [session_id]

    deleted = delete_session(session_id, scope_id=scope_id, context=context)
    assert deleted.deleted is True
    assert context.project_state.pinned_session_ids(scope_id) == []


def test_pin_rejects_sessions_missing_from_the_scope(tmp_path: Path) -> None:
    from fastapi import HTTPException

    from lara_api.models.requests import PinSessionRequest
    from lara_api.routers.sessions import pin_session

    context = ApiContext(workspace_root=str(tmp_path), state_path=str(tmp_path / "state.json"))

    with pytest.raises(HTTPException) as captured:
        asyncio.run(pin_session("chat-ghost", PinSessionRequest(pinned=True), context=context))

    assert captured.value.status_code == 404
    assert context.project_state.pinned_session_ids(f"project:{tmp_path.resolve()}") == []


class _MissingExecutionRuntime:
    async def get_execution_handle(self, execution_id: str):
        raise KeyError(execution_id)


class _MissingExecutionLease:
    runtime = SimpleNamespace(
        runtime_service=SimpleNamespace(runtime=_MissingExecutionRuntime())
    )

    async def release(self) -> None:
        return None


def _create_stale_running_chat(project: Path) -> SessionManager:
    manager = SessionManager(RunConfig(workspace_root=str(project)))
    session = manager.create("chat", mode="chat")
    run = manager.start_case_run(session.session_id, "chat")
    run_metadata_path = Path(run.run_dir) / "run_metadata.json"
    run_metadata = read_json(run_metadata_path)
    started = datetime.now(timezone.utc) - timedelta(minutes=10)
    run_metadata["started_at"] = started.isoformat()
    run_metadata["runtime_execution_id"] = "execution-stale"
    write_json(run_metadata_path, run_metadata)
    return manager, session, run


@pytest.mark.asyncio
async def test_session_groups_finalize_stale_running_runs(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from lara_api.services.session_service import session_groups_response

    project = tmp_path / "project"
    project.mkdir()
    manager, session, run = _create_stale_running_chat(project)
    context = ApiContext(
        workspace_root=str(project),
        state_path=str(tmp_path / "state.json"),
        _config=RunConfig(workspace_root=str(project)),
    )
    async def _acquire_runtime(self, **_kwargs):
        return _MissingExecutionLease()

    monkeypatch.setattr(ApiContext, "acquire_runtime", _acquire_runtime)

    response = await session_groups_response(context)

    scope_id = f"project:{project.resolve()}"
    group = {group.scope.scope_id: group for group in response.groups}[scope_id]
    record = group.sessions[0]
    assert record.session_id == session.session_id
    assert record.last_case_run_status == "error"
    run_metadata = read_json(Path(run.run_dir) / "run_metadata.json")
    assert run_metadata["status"] == "error"
    assert run_metadata["finished_at"]
    assert manager.load(session.session_id).metadata["last_case_run_status"] == "error"


@pytest.mark.asyncio
async def test_session_groups_keep_live_running_sessions(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from lara_api.services.session_service import session_groups_response

    project = tmp_path / "project"
    project.mkdir()
    manager, session, run = _create_stale_running_chat(project)
    context = ApiContext(
        workspace_root=str(project),
        state_path=str(tmp_path / "state.json"),
        _config=RunConfig(workspace_root=str(project)),
    )
    coordinator = context.session_coordinator
    monkeypatch.setattr(
        coordinator, "find_case_run", AsyncMock(return_value=SimpleNamespace())
    )

    response = await session_groups_response(context)

    scope_id = f"project:{project.resolve()}"
    group = {group.scope.scope_id: group for group in response.groups}[scope_id]
    record = group.sessions[0]
    assert record.last_case_run_status == "running"
    run_metadata = read_json(Path(run.run_dir) / "run_metadata.json")
    assert run_metadata["status"] == "running"


def _create_titled_chat(workspace_root: Path, title: str) -> str:
    workspace_root.mkdir(parents=True, exist_ok=True)
    manager = SessionManager(
        RunConfig(
            workspace_root=str(workspace_root),
        )
    )
    ref = manager.create("chat", mode="chat")
    metadata_path = Path(ref.session_dir) / "metadata.json"
    metadata = read_json(metadata_path)
    metadata["title"] = title
    write_json(metadata_path, metadata)
    return ref.session_id


def test_history_receipts_restore_merged_fork_inputs_and_reply_attachments(tmp_path):
    from pygent.agent.pygent_v1.runtime.delivery_store import DeliveryStore, session_delivery_path
    from lara_api.services.session_service import attach_realtime_receipts

    sessions_root = tmp_path / "sessions"
    store = DeliveryStore(session_delivery_path(sessions_root))
    lane = "user:says"
    with store.transaction() as db:
        store.put(db, lane, "a", {"message": "First"})
        store.put(db, lane, "b", {"message": "Second", "attachments": ["input.md"]})
        store.set_receipt(db, lane, "a", {"mode": "interrupt", "reply_owner": "b"})
        store.set_receipt(db, lane, "b", {
            "mode": "interrupt",
            "reply_owner": "b",
            "reply": {"data": {"speak_args": {"text": "Answer", "attachments": ["report.md"]}}},
        })

    exchange_id = "realtime-exchange:b"
    history = [{
        "kind": "pygent.v1.realtime.continuation",
        "data": {"opening_exchange_ids": [exchange_id]},
    }]
    from contextlib import closing
    import sqlite3

    journal_path = tmp_path / "executions.sqlite3"
    with closing(sqlite3.connect(journal_path)) as db, db:
        db.execute("""CREATE TABLE executions (
            request_id TEXT, submitted_at_unix_ns INTEGER,
            updated_at_unix_ns INTEGER, status TEXT
        )""")
        db.execute("INSERT INTO executions VALUES (?, ?, ?, ?)", ("fork:b", 1_000_000, 3_000_000, "succeeded"))
    attach_realtime_receipts(sessions_root, "says", history, history_path=journal_path)
    assert history[0]["realtime_receipts"][exchange_id] == [
        {"input_id": "a", "text": "First", "attachments": []},
        {
            "input_id": "b", "text": "Second", "attachments": ["input.md"],
            "created_at": 1, "reply_at": 3,
            "reply": {"text": "Answer", "attachments": ["report.md"]},
        },
    ]
