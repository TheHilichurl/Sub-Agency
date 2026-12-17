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
      (m) => m.type === "STREAM_PROGRESS" && typeof m.status_label === "string" && m.status_label.includes("Loading Gemini")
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
