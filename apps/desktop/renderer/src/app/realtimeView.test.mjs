import assert from "node:assert/strict";
import { test } from "node:test";

import {
  createSpeechStream,
  displayRowsForView,
  extractSpeaksFromTurn,
  exchangeHistoryRows,
  mergeRealtimeTimeline,
  speechFromDelivery,
  isInternalMessage,
  isLaraSaysSession,
  LARA_SAYS_SESSION_MODE,
  loadViewMode,
  normalizeViewMode,
  storeViewMode,
} from "./realtimeView.js";

function withStorage(fn) {
  const store = new Map();
  globalThis.window = {
    localStorage: {
      getItem: (key) => (store.has(key) ? store.get(key) : null),
      setItem: (key, value) => store.set(key, value),
    },
  };
  try {
    fn(store);
  } finally {
    delete globalThis.window;
  }
}

test("normalizeViewMode defaults unknown modes to front", () => {
  assert.equal(normalizeViewMode("back"), "back");
  assert.equal(normalizeViewMode("front"), "front");
  assert.equal(normalizeViewMode(undefined), "front");
  assert.equal(normalizeViewMode("nonsense"), "front");
});

test("view mode persists per session", () => {
  withStorage(() => {
    storeViewMode("s1", "back");
    storeViewMode("s2", "weird");
    assert.equal(loadViewMode("s1"), "back");
    assert.equal(loadViewMode("s2"), "front");
    assert.equal(loadViewMode("missing"), "front");
  });
});

test("finalizer reminders are internal in both views", () => {
  const row = { id: "r1", role: "user", kind: "pygent.v1.realtime.finalizer", content: "提醒" };
  assert.equal(isInternalMessage(row), true);
  assert.equal(displayRowsForView([row], "front").length, 0);
  assert.equal(displayRowsForView([row], "back").length, 0);
});

test("history renders only confirmed speak deliveries, in call order", () => {
  const turn = [
    { role: "assistant", tool_calls: [
      { call_id: "a", name: "speak", arguments: { text: "first" } },
      { call_id: "b", name: "speak", arguments: { text: "failed" } },
      { call_id: "c", name: "speak", arguments: JSON.stringify({ text: "final" }) },
      { call_id: "d", name: "speak", arguments: { say_nothing: true } },
      { call_id: "e", name: "speak", arguments: { text: "unconfirmed" } },
    ] },
    { role: "tool", results: [
      { call_id: "a", status: "succeeded", output: "delivered" },
      { call_id: "b", status: "failed", output: "something went wrong" },
      { call_id: "c", status: "succeeded", output: "delivered" },
      { call_id: "d", status: "succeeded", output: "silent" },
    ] },
  ];
  assert.deepEqual(extractSpeaksFromTurn(turn).map((speech) => speech.text), ["first", "final"]);
});

test("a legacy continuation restores its exchange without exposing the system reminder", () => {
  const rows = exchangeHistoryRows({
    kind: "pygent.v1.realtime.continuation",
    data: { opening_exchange_ids: ["realtime-exchange:follow-up"] },
    content: "<system-reminder>Internal</system-reminder>\n<user-asked>\nQuestion\n</user-asked>\n<your-response-in-another-session>\nAnswer\n</your-response-in-another-session>",
  }, "history");
  assert.deepEqual(rows.map((row) => [row.id, row.role]), [
    ["interrupt-follow-up", "user"], ["reply-follow-up", "assistant"],
  ]);
  assert.equal(rows[0].content, "Question");
  assert.equal(rows[1].speaks[0].text, "Answer");
  assert.deepEqual(displayRowsForView(rows, "back"), []);
});

test("durable replies reconcile with existing input and keep response attachments", () => {
  const id = "realtime-exchange:b";
  const history = exchangeHistoryRows({
    kind: "pygent.v1.realtime.exchange",
    data: { input_id: id },
    created_at: "2026-11-30T10:03:00+08:00",
    content: "<user-asked>\n1. First\n2. Second\n</user-asked>",
    realtime_receipts: { [id]: [
      { input_id: "a", text: "First" },
      { input_id: "b", text: "Second", reply: { attachments: ["out/report.pdf"] } },
    ] },
  }, "history");
  const inputs = [{ inputId: "b", text: "Second", state: "sending", createdAt: "2026-11-30T10:02:00+08:00" }];
  const rows = mergeRealtimeTimeline(history, inputs);
  assert.equal(rows.length, 3);
  assert.equal(rows.find((row) => row.id === "interrupt-b").deliveryState, undefined);
  assert.deepEqual(rows.find((row) => row.id === "reply-b").speaks[0].attachments, ["out/report.pdf"]);
  assert.equal(speechFromDelivery({ say_nothing: true }), null);
});

test("queued input is replaced by its durable turn", () => {
  const rows = [{ id: "history", inputId: "queued", role: "user", content: "hello" }];
  assert.deepEqual(mergeRealtimeTimeline(rows, [{ inputId: "queued", state: "queued" }]), rows);
});

test("extractSpeaksFromTurn returns an empty list without a speak call", () => {
  const turn = [
    { role: "user", content: "first" },
    { role: "assistant", content: "纯文本", tool_calls: [] },
  ];
  assert.deepEqual(extractSpeaksFromTurn(turn), []);
});

test("front view keeps user rows, turns running rows into indicators, finished silent rows disappear", () => {
  const rows = [
    { id: "u1", role: "user", content: "把报表导出修一下" },
    { id: "a1", role: "assistant", status: "running", sections: [] },
  ];
  const front = displayRowsForView(rows, "front");
  assert.equal(front.length, 2);
  assert.equal(front[0].role, "user");
  assert.equal(front[1].frontWorking, true);

  const finishedSilent = [
    { id: "u1", role: "user", content: "任务" },
    { id: "a1", role: "assistant", status: "done", content: "内部草稿", sections: [] },
  ];
  const frontDone = displayRowsForView(finishedSilent, "front");
  assert.equal(frontDone.length, 1);
  assert.equal(frontDone[0].role, "user");
});

test("front view renders speak rows and drops intermediate work", () => {
  const rows = [
    { id: "u1", role: "user", content: "任务" },
    {
      id: "a1",
      role: "assistant",
      status: "done",
      sections: [{ type: "text", title: "Thinking", text: "内部思考" }],
      speaks: [
        { text: "进展汇报", attachments: [], sayNothing: false },
        { text: "给你的结论", attachments: [], sayNothing: false },
      ],
    },
    { id: "u2", role: "user", content: "收到" },
    {
      id: "a2",
      role: "assistant",
      status: "done",
      content: "",
      speaks: [{ text: null, attachments: [], sayNothing: true }],
    },
  ];
  const front = displayRowsForView(rows, "front");
  assert.equal(front.length, 4);
  assert.equal(front[1].frontSpeak, true);
  assert.deepEqual(front[1].speaks.map((speak) => speak.text), ["进展汇报", "给你的结论"]);
  assert.equal(front[3].speaks[0].sayNothing, true);
});

test("back view drops user inputs and keeps agent rows", () => {
  const rows = [
    { id: "u1", role: "user", content: "把报表导出修一下" },
    { id: "a1", role: "assistant", status: "done", sections: [{ type: "tool" }] },
    { id: "u2", role: "user", content: "收到" },
    { id: "a2", role: "assistant", status: "running", sections: [] },
  ];
  const back = displayRowsForView(rows, "back");
  assert.deepEqual(back.map((row) => row.id), ["a1", "a2"]);
  assert.equal(back[0].sections.length, 1);
});

test("off mode (realtime disabled) passes rows through untouched", () => {
  const rows = [
    { id: "u1", role: "user", content: "任务" },
    {
      id: "a1",
      role: "assistant",
      status: "done",
      content: "普通会话的回答",
      sections: [{ type: "tool" }],
    },
    { id: "internal", role: "user", kind: "pygent.v1.realtime.finalizer", content: "提醒" },
  ];
  assert.equal(displayRowsForView(rows, "off"), rows);
});

test("front filtering composes with speak history rows", () => {
  const rows = [
    { id: "u1", role: "user", content: "任务" },
    { id: "internal", role: "user", kind: "pygent.v1.realtime.finalizer", content: "提醒" },
    {
      id: "a1",
      role: "assistant",
      status: "done",
      speaks: [{ text: "说完了", attachments: ["out/result.txt"], sayNothing: false }],
    },
  ];
  const front = displayRowsForView(rows, "front");
  assert.deepEqual(front.map((row) => row.id), ["u1", "a1"]);
  assert.equal(front[1].speaks[0].attachments[0], "out/result.txt");
});

test("isLaraSaysSession matches only the dedicated session mode", () => {
  assert.equal(isLaraSaysSession({ mode: LARA_SAYS_SESSION_MODE }), true);
  assert.equal(isLaraSaysSession({ mode: "chat" }), false);
  assert.equal(isLaraSaysSession({}), false);
  assert.equal(isLaraSaysSession(null), false);
});


test("a streamed speak takes the trailing working row until delivery", () => {
  const readSpeech = createSpeechStream();
  const running = { id: "active", role: "assistant", status: "running" };
  const first = { id: "first", role: "assistant", speaks: [{ text: "Earlier" }] };
  const view = (speechPreview, prior = first) => displayRowsForView([
    running, prior, { id: "follow-up", role: "user", content: "Question" },
  ].map((row) => row === running ? { ...row, speechPreview } : row), "front");
  const delta = (data) => readSpeech({ kind: "model.tool_call.delta", data: { index: 0, ...data } });

  assert.equal(view("").at(-1).frontWorking, true);
  assert.equal(delta({ name_delta: "sp", arguments_delta: '{"text":"Hel' }), "");
  assert.equal(delta({ name_delta: "eak", call_id_delta: "call-1" }), "Hel");
  const preview = view(delta({ arguments_delta: 'lo\\nwor' })).at(-1);
  assert.equal(preview.id, "active");
  assert.equal(preview.frontWorking, undefined);
  assert.deepEqual(preview.speaks, [{ text: "Hello\nwor", streaming: true }]);

  assert.equal(readSpeech({ kind: "model.tool_call.completed", data: {
    index: 0, call_id: "call-1", name: "speak", arguments: { text: "Hello\nworld" },
  } }), "Hello\nworld");
  const delivered = readSpeech({ kind: "pygent.v1.realtime.speak", data: { text: "Hello\nworld" } });
  assert.equal(delivered, "");
  const after = view(delivered, { ...first, speaks: [{ text: "Hello\nworld" }] });
  assert.deepEqual(after.map((row) => row.id), ["first", "follow-up", "active"]);
  assert.equal(after.at(-1).frontWorking, true);
  assert.equal(displayRowsForView([{ ...running, status: "success" }], "front").length, 0);
});

test("speech previews ignore other tools and clear on a failed or silent speak", () => {
  const readSpeech = createSpeechStream();
  const track = (kind, data) => readSpeech({ kind, data });
  assert.equal(track("model.tool_call.delta", { index: 0, name_delta: "bash", arguments_delta: '{"text":"Secret' }), "");
  assert.equal(track("model.tool_call.delta", { index: 1, name_delta: "speak", call_id_delta: "speech", arguments_delta: '{"attachments":["example"],"text":"A\\u00' }), "A");
  assert.equal(track("model.tool_call.delta", { index: 1, arguments_delta: 'e9"' }), "Aé");
  assert.equal(track("tool.failed", { call_id: "speech" }), "");
  assert.equal(track("model.tool_call.completed", { index: 1, name: "speak", arguments: { say_nothing: true } }), "");
});

test("fork replies interleave with individual speech by delivery time after reloading", () => {
  const live = { id: "live", role: "assistant", status: "running" };
  const run = { id: "run", role: "assistant", createdAt: 6_000, speaks: [
    { text: "Before the fork replied", createdAt: 2_000 },
    { text: "After the fork replied", createdAt: 6_000 },
  ] };
  const exchange = exchangeHistoryRows({
    kind: "pygent.v1.realtime.exchange",
    created_at: 5_000,
    data: { input_id: "realtime-exchange:fork" },
    content: "<user-asked>\nQuestion\n</user-asked>",
    realtime_receipts: { "realtime-exchange:fork": [
      { input_id: "fork", text: "Question", created_at: 1_000,
        reply_at: 3_000, reply: { text: "Immediate reply" } },
    ] },
  }, "history");
  const expected = ["interrupt-fork", "run-speak-0", "reply-fork", "run-speak-1", "live"];
  assert.deepEqual(displayRowsForView([run, ...exchange, live], "front").map((row) => row.id), expected);
  const overlay = [{ inputId: "fork", text: "Question", createdAt: 1_000,
    reply: { text: "Immediate reply", createdAt: 3_000 } }];
  assert.deepEqual(displayRowsForView(mergeRealtimeTimeline([run, live], overlay), "front").map((row) => row.id), expected);
  assert.deepEqual(displayRowsForView([run, ...exchange, live], "back").map((row) => row.id), ["run", "live"]);
});
