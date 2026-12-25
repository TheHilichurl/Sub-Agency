import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { NativeClient } from "../dist/lib/nativeClient.mjs";
import { ORBIT_WORKER_PARK_URL, TabLifecycleController, isOrbitWorkerTab } from "../dist/lib/tabLifecycle.mjs";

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

    // Scenario B: Follow-up on Zero-DOM-eligible model (Helium Medium, no open tab yet -> workerTabId=null,
    // hasConversation=true) falls back with fallbackToTab=true -> clears zeroDom conv, wakes /app/<cid>, keeps nonce & turn_index!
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
      selected_model: "Helium (Medium)",
    });
    assert.ok(zeroDomCalls.some((z) => z.delimiterNonce === "bbx_z_2" && z.requestedModel === "Helium (Medium)"));
    assert.ok(clearedJobs.includes("job_zfallback"), "Stale Zero-DOM conv must clear on fallbackToTab");
    assert.ok(
      tabsState.calls.some((c) => typeof c.url === "string" && c.url.includes("/app/resume9876")),
      `Fallback tab must open resumed /app/<cid> URL, got: ${JSON.stringify(tabsState.calls)}`
    );
    const tabF2 = tabExecPayloads.find((x) => x.type === "EXECUTE_FOLLOWUP" && x.payload.job_id === "job_zfallback");
    assert.ok(tabF2 && tabF2.payload.delimiter_nonce === "bbx_z_2" && tabF2.payload.turn_index === 2);

    // Scenario C (v3.9.0 2-Phase Adaptive Effort): Turn 0 ran fast on Zero-DOM (`Helium (Low)`),
    // Turn 1 upgrades to `Helium (High)` (`4_hydrogen_high`, requires processSession Chrome tab) ->
    // promotes `[cid]` directly to `/app/<cid>` Chrome tab WITHOUT wasting a Zero-DOM StreamGenerate call!
    await controller.recycleTab("new_chat").catch(() => {});
    hasConv = true;
    fakeCid = "c_adapt390";
    zeroDomCalls.length = 0;
    tabsState.calls.length = 0;
    await controller.sendFollowupPrompt({
      slot_id: "slot_v341_sync",
      job_id: "job_adapt_upgrade",
      prompt_text: "Synthesize gathered files deeply",
      delimiter_nonce: "bbx_a_1",
      turn_index: 1,
      selected_model: "Helium (High)",
      adaptive_low_effort: false,
    });
    assert.equal(zeroDomCalls.length, 0, "Upgrading Helium Low -> Helium High must promote straight to Chrome tab without Zero-DOM stall");
    assert.ok(clearedJobs.includes("job_adapt_upgrade"), "Zero-DOM conv must clear on seamless tab promotion");
    assert.ok(
      tabsState.calls.some((c) => typeof c.url === "string" && c.url.includes("/app/adapt390")),
      `Promoted tab must open /app/adapt390 URL, got: ${JSON.stringify(tabsState.calls)}`
    );
    const tabF3 = tabExecPayloads.find((x) => x.type === "EXECUTE_FOLLOWUP" && x.payload.job_id === "job_adapt_upgrade");
    assert.ok(tabF3 && tabF3.payload.selected_model === "Helium (High)" && tabF3.payload.adaptive_low_effort === false);
  } finally {
    client.stop();
  }
});

test("v3.8.0 strict single-window/single-tab worker lifecycle adopts existing [OrbitWorker] tab, closes duplicates without touching personal tabs, serializes concurrent wakes, and hibernates in-place", async () => {
  const sent = [];
  let msgCb = null;
  const client = new NativeClient({
    profileDir: "Profile 2",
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
      slot_id: "slot_single_01",
      role: "coder",
      proxy_url: null,
      target_url: "https://gemini.google.com/app",
      heartbeat_interval_sec: 60,
    });

    const removedTabs = [];
    const createdTabs = [];
    const updatedTabs = [];
    const createdWindows = [];
    let allTabs = [
      // Personal user Chrome window (windowId=1) — MUST NEVER BE TOUCHED!
      { id: 1, windowId: 1, url: "https://gemini.google.com/app/my_personal_chat", title: "Google Gemini", status: "complete" },
      { id: 2, windowId: 1, url: "https://claude.ai/chat/personal", title: "Claude", status: "complete" },
      { id: 3, windowId: 1, url: "http://127.0.0.1:4789/setup-guide?subagents_profile=Profile%202", title: "OrbitAgents - Chrome Setup Guide", status: "complete" },
      // 3 orphaned duplicate [OrbitWorker] windows left by earlier launcher/SW restarts (windowId=20, 21, 22)
      { id: 200, windowId: 20, url: "https://gemini.google.com/app#orbit_worker=1", title: "[OrbitWorker] Google Gemini", status: "complete", active: true },
      { id: 201, windowId: 21, url: "https://gemini.google.com/app/old_err_123", title: "[OrbitWorker] Phép tính cơ bản - Google Gemini", status: "complete" },
      { id: 202, windowId: 22, url: ORBIT_WORKER_PARK_URL, title: "[OrbitWorker]", status: "complete" },
    ];

    assert.equal(isOrbitWorkerTab(allTabs[0]), false, "Personal Gemini tab must NOT match isOrbitWorkerTab");
    assert.equal(isOrbitWorkerTab(allTabs[1]), false, "Personal Claude tab must NOT match isOrbitWorkerTab");
    assert.equal(isOrbitWorkerTab(allTabs[2]), false, "Setup Guide tab must NOT match isOrbitWorkerTab");
    assert.equal(isOrbitWorkerTab(allTabs[3]), true, "#orbit_worker=1 tab must match");
    assert.equal(isOrbitWorkerTab(allTabs[4]), true, "[OrbitWorker] titled tab must match");
    assert.equal(isOrbitWorkerTab(allTabs[5]), true, "ORBIT_WORKER_PARK_URL tab must match");

    const fakeTabs = {
      async get(tabId) {
        const found = allTabs.find((t) => t.id === tabId);
        if (!found) throw new Error(`No tab ${tabId}`);
        return found;
      },
      async create(props) {
        createdTabs.push(props);
        const t = { id: 900 + createdTabs.length, windowId: props.windowId ?? 99, url: props.url, status: "complete", active: true };
        allTabs.push(t);
        return t;
      },
      async update(tabId, props) {
        updatedTabs.push({ tabId, ...props });
        const found = allTabs.find((t) => t.id === tabId);
        if (found && props.url) found.url = props.url;
        return found ?? { id: tabId, windowId: 20, url: props.url, status: "complete" };
      },
      async reload() {},
      async discard() {},
      async remove(tabId) {
        removedTabs.push(tabId);
        allTabs = allTabs.filter((t) => t.id !== tabId);
      },
      async sendMessage() {
        return { ok: true, missing_anchors: [], checked_anchors: { input: true } };
      },
      async query() {
        return [...allTabs];
      },
      onUpdated: { addListener() {}, removeListener() {} },
    };

    const fakeWindows = {
      stateById: new Map([[20, "minimized"]]),
      updates: [],
      async get(winId) {
        return { id: winId, state: this.stateById.get(winId) ?? "normal" };
      },
      async create(props) {
        createdWindows.push(props);
        const t = { id: 800 + createdWindows.length, windowId: 80 + createdWindows.length, url: props.url, title: "[OrbitWorker]", status: "complete", active: true };
        allTabs.push(t);
        return { id: t.windowId, tabs: [t] };
      },
      async update(winId, info) {
        this.updates.push({ winId, ...info });
        if (info.state) this.stateById.set(winId, info.state);
      },
      async remove() {},
    };

    const controller = new TabLifecycleController(client, fakeTabs, fakeWindows);

    // Concurrent wakeTab calls on a profile that already has 3 [OrbitWorker] windows:
    // MUST adopt tab 200, close duplicates 201 & 202, NEVER call windows.create, NEVER touch tabs 1..3,
    // and auto-restore minimized window 20 without stealing focus (prevents Chromium Occlusion Throttling!).
    await Promise.all([
      controller.wakeTab("https://gemini.google.com/app"),
      controller.wakeTab("https://gemini.google.com/app"),
    ]);

    assert.equal(createdWindows.length, 0, "Must adopt existing [OrbitWorker] tab instead of spawning new window");
    assert.equal(controller.getWorkerTabId(), 200);
    assert.equal(controller.getWorkerWindowId(), 20);
    assert.ok(
      fakeWindows.updates.some(
        (u) => u.winId === 20 && u.state === "normal" && u.width === 1280 && u.height === 800 && u.focused === false
      ),
      "Minimized/narrow worker window must be normalized to canonical 1280x800 desktop geometry (state=normal, focused=false)"
    );
    assert.deepEqual(removedTabs.sort((a, b) => a - b), [201, 202], "Must close ONLY duplicate [OrbitWorker] tabs");
    assert.ok(allTabs.some((t) => t.id === 1), "Personal Gemini tab must remain open");
    assert.ok(allTabs.some((t) => t.id === 2), "Personal Claude tab must remain open");
    assert.ok(allTabs.some((t) => t.id === 3), "Setup Guide tab must remain open");

    // Hibernate must update tab 200 IN-PLACE to ORBIT_WORKER_PARK_URL with ZERO tabs.create calls!
    createdTabs.length = 0;
    await controller.hibernateTab();
    assert.equal(createdTabs.length, 0, "hibernateTab must NOT call tabs.create");
    assert.equal(controller.getWorkerTabId(), 200);
    assert.ok(
      updatedTabs.some((u) => u.tabId === 200 && u.url === ORBIT_WORKER_PARK_URL),
      "hibernateTab must update worker tab in-place to ORBIT_WORKER_PARK_URL"
    );
  } finally {
    client.stop();
  }
});

test("v3.8.0+ Phase 3: recycleTab keeps warm Chrome tab via RECYCLE_NEW_CHAT after Chrome-Tab jobs instead of parking to data:text/html", async () => {
  const sent = [];
  let msgCb = null;
  const client = new NativeClient({
    profileDir: "Profile Warm",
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
      slot_id: "slot_warm_01",
      role: "coder",
      proxy_url: null,
      target_url: "https://gemini.google.com/app",
      heartbeat_interval_sec: 60,
    });
    const fakeTabs = createFakeTabs();
    const origSend = fakeTabs.api.sendMessage;
    fakeTabs.api.sendMessage = async (tabId, msg) => {
      if (msg.type === "EXECUTE_JOB") {
        return {
          ok: true,
          artifact: "Neon High OK",
          summary: "- ok",
          checksum_sha256: "abc",
          executed_lane: "chrome_tab",
        };
      }
      return origSend(tabId, msg);
    };
    const controller = new TabLifecycleController(client, fakeTabs.api);
    await controller.dispatchJob({
      type: "DISPATCH_JOB",
      slot_id: "slot_warm_01",
      job_id: "job_warm_neon",
      instruction_path: "i.md",
      instruction_text: "Test Neon High",
      context_files: [],
      drive_refs: [],
      delimiter_nonce: "bbx_warm",
      target_url: "https://gemini.google.com/app",
      selected_model: "Neon (High)",
      zero_dom_mode: true,
    });
    fakeTabs.calls.length = 0;
    await controller.recycleTab("new_chat");
    assert.ok(
      fakeTabs.calls.some((c) => c.op === "sendMessage" && c.msg.type === "RECYCLE_NEW_CHAT"),
      "Expected warm RECYCLE_NEW_CHAT after Chrome-Tab lane job"
    );
    assert.ok(
      !fakeTabs.calls.some((c) => c.op === "update" && c.url === ORBIT_WORKER_PARK_URL),
      "Must NOT park warm Chrome-Tab lane tab to ORBIT_WORKER_PARK_URL on recycleTab"
    );
  } finally {
    client.stop();
  }
});

test("v3.9.0 isOrbitWorkerTab recognizes chrome-extension park.html without matching personal tabs", async () => {
  const { isOrbitWorkerTab } = await import("../dist/lib/tabLifecycle.mjs");
  assert.equal(
    isOrbitWorkerTab({ id: 10, url: "chrome-extension://bbedopggmiinphanmhaojfgjkchhpjbn/park.html", title: "[OrbitWorker]" }),
    true
  );
  assert.equal(
    isOrbitWorkerTab({ id: 11, url: "https://gemini.google.com/app", title: "Gemini" }),
    false
  );
});

test("v4.0.0 hardReloadTab calls tabs.reload instead of no-op tabs.update when tabDirtyAfterError on same-URL /app#orbit_worker=1", async () => {
  const sent = [];
  let msgCb = null;
  const client = new NativeClient({
    profileDir: "Profile Dirty",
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
      slot_id: "slot_dirty_01",
      role: "coder",
      proxy_url: null,
      target_url: "https://gemini.google.com/app",
      heartbeat_interval_sec: 60,
    });
    const fakeTabs = createFakeTabs();
    const origSend = fakeTabs.api.sendMessage;
    fakeTabs.api.sendMessage = async (tabId, msg) => {
      if (msg.type === "EXECUTE_JOB") {
        return {
          ok: true,
          artifact: "Recovered OK",
          summary: "- ok",
          checksum_sha256: "abc",
          executed_lane: "chrome_tab",
        };
      }
      return origSend(tabId, msg);
    };
    const controller = new TabLifecycleController(client, fakeTabs.api);
    await controller.wakeTab("https://gemini.google.com/app");
    // Simulate a cancel leaving tabDirtyAfterError=true while tab is ALREADY on https://gemini.google.com/app#orbit_worker=1
    client.setState("BUSY", "job_cancelled_dirty");
    await controller.cancelJob("job_cancelled_dirty");
    fakeTabs.calls.length = 0;

    await controller.dispatchJob({
      type: "DISPATCH_JOB",
      slot_id: "slot_dirty_01",
      job_id: "job_after_cancel",
      instruction_path: "i.md",
      instruction_text: "Fresh prompt",
      context_files: [],
      drive_refs: [],
      delimiter_nonce: "bbx_dirty",
      target_url: "https://gemini.google.com/app",
      selected_model: "Neon (High)",
      zero_dom_mode: true,
    });
    assert.ok(
      fakeTabs.calls.some((c) => c.op === "reload"),
      `Same-URL dirty tab must call tabs.reload() instead of no-op tabs.update({url}); calls=${JSON.stringify(fakeTabs.calls)}`
    );
  } finally {
    client.stop();
  }
});
