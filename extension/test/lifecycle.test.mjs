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

    // Hibernate when worker tab was active -> creates anchor tab 101 and keeps workerTabId=100 even if discard throws!
    await lifecycle.hibernateTab();
    assert.equal(client.getState(), "HIBERNATED");
    assert.equal(lifecycle.getWorkerTabId(), 100);
    assert.equal(lifecycle.getAnchorTabId(), 101);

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
