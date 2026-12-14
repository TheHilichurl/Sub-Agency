import test from "node:test";
import assert from "node:assert/strict";
import { NativeClient, applyProfileProxy, bytesToBase64 } from "../dist/lib/nativeClient.mjs";

function createFakePort() {
  const sent = [];
  const msgListeners = [];
  const disconnectListeners = [];
  let disconnected = false;

  return {
    sent,
    triggerMessage(msg) {
      for (const cb of msgListeners) cb(msg);
    },
    triggerDisconnect() {
      for (const cb of disconnectListeners) cb();
    },
    isDisconnected() {
      return disconnected;
    },
    port: {
      postMessage(msg) {
        sent.push(msg);
      },
      disconnect() {
        disconnected = true;
      },
      onMessage: {
        addListener(cb) {
          msgListeners.push(cb);
        },
      },
      onDisconnect: {
        addListener(cb) {
          disconnectListeners.push(cb);
        },
      },
    },
  };
}

test("NativeClient registers slot, emits heartbeat, and reconnects on disconnect", async () => {
  const ports = [];
  const commands = [];
  const client = new NativeClient({
    profileDir: "Profile 2",
    browserPid: 9999,
    baseReconnectMs: 20,
    maxReconnectMs: 50,
    connectNative: () => {
      const p = createFakePort();
      ports.push(p);
      return p.port;
    },
    onCommand: async (cmd) => {
      commands.push(cmd);
    },
    getTabId: () => 42,
    getHeapMb: async () => 88.5,
  });

  client.start();
  assert.equal(ports.length, 1);
  assert.equal(ports[0].sent[0].type, "REGISTER_SLOT");
  assert.equal(ports[0].sent[0].profile_dir, "Profile 2");

  ports[0].triggerMessage({
    type: "REGISTER_ACK",
    slot_id: "slot_worker_02",
    role: "coder",
    proxy_url: null,
    target_url: "https://example.invalid/w2",
    heartbeat_interval_sec: 60,
  });

  assert.equal(client.getSlotId(), "slot_worker_02");
  await client.emitHeartbeat();
  const hb = ports[0].sent.find((m) => m.type === "HEARTBEAT");
  assert.equal(hb.slot_id, "slot_worker_02");
  assert.equal(hb.tab_id, 42);
  assert.equal(hb.heap_mb, 88.5);

  ports[0].triggerMessage({
    type: "WAKE_TAB",
    slot_id: "slot_worker_02",
    target_url: "https://example.invalid/w2",
  });
  assert.equal(commands.length, 1);
  assert.equal(commands[0].type, "WAKE_TAB");

  // Trigger disconnect and verify reconnect
  ports[0].triggerDisconnect();
  await new Promise((r) => setTimeout(r, 80));
  assert.ok(ports.length >= 2);
  client.stop();
});

test("applyProfileProxy configures fixed_servers and clears when null", async () => {
  const calls = [];
  const fakeProxy = {
    settings: {
      set(details, cb) {
        calls.push({ op: "set", details });
        cb();
      },
      clear(details, cb) {
        calls.push({ op: "clear", details });
        cb();
      },
    },
  };

  await applyProfileProxy("http://127.0.0.1:8080", fakeProxy);
  assert.equal(calls[0].op, "set");
  assert.equal(calls[0].details.value.rules.singleProxy.host, "127.0.0.1");
  assert.equal(calls[0].details.value.rules.singleProxy.port, 8080);

  await applyProfileProxy(null, fakeProxy);
  assert.equal(calls[1].op, "clear");

  assert.equal(bytesToBase64(new TextEncoder().encode("hello")), "aGVsbG8=");
});
