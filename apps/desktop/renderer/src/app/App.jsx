import { SettingsPage as SettingsPanel } from "../features/settings/SettingsPage.jsx";
export { SettingsPanel };
import React, { createContext, lazy, memo, Suspense, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  ChevronDown,
  ChevronUp,
  Folder,
  FolderCode,
  FolderPlus,
  GitFork,
  ArrowDown,
  ArrowUp,
  ChevronRight,
  Check,
  CalendarClock,
  Copy,
  Download,
  FileDiff,
  Film,
  FileText,
  Image as ImageIcon,
  Music,
  Paperclip,
  PanelLeftClose,
  PanelLeftOpen,
  PanelRightClose,
  PanelRightOpen,
  Pause,
  Pin,
  Play,
  Plus,
  Search,
  Settings2,
  Square,
  Trash2,
  X,
} from "lucide-react";
import laraLogo from "../assets/lara-logo.png";

import { createApiClient } from "../shared/api/client.js";
import { attachmentDisplayName, attachmentMediaType, isDocumentAttachment, isUploadedAttachment } from "../shared/media/mediaTypes.js";
import { createSessionGroupSync } from "./sessionGroupSync.js";
import { createSessionTranscripts } from "./sessionTranscripts.js";
import {
  CONTEXT_SNAPSHOT_LIMIT,
  SESSION_HISTORY_LIMIT,
  TRACE_EVENT_LIMIT,
  createActiveSessionSync,
} from "./activeSessionSync.js";
import { loadWorkbenchPreferences, saveWorkbenchPreferences } from "./workbenchPreferences.js";
import { DEFAULT_PANEL_WIDTHS, PANEL_LIMITS, normalizePanelWidths, fitPanelWidths } from "./panelWidths.js";
import { projectPathKey } from "../features/projects/projectPaths.js";
import { useActivityFeed } from "../features/inspector/useActivityFeed.js";
import { isTelemetryEventKind } from "../features/inspector/eventKinds.js";
import { activityHeaderText, runTimingFields } from "./runTiming.js";
import { changeTypeBadge, changeTypeLabel, summarizeRunTurns, summarizeTurns, turnChangesForMessage } from "./fileChangesState.js";
import { dataTransferHasFiles, filesFromDataTransfer } from "./pasteFiles.js";
import {
  adaptLayoutToCompactViewport,
  COMPACT_LAYOUT_QUERY,
  createInitialLayoutState,
  toggleHistory,
  toggleTrace,
} from "./layoutState.js";
import ReactMarkdown, { defaultUrlTransform } from "react-markdown";
import { createPortal } from "react-dom";
import remarkGfmNoAutolink from "./remarkGfmNoAutolink.js";
import { MarkdownPre } from "./markdownCode.jsx";
import { copyContextValue, useCopiedFeedback } from "./clipboard.js";
import { toPngBlob } from "./imageBlob.js";
import {
  acknowledgeStoredSessionStatus,
  loadAcknowledgedSessionStatuses,
  sessionStatusIdentity,
  sessionStatusKind,
} from "./sessionStatusState.js";
import {
  countUnacknowledgedCompletedSessions,
  isUnacknowledgedCompletedSession,
  loadBadgeBaseline,
  seedBadgeBaseline,
  updateTaskbarBadge,
} from "./taskbarBadge.js";
import {
  displayRowsForView,
  createSpeechStream,
  extractSpeaksFromTurn,
  exchangeHistoryRows,
  mergeRealtimeTimeline,
  realtimeReplyRow,
  speechFromDelivery,
  isLaraSaysSession,
  LARA_SAYS_SESSION_MODE,
  loadViewMode,
  normalizeViewMode,
  storeViewMode,
} from "./realtimeView.js";

function deferredPanel(load, exportName) {
  const Component = lazy(() => load().then((module) => ({ default: module[exportName] })));
  return function DeferredPanel(props) {
    return <Suspense fallback={<div className="empty-state" role="status">正在加载…</div>}>
      <Component {...props} />
    </Suspense>;
  };
}

const FileExplorer = deferredPanel(() => import("../features/workspace/FileExplorer.jsx"), "FileExplorer");
const PowerShellPanel = deferredPanel(() => import("../features/workspace/PowerShellPanel.jsx"), "PowerShellPanel");
const ScheduledPage = deferredPanel(() => import("../features/automations/ScheduledPage.jsx"), "ScheduledPage");

const EMPTY_SETTINGS = {
  workspace_root: "",
  lara_root: "",
  agent: "default",
  model_configuration_status: "unconfigured",
  model_configuration_error: "model_configuration_required",
  connections: {},
  models: {},
  model_groups: {},
  default_model_group: "",
  retry: null,
  user_lara_root: "",
  max_steps: -1,
  context_window: null,
  context_compression_trigger_ratio: 0.9,
};

const TRACE_TABS = ["Overview", "Tools", "Changes", "Events", "Context", "Config"];
const INSPECTOR_LABELS = { Overview: "概览", Events: "事件", Context: "上下文", Tools: "工具", Changes: "文件活动", Config: "配置", Trace: "执行详情", Diffs: "文件改动", Files: "文件", PowerShell: "终端" };
const TOOL_ARGUMENT_PREVIEW_LIMIT = 4_000;
const TOOL_RESULT_PREVIEW_LIMIT = 6_000;
const TRACE_RENDER_LIMIT = 300;
const INITIAL_TRANSCRIPT_MESSAGE_LIMIT = 60;
// Infinite scroll: walking the transcript up into this band pulls the next
// older history page without a click.
const TRANSCRIPT_AUTO_LOAD_TOP_PX = 160;
// Re-attach replay catch-up: an event recorded within this window counts as
// live, and while catching up the view paints at most once per flush window.
const REPLAY_LIVE_THRESHOLD_MS = 15000;
const REPLAY_VIEW_FLUSH_MS = 1000;
const EMPTY_TRACE_WINDOW = { shown: 0, total: 0, truncated: false };

export function App() {
  const api = useMemo(() => createApiClient(), []);
  const workbenchRef = useRef(null);
  const [panelWidths, setPanelWidths] = useState(() => normalizePanelWidths(loadWorkbenchPreferences().panelWidths));
  const [workbenchWidth, setWorkbenchWidth] = useState(globalThis.window?.innerWidth || 1360);
  const [resizingPanel, setResizingPanel] = useState(false);
  useEffect(() => {
    const node = workbenchRef.current;
    const observer = new ResizeObserver(([entry]) => setWorkbenchWidth(entry.contentRect.width));
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    if (!resizingPanel) saveWorkbenchPreferences({ panelWidths });
  }, [panelWidths, resizingPanel]);
  const [layout, setLayout] = useState(() => {
    const compact = compactLayoutMatches();
    const saved = loadWorkbenchPreferences().layout;
    const initial = createInitialLayoutState({ compact });
    return { ...initial, ...(!compact && saved && typeof saved.historyCollapsed === "boolean" && typeof saved.traceCollapsed === "boolean" ? saved : {}), compact };
  });
  const [settings, setSettings] = useState(EMPTY_SETTINGS);
  const [pendingNewModelGroup, setPendingNewModelGroup] = useState("");
  const [pendingNewModelKey, setPendingNewModelKey] = useState("");
  const [pendingNewSessionScope, setPendingNewSessionScope] = useState("");
  useEffect(() => {
    setPendingNewModelGroup((current) => current && settings.model_groups?.[current]
      ? current
      : settings.default_model_group || "");
  }, [settings.default_model_group, settings.model_groups]);
  // A settings save can remove or rename the pending model key; the pending
  // selection must not survive as a create-time key the backend would reject.
  useEffect(() => {
    const group = pendingNewModelGroup || settings.default_model_group || "";
    setPendingNewModelKey((current) => current && (settings.model_groups?.[group]?.models || []).includes(current) ? current : "");
  }, [pendingNewModelGroup, settings.default_model_group, settings.model_groups]);
  useEffect(() => {
    if (!layout.compact) saveWorkbenchPreferences({ layout: { historyCollapsed: layout.historyCollapsed, traceCollapsed: layout.traceCollapsed } });
  }, [layout]);
  const [projects, setProjects] = useState([]);
  const [sessionGroups, setSessionGroups] = useState([]);
  const sessionGroupSync = useMemo(() => createSessionGroupSync(api, (groups) => {
    setSessionGroups((current) => JSON.stringify(current) === JSON.stringify(groups) ? current : groups);
  }), [api]);
  useEffect(() => sessionGroupSync.start({ window, document }), [sessionGroupSync]);
  const [activeScopeId, setActiveScopeId] = useState("");
  const [activeSession, setActiveSession] = useState(null);
  const transcripts = useMemo(() => createSessionTranscripts(), []);
  // Paging state for the active transcript: how many older rows are not
  // loaded yet and whether a page fetch is in flight.
  const [historyEarlier, setHistoryEarlier] = useState({ remaining: 0, loading: false });
  const [activityCollapseToken, setActivityCollapseToken] = useState(0);
  const [pendingSteerings, setPendingSteerings] = useState({});
  const [realtimeInputs, setRealtimeInputs] = useState([]);
  const [saysDetailsOpen, setSaysDetailsOpen] = useState(false);
  const [traceEvents, setTraceEvents] = useState([]);
  const [traceWindow, setTraceWindow] = useState(EMPTY_TRACE_WINDOW);
  const [liveEvents, setLiveEvents] = useState([]);
  const [contextSnapshots, setContextSnapshots] = useState([]);
  // Per-turn file change summaries for the active session, plus the diff a
  // chat overview row asked the inspector to open (token re-triggers it).
  const [fileChanges, setFileChanges] = useState([]);
  const [diffFocus, setDiffFocus] = useState(null);
  const [status, setStatus] = useState("Loading");
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [runningSessionIds, setRunningSessionIds] = useState({});
  const [steeringSessionIds, setSteeringSessionIds] = useState({});
  // Live context size per session, keyed by session id: one stream event per
  // completed model call keeps the composer gauge moving during a run. A new
  // turn's started event drops the previous entry so the gauge falls back to
  // the persisted session record until the first call reports.
  const [liveContextUsage, setLiveContextUsage] = useState({});
  const [approvals, setApprovals] = useState([]);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [savingSettings, setSavingSettings] = useState(false);
  const settingsSaveBusyRef = useRef(false);
  const [activeView, setActiveView] = useState("chat");
  const [automations, setAutomations] = useState([]);
  const projectChooserBusyRef = useRef(false);
  const activeSessionIdRef = useRef("");
  const runningSessionIdsRef = useRef({});
  // Session records cached for the instant preview a session switch paints
  // before its detail fetch resolves; the transcripts live in the store.
  const sessionPreviewCacheRef = useRef(new Map());
  // Raw checkpoint rows paged in per session, so tail rebuilds (session
  // switch, freshness poll, turn completion) never truncate loaded history.
  const sessionHistoryRef = useRef(new Map());
  // Re-entry guard for history page fetches: the scroll-up trigger can fire
  // several times while one page request is still in flight.
  const historyPageLoadingRef = useRef(false);
  // Composer text keyed per session (or per scope for a pending new chat). A
  // ref keeps keystrokes from re-rendering the whole App, while ChatPane —
  // which remounts on every session switch — re-reads it on mount.
  const composerDraftsRef = useRef(new Map());
  const deliveryRetries = useRef(new Map());
  const sessionLiveEventsRef = useRef(new Map());
  const activeExecutionsRef = useRef(new Map());
  const sessionLoadTokenRef = useRef(0);
  const resumeSessionRef = useRef(null);
  const traceLoadTokenRef = useRef(0);
  const activeSessionSignatureRef = useRef("");
  const traceEventsSignatureRef = useRef("");
  const contextSnapshotsSignatureRef = useRef("");
  const messagesHistorySignatureRef = useRef("");
  const traceCollapsedRef = useRef(layout.traceCollapsed);
  const prevTraceCollapsedRef = useRef(layout.traceCollapsed);

  const activeSessionId = activeSession?.session_id || "";
  const readActiveMessages = useCallback(() => transcripts.messages(activeSessionId), [transcripts, activeSessionId]);
  const transcript = useSyncExternalStore(transcripts.subscribe, readActiveMessages, readActiveMessages);
  const isSays = isLaraSaysSession(activeSession);
  const messages = useMemo(
    () => isSays ? mergeRealtimeTimeline(transcript, realtimeInputs) : transcript,
    [isSays, transcript, realtimeInputs],
  );
  const traceCollapsed = isSays ? !saysDetailsOpen : layout.traceCollapsed;

  useEffect(() => {
    traceCollapsedRef.current = traceCollapsed;
  }, [traceCollapsed]);
  const running = Boolean(activeSessionId && runningSessionIds[activeSessionId]);
  const activeSessionListRecord = useMemo(
    () => flattenSessionGroups(sessionGroups).find((session) => session.session_id === activeSessionId) || null,
    [sessionGroups, activeSessionId],
  );
  // The dedicated "Lara说" session lives outside every sidebar list: it is
  // split out once and rendered as its own fixed entry above 最近对话.
  const { generalGroups, laraSaysSessions } = useMemo(
    () => splitLaraSaysSession(sessionGroups),
    [sessionGroups],
  );
  const laraSays = useMemo(
    () => laraSaysSessions.find((item) => item.scope?.scope_id === activeScopeId) || laraSaysSessions[0] || null,
    [laraSaysSessions, activeScopeId],
  );
  const visibleSessionGroups = useMemo(
    () => applyRunningSessionStatus(generalGroups, runningSessionIds),
    [generalGroups, runningSessionIds],
  );
  const visibleTraceEvents = useMemo(() => [...traceEvents, ...liveEvents], [traceEvents, liveEvents]);
  // Session-wide tool and file history comes from the append-only session
  // logs and keeps following them while the turn runs; the live stream only
  // overlays the calls still in flight, which the feed has not recorded yet.
  const activityFeed = useActivityFeed({ api, sessionId: activeSessionId, scopeId: activeSession?.scope_id, running });
  const visibleActivityEvents = useMemo(
    () => dedupeTraceEvents([...activityFeed.events, ...liveEvents]),
    [activityFeed.events, liveEvents],
  );

  useEffect(() => {
    activeSessionIdRef.current = activeSessionId;
  }, [activeSessionId]);
  const [speakUnread, setSpeakUnread] = useState({});
  const speakUnreadTotal = useMemo(
    () => Object.values(speakUnread).reduce((sum, item) => sum + (Number(item) || 0), 0),
    [speakUnread],
  );
  const laraSaysUnread = laraSays ? (speakUnread[laraSays.session.session_id] || 0) : 0;

  useEffect(() => {
    const matchMedia = globalThis.window?.matchMedia?.bind(globalThis.window);
    if (!matchMedia) {
      return undefined;
    }
    const compactLayout = matchMedia(COMPACT_LAYOUT_QUERY);
    const syncCompactLayout = (event) => {
      setLayout((current) => {
        const saved = loadWorkbenchPreferences().layout;
        const restored = !event.matches && current.compact && saved && typeof saved.historyCollapsed === "boolean" && typeof saved.traceCollapsed === "boolean"
          ? saved : current;
        return { ...adaptLayoutToCompactViewport(restored, event.matches), compact: event.matches };
      });
    };
    syncCompactLayout(compactLayout);
    compactLayout.addEventListener("change", syncCompactLayout);
    return () => compactLayout.removeEventListener("change", syncCompactLayout);
  }, []);

  const setSessionRunning = useCallback((sessionId, isRunning) => {
    if (!sessionId) {
      return;
    }
    const next = isRunning
      ? { ...runningSessionIdsRef.current, [sessionId]: true }
      : omitKey(runningSessionIdsRef.current, sessionId);
    runningSessionIdsRef.current = next;
    setRunningSessionIds(next);
  }, []);

  // The run trace is the raw-event window of one turn; the session-wide
  // activity feed is owned by useActivityFeed and follows the session logs.
  const loadTrace = useCallback(
    async (session, token = traceLoadTokenRef.current) => {
      if (!session?.session_id) {
        return;
      }
      const runId = session.last_case_run_id || "";
      const traceResponse = runId
        ? await api
          .getTraceEvents(session.session_id, runId, {
            scopeId: session.scope_id,
            eventLimit: TRACE_EVENT_LIMIT,
            // Collapsed panel skips the snapshot payloads entirely: every
            // journal snapshot row carries a full request context.
            contextSnapshotLimit: traceCollapsedRef.current ? 0 : CONTEXT_SNAPSHOT_LIMIT,
          })
          .catch((err) => {
            // A turn that just started has no run directory yet; the periodic
            // refresh retries, so a missing trace is not a user-facing error.
            if (err?.status === 404) {
              return null;
            }
            throw err;
          })
        : null;
      if (token !== traceLoadTokenRef.current) {
        return;
      }
      if (traceResponse) {
        setTraceEvents(traceResponse.events || []);
        setContextSnapshots((current) => mergeContextSnapshots(traceResponse.context_snapshots || [], current));
        setTraceWindow({
          shown: (traceResponse.events || []).length,
          total: traceResponse.events_total || 0,
          truncated: Boolean(traceResponse.events_truncated),
        });
      } else {
        // The run window is unknown while a turn is starting (404) or the
        // session has no run at all; the session-wide activity feed still
        // shows the full tool history either way.
        setTraceEvents([]);
        setTraceWindow(EMPTY_TRACE_WINDOW);
        setContextSnapshots([]);
      }
    },
    [api],
  );

  // A collapsed-panel load skips context snapshots; expanding refetches them
  // for the open session.
  useEffect(() => {
    const wasCollapsed = prevTraceCollapsedRef.current;
    prevTraceCollapsedRef.current = traceCollapsed;
    if (!wasCollapsed || traceCollapsed || !activeSession?.session_id) {
      return;
    }
    void loadTrace(activeSession, traceLoadTokenRef.current);
  }, [activeSession, traceCollapsed, loadTrace]);

  const loadFileChanges = useCallback(
    async (sessionId) => {
      if (!sessionId) {
        return;
      }
      try {
        const response = await api.getFileChanges(sessionId, { scopeId: activeSession?.scope_id });
        // Ignore a response for a session the user already left.
        if (activeSessionIdRef.current === sessionId) {
          setFileChanges(response.turns || []);
        }
      } catch {
        // Summaries are additive UI: a failed poll keeps the last state and
        // the next tick retries, so no user-facing error is warranted.
      }
    },
    [api, activeSession?.scope_id],
  );

  // Load the summaries on session switch; while the session runs, poll so
  // the live strip counts file changes as deferred diff batches land, and
  // catch up once more after the turn ends (the final batches can trail the
  // terminal event slightly).
  useEffect(() => {
    if (!activeSessionId) {
      setFileChanges([]);
      return undefined;
    }
    setFileChanges([]);
    void loadFileChanges(activeSessionId);
    if (!running) {
      return undefined;
    }
    const timer = window.setInterval(() => loadFileChanges(activeSessionId), 2000);
    return () => window.clearInterval(timer);
  }, [activeSessionId, running, loadFileChanges]);

  useEffect(() => {
    if (running || !activeSessionId) {
      return;
    }
    // The transition running -> finished lands here with the summaries the
    // interval already refreshed; one delayed fetch absorbs late diff writes.
    const timer = window.setTimeout(() => loadFileChanges(activeSessionId), 2500);
    return () => window.clearTimeout(timer);
  }, [running, activeSessionId, loadFileChanges]);

  // A chat overview row asks the inspector to show one patch: focus it and
  // make sure the right panel is visible.
  const openFileChange = useCallback(
    (diffId) => {
      if (!diffId) {
        return;
      }
      setDiffFocus({ diffId, token: Date.now() });
      if (isSays) {
        setSaysDetailsOpen(true);
        return;
      }
      setLayout((current) => (current.traceCollapsed
        ? toggleTrace(current, { compact: current.compact })
        : current));
    },
    [isSays],
  );

  const loadSession = useCallback(
    async (sessionId, previewSession = null, { resumeExecution = true } = {}) => {
      const loadStartedAt = globalThis.performance?.now?.() ?? Date.now();
      const sessionToken = sessionLoadTokenRef.current + 1;
      sessionLoadTokenRef.current = sessionToken;
      traceLoadTokenRef.current += 1;
      const traceToken = traceLoadTokenRef.current;
      const visiblePreviewSession = previewSession || sessionPreviewCacheRef.current.get(sessionId) || null;
      if (visiblePreviewSession) {
        activeSessionIdRef.current = visiblePreviewSession.session_id || sessionId;
        setActiveSession(visiblePreviewSession);
      }
      setStatus("Loading");
      setNotice("");
      const previewLiveEvents = sessionLiveEventsRef.current.get(sessionId) || [];
      setTraceEvents([]);
      setTraceWindow(EMPTY_TRACE_WINDOW);
      setLiveEvents(previewLiveEvents);
      setContextSnapshots([]);
      let detail;
      try {
        detail = await api.getSession(sessionId, {
          scopeId: previewSession?.scope_id,
          historyLimit: SESSION_HISTORY_LIMIT,
        });
      } catch (err) {
        if (sessionToken !== sessionLoadTokenRef.current) {
          return;
        }
        if (err?.status !== 404) {
          throw err;
        }
        activeSessionIdRef.current = "";
        sessionHistoryRef.current.delete(sessionId);
        setActiveSession(null);
        setHistoryEarlier({ remaining: 0, loading: false });
        setTraceEvents([]);
        setTraceWindow(EMPTY_TRACE_WINDOW);
        setLiveEvents([]);
        setContextSnapshots([]);
        setNotice("当前项目中找不到此对话，请选择其他对话或新建一个。");
        setStatus("Ready");
        return;
      }
      if (sessionToken !== sessionLoadTokenRef.current) {
        return;
      }
      // The detail carries only the tail history page; rows paged in earlier
      // stay below it so a reloaded transcript keeps everything the user
      // already walked back through.
      const storedHistory = sessionHistoryRef.current.get(sessionId);
      const historyRows = mergeHistoryRows(storedHistory?.rows, detail.history || []);
      const historyBeforeCount = storedHistory
        ? storedHistory.beforeCount
        : Number(detail.history_before_count || 0);
      rememberSessionHistory(sessionHistoryRef.current, sessionId, {
        rows: historyRows,
        beforeCount: historyBeforeCount,
      });
      const nextMessages = historyToMessages(historyRows);
      if (sessionToken !== sessionLoadTokenRef.current) {
        return;
      }
      setHistoryEarlier({ remaining: historyBeforeCount, loading: false });
      activeSessionIdRef.current = detail.session.session_id || sessionId;
      const loadedSession = sessionFromDetail(detail);
      setActiveSession(loadedSession);
      // The follow loop measures convergence against what the view actually
      // rendered; a fresh load is the new baseline (and cancels its own
      // racing background attempt).
      activeSessionSync.observeDetail(detail);
      transcripts.setHistory(sessionId, nextMessages);
      if (isLaraSaysSession(loadedSession) && !runningSessionIdsRef.current[sessionId]) {
        transcripts.clearLive(sessionId);
      }
      const resolvedMessages = transcripts.messages(sessionId);
      setPendingSteerings((items) => reconcilePendingSteerings(items, sessionId, resolvedMessages));
      // The collapse token folds a freshly rendered historical view; a session
      // whose live transcript is still shown (kept after an interrupt) keeps
      // its expansion state instead.
      if (!transcripts.hasLive(sessionId)) {
        setActivityCollapseToken((value) => value + 1);
      }
      rememberSessionEntry(sessionPreviewCacheRef.current, sessionId, loadedSession, 5);
      setStatus(runningSessionIdsRef.current[sessionId] ? "Running" : "Ready");
      if (resumeExecution && detail.runtime_execution_id && !runningSessionIdsRef.current[sessionId]) {
        resumeSessionRef.current?.(detail);
      }
      window.setTimeout(() => {
        loadTrace(loadedSession, traceToken).catch((err) => {
          if (traceToken === traceLoadTokenRef.current) {
            setError(readableError(err));
          }
        });
      }, 0);
      logSessionSwitchPerformance({
        sessionId,
        startedAt: loadStartedAt,
        historyCount: resolvedMessages.length,
        historyTotal: detail.history_total ?? resolvedMessages.length,
      });
    },
    [api, loadTrace, transcripts],
  );

  const handleLoadEarlierMessages = useCallback(
    async () => {
      const sessionId = activeSessionIdRef.current;
      const storedHistory = sessionId ? sessionHistoryRef.current.get(sessionId) : undefined;
      const firstSequence = Number(storedHistory?.rows?.[0]?.checkpoint_sequence);
      if (
        historyPageLoadingRef.current
        || !sessionId
        || !Array.isArray(storedHistory?.rows)
        || storedHistory.rows.length === 0
        || !storedHistory.beforeCount
        || !Number.isFinite(firstSequence)
        || firstSequence <= 1
      ) {
        return;
      }
      historyPageLoadingRef.current = true;
      setHistoryEarlier((current) => ({ ...current, loading: true }));
      try {
        const detail = await api.getSession(sessionId, {
          scopeId: activeSession?.scope_id,
          historyLimit: SESSION_HISTORY_LIMIT,
          historyBeforeSequence: firstSequence,
        });
        const historyRows = mergeHistoryRows(storedHistory.rows, detail.history || []);
        const remaining = Number(detail.history_before_count || 0);
        rememberSessionHistory(sessionHistoryRef.current, sessionId, {
          rows: historyRows,
          beforeCount: remaining,
        });
        if (activeSessionIdRef.current !== sessionId) {
          return;
        }
        // A live transcript this client still owns keeps painting; the rows
        // land behind it for the next rebuild.
        transcripts.setHistory(sessionId, historyToMessages(historyRows));
        setHistoryEarlier({ remaining, loading: false });
      } catch (err) {
        if (activeSessionIdRef.current === sessionId) {
          setError(readableError(err));
        }
      } finally {
        historyPageLoadingRef.current = false;
        // The flag is App-global: clear it even when the fetch's session is
        // no longer active, and only that session writes back its remaining.
        setHistoryEarlier((current) => (current.loading ? { ...current, loading: false } : current));
      }
    },
    [api, activeSession?.scope_id, transcripts],
  );

  const refreshWorkbench = useCallback(
    async ({ selectSessionId, selectFirst = false, preserveSessionId = "", resumeExecution = true } = {}) => {
      setError("");
      const [nextSettings, nextProjects, nextSessionGroups] = await Promise.all([
        api.getSettings(),
        api.listProjects(),
        sessionGroupSync.refresh(),
      ]);
      const groups = nextSessionGroups.groups || [];
      const sessionList = flattenSessionGroups(groups);
      const activeScopeId = nextSessionGroups.active_scope_id || scopeIdFromWorkspace(nextSettings.workspace_root);
      setSettings(nextSettings);
      setProjects(nextProjects.projects || []);
      const targetSessionId =
        selectSessionId ||
        (selectFirst ? firstSessionIdInScope(groups, activeScopeId) : preserveSessionId);
      const targetSession = sessionList.find((session) => session.session_id === targetSessionId);
      setActiveScopeId(targetSession?.scope_id || activeScopeId);
      if (targetSessionId && targetSession) {
        await loadSession(targetSessionId, targetSession, { resumeExecution });
      } else {
        sessionLoadTokenRef.current += 1;
        traceLoadTokenRef.current += 1;
        activeSessionIdRef.current = "";
        setActiveSession(null);
        setHistoryEarlier({ remaining: 0, loading: false });
        setTraceEvents([]);
        setTraceWindow(EMPTY_TRACE_WINDOW);
        setLiveEvents([]);
        setContextSnapshots([]);
      }
      if (!runningSessionIdsRef.current[activeSessionIdRef.current]) setStatus("Ready");
    },
    [api, loadSession, sessionGroupSync],
  );

  useEffect(() => {
    let cancelled = false;
    setStatus("Connecting");
    initializeWorkbench(() => {
      if (cancelled) {
        return undefined;
      }
      return refreshWorkbench({ selectFirst: true });
    }).catch((err) => {
      if (!cancelled) {
        setStatus("Offline");
        setError(readableError(err));
      }
    });
    return () => {
      cancelled = true;
    };
  }, [refreshWorkbench]);

  const handleCreateSession = useCallback(async (scope = null) => {
    try {
      setError("");
      setNotice("");
      const targetWorkspace = scope?.workspace_root || "";
      if (targetWorkspace && projectPathKey(targetWorkspace) !== projectPathKey(settings.workspace_root)) {
        setStatus("Opening project");
        await api.updateSettings({ workspaceRoot: targetWorkspace, agent: "" });
      }
      // Enter the empty new-chat state instead of creating a session up front:
      // the composer shows the model-group selector there, and the first
      // message creates the session with the chosen group.
      setPendingNewSessionScope(scope?.scope_id === "conversation" ? "conversation" : "");
      // Show the empty composer before the sidebar refresh resolves: the
      // groups read can stall behind a running turn, and awaiting it first
      // made new chats feel slow to appear.
      sessionLoadTokenRef.current += 1;
      traceLoadTokenRef.current += 1;
      activeSessionIdRef.current = "";
      // A new chat that failed before naming its session left its transcript
      // under the empty key; the next new chat starts clean.
      transcripts.clearLive("");
      setActiveSession(null);
      setHistoryEarlier({ remaining: 0, loading: false });
      setTraceEvents([]);
      setTraceWindow(EMPTY_TRACE_WINDOW);
      setLiveEvents([]);
      setContextSnapshots([]);
      setStatus("Ready");
      setNotice("已进入新建会话：选择模型组后，发送第一条消息即创建会话。");
      await refreshWorkbench({ preserveSessionId: "" });
    } catch (err) {
      setError(readableError(err));
    }
  }, [api, refreshWorkbench, settings.workspace_root, transcripts]);

  const handleDeleteSession = useCallback(
    async (sessionId, scope) => {
      try {
        setError("");
        if (scope?.workspace_root && scope.workspace_root !== settings.workspace_root) {
          await api.updateSettings({ workspaceRoot: scope.workspace_root });
        }
        await api.deleteSession(sessionId, { scopeId: scope?.scope_id });
        transcripts.delete(sessionId);
        sessionPreviewCacheRef.current.delete(sessionId);
        sessionHistoryRef.current.delete(sessionId);
        sessionLiveEventsRef.current.delete(sessionId);
        composerDraftsRef.current.delete(sessionId);
        await refreshWorkbench({ selectFirst: true });
        setNotice("Session deleted");
      } catch (err) {
        setError(readableError(err));
      }
    },
    [api, refreshWorkbench, settings.workspace_root, transcripts],
  );

  const handleForkSession = useCallback(
    async (sessionId, scope, atSequence) => {
      try {
        setError("");
        setNotice("");
        const forked = await api.forkSession(sessionId, {
          scopeId: scope?.scope_id,
          atSequence,
        });
        if (scope?.workspace_root && scope.workspace_root !== settings.workspace_root) {
          await api.updateSettings({ workspaceRoot: scope.workspace_root });
        }
        await refreshWorkbench({ selectSessionId: forked.session_id });
        setNotice("Session forked");
      } catch (err) {
        setError(readableError(err));
      }
    },
    [api, refreshWorkbench, settings.workspace_root],
  );

  const handleDeleteProject = useCallback(async (scope) => {
    if (!scope?.scope_id) return;
    try {
      setError("");
      setNotice("");
      if (scope.scope_id === scopeIdFromWorkspace(settings.workspace_root)) {
        const fallback = projects.find(
          (project) => projectPathKey(project.workspace_root) !== projectPathKey(scope.workspace_root),
        );
        if (!fallback) {
          throw new Error("Open another project before removing this one.");
        }
        setStatus("Opening project");
        await api.updateSettings({ workspaceRoot: fallback.workspace_root, agent: "" });
      }
      await api.removeProject(scope.scope_id);
      await refreshWorkbench({ selectFirst: true });
      setNotice("Project removed from sidebar");
    } catch (err) {
      setError(readableError(err));
    }
  }, [api, projects, refreshWorkbench, settings.workspace_root]);

  const handleReorderProjects = useCallback(async (orderedScopeIds) => {
    setSessionGroups((current) => {
      const byScopeId = new Map(current.map((group) => [group.scope?.scope_id, group]));
      const next = orderedScopeIds.map((scopeId) => byScopeId.get(scopeId)).filter(Boolean);
      for (const group of current) {
        if (!orderedScopeIds.includes(group.scope?.scope_id)) next.push(group);
      }
      return next;
    });
    try {
      await api.updateProjectOrder(orderedScopeIds);
    } catch (err) {
      setError(readableError(err));
      sessionGroupSync.refresh().catch(() => {});
    }
  }, [api, sessionGroupSync]);

  const handleReorderSessions = useCallback(async (scopeId, orderedSessionIds) => {
    setSessionGroups((current) => current.map((group) => {
      if (group.scope?.scope_id !== scopeId) return group;
      const sessions = group.sessions || [];
      const byId = new Map(sessions.map((session) => [session.session_id, session]));
      const next = orderedSessionIds.map((id) => byId.get(id)).filter(Boolean);
      for (const session of sessions) {
        if (!orderedSessionIds.includes(session.session_id)) next.push(session);
      }
      return { ...group, sessions: next };
    }));
    try {
      await api.updateSessionOrder(scopeId, orderedSessionIds);
    } catch (err) {
      setError(readableError(err));
      sessionGroupSync.refresh().catch(() => {});
    }
  }, [api, sessionGroupSync]);

  const handleToggleSessionPin = useCallback(async (session, scope, pinned) => {
    const scopeId = scope?.scope_id || "";
    setSessionGroups((current) => current.map((group) => (
      group.scope?.scope_id !== scopeId ? group : {
        ...group,
        sessions: (group.sessions || []).map((item) => (
          item.session_id === session.session_id ? { ...item, pinned } : item
        )),
      }
    )));
    try {
      await api.updateSessionPin(session.session_id, { pinned, scopeId });
    } catch (err) {
      setError(readableError(err));
      sessionGroupSync.refresh().catch(() => {});
    }
  }, [api, sessionGroupSync]);

  const refreshAutomations = useCallback(async () => {
    try {
      const result = await api.listScheduledTasks();
      const next = result.tasks || [];
      setAutomations((current) => JSON.stringify(current) === JSON.stringify(next) ? current : next);
    } catch {
      // The sidebar keeps the last known list; the scheduled view surfaces errors.
    }
  }, [api]);
  useEffect(() => { refreshAutomations(); }, [refreshAutomations, activeView]);
  useEffect(() => {
    const timer = setInterval(() => refreshAutomations(), 60000);
    return () => clearInterval(timer);
  }, [refreshAutomations]);

  const handleToggleAutomation = useCallback(async (item) => {
    try {
      // Control submissions take effect on the daemon's next poll.
      if (item.status === "approved") await api.controlScheduledTask(item.id, "pause");
      else if (item.status === "paused") await api.controlScheduledTask(item.id, "resume");
      await refreshAutomations();
    } catch (err) {
      setError(readableError(err));
    }
  }, [api, refreshAutomations]);

  const handleSelectSession = useCallback(
    async (session, scope) => {
      setActiveView("chat");
      const sessionId = typeof session === "string" ? session : session?.session_id;
      if (!sessionId) {
        return;
      }
      try {
        setError("");
        if (scope?.workspace_root && scope.workspace_root !== settings.workspace_root) {
          await api.updateSettings({ workspaceRoot: scope.workspace_root });
          await refreshWorkbench({ selectSessionId: sessionId });
          return;
        }
        await loadSession(sessionId, typeof session === "string" ? null : session);
      } catch (err) {
        setError(readableError(err));
      }
    },
    [api, loadSession, refreshWorkbench, settings.workspace_root],
  );

  // Opening the dedicated entry selects the lara-says session, creating it on
  // first use; arriving on the front view starts with a clean unread slate.
  // The in-flight guard keeps rapid re-clicks from minting duplicate sessions
  // while the groups poll has not caught up with the creation yet.
  const laraSaysCreatingRef = useRef(false);
  const handleOpenLaraSays = useCallback(
    async () => {
      if (laraSaysCreatingRef.current) {
        return;
      }
      if (laraSays) {
        await handleSelectSession(laraSays.session, laraSays.scope);
        const sessionId = laraSays.session.session_id;
        if (sessionId && loadViewMode(sessionId) === "front") {
          setSpeakUnread((items) => ({ ...items, [sessionId]: 0 }));
        }
        return;
      }
      laraSaysCreatingRef.current = true;
      try {
        const created = await api.createSession({ mode: LARA_SAYS_SESSION_MODE });
        await sessionGroupSync.refresh();
        await handleSelectSession(created, null);
      } catch (err) {
        setError(readableError(err));
      } finally {
        laraSaysCreatingRef.current = false;
      }
    },
    [api, handleSelectSession, laraSays, sessionGroupSync],
  );

  const handleSendMessage = useCallback(
    async (message, recovery = null, attachments = [], { resume = false } = {}) => {
      const initialSessionId = recovery?.session.session_id || activeSessionIdRef.current;
      if ((!recovery && !message.trim() && !attachments.length && !resume) || (initialSessionId && runningSessionIdsRef.current[initialSessionId])) {
        return;
      }
      if (initialSessionId) {
        setSessionRunning(initialSessionId, true);
      }
      setStatus(recovery ? "Reconnecting" : "Running");
      setError("");
      setNotice("");
      setTraceEvents([]);
      setTraceWindow(EMPTY_TRACE_WINDOW);
      setLiveEvents([]);
      if (!initialSessionId) {
        setContextSnapshots([]);
      }
      const assistantId = `assistant-${Date.now()}`;
      let streamSessionId = initialSessionId || null;
      // The transcript keys on the session; a new chat streams under the
      // empty key until pygent.v1.chat.started names its session.
      const streamKey = () => streamSessionId || "";
      let streamEvents = [];
      const streamScopeId = recovery?.session.scope_id || activeSession?.scope_id || pendingNewSessionScope || undefined;
      const startedWithoutSession = !streamSessionId;
      // Creating the session takes a round trip; if the user navigates before
      // the started event arrives, that session must not pull the view back.
      const initialLoadToken = sessionLoadTokenRef.current;
      let finalStatus = "Ready";
      let streamError = "";
      // Track the active assistant message id to support split-on-steering.
      let activeAssistantId = assistantId;

      // A stream that has not bound a session yet belongs to the new-chat view
      // it started in; after lara.chat.started only that session follows it.
      const isStreamSessionVisible = () => {
        const currentSessionId = activeSessionIdRef.current;
        return streamSessionId
          ? currentSessionId === streamSessionId
          : startedWithoutSession && !currentSessionId;
      };

      // Re-attaching to a running execution replays its journal from the
      // start (no attach cursor yet — see the comment at the streamChat call
      // below). Replayed events still project into the transcript at once,
      // but subscribers only hear about it on the slow flush cadence, so the
      // backlog does not re-stream through the view.
      let replayCatchup = Boolean(recovery);
      let replayFlushTimer = null;
      const flushReplayView = () => {
        replayFlushTimer = null;
        transcripts.notify();
        if (isStreamSessionVisible()) {
          setLiveEvents(streamEvents);
        }
      };
      const scheduleReplayViewFlush = () => {
        if (replayFlushTimer !== null) {
          return;
        }
        replayFlushTimer = globalThis.setTimeout(flushReplayView, REPLAY_VIEW_FLUSH_MS);
      };
      const endReplayCatchup = () => {
        const wasReplaying = replayCatchup;
        replayCatchup = false;
        if (replayFlushTimer !== null) {
          globalThis.clearTimeout(replayFlushTimer);
          replayFlushTimer = null;
        }
        return wasReplaying;
      };

      const updateLiveMessages = (updater) => {
        const next = transcripts.updateLive(streamKey(), updater, { silent: replayCatchup });
        if (replayCatchup) {
          scheduleReplayViewFlush();
        }
        return next;
      };

      const readSpeech = streamScopeId === LARA_SAYS_SESSION_MODE ? createSpeechStream() : null;
      const withSpeechPreview = (items, text) => text === undefined ? items : items.map((item) =>
        item.id === activeAssistantId && (item.speechPreview || "") !== text
          ? { ...item, speechPreview: text }
          : item);
      let speechPreview = "";
      const updateSpeechPreview = (text) => {
        if (text === undefined || text === speechPreview) return;
        speechPreview = text;
        updateLiveMessages((items) => withSpeechPreview(items, text));
      };

      // Stream deltas arrive in bursts faster than frames: buffer them and
      // apply once per animation frame so the transcript renders at display
      // cadence instead of once per SSE event.
      let pendingDeltaEvents = [];
      let deltaFlushQueued = false;
      const flushDeltaEvents = () => {
        deltaFlushQueued = false;
        if (!pendingDeltaEvents.length) {
          return;
        }
        const events = pendingDeltaEvents;
        pendingDeltaEvents = [];
        let nextSpeech;
        for (const event of events) {
          if (event.kind === "model.tool_call.delta") nextSpeech = readSpeech?.(event);
          else projectLiveExecutionEvent(updateLiveMessages, activeAssistantId, event);
        }
        updateSpeechPreview(nextSpeech);
      };
      const scheduleDeltaFlush = () => {
        if (deltaFlushQueued) {
          return;
        }
        deltaFlushQueued = true;
        requestAnimationFrame(flushDeltaEvents);
      };

      try {
        // Building the recovery transcript validates the API's history
        // boundary; a mismatch must surface through the shared catch below so
        // the session is not left flagged running with an unhandled rejection.
        const nextMessages = recovery ? messagesForRecovery(recovery, assistantId) : [
          ...transcripts.messages(streamKey()),
          // A resume carries no user input: the transcript shows only the
          // system reminder line before the assistant turn continues.
          ...(resume ? [{ id: `resume-${Date.now()}`, role: "resume" }] : [{
            id: `${assistantId}-user`,
            role: "user",
            content: message,
            createdAt: Date.now(),
            attachments: attachments.length ? attachments : undefined,
          }]),
          {
            id: assistantId,
            role: "assistant",
            content: "",
            status: "running",
            startedAt: Date.now(),
            endedAt: null,
            sections: [],
          },
        ];
        if (initialSessionId) {
          rememberSessionEntry(sessionLiveEventsRef.current, initialSessionId, streamEvents);
        }
        transcripts.setLive(streamKey(), nextMessages);

        // Recovery attaches without afterSequence, and pygent then subscribes
        // from the execution's first event: the whole journal streams back
        // before the live tail. The replay-catchup mode around
        // updateLiveMessages only hides the re-streaming visuals; the
        // transfer and projection cost remains. If that cost matters, the
        // fix is a protocol change: an attach cursor (last-seen sequence or
        // turn-start marker) honored by the server and sent by this client.
        await api.streamChat(
          {
            message,
            executionId: recovery?.runtime_execution_id,
            sessionId: streamSessionId,
            caseId: "chat",
            modelGroupName: pendingNewModelGroup || settings.default_model_group || undefined,
            selectedModelKey: pendingNewModelKey || undefined,
            scopeId: streamScopeId,
            attachments: attachments.length ? attachments : undefined,
            resume: resume || undefined,
          },
          {
            onConnectionState: (state) => {
              if (state === "reconnecting" && streamSessionId) {
                setSteeringSessionIds((items) => omitKey(items, streamSessionId));
              }
              if (isStreamSessionVisible()) setStatus(state === "reconnecting" ? "Reconnecting" : "Running");
            },
            onEvent: ({ data }) => {
              const eventKind = data.kind || "";
              if (replayCatchup && replayEventAgeMs(data) <= REPLAY_LIVE_THRESHOLD_MS) {
                // A freshly recorded event means the replay reached the live
                // tail: paint the accumulated state once and resume normal
                // streaming cadence.
                endReplayCatchup();
                transcripts.notify();
                if (isStreamSessionVisible()) {
                  setLiveEvents(streamEvents);
                }
              }
              const eventData = data.data || {};
              const eventSessionId = eventKind === "pygent.v1.chat.started" ? String(eventData.session_id || "") : "";
              if (eventSessionId && !streamSessionId) {
                // Read visibility before binding: an unbound stream is visible
                // from the new-chat view, and only while the user stayed there.
                const followSession = isStreamSessionVisible()
                  && sessionLoadTokenRef.current === initialLoadToken;
                const unboundMessages = transcripts.live("");
                streamSessionId = eventSessionId;
                setSessionRunning(eventSessionId, true);
                setLiveContextUsage((current) => omitKey(current, eventSessionId));
                if (unboundMessages) {
                  transcripts.setLive(eventSessionId, unboundMessages);
                  transcripts.clearLive("");
                }
                if (followSession) {
                  activeSessionIdRef.current = eventSessionId;
                  setActiveSession((current) => current || {
                    session_id: eventSessionId,
                    scope_id: eventData.scope_id || streamScopeId,
                    model_group_name: pendingNewModelGroup || settings.default_model_group,
                    selected_model_key: pendingNewModelKey || "",
                  });
                  // The started event only carries identifiers, and the
                  // background poll sleeps while the turn runs: fetch the
                  // record once so the header and composer show the bound
                  // group and models during the turn.
                  void api.getSession(eventSessionId, { scopeId: streamScopeId }).then((detail) => {
                    if (activeSessionIdRef.current === eventSessionId) {
                      setActiveSession((current) => (current?.session_id === eventSessionId ? sessionFromDetail(detail) : current));
                    }
                  }).catch(() => {});
                }
              }
              if (eventKind === "pygent.v1.context.usage") {
                const usedTokens = Number(eventData.last_input_tokens);
                const usageSessionId = String(eventData.session_id || eventSessionId || streamSessionId || "");
                if (usageSessionId && Number.isFinite(usedTokens) && usedTokens > 0) {
                  setLiveContextUsage((current) => ({
                    ...current,
                    [usageSessionId]: {
                      lastInputTokens: usedTokens,
                      compressionCount: Math.max(0, Number(eventData.compression_count) || 0),
                    },
                  }));
                }
              }
              const terminalEvent = ["execution.completed", "execution.failed", "execution.deadline_exceeded", "execution.cancelled", "lara.transport.error"].includes(eventKind);
              if (streamSessionId && data.execution_id && !terminalEvent) {
                activeExecutionsRef.current.set(streamSessionId, { executionId: data.execution_id });
                setSteeringSessionIds((items) => items[streamSessionId] ? items : { ...items, [streamSessionId]: true });
              } else if (streamSessionId && terminalEvent) {
                activeExecutionsRef.current.delete(streamSessionId);
                setSteeringSessionIds((items) => omitKey(items, streamSessionId));
                // The terminal event is the authoritative end of the turn (the
                // backend yields it only after the run is durable). Drop the
                // running flag here instead of waiting for the stream close and
                // the post-completion reload, or the composer keeps spinning
                // with a stop button that has nothing left to cancel.
                setSessionRunning(streamSessionId, false);
              }
              // Telemetry (deltas, spans, effect bookkeeping, usage gauges)
              // outnumbers readable events many to one; the bounded live
              // trace keeps only what a person reads a trace for.
              if (!isTelemetryEventKind(eventKind)) {
                streamEvents = appendSessionLiveTraceEvent(
                  sessionLiveEventsRef.current,
                  streamSessionId,
                  streamEvents,
                  apiEventToTraceEvent(data),
                );
              }
              if (isStreamSessionVisible()) {
                if (replayCatchup) {
                  scheduleReplayViewFlush();
                } else {
                  setLiveEvents(streamEvents);
                }
              }
              const isStreamDelta = eventKind === "model.text.delta"
                || eventKind === "model.reasoning.delta"
                || (readSpeech && eventKind === "model.tool_call.delta");
              if (isStreamDelta) {
                pendingDeltaEvents.push(data);
                scheduleDeltaFlush();
              } else {
                // Queued deltas apply first so structural events (steering
                // split, tool calls, completion) always read current messages.
                flushDeltaEvents();
                projectLiveExecutionEvent(updateLiveMessages, activeAssistantId, data);
                if (eventKind !== "pygent.v1.realtime.speak") updateSpeechPreview(readSpeech?.(data));
              }
              // The runtime announces the ReAct boundary it drained a steering
              // input on: that is where the transcript splits and the input stops
              // being pending.
              if (eventKind === "pygent.v1.runtime.message" && eventData.role === "user" && eventData.kind === "pygent.v1.user.steering") {
                const inputId = String(eventData.data?.input_id || "");
                const newAssistantId = `assistant-${Date.now()}`;
                const before = transcripts.live(streamKey());
                const after = updateLiveMessages((items) => splitAssistantForSteering(
                  items, activeAssistantId, inputId, String(eventData.content || ""), newAssistantId,
                  Date.now(), eventData.data?.attachments,
                ));
                if (after !== before) {
                  activeAssistantId = newAssistantId;
                }
                setPendingSteerings((items) => resolvePendingSteering(items, streamSessionId, inputId));
              }
              if (
                streamScopeId === LARA_SAYS_SESSION_MODE &&
                eventKind === "pygent.v1.runtime.message" &&
                eventData.role === "user" &&
                eventData.data?.input_id
              ) {
                const inputId = String(eventData.data.input_id);
                if (!eventData.kind?.includes(".realtime.")) {
                  updateLiveMessages((items) => items.map((item) =>
                    item.id === `${assistantId}-user` ? { ...item, inputId } : item));
                }
              }
              if (eventKind === "pygent.v1.realtime.speak") {
                const createdAt = Number(data.timestamp_unix_ns) / 1e6 || Date.now();
                const speech = speechFromDelivery(eventData, createdAt);
                if (speech) {
                  const row = realtimeReplyRow(data.event_id || `${data.execution_id}-${data.sequence}`, speech);
                  const duplicate = transcripts.messages(streamSessionId).some((item) => item.id === row.id);
                  if (!duplicate) {
                    speechPreview = readSpeech?.(data) || "";
                    updateLiveMessages((items) => [...withSpeechPreview(items, speechPreview), row]);
                    if (!isStreamSessionVisible() || document.hidden || loadViewMode(streamSessionId) === "back") {
                      setSpeakUnread((items) => ({ ...items, [streamSessionId]: (items[streamSessionId] || 0) + 1 }));
                    }
                  }
                }
              }
              if (eventKind === "pygent.v1.approval.requested") {
                setApprovals((items) => [
                  ...items.filter((item) => item.approval_id !== eventData.approval_id),
                  { ...eventData, session_id: eventSessionId || streamSessionId },
                ]);
              } else if (eventKind === "execution.completed") {
                finalStatus = "Done";
                if (isStreamSessionVisible()) {
                  setActivityCollapseToken((value) => value + 1);
                }
              } else if (eventKind === "lara.transport.error" || eventKind === "execution.failed" || eventKind === "execution.deadline_exceeded") {
                finalStatus = "Error";
                streamError = eventData.error ? readableError(eventData.error) : "执行未能恢复或已经失败，可保留历史并发送新消息。";
                if (isStreamSessionVisible()) {
                  setActivityCollapseToken((value) => value + 1);
                }
              } else if (eventKind === "execution.cancelled") {
                // An interrupt is not a finished task: the transcript stays
                // expanded, so the collapse token must not move here.
                finalStatus = "Skipped";
              }
              if (["execution.completed", "execution.failed", "execution.deadline_exceeded", "execution.cancelled"].includes(eventKind)) {
                setApprovals((items) => items.filter((item) => item.session_id !== streamSessionId));
                // A queued input starts as the next turn now and its user row
                // arrives with that turn's transcript, so its chip has nothing
                // left to stand in for. A steering input still pending reported
                // no boundary: the turn ended before draining it.
                setPendingSteerings((items) => settlePendingSteeringsAtTurnEnd(items, streamSessionId));
              }
            },
          },
        );
        const wasReplaying = endReplayCatchup();
        if (wasReplaying) {
          transcripts.notify();
          if (isStreamSessionVisible()) setLiveEvents(streamEvents);
        }
        flushDeltaEvents();
        const currentSessionId = activeSessionIdRef.current;
        // A cancelled turn keeps its live transcript: rebuilding from history
        // would remount every activity block collapsed. Any other ending
        // commits it as the session's transcript until the reload below (or
        // the next visit) replaces it with persisted history.
        if (streamSessionId && (finalStatus !== "Skipped" || streamScopeId === LARA_SAYS_SESSION_MODE)) {
          transcripts.commitLive(streamSessionId);
        }
        if (streamSessionId && currentSessionId === streamSessionId) {
          await refreshWorkbench({ resumeExecution: false, selectSessionId: streamSessionId });
        } else {
          // The user moved to another chat while this ran, or the turn never
          // created a session: refresh the sidebar and keep the current view.
          await sessionGroupSync.refresh();
        }
        if (isStreamSessionVisible()) {
          setStatus(finalStatus);
          if (streamError) setError(streamError);
        }
      } catch (err) {
        if (isStreamSessionVisible()) {
          setStatus("Error");
        }
        setError(readableError(err));
        flushDeltaEvents();
        projectLiveExecutionEvent(updateLiveMessages, activeAssistantId, {
          kind: "lara.transport.error",
          data: { error: readableError(err) },
        });
        if (isStreamSessionVisible()) {
          setActivityCollapseToken((value) => value + 1);
        }
      } finally {
        const completedSessionId = streamSessionId || initialSessionId;
        if (completedSessionId) {
          activeExecutionsRef.current.delete(completedSessionId);
          setSteeringSessionIds((items) => omitKey(items, completedSessionId));
          setSessionRunning(completedSessionId, false);
        }
      }
    },
    [activeSession?.scope_id, api, pendingNewModelGroup, pendingNewModelKey, pendingNewSessionScope, refreshWorkbench, sessionGroupSync, setSessionRunning, settings.default_model_group, transcripts],
  );
  resumeSessionRef.current = (detail) => handleSendMessage("", detail);

  // Single owner of the open-session follow loop: the sidebar record is the
  // convergence target, attach and snapshot outcomes are explicit, and a
  // dropped attempt re-runs at once instead of waiting for an unrelated
  // state change to retrigger it.
  // The loop's own currency check compares against the effect-fed inputs,
  // which lag a session switch by one render; the ref is updated synchronously
  // by loadSession. A detail that resolves inside that window belongs to the
  // previous session and must not be rendered (or merged into the history
  // cache) under the new one.
  const detailIsForActiveSession = (detail) =>
    String(detail?.session?.session_id || "") === String(activeSessionIdRef.current || "");
  const activeSessionSync = useMemo(
    () => createActiveSessionSync({
      api,
      onAttach: (detail) => {
        if (!detailIsForActiveSession(detail)) return;
        // The live stream owns the trace from here: invalidate any in-flight
        // trace load so the replay cannot paint over the stream's events.
        traceLoadTokenRef.current += 1;
        setActiveSession(sessionFromDetail(detail));
        resumeSessionRef.current?.(detail);
      },
      onSnapshot: (detail, trace) => {
        if (!detailIsForActiveSession(detail)) return;
        traceLoadTokenRef.current += 1;
        const sessionId = activeSessionIdRef.current;
        const loadedSession = sessionFromDetail(detail);
        const activeSessionSignature = sessionDetailSignature(loadedSession);
        if (activeSessionSignatureRef.current !== activeSessionSignature) {
          activeSessionSignatureRef.current = activeSessionSignature;
          setActiveSession(loadedSession);
        }
        const traceEventsSignature = traceResponseSignature(trace, "events");
        if (traceEventsSignatureRef.current !== traceEventsSignature) {
          traceEventsSignatureRef.current = traceEventsSignature;
          setTraceEvents(trace.events || []);
          setTraceWindow({
            shown: (trace.events || []).length,
            total: trace.events_total || 0,
            truncated: Boolean(trace.events_truncated),
          });
        }
        const contextSnapshotsSignature = traceResponseSignature(trace, "context_snapshots");
        if (contextSnapshotsSignatureRef.current !== contextSnapshotsSignature) {
          contextSnapshotsSignatureRef.current = contextSnapshotsSignature;
          setContextSnapshots(trace.context_snapshots || []);
        }
        sessionLiveEventsRef.current.delete(sessionId);
        setLiveEvents((current) => current.length ? [] : current);
        const messagesHistorySignature = sessionHistorySignature(detail);
        // A transcript this client still owns (a running turn, or one kept
        // on screen after an interrupt) keeps painting; the snapshot lands
        // behind it so the rebuild never remounts every activity collapsed.
        if (messagesHistorySignatureRef.current !== messagesHistorySignature) {
          messagesHistorySignatureRef.current = messagesHistorySignature;
          // The freshness page replaces its own tail range; older rows the
          // user paged in survive so the poll never truncates the transcript
          // back to the display window.
          const storedHistory = sessionHistoryRef.current.get(sessionId);
          const historyRows = mergeHistoryRows(storedHistory?.rows, detail.history || []);
          const historyBeforeCount = storedHistory
            ? storedHistory.beforeCount
            : Number(detail.history_before_count || 0);
          rememberSessionHistory(sessionHistoryRef.current, sessionId, {
            rows: historyRows,
            beforeCount: historyBeforeCount,
          });
          const nextMessages = historyToMessages(historyRows);
          transcripts.setHistory(sessionId, nextMessages);
          setHistoryEarlier({ remaining: historyBeforeCount, loading: false });
          setPendingSteerings((items) => reconcilePendingSteerings(items, sessionId, nextMessages));
          rememberSessionEntry(sessionPreviewCacheRef.current, sessionId, loadedSession, 5);
        }
      },
      includeContextSnapshots: () => !traceCollapsedRef.current,
    }),
    [api, transcripts],
  );
  useEffect(() => () => activeSessionSync.dispose(), [activeSessionSync]);

  useEffect(() => {
    activeSessionSync.update({
      sessionId: activeSessionId,
      scopeId: activeSession?.scope_id,
      listRecord: activeSessionListRecord,
      streamingIds: runningSessionIdsRef.current,
    });
  }, [activeSessionSync, activeSessionId, activeSession?.scope_id, activeSessionListRecord, runningSessionIds]);

  // A message sent while the session's turn runs goes through the backend's
  // unified entry: the realtime session answers with a fork reply right away;
  // a plain session steers its running turn (the message interrupts the
  // current step and the boundary event resolves the chip); a session whose
  // turn cannot take the input queues it as the next turn, which the session
  // follow loop attaches to once the running one ends.
  const handleSteering = useCallback(async (message, inputId, attachments = []) => {
    const sessionId = activeSessionIdRef.current;
    if (!sessionId || (!isSays && !runningSessionIdsRef.current[sessionId])) {
      throw new Error("执行尚未连接或已经结束，请稍后重试。");
    }
    const scopeId = activeSession?.scope_id;
    const updateInput = (patch) => setRealtimeInputs((items) =>
      items.map((item) => item.inputId === inputId ? { ...item, ...patch } : item));
    if (isSays) {
      setRealtimeInputs((items) => items.some((item) => item.inputId === inputId)
        ? items.map((item) => item.inputId === inputId ? { ...item, state: "sending" } : item)
        : [...items, { inputId, text: message, attachments, createdAt: Date.now(), state: "sending" }]);
    } else {
      setPendingSteerings((items) => addPendingSteering(items, sessionId, { inputId, text: message, attachments }));
    }

    let receipt;
    try {
      receipt = await api.deliverMessage(sessionId, { scopeId, inputId, message, attachments });
    } catch (err) {
      if (isSays) updateInput({ state: "failed" });
      else setPendingSteerings((items) => resolvePendingSteering(items, sessionId, inputId));
      throw err;
    }
    if (isSays) {
      const reply = speechFromDelivery(receipt?.reply, Date.now());
      updateInput({ reply, state: reply ? "replied" : receipt?.mode === "turn" ? "queued" : "received" });
      if (reply && (activeSessionIdRef.current !== sessionId || document.hidden || loadViewMode(sessionId) === "back")) {
        setSpeakUnread((items) => ({ ...items, [sessionId]: (items[sessionId] || 0) + 1 }));
      }
      return;
    }
    if (receipt?.mode === "turn") {
      if (!runningSessionIdsRef.current[sessionId]) {
        // The running turn ended while the request was in flight: the queued
        // turn starts now and renders its own user row.
        setPendingSteerings((items) => resolvePendingSteering(items, sessionId, inputId));
      } else {
        setPendingSteerings((items) => markPendingSteeringQueued(items, sessionId, inputId));
      }
      if (activeSessionIdRef.current === sessionId) {
        setNotice("已排队：当前回合结束后作为下一轮开始。");
      }
      return;
    }
    if (activeSessionIdRef.current === sessionId) {
      setNotice("指令已送达，将打断当前步骤并立即生效。");
    }
  }, [activeSession?.scope_id, api, isSays]);

  const handleCancelTurn = useCallback(async () => {
    const sessionId = activeSessionIdRef.current;
    const execution = activeExecutionsRef.current.get(sessionId);
    if (!runningSessionIdsRef.current[sessionId]) {
      // The turn already ended (the terminal event dropped the running flag);
      // this click raced the stop button unmounting. There is nothing to
      // cancel anywhere, so unsticking silently beats reporting an error.
      return;
    }
    if (!execution) {
      // Still running locally but no execution is bound yet: the stream is
      // connecting (new turn or resume), so nothing has been submitted that
      // this API could cancel. Say that instead of implying the task ended.
      throw new Error("任务尚未连接到执行，暂无可取消的内容。");
    }
    await api.cancelChatTurn(execution.executionId, { sessionId });
  }, [api]);

  // Manual context compression for the composer gauge: trigger the backend,
  // then refresh the session record so the ring drops immediately instead of
  // waiting for the next poll or session switch.
  const handleCompressContext = useCallback(
    async (sessionId) => {
      await api.compressSession(sessionId, { scopeId: activeSession?.scope_id });
      const detail = await api.getSession(sessionId, { scopeId: activeSession?.scope_id });
      if (activeSessionIdRef.current === sessionId) {
        setActiveSession((current) => (current?.session_id === sessionId ? sessionFromDetail(detail) : current));
      }
    },
    [api, activeSession?.scope_id],
  );

  // Per-section saves from the settings page: the payload already carries its
  // own saved-state baseline, so it is sent as-is. The response patches the
  // app-wide settings cache directly — the settings page owns its snapshot
  // and baseline, so this cannot wipe unsaved edits in other sections. A
  // workspace save re-selects the project exactly like the old global save did.
  const handleApplySettings = useCallback(
    async (draft, { workspaceChanged = false, modelKeyRenames } = {}) => {
      if (settingsSaveBusyRef.current) throw new Error("正在保存设置，请稍后再试。");
      settingsSaveBusyRef.current = true;
      setSavingSettings(true);
      try {
        const saved = await api.updateSettings(draft, { modelKeyRenames });
        setSettings(saved);
        if (workspaceChanged) {
          await refreshWorkbench({ selectFirst: true, preserveSessionId: "" });
        }
        setNotice("设置已保存，新运行将使用新配置；正在运行的任务继续使用原配置。");
        return saved;
      } catch (err) {
        throw new Error(readableError(err));
      } finally {
        settingsSaveBusyRef.current = false;
        setSavingSettings(false);
      }
    },
    [api, refreshWorkbench],
  );
  const handleOpenSettings = useCallback(() => setSettingsOpen(true), []);
  const handleOpenScheduled = useCallback(() => setActiveView("scheduled"), []);
  const handleToggleHistory = useCallback(
    () => setLayout((current) => toggleHistory(current, { compact: current.compact })),
    [],
  );
  const handleChooseProject = useCallback(async (newTask = false) => {
    if (projectChooserBusyRef.current) return;
    projectChooserBusyRef.current = true;
    try {
      setError("");
      setNotice("");
      const chooseDirectory = globalThis.window?.laraDesktop?.chooseProjectDirectory;
      if (typeof chooseDirectory !== "function") {
        setError("请在桌面应用中打开项目，以使用系统文件夹选择器。");
        return;
      }
      const workspaceRoot = await chooseDirectory(settings.workspace_root);
      if (!workspaceRoot || projectPathKey(workspaceRoot) === projectPathKey(settings.workspace_root)) return;
      setStatus("Opening project");
      await api.updateSettings({ workspaceRoot, agent: "" });
      if (newTask === true) {
        // Enter the new-chat state; the first message creates the session.
        setPendingNewSessionScope("");
        await refreshWorkbench({ preserveSessionId: "" });
      } else {
        await refreshWorkbench({ selectFirst: true });
      }
      setNotice("Project opened");
    } catch (err) {
      setStatus("Error");
      setError(readableError(err));
    } finally {
      projectChooserBusyRef.current = false;
    }
  }, [api, refreshWorkbench, settings.workspace_root]);

  const visibleLayout = { ...layout, traceCollapsed };
  const appClassName = `${appLayoutClassName(visibleLayout)}${isSays ? " says-session" : ""}`;
  const fittedWidths = fitPanelWidths(panelWidths, visibleLayout, workbenchWidth);
  const toggleDetails = () => isSays
    ? setSaysDetailsOpen((open) => !open)
    : setLayout((current) => toggleTrace(current, { compact: current.compact }));
  function resizePanel(side, width) {
    const other = side === "history" ? fittedWidths.trace : fittedWidths.history;
    const [minimum, maximum] = PANEL_LIMITS[side];
    const limit = Math.max(minimum, Math.min(maximum, workbenchWidth - other - 320));
    setPanelWidths((current) => ({ ...current, [side]: Math.max(minimum, Math.min(limit, width)) }));
  }

  async function handleApproval(approval, approved) {
    try {
      await api.deliverApproval(
        approval.approval_id,
        approved,
        approved ? "已在 Lara Desktop 批准" : "已在 Lara Desktop 拒绝",
      );
      setApprovals((items) => items.filter((item) => item.approval_id !== approval.approval_id));
    } catch (approvalError) {
      setApprovals((items) => items.filter((item) => item.approval_id !== approval.approval_id));
      setError(String(approvalError?.message || approvalError));
    }
  }

  return (
    <main ref={workbenchRef} aria-label="Workbench" className={`${appClassName}${resizingPanel ? " resizing-panels" : ""}`} style={{ "--history-width": `${fittedWidths.history}px`, "--trace-width": `${isSays && traceCollapsed ? 0 : fittedWidths.trace}px` }}>
      <div className="workbench-content" hidden={settingsOpen}>
      {!layout.historyCollapsed && <PanelDivider side="history" width={fittedWidths.history} max={Math.max(200, Math.min(480, workbenchWidth - fittedWidths.trace - 320))} onResize={(width) => resizePanel("history", width)} onDragging={setResizingPanel} />}
      {!traceCollapsed && <PanelDivider side="trace" width={fittedWidths.trace} max={Math.max(260, Math.min(720, workbenchWidth - fittedWidths.history - 320))} onResize={(width) => resizePanel("trace", width)} onDragging={setResizingPanel} />}
      <SessionSidebar
        speakUnreadTotal={speakUnreadTotal}
        laraSays={laraSays}
        laraSaysUnread={laraSaysUnread}
        onOpenLaraSays={handleOpenLaraSays}
        collapsed={layout.historyCollapsed}
        settings={settings}
        projects={projects}
        sessionGroups={visibleSessionGroups}
        automations={automations}
        onToggleAutomation={handleToggleAutomation}
        activeScopeId={activeScopeId}
        activeSessionId={activeSessionId}
        onCreateSession={handleCreateSession}
        onDeleteSession={handleDeleteSession}
        onForkSession={handleForkSession}
        onDeleteProject={handleDeleteProject}
        onSelectSession={handleSelectSession}
        onReorderProjects={handleReorderProjects}
        onReorderSessions={handleReorderSessions}
        onToggleSessionPin={handleToggleSessionPin}
        onChooseProject={handleChooseProject}
        onOpenSettings={handleOpenSettings}
        onOpenScheduled={handleOpenScheduled}
        scheduledActive={activeView === "scheduled"}
        onToggle={handleToggleHistory}
      />
      {activeView === "scheduled" ? <ScheduledPage
        api={api}
        onOpenSession={(sessionId) => handleSelectSession(sessionId, { workspace_root: settings.workspace_root })}
      /> : <ChatPane
        key={activeSessionId || "new-chat"}
        composerDrafts={composerDraftsRef.current}
        deliveryRetries={deliveryRetries.current}
        activeSession={activeSession}
        messages={messages}
        historyRemaining={historyEarlier.remaining}
        historyLoading={historyEarlier.loading}
        onLoadEarlier={handleLoadEarlierMessages}
        activityCollapseToken={activityCollapseToken}
        settings={settings}
        status={status}
        running={running}
        steeringReady={Boolean(steeringSessionIds[activeSessionId])}
        approvals={approvals.filter((item) => item.session_id === activeSessionId)}
        pendingSteerings={pendingSteerings[activeSessionId] || []}
        api={api}
        fileChanges={fileChanges}
        onOpenFileChange={openFileChange}
        onSendMessage={handleSendMessage}
        onForkSession={handleForkSession}
        onSteering={handleSteering}
        onCancelTurn={handleCancelTurn}
        onApproval={handleApproval}
        onCompressContext={handleCompressContext}
        liveContextUsage={liveContextUsage[activeSessionId] || null}
        realtimeInteractionEnabled={isSays}
        detailsOpen={!traceCollapsed}
        onToggleDetails={toggleDetails}
        speakUnreadCount={speakUnread[activeSessionId] || 0}
        onMarkSpeakRead={(sessionId) => {
          if (!sessionId) return;
          setSpeakUnread((items) => ({ ...items, [sessionId]: 0 }));
        }}
        projects={projects}
        onSelectProject={handleCreateSession}
        onChooseProject={() => handleChooseProject(true)}
        onChangePermissions={async (approvalsEnabled) => {
          const nextSettings = await api.updateSettings({ approvalsEnabled });
          setSettings(nextSettings);
        }}
        pendingNewModelGroup={pendingNewModelGroup}
        pendingNewModelKey={pendingNewModelKey}
        onSelectNewModel={(option) => {
          setPendingNewModelGroup(option.group);
          setPendingNewModelKey(option.value);
        }}
        pendingNewSessionScope={pendingNewSessionScope}
        onChangeModel={async (option) => {
          if (!activeSessionIdRef.current) return;
          await api.updateSessionModel(activeSessionIdRef.current, option.value, { scopeId: activeSession?.scope_id, modelGroupName: option.group });
          await loadSession(activeSessionIdRef.current, activeSession, { resumeExecution: false });
        }}
      />}
      {activeView === "chat" ? <TracePanel
        api={api}
        activeSession={activeSession}
        collapsed={traceCollapsed}
        contextSnapshots={contextSnapshots}
        events={visibleTraceEvents}
        activityEvents={visibleActivityEvents}
        activityMeta={activityFeed}
        traceMeta={traceWindow}
        settings={settings}
        fileChanges={fileChanges}
        diffFocus={diffFocus}
        onToggle={toggleDetails}
      /> : <aside className="trace automation-aside"><CalendarClock size={26} /><strong>后台运行</strong><p>Lara Desktop 保持运行时，任务会在计划时间自动开始。</p></aside>}
      </div>
      {(error || notice) && (
        <div className={error ? "toast error" : "toast"} role="status">
          {error || notice}
        </div>
      )}
      {settingsOpen && (
        <SettingsPanel
          settings={settings}
          api={api}
          disabled={savingSettings}
          onClose={() => setSettingsOpen(false)}
          onPersist={handleApplySettings}
        />
      )}
    </main>
  );
}

function PanelDivider({ side, width, max, onResize, onDragging }) {
  const dragRef = useRef(null);
  function stop(event) {
    if (!dragRef.current) return;
    dragRef.current = null;
    onDragging(false);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
  }
  return <div className={`panel-divider panel-divider-${side}`} role="separator" aria-label={side === "history" ? "调整项目面板宽度" : "调整详情面板宽度"}
    aria-orientation="vertical" aria-valuemin={PANEL_LIMITS[side][0]} aria-valuemax={max} aria-valuenow={width} tabIndex={0}
    title="拖动调整宽度，双击恢复默认；方向键微调"
    onPointerDown={(event) => {
      if (event.button !== 0) return;
      event.preventDefault();
      event.currentTarget.focus();
      dragRef.current = { x:event.clientX, width };
      event.currentTarget.setPointerCapture(event.pointerId);
      onDragging(true);
    }}
    onPointerMove={(event) => {
      if (dragRef.current) onResize(dragRef.current.width + (event.clientX - dragRef.current.x) * (side === "history" ? 1 : -1));
    }} onPointerUp={stop} onPointerCancel={stop} onLostPointerCapture={stop}
    onDoubleClick={() => onResize(DEFAULT_PANEL_WIDTHS[side])}
    onKeyDown={(event) => {
      if (event.key === "Home") { event.preventDefault(); onResize(DEFAULT_PANEL_WIDTHS[side]); }
      if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
        event.preventDefault();
        onResize(width + (event.key === "ArrowRight" ? 1 : -1) * (side === "history" ? 1 : -1) * (event.shiftKey ? 40 : 10));
      }
    }} />;
}

export function appLayoutClassName(layout) {
  return [
    "app-shell",
    layout.compact ? "compact-layout" : "",
    layout.historyCollapsed ? "history-collapsed" : "",
    layout.traceCollapsed ? "trace-collapsed" : "",
  ]
    .filter(Boolean)
    .join(" ");
}

export const MAX_VISIBLE_SESSIONS = 5;
// The recents section shows a short default list and a wider expanded one;
// pinned sessions always lead it and occupy slots like any other entry. The
// pool itself never exceeds RECENT_MAX_SESSIONS, so "更多" stays truthful.
export const RECENT_VISIBLE_SESSIONS = 5;
export const RECENT_MAX_SESSIONS = 20;

// Merge every scope's sessions into the recents pool: pinned lead in their
// pin order, the rest follows by recency, then the pool is capped.
export function splitLaraSaysSession(sessionGroups) {
  // Dedicated "Lara说" sessions live in their own user-level scope and are
  // pulled out of every sidebar list; the entry renders them, the empty
  // synthetic scope group is dropped so no stray group header shows up.
  const laraSaysSessions = [];
  const source = Array.isArray(sessionGroups) ? sessionGroups : [];
  const generalGroups = source
    .filter((group) => group.scope?.scope_id !== "pygent.v1-says")
    .map((group) => {
      const sessions = (group.sessions || []).filter((session) => {
        if (isLaraSaysSession(session)) {
          laraSaysSessions.push({ session, scope: group.scope || null });
          return false;
        }
        return true;
      });
      return sessions.length === (group.sessions || []).length
        ? group
        : { ...group, sessions };
    });
  return { generalGroups, laraSaysSessions };
}

export function buildRecentConversations(sessionGroups, search) {
  const items = sessionGroups.flatMap((group) => (group.sessions || []).map((session) => ({ session, scope: group.scope })));
  const matches = (item) => `${item.session.title || ""} ${item.session.session_id || ""} ${item.scope?.label || ""}`.toLocaleLowerCase().includes(search);
  const pool = search ? items.filter(matches) : items;
  const recency = (item) => {
    const parsed = Date.parse(item.session.updated_at || "");
    return Number.isFinite(parsed) ? parsed : 0;
  };
  const byRecency = (a, b) => recency(b) - recency(a);
  return [
    ...pool.filter((item) => item.session.pinned).sort(byRecency),
    ...pool.filter((item) => !item.session.pinned).sort(byRecency),
  ].slice(0, RECENT_MAX_SESSIONS);
}

// Insert `fromId` where `toId` sits: dragging upward places the item before
// the target, dragging downward after it, so a drop always swaps positions.
export function reorderIds(ids, fromId, toId) {
  const from = ids.indexOf(fromId);
  const to = ids.indexOf(toId);
  if (from === -1 || to === -1 || from === to) return ids;
  const next = ids.filter((id) => id !== fromId);
  next.splice(next.indexOf(toId) + (to < from ? 0 : 1), 0, fromId);
  return next;
}

export const SessionSidebar = memo(function SessionSidebar({
  speakUnreadTotal = 0,
  laraSays = null,
  laraSaysUnread = 0,
  onOpenLaraSays,
  collapsed,
  settings,
  projects,
  sessionGroups,
  automations = [],
  onToggleAutomation,
  activeScopeId,
  activeSessionId,
  onCreateSession,
  onDeleteSession,
  onForkSession,
  onDeleteProject,
  onSelectSession,
  onReorderProjects,
  onReorderSessions,
  onToggleSessionPin,
  onChooseProject,
  onOpenSettings,
  onOpenScheduled,
  scheduledActive,
  onToggle,
}) {
  const [collapsedGroups, setCollapsedGroups] = useState({});
  const [expandedGroups, setExpandedGroups] = useState({});
  const [dragItem, setDragItem] = useState(null);
  const [dropTarget, setDropTarget] = useState(null);
  const [query, setQuery] = useState("");
  const [recentExpanded, setRecentExpanded] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const search = query.trim().toLocaleLowerCase();
  // Searching rebuilds the filtered tree; without a query reuse the poll
  // payload identity so memoization below can actually skip work.
  const filteredGroups = search
    ? sessionGroups
        .map((group) => ({ ...group, sessions: (group.sessions || []).filter((session) => `${session.title || ""} ${session.session_id || ""} ${group.scope?.label || ""}`.toLocaleLowerCase().includes(search)) }))
        .filter((group) => group.sessions.length)
    : sessionGroups;
  const recentPool = useMemo(
    () => buildRecentConversations(sessionGroups, search),
    [sessionGroups, search],
  );
  const recentLimit = recentExpanded ? RECENT_MAX_SESSIONS : RECENT_VISIBLE_SESSIONS;
  const visibleRecent = recentPool.slice(0, recentLimit);
  const [acknowledgedStatuses, setAcknowledgedStatuses] = useState(loadAcknowledgedSessionStatuses);
  const [badgeBaseline, setBadgeBaseline] = useState(loadBadgeBaseline);
  const [badgeReady, setBadgeReady] = useState(false);

  function acknowledgeSessionStatus(session) {
    setAcknowledgedStatuses((current) => acknowledgeStoredSessionStatus(current, session));
  }

  // The taskbar badge mirrors the sidebar dots but only for completions from
  // now on: the first poll snapshot seeds every already-finished session into
  // the baseline, so the historical backlog never lights up the badge.
  useEffect(() => {
    if (badgeReady || sessionGroups.length === 0) {
      return;
    }
    setBadgeBaseline(seedBadgeBaseline(sessionGroups));
    setBadgeReady(true);
  }, [badgeReady, sessionGroups]);

  // The session the user is looking at is its own acknowledgement: watching a
  // run finish in the open session does not need a taskbar nag.
  useEffect(() => {
    if (!activeSessionId) {
      return;
    }
    for (const group of sessionGroups) {
      const session = (group?.sessions || []).find((item) => item?.session_id === activeSessionId);
      if (!session) {
        continue;
      }
      if (isUnacknowledgedCompletedSession(session, acknowledgedStatuses)) {
        acknowledgeSessionStatus(session);
      }
      break;
    }
  }, [activeSessionId, sessionGroups, acknowledgedStatuses]);

  const unacknowledgedCompletedCount = useMemo(
    () => (badgeReady
      ? countUnacknowledgedCompletedSessions(sessionGroups, acknowledgedStatuses, badgeBaseline)
      : 0),
    [badgeReady, sessionGroups, acknowledgedStatuses, badgeBaseline],
  );
  useEffect(() => {
    updateTaskbarBadge(unacknowledgedCompletedCount + speakUnreadTotal);
  }, [unacknowledgedCompletedCount, speakUnreadTotal]);

  function toggleGroup(scopeId) {
    setCollapsedGroups((current) => ({ ...current, [scopeId]: !current[scopeId] }));
  }

  function endDrag() {
    setDragItem(null);
    setDropTarget(null);
  }

  function beginDrag(event, item) {
    if (search) return;
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData("text/plain", JSON.stringify(item));
    setDragItem(item);
  }

  function dragOverProject(event, scopeId) {
    if (!dragItem || dragItem.type !== "project" || dragItem.scopeId === scopeId || scopeId === "conversation") return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    setDropTarget({ type: "project", scopeId });
  }

  function dropOnProject(event, scopeId) {
    if (!dragItem || dragItem.type !== "project" || dragItem.scopeId === scopeId) return;
    event.preventDefault();
    const scopeIds = sessionGroups.map((group) => group.scope?.scope_id).filter(Boolean);
    onReorderProjects(reorderIds(scopeIds, dragItem.scopeId, scopeId));
    endDrag();
  }

  function dragOverSession(event, scopeId, sessionId) {
    if (!dragItem || dragItem.type !== "session" || dragItem.scopeId !== scopeId || dragItem.sessionId === sessionId) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    setDropTarget({ type: "session", scopeId, sessionId });
  }

  function dropOnSession(event, scope, sessions, sessionId) {
    if (!dragItem || dragItem.type !== "session" || dragItem.scopeId !== scope.scope_id || dragItem.sessionId === sessionId) return;
    event.preventDefault();
    onReorderSessions(
      scope.scope_id,
      reorderIds(sessions.map((item) => item.session_id), dragItem.sessionId, sessionId),
    );
    endDrag();
  }

  function acknowledgeSessionStatus(session) {
    setAcknowledgedStatuses((current) => acknowledgeStoredSessionStatus(current, session));
  }

  return (
    <aside className="history" aria-label="Session history">
      <div className="history-shell">
        <div className="history-top">
          <div className="brand">
            <span className="brand-spark-wrap">
              <img className="brand-spark" src={laraLogo} alt="" aria-hidden="true" />
              {speakUnreadTotal > 0 && <span className="brand-unread-dot" aria-label="有未读发言" />}
            </span>
            <h1 className="brand-title">{collapsed ? "L" : "Lara"}</h1>
          </div>
          <div className="history-header-actions">
            <button className="icon-button header-action" title="Settings" aria-label="Settings" type="button" onClick={onOpenSettings}>
              <Settings2 aria-hidden="true" />
            </button>
            <button
              className="icon-button rail-button"
              title={collapsed ? "Expand history" : "Collapse history"}
              type="button"
              onClick={onToggle}
            >
              {collapsed ? <PanelLeftOpen aria-hidden="true" /> : <PanelLeftClose aria-hidden="true" />}
            </button>
          </div>
        </div>

        {!collapsed && <>
          {/* The dedicated "Lara说" session: rendered exactly like a recent
              conversation row (same classes), just pinned above the list. */}
          <div
            className={`session-row recent-row lara-says-row${laraSays && laraSays.session.session_id === activeSessionId ? " active" : ""}`}
            role="button"
            tabIndex={0}
            onClick={onOpenLaraSays}
            onKeyDown={(event) => {
              if (event.target !== event.currentTarget) return;
              if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                onOpenLaraSays();
              }
            }}
          >
            <div className="session-copy">
              <div className="session-title" title="Lara说">
                <span className="session-title-text">Lara说</span>
              </div>
            </div>
            <div className="session-row-actions">
              {laraSaysUnread > 0 && <span className="session-indicator" aria-label="有未读发言" />}
            </div>
          </div>
          <div className="section-label recent-label">最近对话</div>
          <div className="recent-list">
            {recentPool.length === 0 && <div className="empty-state compact">暂无会话</div>}
            {visibleRecent.map(({ session, scope }) => (
              <SessionRow
                active={session.session_id === activeSessionId}
                key={session.session_id}
                scope={scope}
                session={session}
                statusAcknowledged={acknowledgedStatuses[session.session_id] === sessionStatusIdentity(session)}
                onAcknowledgeStatus={acknowledgeSessionStatus}
                onSelectSession={onSelectSession}
                onTogglePin={onToggleSessionPin}
                recent
              />
            ))}
            {recentPool.length > RECENT_VISIBLE_SESSIONS && (
              <button className="session-more" type="button" onClick={() => setRecentExpanded((current) => !current)}>
                {recentExpanded ? "折叠更多会话" : "展开显示更多"}
              </button>
            )}
          </div>
          <button className={scheduledActive ? "section-label scheduled-label active" : "section-label scheduled-label"} type="button" onClick={onOpenScheduled}>定时任务</button>
          {automations.length > 0 && (
            <div className="scheduled-list">
              {automations.map((item) => (
                <div
                  className="scheduled-row"
                  key={item.id}
                  role="button"
                  tabIndex={0}
                  title={item.prompt || item.name}
                  onClick={() => onOpenScheduled()}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" || event.key === " ") {
                      event.preventDefault();
                      onOpenScheduled();
                    }
                  }}
                >
                  <span className="scheduled-name">{item.name}</span>
                  {item.status === "approved" ? (
                    <button className="scheduled-action" type="button" title="暂停"
                      aria-label={`暂停 ${item.name}`}
                      onClick={(event) => { event.stopPropagation(); onToggleAutomation(item); }}>
                      <Pause aria-hidden="true" />
                    </button>
                  ) : item.status === "paused" ? (
                    <button className="scheduled-action" type="button" title="恢复"
                      aria-label={`恢复 ${item.name}`}
                      onClick={(event) => { event.stopPropagation(); onToggleAutomation(item); }}>
                      <Play aria-hidden="true" />
                    </button>
                  ) : (
                    <span className="scheduled-status" aria-hidden="true"><Check /></span>
                  )}
                </div>
              ))}
            </div>
          )}
          <div className="section-label projects-label">
            <span>项目</span>
            <span className="section-label-actions">
              <button
                className={searchOpen ? "icon-button section-action active" : "icon-button section-action"}
                title="搜索会话"
                aria-label="搜索会话"
                aria-expanded={searchOpen}
                type="button"
                onClick={() => {
                  if (searchOpen && query) {
                    setQuery("");
                    return;
                  }
                  setSearchOpen((current) => !current);
                }}
              ><Search aria-hidden="true" /></button>
              <button className="icon-button section-action" title="Open project" aria-label="Open project"
                aria-haspopup="dialog" type="button" onClick={onChooseProject}><FolderPlus aria-hidden="true" /></button>
            </span>
          </div>
          {searchOpen && (
            <label className="session-search">
              <Search size={16} aria-hidden="true" />
              <input
                autoFocus
                aria-label="搜索任务"
                placeholder="搜索任务或项目"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                onBlur={() => { if (!query) setSearchOpen(false); }}
                onKeyDown={(event) => {
                  if (event.key === "Escape") {
                    if (query) setQuery("");
                    else setSearchOpen(false);
                  }
                }}
              />
            </label>
          )}
        </>}
        {collapsed && <button className={scheduledActive ? "icon-button scheduled-rail active" : "icon-button scheduled-rail"} title="定时任务" type="button" onClick={onOpenScheduled}><CalendarClock aria-hidden="true" /></button>}
        <div className="session-groups">
          {sessionGroups.length === 0 && <div className="empty-state">No chats yet</div>}
          {search && filteredGroups.length === 0 && <div className="empty-state">没有匹配的任务，试试其他关键词。</div>}
          {filteredGroups.map((group) => {
            const scope = group.scope || {};
            const isCollapsed = !search && (collapsedGroups[scope.scope_id] ?? group.collapsed);
            const isCurrentProject = scope.scope_id === scopeIdFromWorkspace(settings.workspace_root);
            const canSwitchBeforeRemoving = !scope.workspace_root || projects.some(
              (project) => project.workspace_root
                && projectPathKey(project.workspace_root) !== projectPathKey(scope.workspace_root),
            );
            const groupSessions = group.sessions || [];
            const showAllSessions = Boolean(expandedGroups[scope.scope_id]);
            const visibleSessions = search || showAllSessions
              ? groupSessions
              : groupSessions.slice(0, MAX_VISIBLE_SESSIONS);
            return (
              <section
                className={`session-group${dropTarget?.type === "project" && dropTarget.scopeId === scope.scope_id ? " drop-target" : ""}`}
                key={scope.scope_id || scope.label}
                onDragOver={(event) => dragOverProject(event, scope.scope_id)}
                onDrop={(event) => dropOnProject(event, scope.scope_id)}
              >
                <button
                  className={`${scope.scope_id === activeScopeId ? "session-group-header active" : "session-group-header"} has-new-chat${scope.workspace_root ? " has-project-actions" : ""}`}
                  title={scope.tooltip || scope.label}
                  type="button"
                  draggable={Boolean(scope.workspace_root) && !search}
                  onDragStart={(event) => beginDrag(event, { type: "project", scopeId: scope.scope_id })}
                  onDragEnd={endDrag}
                  onClick={() => toggleGroup(scope.scope_id)}
                >
                  <span className="group-label">{scope.label || "Workspace"}</span>
                </button>
                <div className="session-group-actions">
                  <button className="session-group-new-chat" type="button"
                      aria-label={`New chat in ${scope.label || "project"}`}
                      title={`New chat in ${scope.label || "project"}`}
                      onClick={() => onCreateSession(scope)}>
                    <Plus aria-hidden="true" />
                  </button>
                  {scope.workspace_root && (
                    <button className="session-group-delete" type="button"
                        disabled={isCurrentProject && !canSwitchBeforeRemoving}
                        aria-label={`Remove project ${scope.label || "project"}`}
                        title={isCurrentProject && !canSwitchBeforeRemoving ? "Open another project before removing this one" : "Remove project from sidebar"}
                        onClick={() => onDeleteProject(scope)}>
                      <Trash2 aria-hidden="true" />
                    </button>
                  )}
                  <button
                    className="session-group-chevron"
                    type="button"
                    aria-label={isCollapsed ? `Expand ${scope.label || "project"}` : `Collapse ${scope.label || "project"}`}
                    title={isCollapsed ? "展开" : "折叠"}
                    onClick={() => toggleGroup(scope.scope_id)}
                  >
                    {isCollapsed ? <ChevronDown aria-hidden="true" /> : <ChevronUp aria-hidden="true" />}
                  </button>
                </div>
                {!isCollapsed && (
                  <div className="session-list">
                    {groupSessions.length === 0 && <div className="empty-state compact">No chats yet</div>}
                    {visibleSessions.map((session) => (
                        <SessionRow
                          active={session.session_id === activeSessionId}
                          key={session.session_id}
                          scope={scope}
                          session={session}
                        statusAcknowledged={acknowledgedStatuses[session.session_id] === sessionStatusIdentity(session)}
                        onAcknowledgeStatus={acknowledgeSessionStatus}
                        onDeleteSession={onDeleteSession}
                        onForkSession={onForkSession}
                        onSelectSession={onSelectSession}
                        dragEnabled={!search}
                        dropActive={dropTarget?.type === "session" && dropTarget.sessionId === session.session_id}
                        onDragStart={(event) => beginDrag(event, { type: "session", scopeId: scope.scope_id, sessionId: session.session_id })}
                        onDragOver={(event) => dragOverSession(event, scope.scope_id, session.session_id)}
                        onDrop={(event) => dropOnSession(event, scope, groupSessions, session.session_id)}
                        onDragEnd={endDrag}
                      />
                    ))}
                    {!search && groupSessions.length > MAX_VISIBLE_SESSIONS && (
                      <button
                        className="session-more"
                        type="button"
                        onClick={() => setExpandedGroups((current) => ({ ...current, [scope.scope_id]: !current[scope.scope_id] }))}
                      >
                        {showAllSessions ? "收起" : `显示全部 ${groupSessions.length} 个会话`}
                      </button>
                    )}
                  </div>
                )}
              </section>
            );
          })}
        </div>
      </div>
    </aside>
  );
});

function SessionRow({
  active,
  scope,
  session,
  statusAcknowledged,
  onAcknowledgeStatus,
  onDeleteSession,
  onForkSession,
  onSelectSession,
  onTogglePin,
  recent = false,
  dragEnabled = false,
  dropActive = false,
  onDragStart,
  onDragOver,
  onDrop,
  onDragEnd,
}) {
  const title = cleanSessionTitle(session.title) || session.session_id || "Untitled chat";
  const statusKind = sessionStatusKind(session.last_case_run_status);
  const showStatus = statusKind === "running" || !statusAcknowledged;
  const canDelete = statusKind !== "running";
  const canFork = statusKind !== "running";
  const pinned = Boolean(session.pinned);
  const titleRef = useRef(null);
  const [titleShift, setTitleShift] = useState(0);

  // 悬停跑马灯需要知道标题超出悬停宽度的距离；悬停宽度是标题列的 80%，
  // 与 CSS 里 .session-row:hover .session-title 的 max-width 保持一致。
  useEffect(() => {
    const node = titleRef.current;
    const copy = node?.parentElement;
    if (!node || !copy) {
      return undefined;
    }
    const measure = () => {
      setTitleShift(Math.max(0, node.scrollWidth - Math.round(copy.clientWidth * 0.8)));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(copy);
    return () => observer.disconnect();
  }, [title]);

  function selectSession() {
    onAcknowledgeStatus(session);
    onSelectSession(session, scope);
  }

  function togglePin(event) {
    event.stopPropagation();
    onTogglePin?.(session, scope, !pinned);
  }

  return (
    <div
      className={`session-row${recent ? " recent-row" : ""}${active ? " active" : ""}${dropActive ? " drop-target" : ""}${showStatus ? " has-status" : ""}`}
      role="button"
      tabIndex={0}
      draggable={dragEnabled}
      onDragStart={onDragStart}
      onDragOver={onDragOver}
      onDrop={onDrop}
      onDragEnd={onDragEnd}
      onClick={selectSession}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return;
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          selectSession();
        }
      }}
    >
      <div className="session-copy">
        <div className="session-title" title={title} ref={titleRef} style={{ "--title-shift": `${titleShift}px` }}>
          <span className="session-title-text">{title}</span>
        </div>
      </div>
      <div className="session-row-actions">
        {showStatus && <span className={`session-indicator ${statusKind}`} aria-label={sessionStatusLabel(statusKind)} />}
        {onTogglePin && (
          <button
            className={pinned ? "session-pin pinned" : "session-pin"}
            title={pinned ? "取消固定" : "固定到最近对话"}
            aria-label={pinned ? `Unpin ${title}` : `Pin ${title}`}
            aria-pressed={pinned}
            type="button"
            onClick={togglePin}
          >
            <Pin aria-hidden="true" />
          </button>
        )}
        {canFork && onForkSession && (
          <button
            className="session-fork"
            title="Fork session"
            aria-label={`Fork ${title}`}
            type="button"
            onClick={(event) => {
              event.stopPropagation();
              onForkSession(session.session_id, scope);
            }}
          >
            <Copy aria-hidden="true" />
          </button>
        )}
        {canDelete && onDeleteSession && (
          <button
            className="session-delete"
            title="Delete session"
            type="button"
            onClick={(event) => {
              event.stopPropagation();
              onDeleteSession(session.session_id, scope);
            }}
          >
            <Trash2 aria-hidden="true" />
          </button>
        )}
      </div>
    </div>
  );
}

export const NO_ENTERING_MESSAGE_IDS = new Set();

// Which message ids should play the entrance animation: only a strict
// append to the previously rendered transcript of the same session view.
// History reloads and session switches replace every id wholesale, and
// replaying the reveal for the whole transcript reads as a flash.
export function computeEnteringMessageIds(previous, sessionId, messages) {
  if (previous.sessionId !== sessionId || messages.length <= previous.ids.length) {
    return NO_ENTERING_MESSAGE_IDS;
  }
  for (let index = 0; index < previous.ids.length; index += 1) {
    if (messages[index]?.id !== previous.ids[index]) {
      return NO_ENTERING_MESSAGE_IDS;
    }
  }
  return new Set(messages.slice(previous.ids.length).map((message) => message.id));
}

export function ChatPane({ activeSession, messages, historyRemaining = 0, historyLoading = false, onLoadEarlier, activityCollapseToken, settings, status, running, steeringReady = false, approvals, pendingSteerings = [], api, onSendMessage, onForkSession, onSteering, onCancelTurn, onApproval, onCompressContext = () => {}, liveContextUsage = null, projects = [], onSelectProject, onChooseProject, onChangePermissions, pendingNewModelGroup = "", pendingNewModelKey = "", onSelectNewModel = () => {}, pendingNewSessionScope = "", onChangeModel = () => {}, composerDrafts = new Map(), deliveryRetries = new Map(), fileChanges = [], onOpenFileChange = () => {}, speakUnreadCount = 0, onMarkSpeakRead = () => {}, realtimeInteractionEnabled = false, detailsOpen = false, onToggleDetails = () => {} }) {
  const empty = messages.length === 0;
  // A paused session (last run ended resumably) offers one-click continue on
  // an empty send; while it runs, the composer is in steering mode instead.
  const resumable = !running && Boolean(activeSession?.resumable);
  const selectedScope = activeSession?.scope_id || pendingNewSessionScope || scopeIdFromWorkspace(settings.workspace_root);
  const mediaScope = useMemo(() => ({ api, scopeId: selectedScope }), [api, selectedScope]);
  const composerDraftKey = activeSession ? activeSession.session_id : `new-chat:${selectedScope}`;
  // ChatPane remounts on every session switch, so the App-level composerDrafts
  // map is the only copy of half-typed text; re-read it on mount.
  const [draft, setDraft] = useState(() => composerDrafts.get(composerDraftKey) || "");
  const [pendingAttachments, setPendingAttachments] = useState([]);
  const [configuring, setConfiguring] = useState(false);
  const [configError, setConfigError] = useState("");
  // Manual compression is an idle-session action: a running turn compresses
  // on its own trigger points, so the gauge only accepts long presses between
  // runs. Errors land on the composer error line like the other actions.
  const [compressingContext, setCompressingContext] = useState(false);
  const compressContext = useCallback(() => {
    const sessionId = activeSession?.session_id;
    if (!sessionId || running || compressingContext) return;
    setCompressingContext(true);
    Promise.resolve(onCompressContext(sessionId))
      .catch((err) => setConfigError(readableError(err)))
      .finally(() => setCompressingContext(false));
  }, [activeSession?.session_id, running, compressingContext, onCompressContext]);
  // The live stream value wins while present: it is the newest model call's
  // input count and drops the moment a turn starts refreshing it. Between the
  // run's end and the session refresh it still holds the final value, so the
  // gauge never falls back to the pre-turn size mid-transition.
  const liveUsedTokens = Number(liveContextUsage?.lastInputTokens);
  const sessionUsedTokens = Number(activeSession?.context_last_input_tokens);
  const contextUsedTokens = Number.isFinite(liveUsedTokens) && liveUsedTokens > 0
    ? liveUsedTokens
    : (Number.isFinite(sessionUsedTokens) && sessionUsedTokens > 0 ? sessionUsedTokens : null);
  const contextCompressions = liveContextUsage
    ? liveContextUsage.compressionCount
    : (activeSession?.context_compression_count || 0);
  const [sending, setSending] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [uploadingCount, setUploadingCount] = useState(0);
  const [dragOver, setDragOver] = useState(false);
  // The live strip counts the running task's file changes: it keys on the
  // running bubble's case run id and folds every turn the run has produced.
  const runningCaseRunId = running
    ? String(messages.find((item) => item.status === "running")?.caseRunId || "")
    : "";
  const liveRunSummary = useMemo(
    () => summarizeRunTurns(fileChanges, runningCaseRunId),
    [fileChanges, runningCaseRunId],
  );
  const sendingRef = useRef(false);

  // The active session is already on its own workspace, so the fork passes
  // only the scope id; the App handler skips its project-switch branch.
  const handleForkAtMessage = useCallback(
    (atSequence) => {
      if (activeSession && onForkSession) {
        onForkSession(activeSession.session_id, { scope_id: selectedScope }, atSequence);
      }
    },
    [activeSession, onForkSession, selectedScope],
  );
  async function configure(action) {
    setConfiguring(true);
    setConfigError("");
    try { await action(); } catch (err) { setConfigError(readableError(err)); }
    finally { setConfiguring(false); }
  }
  function updateDraft(value) {
    setDraft(value);
    syncComposerDraft(composerDrafts, composerDraftKey, value);
  }
  const transcriptRef = useRef(null);
  // Last scroll position across every scroll event, including programmatic
  // pins and anchor restores, so the up-scroll edge detection compares
  // against the real previous position.
  const previousScrollTopRef = useRef(0);
  const composerRef = useRef(null);
  const fileInputRef = useRef(null);
  const followTranscriptRef = useRef(true);
  const [awayFromLatest, setAwayFromLatest] = useState(false);
  // Scroll events fire for programmatic pins and scroll-anchoring adjustments
  // too, and during streaming either can measure a large distance-to-bottom
  // without the user touching anything; treating that as "user scrolled away"
  // was silently ending the auto-follow. Re-evaluate following only after
  // real user input (wheel, touch, scrollbar) marks the user as driving.
  const transcriptUserScrollingRef = useRef(false);
  // Only an explicit "回到最新" click animates. Session entry and stream
  // follow must land at the bottom without a visible scroll-through of the
  // transcript, and re-entering a long session must not reveal its top.
  const pinTranscriptToLatest = useCallback((smooth = false) => {
    const node = transcriptRef.current;
    if (!node) return;
    followTranscriptRef.current = true;
    scrollTranscriptToLatest(node, smooth);
    transcriptUserScrollingRef.current = false;
    setAwayFromLatest(false);
  }, []);
  const [visibleMessageLimit, setVisibleMessageLimit] = useState(INITIAL_TRANSCRIPT_MESSAGE_LIMIT);
  const chatTitle = realtimeInteractionEnabled ? "Lara说" : activeSession?.title || "选择或创建会话";
  const [realtimeViewMode, setRealtimeViewModeState] = useState(
    () => loadViewMode(activeSession?.session_id),
  );
  useEffect(() => {
    setRealtimeViewModeState(loadViewMode(activeSession?.session_id));
  }, [activeSession?.session_id]);
  const changeRealtimeViewMode = useCallback((mode) => {
    const next = normalizeViewMode(mode);
    setRealtimeViewModeState(next);
    storeViewMode(activeSession?.session_id, next);
    if (next === "front" && followTranscriptRef.current) {
      onMarkSpeakRead?.(activeSession?.session_id);
    }
  }, [activeSession?.session_id, onMarkSpeakRead]);
  const visibleMessages = useMemo(
    () => displayRowsForView(messages, realtimeInteractionEnabled ? realtimeViewMode : "off"),
    [messages, realtimeInteractionEnabled, realtimeViewMode],
  );
  const displayMessages = latestItems(visibleMessages, visibleMessageLimit);
  const hiddenMessageCount = Math.max(0, visibleMessages.length - displayMessages.length);

  // Loading an older history page prepends display items; the visible window
  // must grow by exactly those items in the same paint, or the user sees
  // nothing change. Stable message ids make the head count reliable, and the
  // pure-prepend check keeps live-to-history rebuilds (which swap or drop
  // ids) from silently unbounding the window.
  const previousMessagesRef = useRef(messages);
  useLayoutEffect(() => {
    const previous = previousMessagesRef.current;
    previousMessagesRef.current = messages;
    if (!previous.length || messages === previous || messages.length <= previous.length) {
      return;
    }
    const nextIds = new Set(messages.map((item) => item.id));
    if (!previous.every((item) => nextIds.has(item.id))) {
      return;
    }
    const previousIds = new Set(previous.map((item) => item.id));
    let headAdded = 0;
    for (const item of messages) {
      if (previousIds.has(item.id)) break;
      headAdded += 1;
    }
    if (headAdded > 0) {
      setVisibleMessageLimit((value) => value + headAdded);
    }
  }, [messages]);

  // Prepending above the scrollport shifts everything the user was looking
  // at; pin the first visible row back to its position once the new page has
  // rendered. The anchor only fires when that row actually moved, so live
  // tail appends never yank the viewport.
  const topAnchorRef = useRef(null);
  const handleLoadEarlierClick = () => {
    const node = transcriptRef.current;
    const rows = node ? Array.from(node.querySelectorAll(":scope > [data-message-id]")) : [];
    const firstVisible = rows.find((row) => row.offsetTop + row.offsetHeight > node.scrollTop) || rows[0] || null;
    topAnchorRef.current = node && firstVisible
      ? { id: firstVisible.dataset.messageId, offsetTop: firstVisible.offsetTop, scrollTop: node.scrollTop }
      : null;
    if (historyRemaining <= 0) {
      // Everything mapped is already loaded; reveal more of it locally.
      setVisibleMessageLimit((value) => value + INITIAL_TRANSCRIPT_MESSAGE_LIMIT);
    }
    onLoadEarlier?.();
  };
  useLayoutEffect(() => {
    const anchor = topAnchorRef.current;
    if (!anchor) {
      return;
    }
    const node = transcriptRef.current;
    const target = node?.querySelector(`:scope > [data-message-id="${CSS.escape(anchor.id)}"]`);
    if (!node || !target) {
      topAnchorRef.current = null;
      return;
    }
    if (target.offsetTop === anchor.offsetTop) {
      // The transcript did not grow above the anchor yet (the fetch may still
      // be in flight); keep the anchor armed for the next paint.
      return;
    }
    node.scrollTop = anchor.scrollTop + (target.offsetTop - anchor.offsetTop);
    topAnchorRef.current = null;
  }, [messages, visibleMessageLimit]);

  // The entrance animation plays only for messages appended to the session
  // view the user is already looking at; see enteringMessageIds.
  const messageEntryRef = useRef({ sessionId: undefined, ids: [] });
  const enteringMessageIds = useMemo(
    () => computeEnteringMessageIds(messageEntryRef.current, activeSession?.session_id, messages),
    [messages, activeSession?.session_id],
  );
  useEffect(() => {
    messageEntryRef.current = {
      sessionId: activeSession?.session_id,
      ids: messages.map((message) => message.id),
    };
  });

  useEffect(() => {
    if (followTranscriptRef.current) pinTranscriptToLatest();
  }, [messages, activityCollapseToken]);
  // Content can also grow after that scroll effect measured it: tool groups
  // expanding from their own effect land a render later, image attachments
  // load without intrinsic size, and panel resizes change the scrollport.
  // While the user is following, keep the transcript pinned through all of
  // them; the scrollport itself never fires the observer for scrollTop
  // changes, so this cannot loop.
  const transcriptResizeRef = useRef(null);
  useEffect(() => {
    const node = transcriptRef.current;
    if (!node || typeof ResizeObserver === "undefined") {
      return undefined;
    }
    const observer = new ResizeObserver(() => {
      if (followTranscriptRef.current) {
        pinTranscriptToLatest();
      }
    });
    observer.observe(node);
    transcriptResizeRef.current = observer;
    return () => {
      transcriptResizeRef.current = null;
      observer.disconnect();
    };
  }, []);
  useEffect(() => {
    const node = transcriptRef.current;
    const observer = transcriptResizeRef.current;
    if (!node || !observer) {
      return;
    }
    for (const child of node.children) {
      observer.observe(child);
    }
  }, [visibleMessages, activityCollapseToken]);
  // Layout phase: the pin lands before the first paint, so re-entering a
  // long session never shows the top of the transcript or a scroll-through.
  useLayoutEffect(() => {
    followTranscriptRef.current = true;
    setAwayFromLatest(false);
    setVisibleMessageLimit(INITIAL_TRANSCRIPT_MESSAGE_LIMIT);
    pinTranscriptToLatest();
  }, [activeSession?.session_id]);
  useEffect(() => {
    const input = composerRef.current;
    if (input) { input.style.height = "auto"; input.style.height = `${Math.min(input.scrollHeight, 200)}px`; }
  }, [draft]);

  async function submit() {
    const text = draft.trim();
    const attachments = pendingAttachments;
    if (sendingRef.current || configuring) {
      return;
    }
    setConfigError("");
    const attachmentKey = JSON.stringify(attachments);
    const previous = deliveryRetries.get(activeSession?.session_id);
    const retry = previous?.text === text && previous.attachmentKey === attachmentKey;
    if (running || (realtimeInteractionEnabled && retry)) {
      if (running && !steeringReady && !retry) return;
      // An empty composer shows the stop action, so Enter must not send an
      // empty steering instruction behind the user's back.
      if (!text && !attachments.length) return;
      sendingRef.current = true;
      setSending(true);
      // The input id also keys the runtime's idempotency window, so a failed
      // submit retries the same input; a cleared composer starts a new one.
      const input = retry ? previous : { text, attachmentKey, inputId: crypto.randomUUID() };
      deliveryRetries.set(activeSession.session_id, input);
      try {
        await onSteering(text, input.inputId, attachments);
        updateDraft("");
        setPendingAttachments([]);
        deliveryRetries.delete(activeSession?.session_id);
        followTranscriptRef.current = true;
      } catch (err) {
        setConfigError(readableError(err));
      } finally {
        sendingRef.current = false;
        setSending(false);
      }
      return;
    }
    // A paused session resumes on an empty send; typing a message starts a
    // new turn on top of the same conversation either way.
    deliveryRetries.delete(activeSession?.session_id);
    const resume = !text && !attachments.length && resumable;
    if (!text && !attachments.length && !resume) {
      return;
    }
    updateDraft("");
    setPendingAttachments([]);
    followTranscriptRef.current = true;
    onSendMessage(text, null, attachments, { resume });
  }

  async function pickFiles(event) {
    const files = Array.from(event.target.files || []);
    event.target.value = "";
    if (!files.length) return;
    const paths = files.map((file) => {
      // Electron 32+ removed File.path; the preload bridges webUtils for it.
      const path = window.laraDesktop?.pathForFile?.(file) || file.path || file.name;
      return path;
    });
    setPendingAttachments((items) => {
      const next = [...items];
      for (const path of paths) {
        if (!next.includes(path) && next.length < 10) next.push(path);
      }
      return next;
    });
    composerRef.current?.focus();
  }

  // Clipboard and drag-drop files have no workspace path, so their bytes go
  // through the upload API and land inside the workspace's .lara/uploads.
  async function uploadFiles(files) {
    if (sendingRef.current || configuring) return;
    const room = 10 - pendingAttachments.length;
    if (room <= 0) {
      setConfigError("附件数量已达上限（10 个）");
      return;
    }
    const accepted = files.slice(0, room);
    setConfigError("");
    setUploadingCount((count) => count + accepted.length);
    const uploaded = [];
    try {
      for (const file of accepted) {
        uploaded.push(await api.uploadAttachment({ file, scopeId: selectedScope }));
      }
    } catch (err) {
      setConfigError(readableError(err));
    } finally {
      setUploadingCount((count) => Math.max(0, count - accepted.length));
    }
    if (uploaded.length) {
      setPendingAttachments((items) => {
        const next = [...items];
        for (const item of uploaded) {
          if (!next.includes(item.path) && next.length < 10) next.push(item.path);
        }
        return next;
      });
      composerRef.current?.focus();
    }
  }

  function handleComposerPaste(event) {
    const files = filesFromDataTransfer(event.clipboardData);
    if (files.length) {
      event.preventDefault();
      void uploadFiles(files);
    }
  }

  // Removing a pending chip also deletes the stored upload, so pasted media
  // does not keep piling up inside the project's .lara/uploads. Files picked
  // from the workspace are only referenced, never deleted here.
  async function removePendingAttachment(path) {
    setPendingAttachments((items) => items.filter((item) => item !== path));
    if (!isUploadedAttachment(path)) return;
    try {
      await api.deleteUpload(selectedScope, path);
    } catch (err) {
      setConfigError(readableError(err));
    }
  }

  function handleComposerDrop(event) {
    setDragOver(false);
    const files = filesFromDataTransfer(event.dataTransfer);
    if (files.length) {
      event.preventDefault();
      void uploadFiles(files);
    }
  }

  return (
    <section className={`chat${empty ? " chat-empty" : ""}${realtimeInteractionEnabled ? " realtime-chat" : ""}`} aria-label={realtimeInteractionEnabled ? "Lara说" : "对话"}>
      <header className="chat-header">
        <div className="chat-title">
          <h2 title={chatTitle}>{chatTitle}</h2>
          <p>
            <span title={settings.workspace_root}>{realtimeInteractionEnabled ? "独立会话" : activeSession?.scope_id === "conversation" ? "独立对话" : shortPath(settings.workspace_root) || "未选择项目"}</span>
            <span aria-hidden="true"> · </span>{activeSession?.model_group_name || settings.default_model_group || "未配置组"}
            <span aria-hidden="true"> / </span>{activeSession?.selected_model_key || primaryModel(settings)}
          </p>
        </div>
        {/* Remounts on status change so the entrance animation marks each transition. */}
        {realtimeInteractionEnabled && (
          <div className="realtime-view-toggle" role="group" aria-label="视图切换">
            <button type="button" className={realtimeViewMode === "front" ? "active" : ""} aria-pressed={realtimeViewMode === "front"} onClick={() => changeRealtimeViewMode("front")}>对话</button>
            <button type="button" className={realtimeViewMode === "back" ? "active" : ""} aria-pressed={realtimeViewMode === "back"} onClick={() => changeRealtimeViewMode("back")}>后台</button>
          </div>
        )}
        {realtimeInteractionEnabled && (
          <button type="button" className="realtime-details-toggle" aria-expanded={detailsOpen} onClick={onToggleDetails}>执行详情</button>
        )}
        <div key={status} className={`status-pill ${statusTone(status)}`}>{realtimeInteractionEnabled && running ? "任务进行中" : statusLabel(status)}</div>
      </header>

      <div className="transcript" ref={transcriptRef} onScroll={(event) => {
        const node = event.currentTarget;
        const previousTop = previousScrollTopRef.current;
        previousScrollTopRef.current = node.scrollTop;
        if (!transcriptUserScrollingRef.current) return;
        followTranscriptRef.current = node.scrollHeight - node.scrollTop - node.clientHeight < 64;
        setAwayFromLatest(!followTranscriptRef.current);
        // Infinite scroll: only an upward user scroll entering the top band
        // pulls the next page, so anchor restores and programmatic pins
        // (which move scrollTop down or are not user-driven) cannot loop it.
        if (
          historyRemaining > 0
          && !historyLoading
          && node.scrollTop <= TRANSCRIPT_AUTO_LOAD_TOP_PX
          && node.scrollTop < previousTop
        ) {
          handleLoadEarlierClick();
        }
      }} onWheel={() => { transcriptUserScrollingRef.current = true; }} onTouchStart={() => { transcriptUserScrollingRef.current = true; }} onPointerDown={(event) => {
        // Scrollbar drags target the scrollport itself; clicks on message
        // content bubble from children and must not end the auto-follow.
        if (event.target === event.currentTarget) transcriptUserScrollingRef.current = true;
      }}>
        {(hiddenMessageCount > 0 || historyRemaining > 0) && (
          <button
            className="load-earlier-messages"
            type="button"
            disabled={historyLoading}
            onClick={handleLoadEarlierClick}
          >
            {historyLoading
              ? "正在加载更早消息…"
              : historyRemaining > 0
                ? `显示更早消息（未加载 ${historyRemaining} 条）`
                : `显示更早消息（还有 ${hiddenMessageCount} 条）`}
          </button>
        )}
        {displayMessages.map((message) => (
          <MediaSourceScopeContext.Provider key={message.id} value={mediaScope}>
            <MessageRow message={message} entering={enteringMessageIds.has(message.id)} activityCollapseToken={activityCollapseToken} api={api} scopeId={selectedScope} onForkAtMessage={handleForkAtMessage} fileChanges={fileChanges} onOpenFileChange={onOpenFileChange} viewMode={realtimeInteractionEnabled ? realtimeViewMode : "off"} />
          </MediaSourceScopeContext.Provider>
        ))}
        {!realtimeInteractionEnabled && pendingSteerings.map((item) => (
          <article className="message user message-enter pending-steering" key={`pending-${item.inputId}`}>
            <div className="bubble">
              <span className="pending-steering-label">{pendingSteeringLabel(item)}</span>
              {item.text}
              {Array.isArray(item.attachments) && item.attachments.length > 0 && (
                <span className="message-attachments">
                  {item.attachments.map((path) => (
                    <AttachmentPreview key={path} api={api} scopeId={selectedScope} path={path} variant="message" />
                  ))}
                </span>
              )}
            </div>
          </article>
        ))}
      </div>

      {approvals.map((approval) => (
        <aside className="approval-card" key={approval.approval_id} aria-live="assertive">
          <div>
            <span className="approval-kicker">执行已暂停</span>
            <strong>{approval.tool_name}</strong>
            <code>{safeJsonStringify(approval.arguments || {})}</code>
          </div>
          <div className="approval-actions">
            <button className="plain-action" type="button" onClick={() => onApproval(approval, false)}>拒绝</button>
            <button className="send" type="button" onClick={() => onApproval(approval, true)}>批准一次</button>
          </div>
        </aside>
      ))}

      <footer className={`composer${realtimeInteractionEnabled ? " realtime-composer" : ""}`}>
        {empty && realtimeInteractionEnabled && status === "Loading" && (
          <p className="realtime-history-loading" role="status">正在加载对话…</p>
        )}
        {empty && !(realtimeInteractionEnabled && status === "Loading") && (
          <div className="welcome">
            <span className="welcome-eyebrow">LARA WORKSPACE</span>
            <h3>从一个任务开始</h3>
            <p>描述你的目标，Lara 会结合当前项目分析、执行并整理结果。</p>
            <div className="starter-actions">{["介绍这个项目的结构", "检查当前代码中的问题", "梳理待完成的工作"].map((prompt) => <button key={prompt} type="button" onClick={() => { updateDraft(prompt); composerRef.current?.focus(); }}>{prompt}<ArrowUp size={16} aria-hidden="true" /></button>)}</div>
          </div>
        )}

        {awayFromLatest && <button className="jump-latest" type="button" onClick={() => { pinTranscriptToLatest(true); if (realtimeInteractionEnabled && realtimeViewMode === "front") onMarkSpeakRead(activeSession?.session_id); }}><ArrowDown size={14} aria-hidden="true" />{speakUnreadCount && realtimeInteractionEnabled ? `${speakUnreadCount} 条新发言` : "回到最新"}</button>}
        {running && liveRunSummary && (
          <div className="composer-turn-changes" role="status">
            <FileDiff size={14} aria-hidden="true" />
            <span>本轮已改动 {liveRunSummary.fileCount} 个文件 · {liveRunSummary.changeCount} 处</span>
            {(liveRunSummary.additions != null || liveRunSummary.deletions != null) && (
              <span className="turn-changes-counts">
                {liveRunSummary.additions != null ? ` +${liveRunSummary.additions}` : ""}
                {liveRunSummary.deletions != null ? ` −${liveRunSummary.deletions}` : ""}
              </span>
            )}
          </div>
        )}
        <div className="composer-surface">
        <div className={`composer-box${dragOver ? " drag-over" : ""}`}
          onDragOver={(event) => { if (dataTransferHasFiles(event.dataTransfer)) { event.preventDefault(); setDragOver(true); } }}
          onDragLeave={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) setDragOver(false); }}
          onDrop={handleComposerDrop}
        >
          {pendingAttachments.length > 0 && (
            <div className="attachment-chips">
              {pendingAttachments.map((path) => (
                <AttachmentChip key={path} path={path} scopeId={selectedScope} api={api} onRemove={() => void removePendingAttachment(path)} />
              ))}
            </div>
          )}
          <textarea
            ref={composerRef}
            aria-label="任务内容"
            disabled={sending || configuring}
            placeholder={running ? (steeringReady ? (realtimeInteractionEnabled ? "输入追问…" : "追加指令，立即打断当前步骤并调整方向…") : "正在连接执行，可以先输入…") : resumable ? "会话已暂停：点击发送继续上次任务，或输入新指令…" : "描述任务，或继续追问…"}
            value={draft}
            onChange={(event) => updateDraft(event.target.value)}
            onPaste={handleComposerPaste}
            onKeyDown={(event) => {
              if (shouldSubmitComposer(event)) {
                event.preventDefault();
                submit();
              }
            }}
          />
        </div>
        <div className="composer-context">
          {!empty ? <span className="composer-option" title={realtimeInteractionEnabled ? "Lara说" : selectedScope === "conversation" ? "独立对话" : selectedScope.slice(8)}>
            <FolderCode size={14} aria-hidden="true" />
            {realtimeInteractionEnabled ? "Lara说" : selectedScope === "conversation" ? "独立对话" : projects.find((project) => scopeIdFromWorkspace(project.workspace_root) === selectedScope)?.label || shortPath(selectedScope.slice(8))}
          </span> : <ComposerMenu label="任务项目" icon={<FolderCode size={14} aria-hidden="true" />} value={selectedScope} disabled={running || configuring} onChange={(value) => {
              if (value === "browse") void configure(() => onChooseProject());
              else void configure(() => onSelectProject(value === "conversation" ? { scope_id: "conversation" } : { scope_id: value, workspace_root: value.slice(8) }));
            }} options={[
              { value:"conversation", label:"独立对话" },
              ...(settings.workspace_root && !projects.some((project) => projectPathKey(project.workspace_root) === projectPathKey(settings.workspace_root)) ? [{ value:scopeIdFromWorkspace(settings.workspace_root), label:shortPath(settings.workspace_root), description:settings.workspace_root }] : []),
              ...projects.map((project) => ({ value:scopeIdFromWorkspace(project.workspace_root), label:project.label || shortPath(project.workspace_root), description:project.workspace_root })),
              { value:"browse", label:"选择其他文件夹…", action:true },
            ]} />}
          <ComposerMenu label="任务权限（全局）" title="全局权限设置，对后续新运行生效" value={settings.approvals_enabled === false ? "full" : "ask"} disabled={running || configuring} onChange={(value) => void configure(() => onChangePermissions(value === "ask"))}
            options={[{ value:"ask", label:"逐次审批" }, { value:"full", label:"完全访问" }]} />
          {(() => {
            // One cascading picker serves both composer states with the same
            // code path: picking an entry fixes the group and preferred model
            // for a new chat, or moves the live chat onto another group/model
            // for its next run. An untouched menu equals the primary model
            // (the backend seeds new sessions with models[0]).
            const groups = settings.model_groups || {};
            const pendingGroup = pendingNewModelGroup || settings.default_model_group || "";
            const value = activeSession
              ? activeSession.selected_model_key || ""
              : pendingNewModelKey || (groups[pendingGroup]?.models || [])[0] || "";
            const options = modelGroupMenuOptions(settings, activeSession?.selectable_models || []);
            const [label, title, onSelect] = activeSession
              ? ["首选模型", "悬停模型组选择其中的首选模型；切换模型组对下一次运行生效", (option) => void configure(() => onChangeModel(option))]
              : ["模型组", "悬停模型组选择其中的首选模型；模型组在对话创建后固定", onSelectNewModel];
            return <ComposerMenu label={label} title={title} value={value} disabled={running || configuring} onSelect={onSelect} options={options} />;
          })()}
          <div className="composer-send-actions">
            <input ref={fileInputRef} type="file" multiple hidden aria-hidden="true" tabIndex={-1} onChange={(event) => void pickFiles(event)} />
            <button className="attach" aria-label="添加附件" title="添加工作区文件作为附件（图片/视频原生识别，其他文件转 XML）" disabled={sending || configuring || pendingAttachments.length >= 10} type="button" onClick={() => fileInputRef.current?.click()}>
              <Paperclip aria-hidden="true" />
            </button>
            {(uploadingCount > 0 || running || resumable) && <span className="composer-hint">{uploadingCount > 0 ? `正在上传附件…（${uploadingCount}）` : running ? (steeringReady ? (realtimeInteractionEnabled ? "Enter 发送 · 可在任务运行时追问" : "Enter 发送 · 立即打断当前步骤") : "正在连接执行，连接后可发送") : "点击发送继续上次任务 · 输入文字则开始新指令"}</span>}
            <ContextGauge
              usedTokens={contextUsedTokens}
              totalTokens={settings.context_window}
              triggerRatio={settings.context_compression_trigger_ratio}
              compressionCount={contextCompressions}
              eternalMemory={activeSession?.eternal_memory_enabled === true}
              running={running}
              compressing={compressingContext}
              onCompress={compressContext}
            />
            {/* One adaptive action button: while a run is active, an empty
                composer shows stop (nothing to send) and text or attachments
                swap it to the send/steer action. */}
            {running && onCancelTurn && composerAction(running, steeringReady, Boolean(draft.trim()) || pendingAttachments.length > 0) === "stop" ? <button className="stop" aria-label="取消当前任务" title="取消当前任务（输入内容后切换为发送）" disabled={cancelling} type="button" onClick={() => {
              if (cancelling) return;
              setCancelling(true);
              Promise.resolve(onCancelTurn()).catch((err) => setConfigError(readableError(err))).finally(() => setCancelling(false));
            }}>
              <Square aria-hidden="true" />
            </button> : <button className="send" aria-label={running ? (steeringReady ? "发送" : "正在连接") : resumable ? "继续上次任务" : "发送"} title={running ? (steeringReady ? "发送" : "正在连接") : resumable ? "继续上次任务" : "发送"} disabled={(running && !steeringReady) || sending || configuring || uploadingCount > 0 || (!draft.trim() && !pendingAttachments.length && !resumable)} type="button" onClick={submit}>
              <ArrowUp aria-hidden="true" />
            </button>}
          </div>
        </div>
        {configError && <p className="composer-config-error" role="alert">{configError}</p>}
        </div>
      </footer>
    </section>
  );
}

const CONTEXT_GAUGE_PRESS_MS = 600;
const CONTEXT_GAUGE_RADIUS = 8;
const CONTEXT_GAUGE_CIRCUMFERENCE = 2 * Math.PI * CONTEXT_GAUGE_RADIUS;

// Battery-style context window ring at the composer's send actions. The fill
// tracks the run's last input estimate against the configured window; hover
// shows the raw numbers, and a long press (600ms) asks the backend to
// compress the session now. A quick click is deliberately a no-op so an
// accidental tap cannot trigger a model round trip.
function ContextGauge({ usedTokens, totalTokens, triggerRatio, compressionCount = 0, eternalMemory = false, running = false, compressing = false, onCompress = () => {} }) {
  const state = contextGaugeState({ usedTokens, totalTokens, triggerRatio });
  const pressTimerRef = useRef(null);
  const [pressing, setPressing] = useState(false);
  const clearPress = useCallback(() => {
    if (pressTimerRef.current) {
      clearTimeout(pressTimerRef.current);
      pressTimerRef.current = null;
    }
    setPressing(false);
  }, []);
  useEffect(() => clearPress, [clearPress]);
  if (!state.visible) return null;
  // Keyboard users cannot hold a pointer down: Enter/Space compress directly,
  // mirroring the deliberate-action bar of the long press.
  const actionable = !running && !eternalMemory && !compressing;
  const detailLines = [
    `总上下文窗口 ${formatCount(totalTokens)} tokens`,
    state.hasUsage
      ? `已使用 ${formatCount(usedTokens)} tokens（${state.percent}%）`
      : "尚无模型调用，暂无上下文使用",
    ...(compressionCount > 0 ? [`已自动压缩 ${compressionCount} 次`] : []),
  ];
  if (eternalMemory) detailLines.push("记忆投影会话：上下文由快照管理，不支持手动压缩");
  else if (running) detailLines.push("任务运行中，结束后可长按立即压缩");
  else if (actionable) detailLines.push("长按立即压缩上下文");
  const dash = state.ratio * CONTEXT_GAUGE_CIRCUMFERENCE;
  return (
    <button
      type="button"
      className={`context-gauge${pressing ? " pressing" : ""}${compressing ? " compressing" : ""}`}
      aria-label="上下文窗口占用"
      title={detailLines.join("\n")}
      disabled={compressing}
      onPointerDown={(event) => {
        if (!actionable || event.button !== 0) return;
        setPressing(true);
        pressTimerRef.current = setTimeout(() => {
          pressTimerRef.current = null;
          setPressing(false);
          onCompress();
        }, CONTEXT_GAUGE_PRESS_MS);
      }}
      onPointerUp={clearPress}
      onPointerLeave={clearPress}
      onPointerCancel={clearPress}
      onKeyDown={(event) => {
        if ((event.key === "Enter" || event.key === " ") && actionable) {
          event.preventDefault();
          onCompress();
        }
      }}
      onContextMenu={(event) => event.preventDefault()}
    >
      <svg viewBox="0 0 20 20" aria-hidden="true">
        <circle className="context-gauge-track" cx="10" cy="10" r={CONTEXT_GAUGE_RADIUS} />
        <circle
          className={`context-gauge-fill tier-${state.tier}`}
          cx="10"
          cy="10"
          r={CONTEXT_GAUGE_RADIUS}
          strokeDasharray={`${dash} ${CONTEXT_GAUGE_CIRCUMFERENCE - dash}`}
        />
      </svg>
    </button>
  );
}

// Composer menus render flat option lists; an option may carry `children`
// to cascade a fixed-positioned submenu to the item's right (clipped popups
// cannot host it). `onSelect`, when provided, receives the whole picked
// option object instead of just its value — the cascading group/model menu
// needs the group context that a bare model key cannot carry.
function ComposerMenu({ label, title, icon, value, options, disabled, onChange, onSelect }) {
  const [open, setOpen] = useState(false);
  const [submenuFor, setSubmenuFor] = useState(null);
  const [submenuPos, setSubmenuPos] = useState(null);
  const rootRef = useRef(null);
  const triggerRef = useRef(null);
  const menuRef = useRef(null);
  const findOption = (key) => {
    for (const option of options) {
      if (option.value === key) return option;
      const child = option.children?.find((child) => child.value === key);
      if (child) return child;
    }
    return null;
  };
  const openSubmenu = (option, row) => {
    const rect = row.getBoundingClientRect();
    const width = 280;
    let left = rect.right + 4;
    if (left + width > window.innerWidth - 8) left = rect.left - width - 4;
    const height = Math.min(240, (option.children?.length || 1) * 44 + 12);
    const top = Math.max(8, Math.min(rect.top, window.innerHeight - height - 8));
    setSubmenuPos({ left, top });
    setSubmenuFor(option.value);
  };
  const pick = (option) => {
    setOpen(false);
    triggerRef.current?.focus();
    if (onSelect) onSelect(option);
    else if (option.value !== value) onChange(option.value);
  };
  useEffect(() => {
    if (!open) return;
    const items = menuRef.current?.querySelectorAll(':scope > .composer-menu-row > button');
    const selected = options.findIndex((option) => option.value === value || option.children?.some((child) => child.value === value));
    items?.[Math.max(0, selected)]?.focus();
    const dismiss = (event) => { if (!rootRef.current?.contains(event.target)) setOpen(false); };
    document.addEventListener("pointerdown", dismiss);
    return () => document.removeEventListener("pointerdown", dismiss);
  }, [open]);
  useEffect(() => { if (disabled) setOpen(false); }, [disabled]);
  useEffect(() => { if (!open) setSubmenuFor(null); }, [open]);
  const selectedOption = findOption(value);
  return <div className="composer-menu" ref={rootRef} onBlur={(event) => {
    if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false);
  }}>
    <button ref={triggerRef} className="composer-menu-trigger" type="button" title={title} aria-label={label} aria-haspopup="menu" aria-expanded={open} disabled={disabled}
      onClick={() => setOpen((current) => !current)} onKeyDown={(event) => {
        if (event.key === "ArrowDown" || event.key === "ArrowUp") { event.preventDefault(); setOpen(true); }
      }}>
      {icon}<span>{selectedOption?.label || label}</span><ChevronRight size={12} className="composer-menu-chevron" aria-hidden="true" />
    </button>
    {open && <div ref={menuRef} className="composer-menu-popup" role="menu" aria-label={label} onKeyDown={(event) => {
      if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); setOpen(false); triggerRef.current?.focus(); }
      const items = Array.from(menuRef.current.querySelectorAll(':scope > .composer-menu-row > button'));
      const index = items.indexOf(document.activeElement);
      const target = event.key === "ArrowDown" ? (index + 1) % items.length : event.key === "ArrowUp" ? (index - 1 + items.length) % items.length : event.key === "Home" ? 0 : event.key === "End" ? items.length - 1 : -1;
      if (target >= 0) { event.preventDefault(); items[target]?.focus(); }
    }}>
      <div className="composer-menu-heading">{label}</div>
      {options.map((option) => {
        const children = Array.isArray(option.children) && option.children.length ? option.children : null;
        const submenuOpen = Boolean(children) && submenuFor === option.value;
        const checked = option.action ? undefined : option.value === value || Boolean(children?.some((child) => child.value === value));
        return <div key={option.value} className="composer-menu-row" onMouseEnter={(event) => {
          if (children) openSubmenu(option, event.currentTarget);
          else setSubmenuFor(null);
        }}>
          <button type="button" tabIndex={-1} role={option.action ? "menuitem" : "menuitemradio"} aria-checked={checked}
            aria-haspopup={children ? "menu" : undefined} aria-expanded={children ? submenuOpen : undefined}
            className={`composer-menu-item${option.action ? " menu-action" : ""}`} title={option.description}
            onKeyDown={(event) => {
              if (children && event.key === "ArrowRight") {
                event.preventDefault();
                const row = event.currentTarget.closest(".composer-menu-row");
                openSubmenu(option, row);
                requestAnimationFrame(() => row.querySelector(".composer-menu-submenu button")?.focus());
              }
            }}
            onClick={() => pick(children ? (option.select || children[0]) : option)}>
            <span>{option.label}{option.description && <small>{option.description}</small>}</span>
            {children ? <ChevronRight size={14} aria-hidden="true" /> : Boolean(checked) && <Check size={14} aria-hidden="true" />}
            {option.action && <Folder size={14} aria-hidden="true" />}
          </button>
          {submenuOpen && <div className="composer-menu-submenu" role="menu" aria-label={option.label} style={submenuPos} onKeyDown={(event) => {
            if (event.key === "Escape" || event.key === "ArrowLeft") {
              event.preventDefault(); event.stopPropagation();
              setSubmenuFor(null);
              event.currentTarget.closest(".composer-menu-row")?.querySelector("button")?.focus();
              return;
            }
            const items = Array.from(event.currentTarget.querySelectorAll('[role^="menuitem"]'));
            const index = items.indexOf(document.activeElement);
            const target = event.key === "ArrowDown" ? (index + 1) % items.length : event.key === "ArrowUp" ? (index - 1 + items.length) % items.length : -1;
            if (target >= 0) { event.preventDefault(); items[target]?.focus(); }
          }}>
            {children.map((child) => <button key={child.value} type="button" tabIndex={-1} role="menuitemradio" aria-checked={child.value === value}
              className="composer-menu-item" title={child.description}
              onClick={() => pick(child)}>
              <span>{child.label}{child.description && <small>{child.description}</small>}</span>
              {child.value === value && <Check size={14} aria-hidden="true" />}
            </button>)}
          </div>}
        </div>;
      })}
    </div>}
  </div>;
}

// One composer attachment card shared by every media type: a 48x48 body
// (image thumbnail or type icon) with the remove action pinned to its
// top-right corner, and the original file name below at the body's width.
export function AttachmentChip({ path, scopeId, api, onRemove }) {
  return (
    <span className="attachment-chip" title={path}>
      <span className="attachment-chip-body">
        <AttachmentPreview api={api} scopeId={scopeId} path={path} variant="chip" />
        <button type="button" className="attachment-chip-remove" aria-label={`移除附件 ${path}`} onClick={onRemove}>
          <X size={10} aria-hidden="true" />
        </button>
      </span>
      <span className="attachment-chip-name">{attachmentDisplayName(path)}</span>
    </span>
  );
}

// Multimedia attachments show as thumbnails (images) or type icons
// (video/audio) instead of file-name text; the stored upload's bytes come
// from /uploads/content. Documents (md/txt/pdf) show a document icon,
// everything else keeps the plain paperclip chip.
// A failed preview (file deleted, scope switched) degrades to the icon chip.
function AttachmentPreview({ api, scopeId, path, variant }) {
  const [failed, setFailed] = useState(false);
  const mediaType = attachmentMediaType(path);
  const name = attachmentDisplayName(path);
  if (mediaType === "image" && !failed) {
    return (
      <img
        className={`attachment-thumb attachment-thumb-${variant}`}
        src={api.uploadContentUrl(scopeId, path)}
        alt={name}
        title={path}
        onError={() => setFailed(true)}
      />
    );
  }
  const Icon = mediaType === "video" ? Film : mediaType === "audio" ? Music : isDocumentAttachment(path) ? FileText : Paperclip;
  return (
    <span className={`attachment-icon attachment-icon-${variant}`} title={path} role="img" aria-label={name}>
      <Icon size={variant === "message" ? 14 : 26} aria-hidden="true" />
    </span>
  );
}

// Native media blocks on transcript messages (assistant output today; user
// media renders through its attachment paths instead). Inline blocks carry
// base64 bytes in the message payload, uploads resolve through /uploads,
// and anything else degrades to an icon so the bubble never breaks.
function validMediaBlocks(media) {
  return (Array.isArray(media) ? media : []).filter(
    (block) => block && typeof block === "object" && block.type === "media",
  );
}

function mediaBlockSrc(block, api, scopeId) {
  const source = block?.source || {};
  if (source.kind === "inline" && typeof source.base64_data === "string" && source.base64_data) {
    return `data:${block.mime_type || "application/octet-stream"};base64,${source.base64_data}`;
  }
  if (source.kind === "resource" && typeof source.uri === "string" && source.uri && isUploadedAttachment(source.uri)) {
    return api?.uploadContentUrl ? api.uploadContentUrl(scopeId, source.uri) : "";
  }
  if (source.kind === "url" && typeof source.url === "string" && source.url) {
    return source.url;
  }
  return "";
}

// Interactive image display shared by transcript media blocks and markdown
// images: a small thumbnail, hover ghost buttons for copy-to-clipboard and
// download, and a click-to-zoom lightbox. Clipboard write needs PNG bytes,
// so other formats are re-encoded through a canvas first.
const MEDIA_IMAGE_EXTENSIONS = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp", "image/bmp": "bmp", "image/avif": "avif" };

function mediaImageExtension(src) {
  const match = String(src || "").match(/^data:image\/([a-z+]+)/i);
  return MEDIA_IMAGE_EXTENSIONS[`image/${match?.[1]?.toLowerCase()}`] || "png";
}

async function fetchImageBlob(src) {
  const response = await fetch(src);
  return response.blob();
}

function MediaImageView({ src, alt = "", title, thumbClassName, onError }) {
  const [zoomed, setZoomed] = useState(false);
  const [notice, setNotice] = useState("");
  const noticeTimerRef = useRef(null);
  useEffect(() => () => window.clearTimeout(noticeTimerRef.current), []);
  useEffect(() => {
    if (!zoomed) return undefined;
    const onKey = (event) => {
      if (event.key === "Escape") setZoomed(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [zoomed]);

  if (!src) return null;

  function flashNotice(text) {
    setNotice(text);
    window.clearTimeout(noticeTimerRef.current);
    noticeTimerRef.current = window.setTimeout(() => setNotice(""), 1400);
  }

  async function copyImage() {
    try {
      let blob = await fetchImageBlob(src);
      if (blob.type !== "image/png") {
        blob = await toPngBlob(blob);
      }
      await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
      flashNotice("已复制到剪贴板");
    } catch {
      flashNotice("复制失败");
    }
  }

  function downloadImage() {
    const anchor = document.createElement("a");
    anchor.href = src;
    anchor.download = `lara-image-${Date.now()}.${mediaImageExtension(src)}`;
    anchor.click();
  }

  return (
    <span className="media-image-frame">
      <img
        src={src}
        alt={alt}
        title={title || alt}
        className={thumbClassName}
        onClick={() => setZoomed(true)}
        onError={onError}
      />
      <span className="media-image-actions" onClick={(event) => event.stopPropagation()}>
        <button type="button" className="media-image-action" title="复制图片" aria-label="复制图片" onClick={() => void copyImage()}>
          <Copy size={13} aria-hidden="true" />
        </button>
        <button type="button" className="media-image-action" title="下载图片" aria-label="下载图片" onClick={downloadImage}>
          <Download size={13} aria-hidden="true" />
        </button>
      </span>
      {notice && <span className="media-image-notice" role="status">{notice}</span>}
      {zoomed && createPortal(
        <div className="media-lightbox" role="dialog" aria-modal="true" aria-label="查看大图" onClick={() => setZoomed(false)}>
          <img src={src} alt={alt} onClick={(event) => event.stopPropagation()} />
          <button
            type="button"
            className="media-image-action media-lightbox-close"
            aria-label="关闭大图"
            onClick={() => setZoomed(false)}
          >
            <X size={16} aria-hidden="true" />
          </button>
        </div>,
        document.body,
      )}
    </span>
  );
}

function MediaBlockView({ block, api, scopeId }) {
  const [failed, setFailed] = useState(false);
  const name = `${block.media_type || "media"} · ${block.mime_type || "未知类型"}`;
  const src = mediaBlockSrc(block, api, scopeId);
  if (!src || failed) {
    const Icon = block.media_type === "video" ? Film : block.media_type === "audio" ? Music : ImageIcon;
    return (
      <span className="media-fallback" title={name} role="img" aria-label={name}>
        <Icon size={14} aria-hidden="true" />
        <span>媒体无法预览</span>
      </span>
    );
  }
  if (block.media_type === "image") {
    return (
      <MediaImageView
        src={src}
        alt={name}
        title={name}
        thumbClassName="message-media-image"
        onError={() => setFailed(true)}
      />
    );
  }
  if (block.media_type === "video") {
    return <video className="message-media-video" src={src} controls preload="metadata" title={name} onError={() => setFailed(true)} />;
  }
  if (block.media_type === "audio") {
    return <audio className="message-media-audio" src={src} controls preload="metadata" title={name} onError={() => setFailed(true)} />;
  }
  return null;
}

export function MediaContent({ media, api, scopeId }) {
  const blocks = validMediaBlocks(media);
  if (!blocks.length) return null;
  return (
    <span className="message-media">
      {blocks.map((block, index) => (
        <MediaBlockView key={index} block={block} api={api} scopeId={scopeId} />
      ))}
    </span>
  );
}

// Memoized: during streaming every applied delta re-renders the transcript
// once per frame, and only the active assistant message actually changes.
const MessageRow = memo(function MessageRow({ message, entering = false, activityCollapseToken, api, scopeId = "", onForkAtMessage, fileChanges = [], onOpenFileChange, viewMode = "front" }) {
  if (message.role === "activity") {
    return <ActivityMessage message={message} collapseToken={activityCollapseToken} api={api} />;
  }
  if (message.role === "resume") {
    // The resume signal is a real user message the model receives, but it is
    // not a conversational turn: show it only as a system reminder line.
    return (
      <div className={`message system-line${entering ? " message-enter" : ""}`} data-message-id={message.id}>
        已恢复上次会话
      </div>
    );
  }

  if (viewMode === "front" && message.frontWorking) {
    return (
      <article className={`message assistant realtime-working${entering ? " message-enter" : ""}`} data-message-id={message.id}>
        <div className="avatar">L</div>
        <div className="bubble realtime-working-bubble">
          <span className="working-dots" aria-hidden="true"><span /><span /><span /></span>
          <span>正在处理……</span>
        </div>
      </article>
    );
  }

  if (viewMode === "front" && message.frontTerminal) {
    const stopped = ["skipped", "cancelled"].includes(message.status);
    return (
      <article className="message assistant realtime-terminal" data-message-id={message.id}>
        <div className="bubble" role="status">{stopped ? "任务已停止" : "任务执行失败，详情可在后台查看"}</div>
      </article>
    );
  }

  if (viewMode === "front" && message.frontSpeak) {
    return (
      <article className={`message assistant realtime-speak${entering ? " message-enter" : ""}`} data-message-id={message.id}>
        <div className="avatar" aria-hidden="true">L</div>
        <div className="realtime-speak-bubbles">
          {message.speaks.filter((speech) => !speech.sayNothing).map((speech, index) => (
            <div className="bubble realtime-speak-bubble" aria-busy={speech.streaming || undefined} key={index}>
              {message.forkReply && <span className="realtime-reply-label">即时回复</span>}
              {speech.text && <MarkdownContent content={speech.text} />}
              {!!speech.attachments?.length && (
                <div className="realtime-speak-attachments">
                  {speech.attachments.map((path) => (
                    <a key={path} className="realtime-speak-attachment" href={api?.speechAttachmentUrl?.(path)} download title={path}>
                      {isUploadedAttachment(path)
                        ? <AttachmentPreview api={api} scopeId={scopeId} path={path} variant="message" />
                        : <Paperclip size={14} aria-hidden="true" />}
                      <span>{attachmentDisplayName(path)}</span>
                    </a>
                  ))}
                </div>
              )}
              {!speech.streaming && <MessageMeta message={{ content: speech.text, createdAt: speech.createdAt || message.createdAt }} />}
            </div>
          ))}
        </div>
      </article>
    );
  }

  const hasAssistantActivity =
    message.role === "assistant" &&
    ((Array.isArray(message.sections) && message.sections.length > 0) || message.startedAt !== undefined);
  const hasAssistantMedia =
    message.role === "assistant" && validMediaBlocks(message.media).length > 0;
  if (message.role === "assistant" && !message.content && !hasAssistantActivity && !hasAssistantMedia) {
    return null;
  }

  return (
    <article className={`message ${message.role}${entering ? " message-enter" : ""}`} data-message-id={message.id}>
      {message.role !== "user" && <div className="avatar">{message.role === "automation" ? <CalendarClock size={15} /> : "L"}</div>}
      <div className="bubble">
        {message.role === "automation" && <span className="automation-message-label">定时任务触发</span>}
        {message.role === "assistant" ? (
          <>
            {hasAssistantActivity && (
              <AssistantActivity message={message} collapseToken={activityCollapseToken} api={api} />
            )}
            {message.content && <MarkdownContent content={message.content} />}
            {hasAssistantMedia && <MediaContent media={message.media} api={api} scopeId={scopeId} />}
            {!message.status || message.status !== "running" ? (
              <FileChangesSummary message={message} fileChanges={fileChanges} onOpenFileChange={onOpenFileChange} />
            ) : null}
          </>
        ) : (
          <div className="bubble-body">
            {message.content}
            {message.deliveryState && (
              <span className="realtime-delivery-status" data-state={message.deliveryState} role="status">
                {{ sending: "发送中…", queued: "已排队", received: "已接收", replied: "已回复", failed: "发送失败，可重试" }[message.deliveryState]}
              </span>
            )}
            {Array.isArray(message.attachments) && message.attachments.length > 0 && (
              <span className="message-attachments">
                {message.attachments.map((path) => (
                  <AttachmentPreview key={path} api={api} scopeId={scopeId} path={path} variant="message" />
                ))}
              </span>
            )}
          </div>
        )}
        <MessageMeta message={message} onForkAtMessage={onForkAtMessage} />
      </div>
    </article>
  );
});

// Per-turn file change overview under a finished assistant bubble. The turn
// summaries come from the persisted diff journal, so the section survives
// reloads; rows open the matching patch in the inspector's 文件改动 tab.
function FileChangesSummary({ message, fileChanges = [], onOpenFileChange = () => {} }) {
  const turns = useMemo(() => turnChangesForMessage(fileChanges, message), [fileChanges, message]);
  const summary = useMemo(() => summarizeTurns(turns), [turns]);
  const [expanded, setExpanded] = useState(true);
  if (!summary.fileCount) {
    return null;
  }
  return (
    <details
      className={`file-changes${expanded ? " expanded" : ""}`}
      open={expanded}
      onToggle={(event) => setExpanded(event.currentTarget.open)}
    >
      <summary className="file-changes-head">
        <FileDiff size={14} aria-hidden="true" />
        <span>文件改动概览 · {summary.fileCount} 个文件 · {summary.changeCount} 处</span>
        <span className="file-changes-counts">
          {summary.additions != null ? `+${summary.additions}` : ""}
          {summary.additions != null && summary.deletions != null ? " / " : ""}
          {summary.deletions != null ? `−${summary.deletions}` : ""}
        </span>
      </summary>
      <ul className="file-changes-list">
        {summary.files.map((file) => (
          <li key={file.path}>
            <button
              type="button"
              className="file-change-row"
              disabled={!file.patchAvailable}
              title={file.patchAvailable ? "在右侧查看改动内容" : "该改动没有可显示的补丁"}
              onClick={() => onOpenFileChange(file.diffId)}
            >
              <span className={`file-change-badge is-${file.changeType}`}>{changeTypeBadge(file.changeType)}</span>
              <span className="file-change-path">{file.path}</span>
              <span className="file-change-meta">
                {file.changes > 1 ? `${file.changes} 处` : ""}
                {file.additions != null ? ` +${file.additions}` : ""}
                {file.deletions != null ? ` −${file.deletions}` : ""}
              </span>
              <span className="file-change-kind">{changeTypeLabel(file.changeType)}</span>
            </button>
          </li>
        ))}
      </ul>
    </details>
  );
}

// Model answers embed generated images as markdown data: URIs; the default
// transform strips every data: URL as unsafe, which left broken images in
// the transcript. Image data URIs cannot execute inside <img>, so allow the
// raster types and delegate everything else to the default policy.
const DATA_IMAGE_URL = /^data:image\/(?:png|jpeg|gif|webp|bmp|avif);base64,[A-Za-z0-9+/=]+$/;
function markdownUrlTransform(url) {
  return DATA_IMAGE_URL.test(String(url)) ? url : defaultUrlTransform(url);
}

// Persisted generated images reference workspace upload files instead of
// carrying their bytes (runtime media offload), so markdown rendering needs
// the api and active scope to resolve those relative paths into
// /uploads/content URLs. Legacy data URIs keep rendering unchanged.
export const MediaSourceScopeContext = createContext({ api: null, scopeId: "" });

// Streaming messages re-parse on every content change; micromark is fast
// enough for transcript-sized texts, and the memo keeps non-streaming
// renders from reparsing.
export function MarkdownContent({ content }) {
  const body = useMemo(
    () => (
      <ReactMarkdown components={MARKDOWN_COMPONENTS} remarkPlugins={[remarkGfmNoAutolink]} urlTransform={markdownUrlTransform}>
        {String(content || "")}
      </ReactMarkdown>
    ),
    [content],
  );
  return <div className="markdown-content">{body}</div>;
}

// Visual parity with the previous hand-rolled renderer: capped heading
// levels, fenced blocks with a language label (markdownCode.jsx), the table
// scroll wrapper, and links that open in a new tab. react-markdown already
// escapes raw HTML and strips unsafe URL schemes, so agent output stays inert.
const MARKDOWN_COMPONENTS = {
  a: MarkdownLink,
  h1: MarkdownHeading,
  h2: MarkdownHeading,
  h3: MarkdownHeading,
  h4: MarkdownHeading,
  h5: MarkdownHeading,
  h6: MarkdownHeading,
  pre: MarkdownPre,
  table: MarkdownTable,
  img: MarkdownImage,
};

// Model images arrive as markdown data URIs (live stream and legacy history)
// or as persisted upload paths that resolve through /uploads/content; render
// both through the shared thumbnail view (small, hover actions, click to
// zoom) instead of a raw full-width img. Stripped unsafe URLs render as
// nothing at all.
function MarkdownImage({ src, alt }) {
  const { api, scopeId } = useContext(MediaSourceScopeContext);
  if (!src) return null;
  const resolved =
    isUploadedAttachment(src) && api?.uploadContentUrl
      ? api.uploadContentUrl(scopeId, src)
      : src;
  return <MediaImageView src={resolved} alt={alt || ""} thumbClassName="markdown-image-thumb" />;
}

function MarkdownHeading({ node, children }) {
  const level = Math.min(Number(String(node?.tagName || "h1").slice(1)) || 1, 3);
  const Tag = `h${level}`;
  return <Tag>{children}</Tag>;
}

function MarkdownTable({ children }) {
  return <div className="markdown-table-wrap"><table>{children}</table></div>;
}

function MarkdownLink({ children, href }) {
  return (
    <a href={href} target="_blank" rel="noreferrer noopener">
      {children}
    </a>
  );
}

// Footer under every transcript message: the checkpoint timestamp, the
// turn's aggregated token usage, and a copy button for the raw content.
function MessageMeta({ message, onForkAtMessage }) {
  if (message.role === "assistant" && message.status === "running") {
    return null;
  }
  // History carries the checkpoint timestamp; live turns fall back to the
  // run's own timing so the footer still shows when it finished.
  const time = formatMessageTimestamp(message.createdAt ?? message.endedAt ?? message.startedAt);
  const usage = usageSummaryText(message.usage);
  const content = String(message.content || "");
  const canForkAt = Boolean(
    onForkAtMessage && message.role === "assistant" && message.checkpointSequence,
  );
  if (!time && !usage && !content.trim() && !canForkAt) {
    return null;
  }
  return (
    <div className="message-meta">
      {time && <span className="message-meta-time">{time}</span>}
      {usage && <span className="message-meta-usage" title={usageDetailText(message.usage)}>{usage}</span>}
      {content.trim() && <MessageMetaCopy text={content} />}
      {canForkAt && (
        <button
          type="button"
          className="message-meta-fork"
          title="从此消息分叉新会话"
          aria-label="从此消息分叉新会话"
          onClick={() => onForkAtMessage(message.checkpointSequence)}
        >
          <GitFork size={12} aria-hidden="true" />
        </button>
      )}
    </div>
  );
}

function MessageMetaCopy({ text }) {
  const [copied, markCopied] = useCopiedFeedback();
  return (
    <button
      type="button"
      className="message-meta-copy"
      aria-label={copied ? "已复制" : "复制消息"}
      onClick={() => {
        copyContextValue(text);
        markCopied();
      }}
    >
      {copied ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
    </button>
  );
}

// Accepts the backend ISO timestamp or a client-side epoch value; same-day
// messages show only the clock time so the transcript stays compact.
export function formatMessageTimestamp(value, now = Date.now()) {
  const timestamp = typeof value === "number" ? value : Date.parse(String(value || ""));
  if (!Number.isFinite(timestamp)) {
    return "";
  }
  const date = new Date(timestamp);
  const current = new Date(now);
  const pad = (part) => String(part).padStart(2, "0");
  const time = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  if (date.toDateString() === current.toDateString()) {
    return time;
  }
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${time}`;
}

// A turn can span several model calls (tools in between); the footer shows
// their summed usage so the number matches what the reply actually cost.
export function summarizeMessageUsage(usages) {
  const totals = {};
  let counted = false;
  for (const usage of usages) {
    if (!usage || typeof usage !== "object") continue;
    for (const [key, value] of Object.entries(usage)) {
      const number = Number(value);
      if (!Number.isFinite(number) || number <= 0) continue;
      totals[key] = (totals[key] || 0) + number;
      counted = true;
    }
  }
  return counted ? totals : undefined;
}

function formatCount(value) {
  return String(Math.round(value)).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

// Footer keeps raw token counts out of the way: compact "↑3.1M ↓28k" style
// symbols in the row, full precision moved into the hover tooltip.
function formatCompact(value) {
  const strip = (text) => text.replace(/\.0$/, "");
  if (value >= 1_000_000) return `${strip((value / 1_000_000).toFixed(1))}M`;
  if (value >= 1_000) return `${strip((value / 1_000).toFixed(1))}k`;
  return String(Math.round(value));
}

function usageSummaryText(usage) {
  if (!usage || typeof usage !== "object") return "";
  const parts = [];
  if (usage.input_tokens > 0) parts.push(`↑ ${formatCompact(usage.input_tokens)}`);
  if (usage.output_tokens > 0) parts.push(`↓ ${formatCompact(usage.output_tokens)}`);
  if (!parts.length) {
    return usage.total_tokens > 0 ? formatCompact(usage.total_tokens) : "";
  }
  return parts.join(" ");
}

function usageDetailText(usage) {
  if (!usage || typeof usage !== "object") return "";
  const labels = [
    ["input_tokens", "输入"],
    ["output_tokens", "输出"],
    ["cached_input_tokens", "缓存"],
    ["reasoning_tokens", "推理"],
    ["total_tokens", "总计"],
  ];
  const parts = labels
    .filter(([key]) => Number(usage[key]) > 0)
    .map(([key, label]) => `${label} ${formatCount(usage[key])}`);
  return parts.length ? `${parts.join(" · ")} tokens` : "";
}

function ActivityMessage({ message, collapseToken, api }) {
  return (
    <article className={`message assistant${message.status === "running" ? " is-running" : ""}`} data-message-id={message.id}>
      <div className="avatar">L</div>
      <div className="bubble">
        <AssistantActivity message={message} collapseToken={collapseToken} api={api} />
      </div>
    </article>
  );
}

// Owns the per-second clock for the "Processing for Xs" header so the tick
// re-renders only the header instead of the whole activity subtree.
function ActivityHeader({ message }) {
  const isRunning = message.status === "running";
  const [now, setNow] = useState(Date.now());

  useEffect(() => {
    if (!isRunning) {
      return undefined;
    }
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [isRunning]);

  return (
    <span className="activity-title">
      <span>{activityHeaderText(message, now)}</span>
      <ChevronRight className="activity-chevron" aria-hidden="true" />
    </span>
  );
}

export function AssistantActivity({ message, collapseToken, api }) {
  const isRunning = message.status === "running";
  const [expanded, setExpanded] = useState(isRunning);
  const sections = Array.isArray(message.sections) ? message.sections : [];
  const liveStatus = activityLiveStatus(message);
  const showDetail =
    expanded && (sections.length > 0 || liveStatus || (isRunning && !hasVisibleAssistantContent(message)));

  // Only the collapse token folds finished activity: the whole task ended
  // (terminal event) or the session was reloaded from history. A bare status
  // flip — a steering split or a cancelled turn — keeps the transcript
  // expanded until the task actually completes.
  useEffect(() => {
    setExpanded(message.status === "running");
  }, [collapseToken, message.id]);

  return (
    <div className={expanded ? "activity expanded" : "activity"}>
      <button
        className="activity-head"
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded((value) => !value)}
      >
        <ActivityHeader message={message} />
      </button>
      {showDetail && (
        <div className="activity-detail">
          {sections.map((section, index) => {
            if (section.type === "tools") {
              return <ToolGroup section={section} key={section.id || `tools-${index}`} api={api} />;
            }
            if (section.type === "text" && section.title === "Thinking") {
              const content = String(section.content || "");
              if (!content.trim()) {
                return null;
              }
              return (
                <ThinkingActivity
                  key={section.id || `thinking-${index}`}
                  content={content}
                  running={isRunning && !message.content && index === sections.length - 1}
                  closed={isRunning && (Boolean(message.content) || index !== sections.length - 1)}
                />
              );
            }
            return <ActivityTextSection section={section} key={section.id || `text-${index}`} />;
          })}
          {liveStatus && <div className="activity-live-status">{liveStatus}</div>}
        </div>
      )}
    </div>
  );
}

// Cap the streaming line's text: once full the line only ever shows its
// tail, so a sliding window bounds per-delta layout while the visible
// slice stays continuous.
const THINKING_PREVIEW_LIMIT = 2000;

export function ThinkingActivity({ content, running, closed = false }) {
  const contentRef = useRef(null);
  const followRef = useRef(true);
  // Same rule as the transcript above: only real user input may end the
  // follow, because scroll events here also fire for the pin writes and for
  // anchoring adjustments caused by deltas landing above the scrollport.
  const userScrollingRef = useRef(false);
  const previewRef = useRef(null);
  const previewTextRef = useRef(null);
  const [previewOverflow, setPreviewOverflow] = useState(false);
  const flattened = content.replace(/\s+/g, " ").trim();
  const preview = flattened.length > THINKING_PREVIEW_LIMIT
    ? flattened.slice(-THINKING_PREVIEW_LIMIT)
    : flattened;

  // The left fade only makes sense once the line actually overflows; flip
  // it on the first delta that no longer fits and keep it for the rest of
  // the stream.
  useEffect(() => {
    if (previewOverflow || !running) {
      return;
    }
    const node = previewRef.current;
    const text = previewTextRef.current;
    if (node && text && text.offsetWidth > node.clientWidth) {
      setPreviewOverflow(true);
    }
  }, [content, running, previewOverflow]);

  const pinContentToLatest = useCallback(() => {
    const node = contentRef.current;
    if (!node) return;
    node.scrollTop = node.scrollHeight;
    userScrollingRef.current = false;
  }, []);

  // While streaming, keep the newest reasoning in view, scrolling instantly
  // in the same cadence as the transcript around it: a smooth inner scroll
  // restarted by every delta reads as tearing. The user pausing to read an
  // earlier part stops the follow until they return near the bottom.
  useEffect(() => {
    if (!running) {
      return;
    }
    if (followRef.current) {
      pinContentToLatest();
    }
  }, [content, running, pinContentToLatest]);

  // Controlled open state: streaming thinking stays on the summary's single
  // scrolling line until the user expands it; an ended block (interrupt or
  // completion) folds instead of the open attribute removal folding it
  // abruptly.
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!running && closed) {
      setOpen(false);
    }
  }, [running, closed]);

  return (
    <details
      className={`thinking-activity${running ? " thinking-running" : ""}`}
      open={open}
      onToggle={(event) => {
        const isOpen = event.currentTarget.open;
        setOpen(isOpen);
        if (!running) {
          // The collapsed preview shows the latest reasoning, so opening a
          // finished block lands on the same tail instead of the beginning.
          if (isOpen) {
            pinContentToLatest();
          }
          return;
        }
        if (isOpen) {
          followRef.current = true;
          pinContentToLatest();
        }
      }}
    >
      <summary className="thinking-summary">
        <span className="thinking-label">{running ? "思考中" : "思考完成"}</span>
        {running && <span className="thinking-indicator running" aria-hidden="true" />}
        {running && (
          <span
            className={`thinking-preview${previewOverflow ? " thinking-preview-overflow" : ""}`}
            ref={previewRef}
          >
            <span className="thinking-preview-text" ref={previewTextRef}>{preview}</span>
          </span>
        )}
        <ChevronRight className="thinking-chevron" size={14} aria-hidden="true" />
      </summary>
      <div
        className="thinking-content"
        ref={contentRef}
        onScroll={(event) => {
          if (!userScrollingRef.current) return;
          const node = event.currentTarget;
          followRef.current = node.scrollHeight - node.scrollTop - node.clientHeight < 32;
        }}
        onWheel={() => { userScrollingRef.current = true; }}
        onTouchStart={() => { userScrollingRef.current = true; }}
        onPointerDown={(event) => {
          if (event.target === event.currentTarget) userScrollingRef.current = true;
        }}
      ><MarkdownContent content={content} /></div>
    </details>
  );
}

const ActivityTextSection = memo(function ActivityTextSection({ section }) {
  const content = String(section.content || "").trim();
  if (!content) {
    return null;
  }
  if (section.title === "Assistant content") {
    return (
      <section className="activity-section assistant-content-section">
        <MarkdownContent content={content} />
      </section>
    );
  }
  return (
    <section className="activity-section">
      <pre className="activity-block">{content}</pre>
    </section>
  );
});

const ToolGroup = memo(function ToolGroup({ section, api }) {
  const safeCalls = Array.isArray(section.calls) ? section.calls : [];
  const [expanded, setExpanded] = useState(section.status === "running");

  useEffect(() => {
    if (section.status === "running") {
      setExpanded(true);
    }
  }, [section.status]);

  return (
    <section className="tool-group">
      <button
        className="tool-group-head"
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded((value) => !value)}
      >
        <span>{toolGroupTitle(section)}</span>
        <ChevronRight className="activity-chevron" aria-hidden="true" />
      </button>
      {expanded && (
        <div className="tool-group-body">
          {safeCalls.map((call, index) => (
            <ToolCallRow call={call} key={call.id || `${call.name}-${index}`} api={api} />
          ))}
        </div>
      )}
    </section>
  );
});

function ToolCallRow({ call, api }) {
  const [expanded, setExpanded] = useState(false);
  const [fullResult, setFullResult] = useState("");
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState("");
  const hasResult = Boolean(call.result || call.resultRef);
  const tone = activityTone(call.status);

  async function toggleExpanded() {
    if (!hasResult) {
      return;
    }
    const nextExpanded = !expanded;
    setExpanded(nextExpanded);
    if (!nextExpanded || !call.resultRef || fullResult || loading || !api?.getToolResult) {
      return;
    }
    try {
      setLoading(true);
      setLoadError("");
      const response = await api.getToolResult(call.id);
      setFullResult(stringifyFullDetail(response.error || response.result || ""));
    } catch (err) {
      setLoadError(readableError(err));
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="tool-call-row">
      <button
        className="tool-call-toggle"
        type="button"
        disabled={!hasResult}
        aria-expanded={hasResult ? expanded : undefined}
        onClick={toggleExpanded}
      >
        <span className="tool-call-name">{toolCallDisplayLabel(call)}</span>
        <span className={`tool-call-status ${tone}`}>{toolStatusLabel(call.status)}</span>
      </button>
      {expanded && hasResult && (
        <pre className="tool-call-result">
          {loading ? "正在加载结果…" : loadError || fullResult || call.result}
        </pre>
      )}
    </div>
  );
}

// Sliding tab indicator: one shared element per tab strip eases onto the
// active button instead of every button owning its own instant highlight.
// "pill" strips cover the whole button; "underline" strips keep their bar
// height in CSS and pin the bar to the button's bottom edge.
export function placeTabIndicator(nav) {
  if (!nav) {
    return false;
  }
  const indicator = nav.querySelector(".tab-indicator");
  const button = nav.querySelector("button.active");
  if (!indicator || !button) {
    return false;
  }
  if (nav.dataset.indicator === "underline") {
    const barHeight = 2;
    indicator.style.width = `${button.offsetWidth}px`;
    indicator.style.transform = `translate(${button.offsetLeft}px, ${button.offsetTop + button.offsetHeight - barHeight}px)`;
    return true;
  }
  indicator.style.width = `${button.offsetWidth}px`;
  indicator.style.height = `${button.offsetHeight}px`;
  indicator.style.transform = `translate(${button.offsetLeft}px, ${button.offsetTop}px)`;
  return true;
}

// The strip's nav remounts whenever the panel mode swaps content in and out;
// the callback ref re-attaches measurement to each new node so the indicator
// is placed before its first paint instead of sliding in from the origin.
function useSlidingTabIndicator(activeKey) {
  const navRef = useRef(null);
  const observerRef = useRef(null);
  const attachNav = useCallback((node) => {
    navRef.current = node;
    if (observerRef.current) {
      observerRef.current.disconnect();
      observerRef.current = null;
    }
    if (!node) {
      return;
    }
    placeTabIndicator(node);
    // Panel collapse/expand and window resizes reflow the strip; the
    // observer re-measures so the indicator follows without re-renders.
    const observer = new ResizeObserver(() => placeTabIndicator(node));
    observer.observe(node);
    observerRef.current = observer;
  }, []);
  useLayoutEffect(() => {
    placeTabIndicator(navRef.current);
  }, [activeKey]);
  return attachNav;
}

// Inspector mode for the session's per-turn file changes. Lists turns
// newest-first; selecting a file fetches its persisted unified patch.
function FileChangesPanel({ api, sessionId = "", scopeId, fileChanges = [], diffFocus = null }) {
  const turns = useMemo(() => [...fileChanges].reverse(), [fileChanges]);
  // Rows expand in place: `expandedIds` holds unfolded diff ids, the patch
  // cache keeps fetched results so collapsing and re-expanding never refetches.
  const [expandedIds, setExpandedIds] = useState(() => new Set());
  const [patches, setPatches] = useState({});
  const patchesRef = useRef(patches);
  patchesRef.current = patches;
  const focusedRowRef = useRef(null);

  const ensurePatch = useCallback((diffId) => {
    if (!api || !sessionId || !diffId || patchesRef.current[diffId]) {
      return;
    }
    setPatches((current) => ({ ...current, [diffId]: { state: "loading" } }));
    api.getTurnPatch(sessionId, diffId, { scopeId })
      .then((record) => {
        setPatches((current) => ({ ...current, [diffId]: record?.patch_available
          ? { state: "ready", record }
          : { state: "empty", reason: record?.patch_unavailable_reason || "该改动没有可显示的补丁" } }));
      })
      .catch((err) => {
        setPatches((current) => ({ ...current, [diffId]: { state: "error", reason: String(err?.message || err || "读取补丁失败") } }));
      });
  }, [api, sessionId, scopeId]);

  const toggleDiff = useCallback((diffId) => {
    if (!diffId) {
      return;
    }
    setExpandedIds((current) => {
      const next = new Set(current);
      if (next.has(diffId)) {
        next.delete(diffId);
      } else {
        next.add(diffId);
      }
      return next;
    });
    ensurePatch(diffId);
  }, [ensurePatch]);

  useEffect(() => {
    // A chat overview row re-focuses the panel on its file; the token makes
    // repeated clicks on the same diff retrigger the scroll.
    if (diffFocus?.diffId) {
      setExpandedIds((current) => new Set(current).add(String(diffFocus.diffId)));
      ensurePatch(String(diffFocus.diffId));
    }
  }, [diffFocus, ensurePatch]);

  useEffect(() => {
    if (diffFocus?.diffId) {
      focusedRowRef.current?.scrollIntoView({ block: "nearest" });
    }
  }, [diffFocus, expandedIds]);

  useEffect(() => {
    setExpandedIds(new Set());
    setPatches({});
  }, [sessionId]);

  if (!turns.length) {
    return <p className="file-changes-empty">本会话还没有文件改动记录。</p>;
  }

  return (
    <div className="file-changes-panel">
      {turns.map((turn, index) => (
        <section className="file-changes-turn" key={turn.turn_id || `turn-${index}`}>
          <header className="file-changes-turn-head">
            <span>{formatMessageTimestamp(turn.started_at) || "本轮任务"}</span>
            <span>{turn.file_count} 个文件 · {turn.change_count} 处</span>
            {turn.total_additions != null || turn.total_deletions != null ? (
              <span className="file-changes-counts">
                {turn.total_additions != null ? `+${turn.total_additions}` : ""}
                {turn.total_additions != null && turn.total_deletions != null ? " / " : ""}
                {turn.total_deletions != null ? `−${turn.total_deletions}` : ""}
              </span>
            ) : null}
          </header>
          <ul className="file-changes-list">
            {(turn.files || []).map((file) => {
              const expanded = expandedIds.has(file.diff_id);
              const patch = patches[file.diff_id];
              return (
                <li
                  key={`${turn.turn_id}-${file.path}`}
                  ref={diffFocus?.diffId === file.diff_id ? focusedRowRef : undefined}
                >
                  <button
                    type="button"
                    className={`file-change-row${expanded ? " expanded" : ""}`}
                    disabled={!file.patch_available}
                    aria-expanded={expanded}
                    title={file.patch_available ? "展开查看改动内容" : "该改动没有可显示的补丁"}
                    onClick={() => toggleDiff(file.diff_id)}
                  >
                    <span className={`file-change-badge is-${file.change_type}`}>{changeTypeBadge(file.change_type)}</span>
                    <span className="file-change-path">{file.path}</span>
                    <span className="file-change-meta">
                      {file.changes > 1 ? `${file.changes} 处` : ""}
                      {file.additions != null ? ` +${file.additions}` : ""}
                      {file.deletions != null ? ` −${file.deletions}` : ""}
                    </span>
                  </button>
                  {expanded && file.patch_available && (
                    !patch || patch.state === "loading" ? (
                      <p className="file-changes-empty file-change-inline">正在读取补丁…</p>
                    ) : patch.state === "ready" ? (
                      <pre className="file-changes-patch file-change-inline">{patchTextLines(patch.record.patch).map((line, lineIndex) => (
                        <span key={lineIndex} className={patchLineClass(line)}>{line || " "}</span>
                      ))}</pre>
                    ) : (
                      <p className="file-changes-empty file-change-inline">{patch.reason}</p>
                    )
                  )}
                </li>
              );
            })}
          </ul>
        </section>
      ))}
    </div>
  );
}

function patchTextLines(patch) {
  return String(patch || "").split("\n");
}

function patchLineClass(line) {
  if (line.startsWith("+")) return "patch-add";
  if (line.startsWith("-")) return "patch-del";
  if (line.startsWith("@@")) return "patch-hunk";
  if (line.startsWith("diff ") || line.startsWith("index ") || line.startsWith("--- ") || line.startsWith("+++ ")) {
    return "patch-meta";
  }
  return "patch-context";
}

export function TracePanel({ api, collapsed, contextSnapshots, events, activityEvents, activityMeta, traceMeta, settings, activeSession, fileChanges = [], diffFocus = null, onToggle }) {
  const sessionEvents = Array.isArray(activityEvents) ? activityEvents : [];
  const [panelMode, setPanelMode] = useState("Trace");
  const [tab, setTab] = useState("Overview");
  const [eventPrefix, setEventPrefix] = useState("all");
  const [expandedEventKeys, setExpandedEventKeys] = useState(() => new Set());
  const overviewTools = useMemo(() => traceToolEvents(sessionEvents), [sessionEvents]);
  const traceListRef = useRef(null);
  const attachModesNav = useSlidingTabIndicator(panelMode);
  const attachTabsNav = useSlidingTabIndicator(tab);
  // A chat overview row asks for a patch: switch to the Diffs mode here; the
  // FileChangesPanel below picks up the same focus and opens the diff.
  useEffect(() => {
    if (diffFocus?.diffId) {
      setPanelMode("Diffs");
    }
  }, [diffFocus]);
  // Tools and Changes read the session-wide activity feed; the raw event list
  // stays scoped to the current run.
  const tabSource = tab === "Tools" || tab === "Changes" ? sessionEvents : events;
  const tabEvents = useMemo(() => traceTabEvents(tab, tabSource), [tab, tabSource]);
  const prefixGroups = useMemo(
    () => (tab === "Events" ? eventPrefixGroups(tabEvents) : []),
    [tab, tabEvents],
  );
  const activePrefix = eventPrefix === "all" || prefixGroups.some((group) => group.prefix === eventPrefix)
    ? eventPrefix
    : "all";
  const visibleEvents = useMemo(
    () => filterTraceEventsByPrefix(tabEvents, activePrefix),
    [tabEvents, activePrefix],
  );
  const renderedEvents = useMemo(() => latestItems(visibleEvents, TRACE_RENDER_LIMIT), [visibleEvents]);
  const hiddenEventCount = Math.max(0, visibleEvents.length - renderedEvents.length);
  const renderedEventKeys = useMemo(
    () => renderedEvents.map((event, index) => traceEventKey(event, tab, index)),
    [renderedEvents, tab],
  );
  const expandedCount = renderedEventKeys.filter((key) => expandedEventKeys.has(key)).length;
  const sourceMeta = tab === "Tools" || tab === "Changes" ? activityMeta : traceMeta;
  // Overview counts are session totals from the feed; the loaded window plus
  // the calls still in flight only ever exceed them for a brand-new session.
  const toolCallCount = Math.max(overviewTools.length, Number(activityMeta?.toolCallsTotal) || 0);
  const fileEventCount = Math.max(traceTabEvents("Changes", sessionEvents).length, Number(activityMeta?.fileEventsTotal) || 0);
  const rawEventCount = Math.max(events.length, Number(traceMeta?.total) || 0);
  const projectScopeId = activeSession?.scope_id === "conversation"
    ? ""
    : activeSession?.scope_id || scopeIdFromWorkspace(settings.workspace_root);

  useEffect(() => {
    setEventPrefix("all");
    setExpandedEventKeys(new Set());
  }, [tab, activeSession?.session_id, activeSession?.last_case_run_id]);

  useEffect(() => {
    if (!collapsed && tab !== "Config") {
      scrollTraceToLatest(traceListRef.current);
    }
  }, [collapsed, renderedEvents, tab]);

  return (
    <aside className="trace" aria-label="Trace inspector">
      <header className="trace-header">
        <div className="trace-title">
          <h3>{INSPECTOR_LABELS[panelMode]}</h3>
          <p>{panelMode === "Trace"
            ? "工具与文件活动为会话全量，事件为当前运行"
            : projectScopeId ? settings.workspace_root : "No project selected"}</p>
        </div>
        <button
          className="icon-button trace-toggle"
          title={collapsed ? "Expand trace" : "Collapse trace"}
          type="button"
          onClick={onToggle}
        >
          {collapsed ? <PanelRightOpen aria-hidden="true" /> : <PanelRightClose aria-hidden="true" />}
        </button>
        <div className="vertical-label">详情</div>
      </header>

      <nav className="inspector-modes" aria-label="Inspector modes" ref={attachModesNav} data-indicator="pill">
        <span className="tab-indicator" aria-hidden="true" />
        {["Trace", "Diffs", "Files", "PowerShell"].map((item) => (
          <button className={item === panelMode ? "active" : ""} key={item} type="button" onClick={() => setPanelMode(item)}>
            {INSPECTOR_LABELS[item]}
          </button>
        ))}
      </nav>

      {panelMode === "Diffs" ? (
        <FileChangesPanel api={api} sessionId={activeSession?.session_id || ""} scopeId={activeSession?.scope_id} fileChanges={fileChanges} diffFocus={diffFocus} />
      ) : panelMode === "Files" ? (
        <FileExplorer api={api} scopeId={projectScopeId} workspaceRoot={projectScopeId ? settings.workspace_root : ""} />
      ) : panelMode === "PowerShell" ? (
        <PowerShellPanel api={api} scopeId={projectScopeId} workspaceRoot={projectScopeId ? settings.workspace_root : ""} />
      ) : (
      <div className="trace-mode-content">
        <nav className="trace-tabs" aria-label="Trace tabs" ref={attachTabsNav} data-indicator="underline">
          <span className="tab-indicator" aria-hidden="true" />
          {TRACE_TABS.map((item) => (
            <button className={item === tab ? "tab active" : "tab"} key={item} type="button" onClick={() => setTab(item)}>
              {INSPECTOR_LABELS[item]}
            </button>
          ))}
        </nav>

        {tab === "Overview" ? (
          <div className="run-overview">
            <span className="section-label">当前任务</span>
            <h4>{activeSession?.title || "还没有任务"}</h4>
            <p className="overview-status">{!events.length && !sessionEvents.length ? "执行任务后，这里会显示工具活动与文件记录。" : "执行记录已就绪，可按需查看工具结果与原始事件。"}</p>
            <div className="overview-metrics">
              <button type="button" onClick={() => setTab("Tools")}><strong>{toolCallCount}</strong><span>工具调用</span></button>
              <button type="button" onClick={() => setTab("Changes")}><strong>{fileEventCount}</strong><span>文件活动</span></button>
              <button type="button" onClick={() => setTab("Events")}><strong>{rawEventCount}</strong><span>原始事件</span></button>
            </div>
            <h5>最近工具活动</h5>
            {overviewTools.slice(-6).map((event, index) => { const key = `overview-${event.id || index}`; return <TraceEventRow key={key} event={event} tab="Tools" expanded={expandedEventKeys.has(key)} onToggle={() => setExpandedEventKeys((current) => toggleSetValue(current, key))} />; })}
            {!overviewTools.length && <p className="empty-state">暂无工具调用</p>}
            <details className="overview-identifiers"><summary>运行标识</summary><p>Session: {activeSession?.session_id || "—"}</p><p>Run: {activeSession?.last_case_run_id || "—"}</p></details>
          </div>
        ) : tab === "Config" ? (
        <div className="config-list">
          {configRows(settings).map(([key, value]) => (
            <div className="config-row" key={key}>
              <strong>{key}</strong>
              <span>{formatConfigValue(key, value)}</span>
            </div>
          ))}
        </div>
      ) : tab === "Context" ? (
        <ContextInspector snapshots={contextSnapshots} />
      ) : (
        <div className="trace-event-pane">
          <div className="trace-list-controls">
            <div className="trace-list-toolbar">
              <span>{visibleEvents.length} {tab.toLowerCase()}</span>
              <div className="trace-list-actions">
                <button
                  type="button"
                  disabled={renderedEventKeys.length === 0 || expandedCount === renderedEventKeys.length}
                  onClick={() => setExpandedEventKeys(new Set(renderedEventKeys))}
                >
                  Expand all
                </button>
                <button
                  type="button"
                  disabled={expandedCount === 0}
                  onClick={() => setExpandedEventKeys(new Set())}
                >
                  Collapse all
                </button>
              </div>
            </div>
            {tab === "Events" && prefixGroups.length > 0 && (
              <div className="trace-prefix-filters" aria-label="Filter events by prefix">
                <button
                  className={activePrefix === "all" ? "active" : ""}
                  type="button"
                  aria-pressed={activePrefix === "all"}
                  onClick={() => setEventPrefix("all")}
                >
                  <span>All</span><strong>{tabEvents.length}</strong>
                </button>
                {prefixGroups.map((group) => (
                  <button
                    className={activePrefix === group.prefix ? "active" : ""}
                    key={group.prefix}
                    type="button"
                    aria-pressed={activePrefix === group.prefix}
                    onClick={() => setEventPrefix(group.prefix)}
                  >
                    <span>{group.prefix}</span><strong>{group.count}</strong>
                  </button>
                ))}
              </div>
            )}
          </div>
          <div className="trace-list" ref={traceListRef}>
            {visibleEvents.length === 0 && <div className="empty-state">No {tab.toLowerCase()} yet</div>}
            {traceWindowNotice(sourceMeta) && (
              <div className="empty-state compact">{traceWindowNotice(sourceMeta)}</div>
            )}
            {hiddenEventCount > 0 && (
              <div className="empty-state compact">Showing latest {renderedEvents.length} of {visibleEvents.length}</div>
            )}
            {renderedEvents.map((event, index) => {
              const key = renderedEventKeys[index];
              return (
                <TraceEventRow
                  event={event}
                  expanded={expandedEventKeys.has(key)}
                  tab={tab}
                  key={key}
                  onToggle={() => setExpandedEventKeys((current) => toggleSetValue(current, key))}
                />
              );
            })}
          </div>
        </div>
        )}
      </div>
      )}
    </aside>
  );
}

export function ContextInspector({ snapshots }) {
  const runs = useMemo(() => contextSnapshotRuns(snapshots), [snapshots]);
  const latestRun = runs[runs.length - 1] || null;
  const [runId, setRunId] = useState("");
  const [version, setVersion] = useState(null);
  const [snapshotId, setSnapshotId] = useState("");

  useEffect(() => {
    if (!runs.length) {
      setRunId("");
      setVersion(null);
      setSnapshotId("");
      return;
    }
    const selectedRun = runs.find((run) => run.id === runId) || latestRun;
    const selectedVersion = selectedRun.versions.find((item) => item.version === version)
      || selectedRun.versions[selectedRun.versions.length - 1];
    const selectedSnapshot = selectedVersion.snapshots.find((item) => item.snapshot_id === snapshotId)
      || selectedVersion.snapshots[selectedVersion.snapshots.length - 1];
    if (runId !== selectedRun.id) setRunId(selectedRun.id);
    if (version !== selectedVersion.version) setVersion(selectedVersion.version);
    if (snapshotId !== selectedSnapshot.snapshot_id) setSnapshotId(selectedSnapshot.snapshot_id);
  }, [runs, latestRun, runId, version, snapshotId]);

  if (!latestRun) {
    return <div className="empty-state context-empty">No model context captured yet</div>;
  }
  const selectedRun = runs.find((run) => run.id === runId) || latestRun;
  const selectedVersion = selectedRun.versions.find((item) => item.version === version)
    || selectedRun.versions[selectedRun.versions.length - 1];
  const selectedSnapshot = selectedVersion.snapshots.find((item) => item.snapshot_id === snapshotId)
    || selectedVersion.snapshots[selectedVersion.snapshots.length - 1];
  const stepIndex = selectedVersion.snapshots.findIndex((item) => item.snapshot_id === selectedSnapshot.snapshot_id);

  return (
    <div className="context-inspector">
      <div className="context-toolbar">
        <label>
          <span>Run</span>
          <select value={selectedRun.id} onChange={(event) => { setRunId(event.target.value); setVersion(null); }}>
            {runs.map((run, index) => (
              <option value={run.id} key={run.id}>{`Run ${index + 1} · ${shortId(run.id)}`}</option>
            ))}
          </select>
        </label>
        <div className="context-stepper" aria-label="Context step">
          <button type="button" disabled={stepIndex <= 0} onClick={() => setSnapshotId(selectedVersion.snapshots[stepIndex - 1].snapshot_id)}>‹</button>
          <span>Step {stepIndex + 1}/{selectedVersion.snapshots.length} · {contextSnapshotPhase(selectedSnapshot)}</span>
          <button type="button" disabled={stepIndex >= selectedVersion.snapshots.length - 1} onClick={() => setSnapshotId(selectedVersion.snapshots[stepIndex + 1].snapshot_id)}>›</button>
        </div>
      </div>
      <div className="context-version-strip" aria-label="Context versions">
        {selectedRun.versions.map((item) => (
          <button
            className={item.version === selectedVersion.version ? "context-version active" : "context-version"}
            key={item.version}
            type="button"
            onClick={() => {
              setVersion(item.version);
              setSnapshotId(item.snapshots[item.snapshots.length - 1].snapshot_id);
            }}
          >
            <strong>v{item.version}</strong>
            <span>{item.version === 0 ? "Original" : "Compressed"}</span>
          </button>
        ))}
      </div>
      <div className="context-meta">
        <span>{contextSnapshotPhase(selectedSnapshot)}</span>
        <span>{selectedSnapshot.message_count || 0} messages</span>
        <span>{selectedSnapshot.tool_count || 0} tools</span>
        <span>rev {selectedSnapshot.projection_revision || 0}</span>
      </div>
      <div className="context-variable-list">
        <ContextVariableRow index="S" role="system" value={{ role: "system", content: selectedSnapshot.system_prompt || "" }} />
        {(selectedSnapshot.messages || []).map((message, index) => (
          <ContextVariableRow
            index={String(index)}
            key={`${selectedSnapshot.snapshot_id}-${index}`}
            role={message.role || "message"}
            value={message}
          />
        ))}
      </div>
    </div>
  );
}

function ContextVariableRow({ index, role, value }) {
  const [expanded, setExpanded] = useState(false);
  const detail = safeJsonStringify(value);
  return (
    <div className={`context-variable-row role-${role}${expanded ? " expanded" : ""}`}>
      <button className="context-variable-main" type="button" aria-expanded={expanded} onClick={() => setExpanded((item) => !item)}>
        <span className="context-variable-chevron">{expanded ? "▾" : "▸"}</span>
        <span className="context-variable-index">{index}</span>
        <span className="context-variable-role">{role}</span>
        <span className="context-variable-preview">{contextMessageSummary(value) || "∅"}</span>
      </button>
      {expanded && (
        <div className="context-variable-detail">
          <button type="button" onClick={() => copyContextValue(detail)}>Copy</button>
          <pre>{detail}</pre>
        </div>
      )}
    </div>
  );
}

export function TraceEventRow({ event, expanded = false, tab, onToggle = () => {} }) {
  const details = traceEventDetails(event, tab);
  const content = (
    <>
      <span className="trace-event-heading">
        <strong className="trace-event-title">{eventTitle(event)}</strong>
        {details && <span className="trace-event-chevron" aria-hidden="true">{expanded ? "−" : "+"}</span>}
      </span>
      <span className="trace-event-summary">{eventSummary(event)}</span>
    </>
  );

  return (
    <div className={`trace-event${expanded ? " expanded" : ""}`}>
      <div className={`status-dot ${eventTone(event)}`} aria-hidden="true" />
      <div className="trace-event-content">
        {details ? (
          <button
            className="trace-event-toggle"
            type="button"
            aria-expanded={expanded}
            aria-label={`${expanded ? "Collapse" : "Expand"} ${eventTitle(event)}`}
            onClick={onToggle}
          >
            {content}
          </button>
        ) : (
          <div className="trace-event-text">{content}</div>
        )}
        {expanded && details && <pre className="trace-event-details">{details}</pre>}
      </div>
    </div>
  );
}

export function scrollTraceToLatest(element) {
  if (element) {
    element.scrollTop = element.scrollHeight;
  }
}

export function scrollTranscriptToLatest(element, smooth = false) {
  if (!element) {
    return;
  }
  if (smooth) {
    element.scrollTo({ top: element.scrollHeight, behavior: "smooth" });
    return;
  }
  element.scrollTop = element.scrollHeight;
}

export function mergeContextSnapshots(...collections) {
  const merged = [];
  const seen = new Set();
  for (const collection of collections) {
    for (const snapshot of Array.isArray(collection) ? collection : []) {
      const id = String(snapshot?.snapshot_id || "");
      if (!id || seen.has(id)) continue;
      seen.add(id);
      merged.push(snapshot);
    }
  }
  return merged;
}

export function toggleSetValue(values, value) {
  const next = new Set(values);
  if (next.has(value)) {
    next.delete(value);
  } else {
    next.add(value);
  }
  return next;
}

export function eventPrefixGroups(events) {
  const counts = new Map();
  for (const event of Array.isArray(events) ? events : []) {
    const prefix = eventTypePrefix(event?.type);
    counts.set(prefix, (counts.get(prefix) || 0) + 1);
  }
  return [...counts.entries()]
    .map(([prefix, count]) => ({ prefix, count }))
    .sort((left, right) => left.prefix.localeCompare(right.prefix));
}

export function filterTraceEventsByPrefix(events, prefix) {
  const items = Array.isArray(events) ? events : [];
  if (!prefix || prefix === "all") return items;
  return items.filter((event) => eventTypePrefix(event?.type) === prefix);
}

function eventTypePrefix(type) {
  const value = String(type || "event");
  return value.split(".", 1)[0] || "event";
}

function traceEventKey(event, tab, index) {
  return `${tab}:${event.type || "event"}:${event.id || index}`;
}

export function contextSnapshotRuns(snapshots) {
  const runs = [];
  const byRun = new Map();
  for (const snapshot of mergeContextSnapshots(snapshots)) {
    const runId = String(snapshot.case_run_id || "unknown-run");
    let run = byRun.get(runId);
    if (!run) {
      run = { id: runId, versions: [], byVersion: new Map() };
      byRun.set(runId, run);
      runs.push(run);
    }
    const version = Math.max(0, Number(snapshot.compression_version) || 0);
    let group = run.byVersion.get(version);
    if (!group) {
      group = { version, snapshots: [] };
      run.byVersion.set(version, group);
      run.versions.push(group);
    }
    group.snapshots.push(snapshot);
  }
  return runs.map((run) => ({
    id: run.id,
    versions: run.versions.sort((left, right) => left.version - right.version),
  }));
}

export function contextSnapshotPhase(snapshot) {
  return snapshot?.phase === "response" ? "Response" : "Request";
}

function contextMessageSummary(message) {
  const content = String(message?.content || "").trim();
  if (content) return limitText(content.replace(/\s+/g, " "), 180);
  const calls = Array.isArray(message?.tool_calls) ? message.tool_calls : [];
  if (calls.length) return `calls ${calls.map((call) => call.name || "tool").join(", ")}`;
  const results = Array.isArray(message?.results) ? message.results : [];
  if (results.length) return results.map((result) => `${result.name || "tool"}: ${result.status || "result"}`).join(", ");
  return String(message?.kind || "");
}

export function appendSessionLiveTraceEvent(cache, sessionId, currentEvents, event, limit = TRACE_RENDER_LIMIT) {
  const events = Array.isArray(currentEvents) ? currentEvents : [];
  if (event?.id && events.some((item) => item.id === event.id)) {
    return events;
  }
  const next = [...events, event];
  const limited = next.length > limit ? next.slice(-limit) : next;
  if (sessionId) {
    rememberSessionEntry(cache, sessionId, limited);
  }
  return limited;
}

export function messagesForRecovery(detail, assistantId) {
  const history = detail.history || [];
  const start = detail.run_history_start_index;
  if (!Number.isInteger(start) || start < 0 || start > history.length) {
    throw new Error("Invalid session recovery history boundary");
  }
  const user = history.slice(start).find((message) => message.role === "user");
  const attachments = user ? historyAttachments(user) : undefined;
  const exchange = user ? exchangeHistoryRows(user, `${assistantId}-user`) : null;
  return [
    ...historyToMessages(history.slice(0, start)),
    ...(exchange ?? (user ? [{ id: `${assistantId}-user`, role: messageDisplayRole(user), content: displayMessageContent(user),
      ...(user.created_at ? { createdAt: user.created_at } : {}),
      ...(user.data?.input_id ? { inputId: String(user.data.input_id) } : {}),
      ...(user.kind ? { kind: String(user.kind) } : {}),
      ...(attachments ? { attachments } : {}) }] : [])),
    { id: assistantId, role: "assistant", content: "", sections: [], ...runTimingFields(user?.run_timing), status: "running" },
  ];
}

// Persisted user turns keep their attachment paths in data.attachments (the
// same shape the live send path uses), so restored transcripts re-render the
// media chips instead of silently dropping the images.
function historyAttachments(message) {
  const attachments = message?.data?.attachments;
  return Array.isArray(attachments) && attachments.length > 0 ? attachments : undefined;
}

// Display ids must survive history pagination: a page load prepends older
// rows and shifts every array index, so ids key off the durable checkpoint
// sequence when a row carries one and fall back to the position otherwise.
function historyRowKey(message, position) {
  const sequence = Number(message?.checkpoint_sequence);
  return Number.isFinite(sequence) && sequence > 0 ? `seq${sequence}` : `i${position}`;
}

export function historyToMessages(history) {
  const rendered = [];
  let index = 0;
  // The display window can start mid-turn (the history limit cuts into a long
  // run), so the messages before the first user message are one partial turn.
  // Grouping them keeps the run's timing and status on a single activity
  // block; one block per streamed round would repeat the run's failure header
  // for every round.
  while (index < history.length && String(history[index]?.role || "assistant") !== "user") {
    index += 1;
  }
  if (index > 0) {
    rendered.push(...renderTurnSegment(
      history.slice(0, index),
      `history-${historyRowKey(history[index - 1], index - 1)}`,
    ));
  }
  while (index < history.length) {
    const message = history[index] || {};
    const rowId = `history-${historyRowKey(message, index)}`;
    const exchange = exchangeHistoryRows(message, rowId);
    const content = displayMessageContent(message);
    // An attachment-only turn persists with empty text; the chips alone must
    // keep the user message visible across reloads.
    const attachments = historyAttachments(message);
    if (exchange !== null) {
      rendered.push(...exchange);
    } else if (content || attachments) {
      rendered.push({ id: rowId, role: messageDisplayRole(message), content,
        ...(message.data?.input_id ? { inputId: String(message.data.input_id) } : {}),
        ...(message.created_at ? { createdAt: message.created_at } : {}),
        ...(message.checkpoint_sequence ? { checkpointSequence: message.checkpoint_sequence } : {}),
        ...(message.kind === "pygent.v1.user.steering" ? { steeringInputId: message.data?.input_id } : {}),
        // Carrying the journal kind keeps internal coordination rows (the
        // realtime finalizer reminder) visible to the view filters — without
        // it the raw <system-reminder> text leaks into the transcript.
        ...(message.kind ? { kind: String(message.kind) } : {}),
        ...(attachments ? { attachments } : {}),
      });
    }
    const segment = [];
    index += 1;
    while (index < history.length && String(history[index]?.role || "") !== "user") {
      segment.push(history[index]);
      index += 1;
    }
    rendered.push(...renderTurnSegment(
      segment,
      `history-${historyRowKey(history[index - 1], index - 1)}`,
      message.run_timing,
    ));
  }
  return [...new Map(rendered.map((row) => [row.id, row])).values()];
}

// A fetched history page is authoritative for its sequence range: a page
// load returns rows older than everything loaded so far, while a tail
// rebuild returns rows that replace their own range. Rows outside the page
// range survive on either side, so loading older history grows the
// transcript upward instead of replacing it.
export function mergeHistoryRows(loadedRows, nextPage) {
  const existing = Array.isArray(loadedRows) ? loadedRows : [];
  if (!Array.isArray(nextPage) || nextPage.length === 0) {
    return existing;
  }
  const first = Number(nextPage[0]?.checkpoint_sequence);
  const last = Number(nextPage[nextPage.length - 1]?.checkpoint_sequence);
  if (!Number.isFinite(first) || !Number.isFinite(last)) {
    return nextPage;
  }
  const older = [];
  const newer = [];
  for (const row of existing) {
    const sequence = Number(row?.checkpoint_sequence);
    if (!Number.isFinite(sequence) || sequence < first) {
      older.push(row);
    } else if (sequence > last) {
      newer.push(row);
    }
  }
  return [...older, ...nextPage, ...newer];
}

function renderTurnSegment(segment, idPrefix, timing = segment.find((message) => message?.run_timing)?.run_timing) {
  let lastToolCallIndex = -1;
  segment.forEach((message, index) => {
    if (String(message?.role || "") === "assistant" && toolCallsFromMessage(message).length > 0) {
      lastToolCallIndex = index;
    }
  });
  let finalAssistantIndex = -1;
  segment.forEach((message, index) => {
    if (
      index > lastToolCallIndex &&
      String(message?.role || "") === "assistant" &&
      String(message?.content || "").trim() &&
      toolCallsFromMessage(message).length === 0
    ) {
      finalAssistantIndex = index;
    }
  });

  let sections = [];
  let finalContent = "";
  // Media generated on intermediate rounds (image, then a tool call, then
  // text) must survive the collapse into one assistant bubble, so collect
  // every assistant media block in conversation order.
  const media = segment.flatMap((message) =>
    String(message?.role || "") === "assistant" ? validMediaBlocks(message?.media) : [],
  );
  segment.forEach((message, index) => {
    const role = String(message?.role || "");
    // Assistant rows are raw markdown and never carry the <user-message>
    // envelope, so unwrapping here would shred a reply that legitimately
    // quotes the tag; only user rows go through displayMessageContent.
    const content = String(message?.content || "");
    const reasoning = String(message?.metadata?.reasoning_content || message?.reasoning_content || "");
    const toolCalls = toolCallsFromMessage(message);
    if (role === "assistant") {
      if (reasoning) {
        sections = appendTextSection(sections, "Thinking", reasoning);
      }
      if (index === finalAssistantIndex) {
        finalContent = content;
        return;
      }
      if (content) {
        sections = appendTextSection(sections, "Assistant content", content);
      }
      sections = appendToolCallsSection(sections, toolCalls.map(toolCallState));
      return;
    }
    if (role === "tool") {
      for (const activity of toolMessageResultActivities(message)) {
        sections = applyToolResultToSections(sections, activity);
      }
    }
  });
  if (sections.length === 0 && !finalContent && !media.length) {
    return [];
  }
  const usage = summarizeMessageUsage(
    segment
      .filter((message) => String(message?.role || "") === "assistant")
      .map((message) => message?.usage),
  );
  // Fork-at-message needs the boundary of the whole turn: the last checkpoint
  // row inside the segment, so the fork inherits everything shown so far.
  const lastCheckpointSequence = segment.reduce(
    (max, item) => Math.max(max, Number(item?.checkpoint_sequence) || 0),
    0,
  );
  const createdAt = segmentCreatedAt(segment, finalAssistantIndex);
  // File change summaries match on turn ids; a run with steering boundaries
  // can own several, so collect every distinct one the bubble covers.
  const turnIds = [...new Set(segment
    .map((item) => String(item?.turn_id || ""))
    .filter(Boolean))];
  const speaks = extractSpeaksFromTurn(segment);
  return [
    {
      id: `${idPrefix}-assistant`,
      role: "assistant",
      ...(speaks.length ? { speaks } : {}),
      content: finalContent,
      status: timing?.status === "error" ? "error" : timing?.status === "skipped" ? "skipped" : "success",
      ...runTimingFields(timing),
      sections: finalizeToolSections(sections),
      ...(media.length ? { media } : {}),
      ...(turnIds.length ? { turnIds } : {}),
      ...(lastCheckpointSequence ? { checkpointSequence: lastCheckpointSequence } : {}),
      ...(createdAt ? { createdAt } : {}),
      ...(usage ? { usage } : {}),
    },
  ];
}

// The answer's own checkpoint time is the turn's time; fall back to the
// latest timestamp in the segment when the final message omits it.
function segmentCreatedAt(segment, finalAssistantIndex) {
  const answer = finalAssistantIndex >= 0 ? segment[finalAssistantIndex] : undefined;
  if (typeof answer?.created_at === "string" && answer.created_at) {
    return answer.created_at;
  }
  for (let index = segment.length - 1; index >= 0; index -= 1) {
    const createdAt = segment[index]?.created_at;
    if (typeof createdAt === "string" && createdAt) {
      return createdAt;
    }
  }
  return undefined;
}

function apiEventToTraceEvent(event) {
  const seq = Number.isFinite(event.sequence) ? event.sequence : Date.now() + Math.random();
  return {
    id: `${event.execution_id || "execution"}-${seq}`,
    type: event.kind || "runtime.event",
    timestamp: "",
    actor: "runtime",
    payload: tracePreviewPayload(event.data || {}),
  };
}

function tracePreviewPayload(payload) {
  if (!payload || typeof payload !== "object") {
    return {};
  }
  const preview = { ...payload };
  if (typeof preview.content === "string") {
    preview.content = limitText(preview.content, TOOL_RESULT_PREVIEW_LIMIT);
  }
  if (preview.payload && typeof preview.payload === "object") {
    preview.payload = { ...preview.payload };
    if (typeof preview.payload.content === "string") {
      preview.payload.content = limitText(preview.payload.content, TOOL_RESULT_PREVIEW_LIMIT);
    }
  }
  return preview;
}

export function splitAssistantForSteering(items, assistantId, inputId, content, newAssistantId, now = Date.now(), attachments) {
  // Deduplicate steering boundaries already rendered from history or an earlier event.
  if (items.some((item) => item.steeringInputId === inputId || item.id === `steering-${inputId}`)) return items;
  const user = {
    id: `steering-${inputId}`,
    role: "user",
    content,
    steeringInputId: inputId,
    ...(Array.isArray(attachments) && attachments.length ? { attachments } : {}),
  };
  const index = items.findIndex((item) => item.id === assistantId);
  const newAssistant = {
    id: newAssistantId,
    role: "assistant",
    content: "",
    status: "running",
    startedAt: now,
    endedAt: null,
    sections: [],
  };
  if (index < 0) {
    return [...items, user, newAssistant];
  }
  const previous = items[index] || {};
  const finalizedPrevious = {
    ...previous,
    // Freeze current partial content and activity
    endedAt: now,
    status: previous.status === "error" ? "error" : "success",
    sections: finalizeToolSections(previous.sections || []),
  };
  return [
    ...items.slice(0, index),
    finalizedPrevious,
    user,
    newAssistant,
    ...items.slice(index + 1),
  ];
}

// A message sent during a running turn is shown as soon as it is sent and
// stays pending until it belongs to the transcript: a realtime session applies
// it at the next ReAct boundary (and answers through the fork reply); a plain
// session steers its running turn, whose boundary event consumes it; an input
// the running turn could not take (``queued``) starts as the next turn once
// the running one ends.
export function addPendingSteering(pending, sessionId, entry) {
  if (!sessionId) {
    return pending;
  }
  const current = pending[sessionId] || [];
  if (current.some((item) => item.inputId === entry.inputId)) {
    return pending;
  }
  return { ...pending, [sessionId]: [...current, entry] };
}

export function markPendingSteeringQueued(pending, sessionId, inputId) {
  const current = pending[sessionId];
  if (!current?.some((item) => item.inputId === inputId && !item.queued)) {
    return pending;
  }
  return {
    ...pending,
    [sessionId]: current.map((item) => (item.inputId === inputId ? { ...item, queued: true } : item)),
  };
}

export function pendingSteeringLabel(item) {
  if (item.stale) {
    return "未生效 · 本轮已结束";
  }
  return item.queued ? "已排队 · 当前回合结束后开始" : "待生效 · 即将打断当前步骤";
}

// The turn's terminal event settles what is still pending: a queued input
// starts as the next turn (its user row arrives with that transcript); a
// steering input reported no boundary, so it never reached the model.
export function settlePendingSteeringsAtTurnEnd(pending, sessionId) {
  const current = pending[sessionId];
  if (!current?.length) {
    return pending;
  }
  const next = current.filter((item) => !item.queued).map((item) => (item.stale ? item : { ...item, stale: true }));
  if (!next.length) {
    return omitKey(pending, sessionId);
  }
  return { ...pending, [sessionId]: next };
}

export function resolvePendingSteering(pending, sessionId, inputId) {
  const current = pending[sessionId];
  if (!current?.length) {
    return pending;
  }
  const next = current.filter((item) => item.inputId !== inputId);
  if (next.length === current.length) {
    return pending;
  }
  return next.length ? { ...pending, [sessionId]: next } : omitKey(pending, sessionId);
}

// A reloaded transcript is the source of truth for which steering inputs the
// runtime consumed: the live boundary event can be missed when the stream
// tears down first, and the chip would otherwise duplicate a row that history
// shows was applied.
export function reconcilePendingSteerings(pending, sessionId, messages) {
  const current = pending[sessionId];
  if (!current?.length) {
    return pending;
  }
  const consumed = new Set(
    (Array.isArray(messages) ? messages : [])
      .map((message) => message?.steeringInputId)
      .filter(Boolean),
  );
  if (!consumed.size) {
    return pending;
  }
  const next = current.filter((item) => !consumed.has(item.inputId));
  if (next.length === current.length) {
    return pending;
  }
  return next.length ? { ...pending, [sessionId]: next } : omitKey(pending, sessionId);
}

function projectLiveExecutionEvent(updateMessages, assistantId, event) {
  updateMessages((items) => {
    let changed = false;
    const next = items.map((item) => {
      if (item.id !== assistantId) {
        return item;
      }
      const projected = projectLiveAssistantEvent(item, event);
      changed = changed || projected !== item;
      return projected;
    });
    return changed ? next : items;
  });
}

export function projectLiveAssistantEvent(message, event, now = Date.now()) {
  const kind = String(event?.kind || "");
  const payload = event?.data && typeof event.data === "object" ? event.data : {};
  if (payload.run_timing) {
    message = { ...message, ...runTimingFields(payload.run_timing) };
  }

  if (kind === "model.attempt.started") {
    // A retried attempt regenerates the whole answer, so remember the
    // committed state that predates this attempt; model.output.reset restores
    // it so the dead attempt's partial stream does not stay on screen.
    return {
      ...message,
      attemptBoundary: {
        content: message.content || "",
        sections: Array.isArray(message.sections) ? message.sections : [],
      },
    };
  }

  if (kind === "model.output.reset") {
    const boundary = message.attemptBoundary;
    if (boundary && Array.isArray(boundary.sections)) {
      return { ...message, content: boundary.content || "", sections: boundary.sections };
    }
    // Streams without attempt boundaries: thinking and streamed text are
    // always live-only, while tool rows may carry committed results.
    return {
      ...message,
      content: "",
      sections: (Array.isArray(message.sections) ? message.sections : []).filter(
        (section) => !(section?.type === "text" && section.title === "Thinking"),
      ),
    };
  }

  if (kind === "model.reasoning.delta") {
    const delta = String(payload.text || "");
    return delta ? { ...message, sections: appendDeltaSection(message.sections, "Thinking", delta) } : message;
  }

  if (kind === "model.text.delta") {
    return { ...message, content: `${message.content || ""}${String(payload.text || "")}` };
  }

  if (kind === "model.tool_call.completed" || kind === "tool.started"
      || (kind === "pygent.v1.runtime.message" && payload.role === "assistant" && toolCallsFromMessage(payload).length)) {
    if (kind === "tool.started" && isInternalToolId(payload.tool_id)) {
      const callId = String(payload.call_id || payload.tool_call_id || "");
      const internalIds = Array.isArray(message.internalToolCallIds) ? message.internalToolCallIds : [];
      if (!callId || internalIds.includes(callId)) {
        return message;
      }
      return { ...message, internalToolCallIds: [...internalIds, callId] };
    }
    const sections = Array.isArray(message.sections) ? message.sections : [];
    const knownIds = new Set(sections.flatMap((section) => (section.calls || []).map((call) => call.id)));
    const calls = kind === "pygent.v1.runtime.message" ? toolCallsFromMessage(payload) : [{
      id: payload.call_id || payload.tool_call_id,
      name: payload.name || payload.tool_name,
      arguments: payload.arguments ?? payload.args,
    }];
    let nextSections = sections;
    const newCalls = [];
    for (const raw of calls) {
      const call = toolCallState(raw);
      if (call.id && knownIds.has(call.id)) {
        nextSections = backfillToolCallState(nextSections, raw);
        continue;
      }
      newCalls.push(call);
    }
    if (!newCalls.length) {
      // Pure backfill: keep streaming content where it is instead of moving it
      // into a section for a row that already exists.
      return nextSections === sections ? message : { ...message, sections: nextSections };
    }
    if (String(message.content || "").trim()) {
      nextSections = appendTextSection(nextSections, "Assistant content", message.content);
    }
    return { ...message, content: "", sections: appendToolCallsSection(nextSections, newCalls) };
  }

  if (kind === "tool.result" || (kind === "pygent.v1.runtime.message" && payload.role === "tool")) {
    const activities = kind === "tool.result"
      ? [toolResultActivity(payload, payload)]
      : toolMessageResultActivities(payload);
    let sections = message.sections || [];
    for (const activity of activities) {
      sections = applyToolResultToSections(sections, activity);
    }
    return {
      ...message,
      sections,
    };
  }

  if (kind === "tool.completed" || kind === "tool.failed" || kind === "tool.cancelled") {
    const callId = String(payload.call_id || "");
    if ((message.internalToolCallIds || []).includes(callId)) {
      return message;
    }
    const failed = kind !== "tool.completed";
    const existing = (message.sections || []).flatMap((section) => section.calls || []).find((call) => call.id === callId);
    const result = {
      toolCallId: callId,
      content: failed ? String(payload.error || payload.error_kind || kind.replace("tool.", "")) : existing?.result || "",
      resultRef: existing?.resultRef,
      resultSize: existing?.resultSize,
      truncated: existing?.truncated,
      status: failed ? "error" : "success",
    };
    return {
      ...message,
      sections: applyToolResultToSections(message.sections || [], result),
    };
  }

  if (kind === "execution.completed") {
    return {
      ...message,
      content: String(message.content || ""),
      endedAt: message.endedAt ?? now,
      sections: finalizeToolSections(message.sections || []),
      status: "success",
    };
  }

  if (kind === "execution.cancelled") {
    return {
      ...message,
      // An interrupt keeps the streamed partial answer on screen; the cancel
      // notice only fills in when nothing was streamed.
      content: String(message.content || payload.reason || "对话已取消。"),
      endedAt: message.endedAt ?? now,
      sections: finalizeToolSections(message.sections || []),
      status: "error",
    };
  }

  if (kind === "lara.transport.error" || kind === "execution.failed" || kind === "execution.deadline_exceeded") {
    return {
      ...message,
      content: `错误：${payload.error || payload.message || "对话执行失败"}`,
      endedAt: message.endedAt ?? now,
      sections: finalizeToolSections(message.sections || []),
      status: "error",
    };
  }

  return message;
}

function activityLiveStatus(message) {
  if (message.status !== "running") {
    return "";
  }
  const sections = Array.isArray(message.sections) ? message.sections : [];
  const liveSection = latestLiveStatusSection(sections);
  if (liveSection) {
    if (liveSection.type === "tools") {
      return latestToolDescriptionFromSection(liveSection);
    }
    // Actively streaming reasoning is its own live state, shown by the
    // thinking block itself. Thinking or text behind finished tool calls
    // means the next model request is already in flight.
    const isStreamingThinking = liveSection.type === "text"
      && liveSection.title === "Thinking"
      && liveSection === sections[sections.length - 1];
    return isStreamingThinking ? "" : "模型调用中";
  }
  // Turn start and the gap after tool results: the model request is in
  // flight until reasoning, tool calls, or streamed text replaces it.
  return hasVisibleAssistantContent(message) ? "" : "模型调用中";
}

function latestLiveStatusSection(sections) {
  for (let index = sections.length - 1; index >= 0; index -= 1) {
    const section = sections[index];
    if (!section) {
      continue;
    }
    if (section.type === "text" && section.title === "Thinking") {
      return section;
    }
    if (section.type === "tools" && section.status === "running") {
      return section;
    }
    if (section.type === "text" && section.title === "Assistant content") {
      return section;
    }
  }
  return null;
}

function latestToolDescriptionFromSection(section) {
  const calls = Array.isArray(section?.calls) ? section.calls : [];
  for (let callIndex = calls.length - 1; callIndex >= 0; callIndex -= 1) {
    const call = calls[callIndex];
    const description = String(call.description || "").trim() || toolCallDisplayLabel(call);
    if (description) {
      return description;
    }
  }
  return "";
}

function hasVisibleAssistantContent(message) {
  if (String(message.content || "").trim()) {
    return true;
  }
  return (Array.isArray(message.sections) ? message.sections : []).some(
    (section) =>
      section.type === "text" &&
      section.title === "Assistant content" &&
      String(section.content || "").trim(),
  );
}

function appendDeltaSection(sections, title, delta) {
  const safeSections = Array.isArray(sections) ? [...sections] : [];
  const last = safeSections[safeSections.length - 1];
  if (last?.type === "text" && last.title === title) {
    safeSections[safeSections.length - 1] = { ...last, content: `${last.content || ""}${delta}` };
    return safeSections;
  }
  return [
    ...safeSections,
    {
      id: `text-${Date.now()}-${Math.random()}`,
      type: "text",
      title,
      content: delta,
    },
  ];
}

function appendTextSection(sections, title, content) {
  const value = String(content || "").trim();
  if (!value) {
    return Array.isArray(sections) ? sections : [];
  }
  return [
    ...(Array.isArray(sections) ? sections : []),
    {
      id: `text-${Date.now()}-${Math.random()}`,
      type: "text",
      title,
      content: value,
    },
  ];
}

function isBlankThinkingSection(section) {
  return section?.type === "text" && section.title === "Thinking" && !String(section.content || "").trim();
}

function appendToolCallsSection(sections, calls) {
  const safeCalls = Array.isArray(calls) ? calls.filter(Boolean) : [];
  if (!safeCalls.length) {
    return Array.isArray(sections) ? sections : [];
  }
  const nextSections = Array.isArray(sections) ? [...sections] : [];
  // Some routes stream a whitespace-only reasoning delta before every tool
  // round; it renders as nothing, so it must not split the tool group either.
  while (isBlankThinkingSection(nextSections[nextSections.length - 1])) {
    nextSections.pop();
  }
  const lastSection = nextSections[nextSections.length - 1];
  if (lastSection?.type === "tools") {
    // Only batches rendered back to back share one group; thinking or text
    // between batches keeps each group at its chronological position.
    nextSections[nextSections.length - 1] = {
      ...lastSection,
      status: "running",
      calls: mergeToolCalls(lastSection.calls || [], safeCalls),
    };
    return nextSections;
  }
  nextSections.push({
    id: `tools-${Date.now()}-${Math.random()}`,
    type: "tools",
    status: "running",
    calls: safeCalls,
  });
  return nextSections;
}

function applyToolResultToSections(sections, result) {
  const nextSections = Array.isArray(sections)
    ? sections.map((section) =>
        section.type === "tools" ? { ...section, calls: [...(section.calls || [])] } : section,
      )
    : [];
  for (let index = nextSections.length - 1; index >= 0; index -= 1) {
    const section = nextSections[index];
    if (section.type !== "tools") {
      continue;
    }
    if (result.toolCallId && !(section.calls || []).some((call) => call.id === result.toolCallId)) {
      continue;
    }
    const calls = applyToolResult(section.calls || [], result);
    if (calls !== section.calls) {
      nextSections[index] = {
        ...section,
        calls,
        status: calls.some((call) => call.status === "running") ? "running" : "done",
      };
      return nextSections;
    }
  }
  return appendToolCallsSection(nextSections, applyToolResult([], result));
}

function finalizeToolSections(sections) {
  return (Array.isArray(sections) ? sections : []).map((section) => {
    if (section.type !== "tools") {
      return section;
    }
    const calls = (section.calls || []).map((call) =>
      call.status === "running" && !call.backgroundRunning ? { ...call, status: "success" } : call,
    );
    const hasError = calls.some((call) => call.status === "error");
    const hasRunning = calls.some((call) => call.status === "running");
    return { ...section, calls, status: hasRunning ? "running" : hasError ? "error" : "done" };
  });
}

function toolGroupTitle(section) {
  const calls = Array.isArray(section.calls) ? section.calls : [];
  const count = calls.length;
  const verb = section.status === "running" ? "正在执行" : "已执行";
  return `${verb} ${count} 个工具调用`;
}

function traceTabEvents(tab, events) {
  if (tab === "Tools") {
    return traceToolEvents(events);
  }
  if (tab === "Changes") {
    return events.filter((event) => {
      const type = String(event.type || "");
      return type.startsWith("file.") || type === "diff.created";
    });
  }
  return events;
}

export function traceWindowNotice(meta) {
  if (!meta?.truncated) {
    return "";
  }
  return `已载入最近 ${meta.shown || 0} / ${meta.total || 0} 条，更早的记录未载入`;
}

export function dedupeTraceEvents(events) {
  const items = [];
  const seen = new Set();
  for (const event of Array.isArray(events) ? events : []) {
    const id = String(event?.id || "");
    if (id) {
      if (seen.has(id)) continue;
      seen.add(id);
    }
    items.push(event);
  }
  return items;
}

// Runtime-synthesized bookkeeping calls (deferred file effects) are executed
// without a model step: they emit tool.started/tool.completed with a tool_id
// but no name and no model.tool_call.completed, so chat rows built from them
// can only show the "tool" placeholder. They are tracked and hidden instead.
const INTERNAL_TOOL_ID_PREFIX = "pygent.v1.internal.";

function isInternalToolId(toolId) {
  return String(toolId || "").startsWith(INTERNAL_TOOL_ID_PREFIX);
}

// A row may already exist when the model completion lands (out-of-order
// started event, resumed stream); the completion carries the authoritative
// name and arguments, so fill the row in place instead of dropping the event.
// Only concrete values patch the row: the raw event has no "tool" fallback.
function backfillToolCallState(sections, toolCall) {
  const id = toolCallId(toolCall);
  const name = String(toolCall?.name || toolCall?.tool_name || toolCall?.function?.name || "");
  const argumentsText = toolCallArguments(toolCall);
  const description = argumentsText ? toolCallDescription(argumentsText) : "";
  let changed = false;
  const nextSections = sections.map((section) => {
    if (section.type !== "tools") {
      return section;
    }
    const calls = section.calls || [];
    const index = calls.findIndex((call) => call.id === id);
    if (index < 0) {
      return section;
    }
    const call = calls[index];
    const patch = {
      ...(name && name !== call.name ? { name } : {}),
      ...(description && description !== call.description ? { description } : {}),
      ...(argumentsText && argumentsText !== call.arguments ? { arguments: argumentsText } : {}),
    };
    if (!Object.keys(patch).length) {
      return section;
    }
    changed = true;
    const next = [...calls];
    next[index] = { ...call, ...patch };
    return { ...section, calls: next };
  });
  return changed ? nextSections : sections;
}

export function traceToolEvents(events) {
  const items = [];
  const byCallId = new Map();
  const internalCallIds = new Set((Array.isArray(events) ? events : [])
    .filter((event) => String(event?.type || "") === "tool.started" && isInternalToolId(event?.payload?.tool_id))
    .map((event) => String(event?.payload?.call_id || event?.payload?.tool_call_id || ""))
    .filter(Boolean));

  function upsert(callId, patch) {
    const key = callId || `tool-${items.length}`;
    let item = callId ? byCallId.get(callId) : null;
    if (!item) {
      item = {
        id: key,
        type: "tool.call",
        payload: {
          tool_call_id: callId,
          tool_name: callId || "tool",
          trace_tool: true,
          has_call: false,
          has_result: false,
          status: "running",
        },
      };
      items.push(item);
      if (callId) {
        byCallId.set(callId, item);
      }
    }
    // Replayed call records can arrive after a live result; never regress to running.
    if (patch.status === "running" && item.payload.status !== "running") {
      patch = { ...patch, status: item.payload.status };
    }
    item.payload = { ...item.payload, ...patch };
    return item;
  }

  for (const event of events) {
    const type = String(event.type || "");
    const payload = event.payload || {};

    if (type === "tool.call" || type === "model.tool_call.completed" || type === "tool.started") {
      const callId = String(payload.model_tool_call_id || payload.tool_call_id || payload.call_id || payload.id || event.id || "");
      if (internalCallIds.has(callId)) {
        continue;
      }
      const previous = byCallId.get(callId)?.payload;
      upsert(callId, {
        tool_call_id: callId,
        tool_name: String(payload.tool_name || payload.name || previous?.tool_name || "tool"),
        arguments: payload.args !== undefined || payload.arguments !== undefined
          ? stringifyToolArgs(payload.args ?? payload.arguments) : previous?.arguments || "",
        call_event: event,
        has_call: true,
        status: "running",
      });
      continue;
    }

    if (["tool.completed", "tool.failed", "tool.cancelled"].includes(type)) {
      const callId = String(payload.call_id || payload.tool_call_id || "");
      if (internalCallIds.has(callId)) {
        continue;
      }
      const failed = type !== "tool.completed";
      const patch = {
        result_event: event,
        status: failed ? "error" : "success",
      };
      if (failed) {
        patch.has_result = true;
        patch.result = stringifyDetail(payload.error || payload.error_kind || type);
      }
      upsert(callId, patch);
      continue;
    }

    if (type === "tool.result") {
      const callId = String(payload.model_tool_call_id || payload.tool_call_id || "");
      const result = toolResultActivity(payload, payload);
      const patch = {
        tool_call_id: callId,
        result_event: event,
        has_result: true,
        result: result.content,
        result_ref: payload.result_ref || "",
        result_size: payload.result_size || 0,
        truncated: Boolean(payload.truncated),
        status: result.status,
      };
      if (payload.tool_name) {
        patch.tool_name = String(payload.tool_name);
      }
      upsert(callId, patch);
      continue;
    }

    if (type === "runtime.message" || type === "pygent.v1.runtime.message") {
      if (payload.role === "assistant") {
        for (const call of toolCallsFromMessage(payload)) {
          const state = toolCallState(call);
          upsert(state.id, {
            tool_call_id: state.id,
            tool_name: state.name,
            arguments: state.arguments,
            call_event: event,
            has_call: true,
            status: "running",
          });
        }
      } else if (payload.role === "tool") {
        const result = toolResultActivity(payload);
        if (result.toolCallId) {
          upsert(result.toolCallId, {
            tool_call_id: result.toolCallId,
            result_event: event,
            has_result: true,
            result: result.content,
            status: result.status,
          });
        }
      }
    }
  }

  return items;
}

function configRows(settings) {
  return [
    ["workspace", settings.workspace_root],
    ["lara_root", settings.lara_root],
    ["agent", settings.agent],
    ["profile", settings.profile],
    ["routes", settings.routes],
    ["fallback", settings.fallback],
    ["max_steps", settings.max_steps],
    ["context_window", settings.context_window],
    ["compression_trigger", compressionTriggerLabel(settings.context_window, settings.context_compression_trigger_ratio)],
    ["user_lara_root", settings.user_lara_root],
  ];
}

export function formatConfigValue(key, value) {
  if (key === "routes") {
    const routes = Array.isArray(value) ? value : [];
    if (routes.length === 0) {
      return "-";
    }
    return routes.map((route, index) => {
      const id = String(route?.id || `route-${index + 1}`);
      const provider = String(route?.provider || "unknown");
      const model = String(route?.model_name || route?.model || "unknown");
      return `${id}  ${provider} / ${model}`;
    }).join("\n");
  }
  if (key === "fallback") {
    return Array.isArray(value) && value.length ? value.join(" → ") : "-";
  }
  if (value === undefined || value === null || value === "") {
    return "-";
  }
  return String(value);
}

function flattenSessionGroups(groups) {
  return groups.flatMap((group) => group.sessions || []);
}

export function firstSessionIdInScope(groups, activeScopeId) {
  const activeGroup = (groups || []).find((group) => group.scope?.scope_id === activeScopeId);
  return activeGroup?.sessions?.[0]?.session_id || "";
}

function latestItems(items, limit) {
  if (!Array.isArray(items) || items.length <= limit) {
    return items;
  }
  return items.slice(items.length - limit);
}

function applyRunningSessionStatus(groups, runningSessionIds) {
  if (!Object.keys(runningSessionIds).length) {
    return groups;
  }
  return groups.map((group) => ({
    ...group,
    sessions: (group.sessions || []).map((session) =>
      runningSessionIds[session.session_id] ? { ...session, last_case_run_status: "running" } : session,
    ),
  }));
}

function omitKey(items, key) {
  if (!items[key]) {
    return items;
  }
  const { [key]: _removed, ...rest } = items;
  return rest;
}

function scopeIdFromWorkspace(workspaceRoot) {
  return workspaceRoot ? `project:${workspaceRoot}` : "";
}

function compactLayoutMatches() {
  return Boolean(globalThis.window?.matchMedia?.(COMPACT_LAYOUT_QUERY).matches);
}

export function sessionFromDetail(detail) {
  // The run's final agent context (session metadata) carries pygent's own
  // calibrated last-input estimate: the same number the compression trigger
  // compares against the window, so the composer gauge matches runtime
  // decisions instead of re-deriving size from per-message usage sums.
  const context = detail?.metadata?.agent_context?.data || {};
  const lastInputTokens = Number(context.last_input_tokens);
  const compressionCount = Number(context.compression_count);
  return {
    ...(detail?.session || {}),
    selectable_models: detail?.selectable_models || [],
    ...(Number.isFinite(lastInputTokens) && lastInputTokens >= 0
      ? { context_last_input_tokens: lastInputTokens }
      : {}),
    ...(Number.isFinite(compressionCount) && compressionCount >= 0
      ? { context_compression_count: compressionCount }
      : {}),
    ...(typeof context.eternal_memory_enabled === "boolean"
      ? { eternal_memory_enabled: context.eternal_memory_enabled }
      : {}),
  };
}

// Gauge thresholds mirror the runtime: the ring turns warning at 70% and
// danger at the compression trigger ratio, so the color previews when an
// automatic compression would fire. Overshooting the window clamps at 100%.
export function contextGaugeState({ usedTokens, totalTokens, triggerRatio = 0.9 }) {
  const total = Number(totalTokens);
  if (!Number.isFinite(total) || total <= 0) {
    return { visible: false, hasUsage: false, ratio: 0, percent: 0, tier: "ok" };
  }
  const used = Number(usedTokens);
  const hasUsage = Number.isFinite(used) && used > 0;
  const ratio = hasUsage ? Math.min(used / total, 1) : 0;
  const dangerRatio = Math.min(Math.max(Number(triggerRatio) || 0.9, 0.01), 1);
  const tier = ratio >= dangerRatio ? "danger" : ratio >= 0.7 ? "warning" : "ok";
  return { visible: true, hasUsage, ratio, percent: Math.round(ratio * 100), tier };
}

function sessionDetailSignature(session) {
  return [
    session?.session_id || "",
    session?.updated_at || "",
    session?.last_case_run_id || "",
    session?.last_case_run_status || "",
    session?.model_group_name || "",
    session?.selected_model_key || "",
    stableListSignature(session?.selectable_models || [], modelSummarySignature),
  ].join("|");
}

// Bounded per-session map entry with LRU eviction (recency refresh on
// re-write). A session dropped from such a cache simply falls back to the
// API fetches the session-switch path already performs.
export function rememberSessionEntry(cache, sessionId, entry, limit = 8) {
  if (!cache || !sessionId) return entry;
  cache.delete(sessionId);
  cache.set(sessionId, entry);
  while (cache.size > limit) {
    cache.delete(cache.keys().next().value);
  }
  return entry;
}

// Paged-in raw history per session, bounded like the view cache: a session
// dropped from the cache simply reloads its tail page on the next visit.
export function rememberSessionHistory(cache, sessionId, entry, limit = 8) {
  return rememberSessionEntry(cache, sessionId, entry, limit);
}

function logSessionSwitchPerformance({ sessionId, startedAt, historyCount, historyTotal }) {
  const frame = globalThis.window?.requestAnimationFrame?.bind(globalThis.window);
  const now = globalThis.performance?.now?.bind(globalThis.performance) || Date.now;
  if (!frame || typeof globalThis.console?.info !== "function") return;
  frame(() => frame(() => {
    globalThis.console.info("[performance] session_switch", {
      session_id: sessionId,
      duration_ms: Math.round((now() - startedAt) * 10) / 10,
      history_count: historyCount,
      history_total: historyTotal,
    });
  }));
}

function sessionHistorySignature(detail) {
  const history = detail?.history || [];
  return [
    detail?.session?.session_id || "",
    detail?.history_total ?? history.length,
    detail?.history_truncated ? "truncated" : "complete",
    stableListSignature(history, historyMessageSignature),
  ].join("|");
}

function traceResponseSignature(trace, key) {
  const items = trace?.[key] || [];
  const totalKey = key === "events" ? "events_total" : "context_snapshots_total";
  const truncatedKey = key === "events" ? "events_truncated" : "context_snapshots_truncated";
  return [
    trace?.session_id || "",
    trace?.case_run_id || "",
    trace?.[totalKey] ?? items.length,
    trace?.[truncatedKey] ? "truncated" : "complete",
    stableListSignature(items, key === "events" ? traceEventSignature : contextSnapshotSignature),
  ].join("|");
}

function stableListSignature(items, itemSignature) {
  if (!Array.isArray(items) || !items.length) {
    return "0";
  }
  const first = itemSignature(items[0]);
  const last = itemSignature(items[items.length - 1]);
  return `${items.length}:${first}:${last}`;
}

function modelSummarySignature(model) {
  return `${model?.model_key || ""}:${model?.provider || ""}:${model?.model_id || ""}`;
}

function historyMessageSignature(message) {
  return [
    message?.role || "",
    message?.turn_id || "",
    message?.checkpoint_id || "",
    message?.case_run_id || "",
    message?.run_timing?.case_run_id || "",
    message?.run_timing?.status || "",
    compactValueSignature(message?.content),
  ].join(",");
}

function traceEventSignature(event) {
  const payload = event?.payload || {};
  return [
    event?.id || "",
    event?.type || "",
    payload.sequence ?? "",
    payload.kind || "",
    payload.tool_call_id || payload.call_id || payload.model_tool_call_id || "",
    payload.status || "",
  ].join(",");
}

function contextSnapshotSignature(snapshot) {
  return [
    snapshot?.snapshot_id || "",
    snapshot?.case_run_id || "",
    snapshot?.turn_id || "",
    snapshot?.compression_version ?? "",
    snapshot?.projection_revision ?? "",
  ].join(",");
}

function compactValueSignature(value) {
  if (typeof value !== "string") {
    return value === undefined || value === null ? "" : String(value);
  }
  return `${value.length}:${value.slice(0, 96)}:${value.slice(-48)}`;
}

export function shouldSubmitComposer(event) {
  return event.key === "Enter" && !event.shiftKey && !event.nativeEvent?.isComposing;
}

// The composer has a single adaptive action button: while a run is active it
// shows stop whenever there is nothing to send (empty composer, or steering
// not connected yet), and swaps to the send/steer action otherwise.
export function composerAction(running, steeringReady, hasDraft) {
  return running && (!steeringReady || !hasDraft) ? "stop" : "send";
}

export function syncComposerDraft(drafts, key, value) {
  if (value) drafts.set(key, value);
  else drafts.delete(key);
}

export function replayEventAgeMs(event, now = Date.now()) {
  const timestamp = Number(event?.timestamp_unix_ns);
  // No usable timestamp: treat as live so unknown event shapes keep the
  // current always-paint behavior.
  if (!Number.isFinite(timestamp) || timestamp <= 0) {
    return 0;
  }
  return Math.max(0, now - timestamp / 1e6);
}

export async function initializeWorkbench(
  refresh,
  {
    attempts = 20,
    retryDelay = () => new Promise((resolve) => globalThis.setTimeout(resolve, 250)),
  } = {},
) {
  let lastError;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      return await refresh();
    } catch (err) {
      lastError = err;
      if (!isTransientFetchError(err) || attempt === attempts - 1) {
        throw err;
      }
      await retryDelay();
    }
  }
  throw lastError;
}

function isTransientFetchError(error) {
  const message = String(error?.message || error).toLowerCase();
  return message.includes("failed to fetch") || message.includes("fetch failed") || message.includes("networkerror");
}

function primaryModel(settings) {
  const keys = settings.model_groups?.[settings.default_model_group]?.models || [];
  return settings.models?.[keys[0]]?.model_id || "unconfigured model";
}

// Media capability summary for the session's model picker, so a multimodal
// main model is recognizable before selection; models without declared
// media capabilities keep the plain provider/model description.
// One option builder feeds both composer states (new chat and live chat):
// every model group becomes a cascading parent whose children are its models.
// Descriptions prefer the backend's selectable_models summary for the chat's
// current group and fall back to the settings metadata elsewhere.
function modelGroupMenuOptions(settings, selectableModels = []) {
  const groups = settings.model_groups || {};
  return Object.keys(groups).flatMap((name) => {
    const children = (groups[name]?.models || []).map((key) => {
      const summary = selectableModels.find((model) => model.model_key === key);
      const native = settings.models?.[key];
      const model = summary || (native ? { model_key: key, provider: native.connection || "", model_id: native.model_id || "" } : null);
      return { value: key, group: name, label: key, description: model ? modelCapabilitySummary(model, settings) : "" };
    });
    if (!children.length) return [];
    return [{ value: name, label: name, description: children.map((child) => child.value).join(" → "), children, select: children[0] }];
  });
}

function modelCapabilitySummary(model, settings) {
  const base = `${model.provider} / ${model.model_id}`;
  const modalities = settings?.models?.[model.model_key]?.capabilities?.modalities;
  if (!modalities) return base;
  const labels = { image: "图片", audio: "音频", video: "视频" };
  const describe = (items) => items
    .filter((item) => item !== "text")
    .map((item) => labels[item] || item)
    .join("/");
  const inputs = describe(modalities.input || []);
  const outputs = describe((modalities.output || []).filter((item) => item !== "embedding"));
  const parts = [];
  if (inputs) parts.push(`输入:${inputs}`);
  if (outputs) parts.push(`输出:${outputs}`);
  return parts.length ? `${base} · ${parts.join(" · ")}` : base;
}

function formatContextWindow(value) {
  return Number.isFinite(value) ? `${value} tokens` : "unset";
}

function compressionTriggerLabel(contextWindow, triggerRatio) {
  return Number.isFinite(contextWindow) && Number.isFinite(triggerRatio)
    ? `${Math.floor(contextWindow * triggerRatio)} tokens`
    : "disabled";
}

function cleanContent(content) {
  const match = content.match(/<user-message>([\s\S]*?)<\/user-message>/);
  return (match ? match[1] : content).trim();
}

// Scheduler runs reach a session as a plain user turn wrapped in the SDK's
// <task-context> envelope (lara session run <task.session> -m ...).
function messageDisplayRole(message) {
  if (/^\s*<task-context>/.test(String(message?.content || ""))) {
    return "automation";
  }
  if (message?.kind === "lara.user.resume" || message?.data?.origin === "resume") {
    return "resume";
  }
  return "user";
}

function displayMessageContent(message) {
  return cleanContent(String(message?.content || ""));
}

function cleanSessionTitle(title) {
  return String(title || "").replace(/\s+/g, " ").trim();
}

function toolCallsFromMessage(message) {
  const payload = message?.payload && typeof message.payload === "object" ? message.payload : {};
  const rawToolCalls = message?.tool_calls || payload.tool_calls || [];
  return Array.isArray(rawToolCalls) ? rawToolCalls.filter((toolCall) => toolCall && typeof toolCall === "object") : [];
}

function toolResultActivity(message, parsed = parseJsonObject(message?.content)) {
  const payload = message?.payload && typeof message.payload === "object" ? message.payload : {};
  const status = String(parsed.status || parsed.framework_status || "result");
  const toolCallId = String(message?.model_tool_call_id || message?.tool_call_id || payload.tool_call_id || parsed.tool_call_id || "tool");
  let detail = parsed.preview || (Object.prototype.hasOwnProperty.call(parsed, "result") ? parsed.result : message?.content || "");
  if (parsed.error) {
    detail = parsed.error;
  }
  const tone = ["error", "failed", "cancelled", "rejected"].includes(status) || parsed.error
    ? "error" : ["running", "detached"].includes(status) || parsed.framework_status === "detached" ? "running" : "success";
  const taskId = parsed.task?.task_id;
  const content = stringifyDetail(detail);
  return {
    title: `工具结果：${toolCallId}`,
    toolCallId,
    content: tone === "running" && taskId ? `${content}${content ? "\n" : ""}任务：${taskId}` : content,
    status: tone,
    backgroundRunning: tone === "running",
    toolName: parsed.tool_name,
    resultRef: parsed.result_ref,
    resultSize: parsed.result_size,
    truncated: parsed.truncated,
  };
}

// Persisted and runtime tool messages carry a `results` array; map each entry
// onto the activity shape a live tool.result event produces so reloaded turns
// match the streamed view call for call.
function toolMessageResultActivities(message) {
  const results = conversationToolMessageResults(message);
  if (!results.length) {
    return [toolResultActivity(message)];
  }
  return results.map((result) => {
    const output = result.output;
    const parsed = {
      status: result.status,
      tool_name: result.name,
      ...(result.error ? { error: result.error } : {}),
      ...(result.task ? { task: result.task } : {}),
    };
    let content = "";
    if (typeof output === "string") {
      content = output;
    } else if (output && typeof output === "object") {
      if (typeof output.preview === "string" && output.preview) {
        parsed.preview = output.preview;
      }
      content = output;
    }
    return toolResultActivity(
      { content, tool_call_id: result.call_id, model_tool_call_id: result.call_id },
      parsed,
    );
  });
}

function toolCallState(toolCall) {
  const id = toolCallId(toolCall);
  const argumentsText = toolCallArguments(toolCall);
  return {
    id,
    name: toolCallName(toolCall),
    description: toolCallDescription(argumentsText),
    arguments: argumentsText,
    result: "",
    resultRef: "",
    resultSize: 0,
    truncated: false,
    status: "running",
  };
}

function mergeToolCalls(current, nextCalls) {
  const merged = Array.isArray(current) ? [...current] : [];
  const safeNextCalls = Array.isArray(nextCalls) ? nextCalls : [];
  for (const call of safeNextCalls) {
    const index = call.id ? merged.findIndex((item) => item.id === call.id) : -1;
    if (index >= 0) {
      merged[index] = {
        ...merged[index],
        ...call,
        result: merged[index].result || call.result || "",
        resultRef: merged[index].resultRef || call.resultRef || "",
      };
    } else {
      merged.push(call);
    }
  }
  return merged;
}

function applyToolResult(current, result) {
  const merged = Array.isArray(current) ? [...current] : [];
  const index = result.toolCallId ? merged.findIndex((item) => item.id === result.toolCallId) : -1;
  const patch = {
    result: result.content,
    resultRef: result.resultRef || "",
    resultSize: result.resultSize || 0,
    truncated: Boolean(result.truncated),
    status: result.status,
    backgroundRunning: Boolean(result.backgroundRunning),
  };
  if (result.toolName) {
    patch.name = result.toolName;
  }
  if (index >= 0) {
    merged[index] = { ...merged[index], ...patch };
    return merged;
  }
  const fallbackIndex = result.toolCallId ? -1 : findLastRunningToolCallIndex(merged);
  if (fallbackIndex >= 0) {
    merged[fallbackIndex] = { ...merged[fallbackIndex], ...patch };
    return merged;
  }
  if (result.toolCallId) {
    merged.push({
      id: result.toolCallId,
      name: result.toolName || "tool",
      description: "",
      arguments: "",
      ...patch,
    });
  }
  return merged;
}

function findLastRunningToolCallIndex(toolCalls) {
  const safeToolCalls = Array.isArray(toolCalls) ? toolCalls : [];
  for (let index = safeToolCalls.length - 1; index >= 0; index -= 1) {
    if (safeToolCalls[index]?.status === "running") {
      return index;
    }
  }
  return -1;
}

function toolActionLabel(name) {
  const normalized = String(name || "").trim().toLowerCase().replace(/-/g, "_");
  const aliases = {
    read: "Read",
    write: "Write",
    edit: "Edit",
    bash: "Bash",
    shell: "Bash",
    grep: "Grep",
    glob: "Glob",
    delete: "Delete",
  };
  if (aliases[normalized]) {
    return aliases[normalized];
  }
  return normalized ? normalized.replace(/_/g, " ").replace(/\b\w/g, (char) => char.toUpperCase()) : "工具";
}

function toolCallDisplayLabel(call) {
  const action = toolActionLabel(call.name);
  const target = shortToolTarget(call.name, call.arguments);
  return target ? `${action} ${target}` : action;
}

function toolStatusLabel(status) {
  const kind = statusKind(status);
  if (kind === "error") {
    return "错误";
  }
  if (kind === "success") {
    return "完成";
  }
  return "运行中";
}

function shortToolTarget(name, args) {
  const parsed = parseJsonObject(args);
  const normalized = String(name || "").trim().toLowerCase().replace(/-/g, "_");
  if (normalized === "bash" || normalized === "shell") {
    return compactText(String(parsed.command || parsed.cmd || ""));
  }
  if (normalized === "grep") {
    return compactText(String(parsed.pattern || parsed.query || parsed.regex || "").trim());
  }
  if (normalized === "glob") {
    return compactText(String(parsed.pattern || parsed.glob_pattern || parsed.glob || parsed.include || "").trim());
  }
  const path = String(parsed.path || parsed.file_path || parsed.file || parsed.target || parsed.filename || "").trim();
  return path ? shortPathLabel(path) : "";
}

function compactText(value) {
  const compact = String(value || "").replace(/\s+/g, " ").trim();
  return compact.length <= 48 ? compact : `${compact.slice(0, 45)}...`;
}

function shortPathLabel(value) {
  const parts = String(value || "").replace(/\\/g, "/").split("/").filter(Boolean);
  return parts.length >= 2 ? parts.slice(-2).join("/") : parts[0] || value;
}

function toolCallId(toolCall) {
  return String(toolCall?.id || toolCall?.tool_call_id || toolCall?.call_id || "");
}

function toolCallName(toolCall) {
  const fn = toolCall?.function && typeof toolCall.function === "object" ? toolCall.function : {};
  return String(fn.name || toolCall?.name || toolCall?.tool_name || "tool");
}

function toolCallArguments(toolCall) {
  const fn = toolCall?.function && typeof toolCall.function === "object" ? toolCall.function : {};
  const args = Object.prototype.hasOwnProperty.call(fn, "arguments") ? fn.arguments : toolCall?.arguments;
  if (args === undefined || args === null) {
    return "";
  }
  return limitText(typeof args === "string" ? args : safeJsonStringify(args), TOOL_ARGUMENT_PREVIEW_LIMIT);
}

function toolCallDescription(argumentsText) {
  const parsed = parseJsonObject(argumentsText);
  return String(parsed.description || "").trim();
}

function parseJsonObject(value) {
  try {
    const parsed = JSON.parse(String(value || ""));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function stringifyDetail(value) {
  return limitText(typeof value === "string" ? value : safeJsonStringify(value), TOOL_RESULT_PREVIEW_LIMIT);
}

function stringifyFullDetail(value) {
  return typeof value === "string" ? value : safeJsonStringify(value);
}

function activityTone(status) {
  const kind = statusKind(status);
  if (kind === "error") {
    return "error";
  }
  if (kind === "running") {
    return "warning";
  }
  if (kind === "success") {
    return "success";
  }
  return "ready";
}

function activityToolBatchTitle(calls) {
  const safeCalls = Array.isArray(calls) ? calls : [];
  for (const call of safeCalls) {
    if (call.description) {
      return call.description;
    }
  }
  return "Acting";
}

export function eventSummary(event) {
  const payload = event.payload || {};
  if (event.type === "conversation.tool_message") {
    const results = conversationToolMessageResults(payload);
    if (results.length) {
      return results
        .map((result) => `${String(result.name || "tool")}  ${conversationToolResultStatus(result)}`)
        .join("  ·  ");
    }
    return "No tool results";
  }
  if (payload.trace_tool) {
    const status = String(payload.status || "running");
    const parts = [status === "error" ? "失败" : status === "success" ? "已完成" : "运行中"];
    const target = shortToolTarget(payload.tool_name, payload.arguments);
    if (target) {
      parts.push(target);
    }
    return parts.join("  ");
  }
  if (isFileTraceEvent(event)) {
    return fileEventPath(event) || "Path unavailable";
  }
  if (payload.delta) {
    return payload.delta;
  }
  if (payload.error) {
    const diagnostic = modelFailureDiagnostic(payload.model_failure);
    return diagnostic ? `${payload.error}  ·  ${diagnostic}` : payload.error;
  }
  if (payload.content) {
    return String(payload.content).slice(0, 180);
  }
  return limitText(safeJsonStringify(payload), 180);
}

function modelFailureDiagnostic(failure) {
  const attempts = Array.isArray(failure?.details?.attempts) ? failure.details.attempts : [];
  const attempt = attempts.at(-1);
  if (!attempt || typeof attempt !== "object") {
    return "";
  }
  const parts = [];
  if (attempt.reason_code) parts.push(String(attempt.reason_code));
  if (attempt.http_status) parts.push(`HTTP ${attempt.http_status}`);
  if (attempt.model_key) parts.push(String(attempt.model_key));
  return parts.join("  ·  ");
}

export function eventTitle(event) {
  const payload = event.payload || {};
  if (payload.trace_tool) {
    return toolActionLabel(payload.tool_name);
  }
  if (isFileTraceEvent(event)) {
    return fileEventAction(event.type);
  }
  return event.type || "event";
}

export function traceEventDetails(event, tab) {
  const payload = event.payload || {};
  if (tab === "Tools" && payload.trace_tool) {
    const sections = [];
    if (payload.arguments) {
      sections.push(`Arguments\n${payload.arguments}`);
    }
    if (payload.result) {
      sections.push(`${payload.status === "error" ? "Error" : "Result"}\n${payload.result}`);
    }
    return sections.join("\n\n");
  }
  if (tab === "Changes" && isFileTraceEvent(event)) {
    return safeJsonStringify(payload);
  }
  if (tab === "Events") {
    if (event.type === "conversation.tool_message") {
      return conversationToolMessageDetails(payload);
    }
    const content = typeof payload.content === "string" ? payload.content : "";
    return content || safeJsonStringify(payload);
  }
  return "";
}

function conversationToolMessageResults(payload) {
  const results = Array.isArray(payload?.results) ? payload.results : [];
  return results.filter((result) => result && typeof result === "object");
}

function conversationToolResultStatus(result) {
  return String(result?.status || (result?.error ? "error" : "result"));
}

function conversationToolResultValue(result) {
  return result?.error || result?.output || "";
}

function conversationToolMessageDetails(payload) {
  const results = conversationToolMessageResults(payload);
  if (!results.length) {
    return "No tool results";
  }
  return results.map((result) => {
    const name = String(result.name || "tool");
    const status = conversationToolResultStatus(result);
    const callId = String(result.call_id || "");
    const heading = [name, status, callId].filter(Boolean).join("  ·  ");
    return `${heading}\n${stringifyDetail(conversationToolResultValue(result))}`;
  }).join("\n\n");
}

function isFileTraceEvent(event) {
  const type = String(event?.type || "");
  return type.startsWith("file.") || type === "diff.created";
}

function fileEventPath(event) {
  const payload = event?.payload || {};
  return String(payload.path || payload.file_path || payload.file || payload.target || "").trim();
}

function fileEventAction(type) {
  const actions = {
    "file.read": "Read file",
    "file.write": "Wrote file",
    "file.edit": "Edited file",
    "file.delete": "Deleted file",
    "diff.created": "Created diff",
  };
  return actions[String(type || "")] || String(type || "File event");
}

function eventTone(event) {
  const payload = event.payload || {};
  if (payload.trace_tool) {
    return activityTone(payload.status);
  }
  if (payload.error || payload.status === "error") {
    return "error";
  }
  if (String(event.type || "").includes("warning")) {
    return "warning";
  }
  return "success";
}

function statusTone(status) {
  const kind = statusKind(status);
  if (kind === "running") {
    return "warning";
  }
  if (kind === "error") {
    return "error";
  }
  return "success";
}

function statusLabel(status) {
  const value = String(status || "Ready");
  if (value === "passed") {
    return "完成";
  }
  const labels = {
    Ready: "就绪",
    Connecting: "连接中",
    Loading: "加载中",
    Running: "运行中",
    Reconnecting: "重连中",
    Done: "完成",
    Error: "错误",
    Skipped: "已跳过",
    Offline: "离线",
  };
  return labels[value] || value;
}

function sessionStatusLabel(status) {
  // Callers pass the sessionStatusKind, not the raw run status.
  if (status === "running") {
    return "Running";
  }
  if (status === "paused") {
    return "Paused";
  }
  return "Done";
}

function statusKind(status) {
  const value = String(status || "").toLowerCase();
  if (value.includes("error") || value.includes("fail")) return "error";
  if (value.includes("run") || value.includes("live") || value.includes("load")) return "running";
  if (value.includes("success") || value.includes("done") || value.includes("pass")) return "success";
  return "ready";
}

function shortPath(path) {
  if (!path) {
    return "";
  }
  return path.length <= 36 ? path : `...${path.slice(-33)}`;
}

function shortId(value) {
  if (!value) {
    return "";
  }
  return value.length <= 16 ? value : `${value.slice(0, 8)}...${value.slice(-6)}`;
}

function readableError(err) {
  return err instanceof Error ? err.message : String(err);
}

function stringifyToolArgs(value) {
  if (value === undefined || value === null) {
    return "";
  }
  return limitText(typeof value === "string" ? value : safeJsonStringify(value), TOOL_ARGUMENT_PREVIEW_LIMIT);
}

function safeJsonStringify(value) {
  try {
    return JSON.stringify(value, (_key, item) => (typeof item === "bigint" ? item.toString() : item), 2);
  } catch {
    return String(value);
  }
}

function limitText(value, limit) {
  const text = String(value || "");
  if (text.length <= limit) {
    return text;
  }
  return `${text.slice(0, limit)}\n\n[truncated ${text.length - limit} chars]`;
}
