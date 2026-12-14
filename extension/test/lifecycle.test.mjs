import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { NativeClient } from "../dist/lib/nativeClient.mjs";
import { TabLifecycleController } from "../dist/lib/tabLifecycle.mjs";

function createFakeTabs() {
  let nextId = 100;
  const tabMap = new Map();
  const updatedListeners = [];
  const calls = [];

  return {
    calls,
    api: {
      async get(tabId) {
        return tabMap.get(tabId) ?? { id: tabId, status: "complete" };
      },
      async create(props) {
        const id = nextId++;
        const tab = { id, url: props.url, status: "complete" };
        tabMap.set(id, tab);
        calls.push({ op: "create", id, url: props.url });
        return tab;
      },
      async update(tabId, props) {
        const tab = { id: tabId, url: props.url, status: "complete" };
        tabMap.set(tabId, tab);
        calls.push({ op: "update", tabId, url: props.url });
        return tab;
      },
      async reload(tabId) {
        calls.push({ op: "reload", tabId });
      },
      async discard(tabId) {
        calls.push({ op: "discard", tabId });
      },
      async sendMessage(tabId, msg) {
        calls.push({ op: "sendMessage", tabId, msg });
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

test("asset_diet.json is valid MV3 declarativeNetRequest rules blocking media/font/telemetry", () => {
  const rules = JSON.parse(readFileSync("rules/asset_diet.json", "utf8"));
  assert.ok(Array.isArray(rules));
  assert.ok(rules.length >= 5);
  for (const r of rules) {
    assert.equal(typeof r.id, "number");
    assert.equal(r.action.type, "block");
    assert.ok(r.condition);
    const rtypes = r.condition.resourceTypes ?? [];
    assert.ok(!rtypes.includes("main_frame"));
    assert.ok(!rtypes.includes("websocket"));
  }
});

test("TabLifecycleController handles WAKE_TAB, RECYCLE_TAB, HIBERNATE_TAB, and mid-job tab removal SLOT_ALERT", async () => {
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
    target_url: "https://example.invalid/w1",
    heartbeat_interval_sec: 60,
  });

  const fakeTabs = createFakeTabs();
  const lifecycle = new TabLifecycleController(client, fakeTabs.api);

  await lifecycle.wakeTab("https://example.invalid/w1");
  assert.equal(lifecycle.getWorkerTabId(), 100);
  assert.equal(client.getState(), "IDLE");

  await lifecycle.recycleTab("new_chat");
  assert.ok(
    fakeTabs.calls.some((c) => c.op === "sendMessage" && c.msg.type === "RECYCLE_NEW_CHAT")
  );

  await lifecycle.hibernateTab();
  assert.equal(client.getState(), "HIBERNATED");
  assert.ok(fakeTabs.calls.some((c) => c.op === "update" && c.url === "about:blank"));
  assert.ok(fakeTabs.calls.some((c) => c.op === "discard" && c.tabId === 100));

  // Simulate mid-job tab close -> SLOT_ALERT
  client.setState("BUSY", "job_mid_99");
  lifecycle.handleTabRemoved(100);
  const alert = sent.find((m) => m.type === "SLOT_ALERT");
  assert.ok(alert);
  assert.equal(alert.slot_id, "slot_worker_01");
  assert.equal(alert.job_id, "job_mid_99");
  assert.equal(alert.reason, "DOM_ERROR");
  assert.equal(client.getState(), "QUARANTINED");

  client.stop();
});
