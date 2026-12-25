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

test("NativeClient registers slot, reassembles DISPATCH_JOB_CHUNK, chunks >850KB output, and reconnects", async () => {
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
  try {
    ports[0].triggerMessage({
      type: "REGISTER_ACK",
      slot_id: "slot_worker_02",
      role: "coder",
      proxy_url: null,
      target_url: "https://gemini.google.com/app",
      heartbeat_interval_sec: 60,
    });

    // Incoming chunked DISPATCH_JOB_CHUNK
    const fullJob = {
      type: "DISPATCH_JOB",
      slot_id: "slot_worker_02",
      job_id: "job_chunked",
      instruction_path: "x",
      instruction_text: "hello",
      context_files: [],
      context_payloads: [],
      drive_refs: [],
      delimiter_nonce: "bbx_11",
      target_url: "https://gemini.google.com/app",
    };
    const b64 = Buffer.from(JSON.stringify(fullJob), "utf8").toString("base64");
    const half = Math.floor(b64.length / 2);
    ports[0].triggerMessage({
      type: "DISPATCH_JOB_CHUNK",
      slot_id: "slot_worker_02",
      job_id: "job_chunked",
      chunk_index: 0,
      total_chunks: 2,
      data_base64: b64.slice(0, half),
    });
    assert.equal(commands.length, 0);
    ports[0].triggerMessage({
      type: "DISPATCH_JOB_CHUNK",
      slot_id: "slot_worker_02",
      job_id: "job_chunked",
      chunk_index: 1,
      total_chunks: 2,
      data_base64: b64.slice(half),
    });
    assert.equal(commands.length, 1);
    assert.equal(commands[0].job_id, "job_chunked");

    // Outgoing >700KB JSON payload must auto-chunk into JOB_RESULT_CHUNK
    const hugeArtifact = "A".repeat(900_000);
    await client.sendJobResult("job_big", hugeArtifact, "- huge", "0".repeat(64));
    const chunks = ports[0].sent.filter((m) => m.type === "JOB_RESULT_CHUNK");
    assert.ok(chunks.length >= 2);
    assert.equal(chunks[0].total_chunks, chunks.length);

    // Trigger disconnect and verify reconnect
    ports[0].triggerDisconnect();
    await new Promise((r) => setTimeout(r, 80));
    assert.ok(ports.length >= 2);
  } finally {
    client.stop();
  }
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

test("v3.8.0+ Phase 2: NativeClient Critical Outbox buffers across disconnect, clears on MSG_ACK, assembles UTF-8 data_text chunks, and serializes lifecycle commands", async () => {
  const ports = [];
  const order = [];
  let releaseWake = null;

  const client = new NativeClient({
    profileDir: "Profile 1",
    bundleNonce: "bn_test1234",
    baseReconnectMs: 15,
    maxReconnectMs: 40,
    connectNative: () => {
      const p = createFakePort();
      ports.push(p);
      return p.port;
    },
    onCommand: async (cmd) => {
      order.push(`start:${cmd.type}`);
      if (cmd.type === "WAKE_TAB") {
        await new Promise((r) => {
          releaseWake = r;
        });
      }
      order.push(`end:${cmd.type}`);
    },
  });

  client.start();
  try {
    // Verify bundle_nonce was sent in REGISTER_SLOT
    const reg = ports[0].sent.find((m) => m.type === "REGISTER_SLOT");
    assert.equal(reg.bundle_nonce, "bn_test1234");

    ports[0].triggerMessage({
      type: "REGISTER_ACK",
      slot_id: "slot_p2_01",
      role: "coder",
      proxy_url: null,
      target_url: "https://gemini.google.com/app",
      heartbeat_interval_sec: 60,
    });

    // 1. Direct UTF-8 data_text chunk reassembly (with multi-byte Vietnamese chars!)
    const jobMsg = {
      type: "DISPATCH_JOB",
      slot_id: "slot_p2_01",
      job_id: "job_utf8_chunk",
      instruction_path: "i.md",
      instruction_text: "Kiểm tra tiếng Việt UTF-8 đầy đủ 🚀",
      context_files: [],
      context_payloads: [],
      drive_refs: [],
      delimiter_nonce: "bbx_u8",
      target_url: "https://gemini.google.com/app",
    };
    const rawJson = JSON.stringify(jobMsg);
    const mid = Math.floor(rawJson.length / 2);
    // Start a WAKE_TAB first so DISPATCH_JOB must queue serially behind it!
    ports[0].triggerMessage({ type: "WAKE_TAB", slot_id: "slot_p2_01", target_url: "https://gemini.google.com/app" });
    ports[0].triggerMessage({
      type: "DISPATCH_JOB_CHUNK",
      slot_id: "slot_p2_01",
      job_id: "job_utf8_chunk",
      chunk_index: 0,
      total_chunks: 2,
      data_base64: "",
      data_text: rawJson.slice(0, mid),
    });
    ports[0].triggerMessage({
      type: "DISPATCH_JOB_CHUNK",
      slot_id: "slot_p2_01",
      job_id: "job_utf8_chunk",
      chunk_index: 1,
      total_chunks: 2,
      data_base64: "",
      data_text: rawJson.slice(mid),
    });
    // CANCEL_JOB must bypass lifecycle queue immediately!
    ports[0].triggerMessage({ type: "CANCEL_JOB", slot_id: "slot_p2_01", job_id: "job_other" });
    assert.deepEqual(order, ["start:WAKE_TAB", "start:CANCEL_JOB", "end:CANCEL_JOB"]);

    releaseWake();
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(order, [
      "start:WAKE_TAB",
      "start:CANCEL_JOB",
      "end:CANCEL_JOB",
      "end:WAKE_TAB",
      "start:DISPATCH_JOB",
      "end:DISPATCH_JOB",
    ]);

    // 2. Critical Outbox survives disconnect and replays after REGISTER_ACK until MSG_ACK arrives
    ports[0].triggerDisconnect();
    client.sendCritical({
      type: "SLOT_ALERT",
      slot_id: "slot_p2_01",
      job_id: "job_lost_port",
      reason: "UPSTREAM_ERROR",
      detail: "queued while disconnected",
    });
    await new Promise((r) => setTimeout(r, 40));
    assert.ok(ports.length >= 2, "Expected reconnect port");
    ports[1].triggerMessage({
      type: "REGISTER_ACK",
      slot_id: "slot_p2_01",
      role: "coder",
      proxy_url: null,
      target_url: "https://gemini.google.com/app",
      heartbeat_interval_sec: 60,
    });
    const replayed = ports[1].sent.find((m) => m.type === "SLOT_ALERT" && m.job_id === "job_lost_port");
    assert.ok(replayed && typeof replayed.msg_id === "string", "Expected critical SLOT_ALERT replayed with msg_id");

    // Acknowledge with MSG_ACK -> subsequent reconnect must NOT replay again
    ports[1].triggerMessage({ type: "MSG_ACK", msg_id: replayed.msg_id });
    ports[1].triggerDisconnect();
    await new Promise((r) => setTimeout(r, 40));
    ports[2].triggerMessage({
      type: "REGISTER_ACK",
      slot_id: "slot_p2_01",
      role: "coder",
      proxy_url: null,
      target_url: "https://gemini.google.com/app",
      heartbeat_interval_sec: 60,
    });
    const dupReplay = ports[2].sent.find((m) => m.type === "SLOT_ALERT" && m.job_id === "job_lost_port");
    assert.equal(dupReplay, undefined, "Acked critical message must NOT replay again");
  } finally {
    client.stop();
  }
});
