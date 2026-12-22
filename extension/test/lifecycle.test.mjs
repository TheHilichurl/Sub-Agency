import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { NativeClient } from "../dist/lib/nativeClient.mjs";
import { TabLifecycleController } from "../dist/lib/tabLifecycle.mjs";

function createFakeTabs({ discardThrows = false } = {}) {
  let nextId = 100;
  const tabMap = new Map();
  const updatedListeners = [];
  const calls = [];

  return {
    calls,
    api: {
      async get(tabId) {
        return tabMap.get(tabId) ?? { id: tabId, status: "complete", active: true, url: "about:blank" };
      },
      async create(props) {
        const id = nextId++;
        for (const t of tabMap.values()) t.active = false;
        const tab = { id, url: props.url, status: "complete", active: props.active ?? true };
        tabMap.set(id, tab);
        calls.push({ op: "create", id, url: props.url });
        return tab;
      },
      async update(tabId, props) {
        if (props.active) {
          for (const t of tabMap.values()) t.active = false;
        }
        const prev = tabMap.get(tabId) ?? { id: tabId, status: "complete" };
        const tab = {
          ...prev,
          url: props.url ?? prev.url,
          active: props.active ?? prev.active,
          status: "complete",
        };
        tabMap.set(tabId, tab);
        calls.push({ op: "update", tabId, url: props.url, active: props.active });
        return tab;
      },
      async reload(tabId) {
        calls.push({ op: "reload", tabId });
      },
      async discard(tabId) {
        calls.push({ op: "discard", tabId });
        if (discardThrows) {
          throw new Error("Cannot discard active tab");
        }
      },
      async sendMessage(tabId, msg) {
        calls.push({ op: "sendMessage", tabId, msg });
        if (msg?.type === "CHECK_DOM_HEALTH") {
          return { ok: true, missing_anchors: [], checked_anchors: { input: true } };
        }
        return { ok: true };
      },
      onUpdated: {
        addListener(cb) {
          updatedListeners.push(cb);
        },
        removeListener(cb) {
          const i = updatedListeners.indexOf(cb);
          if (i >= 0) updatedListeners.splice(i, 1);
        },
      },
    },
  };
}

test("manifest.json pins deterministic RSA key and asset_diet.json scopes Gemini without blocking fonts", () => {
  const manifest = JSON.parse(readFileSync("manifest.json", "utf8"));
  assert.ok(typeof manifest.key === "string" && manifest.key.length > 100);
  assert.ok(Array.isArray(manifest.web_accessible_resources));

  const rules = JSON.parse(readFileSync("rules/asset_diet.json", "utf8"));
  assert.ok(Array.isArray(rules));
  assert.ok(rules.length >= 5);
  for (const r of rules) {
    assert.equal(typeof r.id, "number");
    assert.equal(r.action.type, "block");
    assert.ok(r.condition);
    assert.deepEqual(r.condition.initiatorDomains, ["gemini.google.com", "aistudio.google.com"]);
    const rtypes = r.condition.resourceTypes ?? [];
    assert.ok(!rtypes.includes("font"), "must not block font ligatures on Gemini Web");
    assert.ok(!rtypes.includes("main_frame"));
    assert.ok(!rtypes.includes("websocket"));
  }
});

test("TabLifecycleController maintains anchor tab on hibernate and never leaks workerTabId if discard throws", async () => {
  const sent = [];
  let msgCb = null;
  const client = new NativeClient({
    profileDir: "Profile 1",
    connectNative: () => ({
      postMessage(m) {
        sent.push(m);
      },
      disconnect() {},
      onMessage: {
        addListener(cb) {
          msgCb = cb;
        },
      },
      onDisconnect: { addListener() {} },
    }),
    onCommand: async () => {},
  });
  client.start();
  msgCb({
    type: "REGISTER_ACK",
    slot_id: "slot_worker_01",
    role: "coder",
    proxy_url: null,
    target_url: "https://gemini.google.com/app",
    heartbeat_interval_sec: 60,
  });

  const fakeTabs = createFakeTabs({ discardThrows: true });
  const lifecycle = new TabLifecycleController(client, fakeTabs.api);

  try {
    await lifecycle.wakeTab("https://gemini.google.com/app");
    assert.equal(lifecycle.getWorkerTabId(), 100);
    assert.equal(client.getState(), "IDLE");
    assert.ok(fakeTabs.calls.some((c) => c.op === "sendMessage" && c.msg.type === "CHECK_DOM_HEALTH"));

    // Hibernate parks single worker tab on about:blank without spawning a 2nd anchor tab!
    await lifecycle.hibernateTab();
    assert.equal(client.getState(), "HIBERNATED");
    assert.equal(lifecycle.getWorkerTabId(), 100);
    assert.equal(lifecycle.getAnchorTabId(), null);

    // Re-waking reuses existing workerTabId=100 instead of leaking a new tab
    await lifecycle.wakeTab("https://gemini.google.com/app");
    assert.equal(lifecycle.getWorkerTabId(), 100);

    // Simulate mid-job tab close -> SLOT_ALERT (recovers cleanly to HIBERNATED instead of permanent QUARANTINED)
    client.setState("BUSY", "job_mid_99");
    lifecycle.handleTabRemoved(100);
    const alert = sent.find((m) => m.type === "SLOT_ALERT");
    assert.ok(alert);
    assert.equal(alert.slot_id, "slot_worker_01");
    assert.equal(alert.job_id, "job_mid_99");
    assert.equal(alert.reason, "DOM_ERROR");
    assert.equal(client.getState(), "HIBERNATED");
  } finally {
    client.stop();
  }
});

test("TabLifecycleController waits for slow-loading Gemini tab & DOM hydration before sending EXECUTE_JOB and emits Loading status", async () => {
  const sent = [];
  let msgCb = null;
  const client = new NativeClient({
    profileDir: "Profile Slow",
    connectNative: () => ({
      postMessage(m) {
        sent.push(m);
      },
      disconnect() {},
      onMessage: {
        addListener(cb) {
          msgCb = cb;
        },
      },
      onDisconnect: { addListener() {} },
    }),
    onCommand: async () => {},
  });
  client.start();
  try {
    msgCb({
      type: "REGISTER_ACK",
      slot_id: "slot_slow_01",
      role: "coder",
      proxy_url: null,
      target_url: "https://gemini.google.com/app",
      heartbeat_interval_sec: 60,
    });

    let tabStatus = "loading";
    let domHydrated = false;
    let executeJobCalledWhileNotReady = false;
    const updatedListeners = [];
    const slowTabs = {
      async get(tabId) {
        return { id: tabId, url: "https://gemini.google.com/app", status: tabStatus, active: true };
      },
      async create(props) {
        return { id: 501, url: props.url, status: tabStatus, active: true };
      },
      async update(tabId, props) {
        return { id: tabId, url: props.url ?? "https://gemini.google.com/app", status: tabStatus, active: true };
      },
      async reload() {},
      async discard() {},
      async sendMessage(_tabId, msg) {
        if (msg?.type === "CHECK_DOM_HEALTH") {
          if (!domHydrated) throw new Error("Receiving end does not exist");
          return { ok: true, missing_anchors: [], checked_anchors: { input: true } };
        }
        if (msg?.type === "EXECUTE_JOB") {
          if (tabStatus !== "complete" || !domHydrated) {
            executeJobCalledWhileNotReady = true;
          }
          return {
            ok: true,
            artifact: "Loaded cleanly!",
            summary: "- ok",
            checksum_sha256: "abc",
          };
        }
        return { ok: true };
      },
      onUpdated: {
        addListener(cb) {
          updatedListeners.push(cb);
        },
        removeListener(cb) {
          const i = updatedListeners.indexOf(cb);
          if (i >= 0) updatedListeners.splice(i, 1);
        },
      },
    };

    const controller = new TabLifecycleController(client, slowTabs);
    controller.adoptOpenTab(501);

    setTimeout(() => {
      tabStatus = "complete";
      for (const fn of [...updatedListeners]) {
        fn(501, { status: "complete", url: "https://gemini.google.com/app" });
      }
    }, 220);
    setTimeout(() => {
      domHydrated = true;
    }, 400);

    await controller.dispatchJob({
      type: "DISPATCH_JOB",
      slot_id: "slot_slow_01",
      job_id: "job_slow_1",
      instruction_path: "instruction.md",
      instruction_text: "Hello",
      context_files: [],
      drive_refs: [],
      delimiter_nonce: "bbx_slow1",
      target_url: "https://gemini.google.com/app",
      zero_dom_mode: false,
    });

    assert.equal(executeJobCalledWhileNotReady, false, "EXECUTE_JOB must NOT fire before page load & DOM hydration!");
    const loadingEvents = sent.filter(
      (m) =>
        m.type === "STREAM_PROGRESS" &&
        typeof m.status_label === "string" &&
        (m.status_label.includes("Loading Google Gemini") || m.status_label.includes("Loading Gemini"))
    );
    assert.ok(loadingEvents.length >= 1, "Expected at least 1 Loading Gemini status event");
    const alerts = sent.filter((m) => m.type === "SLOT_ALERT");
    assert.equal(alerts.length, 0, `Unexpected SLOT_ALERT on slow load: ${JSON.stringify(alerts)}`);
    const results = sent.filter((m) => m.type === "JOB_RESULT" && m.status === "ok");
    assert.equal(results.length, 1, "Expected job to complete ok after page finished loading");
  } finally {
    client.stop();
  }
});

test("TabLifecycleController isolates dedicated worker window and NEVER closes personal Chrome tabs or windows", async () => {
  const sent = [];
  let msgCb = null;
  const client = new NativeClient({
    profileDir: "Default",
    connectNative: () => ({
      postMessage(m) {
        sent.push(m);
      },
      disconnect() {},
      onMessage: { addListener(cb) { msgCb = cb; } },
      onDisconnect: { addListener() {} },
    }),
    onCommand: async () => {},
  });
  client.start();
  try {
    msgCb({
      type: "REGISTER_ACK",
      slot_id: "slot_iso_01",
      role: "coder",
      proxy_url: null,
      target_url: "https://gemini.google.com/app",
      heartbeat_interval_sec: 60,
    });

    const removedTabs = [];
    const removedWindows = [];
    const createdWindows = [];
    // Window 1 = User's normal Chrome window with personal Gemini, Claude & DeepSeek tabs
    // Window 99 = Isolated worker window created by OrbitAgents
    const allTabs = [
      { id: 1, windowId: 1, url: "https://gemini.google.com/app/personal_chat", status: "complete" },
      { id: 2, windowId: 1, url: "https://claude.ai/chat/abc", status: "complete" },
      { id: 3, windowId: 1, url: "https://chat.deepseek.com/", status: "complete" },
      { id: 4, windowId: 1, url: "chrome://newtab/", status: "complete" },
    ];
    const fakeTabs = {
      async get(tabId) {
        return allTabs.find((t) => t.id === tabId) ?? { id: tabId, windowId: 99, status: "complete", url: "https://gemini.google.com/app#orbit_worker=1" };
      },
      async create(props) {
        const t = { id: 901, windowId: 99, url: props.url, status: "complete", active: true };
        allTabs.push(t);
        return t;
      },
      async update(tabId, props) {
        return { id: tabId, windowId: 99, url: props.url ?? "https://gemini.google.com/app#orbit_worker=1", status: "complete" };
      },
      async reload() {},
      async discard() {},
      async remove(tabId) { removedTabs.push(tabId); },
      async sendMessage() { return { ok: true, missing_anchors: [], checked_anchors: { input: true } }; },
      async query() { return allTabs; },
      onUpdated: { addListener() {}, removeListener() {} },
    };
    const fakeWindows = {
      async create(props) {
        createdWindows.push(props);
        const t = { id: 900, windowId: 99, url: props.url, status: "complete", active: true };
        allTabs.push(t);
        return { id: 99, tabs: [t] };
      },
      async remove(winId) { removedWindows.push(winId); },
    };

    const controller = new TabLifecycleController(client, fakeTabs, fakeWindows);
    await controller.wakeTab("https://gemini.google.com/app");

    assert.equal(createdWindows.length, 1, "Must launch dedicated worker window instead of hijacking user window 1");
    assert.ok(createdWindows[0].url.includes("orbit_worker=1"), "Worker URL must carry #orbit_worker=1 marker");
    assert.deepEqual(removedTabs, [], "Personal Chrome tabs (1..4) must NEVER be removed");

    await controller.closeSetupWindow();
    assert.deepEqual(removedWindows, [99], "closeSetupWindow must ONLY remove OrbitAgents window 99, never window 1");
    assert.deepEqual(removedTabs, [], "Personal Chrome tabs must remain untouched");
  } finally {
    client.stop();
  }
});

test("v3.4.0 sendFollowupPrompt strictly isolates DeepSeek/Claude from Gemini ZeroDomClient and reports executed_provider/model/lane", async () => {
  const sent = [];
  let msgCb = null;
  const client = new NativeClient({
    profileDir: "Default",
    connectNative: () => ({
      postMessage(m) {
        sent.push(m);
      },
      disconnect() {},
      onMessage: { addListener(cb) { msgCb = cb; } },
      onDisconnect: { addListener() {} },
    }),
    onCommand: async () => {},
  });
  client.start();
  try {
    msgCb({
      type: "REGISTER_ACK",
      slot_id: "slot_v340_iso",
      role: "coder",
      proxy_url: null,
      target_url: "https://gemini.google.com/app",
      heartbeat_interval_sec: 60,
    });

    const tabsState = createFakeTabs();
    let zeroDomCalls = 0;
    const fakeZeroDom = {
      abortActive() {},
      clearConversation() {},
      recordLearnedModelHeader: async () => {},
      probeQuotaZeroDom: async () => null,
      hasConversation() { return false; },
      getLastRequestedModel() { return "Helium (High)"; },
      async canHandleModel() { return true; },
      async executePrompt() {
        zeroDomCalls += 1;
        return { ok: true, artifact: "HIJACKED_GEMINI", summary: "-", checksum_sha256: "abc" };
      },
    };
    const origSendMsg = tabsState.api.sendMessage;
    tabsState.api.sendMessage = async (tabId, msg) => {
      if (msg.type === "EXECUTE_FOLLOWUP") {
        return {
          ok: true,
          artifact: "DeepSeek R1 OK",
          summary: "- ok",
          checksum_sha256: "deadbeef",
          executed_provider: "deepseek",
          executed_model: "DeepSeek R1",
          executed_lane: "chrome_tab",
        };
      }
      return origSendMsg(tabId, msg);
    };

    const controller = new TabLifecycleController(client, tabsState.api, undefined, fakeZeroDom);
    await controller.sendFollowupPrompt({
      slot_id: "slot_v340_iso",
      job_id: "job_ds_followup",
      prompt_text: "kết quả này từ model nào",
      delimiter_nonce: "bbx_ds",
      turn_index: 1,
      provider: "deepseek",
      target_url: "https://chat.deepseek.com/",
      selected_model: "DeepSeek R1",
    });

    assert.equal(zeroDomCalls, 0, "DeepSeek follow-up must NEVER enter Gemini ZeroDomClient!");
    assert.ok(
      tabsState.calls.some((c) => typeof c.url === "string" && c.url.includes("chat.deepseek.com")),
      `Must navigate/wake chat.deepseek.com, got: ${JSON.stringify(tabsState.calls)}`
    );
    const jRes = sent.find((m) => m.type === "JOB_RESULT" && m.job_id === "job_ds_followup");
    assert.ok(jRes && jRes.status === "ok", "Expected ok JOB_RESULT from DeepSeek tab");
    assert.equal(jRes.executed_provider, "deepseek");
    assert.equal(jRes.executed_model, "DeepSeek R1");
    assert.equal(jRes.executed_lane, "chrome_tab");
  } finally {
    client.stop();
  }
});

test("v3.4.1 sendFollowupPrompt locks Chrome-tab Turn 0 jobs off Zero-DOM on turn_index=1 and falls back from Zero-DOM to Chrome tab with cid URL & nonce sync", async () => {
  const sent = [];
  let msgCb = null;
  const client = new NativeClient({
    profileDir: "Default",
    connectNative: () => ({
      postMessage(m) {
        sent.push(m);
      },
      disconnect() {},
      onMessage: { addListener(cb) { msgCb = cb; } },
      onDisconnect: { addListener() {} },
    }),
    onCommand: async () => {},
  });
  client.start();
  try {
    msgCb({
      type: "REGISTER_ACK",
      slot_id: "slot_v341_sync",
      role: "coder",
      proxy_url: null,
      target_url: "https://gemini.google.com/app",
      heartbeat_interval_sec: 60,
    });

    const tabsState = createFakeTabs();
    const zeroDomCalls = [];
    const clearedJobs = [];
    let hasConv = false;
    let fakeCid = null;
    const fakeZeroDom = {
      abortActive() {},
      clearConversation(jid) {
        clearedJobs.push(jid ?? "*");
        if (!jid) hasConv = false;
        else hasConv = false;
      },
      recordLearnedModelHeader: async () => {},
      probeQuotaZeroDom: async () => null,
      hasConversation() { return hasConv; },
      getConversationCid() { return fakeCid; },
      recoverCompletedResponseFromCid: async () => null,
      getLastRequestedModel() { return "Neon (High)"; },
      async canHandleModel() { return true; },
      async executePrompt(params) {
        zeroDomCalls.push(params);
        if (params.jobId === "job_zfallback") {
          hasConv = true;
          fakeCid = "c_resume9876";
          return {
            ok: false,
            error_code: "ZERO_DOM_FETCH_ERROR",
            detail: "stream dropped",
            fallbackToTab: true,
          };
        }
        return { ok: true, artifact: "ZeroDOM OK", summary: "-", checksum_sha256: "abc" };
      },
    };
    const tabExecPayloads = [];
    const origSendMsg = tabsState.api.sendMessage;
    tabsState.api.sendMessage = async (tabId, msg) => {
      if (msg.type === "EXECUTE_JOB" || msg.type === "EXECUTE_FOLLOWUP") {
        tabExecPayloads.push({ type: msg.type, payload: msg.payload });
        return {
          ok: true,
          artifact: "Tab OK",
          summary: "- ok",
          checksum_sha256: "tabsha",
          executed_provider: "gemini",
          executed_model: msg.payload.selected_model ?? "Neon (High)",
          executed_lane: "chrome_tab",
        };
      }
      return origSendMsg(tabId, msg);
    };

    const controller = new TabLifecycleController(client, tabsState.api, undefined, fakeZeroDom);

    // Scenario A: Dispatch with binary attachment -> Chrome Tab owns Turn 0;
    // Follow-up turn_index=1 (even without attachment) MUST stay in Chrome Tab with exact nonce & turn_index!
    await controller.dispatchJob({
      type: "DISPATCH_JOB",
      slot_id: "slot_v341_sync",
      job_id: "job_tab_turn0",
      instruction_path: "instruction.md",
      instruction_text: "Analyze image",
      context_files: ["shot.png"],
      context_payloads: [{ path: "shot.png", content_base64: "iVBORw0KGgo=" }],
      drive_refs: [],
      delimiter_nonce: "bbx_tab_0",
      target_url: "https://gemini.google.com/app",
      selected_model: "Neon (High)",
      zero_dom_mode: true,
    });
    await controller.sendFollowupPrompt({
      slot_id: "slot_v341_sync",
      job_id: "job_tab_turn0",
      prompt_text: "Followup step",
      delimiter_nonce: "bbx_tab_1",
      turn_index: 1,
      selected_model: "Neon (High)",
    });
    assert.equal(zeroDomCalls.length, 0, "Turn 1 after Chrome-tab Turn 0 must NEVER hijack to Zero-DOM!");
    const tabF1 = tabExecPayloads.find((x) => x.type === "EXECUTE_FOLLOWUP" && x.payload.job_id === "job_tab_turn0");
    assert.ok(tabF1);
    assert.equal(tabF1.payload.delimiter_nonce, "bbx_tab_1");
    assert.equal(tabF1.payload.turn_index, 1);

    // Scenario B: Follow-up on Zero-DOM job (no open tab yet -> workerTabId=null, hasConversation=true)
    // falls back with fallbackToTab=true -> clears zeroDom conv, wakes /app/<cid>, keeps nonce & turn_index!
    await controller.recycleTab("new_chat").catch(() => {});
    hasConv = true;
    fakeCid = "c_resume9876";
    tabsState.calls.length = 0;
    await controller.sendFollowupPrompt({
      slot_id: "slot_v341_sync",
      job_id: "job_zfallback",
      prompt_text: "Retry after stream drop",
      delimiter_nonce: "bbx_z_2",
      turn_index: 2,
      selected_model: "Neon (Medium)",
    });
    assert.ok(zeroDomCalls.some((z) => z.delimiterNonce === "bbx_z_2" && z.requestedModel === "Neon (Medium)"));
    assert.ok(clearedJobs.includes("job_zfallback"), "Stale Zero-DOM conv must clear on fallbackToTab");
    assert.ok(
      tabsState.calls.some((c) => typeof c.url === "string" && c.url.includes("/app/resume9876")),
      `Fallback tab must open resumed /app/<cid> URL, got: ${JSON.stringify(tabsState.calls)}`
    );
    const tabF2 = tabExecPayloads.find((x) => x.type === "EXECUTE_FOLLOWUP" && x.payload.job_id === "job_zfallback");
    assert.ok(tabF2 && tabF2.payload.delimiter_nonce === "bbx_z_2" && tabF2.payload.turn_index === 2);
  } finally {
    client.stop();
  }
});
