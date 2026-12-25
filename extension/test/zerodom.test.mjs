import test from "node:test";
import assert from "node:assert/strict";
import {
  ZeroDomClient,
  extractSessionTokensFromHtml,
  normalizeModelKey,
} from "../dist/lib/zeroDomClient.mjs";
import { NativeClient } from "../dist/lib/nativeClient.mjs";
import { TabLifecycleController } from "../dist/lib/tabLifecycle.mjs";
import { createWrbParseState, feedGraphqlStreamChunk } from "../dist/lib/netTap.mjs";

test("extractSessionTokensFromHtml parses SNlM0e, cfb2h, FdrFJe and rejects login HTML", () => {
  const html = `<html><script>window.WIZ_global_data = {"SNlM0e":"AJ_test_token_123","cfb2h":"boq_bard_2026","FdrFJe":"-99887766"};</script>${" ".repeat(220)}</html>`;
  const tok = extractSessionTokensFromHtml(html);
  assert.ok(tok);
  assert.equal(tok.at, "AJ_test_token_123");
  assert.equal(tok.bl, "boq_bard_2026");
  assert.equal(tok.fsid, "-99887766");
  assert.equal(extractSessionTokensFromHtml("<html>Sign in to Google</html>"), null);
  assert.equal(normalizeModelKey("4 Hydrogen (High)"), "4_hydrogen_high");
  assert.equal(normalizeModelKey("Neon Cao (High)"), "4_neon_high");
  assert.equal(normalizeModelKey("Tự động"), "auto");
});

test("ZeroDomClient streams wrb.fr response, preserves [cid,rid,rcid] across turns, and falls back on HTTP 500", async () => {
  const seenBodies = [];
  const fakeFetch = async (url, init) => {
    const u = String(url);
    if (u.endsWith("/app")) {
      return new Response(
        `<html><script>{"SNlM0e":"AT_LIVE_99","cfb2h":"bl_test","FdrFJe":"12345"}</script>${" ".repeat(220)}</html>`,
        { status: 200 }
      );
    }
    seenBodies.push(String(init?.body ?? ""));
    const turnNum = seenBodies.length;
    const replyText =
      turnNum === 1
        ? '<blindbox_out job_id="job_z1" nonce="bbx_z1">Turn 1 Zero-DOM reply!</blindbox_out><blindbox_summary nonce="bbx_z1">- ok1</blindbox_summary>'
        : '<blindbox_out job_id="job_z1" nonce="bbx_z2">Turn 2 continuation reply!</blindbox_out><blindbox_summary nonce="bbx_z2">- ok2</blindbox_summary>';
    const inner = JSON.stringify([
      null,
      ["c_conv_abc", `r_resp_${turnNum}`],
      null,
      null,
      [[`rc_choice_${turnNum}`, [replyText]]],
    ]);
    const bodyText =
      ")]}'\n\n120\n" +
      JSON.stringify([["wrb.fr", null, inner, null, null, null, "generic"]]) +
      "\n";
    return new Response(bodyText, { status: 200 });
  };

  const zc = new ZeroDomClient(fakeFetch);
  await zc.recordLearnedModelHeader("4 Hydrogen (High)", '[1,null,null,null,"hydro_hash"]');

  const r1 = await zc.executePrompt({
    jobId: "job_z1",
    promptText: "Hello turn 1",
    delimiterNonce: "bbx_z1",
    requestedModel: "4 Hydrogen (High)",
  });
  assert.equal(r1.ok, true);
  assert.equal(r1.artifact, "Turn 1 Zero-DOM reply!");
  assert.deepEqual(r1.conversationCtx, ["c_conv_abc", "r_resp_1", "rc_choice_1"]);
  assert.equal(zc.hasConversation("job_z1"), true);

  // Turn 2 must automatically carry ["c_conv_abc", "r_resp_1", "rc_choice_1"] in f.req!
  const r2 = await zc.executePrompt({
    jobId: "job_z1",
    promptText: "Followup turn 2",
    delimiterNonce: "bbx_z2",
    requestedModel: "4 Hydrogen (High)",
  });
  assert.equal(r2.ok, true);
  assert.equal(r2.artifact, "Turn 2 continuation reply!");
  assert.ok(seenBodies[1].includes("c_conv_abc"), "Expected Turn 2 f.req to preserve conversationId");
  assert.ok(seenBodies[1].includes("rc_choice_1"), "Expected Turn 2 f.req to preserve choiceId");

  // Unlearned model must cleanly request Native Tab fallback (never silently run wrong model!)
  const rUnlearned = await zc.executePrompt({
    jobId: "job_z2",
    promptText: "Use carbon",
    delimiterNonce: "bbx_z3",
    requestedModel: "4 Carbon",
  });
  assert.equal(rUnlearned.ok, false);
  assert.equal(rUnlearned.fallbackToTab, true);
});

test("TabLifecycleController uses Zero-DOM for text jobs (0 tabs opened) and auto-falls back to hidden tab for PDF uploads", async () => {
  const sent = [];
  let msgCb = null;
  const client = new NativeClient({
    profileDir: "Profile Eco",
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
      slot_id: "slot_eco_01",
      role: "coder",
      proxy_url: null,
      target_url: "https://gemini.google.com/app",
      heartbeat_interval_sec: 60,
      zero_dom_mode: true,
    });

    let tabsCreated = 0;
    let tabExecCalls = 0;
    const fakeTabs = {
      async get(id) {
        return { id, url: "https://gemini.google.com/app", status: "complete", active: true };
      },
      async create(props) {
        tabsCreated++;
        return { id: 700 + tabsCreated, url: props.url, status: "complete", active: true };
      },
      async update(id, props) {
        return { id, url: props.url ?? "https://gemini.google.com/app", status: "complete", active: true };
      },
      async reload() {},
      async discard() {},
      async sendMessage(_id, msg) {
        if (msg?.type === "CHECK_DOM_HEALTH") return { ok: true, missing_anchors: [], checked_anchors: {} };
        if (msg?.type === "EXECUTE_JOB") {
          tabExecCalls++;
          return { ok: true, artifact: "PDF analyzed via hidden tab!", summary: "- pdf", checksum_sha256: "pdf123" };
        }
        return { ok: true };
      },
      onUpdated: { addListener() {}, removeListener() {} },
    };

    const fakeFetch = async (url) => {
      if (String(url).endsWith("/app")) {
        return new Response(
          `<html><script>{"SNlM0e":"AT_ECO","cfb2h":"bl_eco","FdrFJe":"11"}</script>${" ".repeat(220)}</html>`,
          { status: 200 }
        );
      }
      const inner = JSON.stringify([
        null,
        ["c_eco", "r_eco"],
        null,
        null,
        [["rc_eco", ['<blindbox_out job_id="job_txt" nonce="bbx_t1">Zero-DOM instant!</blindbox_out><blindbox_summary nonce="bbx_t1">- fast</blindbox_summary>']]],
      ]);
      return new Response(")]}'\n\n120\n" + JSON.stringify([["wrb.fr", null, inner, null, null, null, "generic"]]) + "\n", { status: 200 });
    };

    const zc = new ZeroDomClient(fakeFetch);
    const controller = new TabLifecycleController(client, fakeTabs, undefined, zc);
    controller.setZeroDomMode(true);

    // 1. Pure text job -> executes via Zero-DOM with ZERO tabs created!
    await controller.dispatchJob({
      type: "DISPATCH_JOB",
      slot_id: "slot_eco_01",
      job_id: "job_txt",
      instruction_path: "instruction.md",
      instruction_text: "Hello",
      context_files: [],
      context_payloads: [],
      drive_refs: [],
      delimiter_nonce: "bbx_t1",
      target_url: "https://gemini.google.com/app",
      selected_model: "Auto",
      zero_dom_mode: true,
    });
    assert.equal(tabsCreated, 0, "Zero-DOM text job should open 0 Chrome tabs!");
    assert.equal(tabExecCalls, 0);
    assert.ok(sent.some((m) => m.type === "JOB_RESULT" && m.job_id === "job_txt" && m.artifact_text === "Zero-DOM instant!"));

    // 2. Job with PDF attachment -> MUST automatically route to hidden Native Tab!
    await controller.dispatchJob({
      type: "DISPATCH_JOB",
      slot_id: "slot_eco_01",
      job_id: "job_pdf",
      instruction_path: "instruction.md",
      instruction_text: "Summarize PDF",
      context_files: ["Bai 2.pdf"],
      context_payloads: [{ path: "Bai 2.pdf", content_base64: Buffer.from("%PDF-1.4\0binary").toString("base64") }],
      drive_refs: [],
      delimiter_nonce: "bbx_p1",
      target_url: "https://gemini.google.com/app",
      selected_model: "Auto",
      zero_dom_mode: true,
    });
    assert.equal(tabExecCalls, 1, "PDF upload job must route to hidden Native Tab!");
    assert.ok(sent.some((m) => m.type === "JOB_RESULT" && m.job_id === "job_pdf" && m.artifact_text === "PDF analyzed via hidden tab!"));
  } finally {
    client.stop();
  }
});

test("ZeroDomClient rejects Gemini transient error text instead of returning it as final answer", async () => {
  const fakeFetch = async (url) => {
    if (String(url).endsWith("/app")) {
      return new Response(
        `<html><script>{"SNlM0e":"AT_ERR","cfb2h":"bl_err","FdrFJe":"99"}</script>${" ".repeat(220)}</html>`,
        { status: 200 }
      );
    }
    const inner = JSON.stringify([
      null,
      ["c_err", "r_err"],
      null,
      null,
      [["rc_err", ["I encountered an error doing what you asked. Could you try again?"]]],
    ]);
    return new Response(")]}'\n\n120\n" + JSON.stringify([["wrb.fr", null, inner, null, null, null, "generic"]]) + "\n", { status: 200 });
  };
  const zc = new ZeroDomClient(fakeFetch);
  const res = await zc.executePrompt({
    jobId: "job_err",
    promptText: "Summarize PDF",
    delimiterNonce: "bbx_err",
    requestedModel: "Auto",
  });
  assert.equal(res.ok, false);
  assert.equal(res.error_code, "GEMINI_TRANSIENT_ERROR");
  assert.equal(res.fallbackToTab, true);
});

test("ZeroDomClient.abortActive immediately aborts in-flight thinking request with fallbackToTab=false", async () => {
  let seenSignal = null;
  const fakeFetch = async (url, init) => {
    if (String(url).endsWith("/app")) {
      return new Response(
        `<html><script>{"SNlM0e":"AT_ABT","cfb2h":"bl_abt","FdrFJe":"77"}</script>${" ".repeat(220)}</html>`,
        { status: 200 }
      );
    }
    seenSignal = init?.signal ?? null;
    return await new Promise((_, reject) => {
      if (init?.signal?.aborted) {
        reject(new DOMException("Aborted", "AbortError"));
        return;
      }
      init?.signal?.addEventListener("abort", () => {
        reject(new DOMException("Aborted", "AbortError"));
      });
    });
  };
  const zc = new ZeroDomClient(fakeFetch);
  const p = zc.executePrompt({
    jobId: "job_abort_104",
    promptText: "Deep reasoning task...",
    delimiterNonce: "bbx_abt",
    requestedModel: "Auto",
  });
  await new Promise((r) => setTimeout(r, 25));
  zc.abortActive();
  const res = await p;
  assert.equal(res.ok, false);
  assert.equal(res.error_code, "JOB_CANCELLED");
  assert.equal(res.fallbackToTab, false);
  assert.equal(seenSignal?.aborted, true);
});

test("ZeroDomClient v1.1.0 exposes Gemini ProviderAdapter spec and preserves full conversationCtx through EOF", async () => {
  const enc = new TextEncoder();
  const fakeFetch = async (url) => {
    if (String(url).endsWith("/app")) {
      return new Response(
        `<html><script>{"SNlM0e":"AT_EARLY","cfb2h":"bl_early","FdrFJe":"55"}</script>${" ".repeat(220)}</html>`,
        { status: 200 }
      );
    }
    const inner = JSON.stringify([
      null,
      ["c_early", "r_early"],
      null,
      null,
      [["rc_early", ['<blindbox_request job_id="job_early" nonce="bbx_e1"><list_dir path="." /></blindbox_request>']]],
    ]);
    const frame = ")]}'\n\n150\n" + JSON.stringify([["wrb.fr", null, inner, null, null, null, "generic"]]) + "\n";
    const stream = new ReadableStream({
      start(ctrl) {
        ctrl.enqueue(enc.encode(frame));
        ctrl.close();
      },
    });
    return new Response(stream, { status: 200 });
  };
  const zc = new ZeroDomClient(fakeFetch);
  assert.equal(zc.spec.id, "gemini");
  assert.equal(zc.spec.enabled, true);
  assert.equal(zc.matchesUrl("https://gemini.google.com/app"), true);
  assert.equal(zc.matchesUrl("https://claude.ai/new"), false);

  const res = await zc.executePrompt({
    jobId: "job_early",
    promptText: "Inspect workspace",
    delimiterNonce: "bbx_e1",
    requestedModel: "Auto",
  });
  assert.equal(res.ok, true);
  assert.equal(res.result_kind, "request");
  assert.ok(res.artifact.includes("<list_dir"), `expected list_dir in ${res.artifact}`);
  assert.deepEqual(res.conversationCtx, ["c_early", "r_early", "rc_early"]);
});

test("ZeroDomClient v1.1.2 uses daemon-shared modelHeaderHint on Turn 1 without hidden tab cold-start", async () => {
  let capturedModelHdr = null;
  const fakeFetch = async (url, init) => {
    if (String(url).endsWith("/app")) {
      return new Response(
        `<html><script>{"SNlM0e":"AT_HINT","cfb2h":"bl_hint","FdrFJe":"88"}</script>${" ".repeat(220)}</html>`,
        { status: 200 }
      );
    }
    capturedModelHdr = init?.headers?.["x-goog-ext-525001261-jspb"] ?? null;
    const inner = JSON.stringify([
      null,
      ["c_hint", "r_hint"],
      null,
      null,
      [["rc_hint", ['<blindbox_out job_id="job_hint" nonce="bbx_h1">Fast Turn 1!</blindbox_out><blindbox_summary nonce="bbx_h1">- ok</blindbox_summary>']]],
    ]);
    return new Response(")]}'\n\n140\n" + JSON.stringify([["wrb.fr", null, inner, null, null, null, "generic"]]) + "\n", { status: 200 });
  };
  const zc = new ZeroDomClient(fakeFetch);
  assert.equal(await zc.canHandleModel("4 Hydrogen (High)"), false, "without local cache or hint, returns false");
  assert.equal(
    await zc.canHandleModel("4 Hydrogen (High)", "[1,null,null,null,\"hydrogen_high_shared_token\"]"),
    true,
    "v1.1.3: daemon-shared modelHeaderHint must unlock Zero-DOM on Turn 1!"
  );
  const res = await zc.executePrompt({
    jobId: "job_hint",
    promptText: "Hello Hydrogen High",
    delimiterNonce: "bbx_h1",
    requestedModel: "4 Hydrogen (High)",
    modelHeaderHint: "[1,null,null,null,\"hydrogen_high_shared_token\"]",
  });
  assert.equal(res.ok, true);
  assert.equal(res.artifact, "Fast Turn 1!");
  assert.equal(capturedModelHdr, "[1,null,null,null,\"hydrogen_high_shared_token\"]");
});

test("ZeroDomClient v1.4.0 supports Same-Model Adaptive Effort (High -> Low) without cross-family switch or DOM fallback", async () => {
  const capturedHdrs = [];
  const fakeFetch = async (url, init) => {
    if (String(url).endsWith("/app")) {
      return new Response(
        `<html><script>{"SNlM0e":"AT_ADAPT","cfb2h":"bl_adapt","FdrFJe":"66"}</script>${" ".repeat(220)}</html>`,
        { status: 200 }
      );
    }
    capturedHdrs.push(init?.headers?.["x-goog-ext-525001261-jspb"] ?? null);
    const inner = JSON.stringify([
      null,
      ["c_adapt", "r_adapt"],
      null,
      null,
      [["rc_adapt", ['<blindbox_out job_id="job_adapt" nonce="bbx_a1">Adaptive OK</blindbox_out><blindbox_summary nonce="bbx_a1">- ok</blindbox_summary>']]],
    ]);
    return new Response(")]}'\n\n140\n" + JSON.stringify([["wrb.fr", null, inner, null, null, null, "generic"]]) + "\n", { status: 200 });
  };
  const zc = new ZeroDomClient(fakeFetch);
  // Seed both 4_neon_high AND 4_neon_low (same model family)
  await zc.recordLearnedModelHeader("4 Neon (High)", "[1,null,null,null,\"neon_high_hdr\"]", undefined);
  await zc.recordLearnedModelHeader("4 Neon (Low)", "[1,null,null,null,\"neon_low_hdr\"]", undefined);

  // 1. Normal High turn stays on neon_high_hdr
  const rHigh = await zc.executePrompt({
    jobId: "job_adapt",
    promptText: "Write code",
    delimiterNonce: "bbx_a1",
    requestedModel: "4 Neon (High)",
    preferLowEffort: false,
  });
  assert.equal(rHigh.ok, true);
  assert.equal(capturedHdrs[0], "[1,null,null,null,\"neon_high_hdr\"]");

  // 2. Mechanical/verify turn with preferLowEffort=true steps down to neon_low_hdr (same family!)
  const rLow = await zc.executePrompt({
    jobId: "job_adapt",
    promptText: "Summarize syntax check PASS",
    delimiterNonce: "bbx_a1",
    requestedModel: "4 Neon (High)",
    preferLowEffort: true,
    conversationCtx: rHigh.conversationCtx,
  });
  assert.equal(rLow.ok, true);
  assert.equal(capturedHdrs[1], "[1,null,null,null,\"neon_low_hdr\"]");

  // 3. If 4_hydrogen_low is NOT learned yet, 4_hydrogen_high with preferLowEffort=true MUST stay on 4_hydrogen_high (never cross to Neon or fallback to DOM!)
  await zc.recordLearnedModelHeader("4 Hydrogen (High)", "[1,null,null,null,\"hydro_high_hdr\"]", undefined);
  const rHydro = await zc.executePrompt({
    jobId: "job_adapt",
    promptText: "Check status",
    delimiterNonce: "bbx_a1",
    requestedModel: "4 Hydrogen (High)",
    preferLowEffort: true,
  });
  assert.equal(rHydro.ok, true);
  assert.equal(capturedHdrs[2], "[1,null,null,null,\"hydro_high_hdr\"]");
});

test("ZeroDomClient v1.4.0 Zero-Quota [cid] Reload Recovery fetches completed response from GET /app/<cid> on stream drop", async () => {
  let cidReloadCalls = 0;
  const fakeFetch = async (url) => {
    const u = String(url);
    if (u.endsWith("/app")) {
      return new Response(
        `<html><script>{"SNlM0e":"AT_CID","cfb2h":"bl_cid","FdrFJe":"44"}</script>${" ".repeat(220)}</html>`,
        { status: 200 }
      );
    }
    if (u.includes("/app/9f8e7d6c5b")) {
      cidReloadCalls += 1;
      const escaped = JSON.stringify(
        '<blindbox_out job_id="job_cid" nonce="bbx_c1">Recovered at zero quota!</blindbox_out><blindbox_summary nonce="bbx_c1">- zero-quota cid reload</blindbox_summary>'
      );
      return new Response(`<html><script>AF_initDataCallback({data:[${escaped}]});</script></html>`, { status: 200 });
    }
    // Simulate a stalled/empty StreamGenerate response that returned cid in metadata frame but no text body
    const metaOnlyInner = JSON.stringify([null, ["c_9f8e7d6c5b", "r_meta"], null, null, null]);
    return new Response(
      ")]}'\n\n120\n" + JSON.stringify([["wrb.fr", null, metaOnlyInner, null, null, null, "generic"]]) + "\n",
      { status: 200 }
    );
  };
  const zc = new ZeroDomClient(fakeFetch);
  const res = await zc.executePrompt({
    jobId: "job_cid",
    promptText: "Long thinking task",
    delimiterNonce: "bbx_c1",
    requestedModel: "Auto",
  });
  assert.equal(cidReloadCalls, 1, "must invoke GET /app/<cid> zero-quota reload recovery once!");
  assert.equal(res.ok, true, `expected cid recovery to succeed, got: ${JSON.stringify(res)}`);
  assert.equal(res.artifact, "Recovered at zero quota!");
  assert.equal(res.summary, "- zero-quota cid reload");
});

test("ZeroDomClient v1.4.1 auto-evicts stale learned model header when response stream returns ZERO_DOM_EMPTY", async () => {
  const fakeFetch = async (url) => {
    if (String(url).endsWith("/app")) {
      return new Response(
        `<html><script>{"SNlM0e":"AT_EVICT","cfb2h":"bl_evict","FdrFJe":"33"}</script>${" ".repeat(220)}</html>`,
        { status: 200 }
      );
    }
    // Empty body (no frames, no thinking, no cid) simulating a stale/rejected model header
    return new Response(")]}'\n\n0\n\n", { status: 200 });
  };
  const zc = new ZeroDomClient(fakeFetch);
  await zc.recordLearnedModelHeader("4 Hydrogen (High)", "[1,null,null,null,\"stale_hdr\"]");
  assert.equal(await zc.canHandleModel("4 Hydrogen (High)"), true);
  const res = await zc.executePrompt({
    jobId: "job_evict",
    promptText: "Hello",
    delimiterNonce: "bbx_ev1",
    requestedModel: "4 Hydrogen (High)",
  });
  assert.equal(res.ok, false);
  assert.equal(res.error_code, "ZERO_DOM_EMPTY");
  // Stale header must now be evicted so the next retry primes cleanly instead of hanging again!
  assert.equal(await zc.canHandleModel("4 Hydrogen (High)"), false);
});

test("ZeroDomClient v3.7.5 refuses to clobber explicit effort header [3,2] with null-effort [3,null]", async () => {
  const capturedHdrs = [];
  const fakeFetch = async (url, init) => {
    if (String(url).endsWith("/app")) {
      return new Response(
        `<html><script>{"SNlM0e":"AT_EFF","cfb2h":"bl_eff","FdrFJe":"55"}</script>${" ".repeat(220)}</html>`,
        { status: 200 }
      );
    }
    capturedHdrs.push(init?.headers?.["x-goog-ext-525001261-jspb"]);
    const inner = JSON.stringify([
      null,
      ["c_eff", "r_eff"],
      null,
      null,
      [["rc_eff", ['<blindbox_out job_id="job_eff" nonce="bbx_eff">OK</blindbox_out><blindbox_summary nonce="bbx_eff">- ok</blindbox_summary>']]],
    ]);
    return new Response(
      ")]}'\n\n120\n" + JSON.stringify([["wrb.fr", null, inner, null, null, null, "generic"]]) + "\n",
      { status: 200 }
    );
  };
  const zc = new ZeroDomClient(fakeFetch);
  const explicitHigh =
    '[1,null,null,null,null,null,"en",null,[4,33],null,null,null,null,null,3,2,"00000000-0000-4000-8000-000000000000",["boq_gemini-web-uiserver_20261218.13_p0"]]';
  const nullEffort =
    '[1,null,null,null,null,null,"en",null,[4,33],null,null,null,null,null,3,null,"00000000-0000-4000-8000-000000000000",["boq_gemini-web-uiserver_20261218.13_p0"]]';
  await zc.recordLearnedModelHeader("Neon (High)", explicitHigh);
  // Attempted clobber from background RPC must be rejected
  await zc.recordLearnedModelHeader("Neon (High)", nullEffort);
  const res = await zc.executePrompt({
    jobId: "job_eff",
    promptText: "Hi",
    delimiterNonce: "bbx_eff",
    requestedModel: "Neon (High)",
  });
  assert.equal(res.ok, true);
  const sent = JSON.parse(capturedHdrs[0]);
  assert.equal(sent[14], 3);
  assert.equal(sent[15], 2, "Neon High effort ID (2) must NOT be clobbered to null!");
});

test("TabLifecycleController v3.9.0 falls back to Chrome Tab on Zero-DOM GEMINI_TRANSIENT_ERROR without SLOT_ALERT failover and activates cooldown", async () => {
  const sent = [];
  const runtime = {
    connectNative() {
      const listeners = [];
      return {
        postMessage(msg) {
          sent.push(msg);
          if (msg.type === "REGISTER_SLOT") {
            setTimeout(() => {
              for (const fn of listeners) {
                fn({
                  type: "REGISTER_ACK",
                  slot_id: "slot_zd_fb",
                  role: "coder",
                  proxy_url: null,
                  target_url: "https://gemini.google.com/app",
                  heartbeat_interval_sec: 60,
                });
              }
            }, 0);
          }
        },
        disconnect() {},
        onMessage: { addListener(fn) { listeners.push(fn); } },
        onDisconnect: { addListener() {} },
      };
    },
  };
  const client = new NativeClient(runtime, { profileDir: "Default", extensionVersion: "3.9.0" });
  client.start();
  await new Promise((r) => setTimeout(r, 15));

  try {
    let zdPostCalls = 0;
    let tabExecCalls = 0;
    const fakeTabs = {
      async get(id) { return { id, status: "complete", url: "https://gemini.google.com/app#orbit_worker=1" }; },
      async create(props) { return { id: 707, status: "complete", url: props.url }; },
      async update(id, props) { return { id, status: "complete", url: props.url }; },
      async reload() {},
      async discard() {},
      async sendMessage(_id, msg) {
        if (msg?.type === "CHECK_DOM_HEALTH") return { ok: true, missing_anchors: [], checked_anchors: {} };
        if (msg?.type === "EXECUTE_JOB") {
          tabExecCalls++;
          return {
            ok: true,
            artifact: `Tab succeeded #${tabExecCalls}`,
            summary: "- ok",
            checksum_sha256: `sha_${tabExecCalls}`,
            executed_lane: "chrome_tab",
          };
        }
        return { ok: true };
      },
      onUpdated: { addListener() {}, removeListener() {} },
    };
    const fakeFetch = async (url) => {
      if (String(url).endsWith("/app")) {
        return new Response(
          `<html><script>{"SNlM0e":"AT_FB","cfb2h":"boq_assistant-bard-web-server_20261218.13_p0","FdrFJe":"11"}</script>${" ".repeat(220)}</html>`,
          { status: 200 }
        );
      }
      zdPostCalls++;
      const inner = JSON.stringify([
        null,
        ["c_fb", "r_fb"],
        null,
        null,
        [["rc_fb", ["I'm having a hard time fulfilling your request. Can I help you with something else instead?"]]],
      ]);
      return new Response(
        ")]}'\n\n120\n" + JSON.stringify([["wrb.fr", null, inner, null, null, null, "generic"]]) + "\n",
        { status: 200 }
      );
    };
    const zc = new ZeroDomClient(fakeFetch);
    const controller = new TabLifecycleController(client, fakeTabs, undefined, zc);
    controller.setZeroDomMode(true);

    // Job 1: Zero-DOM fails with GEMINI_TRANSIENT_ERROR -> MUST fall back to Chrome Tab on same slot (0 SLOT_ALERT!)
    await controller.dispatchJob({
      type: "DISPATCH_JOB",
      slot_id: "slot_zd_fb",
      job_id: "job_fb_1",
      instruction_path: "instruction.md",
      instruction_text: "Test 1",
      context_files: [],
      context_payloads: [],
      drive_refs: [],
      delimiter_nonce: "bbx_fb1",
      target_url: "https://gemini.google.com/app",
      selected_model: "Auto",
      zero_dom_mode: true,
    });
    assert.equal(tabExecCalls, 1, "Job 1 must fall back to Chrome Tab instead of failing over");
    assert.equal(
      sent.some((m) => m.type === "SLOT_ALERT"),
      false,
      "Must NOT emit SLOT_ALERT(UPSTREAM_ERROR) when Chrome Tab fallback succeeds"
    );
    assert.ok(sent.some((m) => m.type === "JOB_RESULT" && m.job_id === "job_fb_1" && m.artifact_text === "Tab succeeded #1"));

    // Job 2: Zero-DOM cooldown is now active -> MUST bypass Zero-DOM completely (0 extra zdPostCalls!)
    const zdBeforeJob2 = zdPostCalls;
    await controller.dispatchJob({
      type: "DISPATCH_JOB",
      slot_id: "slot_zd_fb",
      job_id: "job_fb_2",
      instruction_path: "instruction.md",
      instruction_text: "Test 2",
      context_files: [],
      context_payloads: [],
      drive_refs: [],
      delimiter_nonce: "bbx_fb2",
      target_url: "https://gemini.google.com/app",
      selected_model: "Auto",
      zero_dom_mode: true,
    });
    assert.equal(zdPostCalls, zdBeforeJob2, "Job 2 must skip Zero-DOM during 20m cooldown");
    assert.equal(tabExecCalls, 2);
  } finally {
    client.stop();
  }
});

test("feedGraphqlStreamChunk v3.9.0 decodes Gemini 4 executeGraphqlStream JSON arrays split mid-object + thoughts + hasNext=false", () => {
  const st = createWrbParseState();
  // Chunk 1: streaming JSON array opening + thought object split across chunk boundary
  const c1 = ')]}\'\n[\n{"data":{"conversationId":"c_gql_123456","thoughtProcess":{"thoughtSummary":"Analyzing manifest.json';
  const c2 = ' permissions"}},"hasNext":true}\n,{"incremental":[{"items":[{"responseText":"<blindbox_out job_id=\\"j1\\" nonce=\\"bbx_g1\\">Version 3.9.0</blindbox_out>"}]}],"hasNext":false}\n]';
  assert.equal(feedGraphqlStreamChunk(st, c1), false);
  assert.equal(feedGraphqlStreamChunk(st, c2), true);
  assert.equal(st.conversationCtx?.[0], "c_gql_123456");
  assert.ok(st.thinkingText.includes("Analyzing manifest.json permissions"));
  assert.ok(st.bestText.includes("Version 3.9.0"));
  assert.equal(st.turnFinished, true);

  // Gemini 4 double-encoded `event.payloadJson` with echoed prompt (`[REQUESTED CONTEXT]`) MUST be ignored
  // so real shorter assistant reply is extracted cleanly and `phase: "COMPLETED"` marks turnFinished!
  const st2 = createWrbParseState();
  const payloadEcho = JSON.stringify({
    data: {
      generate: {
        phase: "ROUTED",
        conversationId: "c_d522c205f3d4dbe1",
        userPrompt: { text: "[REQUESTED CONTEXT]\n" + "x".repeat(5000) },
      },
    },
  });
  const payloadReply = JSON.stringify({
    data: {
      generate: {
        phase: "COMPLETED",
        conversationId: "c_d522c205f3d4dbe1",
        responseText: '<blindbox_out job_id="j2" nonce="bbx_g2">Real concise reply</blindbox_out>',
      },
    },
  });
  const frame1 = `28000\n[[3,[{"subscriptionId":"1","event":{"payloadJson":${JSON.stringify(payloadEcho)}}}]]]\n`;
  const frame2 = `500\n[[3,[{"subscriptionId":"1","event":{"payloadJson":${JSON.stringify(payloadReply)}}}]]]\n`;
  feedGraphqlStreamChunk(st2, frame1);
  assert.equal(st2.bestText, "", "Echoed userPrompt inside payloadJson must NEVER poison bestText!");
  assert.equal(feedGraphqlStreamChunk(st2, frame2), true);
  assert.ok(st2.bestText.includes("Real concise reply"));
  assert.equal(st2.turnFinished, true);
});

test("ZeroDomClient v3.9.0 immediately bypasses StreamGenerate on Gemini 4 boq_gemini-web-uiserver accounts", async () => {
  let streamPostCalls = 0;
  const fakeFetch = async (url) => {
    if (String(url).endsWith("/app")) {
      return new Response(
        `<html><script>{"SNlM0e":"AT_G4","cfb2h":"boq_gemini-web-uiserver_20261218.13_p0","FdrFJe":"22"}</script>${" ".repeat(220)}</html>`,
        { status: 200 }
      );
    }
    streamPostCalls++;
    return new Response("", { status: 200 });
  };
  const zc = new ZeroDomClient(fakeFetch);
  const res = await zc.executePrompt({
    jobId: "job_g4_skip",
    promptText: "Hello",
    delimiterNonce: "bbx_g4",
    requestedModel: "Auto",
  });
  assert.equal(res.ok, false);
  assert.equal(res.error_code, "GEMINI4_GRAPHQL_TAB_ONLY");
  assert.equal(res.fallbackToTab, true);
  assert.equal(streamPostCalls, 0, "Must NEVER burn 33s calling legacy StreamGenerate on boq_gemini-web-uiserver!");
});
