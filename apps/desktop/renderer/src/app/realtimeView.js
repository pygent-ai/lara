// Realtime front/back dual-view state and row filtering (design §8).
//
export const VIEW_MODES = ["front", "back"];
const STORAGE_KEY = "lara.desktop.realtime-view-modes.v1";

// The dedicated sidebar session ("Lara说") is the only one where realtime
// interaction exists; the backend gates the feature on this session mode.
export const LARA_SAYS_SESSION_MODE = "pygent.v1-says";

export function isLaraSaysSession(session) {
  return String(session?.mode || "") === LARA_SAYS_SESSION_MODE;
}

// Kinds that are internal coordination signals: never rendered as rows in
// either view (envelope/nudge ride inside tool results and are naturally
// invisible in the front view).
const EXCHANGE_KIND = "pygent.v1.realtime.exchange";
const CONTINUATION_KIND = "pygent.v1.realtime.continuation";
const INTERNAL_KINDS = new Set([
  EXCHANGE_KIND,
  CONTINUATION_KIND,
  "pygent.v1.realtime.finalizer",
]);

export function normalizeViewMode(mode) {
  return mode === "back" ? "back" : "front";
}

export function loadViewMode(sessionId) {
  if (!sessionId) return "front";
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    const modes = raw ? JSON.parse(raw) : {};
    return normalizeViewMode(modes?.[sessionId]);
  } catch {
    return "front";
  }
}

export function storeViewMode(sessionId, mode) {
  if (!sessionId) return;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    const modes = raw ? JSON.parse(raw) : {};
    modes[sessionId] = normalizeViewMode(mode);
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(modes));
  } catch {
    // Persistence is best-effort; the in-memory mode still applies.
  }
}

export function isInternalMessage(message) {
  return INTERNAL_KINDS.has(String(message?.kind || ""));
}

export function isSpeakToolCall(call) {
  return String(call?.name || "") === "speak" || String(call?.function?.name || "") === "speak";
}

export function speakArguments(raw) {
  const value = raw?.arguments ?? raw?.args ?? raw?.function?.arguments;
  let parsed = value;
  if (typeof parsed === "string") {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      return null;
    }
  }
  if (!parsed || typeof parsed !== "object") return null;
  const sayNothing = parsed.say_nothing === true;
  const text = sayNothing ? null : String(parsed.text || "").trim() || null;
  const attachments = Array.isArray(parsed.attachments)
    ? parsed.attachments.map((item) => String(item))
    : [];
  if (!sayNothing && !text && attachments.length === 0) return null;
  return { text, attachments, sayNothing };
}

export function extractSpeaksFromTurn(turnMessages) {
  const messages = Array.isArray(turnMessages) ? turnMessages : [];
  const delivered = new Map(messages.flatMap((message) =>
    message?.role === "tool" && Array.isArray(message.results)
      ? message.results
        .filter((result) => result.status === "succeeded" && result.output === "delivered")
        .map((result) => [result.call_id, message.created_at || null])
      : [],
  ));
  return messages.flatMap((message) => {
    const calls = message?.tool_calls || message?.payload?.tool_calls;
    if (message?.role !== "assistant" || !Array.isArray(calls)) return [];
    return calls.flatMap((call) => {
      if (!isSpeakToolCall(call) || !delivered.has(call.call_id || call.id)) return [];
      const speech = speakArguments(call);
      return speech && !speech.sayNothing ? [{ ...speech, createdAt: delivered.get(call.call_id || call.id) || message.created_at }] : [];
    });
  });
}

export function speechFromDelivery(delivery, createdAt) {
  const text = String(delivery?.text || "").trim();
  const attachments = Array.isArray(delivery?.attachments) ? delivery.attachments : [];
  if (delivery?.say_nothing || (!text && !attachments.length)) return null;
  return { text, attachments, createdAt };
}

export function realtimeReplyRow(inputId, speech, { fork = false } = {}) {
  return { id: `reply-${inputId}`, role: "assistant", status: "done", speaks: [speech], realtimeOnly: true, forkReply: fork };
}

export function exchangeHistoryRows(message, rowId) {
  if (message.kind !== EXCHANGE_KIND && message.kind !== CONTINUATION_KIND) return null;
  const source = String(message.content || "");
  const exchanges = [...source.matchAll(/<user-asked>\r?\n([\s\S]*?)\r?\n<\/user-asked>([\s\S]*?)(?=<user-asked>|$)/g)];
  const exchangeIds = message.kind === EXCHANGE_KIND
    ? [message.data?.input_id]
    : message.data?.opening_exchange_ids || [];
  return exchanges.flatMap((match, index) => {
    const exchangeId = exchangeIds[index] || `${rowId}-${index}`;
    const inputId = String(exchangeId).replace(/^realtime-exchange:/, "").replace(/:g\d+$/, "");
    const historicalReply = match[2].match(/<your-response-in-another-session>\r?\n([\s\S]*?)\r?\n<\/your-response-in-another-session>/)?.[1];
    const entries = message.realtime_receipts?.[exchangeId] || [{
      input_id: inputId,
      text: match[1].trim(),
      attachments: message.data?.attachments,
      reply: { text: /^\((?:decided not to speak|no verbal reply)\)$/.test(historicalReply || "") ? "" : historicalReply },
    }];
    return entries.flatMap((entry) => {
      const speech = speechFromDelivery(entry.reply, message.created_at);
      return [
        {
          id: `interrupt-${entry.input_id}`, role: "user", content: entry.text,
          createdAt: message.created_at, attachments: entry.attachments, realtimeOnly: true,
        },
        ...(speech ? [realtimeReplyRow(entry.input_id, speech, { fork: true })] : []),
      ];
    });
  });
}

export function mergeRealtimeTimeline(rows, inputs) {
  if (!inputs.length) return rows;
  const byId = new Map(rows.map((row) => [row.id, row]));
  const turnInputs = new Set(rows.filter((row) => row.inputId).map((row) => row.inputId));
  const overlay = inputs.flatMap(({ inputId, text, attachments, createdAt, state, reply }) => {
    if (turnInputs.has(inputId)) return [];
    const id = `interrupt-${inputId}`;
    const replyId = `reply-${inputId}`;
    const durable = byId.get(id);
    const delivery = reply || byId.get(replyId)?.speaks?.[0];
    return [
      { ...durable, id, role: "user", content: text, attachments, createdAt, realtimeOnly: true,
        deliveryState: durable ? undefined : state },
      ...(delivery ? [realtimeReplyRow(inputId, delivery, { fork: true })] : []),
    ];
  });
  const replaced = new Set(overlay.map((row) => row.id));
  const result = rows.filter((row) => !replaced.has(row.id));
  for (const row of overlay) {
    const instant = new Date(row.createdAt || row.speaks?.[0]?.createdAt).getTime();
    const index = result.findIndex((existing) => (
      new Date(existing.createdAt || existing.speaks?.[0]?.createdAt || existing.startedAt).getTime() > instant
    ));
    result.splice(index < 0 ? result.length : index, 0, row);
  }
  return result;
}

/**
 * The view filter over transcript rows.
 *
 * Front: user rows stay, internal kinds drop, an assistant row becomes
 * either speak bubbles (row.speaks), a working indicator (row.status
 * "running"), or disappears (finished without speaking — invisible work).
 * Back: user inputs and internal kinds drop; assistant rows pass as-is.
 */
export function displayRowsForView(items, mode) {
  // Sessions without realtime interaction render exactly as before: "off"
  // bypasses before normalization (normalizeViewMode would fold it to front).
  if (mode === "off") return Array.isArray(items) ? items : [];
  const view = normalizeViewMode(mode);
  const rows = Array.isArray(items) ? items : [];
  if (view === "back") {
    return rows.filter((row) => !row.realtimeOnly && !isInternalMessage(row) && row.role !== "user");
  }
  const output = [];
  for (const row of rows) {
    if (isInternalMessage(row)) continue;
    if (row?.role === "assistant") {
      if (row.status === "running") {
        output.push({ ...row, frontWorking: true });
        continue;
      }
      if (["error", "failed", "skipped", "cancelled"].includes(row.status)) {
        output.push({ ...row, frontTerminal: true });
      } else if (Array.isArray(row.speaks) && row.speaks.length > 0) {
        output.push({ ...row, frontSpeak: true });
      }
      continue;
    }
    if (row?.role === "user" || row?.role === "resume" || row?.role === "automation") {
      output.push(row);
    }
  }
  return output;
}
